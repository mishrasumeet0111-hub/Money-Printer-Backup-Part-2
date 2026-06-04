'use strict';

// Xome.com — multi-bank REO online auctions (Chase, SPS, SLS, etc.)
// https://www.xome.com

const { fetchPage, sleep } = require('../utils');

const XOME_STATES = [
  'AL','AZ','AR','CA','CO','FL','GA','IA','ID','IN',
  'KS','LA','MI','MN','MO','MS','MT','NC','ND','NE',
  'NM','NV','OH','OK','SC','SD','TN','TX','UT','WI','WY',
];

function parseXome(html, state) {
  const results = [];
  const today   = new Date().toISOString().slice(0, 10);

  // Try __NEXT_DATA__ first (Xome is Next.js)
  const ndMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
  if (ndMatch) {
    try {
      const str = JSON.stringify(JSON.parse(ndMatch[1]));
      // Pattern: address + currentPrice or listPrice
      const r = /"(?:fullAddress|streetAddress|address|propertyAddress)"\s*:\s*"([^"]+)".{0,500}?"(?:currentPrice|listPrice|auctionStartPrice|startingBid)"\s*:\s*(\d+(?:\.\d+)?)/g;
      let m;
      while ((m = r.exec(str)) !== null) {
        const price = parseFloat(m[2]);
        if (price > 1000) {
          const chunk = str.slice(Math.max(0, r.lastIndex - 600), r.lastIndex);
          const cntyM = chunk.match(/"county"\s*:\s*"([^"]+)"/);
          results.push({
            platform: 'xome', state,
            county:       cntyM?.[1] || '',
            address:      m[1],
            sale_price:   price,
            min_bid:      price,
            auction_type: 'foreclosure',
            auction_date: today,
          });
        }
      }
    } catch (_) {}
  }

  // Fallback: inline JSON arrays
  const patterns = [
    /"properties"\s*:\s*(\[[\s\S]{10,60000}?\])/,
    /"listings"\s*:\s*(\[[\s\S]{10,60000}?\])/,
    /"homes"\s*:\s*(\[[\s\S]{10,60000}?\])/,
  ];
  for (const pat of patterns) {
    if (results.length > 0) break;
    const match = html.match(pat);
    if (!match) continue;
    try {
      const items = JSON.parse(match[1]);
      for (const l of items) {
        const addr  = l.fullAddress || l.streetAddress || l.address || '';
        const price = parseFloat(l.currentPrice || l.listPrice || l.auctionStartPrice || 0);
        if (addr && price > 1000) {
          results.push({
            platform: 'xome', state,
            county:       l.county || '',
            address:      addr,
            sale_price:   price,
            min_bid:      price,
            auction_type: 'foreclosure',
            auction_date: today,
          });
        }
      }
    } catch (_) {}
  }

  return results;
}

async function runXome(win, config, stopFlag) {
  const allFound = [];
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('auction:platform-update', { platform: 'xome', ...data });
  };

  for (let i = 0; i < XOME_STATES.length; i++) {
    if (stopFlag.stopped) break;
    const state = XOME_STATES[i];
    const url   = `https://www.xome.com/find-homes?listingTypes=Auction&state=${state}&pageSize=100`;
    send({ log: `Xome: scanning ${state}...` });

    try {
      const html  = await fetchPage(url, { timeout: 25000, waitMs: 3500 });
      const found = parseXome(html, state);
      allFound.push(...found);
      send({
        counties_scanned: i + 1,
        found: allFound.length,
        ...(found.length > 0 && { state_update: { state, tax_deed: 0, foreclosure: found.length } }),
        log: found.length > 0
          ? `Xome ${state}: ${found.length} auctions`
          : `Xome ${state}: none`,
      });
    } catch (err) {
      send({ log: `Xome ${state} error: ${err.message}` });
    }

    if (!stopFlag.stopped) await sleep(1500);
  }

  return allFound;
}

module.exports = { runXome };
