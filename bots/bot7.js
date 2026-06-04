'use strict';

// Bot 7 — SMS Outreach (Twilio)
// Touch 3 of the three-touch sequence.
// Fires 48h after the RVM drop for records that still haven't responded.
// Sends a short personalized SMS referencing the voicemail and property address.

const { SupabaseClient, makeReporter, sleep } = require('./utils');

const HOURS_AFTER_RVM = 48;

async function runBot7(win, config, stopFlag) {
  const { supabaseUrl, supabaseKey, twilioSid, twilioToken, twilioFrom, callbackPhone } = config;
  const R = makeReporter(win, 7);

  if (!twilioSid || !twilioToken || !twilioFrom) {
    R.error('Twilio credentials missing. Set Account SID, Auth Token, and From Number in Settings.');
    return;
  }

  const db = new SupabaseClient(supabaseUrl, supabaseKey);
  R.log('Fetching records ready for SMS (RVM sent ' + HOURS_AFTER_RVM + 'h+ ago)...');

  let records;
  try {
    const cutoff = new Date(Date.now() - HOURS_AFTER_RVM * 60 * 60 * 1000).toISOString();
    records = await db.select(
      'surplus_funds',
      'select=id,owner_name,phone,amount,address,county,state' +
      '&phone=not.is.null' +
      '&rvm_sent_at=not.is.null' +
      '&rvm_sent_at=lt.' + cutoff +
      '&sms_sent_at=is.null' +
      '&owner_name=not.is.null' +
      '&order=amount.desc'
    );
  } catch (err) {
    R.error('Fetch failed: ' + err.message);
    return;
  }

  if (!Array.isArray(records) || records.length === 0) {
    R.log('No records ready for SMS yet — either RVM has not been sent or 48h has not elapsed.');
    R.complete(0);
    return;
  }

  R.log(records.length + ' SMS messages to send.');
  R.progress(0, records.length, 'running');

  let sent = 0;
  let failed = 0;

  for (const rec of records) {
    if (stopFlag.stopped) { R.log('Stopped by user.'); return; }

    const fmt$      = '$' + parseFloat(rec.amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2 });
    const first     = (rec.owner_name || '').split(' ')[0];
    const addrPart  = rec.address ? ' about the property at ' + rec.address : '';
    const callback  = callbackPhone || 'our office';
    const body      =
      'Hi ' + first + ', we left you a voicemail' + addrPart + ' regarding ' + fmt$ +
      ' in unclaimed funds in your name being held by the court. ' +
      'Reply YES or call ' + callback + ' to start your free recovery. ' +
      '- Summit Claims Advisors';

    R.log('SMS to ' + rec.owner_name + ' (' + rec.phone + ')...');

    let success = false;
    try {
      const auth = Buffer.from(twilioSid + ':' + twilioToken).toString('base64');
      const res  = await fetch(
        'https://api.twilio.com/2010-04-01/Accounts/' + twilioSid + '/Messages.json',
        {
          method:  'POST',
          headers: {
            'Authorization': 'Basic ' + auth,
            'Content-Type':  'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            From: twilioFrom,
            To:   formatPhone(rec.phone),
            Body: body,
          }).toString(),
        }
      );
      const data = await res.json();
      success = res.ok && !!data.sid;
      if (success) {
        R.log('Sent to ' + rec.owner_name + ' — SID: ' + data.sid);
      } else {
        R.log('Failed ' + rec.owner_name + ': ' + (data.message || JSON.stringify(data)));
      }
    } catch (err) {
      R.log('Error for ' + rec.owner_name + ': ' + err.message);
    }

    if (success) {
      try { await db.update('surplus_funds', { sms_sent_at: new Date().toISOString() }, 'id=eq.' + rec.id); } catch (_) {}
      sent++;
    } else {
      failed++;
    }

    R.progress(sent + failed, records.length - (sent + failed), 'running');
    await sleep(500);
  }

  R.log('SMS complete: ' + sent + ' sent, ' + failed + ' failed.');
  R.complete(sent + failed);
}

function formatPhone(phone) {
  const d = (phone || '').replace(/\D/g, '');
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d[0] === '1') return '+' + d;
  return phone;
}

module.exports = { runBot7 };
