'use strict';

// Bot 2 — Skip Tracer
// Finds the prior property owner for each address downloaded by Bot 1.
// Flow: surplus_funds row has address + amount but owner_name = null.
// This bot searches each address to find who owned the property before foreclosure,
// then fills in owner_name, contact_email, and phone.

const { SupabaseClient, makeReporter, sleep } = require('./utils');

async function runBot2(win, config, stopFlag) {
  const { supabaseUrl, supabaseKey, hunterApiKey } = config;
  const db = new SupabaseClient(supabaseUrl, supabaseKey);
  const R  = makeReporter(win, 2);

  R.log('Fetching addresses that need owner lookup...');

  let records;
  try {
    records = await db.select(
      'surplus_funds',
      'select=id,address,county,state,amount&owner_name=is.null&address=not.is.null&order=amount.desc&limit=500'
    );
  } catch (err) {
    R.error(`Could not fetch records: ${err.message}`);
    return;
  }

  if (!Array.isArray(records) || records.length === 0) {
    R.log('No addresses need lookup. Run Bot 1 first to download courthouse lists.');
    R.complete(0);
    return;
  }

  R.log(`${records.length} addresses to look up (working highest amount first).`);
  R.progress(0, records.length, 'running');

  let processed = 0;
  let found     = 0;

  for (const rec of records) {
    if (stopFlag.stopped) { R.log('Stopped by user.'); return; }

    R.log(`Looking up: ${rec.address} (${rec.county || ''}, ${rec.state || ''}) — $${parseFloat(rec.amount||0).toLocaleString()}...`);

    let ownerName = null;
    let email     = null;
    let phone     = null;

    // Strategy 1: Search address + county + state to find prior owner name
    const searchResult = await searchAddressOwner(rec.address, rec.county, rec.state, R);
    if (searchResult.name)  ownerName = searchResult.name;
    if (searchResult.phone) phone     = searchResult.phone;

    // Strategy 2: If we have a name and Hunter key, try to find their email
    if (ownerName && hunterApiKey) {
      const hunterResult = await tryHunterByName(ownerName, hunterApiKey, R);
      if (hunterResult.email) email = hunterResult.email;
    }

    // Strategy 3: Also check search results for any email
    if (!email && searchResult.email) email = searchResult.email;

    if (ownerName) {
      try {
        await db.update('surplus_funds', {
          owner_name:    ownerName,
          contact_email: email  || null,
          phone:         phone  || null,
        }, `id=eq.${rec.id}`);
        R.log(`Found — ${ownerName}${email ? ` | ${email}` : ''}${phone ? ` | ${phone}` : ''}`);
        found++;
      } catch (err) {
        R.log(`Save error for ${rec.address}: ${err.message}`);
      }
    } else {
      R.log(`No owner found for ${rec.address}`);
    }

    processed++;
    R.progress(processed, records.length - processed, 'running');
    await sleep(1000); // be respectful to public record sites
  }

  R.log(`Skip trace complete. Found owners for ${found} of ${processed} addresses.`);
  R.complete(processed);
}

// Search by property address to find prior owner name
async function searchAddressOwner(address, county, state, R) {
  if (!address) return {};
  try {
    const query   = encodeURIComponent(`"${address}" "${county || ''} county" ${state || ''} property owner tax record prior owner`);
    const res     = await fetch(`https://html.duckduckgo.com/html/?q=${query}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    });
    const html    = await res.text();
    const text    = html.replace(/<[^>]+>/g, ' ');

    // Extract a person name (First Last pattern, Title Case)
    const nameRx  = /\b([A-Z][a-z]{1,20})\s+([A-Z][a-z]{1,20})(?:\s+([A-Z][a-z]{1,20}))?\b/g;
    const skip    = new Set(['County','State','Street','Avenue','Boulevard','Drive','Road',
      'Court','Circle','Property','Public','Records','Tax','Deed','Sale','Surplus','Funds',
      'Clerk','Court','United','States','America','Search','Results','Click','Here','More']);
    const names   = [];
    let m;
    while ((m = nameRx.exec(text)) !== null) {
      const full = m[0];
      if (!skip.has(m[1]) && !skip.has(m[2]) && full.length > 5 && full.length < 50) {
        names.push(full);
      }
    }

    const emailMatch = text.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
    const phoneMatch = text.match(/(\(?\d{3}\)?[\s\-.]?\d{3}[\s\-.]?\d{4})/);

    return {
      name:  names.length > 0 ? names[0] : null,
      email: emailMatch ? emailMatch[0] : null,
      phone: phoneMatch ? phoneMatch[0] : null,
    };
  } catch (err) {
    R.log(`Address search error: ${err.message}`);
    return {};
  }
}

// Hunter.io: find email if we know the person's name
async function tryHunterByName(name, apiKey, R) {
  try {
    const parts     = name.trim().split(' ');
    const firstName = parts[0] || '';
    const lastName  = parts[parts.length - 1] || '';
    const url = `https://api.hunter.io/v2/email-finder?first_name=${encodeURIComponent(firstName)}&last_name=${encodeURIComponent(lastName)}&api_key=${apiKey}`;
    const res  = await fetch(url);
    const data = await res.json();
    if (data?.data?.email) return { email: data.data.email };
  } catch (err) {
    R.log(`Hunter.io error: ${err.message}`);
  }
  return {};
}

module.exports = { runBot2 };
