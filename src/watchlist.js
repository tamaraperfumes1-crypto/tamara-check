// Monitoring list: every product link you ever added, checked every day.
// links.txt = today's NEW links (-> eBay file); watchlist.txt = all links (-> daily check).
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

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

export const readList = async (file) => {
  try {
    return (await readFile(file, 'utf8')).replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  } catch { return []; }
};

/** Append new links to the watchlist (no duplicates). Returns how many were added. */
export async function addToWatchlist(file, urls) {
  const have = new Set((await readList(file)).map(normalizeUrl).filter(Boolean));
  const fresh = [];
  for (const u of urls) { const n = normalizeUrl(u); if (n && !have.has(n)) { have.add(n); fresh.push(n); } }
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
  const lines = await readList(input);
  if (!lines.length) return { moved: 0, kept: 0 };
  const ok = new Set(done.map(normalizeUrl));
  const moved = lines.filter((l) => ok.has(normalizeUrl(l))), kept = lines.filter((l) => !ok.has(normalizeUrl(l)));
  await mkdir(dir, { recursive: true });
  if (moved.length) await appendFile(join(dir, `links-done-${stamp}.txt`), moved.join('\r\n') + '\r\n', 'utf8');
  await writeFile(input, '# Put today\'s NEW product links here, one per line.\r\n# After the daily run they move to watchlist.txt automatically.\r\n' +
    (kept.length ? '# These could not be read last time and will be tried again:\r\n' + kept.join('\r\n') + '\r\n' : ''), 'utf8');
  return { moved: moved.length, kept: kept.length };
}
