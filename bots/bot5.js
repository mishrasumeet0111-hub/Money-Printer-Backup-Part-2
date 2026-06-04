'use strict';

// Bot 5 — Courthouse Outreach Bot
// Reads courthouse_contacts from Supabase and sends Public Records Request emails
// via Resend. Two modes:
//   1. Initial PRR: counties where request_status = 'not_contacted' AND email is set
//   2. Day-before reminder: counties where request_status = 'responded', release_day is set,
//      and tomorrow matches their release_day (so the list arrives on time)
// Runs a single pass then waits 24 hours before checking again.

const { SupabaseClient, makeReporter, sleep } = require('./utils');

const INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

// ─── Email Templates ──────────────────────────────────────────────────────────

function buildPrrEmail(county, state, contactPerson) {
  const office = contactPerson || 'Records Custodian';
  const stateLabel = {
    FL: 'tax deed surplus funds', GA: 'excess funds from tax sales',
    TX: 'excess proceeds from tax sales', TN: 'surplus funds from tax sales',
    NC: 'surplus funds from foreclosure sales', SC: 'surplus funds from Master in Equity sales',
    OH: 'excess proceeds from tax lien sales', MI: 'surplus funds from forfeiture sales',
    IN: 'surplus from tax sale proceeds', MO: 'surplus from delinquent tax sales',
    KS: 'surplus from tax sale proceeds', AR: 'surplus from tax sale proceeds',
    MS: 'surplus from tax sale proceeds', AL: 'surplus from tax sale proceeds',
    LA: 'surplus from tax sale proceeds', OK: 'surplus from tax sale proceeds',
    CO: 'excess proceeds from tax lien sales', UT: 'surplus from tax sale proceeds',
    NM: 'surplus from tax sale proceeds', ID: 'surplus from tax sale proceeds',
    MT: 'surplus from tax sale proceeds', WY: 'surplus from tax sale proceeds',
    ND: 'surplus from tax sale proceeds', SD: 'surplus from tax sale proceeds',
    NE: 'surplus from tax sale proceeds', IA: 'surplus from tax sale proceeds',
    MN: 'surplus from tax sale proceeds', WI: 'surplus from tax sale proceeds',
    AZ: 'excess proceeds from tax lien sales', NV: 'surplus from tax sale proceeds',
    CA: 'excess proceeds from tax sales',
  }[state] || 'surplus/excess funds from tax sales';

  const subject = `Public Records Request — ${stateLabel} list for ${county} County, ${state}`;
  const body = `Dear ${office},

I am writing to request a copy of the current ${stateLabel} list for ${county} County under the applicable public records law.

Specifically, I am requesting:
1. A list of all ${stateLabel} currently held by your office
2. For each entry: property owner name, original parcel/case number, sale date, and amount held

This request is for the current list as of today's date. I am happy to receive this by email as a PDF, Excel file, or CSV.

Additionally, could you please let us know:
- How frequently is this list updated or released? (weekly, monthly, etc.)
- What day of the month or week is it typically available?

Knowing your release schedule will allow us to follow up at the right time rather than contacting you repeatedly.

If there is a fee for this request, please notify me in advance.

Thank you for your time and assistance.

Sincerely,
Summit Claims Advisors
info@summitclaimsadvisors.com`;

  return { subject, body };
}

function buildReminderEmail(county, state, contactPerson, releaseDay) {
  const office = contactPerson || 'Records Custodian';
  const subject = `Reminder: Requesting updated surplus funds list — ${county} County, ${state}`;
  const body = `Dear ${office},

Following up on our previous correspondence — I understand your office typically releases the surplus/excess funds list around day ${releaseDay} of the month.

I wanted to send a quick reminder requesting the updated list once it is available. If it is ready now or will be released tomorrow, could you please send it to info@summitclaimsadvisors.com?

We greatly appreciate your continued help with these requests.

Thank you,
Summit Claims Advisors
info@summitclaimsadvisors.com`;

  return { subject, body };
}

// ─── Main Runner ──────────────────────────────────────────────────────────────

async function runBot5(win, config, stopFlag) {
  const report = makeReporter(win, 5);
  const { supabaseUrl, supabaseKey, resendApiKey, fromAddress } = config;

  if (!supabaseUrl || !supabaseKey) {
    report.error('Supabase not configured. Add URL and key in Settings.');
    return;
  }
  if (!resendApiKey || !fromAddress) {
    report.error('Resend API key or From Address not set in Settings.');
    return;
  }

  const db = new SupabaseClient(supabaseUrl, supabaseKey);

  while (!stopFlag.stopped) {
    report.log('Starting courthouse outreach pass...');

    // Fetch all contacts that have an email address
    let contacts;
    try {
      contacts = await db.select(
        'courthouse_contacts',
        'email=not.is.null&request_status=not.eq.no_email&select=id,county,state,email,contact_person,request_status,release_day,last_contacted_at'
      );
      if (!Array.isArray(contacts)) {
        report.error(`Supabase fetch failed: ${JSON.stringify(contacts)}`);
        await sleep(60_000);
        continue;
      }
    } catch (err) {
      report.error(`Network error fetching contacts: ${err.message}`);
      await sleep(60_000);
      continue;
    }

    report.log(`Loaded ${contacts.length} courthouse contacts with email addresses`);

    // Today's day-of-month and tomorrow's
    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowDay = tomorrow.getDate();

    let sent = 0;
    let skipped = 0;
    let processed = 0;

    for (const contact of contacts) {
      if (stopFlag.stopped) break;

      const { id, county, state, email, contact_person, request_status, release_day } = contact;
      const tag = `${county}, ${state}`;

      // ── Mode 1: Initial outreach ──────────────────────────────────────────
      if (request_status === 'not_contacted') {
        report.log(`Sending initial PRR to ${tag} → ${email}`);
        const { subject, body } = buildPrrEmail(county, state, contact_person);
        const result = await sendEmail(resendApiKey, fromAddress, email, subject, body);

        if (result.success) {
          await db.update('courthouse_contacts', {
            request_status: 'email_sent',
            last_contacted_at: new Date().toISOString(),
          }, `id=eq.${id}`);
          report.log(`Sent to ${tag} (id: ${result.id})`);
          sent++;
        } else {
          report.log(`Failed to send to ${tag}: ${result.error}`);
        }

        await sleep(1500); // Resend rate limit buffer
      }

      // ── Mode 2: Day-before reminder ───────────────────────────────────────
      else if (request_status === 'responded' && release_day && Number(release_day) === tomorrowDay) {
        report.log(`Sending day-before reminder to ${tag} (releases day ${release_day}) → ${email}`);
        const { subject, body } = buildReminderEmail(county, state, contact_person, release_day);
        const result = await sendEmail(resendApiKey, fromAddress, email, subject, body);

        if (result.success) {
          await db.update('courthouse_contacts', {
            last_contacted_at: new Date().toISOString(),
          }, `id=eq.${id}`);
          report.log(`Reminder sent to ${tag} (id: ${result.id})`);
          sent++;
        } else {
          report.log(`Failed to send reminder to ${tag}: ${result.error}`);
        }

        await sleep(1500);
      } else {
        skipped++;
      }

      processed++;
      report.progress(processed, contacts.length - processed);
    }

    report.log(`Pass complete: ${sent} emails sent, ${skipped} contacts skipped (already contacted or no release day match)`);
    report.complete(processed);

    if (stopFlag.stopped) break;

    report.log('Waiting 24 hours before next outreach pass...');
    // Wait in 10s chunks so stopFlag can interrupt
    const chunks = Math.floor(INTERVAL_MS / 10_000);
    for (let i = 0; i < chunks; i++) {
      if (stopFlag.stopped) break;
      await sleep(10_000);
    }
  }

  report.log('Bot 5 stopped.');
}

// ─── Resend helper ────────────────────────────────────────────────────────────

async function sendEmail(apiKey, from, to, subject, text) {
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({ from, to: [to], subject, text }),
    });
    const data = await res.json();
    if (!res.ok) return { success: false, error: data.message || `HTTP ${res.status}` };
    return { success: true, id: data.id };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

module.exports = { runBot5 };
