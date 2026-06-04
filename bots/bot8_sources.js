'use strict';

// Lead Scanner — extended platform scrapers
// Each function returns: [{ source, listing_id, address, city, state, zip, price, listing_status, listing_url }]
// listing_status: 'active' | 'sold' | 'pending' | 'removed'
// Sold/pending listings that were previously 'active' are also triggers for surplus fund leads.

const { fetchPage, sleep } = require('./utils');

// ─── State slug maps ────────────────────────────────────────────────────────

const SLUG_LOWER = {
  AL:'alabama',AZ:'arizona',AR:'arkansas',CA:'california',CO:'colorado',
  FL:'florida',GA:'georgia',IA:'iowa',ID:'idaho',IN:'indiana',
  KS:'kansas',LA:'louisiana',MI:'michigan',MN:'minnesota',MO:'missouri',
  MS:'mississippi',MT:'montana',NC:'north-carolina',ND:'north-dakota',NE:'nebraska',
  NM:'new-mexico',NV:'nevada',OH:'ohio',OK:'oklahoma',SC:'south-carolina',
  SD:'south-dakota',TN:'tennessee',TX:'texas',UT:'utah',WI:'wisconsin',WY:'wyoming',
};

const SLUG_TITLE = {
  AL:'Alabama',AZ:'Arizona',AR:'Arkansas',CA:'California',CO:'Colorado',
  FL:'Florida',GA:'Georgia',IA:'Iowa',ID:'Idaho',IN:'Indiana',
  KS:'Kansas',LA:'Louisiana',MI:'Michigan',MN:'Minnesota',MO:'Missouri',
  MS:'Mississippi',MT:'Montana',NC:'North_Carolina',ND:'North_Dakota',NE:'Nebraska',
  NM:'New_Mexico',NV:'Nevada',OH:'Ohio',OK:'Oklahoma',SC:'South_Carolina',
  SD:'South_Dakota',TN:'Tennessee',TX:'Texas',UT:'Utah',WI:'Wisconsin',WY:'Wyoming',
};

// ─── Generic JSON extraction helper ────────────────────────────────────────

function extractListings(html, source, state, opts = {}) {
  const results = [];
  const today   = new Date().toISOString().slice(0, 10);
  const {
    idKey    = 'zpid|propertyId|listing_id|mlsId|id|propId',
    addrKey  = 'address|streetAddress|fullAddress|propertyAddress|street',
    priceKey = 'price|listPrice|currentPrice|askingPrice|openingBid',
    statusKey= 'statusType|status|listingStatus|listingStatusDisplay',
    cityKey  = 'city|cityName',
    zipKey   = 'zip|postalCode|zipCode',
    urlKey   = 'url|listingUrl|detailUrl|hdpUrl',
  } = opts;

  const idRx     = new RegExp(`"(?:${idKey})"\\s*:\\s*"?([\\w\\-]+)"?`);
  const addrRx   = new RegExp(`"(?:${addrKey})"\\s*:\\s*"([^"]{8,120})"`);
  const priceRx  = new RegExp(`"(?:${priceKey})"\\s*:\\s*(\\d+(?:\\.\\d+)?)`);
  const statusRx = new RegExp(`"(?:${statusKey})"\\s*:\\s*"([^"]{1,40})"`);
  const cityRx   = new RegExp(`"(?:${cityKey})"\\s*:\\s*"([^"]{1,60})"`);
  const zipRx    = new RegExp(`"(?:${zipKey})"\\s*:\\s*"([\\d\\-]{5,10})"`);
  const urlRx    = new RegExp(`"(?:${urlKey})"\\s*:\\s*"([^"]{5,300})"`);

  // Try all JSON blobs we can find
  const blobs = [];
  const nd = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
  if (nd) blobs.push(nd[1]);
  const rxs = [
    /window\.__INITIAL_DATA__\s*=\s*(\{[\s\S]{20,200000}?\});?\s*<\/script>/,
    /window\.__PRELOADED_STATE__\s*=\s*(\{[\s\S]{20,200000}?\});?\s*<\/script>/,
    /window\.__data\s*=\s*(\{[\s\S]{20,200000}?\});?\s*<\/script>/,
    /window\.__APP_STATE__\s*=\s*(\{[\s\S]{20,200000}?\});?\s*<\/script>/,
    /window\.__REDUX_STATE__\s*=\s*(\{[\s\S]{20,200000}?\});?\s*<\/script>/,
    /window\.INITIAL_STATE\s*=\s*(\{[\s\S]{20,200000}?\});?\s*<\/script>/,
  ];
  for (const rx of rxs) {
    const m = html.match(rx);
    if (m) blobs.push(m[1]);
  }

  for (const blob of blobs) {
    try {
      const str = JSON.stringify(JSON.parse(blob));
      // Sliding window: find address matches then grab surrounding context
      const addrGlobal = new RegExp(`"(?:${addrKey})"\\s*:\\s*"([^"]{8,120})"`, 'g');
      let m;
      while ((m = addrGlobal.exec(str)) !== null && results.length < 200) {
        const addr = m[1];
        if (!addr.match(/\d+\s+[A-Za-z]/)) continue; // must look like an address
        const window = str.slice(Math.max(0, m.index - 600), Math.min(str.length, m.index + 600));
        const idM    = window.match(idRx);
        const priceM = window.match(priceRx);
        const statM  = window.match(statusRx);
        const cityM  = window.match(cityRx);
        const zipM   = window.match(zipRx);
        const urlM   = window.match(urlRx);
        const listing_status = statM
          ? (statM[1].toLowerCase().includes('sold') || statM[1].toLowerCase().includes('clos') ? 'sold'
           : statM[1].toLowerCase().includes('pend') ? 'pending' : 'active')
          : 'active';
        results.push({
          source,
          listing_id:     idM?.[1] || addr.replace(/[^a-zA-Z0-9]/g, '').slice(0, 32),
          address:        addr,
          city:           cityM?.[1] || '',
          state,
          zip:            zipM?.[1] || '',
          price:          priceM ? parseFloat(priceM[1]) : 0,
          listing_status,
          listing_url:    urlM?.[1] || '',
        });
      }
      if (results.length > 0) break;
    } catch (_) {}
  }

  // Array-of-objects fallback
  if (results.length === 0) {
    const arrPats = [
      /"(?:listings|properties|homes|results|searchResults|listResults)"\s*:\s*(\[[\s\S]{20,200000}?\])/,
    ];
    for (const pat of arrPats) {
      const am = html.match(pat);
      if (!am) continue;
      try {
        const items = JSON.parse(am[1]);
        for (const l of items) {
          const addr = l.address || l.streetAddress || l.fullAddress || l.propertyAddress || '';
          if (!addr.match(/\d+\s+[A-Za-z]/)) continue;
          const rawStatus = l.statusType || l.status || l.listingStatus || 'active';
          const listing_status = typeof rawStatus === 'string'
            ? (rawStatus.toLowerCase().includes('sold') ? 'sold'
             : rawStatus.toLowerCase().includes('pend') ? 'pending' : 'active')
            : 'active';
          const id = String(l.zpid || l.propertyId || l.listing_id || l.mlsId || l.id || addr).slice(0, 64);
          results.push({
            source, listing_id: id, address: addr,
            city:  l.city || l.cityName || '',
            state, zip: l.zip || l.postalCode || '',
            price: parseFloat(l.price || l.listPrice || l.currentPrice || 0),
            listing_status,
            listing_url: l.url || l.hdpUrl || l.detailUrl || '',
          });
        }
        if (results.length > 0) break;
      } catch (_) {}
    }
  }

  return results;
}

// ─── Major Real Estate Portals ──────────────────────────────────────────────

async function fetchZillow(state, stopFlag) {
  const slug = SLUG_LOWER[state] || state.toLowerCase();
  const url  = `https://www.zillow.com/homes/foreclosures/${slug}_rb/`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    const res  = extractListings(html, 'zillow', state, {
      idKey:    'zpid',
      addrKey:  'address|streetAddress|hdpUrl',
      priceKey: 'price|unformattedPrice',
      statusKey:'statusType|homeStatus|statusText',
    });
    // Also scan for Zillow's custom data wrapper
    if (res.length === 0) {
      const catMatch = html.match(/"cat1"\s*:\s*\{[\s\S]{0,100}?"searchResults"\s*:\s*\{[\s\S]{0,200}?"listResults"\s*:\s*(\[[\s\S]{10,200000}?\])/);
      if (catMatch) {
        try {
          const items = JSON.parse(catMatch[1]);
          for (const l of items) {
            const addr = l.address || l.streetAddress || '';
            if (!addr) continue;
            const st = l.statusType || l.homeStatus || 'active';
            res.push({
              source: 'zillow', listing_id: String(l.zpid || addr), address: addr,
              city: l.hdpData?.homeInfo?.city || '', state, zip: l.hdpData?.homeInfo?.zipcode || '',
              price: parseFloat(l.price || l.unformattedPrice || 0),
              listing_status: st.toLowerCase().includes('sold') ? 'sold' : 'active',
              listing_url: `https://www.zillow.com${l.detailUrl || ''}`,
            });
          }
        } catch (_) {}
      }
    }
    return res;
  } catch (_) { return []; }
}

async function fetchRealtor(state, stopFlag) {
  const slug = SLUG_TITLE[state] || state;
  const url  = `https://www.realtor.com/realestateandhomes-search/${slug}_State/type-foreclosure/`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    const res  = extractListings(html, 'realtor', state, {
      idKey:    'property_id|listing_id|id',
      addrKey:  'line|address|streetAddress',
      priceKey: 'list_price|price',
      statusKey:'status|listing_status',
      cityKey:  'city|address.city',
    });
    return res;
  } catch (_) { return []; }
}

async function fetchRedfin(state, stopFlag) {
  const url = `https://www.redfin.com/homes-for-sale/${state.toLowerCase()}/filter/property-type=foreclosed-homes`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    const res  = extractListings(html, 'redfin', state, {
      idKey:    'mlsId|listingId|id',
      addrKey:  'streetLineDisplay|address|streetAddress',
      priceKey: 'price|listingPrice|displayedPrice',
      statusKey:'listingStatusDisplay|status',
    });
    return res;
  } catch (_) { return []; }
}

async function fetchHomes(state, stopFlag) {
  const slug = SLUG_LOWER[state] || state.toLowerCase();
  const url  = `https://www.homes.com/foreclosures/${slug}/`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4500 });
    return extractListings(html, 'homes', state);
  } catch (_) { return []; }
}

async function fetchTrulia(state, stopFlag) {
  const slug = SLUG_LOWER[state] || state.toLowerCase();
  // Trulia: bank_owned and foreclosure filter
  const url  = `https://www.trulia.com/${slug}/bank_owned/`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    return extractListings(html, 'trulia', state, {
      idKey:    'zpid|id|listingId',
      addrKey:  'address|streetAddress|formattedAddress',
      priceKey: 'price|listPrice',
      statusKey:'statusType|status',
    });
  } catch (_) { return []; }
}

async function fetchMovoto(state, stopFlag) {
  const slug = SLUG_LOWER[state] || state.toLowerCase();
  const url  = `https://www.movoto.com/${slug}/foreclosures/`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4000 });
    return extractListings(html, 'movoto', state, {
      idKey:    'propertyId|id|listingId',
      addrKey:  'address|streetAddress|fullAddress',
      priceKey: 'price|listPrice|currentPrice',
      statusKey:'status|listingStatus|saleType',
    });
  } catch (_) { return []; }
}

async function fetchPoint2(state, stopFlag) {
  const slug = SLUG_LOWER[state] || state.toLowerCase();
  const url  = `https://www.point2homes.com/US/Homes-for-Sale/${slug.replace(/-/g, '_').toUpperCase()}.html?Foreclosure=true`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4000 });
    return extractListings(html, 'point2', state);
  } catch (_) { return []; }
}

// ─── Foreclosure Specialists ────────────────────────────────────────────────

async function fetchRealtyTrac(state, stopFlag) {
  const slug = SLUG_LOWER[state] || state.toLowerCase();
  const url  = `https://www.realtytrac.com/mapsearch/?mapState=${state}&foreclosureTypes=F,B,A`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    return extractListings(html, 'realtytrac', state, {
      idKey:    'attomId|propertyId|id',
      addrKey:  'address|siteAddr|streetAddress',
      priceKey: 'assessedValue|estimatedValue|price',
      statusKey:'foreClosureStatus|status',
    });
  } catch (_) { return []; }
}

async function fetchBankForeclosuresSale(state, stopFlag) {
  const slug = SLUG_LOWER[state] || state.toLowerCase();
  const url  = `https://www.bankforeclosuressale.com/${slug}/`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4000 });
    return extractListings(html, 'bankforeclosuressale', state);
  } catch (_) { return []; }
}

async function fetchForeclosureListings(state, stopFlag) {
  const slug = SLUG_LOWER[state] || state.toLowerCase();
  const url  = `https://www.foreclosurelistings.com/${slug}/`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4000 });
    return extractListings(html, 'foreclosurelistings', state);
  } catch (_) { return []; }
}

async function fetchPropertyShark(state, stopFlag) {
  const url = `https://www.propertyshark.com/mason/residential/foreclosures/${state}/`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    return extractListings(html, 'propertyshark', state, {
      idKey:    'propertyId|id|psPropertyId',
      addrKey:  'address|streetAddress|fullAddress',
      priceKey: 'foreclosureAmount|openingBid|assessedValue|listPrice',
      statusKey:'foreclosureStatus|status',
    });
  } catch (_) { return []; }
}

// ─── Bank & Servicer REO Portals ────────────────────────────────────────────

async function fetchWellsFargoREO(state, stopFlag) {
  const url = `https://reo.wellsfargo.com/search?state=${state}&pageSize=100`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    const res  = extractListings(html, 'wellsfargo', state, {
      idKey:    'caseNumber|propertyId|reoId|id',
      addrKey:  'propertyAddress|streetAddress|address',
      priceKey: 'listPrice|askingPrice|price',
      statusKey:'propertyStatus|status',
    });
    // WF REO also stores data in JSON endpoint
    if (res.length === 0) {
      try {
        const apiRes = await fetch(`https://reo.wellsfargo.com/api/v1/properties?state=${state}&size=100`, {
          headers: { 'Accept': 'application/json', 'Referer': 'https://reo.wellsfargo.com/' },
        });
        if (apiRes.ok) {
          const data  = await apiRes.json();
          const items = data.properties || data.listings || data.results || [];
          for (const l of items) {
            const addr = l.propertyAddress || l.streetAddress || l.address || '';
            if (!addr) continue;
            res.push({
              source: 'wellsfargo', listing_id: String(l.caseNumber || l.propertyId || l.reoId || addr),
              address: addr, city: l.city || '', state, zip: l.zip || '',
              price: parseFloat(l.listPrice || l.askingPrice || 0),
              listing_status: 'active',
              listing_url: l.url || '',
            });
          }
        }
      } catch (_) {}
    }
    return res;
  } catch (_) { return []; }
}

async function fetchChaseREO(state, stopFlag) {
  const url = `https://www.chase.com/personal/mortgage/reo?state=${state}`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    return extractListings(html, 'chase', state, {
      idKey:    'propertyId|caseId|assetId|id',
      addrKey:  'propertyAddress|streetAddress|address',
      priceKey: 'listPrice|askingPrice|price',
      statusKey:'status|propertyStatus',
    });
  } catch (_) { return []; }
}

async function fetchMrCooperREO(state, stopFlag) {
  const url = `https://www.mrcooper.com/servicing/reo/search?state=${state}`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    return extractListings(html, 'mrcooper', state, {
      idKey:    'loanNumber|propertyId|reoId|id',
      addrKey:  'propertyAddress|streetAddress|address',
      priceKey: 'listPrice|price|askingPrice',
      statusKey:'reoStatus|status',
    });
  } catch (_) { return []; }
}

async function fetchCarrington(state, stopFlag) {
  const url = `https://carringtonpropertyservices.com/reo-properties/search/?state=${state}&per_page=100`;
  try {
    const html = await fetchPage(url, { timeout: 30000, waitMs: 5000 });
    const res  = extractListings(html, 'carrington', state, {
      idKey:    'propertyId|reoId|id',
      addrKey:  'address|streetAddress|propertyAddress',
      priceKey: 'price|listPrice|askingPrice',
      statusKey:'status|reoStatus',
    });
    return res;
  } catch (_) { return []; }
}

async function fetchUSBankREO(state, stopFlag) {
  const url = `https://www.usbank.com/home-loans/mortgage/reo-properties.html?state=${state}`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4500 });
    return extractListings(html, 'usbank', state);
  } catch (_) { return []; }
}

async function fetchCitiREO(state, stopFlag) {
  const url = `https://www.citimortgage.com/Mortgage/reo-properties?state=${state}`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4500 });
    return extractListings(html, 'citi', state);
  } catch (_) { return []; }
}

// ─── Additional Auction Houses ───────────────────────────────────────────────

async function fetchHudsonMarshall(state, stopFlag) {
  const url = `https://www.hudsonandmarshall.com/real-estate/?state=${state}&type=foreclosure`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4000 });
    return extractListings(html, 'hudsonmarshall', state, {
      idKey:    'auctionId|propertyId|id',
      addrKey:  'address|propertyAddress|streetAddress',
      priceKey: 'startingBid|openingBid|listPrice|reservePrice',
      statusKey:'status|auctionStatus',
    });
  } catch (_) { return []; }
}

async function fetchTranzon(state, stopFlag) {
  const url = `https://www.tranzon.com/real-estate/?state=${state}`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4000 });
    return extractListings(html, 'tranzon', state, {
      idKey:    'auctionId|propertyId|id',
      addrKey:  'address|propertyAddress|streetAddress',
      priceKey: 'openingBid|startingBid|estimatedValue',
      statusKey:'status|auctionStatus',
    });
  } catch (_) { return []; }
}

async function fetchREDC(state, stopFlag) {
  // REDC / National Real Estate Asset / Cushman & Wakefield REO
  const url = `https://www.auction.com/redc/?state=${state}&status=open`;
  try {
    const html = await fetchPage(url, { timeout: 28000, waitMs: 4500 });
    return extractListings(html, 'redc', state, {
      idKey:    'assetId|propertyId|id',
      addrKey:  'address|propertyAddress|streetAddress',
      priceKey: 'openingBid|startingBid|listPrice',
      statusKey:'assetStatus|status',
    });
  } catch (_) { return []; }
}

async function fetchAlexCooper(state, stopFlag) {
  const url = `https://www.alexcooper.com/real-estate/?state=${state}`;
  try {
    const html = await fetchPage(url, { timeout: 25000, waitMs: 4000 });
    return extractListings(html, 'alexcooper', state);
  } catch (_) { return []; }
}

module.exports = {
  // Major portals
  fetchZillow,
  fetchRealtor,
  fetchRedfin,
  fetchHomes,
  fetchTrulia,
  fetchMovoto,
  fetchPoint2,
  // Foreclosure specialists
  fetchRealtyTrac,
  fetchBankForeclosuresSale,
  fetchForeclosureListings,
  fetchPropertyShark,
  // Bank/servicer REO
  fetchWellsFargoREO,
  fetchChaseREO,
  fetchMrCooperREO,
  fetchCarrington,
  fetchUSBankREO,
  fetchCitiREO,
  // Auction houses
  fetchHudsonMarshall,
  fetchTranzon,
  fetchREDC,
  fetchAlexCooper,
};
