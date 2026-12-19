// Whole-site import: from a shop (or one of its category pages) to the list of its product pages.
// Order of attempts, cheapest and most exact first:
//   1. Shopify catalogue feed   /products.json  (or /collections/<x>/products.json for a category)
//   2. sitemaps listed in robots.txt (or /sitemap.xml), product sitemaps first
//   3. the category/listing pages themselves: product links + "next page" links
// Every request passes robots.txt and the per-site rate limit. Nothing is bought, posted or logged into.
import * as cheerio from 'cheerio';
import { validateUrl, assertCompliant, RateLimiter } from './compliance.js';
import { normalizeUrl } from './watchlist.js';
import { config } from './config.js';
import { logger } from './logger.js';

const PRODUCT_PATH = /\/(products?|p|item|items|dp|pd|shop\/[^/]+\/[^/]+)\/[^/?#]+|\/p\d{5,}|-p-\d+|\/\d{6,}(\.html)?$|\.html$/i;
const NOT_PRODUCT = /\/(cart|checkout|account|login|register|search|wishlist|blog|blogs|pages?|policies|policy|contact|about|faq|collections?\/?$|categor(y|ies)\/?$|brands?\/?$)(\/|$|\?)|\.(jpg|jpeg|png|webp|gif|svg|pdf|css|js|xml)(\?|$)/i;
export const looksLikeProduct = (u) => { try { const p = new URL(u).pathname; return PRODUCT_PATH.test(p) && !NOT_PRODUCT.test(p); } catch { return false; } };

export async function discoverProducts(start, { max = 500, limiter = new RateLimiter(config.minDelayMs), userAgent = config.userAgent, allowLocal = false, fetchImpl = fetch, maxPages = 40, log = (m) => logger.info(m) } = {}) {
  const base = validateUrl(start, { allowLocal });
  const origin = base.origin, host = base.host;
  const found = new Map();   // normalized url -> true
  const add = (u) => {
    if (found.size >= max) return false;
    let abs; try { abs = new URL(u, base).href; } catch { return true; }
    if (new URL(abs).host !== host) return true;
    const n = normalizeUrl(abs); if (n && !found.has(n)) found.set(n, true);
    return found.size < max;
  };
  const get = async (url, accept) => {
    const u = validateUrl(url, { allowLocal });
    const { crawlDelayMs } = await assertCompliant(u, { userAgent, fetchImpl });
    await limiter.wait(u.host, crawlDelayMs);
    const res = await fetchImpl(u.href, { headers: { 'User-Agent': userAgent, Accept: accept, 'Accept-Language': 'en' }, redirect: 'follow', signal: AbortSignal.timeout(config.timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${u.href}`);
    return { text: await res.text(), type: res.headers.get('content-type') || '', url: res.url || u.href };
  };
  const path = base.pathname.replace(/\/+$/, '');

  // 1) Shopify feed
  const coll = path.match(/^(\/collections\/[^/]+)/);
  for (let page = 1; page <= 20 && found.size < max; page++) {
    let data;
    try { const r = await get(`${origin}${coll ? coll[1] : ''}/products.json?limit=250&page=${page}`, 'application/json'); data = JSON.parse(r.text); }
    catch { break; }
    if (!Array.isArray(data?.products) || !data.products.length) break;
    for (const p of data.products) if (p.handle && !add(`${origin}/products/${p.handle}`)) break;
    if (page === 1) log(`  shop feed found (Shopify): reading the catalogue`);
  }
  if (found.size) return finish('shop feed');

  // 2) sitemaps (whole shop only — a category link means "just this category")
  if (!path || path === '' ) {
    const maps = [];
    try {
      const robots = await fetchImpl(`${origin}/robots.txt`, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(config.timeoutMs) });
      if (robots.ok) for (const m of (await robots.text()).matchAll(/^\s*sitemap:\s*(\S+)/gim)) maps.push(m[1]);
    } catch {}
    if (!maps.length) maps.push(`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`);
    const seen = new Set();
    const queue = [...maps];
    let read = 0;
    while (queue.length && read < 25 && found.size < max) {
      const sm = queue.shift(); if (seen.has(sm)) continue; seen.add(sm); read++;
      let xml; try { xml = (await get(sm, 'application/xml,text/xml')).text; } catch { continue; }
      const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi)].map((m) => m[1].replace(/&amp;/g, '&'));
      if (/<sitemapindex/i.test(xml)) {   // product sitemaps first, skip blog/page/image maps
        const kids = locs.filter((l) => !/(blog|post|page|article|image|video|categor|collection|brand|tag)/i.test(l));
        queue.unshift(...kids.sort((a, b) => /product/i.test(b) - /product/i.test(a)));
        continue;
      }
      const productMap = /product/i.test(sm);
      for (const l of locs) if ((productMap || looksLikeProduct(l)) && !add(l)) break;
    }
    if (found.size) return finish('sitemap');
  }

  // 3) listing pages + pagination
  const pages = [base.href], visited = new Set();
  while (pages.length && visited.size < maxPages && found.size < max) {
    const url = pages.shift(); if (visited.has(url)) continue; visited.add(url);
    let html; try { html = (await get(url, 'text/html')).text; } catch (e) { log(`  could not read ${url}: ${e.message}`); continue; }
    const $ = cheerio.load(html);
    const before = found.size;
    const grid = $('[class*="product" i] a[href], [data-product-id] a[href], li[class*="item" i] a[href], article a[href]');
    (grid.length ? grid : $('a[href]')).each((_, a) => { const h = $(a).attr('href'); try { const abs = new URL(h, url).href; if (looksLikeProduct(abs)) return add(abs); } catch {} return true; });
    const next = $('link[rel="next"]').attr('href') || $('a[rel="next"]').attr('href') ||
      $('a').filter((_, a) => /^(next|›|»|التالي|التالى)$/i.test($(a).text().trim()) || /next/i.test($(a).attr('aria-label') || '')).first().attr('href');
    if (next) { try { pages.push(new URL(next, url).href); } catch {} }
    else if (found.size > before) {   // "?page=2" style without a next link
      const u = new URL(url); const n = Number(u.searchParams.get('page') || 1) + 1; u.searchParams.set('page', String(n));
      if (n <= maxPages) pages.push(u.href);
    }
    if (found.size === before && visited.size > 1) break;   // a page with no new products = the end
  }
  return finish('category pages');

  function finish(how) {
    const urls = [...found.keys()];
    log(`  ${urls.length} product link(s) found via ${how}${urls.length >= max ? ` (stopped at the limit of ${max})` : ''}`);
    return { urls, how };
  }
}
