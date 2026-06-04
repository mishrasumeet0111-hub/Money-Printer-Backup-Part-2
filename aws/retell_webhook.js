'use strict';
require('dotenv').config({ path: __dirname + '/.env' });
const express = require('express');
const axios   = require('axios');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(express.json());

const PORT        = parseInt(process.env.RETELL_WEBHOOK_PORT || '8003');
const WHISPER_URL = 'http://localhost:' + (process.env.WHISPER_PORT || 8001);
const RETELL_KEY  = process.env.RETELL_API_KEY   || '';
const CLAUDE_KEY  = process.env.ANTHROPIC_API_KEY || '';
const API_KEY     = process.env.API_KEY           || '';

function getSB() {
  const u = process.env.SUPABASE_URL         || '';
  const k = process.env.SUPABASE_SERVICE_KEY || '';
  if (!u.startsWith('http')) return null;
  return createClient(u, k);
}

app.post('/retell/call-ended', async (req, res) => {
  res.status(200).json({ ok: true }); // Acknowledge immediately
  const event = req.body;
  if (event.event !== 'call_ended') return;
  const callId = event.data && event.data.call_id;
  if (!callId) return;
  console.log('[Retell] call ended:', callId);
  try { await processCall(callId, event.data); }
  catch (e) { console.error('[Retell] processCall error:', e.message); }
});

async function processCall(callId, data) {
  let call = {};
  try {
    const r = await axios.get('https://api.retellai.com/v2/get-call/' + callId, {
      headers: { Authorization: 'Bearer ' + RETELL_KEY },
    });
    call = r.data;
  } catch (e) { console.error('[Retell] get-call error:', e.message); }

  const phone          = call.to_number || (data && data.to_number) || '';
  const recordingUrl   = call.recording_url || '';
  const durationSecs   = call.end_timestamp && call.start_timestamp
    ? Math.round((call.end_timestamp - call.start_timestamp) / 1000) : 0;
  let transcript = '';
  let language   = 'english';
  let analysis   = {};

  if (recordingUrl) {
    try {
      const tRes = await axios.post(
        WHISPER_URL + '/transcribe-call',
        { recording_url: recordingUrl, call_id: callId },
        { headers: { 'x-api-key': API_KEY, 'Content-Type': 'application/json' }, timeout: 120000 }
      );
      transcript = tRes.data.text    || '';
      language   = tRes.data.language === 'es' ? 'spanish' : 'english';
      console.log('[Retell] transcript:', transcript.slice(0, 80));
    } catch (e) { console.error('[Retell] transcription error:', e.message); }
  }

  if (transcript && CLAUDE_KEY) {
    try {
      const sysPrompt = 'Analyze this surplus funds recovery call. Return valid JSON only — no other text.\n{"sentiment":"positive|neutral|negative","interest_level":1,"objections":[],"next_action":"send_docusign|follow_up_call|send_info|close|no_action","summary":"2 sentences","spanish":false}';
      const cr = await axios.post('https://api.anthropic.com/v1/messages', {
        model:      'claude-sonnet-4-6',
        max_tokens: 300,
        system:     sysPrompt,
        messages:   [{ role: 'user', content: 'Call transcript:\n' + transcript }],
      }, {
        headers: { 'Content-Type': 'application/json', 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01' },
        timeout: 30000,
      });
      const raw   = (cr.data.content && cr.data.content[0] && cr.data.content[0].text) || '{}';
      const clean = raw.trim().replace(/^```json?\n?|\n?```$/g, '').trim();
      try { analysis = JSON.parse(clean); } catch {}
      if (analysis.spanish) language = 'spanish';
      console.log('[Retell] analysis: interest=' + analysis.interest_level + ' next=' + analysis.next_action);
    } catch (e) { console.error('[Retell] Claude error:', e.message); }
  }

  const sb = getSB();
  if (sb) {
    await sb.from('retell_calls').upsert({
      call_id: callId, phone, direction: 'outbound',
      duration_secs: durationSecs, recording_url: recordingUrl,
      transcript, analysis, language,
    }, { onConflict: 'call_id' }).catch(e => console.error('[Retell] upsert error:', e.message));

    if (phone) {
      const upd = {
        call_transcript:    transcript || null,
        call_analysis:      analysis,
        call_recording_url: recordingUrl || null,
        call_analyzed_at:   new Date().toISOString(),
        language,
      };
      if (analysis.next_action === 'send_docusign')  upd.outreach_status = 'interested';
      if (analysis.next_action === 'follow_up_call') upd.outreach_status = 'contacted';
      await sb.from('surplus_confirmed').update(upd).eq('phone', phone)
        .catch(e => console.error('[Retell] lead update error:', e.message));
    }
  }
}

app.get('/health', (_, res) => res.json({ ok: true, service: 'retell-webhook', port: PORT }));
app.listen(PORT, '0.0.0.0', () => console.log('[Retell Webhook] listening on port ' + PORT));
