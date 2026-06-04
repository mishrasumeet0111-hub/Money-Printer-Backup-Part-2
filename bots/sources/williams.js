'use strict';

// Williams & Williams Auctioneers — nationwide courthouse-steps + online RE auctions
// https://www.williamsauction.com

const { fetchPage, sleep, detectAuctionType } = require('../utils');

const WW_STATES = [
  'AL','AZ','AR','CA','CO','FL','GA','IA','ID','IN',
  'KS','LA','MI','MN','MO','MS','MT','NC','ND','NE',
  'NM','NV','OH','OK','SC','SD','TN','TX','UT','WI','WY',
];

const STATE_NAMES = {
  AL:'alabama',AZ:'arizona',AR:'arkansas',CA:'california',CO:'colorado',
  FL:'florida',GA:'georgia',IA:'iowa',ID:'idaho',IN:'indiana',
  KS:'kansas',LA:'louisiana',MI:'michigan',MN:'minnesota',MO:'missouri',
  MS:'mississippi',MT:'montana',NC:'north-carolina',ND:'north-dakota',NE:'nebraska',
  NM:'new-mexico',NV:'nevada',OH:'ohio',OK:'oklahoma',SC:'south-carolina',
  SD:'south-dakota',TN:'tennessee',TX:'texas',UT:'utah',WI:'wisconsin',WY:'wyoming',
};

function parseWilliams(html, state) {
  const results = [];
  const today   = new Date().toISOString().slice(0, 10);

  const ndMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
  if (ndMatch) {
    try {
      const str = JSON.stringify(JSON.parse(ndMatch[1]));
      const r = /"(?:address|propertyAddress|streetAddress)"\s*:\s*"([^"]+)".{0,600}?"(?:startingBid|openingBid|estimatedValue|listPrice|currentBid)"\s*:\s*(\d+(?:\.\d+)?)/g;
      let m;
      while ((m = r.exec(str)) !== null) {
        const price = parseFloat(m[2]);
        if (price > 500) {
          const chunk = str.slice(Math.max(0, r.lastIndex - 700), r.lastIndex);
          const cntyM = chunk.match(/"county"\s*:\s*"([^"]+)"/);
          const typeM = chunk.match(/"(?:auctionType|saleType|type)"\s*:\s*"([^"]+)"/);
          results.push({
            platform: 'williams', state,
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

  // Fallback: JSON array patterns
  const patterns = [
    /"auctions"\s*:\s*(\[[\s\S]{10,60000}?\])/,
    /"items"\s*:\s*(\[[\s\S]{10,60000}?\])/,
    /"lots"\s*:\s*(\[[\s\S]{10,60000}?\])/,
  ];
  for (const pat of patterns) {
    if (results.length > 0) break;
    const match = html.match(pat);
    if (!match) continue;
    try {
      const items = JSON.parse(match[1]);
      for (const l of items) {
        const addr  = l.address || l.propertyAddress || l.streetAddress || '';
        const price = parseFloat(l.startingBid || l.openingBid || l.estimatedValue || 0);
        if (addr && price > 500) {
          results.push({
            platform: 'williams', state,
            county:       l.county || '',
            address:      addr,
            sale_price:   price,
            min_bid:      price,
            auction_type: detectAuctionType(l.auctionType || l.type, addr) || 'foreclosure',
            auction_date: today,
          });
        }
      }
    } catch (_) {}
  }

  return results;
}

async function runWilliams(win, config, stopFlag) {
  const allFound = [];
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('auction:platform-update', { platform: 'williams', ...data });
  };

  for (let i = 0; i < WW_STATES.length; i++) {
    if (stopFlag.stopped) break;
    const state = WW_STATES[i];
    const slug  = STATE_NAMES[state] || state.toLowerCase();
    const url   = `https://www.williamsauction.com/real-estate/upcoming-auctions?state=${slug}`;
    send({ log: `Williams & Williams: scanning ${state}...` });

    try {
      const html  = await fetchPage(url, { timeout: 25000, waitMs: 3000 });
      const found = parseWilliams(html, state);
      allFound.push(...found);
      send({
        counties_scanned: i + 1,
        found: allFound.length,
        ...(found.length > 0 && { state_update: { state, tax_deed: 0, foreclosure: found.length } }),
        log: found.length > 0
          ? `Williams ${state}: ${found.length} auctions`
          : `Williams ${state}: none`,
      });
    } catch (err) {
      send({ log: `Williams ${state} error: ${err.message}` });
    }

    if (!stopFlag.stopped) await sleep(1500);
  }

  return allFound;
}

module.exports = { runWilliams };
