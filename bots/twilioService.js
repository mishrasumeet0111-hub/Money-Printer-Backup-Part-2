'use strict';
const twilio = require('twilio');

let _client = null;
let _cfg    = {};
let _briefingTimer = null;

/* ── Init ────────────────────────────────────────────────────────────────────── */
function initTwilio(cfg) {
  if (!cfg.sid || !cfg.token) return false;
  _cfg    = cfg;
  _client = twilio(cfg.sid, cfg.token);
  return true;
}

function getClient() {
  if (!_client && _cfg.sid && _cfg.token) _client = twilio(_cfg.sid, _cfg.token);
  return _client;
}

/* ── Core send ──────────────────────────────────────────────────────────────── */
async function sendSMS(to, body) {
  const c = getClient();
  if (!c) throw new Error('Twilio not initialized — check credentials in Settings');
  const from = _cfg.from || '+19046898998';
  const msg  = await c.messages.create({ from, to, body });
  return { ok: true, sid: msg.sid, status: msg.status };
}

async function alertOwner(message) {
  if (!_cfg.myPhone) throw new Error('My Phone not set in Settings → SMS');
  return sendSMS(_cfg.myPhone, `[MONEY PRINTER] ${message}`);
}

/* ── NOS alert — fires after every lead saved to Supabase ───────────────────── */
async function alertNOSFound(record) {
  if (!_cfg.myPhone) return;
  try {
    const name    = record.owner_name  || record.name     || 'Owner';
    const amount  = record.surplus_amount ?? record.amount_owed ?? record.amount ?? 0;
    const address = record.address     || record.property  || 'N/A';
    const county  = record.county      || record.county_id || 'N/A';
    const caseNum = record.case_number || record.id        || 'N/A';
    const amtFmt  = amount ? `$${parseFloat(amount).toLocaleString('en-US', { minimumFractionDigits: 2 })}` : 'unknown amount';
    const msg = `NOS FOUND\nOwner: ${name}\nAmt: ${amtFmt}\nCounty: ${county}\nCase: ${caseNum}\n${address}`;
    await sendSMS(_cfg.myPhone, msg);
  } catch (e) {
    console.error('[Twilio] alertNOSFound error:', e.message);
  }
}

/* ── Daily briefing — Claude Sonnet generates intelligent summary ─────────────── */
function scheduleDailyBriefing(getStatsFn, getAnthropicKey) {
  if (_briefingTimer) clearInterval(_briefingTimer);

  async function sendBriefing() {
    if (!_cfg.myPhone) return;
    try {
      const stats = getStatsFn ? await getStatsFn() : {};
      const botsRunning  = stats.botsRunning  ?? 0;
      const hotLeads     = stats.hotLeads     ?? 0;
      const surplusLeads = stats.surplusLeads ?? 0;
      const newToday     = stats.newToday     ?? 0;
      const revenue      = stats.revenue      ? `$${parseFloat(stats.revenue).toLocaleString()}` : '0';
      const monthRev     = stats.monthRevenue ? `$${parseFloat(stats.monthRevenue).toLocaleString()}` : '0';
      const now          = new Date().toLocaleString('en-US', { timeZone: 'America/New_York', hour12: true, hour: 'numeric', minute: '2-digit', weekday: 'short', month: 'short', day: 'numeric' });
      const pipeVal      = stats.pipelineValue ? `$${Math.round(stats.pipelineValue).toLocaleString()}` : '0';

      // Try Claude Sonnet for intelligent briefing
      const anthropicKey = getAnthropicKey ? getAnthropicKey() : '';
      let msg = '';

      if (anthropicKey) {
        try {
          const https = require('https');
          const prompt = `Generate a concise daily business briefing SMS (max 160 chars) for a surplus funds recovery business. Be direct, no fluff.
Stats: ${botsRunning} bots running | ${newToday} new leads today | ${surplusLeads} total surplus leads | Pipeline: ${pipeVal} | Month revenue: ${monthRev}
Include: most important insight or action for today. Mention if urgent leads need attention.`;
          const body = JSON.stringify({
            model: 'claude-sonnet-4-6',
            max_tokens: 100,
            messages: [{ role: 'user', content: prompt }],
          });
          const result = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(null), 15000);
            const req = https.request({
              hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01', 'Content-Length': Buffer.byteLength(body) },
            }, (res) => {
              let data = ''; res.on('data', c => data += c);
              res.on('end', () => { clearTimeout(timer); try { resolve(JSON.parse(data)?.content?.[0]?.text || null); } catch { resolve(null); } });
            });
            req.on('error', () => { clearTimeout(timer); resolve(null); });
            req.write(body); req.end();
          });
          if (result?.trim()) msg = `${now}: ${result.trim()}`;
        } catch {}
      }

      // Fallback to formatted stats if Claude failed
      if (!msg) {
        msg = `${now}\nBots:${botsRunning} | New:${newToday} | Surplus:${surplusLeads} | Pipeline:${pipeVal} | Month:${monthRev}`;
      }

      await sendSMS(_cfg.myPhone, msg);
    } catch (e) {
      console.error('[Twilio] scheduleDailyBriefing error:', e.message);
    }
  }

  // Fire now (on app start) then every 24 hours
  sendBriefing();
  _briefingTimer = setInterval(sendBriefing, 24 * 60 * 60 * 1000);
}

/* ── Nova outbound alert — formatted for two-way dialogue ────────────────────── */
async function novaAlert(message) {
  if (!_cfg.myPhone) return { ok: false, error: 'My phone not configured' };
  const formatted = `🤖 Nova: ${message}. Reply with a command or 'ok' to acknowledge.`;
  return sendSMS(_cfg.myPhone, formatted.slice(0, 1600));
}

/* ── Nova AI SMS command handler ─────────────────────────────────────────────── */
async function callClaudeMain(prompt, apiKey) {
  return new Promise((resolve) => {
    const https = require('https');
    const body  = JSON.stringify({
      model: 'claude-haiku-4-5-20251001', max_tokens: 200,
      messages: [{ role: 'user', content: prompt }],
    });
    const timer = setTimeout(() => resolve(null), 10000);
    const req   = https.request({
      hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let data = ''; res.on('data', c => data += c);
      res.on('end', () => {
        clearTimeout(timer);
        try {
          const text  = JSON.parse(data)?.content?.[0]?.text || '';
          const clean = text.trim().replace(/^```json?\n?|\n?```$/g, '');
          resolve(JSON.parse(clean));
        } catch { resolve(null); }
      });
    });
    req.on('error', () => { clearTimeout(timer); resolve(null); });
    req.write(body); req.end();
  });
}

let _lastLead = null; // tracks last lead mentioned — for "call him", "send it" etc.

async function findLeadBySMS(identifier) {
  if (!_cfg.supabaseUrl || !_cfg.supabaseKey || !identifier) return null;
  const term = encodeURIComponent(identifier.trim());
  try {
    const res  = await fetch(
      `${_cfg.supabaseUrl}/rest/v1/surplus_confirmed?or=(owner_name.ilike.*${term}*,case_number.eq.${term})&limit=1&select=*`,
      { headers: { apikey: _cfg.supabaseKey, Authorization: `Bearer ${_cfg.supabaseKey}` } }
    );
    const data = await res.json();
    return Array.isArray(data) && data.length ? data[0] : null;
  } catch { return null; }
}

async function executeNovaAction(action, leadIdentifier, county) {
  if (action === 'status' || action === 'how_is_business') {
    const stats = _statusFn ? await _statusFn().catch(()=>null) : null;
    return stats
      ? `${stats.botsRunning} bots running | ${stats.surplusLeads} leads | ${stats.newToday} new today | $${Math.round(stats.pipelineValue||0).toLocaleString()} pipeline`
      : 'Status unavailable.';
  }
  if (action === 'start_bots') { if (_startFn) { await _startFn(); return 'All bots started.'; } return 'Cannot start bots from SMS.'; }
  if (action === 'stop_bots')  { if (_stopFn)  { await _stopFn();  return 'All bots stopped.';  } return 'Cannot stop bots from SMS.';  }

  if (action === 'start_scan' && county) {
    if (_startFn) {
      await _startFn(county);
      return `${county} scan started. I'll text you when it completes or if anything urgent comes up.`;
    }
    return 'Cannot start scan from SMS.';
  }
  if (action === 'stop_scan' && county) {
    if (_stopFn) { await _stopFn(county); return `${county} scan stopped.`; }
    return 'Cannot stop scan from SMS.';
  }

  if (action === 'get_leads') {
    if (!_cfg.supabaseUrl || !_cfg.supabaseKey) return 'Supabase not configured.';
    const today = new Date().toISOString().slice(0, 10);
    const res   = await fetch(`${_cfg.supabaseUrl}/rest/v1/surplus_confirmed?select=owner_name,county,surplus_amount,auction_date&gte=created_at.${today}&order=id.desc&limit=3`,
      { headers: { apikey: _cfg.supabaseKey, Authorization: `Bearer ${_cfg.supabaseKey}` } }).catch(() => null);
    const data  = res ? await res.json().catch(() => []) : [];
    if (!Array.isArray(data) || !data.length) return 'No new leads today yet.';
    _lastLead = data[0];
    return `${data.length} new leads today. Top: ${data[0].owner_name}, $${Math.round(data[0].surplus_amount||0).toLocaleString()} owed${data[0].auction_date ? ', auction '+data[0].auction_date : ''}.`;
  }

  // Resolve "last" identifier to the most recently mentioned lead
  const resolvedId = (leadIdentifier === 'last' && _lastLead) ? _lastLead.owner_name : leadIdentifier;
  const lead = resolvedId ? await findLeadBySMS(resolvedId) : null;
  if (lead) _lastLead = lead; // update context

  if (action === 'send_email') {
    if (!lead) return `No lead found matching "${leadIdentifier || 'that lead'}".`;
    if (!lead.email) return `${lead.owner_name} has no email on file.`;
    try {
      const subject = (_cfg.emailSubject || 'Important Notice About Your Property').replace(/\{owner_name\}/gi, lead.owner_name||'');
      const body    = (_cfg.emailBody    || `Dear ${lead.owner_name||'Property Owner'},\n\nUnclaimed surplus funds of $${Math.round(lead.surplus_amount||0).toLocaleString()} are tied to your property. Call (904) 689-8998.\n\nSincerely,\nSummit Claims Advisors`)
        .replace(/\{owner_name\}/gi, lead.owner_name||'').replace(/\{surplus_amount\}/gi, `$${Math.round(lead.surplus_amount||0).toLocaleString()}`);
      // Try Gmail OAuth2 first
      if (_cfg.gmailSendFn) {
        const r = await _cfg.gmailSendFn({ to: lead.email, subject, body });
        return r?.ok ? `Email sent to ${lead.owner_name} at ${lead.email}.` : `Email failed: ${r?.error}`;
      }
      // Fall back to SMTP
      const { sendMail } = require('./smtpService');
      if (!_cfg.smtpCfg?.host) return 'Email not configured.';
      const r = await sendMail(_cfg.smtpCfg, { to: lead.email, subject, text: body });
      return r.ok ? `Email sent to ${lead.owner_name} at ${lead.email}.` : `Email failed: ${r.error}`;
    } catch (e) { return `Email error: ${e.message}`; }
  }

  if (action === 'call_lead') {
    if (!lead) return `No lead found matching "${leadIdentifier}".`;
    if (!lead.phone) return `${lead.owner_name} has no phone on file.`;
    if (!_cfg.retellKey || !_cfg.retellAgent) return 'Retell not configured.';
    try {
      const r = await fetch('https://api.retellai.com/v2/create-phone-call', {
        method: 'POST',
        headers: { Authorization: `Bearer ${_cfg.retellKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from_number: '+19048227716', to_number: lead.phone, agent_id: _cfg.retellAgent,
          retell_llm_dynamic_variables: { homeowner_name: lead.owner_name||'', property_address: lead.address||'', case_number: lead.case_number||'', auction_date: lead.auction_date||'' } }),
      });
      return r.ok ? `Alex is calling ${lead.owner_name} at ${lead.phone}.` : `Call failed (${r.status}).`;
    } catch (e) { return `Call error: ${e.message}`; }
  }

  if (action === 'send_docusign') {
    if (!lead) return `No lead found matching "${leadIdentifier}".`;
    if (!lead.email) return `${lead.owner_name} has no email on file.`;
    if (!_docusignFn) return 'DocuSign unavailable from SMS.';
    try {
      const r = await _docusignFn(lead);
      return r?.ok ? `DocuSign sent to ${lead.owner_name} at ${lead.email}.` : `DocuSign failed: ${r?.error}`;
    } catch (e) { return `DocuSign error: ${e.message}`; }
  }

  return null;
}

const ACK_RE = /^(ok|okay|got it|thanks|thank you|acknowledged|ack|good|sounds good|perfect|👍|k|yep|cool|great|noted)\.?$/i;
const GOOD_NIGHT_RE = /\b(good night|goodnight|night nova|sleep|bed)\b/i;

async function handleNovaCommand(fromNumber, body) {
  const key = _cfg.anthropicKey || '';
  if (!key) {
    sendSMS(fromNumber, '🤖 Nova: Anthropic key not configured. Add it in Settings.').catch(()=>{});
    return;
  }

  // Quick responses — no Claude needed
  const cmd = (body || '').trim();
  if (ACK_RE.test(cmd)) {
    sendSMS(fromNumber, "🤖 Nova: Got it. I'm on it.").catch(()=>{});
    return;
  }
  if (GOOD_NIGHT_RE.test(cmd)) {
    sendSMS(fromNumber, "🤖 Nova: Good night Sumeet! I'll keep everything running. Sleep well — you've earned it. 🌙").catch(()=>{});
    return;
  }

  const stats = _statusFn ? await _statusFn().catch(()=>null) : null;
  const statsStr = stats
    ? `Bots:${stats.botsRunning} Leads:${stats.surplusLeads} New:${stats.newToday} Pipeline:$${Math.round(stats.pipelineValue||0).toLocaleString()}`
    : 'Status unavailable';

  let leadsStr = '';
  if (_cfg.supabaseUrl && _cfg.supabaseKey) {
    try {
      const res  = await fetch(`${_cfg.supabaseUrl}/rest/v1/surplus_confirmed?select=owner_name,case_number,email,phone,county,surplus_amount,outreach_status&order=id.desc&limit=5`,
        { headers: { apikey: _cfg.supabaseKey, Authorization: `Bearer ${_cfg.supabaseKey}` } });
      const data = await res.json();
      if (Array.isArray(data) && data.length)
        leadsStr = '\nLeads: ' + data.map(l => `${l.owner_name}(${l.case_number}) $${Math.round(l.surplus_amount||0).toLocaleString()} ${l.outreach_status||'new'}`).join(' | ');
    } catch {}
  }

  const lastLeadStr = _lastLead
    ? `Last lead discussed: ${_lastLead.owner_name} (${_lastLead.case_number}) $${Math.round(_lastLead.surplus_amount||0).toLocaleString()}`
    : 'No lead discussed yet';

  const prompt = `You are Nova, AI chief-of-staff for Summit Claims Advisors. Sumeet is texting you from his phone.
${statsStr}${leadsStr}
${lastLeadStr}

Sumeet: "${body}"

Reply ONLY with valid JSON:
{"action":"send_email"|"call_lead"|"send_docusign"|"status"|"start_bots"|"stop_bots"|"start_scan"|"stop_scan"|"get_leads"|"how_is_business"|"reply_only","lead_identifier":"name or case# or 'last' for last-mentioned lead or null","county":"county name for scan commands or null","reply":"natural SMS reply under 160 chars — warm, direct, human"}

Rules:
- "call him/her/the lead" → call_lead with lead_identifier: "last"
- "send it/the email" → send_email with lead_identifier: "last"
- "start [county]" → start_scan with county name
- "good night", "thanks", casual → reply_only with a warm human response
- Always fill "reply" even when executing an action`;

  const parsed = await callClaudeMain(prompt, key);
  const actionResult = (parsed && parsed.action !== 'reply_only')
    ? await executeNovaAction(parsed.action, parsed.lead_identifier, parsed.county)
    : null;

  const smsReply = (actionResult || parsed?.reply || 'Done.').slice(0, 1600);
  sendSMS(fromNumber, smsReply).catch(()=>{});
}

/* ── Inbound SMS handler (called by webhook server) ─────────────────────────── */
async function handleInboundSMS(fromNumber, body) {
  // Security: route to Nova AI only for Sumeet's personal cell
  const last10 = p => (p||'').replace(/\D/g,'').slice(-10);
  if (_cfg.myPhone && last10(fromNumber) === last10(_cfg.myPhone)) {
    return handleNovaCommand(fromNumber, body);
  }

  const cmd = (body || '').trim().toLowerCase();
  let reply = '';

  try {
    if (cmd === 'status' || cmd === 's') {
      const stats = _statusFn ? await _statusFn() : null;
      if (stats) {
        reply = `STATUS\nBots: ${stats.botsRunning} running\nHot: ${stats.hotLeads} leads\nSurplus: ${stats.surplusLeads} leads\nNew today: ${stats.newToday}`;
      } else {
        reply = 'Status unavailable — app may be starting up.';
      }
    } else if (cmd === 'leads' || cmd === 'l') {
      const stats = _statusFn ? await _statusFn() : null;
      reply = stats
        ? `LEADS\nHot: ${stats.hotLeads} (${stats.hotUncontacted} uncontacted)\nSurplus: ${stats.surplusLeads} (${stats.surplusUncontacted} uncontacted)`
        : 'Lead data unavailable.';
    } else if (cmd === 'revenue' || cmd === 'r') {
      const stats = _statusFn ? await _statusFn() : null;
      reply = stats
        ? `REVENUE\nAll-time: $${parseFloat(stats.revenue || 0).toLocaleString()}\nThis month: $${parseFloat(stats.monthRevenue || 0).toLocaleString()}`
        : 'Revenue data unavailable.';
    } else if (cmd === 'start') {
      if (_startFn) { await _startFn(); reply = 'All county bots started.'; }
      else reply = 'Start function not available.';
    } else if (cmd === 'stop') {
      if (_stopFn) { await _stopFn(); reply = 'All bots stopped.'; }
      else reply = 'Stop function not available.';
    } else if (cmd === 'help' || cmd === '?') {
      reply = 'Commands:\nstatus — bot + lead counts\nleads — lead breakdown\nrevenue — revenue summary\nstart — start all bots\nstop — stop all bots';
    } else {
      reply = `MONEY PRINTER\nUnknown command: "${body}"\nText HELP for commands.`;
    }
  } catch (e) {
    reply = `Error processing command: ${e.message}`;
  }

  // Respond via SMS
  if (reply && _cfg.from) {
    try { await sendSMS(fromNumber, reply); } catch {}
  }

  return reply;
}

/* ── Callback hooks (set by electron.js) ────────────────────────────────────── */
let _statusFn   = null;
let _startFn    = null;
let _stopFn     = null;
let _docusignFn = null;

function setStatusFn(fn)   { _statusFn   = fn; }
function setStartFn(fn)    { _startFn    = fn; }
function setStopFn(fn)     { _stopFn     = fn; }
function setDocusignFn(fn) { _docusignFn = fn; }

/* ── Helpers ────────────────────────────────────────────────────────────────── */
async function listMessages(limit = 20) {
  const c = getClient(); if (!c) return { ok: false, error: 'Not initialized' };
  const msgs = await c.messages.list({ limit });
  return {
    ok: true,
    messages: msgs.map(m => ({
      sid: m.sid, from: m.from, to: m.to, body: m.body,
      status: m.status, date: m.dateSent?.toISOString(),
    })),
  };
}

function setGmailSendFn(fn) { _cfg.gmailSendFn = fn; }

module.exports = {
  initTwilio, sendSMS, alertOwner, novaAlert,
  alertNOSFound, scheduleDailyBriefing, handleInboundSMS,
  setStatusFn, setStartFn, setStopFn, setDocusignFn, setGmailSendFn, listMessages,
};
