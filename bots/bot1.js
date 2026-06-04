'use strict';

// Bot 1 — Master Bot
// Reads raw_auctions, fetches Zillow mortgage estimate, calculates surplus + potential profit,
// filters by minimum threshold, and writes qualifying cases to surplus_funds for the Skip Tracer.

const { SupabaseClient, fetchPage, sleep, makeReporter } = require('./utils');

// State fee caps (mirrors src/data/stateCaps.js for main process use)
const STATE_CAPS = {
  FL: 15, GA: 15, TX: 30, CO: 20, OH: 35, WA: 5,
};
const DEFAULT_CAP_PCT = 30;

function getFeePct(stateCode) {
  return STATE_CAPS[stateCode] ?? DEFAULT_CAP_PCT;
}

// Remaining mortgage balance after m payments
function calcRemainingBalance(P, annualRate, termYears, monthsElapsed) {
  const r = annualRate / 12;
  const n = termYears * 12;
  const m = Math.min(Math.max(0, monthsElapsed), n);
  if (r === 0) return Math.max(0, P - (P / n) * m);
  const M = P * r * Math.pow(1 + r, n) / (Math.pow(1 + r, n) - 1);
  return Math.max(0, P * Math.pow(1 + r, m) - M * (Math.pow(1 + r, m) - 1) / r);
}

function extractZillowData(html) {
  try {
    const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
    if (!match) return null;
    const str = JSON.stringify(JSON.parse(match[1]));
    const z = str.match(/"zestimate"\s*:\s*(\d+)/);
    const p = str.match(/"lastSoldPrice"\s*:\s*(\d+)/);
    const d = str.match(/"lastSoldDate"\s*:\s*"([^"]+)"/);
    return {
      zestimate:     z ? parseInt(z[1]) : null,
      lastSoldPrice: p ? parseInt(p[1]) : null,
      lastSoldDate:  d ? d[1]           : null,
    };
  } catch (_) { return null; }
}

async function getZillowEstimate(address, city, state, stopFlag) {
  if (stopFlag.stopped) return null;
  const slug = `${address} ${city} ${state}`.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9-]/g, '');
  try {
    const html = await fetchPage(`https://www.zillow.com/homes/${slug}_rb/`, { timeout: 18000, waitMs: 3000 });
    return extractZillowData(html);
  } catch (_) { return null; }
}

function estimateSurplus(rec, zillow) {
  const { sale_price, min_bid, auction_type } = rec;

  if (auction_type === 'tax_deed' && min_bid > 0) {
    return Math.max(0, sale_price - min_bid);
  }

  if (zillow) {
    const { lastSoldPrice, lastSoldDate, zestimate } = zillow;
    if (lastSoldPrice && lastSoldDate) {
      const months = Math.max(0, (Date.now() - new Date(lastSoldDate).getTime()) / (1000 * 60 * 60 * 24 * 30.44));
      const debt   = calcRemainingBalance(lastSoldPrice * 0.80, 0.065, 30, months);
      return Math.max(0, sale_price - debt);
    }
    if (zestimate) return Math.max(0, sale_price - zestimate * 0.60);
  }

  if (min_bid > 0) return Math.max(0, sale_price - min_bid);
  return 0;
}

async function runBot1(win, config, stopFlag) {
  const { supabaseUrl, supabaseKey, minProfit = 500 } = config;
  const R = makeReporter(win, 1);

  if (!supabaseUrl || !supabaseKey) {
    R.error('Supabase not configured. Enter URL + key in Settings.');
    return;
  }

  const db = new SupabaseClient(supabaseUrl, supabaseKey);

  R.log('Master Bot starting — querying raw_auctions...');
  R.progress(0, 0, 'running');

  let records;
  try {
    records = await db.select(
      'raw_auctions',
      'select=id,platform,state,county,address,sale_price,min_bid,auction_type,auction_date&processed=eq.false&order=sale_price.desc&limit=500'
    );
  } catch (err) {
    R.error(`DB read failed: ${err.message}`);
    return;
  }

  const valid = (records || []).filter((r) => r.address && r.sale_price > 0);
  if (valid.length === 0) {
    R.log('No unprocessed auction records. Run Auction Monitor scrapers first.');
    R.progress(0, 0, 'complete');
    return;
  }

  R.log(`${valid.length} auctions to evaluate. Min profit threshold: $${Number(minProfit).toLocaleString()}`);

  let processed = 0;
  let qualified = 0;

  for (const rec of valid) {
    if (stopFlag.stopped) break;

    R.progress(processed, valid.length - processed, 'running');

    let zillow = null;
    if (rec.auction_type !== 'tax_deed' || !rec.min_bid) {
      zillow = await getZillowEstimate(rec.address, rec.county, rec.state, stopFlag);
      if (stopFlag.stopped) break;
      await sleep(1500);
    }

    const surplusEst = estimateSurplus(rec, zillow);
    const feePct     = getFeePct(rec.state);
    const profitEst  = surplusEst * (feePct / 100);

    R.log(`${rec.address} — surplus ~$${Math.round(surplusEst).toLocaleString()}, profit ~$${Math.round(profitEst).toLocaleString()} (${feePct}%)`);

    if (profitEst >= minProfit) {
      qualified++;
      try {
        await db.insert('surplus_funds', {
          address:       rec.address,
          state:         rec.state,
          county:        rec.county,
          amount:        Math.round(surplusEst),
          owner_name:    null,
          phone:         null,
          contact_email: null,
          status:        'pending',
          batch_id:      `auction_${rec.platform}_${rec.auction_date}`,
        });
      } catch (_) {}

      if (win && !win.isDestroyed()) {
        win.webContents.send('bot:update', {
          botNum: 1, status: 'running', processed: qualified,
          log: `[Bot 1] QUALIFIED: ${rec.address}, ${rec.state} — $${Math.round(profitEst).toLocaleString()} potential @ ${feePct}%`,
        });
      }
    }

    try { await db.update('raw_auctions', { processed: true }, `id=eq.${rec.id}`); } catch (_) {}

    processed++;
  }

  R.complete(processed);
  R.log(`Done — ${qualified}/${processed} qualified (≥$${Number(minProfit).toLocaleString()} profit). Queued for Skip Tracer.`);
}

module.exports = { runBot1 };
