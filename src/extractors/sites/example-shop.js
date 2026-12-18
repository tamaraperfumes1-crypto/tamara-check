// TEMPLATE site module. Copy this file to add a new site:
//   1. Rename & set `name` and the hostname in `matches`.
//   2. Only override fields the generic extractor gets wrong. Return null/omit for the rest.
//   3. Save a sample page to test/fixtures/<site>.html and add a test (see test/extract.test.js).
//   4. Register it in src/extractors/index.js.
import * as cheerio from 'cheerio';
import { cleanText } from '../../normalize.js';

export default {
  name: 'example-shop',
  matches: (url) => url.hostname.replace(/^www\./, '') === 'example-shop.test',

  // `generic` is the generic extractor's output, useful when you only need to patch a field.
  extract(html, url, generic) {
    const $ = cheerio.load(html);
    return {
      // This store puts the real product title in a custom element instead of <h1>.
      product_name: cleanText($('.pdp-title').text()) || null,
      // Their gallery uses data-hi-res for full-size images.
      image_urls: $('.pdp-gallery [data-hi-res]').map((_, el) => $(el).attr('data-hi-res')).get(),
      metadata: {
        // Example of a site-only field: perfumer listed in a spec table.
        perfumer: cleanText($('.spec-row:contains("Perfumer") .spec-value').text()) || null,
      },
    };
  },
};
