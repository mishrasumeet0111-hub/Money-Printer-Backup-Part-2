'use strict';

// Bot 4 — Email Sender
// Reads priority-ranked surplus_funds records that have a contact_email.
// Sends a personalized email via Resend for each.
// Marks delivered (green) or undelivered (red) in county_bot_status + undelivered_emails.

const { SupabaseClient, makeReporter, sleep } = require('./utils');

async function runBot4(win, config, stopFlag) {
  const { supabaseUrl, supabaseKey, resendApiKey, fromAddress, emailSubject, emailBody } = config;

  if (!resendApiKey || !fromAddress) {
    const R = makeReporter(win, 4);
    R.error('Resend API key and From Address must be set in Settings before running Bot 4.');
    return;
  }

  const db = new SupabaseClient(supabaseUrl, supabaseKey);
  const R  = makeReporter(win, 4);

  R.log('Fetching priority list with contact emails...');

  let records;
  try {
    records = await db.select(
      'surplus_funds',
      'select=id,owner_name,address,amount,contact_email,phone,county,state&contact_email=not.is.null&email_status=eq.pending&owner_name=not.is.null&order=amount.desc'
    );
  } catch (err) {
    R.error(`Could not fetch records: ${err.message}`);
    return;
  }

  if (!Array.isArray(records) || records.length === 0) {
    R.log('No records ready to email. Run Bots 1–3 first to populate and trace contacts.');
    R.complete(0);
    return;
  }

  R.log(`${records.length} emails to send. Starting...`);
  R.progress(0, records.length, 'running');

  let sent       = 0;
  let failed     = 0;
  const countyMap = {}; // track per-county stats

  for (const rec of records) {
    if (stopFlag.stopped) { R.log('Stopped by user.'); return; }

    const subject = fillTemplate(emailSubject, rec);
    const text    = fillTemplate(emailBody,    rec);

    R.log(`Sending to ${rec.owner_name} <${rec.contact_email}>...`);

    let success = false;
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resendApiKey}`,
          'Content-Type':  'application/json',
        },
        body: JSON.stringify({ from: fromAddress, to: [rec.contact_email], subject, text }),
      });
      const data = await res.json();
      success = res.ok && data.id;
      if (success) {
        R.log(`Delivered to ${rec.owner_name} [${rec.contact_email}]`);
      } else {
        R.log(`Failed ${rec.owner_name}: ${data.message || 'unknown error'}`);
      }
    } catch (err) {
      R.log(`Send error for ${rec.owner_name}: ${err.message}`);
    }

    // Update email_status
    try {
      await db.update('surplus_funds', {
        email_status: success ? 'delivered' : 'undeliverable',
        status: success ? 'contacted' : 'researching',
      }, `id=eq.${rec.id}`);
    } catch (_) {}

    // Track county stats
    const countyKey = `${rec.state}_${rec.county}`;
    if (!countyMap[countyKey]) countyMap[countyKey] = { county: rec.county, state: rec.state, sent: 0, failed: 0 };
    if (success) { countyMap[countyKey].sent++; sent++; }
    else          { countyMap[countyKey].failed++; failed++; }

    // Save undelivered record if failed
    if (!success) {
      try {
        await db.insert('undelivered_emails', {
          name:     rec.owner_name,
          amount:   rec.amount,
          phone:    rec.phone || null,
          county:   rec.county,
          state:    rec.state,
          run_date: new Date().toISOString(),
        });
      } catch (_) {}
    }

    R.progress(sent + failed, records.length - (sent + failed), 'running');
    await sleep(300); // Resend rate limit: stay under 10 req/s
  }

  // Write county_bot_status for each county processed
  for (const [key, stats] of Object.entries(countyMap)) {
    try {
      await db.upsert('county_bot_status', {
        state_code:   stats.state,
        county_name:  stats.county,
        completed:    true,
        emails_sent:  stats.sent,
        failed_count: stats.failed,
      });
      // Notify renderer to color this county green
      if (win && !win.isDestroyed()) {
        win.webContents.send('bot:county-complete', { stateCode: stats.state, countyName: stats.county });
      }
    } catch (_) {}
  }

  R.log(`Done. ${sent} delivered, ${failed} undelivered.`);
  R.complete(sent + failed);
}

function fillTemplate(tpl, rec) {
  const fmt$ = (n) => '$' + parseFloat(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2 });
  return (tpl || '')
    .replace(/\{name\}/g,   rec.owner_name || 'Property Owner')
    .replace(/\{amount\}/g, fmt$(rec.amount));
}

module.exports = { runBot4 };
