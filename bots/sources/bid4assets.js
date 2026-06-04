'use strict';

// Bid4Assets — https://www.bid4assets.com/
// Hosts both tax deed and foreclosure auctions nationwide.

const { fetchPage, sleep, detectAuctionType } = require('../utils');

const B4A_STATES = [
  'AL','AZ','CA','CO','FL','GA','IA','IN','LA','MI','MO','MS',
  'NC','NE','NM','NV','OH','OK','SC','TN','TX','UT','WA',
];

function parseBid4AssetsHtml(html, state) {
  const results = [];
  const today   = new Date().toISOString().slice(0, 10);

  // JSON-LD schema
  const ldBlocks = html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/g) || [];
  for (const block of ldBlocks) {
    try {
      const inner = block.replace(/<script[^>]*>/, '').replace(/<\/script>/, '');
      const items = Array.isArray(JSON.parse(inner)) ? JSON.parse(inner) : [JSON.parse(inner)];
      for (const item of items) {
        if (item['@type'] === 'Product' || item['@type'] === 'Offer') {
          const addr  = item.name || item.description || '';
          const price = parseFloat(item.offers?.price || item.price || 0);
          const cat   = item.category || item['@type'] || '';
          if (addr && price > 0) {
            results.push({
              platform: 'bid4assets', state,
              county:       '',
              address:      addr,
              sale_price:   price,
              min_bid:      0,
              auction_type: detectAuctionType(cat, addr) || 'tax_deed',
              auction_date: today,
            });
          }
        }
      }
    } catch (_) {}
  }
  if (results.length > 0) return results;

  // __NEXT_DATA__ embedded JSON
  const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
  if (nextDataMatch) {
    try {
      const str = JSON.stringify(JSON.parse(nextDataMatch[1]));

      // Pattern: address + currentBid + county + optional saleType
      const regex = /"address"\s*:\s*"([^"]+)".{0,600}?"currentBid"\s*:\s*(\d+(?:\.\d+)?).{0,300}?"county"\s*:\s*"([^"]+)".{0,300}?"(?:saleType|auctionType|listingType|eventType)"\s*:\s*"([^"]*)"/g;
      let m;
      while ((m = regex.exec(str)) !== null) {
        const salePrice = parseFloat(m[2]);
        if (salePrice > 0) {
          results.push({
            platform: 'bid4assets', state,
            county:       m[3],
            address:      m[1],
            sale_price:   salePrice,
            min_bid:      0,
            auction_type: detectAuctionType(m[4], m[1]) || 'tax_deed',
            auction_date: today,
          });
        }
      }
      if (results.length > 0) return results;

      // Fallback without type field
      const r2 = /"address"\s*:\s*"([^"]+)".{0,400}?"currentBid"\s*:\s*(\d+(?:\.\d+)?).{0,200}?"county"\s*:\s*"([^"]+)"/g;
      while ((m = r2.exec(str)) !== null) {
        const salePrice = parseFloat(m[2]);
        if (salePrice > 0) {
          const chunk  = str.slice(Math.max(0, r2.lastIndex - 500), r2.lastIndex);
          const tMatch = chunk.match(/"(?:type|category|saleType)"\s*:\s*"([^"]+)"/);
          results.push({
            platform: 'bid4assets', state,
            county:       m[3],
            address:      m[1],
            sale_price:   salePrice,
            min_bid:      0,
            auction_type: detectAuctionType(tMatch?.[1], m[1]) || 'tax_deed',
            auction_date: today,
          });
        }
      }
    } catch (_) {}
  }

  // HTML card fallback
  const cardRegex = /class="[^"]*auction[^"]*"[^>]*data-type="([^"]*)"[^>]*>[^<]*<[^>]+>([^<]{10,100})<[^>]*>[^<]*(?:winning bid|sold)[^<]*\$\s*([\d,]+)/gi;
  let m;
  while ((m = cardRegex.exec(html)) !== null) {
    const salePrice = parseFloat(m[3].replace(/,/g, ''));
    if (salePrice > 0) {
      results.push({
        platform: 'bid4assets', state,
        county:       '',
        address:      m[2].trim(),
        sale_price:   salePrice,
        min_bid:      0,
        auction_type: detectAuctionType(m[1], m[2]) || 'tax_deed',
        auction_date: today,
      });
    }
  }

  return results;
}

async function runBid4Assets(win, config, stopFlag) {
  const allFound = [];
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('auction:platform-update', { platform: 'bid4assets', ...data });
  };

  for (const state of B4A_STATES) {
    if (stopFlag.stopped) break;
    const url = `https://www.bid4assets.com/real-estate-auction-listing/${state.toLowerCase()}/`;
    send({ log: `Bid4Assets: scanning ${state}...` });

    try {
      const html  = await fetchPage(url, { timeout: 25000, waitMs: 3000 });
      const found = parseBid4AssetsHtml(html, state);
      allFound.push(...found);
      const deeds = found.filter((r) => r.auction_type === 'tax_deed').length;
      const fores = found.filter((r) => r.auction_type === 'foreclosure').length;
      send({
        counties_scanned: B4A_STATES.indexOf(state) + 1,
        found: allFound.length,
        ...(found.length > 0 && { state_update: { state, tax_deed: deeds, foreclosure: fores } }),
        log: found.length > 0
          ? `Bid4Assets ${state}: ${found.length} auctions (${deeds} tax deed, ${fores} foreclosure)`
          : `Bid4Assets ${state}: none`,
      });
    } catch (err) {
      send({ log: `Bid4Assets ${state} error: ${err.message}` });
    }

    if (!stopFlag.stopped) await sleep(1500);
  }

  return allFound;
}

module.exports = { runBid4Assets };
