'use strict';

// Ten-X (formerly Auction.com commercial) — nationwide residential + commercial auctions
// https://www.ten-x.com

const { fetchPage, sleep, detectAuctionType } = require('../utils');

const TENX_STATES = [
  'AL','AZ','AR','CA','CO','FL','GA','IA','ID','IN',
  'KS','LA','MI','MN','MO','MS','MT','NC','ND','NE',
  'NM','NV','OH','OK','SC','SD','TN','TX','UT','WI','WY',
];

function parseTenX(html, state) {
  const results = [];
  const today   = new Date().toISOString().slice(0, 10);

  // Ten-X is a Next.js app
  const ndMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
  if (ndMatch) {
    try {
      const str = JSON.stringify(JSON.parse(ndMatch[1]));
      const r = /"(?:address|propertyAddress|streetAddress|title)"\s*:\s*"([^"]+)".{0,600}?"(?:openingBid|startingBid|reservePrice|currentBid|price)"\s*:\s*(\d+(?:\.\d+)?)/g;
      let m;
      while ((m = r.exec(str)) !== null) {
        const price = parseFloat(m[2]);
        if (price > 1000) {
          const chunk  = str.slice(Math.max(0, r.lastIndex - 800), r.lastIndex);
          const cntyM  = chunk.match(/"county"\s*:\s*"([^"]+)"/);
          const typeM  = chunk.match(/"(?:propertyType|listingType|assetType|type)"\s*:\s*"([^"]+)"/);
          results.push({
            platform: 'tenx', state,
            county:       cntyM?.[1] || '',
            address:      m[1],
            sale_price:   price,
            min_bid:      price,
            auction_type: detectAuctionType(typeM?.[1], m[1]) || 'foreclosure',
            auction_date: today,
          });
        }
      }
    } catch (_) {}
  }

  // Fallback: look for listing arrays
  const arrayPats = [
    /"listings"\s*:\s*(\[[\s\S]{10,80000}?\])/,
    /"assets"\s*:\s*(\[[\s\S]{10,80000}?\])/,
    /"properties"\s*:\s*(\[[\s\S]{10,80000}?\])/,
  ];
  for (const pat of arrayPats) {
    if (results.length > 0) break;
    const match = html.match(pat);
    if (!match) continue;
    try {
      const items = JSON.parse(match[1]);
      for (const l of items) {
        const addr  = l.address || l.propertyAddress || l.streetAddress || l.title || '';
        const price = parseFloat(l.openingBid || l.startingBid || l.reservePrice || l.price || 0);
        if (addr && price > 1000) {
          results.push({
            platform: 'tenx', state,
            county:       l.county || '',
            address:      addr,
            sale_price:   price,
            min_bid:      price,
            auction_type: detectAuctionType(l.propertyType || l.type, addr) || 'foreclosure',
            auction_date: today,
          });
        }
      }
    } catch (_) {}
  }

  return results;
}

async function runTenX(win, config, stopFlag) {
  const allFound = [];
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('auction:platform-update', { platform: 'tenx', ...data });
  };

  for (let i = 0; i < TENX_STATES.length; i++) {
    if (stopFlag.stopped) break;
    const state = TENX_STATES[i];
    const url   = `https://www.ten-x.com/listings?state=${state}&pageSize=96`;
    send({ log: `Ten-X: scanning ${state}...` });

    try {
      const html  = await fetchPage(url, { timeout: 25000, waitMs: 3500 });
      const found = parseTenX(html, state);
      allFound.push(...found);
      send({
        counties_scanned: i + 1,
        found: allFound.length,
        ...(found.length > 0 && { state_update: { state, tax_deed: 0, foreclosure: found.length } }),
        log: found.length > 0
          ? `Ten-X ${state}: ${found.length} auctions`
          : `Ten-X ${state}: none`,
      });
    } catch (err) {
      send({ log: `Ten-X ${state} error: ${err.message}` });
    }

    if (!stopFlag.stopped) await sleep(1500);
  }

  return allFound;
}

module.exports = { runTenX };
