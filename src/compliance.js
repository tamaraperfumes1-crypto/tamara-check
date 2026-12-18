// Compliance gate: URL validation, domain deny-list, robots.txt, rate limiting.
import robotsParser from 'robots-parser';
import { config } from './config.js';
import { logger } from './logger.js';

export class ComplianceError extends Error {
  constructor(msg) { super(msg); this.name = 'ComplianceError'; }
}

/** Validate input URL: http(s) only, no credentials, no private/loopback hosts. */
export function validateUrl(raw, { allowLocal = false } = {}) {
  let url;
  try { url = new URL(raw); } catch { throw new ComplianceError(`Invalid URL: ${raw}`); }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new ComplianceError(`Only http(s) URLs are supported: ${raw}`);
  }
  if (url.username || url.password) {
    throw new ComplianceError('URLs containing credentials are not accepted.');
  }
  const host = url.hostname;
  const isPrivate =
    host === 'localhost' || /^127\./.test(host) || /^10\./.test(host) ||
    /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '0.0.0.0' || host === '[::1]' || host.endsWith('.local');
  if (isPrivate && !allowLocal) {
    throw new ComplianceError(`Private/local hosts are blocked (use --allow-local for testing): ${host}`);
  }
  return url;
}

export function checkDenyList(url, denied = config.deniedDomains) {
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const hit = denied.find((d) => host === d || host.endsWith('.' + d));
  if (hit) {
    throw new ComplianceError(
      `${host} is on the deny-list (its terms prohibit scraping). ` +
      `Use the platform's official API instead.`
    );
  }
}

const robotsCache = new Map();

/** Fetch & cache robots.txt per origin. Returns { allowed, crawlDelayMs }. */
export async function checkRobots(url, userAgent, fetchImpl = fetch) {
  const robotsUrl = `${url.origin}/robots.txt`;
  let robots = robotsCache.get(url.origin);
  if (!robots) {
    let body = '';
    try {
      const res = await fetchImpl(robotsUrl, {
        headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      if (res.ok) body = await res.text();
      else if (res.status >= 500) {
        // Server error on robots.txt: conventional, cautious reading is "disallow all".
        throw new ComplianceError(`robots.txt returned ${res.status}; refusing to proceed.`);
      }
      // 4xx (e.g. 404) => no restrictions declared.
    } catch (err) {
      if (err instanceof ComplianceError) throw err;
      throw new ComplianceError(`Could not fetch robots.txt (${err.message}); refusing to proceed.`);
    }
    robots = robotsParser(robotsUrl, body);
    robotsCache.set(url.origin, robots);
  }
  const allowed = robots.isAllowed(url.href, userAgent) !== false;
  const delay = robots.getCrawlDelay(userAgent);
  return { allowed, crawlDelayMs: delay ? delay * 1000 : 0 };
}

/** Per-host rate limiter: guarantees >= minDelayMs between requests to a host. */
export class RateLimiter {
  constructor(minDelayMs = config.minDelayMs) {
    this.minDelayMs = minDelayMs;
    this.last = new Map();
  }
  async wait(host, extraDelayMs = 0) {
    const gap = Math.max(this.minDelayMs, extraDelayMs);
    const prev = this.last.get(host) ?? 0;
    const waitMs = prev + gap - Date.now();
    if (waitMs > 0) {
      logger.debug('rate-limit wait', { host, waitMs });
      await new Promise((r) => setTimeout(r, waitMs));
    }
    this.last.set(host, Date.now());
  }
}

/** Full gate. Throws ComplianceError if the URL must not be fetched. */
export async function assertCompliant(url, { userAgent, fetchImpl } = {}) {
  checkDenyList(url);
  const { allowed, crawlDelayMs } = await checkRobots(url, userAgent ?? config.userAgent, fetchImpl);
  if (!allowed) throw new ComplianceError(`robots.txt disallows ${url.pathname} for this user agent.`);
  return { crawlDelayMs };
}
