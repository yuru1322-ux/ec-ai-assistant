// 画像だけを取り直す（シートには一切書き込まない・OpenAI も呼ばない）
//
//   node scripts/fetch-images.js 24-31
//   node scripts/fetch-images.js 24 27
//
// ステータスが「完了」の行は npm start がスキップするため、画像フォルダが失われた行
// （シートへの行挿入で images/{行} がずれた場合など）の画像だけを取り直すのに使う。
// パイプラインと同じく、N列にURLがあればN列のページ、なければA列のページから取得する。
// 保存先は images/{行番号}/ で、フォルダの中身は取得前に消える（パイプラインと同じ）。
// シートは spreadsheets.values.get でA〜N列を読むだけ。
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
process.chdir(ROOT); // config.js loads .env from the working directory

const { chromium } = require('playwright');
const config = require('../src/config');
const { getSheetsClient } = require('../src/sheets');
const { scrapeImagesFromUrl } = require('../src/scraper');
const { downloadImages } = require('../src/images');

const PAUSE_MS = 3000; // one product at a time, with a pause between pages

function parseRows(argv) {
  const rows = new Set();
  for (const a of argv) {
    const m = a.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) throw new Error(`引数が読めません: ${a}`);
    const from = Number(m[1]), to = Number(m[2] || m[1]);
    for (let r = Math.min(from, to); r <= Math.max(from, to); r++) rows.add(r);
  }
  if (!rows.size) throw new Error('行番号を指定してください（例: node scripts/fetch-images.js 24-31）');
  const list = [...rows].sort((a, b) => a - b);
  if (list[0] < 2) throw new Error('2行目以降を指定してください');
  return list;
}

(async () => {
  const rows = parseRows(process.argv.slice(2));
  const sheets = await getSheetsClient();
  const min = rows[0], max = rows[rows.length - 1];
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: config.google.sheetId,
    range: `${config.google.sheetName}!A${min}:N${max}`
  });
  const values = res.data.values || [];

  const browser = await chromium.launch({ headless: config.browser.headless });
  let ok = 0;
  try {
    for (const [i, row] of rows.entries()) {
      const v = values[row - min] || [];
      const aUrl = String(v[0] || '').trim();
      const nUrl = String(v[13] || '').trim();
      const url = nUrl || aUrl;
      if (!url) { console.log(`行${row}: スキップ - URLがありません`); continue; }
      if (i > 0) await new Promise((r) => setTimeout(r, PAUSE_MS));

      const page = await browser.newPage();
      page.setDefaultTimeout(config.browser.timeoutMs);
      try {
        const sources = await scrapeImagesFromUrl(page, url);
        if (!sources.length) { console.log(`行${row}: 画像が見つかりません（${nUrl ? 'N列' : 'A列'} ${url}）`); continue; }
        const saved = await downloadImages(page, sources, String(v[1] || ''), '', row);
        ok++;
        console.log(`行${row}: ${saved.length}枚保存（${nUrl ? 'N列' : 'A列'}）${saved.map((p) => path.basename(p)).join(' ')}`);
      } catch (e) {
        console.log(`行${row}: エラー - ${e.message}`);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${ok}/${rows.length}行の画像を取得しました`);
})().catch((e) => { console.error(e.message); process.exit(1); });
