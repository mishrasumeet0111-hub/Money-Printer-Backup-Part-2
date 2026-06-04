'use strict';

// Altisource Auction — servicer auctions (Ocwen loan pipeline)
// https://auction.altisource.com

const { fetchPage, sleep } = require('../utils');

const ALTI_STATES = [
  'AL','AZ','AR','CA','CO','FL','GA','IA','ID','IN',
  'KS','LA','MI','MN','MO','MS','MT','NC','ND','NE',
  'NM','NV','OH','OK','SC','SD','TN','TX','UT','WI','WY',
];

function parseAltisource(html, state) {
  const results = [];
  const today   = new Date().toISOString().slice(0, 10);

  // Altisource uses ASP.NET with embedded JSON data
  // Look for property card data in JSON blobs
  const jsonBlobs = [
    html.match(/var\s+propertyData\s*=\s*(\[[\s\S]{10,80000}?\]);/),
    html.match(/window\.AUCTION_DATA\s*=\s*(\{[\s\S]{10,80000}?\});/),
    html.match(/"properties"\s*:\s*(\[[\s\S]{10,80000}?\])/),
    html.match(/"auctions"\s*:\s*(\[[\s\S]{10,80000}?\])/),
  ].filter(Boolean).map((m) => m[1]);

  for (const blob of jsonBlobs) {
    try {
      const items = JSON.parse(blob);
      const arr   = Array.isArray(items) ? items : (items.properties || items.auctions || []);
      for (const l of arr) {
        const addr  = l.propertyAddress || l.streetAddress || l.address || l.Address || '';
        const price = parseFloat(l.openingBid || l.currentBid || l.listPrice || l.ListPrice || 0);
        if (addr && price > 1000) {
          results.push({
            platform: 'altisource', state,
            county:       l.county || l.County || '',
            address:      addr,
            sale_price:   price,
            min_bid:      parseFloat(l.reservePrice || l.startingBid || 0) || price,
            auction_type: 'foreclosure',
            auction_date: today,
          });
        }
      }
      if (results.length > 0) return results;
    } catch (_) {}
  }

  // HTML table fallback — Altisource often renders property cards as HTML
  const rowRegex = /class="[^"]*property[^"]*"[^>]*>[\s\S]{0,800}?(\d+\s+[A-Z][^<]{5,80}(?:St|Rd|Ave|Dr|Blvd|Ln|Way|Ct|Pl|Circle|Hwy)[^<]{0,40}?)[\s\S]{0,400}?\$\s*([\d,]+)/gi;
  let m;
  while ((m = rowRegex.exec(html)) !== null) {
    const price = parseFloat(m[2].replace(/,/g, ''));
    if (price > 1000) {
      results.push({
        platform: 'altisource', state,
        county: '',
        address:      m[1].trim(),
        sale_price:   price,
        min_bid:      price,
        auction_type: 'foreclosure',
        auction_date: today,
      });
    }
  }

  return results;
}

async function runAltisource(win, config, stopFlag) {
  const allFound = [];
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('auction:platform-update', { platform: 'altisource', ...data });
  };

  for (let i = 0; i < ALTI_STATES.length; i++) {
    if (stopFlag.stopped) break;
    const state = ALTI_STATES[i];
    const url   = `https://auction.altisource.com/searchresults.aspx?Status=Open&State=${state}&PageSize=100`;
    send({ log: `Altisource: scanning ${state}...` });

    try {
      const html  = await fetchPage(url, { timeout: 28000, waitMs: 4000 });
      const found = parseAltisource(html, state);
      allFound.push(...found);
      send({
        counties_scanned: i + 1,
        found: allFound.length,
        ...(found.length > 0 && { state_update: { state, tax_deed: 0, foreclosure: found.length } }),
        log: found.length > 0
          ? `Altisource ${state}: ${found.length} auctions`
          : `Altisource ${state}: none`,
      });
    } catch (err) {
      send({ log: `Altisource ${state} error: ${err.message}` });
    }

    if (!stopFlag.stopped) await sleep(2000);
  }

  return allFound;
}

module.exports = { runAltisource };
