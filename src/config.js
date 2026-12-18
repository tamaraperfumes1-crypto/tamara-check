// Central defaults. Override via CLI flags.
export const config = {
  // Identify yourself honestly. Put a real contact so site owners can reach you.
  userAgent:
    'ProductExtractor/0.1 (personal price & stock check)',
  minDelayMs: 3000,          // minimum gap between requests to the same host
  maxRetries: 2,             // retries on 429/503/network errors
  timeoutMs: 20000,
  maxImages: 24,          // eBay allows up to 24 photos

  // eBay US category IDs used by --format ebay (picked from the detected gender).
  // Verify in Seller Hub if eBay changes its categories; you can also change it in each draft.
  ebayCategories: { women: 11848, men: 15513, unisex: 112661 },

  // Domains whose terms of service prohibit automated data collection.
  // The tool refuses these outright. Extend this list, never shrink it
  // without checking the site's current terms in writing.
  deniedDomains: [
    'ebay.com', 'ebay.co.uk', 'ebay.de', 'ebay.fr', 'ebay.com.au', 'ebay.ca',
    'amazon.com', 'amazon.co.uk', 'amazon.ae', 'amazon.sa', 'amazon.de', 'amazon.fr',
    'noon.com', 'aliexpress.com', 'walmart.com',
  ],
};
