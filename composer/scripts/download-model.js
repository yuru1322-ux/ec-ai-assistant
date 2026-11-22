// Downloads the BiRefNet ONNX model (MIT, ~970MB) into composer/models/.
// Run once: npm run model:download
const fs = require('fs');
const path = require('path');
const https = require('https');

const URL = 'https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/main/onnx/model.onnx';
const dest = path.join(__dirname, '..', 'models', 'birefnet.onnx');

if (fs.existsSync(dest)) {
  console.log(`既にあります: ${dest}`);
  process.exit(0);
}
fs.mkdirSync(path.dirname(dest), { recursive: true });

function get(url) {
  https.get(url, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      get(new URL(res.headers.location, url).toString());
      return;
    }
    if (res.statusCode !== 200) {
      console.error(`ダウンロード失敗: HTTP ${res.statusCode}`);
      process.exit(1);
    }
    const total = Number(res.headers['content-length'] || 0);
    let done = 0;
    const tmp = `${dest}.part`;
    const out = fs.createWriteStream(tmp);
    res.on('data', (chunk) => {
      done += chunk.length;
      if (total) process.stdout.write(`\r${((done / total) * 100).toFixed(1)}%`);
    });
    res.pipe(out);
    out.on('finish', () => {
      fs.renameSync(tmp, dest);
      console.log(`\n保存しました: ${dest}`);
    });
  }).on('error', (e) => {
    console.error(e.message);
    process.exit(1);
  });
}
get(URL);
