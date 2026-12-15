// GHOSPELL: the full-body photo as it is (its own wall and floor) on the right, a white glow
// over the seam, and the enlarged close-up cutout on the left. Layers, bottom to top:
// full-body photo → glow → close-up → logo (horizontal centre).
// Rules: docs/template-composition.md「GHOSPELL（洋服）」.
const sharp = require('sharp');

const RULES = {
  fullCenterX: 0.80,     // the right model's centre
  fullMargin: 0.005,     // head top / feet this close to the top / bottom edge
  fullRightMargin: 0.01, // the right model stays inside the frame
  glowHeight: 1.2,       // glow drawn taller than the canvas so its top/bottom fade stays outside
  glowEndAlpha: 20,      // the glow has faded to this alpha where the right model starts
  glowSeamAlpha: 245,    // the glow is at least this opaque over the photo's left edge
  logoTop: 0.10,         // preferred logo top (sample image), searched within logoTopRange
  logoTopRange: [0.05, 0.18],
  logoAir: 0.02,         // air between the logo and each model
  keepTops: [0.45, 0.50, 0.55, 0.62, 0.70, 0.80, 0.90, 1.0], // most enlarged first (0.45 = head to waist)
  closeMaxCrop: 0.30     // share of the close-up allowed off the left edge
};

async function alphaRows(buf) {
  // RGBA → its alpha; a single-channel mask (cutout.mask) is the alpha itself.
  const m = await sharp(buf).metadata();
  const { data, info } = await sharp(buf).extractChannel(m.hasAlpha ? m.channels - 1 : 0).raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

function rowSpans({ data, w, h }, thr = 25) {
  const minX = new Int32Array(h).fill(-1), maxX = new Int32Array(h).fill(-1);
  const col = new Float64Array(w);
  let total = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[y * w + x] < thr) continue;
    if (minX[y] < 0) minX[y] = x;
    maxX[y] = x; col[x]++; total++;
  }
  const cum = new Float64Array(w + 1);
  for (let x = 0; x < w; x++) cum[x + 1] = cum[x] + col[x];
  return { w, h, minX, maxX, cum, total };
}

/**
 * @param {object} p
 * @param {number} p.size        canvas size
 * @param {string} p.fullPath    full-body photo (used as is)
 * @param {Buffer} p.fullMask    its subject alpha at the photo's size (cutout.mask)
 * @param {Buffer} p.close       close-up cutout (trimmed RGBA)
 * @param {Buffer} p.glow        glow image (RGBA)
 * @param {Buffer} p.logo        logo at its fixed size (trimmed RGBA)
 * @param {number} [p.keepTop]   fixed share of the close-up cutout to keep (else searched)
 */
async function layout({ size: S, fullPath, fullMask, close, glow, logo, keepTop }) {
  const px = (f) => Math.round(f * S);

  // Right: the photo enlarged until the model's head and feet touch the top and bottom edges
  // (sample image), the model's centre at 80% (kept inside the frame).
  const { width: pw, height: ph } = await sharp(fullPath).metadata();
  const pm = rowSpans(await alphaRows(await sharp(fullMask).resize(pw, ph, { fit: 'fill' }).png().toBuffer()));
  let mT = -1, mB = -1;
  for (let y = 0; y < ph; y++) if (pm.minX[y] >= 0 && pm.maxX[y] - pm.minX[y] >= 2) { if (mT < 0) mT = y; mB = y; }
  const k = (S - 2 * px(RULES.fullMargin)) / (mB - mT + 1);
  const PW = Math.round(pw * k), PH = Math.round(ph * k);
  // The photo must still cover the canvas from top to bottom.
  const ty = Math.min(0, Math.max(S - PH, px(RULES.fullMargin) - Math.round(mT * k)));
  const maskS = await sharp(fullMask).resize(PW, PH, { fit: 'fill' }).extract({ left: 0, top: -ty, width: PW, height: S }).png().toBuffer();
  const fm = rowSpans(await alphaRows(maskS));
  let mL = Infinity, mR = -1;
  for (let y = 0; y < S; y++) if (fm.minX[y] >= 0) { mL = Math.min(mL, fm.minX[y]); mR = Math.max(mR, fm.maxX[y]); }
  let fx = px(RULES.fullCenterX) - Math.round((mL + mR) / 2);
  fx = Math.min(fx, S - px(RULES.fullRightMargin) - mR);
  const cutL = Math.max(0, -fx);
  const fullIn = await sharp(fullPath).resize(PW, PH, { fit: 'fill', kernel: 'lanczos3' })
    .extract({ left: cutL, top: -ty, width: Math.min(PW - cutL, S - Math.max(0, fx)), height: S }).toBuffer();
  const modelLeft = fx + mL;

  // Glow: faded out where the right model starts, but still opaque over the photo's left edge.
  const gH = Math.round(S * RULES.glowHeight);
  const glowR = await sharp(glow).resize({ height: gH }).png().toBuffer();
  const g = await alphaRows(glowR);
  const mid = Math.round(g.h / 2);
  const ga = (x) => g.data[mid * g.w + x];
  let fadeEnd = g.w - 1, seamEnd = 0;
  for (let x = g.w - 1; x >= 0; x--) if (ga(x) >= RULES.glowEndAlpha) { fadeEnd = x; break; }
  for (let x = g.w - 1; x >= 0; x--) if (ga(x) >= RULES.glowSeamAlpha) { seamEnd = x; break; }
  let gx = modelLeft - fadeEnd;
  let glowOverModel = 0;
  if (fx > 0 && fx - gx > seamEnd) { glowOverModel = fx - seamEnd - gx; gx = fx - seamEnd; } // hide the seam first
  const gTop = Math.round((gH - S) / 2);
  const gl = Math.max(0, -gx);
  const glowIn = await sharp(glowR).extract({ left: gl, top: gTop, width: Math.min(g.w - gl, S - Math.max(0, gx)), height: S }).png().toBuffer();

  // Logo at the horizontal centre; the close-up is enlarged as far as the logo allows.
  const { width: lw, height: lh } = await sharp(logo).metadata();
  const lx = Math.round((S - lw) / 2), air = px(RULES.logoAir);
  const clearOfFull = (y0) => {
    for (let y = y0; y < y0 + lh; y++) { const r = fm.minX[y]; if (r >= 0 && fx + r < lx + lw + air) return false; }
    return true;
  };
  const cm = await sharp(close).metadata();
  const tops = keepTop ? [keepTop] : RULES.keepTops;
  const ys = [];
  for (let y = px(RULES.logoTopRange[0]); y <= px(RULES.logoTopRange[1]); y += 2) ys.push(y);
  ys.sort((a, b) => Math.abs(a - px(RULES.logoTop)) - Math.abs(b - px(RULES.logoTop)));
  let best = null;
  for (const kt of tops) {
    const part = await sharp(await sharp(close).extract({ left: 0, top: 0, width: cm.width, height: Math.round(cm.height * kt) }).png().toBuffer())
      .trim({ threshold: 1 }).png().toBuffer();
    const closeR = await sharp(part).resize({ height: S, kernel: 'lanczos3' }).png().toBuffer();
    const cp = rowSpans(await alphaRows(closeR));
    for (let cx = 0; cp.cum[Math.min(cp.w, -cx)] / cp.total <= RULES.closeMaxCrop; cx -= 4) {
      const y = ys.find((y0) => {
        if (!clearOfFull(y0)) return false;
        for (let y = y0; y < y0 + lh; y++) if (cp.maxX[y] >= 0 && cp.maxX[y] + cx > lx - air) return false;
        return true;
      });
      if (y !== undefined) { best = { kt, cx, y, closeR, cp }; break; }
    }
    if (best) break;
  }
  if (!best) {
    const err = new Error('ロゴを中央に置ける配置が見つかりません（左のアップを等倍・左30%はみ出しまで試しました）');
    err.code = 'LOGO_NO_ROOM';
    throw err;
  }
  const cut = Math.max(0, -best.cx);
  const closeIn = await sharp(best.closeR).extract({ left: cut, top: 0, width: Math.min(best.cp.w - cut, S), height: S }).png().toBuffer();

  return {
    background: { width: S, height: S, channels: 3, background: '#ffffff' },
    layers: [
      { input: fullIn, left: Math.max(0, fx), top: 0 },
      { input: glowIn, left: Math.max(0, gx), top: 0 },
      { input: closeIn, left: 0, top: 0 },
      { input: logo, left: lx, top: best.y }
    ],
    report: {
      keepTop: best.kt,
      closeCroppedPct: +((best.cp.cum[Math.min(best.cp.w, cut)] / best.cp.total) * 100).toFixed(1),
      glowOverModel,
      logoTopPct: +((best.y / S) * 100).toFixed(1)
    }
  };
}

module.exports = { layout, RULES };
