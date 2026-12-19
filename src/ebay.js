// eBay Seller Hub "Create new drafts" template (US). Upload via Seller Hub > Reports > Uploads.
// Image URL is blank by default. With --images it is filled with the page's image URLs
// (pipe-separated, https only). Only use that for images you have permission to use
// (e.g. official brand images you're authorised to use as a reseller).
// Titles/descriptions are generated from structured fields in our own wording,
// never copied from the source page's marketing text.
import { createHash } from 'node:crypto';
import { config } from './config.js';
import { detectCategory } from './categories.js';

// eBay.com leaf categories for the non-perfume types (perfume uses config.ebayCategories by gender).
// Makeup has many leaf categories (lipstick, mascara, ...): left empty so you pick it on the draft.
export const EBAY_TYPE_CATEGORY = { watch: 31387, bag: 169291, makeup: null, other: null };

export const EBAY_INFO_ROWS = [
  ['#INFO', 'Version=0.0.2', 'Template= eBay-draft-listings-template_US'],
  ['#INFO Action and Category ID are required fields. 1) Set Action to Draft 2) Please find the category ID for your listings here: https://pages.ebay.com/sellerinformation/news/categorychanges.html'],
  ["#INFO After you've successfully uploaded your draft from the Seller Hub Reports tab, complete your drafts to active listings here: https://www.ebay.com/sh/lst/drafts"],
  ['#INFO'],
];
export const EBAY_HEADER = [
  'Action(SiteID=US|Country=US|Currency=USD|Version=1193|CC=UTF-8)', 'Custom label (SKU)', 'Category ID',
  'Title', 'UPC', 'Price', 'Quantity', 'Item photo URL', 'Condition ID', 'Description', 'Format',
];

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function detectGender(rec) {
  const m = rec.metadata || {};
  const text = `${m.gender || ''} ${rec.product_name || ''} ${m.category || ''}`.toLowerCase();
  if (/unisex|للجنسين/.test(text)) return 'unisex';
  if (/\b(women|woman|female|feminine|her|ladies|pour femme)\b|نسائي/.test(text)) return 'women';
  if (/\b(men|man|male|masculine|him|homme|pour homme)\b|رجالي/.test(text)) return 'men';
  return null;
}

const GENDER_WORD = { women: 'Women', men: 'Men', unisex: 'Unisex' };
const SHORT_CONC = { 'Eau de Parfum': 'EDP', 'Eau de Toilette': 'EDT', 'Eau de Cologne': 'EDC', 'Extrait de Parfum': 'Extrait' };

/** SEO title, max 80 chars: Brand + Name + Size + Concentration + Gender + extras. */
export function buildTitle(rec, brand) {
  const m = rec.metadata || {};
  const name = (rec.product_name || '').replace(new RegExp(`^${(brand || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`, 'i'), '');
  const size = m.volume ? m.volume.replace(/\s/g, '').replace('flo', 'fl o') : '';
  const gender = GENDER_WORD[detectGender(rec)] || '';
  const lower = (s) => s.toLowerCase();
  const has = (t) => lower(`${brand} ${name}`).includes(lower(t));
  const parts = [brand, name];
  if (size && !has(size) && !has(m.volume || '')) parts.push(size);
  const conc = m.concentration && !has(m.concentration) ? m.concentration : '';
  const extras = [];
  if (gender && !has(gender)) extras.push(gender);
  if (/\bset\b/i.test(name) && !/gift/i.test(name)) extras.push('Gift Set');
  if (m.fragrance_family) extras.push(m.fragrance_family.split(/[,/]/)[0].trim());
  extras.push('New');

  const join = (arr) => arr.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  let title = join([...parts, conc]);
  if (title.length > 80 && conc) title = join([...parts, SHORT_CONC[conc] || '']);
  for (const e of extras) {
    const next = join([title, e]);
    if (next.length <= 80) title = next;
  }
  if (title.length > 80) title = title.slice(0, 80).replace(/\s+\S*$/, '');
  return title;
}

export function buildDescription(rec, brand) {
  const m = rec.metadata || {};
  const n = m.fragrance_notes || {};
  const isPerfume = (m.item_type || detectCategory(rec)) === 'perfume';
  const specs = [
    ['Brand', brand], ['Product', rec.product_name], ['Size', isPerfume ? m.volume : null], ['Type', m.concentration], ['Model', m.mpn],
    ['Gender', GENDER_WORD[detectGender(rec)]], ['Fragrance family', m.fragrance_family],
  ].filter(([, v]) => v);
  const notes = [['Top notes', n.top], ['Heart notes', n.heart], ['Base notes', n.base]].filter(([, v]) => v?.length);
  return [
    `<h2>${esc([brand, rec.product_name].filter(Boolean).join(' '))}</h2>`,
    `<ul>${specs.map(([k, v]) => `<li><b>${esc(k)}:</b> ${esc(v)}</li>`).join('')}</ul>`,
    notes.length ? `<h3>Fragrance notes</h3><ul>${notes.map(([k, v]) => `<li><b>${esc(k)}:</b> ${esc(v.join(', '))}</li>`).join('')}</ul>` : '',
    rec.ingredients ? `<h3>Ingredients</h3><p>${esc(rec.ingredients)}</p>` : '',
    '<p>Brand new in original packaging. 100% authentic.</p>',
    (m.item_type || detectCategory(rec)) === 'perfume' ? '<p>Perfume contains alcohol and is shipped according to carrier rules for flammable liquids.</p>' : '',
  ].join('');
}

export function toEbayRow(rec, { brand, price, quantity = 1, images = false } = {}) {
  const m = rec.metadata || {};
  const b = m.brand || brand || '';
  const gender = detectGender(rec);
  const type = m.item_type || detectCategory(rec);
  const category = type === 'perfume' ? config.ebayCategories[gender] ?? config.ebayCategories.unisex : EBAY_TYPE_CATEGORY[type] ?? '';
  const sku = m.sku || `PX-${createHash('sha1').update(rec.source_url).digest('hex').slice(0, 8).toUpperCase()}`;
  const photos = images ? (rec.image_urls || []).filter((u) => u.startsWith('https://')).slice(0, 12).join('|') : '';
  return [
    'Draft', sku, category === '' ? '' : String(category), buildTitle(rec, b), m.gtin || 'Does not apply',
    price != null ? String(price) : '', String(quantity), photos, 'NEW', buildDescription(rec, b), 'FixedPrice',
  ];
}
