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
const { cutout } = require('./cutout');
const { selectClothing, selectColorVariant } = require('./select');
const clothing = require('./layouts/clothing');

const SIZE = 1400;
const OUTPUT_NAME = 'template_01.jpg';
// シートI列（カテゴリー）→ レイアウト。ルールが決まったものだけ追加する。
const CATEGORY_LAYOUTS = { 'アパレル': 'clothing' };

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
    return { row: r, brand: v[1] || '', note: v[2] || '', category: v[8] || '' };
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
  // カラバリ: same clothing layout, left and right in different colours.
  const variant = /カラバリ/.test(item.note);
  // A brand may name its usual close-up / full-body files (Sister Jane: always 05 / 04).
  const picks = { ...(variant ? {} : brand.images || {}), ...override };
  const sel = variant ? await selectColorVariant(dir, picks) : await selectClothing(dir, picks);
  if (variant && !override.close && !override.full && (sel.groups || []).length !== 2) {
    return { skip: `カラバリの2色の境目を判定できません（${sel.groups.map((g) => g.join(' ')).join(' / ')}）。--close / --full で指定してください` };
  }
  if (!sel.full || !sel.close) return { skip: `アップ／全身の画像を判定できません（${sel.files.map((x) => `${path.basename(x.f)}:${x.top ? '上端切れ' : '全体'}`).join(', ')}）` };

  const [close, full, logo] = [await cutout(sel.close), await cutout(sel.full), await logoAt(brand)];
  // Close-ups with the face in frame (Sister Jane) are wider than chin-cropped ones: when they do
  // not leave room for the logo at full height, shrink them step by step (down to 80%).
  let placed, closeH = SIZE;
  for (;;) {
    try { placed = await clothing.layout({ size: SIZE, close, full, logo, closeH }); break; } catch (e) {
      if (e.code !== 'LOGO_NO_ROOM' || !brand.closeShrink || closeH - 14 < SIZE * 0.8) throw e;
      closeH -= 14;
    }
  }
  const { layers, report } = placed;
  report.closeHeightPct = Math.round((closeH / SIZE) * 100);
  const out = path.join(dir, OUTPUT_NAME);
  await sharp(path.join(ROOT, brand.background))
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
      console.log(`行${item.row}: 完了${r.variant ? '（カラバリ）' : ''} アップ=${r.close} 全身=${r.full}${notes.length ? ` (${notes.join('、')})` : ''} ${((Date.now() - t0) / 1000).toFixed(0)}秒 → ${path.relative(ROOT, r.out)}`);
    } catch (e) {
      console.log(`行${item.row}: エラー - ${e.message}`);
    }
  }
  console.log(`\n${ok}/${items.length}行を作成しました`);
})().catch((e) => { console.error(e.message); process.exit(1); });
