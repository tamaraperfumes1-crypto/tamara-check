// Orchestration: validate -> compliance gate -> rate-limit -> fetch -> extract -> normalize.
import { validateUrl, assertCompliant, RateLimiter } from './compliance.js';
import { fetchStatic, fetchDynamic, DEFAULT_LANG } from './fetcher.js';
import { extract } from './extractors/index.js';
import { pageLanguage, languageAlternate } from './extractors/generic.js';
import { buildRecord } from './validate.js';
import { config } from './config.js';
import { logger } from './logger.js';

export async function scrapeProduct(inputUrl, opts = {}) {
  const {
    mode = 'auto',             // 'static' | 'dynamic' | 'auto' (static, then browser if fields or photos are missing)
    limiter = new RateLimiter(opts.minDelayMs ?? config.minDelayMs),
    userAgent = config.userAgent,
    allowLocal = false,
    fetchImpl = fetch,
    lang = DEFAULT_LANG,
    purpose = 'new',
  } = opts;

  const first = validateUrl(inputUrl, { allowLocal });
  let target = first;
  let { crawlDelayMs } = await assertCompliant(first, { userAgent, fetchImpl });

  const load = async (url, how) => {
    await limiter.wait(url.host, crawlDelayMs);
    logger.info('fetching', { url: url.href, mode: how });
    return how === 'dynamic'
      ? fetchDynamic(url.href, { userAgent, lang })
      : fetchStatic(url.href, { userAgent, fetchImpl, lang });
  };

  const run = async (how) => {
    let page = await load(target, how);
    // Wrong language? Follow the page's own link to its version in the wanted language (once).
    const got = pageLanguage(page.html);
    if (got && got !== lang) {
      const alt = languageAlternate(page.html, lang, page.finalUrl);
      if (alt && alt !== page.finalUrl) {
        try {
          const altUrl = validateUrl(alt, { allowLocal });
          ({ crawlDelayMs } = await assertCompliant(altUrl, { userAgent, fetchImpl }));
          logger.info('page came back in another language, switching to its version', { got, want: lang, url: alt });
          target = altUrl;
          page = await load(target, how);
        } catch (err) { logger.warn('could not open the other-language version', { error: err.message }); }
      }
    }
    const rec = buildRecord(extract(page.html, page.finalUrl), { sourceUrl: first.href, finalUrl: page.finalUrl });
    const final = pageLanguage(page.html);
    if (final && final !== lang) rec.warnings.push(`page_language:${final}`);
    if (rec.image_urls.length < 2) rec.warnings.push('few_images');
    return rec;
  };

  if (mode !== 'auto') return run(mode);

  const rec = await run('static');
  const good = purpose === 'check'
    ? rec.price != null && rec.metadata?.stock_status && rec.metadata.stock_status !== 'unknown'
    : rec.status === 'ok' && !rec.warnings.includes('few_images') && !rec.warnings.some((w) => w.startsWith('page_language'));
  if (good) return rec;
  logger.info('static fetch incomplete, retrying with headless browser', { warnings: rec.warnings });
  try {
    const dyn = await run('dynamic');
    const score = (r) => r.warnings.length * 100 - r.image_urls.length;   // fewer gaps first, then more photos
    return score(dyn) <= score(rec) ? dyn : rec;
  } catch (err) {
    logger.warn('dynamic render unavailable, returning static result', { error: err.message });
    return rec;
  }
}
