const { execFile } = require('child_process');

const FLANNELS_HOST_PATTERN = /(^|\.)flannels\.com$/i;
const CURL_STATUS_MARKER = '__CURL_STATUS__';

function isFlannelsUrl(url) {
  try {
    const parsed = new URL(url);
    return FLANNELS_HOST_PATTERN.test(parsed.hostname);
  } catch (_) {
    return false;
  }
}

// flannels.com (Vercel-hosted) cannot be reached by Playwright/Chromium in
// this environment: every page.goto() attempt — including the homepage —
// fails with net::ERR_HTTP2_PROTOCOL_ERROR before any HTTP response is
// received. This was confirmed to be a Playwright/Chromium-specific HTTP/2
// negotiation problem, not a site block or a network-reachability problem:
// a plain `curl` GET (no User-Agent spoofing, no stealth, no proxy) succeeds
// with HTTP 200 and the full product page. The site's own image CDN
// (cdn.media.amplience.net) is unaffected and loads fine through Playwright's
// page.request.get(), so only the initial flannels.com document load needs
// this workaround. See docs/known-issues.md's "flannels.com" section.
//
// This fetches the page via curl and serves that response to page.goto()
// through request interception, so Chromium never makes its own network
// request to flannels.com for the document — everything downstream (generic
// field/image extraction via page.evaluate(), image downloads via
// page.request.get()) runs unmodified against the resulting DOM.
async function gotoFlannelsViaCurl(page, url, timeoutMs) {
  // URL fragments (e.g. #colcode=...) are never sent in the actual network
  // request, so the request Playwright's router sees has the fragment
  // stripped even though page.goto() is called with the original URL.
  // Fetch and match on the fragment-less URL, or the route predicate below
  // never matches and navigation silently falls through to a real (failing)
  // request.
  const urlWithoutFragment = stripFragment(url);
  const { status, body } = await curlGet(urlWithoutFragment, timeoutMs);
  // page.route()'s predicate form receives a URL object, not a string.
  const matchesUrl = (requestUrl) => requestUrl.href === urlWithoutFragment;
  await page.route(matchesUrl, (route) => route.fulfill({
    status,
    contentType: 'text/html; charset=utf-8',
    body
  }));
  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    return { status: response ? response.status() : status };
  } finally {
    await page.unroute(matchesUrl);
  }
}

function stripFragment(url) {
  const hashIndex = url.indexOf('#');
  return hashIndex === -1 ? url : url.slice(0, hashIndex);
}

function curlGet(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    execFile(
      'curl',
      ['-sS', '-L', '--max-time', String(timeoutSeconds), '-w', `${CURL_STATUS_MARKER}%{http_code}`, url],
      { timeout: timeoutMs + 5000, maxBuffer: 1024 * 1024 * 50 },
      (error, stdout) => {
        if (error) {
          reject(new Error(`Flannelsのcurl取得に失敗しました: ${error.message}`));
          return;
        }
        const markerIndex = stdout.lastIndexOf(CURL_STATUS_MARKER);
        if (markerIndex === -1) {
          reject(new Error('Flannelsのcurl取得結果を解析できませんでした'));
          return;
        }
        resolve({
          body: stdout.slice(0, markerIndex),
          status: Number(stdout.slice(markerIndex + CURL_STATUS_MARKER.length))
        });
      }
    );
  });
}

// The generic fallback's page.evaluate() (src/scraper.js) reads JSON-LD for
// name/brand/description only — it does not read price. flannels.com's own
// JSON-LD Product block does carry price/currency/color/sku in its `offers`
// object (verified against the row-34 product page), so this pulls those
// specific fields and lets mergeScrapedData() in scraper.js overlay them
// onto the generic result. This is scoped to flannels.com only; the shared
// generic page.evaluate() extraction other unsupported shops depend on is
// untouched.
async function extractFlannelsProductDetails(page) {
  return page.evaluate(() => {
    const clean = (value) => (value || '').replace(/\s+/g, ' ').trim();
    const jsonLdBlocks = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
      .map((script) => {
        try {
          return JSON.parse(script.textContent);
        } catch (_) {
          return null;
        }
      })
      .flatMap((item) => Array.isArray(item) ? item : [item])
      .filter(Boolean);

    const singleProduct = jsonLdBlocks.find((item) => item['@type'] === 'Product'
      || (Array.isArray(item['@type']) && item['@type'].includes('Product')));
    const productGroup = jsonLdBlocks.find((item) => item['@type'] === 'ProductGroup');

    // Multi-colour products publish a ProductGroup with one Product entry
    // per colour in `hasVariant`, each carrying its own price/color/sku —
    // there is no top-level Product/offers block at all in that case. The
    // URL's #colcode=... fragment (present in location.hash even though it
    // was stripped for the network request) identifies which variant this
    // page is actually showing.
    let jsonLd = singleProduct || {};
    if (!singleProduct && productGroup && Array.isArray(productGroup.hasVariant)) {
      const colcodeMatch = location.hash.match(/colcode=(\w+)/i);
      const colcode = colcodeMatch ? colcodeMatch[1] : '';
      jsonLd = (colcode && productGroup.hasVariant.find((variant) => variant.sku === colcode))
        || productGroup.hasVariant[0]
        || {};
    }

    const offer = Array.isArray(jsonLd.offers) ? jsonLd.offers[0] : jsonLd.offers || {};
    const price = Number(offer.price);
    const sku = clean(jsonLd.sku || offer.sku);

    // The product-detail accordion is a native <details> element
    // (data-testid="description-contents"), fully server-rendered — its
    // bullet list is present in the DOM regardless of expanded/collapsed
    // state, no click/JS interaction needed. Some product pages repeat a
    // second "Product Highlights" <ul> (a Flannels content duplication, not
    // an extraction bug) after the first, so only the first <ul> is read to
    // avoid pulling in the duplicate/overlapping bullets.
    const firstList = document.querySelector('[data-testid="description-contents"] ul');
    const features = firstList
      ? Array.from(firstList.querySelectorAll('li')).map((li) => clean(li.textContent)).filter(Boolean)
      : [];

    return {
      price: Number.isFinite(price) && price > 0 ? price : '',
      currency: clean(offer.priceCurrency),
      color: clean(jsonLd.color),
      features,
      productCode: sku,
      sku,
      detailSource: 'flannels'
    };
  });
}

// A Flannels colour variant is addressed only by the URL fragment
// (#colcode=89082411), which never reaches the server: the page always
// renders its default colour, and for single-Product pages (no ProductGroup
// hasVariant data) it carries no trace of the other colours at all. The
// shop's own image CDN names files by colcode (frasersdev/<colcode>_o,
// _o_a1 ...), so when the URL asks for a colour other than the one the
// page shows, take that colour's images from the CDN, keeping only the ones
// that exist, and use the colcode as the product code.
const FLANNELS_CDN_IMAGE_PATTERN = /(https:\/\/cdn\.media\.amplience\.net\/i\/frasersdev\/)(\d{6,})_/;
const FLANNELS_IMAGE_SUFFIXES = ['o', 'o_a1', 'o_a2', 'o_a3', 'o_a4', 'o_a5', 'o_a6', 'o_a7', 'o_a8'];
// Colour names the page cannot supply for a non-default colcode, as
// confirmed by the user against the shop's images.
const FLANNELS_CONFIRMED_COLOR_NAMES = {
  89082411: 'シルバー'
};

function requestedColcode(url) {
  const match = String(url || '').match(/#.*colcode=(\d+)/i);
  return match ? match[1] : '';
}

async function applyFlannelsColcode(page, url, imageSources, details) {
  const colcode = requestedColcode(url);
  const cdnMatch = imageSources.map((image) => String(image.url).match(FLANNELS_CDN_IMAGE_PATTERN)).find(Boolean);
  if (!colcode || !cdnMatch || cdnMatch[2] === colcode) {
    return { imageSources, details };
  }

  const template = imageSources[0] || {};
  const found = [];
  for (const suffix of FLANNELS_IMAGE_SUFFIXES) {
    const imageUrl = `${cdnMatch[1]}${colcode}_${suffix}`;
    const response = await page.request.head(imageUrl).catch(() => null);
    if (response && response.ok()) found.push(imageUrl);
  }
  console.log(`Flannelsカラー指定: colcode=${colcode}（ページ表示は${cdnMatch[2]}）画像${found.length}枚`);
  if (found.length === 0) {
    return { imageSources: [], details: { ...(details || {}), color: '要確認（URL指定の色）', productCode: colcode, sku: colcode } };
  }

  // An unconfirmed colour is written as 要確認 rather than left empty: an
  // empty value would let the page's default colour through the merge.
  const colorName = FLANNELS_CONFIRMED_COLOR_NAMES[colcode] || '要確認（URL指定の色）';
  return {
    imageSources: found.map((imageUrl, index) => ({
      ...template,
      url: imageUrl,
      sourceUrl: imageUrl,
      role: index === 0 ? 'main' : 'sub'
    })),
    details: {
      ...(details || {}),
      color: colorName,
      productCode: colcode,
      sku: colcode
    }
  };
}

module.exports = { isFlannelsUrl, gotoFlannelsViaCurl, extractFlannelsProductDetails, applyFlannelsColcode };
