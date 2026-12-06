// Records, for BUYMA listing work, per-size stock and whether the product is a
// men's item. The result is appended to column F as a "record only" block that
// must NOT be copied into the BUYMA product comment.
//
// Stock is always read from the A-column page (the shop we actually buy from);
// the N-column page is a different shop and its stock is irrelevant.

const RECORD_HEADER = '【記録用・BUYMA商品コメントには載せない】';

const SIZE_OPTION_NAME_PATTERN = /size|サイズ|taille|gr(ö|o)(ß|ss)e|taglia|talla|maat/i;
const COLOR_OPTION_NAME_PATTERN = /colou?r|カラー|色|couleur|farbe|colore/i;
const DEFAULT_VARIANT_TITLE_PATTERN = /^default title$/i;

function cleanText(value) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Size stock
// ---------------------------------------------------------------------------

// Reads everything stock-related from the live page in one evaluate call:
// Shopify product JSON (when the URL is a Shopify /products/ page), JSON-LD
// Product/ProductGroup nodes, and <select> size dropdowns.
async function collectStockSignals(page) {
  return page.evaluate(async () => {
    const signals = { shopifyProduct: null, jsonLd: [], selectOptions: [] };

    if (/\/products\/[^/]+/.test(location.pathname)) {
      try {
        const productPath = location.pathname.replace(/\/$/, '').replace(/\.(js|json)$/, '');
        const response = await fetch(`${productPath}.js`, { credentials: 'same-origin' });
        const type = response.headers.get('content-type') || '';
        if (response.ok && /json|javascript/.test(type)) {
          const product = await response.json();
          if (product && Array.isArray(product.variants)) signals.shopifyProduct = product;
        }
      } catch (_) {
        // Not a Shopify store, or the endpoint is blocked: fall through to JSON-LD.
      }
    }

    document.querySelectorAll('script[type="application/ld+json"]').forEach((script) => {
      try {
        const parsed = JSON.parse(script.textContent);
        const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
        while (queue.length > 0) {
          const node = queue.shift();
          if (!node || typeof node !== 'object') continue;
          if (Array.isArray(node['@graph'])) queue.push(...node['@graph']);
          signals.jsonLd.push(node);
        }
      } catch (_) {
        // Malformed JSON-LD block: ignore.
      }
    });

    document.querySelectorAll('select').forEach((select) => {
      const label = [select.name, select.id, select.getAttribute('aria-label'), select.getAttribute('data-option-name')]
        .filter(Boolean).join(' ');
      if (!/size|サイズ|taille|taglia|talla/i.test(label)) return;
      [...select.options].forEach((option) => {
        signals.selectOptions.push({
          text: (option.textContent || '').trim(),
          value: option.value,
          disabled: option.disabled
        });
      });
    });

    return signals;
  });
}

function shopifyOptionNames(product) {
  return (product.options || []).map((option) => cleanText(typeof option === 'string' ? option : option && option.name));
}

function sizesFromShopify(product) {
  if (!product || !Array.isArray(product.variants) || product.variants.length === 0) return null;
  const names = shopifyOptionNames(product);
  let sizeIndex = names.findIndex((name) => SIZE_OPTION_NAME_PATTERN.test(name));
  if (sizeIndex < 0 && names.length === 1 && !COLOR_OPTION_NAME_PATTERN.test(names[0])) sizeIndex = 0;

  const onlyDefault = product.variants.length === 1 && DEFAULT_VARIANT_TITLE_PATTERN.test(cleanText(product.variants[0].title));
  if (sizeIndex < 0 || onlyDefault) {
    const available = product.variants.some((variant) => variant.available === true);
    return { sizes: [{ size: 'ワンサイズ', available }], source: 'Shopify商品データ' };
  }

  const bySize = new Map();
  for (const variant of product.variants) {
    const size = cleanText(Array.isArray(variant.options) ? variant.options[sizeIndex] : variant[`option${sizeIndex + 1}`]);
    if (!size) continue;
    const available = variant.available === true;
    bySize.set(size, (bySize.get(size) || false) || available);
  }
  if (bySize.size === 0) return null;
  return {
    sizes: [...bySize.entries()].map(([size, available]) => ({ size, available })),
    source: 'Shopify商品データ'
  };
}

function normalizeTypes(type) {
  if (!type) return [];
  return Array.isArray(type) ? type : [type];
}

function availabilityFromSchema(value) {
  const text = cleanText(value).toLowerCase();
  if (!text) return null;
  if (/instock|in_stock|limitedavailability|onlineonly|preorder|presale|backorder/.test(text.replace(/\s/g, ''))) return true;
  if (/outofstock|out_of_stock|soldout|discontinued|instoreonly/.test(text.replace(/\s/g, ''))) return false;
  return null;
}

function offerList(offers) {
  if (!offers) return [];
  const list = Array.isArray(offers) ? offers : [offers];
  return list.flatMap((offer) => {
    if (!offer || typeof offer !== 'object') return [];
    if (Array.isArray(offer.offers)) return offer.offers; // AggregateOffer
    return [offer];
  });
}

// JSON-LD: a ProductGroup's hasVariant[] each carrying `size` + offers, or a
// Product whose offers[] are one per size (size in offer.name / itemOffered.size).
function sizesFromJsonLd(nodes) {
  const bySize = new Map();
  const add = (size, available) => {
    const key = cleanText(size);
    if (!key || available === null) return;
    bySize.set(key, (bySize.get(key) || false) || available);
  };

  for (const node of nodes || []) {
    const types = normalizeTypes(node['@type']);
    if (types.includes('ProductGroup') && Array.isArray(node.hasVariant)) {
      for (const variant of node.hasVariant) {
        if (!variant) continue;
        const size = typeof variant.size === 'object' ? variant.size && variant.size.name : variant.size;
        const offers = offerList(variant.offers);
        const available = offers.map((offer) => availabilityFromSchema(offer.availability)).find((value) => value !== null);
        add(size, available === undefined ? null : available);
      }
    } else if (types.includes('Product')) {
      for (const offer of offerList(node.offers)) {
        const item = offer.itemOffered && typeof offer.itemOffered === 'object' ? offer.itemOffered : {};
        const size = (typeof item.size === 'object' ? item.size && item.size.name : item.size) || offer.size;
        add(size, availabilityFromSchema(offer.availability));
      }
    }
  }
  if (bySize.size === 0) return null;
  return {
    sizes: [...bySize.entries()].map(([size, available]) => ({ size, available })),
    source: '構造化データ(JSON-LD)'
  };
}

const SELECT_PLACEHOLDER_PATTERN = /select|choose|選択|please|pick/i;
const SOLD_OUT_TEXT_PATTERN = /sold ?out|out of stock|unavailable|売り切れ|在庫切れ|épuisé|esaurito|ausverkauft|agotado/i;

function sizesFromSelect(options) {
  const sizes = (options || [])
    .filter((option) => option.text && option.value !== '' && !SELECT_PLACEHOLDER_PATTERN.test(option.text))
    .map((option) => ({
      size: cleanText(option.text.replace(SOLD_OUT_TEXT_PATTERN, '').replace(/[-–—(（)）]+\s*$/, '')),
      available: !option.disabled && !SOLD_OUT_TEXT_PATTERN.test(option.text)
    }))
    .filter((entry) => entry.size);
  if (sizes.length === 0) return null;
  return { sizes, source: 'ページのサイズ選択欄' };
}

// Shop-specific scrapers may already return sizeVariants ([{ size, available }]).
function sizesFromScraped(scraped) {
  const variants = scraped && Array.isArray(scraped.sizeVariants) ? scraped.sizeVariants : [];
  const sizes = variants
    .filter((variant) => variant && cleanText(variant.size) && typeof variant.available === 'boolean')
    .map((variant) => ({ size: cleanText(variant.size), available: variant.available }));
  if (sizes.length === 0) return null;
  return { sizes, source: 'ショップ別スクレイパー' };
}

async function extractSizeStock(page, scraped) {
  const fromShop = sizesFromScraped(scraped);
  if (fromShop) return fromShop;
  let signals;
  try {
    signals = await collectStockSignals(page);
  } catch (error) {
    return { sizes: [], source: '', error: error.message };
  }
  return sizesFromShopify(signals.shopifyProduct)
    || sizesFromJsonLd(signals.jsonLd)
    || sizesFromSelect(signals.selectOptions)
    || { sizes: [], source: '' };
}

// ---------------------------------------------------------------------------
// Men's / women's
// ---------------------------------------------------------------------------

const NOTE_MENS_PATTERN = /メンズ|男性|紳士|\bmen'?s\b|\bmens\b/i;
const NOTE_WOMENS_PATTERN = /レディース|レディス|ウィメンズ|女性|婦人|\bwomen'?s\b|\bwomens\b/i;
const NOTE_UNISEX_PATTERN = /ユニセックス|男女兼用|\bunisex\b/i;

// Path/host tokens. Checked against URL segments so "women" never matches "men".
const URL_MENS_TOKENS = ['men', 'mens', 'man', 'male', 'homme', 'hommes', 'uomo', 'herren', 'herr', 'hombre', 'heren', 'menswear'];
const URL_WOMENS_TOKENS = ['women', 'womens', 'woman', 'female', 'femme', 'femmes', 'donna', 'damen', 'dame', 'mujer', 'dames', 'womenswear', 'ladies'];
const URL_UNISEX_TOKENS = ['unisex'];

function urlTokens(url) {
  try {
    const parsed = new URL(url);
    const text = `${parsed.hostname} ${decodeURIComponent(parsed.pathname)} ${decodeURIComponent(parsed.search)}`.toLowerCase();
    return text.split(/[^a-z0-9]+/).filter(Boolean);
  } catch (_) {
    return [];
  }
}

function genderFromNote(note) {
  const text = String(note || '');
  if (NOTE_UNISEX_PATTERN.test(text)) return 'ユニセックス';
  const mens = NOTE_MENS_PATTERN.test(text);
  const womens = NOTE_WOMENS_PATTERN.test(text);
  if (mens && !womens) return 'メンズ';
  if (womens && !mens) return 'レディース';
  return '';
}

function genderFromUrl(url) {
  const tokens = new Set(urlTokens(url));
  const has = (list) => list.some((token) => tokens.has(token));
  if (has(URL_UNISEX_TOKENS)) return 'ユニセックス';
  const mens = has(URL_MENS_TOKENS);
  const womens = has(URL_WOMENS_TOKENS);
  if (mens && !womens) return 'メンズ';
  if (womens && !mens) return 'レディース';
  return '';
}

function genderFromScraped(scraped) {
  const text = cleanText([scraped && scraped.category, scraped && scraped.gender, scraped && scraped.breadcrumb].filter(Boolean).join(' ')).toLowerCase();
  if (!text) return '';
  if (/\bunisex\b/.test(text)) return 'ユニセックス';
  const mens = /\bmen'?s?\b|\bhomme\b|\buomo\b|\bherren\b/.test(text);
  const womens = /\bwomen'?s?\b|\bfemme\b|\bdonna\b|\bdamen\b|\bladies\b/.test(text);
  if (mens && !womens) return 'メンズ';
  if (womens && !mens) return 'レディース';
  return '';
}

// Priority: C-column instruction > A-column URL > scraped category text.
// When nothing says men's, the item is treated as women's (BUYMA category rule),
// and the record says so explicitly.
function detectGender({ url, note, scraped }) {
  const fromNote = genderFromNote(note);
  if (fromNote) return { value: fromNote, source: 'C列の指示' };
  const fromUrl = genderFromUrl(url);
  if (fromUrl) return { value: fromUrl, source: '商品URL' };
  const fromScraped = genderFromScraped(scraped);
  if (fromScraped) return { value: fromScraped, source: '商品ページのカテゴリ' };
  return { value: 'レディース', source: 'メンズ表記なし' };
}

// ---------------------------------------------------------------------------
// Column F record block
// ---------------------------------------------------------------------------

function formatStockLine(stock) {
  if (!stock || !Array.isArray(stock.sizes) || stock.sizes.length === 0) {
    return '在庫：取得できず（要確認）';
  }
  const parts = stock.sizes.map(({ size, available }) => `${size} ${available ? '在庫あり' : '売り切れ'}`);
  return `在庫：${parts.join('／')}（取得元：${stock.source}）`;
}

function formatRecordBlock({ gender, stock }) {
  return [
    RECORD_HEADER,
    `メンズ判定：${gender.value}（判定元：${gender.source}）`,
    formatStockLine(stock)
  ].join('\n');
}

module.exports = {
  RECORD_HEADER,
  extractSizeStock,
  detectGender,
  formatRecordBlock,
  // exported for read-only verification
  sizesFromShopify,
  sizesFromJsonLd,
  sizesFromSelect,
  genderFromNote,
  genderFromUrl
};
