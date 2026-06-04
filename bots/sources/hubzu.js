'use strict';

// Hubzu.com — bank REO online auctions (Ocwen / Altisource)
// https://www.hubzu.com

const { fetchPage, sleep, detectAuctionType } = require('../utils');

const HUBZU_STATES = [
  'AL','AZ','AR','CA','CO','FL','GA','IA','ID','IN',
  'KS','LA','MI','MN','MO','MS','MT','NC','ND','NE',
  'NM','NV','OH','OK','SC','SD','TN','TX','UT','WI','WY',
];

function parseHubzu(html, state) {
  const results = [];
  const today   = new Date().toISOString().slice(0, 10);

  // Pattern 1: __NEXT_DATA__ / Redux embedded JSON
  const ndMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
  const rdMatch = html.match(/window\.__PRELOADED_STATE__\s*=\s*(\{.+?\});?\s*<\/script>/s);
  const pageMatch = html.match(/window\.PAGE_DATA\s*=\s*(\{.+?\});?\s*<\/script>/s);

  const blobs = [ndMatch?.[1], rdMatch?.[1], pageMatch?.[1]].filter(Boolean);

  for (const blob of blobs) {
    try {
      const str = JSON.stringify(JSON.parse(blob));
      // Hubzu listing fields
      const r = /"(?:streetAddress|propertyAddress|address)"\s*:\s*"([^"]+)".{0,600}?"(?:currentBid|listPrice|openingBid)"\s*:\s*(\d+(?:\.\d+)?).{0,400}?"(?:reservePrice|startingBid|minBid)"\s*:\s*(\d+(?:\.\d+)?)?/g;
      let m;
      while ((m = r.exec(str)) !== null) {
        const salePrice = parseFloat(m[2]);
        const minBid    = parseFloat(m[3] || '0');
        if (salePrice > 1000) {
          const chunk = str.slice(Math.max(0, r.lastIndex - 800), r.lastIndex);
          const cntyM = chunk.match(/"(?:county|countyName)"\s*:\s*"([^"]+)"/);
          results.push({
            platform: 'hubzu', state,
            county:       cntyM?.[1] || '',
            address:      m[1],
            sale_price:   salePrice,
            min_bid:      minBid,
            auction_type: 'foreclosure',
            auction_date: today,
          });
        }
      }
      if (results.length > 0) return results;
    } catch (_) {}
  }

  // Fallback: scan for JSON arrays of listing objects
  const arrayMatch = html.match(/"listings"\s*:\s*(\[[\s\S]{20,50000}?\])/);
  if (arrayMatch) {
    try {
      const listings = JSON.parse(arrayMatch[1]);
      for (const l of listings) {
        const addr = l.streetAddress || l.propertyAddress || l.address || '';
        const price = l.currentBid || l.listPrice || l.openingBid || 0;
        if (addr && price > 1000) {
          results.push({
            platform: 'hubzu', state,
            county:       l.county || l.countyName || '',
            address:      addr,
            sale_price:   parseFloat(price),
            min_bid:      parseFloat(l.reservePrice || l.startingBid || 0),
            auction_type: 'foreclosure',
            auction_date: today,
          });
        }
      }
    } catch (_) {}
  }

  return results;
}

async function runHubzu(win, config, stopFlag) {
  const allFound = [];
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('auction:platform-update', { platform: 'hubzu', ...data });
  };

  for (let i = 0; i < HUBZU_STATES.length; i++) {
    if (stopFlag.stopped) break;
    const state = HUBZU_STATES[i];
    const url   = `https://www.hubzu.com/search?status=ACTIVE&stateCode=${state}&pageSize=100&pageIndex=0`;
    send({ log: `Hubzu: scanning ${state}...` });

    try {
      const html  = await fetchPage(url, { timeout: 25000, waitMs: 3000 });
      const found = parseHubzu(html, state);
      allFound.push(...found);
      send({
        counties_scanned: i + 1,
        found: allFound.length,
        ...(found.length > 0 && { state_update: { state, tax_deed: 0, foreclosure: found.length } }),
        log: found.length > 0
          ? `Hubzu ${state}: ${found.length} bank-owned auctions`
          : `Hubzu ${state}: none`,
      });
    } catch (err) {
      send({ log: `Hubzu ${state} error: ${err.message}` });
    }

    if (!stopFlag.stopped) await sleep(1500);
  }

  return allFound;
}

module.exports = { runHubzu };
