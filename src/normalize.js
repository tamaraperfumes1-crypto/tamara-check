// Normalization helpers: prices, URLs, text, images.

const CURRENCY_SYMBOLS = {
  '$': 'USD', 'US$': 'USD', '€': 'EUR', '£': 'GBP', '¥': 'JPY',
  'د.ك': 'KWD', 'KD': 'KWD', 'د.إ': 'AED', 'ر.س': 'SAR', 'ر.ق': 'QAR',
  'د.ب': 'BHD', 'ر.ع': 'OMR', 'AED': 'AED', 'SAR': 'SAR', 'KWD': 'KWD',
};
const ISO = /\b(USD|EUR|GBP|AED|SAR|KWD|QAR|BHD|OMR|EGP|JPY|CAD|AUD|CHF|TRY)\b/i;

export const cleanText = (s) =>
  s == null ? null : String(s).replace(/\s+/g, ' ').trim() || null;

/**
 * Parse a price string like "€1.299,00", "KWD 12.500", "$49.99", "1,299.00 AED".
 * Returns { amount: number|null, currency: string|null, raw }.
 */
export function parsePrice(raw, fallbackCurrency = null) {
  if (raw == null) return { amount: null, currency: fallbackCurrency, raw: null };
  const str = String(raw).trim();
  let currency = fallbackCurrency;
  const iso = str.match(ISO);
  if (iso) currency = iso[1].toUpperCase();
  else {
    for (const [sym, code] of Object.entries(CURRENCY_SYMBOLS)) {
      if (str.includes(sym)) { currency = code; break; }
    }
  }
  // Convert Arabic-Indic digits to ASCII.
  const ascii = str.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/٫/g, '.');
  const m = ascii.match(/\d[\d.,\s]*/);
  if (!m) return { amount: null, currency, raw: str };
  let num = m[0].replace(/\s/g, '');
  const lastDot = num.lastIndexOf('.'), lastComma = num.lastIndexOf(',');
  if (lastDot > -1 && lastComma > -1) {
    // Whichever separator comes last is the decimal separator.
    num = lastComma > lastDot ? num.replace(/\./g, '').replace(',', '.') : num.replace(/,/g, '');
  } else if (lastComma > -1) {
    // "12,50" -> decimal; "1,299" -> thousands
    num = /,\d{1,2}$/.test(num) ? num.replace(',', '.') : num.replace(/,/g, '');
  } else if ((num.match(/\./g) || []).length > 1) {
    num = num.replace(/\.(?=.*\.)/g, ''); // "1.299.000" style
  }
  const amount = Number.parseFloat(num.replace(/[.,]$/, ''));
  return { amount: Number.isFinite(amount) ? amount : null, currency, raw: str };
}

/** Resolve relative/protocol-relative URLs against the page URL; drop data: URIs. */
export function absolutize(src, base) {
  if (!src) return null;
  const s = String(src).trim();
  if (!s || s.startsWith('data:') || s.startsWith('blob:')) return null;
  try { return new URL(s, base).href; } catch { return null; }
}

/** Pick the largest candidate from a srcset attribute. */
export function bestFromSrcset(srcset) {
  if (!srcset) return null;
  const parts = srcset.split(',').map((p) => p.trim().split(/\s+/));
  let best = null, bestW = -1;
  for (const [u, d] of parts) {
    const w = d ? parseFloat(d) * (d.endsWith('x') ? 1000 : 1) : 0;
    if (w > bestW) { best = u; bestW = w; }
  }
  return best;
}

// Whole path words only, so 'iconic-oud.jpg' or 'flagship.jpg' are kept but '/icons/cart.png' is dropped.
const JUNK_IMG = /(?:^|[\/_.\-=])(sprites?|icons?|favicon|logos?|placeholders?|spinner|loader|loading|pixel|tracking|blank|badges?|payments?|flags?|country_flags|avatars?|1x1|transparent|spacer)(?=[\/_.\-?&=]|$)/i;

/** Same photo at different sizes -> same key. Covers query params (?width=), Odoo
 *  (/image_1024, /1920x0), Shopify (_800x800), WordPress (-300x300), Magento cache paths. */
export function imageKey(url) {
  return url
    .replace(/[?#].*$/, '')
    .replace(/\/image_\d+(?=\/|$)/i, '/image')
    .replace(/\/\d+x\d+(?=\/|$)/gi, '')
    .replace(/[_-]\d{2,4}x\d{0,4}(?=\.\w+$)/i, '')
    .replace(/\/cache\/[0-9a-f]{20,}\//i, '/')
    .toLowerCase();
}
/** Rough pixel size hint from the URL, used to keep the largest variant.
 *  No size marker at all usually means the original upload, so it ranks highest. */
function sizeHint(url) {
  const nums = [];
  for (const re of [/image_(\d{2,4})/gi, /[?&](?:w|width|size|wid)=(\d{2,4})/gi, /(\d{2,4})x\d{0,4}/gi]) {
    for (const m of url.matchAll(re)) nums.push(+m[1]);
  }
  return nums.length ? Math.min(...nums) : Infinity;   // "image_1920/1024x0" is served at 1024
}

/** Dedupe (keeping the largest variant of each photo), drop obvious non-product images, cap length. */
export function normalizeImages(urls, base, max = 24) {
  const byKey = new Map();
  for (const u of urls) {
    const abs = absolutize(u, base);
    if (!abs || JUNK_IMG.test(abs) || /\.svg(\?|$)/i.test(abs)) continue;
    const key = imageKey(abs);
    const prev = byKey.get(key);
    if (!prev) byKey.set(key, abs);                       // first-seen order is kept
    else if (sizeHint(abs) > sizeHint(prev)) byKey.set(key, abs);
  }
  return [...byKey.values()].slice(0, max);
}

/** Find a volume like "100ml", "3.4 fl oz", "100 مل". */
export function extractVolume(text) {
  if (!text) return null;
  const m = String(text).match(/(?:(\d+)\s?[x×]\s?)?(\d+(?:[.,]\d+)?)\s?(ml|fl\.?\s?oz|oz|مل|g)(?![a-z])/i);
  if (!m) return null;
  const unit = m[3].toLowerCase().replace('مل', 'ml');
  return `${m[1] ? m[1] + ' x ' : ''}${m[2].replace(',', '.')} ${unit}`;
}
