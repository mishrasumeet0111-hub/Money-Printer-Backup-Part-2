'use strict';

// Bot 8 — Lead Scanner (REO + Listing Disappearance Monitor)
// Monitors 25 websites every 6 hours (or on-demand).
// Detects:
//   1. Listings that DISAPPEARED  → property sold at foreclosure, likely generated surplus
//   2. Listings that CHANGED to "sold" status → same trigger
// Both types get pushed to raw_auctions for Bot 1 → Bot 3 → Bot 4/6/7 pipeline.
//
// ── Supabase SQL (run once in SQL editor) ─────────────────────────────────
//   CREATE TABLE IF NOT EXISTS listing_snapshots (
//     id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
//     source TEXT NOT NULL,
//     listing_id TEXT NOT NULL,
//     address TEXT NOT NULL,
//     city TEXT DEFAULT '',
//     state TEXT DEFAULT '',
//     zip TEXT DEFAULT '',
//     price NUMERIC DEFAULT 0,
//     listing_url TEXT DEFAULT '',
//     listing_status TEXT DEFAULT 'active',
//     first_seen_at TIMESTAMPTZ DEFAULT NOW(),
//     last_seen_at  TIMESTAMPTZ DEFAULT NOW(),
//     disappeared_at TIMESTAMPTZ,
//     pushed_to_surplus BOOLEAN DEFAULT false,
//     UNIQUE(source, listing_id)
//   );
// ──────────────────────────────────────────────────────────────────────────

const { SupabaseClient, fetchPage, sleep } = require('./utils');

const {
  fetchZillow, fetchRealtor, fetchRedfin, fetchHomes, fetchTrulia, fetchMovoto, fetchPoint2,
  fetchRealtyTrac, fetchBankForeclosuresSale, fetchForeclosureListings, fetchPropertyShark,
  fetchWellsFargoREO, fetchChaseREO, fetchMrCooperREO, fetchCarrington, fetchUSBankREO, fetchCitiREO,
  fetchHudsonMarshall, fetchTranzon, fetchREDC, fetchAlexCooper,
} = require('./bot8_sources');

// Original 5 REO platform fetchers (kept inline for backwards compat)
const TARGET_STATES = [
  'AL','AZ','AR','CA','CO','FL','GA','IA','ID','IN',
  'KS','LA','MI','MN','MO','MS','MT','NC','ND','NE',
  'NM','NV','OH','OK','SC','SD','TN','TX','UT','WI','WY',
];

// ─── Platform registry (all 25 platforms) ─────────────────────────────────

const LEAD_PLATFORMS = {
  // ── Major Real Estate Portals ──
  zillow:     { name: 'Zillow',              group: 'portals',      fetch: fetchZillow },
  realtor:    { name: 'Realtor.com',         group: 'portals',      fetch: fetchRealtor },
  redfin:     { name: 'Redfin',             group: 'portals',      fetch: fetchRedfin },
  homes:      { name: 'Homes.com',           group: 'portals',      fetch: fetchHomes },
  trulia:     { name: 'Trulia',             group: 'portals',      fetch: fetchTrulia },
  movoto:     { name: 'Movoto',             group: 'portals',      fetch: fetchMovoto },
  point2:     { name: 'Point2Homes',         group: 'portals',      fetch: fetchPoint2 },

  // ── Foreclosure Specialists ──
  hudstore:           { name: 'HUDHomeStore',          group: 'specialists', fetch: fetchHUDStore },
  homepath:           { name: 'HomePath (Fannie Mae)', group: 'specialists', fetch: fetchHomePath },
  homesteps:          { name: 'HomeSteps (Freddie Mac)',group: 'specialists', fetch: fetchHomeSteps },
  hudforeclosed:      { name: 'HUDforeclosed.com',     group: 'specialists', fetch: fetchHUDForeclosed },
  foreclosuredotcom:  { name: 'Foreclosure.com',       group: 'specialists', fetch: fetchForeclosureDotCom },
  realtytrac:         { name: 'RealtyTrac',             group: 'specialists', fetch: fetchRealtyTrac },
  bankforeclosuressale: { name: 'BankForeclosuresSale', group: 'specialists', fetch: fetchBankForeclosuresSale },
  foreclosurelistings:{ name: 'ForeclosureListings',   group: 'specialists', fetch: fetchForeclosureListings },
  propertyshark:      { name: 'PropertyShark',          group: 'specialists', fetch: fetchPropertyShark },

  // ── Bank / Servicer REO ──
  wellsfargo: { name: 'Wells Fargo REO', group: 'banks', fetch: fetchWellsFargoREO },
  chase:      { name: 'Chase REO',       group: 'banks', fetch: fetchChaseREO },
  mrcooper:   { name: 'Mr. Cooper REO',  group: 'banks', fetch: fetchMrCooperREO },
  carrington: { name: 'Carrington REO',  group: 'banks', fetch: fetchCarrington },
  usbank:     { name: 'US Bank REO',     group: 'banks', fetch: fetchUSBankREO },
  citi:       { name: 'CitiMortgage REO',group: 'banks', fetch: fetchCitiREO },

  // ── Auction Houses ──
  hudsonmarshall: { name: 'Hudson & Marshall', group: 'auctions', fetch: fetchHudsonMarshall },
  tranzon:        { name: 'Tranzon Auctions',  group: 'auctions', fetch: fetchTranzon },
  redc:           { name: 'REDC / Nat\'l Asset',group: 'auctions', fetch: fetchREDC },
  alexcooper:     { name: 'Alex Cooper',       group: 'auctions', fetch: fetchAlexCooper },
};

// ─── Original 5 fetchers (HUDStore, HomePath, HomeSteps, HUDForeclosed, Foreclosure.com) ──

async function fetchHUDStore(state) {
  const results = [];
  const url = `https://www.hudhomestore.gov/Listing/PropertySearchResult.aspx?sState=${state}&sStatus=A&iPageNumber=1&iPropCount=100`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 4000 });
    const nd = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
    if (nd) {
      const str = JSON.stringify(JSON.parse(nd[1]));
      const r = /"(?:streetAddress|propAddr)"\s*:\s*"([^"]+)".{0,300}?"(?:listPrice|askingPrice)"\s*:\s*(\d+(?:\.\d+)?).{0,200}?"(?:caseNumber|caseNum|listingId)"\s*:\s*"([^"]+)"/g;
      let m;
      while ((m = r.exec(str)) !== null) {
        results.push({ source:'hudstore', listing_id:m[3], address:m[1], city:'', state, zip:'', price:parseFloat(m[2]), listing_status:'active', listing_url:url });
      }
    }
    if (results.length === 0) {
      const arrM = html.match(/"(?:properties|listings)"\s*:\s*(\[[\s\S]{10,80000}?\])/);
      if (arrM) {
        const items = JSON.parse(arrM[1]);
        for (const l of items) {
          const addr = l.streetAddress || l.propAddr || l.address || '';
          const id   = l.caseNumber || l.listingId || addr;
          if (addr && id) results.push({ source:'hudstore', listing_id:String(id), address:addr, city:l.city||'', state, zip:l.zip||'', price:parseFloat(l.listPrice||0), listing_status:'active', listing_url:url });
        }
      }
    }
  } catch (_) {}
  return results;
}

async function fetchHomePath(state) {
  const results = [];
  try {
    const res = await fetch(`https://www.homepath.com/api/v3/listing/search?states=${state}&pageSize=100&pageIndex=0`, {
      headers: { 'Accept':'application/json','User-Agent':'Mozilla/5.0','Referer':'https://www.homepath.com/' },
    });
    if (res.ok) {
      const data  = await res.json();
      const items = data.listings || data.properties || data.results || [];
      for (const l of items) {
        const addr = l.streetAddress || l.address || '';
        const id   = l.propertyId || l.mlsNumber || l.listingId || addr;
        if (addr && id) results.push({ source:'homepath', listing_id:String(id), address:addr, city:l.city||'', state, zip:l.zip||l.postalCode||'', price:parseFloat(l.listPrice||0), listing_status:'active', listing_url:`https://www.homepath.com/property/${id}` });
      }
    }
  } catch (_) {}
  if (results.length === 0) {
    try {
      const html = await fetchPage(`https://www.homepath.com/buy?state=${state}`, { timeout:25000, waitMs:4000 });
      const nd = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
      if (nd) {
        const str = JSON.stringify(JSON.parse(nd[1]));
        const r = /"(?:streetAddress|address)"\s*:\s*"([^"]+)".{0,400}?"(?:listPrice|price)"\s*:\s*(\d+(?:\.\d+)?).{0,300}?"(?:propertyId|mlsNumber|listingId)"\s*:\s*"?(\w+)"?/g;
        let m;
        while ((m = r.exec(str)) !== null) results.push({ source:'homepath', listing_id:m[3], address:m[1], city:'', state, zip:'', price:parseFloat(m[2]), listing_status:'active', listing_url:`https://www.homepath.com/property/${m[3]}` });
      }
    } catch (_) {}
  }
  return results;
}

async function fetchHomeSteps(state) {
  const results = [];
  try {
    const html = await fetchPage(`https://www.homesteps.com/search?state=${state}&pageSize=100`, { timeout:25000, waitMs:4000 });
    const nd = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
    if (nd) {
      const str = JSON.stringify(JSON.parse(nd[1]));
      const r = /"(?:streetAddress|address|propertyAddress)"\s*:\s*"([^"]+)".{0,500}?"(?:listPrice|price)"\s*:\s*(\d+(?:\.\d+)?).{0,300}?"(?:propertyId|listingId|mlsId)"\s*:\s*"?(\w+)"?/g;
      let m;
      while ((m = r.exec(str)) !== null) results.push({ source:'homesteps', listing_id:m[3], address:m[1], city:'', state, zip:'', price:parseFloat(m[2]), listing_status:'active', listing_url:`https://www.homesteps.com/property/${m[3]}` });
    }
  } catch (_) {}
  return results;
}

async function fetchHUDForeclosed(state) {
  const results = [];
  try {
    const html = await fetchPage(`https://www.hudforeclosed.com/foreclosures/state/${state.toLowerCase()}/?page=1`, { timeout:25000, waitMs:4000 });
    const nd = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
    if (nd) {
      const str = JSON.stringify(JSON.parse(nd[1]));
      const r = /"(?:address|streetAddress)"\s*:\s*"([^"]+)".{0,400}?"(?:price|listPrice)"\s*:\s*(\d+(?:\.\d+)?).{0,300}?"(?:id|listingId|propertyId)"\s*:\s*"?(\w+)"?/g;
      let m;
      while ((m = r.exec(str)) !== null) results.push({ source:'hudforeclosed', listing_id:m[3], address:m[1], city:'', state, zip:'', price:parseFloat(m[2]), listing_status:'active', listing_url:`https://www.hudforeclosed.com/property/${m[3]}` });
    }
  } catch (_) {}
  return results;
}

async function fetchForeclosureDotCom(state) {
  const results = [];
  try {
    const html = await fetchPage(`https://www.foreclosure.com/listing/search.html?state=${state}&status=F,B&page=1`, { timeout:28000, waitMs:4500 });
    const nd = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
    if (nd) {
      const str = JSON.stringify(JSON.parse(nd[1]));
      const r = /"(?:address|streetAddress|propAddr)"\s*:\s*"([^"]+)".{0,500}?"(?:price|listPrice|openingBid)"\s*:\s*(\d+(?:\.\d+)?).{0,300}?"(?:id|propId|listingId|caseNumber)"\s*:\s*"?([^",}{]+)"?/g;
      let m;
      while ((m = r.exec(str)) !== null) results.push({ source:'foreclosuredotcom', listing_id:m[3].trim(), address:m[1], city:'', state, zip:'', price:parseFloat(m[2]), listing_status:'active', listing_url:'' });
    }
  } catch (_) {}
  return results;
}

// ─── Supabase snapshot diff operations ─────────────────────────────────────

async function upsertSnapshots(db, listings) {
  if (!listings.length) return;
  const rows = listings.map((l) => ({
    source:         l.source,
    listing_id:     l.listing_id,
    address:        l.address,
    city:           l.city || '',
    state:          l.state || '',
    zip:            l.zip || '',
    price:          l.price || 0,
    listing_url:    l.listing_url || '',
    listing_status: l.listing_status || 'active',
    last_seen_at:   new Date().toISOString(),
  }));
  await db.upsert('listing_snapshots', rows, 'source,listing_id');
}

// Find (a) disappeared listings and (b) listings whose status changed to "sold/pending"
async function findLeads(db, source, cutoffHours = 28) {
  const cutoff = new Date(Date.now() - cutoffHours * 60 * 60 * 1000).toISOString();
  try {
    // Disappeared: last_seen_at is old
    const disappeared = await db.select(
      'listing_snapshots',
      `select=id,address,city,state,zip,price,source&source=eq.${source}&last_seen_at=lt.${cutoff}&disappeared_at=is.null`
    );
    // Status-changed to sold/pending (still visible but marked sold)
    const statusChanged = await db.select(
      'listing_snapshots',
      `select=id,address,city,state,zip,price,source&source=eq.${source}&listing_status=in.(sold,pending)&pushed_to_surplus=eq.false&disappeared_at=is.null`
    );
    return [...(disappeared || []), ...(statusChanged || [])];
  } catch (_) { return []; }
}

async function markDisappeared(db, id) {
  await db.update('listing_snapshots', { disappeared_at: new Date().toISOString(), pushed_to_surplus: true }, `id=eq.${id}`);
}

async function markPushed(db, id) {
  await db.update('listing_snapshots', { pushed_to_surplus: true }, `id=eq.${id}`);
}

async function pushToRawAuctions(db, listing) {
  try {
    await db.upsert('raw_auctions', [{
      platform:     listing.source,
      state:        listing.state,
      county:       listing.city,
      address:      listing.address,
      sale_price:   listing.price || 0,
      min_bid:      0,
      auction_type: 'foreclosure',
      auction_date: new Date().toISOString().slice(0, 10),
      processed:    false,
    }], 'platform,address,auction_date');
  } catch (_) {}
}

// ─── Runner ─────────────────────────────────────────────────────────────────

function send(win, platformId, data) {
  if (win && !win.isDestroyed()) win.webContents.send('leads:update', { platformId, ...data });
}

async function runLeadsPlatform(platformId, win, config, stopFlag) {
  const { supabaseUrl, supabaseKey } = config;
  const platform = LEAD_PLATFORMS[platformId];
  if (!platform) return;

  const db = supabaseUrl && supabaseKey ? new SupabaseClient(supabaseUrl, supabaseKey) : null;

  send(win, platformId, { status: 'running', checked: 0, newLeads: 0, log: `${platform.name}: starting...` });

  let totalChecked = 0;
  let totalNew     = 0;
  const newLeads   = [];

  for (const state of TARGET_STATES) {
    if (stopFlag.stopped) break;

    try {
      const listings = await platform.fetch(state, stopFlag);
      totalChecked  += listings.length;
      if (db && listings.length > 0) await upsertSnapshots(db, listings);
      send(win, platformId, {
        checked: totalChecked,
        log: listings.length > 0
          ? `${platform.name} ${state}: ${listings.length} listings tracked`
          : `${platform.name} ${state}: 0`,
      });
    } catch (err) {
      send(win, platformId, { log: `${platform.name} ${state} error: ${err.message}` });
    }

    if (!stopFlag.stopped) await sleep(1800);
  }

  // Diff: find disappeared or status-changed listings
  if (db && !stopFlag.stopped) {
    send(win, platformId, { log: `${platform.name}: checking for removed/sold listings...` });
    try {
      const leads = await findLeads(db, platformId);
      for (const listing of leads) {
        if (stopFlag.stopped) break;
        await pushToRawAuctions(db, listing);
        // Mark as processed
        if (listing.disappeared_at === undefined) await markDisappeared(db, listing.id);
        else await markPushed(db, listing.id);

        totalNew++;
        newLeads.push({ address: listing.address, state: listing.state, source: platformId, detectedAt: new Date().toISOString() });
        send(win, platformId, {
          newLeads: totalNew,
          log: `${platform.name}: LEAD -> ${listing.address}, ${listing.state}`,
        });
      }
    } catch (err) {
      send(win, platformId, { log: `${platform.name} diff error: ${err.message}` });
    }
  }

  const lastScanned = new Date().toISOString();
  send(win, platformId, {
    status: 'complete', checked: totalChecked, newLeads: totalNew, lastScanned,
    log: `${platform.name}: done — ${totalChecked} tracked, ${totalNew} leads pushed to Bot 1`,
  });

  if (win && !win.isDestroyed() && newLeads.length > 0) {
    win.webContents.send('leads:new-leads', { platformId, leads: newLeads });
  }

  return { totalChecked, totalNew, newLeads };
}

async function runLeadsScanner(win, config, stopFlag) {
  const results = { totalChecked: 0, totalNew: 0, allLeads: [] };

  // Run platforms in parallel batches of 5 to avoid overloading the machine
  const ids    = Object.keys(LEAD_PLATFORMS);
  const BATCH  = 5;

  for (let i = 0; i < ids.length; i += BATCH) {
    if (stopFlag.stopped) break;
    const batch = ids.slice(i, i + BATCH);
    const settled = await Promise.allSettled(
      batch.map((id) => runLeadsPlatform(id, win, config, stopFlag))
    );
    for (const r of settled) {
      if (r.status === 'fulfilled' && r.value) {
        results.totalChecked += r.value.totalChecked;
        results.totalNew     += r.value.totalNew;
        results.allLeads.push(...r.value.newLeads);
      }
    }
    // Small gap between batches
    if (!stopFlag.stopped && i + BATCH < ids.length) await sleep(3000);
  }

  if (win && !win.isDestroyed()) {
    win.webContents.send('leads:done', { totalChecked: results.totalChecked, totalNew: results.totalNew });
  }

  return results;
}

module.exports = { runLeadsScanner, runLeadsPlatform, LEAD_PLATFORMS };
