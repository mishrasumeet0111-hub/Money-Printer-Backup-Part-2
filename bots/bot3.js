'use strict';

// Bot 3 — Sorter
// Reads all surplus_funds records that have an owner name, sorts them
// highest amount to lowest, and assigns priority_rank so Bot 4 knows
// the exact send order. Also logs a summary of what's ready to email.

const { SupabaseClient, makeReporter, sleep } = require('./utils');

async function runBot3(win, config, stopFlag) {
  const { supabaseUrl, supabaseKey } = config;
  const db = new SupabaseClient(supabaseUrl, supabaseKey);
  const R  = makeReporter(win, 3);

  R.log('Fetching records with owner names...');
  R.progress(0, 0, 'running');

  let records;
  try {
    records = await db.select(
      'surplus_funds',
      'select=id,owner_name,address,amount,contact_email,county,state&owner_name=not.is.null&order=amount.desc'
    );
  } catch (err) {
    R.error(`Failed to fetch records: ${err.message}`);
    return;
  }

  if (!Array.isArray(records) || records.length === 0) {
    R.log('No records with owner names yet. Run Bot 2 (Skip Tracer) first.');
    R.complete(0);
    return;
  }

  const withContact    = records.filter((r) => r.contact_email);
  const withoutContact = records.filter((r) => !r.contact_email);

  R.log(`${records.length} records sorted highest to lowest.`);
  R.log(`${withContact.length} have contact email — ready for Bot 4.`);
  R.log(`${withoutContact.length} missing contact — Bot 2 needed.`);
  R.progress(0, records.length, 'running');

  let processed = 0;
  for (const rec of records) {
    if (stopFlag.stopped) { R.log('Stopped by user.'); return; }

    const rank = processed + 1;
    const fmt  = '$' + parseFloat(rec.amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2 });
    R.log(`#${rank} — ${rec.owner_name} — ${fmt} — ${rec.county}, ${rec.state}${rec.contact_email ? ' ✓' : ' (no email)'}`);

    try {
      await db.update('surplus_funds', { priority_rank: rank }, `id=eq.${rec.id}`);
    } catch (_) {}

    processed++;
    R.progress(processed, records.length - processed, 'running');
    await sleep(30); // fast — just DB writes
  }

  R.log(`Sort complete. ${withContact.length} records ready for Bot 4 to send.`);
  R.complete(processed);
}

module.exports = { runBot3 };
