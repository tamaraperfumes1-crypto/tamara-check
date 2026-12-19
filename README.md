# product-extractor

Extracts structured product data (name, images, price, ingredients, metadata) from a **single, publicly accessible product page** and outputs JSON or CSV, ready to import into your own catalogue or spreadsheet.

---

## ⚠️ Legal & compliance disclaimer (read first)

This tool is provided for lawful, permitted use only. **You are responsible for how you use it.** It is not legal advice.

- **Permission comes first.** Only extract data from sites you own, sites whose terms allow automated access, or sites (suppliers, distributors, brands) that gave you **written permission**. Many retailers' terms prohibit scraping even when robots.txt allows it. The tool can check robots.txt but cannot read terms of service for you.
- **robots.txt is enforced automatically.** Disallowed paths are refused, a `Crawl-delay` is honored, and if robots.txt can't be fetched or returns a 5xx error, the tool stops.
- **Marketplaces are blocked.** eBay, Amazon, noon, AliExpress and Walmart are on a hard deny-list (`src/config.js`). Their user agreements prohibit scraping. Use their official APIs (e.g. eBay's Browse/Inventory APIs) with your own credentials.
- **Read-only.** The scraper never logs in, clicks buy buttons, submits forms, or creates listings. **Do not adapt it to automate actions on eBay or any other platform.** Creating or managing listings must go through the platform's official API with proper authorization.
- **Copyright and images.** Product photos and descriptions are usually copyrighted by the brand or retailer. Extracted image URLs are for reference. **Get permission or a licence before re-using images or description text in your own listings.** For eBay, use your own photos or brand-supplied media you're licensed to use. eBay's image and VeRO policies apply.
- **Personal data.** The extractor targets product fields only. Don't extend it to collect reviewer names or other personal data. If you ever process personal data, applicable privacy law (GDPR, Kuwait's data-protection regulations, etc.) applies.
- **Security.** No cookies or credentials are stored. Output files are written with `0600` permissions. Scraped text is sanitized against CSV formula injection. URLs with embedded credentials and private-network hosts are refused (SSRF protection).

---

## Install

```bash
npm install                                  # cheerio + robots-parser (+ optional playwright)
npx playwright install chromium              # only needed for JS-rendered pages (--mode dynamic/auto)
```

Edit `src/config.js` and set `userAgent` to identify **you**, with a real contact URL or email. Honest identification is part of respectful crawling.

## Usage

```bash
# JSON to stdout (logs go to stderr, so piping is safe)
node src/cli.js "https://supplier.example/products/oud-royale-100ml"

# CSV file, several URLs, 5 s between requests to the same host
node src/cli.js URL1 URL2 URL3 -f csv -o products.csv --delay 5000

# Force headless browser for a React/Vue storefront
node src/cli.js URL --mode dynamic -v
```

| Flag | Default | Notes |
|---|---|---|
| `-f, --format` | `json` | `json`, `csv` (UTF-8 with BOM so Excel shows Arabic/French correctly), or `ebay` (drafts upload template) |
| `-i, --input` | | text file with one URL per line |
| `--append` | off | add rows to an existing eBay file |
| `--brand` / `--price` / `--qty` | | eBay fallbacks (brand only used when the page has none) |
| `-o, --out` | stdout | output file |
| `-m, --mode` | `auto` | `static` = plain HTTP; `dynamic` = Playwright; `auto` = static first, browser only if required fields are missing |
| `-d, --delay` | 3000 ms | per-host minimum gap, floor 1000 ms; robots `Crawl-delay` wins if larger |
| `--lang` | `en` | content language to request. The tool asks for this language only, forces the headless browser to it, and follows the page's own `hreflang` link if the site still answers in another language (`ar` for Arabic text) |
| `--allow-local` | off | testing only |

Exit codes: `0` = at least one record extracted, `2` = every URL failed or was blocked.

### eBay drafts upload file (`-f ebay`)

Writes eBay Seller Hub's **Create new drafts** template (US), ready to upload at *Seller Hub → Reports → Uploads → Upload template*.

```bash
# put one product URL per line in links.txt, then:
node src/cli.js -i links.txt -f ebay -o ebay-upload.csv --brand "Gissah"
# add more products to the same file later:
node src/cli.js "https://…/another-product" -f ebay -o ebay-upload.csv --append
```

| eBay column | Filled with |
|---|---|
| Action | `Draft` |
| Custom label (SKU) | page SKU, or a stable `PX-xxxxxxxx` code from the URL |
| Category ID | from detected gender: Women 11848 / Men 15513 / Unisex 112661 (`config.ebayCategories`) |
| Title | generated SEO title ≤ 80 chars: brand + name + size + concentration + gender + extras |
| UPC | page GTIN, else `Does not apply` |
| Price | `--price` if given, else blank (set it in the draft) |
| Quantity | `--qty` (default 1) |
| Item photo URL | blank by default; `--images` fills it with the page's https image URLs (pipe-separated, max 12). **Only use for images you have permission to use.** |
| Condition ID / Format | `NEW` / `FixedPrice` |
| Description | generated HTML from structured fields (specs + notes); the source's marketing text is not copied |

Review every draft before listing: confirm stock, authenticity, price, shipping, and fill Item Specifics.

### Daily runs (Windows)

`run-daily.bat` runs every URL in `links.txt` and writes `output/ebay-upload-YYYY-MM-DD.csv`, `output/products-YYYY-MM-DD.json` and a log. Schedule it with Windows Task Scheduler (Create Basic Task → Daily → Start a program → `run-daily.bat`). The per-host rate limit and robots.txt checks still apply on every run.

### Daily workflow (links.txt vs watchlist.txt)

| File | Holds | Used for |
|---|---|---|
| `links.txt` | today's **new** links only | eBay upload file + `output/new-DATE.json` (UPLOAD BULK EXCEL). After the run, links that worked move to `watchlist.txt` (archived in `output/links-done-DATE.txt`); links that failed stay for a retry |
| `watchlist.txt` | **every** product, grows automatically (duplicates removed) | daily price & stock check of all products |

`setup-iphone.bat` creates a private [ntfy](https://ntfy.sh) topic in `notify.txt` and sends a test push; the daily check then sends **one notification per perfume** (photo attached, name, ✅ متاح / ❌ غير متاح, price on the product page, tap opens the page) when you follow up to 20 products; above that, only products that changed get a photo notification, plus one daily summary. Images on iPhone need ntfy iOS 1.7.0 or newer. Notification text — product names and supplier links — passes through the public ntfy.sh server; the topic name is the only protection, so keep `notify.txt` private.

### Daily price & stock check

`run-daily.bat` also passes `--compare-latest output --alerts-out output/alerts-DATE.txt`. Each product gets `metadata.stock_status` (`in_stock` / `out_of_stock` / `preorder` / `unknown`, from structured data, stock labels in English or Arabic, or the cart button). The run is compared with the previous `products-*.json`; out-of-stock, back-in-stock, price changes and removed pages are written to the alerts file, and the batch file shows a Windows popup when it isn't empty. Links that fail are kept in the JSON as `{status: "error"}` so a removed page is reported (once). The TAMARA «🩺 الفحص» tab reads the same files.

### Output schema

```jsonc
{
  "product_name": "Oud Royale Eau de Parfum 100ml",
  "image_urls": ["https://…/1.jpg", "https://…/2.jpg"],   // absolute, deduped, icons/sprites removed, max 12
  "price": 12.5,                     // number or null
  "currency": "KWD",                 // ISO 4217 or null
  "ingredients": "Alcohol Denat., Parfum, …",              // or null
  "source_url": "…",
  "extracted_at": "2026-11-23T20:11:04.482Z",
  "metadata": {
    "brand", "sku", "gtin", "mpn", "availability", "volume", "concentration",
    "gender", "fragrance_notes": { "top": [], "heart": [], "base": [] },
    "rating", "review_count", "category", "description", "canonical_url", "language"
  },
  "extractor": "generic",            // or the site module name
  "field_sources": { "price": "jsonld", "product_name": "jsonld", … },  // where each field came from
  "warnings": ["missing:price"],     // missing fields are reported here, never thrown
  "status": "ok"                     // "partial" if any required field is missing
}
```

CSV flattens this: `image_urls` are joined with ` | `, and notes become `top_notes`, `heart_notes` and `base_notes`. See `examples/`.

---

## Cloud check (computer off) — GitHub Actions + phone dashboard

`setup-cloud.bat` (one time) uploads the tool to your **public** GitHub repo, stores two
encrypted secrets (`DATA_PASSWORD`, `NTFY_TOPIC`), turns on GitHub Pages and starts the
first check. After that:

- `.github/workflows/check.yml` runs every day at 07:00 Kuwait (04:00 UTC) and whenever
  you press «افحص دلوقتي» on the dashboard (`workflow_dispatch`).
- `node src/cloud.js run` decrypts `data/watchlist.enc`, checks every product (different
  shops in parallel, each shop still rate-limited and robots.txt-checked), compares with
  yesterday's `data.enc` from the website, publishes the new encrypted `data.enc` + `site/`
  to GitHub Pages and sends ntfy notifications: one per changed product (most urgent first,
  max 25) and one summary that opens the dashboard.
- `run-daily.bat` calls `node src/cloud.js sync`, which uploads the (encrypted) watchlist
  only when it changed. With `cloud.txt` present the local check and local phone
  notifications are skipped, so nothing is sent twice.

Privacy: the repo and website are public, but the watchlist and all results are encrypted
(PBKDF2-SHA256 250k + AES-256-GCM). `config.js` is uploaded with the contact address
removed; the cloud identifies itself with the repo URL instead. `cloud.txt` (token +
password) and `notify.txt` never leave your computer.

Tokens: the computer token needs, on that one repo only: Contents, Secrets, Pages, Actions,
Workflows = Read and write. The phone token needs only Actions = Read and write.

## Categories, whole-shop import, WhatsApp, progress

- **Categories** (perfume, watch, makeup, bag, other): put a line like `[ساعات]` above links in
  `links.txt` / `sites.txt`, or `URL | ساعات` per link; otherwise detected from breadcrumbs/name/URL.
  Stored in `watchlist.txt` as `URL | ساعات`, carried to the cloud, shown as tabs on the dashboard.
  eBay category: perfume by gender (config), watches 31387, bags 169291, makeup left empty (pick the
  leaf category on the draft).
- **Whole shops**: `sites.txt` (one shop or category page per line). `--new-run` finds all product
  pages (Shopify `/products.json`, robots.txt sitemaps, or category pages + next links; max
  `--site-max`, default 500), skips ones already followed, imports the rest, then moves the line to
  `sites-done-DATE.txt`. `تقرير-DATE.txt` lists ready / needs-review / failed products; only
  complete products go into the eBay file.
- **Morning schedule**: several cron entries + `should-run` gate (first run of the morning wins). New
  GitHub accounts often get scheduled runs hours late, so an external trigger (cron-job.org or an
  iPhone Shortcut) calling `workflow_dispatch` with `inputs.daily=true` at 06:45 is recommended.
- **Progress**: the run posts `{pct}` to the silent topic `<NTFY_TOPIC>-progress`; the dashboard
  polls it, shows 0–100 % and plays a chime when done.
- **WhatsApp** (optional, CallMeBot, free for personal use): `setup-whatsapp.bat` stores `WA_PHONE`
  and `WA_APIKEY` as GitHub secrets; the run sends the summary there too. The message text passes
  through CallMeBot's servers.

## Daily presets

`run-daily.bat` runs two presets:

- `node src/cli.js --new-run --images` reads `links.txt` (today's new links), writes `منتجات جديدة/ebay-upload-DATE.csv` and `منتجات جديدة/new-DATE.json`, then moves the links to `watchlist.txt`. Failed links stay in `links.txt` for a retry.
- `node src/cli.js --check-run` checks every link in `watchlist.txt` and writes `الفحص اليومي/فحص-DATE.json`, `فحص-DATE.csv` (Excel: in stock, sale price, regular price, discount %, change) and `تنبيهات-DATE.txt`. It compares against the previous `فحص-` run (falling back to `output/products-*.json` on the first day), sends ntfy notifications if `notify.txt` exists and shows a Windows popup.

Sale detection: `price` is the current selling price. `metadata.regular_price`, `on_sale` and `discount_pct` come from JSON-LD ListPrice, Salla/OG meta (`product:sale_price:amount` vs `product:price:amount`) or strikethrough/old-price DOM elements. The daily check alerts on `sale_started` / `sale_ended`.

## How it works

```
cli.js ─► scrape.js ─► compliance.js  (validate URL → deny-list → robots.txt → rate limit)
                   ├─► fetcher.js     (static HTTP w/ retry+backoff on 429/503 │ Playwright render)
                   ├─► extractors/    (site module, if any, then generic fills the gaps)
                   ├─► validate.js    (normalize, required-field checks, warnings)
                   └─► output.js      (JSON / CSV)
```

**Field detection order** (`src/extractors/generic.js`). The most reliable source wins:

1. **JSON-LD `schema.org/Product`**, including `@graph`, `AggregateOffer`, `hasVariant`, and lightly repaired invalid JSON
2. **Microdata** (`itemprop="price"` etc.)
3. **OpenGraph / product meta tags**
4. **DOM heuristics**: `<h1>`; price elements that aren't "old/was/compare" prices; gallery/carousel images using `data-zoom-image`, `srcset` (largest candidate), `data-src` and `data-lazy-src`; labelled sections in EN/FR/AR (`Ingredients`, `Composition`, `INCI`, `Ingrédients`, `المكونات`) inside `dt/dd`, `th/td`, tabs, headings or inline `<strong>` labels

Prices are parsed across regional formats (`1.299,50 €`, `KWD 12.500`, `1,299.00 AED`, Arabic-Indic digits like `٣٥٠ ر.س`).

**Dynamic content.** In `auto` mode, a page whose HTML is an empty JS shell is re-rendered in headless Chromium. Fonts and media are skipped, the page is scrolled to trigger lazy images, and nothing is clicked. The result with fewer gaps is kept.

---

## Adding a site-specific module

Use one when the generic extractor gets a field wrong on a site you're **permitted** to extract from.

1. `cp src/extractors/sites/example-shop.js src/extractors/sites/my-supplier.js`
2. Set `name` and the hostname in `matches()`.
3. In `extract(html, url, generic)`, return **only** the fields you're fixing. Anything you return as null or empty falls back to the generic result. You can add site-only metadata, e.g. `perfumer`.
4. Register it in `src/extractors/index.js` → `SITE_MODULES`.
5. Save one real page (with permission) to `test/fixtures/my-supplier.html` and add a test that asserts every field. When the site redesigns, this test is what tells you.

Keep selectors attribute-based (`[data-product-title]`, `itemprop`) rather than layout-based (`div > div:nth-child(3)`), because they survive redesigns better.

---

## Testing

```bash
npm test        # node:test, no network needed
```

Covered today (42 tests, incl. a simulated month of daily runs and sale-price detection):

- **Unit**: price parsing across formats and currencies, `srcset` selection, image dedupe/filtering, volume parsing
- **Fixtures**: JSON-LD page, gift set with HTML-encoded description (notes/size/gender), eBay drafts output, page with no structured data (heuristics), empty JS shell (partial record, no crash), site-module override, CSV escaping and formula-injection guard
- **Compliance**: URL validation and SSRF block, deny-list, per-host rate-limit timing
- **End-to-end** with a local HTTP server: allowed page, robots.txt `Disallow` enforced, retry after `429 Retry-After`

What to add as you grow:

- **One golden fixture per site module.** Snapshot the expected JSON and fail on any diff.
- **Playwright tests** for `--mode dynamic` against a local SPA fixture (needs Chromium in CI).
- **Drift monitoring.** Periodically re-run against permitted live pages and alert when `status` flips to `partial`. That means the site changed its markup.
- **Property tests** for `parsePrice` with random locale formats.

---

## MVP plan

| Phase | Scope | Status in this scaffold |
|---|---|---|
| **a) Basic generic scraper** | URL in → static fetch → JSON-LD/OG/h1 → JSON out | ✅ done |
| **b) Robust selectors & images** | microdata, DOM heuristics, price-format parsing, `srcset`/lazy/zoom images, dedupe, junk filter, ingredients & fragrance notes (EN/FR/AR), Playwright fallback | ✅ done |
| **c) Export formats** | JSON (single/array), CSV with BOM and injection guard | ✅ done. Next: an export mapping to your own catalogue/inventory template columns |
| **d) Rate limiting & logging** | per-host delay, `Crawl-delay`, 429/503 backoff with `Retry-After`, structured JSON logs to stderr | ✅ done. Next: persistent log file, per-run summary |
| **e) Multi-site support** | site-module registry + template + override/merge logic | ✅ framework done. Next: add modules per permitted supplier, golden tests, `--urls-file` batch input |

**Suggested next steps**
1. Point it at your **own store or a supplier who has agreed in writing**, and review the `warnings` it produces.
2. Map the output to your inventory sheet (brand, volume, concentration and notes are already separate fields).
3. For eBay, push listings through the **eBay Inventory API** using your developer keys. Keep that code in a separate project from the scraper.
