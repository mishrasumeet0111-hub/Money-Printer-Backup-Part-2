'use strict';
require('dotenv').config({ path: __dirname + '/.env' });
const express    = require('express');
const multer     = require('multer');
const FormData   = require('form-data');
const axios      = require('axios');
const nodemailer = require('nodemailer');
const fs         = require('fs');
const { createClient } = require('@supabase/supabase-js');

const app    = express();
const upload = multer({ dest: '/tmp/voice-uploads/' });

app.use(express.json());
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,x-api-key');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  next();
});

const PORT        = parseInt(process.env.VOICE_WIDGET_PORT || '8004');
const WHISPER_URL = 'http://localhost:' + (process.env.WHISPER_PORT || 8001);
const CLAUDE_KEY  = process.env.ANTHROPIC_API_KEY || '';
const API_KEY     = process.env.API_KEY           || '';

function getSB() {
  const u = process.env.SUPABASE_URL         || '';
  const k = process.env.SUPABASE_SERVICE_KEY || '';
  if (!u.startsWith('http')) return null;
  return createClient(u, k);
}

function getMailer() {
  const user = process.env.SMTP_USER || '';
  const pass = process.env.SMTP_PASS || '';
  if (!user || !pass || pass === 'FILL_IN') return null;
  return nodemailer.createTransport({
    host:   process.env.SMTP_HOST || 'smtp.gmail.com',
    port:   parseInt(process.env.SMTP_PORT || '587'),
    secure: false,
    auth:   { user, pass },
  });
}

app.post('/voice-message', upload.single('audio'), async (req, res) => {
  const filePath = req.file && req.file.path;
  if (!filePath) { res.status(400).json({ error: 'No audio file' }); return; }

  try {
    // Transcribe via Whisper
    const form = new FormData();
    form.append('file', fs.createReadStream(filePath), {
      filename:    (req.file.originalname || 'voice-message.webm'),
      contentType: (req.file.mimetype     || 'audio/webm'),
    });
    const whisperRes = await axios.post(WHISPER_URL + '/transcribe-upload', form, {
      headers: { ...form.getHeaders(), 'x-api-key': API_KEY },
      timeout: 60000,
    });
    const transcript = whisperRes.data.text || '';
    const language   = whisperRes.data.language === 'es' ? 'spanish' : 'english';

    if (!transcript) { res.json({ ok: false, error: 'Could not transcribe audio' }); return; }
    console.log('[VoiceWidget] transcript:', transcript.slice(0, 100));

    // Claude Sonnet extracts structured lead data
    let extracted = {};
    if (CLAUDE_KEY) {
      try {
        const sysPrompt = 'Extract contact info from this homeowner voice message. Return JSON only:\n{"name":null,"phone":null,"email":null,"property_address":null,"city":null,"state":null,"situation":"description","urgency":"high|medium|low","language":"english|spanish"}';
        const cr = await axios.post('https://api.anthropic.com/v1/messages', {
          model:      'claude-sonnet-4-6',
          max_tokens: 400,
          system:     sysPrompt,
          messages:   [{ role: 'user', content: 'Voice message:\n' + transcript }],
        }, {
          headers: { 'Content-Type': 'application/json', 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01' },
          timeout: 30000,
        });
        const raw   = (cr.data.content && cr.data.content[0] && cr.data.content[0].text) || '{}';
        const clean = raw.trim().replace(/^```json?\n?|\n?```$/g, '').trim();
        try { extracted = JSON.parse(clean); } catch {}
      } catch (e) { console.error('[VoiceWidget] Claude error:', e.message); }
    }

    // Save to Supabase
    const sb = getSB();
    let vmId = null;
    if (sb) {
      const { data: vm } = await sb.from('voice_messages').insert({
        transcript, extracted_data: extracted, lead_created: false,
      }).select().single().catch(() => ({ data: null }));
      vmId = vm && vm.id;
    }

    // Create lead record if we have enough info
    let leadCreated = false;
    if (sb && (extracted.property_address || extracted.name)) {
      await sb.from('surplus_confirmed').insert({
        county:          (extracted.city || '').toLowerCase(),
        state:           extracted.state || 'FL',
        owner_name:      extracted.name || 'Voice Message Lead',
        address:         extracted.property_address || '',
        city:            extracted.city  || '',
        phone:           extracted.phone || null,
        email:           extracted.email || null,
        outreach_status: 'new',
        language:        extracted.language || language,
        last_checked_at: new Date().toISOString(),
        case_number:     'VM-' + Date.now(),
      }).catch(e => console.error('[VoiceWidget] insert error:', e.message));
      leadCreated = true;
      if (vmId) await sb.from('voice_messages').update({ lead_created: true }).eq('id', vmId).catch(() => {});
      console.log('[VoiceWidget] lead created:', extracted.name, '|', extracted.property_address);
    }

    // Confirmation email
    const mailer = getMailer();
    if (mailer && extracted.email) {
      const firstName = (extracted.name || '').split(' ')[0] || '';
      await mailer.sendMail({
        from:    '"Summit Claims Advisors" <' + (process.env.SMTP_USER || '') + '>',
        to:      extracted.email,
        subject: 'We received your message — Summit Claims Advisors',
        text:    'Hi' + (firstName ? ' ' + firstName : '') + ',\n\nThank you for reaching out. We received your voice message and will contact you within 24 hours.\n\nCall us sooner at (904) 689-8998.\n\nSincerely,\nSummit Claims Advisors',
      }).catch(e => console.error('[VoiceWidget] email error:', e.message));
    }

    res.json({ ok: true, transcript, extracted, lead_created: leadCreated });
  } catch (e) {
    console.error('[VoiceWidget] error:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    if (filePath) fs.unlink(filePath, () => {});
  }
});

app.get('/health', (_, res) => res.json({ ok: true, service: 'voice-widget', port: PORT }));
app.listen(PORT, '0.0.0.0', () => console.log('[Voice Widget API] listening on port ' + PORT));
