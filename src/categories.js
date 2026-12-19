// Product categories: perfumes, watches, makeup, bags (+ "other").
// Set by hand in links.txt / sites.txt with a header line like  [ساعات]  or per link  "URL | ساعات",
// otherwise detected from the page (breadcrumbs, name, URL, description).

export const CATS = {
  perfume: { ar: 'عطور', en: 'Perfumes', emoji: '🌸' },
  watch:   { ar: 'ساعات', en: 'Watches', emoji: '⌚' },
  makeup:  { ar: 'مكياج', en: 'Makeup', emoji: '💄' },
  bag:     { ar: 'شنط', en: 'Bags', emoji: '👜' },
  other:   { ar: 'تاني', en: 'Other', emoji: '📦' },
};

const ALIASES = {
  perfume: ['perfume', 'perfumes', 'fragrance', 'fragrances', 'عطر', 'عطور', 'برفان', 'بخور'],
  watch: ['watch', 'watches', 'ساعة', 'ساعه', 'ساعات'],
  makeup: ['makeup', 'make-up', 'cosmetics', 'مكياج', 'ميك اب', 'ادوات مكياج', 'أدوات مكياج', 'تجميل'],
  bag: ['bag', 'bags', 'handbag', 'handbags', 'شنطة', 'شنطه', 'شنط', 'حقيبة', 'حقيبه', 'حقائب'],
  other: ['other', 'others', 'تاني', 'اخرى', 'أخرى', 'متنوع'],
};

/** "[ساعات]" / "watches" / "حقائب" -> "watch"; unknown -> null. */
export function parseCat(s) {
  const t = String(s || '').replace(/[[\]#:]/g, '').trim().toLowerCase();
  if (!t) return null;
  for (const [k, words] of Object.entries(ALIASES)) if (words.includes(t)) return k;
  return null;
}

const RULES = {
  perfume: /\b(eau de (parfum|toilette|cologne)|parfum|perfume|fragrance|cologne|edp|edt|extrait|attar|oud|musk|body mist|hair mist|bakhoor|incense)\b|عطر|عطور|بخور|دهن عود|مسك/i,
  watch: /\b(watch|watches|wristwatch|chronograph|automatic movement|quartz|smartwatch)\b|ساعة|ساعات/i,
  makeup: /\b(lipstick|lip gloss|lip liner|mascara|foundation|concealer|eyeshadow|eye shadow|eyeliner|blush|bronzer|highlighter|primer|palette|makeup|make-up|cosmetic|nail polish|setting spray|powder|brow)\b|مكياج|احمر شفاه|أحمر شفاه|ماسكارا|كريم أساس/i,
  bag: /\b(bag|handbag|tote|clutch|backpack|wallet|purse|crossbody|shoulder bag|satchel|pouch)\b|شنطة|حقيبة|حقائب|محفظة/i,
};

/** Best guess from the page: breadcrumbs count most, then the name, URL and description. */
export function detectCategory(rec) {
  const m = rec?.metadata || {};
  const parts = [[m.category, 3], [rec?.product_name, 2], [decodeURI(String(rec?.source_url || '')).replace(/[-_/]/g, ' '), 1], [String(m.description || '').slice(0, 400), 1]];
  const score = { perfume: 0, watch: 0, makeup: 0, bag: 0 };
  for (const [text, w] of parts) {
    if (!text) continue;
    for (const k of Object.keys(score)) if (RULES[k].test(text)) score[k] += w;
  }
  if (m.volume || m.concentration) score.perfume += 2;      // "100 ml", "EDP" are perfume signals
  const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0];
  return best[1] > 0 ? best[0] : 'other';
}

/**
 * Read a links file with categories.
 *   [ساعات]                     -> every link below is a watch (until the next header)
 *   https://...  | مكياج        -> this link only
 * Returns [{ url, cat }] (cat null = detect automatically).
 */
export function parseEntries(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const head = line.match(/^\[(.*)\]$/) || line.match(/^#+\s*(.+?)\s*#*$/);
    if (head && !/^https?:/i.test(line)) { const c = parseCat(head[1]); if (c || /^\[/.test(line)) cur = c; continue; }
    if (line.startsWith('#')) continue;
    const [url, tag] = line.split(/\s+\|\s+|\s*\|\s*(?=\S+$)/);
    if (!/^https?:\/\//i.test(url || '')) continue;
    out.push({ url: url.trim(), cat: parseCat(tag) || cur });
  }
  return out;
}
