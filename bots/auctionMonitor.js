'use strict';

// Auction Monitor — orchestrates all 4 platform scrapers.
// Results are written to the raw_auctions Supabase table for the Master Bot (Bot 1) to process.

const { runGovEase }       = require('./sources/govease');
const { runBid4Assets }    = require('./sources/bid4assets');
const { runRealForeclose } = require('./sources/realforeclose');
const { runAuctionCom }    = require('./sources/auctioncom');
const { runHubzu }         = require('./sources/hubzu');
const { runXome }          = require('./sources/xome');
const { runAltisource }    = require('./sources/altisource');
const { runWilliams }      = require('./sources/williams');
const { runTenX }          = require('./sources/tenx');
const { SupabaseClient }   = require('./utils');

const PLATFORM_RUNNERS = {
  govease:       runGovEase,
  bid4assets:    runBid4Assets,
  realforeclose: runRealForeclose,
  auctioncom:    runAuctionCom,
  hubzu:         runHubzu,
  xome:          runXome,
  altisource:    runAltisource,
  williams:      runWilliams,
  tenx:          runTenX,
};

const PLATFORM_NAMES = {
  govease:       'GovEase',
  bid4assets:    'Bid4Assets',
  realforeclose: 'RealForeclose',
  auctioncom:    'Auction.com',
  hubzu:         'Hubzu',
  xome:          'Xome',
  altisource:    'Altisource Auction',
  williams:      'Williams & Williams',
  tenx:          'Ten-X',
};

// Run a single platform scraper
async function runPlatform(platformId, win, config, stopFlag) {
  const runner = PLATFORM_RUNNERS[platformId];
  if (!runner) throw new Error(`Unknown platform: ${platformId}`);
  const send = (data) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('auction:platform-update', { platform: platformId, ...data });
    }
  };

  send({ status: 'running', found: 0, counties_scanned: 0, log: `Starting ${PLATFORM_NAMES[platformId]}...` });

  try {
    const results = await runner(win, config, stopFlag);
    send({ status: stopFlag.stopped ? 'idle' : 'complete', found: results.length, log: `${PLATFORM_NAMES[platformId]} done — ${results.length} auctions found` });
    return results;
  } catch (err) {
    send({ status: 'error', log: `${PLATFORM_NAMES[platformId]} error: ${err.message}` });
    return [];
  }
}

// Write scraped auctions to Supabase raw_auctions table
// Upserts on (platform, address, auction_date) to deduplicate across platforms/runs.
async function saveToSupabase(db, records) {
  if (!records.length) return 0;
  try {
    const rows = records.map((r) => ({
      platform:     r.platform,
      state:        r.state || '',
      county:       r.county || '',
      address:      r.address,
      sale_price:   r.sale_price,
      min_bid:      r.min_bid || 0,
      auction_type: r.auction_type || 'tax_deed',
      auction_date: r.auction_date || new Date().toISOString().slice(0, 10),
      processed:    false,
    }));
    await db.upsert('raw_auctions', rows, 'platform,address,auction_date');
    return rows.length;
  } catch (_) {
    return 0;
  }
}

// Run all platforms concurrently
async function runAuctionMonitor(win, config, stopFlag) {
  const { supabaseUrl, supabaseKey } = config;
  const db = supabaseUrl && supabaseKey ? new SupabaseClient(supabaseUrl, supabaseKey) : null;

  const allResults = [];

  const promises = Object.keys(PLATFORM_RUNNERS).map((id) =>
    runPlatform(id, win, config, stopFlag).then((found) => {
      allResults.push(...found);
      return found;
    })
  );

  await Promise.allSettled(promises);

  // Persist to Supabase
  let saved = 0;
  if (db && allResults.length > 0) {
    saved = await saveToSupabase(db, allResults);
  }

  if (win && !win.isDestroyed()) {
    win.webContents.send('auction:done', { total: allResults.length, saved });
  }

  return allResults;
}

// Run a specific platform only
async function runSinglePlatform(platformId, win, config, stopFlag) {
  const { supabaseUrl, supabaseKey } = config;
  const db = supabaseUrl && supabaseKey ? new SupabaseClient(supabaseUrl, supabaseKey) : null;

  const results = await runPlatform(platformId, win, config, stopFlag);

  let saved = 0;
  if (db && results.length > 0) {
    saved = await saveToSupabase(db, results);
  }

  if (win && !win.isDestroyed()) {
    win.webContents.send('auction:platform-done', { platform: platformId, total: results.length, saved });
  }

  return results;
}

module.exports = { runAuctionMonitor, runSinglePlatform };
