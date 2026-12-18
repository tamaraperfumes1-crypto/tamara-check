// Output formatters. JSON keeps full structure; CSV flattens for spreadsheets;
// "ebay" writes eBay Seller Hub's drafts upload template.
import { writeFile, appendFile, access } from 'node:fs/promises';
import { EBAY_INFO_ROWS, EBAY_HEADER, toEbayRow } from './ebay.js';

export const CSV_COLUMNS = [
  'product_name', 'price', 'currency', 'image_urls', 'ingredients', 'source_url', 'extracted_at',
  'brand', 'sku', 'gtin', 'mpn', 'availability', 'volume', 'concentration', 'gender', 'fragrance_family',
  'top_notes', 'heart_notes', 'base_notes', 'category', 'description', 'status', 'warnings',
];

const csvCell = (v) => {
  if (v == null) return '';
  let s = String(v);
  // Neutralize spreadsheet formula injection from scraped text.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvLine = (cells) => cells.map(csvCell).join(',');

export function toRow(r) {
  const m = r.metadata || {}, n = m.fragrance_notes || {};
  return {
    product_name: r.product_name, price: r.price, currency: r.currency,
    image_urls: r.image_urls.join(' | '), ingredients: r.ingredients,
    source_url: r.source_url, extracted_at: r.extracted_at,
    brand: m.brand, sku: m.sku, gtin: m.gtin, mpn: m.mpn, availability: m.availability,
    volume: m.volume, concentration: m.concentration, gender: m.gender, fragrance_family: m.fragrance_family,
    top_notes: n.top?.join(', '), heart_notes: n.heart?.join(', '), base_notes: n.base?.join(', '),
    category: m.category, description: m.description, status: r.status, warnings: r.warnings.join('; '),
  };
}

export function toCsv(records) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const r of records) {
    const row = toRow(r);
    lines.push(csvLine(CSV_COLUMNS.map((c) => row[c])));
  }
  return '﻿' + lines.join('\r\n') + '\r\n'; // BOM so Excel reads Arabic/French text as UTF-8
}

export function toEbayCsv(records, opts = {}, { includeHeader = true } = {}) {
  const pad = (row) => [...row, ...Array(EBAY_HEADER.length - row.length).fill('')];
  const lines = includeHeader ? [...EBAY_INFO_ROWS.map(pad), EBAY_HEADER].map(csvLine) : [];
  for (const r of records) lines.push(csvLine(toEbayRow(r, opts)));
  return lines.join('\r\n') + '\r\n';
}

export const toJson = (records) => JSON.stringify(records.length === 1 ? records[0] : records, null, 2) + '\n';

const exists = (p) => access(p).then(() => true, () => false);

export async function emit(records, { format = 'json', out, append = false, ebay = {} } = {}) {
  if (format === 'ebay') {
    const appending = append && out && (await exists(out));
    const body = toEbayCsv(records, ebay, { includeHeader: !appending });
    if (!out) return void process.stdout.write(body);
    return appending ? appendFile(out, body, 'utf8') : writeFile(out, body, { encoding: 'utf8', mode: 0o600 });
  }
  const body = format === 'csv' ? toCsv(records) : toJson(records);
  if (out) await writeFile(out, body, { encoding: 'utf8', mode: 0o600 });
  else process.stdout.write(body);
}
