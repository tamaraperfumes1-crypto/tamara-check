// Daily check: compare today's run with the previous one and list what changed.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';

/** Date on this computer (Kuwait time), not UTC — a 1am run belongs to today. */
export const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const localTime = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : `${localDate(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const dateKey = (f) => (f.match(/\d{4}-\d{2}-\d{2}/) || [''])[0] + f;

const stock = (r) => r?.metadata?.stock_status || 'unknown';
const nameOf = (c, p) => c?.product_name || p?.product_name || c?.source_url || p?.source_url;

/** Newest products-*.json in dir, other than `exclude` (today's output). */
export async function latestRun(dir, exclude) {
  let files;
  try { files = await readdir(dir); } catch { return null; }
  const ex = exclude ? basename(resolve(exclude)) : '';
  const runs = files.filter((f) => /^(products|فحص)-.*\.json$/i.test(f) && f !== ex).sort((a, b) => dateKey(a).localeCompare(dateKey(b)));
  if (!runs.length) return null;
  const file = join(dir, runs[runs.length - 1]);
  try { return { file, records: JSON.parse(await readFile(file, 'utf8')) }; } catch { return null; }
}

/** Changes between two runs. Items checked for the first time still report "out of stock". */
export function compareRuns(prev = [], curr = []) {
  const before = new Map(prev.map((r) => [r.source_url, r]));
  const out = [];
  for (const c of curr) {
    const p = before.get(c.source_url);
    const base = { url: c.source_url, name: nameOf(c, p) };
    if (c.status === 'error') {
      if (!(p && p.status === 'error')) {      // tell once, not every day
        out.push({ ...base, type: /HTTP 40[34]|HTTP 410/.test(c.error || '') ? 'removed' : 'error', detail: c.error });
      }
      continue;
    }
    const now = stock(c), was = p && p.status !== 'error' ? stock(p) : null;
    if (now === 'out_of_stock' && was !== 'out_of_stock') out.push({ ...base, type: 'out_of_stock' });
    else if (now === 'in_stock' && was === 'out_of_stock') out.push({ ...base, type: 'back_in_stock' });
    const saleNow = !!c.metadata?.on_sale, saleWas = p && p.status !== 'error' ? !!p.metadata?.on_sale : false;
    if (saleNow && (!saleWas || (c.metadata?.discount_pct || 0) > (p?.metadata?.discount_pct || 0))) {
      out.push({ ...base, type: 'sale_started', after: c.price, regular: c.metadata?.regular_price, currency: c.currency, pct: c.metadata?.discount_pct });
    } else if (!saleNow && saleWas) out.push({ ...base, type: 'sale_ended', after: c.price, currency: c.currency });
    if (p && typeof p.price === 'number' && typeof c.price === 'number' && p.price !== c.price && (p.currency || '') === (c.currency || '')) {
      const pct = p.price ? Math.round(((c.price - p.price) / p.price) * 1000) / 10 : null;
      out.push({ ...base, type: c.price > p.price ? 'price_up' : 'price_down', before: p.price, after: c.price, currency: c.currency, pct });
    }
  }
  return out;
}

const LABEL = {
  out_of_stock: '❌ نفذ عند المورد', back_in_stock: '✅ رجع متوفر', price_up: '📈 السعر زاد',
  price_down: '📉 السعر نزل', removed: '🚫 الصفحة اتشالت', error: '⚠️ ماقدرتش أفتح الصفحة',
  sale_started: '🔥 عليه خصم', sale_ended: '🏷️ الخصم خلص',
};
export function alertsText(changes, when = new Date()) {
  if (!changes.length) return '';
  const lines = changes.map((c) => {
    const money = c.type === 'sale_started' ? ` (${c.regular} → ${c.after} ${c.currency || ''}, -${c.pct}%)`
      : c.before != null ? ` (${c.before} → ${c.after} ${c.currency || ''}${c.pct != null ? `, ${c.pct > 0 ? '+' : ''}${c.pct}%` : ''})` : '';
    return `${LABEL[c.type] || c.type}: ${c.name}${money}\n   ${c.url}`;
  });
  return `TAMARA — فحص ${localDate(when)} — ${changes.length} تنبيه\n\n${lines.join('\n')}\n`;
}

export async function writeAlerts(file, changes) {
  await writeFile(file, alertsText(changes) ? '﻿' + alertsText(changes) : '', 'utf8');
}

const cell = (v) => { const t = v == null ? '' : String(v); const s = /^[=+\-@]/.test(t) ? "'" + t : t; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const STOCK_AR = { in_stock: 'متاح', out_of_stock: 'غير متاح', preorder: 'طلب مسبق', unknown: 'مش واضح', error: 'مشكلة' };
const CHANGE_AR = { out_of_stock: 'نفذ', back_in_stock: 'رجع متوفر', price_up: 'السعر زاد', price_down: 'السعر نزل',
  sale_started: 'الخصم بدأ', sale_ended: 'الخصم خلص', removed: 'الصفحة اتشالت', error: 'مشكلة في الصفحة' };

/** One Excel-friendly file per day with every checked product. */
export async function writeDailyCsv(file, records, failed, changes) {
  const ch = new Map();
  for (const c of changes) ch.set(c.url, [...(ch.get(c.url) || []), CHANGE_AR[c.type] || c.type]);
  const head = ['المنتج', 'البراند', 'متاح؟', 'سعر البيع الآن', 'السعر الأساسي', 'الخصم %', 'العملة', 'التغيير من آخر فحص', 'الرابط', 'وقت الفحص'];
  const rows = [...records, ...failed].map((r) => {
    const m = r.metadata || {};
    return [r.product_name || '', m.brand || '', STOCK_AR[r.status === 'error' ? 'error' : (m.stock_status || 'unknown')],
      r.price ?? '', m.on_sale ? m.regular_price : '', m.on_sale ? m.discount_pct : '', r.currency || '',
      (ch.get(r.source_url) || []).join(' + ') || (r.error || ''), r.source_url, localTime(r.extracted_at)];
  });
  await writeFile(file, '\uFEFF' + [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n', 'utf8');
}
