#!/usr/bin/env node
// CLI: node src/cli.js <url> [more urls...] [--format json|csv] [--out file] [--mode auto|static|dynamic]
import { parseArgs } from 'node:util';
import { scrapeProduct } from './scrape.js';
import { RateLimiter, ComplianceError } from './compliance.js';
import { emit } from './output.js';
import { config } from './config.js';
import { logger, setLevel } from './logger.js';

const HELP = `
Usage: product-extractor <product-url> [<url> ...] [options]

Options:
  -f, --format <json|csv|ebay|none>
                              json, csv, ebay = eBay Seller Hub drafts upload file, none = only --json-out (default: json)
  -o, --out <file>            Write to file instead of stdout
  -i, --input <file>          Text file with one product URL per line
      --append                Add rows to an existing output file instead of overwriting (ebay format)
      --brand <name>          Fallback brand for eBay title/description when the page doesn't state one
      --price <usd>           eBay price in USD (otherwise left blank; set it in the draft)
      --qty <n>               eBay quantity (default: 1, --new-run: 3)
      --images                Put the page's image URLs in the eBay file. ONLY for images you have
                              permission to use (e.g. official brand images as an authorised reseller)
      --json-out <file>       Also save full extracted data as JSON (for importing into other systems)
      --compare-latest <dir>  Compare with the newest products-*.json in <dir> (price & stock check)
      --alerts-out <file>     Write the changes found by --compare-latest (empty file = nothing changed)
      --purpose <new|check>   check = price/stock run: headless browser only when price or stock is unclear
      --add-to-watchlist <f>  Add the input links to the watchlist file (every product checked daily)
      --archive-input <dir>   After the run, move the input links to <dir>/links-done-DATE.txt and empty the input file
      --notify-file <file>    Send the daily check result to your phone (ntfy topic inside the file)
      --setup-notify <file>   Create a private ntfy topic in <file> and send a test notification
      --sites <file>          Whole shops / category pages (one per line): find all their products and add them
      --site-max <n>          Max products taken from one shop link (default 500)
      --new-run               Daily step 1: links.txt -> folder «منتجات جديدة» (eBay file + data), links move to watchlist.txt
      --check-run             Daily step 2: watchlist.txt -> folder «الفحص اليومي» (one JSON + one Excel file per day),
                              compares with the previous day, phone notification + Windows popup
  -m, --mode <auto|static|dynamic>
                              auto = plain HTTP first, headless browser only if fields are missing
  -d, --delay <ms>            Min delay between requests to one host (default: ${config.minDelayMs}, floor 1000)
      --lang <code>           Content language to request (default: en). Use ar for Arabic text
      --user-agent <ua>       Override the identifying User-Agent
      --allow-local           Permit localhost/private hosts (testing only)
  -v, --verbose               Debug logging
  -h, --help

Only use on pages you are permitted to access. robots.txt is enforced; site terms are your responsibility.
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    format: { type: 'string', short: 'f', default: 'json' },
    out: { type: 'string', short: 'o' },
    input: { type: 'string', short: 'i' },
    append: { type: 'boolean', default: false },
    brand: { type: 'string' },
    price: { type: 'string' },
    qty: { type: 'string' },
    images: { type: 'boolean', default: false },
    'json-out': { type: 'string' },
    'compare-latest': { type: 'string' },
    'alerts-out': { type: 'string' },
    purpose: { type: 'string', default: 'new' },
    'add-to-watchlist': { type: 'string' },
    'archive-input': { type: 'string' },
    'notify-file': { type: 'string' },
    'setup-notify': { type: 'string' },
    'new-run': { type: 'boolean', default: false },
    'check-run': { type: 'boolean', default: false },
    sites: { type: 'string' },
    'site-max': { type: 'string', default: '500' },
    report: { type: 'string' },
    mode: { type: 'string', short: 'm', default: 'auto' },
    delay: { type: 'string', short: 'd' },
    'user-agent': { type: 'string' },
    lang: { type: 'string', default: 'en' },
    'allow-local': { type: 'boolean', default: false },
    verbose: { type: 'boolean', short: 'v', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

// ---- daily presets: Arabic folder names are handled here, so the .bat file stays plain ASCII ----
const NEW_DIR = 'منتجات جديدة', CHECK_DIR = 'الفحص اليومي';
{
  const { localDate } = await import('./check.js');
  const { join } = await import('node:path');
  const { existsSync } = await import('node:fs');
  const D = localDate();
  if (values['new-run']) {
    values.qty ??= '3';   // eBay quantity is always 3 (needed for «Buy 3»)
    values.input ??= 'links.txt'; values.format = 'ebay'; values.append = true;
    values.out ??= join(NEW_DIR, `ebay-upload-${D}.csv`);
    values['json-out'] ??= join(NEW_DIR, `new-${D}.json`);
    values['add-to-watchlist'] ??= 'watchlist.txt';
    values['archive-input'] ??= NEW_DIR;
    if (existsSync('sites.txt')) values.sites ??= 'sites.txt';
    values.report ??= join(NEW_DIR, `تقرير-${D}.txt`);
  }
  if (values['check-run']) {
    values.input ??= 'watchlist.txt'; values.format = 'none'; values.purpose = 'check';
    values['json-out'] ??= join(CHECK_DIR, `فحص-${D}.json`);
    values['compare-latest'] ??= CHECK_DIR;
    values['alerts-out'] ??= join(CHECK_DIR, `تنبيهات-${D}.txt`);
    values['daily-csv'] = join(CHECK_DIR, `فحص-${D}.csv`);
    // once the cloud check is set up, the phone gets its notifications from GitHub — don't send twice
    if (!values['notify-file'] && existsSync('notify.txt') && !existsSync('cloud.txt')) values['notify-file'] = 'notify.txt';
    values.popup = true;
    if (!existsSync(values.input)) { logger.info('no watchlist yet, nothing to check'); process.exit(0); }
  }
}

if (values['setup-notify']) {
  const { readTopic, createTopic, push } = await import('./notify.js');
  const topic = (await readTopic(values['setup-notify'])) || (await createTopic(values['setup-notify']));
  try {
    await push(topic, { title: 'TAMARA ✅ الإشعارات شغالة', body: 'من النهارده هيوصلك هنا نتيجة الفحص اليومي للأسعار والمخزون.', tags: 'tada' });
    process.stdout.write(`\n  Your ntfy topic:   ${topic}\n\n  1) Install "ntfy" from the App Store\n  2) Tap + and type the topic exactly as above\n  3) A test notification was just sent\n\n`);
    process.exit(0);
  } catch (e) { process.stderr.write(`Could not send the test notification: ${e.message}\nTopic saved: ${topic}\n`); process.exit(1); }
}
const catOf = new Map();   // url -> category chosen by hand ([ساعات] header or "URL | ساعات")
if (values.input) {
  const { readEntries } = await import('./watchlist.js');
  for (const e of await readEntries(values.input)) { positionals.push(e.url); if (e.cat) catOf.set(e.url, e.cat); }
}
const siteLines = [];
if (values.sites) {   // whole shops: find their product pages first
  const { readEntries, readList, normalizeUrl } = await import('./watchlist.js');
  const { discoverProducts } = await import('./discover.js');
  const known = new Set([...(await readList('watchlist.txt')), ...positionals].map(normalizeUrl));
  const max = Math.max(1, parseInt(values['site-max'], 10) || 500);
  for (const e of await readEntries(values.sites)) {
    siteLines.push(e);
    logger.info('looking for products in shop link', { site: e.url });
    try {
      const { urls } = await discoverProducts(e.url, { max, userAgent: values['user-agent'] || config.userAgent, allowLocal: values['allow-local'], log: (m) => logger.info(m.trim()) });
      let added = 0;
      for (const u of urls) { if (known.has(u)) continue; known.add(u); positionals.push(u); if (e.cat) catOf.set(u, e.cat); added++; }
      logger.info('shop link done', { site: e.url, found: urls.length, new: added });
    } catch (err) { logger.error('shop link failed', { site: e.url, error: err.message }); e.error = err.message; }
  }
}
if ((values.input || values.sites) && !positionals.length && !values.help) {
  logger.info('no links in input file, nothing to do', { file: values.input });
  if (!values['compare-latest']) process.exit(0);
}
if (values.help || (!positionals.length && !values.input)) { process.stdout.write(HELP); process.exit(values.help ? 0 : 1); }
if (!['json', 'csv', 'ebay', 'none'].includes(values.format)) { console.error('--format must be json, csv, ebay or none'); process.exit(1); }
const price = values.price != null ? Number(values.price) : null;
if (price != null && !(price > 0)) { console.error('--price must be a positive number'); process.exit(1); }
const quantity = Math.max(1, parseInt(values.qty ?? '1', 10) || 1);
if (!['auto', 'static', 'dynamic'].includes(values.mode)) { console.error('--mode must be auto, static or dynamic'); process.exit(1); }
if (values.verbose) setLevel('debug');
if (values.images && values.format === 'ebay') {
  logger.warn('--images: image URLs from source pages will be included. Make sure you are allowed to use them ' +
    '(e.g. written permission from the brand). eBay removes listings that use photos without permission.');
}

{ // create output folders if they don't exist yet
  const { mkdir } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  for (const f of [values.out, values['json-out'], values['alerts-out'], values['daily-csv']]) if (f) await mkdir(dirname(f), { recursive: true }).catch(() => {});
}
const minDelayMs = Math.max(1000, Number(values.delay ?? config.minDelayMs) || config.minDelayMs);
const limiter = new RateLimiter(minDelayMs);
const records = [];
const failed = [];
let failures = 0;

for (const url of positionals) {
  try {
    const rec = await scrapeProduct(url, {
      mode: values.mode, limiter,
      userAgent: values['user-agent'] || config.userAgent,
      allowLocal: values['allow-local'],
      lang: String(values.lang || 'en').toLowerCase(),
      purpose: values.purpose === 'check' ? 'check' : 'new',
    });
    const { detectCategory } = await import('./categories.js');
    rec.metadata = { ...rec.metadata, item_type: catOf.get(url) || detectCategory(rec) };
    records.push(rec);
    logger.info('extracted', { url, status: rec.status, type: rec.metadata.item_type, warnings: rec.warnings });
  } catch (err) {
    failures++;
    logger.error(err instanceof ComplianceError ? 'blocked by compliance check' : 'extraction failed',
      { url, error: err.message });
    failed.push({ source_url: url, status: 'error', error: err.message, extracted_at: new Date().toISOString() });
  }
}

let previous = null;
if (values['compare-latest']) {
  const { latestRun } = await import('./check.js');
  previous = (await latestRun(values['compare-latest'], values['json-out'])) || (await latestRun('output', values['json-out']));
}
if (records.length || failed.length) {
  // only complete products go into the eBay file; the rest are listed in the report with what is missing
  const missing = (r) => [!r.product_name && 'الاسم', !(r.image_urls || []).length && 'الصور', !(r.metadata?.brand || values.brand) && 'البراند'].filter(Boolean);
  const ready = values.format === 'ebay' ? records.filter((r) => !missing(r).includes('الاسم') && (!values.images || r.image_urls?.length)) : records;
  if (values.report) {
    const { writeFile } = await import('node:fs/promises');
    const { CATS } = await import('./categories.js');
    const okSet = new Set(ready);
    const line = (r) => `${CATS[r.metadata?.item_type]?.emoji || '📦'} ${r.product_name || '(بدون اسم)'}${missing(r).length ? `   ← ناقص: ${missing(r).join('، ')}` : ''}\r\n   ${r.source_url}`;
    const byCat = {}; for (const r of records) byCat[r.metadata?.item_type || 'other'] = (byCat[r.metadata?.item_type || 'other'] || 0) + 1;
    const txt = [
      `تقرير المنتجات الجديدة — ${new Date().toLocaleString('ar-EG-u-nu-latn', { timeZone: 'Asia/Kuwait' })}`,
      `✅ جاهز لـ eBay: ${ready.length}   ⚠️ محتاج مراجعة: ${records.length - ready.length}   ❌ ماتقراش: ${failed.length}`,
      `الأقسام: ${Object.entries(byCat).map(([k, n]) => `${CATS[k]?.ar || k} ${n}`).join(' · ')}`,
      ...siteLines.map((e) => `🏬 ${e.url}${e.error ? `  ← ماقدرتش أقرا الموقع: ${e.error}` : ''}`),
      '', '— جاهز (في ملف eBay) —', ...records.filter((r) => okSet.has(r)).map(line),
      '', '— محتاج مراجعة (مش في ملف eBay — كمّله بإيدك أو من TAMARA) —', ...records.filter((r) => !okSet.has(r)).map(line),
      '', '— ماتقراش (هيتجرب تاني بكرة) —', ...failed.map((f) => `❌ ${f.source_url}\r\n   ${f.error}`), '',
    ].join('\r\n');
    await writeFile(values.report, '\uFEFF' + txt, 'utf8');
    logger.info('report written', { file: values.report, ready: ready.length, review: records.length - ready.length, failed: failed.length });
  }
  if (ready.length && values.format !== 'none') await emit(ready, {
    format: values.format, out: values.out, append: values.append,
    ebay: { brand: values.brand, price, quantity, images: values.images },
  });
  if (values['json-out']) {
    const { writeFile } = await import('node:fs/promises');
    const out = records.map((r) => (values.brand && !r.metadata?.brand
      ? { ...r, metadata: { ...r.metadata, brand: values.brand } } : r));
    let all = [...out, ...failed];
    if (values.append) {   // same day, second run: keep the first run's products too
      try {
        const { readFile } = await import('node:fs/promises');
        const old = JSON.parse(await readFile(values['json-out'], 'utf8'));
        const mine = new Set(all.map((r) => r.source_url));
        all = [...(Array.isArray(old) ? old : [old]).filter((r) => !mine.has(r.source_url)), ...all];
      } catch { /* no earlier file today */ }
    }
    await writeFile(values['json-out'], JSON.stringify(all, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    logger.info('wrote json', { file: values['json-out'], count: records.length });
  }
}
if (values.out && records.length) logger.info('wrote output', { file: values.out, count: records.length });
if (values['compare-latest']) {
  const { compareRuns, writeAlerts, alertsText } = await import('./check.js');
  const changes = compareRuns(previous?.records || [], [...records, ...failed]);
  if (values['alerts-out']) await writeAlerts(values['alerts-out'], changes);
  if (values['daily-csv']) {
    const { writeDailyCsv } = await import('./check.js');
    await writeDailyCsv(values['daily-csv'], records, failed, changes);
    logger.info('daily Excel file written', { file: values['daily-csv'], products: records.length + failed.length });
  }
  if (values.popup && changes.length) {
    const { showPopup } = await import('./popup.js');
    showPopup(alertsText(changes));
  }
  if (values['notify-file']) {
    const { readTopic, sendDaily } = await import('./notify.js');
    const topic = await readTopic(values['notify-file']);
    if (!topic) logger.warn('no ntfy topic yet: run setup-iphone.bat', { file: values['notify-file'] });
    else {
      try {
        const n = await sendDaily(topic, { changes, records, failed }, { gapMs: Number(process.env.NTFY_GAP_MS ?? 1500) });
        logger.info('phone notifications sent', { count: n });
      }
      catch (e) { logger.warn('phone notification failed', { error: e.message }); }
    }
  }
  logger.info('daily check', { compared_with: previous?.file || 'nothing (first run)', alerts: changes.length });
  if (changes.length && !values['alerts-out']) process.stderr.write(alertsText(changes));
}
if (values['add-to-watchlist']) {
  const { addToWatchlist } = await import('./watchlist.js');
  const added = await addToWatchlist(values['add-to-watchlist'], records.map((r) => r.source_url), Object.fromEntries(records.map((r) => [r.source_url, r.metadata?.item_type])));
  logger.info('watchlist updated', { file: values['add-to-watchlist'], added });
}
if (values['archive-input'] && values.input) {
  const { archiveInput } = await import('./watchlist.js');
  const { localDate } = await import('./check.js');
  const r = await archiveInput(values.input, values['archive-input'], localDate(), records.map((x) => x.source_url));
  logger.info('done links moved out of the input file; failed ones kept for tomorrow', r);
}
if (values.sites && siteLines.length) {   // a shop link is imported once; it moves to the archive
  const { writeFile, appendFile } = await import('node:fs/promises');
  const { localDate } = await import('./check.js');
  const { join } = await import('node:path');
  const { CATS } = await import('./categories.js');
  const done = siteLines.filter((e) => !e.error), again = siteLines.filter((e) => e.error);
  const fmt = (e) => (e.cat ? `${e.url} | ${CATS[e.cat].ar}` : e.url);
  if (done.length) await appendFile(join(values['archive-input'] || '.', `sites-done-${localDate()}.txt`), done.map(fmt).join('\r\n') + '\r\n', 'utf8');
  await writeFile(values.sites, '# Whole shops or category pages: ALL their products are imported once (eBay file + daily check).\r\n# Optional category line above the links: [عطور] [ساعات] [مكياج] [شنط]\r\n' +
    (again.length ? '# Could not be read last time, will be tried again:\r\n' + again.map(fmt).join('\r\n') + '\r\n' : ''), 'utf8');
}
process.exit(failures && !records.length ? 2 : 0);
