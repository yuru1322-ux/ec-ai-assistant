// テンプレート画像合成（パイプラインとは別ツール）
//
//   cd composer
//   npm run compose -- 2-15              行2〜15
//   npm run compose -- 2 5 8             指定した行だけ
//   npm run compose -- 5 --close 05_sub.jpg --full 01_main.jpg   使う画像を手動指定（1行のみ）
//   npm run compose -- 9 --swap          カラバリの左右の色を入れ替え（1行のみ）
//
// シートは読み取りのみ（spreadsheets.values.get）。シートには一切書き込まない。
// 出力: images/{行番号}/template_01.jpg
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
process.chdir(ROOT); // the pipeline's config.js loads .env from the working directory

const fs = require('fs');
const sharp = require('sharp');
const config = require(path.join(ROOT, 'src', 'config'));
const { getSheetsClient } = require(path.join(ROOT, 'src', 'sheets'));
const brands = require('../brands.json');
const rowPicks = require('../rows.json');
const { cutout, mask } = require('./cutout');
const { upscale } = require('./upscale');
const { selectClothing, selectColorVariant } = require('./select');
const clothing = require('./layouts/clothing');
const blend = require('./layouts/blend');
const product = require('./layouts/product');
const wearing = require('./layouts/wearing');

const SIZE = 1400;
const OUTPUT_NAME = 'template_01.jpg';
// シートI列（カテゴリー）→ レイアウト。ルールが決まったものだけ追加する。
// バッグ・靴は、単品レイアウトの素材（brands.json の product）があるブランドだけ（RICK OWENS の靴）。
const CATEGORY_LAYOUTS = { 'アパレル': 'clothing', 'バッグ・靴': 'product' };

function parseArgs(argv) {
  const rows = new Set();
  const override = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--close' || a === '--full') { override[a.slice(2)] = argv[++i]; continue; }
    if (a === '--swap') { override.swap = true; continue; }
    const m = a.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) throw new Error(`引数が読めません: ${a}`);
    const from = Number(m[1]), to = Number(m[2] || m[1]);
    for (let r = Math.min(from, to); r <= Math.max(from, to); r++) rows.add(r);
  }
  if (!rows.size) throw new Error('行番号を指定してください（例: npm run compose -- 2-15）');
  if (Object.keys(override).length && rows.size !== 1) throw new Error('--close / --full / --swap は1行だけのときに使えます');
  return { rows: [...rows].sort((a, b) => a - b), override };
}

const brandKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function readRows(rows) {
  const sheets = await getSheetsClient();
  const min = rows[0], max = rows[rows.length - 1];
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: config.google.sheetId,
    range: `${config.google.sheetName}!A${min}:I${max}`
  });
  const values = res.data.values || [];
  return rows.map((r) => {
    const v = values[r - min] || [];
    return { row: r, url: v[0] || '', brand: v[1] || '', note: v[2] || '', category: v[8] || '' };
  });
}

async function logoAt(brand) {
  const width = Math.round((brand.logoWidth700 / 700) * SIZE);
  const file = path.join(ROOT, brand.logo);
  // SVGs are rasterised large first so the fixed-size logo stays sharp.
  const big = await sharp(file, { density: 300 }).resize({ width, kernel: 'lanczos3' }).png().toBuffer();
  return sharp(big).trim({ threshold: 1 }).png().toBuffer();
}

async function composeRow(item, override) {
  const brand = brands[brandKey(item.brand)];
  if (!brand) return { skip: `テンプレート未登録のブランド（${item.brand.trim() || '空欄'}）` };
  const layoutName = CATEGORY_LAYOUTS[item.category.trim()];
  if (!layoutName) return { skip: `カテゴリー「${item.category.trim() || '空欄'}」のルールが未定義` };

  const dir = path.join(config.imagesDir, String(item.row));
  if (!fs.existsSync(dir)) return { skip: '画像フォルダがありません' };

  // 着用画像（Tiffany のバッグ）: gradient background, a model cutout on the right, the main
  // product photo enlarged on the left. The model photo is named per row in rows.json (wear).
  if (brand.layout === 'wearing') {
    const rowPick = rowPicks[item.row];
    const handle = (u) => String(u || '').split('?')[0].replace(/\/+$/, '').split('/').pop();
    if (!rowPick || rowPick.handle !== handle(item.url) || !rowPick.wear) {
      return { skip: `rows.json に${item.row}行目の着用画像（wear）の指定がありません` };
    }
    const wearPath = path.join(dir, override.full || rowPick.wear);
    const mainPath = path.join(dir, override.close || brand.images?.main || '01_main.jpg');
    for (const f of [wearPath, mainPath]) if (!fs.existsSync(f)) return { skip: `${path.basename(f)} がありません` };
    const { background, layers, report } = await wearing.layout({ size: SIZE, model: await cutout(wearPath), product: await cutout(mainPath) });
    const out = path.join(dir, OUTPUT_NAME);
    await sharp(background).composite(layers).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toFile(out);
    return { out, close: path.basename(mainPath), full: path.basename(wearPath), variant: false, report };
  }

  // 単品（靴）: one product photo, upscaled 4x, cut out and placed under the logo.
  if (layoutName === 'product') {
    if (!brand.product) return { skip: `カテゴリー「${item.category.trim()}」のルールが${brand.name}では未定義` };
    const src = path.join(dir, override.full || brand.product.image || '01_main.jpg');
    if (!fs.existsSync(src)) return { skip: `${path.basename(src)} がありません` };
    // Only small shop photos (RICK OWENS 832×1109) need upscaling; large ones (NET-A-PORTER 2000px) are used as they are.
    const { width: srcW } = await sharp(src).metadata();
    const productSrc = srcW < 1400 ? await upscale(src) : src;
    const { layers, report } = await product.layout({ size: SIZE, product: await cutout(productSrc), logo: await logoAt(brand) });
    const out = path.join(dir, OUTPUT_NAME);
    await sharp(path.join(ROOT, brand.product.background || brand.background))
      .flatten({ background: '#ffffff' })
      .flatten({ background: '#ffffff' })
    .resize(SIZE, SIZE, { fit: 'cover', kernel: 'lanczos3' })
      .composite(layers)
      .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
      .toFile(out);
    return { out, close: '-', full: path.basename(src), variant: false, report };
  }
  // カラバリ: same clothing layout, left and right in different colours.
  const variant = /カラバリ/.test(item.note);
  // A brand may name its usual close-up / full-body files (Sister Jane: always 05 / 04).
  // Per-product picks (rows.json) are keyed by row but only used while the row still holds the
  // same product (URL handle), so inserting sheet rows never applies them to another product.
  const handle = (u) => String(u || '').split('?')[0].replace(/\/+$/, '').split('/').pop();
  const rowPick = rowPicks[item.row];
  if (rowPick && rowPick.handle !== handle(item.url)) {
    return { skip: `rows.json の${item.row}行目は別の商品（${rowPick.handle}）の指定です。rows.json を直してください` };
  }
  const picks = { ...(variant ? {} : brand.images || {}), ...(rowPick || {}), ...override };
  const sel = variant ? await selectColorVariant(dir, picks) : await selectClothing(dir, picks);
  if (variant && !override.close && !override.full && (sel.groups || []).length !== 2) {
    return { skip: `カラバリの2色の境目を判定できません（${sel.groups.map((g) => g.join(' ')).join(' / ')}）。--close / --full で指定してください` };
  }
  if (!sel.full || !sel.close) return { skip: `アップ／全身の画像を判定できません（${sel.files.map((x) => `${path.basename(x.f)}:${x.top ? '上端切れ' : '全体'}`).join(', ')}）` };

  // GHOSPELL: the full-body photo is used as it is, a glow hides the seam (layouts/blend.js).
  if (brand.layout === 'blend') {
    // Small shop photos (GHOSPELL 750×1000) are upscaled 4x with Real-ESRGAN before use.
    const [closeSrc, fullSrc] = brand.upscale ? [await upscale(sel.close), await upscale(sel.full)] : [sel.close, sel.full];
    const { background, layers, report } = await blend.layout({
      size: SIZE, fullPath: fullSrc, fullMask: await mask(fullSrc), close: await cutout(closeSrc),
      glow: await sharp(path.join(ROOT, brand.glow), { density: 300 }).png().toBuffer(),
      logo: await logoAt(brand), keepTop: rowPick?.closeKeepTop
    });
    const out = path.join(dir, OUTPUT_NAME);
    await sharp({ create: background }).composite(layers).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toFile(out);
    return { out, close: path.basename(sel.close), full: path.basename(sel.full), variant, report };
  }

  let [close, full, logo] = [await cutout(sel.close), await cutout(sel.full), await logoAt(brand)];
  // closeKeepTop: use only the top part of the cutout as the close-up (e.g. the upper body of a
  // front-facing knee-length shot when the brand's usual close-up is a back or side view).
  if (picks.closeKeepTop && !override.close) {
    const m = await sharp(close).metadata();
    // Two pipelines: sharp runs trim() before extract() within one pipeline.
    const top = await sharp(close).extract({ left: 0, top: 0, width: m.width, height: Math.round(m.height * picks.closeKeepTop) })
      .png().toBuffer();
    close = await sharp(top).trim({ threshold: 1 }).png().toBuffer();
  }
  // closeFlip: mirror the close-up left-right (rows.json), e.g. so the model faces the logo.
  if (picks.closeFlip) close = await sharp(close).flop().png().toBuffer();
  // Close-ups with the face in frame (Sister Jane) are wider than chin-cropped ones: when they do
  // not leave room for the logo at full height, shrink them step by step (down to 80%).
  let placed, closeH = Math.round(SIZE * (picks.closeHeight || brand.closeHeight || 1));
  for (;;) {
    const opts = { closeH, logoCenter: !!brand.logoCenter, closeAlignTop: !!brand.closeAlignTop };
    if (picks.closeMaxCrop || brand.closeMaxCrop) opts.closeMaxCrop = picks.closeMaxCrop || brand.closeMaxCrop;
    if (brand.logoMaxTop) opts.logoMaxTop = brand.logoMaxTop;
    try { placed = await clothing.layout({ size: SIZE, close, full, logo, ...opts }); break; } catch (e) {
      if (e.code !== 'LOGO_NO_ROOM' || !brand.closeShrink || closeH - 14 < SIZE * 0.7) throw e;
      closeH -= 14;
    }
  }
  const { layers, report } = placed;
  report.closeHeightPct = Math.round((closeH / SIZE) * 100);
  const out = path.join(dir, OUTPUT_NAME);
  await sharp(path.join(ROOT, brand.background))
    .flatten({ background: '#ffffff' })
    .resize(SIZE, SIZE, { fit: 'cover', kernel: 'lanczos3' })
    .composite(layers)
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
    .toFile(out);
  return { out, close: path.basename(sel.close), full: path.basename(sel.full), variant, report };
}

(async () => {
  const { rows, override } = parseArgs(process.argv.slice(2));
  const items = await readRows(rows);
  let ok = 0;
  for (const item of items) {
    const t0 = Date.now();
    try {
      const r = await composeRow(item, override);
      if (r.skip) { console.log(`行${item.row}: スキップ - ${r.skip}`); continue; }
      ok++;
      const rep = r.report;
      const notes = [];
      if (rep.fullMovedRight) notes.push(`全身を右へ${rep.fullMovedRight}px`);
      if (rep.fullCroppedPct) notes.push(`全身の見切れ${rep.fullCroppedPct}%`);
      if (rep.closeCroppedPct) notes.push(`アップの見切れ${rep.closeCroppedPct}%`);
      if (rep.modelsOverlap) notes.push('2人が重なり');
      if (rep.closeHeightPct < 100) notes.push(`アップの高さ${rep.closeHeightPct}%`);
      if (rep.keepTop) notes.push(`アップは上から${Math.round(rep.keepTop * 100)}%`);
      if (rep.glowOverModel) notes.push(`ぼかしが全身に${rep.glowOverModel}pxかかる`);
      if (rep.logoTopPct) notes.push(`ロゴ上端${rep.logoTopPct}%`);
      console.log(`行${item.row}: 完了${r.variant ? '（カラバリ）' : ''} アップ=${r.close} 全身=${r.full}${notes.length ? ` (${notes.join('、')})` : ''} ${((Date.now() - t0) / 1000).toFixed(0)}秒 → ${path.relative(ROOT, r.out)}`);
    } catch (e) {
      console.log(`行${item.row}: エラー - ${e.message}`);
    }
  }
  console.log(`\n${ok}/${items.length}行を作成しました`);
})().catch((e) => { console.error(e.message); process.exit(1); });
