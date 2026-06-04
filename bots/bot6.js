'use strict';

// Bot 6 — RVM Drop (Bland.ai)
// Touch 2 of the three-touch sequence.
// Reads surplus_funds records that have a phone number and owner name
// but have NOT had an RVM sent yet, then drops a personalized voicemail
// via Bland.ai that mentions the owner's name, fund amount, and property address.

const { SupabaseClient, makeReporter, sleep } = require('./utils');

async function runBot6(win, config, stopFlag) {
  const { supabaseUrl, supabaseKey, blandApiKey, blandVoice, callbackPhone } = config;
  const R = makeReporter(win, 6);

  if (!blandApiKey) { R.error('Bland.ai API key not set in Settings.'); return; }
  if (!callbackPhone) { R.error('Callback phone number not set in Settings.'); return; }

  const db = new SupabaseClient(supabaseUrl, supabaseKey);
  R.log('Fetching records ready for RVM...');

  let records;
  try {
    records = await db.select(
      'surplus_funds',
      'select=id,owner_name,phone,amount,address,county,state' +
      '&phone=not.is.null&rvm_sent_at=is.null&owner_name=not.is.null' +
      '&order=amount.desc'
    );
  } catch (err) {
    R.error('Fetch failed: ' + err.message);
    return;
  }

  if (!Array.isArray(records) || records.length === 0) {
    R.log('No records ready for RVM. Run Bots 1-4 first to populate phone numbers.');
    R.complete(0);
    return;
  }

  R.log(records.length + ' records queued for RVM drop.');
  R.progress(0, records.length, 'running');

  let sent = 0;
  let failed = 0;

  for (const rec of records) {
    if (stopFlag.stopped) { R.log('Stopped by user.'); return; }

    const fmt$ = '$' + parseFloat(rec.amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2 });
    const script = buildScript(rec.owner_name, fmt$, rec.address, callbackPhone);
    R.log('Dropping VM for ' + rec.owner_name + ' (' + rec.phone + ')...');

    let success = false;
    let callId  = null;
    try {
      const res = await fetch('https://api.bland.ai/v1/calls', {
        method: 'POST',
        headers: {
          'authorization': blandApiKey,
          'Content-Type':  'application/json',
        },
        body: JSON.stringify({
          phone_number:          formatPhone(rec.phone),
          task:                  script,
          voice:                 blandVoice || 'maya',
          wait_for_greeting:     false,
          record:                true,
          answered_by_enabled:   true,
          voicemail_message:     script,
          max_duration:          2,
        }),
      });
      const data = await res.json();
      success = res.ok && !!data.call_id;
      callId  = data.call_id || null;
      if (success) {
        R.log('Queued for ' + rec.owner_name + ' — call_id: ' + callId);
      } else {
        R.log('Failed ' + rec.owner_name + ': ' + (data.message || JSON.stringify(data)));
      }
    } catch (err) {
      R.log('Error for ' + rec.owner_name + ': ' + err.message);
    }

    if (success) {
      try { await db.update('surplus_funds', { rvm_sent_at: new Date().toISOString() }, 'id=eq.' + rec.id); } catch (_) {}
      sent++;
    } else {
      failed++;
    }

    R.progress(sent + failed, records.length - (sent + failed), 'running');
    await sleep(2500); // Bland.ai rate buffer
  }

  R.log('RVM complete: ' + sent + ' queued, ' + failed + ' failed.');
  R.complete(sent + failed);
}

function buildScript(name, amount, address, callbackPhone) {
  const first      = (name || 'there').split(' ')[0];
  const addrClause = address ? ' related to the property at ' + address : '';
  return (
    'Hi, I am trying to reach ' + first + '. ' +
    'This is a message from Summit Claims Advisors. ' +
    'We are reaching out regarding unclaimed funds totaling ' + amount +
    addrClause + '. ' +
    'These funds are currently being held by the court and may be forfeited if left unclaimed. ' +
    'Please call us back at ' + callbackPhone + ' and we will walk you through the recovery process at no upfront cost to you. ' +
    'Again, that number is ' + callbackPhone + '. Thank you and have a great day.'
  );
}

function formatPhone(phone) {
  const d = (phone || '').replace(/\D/g, '');
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d[0] === '1') return '+' + d;
  return phone;
}

module.exports = { runBot6 };
