'use strict';

// RealForeclose — Florida auctions (foreclosure + tax deed)
// Each county has its own subdomain: {county-slug}.realforeclose.com
// Scans BOTH the foreclosure page and the tax deed/certificate page per county.

const { fetchPage, sleep, detectAuctionType } = require('../utils');

const FL_COUNTIES = [
  { name: 'Alachua',      slug: 'alachua' },
  { name: 'Baker',        slug: 'baker' },
  { name: 'Bay',          slug: 'bay' },
  { name: 'Bradford',     slug: 'bradford' },
  { name: 'Brevard',      slug: 'brevard' },
  { name: 'Broward',      slug: 'broward' },
  { name: 'Calhoun',      slug: 'calhoun' },
  { name: 'Charlotte',    slug: 'charlotte' },
  { name: 'Citrus',       slug: 'citrus' },
  { name: 'Clay',         slug: 'clay' },
  { name: 'Collier',      slug: 'collier' },
  { name: 'Columbia',     slug: 'columbia' },
  { name: 'DeSoto',       slug: 'desoto' },
  { name: 'Dixie',        slug: 'dixie' },
  { name: 'Duval',        slug: 'duval' },
  { name: 'Escambia',     slug: 'escambia' },
  { name: 'Flagler',      slug: 'flagler' },
  { name: 'Franklin',     slug: 'franklin' },
  { name: 'Gadsden',      slug: 'gadsden' },
  { name: 'Gilchrist',    slug: 'gilchrist' },
  { name: 'Glades',       slug: 'glades' },
  { name: 'Gulf',         slug: 'gulf' },
  { name: 'Hamilton',     slug: 'hamilton' },
  { name: 'Hardee',       slug: 'hardee' },
  { name: 'Hendry',       slug: 'hendry' },
  { name: 'Hernando',     slug: 'hernando' },
  { name: 'Highlands',    slug: 'highlands' },
  { name: 'Hillsborough', slug: 'hillsborough' },
  { name: 'Holmes',       slug: 'holmes' },
  { name: 'Indian River', slug: 'indian-river' },
  { name: 'Jackson',      slug: 'jackson' },
  { name: 'Jefferson',    slug: 'jefferson' },
  { name: 'Lafayette',    slug: 'lafayette' },
  { name: 'Lake',         slug: 'lake' },
  { name: 'Lee',          slug: 'lee' },
  { name: 'Leon',         slug: 'leon' },
  { name: 'Levy',         slug: 'levy' },
  { name: 'Liberty',      slug: 'liberty' },
  { name: 'Madison',      slug: 'madison' },
  { name: 'Manatee',      slug: 'manatee' },
  { name: 'Marion',       slug: 'marion' },
  { name: 'Martin',       slug: 'martin' },
  { name: 'Miami-Dade',   slug: 'miami-dade' },
  { name: 'Monroe',       slug: 'monroe' },
  { name: 'Nassau',       slug: 'nassau' },
  { name: 'Okaloosa',     slug: 'okaloosa' },
  { name: 'Okeechobee',   slug: 'okeechobee' },
  { name: 'Orange',       slug: 'orange' },
  { name: 'Osceola',      slug: 'osceola' },
  { name: 'Palm Beach',   slug: 'palm-beach' },
  { name: 'Pasco',        slug: 'pasco' },
  { name: 'Pinellas',     slug: 'pinellas' },
  { name: 'Polk',         slug: 'polk' },
  { name: 'Putnam',       slug: 'putnam' },
  { name: 'Santa Rosa',   slug: 'santa-rosa' },
  { name: 'Sarasota',     slug: 'sarasota' },
  { name: 'Seminole',     slug: 'seminole' },
  { name: 'St. Johns',    slug: 'st-johns' },
  { name: 'St. Lucie',    slug: 'st-lucie' },
  { name: 'Sumter',       slug: 'sumter' },
  { name: 'Suwannee',     slug: 'suwannee' },
  { name: 'Taylor',       slug: 'taylor' },
  { name: 'Union',        slug: 'union' },
  { name: 'Volusia',      slug: 'volusia' },
  { name: 'Wakulla',      slug: 'wakulla' },
  { name: 'Walton',       slug: 'walton' },
  { name: 'Washington',   slug: 'washington' },
];

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

// pageType hint: 'foreclosure' | 'tax_deed' — used as fallback when page data is ambiguous
function parseRealForecloseHtml(html, county, pageTypeHint) {
  const results = [];
  const today   = todayStr();

  // Embedded JS data array
  const scriptMatch = html.match(/var\s+auctionData\s*=\s*(\[[\s\S]+?\]);/);
  if (scriptMatch) {
    try {
      const items = JSON.parse(scriptMatch[1]);
      for (const item of items) {
        if (item.address && item.highBid > (item.openingBid || 0)) {
          results.push({
            platform: 'realforeclose', state: 'FL', county,
            address:      item.address,
            sale_price:   parseFloat(item.highBid)    || 0,
            min_bid:      parseFloat(item.openingBid) || 0,
            auction_type: detectAuctionType(item.type || item.category, item.address) || pageTypeHint,
            auction_date: item.auctionDate || today,
          });
        }
      }
      if (results.length > 0) return results;
    } catch (_) {}
  }

  // HTML table parsing
  // Columns: Case#, Property Address, Plaintiff, Final Judgment Amount, High Bidder, High Bid
  // Detect "Tax Deed" header to override hint
  const isTaxDeedPage = /tax\s*deed/i.test(html.slice(0, 3000));

  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const row   = rowMatch[1];
    const cells = [];
    const cellRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let cellMatch;
    while ((cellMatch = cellRegex.exec(row)) !== null) {
      cells.push(cellMatch[1].replace(/<[^>]+>/g, '').trim());
    }

    if (cells.length >= 4) {
      const addrCell    = cells.find((c) => /\d+\s+\w+\s+(st|ave|blvd|dr|rd|ln|way|ct|pl|ter)/i.test(c));
      const dollarCells = cells.filter((c) => /^\$?[\d,]+(\.\d{2})?$/.test(c.replace(/\s/g, '')));

      if (addrCell && dollarCells.length >= 2) {
        const amounts   = dollarCells.map((c) => parseFloat(c.replace(/[$,]/g, ''))).sort((a, b) => a - b);
        const minBid    = amounts[0];
        const salePrice = amounts[amounts.length - 1];

        if (salePrice > minBid && salePrice > 1000) {
          const rowText = cells.join(' ');
          results.push({
            platform: 'realforeclose', state: 'FL', county,
            address:      addrCell,
            sale_price:   salePrice,
            min_bid:      minBid,
            auction_type: detectAuctionType(rowText, addrCell) || (isTaxDeedPage ? 'tax_deed' : pageTypeHint),
            auction_date: today,
          });
        }
      }
    }
  }

  return results;
}

async function runRealForeclose(win, config, stopFlag) {
  const allFound = [];
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('auction:platform-update', { platform: 'realforeclose', ...data });
  };

  const today = todayStr();

  for (let i = 0; i < FL_COUNTIES.length; i++) {
    if (stopFlag.stopped) break;
    const { name, slug } = FL_COUNTIES[i];

    // Scan foreclosure page
    const foreUrl = `https://${slug}.realforeclose.com/index.cfm?zaction=AUCTION&Zmethod=PREVIEW&AUCTIONDATE=${today}`;
    // Scan tax deed / tax certificate page
    const taxUrl  = `https://${slug}.realforeclose.com/index.cfm?zaction=AUCTION&Zmethod=PREVIEW&AUCTIONDATE=${today}&cat=TCertificate`;

    send({ log: `RealForeclose: ${name} County — foreclosure...` });

    let foreFound = [];
    let taxFound  = [];

    try {
      const html = await fetchPage(foreUrl, { timeout: 20000, waitMs: 2000 });
      foreFound  = parseRealForecloseHtml(html, name, 'foreclosure');
    } catch (err) {
      send({ log: `RealForeclose ${name} foreclosure error: ${err.message}` });
    }

    if (!stopFlag.stopped) {
      send({ log: `RealForeclose: ${name} County — tax deed...` });
      try {
        const html = await fetchPage(taxUrl, { timeout: 20000, waitMs: 2000 });
        taxFound   = parseRealForecloseHtml(html, name, 'tax_deed');
      } catch (err) {
        send({ log: `RealForeclose ${name} tax deed error: ${err.message}` });
      }
    }

    const found = [...foreFound, ...taxFound];
    allFound.push(...found);

    if (found.length > 0) {
      send({
        counties_scanned: i + 1,
        found: allFound.length,
        state_update: { state: 'FL', tax_deed: taxFound.length, foreclosure: foreFound.length },
        log: `RealForeclose ${name}: ${foreFound.length} foreclosures, ${taxFound.length} tax deeds`,
      });
    } else {
      send({ counties_scanned: i + 1, found: allFound.length });
    }

    if (!stopFlag.stopped) await sleep(800);
  }

  return allFound;
}

module.exports = { runRealForeclose };
