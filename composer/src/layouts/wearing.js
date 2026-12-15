// 着用画像レイアウト（テンプレート素材のないブランド：Tiffany のバッグ）
//
// 見本: ユーザー提供（2026-12-15）。
//   背景：左から灰色がかかり、右へ明るくなるグラデーション
//   右：着用モデルの切り抜き。頭を上端の少し下に置き、脚は下で見切れる大きさ
//   左寄り：拡大したメインの商品画像（影付き）。モデルより手前
const sharp = require('sharp');

const RULES = {
  bgLeft: [150, 150, 150], // 左端の灰色
  bgRight: [236, 236, 236], // 右側の明るい灰色
  bgFadeEnd: 0.8, // ここから右は bgRight のまま
  modelTop: 0.015, // モデルの頭の位置
  modelHeight: 1.25, // モデル全身の高さ（画面比、1を超えた分は下で見切れる）
  modelCenterX: 0.8,
  productLeft: 0.03,
  productMaxWidth: 0.72,
  productMaxHeight: 0.9,
  productBottom: 0.95,
  shadow: { dx: 0.008, dy: 0.012, blur: 18, opacity: 0.35 }
};

function gradient(size) {
  const [l, r] = [RULES.bgLeft, RULES.bgRight];
  const row = Buffer.alloc(size * 3);
  for (let x = 0; x < size; x++) {
    const t = Math.min(1, x / (size * RULES.bgFadeEnd));
    const e = t * t * (3 - 2 * t); // smoothstep
    for (let c = 0; c < 3; c++) row[x * 3 + c] = Math.round(l[c] + (r[c] - l[c]) * e);
  }
  const buf = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y++) row.copy(buf, y * size * 3);
  return sharp(buf, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
}

async function layout({ size, model, product }) {
  const layers = [];

  // Model: scaled to the full-body height, cropped by the canvas at the bottom.
  const mm = await sharp(model).metadata();
  const mh = Math.round(size * RULES.modelHeight);
  const mw = Math.round((mm.width * mh) / mm.height);
  let modelImg = await sharp(model).resize(mw, mh, { kernel: 'lanczos3' }).png().toBuffer();
  const mTop = Math.round(size * RULES.modelTop);
  let mLeft = Math.round(size * RULES.modelCenterX - mw / 2);
  // Keep the model inside the right edge; crop what falls below the canvas.
  if (mLeft + mw > size) mLeft = size - mw;
  const visibleH = Math.min(mh, size - mTop);
  modelImg = await sharp(modelImg).extract({ left: 0, top: 0, width: mw, height: visibleH }).png().toBuffer();
  layers.push({ input: modelImg, left: mLeft, top: mTop });

  // Product: largest size inside the box, left-aligned, bottom at productBottom.
  const pm = await sharp(product).metadata();
  const scale = Math.min((size * RULES.productMaxWidth) / pm.width, (size * RULES.productMaxHeight) / pm.height);
  const pw = Math.round(pm.width * scale);
  const ph = Math.round(pm.height * scale);
  const productImg = await sharp(product).resize(pw, ph, { kernel: 'lanczos3' }).png().toBuffer();
  const pLeft = Math.round(size * RULES.productLeft);
  const pTop = Math.round(size * RULES.productBottom) - ph;

  const s = RULES.shadow;
  const alpha = await sharp(productImg).extractChannel(3).raw().toBuffer();
  for (let i = 0; i < alpha.length; i++) alpha[i] = Math.round(alpha[i] * s.opacity);
  const pad = s.blur * 3;
  const shadow = await sharp({ create: { width: pw, height: ph, channels: 3, background: { r: 0, g: 0, b: 0 } } })
    .joinChannel(alpha, { raw: { width: pw, height: ph, channels: 1 } })
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .blur(s.blur)
    .png()
    .toBuffer();
  const sx = pLeft + Math.round(size * s.dx) - pad;
  const sy = pTop + Math.round(size * s.dy) - pad;
  const sm = await sharp(shadow).metadata();
  const cut = { left: Math.max(0, -sx), top: Math.max(0, -sy) };
  const shadowFit = await sharp(shadow).extract({
    left: cut.left, top: cut.top,
    width: Math.min(sm.width - cut.left, size - Math.max(0, sx)),
    height: Math.min(sm.height - cut.top, size - Math.max(0, sy))
  }).png().toBuffer();
  layers.push({ input: shadowFit, left: Math.max(0, sx), top: Math.max(0, sy) });
  layers.push({ input: productImg, left: pLeft, top: pTop });

  return {
    background: await gradient(size),
    layers,
    report: { productWidthPct: Math.round((pw / size) * 100), productHeightPct: Math.round((ph / size) * 100) }
  };
}

module.exports = { layout, RULES };
