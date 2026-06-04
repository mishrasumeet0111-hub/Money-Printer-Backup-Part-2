'use strict';

// GovEase — https://liveauctions.govease.com/
// Covers both tax deed and foreclosure auctions across 14 states.

const { fetchPage, sleep, detectAuctionType } = require('../utils');

const GOVEASE_STATES = ['AL','AZ','CA','CO','FL','GA','IA','IN','LA','MS','OK','SC','TN','TX'];

const STATE_SLUGS = {
  AL: 'alabama', AZ: 'arizona', CA: 'california', CO: 'colorado',
  FL: 'florida', GA: 'georgia', IA: 'iowa', IN: 'indiana',
  LA: 'louisiana', MS: 'mississippi', OK: 'oklahoma', SC: 'south-carolina',
  TN: 'tennessee', TX: 'texas',
};

function parseGovEaseHtml(html, state) {
  const results = [];
  const today   = new Date().toISOString().slice(0, 10);

  const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
  if (nextDataMatch) {
    try {
      const str = JSON.stringify(JSON.parse(nextDataMatch[1]));

      // Pattern 1: saleAmount + openingBid
      const r1 = /"address"\s*:\s*"([^"]+)".{0,400}?"saleAmount"\s*:\s*(\d+(?:\.\d+)?).{0,400}?"openingBid"\s*:\s*(\d+(?:\.\d+)?).{0,300}?"county"\s*:\s*"([^"]+)".{0,200}?"type"\s*:\s*"([^"]*)"/g;
      let m;
      while ((m = r1.exec(str)) !== null) {
        const salePrice = parseFloat(m[2]);
        const minBid    = parseFloat(m[3]);
        if (salePrice > 0 && salePrice > minBid) {
          results.push({
            platform: 'govease', state,
            county:       m[4],
            address:      m[1],
            sale_price:   salePrice,
            min_bid:      minBid,
            auction_type: detectAuctionType(m[5], m[1]) || 'tax_deed',
            auction_date: today,
          });
        }
      }
      if (results.length > 0) return results;

      // Pattern 2: winningBid + startingBid (no explicit type field)
      const r2 = /"propertyAddress"\s*:\s*"([^"]+)".{0,400}?"winningBid"\s*:\s*(\d+(?:\.\d+)?).{0,400}?"startingBid"\s*:\s*(\d+(?:\.\d+)?).{0,300}?"countyName"\s*:\s*"([^"]+)"/g;
      while ((m = r2.exec(str)) !== null) {
        const salePrice = parseFloat(m[2]);
        const minBid    = parseFloat(m[3]);
        if (salePrice > 0) {
          // Look for saleType anywhere near this record
          const chunk  = str.slice(Math.max(0, r2.lastIndex - 600), r2.lastIndex);
          const tMatch = chunk.match(/"(?:saleType|auctionType|listingType)"\s*:\s*"([^"]+)"/);
          results.push({
            platform: 'govease', state,
            county:       m[4],
            address:      m[1],
            sale_price:   salePrice,
            min_bid:      minBid,
            auction_type: detectAuctionType(tMatch?.[1], m[1]) || 'tax_deed',
            auction_date: today,
          });
        }
      }
    } catch (_) {}
  }

  // HTML data-* fallback
  const attrRegex = /data-address="([^"]+)"[^>]*data-sale-price="([^"]+)"[^>]*data-opening-bid="([^"]+)"[^>]*data-county="([^"]+)"(?:[^>]*data-type="([^"]*)")?/g;
  let m;
  while ((m = attrRegex.exec(html)) !== null) {
    const salePrice = parseFloat(m[2].replace(/[^0-9.]/g, ''));
    const minBid    = parseFloat(m[3].replace(/[^0-9.]/g, ''));
    if (salePrice > 0) {
      results.push({
        platform: 'govease', state,
        county:       m[4],
        address:      m[1],
        sale_price:   salePrice,
        min_bid:      minBid,
        auction_type: detectAuctionType(m[5], m[1]) || 'tax_deed',
        auction_date: today,
      });
    }
  }

  return results;
}

async function runGovEase(win, config, stopFlag) {
  const allFound = [];
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('auction:platform-update', { platform: 'govease', ...data });
  };

  for (const state of GOVEASE_STATES) {
    if (stopFlag.stopped) break;
    const url = `https://liveauctions.govease.com/${STATE_SLUGS[state]}/`;
    send({ log: `GovEase: scanning ${state}...` });

    try {
      const html  = await fetchPage(url, { timeout: 25000, waitMs: 3000 });
      const found = parseGovEaseHtml(html, state);
      allFound.push(...found);
      const deeds = found.filter((r) => r.auction_type === 'tax_deed').length;
      const fores = found.filter((r) => r.auction_type === 'foreclosure').length;
      send({
        counties_scanned: GOVEASE_STATES.indexOf(state) + 1,
        found: allFound.length,
        ...(found.length > 0 && { state_update: { state, tax_deed: deeds, foreclosure: fores } }),
        log: found.length > 0
          ? `GovEase ${state}: ${found.length} auctions (${deeds} tax deed, ${fores} foreclosure)`
          : `GovEase ${state}: none`,
      });
    } catch (err) {
      send({ log: `GovEase ${state} error: ${err.message}` });
    }

    if (!stopFlag.stopped) await sleep(1500);
  }

  return allFound;
}

module.exports = { runGovEase };
