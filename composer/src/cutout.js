// Background-removed, tightly trimmed cutouts, cached by source content.
// The cache key is the file's hash, so a reused sheet row with a new product never
// picks up the previous product's cutout.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { removeBg } = require('./birefnet');

const CACHE_DIR = path.join(__dirname, '..', 'cache');

async function cutout(srcPath) {
  const hash = crypto.createHash('sha1').update(fs.readFileSync(srcPath)).digest('hex');
  const cached = path.join(CACHE_DIR, `${hash}.png`);
  if (fs.existsSync(cached)) return fs.readFileSync(cached);

  const buf = await sharp(await removeBg(srcPath)).trim({ threshold: 1 }).png().toBuffer();
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(cached, buf);
  return buf;
}

// The subject's alpha at the source photo's own size and position (not trimmed), for layouts
// that place the photo itself and need to know where the model stands in it.
async function mask(srcPath) {
  const hash = crypto.createHash('sha1').update(fs.readFileSync(srcPath)).digest('hex');
  const cached = path.join(CACHE_DIR, `${hash}.mask.png`);
  if (fs.existsSync(cached)) return fs.readFileSync(cached);

  const buf = await sharp(await removeBg(srcPath)).extractChannel(3).png().toBuffer();
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(cached, buf);
  return buf;
}

module.exports = { cutout, mask };
