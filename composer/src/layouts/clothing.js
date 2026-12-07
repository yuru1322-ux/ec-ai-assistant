// 洋服（基本ルール）: close-up left + full body right, logo between them.
// Rules: docs/template-composition.md「洋服（基本ルール）」. The most important thing is the
// balance between the two models and the logo; small crops are accepted for it.
const sharp = require('sharp');

const RULES = {
  full: {
    margin: 0.01,        // head top / feet just inside the frame
    centerX: 0.80,       // sample position; moved right only when the logo needs room
    maxCrop: 0.02        // up to 2% of the figure may leave the frame (feet, hem, cape edge)
  },
  close: {
    leftMargin: 0.02,    // sleeve ~2% from the left edge
    maxCrop: 0.04        // up to 4% of the figure may leave the frame on the left
  },
  logo: {
    minSide: 0.02,       // air between the logo and each model
    edge: 0.015,         // distance from the canvas edge
    maxTop: 0.20         // the logo stays in the top band
  },
  weight: {              // cost of each compromise; the cheapest layout wins
    moveFull: 1,         // per px the full body moves right of its sample position
    moveClose: 0.5,      // per px the close-up moves left of its sample position
    cropFull: 4000,      // per 1.0 of the full body cropped (2% → 80)
    cropClose: 4000,
    modelOverlap: 0.02,  // per px² of the two models overlapping (row-wise estimate)
    logoTop: 0.5         // per px the logo sits lower
  }
};

const resizeH = (buf, h) => sharp(buf).resize({ height: h, kernel: 'lanczos3' }).png().toBuffer();

async function profile(buf) {
  const { data, info } = await sharp(buf).extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const minX = new Int32Array(h).fill(-1), maxX = new Int32Array(h).fill(-1);
  const cum = new Float64Array(w + 1);
  const col = new Float64Array(w);
  let total = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[y * w + x] < 25) continue;
    if (minX[y] < 0) minX[y] = x;
    maxX[y] = x; col[x]++; total++;
  }
  for (let x = 0; x < w; x++) cum[x + 1] = cum[x] + col[x];
  return { w, h, minX, maxX, cum, total };
}

/**
 * @param {object} p
 * @param {number} p.size     canvas size (px)
 * @param {Buffer} p.close    close-up cutout (RGBA, trimmed)
 * @param {Buffer} p.full     full-body cutout (RGBA, trimmed)
 * @param {Buffer} p.logo     logo at its fixed size (RGBA, trimmed)
 * @param {number} [p.closeH] close-up height (px); defaults to the full canvas height
 * @param {boolean} [p.logoCenter] keep the logo at the horizontal centre of the canvas
 * @param {boolean} [p.closeAlignTop] a shorter close-up keeps its head on the canvas top instead of the bottom edge
 * @param {number} [p.closeMaxCrop] share of the close-up allowed off the left edge
 * @param {number} [p.logoMaxTop] lowest logo position (share of the canvas height)
 * @returns {{ layers: object[], report: object }}
 */
async function layout({ size: S, close, full, logo, closeH = S, logoCenter = false, closeAlignTop = false, closeMaxCrop = RULES.close.maxCrop, logoMaxTop = RULES.logo.maxTop }) {
  const px = (f) => Math.round(f * S);
  const W = RULES.weight;

  const fTop = px(RULES.full.margin);
  const fullR = await resizeH(full, S - 2 * fTop);
  // Close-up: source top on the canvas top at full height. A shorter close-up (closeH < S) sits
  // on the bottom edge, leaving its top free (used for waist-up shots with the face in frame).
  const closeR = await resizeH(close, closeH);
  const cTop = closeAlignTop ? 0 : S - closeH;
  const fp = await profile(fullR), cp = await profile(closeR);
  const { width: lw, height: lh } = await sharp(logo).metadata();
  const side = px(RULES.logo.minSide), edge = px(RULES.logo.edge);

  const fIdeal = px(RULES.full.centerX) - Math.round(fp.w / 2);
  const cIdeal = px(RULES.close.leftMargin);
  const cropRight = (left) => Math.max(0, fp.total - fp.cum[Math.max(0, Math.min(fp.w, S - left))]) / fp.total;
  const cropLeft = (left) => (left >= 0 ? 0 : cp.cum[Math.min(cp.w, -left)] / cp.total);
  const closeRight = (y, cx) => {
    const r = y - cTop;
    return r >= 0 && r < cp.h && cp.maxX[r] >= 0 ? cp.maxX[r] + cx : -Infinity;
  };
  const fullLeft = (y, fx) => {
    const r = y - fTop;
    return r >= 0 && r < fp.h && fp.minX[r] >= 0 ? fp.minX[r] + fx : Infinity;
  };

  let best = null;
  // A close-up wider than the canvas gap starts already cropped; the search still bounds it.
  for (let fx = Math.min(fIdeal, S - fp.w); cropRight(fx) <= RULES.full.maxCrop; fx += 4) {
    for (let cx = cIdeal; cropLeft(cx) <= closeMaxCrop; cx -= 4) {
      let overlap = 0;
      for (let y = 0; y < S; y++) overlap += Math.max(0, Math.min(closeRight(y, cx), S) - Math.max(fullLeft(y, fx), 0));
      // Highest spot in the top band where the logo fits between the two with air on both
      // sides, centred in that gap.
      let logoPos = null;
      for (let y = edge; y <= px(logoMaxTop); y += 2) {
        let L = edge, R = S - edge;
        for (let r = y; r < y + lh; r++) { L = Math.max(L, closeRight(r, cx)); R = Math.min(R, fullLeft(r, fx)); }
        if (logoCenter) {
          // Fixed at the horizontal centre of the canvas, still clear of both models.
          const x = Math.round((S - lw) / 2);
          if (x - L >= side && R - (x + lw) >= side) { logoPos = { x, y, air: Math.min(x - L, R - x - lw) }; break; }
        } else if (R - L - lw >= 2 * side) { logoPos = { x: Math.round((L + R - lw) / 2), y, air: Math.round((R - L - lw) / 2) }; break; }
      }
      if (!logoPos) continue;
      const cost = W.moveFull * Math.max(0, fx - fIdeal) + W.moveClose * (cIdeal - cx)
        + W.cropFull * cropRight(fx) + W.cropClose * cropLeft(cx)
        + W.modelOverlap * overlap + W.logoTop * logoPos.y;
      if (!best || cost < best.cost) best = { fx, cx, logoPos, cost, overlap };
    }
  }
  if (!best) {
    const err = new Error('ロゴを2人のあいだに収められません（許容範囲の見切れ内では無理）');
    err.code = 'LOGO_NO_ROOM';
    throw err;
  }

  const { fx, cx, logoPos } = best;
  const cutR = Math.max(0, fx + fp.w - S), cutL = Math.max(0, -cx);
  const fullIn = await sharp(fullR).extract({ left: 0, top: 0, width: fp.w - cutR, height: fp.h }).png().toBuffer();
  const closeIn = await sharp(closeR).extract({ left: cutL, top: 0, width: cp.w - cutL, height: cp.h }).png().toBuffer();

  return {
    layers: [
      { input: fullIn, left: fx, top: fTop },
      { input: closeIn, left: Math.max(cx, 0), top: cTop }, // close-up in front (HOBBS sample)
      { input: logo, left: logoPos.x, top: logoPos.y }   // logo always on top
    ],
    report: {
      fullMovedRight: Math.max(0, fx - fIdeal),
      fullCroppedPct: +(cropRight(fx) * 100).toFixed(2),
      closeCroppedPct: +(cropLeft(cx) * 100).toFixed(2),
      modelsOverlap: best.overlap,
      logo: logoPos
    }
  };
}

module.exports = { layout, RULES };
