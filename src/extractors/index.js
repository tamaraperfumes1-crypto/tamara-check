// Extractor registry. Site modules run first; generic fills anything they leave empty.
import { extractGeneric } from './generic.js';
import exampleShop from './sites/example-shop.js';

// Register site-specific modules here. Each: { name, matches(url): bool, extract(html, url, generic) }
const SITE_MODULES = [exampleShop];

export function getSiteModule(url) {
  return SITE_MODULES.find((m) => m.matches(url)) || null;
}

const isEmpty = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0);

/** Shallow-merge site result over generic result, recursing one level into metadata. */
function merge(base, override) {
  const out = { ...base, metadata: { ...base.metadata }, field_sources: { ...base.field_sources } };
  for (const [k, v] of Object.entries(override || {})) {
    if (k === 'metadata') {
      for (const [mk, mv] of Object.entries(v || {})) if (!isEmpty(mv)) out.metadata[mk] = mv;
    } else if (k !== 'field_sources' && !isEmpty(v)) {
      out[k] = v; out.field_sources[k] = 'site-module';
    }
  }
  return out;
}

export function extract(html, url) {
  const generic = extractGeneric(html, url);
  const site = getSiteModule(new URL(url));
  if (!site) return { ...generic, extractor: 'generic' };
  const specific = site.extract(html, url, generic);
  return { ...merge(generic, specific), extractor: site.name };
}
