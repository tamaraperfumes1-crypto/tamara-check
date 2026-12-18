// Generic extractor. Layered strategy, most reliable first:
//   1) JSON-LD schema.org/Product   2) microdata (itemprop)
//   3) OpenGraph / product meta     4) DOM heuristics
// Every field records which layer it came from (field_sources) for debugging.
import * as cheerio from 'cheerio';
import { cleanText, parsePrice, bestFromSrcset, extractVolume } from '../normalize.js';

const first = (...vals) => vals.find((v) => v != null && v !== '' && !(Array.isArray(v) && !v.length));
const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** Collect all schema.org Product nodes from JSON-LD, including @graph and nested arrays. */
export function findJsonLdProducts($) {
  const products = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    const types = asArray(node['@type']).map(String);
    if (types.some((t) => /^(Product|ProductGroup|IndividualProduct)$/i.test(t))) products.push(node);
    if (node['@graph']) visit(node['@graph']);
    if (node.mainEntity) visit(node.mainEntity);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    const txt = $(el).contents().text();
    try { visit(JSON.parse(txt)); }
    catch {
      // Some sites ship invalid JSON (trailing commas, raw newlines). Try a light repair.
      try { visit(JSON.parse(txt.replace(/,\s*([}\]])/g, '$1').replace(/[\n\r\t]/g, ' '))); } catch { /* skip */ }
    }
  });
  return products;
}

function imageUrlsFromLd(img) {
  return asArray(img).map((i) => (typeof i === 'string' ? i : i?.url || i?.contentUrl)).filter(Boolean);
}

function offerFromLd(p) {
  let offers = asArray(p.offers).flatMap((o) => (o?.['@type'] === 'AggregateOffer' ? [o, ...asArray(o.offers)] : [o]));
  if (!offers.length && p.hasVariant) offers = asArray(p.hasVariant).flatMap((v) => asArray(v.offers));
  const o = offers.find((x) => x && (x.price != null || x.lowPrice != null)) || offers[0];
  if (!o) return {};
  const specs = asArray(o.priceSpecification);
  const spec = specs.find((x) => !/ListPrice|Strikethrough|SRP|MSRP/i.test(String(x?.priceType || ''))) || specs[0];
  const list = specs.find((x) => /ListPrice|Strikethrough|SRP|MSRP/i.test(String(x?.priceType || '')));
  return {
    listPrice: list?.price ?? null,
    price: first(o.price, o.lowPrice, spec?.price),
    currency: first(o.priceCurrency, spec?.priceCurrency),
    availability: o.availability ? String(o.availability).replace(/^https?:\/\/schema\.org\//, '') : null,
  };
}

/** Find text following a label like "Ingredients" / "المكونات" in headings, dt, th, tabs, or strong tags. */
function findLabeledSection($, patterns) {
  const re = new RegExp(`^\\s*(${patterns.join('|')})\\s*:?\\s*`, 'i');
  const labels = $('h1,h2,h3,h4,h5,h6,dt,th,strong,b,summary,button,[role="tab"],label,span,p').filter((_, el) =>
    re.test($(el).text()) && $(el).text().length < 80
  );
  for (const el of labels.toArray()) {
    const $el = $(el);
    // dt/dd or th/td
    if ($el.is('dt')) { const v = cleanText($el.next('dd').text()); if (v) return v; continue; }
    if ($el.is('th')) { const v = cleanText($el.next('td').text()); if (v) return v; continue; }
    // Tab: aria-controls -> panel
    const ctrl = $el.attr('aria-controls');
    if (ctrl) { const v = cleanText($(`#${ctrl}`).text()); if (v) return v; }
    // Inline: "<p><strong>Ingredients:</strong> Alcohol, Parfum…</p>"
    if ($el.is('strong,b,span,label') && $el.parent().is('p,li,div,td')) {
      const parentText = cleanText($el.parent().text());
      const inline = parentText?.replace(re, '');
      if (inline && inline.length > 5 && inline !== parentText) return inline;
    }
    // Label that is itself the full line: "<p>Ingredients: Alcohol, …</p>"
    if ($el.is('p,span')) {
      const own = cleanText($el.text()).replace(re, '');
      if (own.length > 5) return own;
    }
    // Heading/summary followed by content block
    const next = cleanText($el.nextAll().first().text()) || cleanText($el.parent().next().text());
    if (next && next.length > 5) return next;
  }
  return null;
}

/** Fragrance pyramid: top / heart (middle) / base notes, EN + FR + AR labels. */
function findFragranceNotes($) {
  const groups = {
    top: ['top notes?', 'head notes?', 'notes de tête', 'النفحات العليا', 'المقدمة'],
    heart: ['heart notes?', 'middle notes?', 'notes de cœur', 'notes de coeur', 'قلب العطر', 'النفحات الوسطى'],
    base: ['base notes?', 'notes de fond', 'القاعدة', 'النفحات الأساسية'],
  };
  const out = {};
  for (const [k, pats] of Object.entries(groups)) {
    const v = findLabeledSection($, pats);
    if (v) out[k] = v.split(/[,،;•|]/).map(cleanText).filter(Boolean);
  }
  return Object.keys(out).length ? out : null;
}

const OTHER_PRICE = '[class*="related" i],[class*="upsell" i],[class*="recommend" i],[class*="similar" i],header,footer,nav,[class*="menu" i]';

export function extractGeneric(html, pageUrl) {
  const $ = cheerio.load(html);
  const src = {};
  const pick = (field, candidates) => {
    for (const [layer, val] of candidates) {
      if (val != null && val !== '' && !(Array.isArray(val) && !val.length)) { src[field] = layer; return val; }
    }
    return null;
  };
  const meta = (name) =>
    $(`meta[property="${name}"]`).attr('content') || $(`meta[name="${name}"]`).attr('content') || null;
  const ip = (prop) => {
    const el = $(`[itemprop="${prop}"]`).first();
    return el.length ? cleanText(el.attr('content') || el.attr('href') || el.attr('src') || el.text()) : null;
  };

  const ld = findJsonLdProducts($)[0] || {};
  const ldOffer = offerFromLd(ld);
  const brandLd = typeof ld.brand === 'string' ? ld.brand : ld.brand?.name;

  // ---------- name ----------
  const product_name = cleanText(pick('product_name', [
    ['jsonld', ld.name],
    ['microdata', ip('name')],
    ['opengraph', meta('og:title')],
    ['dom', $('h1').first().text()],
    ['title', $('title').text()?.split(/[|–—-]/)[0]],
  ]));

  // ---------- price ----------
  // Current (sale) price vs original price. Old / struck-through prices are never taken as the current one.
  const OLD = 'del,s,strike,[class*="old" i],[class*="was" i],[class*="compare" i],[class*="before" i],[class*="regular" i],' +
    '[class*="original" i],[class*="strike" i],[class*="list-price" i],[class*="listprice" i],.oe_default_price';
  const domPriceEl = $('[data-price],[class*="price" i]')
    .filter((_, el) => !$(el).is(OLD) && !$(el).closest(OLD).length && !$(el).find(OLD).length && !$(el).closest(OTHER_PRICE).length)
    .filter((_, el) => /\d/.test($(el).attr('data-price') || $(el).text())).first();
  const salePriceMeta = meta('product:sale_price:amount') || meta('og:sale_price:amount');
  const rawPrice = pick('price', [
    ['jsonld', ldOffer.price],
    ['microdata', ip('price')],
    ['meta', salePriceMeta || meta('product:price:amount') || meta('og:price:amount')],
    ['dom', domPriceEl.attr('data-price') || cleanText(domPriceEl.text())],
  ]);
  const currencyHint = first(ldOffer.currency, ip('priceCurrency'), meta('product:sale_price:currency'), meta('product:price:currency'), meta('og:price:currency'));
  const price = parsePrice(rawPrice, currencyHint ? String(currencyHint).toUpperCase() : null);
  const oldEl = $(OLD).filter((_, el) => !$(el).closest(OTHER_PRICE).length)
    .filter((_, el) => /price|amount|kwd|sar|aed|usd|\$|€|£|د\.ك|ر\.س|د\.إ/i.test(`${$(el).attr('class') || ''} ${$(el).text()}`) && /\d/.test($(el).text())).first();
  const regularRaw = first(
    ldOffer.listPrice,
    salePriceMeta ? meta('product:price:amount') : null,          // Salla & co: price:amount = original when a sale price exists
    meta('product:original_price:amount'), meta('og:price:standard_amount'),
    cleanText(oldEl.text()),
  );
  const regular = parsePrice(regularRaw, price.currency);
  const onSale = price.amount != null && regular.amount != null && regular.amount > price.amount * 1.001;

  // ---------- images ----------
  // Photos of OTHER products (related / recently viewed / header / footer) are skipped.
  const OTHER = '[class*="related" i],[id*="related" i],[class*="upsell" i],[class*="cross-sell" i],[class*="crosssell" i],' +
    '[class*="recommend" i],[class*="similar" i],[class*="recently" i],[class*="you-may" i],[class*="also-like" i],header,footer,nav,' +
    '[role="navigation"],[role="menu"],[role="menubar"],[class*="menu" i],[id*="menu" i],[class*="mega" i],[class*="navbar" i],' +
    '[class*="navigation" i],[class*="categor" i],[class*="dropdown" i],[class*="breadcrumb" i],[class*="sidebar" i],[class*="banner" i]';
  const inOther = (el) => $(el).closest(OTHER).length > 0;
  const IMG_EXT = /\.(jpe?g|png|webp|avif)(\?|#|$)/i;
  const BIG = ['data-zoom-image', 'data-large_image', 'data-zoom', 'data-zoom-src', 'data-full', 'data-large', 'data-hires',
    'data-original', 'data-src-large', 'data-image', 'data-big', 'data-master'];
  const domImgs = [];
  const take = ($el) => {
    for (const a of BIG) { const v = $el.attr(a); if (v && !/^data:/.test(v)) return v; }
    return bestFromSrcset($el.attr('srcset') || $el.attr('data-srcset')) ||
      $el.attr('data-src') || $el.attr('data-lazy-src') || $el.attr('data-lazy') || $el.attr('src') || $el.attr('content');
  };
  const GALLERY = '[class*="gallery" i],[class*="product" i],[class*="carousel" i],[class*="slider" i],[class*="swiper" i],' +
    '[class*="zoom" i],[class*="media" i],[class*="image" i],[class*="photo" i],[class*="thumb" i],main';
  $(['[itemprop="image"]', '[data-zoom-image]', '[data-large_image]', ...GALLERY.split(',').map((g) => `${g} img`), 'picture source'].join(','))
    .each((_, el) => { if (!inOther(el)) domImgs.push(take($(el))); });
  // zoom links: <a href="big.jpg"><img src="small.jpg"></a>
  $(GALLERY.split(',').map((g) => `${g} a[href]`).join(',')).each((_, el) => {
    const h = $(el).attr('href'); if (h && IMG_EXT.test(h) && !inOther(el)) domImgs.push(h);
  });
  // CSS background images in gallery slides
  $(GALLERY.split(',').map((g) => `${g} [style*="url("]`).join(',')).each((_, el) => {
    const m = String($(el).attr('style')).match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/i);
    if (m && IMG_EXT.test(m[1]) && !inOther(el)) domImgs.push(m[1]);
  });
  // lazy-load fallbacks kept in <noscript>
  $('noscript').each((_, el) => {
    if (inOther(el)) return;
    cheerio.load($(el).text())('img').each((__, i) => domImgs.push(i.attribs['data-src'] || i.attribs.src));
  });
  // product JSON blobs used by Shopify / Magento / Salla / Zid galleries
  $('script[type="application/json"], script[type="text/x-magento-init"]').each((_, el) => {
    const id = `${$(el).attr('id') || ''} ${Object.keys(el.attribs || {}).join(' ')}`;
    const txt = $(el).text();
    if (!/product|gallery|media/i.test(id) && !/gallery|"images"|"media"/i.test(txt)) return;
    const urls = txt.match(/(?:https?:)?\\?\/\\?\/[^"'\s]+?\.(?:jpe?g|png|webp|avif)(?:\?[^"'\s]*)?/gi) || [];
    domImgs.push(...urls.map((u) => u.replace(/\\\//g, '/')));
  });
  const ogImgs = $('meta[property="og:image"], meta[property="og:image:secure_url"]').map((_, el) => $(el).attr('content')).get();
  const productImgs = relevantImages(domImgs.filter(Boolean), pageUrl, first(ld.sku, ip('sku')));
  domImgs.length = 0; domImgs.push(...productImgs);
  const images = [];
  const ldImgs = imageUrlsFromLd(ld.image);
  if (ldImgs.length) { images.push(...ldImgs); src.image_urls = 'jsonld'; }
  if (ogImgs.length) { images.push(...ogImgs); src.image_urls ??= 'opengraph'; }
  if (domImgs.filter(Boolean).length) { images.push(...domImgs.filter(Boolean)); src.image_urls ??= 'dom'; }

  // ---------- ingredients ----------
  const ingredients = cleanText(pick('ingredients', [
    ['jsonld', ld.ingredients || ld.material || additionalProp(ld, /ingredient|composition|inci/i)],
    ['microdata', ip('ingredients')],
    ['dom', findLabeledSection($, ['ingredients?', 'full ingredients', 'inci', 'composition', 'ingrédients', 'المكونات', 'مكونات'])],
  ]));

  // Descriptions often contain raw or entity-encoded HTML ("Details:<b>Top Notes:</b>…"). Convert to text.
  const descText = htmlToText(first(ld.description, ip('description'), $('[class*="description" i]').first().html(), meta('og:description'), meta('description')));
  const description = cleanText(descText);
  // Fallback: "Label: value" pairs inside the description or the page's details/specs block.
  const detailText = htmlToText($('[class*="detail" i], [class*="spec" i], [id*="description" i], [id*="detail" i]').map((_, el) => $(el).html()).get().join('\n'));
  const specText = [descText, detailText].join('\n');
  const labels = scanLabels(specText);
  const breadcrumbs = $('[class*="breadcrumb" i] a, nav[aria-label*="breadcrumb" i] a')
    .map((_, a) => cleanText($(a).text())).get().filter(Boolean);

  return {
    product_name,
    image_urls: images,
    price: price.amount,
    currency: price.currency,
    price_raw: price.raw,
    ingredients,
    metadata: {
      brand: cleanText(first(brandLd, ip('brand'), meta('product:brand'), meta('og:brand'))),
      sku: cleanText(first(ld.sku, ip('sku'))),
      gtin: cleanText(first(ld.gtin13, ld.gtin12, ld.gtin8, ld.gtin14, ld.gtin, ip('gtin13'), ip('gtin'))),
      mpn: cleanText(first(ld.mpn, ip('mpn'))),
      availability: cleanText(first(ldOffer.availability, ip('availability')?.replace(/^https?:\/\/schema\.org\//, ''), meta('product:availability'))),
      regular_price: onSale ? regular.amount : null,
      on_sale: onSale,
      discount_pct: onSale ? Math.round(((regular.amount - price.amount) / regular.amount) * 100) : null,
      ...stockStatus($, first(ldOffer.availability, ip('availability'), meta('product:availability'), meta('og:availability')), OTHER),
      volume: [ld.size, additionalProp(ld, /size|volume|capacity/i), labels.size, product_name, description]
        .map(extractVolume).find(Boolean) || null,
      concentration: matchConcentration(`${product_name} ${labels.type || ''} ${description}`),
      gender: cleanText(first(ld.audience?.suggestedGender, additionalProp(ld, /gender/i), labels.gender)),
      fragrance_family: cleanText(labels.family),
      fragrance_notes: findFragranceNotes($) || notesFromLabels(labels),
      set_items: parseSetItems(descText) || parseSetItems(detailText),
      rating: ld.aggregateRating ? Number(ld.aggregateRating.ratingValue) || null : null,
      review_count: ld.aggregateRating ? Number(ld.aggregateRating.reviewCount || ld.aggregateRating.ratingCount) || null : null,
      category: cleanText(first(typeof ld.category === 'string' ? ld.category : null, breadcrumbs.slice(1).join(' > '))),
      description,
      canonical_url: $('link[rel="canonical"]').attr('href') || null,
      language: $('html').attr('lang') || null,
    },
    field_sources: src,
  };
}

function additionalProp(ld, re) {
  const p = asArray(ld.additionalProperty).find((x) => re.test(x?.name || ''));
  return p?.value ?? null;
}

function matchConcentration(text) {
  const m = String(text).match(/\b(extrait de parfum|parfum|eau de parfum|eau de toilette|eau de cologne|edp|edt|edc|perfume oil|attar|oud oil)\b/i);
  if (!m) return null;
  const map = {
    edp: 'Eau de Parfum', 'eau de parfum': 'Eau de Parfum',
    edt: 'Eau de Toilette', 'eau de toilette': 'Eau de Toilette',
    edc: 'Eau de Cologne', 'eau de cologne': 'Eau de Cologne',
    'extrait de parfum': 'Extrait de Parfum', parfum: 'Parfum',
    'perfume oil': 'Perfume Oil', attar: 'Attar', 'oud oil': 'Oud Oil',
  };
  return map[m[1].toLowerCase()];
}

/** Turn an HTML (or entity-encoded HTML) fragment into plain text, keeping line breaks. */
export function htmlToText(s) {
  if (s == null) return null;
  let str = String(s);
  if (/&lt;\/?[a-z]/i.test(str)) str = cheerio.load(`<div>${str}</div>`)('div').text(); // decode &lt;b&gt;
  if (!/<[a-z/!]/i.test(str)) return cheerio.load(`<div>${str}</div>`)('div').text(); // decode &amp; etc.
  str = str.replace(/<(br|\/p|\/li|\/div|\/h[1-6]|\/tr|\/dd|\/dt)\b[^>]*>/gi, '\n');
  return cheerio.load(`<div>${str}</div>`)('div').text().replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

const LABELS = {
  top: ['top notes?', 'head notes?', 'top', 'notes de tête', 'النفحات العليا', 'المقدمة'],
  heart: ['heart notes?', 'middle notes?', 'mid notes?', 'mid', 'heart', 'notes de c(?:œ|oe)ur', 'قلب العطر', 'النفحات الوسطى'],
  base: ['base notes?', 'base', 'notes de fond', 'القاعدة', 'النفحات الأساسية'],
  gender: ['gender', 'الجنس'],
  size: ['size', 'volume', 'capacity', 'الحجم'],
  type: ['type', 'concentration', 'النوع'],
  family: ['fragrance family', 'family', 'olfactory family', 'العائلة العطرية'],
};

/** Find "Label: value" pairs in free text. Repeated labels (e.g. a gift set with 3 perfumes) are all kept. */
export function scanLabels(text) {
  const out = {};
  if (!text) return out;
  const alts = Object.entries(LABELS).flatMap(([k, ps]) => ps.map((p) => [k, p]));
  const re = new RegExp(`(?:^|[\\s>|•.,;])(${alts.map(([, p]) => p).join('|')})\\s*[:：]`, 'gi');
  const hits = [...text.matchAll(re)];
  hits.forEach((m, i) => {
    const label = m[1];
    const key = alts.find(([, p]) => new RegExp(`^(?:${p})$`, 'i').test(label))?.[0];
    const start = m.index + m[0].length;
    const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
    const value = text.slice(start, end).split('\n')[0].trim().replace(/[.,;|]+$/, '');
    if (key && value) (out[key] ??= []).push(value);
  });
  for (const k of ['gender', 'size', 'type', 'family']) if (out[k]) out[k] = out[k][0];
  return out;
}

function notesFromLabels(labels) {
  const res = {};
  for (const k of ['top', 'heart', 'base']) {
    if (!labels[k]) continue;
    const seen = new Set();
    res[k] = labels[k].flatMap((v) => v.split(/[,،;•|]|\band\b|&/)).map(cleanText).filter((n) => {
      if (!n || n.length > 40) return false;
      const key = n.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
  }
  return Object.keys(res).length ? res : null;
}

/** Gift sets: split "name -> Top/Heart/Base notes" groups into one entry per fragrance.
 *  Returns null unless at least two fragrances with notes are found. */
export function parseSetItems(text) {
  if (!text) return null;
  const alts = Object.entries(LABELS).flatMap(([k, ps]) => ps.map((p) => [k, p]));
  const re = new RegExp(`(?:^|[\\s>|•.,;])(${alts.map(([, p]) => p).join('|')})\\s*[:：]`, 'gi');
  const hits = [...text.matchAll(re)];
  if (!hits.length) return null;
  const HEAD = /^(notes?|details?|set includes?|fragrances?|what'?s inside.*|set name.*|description)\s*:?$/i;
  const nameFrom = (lines) => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = cleanText(lines[i]);
      if (l && !HEAD.test(l) && l.length <= 80) return l;
    }
    return '';
  };
  const groups = [];
  let cur = null;
  // A name line seen after the last notes belongs to the NEXT fragrance (as does any family label after it).
  let pending = { name: nameFrom(text.slice(0, hits[0].index).split('\n')), family: '' };
  hits.forEach((m, i) => {
    const key = alts.find(([, p]) => new RegExp(`^(?:${p})$`, 'i').test(m[1]))?.[0];
    const start = m.index + m[0].length;
    const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
    const [first, ...rest] = text.slice(start, end).split('\n');
    const value = cleanText(first)?.replace(/[.,;|]+$/, '') || '';
    if (key === 'top') {
      cur = { raw: pending.name, top: value, heart: '', base: '', family: pending.family };
      groups.push(cur);
      pending = { name: '', family: '' };
    } else if (key === 'family' && (pending.name || !cur)) pending.family ||= value;
    else if (cur && (key === 'heart' || key === 'base') && !cur[key]) cur[key] = value;
    else if (cur && key === 'family' && !cur.family) cur.family = value;
    const next = nameFrom(rest);
    if (next) pending.name = next;
  });
  const seen = new Set();
  const items = groups.map((g) => {
    let name = g.raw.replace(/^\s*\d+\s*[.)\-–:]\s*/, '');
    let family = g.family;
    const fam = name.match(/\(([^)]+)\)/);
    if (fam) { family ||= fam[1].trim(); name = name.replace(fam[0], ''); }
    const size = extractVolume(name)?.replace(/\s/g, '') || '';
    const typeM = name.match(/\b(eau de parfum|eau de toilette|extrait de parfum|parfum|edp|edt)\b/i);
    name = name.replace(/\d+(?:[.,]\d+)?\s?(ml|fl\.?\s?oz|oz)\b/i, '').replace(typeM ? typeM[0] : /$^/, '')
      .replace(/\s*[-–|·,]+\s*$/, '').replace(/^\s*[-–|·,]+\s*/, '').replace(/\s{2,}/g, ' ').trim();
    const type = typeM ? ({ edp: 'Eau de Parfum', edt: 'Eau de Toilette' }[typeM[1].toLowerCase()] || typeM[1].replace(/\b\w/g, (c) => c.toUpperCase()).replace(/ De /, ' de ')) : '';
    return { name, family, type, size, top: g.top, heart: g.heart, base: g.base };
  }).filter((it) => it.name && (it.top || it.heart || it.base) && !seen.has(it.name.toLowerCase()) && seen.add(it.name.toLowerCase()));
  return items.length >= 2 ? items : null;
}

/** Language of a page: <html lang>, else guessed from the title/h1 script. */
export function pageLanguage(html) {
  const $ = cheerio.load(html);
  const attr = ($('html').attr('lang') || '').toLowerCase().split(/[-_]/)[0];
  const text = `${$('title').text()} ${$('h1').first().text()}`;
  const ar = (text.match(/[؀-ۿ]/g) || []).length, latin = (text.match(/[A-Za-z]/g) || []).length;
  if (ar + latin > 5) return ar > latin ? 'ar' : (attr && attr !== 'ar' ? attr : 'en');
  return attr || null;
}

/** URL of the same page in another language, from <link rel="alternate" hreflang="..">. */
export function languageAlternate(html, lang, base) {
  const $ = cheerio.load(html);
  const l = String(lang).toLowerCase();
  const hit = $('link[rel="alternate"][hreflang]').toArray()
    .map((el) => ({ h: String($(el).attr('hreflang')).toLowerCase(), href: $(el).attr('href') }))
    .sort((a, b) => (a.h === l ? -1 : 0) - (b.h === l ? -1 : 0))
    .find((x) => x.href && (x.h === l || x.h.startsWith(`${l}-`) || x.h.startsWith(`${l}_`)));
  try { return hit ? new URL(hit.href, base).href : null; } catch { return null; }
}

const OUT_RE = /(out[\s-]?of[\s-]?stock|sold[\s-]?out|not available for sale|currently unavailable|no longer available|discontinued|غير متوفر|غير متاح|نفذت الكمية|نفدت الكمية|نفد المخزون|نفذ المخزون)/i;
const IN_RE = /(in[\s-]?stock|available now|ready to ship|متوفر|متاح)/i;

/** Is the product buyable right now? Structured data first, then the stock label, then the cart button. */
export function stockStatus($, structured, OTHER = 'header,footer,nav') {
  const raw = String(structured || '').toLowerCase().replace(/^https?:\/\/schema\.org\//, '');
  if (raw) {
    if (/outofstock|out of stock|soldout|sold out|discontinued|out_of_stock/.test(raw)) return { stock_status: 'out_of_stock', stock_source: 'structured' };
    if (/preorder|presale|backorder/.test(raw)) return { stock_status: 'preorder', stock_source: 'structured' };
    if (/instock|in stock|in_stock|limitedavailability|onlineonly|instoreonly/.test(raw)) return { stock_status: 'in_stock', stock_source: 'structured' };
  }
  const own = (el) => $(el).closest(OTHER + ',[class*="related" i],[class*="recommend" i],[class*="similar" i]').length === 0;
  const labels = $('[class*="stock" i],[id*="stock" i],[class*="availability" i],[id*="availability" i],[class*="sold-out" i],[class*="soldout" i],[class*="sold_out" i],.availability_messages,[class*="out-of-stock" i]')
    .filter((_, el) => own(el)).map((_, el) => cleanText($(el).text())).get().filter((t) => t && t.length < 120);
  for (const t of labels) { if (OUT_RE.test(t)) return { stock_status: 'out_of_stock', stock_source: 'label', stock_text: t }; }
  for (const t of labels) { if (IN_RE.test(t)) return { stock_status: 'in_stock', stock_source: 'label', stock_text: t }; }
  const btn = $('button[name="add"],button[name="add-to-cart"],#add_to_cart,#product-addtocart-button,.single_add_to_cart_button,[class*="add-to-cart" i],[class*="add_to_cart" i],[id*="add-to-cart" i],[class*="addtocart" i]')
    .filter((_, el) => own(el)).first();
  if (btn.length) {
    const off = btn.is('[disabled]') || btn.attr('aria-disabled') === 'true' || /\bdisabled\b/i.test(btn.attr('class') || '') || OUT_RE.test(btn.text());
    return { stock_status: off ? 'out_of_stock' : 'in_stock', stock_source: 'button' };
  }
  const main = $('main').length ? $('main').first() : $('body');
  const text = cleanText(main.clone().find(OTHER + ',script,style,[class*="related" i]').remove().end().text()) || '';
  const hit = text.match(OUT_RE);
  if (hit) return { stock_status: 'out_of_stock', stock_source: 'page_text', stock_text: hit[0] };
  return { stock_status: 'unknown', stock_source: null };
}

const STOP = new Set(['women', 'woman', 'men', 'unisex', 'perfume', 'perfumes', 'fragrance', 'fragrances', 'product', 'products', 'shop',
  'item', 'items', 'catalog', 'collection', 'collections', 'parfum', 'cologne', 'toilette', 'with', 'from', 'for', 'the', 'and', 'gift',
  'sets', 'sale', 'offer', 'offers', 'new', 'home', 'store', 'html', 'index', 'detail', 'details', 'view', 'spray']);

/** Words / numbers that identify this product in its own URL and SKU (e.g. "belle", "00000214574", "214574"). */
export function productTokens(pageUrl, sku) {
  const t = new Set();
  let path = '';
  try { path = decodeURIComponent(new URL(pageUrl).pathname).toLowerCase(); } catch { /* ignore */ }
  const segs = path.split('/').filter(Boolean).slice(-3);
  for (const w of segs.join('-').split(/[^a-z0-9\u0600-\u06ff]+/)) {
    if (/^\d{4,}$/.test(w)) { t.add(w); const z = w.replace(/^0+/, ''); if (z.length >= 4) t.add(z); }
    else if (w.length >= 4 && !STOP.has(w) && !/^\d/.test(w)) t.add(w);
  }
  for (const w of String(sku || '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length >= 4) { t.add(w); const z = w.replace(/^0+/, ''); if (/^\d+$/.test(w) && z.length >= 4) t.add(z); }
  }
  return [...t];
}

/** When unrelated photos (menus, banners, other products) outnumber the photos that carry this product's
 *  code/name in their link, keep only the product's own photos. Otherwise keep everything. */
export function relevantImages(urls, pageUrl, sku) {
  const tokens = productTokens(pageUrl, sku);
  if (!tokens.length) return urls;
  const hit = (u) => { const s = String(u).toLowerCase(); let d = s; try { d = decodeURIComponent(s); } catch { /* keep */ } return tokens.some((t) => d.includes(t)); };
  const mine = urls.filter(hit);
  const others = urls.length - mine.length;
  return mine.length >= 2 && others > mine.length ? mine : urls;
}
