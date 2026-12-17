// 自動取得できないサイト（mytheresa.com など）の行を、Claude in Chrome で
// 商品ページから書き写した情報をもとに仕上げる。
//
//   node scripts/manual-entry.js 66           … 生成して manual-data/66.result.json に保存（シートには書かない）
//   node scripts/manual-entry.js 66 --write   … 保存済みの結果をシートの D〜M列に書き込む（生成し直さない）
//
// 入力は manual-data/{行番号}.json（ページに書かれている事実だけを書き写したもの）。
// 画像ダウンロード・価格計算・OpenAI での文章生成・F列の記録用ブロックは、
// パイプライン（src/index.js）と同じモジュールを使う。src/index.js は読み込まない
// （読み込むと main() が動いてシートに書き込むため）。
//
// 入力 JSON の主な項目:
//   sourceUrl     書き写したページのURL（A列のURLとパスが一致すること）
//   brand, name, description, features[], composition, color, productCode, category,
//   modelInfo, sizes[]（販売サイズ＝在庫ありのサイズ）, sizeVariants[{size, available}],
//   price, currency（A列ページの価格のみ。N列ページの価格は絶対に入れない）, onSale,
//   imageUrls[]（画像を取るページのもの）, infoSourceUrl（N列扱いのURL、任意）,
//   statusNote（H列に添える確認事項、任意。例：クーポンでの割引あり）,
//   listingPriceOverride / internationalShippingOverride（C列で金額が指定された行のみ）
const fs = require('fs/promises');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
process.chdir(ROOT); // config.js loads .env from the working directory

const { request } = require('playwright');
const config = require('../src/config');
const Status = require('../src/status');
const { getSheetsClient, readSettings, updateStatus, writeResult } = require('../src/sheets');
const { downloadImages } = require('../src/images');
const { generateBuymaContent } = require('../src/openaiClient');
const { calculatePricing, applyNoteDiscount, resolveShippingCategory } = require('../src/pricing');
const { detectGender, formatRecordBlock } = require('../src/stockGender');

const DATA_DIR = path.join(ROOT, 'manual-data');
const SOURCE_NOTE = '手動取得（Claude in Chromeで商品ページを確認）';

function hasValue(value) {
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null && String(value).trim() !== '';
}

function roundNumber(value, digits) {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function samePage(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.hostname.replace(/^www\./, '') === ub.hostname.replace(/^www\./, '')
      && ua.pathname.replace(/\/$/, '') === ub.pathname.replace(/\/$/, '');
  } catch (_) {
    return false;
  }
}

async function readRow(sheets, row) {
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: config.google.sheetId,
    range: `${config.google.sheetName}!A${row}:N${row}`
  });
  const values = (response.data.values || [])[0] || [];
  return {
    url: values[0] || '',
    brand: values[1] || '',
    costCell: values[3] || '',
    note: values[2] || '',
    status: values[7] || ''
  };
}

// Same conversion as determineCost() in src/index.js for a scraped price.
function costFromData(data, settings, note) {
  const price = Number(data.price);
  if (!Number.isFinite(price)) return { cost: '', warning: '要確認：価格取得失敗', note: '' };
  const currency = String(data.currency || '').trim().toUpperCase();
  let cost;
  if (currency === 'GBP') {
    cost = price;
  } else if (currency === 'EUR') {
    const rate = Number(settings.EUR_GBP_RATE);
    if (!Number.isFinite(rate) || rate <= 0) {
      return { cost: '', warning: '要確認：EUR/GBP為替レートを確認してください', note: '' };
    }
    cost = roundNumber(price * rate, 2);
  } else {
    return { cost: '', warning: currency ? `要確認：通貨換算が必要（${currency}→GBP）` : '要確認：通貨判定失敗', note: '' };
  }
  const discount = applyNoteDiscount({ costGbp: cost, note, onSale: data.onSale });
  return { cost: discount.cost, warning: '', note: discount.message };
}

function completionStatus(data, imageCount) {
  const checks = [
    ['商品名取得失敗', data.name],
    ['商品説明取得失敗', data.description],
    ['素材取得失敗', data.composition || data.material],
    ['カラー取得失敗', data.color],
    ['価格取得失敗', data.price],
    ['商品コード取得失敗', data.productCode]
  ];
  const missing = checks.filter(([, value]) => !hasValue(value)).map(([message]) => message);
  if (imageCount === 0) missing.push('商品画像取得失敗');
  if (missing.length > 0) return `要確認：${missing.join('、')}`;
  return Status.COMPLETE;
}

async function generate(row) {
  const data = JSON.parse(await fs.readFile(path.join(DATA_DIR, `${row}.json`), 'utf8'));
  const sheets = await getSheetsClient();
  const sheetRow = await readRow(sheets, row);
  if (!sheetRow.url) throw new Error(`${row}行目のA列が空です`);
  if (!samePage(sheetRow.url, data.sourceUrl)) {
    throw new Error(`${row}行目: A列のURLと書き写したページが一致しません\nA列: ${sheetRow.url}\nJSON: ${data.sourceUrl}`);
  }
  const settings = await readSettings(sheets);

  const ctx = await request.newContext();
  let imagePaths;
  try {
    imagePaths = await downloadImages({ request: ctx }, data.imageUrls || [], data.brand || sheetRow.brand, data.name, row);
  } finally {
    await ctx.dispose();
  }
  const imageFileNames = imagePaths.map((p) => path.basename(p)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

  const scraped = { ...data };
  delete scraped.imageUrls;
  delete scraped.capturedAt;
  delete scraped.infoSourceUrl;
  delete scraped.statusNote;
  delete scraped.listingPriceOverride;
  delete scraped.internationalShippingOverride;

  const generated = await generateBuymaContent({
    sourceUrl: sheetRow.url,
    sheetBrand: sheetRow.brand,
    scraped,
    downloadedImagePaths: imagePaths
  });

  const costResult = costFromData(data, settings, sheetRow.note);
  const pricing = costResult.warning
    ? {
      category: resolveShippingCategory({ category: data.category, productData: data, sourceUrl: sheetRow.url }).category || '',
      warnings: [costResult.warning],
      errors: [],
      canCalculate: false
    }
    : calculatePricing({
      sourceUrl: sheetRow.url,
      brandName: sheetRow.brand,
      costGbp: costResult.cost,
      category: data.category,
      productData: data,
      settings,
      note: sheetRow.note
    });

  const messages = [SOURCE_NOTE, data.statusNote, costResult.note, ...pricing.warnings, ...pricing.errors].filter(hasValue);
  const status = [completionStatus(data, imageFileNames.length), ...messages].join('\n');

  const candidates = (generated.titleCandidates || []).map((t) => String(t || '').trim()).filter(Boolean);
  const title = Array.from(new Set(candidates.length ? candidates : [generated.title || data.name])).slice(0, 5).join('\n');

  const stock = Array.isArray(data.sizeVariants) && data.sizeVariants.length
    ? { sizes: data.sizeVariants.map((v) => ({ size: v.size, available: v.available === true })), source: '商品ページ（手動確認）' }
    : { sizes: [], source: '' };
  const recordBlock = formatRecordBlock({
    gender: detectGender({ url: sheetRow.url, note: sheetRow.note, scraped: data }),
    stock
  });

  const result = {
    row,
    sourceUrl: sheetRow.url,
    cost: costResult.warning ? '' : costResult.cost,
    title,
    description: [generated.description, generated.productDetails, recordBlock].filter(Boolean).join('\n\n'),
    imageFileNames,
    status,
    category: pricing.category,
    costWithShopShipping: pricing.canCalculate ? pricing.costWithShopShippingGbp : '',
    internationalShipping: pricing.canCalculate ? pricing.internationalShippingGbp : '',
    listingPrice: pricing.canCalculate ? pricing.listingPriceJpy : '',
    profitRate: pricing.canCalculate ? pricing.profitRate : ''
  };
  // Client-specified values for a row whose cost cannot be read (e.g. the
  // A-column page is gone): written as given, and the profit rate stays empty
  // unless it could actually be calculated.
  if (hasValue(data.listingPriceOverride)) {
    result.listingPrice = Number(data.listingPriceOverride);
    if (!pricing.canCalculate) result.profitRate = '';
  }
  if (hasValue(data.internationalShippingOverride)) {
    result.internationalShipping = Number(data.internationalShippingOverride);
  }
  const outPath = path.join(DATA_DIR, `${row}.result.json`);
  await fs.writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  console.log(`\n保存: ${path.relative(ROOT, outPath)}（シートには未書き込み）`);
}

async function write(row) {
  const result = JSON.parse(await fs.readFile(path.join(DATA_DIR, `${row}.result.json`), 'utf8'));
  const sheets = await getSheetsClient();
  const sheetRow = await readRow(sheets, row);
  if (!samePage(sheetRow.url, result.sourceUrl)) {
    throw new Error(`${row}行目: A列のURLが生成時と変わっています。行がずれていないか確認してください`);
  }
  if (String(sheetRow.status).startsWith('完了')) {
    throw new Error(`${row}行目はステータスが「${sheetRow.status}」のため書き込みません`);
  }
  // No cost could be read: keep whatever the user put in column D (e.g. a
  // reference URL) instead of blanking it.
  const toWrite = hasValue(result.cost) ? result : { ...result, cost: sheetRow.costCell };
  await writeResult(sheets, row, toWrite);
  await updateStatus(sheets, row, result.status);
  console.log(`書き込み完了: ${row}行目`);
}

(async () => {
  const args = process.argv.slice(2);
  const doWrite = args.includes('--write');
  const rows = args.filter((a) => /^\d+$/.test(a)).map(Number);
  if (rows.length !== 1) throw new Error('行番号を1つ指定してください（例: node scripts/manual-entry.js 66）');
  if (doWrite) await write(rows[0]);
  else await generate(rows[0]);
})().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
