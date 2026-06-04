'use strict';

// Lightweight Supabase REST client for the main process (no SDK needed)
class SupabaseClient {
  constructor(url, key) {
    this.url = url.replace(/\/$/, '');
    this.key = key;
  }

  headers(extra = {}) {
    return {
      'apikey': this.key,
      'Authorization': `Bearer ${this.key}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async select(table, query = '') {
    const res = await fetch(`${this.url}/rest/v1/${table}?${query}`, {
      headers: this.headers({ 'Accept': 'application/json' }),
    });
    return res.json();
  }

  async insert(table, rows) {
    const res = await fetch(`${this.url}/rest/v1/${table}`, {
      method: 'POST',
      headers: this.headers({ 'Prefer': 'return=representation' }),
      body: JSON.stringify(Array.isArray(rows) ? rows : [rows]),
    });
    return res.json();
  }

  async update(table, row, query) {
    const res = await fetch(`${this.url}/rest/v1/${table}?${query}`, {
      method: 'PATCH',
      headers: this.headers({ 'Prefer': 'return=representation' }),
      body: JSON.stringify(row),
    });
    return res.json();
  }

  async upsert(table, rows, onConflict) {
    const qs  = onConflict ? `?on_conflict=${encodeURIComponent(onConflict)}` : '';
    const res = await fetch(`${this.url}/rest/v1/${table}${qs}`, {
      method: 'POST',
      headers: this.headers({ 'Prefer': `resolution=merge-duplicates,return=representation` }),
      body: JSON.stringify(Array.isArray(rows) ? rows : [rows]),
    });
    return res.json();
  }
}

function makeReporter(win, botNum) {
  let logBuffer = [];
  return {
    log(msg) {
      const line = `[Bot ${botNum}] ${msg}`;
      logBuffer.push(line);
      if (win && !win.isDestroyed()) {
        win.webContents.send('bot:update', { botNum, log: line });
      }
    },
    progress(processed, queued, status = 'running') {
      if (win && !win.isDestroyed()) {
        win.webContents.send('bot:update', { botNum, status, processed, queued });
      }
    },
    complete(processed) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('bot:update', { botNum, status: 'complete', processed, queued: 0, log: `[Bot ${botNum}] Run complete. ${processed} records processed.` });
      }
    },
    error(msg) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('bot:update', { botNum, status: 'error', log: `[Bot ${botNum}] ERROR: ${msg}` });
      }
    },
  };
}

// Sleep utility
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Load a URL in a hidden BrowserWindow and return the rendered HTML body
async function fetchPage(url, { timeout = 20000, waitMs = 1500, userAgent } = {}) {
  const { BrowserWindow } = require('electron');
  const ua = userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({
      show: false, width: 1280, height: 900,
      webPreferences: { nodeIntegration: false, contextIsolation: true, javascript: true },
    });
    const timer = setTimeout(() => {
      try { win.destroy(); } catch (_) {}
      reject(new Error(`fetchPage timeout: ${url}`));
    }, timeout);

    win.webContents.on('did-finish-load', async () => {
      try {
        if (waitMs > 0) await sleep(waitMs);
        const html = await win.webContents.executeJavaScript('document.documentElement.outerHTML');
        clearTimeout(timer);
        try { win.destroy(); } catch (_) {}
        resolve(html);
      } catch (e) {
        clearTimeout(timer);
        try { win.destroy(); } catch (_) {}
        reject(e);
      }
    });

    win.webContents.on('did-fail-load', (_, code, desc) => {
      clearTimeout(timer);
      try { win.destroy(); } catch (_) {}
      reject(new Error(`fetchPage fail (${code}): ${desc} — ${url}`));
    });

    win.loadURL(url, { userAgent: ua });
  });
}

// Detect auction type from a raw type field + surrounding context text
// Returns 'tax_deed', 'foreclosure', or null (unknown)
function detectAuctionType(typeField, context) {
  const TAX_KEYWORDS  = /tax[\s_-]?deed|tax[\s_-]?sale|tax[\s_-]?lien|tax[\s_-]?cert|tcertificate|TAX_DEED|TAXDEED/i;
  const FORE_KEYWORDS = /foreclos|lis[\s_-]?pendens|mortgage|REO|bank.?owned|FORECLOSURE|judgment/i;
  const combined = `${typeField || ''} ${context || ''}`;
  if (TAX_KEYWORDS.test(combined))  return 'tax_deed';
  if (FORE_KEYWORDS.test(combined)) return 'foreclosure';
  return null;
}

module.exports = { SupabaseClient, makeReporter, sleep, fetchPage, detectAuctionType };
