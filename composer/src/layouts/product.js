// 単品レイアウト（靴など、モデルのいない商品写真1枚）
//
// 見本: ユーザー提供の RICK OWENS ブーツ（2026-12-15）。
//   ロゴ：上部中央（上端が画面の約8%）
//   商品：ロゴの下から下端の少し上まで、画面の幅の約87%に収まる最大の大きさ。
//         底を下から5%の位置に揃え、横方向は中央。
const sharp = require('sharp');

const RULES = {
  logoTop: 0.075, // ロゴ上端（画面比）
  logoGap: 0.04, // ロゴ下端と商品上端の間隔
  maxWidth: 0.87, // 商品の最大幅
  bottom: 0.95 // 商品の底の位置
};

async function layout({ size, product, logo }) {
  const lm = await sharp(logo).metadata();
  const logoLeft = Math.round((size - lm.width) / 2);
  const logoTop = Math.round(size * RULES.logoTop);

  const pm = await sharp(product).metadata();
  const boxTop = logoTop + lm.height + Math.round(size * RULES.logoGap);
  const boxBottom = Math.round(size * RULES.bottom);
  const scale = Math.min((size * RULES.maxWidth) / pm.width, (boxBottom - boxTop) / pm.height);
  const w = Math.round(pm.width * scale);
  const h = Math.round(pm.height * scale);
  const img = await sharp(product).resize(w, h, { kernel: 'lanczos3' }).png().toBuffer();

  return {
    layers: [
      { input: img, left: Math.round((size - w) / 2), top: boxBottom - h },
      { input: logo, left: logoLeft, top: logoTop }
    ],
    report: { productWidthPct: Math.round((w / size) * 100), productHeightPct: Math.round((h / size) * 100) }
  };
}

module.exports = { layout, RULES };
