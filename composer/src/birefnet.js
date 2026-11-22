// Background removal with BiRefNet (MIT) via onnxruntime-node.
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const ort = require('onnxruntime-node');

const MODEL = path.join(__dirname, '..', 'models', 'birefnet.onnx');
const N = 1024;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
let sessionPromise;

function session() {
  if (!fs.existsSync(MODEL)) {
    throw new Error(`背景透過モデルがありません: ${MODEL}\n  cd composer && npm run model:download を実行してください`);
  }
  sessionPromise ||= ort.InferenceSession.create(MODEL);
  return sessionPromise;
}

// Returns an RGBA PNG (longest side <= maxSide) with the background transparent.
async function removeBg(input, maxSide = 3000) {
  const { data: rgb, info } = await sharp(input)
    .resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const raw = { width: info.width, height: info.height, channels: 3 };
  const small = await sharp(rgb, { raw }).resize(N, N, { fit: 'fill' }).raw().toBuffer();

  const tensor = new Float32Array(3 * N * N);
  for (let i = 0; i < N * N; i++) {
    for (let c = 0; c < 3; c++) tensor[c * N * N + i] = (small[i * 3 + c] / 255 - MEAN[c]) / STD[c];
  }
  const s = await session();
  const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', tensor, [1, 3, N, N]) });
  const logits = out[s.outputNames[0]].data;
  const mask = Buffer.alloc(N * N);
  for (let i = 0; i < N * N; i++) mask[i] = Math.round(255 / (1 + Math.exp(-logits[i])));

  // extractChannel(0): a resized single-channel raw image otherwise comes back as 3 channels.
  const alpha = await sharp(mask, { raw: { width: N, height: N, channels: 1 } })
    .resize(info.width, info.height, { fit: 'fill' }).extractChannel(0).png().toBuffer();
  return sharp(rgb, { raw }).joinChannel(alpha).png().toBuffer();
}

module.exports = { removeBg };
