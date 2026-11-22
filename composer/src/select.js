// Picks which downloaded images to use, without relying on fixed file numbers
// (self-portrait puts the close-up at 03, 04 or 05 depending on the product).
//   full body : first image whose subject does NOT touch the top edge (whole head visible)
//   close-up  : first image whose subject DOES touch the top edge (cropped at the chin/lips)
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const SOURCE = /^\d{2}_(main|sub)\.(jpe?g|png|webp)$/i;

function listSources(dir) {
  return fs.readdirSync(dir).filter((f) => SOURCE.test(f)).sort().map((f) => path.join(dir, f));
}

// Studio shots sit on a plain light background: compare the top strip with the corner colour.
// Which edges the subject reaches. A detail shot (e.g. self-portrait row 13 `03_sub`, chest to
// waist filling the frame) reaches a side edge; a usable close-up leaves background at both sides.
async function edges(file) {
  const W = 300;
  const { data, info } = await sharp(file).resize({ width: W }).removeAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const at = (x, y) => { const i = (y * width + x) * 3; return [data[i], data[i + 1], data[i + 2]]; };
  const corner = [0, 1, 2].map((c) => (at(1, 1)[c] + at(width - 2, 1)[c]) / 2);
  const differs = (x, y) => {
    const p = at(x, y);
    return Math.hypot(p[0] - corner[0], p[1] - corner[1], p[2] - corner[2]) > 40;
  };
  const band = (x0, x1, y0, y1) => {
    let d = 0, n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { if (differs(x, y)) d++; n++; }
    return d / n;
  };
  const strip = Math.max(2, Math.round(Math.min(width, height) * 0.015));
  return {
    top: band(Math.round(width * 0.2), Math.round(width * 0.8), 0, strip) > 0.03,
    // Left/right: the upper half only, where arms and hems rarely reach the frame edge.
    left: band(0, strip, Math.round(height * 0.1), Math.round(height * 0.5)) > 0.3,
    right: band(width - strip, width, Math.round(height * 0.1), Math.round(height * 0.5)) > 0.3
  };
}

async function selectClothing(dir, override = {}) {
  const files = listSources(dir);
  const flags = [];
  for (const f of files) flags.push({ f, ...(await edges(f)) });
  const pick = (name) => (name ? path.join(dir, name) : null);
  const full = pick(override.full) || flags.find((x) => !x.top)?.f;
  const close = pick(override.close) || flags.find((x) => x.top && !x.left && !x.right)?.f;
  return { full, close, files: flags };
}

// カラバリ（2色）: the second colour's images follow the first colour's, each set starting with
// full-body shots (row 9: 01–05 navy, 06–10 cream). A new set starts where a full-body image
// follows a close-up. Left = colour 1 close-up, right = colour 2 full body (HOBBS sample);
// `swap` puts colour 2 on the left instead.
async function selectColorVariant(dir, override = {}) {
  const files = listSources(dir);
  const flags = [];
  for (const f of files) flags.push({ f, ...(await edges(f)) });
  const groups = [[]];
  flags.forEach((x, i) => {
    if (i > 0 && !x.top && flags[i - 1].top) groups.push([]);
    groups[groups.length - 1].push(x);
  });
  const pick = (name) => (name ? path.join(dir, name) : null);
  const closeOf = (g) => g?.find((x) => x.top && !x.left && !x.right)?.f;
  const fullOf = (g) => g?.find((x) => !x.top)?.f;
  const [a, b] = override.swap ? [groups[1], groups[0]] : [groups[0], groups[1]];
  return {
    close: pick(override.close) || closeOf(a),
    full: pick(override.full) || fullOf(b),
    groups: groups.map((g) => g.map((x) => path.basename(x.f))),
    files: flags
  };
}

module.exports = { selectClothing, selectColorVariant };
