// iPhone / Android push notifications through ntfy (free app, no account).
// The topic name in notify.txt works like a password: keep it private.
import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { alertsText, localDate } from './check.js';
import { CATS } from './categories.js';

const BASE = () => (process.env.NTFY_URL || 'https://ntfy.sh').replace(/\/$/, '');

export async function readTopic(file) {
  try {
    const line = (await readFile(file, 'utf8')).replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    return line && /^[A-Za-z0-9_-]{8,64}$/.test(line) ? line : null;
  } catch { return null; }
}

export async function createTopic(file) {
  const topic = `tamara-${randomBytes(12).toString('hex')}`;
  await writeFile(file, `# ntfy topic for TAMARA alerts. Subscribe to this exact name in the ntfy app. Keep it private.\r\n${topic}\r\n`, 'utf8');
  return topic;
}

/** Title/priority go in the query string so Arabic text works (HTTP headers must be ASCII). */
export async function push(topic, { title, body, priority = 'default', tags = '', attach = '', click = '' }, fetchImpl = fetch) {
  let text = String(body || '');
  while (Buffer.byteLength(text, 'utf8') > 3800) text = text.slice(0, Math.floor(text.length * 0.9));
  if (text !== String(body || '')) text = text.replace(/\n[^\n]*$/, '') + '\n…';
  const q = new URLSearchParams({ title, priority, ...(tags ? { tags } : {}), ...(attach ? { attach } : {}), ...(click ? { click } : {}) });
  const res = await fetchImpl(`${BASE()}/${topic}?${q}`, {
    method: 'POST', body: text, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`ntfy answered HTTP ${res.status}`);
}

/** Daily summary: sent every day, louder when something needs action. */
export function dailyMessage(changes, total, date = new Date()) {
  const urgent = changes.some((c) => c.type === 'out_of_stock' || c.type === 'removed' || c.type === 'sale_started');
  const day = localDate(date);
  if (!changes.length) {
    return { title: `TAMARA ✅ فحص ${day}`, body: `اتفحص ${total} منتج — مفيش أي تغيير في السعر أو المخزون.`, priority: 'low', tags: 'white_check_mark' };
  }
  const n = (t) => changes.filter((c) => c.type === t).length;
  const head = [n('out_of_stock') && `❌ نفذ ${n('out_of_stock')}`, n('back_in_stock') && `✅ رجع ${n('back_in_stock')}`,
    (n('price_up') + n('price_down')) && `💲 سعر اتغيّر ${n('price_up') + n('price_down')}`, n('removed') && `🚫 اتشال ${n('removed')}`,
    n('error') && `⚠️ مشكلة ${n('error')}`, n('sale_started') && `🔥 خصم ${n('sale_started')}`].filter(Boolean).join(' · ');
  return {
    title: `TAMARA ${urgent ? '⚠️' : '🔔'} ${changes.length} تنبيه — ${day}`,
    body: `${head}\nاتفحص ${total} منتج.\n\n${alertsText(changes, date).split('\n').slice(2).join('\n')}`,
    priority: urgent ? 'high' : 'default', tags: urgent ? 'warning' : 'bell',
  };
}

const money = (n, cur) => (typeof n === 'number' && isFinite(n)
  ? `${n.toFixed(/^(KWD|BHD|OMR|JOD)$/i.test(cur || '') ? 3 : 2)} ${cur || ''}`.trim() : 'السعر مش ظاهر');
const STATUS = { in_stock: '✅ متاح', out_of_stock: '❌ غير متاح', preorder: '🕒 طلب مسبق', unknown: '❔ مش واضح' };

/** One notification per perfume: photo + name + ✅ متاح / ❌ غير متاح + price on the product page. */
export function productMessage(rec, change) {
  const stock = rec.metadata?.stock_status || 'unknown';
  const m = rec.metadata || {};
  const lines = [STATUS[stock] || STATUS.unknown, `💰 سعر البيع الآن: ${money(rec.price, rec.currency)}`];
  if (m.on_sale && m.regular_price != null) lines.push(`🏷️ السعر الأساسي: ${money(m.regular_price, rec.currency)} — 🔥 خصم ${m.discount_pct}%`);
  else lines.push('🏷️ بدون خصم');
  if (change?.type === 'price_up' || change?.type === 'price_down') {
    lines.push(`${change.type === 'price_up' ? '📈 زاد' : '📉 نزل'} — كان ${money(change.before, change.currency)}${change.pct != null ? ` (${change.pct > 0 ? '+' : ''}${change.pct}%)` : ''}`);
  }
  if (change?.type === 'out_of_stock') lines.push('⚠️ نفذ من النهارده — راجع إعلانك على eBay');
  if (change?.type === 'back_in_stock') lines.push('🎉 رجع متوفر');
  if (change?.type === 'sale_started') lines.push('🔥 الخصم بدأ — فرصة تعمل عرض');
  if (change?.type === 'sale_ended') lines.push('🏷️ الخصم خلص — السعر رجع');
  const brand = rec.metadata?.brand ? `${rec.metadata.brand} · ` : '';
  const img = (rec.image_urls || []).find((u) => /^https:\/\//i.test(u)) || '';
  return {
    title: String(rec.product_name || rec.source_url).slice(0, 120),
    body: `${brand}${lines.join('\n')}`,
    priority: change?.type === 'out_of_stock' || change?.type === 'sale_started' ? 'high' : change ? 'default' : 'low',
    attach: img, click: /^https?:\/\//i.test(rec.source_url || '') ? rec.source_url : '',
  };
}

/** Daily send: every perfume (up to `perProductLimit`), otherwise only changed ones + a summary. */
export async function sendDaily(topic, { changes, records, failed = [] }, { perProductLimit = 20, gapMs = 1500, fetchImpl = fetch } = {}) {
  const RANK = { out_of_stock: 0, sale_started: 1, back_in_stock: 2, price_up: 3, price_down: 4, sale_ended: 5 };
  const byUrl = new Map();
  for (const c of changes.filter((x) => x.url)) {
    const cur = byUrl.get(c.url);
    if (!cur || (RANK[c.type] ?? 9) < (RANK[cur.type] ?? 9)) byUrl.set(c.url, { ...c, also: [...(cur ? [cur, ...(cur.also || [])] : [])] });
    else cur.also = [...(cur.also || []), c];
  }
  const all = records.length <= perProductLimit;
  const pick = all ? records : records.filter((r) => byUrl.has(r.source_url));
  const order = (r) => RANK[byUrl.get(r.source_url)?.type] ?? 9;
  const list = [...pick].sort((a, b) => order(a) - order(b)).slice(0, 40);
  let sent = 0;
  for (const r of list) {
    if (sent) await new Promise((res) => setTimeout(res, gapMs));
    const ch = byUrl.get(r.source_url);
    const msg = productMessage(r, ch);
    for (const extra of ch?.also || []) {
      const more = productMessage(r, extra).body.split('\n').slice(3).filter((l) => !msg.body.includes(l));
      if (more.length) msg.body += '\n' + more.join('\n');
    }
    await push(topic, msg, fetchImpl);
    sent++;
  }
  const broken = changes.filter((c) => c.type === 'removed' || c.type === 'error');
  if (!all || broken.length || !records.length) {
    if (sent) await new Promise((res) => setTimeout(res, gapMs));
    const m = dailyMessage(changes, records.length + failed.length);
    if (!all) m.body = `${m.body}\n\n(${list.length} إشعار بصورة للمنتجات اللي اتغيّرت)`;
    await push(topic, m, fetchImpl);
    sent++;
  }
  return sent;
}

// ───────────────────────── cloud notifications (v2) ─────────────────────────
// Built for 500+ products: one push per CHANGE (most urgent first, capped) + one
// summary that opens the phone dashboard. JSON publishing keeps Arabic intact and
// allows tap-buttons ("actions").

/** POST one message as JSON to ntfy (UTF-8 everywhere, up to 3 action buttons). */
export async function pushJson(topic, msg, fetchImpl = fetch) {
  let message = String(msg.message || '');
  while (Buffer.byteLength(message, 'utf8') > 3800) message = message.slice(0, Math.floor(message.length * 0.9));
  const body = { topic, title: String(msg.title || '').slice(0, 250), message, priority: msg.priority || 3 };
  for (const k of ['attach', 'click', 'icon']) if (msg[k]) body[k] = msg[k];
  if (msg.tags?.length) body.tags = msg.tags;
  if (msg.actions?.length) body.actions = msg.actions.slice(0, 3);
  const res = await fetchImpl(`${BASE()}/`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json; charset=utf-8' }, signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`ntfy answered HTTP ${res.status}`);
}

const DEC3 = /^(KWD|BHD|OMR|JOD)$/i;
// numbers are wrapped in Unicode LTR isolates so "34.000 KWD" never flips inside Arabic text
const fmt = (n, cur) => (typeof n === 'number' && isFinite(n) ? `\u2066${n.toFixed(DEC3.test(cur || '') ? 3 : 2)} ${cur || ''}`.trim() + '\u2069' : '—');
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const arDay = (d) => d.toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'long', timeZone: 'Asia/Kuwait' });
const arTime = (d) => d.toLocaleTimeString('ar-EG-u-nu-latn', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kuwait' });

/** What happened, in order of how fast he has to act. */
export const EVENT = {
  out_of_stock:  { rank: 0, pri: 4, head: () => '🔴 نفد عند المورد' },
  removed:       { rank: 1, pri: 4, head: () => '🚫 صفحة المنتج اتشالت' },
  sale_started:  { rank: 2, pri: 4, head: (c) => `🔥 عليه خصم ${c.pct ?? ''}%`.replace(' %', '') },
  back_in_stock: { rank: 3, pri: 3, head: () => '🟢 رجع متوفر' },
  price_up:      { rank: 4, pri: 3, head: (c) => `📈 السعر زاد ${c.pct != null ? Math.abs(c.pct) + '%' : ''}`.trim() },
  price_down:    { rank: 5, pri: 3, head: (c) => `📉 السعر نزل ${c.pct != null ? Math.abs(c.pct) + '%' : ''}`.trim() },
  sale_ended:    { rank: 6, pri: 2, head: () => '🏷️ الخصم خلص' },
  error:         { rank: 7, pri: 2, head: () => '⚠️ ماقدرتش أفتح الصفحة' },
};

/** Merge all changes of one product into a single push: headline = most urgent change. */
export function groupChanges(changes) {
  const by = new Map();
  for (const c of changes) {
    if (!c.url || !EVENT[c.type]) continue;
    (by.get(c.url) || by.set(c.url, []).get(c.url)).push(c);
  }
  return [...by.values()].map((list) => list.sort((a, b) => EVENT[a.type].rank - EVENT[b.type].rank))
    .sort((a, b) => EVENT[a[0].type].rank - EVENT[b[0].type].rank);
}

/** One product, one push:  title = event · line 1 = product · line 2 = price · line 3 = stock + supplier. */
export function changeMessage(rec, list, siteUrl = '') {
  const top = list[0], m = rec?.metadata || {};
  const name = rec?.product_name || top.name || top.url;
  const brand = m.brand && !String(name).toLowerCase().includes(String(m.brand).toLowerCase()) ? ` — ${m.brand}` : '';
  const cur = rec?.currency || top.currency;
  const cat = CATS[m.item_type];
  const lines = [`${cat && m.item_type !== 'other' ? cat.emoji + ' ' : ''}${name}${brand}`];
  if (rec && rec.status !== 'error') {
    let price = `💰 ${fmt(rec.price, cur)}`;
    if (m.on_sale && m.regular_price != null) price += `  بدل ${fmt(m.regular_price, cur)} · خصم ${m.discount_pct}%`;
    const pc = list.find((c) => c.type === 'price_up' || c.type === 'price_down');
    if (pc && !(m.on_sale && pc.before === m.regular_price)) price += `  · كان ${fmt(pc.before, cur)}`;
    lines.push(price);
    const st = { in_stock: '✅ متاح', out_of_stock: '❌ غير متاح', preorder: '🕒 طلب مسبق' }[m.stock_status] || '❔ المخزون مش واضح';
    lines.push(`${st} · ${host(rec.source_url || top.url)}`);
  } else lines.push(`${host(top.url)} · ${String(top.detail || rec?.error || '').slice(0, 90)}`);
  const extra = list.slice(1).filter((c) => !(top.type === 'sale_started' && c.type === 'price_down'))   // the sale already says it
    .map((c) => EVENT[c.type].head(c)).filter((h) => !lines.join(' ').includes(h));
  if (extra.length) lines.push(extra.join(' · '));
  if (top.type === 'out_of_stock') lines.push('👉 اقفل الكمية في إعلان eBay لحد ما يرجع');
  if (top.type === 'sale_started') lines.push('👉 فرصة: اشتري بسعر أقل أو اعمل عرض');
  const img = (rec?.image_urls || []).find((u) => /^https:\/\//i.test(u));
  const url = rec?.source_url || top.url;
  return {
    title: EVENT[top.type].head(top), message: lines.join('\n'), priority: EVENT[top.type].pri,
    ...(img ? { attach: img } : {}), click: /^https?:/i.test(url) ? url : siteUrl,
    actions: [
      ...(/^https?:/i.test(url) ? [{ action: 'view', label: 'صفحة المورد', url, clear: true }] : []),
      ...(siteUrl ? [{ action: 'view', label: 'لوحة المتابعة', url: `${siteUrl}/?q=${encodeURIComponent(name).slice(0, 120)}` }] : []),
    ],
  };
}

/** The morning card: totals + what needs action, opens the dashboard. */
export function summaryMessage({ changes, records, failed = [] }, { siteUrl = '', when = new Date(), manual = false, sentEach = 0 } = {}) {
  const groups = groupChanges(changes);
  const n = (t) => groups.filter((g) => g.some((c) => c.type === t)).length;
  const total = records.length + failed.length;
  const inS = records.filter((r) => r.metadata?.stock_status === 'in_stock').length;
  const outS = records.filter((r) => r.metadata?.stock_status === 'out_of_stock').length;
  const sale = records.filter((r) => r.metadata?.on_sale).length;
  const urgent = n('out_of_stock') + n('removed');
  const title = `${manual ? '🔄 فحص يدوي' : '☀️ فحص الصبح'} · ${arDay(when)} ${arTime(when)}`;
  const parts = [n('out_of_stock') && `🔴 نفد ${n('out_of_stock')}`, n('back_in_stock') && `🟢 رجع ${n('back_in_stock')}`,
    n('sale_started') && `🔥 خصم جديد ${n('sale_started')}`, (n('price_up') + n('price_down')) && `💲 سعر ${n('price_up') + n('price_down')}`,
    n('sale_ended') && `🏷️ خصم خلص ${n('sale_ended')}`, (n('removed') + n('error')) && `⚠️ مشاكل ${n('removed') + n('error')}`].filter(Boolean);
  const lines = [
    groups.length ? `${groups.length} منتج اتغيّر من ${total}` : `✅ مفيش أي تغيير — اتفحص ${total} منتج`,
    ...(parts.length ? [parts.join(' · ')] : []),
    `📦 متاح ${inS} · غير متاح ${outS} · عليه خصم ${sale}`,
    ...(groups.length > sentEach ? [`➕ ${groups.length - sentEach} تغيير كمان في اللوحة`] : []),
  ];
  const actions = siteUrl ? [
    { action: 'view', label: '📊 اللوحة', url: `${siteUrl}/?f=changed` },
    ...(outS ? [{ action: 'view', label: `🔴 النافد (${outS})`, url: `${siteUrl}/?f=out` }] : []),
    ...(sale ? [{ action: 'view', label: `🔥 الخصومات (${sale})`, url: `${siteUrl}/?f=sale` }] : []),
  ] : [];
  // per category, only when more than one kind of product is followed
  const byCat = {};
  for (const r of records) { const k = r.metadata?.item_type; if (k) byCat[k] = (byCat[k] || 0) + 1; }
  if (Object.keys(byCat).length > 1) lines.splice(2, 0, Object.entries(byCat).map(([k, v]) => `${CATS[k]?.emoji || ''} ${CATS[k]?.ar || k} ${v}`).join(' · '));
  // priority 3+ = always with sound, so you hear that the check is done
  return { title, message: lines.join('\n'), priority: urgent ? 4 : 3, ...(siteUrl ? { click: `${siteUrl}/?f=changed` } : {}), actions };
}

/** Cloud send: changed products (urgent first, max `limit`), then the summary last so it sits on top. */
export async function sendCloud(topic, { changes, records, failed = [] }, { siteUrl = '', manual = false, limit = 25, gapMs = 1200, fetchImpl = fetch, when = new Date() } = {}) {
  const byUrl = new Map([...records, ...failed].map((r) => [r.source_url, r]));
  const groups = groupChanges(changes).slice(0, limit);
  let sent = 0;
  for (const g of groups) {
    if (sent) await new Promise((r) => setTimeout(r, gapMs));
    await pushJson(topic, changeMessage(byUrl.get(g[0].url), g, siteUrl), fetchImpl);
    sent++;
  }
  if (sent) await new Promise((r) => setTimeout(r, gapMs));
  await pushJson(topic, summaryMessage({ changes, records, failed }, { siteUrl, when, manual, sentEach: groups.length }), fetchImpl);
  return sent + 1;
}
