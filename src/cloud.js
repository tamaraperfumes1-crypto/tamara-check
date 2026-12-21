#!/usr/bin/env node
// TAMARA cloud: the daily supplier check runs on GitHub (free), so the computer can stay off.
//
//   node src/cloud.js run      (on GitHub Actions)  check every product, publish the phone dashboard, notify
//   node src/cloud.js setup    (on your computer)   one-time: upload this tool to your GitHub repo + secrets
//   node src/cloud.js sync     (on your computer)   send watchlist.txt (encrypted) to the cloud
//
// Privacy: the repo and website are public, but the watchlist and the results are encrypted with
// your password (AES-256-GCM). Without the password nobody can see your suppliers or prices.
import { readFile, writeFile, mkdir, copyFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encryptJson, decryptJson } from './crypto.js';
import * as NOTIFY_MOD from './notify.js';
import dns from 'node:dns';
import net from 'node:net';

// Some home internet lines have broken IPv6: the browser falls back to IPv4 by itself, Node may just time out.
try { dns.setDefaultResultOrder('ipv4first'); } catch {}
try { net.setDefaultAutoSelectFamily?.(true); net.setDefaultAutoSelectFamilyAttemptTimeout?.(500); } catch {}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WATCH_ENC = 'data/watchlist.enc';
const API = () => (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');

// ───────────────────────────── snapshot (what the dashboard shows) ─────────────────────────────
const keep = (h, date, price) => {
  const out = (h || []).filter((x) => x[0] !== date);
  if (typeof price === 'number') out.push([date, price]);
  return out.slice(-30);
};

/** Previous snapshot item -> record shape that compareRuns() understands. */
export function itemToRecord(it) {
  return {
    source_url: it.u, product_name: it.n, price: it.p ?? null, currency: it.cur || null,
    status: it.err ? 'error' : 'ok', error: it.err || undefined, image_urls: it.img ? [it.img] : [],
    metadata: { item_type: it.cat || null, brand: it.b || null, stock_status: it.s || 'unknown', regular_price: it.rp ?? null, on_sale: !!it.sale, discount_pct: it.pct ?? null },
  };
}

/** Today's records + yesterday's snapshot -> today's snapshot (small: ~200 bytes per product). */
export function buildSnapshot(records, failed, changes, prev, when = new Date()) {
  const { localDate } = { localDate: (d) => new Date(d.getTime() + 3 * 3600e3).toISOString().slice(0, 10) }; // Kuwait day
  const day = localDate(when);
  const old = new Map((prev?.items || []).map((it) => [it.u, it]));
  const chg = new Map();
  for (const c of changes) (chg.get(c.url) || chg.set(c.url, []).get(c.url)).push(c.type);
  const items = [];
  for (const r of records) {
    const m = r.metadata || {}, o = old.get(r.source_url);
    const types = chg.get(r.source_url) || [];
    items.push({
      u: r.source_url, n: r.product_name || o?.n || '', b: m.brand || o?.b || '', img: (r.image_urls || []).find((x) => /^https:/i.test(x)) || o?.img || '',
      cat: m.item_type || o?.cat || 'other',
      p: r.price ?? null, rp: m.on_sale ? m.regular_price ?? null : null, cur: r.currency || o?.cur || '', s: m.stock_status || 'unknown',
      sale: !!m.on_sale, pct: m.on_sale ? m.discount_pct ?? null : null,
      chg: types, since: types.length ? day : o?.since || day, first: o?.first || day,
      was: o ? { p: o.p, rp: o.rp, s: o.s, sale: o.sale } : null, h: keep(o?.h, day, r.price),
    });
  }
  for (const f of failed) {
    const o = old.get(f.source_url);
    const types = chg.get(f.source_url) || [];
    items.push({ ...(o || { u: f.source_url, n: '', b: '', img: '', p: null, rp: null, cur: '', s: 'unknown', sale: false, pct: null, first: day, h: [] }),
      cat: f.item_type || o?.cat || 'other', err: String(f.error || 'error').slice(0, 160), chg: types, since: types.length ? day : o?.since || day, was: o ? { p: o.p, rp: o.rp, s: o.s, sale: o.sale } : null });
  }
  const count = (fn) => items.filter(fn).length;
  return {
    v: 1, checked_at: when.toISOString(), day, progress: progressTopic(process.env.NTFY_TOPIC),
    ...(process.env.TRIGGER_TOKEN ? { trigger: process.env.TRIGGER_TOKEN } : {}),   // «Actions only» token for the phone button; inside the encrypted file
    totals: { all: items.length, in: count((i) => !i.err && i.s === 'in_stock'), out: count((i) => !i.err && i.s === 'out_of_stock'),
      sale: count((i) => !i.err && i.sale), changed: count((i) => i.chg.length), errors: count((i) => i.err) },
    items,
  };
}

// ───────────────────────────── progress (0–100%) for the phone dashboard ─────────────────────────────
// Sent to a second, silent ntfy topic (your phone is not subscribed to it, so no notification);
// the dashboard reads it to draw the progress bar. Only numbers go there, never product data.
export const progressTopic = (topic) => (topic ? `${topic}-progress` : '');
export async function sendProgress(pct, extra = {}) {
  const topic = progressTopic(process.env.NTFY_TOPIC);
  if (!topic) return;
  const base = (process.env.NTFY_URL || 'https://ntfy.sh').replace(/\/$/, '');
  try {
    await fetch(`${base}/`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ topic, priority: 1, message: JSON.stringify({ pct: Math.round(pct), at: Date.now(), run: process.env.GITHUB_RUN_ID || '', ...extra }) }) });
  } catch { /* progress is nice-to-have */ }
}

// ───────────────────────────── WhatsApp (CallMeBot, free for personal use) ─────────────────────────────
export function whatsappText({ changes, records, failed = [] }, { siteUrl = '', when = new Date(), manual = false } = {}) {
  const { groupChanges, EVENT } = NOTIFY_MOD;
  const byUrl = new Map([...records, ...failed].map((r) => [r.source_url, r]));
  const groups = groupChanges(changes);
  const day = when.toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'long', timeZone: 'Asia/Kuwait' });
  const time = when.toLocaleTimeString('ar-EG-u-nu-latn', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kuwait' });
  const total = records.length + failed.length;
  const inS = records.filter((r) => r.metadata?.stock_status === 'in_stock').length;
  const outS = records.filter((r) => r.metadata?.stock_status === 'out_of_stock').length;
  const sale = records.filter((r) => r.metadata?.on_sale).length;
  const money = (n, c) => (typeof n === 'number' ? `${n.toFixed(/KWD|BHD|OMR/i.test(c || '') ? 3 : 2)} ${c || ''}`.trim() : '—');
  const lines = [`*TAMARA · ${manual ? 'فحص يدوي' : 'فحص الصبح'}* — ${day} ${time}`,
    groups.length ? `${groups.length} منتج اتغيّر من ${total}` : `✅ مفيش تغيير — اتفحص ${total} منتج`,
    `📦 متاح ${inS} · غير متاح ${outS} · خصم ${sale}`];
  const order = ['out_of_stock', 'removed', 'sale_started', 'back_in_stock', 'price_up', 'price_down', 'sale_ended', 'error'];
  for (const t of order) {
    const gs = groups.filter((g) => g[0].type === t);
    if (!gs.length) continue;
    lines.push('', `*${EVENT[t].head({ pct: '' }).replace(/\s+%?$/, '')} (${gs.length})*`);
    for (const g of gs.slice(0, 8)) {
      const r = byUrl.get(g[0].url) || {}, m = r.metadata || {};
      let l = `• ${r.product_name || g[0].name || g[0].url}`;
      if (typeof r.price === 'number') l += ` — ${money(r.price, r.currency)}`;
      if (m.on_sale && m.regular_price != null) l += ` بدل ${money(m.regular_price, r.currency)} (خصم ${m.discount_pct}%)`;
      else { const pc = g.find((c) => c.type === 'price_up' || c.type === 'price_down'); if (pc) l += ` (كان ${money(pc.before, r.currency)})`; }
      lines.push(l);
    }
    if (gs.length > 8) lines.push(`… و${gs.length - 8} كمان`);
  }
  if (siteUrl) lines.push('', `📊 اللوحة: ${siteUrl}/?f=changed`);
  let text = lines.join('\n');
  if (text.length > 1800) text = text.slice(0, 1750) + `\n…\n📊 ${siteUrl}/?f=changed`;
  return text;
}
export async function sendWhatsApp(text, { phone = process.env.WA_PHONE, apikey = process.env.WA_APIKEY, fetchImpl = fetch } = {}) {
  if (!phone || !apikey) return false;
  const base = (process.env.CALLMEBOT_URL || 'https://api.callmebot.com').replace(/\/$/, '');
  const url = `${base}/whatsapp.php?phone=${encodeURIComponent(phone)}&apikey=${encodeURIComponent(apikey)}&text=${encodeURIComponent(text)}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
  const body = await res.text();
  const plain = body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!res.ok || !/queued|sent|success/i.test(plain)) throw new Error(`WhatsApp (CallMeBot) answered: ${plain.slice(0, 160) || res.status}`);
  return true;
}

// ───────────────────────────── daily guard: one morning check per day ─────────────────────────────
// GitHub may start a scheduled run late or twice; several morning triggers exist, the first one wins.
const kuwait = (d) => new Date(d.getTime() + 3 * 3600e3);
export function alreadyCheckedToday(prev, now = new Date()) {
  if (!prev?.checked_at) return false;
  const p = kuwait(new Date(prev.checked_at)), n = kuwait(now);
  return p.toISOString().slice(0, 10) === n.toISOString().slice(0, 10) && p.getUTCHours() >= 5;   // a check after 05:00 Kuwait today
}
const isDailyTrigger = () => process.env.GITHUB_EVENT_NAME === 'schedule' || String(process.env.DAILY_INPUT || '') === 'true';

// ───────────────────────────── run (GitHub Actions) ─────────────────────────────
function siteUrlFromEnv() {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/$/, '');
  const [owner, repo] = String(process.env.GITHUB_REPOSITORY || '').split('/');
  if (!owner || !repo) return '';
  return repo.toLowerCase() === `${owner.toLowerCase()}.github.io` ? `https://${repo.toLowerCase()}` : `https://${owner.toLowerCase()}.github.io/${repo}`;
}

async function fetchPrevious(siteUrl, password) {
  if (!siteUrl) return null;
  try {
    const res = await fetch(`${siteUrl}/data.enc?t=${Date.now()}`, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    return await decryptJson(await res.json(), password);
  } catch (e) { console.warn('no previous snapshot:', e.message); return null; }
}

/** Different shops are checked in parallel; each shop still gets one request every few seconds. */
async function checkAll(urls, { scrapeProduct, limiter, userAgent, parallelHosts = 4, log = console.log, onProgress = null }) {
  const byHost = new Map();
  for (const u of urls) { let h = 'x'; try { h = new URL(u).host; } catch {} (byHost.get(h) || byHost.set(h, []).get(h)).push(u); }
  const queues = [...byHost.values()].sort((a, b) => b.length - a.length);
  const records = [], failed = [];
  let done = 0;
  const worker = async () => {
    for (let q; (q = queues.shift());) {
      for (const url of q) {
        if (onProgress) onProgress(done, urls.length);
        try { records.push(await scrapeProduct(url, { mode: process.env.CHECK_MODE || 'auto', limiter, userAgent, purpose: 'check', allowLocal: process.env.ALLOW_LOCAL === '1' })); }
        catch (e) { failed.push({ source_url: url, status: 'error', error: e.message, extracted_at: new Date().toISOString() }); }
        if (++done % 25 === 0 || done === urls.length) log(`checked ${done}/${urls.length}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallelHosts, queues.length || 1) }, worker));
  const order = new Map(urls.map((u, i) => [u, i]));
  const by = (a, b) => order.get(a.source_url) - order.get(b.source_url);
  return { records: records.sort(by), failed: failed.sort(by) };
}

/** Before installing anything: should this run go ahead? (writes skip=true for the workflow) */
export async function cloudShouldRun({ now = new Date() } = {}) {
  let skip = false;
  if (isDailyTrigger()) {
    const prev = await fetchPrevious(siteUrlFromEnv(), process.env.DATA_PASSWORD);
    skip = alreadyCheckedToday(prev, now);
    console.log(skip ? `today's morning check already done (${prev.checked_at}) — skipping this one` : 'morning check: go');
  }
  if (!skip) await sendProgress(2, { stage: 'start' });
  if (process.env.GITHUB_OUTPUT) await (await import('node:fs/promises')).appendFile(process.env.GITHUB_OUTPUT, `skip=${skip}\n`);
  return !skip;
}

export async function cloudRun({ cwd = process.cwd(), out = '_site', now = new Date() } = {}) {
  const password = process.env.DATA_PASSWORD;
  if (!password) throw new Error('DATA_PASSWORD secret is missing');
  const siteUrl = siteUrlFromEnv();
  const watch = JSON.parse(await readFile(join(cwd, WATCH_ENC), 'utf8'));
  const list = await decryptJson(watch, password);
  const urls = list.urls || [], cats = list.cats || {};
  console.log(`watchlist: ${urls.length} products`);

  const { scrapeProduct } = await import('./scrape.js');
  const { RateLimiter } = await import('./compliance.js');
  const { compareRuns } = await import('./check.js');
  const repo = process.env.GITHUB_REPOSITORY;
  const userAgent = process.env.PE_USER_AGENT || `ProductExtractor/0.1 (personal price & stock check; +https://github.com/${repo || 'unknown'})`;
  const prev = await fetchPrevious(siteUrl, password);
  console.log(prev ? `previous check: ${prev.checked_at} (${prev.items.length} products)` : 'first check (nothing to compare with)');

  await sendProgress(8, { stage: 'check', done: 0, total: urls.length });
  let lastPct = 8;
  const { records, failed } = await checkAll(urls, { scrapeProduct, limiter: new RateLimiter(Number(process.env.MIN_DELAY_MS) || 3000), userAgent,
    onProgress: (done, total) => { const pct = 8 + Math.floor((done / Math.max(1, total)) * 84); if (pct >= lastPct + 3 || done === total) { lastPct = pct; sendProgress(pct, { stage: 'check', done, total }); } } });
  const changes = prev ? compareRuns(prev.items.map(itemToRecord), [...records, ...failed]) : [];
  const { detectCategory } = await import('./categories.js');
  for (const r of records) r.metadata = { ...r.metadata, item_type: cats[r.source_url] || detectCategory(r) };
  for (const f of failed) f.item_type = cats[f.source_url] || null;
  const snap = buildSnapshot(records, failed, changes, prev, now);
  console.log(`done: ${records.length} ok, ${failed.length} failed, ${changes.length} changes`);

  await mkdir(join(cwd, out), { recursive: true });
  const site = join(ROOT, 'site');
  for (const f of await readdir(site)) await copyFile(join(site, f), join(cwd, out, f));
  await writeFile(join(cwd, out, 'data.enc'), JSON.stringify(await encryptJson(snap, password)));
  await writeFile(join(cwd, out, '.nojekyll'), '');
  await sendProgress(95, { stage: 'publish', total: urls.length });

  const topic = process.env.NTFY_TOPIC;
  if (topic) {
    const { sendCloud } = await import('./notify.js');
    try {
      const n = await sendCloud(topic, { changes, records, failed }, {
        siteUrl, manual: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch', when: now, gapMs: Number(process.env.NTFY_GAP_MS ?? 1200),
      });
      console.log(`phone notifications sent: ${n}`);
    } catch (e) { console.warn('phone notification failed:', e.message); }
  }
  if (process.env.WA_PHONE && process.env.WA_APIKEY) {
    try { await sendWhatsApp(whatsappText({ changes, records, failed }, { siteUrl, when: now, manual: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && !isDailyTrigger() })); console.log('WhatsApp message sent'); }
    catch (e) { console.warn('WhatsApp failed:', e.message); }
  }
  return { snap, changes };
}

// ───────────────────────────── computer side: settings ─────────────────────────────
export async function readCloudFile(file = 'cloud.txt') {
  let text; try { text = await readFile(file, 'utf8'); } catch { return null; }
  const o = {};
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([a-z_]+)\s*=\s*(.*?)\s*$/i);
    if (m && !line.trim().startsWith('#')) o[m[1].toLowerCase()] = m[2];
  }
  return o.repo && o.token && o.password ? o : null;
}
const writeCloudFile = (file, o) => writeFile(file, [
  '# TAMARA cloud settings — PRIVATE. Never share this file or upload it anywhere.',
  `repo=${o.repo}`, `token=${o.token}`, `password=${o.password}`, '',
].join('\r\n'), { encoding: 'utf8', mode: 0o600 });

async function gh(cfg, method, path, body) {
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(`${API()}${path}`, {
        method, signal: AbortSignal.timeout(45000),
        headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'tamara-cloud', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      break;
    } catch (e) {
      if (attempt >= 3) throw new Error(`can't reach GitHub — check the internet connection, VPN or antivirus (${e.cause?.code || e.message})`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const hint = res.status === 401 ? ' (the token is wrong or expired)' : res.status === 403 || res.status === 404 ? ' (the token is missing a permission, or the repo name is wrong)' : '';
    const err = new Error(`GitHub ${method} ${path} -> HTTP ${res.status}${hint}: ${json?.message || text.slice(0, 200)}`);
    err.status = res.status; throw err;
  }
  return json;
}

async function putFile(cfg, path, buf, message) {
  let cur = null;
  try { cur = await gh(cfg, 'GET', `/repos/${cfg.repo}/contents/${encodeURI(path)}`); } catch (e) { if (e.status !== 404) throw e; }
  const content = Buffer.from(buf).toString('base64');
  if (cur && String(cur.content || '').replace(/\n/g, '') === content) return false;   // identical: no empty commit
  await gh(cfg, 'PUT', `/repos/${cfg.repo}/contents/${encodeURI(path)}`, { message, content, ...(cur?.sha ? { sha: cur.sha } : {}) });
  return true;
}

/** Watchlist -> encrypted file in the repo. */
export async function cloudSync({ cfgFile = 'cloud.txt', watchFile = 'watchlist.txt', log = console.log } = {}) {
  const cfg = await readCloudFile(cfgFile);
  if (!cfg) { log('cloud not set up yet (run setup-cloud.bat) — skipped'); return null; }
  const { readEntries } = await import('./watchlist.js');
  const entries = existsSync(watchFile) ? await readEntries(watchFile) : [];
  const urls = entries.map((e) => e.url);
  const cats = Object.fromEntries(entries.filter((e) => e.cat).map((e) => [e.url, e.cat]));
  const box = await encryptJson({ urls, cats, updated: new Date().toISOString() }, cfg.password);
  // re-encrypting changes the bytes every time, so only upload when the list itself changed
  try {
    const cur = await gh(cfg, 'GET', `/repos/${cfg.repo}/contents/${WATCH_ENC}`);
    const old = await decryptJson(JSON.parse(Buffer.from(cur.content, 'base64').toString('utf8')), cfg.password);
    if (JSON.stringify([old.urls, old.cats || {}]) === JSON.stringify([urls, cats])) { log(`cloud watchlist already up to date (${urls.length} products)`); return { urls: urls.length, uploaded: false }; }
  } catch (e) { if (e.status && e.status !== 404) throw e; }
  await putFile(cfg, WATCH_ENC, JSON.stringify(box), `watchlist: ${urls.length} products`);
  log(`cloud watchlist updated: ${urls.length} products`);
  return { urls: urls.length, uploaded: true };
}

/** Files that go to GitHub. config.js is cleaned so your e-mail never becomes public. */
const UPLOAD = ['package.json', 'package-lock.json', 'README.md', 'src', 'site', '.github/workflows/check.yml'];
async function listUpload(root) {
  const out = [];
  const walk = async (p) => {
    const s = await stat(join(root, p)).catch(() => null);
    if (!s) return;
    if (s.isDirectory()) { for (const f of await readdir(join(root, p))) await walk(join(p, f)); }
    else out.push(p.split(sep).join('/'));
  };
  for (const p of UPLOAD) await walk(p);
  return out;
}
export const cleanConfig = (text) => text.replace(/\(\+[^)]*contact:[^)]*\)/g, '(personal price & stock check)').replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'hidden');

async function setSecret(cfg, name, value) {
  const sodium = (await import('node:module')).createRequire(import.meta.url)('libsodium-wrappers'); await sodium.ready;   // CJS build: the ESM one is broken
  const key = await gh(cfg, 'GET', `/repos/${cfg.repo}/actions/secrets/public-key`);
  const sealed = sodium.crypto_box_seal(sodium.from_string(value), sodium.from_base64(key.key, sodium.base64_variants.ORIGINAL));
  await gh(cfg, 'PUT', `/repos/${cfg.repo}/actions/secrets/${name}`, { encrypted_value: sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL), key_id: key.key_id });
}

/** Read a GitHub token: from what was pasted, else the clipboard (Windows), else token.txt. Never printed. */
export async function readTokenInteractive({ ask, log, label = 'GitHub' } = {}) {
    const TOKEN = /github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{20,}/;
  const fromClipboard = async () => {   // Windows: read the token straight from what you copied
    if (process.platform !== 'win32') return '';
    try {
      const { execFileSync } = await import('node:child_process');
      return execFileSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8', timeout: 8000 });
    } catch { return ''; }
  };
  const fromFile = async () => { try { return await readFile('token.txt', 'utf8'); } catch { return ''; } };
  let token = '';
  for (let tries = 0; !token; tries++) {
    log(tries ? '' : '\nCopy the token on GitHub (the copy button next to it), then come back here.');
    const raw = await ask('Press Enter to use the copied token (or paste it, then Enter): ', { secret: true });
    if (raw == null) throw new Error('setup cancelled');
    const found = [String(raw), await fromClipboard(), await fromFile()].map((t) => (t.match(TOKEN) || [''])[0]).find(Boolean);
    if (found) { token = found; log(`  token found: ${token.slice(0, 15)}… (${token.length} characters)`); break; }
    const got = String(raw).trim();
    log(`  no GitHub token found${got ? ` (you pasted ${got.length} characters starting with "${got.slice(0, 6)}")` : ''}.`);
    log('  Fix: on GitHub open the token -> Regenerate token -> press the copy button -> come back -> press Enter.');
    log('  Or: paste the token into Notepad, save it as token.txt inside the product-extractor folder -> press Enter.');
  }
  if (existsSync('token.txt')) { const { unlink } = await import('node:fs/promises'); await unlink('token.txt').catch(() => {}); }
  return token;
}

export async function cloudSetup({ cfgFile = 'cloud.txt', ask, log = console.log } = {}) {
  let cfg = await readCloudFile(cfgFile);
  if (!cfg) {
    const repo = (await ask('GitHub repo (example: your-name/tamara-check): ')).trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$|\/$/g, '');
    const token = await readTokenInteractive({ ask, log });
    if (existsSync('token.txt')) { const { unlink } = await import('node:fs/promises'); await unlink('token.txt').catch(() => {}); }
    let password = '';
    while (password.length < 8) {
      password = (await ask('Choose a dashboard password (8+ letters, you will type it on the phone): ', { secret: true })).trim();
      if (password.length < 8) log('  too short — at least 8 characters');
      else if (/^github_pat_|^ghp_/.test(password)) { log('  that is the token, not a password — choose your own password'); password = ''; }
      else if ((await ask('Type the password again: ', { secret: true })).trim() !== password) { log('  not the same — try again'); password = ''; }
    }
    cfg = { repo, token, password };
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo)) throw new Error(`repo name looks wrong: "${cfg.repo}" — use owner/name`);
  log(`\n1/5 checking access to ${cfg.repo} ...`);
  const info = await gh(cfg, 'GET', `/repos/${cfg.repo}`);
  if (info.private) log('  note: the repo is PRIVATE — the free dashboard website needs a PUBLIC repo (your data stays encrypted).');
  await writeCloudFile(cfgFile, cfg);

  log('2/5 uploading the tool ...');
  const files = await listUpload(ROOT);
  let up = 0;
  for (const f of files) {
    let buf = await readFile(join(ROOT, f));
    if (f === 'src/config.js') buf = Buffer.from(cleanConfig(buf.toString('utf8')));
    if (await putFile(cfg, f, buf, `upload ${f}`)) up++;
  }
  log(`  ${up} file(s) uploaded, ${files.length - up} already there`);

  log('3/5 saving secrets (password + phone topic) ...');
  await setSecret(cfg, 'DATA_PASSWORD', cfg.password);
  const { readTopic } = await import('./notify.js');
  const topic = await readTopic('notify.txt');
  if (topic) await setSecret(cfg, 'NTFY_TOPIC', topic); else log('  no notify.txt yet — run setup-iphone.bat, then this again');

  log('4/5 turning on the dashboard website ...');
  let pages = await gh(cfg, 'GET', `/repos/${cfg.repo}/pages`).catch(() => null);
  if (!pages) {
    try { await gh(cfg, 'POST', `/repos/${cfg.repo}/pages`, { build_type: 'workflow' }); pages = { build_type: 'workflow' }; }
    catch (e) { if (e.status !== 403 && e.status !== 409) throw e; }
  }
  if (pages && pages.build_type !== 'workflow') await gh(cfg, 'PUT', `/repos/${cfg.repo}/pages`, { build_type: 'workflow' }).catch(() => {});
  if (!pages) {
    log('  ! GitHub needs you to switch the website on once, by hand (10 seconds):');
    log(`    open https://github.com/${cfg.repo}/settings/pages`);
    log('    Build and deployment -> Source -> choose "GitHub Actions". Then run setup-cloud again.');
  } else log('  website is on');

  log('5/5 sending your watchlist and starting the first check ...');
  await cloudSync({ cfgFile, log: (m) => log('  ' + m) });
  await gh(cfg, 'POST', `/repos/${cfg.repo}/actions/workflows/check.yml/dispatches`, { ref: info.default_branch || 'main' });
  const [owner, name] = cfg.repo.split('/');
  const site = name.toLowerCase() === `${owner.toLowerCase()}.github.io` ? `https://${name.toLowerCase()}` : `https://${owner.toLowerCase()}.github.io/${name}`;
  const count = (await readFile('watchlist.txt', 'utf8').catch(() => '')).split('\n').filter((l) => l.trim()).length;
  log(`\nDONE. The first check is running now (${count} products, about ${Math.max(3, Math.ceil(count * 3.5 / 60 / 2) + 3)} minutes).`);
  log(`Open this on your iPhone and "Add to Home Screen":\n\n   ${site}\n`);
  return { site };
}

/** One-time: WhatsApp number + CallMeBot key -> test message -> saved as GitHub secrets. */
export async function whatsappSetup({ cfgFile = 'cloud.txt', ask, log = console.log } = {}) {
  const cfg = await readCloudFile(cfgFile);
  if (!cfg) throw new Error('run setup-cloud.bat first');
  let phone = (await ask('Your WhatsApp number with country code (example: +96512345678): ')).replace(/[^\d+]/g, '');
  if (phone.startsWith('00')) phone = '+' + phone.slice(2);
  if (!phone.startsWith('+')) phone = '+' + phone;
  if (!/^\+\d{8,15}$/.test(phone)) throw new Error(`that number looks wrong: ${phone}`);
  const apikey = (await ask('The apikey CallMeBot sent you on WhatsApp: ')).replace(/\D/g, '');
  if (!apikey) throw new Error('no apikey — send "I allow callmebot to send me messages" to CallMeBot first');
  log('sending a test message ...');
  await sendWhatsApp('*TAMARA* ✅ رسايل الواتساب شغالة — من بكرة هيوصلك هنا ملخص الفحص كل صبح.', { phone, apikey });
  await setSecret(cfg, 'WA_PHONE', phone);
  await setSecret(cfg, 'WA_APIKEY', apikey);
  log('DONE — check WhatsApp for the test message. The daily summary will come there too.');
}

/** One-time: the small «Actions only» token for the phone button + cron-job.org, checked before it is saved. */
export async function buttonSetup({ cfgFile = 'cloud.txt', ask, log = console.log } = {}) {
  const cfg = await readCloudFile(cfgFile);
  if (!cfg) throw new Error('run setup-cloud.bat first');
  log('This is the SMALL token (tamara-phone, permission: Actions = Read and write only).');
  const token = await readTokenInteractive({ ask, log });
  const t = { ...cfg, token };
  log('1/3 testing the token with GitHub ...');
  try { await gh(t, 'GET', `/repos/${cfg.repo}/actions/workflows/check.yml`); }
  catch (e) {
    if (e.status === 401) throw new Error('GitHub says this token is WRONG or was regenerated. On GitHub: tamara-phone -> Regenerate token -> copy -> run this again.');
    if (e.status === 403 || e.status === 404) throw new Error(`this token cannot see ${cfg.repo}. Make the token again: Repository access = only ${cfg.repo.split('/')[1]}, Permissions = Actions: Read and write.`);
    throw e;
  }
  log('2/3 saving it for the phone dashboard ...');
  await setSecret(cfg, 'TRIGGER_TOKEN', token);
  log('3/3 starting a check with it ...');
  try { await gh(t, 'POST', `/repos/${cfg.repo}/actions/workflows/check.yml/dispatches`, { ref: 'main' }); }
  catch (e) { if (e.status === 403) throw new Error('the token can READ but not START checks: set Actions to "Read and write" (not Read-only), Regenerate, run this again.'); throw e; }
  let copied = false;
  if (process.platform === 'win32') {
    try { const { execFileSync } = await import('node:child_process'); execFileSync('powershell', ['-NoProfile', '-Command', 'Set-Clipboard -Value $env:TAMARA_B'], { env: { ...process.env, TAMARA_B: `Bearer ${token}` }, timeout: 8000 }); copied = true; } catch {}
  }
  log('\nDONE. The token works and a check is running now.');
  log('Phone: open the dashboard in about 5 minutes - the button works by itself (nothing to paste).');
  log(copied ? 'cron-job.org: the line "Bearer github_pat_..." is now COPIED. Open TAMARA 7am -> ADVANCED -> Authorization -> delete the old Value -> paste -> SAVE.'
             : 'cron-job.org: put "Bearer " + this token in Authorization -> Value, then SAVE.');
}

// ───────────────────────────── CLI ─────────────────────────────
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === (await import('node:path')).resolve(process.argv[1]);
if (isMain) {
  const cmd = process.argv[2];
  try {
    if (cmd === 'should-run') await cloudShouldRun();
    else if (cmd === 'run') await cloudRun();
    else if (cmd === 'progress') await sendProgress(Number(process.argv[3]) || 100, { stage: process.argv[4] || 'done' });
    else if (cmd === 'button') {
      const rl = (await import('node:readline')).createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
      const lines = rl[Symbol.asyncIterator]();
      let mute = false; const orig = rl._writeToOutput?.bind(rl); if (orig) rl._writeToOutput = (str) => { if (!mute) orig(str); };
      const ask = async (q, o = {}) => { process.stdout.write(q); mute = !!o.secret; try { const r = await lines.next(); if (r.done) throw new Error('cancelled'); return r.value; } finally { if (mute) process.stdout.write('(hidden)\n'); mute = false; } };
      try { await buttonSetup({ ask }); } finally { rl.close(); }
    }
    else if (cmd === 'whatsapp') {
      const rl = (await import('node:readline')).createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
      const lines = rl[Symbol.asyncIterator]();
      const ask = async (q) => { process.stdout.write(q); const r = await lines.next(); if (r.done) throw new Error('cancelled'); return r.value; };
      try { await whatsappSetup({ ask }); } finally { rl.close(); }
    }
    else if (cmd === 'sync') await cloudSync();
    else if (cmd === 'setup') {
      const rl = (await import('node:readline')).createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
      const lines = rl[Symbol.asyncIterator]();
      let mute = false;   // token + password are not shown on screen while typing/pasting
      const orig = rl._writeToOutput?.bind(rl);
      if (orig) rl._writeToOutput = (str) => { if (!mute) orig(str); };
      const ask = async (q, o = {}) => {
        process.stdout.write(q); mute = !!o.secret;
        try { const r = await lines.next(); if (r.done) throw new Error('setup cancelled'); return r.value; }
        finally { if (mute) process.stdout.write('(hidden)\n'); mute = false; }
      };
      try { await cloudSetup({ ask }); } finally { rl.close(); }
    } else { console.log('usage: node src/cloud.js run | sync | setup'); process.exit(1); }
  } catch (e) { console.error(`\nERROR: ${e.message}\n`); process.exit(1); }
}
