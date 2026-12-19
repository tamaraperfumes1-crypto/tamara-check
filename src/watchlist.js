// Monitoring list: every product link you ever added, checked every day.
// links.txt = today's NEW links (-> eBay file); watchlist.txt = all links (-> daily check).
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEntries, CATS } from './categories.js';

/** Same product page, written differently -> same key (tracking params, trailing slash, host case). */
export function normalizeUrl(u) {
  try {
    const url = new URL(String(u).trim());
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    for (const k of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|mc_|ref$|ref_|_ga|yclid|igshid)/i.test(k)) url.searchParams.delete(k);
    }
    let s = url.toString();
    if (s.endsWith('/') && url.pathname !== '/') s = s.slice(0, -1);
    return s.replace(/\?$/, '');
  } catch { return null; }
}

/** [{url, cat}] — category from a "[ساعات]" header line or "URL | ساعات" (null = detect automatically). */
export const readEntries = async (file) => { try { return parseEntries(await readFile(file, 'utf8')); } catch { return []; } };
/** Just the links. */
export const readList = async (file) => (await readEntries(file)).map((e) => e.url);

/** Append new links to the watchlist (no duplicates). Returns how many were added. */
export async function addToWatchlist(file, urls, cats = {}) {
  const have = new Set((await readList(file)).map(normalizeUrl).filter(Boolean));
  const fresh = [];
  for (const u of urls) {
    const n = normalizeUrl(u); if (!n || have.has(n)) continue;
    have.add(n); const c = cats[u] || cats[n];
    fresh.push(c && CATS[c] ? `${n} | ${CATS[c].ar}` : n);
  }
  if (!fresh.length) return 0;
  let header = '';
  try { await readFile(file, 'utf8'); } catch {
    header = '# Watchlist: every product here is checked every day (price + stock).\r\n# Links are added automatically from links.txt. Delete a line to stop checking that product.\r\n';
  }
  await appendFile(file, header + fresh.join('\r\n') + '\r\n', 'utf8');
  return fresh.length;
}

/** Move today's processed links into an archive file and leave links.txt empty for tomorrow. */
export async function archiveInput(input, dir, stamp, done = []) {
  const entries = await readEntries(input);
  if (!entries.length) return { moved: 0, kept: 0 };
  const ok = new Set(done.map(normalizeUrl));
  const line = (e) => (e.cat && CATS[e.cat] ? `${e.url} | ${CATS[e.cat].ar}` : e.url);
  const moved = entries.filter((e) => ok.has(normalizeUrl(e.url))).map(line), kept = entries.filter((e) => !ok.has(normalizeUrl(e.url))).map(line);
  await mkdir(dir, { recursive: true });
  if (moved.length) await appendFile(join(dir, `links-done-${stamp}.txt`), moved.join('\r\n') + '\r\n', 'utf8');
  await writeFile(input, '# Put today\'s NEW product links here, one per line.\r\n# Category: a line like [عطور] [ساعات] [مكياج] [شنط] above the links (or leave it out: detected automatically).\r\n# After the daily run they move to watchlist.txt automatically.\r\n' +
    (kept.length ? '# These could not be read last time and will be tried again:\r\n' + kept.join('\r\n') + '\r\n' : ''), 'utf8');
  return { moved: moved.length, kept: kept.length };
}
