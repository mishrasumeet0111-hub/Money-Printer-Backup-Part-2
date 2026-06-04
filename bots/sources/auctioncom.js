'use strict';

// Auction.com — https://www.auction.com/
// Hosts both mortgage foreclosure and tax deed auctions nationwide.
// Scans sold listings for both types per state.

const { fetchPage, sleep, detectAuctionType } = require('../utils');

const TARGET_STATES = [
  'FL','TX','GA','CA','NV','AZ','TN','NC','SC','OH','MI','IN','MO','KS',
  'AR','MS','AL','LA','OK','CO','UT','NM','ID','MT','WY','ND','SD','NE','IA','MN','WI',
];

function parseAuctionComHtml(html, state) {
  const results = [];
  const today   = new Date().toISOString().slice(0, 10);

  // __NEXT_DATA__ JSON
  const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
  if (nextDataMatch) {
    try {
      const str = JSON.stringify(JSON.parse(nextDataMatch[1]));

      // Pattern 1: streetAddress + winningBidAmount + openingBid + saleType
      const r1 = /"streetAddress"\s*:\s*"([^"]+)".{0,600}?"winningBidAmount"\s*:\s*(\d+(?:\.\d+)?).{0,600}?"openingBid"\s*:\s*(\d+(?:\.\d+)?).{0,400}?"(?:saleType|auctionType|listingType|eventType)"\s*:\s*"([^"]*)"/g;
      let m;
      while ((m = r1.exec(str)) !== null) {
        const salePrice = parseFloat(m[2]);
        const minBid    = parseFloat(m[3]);
        if (salePrice > 0) {
          results.push({
            platform: 'auctioncom', state, county: '',
            address:      m[1],
            sale_price:   salePrice,
            min_bid:      minBid,
            auction_type: detectAuctionType(m[4], m[1]) || 'foreclosure',
            auction_date: today,
          });
        }
      }
      if (results.length > 0) return results;

      // Pattern 2: streetAddress + winningBidAmount (no type field in same window)
      const r2 = /"streetAddress"\s*:\s*"([^"]+)".{0,600}?"winningBidAmount"\s*:\s*(\d+(?:\.\d+)?).{0,600}?"openingBid"\s*:\s*(\d+(?:\.\d+)?)/g;
      while ((m = r2.exec(str)) !== null) {
        const salePrice = parseFloat(m[2]);
        const minBid    = parseFloat(m[3]);
        if (salePrice > 0) {
          const chunk  = str.slice(Math.max(0, r2.lastIndex - 800), r2.lastIndex);
          const tMatch = chunk.match(/"(?:saleType|auctionType|listingType|eventType|type)"\s*:\s*"([^"]+)"/);
          results.push({
            platform: 'auctioncom', state, county: '',
            address:      m[1],
            sale_price:   salePrice,
            min_bid:      minBid,
            auction_type: detectAuctionType(tMatch?.[1], m[1]) || 'foreclosure',
            auction_date: today,
          });
        }
      }
      if (results.length > 0) return results;

      // Pattern 3: address + soldPrice + minBid
      const r3 = /"address"\s*:\s*"([^"]+)".{0,500}?"soldPrice"\s*:\s*(\d+(?:\.\d+)?).{0,300}?"minBid"\s*:\s*(\d+(?:\.\d+)?)/g;
      while ((m = r3.exec(str)) !== null) {
        const salePrice = parseFloat(m[2]);
        const minBid    = parseFloat(m[3]);
        if (salePrice > 0) {
          const chunk  = str.slice(Math.max(0, r3.lastIndex - 600), r3.lastIndex);
          const tMatch = chunk.match(/"(?:saleType|type|category)"\s*:\s*"([^"]+)"/);
          results.push({
            platform: 'auctioncom', state, county: '',
            address:      m[1],
            sale_price:   salePrice,
            min_bid:      minBid,
            auction_type: detectAuctionType(tMatch?.[1], m[1]) || 'foreclosure',
            auction_date: today,
          });
        }
      }
    } catch (_) {}
  }

  // JSON-LD fallback
  const ldBlocks = html.match(/<script type="application\/ld\+json">([^<]+)<\/script>/g) || [];
  for (const block of ldBlocks) {
    try {
      const inner = block.replace(/<script[^>]*>/, '').replace(/<\/script>/, '');
      const items = Array.isArray(JSON.parse(inner)) ? JSON.parse(inner) : [JSON.parse(inner)];
      for (const item of items) {
        const list = item['@type'] === 'ItemList' ? (item.itemListElement || []) : [item];
        for (const listing of list) {
          const addr  = listing.name || listing.item?.name || '';
          const price = parseFloat(listing.offers?.price || listing.item?.offers?.price || 0);
          const cat   = listing.category || listing.item?.category || '';
          if (addr && price > 0 && /\d+\s+\w/.test(addr)) {
            results.push({
              platform: 'auctioncom', state, county: '',
              address:      addr,
              sale_price:   price,
              min_bid:      0,
              auction_type: detectAuctionType(cat, addr) || 'foreclosure',
              auction_date: today,
            });
          }
        }
      }
    } catch (_) {}
  }

  return results;
}

async function runAuctionCom(win, config, stopFlag) {
  const allFound = [];
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('auction:platform-update', { platform: 'auctioncom', ...data });
  };

  for (let i = 0; i < TARGET_STATES.length; i++) {
    if (stopFlag.stopped) break;
    const state = TARGET_STATES[i];

    // Scan both foreclosure and tax deed sold listings
    const urls = [
      { url: `https://www.auction.com/real-estate/?sort=sold&state=${state}&propertyType=SFR,MFR,CND,LND&status=sold&saleType=FORECLOSURE`, hint: 'foreclosure' },
      { url: `https://www.auction.com/real-estate/?sort=sold&state=${state}&propertyType=SFR,MFR,CND,LND&status=sold&saleType=TAX_DEED`,   hint: 'tax_deed' },
    ];

    let stateTotal = 0;

    for (const { url, hint } of urls) {
      if (stopFlag.stopped) break;
      send({ log: `Auction.com: ${state} ${hint.replace('_', ' ')}...` });
      try {
        const html  = await fetchPage(url, { timeout: 25000, waitMs: 4000 });
        const found = parseAuctionComHtml(html, state);
        // Override any unknown types with the page hint
        found.forEach((r) => { if (!r.auction_type) r.auction_type = hint; });
        allFound.push(...found);
        stateTotal += found.length;
      } catch (err) {
        send({ log: `Auction.com ${state} ${hint} error: ${err.message}` });
      }
      if (!stopFlag.stopped) await sleep(2000);
    }

    const deeds = allFound.slice(-stateTotal).filter((r) => r.auction_type === 'tax_deed').length;
    const fores = allFound.slice(-stateTotal).filter((r) => r.auction_type === 'foreclosure').length;
    send({
      counties_scanned: i + 1,
      found: allFound.length,
      ...(stateTotal > 0 && { state_update: { state, tax_deed: deeds, foreclosure: fores } }),
      log: stateTotal > 0
        ? `Auction.com ${state}: ${stateTotal} auctions (${deeds} tax deed, ${fores} foreclosure)`
        : `Auction.com ${state}: none`,
    });
  }

  return allFound;
}

module.exports = { runAuctionCom };
