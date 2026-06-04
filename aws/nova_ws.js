'use strict';
/**
 * Nova WebSocket Server
 * Receives raw PCM audio chunks from the Electron app via WebSocket.
 * Accumulates audio until silence, sends to Whisper API, returns transcript.
 *
 * Protocol:
 *   Client → Server: Buffer (Int16 PCM, 16kHz, mono)
 *   Client → Server: JSON { type: 'end' }   — flush and transcribe
 *   Server → Client: JSON { type: 'transcript', text, language }
 *   Server → Client: JSON { type: 'error', message }
 */
require('dotenv').config();
const WebSocket = require('ws');
const fs        = require('fs');
const path      = require('path');
const os        = require('os');
const FormData  = require('form-data');
const axios     = require('axios');

const PORT         = parseInt(process.env.NOVA_WS_PORT || '8002');
const WHISPER_URL  = `http://localhost:${process.env.WHISPER_PORT || 8001}`;
const API_KEY      = process.env.API_KEY || '';

const wss = new WebSocket.Server({ port: PORT });
console.log(`[Nova WS] Listening on ws://0.0.0.0:${PORT}`);

wss.on('connection', (ws, req) => {
  // Verify API key from query string: ws://host:8002?key=xxx
  const url    = new URL(req.url, `ws://localhost`);
  const reqKey = url.searchParams.get('key') || '';
  if (API_KEY && reqKey !== API_KEY) {
    ws.send(JSON.stringify({ type: 'error', message: 'Unauthorized' }));
    ws.close();
    return;
  }

  console.log(`[Nova WS] Client connected from ${req.socket.remoteAddress}`);
  const chunks = [];

  ws.on('message', async (data) => {
    try {
      // JSON control message
      if (typeof data === 'string' || (data instanceof Buffer && data[0] === 123)) {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'end') {
          await flushAndTranscribe(ws, chunks);
          chunks.length = 0;
        }
        return;
      }
      // Binary audio chunk — accumulate
      chunks.push(data);
    } catch (e) {
      console.error('[Nova WS] message error:', e.message);
    }
  });

  ws.on('close', () => {
    console.log('[Nova WS] Client disconnected');
    chunks.length = 0;
  });

  ws.on('error', (e) => console.error('[Nova WS] ws error:', e.message));
});

async function flushAndTranscribe(ws, chunks) {
  if (!chunks.length) return;

  // Combine all PCM Int16 chunks into a single Buffer
  const combined = Buffer.concat(chunks.map(c => Buffer.isBuffer(c) ? c : Buffer.from(c)));

  // Write as raw PCM file
  const tmpPath = path.join(os.tmpdir(), `nova-${Date.now()}.pcm`);
  fs.writeFileSync(tmpPath, combined);

  try {
    // Send to Whisper API as form-data
    const form = new FormData();
    form.append('file', fs.createReadStream(tmpPath), {
      filename:    'audio.pcm',
      contentType: 'audio/pcm',
    });

    const res = await axios.post(`${WHISPER_URL}/transcribe`, form, {
      headers: { ...form.getHeaders(), 'x-api-key': API_KEY },
      timeout: 30000,
    });

    ws.send(JSON.stringify({
      type:     'transcript',
      text:     res.data.text || '',
      language: res.data.language || 'en',
    }));
  } catch (e) {
    console.error('[Nova WS] Whisper error:', e.message);
    ws.send(JSON.stringify({ type: 'error', message: e.message }));
  } finally {
    fs.unlink(tmpPath, () => {});
  }
}
