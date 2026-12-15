// Downloads the models into composer/models/. Run once: npm run model:download
//   birefnet.onnx           BiRefNet (MIT, ~970MB): background removal
//   realesrgan-x4plus.onnx  Real-ESRGAN x4plus (BSD-3-Clause, ~34MB): 4x upscaling of small shop photos
const fs = require('fs');
const path = require('path');
const https = require('https');

const MODELS = [
  { url: 'https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/main/onnx/model.onnx', file: 'birefnet.onnx' },
  { url: 'https://huggingface.co/julienkay/Real-ESRGAN-onnx/resolve/main/onnx/RealESRGAN_x4plus.onnx', file: 'realesrgan-x4plus.onnx' }
];

function download(url, dest) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        download(new URL(res.headers.location, url).toString(), dest).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`ダウンロード失敗: HTTP ${res.statusCode} ${url}`));
        return;
      }
      const total = Number(res.headers['content-length'] || 0);
      let done = 0;
      const tmp = `${dest}.part`;
      const out = fs.createWriteStream(tmp);
      res.on('data', (chunk) => {
        done += chunk.length;
        if (total) process.stdout.write(`\r${path.basename(dest)} ${((done / total) * 100).toFixed(1)}%`);
      });
      res.pipe(out);
      out.on('finish', () => {
        fs.renameSync(tmp, dest);
        console.log(`\n保存しました: ${dest}`);
        resolve();
      });
    }).on('error', reject);
  });
}

(async () => {
  for (const m of MODELS) {
    const dest = path.join(__dirname, '..', 'models', m.file);
    if (fs.existsSync(dest)) { console.log(`既にあります: ${dest}`); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await download(m.url, dest);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
