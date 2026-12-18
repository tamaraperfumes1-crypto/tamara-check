// Fetch layer: static HTTP (fast, default) or headless browser (for JS-rendered pages).
// Both return { html, finalUrl, status } so extractors never care how the page was loaded.
import { config } from './config.js';
import { logger } from './logger.js';

export const DEFAULT_LANG = 'en';   // keep the site's English text unless --lang says otherwise

/** Headers that ask the site for a single language (no Arabic fallback when lang=en). */
export function langHeaders(lang = DEFAULT_LANG) {
  const l = String(lang || DEFAULT_LANG).toLowerCase();
  const odoo = { en: 'en_US', ar: 'ar_001', fr: 'fr_FR' }[l] || l;
  return {
    'Accept-Language': l === 'en' ? 'en-US,en;q=0.9' : `${l},${l}-${l.toUpperCase()};q=0.9`,
    // Odoo / several Gulf store platforms pick the language from these cookies.
    Cookie: `frontend_lang=${odoo}; lang=${l}; language=${l}; locale=${l}`,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function fetchStatic(url, { userAgent = config.userAgent, fetchImpl = fetch, lang = DEFAULT_LANG } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      const res = await fetchImpl(url, {
        headers: {
          'User-Agent': userAgent,
          Accept: 'text/html,application/xhtml+xml',
          ...langHeaders(lang),
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      if ((res.status === 429 || res.status === 503) && attempt < config.maxRetries) {
        const retryAfter = Number(res.headers.get('retry-after')) || 0;
        const backoff = Math.max(retryAfter * 1000, 2000 * 2 ** attempt);
        logger.warn('server asked us to slow down', { status: res.status, backoff });
        attempt++; await sleep(backoff); continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const type = res.headers.get('content-type') || '';
      if (!type.includes('html')) throw new Error(`Not an HTML page (content-type: ${type})`);
      return { html: await res.text(), finalUrl: res.url || url, status: res.status };
    } catch (err) {
      if (attempt >= config.maxRetries || /HTTP 4\d\d|Not an HTML/.test(err.message)) throw err;
      attempt++;
      logger.warn('fetch failed, retrying', { error: err.message, attempt });
      await sleep(2000 * 2 ** attempt);
    }
  }
}

/** Render with Playwright. Waits for network idle and lazy images, without clicking or submitting anything. */
export async function fetchDynamic(url, { userAgent = config.userAgent, lang = DEFAULT_LANG } = {}) {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    throw new Error('Playwright not installed. Run: npm i playwright && npx playwright install chromium');
  }
  const browser = await chromium.launch({ headless: true });
  try {
    const l = String(lang || DEFAULT_LANG).toLowerCase();
    const { Cookie, ...headers } = langHeaders(l);
    // Force the browser language (otherwise it follows Windows, e.g. Arabic).
    const context = await browser.newContext({
      userAgent, javaScriptEnabled: true, locale: l === 'en' ? 'en-US' : l, extraHTTPHeaders: headers,
    });
    const host = new URL(url).hostname;
    await context.addCookies(Cookie.split('; ').map((kv) => {
      const [name, value] = kv.split('=');
      return { name, value, domain: host, path: '/' };
    }));
    const page = await context.newPage();
    // Skip heavy media/fonts: we only need image URLs, not bytes.
    await page.route('**/*', (route) => {
      const t = route.request().resourceType();
      return ['media', 'font'].includes(t) ? route.abort() : route.continue();
    });
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: config.timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    // Gentle scroll to trigger lazy-loaded gallery images.
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 700) {
        window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 200));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(800);
    return { html: await page.content(), finalUrl: page.url(), status: res?.status() ?? 0 };
  } finally {
    await browser.close();
  }
}
