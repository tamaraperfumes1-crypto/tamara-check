// Final record assembly + validation. Never throws on missing data: missing fields become
// null and are reported in `warnings`, so a partial record is still usable.
import { normalizeImages, cleanText } from './normalize.js';
import { config } from './config.js';

export const REQUIRED = ['product_name', 'price', 'image_urls'];

export function buildRecord(raw, { sourceUrl, finalUrl, maxImages = config.maxImages }) {
  const base = finalUrl || sourceUrl;
  const record = {
    product_name: cleanText(raw.product_name),
    image_urls: normalizeImages(raw.image_urls || [], base, maxImages),
    price: typeof raw.price === 'number' && raw.price >= 0 ? Math.round(raw.price * 1000) / 1000 : null,
    currency: raw.currency || null,
    ingredients: cleanText(raw.ingredients),
    source_url: sourceUrl,
    extracted_at: new Date().toISOString(),
    metadata: raw.metadata || {},
    extractor: raw.extractor || 'generic',
    field_sources: raw.field_sources || {},
    warnings: [],
  };
  if (record.metadata.canonical_url) {
    record.metadata.canonical_url = new URL(record.metadata.canonical_url, base).href;
  }

  for (const f of REQUIRED) {
    const v = record[f];
    if (v == null || (Array.isArray(v) && !v.length)) record.warnings.push(`missing:${f}`);
  }
  if (record.price != null && !record.currency) record.warnings.push('price_without_currency');
  if (record.price === 0) record.warnings.push('price_is_zero');
  if (record.product_name && record.product_name.length > 300) record.warnings.push('name_suspiciously_long');
  if (raw.price_raw && record.price == null) record.warnings.push(`unparsed_price:${raw.price_raw.slice(0, 40)}`);

  record.status = record.warnings.some((w) => w.startsWith('missing:')) ? 'partial' : 'ok';
  return record;
}
