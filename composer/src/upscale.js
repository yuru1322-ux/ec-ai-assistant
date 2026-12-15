// 4x super-resolution with Real-ESRGAN x4plus (BSD-3-Clause; ONNX export
// julienkay/Real-ESRGAN-onnx) via onnxruntime-node. For shops that only publish small photos
// (GHOSPELL: 750×1000), so the enlarged close-up does not look soft.
// Runs in overlapping tiles to keep memory low; results are cached by source content.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const ort = require('onnxruntime-node');

const MODEL = path.join(__dirname, '..', 'models', 'realesrgan-x4plus.onnx');
const CACHE_DIR = path.join(__dirname, '..', 'cache');
const SCALE = 4;
const TILE = 256;  // input tile size
const PAD = 16;    // overlap on each side, cropped off after upscaling
let sessionPromise;

function session() {
  if (!fs.existsSync(MODEL)) {
    throw new Error(`超解像モデルがありません: ${MODEL}\n  cd composer && npm run model:download を実行してください`);
  }
  sessionPromise ||= ort.InferenceSession.create(MODEL);
  return sessionPromise;
}

async function runTile(s, rgb, W, x0, y0, w, h) {
  const t = new Float32Array(3 * w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((y0 + y) * W + (x0 + x)) * 3;
    for (let c = 0; c < 3; c++) t[c * w * h + y * w + x] = rgb[i + c] / 255;
  }
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', t, [1, 3, h, w]) });
  return out[s.outputNames[0]].data; // [1, 3, 4h, 4w]
}

// Returns the path of a PNG of the source photo at 4x its size (in composer/cache/).
async function upscale(srcPath) {
  const hash = crypto.createHash('sha1').update(fs.readFileSync(srcPath)).digest('hex');
  const cached = path.join(CACHE_DIR, `${hash}.x4.png`);
  if (fs.existsSync(cached)) return cached;

  const { data: rgb, info } = await sharp(srcPath).removeAlpha().toColourspace('srgb').raw()
    .toBuffer({ resolveWithObject: true });
  const { width: W, height: H } = info;
  const OW = W * SCALE, OH = H * SCALE;
  const out = Buffer.alloc(OW * OH * 3);
  const s = await session();
  for (let ty = 0; ty < H; ty += TILE) for (let tx = 0; tx < W; tx += TILE) {
    const x0 = Math.max(0, tx - PAD), y0 = Math.max(0, ty - PAD);
    const x1 = Math.min(W, tx + TILE + PAD), y1 = Math.min(H, ty + TILE + PAD);
    const w = x1 - x0, h = y1 - y0;
    const res = await runTile(s, rgb, W, x0, y0, w, h);
    const ow = w * SCALE, oh = h * SCALE, plane = ow * oh;
    // Keep only the tile's own area (without the overlap).
    const kx0 = (tx - x0) * SCALE, ky0 = (ty - y0) * SCALE;
    const kw = (Math.min(W, tx + TILE) - tx) * SCALE, kh = (Math.min(H, ty + TILE) - ty) * SCALE;
    for (let y = 0; y < kh; y++) for (let x = 0; x < kw; x++) {
      const src = (ky0 + y) * ow + (kx0 + x);
      const dst = ((ty * SCALE + y) * OW + (tx * SCALE + x)) * 3;
      for (let c = 0; c < 3; c++) {
        const v = res[c * plane + src] * 255;
        out[dst + c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
      }
    }
  }
  const png = await sharp(out, { raw: { width: OW, height: OH, channels: 3 } }).png().toBuffer();
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(cached, png);
  return cached;
}

module.exports = { upscale };
