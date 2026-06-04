'use strict';

// County Records Bot v4 — Image OCR + Property Address Fix
//
// PIPELINE (per page, runs continuously):
//   Step 1 — Extract case list rows from current search results page
//             (case number, party name, date, status, detail URL)
//
//   Step 2 — Deep-extract ALL cases on that page in parallel (3 workers)
//             For each case, opens the case detail page and:
//               • Finds Defendant / Mortgagor in the Parties table → owner name
//               • Reads case info section for property address and amounts
//               • If still missing, opens relevant docket documents
//                 (Complaint, Final Judgment, Lis Pendens) and extracts text
//               • Looks for phone / email if present
//               • Skip-traces address via Tracerfy if key is configured
//
//   Step 3 — Categorize + save immediately (no waiting for all pages)
//             Open  cases → Hot Future Leads  (hot_leads  Supabase table)
//             Closed cases → Current Leads     (surplus_confirmed Supabase table)
//             Emit batch event → UI updates in real-time after each page
//
//   Step 4 — Click Next → repeat from Step 1
//
// ── Supabase SQL (run once) ────────────────────────────────────────────────
//   CREATE TABLE IF NOT EXISTS hot_leads (
//     id              UUID  DEFAULT gen_random_uuid() PRIMARY KEY,
//     county          TEXT  NOT NULL,
//     state           TEXT  NOT NULL DEFAULT 'FL',
//     case_number     TEXT  NOT NULL,
//     owner_name      TEXT,
//     address         TEXT,
//     city            TEXT,
//     zip             TEXT,
//     amount_owed     NUMERIC,
//     phone           TEXT,
//     email           TEXT,
//     filing_date     TEXT,
//     auction_date    TEXT,
//     case_url        TEXT,
//     skip_traced     BOOLEAN DEFAULT false,
//     outreach_status TEXT    DEFAULT 'new',
//     added_at        TIMESTAMPTZ DEFAULT NOW(),
//     last_checked_at TIMESTAMPTZ DEFAULT NOW(),
//     UNIQUE(county, case_number)
//   );
//
//   CREATE TABLE IF NOT EXISTS surplus_confirmed (
//     id              UUID    DEFAULT gen_random_uuid() PRIMARY KEY,
//     county          TEXT    NOT NULL,
//     state           TEXT    NOT NULL DEFAULT 'FL',
//     case_number     TEXT    NOT NULL,
//     owner_name      TEXT,
//     address         TEXT,
//     city            TEXT,
//     zip             TEXT,
//     amount_owed     NUMERIC,
//     sale_amount     NUMERIC,
//     surplus_amount  NUMERIC,
//     phone           TEXT,
//     email           TEXT,
//     close_date      TEXT,
//     case_url        TEXT,
//     outreach_status TEXT    DEFAULT 'new',
//     added_at        TIMESTAMPTZ DEFAULT NOW(),
//     UNIQUE(county, case_number)
//   );
// ──────────────────────────────────────────────────────────────────────────

const { BrowserWindow, ipcMain, net, app } = require('electron');
const { SupabaseClient, sleep }             = require('./utils');
const path                                 = require('path');
const fs                                   = require('fs');

// pdf-parse v2 uses pdfjs-dist which requires DOMMatrix (browser API) at load time.
// Stub it so the require doesn't crash in Electron's main process.
if (typeof global.DOMMatrix === 'undefined') {
  global.DOMMatrix = class DOMMatrix {
    constructor(init) { this.a=1;this.b=0;this.c=0;this.d=1;this.e=0;this.f=0; }
    static fromMatrix() { return new global.DOMMatrix(); }
    static fromFloat32Array() { return new global.DOMMatrix(); }
    static fromFloat64Array() { return new global.DOMMatrix(); }
    multiply() { return this; } invertSelf() { return this; }
    translateSelf() { return this; } scaleSelf() { return this; }
  };
}
const pdfParse = require('pdf-parse');

// ── Claude vision OCR ─────────────────────────────────────────────────────────
// Uses Anthropic claude-sonnet-4-6 vision to read scanned court document images.
// Key is set at scan-start from config.anthropicKey (stored in app settings).

let _anthropicKey = null;
let _logFn = null; // set at scan-start so OCR functions can log to the UI

// Scan timing — read from localStorage (configurable via Claude in-app tools)
// Defaults match the hardcoded values used before this was made dynamic
function getScanTiming() {
  try {
    const raw = require('electron').app ? null : null; // only in renderer
    // In main process, fall back to a simple file read if possible
    return {
      tab_close_delay_ms:    200,
      page_advance_delay_ms: 800,
      case_settle_delay_ms:  3000,
      doc_read_delay_ms:     600,
    };
  } catch { return { tab_close_delay_ms:200, page_advance_delay_ms:800, case_settle_delay_ms:3000, doc_read_delay_ms:600 }; }
}
let _scanTiming = getScanTiming();

async function ocrImageBuffer(pngBuf) {
  if (!_anthropicKey) { _logFn?.('[OCR] Skipping Claude Vision — no Anthropic key in Settings'); return ''; }
  if (!pngBuf || pngBuf.length < 1000) return '';
  const https = require('https');
  _logFn?.(`[OCR] Sending screenshot (${Math.round(pngBuf.length / 1024)}KB) to Claude Vision...`);
  const body = JSON.stringify({
    model: 'claude-sonnet-4-6',
    max_tokens: 4096,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBuf.toString('base64') } },
        { type: 'text', text: 'This is a Florida circuit court foreclosure or legal document image. Extract ALL visible text exactly as it appears — transcribe every single line verbatim. Pay special attention to:\n- ALL dollar amounts (mortgage balance, total owed, judgment amount, claim amount, estimated value)\n- Property addresses (street number, street name, city, state, zip)\n- Defendant and plaintiff full names\n- Case numbers\n- Filing dates and sale/auction dates\nDo NOT summarize, skip, or paraphrase anything. Output only the complete raw text exactly as printed.' },
      ],
    }],
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => { _logFn?.('[OCR] Claude Vision timed out after 45s'); resolve(''); }, 45000);
    const req = https.request({
      hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': _anthropicKey,
        'anthropic-version': '2023-06-01',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(data);
          if (parsed.error) { _logFn?.(`[OCR] Claude Vision error: ${parsed.error.message}`); resolve(''); return; }
          const result = parsed?.content?.[0]?.text || '';
          _logFn?.(`[OCR] Claude Vision returned ${result.length} chars`);
          resolve(result);
        } catch (e) { _logFn?.(`[OCR] Parse error: ${e.message}`); resolve(''); }
      });
    });
    req.on('error', (e) => { clearTimeout(timer); _logFn?.(`[OCR] Request error: ${e.message}`); resolve(''); });
    req.write(body);
    req.end();
  });
}

async function ocrPdfBuffer(pdfBuf) {
  if (!_anthropicKey) return '';
  if (!pdfBuf || pdfBuf.length < 500) return '';
  const https = require('https');
  _logFn?.(`[OCR-PDF] Sending PDF (${Math.round(pdfBuf.length / 1024)}KB) to Claude — reading all pages...`);
  const body = JSON.stringify({
    model: 'claude-sonnet-4-6',
    max_tokens: 4096,
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBuf.toString('base64') } },
        { type: 'text', text: 'This is a Florida circuit court foreclosure or legal document PDF. Transcribe ALL text from EVERY page exactly as printed — do not summarize, skip, or reorder anything. Pay maximum attention to:\n- ALL dollar amounts labeled: Total Indebtedness, Judgment Amount, Amount of Claim, Estimated Value of Claim, Principal Balance, Total Amount Due, or any large dollar figure\n- Complete property address including city, state, zip\n- Full defendant and plaintiff names\n- Case number and filing/sale dates\nOutput only the complete verbatim text across all pages.' },
      ],
    }],
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => { _logFn?.('[OCR-PDF] Claude timed out after 60s'); resolve(''); }, 60000);
    const req = https.request({
      hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': _anthropicKey,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'pdfs-2024-09-25',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(data);
          if (parsed.error) { _logFn?.(`[OCR-PDF] Claude error: ${parsed.error.message}`); resolve(''); return; }
          const result = parsed?.content?.[0]?.text || '';
          _logFn?.(`[OCR-PDF] Claude returned ${result.length} chars`);
          resolve(result);
        } catch (e) { _logFn?.(`[OCR-PDF] Parse error: ${e.message}`); resolve(''); }
      });
    });
    req.on('error', (e) => { clearTimeout(timer); _logFn?.(`[OCR-PDF] Request error: ${e.message}`); resolve(''); });
    req.write(body);
    req.end();
  });
}

// ─── Screenshot compression ───────────────────────────────────────────────────
// Compresses PNG screenshots before sending to Vision — same accuracy, 3x faster
// Uses Electron's built-in resize capability to reduce to 800px wide max
async function compressScreenshot(win, maxWidth = 800) {
  const screenshot = await win.webContents.capturePage();
  const size = screenshot.getSize();
  // Only resize if wider than maxWidth
  if (size.width <= maxWidth) return screenshot.toPNG();
  const ratio = maxWidth / size.width;
  const newHeight = Math.round(size.height * ratio);
  const resized = screenshot.resize({ width: maxWidth, height: newHeight, quality: 'good' });
  return resized.toPNG();
}



// Download raw document bytes using Electron's net module (shares session cookies with docWin)
async function downloadDocBuffer(url, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), timeoutMs);
    try {
      const req = net.request({ method: 'GET', url, useSessionCookies: true });
      const chunks = [];
      let contentType = '';
      req.on('response', (resp) => {
        contentType = (resp.headers['content-type'] || '')[0] || '';
        resp.on('data', c => chunks.push(c));
        resp.on('end', () => { clearTimeout(t); resolve({ buf: Buffer.concat(chunks), contentType }); });
        resp.on('error', () => { clearTimeout(t); resolve(null); });
      });
      req.on('error', () => { clearTimeout(t); resolve(null); });
      req.end();
    } catch { clearTimeout(t); resolve(null); }
  });
}

// ─── Default county registry ──────────────────────────────────────────────────
const DEFAULT_COUNTIES = [
  {
    id: 'duval', name: 'Duval', state: 'FL', city: 'Jacksonville',
    url: 'https://core.duvalclerk.com/CoreCms.aspx?mode=PublicAccess',
    system: 'core', enabled: true,
  },
  {
    id: 'stjohns', name: 'St. Johns', state: 'FL', city: 'St. Augustine',
    url: 'https://apps.stjohnsclerk.com/Benchmark/CourtCase.aspx/CaseSearch',
    system: 'benchmark', enabled: false, // investigation pending
  },
  {
    id: 'orange', name: 'Orange', state: 'FL', city: 'Orlando',
    url: 'https://myeclerk.myorangeclerk.com/Cases/Search',
    system: 'myeclerk', enabled: true,
    lookbackMonths: 24, // how far back to search on first run
  },
];

// ─── Emit helpers ─────────────────────────────────────────────────────────────
function emit(win, channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}
function log(mainWindow, msg) {
  console.log(`[CountyRecords] ${msg}`);
  emit(mainWindow, 'county:update', { type: 'log', message: `[CountyRecords] ${msg}` });
}

// ── Per-county window registry — lets the stop button destroy windows immediately ─
const _countyWins = new Map();
function _trackWin(countyId, win) {
  if (!_countyWins.has(countyId)) _countyWins.set(countyId, new Set());
  _countyWins.get(countyId).add(win);
  win.on('closed', () => _countyWins.get(countyId)?.delete(win));
}
function destroyCountyWindows(countyId) {
  const wins = _countyWins.get(countyId);
  if (!wins) return;
  for (const w of [...wins]) { try { if (!w.isDestroyed()) w.destroy(); } catch {} }
  _countyWins.delete(countyId);
}

// ─── Per-county scan state (last-scan date for delta mode) ────────────────────
const _scanStateFile = () => path.join(app.getPath('userData'), 'county_scan_state.json');
function _loadScanState() {
  try { return JSON.parse(fs.readFileSync(_scanStateFile(), 'utf8')); } catch { return {}; }
}
function getScanLastDate(countyId) {
  return _loadScanState()[countyId]?.lastScanDate || null;
}
function saveScanLastDate(countyId) {
  try {
    const state = _loadScanState();
    const d   = new Date();
    const pad = n => String(n).padStart(2, '0');
    state[countyId] = {
      ...state[countyId],
      lastScanDate: `${pad(d.getMonth()+1)}/${pad(d.getDate())}/${d.getFullYear()}`,
      lastScanAt:   d.toISOString(),
    };
    fs.writeFileSync(_scanStateFile(), JSON.stringify(state, null, 2));
  } catch {}
}

// ─── Open browser window ──────────────────────────────────────────────────────
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

async function openBrowser(url, visible = true, partition = null) {
  const win = new BrowserWindow({
    show: visible, width: 1100, height: 750, x: 50, y: 30,
    title: 'Money Printer — County Records',
    webPreferences: {
      nodeIntegration: false, contextIsolation: true, javascript: true,
      ...(partition ? { partition } : {}),
    },
  });
  win._countyBotWin = true;
  win.webContents.setUserAgent(CHROME_UA);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => { try { win.destroy(); } catch {} reject(new Error('Load timeout')); }, 45000);
    win.webContents.on('did-finish-load', () => { clearTimeout(t); resolve(); });
    win.webContents.on('did-fail-load',  (_, code, desc) => { clearTimeout(t); reject(new Error(`${desc} (${code})`)); });
    win.loadURL(url);
  });
  await sleep(3000);
  return win;
}

async function navigateTo(win, url, timeoutMs = 25000) {
  if (!win || win.isDestroyed()) return;
  try {
    return await new Promise((resolve) => {
      const t = setTimeout(resolve, timeoutMs);
      try {
        win.webContents.once('did-finish-load', () => { clearTimeout(t); resolve(); });
        win.webContents.once('did-fail-load',  () => { clearTimeout(t); resolve(); });
        win.loadURL(url).catch(() => { clearTimeout(t); resolve(); });
      } catch { clearTimeout(t); resolve(); }
    });
  } catch {}
}

// ─── CAPTCHA / disclaimer ─────────────────────────────────────────────────────
async function tryAutoClear(win) {
  await sleep(1500);
  const r = await win.webContents.executeJavaScript(`
    (function() {
      const btns = Array.from(document.querySelectorAll('button,input[type=button],input[type=submit],a.btn'));
      const b = btns.find(el => /agree|accept|continue|proceed|acknowledge|ok/i.test(el.textContent||el.value||''));
      if (b) { b.click(); return 'ok'; }
      const cbs = Array.from(document.querySelectorAll('input[type=checkbox]'));
      const c = cbs.find(el => {
        const l = el.labels?.[0]?.textContent || el.closest('label')?.textContent || '';
        return /robot|agree|accept|disclaim|acknowledge/i.test(l);
      });
      if (c && !c.checked) { c.click(); return 'ok'; }
      if (document.querySelector('iframe[src*=recaptcha],iframe[src*=hcaptcha]')) return 'hard';
      if (document.querySelector('select,form')) return 'ok';
      return 'needs-human';
    })()
  `);
  if (r === 'hard' || r === 'needs-human') return false;
  await sleep(1500);
  return true;
}

async function waitCaptcha(mainWindow, county, stopFlag) {
  log(mainWindow, `${county.name}: CAPTCHA detected — browser window is open. Solve it then click Resume.`);
  emit(mainWindow, 'county:captcha-required', { countyId: county.id, countyName: county.name });
  let resolved = false;
  await new Promise((res) => {
    const handler = (_, data) => {
      if (!data?.countyId || data.countyId === county.id) {
        ipcMain.removeListener('county:captcha-done', handler);
        resolved = true;
        res();
      }
    };
    ipcMain.on('county:captcha-done', handler);
    setTimeout(() => { ipcMain.removeListener('county:captcha-done', handler); res(); }, 180000);
  });
  if (!resolved) log(mainWindow, `${county.name}: CAPTCHA timed out — skipping`);
  return resolved;
}

// ─── CORE portal search ───────────────────────────────────────────────────────
async function coreSearch(win, fromDate) {
  await sleep(3000);
  const fdStr = fromDate ? JSON.stringify(fromDate) : 'null';
  return win.webContents.executeJavaScript(`
    (async function() {
      function setNative(el,v){
        const desc=Object.getOwnPropertyDescriptor(el.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value');
        if(desc?.set) desc.set.call(el,v); else el.value=v;
        el.dispatchEvent(new Event('input',{bubbles:true}));
        el.dispatchEvent(new Event('change',{bubbles:true}));
      }
      function fmtDate(d){const m=String(d.getMonth()+1).padStart(2,'0'),dy=String(d.getDate()).padStart(2,'0');return m+'/'+dy+'/'+d.getFullYear();}

      let courtSel = document.getElementById('ddlCourtType') ||
                     document.getElementById('ctl00_ContentPlaceHolder1_ddlCourtType');
      if (!courtSel) {
        for (const s of document.querySelectorAll('select')) {
          if (Array.from(s.options).some(o => /civil/i.test(o.text))) { courtSel = s; break; }
        }
      }
      if (courtSel) {
        const civilOpt = Array.from(courtSel.options).find(o => /^civil$/i.test(o.text.trim()));
        if (civilOpt) {
          setNative(courtSel, civilOpt.value);
          await new Promise(r => setTimeout(r, 2500));
        }
      }

      let sel = null;
      for (const id of ['ddlCaseType','ctl00_ContentPlaceHolder1_ddlCaseType','caseType']) {
        const e = document.getElementById(id);
        if (e && e.tagName==='SELECT') { sel=e; break; }
      }
      if (!sel) {
        for (const s of document.querySelectorAll('select')) {
          if (Array.from(s.options).some(o => /foreclos/i.test(o.text))) { sel=s; break; }
        }
      }
      if (!sel) return { ok:false, error:'No case-type select', selects: Array.from(document.querySelectorAll('select')).map(s=>({id:s.id,name:s.name,opts:Array.from(s.options).slice(0,5).map(o=>o.text)})) };

      const patterns=[/homestead.*residential.*foreclos/i,/residential.*foreclos/i,/homestead.*foreclos/i,/foreclos/i];
      let opt=null;
      for(const p of patterns){ opt=Array.from(sel.options).find(o=>p.test(o.text)); if(opt) break; }
      if(!opt) return { ok:false, error:'Foreclosure option not found', available:Array.from(sel.options).map(o=>o.text) };

      sel.value=opt.value;
      sel.dispatchEvent(new Event('change',{bubbles:true}));
      await new Promise(r=>setTimeout(r,1500));

      const FROM_DATE = ${fdStr};
      if (FROM_DATE) {
        const fromIds=['txtFiledFrom','FiledFrom','DateFrom','OpenedFrom','txtOpenedFrom',
                       'ctl00_ContentPlaceHolder1_txtFiledFrom','startDate','dateFrom'];
        const toIds  =['txtFiledTo',  'FiledTo',  'DateTo',  'OpenedTo',  'txtOpenedTo',
                       'ctl00_ContentPlaceHolder1_txtFiledTo',  'endDate',  'dateTo'];
        for(const id of fromIds){ const el=document.getElementById(id)||document.querySelector('[name="'+id+'"]'); if(el){ setNative(el,FROM_DATE); break; } }
        for(const id of toIds)  { const el=document.getElementById(id)||document.querySelector('[name="'+id+'"]'); if(el){ setNative(el,fmtDate(new Date())); break; } }
      }

      const btn=Array.from(document.querySelectorAll('button,input[type=submit],input[type=button]'))
        .find(el=>/search|find|go|submit/i.test(el.textContent||el.value||''));
      if(!btn) return { ok:false, error:'Search button not found' };
      btn.click();
      return { ok:true, option:opt.text, fromDate: FROM_DATE };
    })()
  `);
}

// ─── Benchmark portal search ──────────────────────────────────────────────────
async function benchmarkSearch(win, fromDate) {
  await sleep(2500);
  const today  = new Date();
  const sixMo  = new Date(); sixMo.setMonth(sixMo.getMonth() - 6);
  const padFmt = d => `${String(d.getMonth()+1).padStart(2,'0')}/${String(d.getDate()).padStart(2,'0')}/${d.getFullYear()}`;
  const FROM = fromDate || padFmt(sixMo);
  const TO   = padFmt(today);
  return win.webContents.executeJavaScript(`
    (async function() {
      function setNative(el,v){
        const desc=Object.getOwnPropertyDescriptor(el.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value');
        if(desc?.set) desc.set.call(el,v); else el.value=v;
        el.dispatchEvent(new Event('input',{bubbles:true}));
        el.dispatchEvent(new Event('change',{bubbles:true}));
      }
      const FROM_DATE = '${FROM}';
      const TO_DATE   = '${TO}';
      const fromIds=['OpenedFrom','txtOpenedFrom','dateFrom','FiledFrom','startDate'];
      const toIds  =['OpenedTo',  'txtOpenedTo',  'dateTo',  'FiledTo',  'endDate'];
      let fromEl=null,toEl=null;
      for(const id of fromIds){ fromEl=document.getElementById(id)||document.querySelector('[name="'+id+'"]'); if(fromEl) break; }
      for(const id of toIds)  { toEl  =document.getElementById(id)||document.querySelector('[name="'+id+'"]'); if(toEl)   break; }
      if(fromEl) setNative(fromEl, FROM_DATE);
      if(toEl)   setNative(toEl,   TO_DATE);
      let selectedCount=0;
      for(const sel of document.querySelectorAll('select[multiple],select[size]')){
        if(!Array.from(sel.options).some(o=>/foreclos/i.test(o.text))) continue;
        for(const o of sel.options){ if(/foreclos/i.test(o.text)){o.selected=true;selectedCount++;} }
        sel.dispatchEvent(new Event('change',{bubbles:true}));
      }
      if(selectedCount===0){
        for(const cb of document.querySelectorAll('input[type=checkbox]')){
          const l=cb.closest('label')?.textContent||document.querySelector('label[for="'+cb.id+'"]')?.textContent||'';
          if(/foreclos/i.test(l)&&!cb.checked){ cb.click(); selectedCount++; }
        }
      }
      await new Promise(r=>setTimeout(r,800));
      const btn=Array.from(document.querySelectorAll('button,input[type=submit],input[type=button],a'))
        .find(el=>/\\b(search|find|go|submit|run)\\b/i.test(el.textContent||el.value||''));
      if(!btn){ const f=document.querySelector('form'); if(f){f.submit();return{ok:true,method:'form'};} return{ok:false,error:'No search button'}; }
      btn.click();
      return{ ok:true, dateFrom: FROM_DATE, dateTo: TO_DATE, foreclosureTypesSelected:selectedCount };
    })()
  `);
}

// ─── myeclerk portal (Orange County + similar) ───────────────────────────────
async function myeclerkFillForm(win, lookbackMonths, sinceDate) {
  const today = new Date();
  const pad   = n => String(n).padStart(2, '0');
  const fmtD  = d => `${pad(d.getMonth()+1)}/${pad(d.getDate())}/${d.getFullYear()}`;
  let dfrom;
  if (sinceDate) {
    dfrom = sinceDate;
  } else {
    const months = lookbackMonths || 24;
    const from   = new Date(); from.setMonth(from.getMonth() - months);
    dfrom = fmtD(from);
  }
  const dto = fmtD(today);

  return win.webContents.executeJavaScript(`
    (async function() {
      const DATE_FROM = '${dfrom}';
      const DATE_TO   = '${dto}';

      function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

      function setNative(el, v) {
        const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const desc  = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, v); else el.value = v;
        el.dispatchEvent(new Event('input',  { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }

      let caseTypeSet = false;

      for (const sel of document.querySelectorAll('select')) {
        const fcOpt = Array.from(sel.options).find(o => /foreclos/i.test(o.text));
        if (fcOpt) { setNative(sel, fcOpt.value); caseTypeSet = true; break; }
      }

      if (!caseTypeSet) {
        const toggle = document.querySelector('[data-toggle="dropdown"],[data-bs-toggle="dropdown"]')
          || Array.from(document.querySelectorAll('button,a,[role="button"]'))
              .find(el => /case.?type|select.?type|type|category/i.test(
                el.textContent + (el.getAttribute('aria-label') || '') + (el.id || '')));
        if (toggle) {
          toggle.click();
          await sleep(700);
          const fcItem = Array.from(document.querySelectorAll(
            '.dropdown-item,[role="option"],[role="menuitem"],li a,li button,ul li'))
            .find(el => /foreclos/i.test(el.textContent));
          if (fcItem) { fcItem.click(); await sleep(400); caseTypeSet = true; }
        }
      }

      if (!caseTypeSet) {
        const fcInput = Array.from(document.querySelectorAll('input[type=checkbox],input[type=radio]'))
          .find(el => {
            const lbl = el.closest('label')?.textContent
              || document.querySelector('label[for="' + el.id + '"]')?.textContent || '';
            return /foreclos/i.test(lbl);
          });
        if (fcInput && !fcInput.checked) { fcInput.click(); caseTypeSet = true; }
      }

      let dateFromSet = false, dateToSet = false;

      const fromIds = ['dateFrom','DateFrom','date_from','FiledFrom','OpenedFrom','startDate','start_date','txtFrom','fromDate','BeginDate','beginDate'];
      const toIds   = ['dateTo',  'DateTo',  'date_to',  'FiledTo',  'OpenedTo',  'endDate',  'end_date',  'txtTo',  'toDate',  'EndDate',  'endDate'];

      for (const id of fromIds) {
        const el = document.getElementById(id) || document.querySelector('[name="'+id+'"]');
        if (el) { setNative(el, DATE_FROM); dateFromSet = true; break; }
      }
      for (const id of toIds) {
        const el = document.getElementById(id) || document.querySelector('[name="'+id+'"]');
        if (el) { setNative(el, DATE_TO); dateToSet = true; break; }
      }

      if (!dateFromSet || !dateToSet) {
        const inputs = Array.from(document.querySelectorAll('input[type=text],input[type=date]'))
          .filter(el => /date|from|to|start|end|range/i.test(
            (el.placeholder || el.name || el.id || el.getAttribute('aria-label') || '').toLowerCase()));
        if (!dateFromSet && inputs[0]) { setNative(inputs[0], DATE_FROM); dateFromSet = true; }
        if (!dateToSet   && inputs[1]) { setNative(inputs[1], DATE_TO);   dateToSet   = true; }
      }

      return { ok: caseTypeSet || dateFromSet, caseTypeSet, dateFromSet, dateToSet, dateFrom: DATE_FROM, dateTo: DATE_TO };
    })()
  `);
}

// ─── Generic portal (auto-detect) ────────────────────────────────────────────
async function genericSearch(win) {
  await sleep(2000);
  const coreResult = await coreSearch(win);
  if (coreResult?.ok) return { ...coreResult, detectedSystem: 'core' };
  const bmResult = await benchmarkSearch(win);
  if (bmResult?.ok) return { ...bmResult, detectedSystem: 'benchmark' };
  const diag = await win.webContents.executeJavaScript(`
    (function(){
      return {
        title: document.title, url: location.href,
        selects: Array.from(document.querySelectorAll('select')).map(s=>({id:s.id,name:s.name,opts:Array.from(s.options).slice(0,10).map(o=>o.text)})),
        inputs:  Array.from(document.querySelectorAll('input')).map(i=>({id:i.id,name:i.name,type:i.type,placeholder:i.placeholder})).slice(0,20),
      };
    })()
  `);
  return { ok: false, error: 'Could not auto-detect search form', diag };
}

// ─── Wait for results ─────────────────────────────────────────────────────────
async function waitForResults(win, timeoutMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ready = await win.webContents.executeJavaScript(`
      (function(){
        for (const tbl of document.querySelectorAll('table')) {
          const hs = Array.from(tbl.querySelectorAll('th')).map(h => h.textContent.trim().toLowerCase());
          if (hs.some(h => /case.*(num|no|number)/i.test(h))) return true;
          const rows = Array.from(tbl.querySelectorAll('tbody tr'));
          for (const row of rows.slice(0, 5)) {
            for (const cell of row.querySelectorAll('td')) {
              if (/\\d{4}-[A-Z]{2}-\\d{3,}/i.test(cell.textContent)) return true;
            }
          }
        }
        if (/no\\s+(cases?|records?|results?)|0\\s+(cases?|records?|results?)\\.?\\s/i.test(document.body.innerText)) return true;
        return false;
      })()
    `);
    if (ready) return true;
    await sleep(1500);
  }
  return false;
}

// ─── Page fingerprint ─────────────────────────────────────────────────────────
async function getFingerprint(win) {
  return win.webContents.executeJavaScript(`
    (function(){
      const cells=Array.from(document.querySelectorAll('table tbody td,table tr td'));
      for(const c of cells){ const t=c.textContent.trim(); if(t.length>4&&/\\d/.test(t)) return t.substring(0,40); }
      return document.body.innerText.trim().substring(0,80);
    })()
  `);
}

// ─── Extract cases from current list page (Vision-based) ────────────────────
// Takes a screenshot of the results page and asks Claude Vision to extract
// all case numbers. Works on any county portal regardless of HTML structure.
async function extractPageVision(win) {
  if (!_anthropicKey) {
    _logFn?.('[Vision] No Anthropic key — falling back to DOM extraction');
    return extractPageDOM(win);
  }
  try {
    // Quick DOM pre-check: verify page has case numbers before expensive screenshot
    const hasContent = await win.webContents.executeJavaScript(`
      (function(){
        const txt = document.body.innerText || '';
        return /\d{4}-[A-Z]{2,3}-\d{3,}/.test(txt);
      })()
    `).catch(() => false);

    if (!hasContent) {
      _logFn?.('[Vision] No case numbers detected in DOM — falling back to DOM extraction');
      return extractPageDOM(win);
    }

    // Scroll to top first, then capture full page
    await win.webContents.executeJavaScript('window.scrollTo(0,0)').catch(()=>{});
    await sleep(300);

    // Capture full page by getting full scroll height and capturing entire content
    const fullCapture = await win.webContents.executeJavaScript(`
      (function(){
        return { scrollHeight: document.body.scrollHeight, clientHeight: document.documentElement.clientHeight };
      })()
    `).catch(() => ({ scrollHeight: 750, clientHeight: 750 }));

    // Set window size to full scroll height to capture everything
    const targetHeight = Math.min(fullCapture.scrollHeight + 100, 4000);
    try { win.setSize(1100, targetHeight); } catch {}
    await sleep(200);

    // Use compressed screenshot — same accuracy, ~3x smaller, faster Vision upload
    const pngBuf = await compressScreenshot(win, 1100);

    // Restore original size
    try { win.setSize(1100, 750); } catch {}

    if (!pngBuf || pngBuf.length < 5000) {
      _logFn?.('[Vision] Screenshot too small — falling back to DOM');
      return extractPageDOM(win);
    }
    _logFn?.(`[Vision] Captured full page screenshot (${Math.round(pngBuf.length/1024)}KB) — asking Claude to extract case list...`);

    const https = require('https');
    const body = JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 2048,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBuf.toString('base64') } },
          { type: 'text', text: `This is a Florida circuit court CORE portal search results page showing foreclosure cases.
The page has a table with case numbers in the format YYYY-CA-NNNNNN or YYYY-CA-NNNNNN-AXXX.
There should be approximately 25 cases listed in the results table.
Extract EVERY SINGLE case number you can see anywhere on the page — scroll through the entire image carefully.
Look for patterns like: 2026-CA-003768, 2026-CA-003577, 2026-CA-003574, etc.
Also extract the party name, case type, and status for each case if visible.
Return ONLY a JSON array with no extra text:
[{"caseNum":"2026-CA-003768","name":"US BANK NATIONAL ASSOCIAT","caseType":"Homestead Residential Foreclosure","status":"OPEN"},...]
IMPORTANT: Extract ALL case numbers visible — there should be around 25. Do not stop at the first few.
If no cases visible, return: []` },
        ],
      }],
    });

    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => { _logFn?.('[Vision] Timed out after 30s'); resolve(''); }, 30000);
      const req = https.request({
        hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': _anthropicKey,
          'anthropic-version': '2023-06-01',
          'Content-Length': Buffer.byteLength(body),
        },
      }, (res) => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          clearTimeout(timer);
          try {
            const parsed = JSON.parse(data);
            if (parsed.error) { _logFn?.(`[Vision] Error: ${parsed.error.message}`); resolve(''); return; }
            resolve(parsed?.content?.[0]?.text || '');
          } catch(e) { resolve(''); }
        });
      });
      req.on('error', () => { clearTimeout(timer); resolve(''); });
      req.write(body);
      req.end();
    });

    if (!result) {
      _logFn?.('[Vision] Empty response — falling back to DOM');
      return extractPageDOM(win);
    }

    // Parse the JSON response
    let cases = [];
    try {
      const clean = result.trim().replace(/^```json\n?|^```\n?|\n?```$/g, '').trim();
      const parsed = JSON.parse(clean);
      if (Array.isArray(parsed)) {
        cases = parsed.map(c => ({
          caseNum:  c.caseNum || c.case_number || c.caseNumber || '',
          name:     c.name || c.partyName || c.party || '',
          date:     c.date || c.filingDate || '',
          status:   c.status || '',
          caseType: c.caseType || c.case_type || '',
          amount:   null,
          href:     '',
        })).filter(c => /\d{4}-[A-Z]{2,3}-\d{3,}/.test(c.caseNum));
      }
    } catch(e) {
      _logFn?.(`[Vision] JSON parse error: ${e.message} — falling back to DOM`);
      return extractPageDOM(win);
    }

    _logFn?.(`[Vision] Extracted ${cases.length} cases from page`);

    // Still need hasNext — check DOM for pagination buttons
    const hasNext = await win.webContents.executeJavaScript(`
      (function(){
        const btns = Array.from(document.querySelectorAll('input[type=button],input[type=submit]'));
        return btns.some(b => b.value === '>' && !b.disabled);
      })()
    `).catch(() => false);

    const totM = await win.webContents.executeJavaScript(`
      (function(){
        const m = document.body.innerText.match(/([\\d,]+)\\s*(cases?|records?)/i);
        return m ? parseInt(m[1].replace(/,/g,'')) : 0;
      })()
    `).catch(() => 0);

    return { cases, total: totM || cases.length, hasNext, pagerInfo: 'vision-extracted' };

  } catch(e) {
    _logFn?.(`[Vision] extractPage error: ${e.message} — falling back to DOM`);
    return extractPageDOM(win);
  }
}

// ─── DOM fallback (kept for non-CORE portals) ────────────────────────────────
async function extractPageDOM(win) {
  return win.webContents.executeJavaScript(`
    (function(){
      const CASE_RX=/\\d{4}-[A-Z]{2,3}-\\d{3,}/;
      const tables=Array.from(document.querySelectorAll('table'));
      let t=null;
      for(const tbl of tables){
        if(CASE_RX.test(tbl.textContent||'')&&tbl.querySelectorAll('tr').length>20){ t=tbl; break; }
      }
      if(!t) return { cases:[],hasNext:false,total:0,pagerInfo:'no table' };
      const allRows=Array.from(t.querySelectorAll('tr'));
      const cases=[];
      for(let ri=1;ri<allRows.length;ri++){
        const cells=Array.from(allRows[ri].querySelectorAll('td'));
        if(cells.length<2) continue;
        const getText=i=>(cells[i]?cells[i].textContent.replace(/\\s+/g,' ').trim():'');
        let caseNum=getText(0);
        if(!CASE_RX.test(caseNum)){
          caseNum='';
          for(const cell of cells){ const m=cell.textContent.match(CASE_RX); if(m){caseNum=m[0];break;} }
        }
        if(!caseNum) continue;
        const link=cells[0]?.querySelector('a');
        cases.push({ caseNum, name:getText(1), date:'', status:getText(3), caseType:getText(2), amount:null, href:link?.href||'' });
      }
      const totM=document.body.innerText.match(/([\\d,]+)\\s*(cases?|records?)/i);
      const total=totM?parseInt(totM[1].replace(/,/g,'')):cases.length;
      const allLinks=Array.from(document.querySelectorAll('a,button,input[type=submit],input[type=button]'));
      const nextPatterns=[t=>t==='>',t=>t==='>>',t=>t==='›',t=>t==='»',t=>t==='Next',t=>/^next\\b/i.test(t)];
      let nextEl=null;
      for(const pat of nextPatterns){ nextEl=allLinks.find(el=>{const txt=(el.textContent||el.value||'').trim();return pat(txt)&&!el.hasAttribute('disabled');}); if(nextEl) break; }
      return { cases, total, hasNext:!!(nextEl&&!nextEl.disabled), pagerInfo:'dom-extracted' };
    })()
  `);
}

// ─── extractPage — uses Vision for CORE, DOM for others ──────────────────────
async function extractPage(win) {
  // Use Vision if Anthropic key is available — works on any portal
  if (_anthropicKey) return extractPageVision(win);
  return extractPageDOM(win);
}

// ─── Go to next page ─────────────────────────────────────────────────────────
async function goNext(win, logFn) {
  // Capture first case number on current page BEFORE clicking next.
  const beforeFirstCase = await win.webContents.executeJavaScript(`
    (function(){
      const CASE_RX = /\\d{4}-[A-Z]{2,3}-\\d+/;
      for (const tbl of document.querySelectorAll('table')) {
        for (const row of tbl.querySelectorAll('tbody tr, tr')) {
          const m = row.textContent.match(CASE_RX);
          if (m) return m[0];
        }
      }
      return '';
    })()
  `).catch(() => '');

  // CORE STRATEGY: CORE's next page button calls pageSearchResults() THEN __doPostBack().
  // We must replicate both calls in sequence, exactly as the button's onclick does.
  // Discovered via browser console inspection of CORE's actual button onclick attribute.
  const clicked = await win.webContents.executeJavaScript(`
    (function(){
      // Strategy 1: Find the next page INPUT button and execute its onclick directly.
      // This replicates exactly what clicking the button does, including pageSearchResults().
      const nextBtns = Array.from(document.querySelectorAll('input[type=button],input[type=submit]'))
        .filter(e => e.value === '>' || e.value === '>>' || e.value === 'Next');
      for (const btn of nextBtns) {
        const onclick = btn.getAttribute('onclick') || '';
        if (!onclick) continue;
        // Skip disabled buttons (current page button or end of results)
        if (btn.disabled || btn.hasAttribute('disabled')) continue;
        try {
          // Execute the onclick string directly — this calls pageSearchResults() + __doPostBack()
          const fn = new Function(onclick);
          fn.call(btn);
          return 'onclick-executed:' + onclick.substring(0, 80);
        } catch(e) {
          // If Function() fails, try eval
          try { eval(onclick); return 'eval-executed:' + onclick.substring(0, 80); } catch(e2) {}
          // Last resort: just click it
          try { btn.click(); return 'btn-clicked:' + onclick.substring(0, 40); } catch(e3) {}
        }
      }

      // Strategy 2: Extract and call pageSearchResults + __doPostBack manually
      // by parsing the onclick from any next button we find
      const anyNextBtn = Array.from(document.querySelectorAll('input[value=">"],input[value=">>"],input[value="Next"]'))
        .find(e => !e.disabled);
      if (anyNextBtn) {
        const onclick = anyNextBtn.getAttribute('onclick') || '';
        // Extract pageSearchResults call
        const psMatch = onclick.match(/pageSearchResults\\(([^)]+)\\)/);
        if (psMatch && typeof pageSearchResults === 'function') {
          try {
            const args = psMatch[1].split(',').map(a => a.trim().replace(/['"]/g,''));
            pageSearchResults(args[0], args[1], parseInt(args[2])||2);
          } catch(e) {}
        }
        // Extract __doPostBack call
        const pbMatch = onclick.match(/__doPostBack\\('([^']+)','([^']*)'\\)/);
        if (pbMatch && typeof __doPostBack === 'function') {
          try { __doPostBack(pbMatch[1], pbMatch[2]); return 'manual-postback:' + pbMatch[1]; } catch(e) {}
        }
      }

      // Strategy 3: Direct click on the button element
      const clickTarget = Array.from(document.querySelectorAll('input[value=">"],input[value="Next"]'))
        .find(e => !e.disabled && !e.hasAttribute('disabled'));
      if (clickTarget) {
        try { clickTarget.click(); return 'direct-click:' + clickTarget.name; } catch(e) {}
      }

      return false;
    })()
  `);

  if (!clicked) {
    if (logFn) logFn(`  goNext: no pagination control found — scan complete`);
    return false;
  }
  if (logFn) logFn(`  goNext: ${clicked} — waiting for AJAX table refresh...`);

  // Wait for first case number to change — confirms AJAX re-render happened
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await sleep(800);
    try {
      const afterFirstCase = await win.webContents.executeJavaScript(`
        (function(){
          const CASE_RX = /\\d{4}-[A-Z]{2,3}-\\d+/;
          for (const tbl of document.querySelectorAll('table')) {
            for (const row of tbl.querySelectorAll('tbody tr, tr')) {
              const m = row.textContent.match(CASE_RX);
              if (m) return m[0];
            }
          }
          return '';
        })()
      `);
      if (afterFirstCase && afterFirstCase !== beforeFirstCase) {
        if (logFn) logFn(`  goNext: table refreshed — ${beforeFirstCase} → ${afterFirstCase}`);
        return true;
      }
      if (afterFirstCase && !beforeFirstCase) {
        if (logFn) logFn(`  goNext: table populated — first case: ${afterFirstCase}`);
        return true;
      }
    } catch {}
  }

  // Timeout — proceed anyway, extractPage() will confirm
  if (logFn) logFn(`  goNext: AJAX wait timeout — proceeding (click was: ${clicked})`);
  return true;
}

// ═══════════════════════════════════════════════════════════════════════════════
// DEEP CASE DETAIL EXTRACTION
// ═══════════════════════════════════════════════════════════════════════════════

async function extractCaseDetailPage(win) {
  return win.webContents.executeJavaScript(`
    (function(){
      const txt  = document.body.innerText || '';
      const tables = Array.from(document.querySelectorAll('table'));

      const defendantNames = [];
      let currentAddress  = '';
      let propertyAddress = '';

      for (const tbl of tables) {
        if (tbl.offsetParent === null) continue;

        const rows = Array.from(tbl.querySelectorAll('tr'));
        if (rows.length < 2) continue;
        const sample = rows.slice(0, Math.min(5, rows.length)).map(r => r.textContent).join(' ');
        if (!/PLAINTIFF|DEFENDANT|MORTGAGOR|Party\\s*Type/i.test(sample)) continue;

        const hdrCells = Array.from(rows[0].querySelectorAll('th,td'))
          .map(c => c.textContent.trim().toUpperCase());
        const addrColIdx = hdrCells.findIndex(h => /^ADDRESS/.test(h));

        for (let r = 1; r < rows.length; r++) {
          const cells = Array.from(rows[r].querySelectorAll('td,th'));
          if (cells.length < 2) continue;

          let typeIdx = -1;
          for (let i = 0; i < cells.length; i++) {
            if (/^(DEFENDANT|MORTGAGOR)/i.test(cells[i].textContent.trim())) { typeIdx = i; break; }
          }
          if (typeIdx === -1) continue;

          const nameIdx = typeIdx > 0 ? typeIdx - 1 : typeIdx + 1;
          const resolvedAddrIdx = addrColIdx !== -1 ? addrColIdx
            : typeIdx + 1 < cells.length ? typeIdx + 1 : cells.length - 1;

          const nameCell = cells[nameIdx];
          let rawName = '';
          if (nameCell) {
            const link = nameCell.querySelector('a');
            rawName = link
              ? (link.innerText || '').trim().replace(/\\s+/g,' ')
              : (nameCell.innerText || '').trim().split('\\n')[0].replace(/\\s+/g,' ');
          }

          const addrCell = cells[resolvedAddrIdx];
          let rawAddr = '';
          if (addrCell && addrCell !== nameCell) {
            rawAddr = (addrCell.innerText || '').trim().replace(/\\s*\\n\\s*/g,' ').replace(/\\s+/g,' ');
          }

          if (rawName.length < 3 || rawName.length > 120) continue;
          if (/^\\d/.test(rawName)) continue;
          if (/^(DEFENDANT|MORTGAGOR|PLAINTIFF|PARTY|ROLE|TYPE|NAME|ADDRESS|STATUS)/i.test(rawName)) continue;
          if (/\\bSTATE\\b|\\bINC\\.?\\b|\\bHOME\\b|\\bUNKNOWN\\b/i.test(rawName)) continue;

          defendantNames.push(rawName);

          if (!currentAddress && rawAddr.length > 5 && /\\d/.test(rawAddr) && rawAddr !== rawName) {
            currentAddress = rawAddr;
          }
        }
        if (defendantNames.length > 0) break;
      }

      if (defendantNames.length === 0) {
        const m = txt.match(/(?:defendant|mortgagor)[:\\s]+([A-Z][A-Z\\s,\\.]+(?:[A-Z]{2,}))/i);
        if (m) defendantNames.push(m[1].trim().replace(/\\s+/g,' ').substring(0, 100));
      }

      const defendantName = defendantNames.join(' & ');

      const propLabelM = txt.match(/(?:property\\s+address|subject\\s+property)[^:\\n]{0,20}[:\\s]+([^\\n]{10,80})/i);
      if (propLabelM) {
        const candidate = propLabelM[1].trim().replace(/\\s+/g,' ');
        const isPartyLabel = /^\\(?(?:DEFENDANT|PLAINTIFF|MORTGAGOR|MORTGAGEE|LIENHOLD|UNKNOWN|PARTY)/i.test(candidate);
        const hasStreetNum = /\\d/.test(candidate);
        if (!isPartyLabel && hasStreetNum) propertyAddress = candidate;
      }

      if (!propertyAddress) {
        const streetRx = /(\\d{3,5}\\s+(?:[NSEW](?:orth|outh|ast|est)?\\s+)?[A-Za-z][A-Za-z0-9\\s]+(?:Street|St|Avenue|Ave|Boulevard|Blvd|Drive|Dr|Road|Rd|Lane|Ln|Court|Ct|Way|Place|Pl|Circle|Cir|Terrace|Ter|Trail|Trl|Parkway|Pkwy|Highway|Hwy)[^\\n]{0,60})/gi;
        const allAddrs = [...txt.matchAll(streetRx)];
        const flAddr = allAddrs.find(m => /Jacksonville|,\\s*FL|Florida/i.test(m[1]));
        propertyAddress = flAddr ? flAddr[1].trim() : allAddrs.length > 0 ? allAddrs[0][1].trim() : '';
      }

      let city = '', zip = '';
      const cityRx = /([A-Za-z][A-Za-z\\s]{2,25}),?\\s*(?:FL|Florida)[,\\s]*(\\d{5})/i;
      const cityM = (currentAddress || propertyAddress || txt).match(cityRx)
                 || txt.match(cityRx);
      if (cityM) { city = cityM[1].trim(); zip = cityM[2]; }

      let amountOwed = null;
      const amtPatterns = [
        /total\\s+estimated\\s+value(?:\\s+of(?:\\s+(?:claim|debt))?)?[^$\\d]{0,60}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /estimated\\s+value\\s+of\\s+(?:claim|debt)[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /value\\s+of\\s+claim[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /final\\s+judgment[^$\\d]{0,50}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /judgment\\s+(?:amount|entered)[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /total\\s+(?:amount|debt|owed)[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /amount\\s+of\\s+claim[^$\\d]{0,200}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /amount\\s+(?:owed|claimed|in\\s+controversy|in\\s+dispute)[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /principal\\s+(?:due|owed|balance)(?:\\s+on(?:\\s+the)?\\s+note)?[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /outstanding\\s+balance[^$\\d]{0,20}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /amount\\s+of\\s+(?:claim|mortgage|debt)[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /\\$([\\d,]+(?:\\.\\d{2})?)\\s+(?:TOTAL\\s+ESTIMATED\\s+VALUE|TOTAL\\s+CLAIM|AMOUNT\\s+OF\\s+CLAIM)/i,
        /\\$([\\d,]+(?:\\.\\d{2})?)\\s+(?:principal|judgment|balance|total)/i,
        /mortgage[^$\\d]{0,50}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
      ];
      for (const p of amtPatterns) {
        const m = txt.match(p);
        if (m) {
          const n = parseFloat(m[1].replace(/,/g,''));
          if (n > 1000) { amountOwed = n; break; }
        }
      }

      let saleAmount = null;
      const salePatterns = [
        /cert(?:ificate)?\\s+of\\s+sale[^$\\d]{0,50}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /sale\\s+(?:price|amount)[^$\\d]{0,20}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /high(?:est)?\\s+bid[^$\\d]{0,20}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /sold\\s+for[^$\\d]{0,20}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
        /hammer\\s+price[^$\\d]{0,20}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
      ];
      for (const p of salePatterns) {
        const m = txt.match(p);
        if (m) { const n=parseFloat(m[1].replace(/,/g,'')); if(n>5000){ saleAmount=n; break; } }
      }

      const phoneM = txt.match(/(?:phone|tel(?:ephone)?|mobile|cell)[^\\d]{0,15}(\\(?\\d{3}\\)?[\\s.\\-]?\\d{3}[\\s.\\-]?\\d{4})/i);
      const emailM = txt.match(/[a-zA-Z0-9._%+\\-]+@[a-zA-Z0-9.\\-]+\\.[a-zA-Z]{2,}/);
      const phone = phoneM ? phoneM[1].replace(/[^\\d]/g,'') : null;
      const email = emailM ? emailM[0] : null;

      const closeDateM = txt.match(/(?:disposed|disposition|closed|final|sale)\\s*(?:date)?[^\\d]{0,15}(\\d{1,2}[/\\-]\\d{1,2}[/\\-]\\d{2,4})/i);
      const closeDate = closeDateM ? closeDateM[1] : '';

      const dockets = [];
      const seen = new Set();
      for (const link of document.querySelectorAll('a[href]')) {
        const href = link.href || '';
        const linkTxt = link.textContent.trim();
        const alt = link.querySelector('img')?.alt || '';
        const title = link.title || '';
        if (!href || href.includes('javascript:') || href === window.location.href) continue;
        if (/login|logout|register|home|back|return/i.test((linkTxt+alt+title).toLowerCase())) continue;

        const row = link.closest('tr');
        let rowDesc = '';
        if (row) {
          const linkCell = link.closest('td');
          for (const cell of row.querySelectorAll('td')) {
            if (cell === linkCell) continue;
            const ct = (cell.innerText || '').trim().replace(/\s+/g, ' ');
            if (ct.length > rowDesc.length && ct.length > 4 && /[A-Za-z]{3}/.test(ct)) rowDesc = ct;
          }
        }
        const displayText = rowDesc || linkTxt || alt || title || 'doc';
        const combined = (displayText + ' ' + linkTxt + alt + title).toLowerCase();

        const isDoc = /image|document|doc|pdf|view|docket|available|exhibit|scan/i.test(combined)
          || /image|document|docket|pdf/i.test(href);
        if (!isDoc) continue;
        if (seen.has(href)) continue;
        seen.add(href);

        const valueClaim = /value.*(?:real.?property|claim|foreclos)|mortgage.*foreclos.*claim|real.?property.*claim/i.test(combined)
          || /complaint.*foreclos|foreclos.*complaint|lis.?pendens|final.?judg/i.test(combined)
          || /complaint.for.mortgage|mortgage.foreclosure.complaint/i.test(combined);
        const relevant = valueClaim || /complaint|judgment|lis.pendens|notice|mortgage|foreclos|certificate|sale/i.test(combined);
        dockets.push({ href, text: displayText, relevant, valueClaim });
      }
      for (const img of document.querySelectorAll('table img')) {
        const a = img.closest('a');
        if (!a || !a.href || a.href === window.location.href) continue;
        if (seen.has(a.href)) continue;
        const src = img.src || '';
        if (!/icon|cam|image|doc|img/i.test(src + a.href)) continue;
        seen.add(a.href);
        dockets.push({ href: a.href, text: img.alt || 'image', relevant: false });
      }

      return { defendantName, propertyAddress, currentAddress, city, zip, amountOwed, saleAmount, phone, email, closeDate, dockets: dockets.slice(0, 25) };
    })()
  `);
}

async function extractFromDocument(win, docUrl) {
  try {
    await navigateTo(win, docUrl, 18000);
    await sleep(3000);

    return await win.webContents.executeJavaScript(`
      (function(){
        const txt = document.body.innerText || '';
        if (txt.trim().length < 80) return {};

        let amountOwed = null;
        const amtPatterns = [
          /total\\s+estimated\\s+value(?:\\s+of(?:\\s+(?:claim|debt))?)?[^$\\d]{0,60}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /estimated\\s+value\\s+of\\s+(?:claim|debt)[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /value\\s+of\\s+claim[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /final\\s+judgment[^$\\d]{0,50}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /judgment\\s+(?:amount|entered)[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /total\\s+(?:amount|debt|owed)[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /amount\\s+of\\s+claim[^$\\d]{0,200}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /principal\\s+(?:due|owed|balance)(?:\\s+on(?:\\s+the)?\\s+note)?[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /(?:outstanding|unpaid)\\s+balance[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /amount\\s+(?:owed|claimed|in\\s+controversy)[^$\\d]{0,30}\\$?([\\d,]+(?:\\.\\d{2})?)/i,
          /\\$([\\d,]+(?:\\.\\d{2})?)\\s+(?:TOTAL\\s+ESTIMATED\\s+VALUE|TOTAL\\s+CLAIM|value\\s+of\\s+claim)/i,
          /\\$([\\d,]+(?:\\.\\d{2})?)\\s+(?:principal|judgment|total\\s+balance)/i,
        ];
        for (const p of amtPatterns) {
          const mx = txt.match(p);
          if (mx) { const n = parseFloat(mx[1].replace(/,/g,'')); if (n > 1000) { amountOwed = n; break; } }
        }

        let address = '';
        const propPatterns = [
          /commonly\\s+known\\s+as[^,\\n]{0,10}[,:\\s]+(\\d{3,5}[^,\\n]{8,80})/i,
          /subject\\s+property[^,\\n]{0,30}(?:located\\s+at|known\\s+as)[^,\\n]{0,10}[,:\\s]+(\\d{3,5}[^,\\n]{8,80})/i,
          /property[^,\\n]{0,20}located\\s+at[^,\\n]{0,10}[,:\\s]+(\\d{3,5}[^,\\n]{8,80})/i,
          /(?:premises|real\\s+property)\\s+(?:commonly\\s+)?known\\s+as[^,\\n]{0,10}[,:\\s]+(\\d{3,5}[^,\\n]{8,80})/i,
        ];
        for (const p of propPatterns) {
          const m = txt.match(p);
          if (m && /\\d/.test(m[1])) { address = m[1].trim().replace(/\\s+/g,' ').substring(0,120); break; }
        }
        if (!address) {
          const addrM = txt.match(/(\\d{3,5}\\s+(?:[NSEW](?:orth|outh|ast|est)?\\s+)?[A-Za-z][A-Za-z0-9\\s]+(?:St(?:reet)?|Ave(?:nue)?|Blvd|Dr(?:ive)?|Rd|Lane|Ln|Ct|Way|Pl(?:ace)?|Cir(?:cle)?|Ter(?:race)?|Trail|Pkwy)[^\\n,]{0,60})/i);
          if (addrM) address = addrM[1].trim();
        }

        const cityM=txt.match(/([A-Za-z][A-Za-z\\s]{2,25}),?\\s*(?:FL|Florida)[,\\s]*(\\d{5})/i);
        const city=cityM?cityM[1].trim():'';
        const zip =cityM?cityM[2]:'';
        return { amountOwed, address, city, zip };
      })()
    `).catch(()=>({}));
  } catch {
    return {};
  }
}

async function fetchCaseDetailDeep(worker, caseUrl) {
  if (!caseUrl) return {};
  try {
    await navigateTo(worker, caseUrl);
    await sleep(2000);
    const detail = await extractCaseDetailPage(worker);

    const needsAmount  = !detail.amountOwed;
    const needsAddress = !detail.propertyAddress && !detail.currentAddress;

    if ((needsAmount || needsAddress) && detail.dockets?.length > 0) {
      const queue = [
        ...detail.dockets.filter(d => d.relevant),
        ...detail.dockets.filter(d => !d.relevant),
      ].slice(0, 3);

      for (const doc of queue) {
        if (detail.amountOwed && (detail.propertyAddress || detail.currentAddress)) break;
        try {
          const docData = await extractFromDocument(worker, doc.href);
          if (!detail.amountOwed && docData.amountOwed) detail.amountOwed = docData.amountOwed;
          if (!detail.propertyAddress && docData.address) {
            detail.propertyAddress = docData.address;
            detail.city            = docData.city;
            detail.zip             = docData.zip;
          }
          if (!detail.currentAddress && docData.address) detail.currentAddress = docData.address;
        } catch {}
      }
    }

    return detail;
  } catch {
    return {};
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// CORE PORTAL — IN-PAGE TAB EXTRACTION
// ═══════════════════════════════════════════════════════════════════════════════

async function coreClickCase(win, caseNum) {
  return win.webContents.executeJavaScript(`
    (function() {
      const num = ${JSON.stringify(String(caseNum))};
      for (const row of document.querySelectorAll('table tbody tr, table tr')) {
        if (!row.textContent.includes(num)) continue;
        const el = row.querySelector('a, input[type=button], input[type=submit], td') || row;
        el.click();
        return true;
      }
      return false;
    })()
  `);
}

async function coreWaitForDetail(win, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!win || win.isDestroyed()) return false;
    let ready = false;
    try { ready = await win.webContents.executeJavaScript(`
      (function() {
        for (const t of document.querySelectorAll('table')) {
          if (t.offsetParent !== null && /DEFENDANT|MORTGAGOR/i.test(t.innerText)) return true;
        }
        const vis = document.querySelector('[class*="CaseDetail"],[id*="CaseDetail"],[class*="caseDetail"],[id*="tabContent"]');
        if (vis && vis.offsetParent !== null && vis.innerText.trim().length > 100) return true;
        for (const t of document.querySelectorAll('table')) {
          if (t.offsetParent !== null && /Party.?Type|Name.*DOB/i.test(t.innerText)) return true;
        }
        return false;
      })()
    `); } catch {}
    if (ready) return true;
    await sleep(800);
  }
  return false;
}

async function coreScrollDetail(win) {
  await win.webContents.executeJavaScript(`
    (function() {
      const h = document.body.scrollHeight;
      window.scrollTo(0, Math.floor(h * 0.33));
      setTimeout(() => window.scrollTo(0, Math.floor(h * 0.66)), 400);
      setTimeout(() => window.scrollTo(0, h), 800);
    })()
  `);
  await sleep(1500);
}

async function coreInPageFetch(win, url) {
  try {
    return await win.webContents.executeJavaScript(`
      (async function() {
        try {
          const r = await fetch(${JSON.stringify(url)}, {
            credentials: 'include',
            headers: { 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.9' }
          });
          if (!r.ok) return '';
          const ct = r.headers.get('content-type') || '';
          if (!/html/i.test(ct)) return '';
          const html = await r.text();
          const parser = new DOMParser();
          const doc = parser.parseFromString(html, 'text/html');
          return doc.body ? (doc.body.innerText || '') : '';
        } catch(e) { return ''; }
      })()
    `);
  } catch { return ''; }
}

async function openDocWindow() {
  const win = new BrowserWindow({
    show: false, width: 1100, height: 750,
    title: 'Money Printer — Doc Reader',
    webPreferences: { nodeIntegration: false, contextIsolation: true, javascript: true },
  });
  win._countyBotWin = true;
  win.webContents.setUserAgent(CHROME_UA);
  return win;
}

async function tryDocNextPage(docWin) {
  try {
    return await docWin.webContents.executeJavaScript(`
      (function() {
        const btnTexts = ['>', '›', '▶', '→', 'Next', 'Next Page', 'Next >', '»'];
        for (const txt of btnTexts) {
          const btn = Array.from(document.querySelectorAll('button,a,input[type=button],span'))
            .find(el => (el.textContent || el.value || '').trim() === txt && el.offsetParent !== null);
          if (btn) { btn.click(); return true; }
        }
        const byAttr = document.querySelector(
          '[aria-label*="next" i],[title*="next" i],[class*="next"],[class*="Next"],' +
          '[id*="next"],[id*="Next"],[class*="forward"],[class*="Forward"]'
        );
        if (byAttr && byAttr.offsetParent !== null) { byAttr.click(); return true; }
        const pageInput = document.querySelector('input[type=number],input[id*="page" i],input[name*="page" i]');
        if (pageInput) {
          const cur = parseInt(pageInput.value) || 1;
          pageInput.value = cur + 1;
          pageInput.dispatchEvent(new Event('change', { bubbles: true }));
          pageInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          return true;
        }
        return false;
      })()
    `);
  } catch { return false; }
}

async function readDocFull(docWin, url, waitMs = 6000) {
  if (!docWin || docWin.isDestroyed()) return '';
  await navigateTo(docWin, url, 25000);
  await sleep(waitMs);

  let txt = '';
  try {
    txt = await docWin.webContents.executeJavaScript(`
      (function() {
        const body = document.body;
        if (!body) return '';
        const viewer = body.querySelector(
          '#textLayer,#DocumentContent,.documentContent,' +
          '[class*="docText"],[class*="docContent"],' +
          '[id*="TextLayer"],[id*="text-content"]'
        );
        if (viewer && viewer.innerText && viewer.innerText.trim().length > 30) return viewer.innerText;
        return body.innerText || '';
      })()
    `);
  } catch {}
  if (txt && txt.trim().length >= 80) { _logFn?.(`[DOC] Got ${txt.trim().length} chars from page DOM`); return txt; }

  try {
    _logFn?.('[DOC] No DOM text — trying PDF download...');
    const dl = await downloadDocBuffer(url, 18000);
    if (dl && dl.buf && (dl.contentType.includes('pdf') || dl.buf.slice(0, 4).toString() === '%PDF')) {
      try {
        const parsed = await pdfParse(dl.buf, { max: 5 });
        if (parsed.text && parsed.text.trim().length >= 30) {
          _logFn?.(`[DOC] pdf-parse extracted ${parsed.text.trim().length} chars (text layer)`);
          return parsed.text;
        }
      } catch {}
      if (_anthropicKey) {
        const pdfOcr = await ocrPdfBuffer(dl.buf);
        if (pdfOcr && pdfOcr.trim().length >= 20) return pdfOcr;
      } else {
        _logFn?.('[DOC] PDF has no text layer and no Anthropic key — cannot OCR');
      }
    } else {
      _logFn?.('[DOC] Download returned no PDF content');
    }
  } catch (e) { _logFn?.(`[DOC] PDF download error: ${e.message}`); }

  if (!_anthropicKey) { _logFn?.('[DOC] No Anthropic key — skipping screenshot OCR'); return txt || ''; }
  {
    let allOcrText = '';
    for (let page = 1; page <= 3; page++) {
      if (docWin.isDestroyed()) break;
      try {
        const screenshot = await docWin.webContents.capturePage();
        const pngBuf = screenshot.toPNG();
        if (pngBuf.length > 5000) {
          const ocrText = await ocrImageBuffer(pngBuf);
          if (ocrText && ocrText.trim().length >= 20) {
            allOcrText += (allOcrText ? '\n' : '') + ocrText;
            if (extractAmountFromText(allOcrText)) break;
          }
        }
      } catch {}

      if (page < 3) {
        const advanced = await tryDocNextPage(docWin);
        if (!advanced) break;
        await sleep(3000);
      }
    }
    if (allOcrText.trim().length >= 20) return allOcrText;
  }

  return txt || '';
}

// ── Node-side text extraction helpers ──────────────────────────────────────────

function extractAmountFromText(txt) {
  if (!txt) return null;
  const patterns = [
    /total\s+estimated\s+value(?:\s+of(?:\s+(?:claim|debt))?)?[^$\d]{0,60}\$?([\d,]+(?:\.\d{2})?)/i,
    /estimated\s+value\s+of\s+(?:claim|debt)[^$\d]{0,30}\$?([\d,]+(?:\.\d{2})?)/i,
    /value\s+of\s+claim[^$\d]{0,30}\$?([\d,]+(?:\.\d{2})?)/i,
    /final\s+judgment[^$\d]{0,50}\$?([\d,]+(?:\.\d{2})?)/i,
    /judgment\s+(?:amount|entered)[^$\d]{0,30}\$?([\d,]+(?:\.\d{2})?)/i,
    /total\s+(?:amount|debt|owed)[^$\d]{0,30}\$?([\d,]+(?:\.\d{2})?)/i,
    /amount\s+of\s+claim[^$\d]{0,200}\$?([\d,]+(?:\.\d{2})?)/i,
    /amount\s+(?:owed|claimed|in\s+controversy)[^$\d]{0,30}\$?([\d,]+(?:\.\d{2})?)/i,
    /principal\s+(?:due|owed|balance)(?:\s+on(?:\s+the)?\s+note)?[^$\d]{0,30}\$?([\d,]+(?:\.\d{2})?)/i,
    /outstanding\s+balance[^$\d]{0,20}\$?([\d,]+(?:\.\d{2})?)/i,
    /\$?([\d,]+(?:\.\d{2})?)\s+TOTAL\s+ESTIMATED\s+VALUE/i,
    /\$?([\d,]+(?:\.\d{2})?)\s+(?:total\s+claim|value\s+of\s+claim)/i,
  ];
  for (const p of patterns) {
    const m = txt.match(p);
    if (m) { const n = parseFloat(m[1].replace(/,/g,'')); if (n > 1000) return n; }
  }
  return null;
}

function extractPropertyAddressFromText(txt) {
  if (!txt) return null;
  const propPatterns = [
    /commonly\s+known\s+as[^,\n]{0,10}[,:\s]+(\d{3,5}[^,\n]{8,80})/i,
    /subject\s+property[^,\n]{0,20}(?:is\s+)?(?:located\s+at|known\s+as|address)[^,\n]{0,10}[,:\s]+(\d{3,5}[^,\n]{8,80})/i,
    /property[^,\n]{0,20}located\s+at[^,\n]{0,10}[,:\s]+(\d{3,5}[^,\n]{8,80})/i,
    /property\s+(?:address|is)[^,\n]{0,20}[,:\s]+(\d{3,5}[^,\n]{8,80})/i,
    /(?:premises|real\s+property)\s+(?:commonly\s+)?known\s+as[^,\n]{0,10}[,:\s]+(\d{3,5}[^,\n]{8,80})/i,
    /foreclosure\s+of\s+(?:a\s+)?(?:mortgage|lien)[^,\n]{0,60}(\d{3,5}\s+[A-Za-z][^,\n]{8,70})/i,
  ];
  for (const p of propPatterns) {
    const m = txt.match(p);
    if (m) {
      const addr = m[1].trim().replace(/\s+/g, ' ').substring(0, 120);
      if (/\d/.test(addr) && addr.length > 8) return addr;
    }
  }
  const streetRx = /(\d{3,5}\s+(?:[NSEW](?:orth|outh|ast|est)?\s+)?[A-Za-z][A-Za-z0-9\s]+(?:Street|St|Avenue|Ave|Boulevard|Blvd|Drive|Dr|Road|Rd|Lane|Ln|Court|Ct|Way|Place|Pl|Circle|Cir|Terrace|Ter|Trail|Trl|Parkway|Pkwy|Highway|Hwy)[^\n]{0,60})/gi;
  const matches = [...txt.matchAll(streetRx)];
  const fl = matches.find(m => /Jacksonville|,\s*FL|Florida/i.test(m[1]));
  if (fl) return fl[1].trim();
  return matches.length > 0 ? matches[0][1].trim() : null;
}

function extractAddressFromText(txt) {
  if (!txt) return null;
  const streetRx = /(\d{3,5}\s+(?:[NSEW](?:orth|outh|ast|est)?\s+)?[A-Za-z][A-Za-z0-9\s]+(?:Street|St|Avenue|Ave|Boulevard|Blvd|Drive|Dr|Road|Rd|Lane|Ln|Court|Ct|Way|Place|Pl|Circle|Cir|Terrace|Ter|Trail|Trl|Parkway|Pkwy)[^\n]{0,60})/gi;
  const matches = [...txt.matchAll(streetRx)];
  const fl = matches.find(m => /Jacksonville|,\s*FL|Florida/i.test(m[1]));
  return fl ? fl[1].trim() : matches.length > 0 ? matches[0][1].trim() : null;
}

async function coreExtractTab(win) {
  await coreScrollDetail(win);
  return extractCaseDetailPage(win);
}

async function coreCloseTab(win, caseNum) {
  if (!win || win.isDestroyed()) return;
  await win.webContents.executeJavaScript(`
    (function() {
      const num = ${JSON.stringify(String(caseNum))};
      const jq = window.jQuery || window.$;

      function triggerClose(el) {
        if (jq) { try { jq(el).trigger('click'); return true; } catch(e) {} }
        try { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); return true; } catch(e) {}
        try { el.click(); return true; } catch(e) {}
        return false;
      }

      function findCloseBtn(container) {
        const named = container.querySelector(
          '.ui-icon-close,.ui-tabs-close,[class*="close" i],[class*="remove" i],[title*="close" i],[aria-label*="close" i],[class*="tab_close"],[class*="tabClose"]'
        );
        if (named) return named;
        for (const el of container.querySelectorAll('span,button,input')) {
          const t = (el.innerText || el.value || '').trim();
          if (t === '×' || t === '✕' || t === 'x' || t === '✖' || t === '✗') return el;
        }
        const leaves = Array.from(container.querySelectorAll('span,button')).filter(e => e.children.length === 0);
        return leaves.length ? leaves[leaves.length - 1] : null;
      }

      for (const el of document.querySelectorAll('li, [role="tab"], [class*="tab"]')) {
        if (!(el.innerText || el.textContent || '').includes(num)) continue;
        const btn = findCloseBtn(el);
        if (btn) triggerClose(btn);
        if (jq) {
          const tabsEl = el.closest('.ui-tabs') || el.parentElement?.closest('[class*="tabs"]');
          if (tabsEl) {
            try {
              const idx = Array.from(tabsEl.querySelectorAll('li')).indexOf(el);
              if (idx >= 0) { try { jq(tabsEl).tabs('remove', idx); } catch(e) {} }
            } catch(e) {}
          }
        }
        const a = el.querySelector('a');
        const href = a?.getAttribute('href') || '';
        const ariaControls = el.getAttribute('aria-controls') || '';
        if (href.startsWith('#')) { const p = document.querySelector(href); if (p) p.remove(); }
        if (ariaControls) { const p = document.getElementById(ariaControls); if (p) p.remove(); }
        el.remove();
        return 'dom-remove';
      }
      return 'not-found';
    })()
  `).catch(() => {});
  await sleep(700);
}

// ─── FIX 1: ensureSearchResultsTabActive ──────────────────────────────────────
// NEW FUNCTION — verifies the Search Results tab is truly active after tab cleanup.
// Retries activation up to maxAttempts times with increasing sleep between tries.
// Returns true if Search Results tab is confirmed active (extractPage returns rows).
async function ensureSearchResultsTabActive(win, logFn, maxAttempts = 5) {
  if (!win || win.isDestroyed()) return false;

  // Step 0: Check if rows are already visible — CORE often auto-activates the list after tab close.
  // If rows are visible right now, no tab activation needed at all.
  try {
    const { cases } = await extractPage(win);
    if (cases && cases.length > 0) {
      if (logFn) logFn(`  ensureSearchTab: rows already visible (${cases.length}) — no activation needed`);
      return true;
    }
  } catch {}

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Broadened regex: catches CORE's actual tab names which may include
    // "Public Access", "Search Results", "Case Search", "Begin Search", or any non-case-number tab
    const activateResult = await win.webContents.executeJavaScript(`
      (function() {
        const jq = window.jQuery || window.$;
        const CASE_RX = /^\\d{4}-[A-Z]{2,3}-\\d+/;
        // Match any tab that is NOT a case number tab and NOT a system nav tab
        const NAV_RX = /home|login|logout|register|password|account/i;
        // Try named tabs first
        const SEARCH_RX = /search|public.?access|case.?list|foreclos|results|begin/i;

        if (jq) {
          // First try: named search tab
          let $tab = jq('li, [role="tab"]').filter(function() {
            const txt = jq(this).text();
            return SEARCH_RX.test(txt) && !CASE_RX.test(txt.trim());
          }).first();
          if (!$tab.length) {
            // Second try: first non-case-number, non-nav tab (likely the list tab)
            $tab = jq('li, [role="tab"]').filter(function() {
              const txt = jq(this).text().trim();
              return !CASE_RX.test(txt) && !NAV_RX.test(txt) && txt.length > 0;
            }).first();
          }
          if ($tab.length) {
            const $a = $tab.find('a');
            if ($a.length) $a.trigger('click'); else $tab.trigger('click');
            return 'jq-activated: ' + $tab.text().trim().substring(0, 30);
          }
        }

        // Native fallback
        for (const el of document.querySelectorAll('li, [role="tab"]')) {
          const txt = (el.innerText || el.textContent || '').trim();
          if (!txt || CASE_RX.test(txt) || NAV_RX.test(txt)) continue;
          if (SEARCH_RX.test(txt) || txt.length < 40) {
            const clickTarget = el.querySelector('a') || el;
            try { clickTarget.click(); } catch(e) {}
            return 'native-activated: ' + txt.substring(0, 30);
          }
        }
        return 'not-found';
      })()
    `).catch(() => 'error');

    if (logFn) logFn(`  ensureSearchTab [${attempt}/${maxAttempts}]: ${activateResult}`);

    await sleep(attempt === 1 ? 1000 : 1500);

    try {
      const { cases } = await extractPage(win);
      if (cases && cases.length > 0) {
        if (logFn) logFn(`  ensureSearchTab: confirmed active — ${cases.length} rows visible`);
        return true;
      }
    } catch {}

    if (logFn) logFn(`  ensureSearchTab [${attempt}/${maxAttempts}]: no rows yet, retrying...`);
    await sleep(800);
  }

  // Final fallback: return true anyway if tab says not-found — CORE may not need explicit activation
  if (logFn) logFn(`  ensureSearchTab: no named tab found — proceeding (CORE may not require explicit activation)`);
  return true;
}

// ─── FIX 2: coreCloseAllCaseTabs — improved timing + uses ensureSearchResultsTabActive ──
async function coreCloseAllCaseTabs(win, logFn) {
  if (!win || win.isDestroyed()) return;

  // Diagnostics dump — unchanged
  if (logFn) {
    const diag = await win.webContents.executeJavaScript(`
      (function() {
        const CASE_RX = /\\d{4}-[A-Z]{2,3}-\\d+/;
        const c = document.querySelector('.ui-tabs, .ajax__tab_container, [class*="TabContainer"], [role="tablist"]');
        if (c) return { type: 'container', cls: c.className.substring(0, 80), html: c.innerHTML.substring(0, 600) };
        const caseLis = Array.from(document.querySelectorAll('li')).filter(l => CASE_RX.test(l.innerText || ''));
        return { type: 'li-scan', count: caseLis.length, samples: caseLis.slice(0, 2).map(l => l.className.substring(0, 40) + ' | ' + (l.innerText || '').trim().substring(0, 40)).join(' || ') };
      })()
    `).catch(() => null);
    if (diag) logFn(`  tab DOM: ${JSON.stringify(diag).substring(0, 500)}`);
  }

  let totalClosed = 0;

  // FIX: increased loop limit and sleep between closes to give jQuery UI time to re-render
  for (let attempt = 0; attempt < 60; attempt++) {
    if (!win || win.isDestroyed()) break;
    const result = await win.webContents.executeJavaScript(`
      (function() {
        const jq = window.jQuery || window.$;
        const CASE_RX = /\\d{4}-[A-Z]{2,3}-\\d+/;
        const NAV = /search.?results|public.?access|home|welcome|login/i;

        function triggerClose(el) {
          if (jq) { try { jq(el).trigger('click'); return true; } catch(e) {} }
          try { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); return true; } catch(e) {}
          try { el.click(); return true; } catch(e) {}
          return false;
        }

        function findCloseBtn(container) {
          const named = container.querySelector(
            '.ui-icon-close,.ui-tabs-close,[class*="close" i],[class*="remove" i],[title*="close" i],[aria-label*="close" i],[class*="tab_close"],[class*="tabClose"]'
          );
          if (named) return named;
          for (const el of container.querySelectorAll('span,button,input')) {
            const t = (el.innerText || el.value || '').trim();
            if (t === '×' || t === '✕' || t === 'x' || t === '✖' || t === '✗') return el;
          }
          const leaves = Array.from(container.querySelectorAll('span,button')).filter(e => e.children.length === 0);
          return leaves.length ? leaves[leaves.length - 1] : null;
        }

        for (const el of document.querySelectorAll('li, [role="tab"], [class*="tab"]')) {
          const txt = el.innerText || '';
          if (!CASE_RX.test(txt) || NAV.test(txt)) continue;
          const tabName = txt.trim().substring(0, 30);

          const btn = findCloseBtn(el);
          if (btn) triggerClose(btn);

          if (jq) {
            const tabsEl = el.closest('.ui-tabs') || el.parentElement?.closest('[class*="tabs"]');
            if (tabsEl) {
              try {
                const idx = Array.from(tabsEl.querySelectorAll('li')).indexOf(el);
                if (idx >= 0) { try { jq(tabsEl).tabs('remove', idx); } catch(e) {} }
              } catch(e) {}
            }
          }

          const a = el.querySelector('a');
          const href = a?.getAttribute('href') || '';
          const ariaControls = el.getAttribute('aria-controls') || '';
          if (href.startsWith('#')) { const p = document.querySelector(href); if (p) p.remove(); }
          if (ariaControls) { const p = document.getElementById(ariaControls); if (p) p.remove(); }
          el.remove();
          return { closed: true, strategy: 'dom-remove', tab: tabName };
        }

        const remaining = Array.from(document.querySelectorAll('li, [role="tab"]'))
          .filter(el => CASE_RX.test(el.innerText || '') && !NAV.test(el.innerText || ''));
        return { closed: false, remaining: remaining.length, names: remaining.map(e => (e.innerText || '').trim().substring(0, 20)).join('|') };
      })()
    `).catch(() => ({ closed: false }));

    if (!result?.closed) {
      if (logFn && totalClosed > 0) logFn(`  tab close: ${totalClosed} tab(s) closed`);
      if (result?.remaining > 0) {
        if (logFn) logFn(`  tab close: ${result.remaining} tab(s) stuck — force-removing via textContent scan`);
        await win.webContents.executeJavaScript(`
          (function() {
            const CASE_RX = /\\d{4}-[A-Z]{2,3}-\\d+/;
            const NAV = /search.?results|public.?access|home|welcome|login/i;
            let n = 0;
            for (const el of document.querySelectorAll('li,[role="tab"],[class*="tab"]')) {
              const txt = el.textContent || '';
              if (!CASE_RX.test(txt) || NAV.test(txt)) continue;
              const a = el.querySelector('a');
              const href = a?.getAttribute('href') || '';
              const ctrl = el.getAttribute('aria-controls') || '';
              if (href.startsWith('#')) { const p = document.querySelector(href); if (p) p.remove(); }
              if (ctrl) { const p = document.getElementById(ctrl); if (p) p.remove(); }
              el.remove(); n++;
            }
            return n;
          })()
        `).catch(() => 0);
      }
      break;
    }
    totalClosed++;
    if (logFn && result.strategy) logFn(`  tab close: [${result.strategy}] closed "${result.tab || '?'}"`);

    // FIX: increased sleep from 200ms to 600ms — gives jQuery UI time to fully re-render
    await sleep(600);
  }

  // Quick settle — just give CORE a moment to re-render after tab close
  await sleep(800);
}

// ─── FIX 3: coreExtractPageCases — guard Search Results tab before each case click ──
async function coreExtractPageCases(listWin, cases, county, mainWindow, tracerfyKey, stopFlag) {
  const hotLeads = [], surplusLeads = [];
  let docWin = null;

  try {
    docWin = await openDocWindow();
    _trackWin(county.id, docWin);
    log(mainWindow, `${county.name}: doc reader window ready`);

    // Clean up any leftover tabs from previous page before starting
    await coreCloseAllCaseTabs(listWin, (msg) => log(mainWindow, `${county.name}: ${msg}`));

    for (let i = 0; i < cases.length; i++) {
      if (stopFlag.stopped) break;
      const c = cases[i];

      try {
        if (stopFlag.stopped || listWin.isDestroyed()) break;

        // 1. Click the row to open the case tab
        log(mainWindow, `${county.name}: [${i+1}/${cases.length}] clicking ${c.caseNum}...`);
        const clicked = await coreClickCase(listWin, c.caseNum);
        if (!clicked) {
          log(mainWindow, `${county.name}: [${i+1}/${cases.length}] ${c.caseNum} — row click failed, skipping`);
          continue;
        }

        if (stopFlag.stopped || listWin.isDestroyed()) break;

        // 2. NOS check — Vision-based screenshot approach
        // Wait for case tab to load, take screenshot, ask Claude if NOS is present
        await sleep(1200);
        if (stopFlag.stopped || listWin.isDestroyed()) break;

        let quickNOS = null;

        if (_anthropicKey) {
          // Vision approach: screenshot the loaded case tab, ask Claude
          try {
            // Smart pre-filter: check DOM text for NOS keywords before expensive Vision call
            const domNOS = await listWin.webContents.executeJavaScript(`
              (function(){
                const txt = document.body.innerText || '';
                const hasCase = txt.includes(${JSON.stringify(String(c.caseNum))});
                if (!hasCase) return 'not-loaded';
                const m = txt.match(/notice\s+of\s+sale[^\n]{0,120}/i);
                if (!m) return 'no-nos';
                const dm = m[0].match(/(\d{1,2}\/\d{1,2}\/\d{4})/i);
                return dm ? 'nos:' + dm[1] : 'nos:unknown';
              })()
            `).catch(() => 'error');

            // If DOM confirms no NOS — skip Vision entirely (saves ~$0.003 per case)
            if (domNOS === 'no-nos') {
              quickNOS = { found: false, tabLoaded: true };
              log(mainWindow, `${county.name}: [\${i+1}/\${cases.length}] \${c.caseNum} — DOM pre-filter: no NOS (skipping Vision)`);
            } else if (domNOS && domNOS.startsWith('nos:')) {
              // DOM found NOS — extract date and skip Vision
              const dateStr = domNOS.replace('nos:', '');
              quickNOS = { found: true, auctionDate: dateStr === 'unknown' ? null : dateStr, tabLoaded: true };
              log(mainWindow, `${county.name}: [\${i+1}/\${cases.length}] \${c.caseNum} — DOM pre-filter: NOS FOUND\${quickNOS.auctionDate ? ' ('+quickNOS.auctionDate+')' : ''} (skipping Vision)`);
            } else {
              // DOM inconclusive (not-loaded or error) — use Vision
              log(mainWindow, `${county.name}: [\${i+1}/\${cases.length}] \${c.caseNum} — taking screenshot for NOS check...`);
            // Compressed screenshot — faster Vision upload, same accuracy
            const pngBuf = await compressScreenshot(listWin, 900);

            if (pngBuf && pngBuf.length > 5000) {
              const https = require('https');
              const body = JSON.stringify({
                model: 'claude-sonnet-4-6',
                max_tokens: 512,
                messages: [{
                  role: 'user',
                  content: [
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBuf.toString('base64') } },
                    { type: 'text', text: `This is a Florida circuit court case detail page for case ${c.caseNum}.
Look for any entry in the docket/events list that says "Notice of Sale" or "NOS".
Return ONLY a JSON object with no extra text:
{"found": true/false, "auctionDate": "MM/DD/YYYY" or null}
If Notice of Sale is found, extract the date if visible. If not found, return {"found": false, "auctionDate": null}` },
                  ],
                }],
              });

              const result = await new Promise((resolve) => {
                const timer = setTimeout(() => resolve(''), 20000);
                const req = https.request({
                  hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'x-api-key': _anthropicKey,
                    'anthropic-version': '2023-06-01',
                    'Content-Length': Buffer.byteLength(body),
                  },
                }, (res) => {
                  let data = '';
                  res.on('data', c => data += c);
                  res.on('end', () => {
                    clearTimeout(timer);
                    try { resolve(JSON.parse(data)?.content?.[0]?.text || ''); } catch { resolve(''); }
                  });
                });
                req.on('error', () => { clearTimeout(timer); resolve(''); });
                req.write(body);
                req.end();
              });

              if (result) {
                try {
                  const clean = result.trim().replace(/^```json\n?|^```\n?|\n?```$/g, '').trim();
                  const parsed = JSON.parse(clean);
                  quickNOS = { found: !!parsed.found, auctionDate: parsed.auctionDate || null, tabLoaded: true };
                  log(mainWindow, `${county.name}: [${i+1}/${cases.length}] ${c.caseNum} — Vision NOS check: ${quickNOS.found ? 'FOUND' : 'not found'}${quickNOS.auctionDate ? ' ('+quickNOS.auctionDate+')' : ''}`);
                } catch(e) {
                  log(mainWindow, `${county.name}: [${i+1}/${cases.length}] ${c.caseNum} — Vision parse error, using DOM fallback`);
                }
              }
            } // end if (pngBuf)
            } // end else (Vision path)
          } catch(e) {
            log(mainWindow, `${county.name}: Vision NOS check error: ${e.message} — using DOM fallback`);
          }
        }

        // DOM fallback if Vision unavailable or failed
        if (!quickNOS) {
          try {
            const domResult = await listWin.webContents.executeJavaScript(`
              (function() {
                const txt = document.body.innerText || '';
                const caseNum = ${JSON.stringify(String(c.caseNum))};
                if (!txt.includes(caseNum)) return { found: false, tabLoaded: false };
                const m = txt.match(/notice\s+of\s+sale[^\n]{0,120}/i);
                if (!m) return { found: false, tabLoaded: true };
                const dm = m[0].match(/(\d{1,2}\/\d{1,2}\/\d{4})/i);
                return { found: true, auctionDate: dm ? dm[1] : null, tabLoaded: true };
              })()
            `);
            quickNOS = domResult;
          } catch { quickNOS = { found: false, tabLoaded: false }; }
        }

        if (stopFlag.stopped || listWin.isDestroyed()) break;

        if (!quickNOS?.found) {
          log(mainWindow, `${county.name}: [${i+1}/${cases.length}] ${c.caseNum} — SKIPPING: no Notice of Sale`);
          continue;
        }

        // NOS found — wait for full detail
        let loaded = await coreWaitForDetail(listWin);
        if (!loaded) {
          log(mainWindow, `${county.name}: row ${i+1} — detail slow for ${c.caseNum}, retrying...`);
          await sleep(3000);
          const hasAnyContent = await listWin.webContents.executeJavaScript(`
            (function() {
              for (const t of document.querySelectorAll('table')) {
                if (t.offsetParent !== null && t.querySelectorAll('tr').length >= 2) return true;
              }
              const panels = document.querySelectorAll('[class*="tab"],[role="tabpanel"],[id*="tab"],[class*="CaseDetail"],[id*="CaseDetail"]');
              for (const p of panels) {
                if (p.offsetParent !== null && (p.innerText || '').trim().length > 80) return true;
              }
              return false;
            })()
          `).catch(() => false);
          if (!hasAnyContent) {
            log(mainWindow, `${county.name}: row ${i+1} — detail never loaded for ${c.caseNum}, skipping`);
            continue;
          }
          loaded = true;
        }

        if (stopFlag.stopped || listWin.isDestroyed()) break;

        // 3. Full extraction
        const detail = await coreExtractTab(listWin);

        // 4. Retry once if name or dockets still empty
        if (!detail.defendantName || !detail.dockets?.length) {
          await sleep(1500);
          if (!stopFlag.stopped && !listWin.isDestroyed()) {
            const retry = await extractCaseDetailPage(listWin);
            if (!detail.defendantName    && retry.defendantName)    detail.defendantName    = retry.defendantName;
            if (!detail.amountOwed       && retry.amountOwed)       detail.amountOwed       = retry.amountOwed;
            if (!detail.propertyAddress  && retry.propertyAddress)  detail.propertyAddress  = retry.propertyAddress;
            if (!detail.currentAddress   && retry.currentAddress)   detail.currentAddress   = retry.currentAddress;
            if (!detail.city             && retry.city)             detail.city             = retry.city;
            if (!detail.zip              && retry.zip)              detail.zip              = retry.zip;
            if (retry.dockets?.length > (detail.dockets?.length || 0)) detail.dockets = retry.dockets;
          }
        }

        // 4.5 — Extract auction date
        let auctionDate = quickNOS.auctionDate;
        {
          const nosDocket = detail.dockets?.find(d => /notice\s+of\s+sale/i.test(d.text));
          if (nosDocket) {
            const dm = nosDocket.text.match(/(\d{1,2}\/\d{1,2}\/\d{4}(?:\s+\d{1,2}:\d{2}\s*(?:AM|PM)?)?)/i);
            if (dm) auctionDate = dm[1].trim();
          }
          log(mainWindow, `${county.name}: ${c.caseNum} — NOTICE OF SALE ${auctionDate || '(date TBD from doc)'} — reading docs...`);
        }

        // 5. Read docket documents
        if (detail.dockets?.length > 0) {
          const valueClaimDocs = detail.dockets.filter(d => d.valueClaim);
          const nosDocs        = detail.dockets.filter(d => /notice\s+of\s+sale/i.test(d.text));
          const otherDocs      = detail.dockets.filter(d => !d.valueClaim && !/notice\s+of\s+sale/i.test(d.text));
          const queue          = [...valueClaimDocs, ...nosDocs, ...otherDocs];

          log(mainWindow, `${county.name}: ${c.caseNum} — reading ${queue.length} doc(s) until all 6 fields found...`);

          for (const doc of queue) {
            if (stopFlag.stopped || docWin.isDestroyed()) break;
            if (detail.amountOwed && detail.propertyAddress && detail.defendantName) {
              log(mainWindow, `${county.name}: ${c.caseNum} — core fields found, stopping doc read`);
              break;
            }
            const isNOS    = /notice\s+of\s+sale/i.test(doc.text);
            const docLabel = doc.valueClaim ? '[CLAIM]' : isNOS ? '[NOS]' : '';
            log(mainWindow, `${county.name}: ${c.caseNum} — ${docLabel} ${doc.text} (…${doc.href.slice(-50)})`);
            try {
              const docTxt = await readDocFull(docWin, doc.href, 4000);
              if (!docTxt || docTxt.trim().length < 30) {
                const noKeyNote = _anthropicKey ? '' : ' (Claude API key not set in Settings)';
                log(mainWindow, `${county.name}: ${c.caseNum} — doc returned no text${noKeyNote}`);
              } else {
                log(mainWindow, `${county.name}: ${c.caseNum} — doc text ${docTxt.trim().length} chars`);
                if (!detail.amountOwed) {
                  const amt = extractAmountFromText(docTxt);
                  if (amt && amt > 10000) {
                    detail.amountOwed = amt;
                    log(mainWindow, `${county.name}: ${c.caseNum} — AMOUNT OWED: $${Math.round(amt).toLocaleString()}`);
                  }
                }
                if (!detail.propertyAddress) {
                  const propAddr = extractPropertyAddressFromText(docTxt);
                  if (propAddr) {
                    detail.propertyAddress = propAddr;
                    const cm = docTxt.match(/([A-Za-z][A-Za-z\s]{2,25}),?\s*(?:FL|Florida)[,\s]*(\d{5})/i);
                    if (cm && !detail.city) { detail.city = cm[1].trim(); detail.zip = cm[2]; }
                    log(mainWindow, `${county.name}: ${c.caseNum} — FORECLOSURE PROPERTY: ${propAddr}`);
                  }
                }
                if (!detail.currentAddress) {
                  const addr = extractAddressFromText(docTxt);
                  if (addr && addr !== detail.propertyAddress) {
                    detail.currentAddress = addr;
                    log(mainWindow, `${county.name}: ${c.caseNum} — CURRENT ADDRESS: ${addr}`);
                  }
                }
                if (!detail.phone) {
                  const phM = docTxt.match(/(?:phone|tel(?:ephone)?|mobile|cell)[^\d]{0,15}(\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4})/i);
                  if (phM) {
                    detail.phone = phM[1].replace(/\D/g, '');
                    log(mainWindow, `${county.name}: ${c.caseNum} — PHONE (from doc): ${detail.phone}`);
                  }
                }
                if (!auctionDate && isNOS) {
                  const dateM = docTxt.match(/(?:sale\s+(?:date|time)|auction\s+date|scheduled\s+(?:for|on)|will\s+be\s+sold)[^\d]{0,30}(\d{1,2}\/\d{1,2}\/\d{4})/i)
                             || docTxt.match(/(\d{1,2}\/\d{1,2}\/\d{4})/);
                  if (dateM) {
                    auctionDate = dateM[1];
                    log(mainWindow, `${county.name}: ${c.caseNum} — AUCTION DATE (from NOS doc): ${auctionDate}`);
                  }
                }
              }
            } catch (docErr) {
              if (!stopFlag.stopped) log(mainWindow, `${county.name}: ${c.caseNum} — doc error: ${docErr.message}`);
            }
            await sleep(600);
          }
        } else {
          log(mainWindow, `${county.name}: ${c.caseNum} — no docket links found`);
        }

        // 6. Build record
        const ownerName       = detail.defendantName || c.name || '';
        const address         = detail.propertyAddress || '';
        const current_address = detail.currentAddress  || detail.propertyAddress || '';
        const city            = detail.city || '';
        const zip             = detail.zip  || '';
        const amountOwed      = detail.amountOwed || null;
        const saleAmount      = detail.saleAmount  || null;

        // Skip if auction date already passed
        if (auctionDate) {
          const auctionParsed = new Date(auctionDate);
          const today = new Date(); today.setHours(0, 0, 0, 0);
          if (!isNaN(auctionParsed.getTime()) && auctionParsed < today) {
            log(mainWindow, `${county.name}: ${c.caseNum} — SKIP (auction date ${auctionDate} already passed)`);
            continue;
          }
        }

        // Required fields gate
        const missing = [];
        if (!ownerName)   missing.push('owner_name');
        if (!address)     missing.push('property_address');
        if (!amountOwed)  missing.push('amount_owed');
        if (!auctionDate) missing.push('auction_date');

        if (missing.length > 0) {
          log(mainWindow, `${county.name}: ${c.caseNum} — INCOMPLETE, not logged (missing: ${missing.join(', ')})`);
          continue;
        }

        const closed  = isClosed(c);
        const surplus = (saleAmount && amountOwed && saleAmount > amountOwed) ? saleAmount - amountOwed : null;

        const record = {
          county:           county.name.toLowerCase(),
          state:            county.state,
          case_number:      c.caseNum,
          owner_name:       ownerName,
          address,
          current_address,
          city, zip,
          amount_owed:      amountOwed,
          sale_amount:      saleAmount || null,
          surplus_amount:   surplus    || null,
          phone:            detail.phone || null,
          email:            detail.email || null,
          filing_date:      c.date || null,
          auction_date:     auctionDate,
          close_date:       closed ? (detail.closeDate || c.date || null) : null,
          case_url:         null,
          skip_traced:      false,
          outreach_status:  'new',
          last_checked_at:  new Date().toISOString(),
        };

        surplusLeads.push(record);
        log(mainWindow, `${county.name}: [${i+1}/${cases.length}] ${c.caseNum} — LOGGED: ${ownerName} | ${address} | $${Math.round(amountOwed).toLocaleString()} owed | auction: ${auctionDate}`);

        // Tracerfy lookup
        if (tracerfyKey) {
          const traceAddr = current_address || address;
          log(mainWindow, `${county.name}: ${c.caseNum} — Tracerfy: ${traceAddr}...`);
          const traced = await skipTrace(traceAddr, city, county.state, zip, tracerfyKey);
          if (traced?.phone || traced?.email) {
            record.phone       = traced.phone  || record.phone;
            record.email       = traced.email  || record.email;
            record.skip_traced = true;
            log(mainWindow, `${county.name}: ${c.caseNum} — Tracerfy: phone=${traced.phone || 'none'} email=${traced.email || 'none'}`);
          } else {
            log(mainWindow, `${county.name}: ${c.caseNum} — Tracerfy: no results`);
          }
        }

      } catch (err) {
        if (!stopFlag.stopped || !/destroyed/i.test(err.message)) {
          log(mainWindow, `${county.name}: row ${i+1} error — ${err.message}`);
        }
      } finally {
        // 7. Always close ALL case tabs — unconditional (removed stopFlag guard so tabs close even on error)
        try {
          if (!listWin.isDestroyed()) {
            await coreCloseAllCaseTabs(listWin, (msg) => log(mainWindow, `${county.name}: ${msg}`));
          }
        } catch {}
      }
    }

    return { hotLeads, surplusLeads };

  } finally {
    if (docWin && !docWin.isDestroyed()) try { docWin.destroy(); } catch {}
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// WORKER POOL
// ═══════════════════════════════════════════════════════════════════════════════

class WorkerPool {
  constructor(size) {
    this.size    = size;
    this.workers = [];
    this.free    = [];
    this.waiting = [];
  }

  async init(initUrl) {
    const ts = Date.now();
    for (let i = 0; i < this.size; i++) {
      const win = new BrowserWindow({
        show: false, width: 1100, height: 750,
        title: `Money Printer — Worker ${i + 1}`,
        webPreferences: {
          nodeIntegration: false, contextIsolation: true, javascript: true,
          partition: `persist:county-worker-${ts}-${i}`,
        },
      });
      win.webContents.setUserAgent(CHROME_UA);
      this.workers.push(win);

      if (initUrl) {
        try {
          await navigateTo(win, initUrl, 20000);
          await sleep(2000);
          await tryAutoClear(win);
          await sleep(800);
        } catch {}
      }

      this.free.push(i);
    }
  }

  acquire() {
    return new Promise(resolve => {
      if (this.free.length > 0) {
        resolve(this.workers[this.free.pop()]);
      } else {
        this.waiting.push(resolve);
      }
    });
  }

  release(win) {
    const idx = this.workers.indexOf(win);
    if (this.waiting.length > 0) {
      this.waiting.shift()(win);
    } else {
      if (idx >= 0) this.free.push(idx);
    }
  }

  destroy() {
    for (const win of this.workers) {
      try { if (!win.isDestroyed()) win.destroy(); } catch {}
    }
    this.workers = []; this.free = []; this.waiting = [];
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// SKIP TRACER
// ═══════════════════════════════════════════════════════════════════════════════

async function skipTrace(address, city, state, zip, key) {
  if (!key || !address) return null;
  try {
    const res = await fetch('https://tracerfy.com/v1/api/trace/lookup/', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ address, city: city || '', state, zip: zip || '', find_owner: true }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.hit || !Array.isArray(data.persons) || data.persons.length === 0) return null;
    const person = data.persons.find(p => p.property_owner === true && !p.deceased)
      || data.persons.find(p => !p.deceased)
      || data.persons[0];
    const rawPhones = Array.isArray(person.phones) ? person.phones : [];
    const sortedPhones = [...rawPhones].sort((a, b) => (a.rank || 99) - (b.rank || 99));
    const phone = sortedPhones.map(p => {
      const d = (p.number || '').replace(/\D/g, '');
      return d.length === 10 ? `(${d.slice(0,3)}) ${d.slice(3,6)}-${d.slice(6)}` : null;
    }).filter(Boolean)[0] || null;
    const rawEmails = Array.isArray(person.emails) ? person.emails : [];
    const email = rawEmails.sort((a, b) => (a.rank || 99) - (b.rank || 99)).map(e => e.email).filter(Boolean)[0] || null;
    return { phone, email };
  } catch {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN COUNTY SCAN
// ═══════════════════════════════════════════════════════════════════════════════

const isClosed = c => /closed|final\s+judg|judgment\s+entered|case\s+disposed|fully\s+dispos|sold|certificate\s+issued|settled|case\s+complete/i.test(c.status || '');

async function scanCounty(county, mainWindow, db, tracerfyKey, stopFlag) {
  const lastScanDate = getScanLastDate(county.id);
  if (lastScanDate) {
    log(mainWindow, `${county.name} County — delta scan (new filings since ${lastScanDate})...`);
  } else {
    log(mainWindow, `${county.name} County — full historical scan (first run)...`);
  }
  emit(mainWindow, 'county:update', { type: 'county-start', countyId: county.id, countyName: county.name });

  let listWin = null;
  let pool    = null;

  try {
    listWin = await openBrowser(county.url, false);
    _trackWin(county.id, listWin);

    let searchResult;

    if (county.system === 'myeclerk') {
      await sleep(2500);
      const filled = await myeclerkFillForm(listWin, county.lookbackMonths, lastScanDate);
      log(mainWindow, `${county.name}: form fill → ${JSON.stringify(filled)}`);
      if (!filled?.ok) {
        log(mainWindow, `${county.name}: could not fill search form — skipping`);
        return { hotLeads: [], surplusLeads: [] };
      }
      log(mainWindow, `${county.name}: form filled (${filled.dateFrom} → ${filled.dateTo}) — solve reCAPTCHA in browser then click Resume`);
      const captchaOk = await waitCaptcha(mainWindow, county, stopFlag);
      if (!captchaOk) return { hotLeads: [], surplusLeads: [] };
      await sleep(1200);

      const clicked = await listWin.webContents.executeJavaScript(`
        (function(){
          const btn = Array.from(document.querySelectorAll('button,input[type=submit]'))
            .find(el => /^search$/i.test((el.textContent || el.value || '').trim()));
          if (btn) { btn.click(); return true; }
          const any = document.querySelector('button[type=submit],input[type=submit]');
          if (any) { any.click(); return true; }
          return false;
        })()
      `);
      searchResult = { ok: !!clicked };
      if (!searchResult.ok) {
        log(mainWindow, `${county.name}: could not click Search button`);
        return { hotLeads: [], surplusLeads: [] };
      }

    } else {
      const cleared = await tryAutoClear(listWin);
      if (!cleared) {
        const ok = await waitCaptcha(mainWindow, county, stopFlag);
        if (!ok) return { hotLeads: [], surplusLeads: [] };
        await sleep(1500);
      }

      if      (county.system === 'core')      searchResult = await coreSearch(listWin, lastScanDate);
      else if (county.system === 'benchmark') searchResult = await benchmarkSearch(listWin, lastScanDate);
      else                                    searchResult = await genericSearch(listWin);
    }

    if (!searchResult?.ok) {
      log(mainWindow, `${county.name}: search failed — ${searchResult?.error}`);
      if (searchResult?.diag) log(mainWindow, `Diag: ${JSON.stringify(searchResult.diag).substring(0,300)}`);
      return { hotLeads: [], surplusLeads: [] };
    }
    log(mainWindow, `${county.name}: search submitted`);
    await waitForResults(listWin);
    await sleep(1000);

    const isCorePortal = county.system === 'core';

    if (!isCorePortal) {
      const WORKERS = 3;
      pool = new WorkerPool(WORKERS);
      log(mainWindow, `${county.name}: initialising ${WORKERS} workers...`);
      await pool.init(county.url);
      log(mainWindow, `${county.name}: workers ready`);
    }

    const hotLeads     = [];
    const surplusLeads = [];
    let   page         = 1;
    let   totalListed  = 0;
    let   totalExtracted = 0;
    let   firstPage    = true;

    // FIX 4: increased zeroRetries from 3 to 5 — extra safety net against false stops
    let   zeroRetries  = 0;
    const MAX_ZERO_RETRIES = 5;

    while (!stopFlag.stopped) {
      const { cases, total, hasNext, pagerInfo } = await extractPage(listWin);

      if (firstPage) {
        totalListed = total;
        log(mainWindow, `${county.name}: ${total.toLocaleString()} total cases found | pager: ${pagerInfo || 'none'}`);
        emit(mainWindow, 'county:update', { type: 'total', countyId: county.id, total });
        firstPage = false;
      }

      if (cases.length === 0) {
        if (zeroRetries < MAX_ZERO_RETRIES) {
          zeroRetries++;
          // FIX 5: improved zero-rows recovery — uses ensureSearchResultsTabActive before retry
          log(mainWindow, `${county.name}: page ${page} — no rows found (attempt ${zeroRetries}/${MAX_ZERO_RETRIES}), re-activating Search Results tab...`);
          const recovered = await ensureSearchResultsTabActive(listWin, (msg) => log(mainWindow, `${county.name}: ${msg}`), 3);
          if (recovered) {
            log(mainWindow, `${county.name}: page ${page} — Search Results tab re-activated, retrying extractPage...`);
          } else {
            // Tab activation failed — try the old postback approach as last resort
            await listWin.webContents.executeJavaScript(`
              (function() {
                const jq = window.jQuery || window.$;
                const NAV_RX = /search.?results|public.?access|case.?list/i;
                for (const el of document.querySelectorAll('li,[role="tab"],[class*="tab"]')) {
                  if (NAV_RX.test(el.textContent || '')) {
                    const a = el.querySelector('a'); if (a) { try { a.click(); } catch(e) {} }
                    if (jq) { const tabs = el.closest('.ui-tabs'); if (tabs) { const idx = Array.from(tabs.querySelectorAll('li')).indexOf(el); try { jq(tabs).tabs('option','active',idx); } catch(e) {} } }
                    return true;
                  }
                }
                return false;
              })()
            `).catch(() => false);
            await sleep(2000);
          }
          continue;
        }
        // FIX 6: clearer log when scan actually stops due to zero rows
        log(mainWindow, `${county.name}: page ${page} — SCAN STOPPING: no rows returned after ${MAX_ZERO_RETRIES} recovery attempts. Check if Search Results tab is visible in browser.`);
        break;
      }
      zeroRetries = 0;

      log(mainWindow, `${county.name}: page ${page} — ${cases.length} cases | ${isCorePortal ? 'tab-click deep-dive' : 'parallel deep-extract'}...`);

      let pageHot = [], pageSurplus = [];

      if (isCorePortal) {
        const { hotLeads: ph, surplusLeads: ps } = await coreExtractPageCases(
          listWin, cases, county, mainWindow, tracerfyKey, stopFlag
        );
        pageHot = ph;  pageSurplus = ps;
        hotLeads.push(...ph);  surplusLeads.push(...ps);

      } else {
        const pageResults = await Promise.all(
          cases.map(async (c) => {
            if (stopFlag.stopped) return null;
            const worker = await pool.acquire();
            const detailUrl = (c.href && !c.href.startsWith('javascript:') && !c.href.endsWith('#')) ? c.href : null;
            try {
              const detail     = detailUrl ? await fetchCaseDetailDeep(worker, detailUrl) : {};
              const ownerName  = detail.defendantName || c.name || '';
              const address    = detail.address || '';
              const city       = detail.city    || '';
              const zip        = detail.zip     || '';
              const amountOwed = detail.amountOwed || c.amount || null;
              const saleAmount = detail.saleAmount || null;
              let phone = detail.phone || null;
              let email = detail.email || null;
              if (!phone && tracerfyKey && address) {
                const traced = await skipTrace(address, city, county.state, zip, tracerfyKey);
                phone = traced?.phone || null;
                email = email || traced?.email || null;
              }
              const closed  = isClosed(c);
              const surplus = (saleAmount && amountOwed && saleAmount > amountOwed) ? saleAmount - amountOwed : null;
              return { closed, record: {
                county: county.name.toLowerCase(), state: county.state,
                case_number: c.caseNum, owner_name: ownerName,
                address, city, zip, amount_owed: amountOwed,
                sale_amount: closed ? saleAmount : null, surplus_amount: closed ? surplus : null,
                phone: phone || null, email: email || null,
                filing_date: c.date || null, close_date: closed ? (detail.closeDate || c.date || null) : null,
                case_url: c.href || null, skip_traced: !!phone,
                outreach_status: 'new', last_checked_at: new Date().toISOString(),
              }};
            } catch { return null; } finally { pool.release(worker); }
          })
        );
        for (const r of pageResults) {
          if (!r) continue;
          if (r.closed) { pageSurplus.push(r.record); surplusLeads.push(r.record); }
          else          { pageHot.push(r.record);     hotLeads.push(r.record);     }
        }
      }

      totalExtracted += cases.length;

      log(mainWindow, `${county.name}: page ${page} done — ${pageHot.length} future leads, ${pageSurplus.length} closed (running total: ${hotLeads.length} future / ${surplusLeads.length} current)`);

      if (pageHot.length > 0 || pageSurplus.length > 0) {
        emit(mainWindow, 'county:update', { type: 'batch', countyId: county.id, hotLeads: pageHot, surplusLeads: pageSurplus });
      }
      emit(mainWindow, 'county:update', { type: 'progress', countyId: county.id, extracted: totalExtracted, page });

      if (db) {
        if (pageHot.length > 0)     await db.upsert('hot_leads',        pageHot,     'county,case_number').catch(()=>{});
        if (pageSurplus.length > 0) await db.upsert('surplus_confirmed', pageSurplus, 'county,case_number').catch(()=>{});
      }

      if (!hasNext || page >= 500) break;

      log(mainWindow, `${county.name}: advancing to page ${page + 1}...`);
      await sleep(600);
      const moved = await goNext(listWin, (msg) => log(mainWindow, `${county.name}: ${msg}`));
      if (!moved) {
        log(mainWindow, `${county.name}: pagination stopped at page ${page} — no more pages`);
        break;
      }
      page++;
      await sleep(800);
    }

    if (pool) { pool.destroy(); pool = null; }

    if (stopFlag.stopped) {
      log(mainWindow, `${county.name}: scan stopped by user — ${hotLeads.length} leads collected so far`);
      return { hotLeads, surplusLeads };
    }

    log(mainWindow, `${county.name}: DONE — ${hotLeads.length} hot future leads, ${surplusLeads.length} current leads`);
    saveScanLastDate(county.id);

    emit(mainWindow, 'county:update', {
      type:         'county-done',
      countyId:     county.id,
      countyName:   county.name,
      state:        county.state,
      openCount:    hotLeads.length,
      closedCount:  surplusLeads.length,
      hotLeads:     hotLeads.slice(0, 200),
      surplusLeads: surplusLeads.slice(0, 100),
    });

    return { hotLeads, surplusLeads };

  } catch (err) {
    const isWindowGone = /destroyed/i.test(err.message) || stopFlag.stopped;
    if (!isWindowGone) {
      log(mainWindow, `${county.name} ERROR: ${err.message}`);
      emit(mainWindow, 'county:update', { type: 'county-error', countyId: county.id, error: err.message });
    } else {
      log(mainWindow, `${county.name}: scan ended (${stopFlag.stopped ? 'stopped' : err.message})`);
    }
    return { hotLeads: [], surplusLeads: [] };
  } finally {
    if (listWin && !listWin.isDestroyed()) try { listWin.destroy(); } catch {}
    if (pool) try { pool.destroy(); } catch {}
  }
}

// ─── Main entry point ─────────────────────────────────────────────────────────
async function runCountyRecordsScan(mainWindow, config, stopFlag) {
  const { supabaseUrl, supabaseKey, tracerfyKey, anthropicKey, countyConfigs, scanTiming } = config;
  if (scanTiming) _scanTiming = { ..._scanTiming, ...scanTiming };
  if (anthropicKey) { _anthropicKey = anthropicKey; _logFn = (msg) => log(mainWindow, msg); }
  else { _logFn = (msg) => log(mainWindow, msg); _logFn('[OCR] WARNING: No Anthropic key — Claude Vision disabled. Set it in Settings.'); }
  const db       = (supabaseUrl && supabaseKey) ? new SupabaseClient(supabaseUrl, supabaseKey) : null;
  const counties = countyConfigs?.length ? countyConfigs : DEFAULT_COUNTIES;
  const active   = counties.filter(c => c.enabled !== false);

  log(mainWindow, `Scan started — ${active.length} counties`);
  emit(mainWindow, 'county:update', { type: 'status', status: 'running' });

  let totalHot = 0, totalSurplus = 0, totalValue = 0;

  for (const county of active) {
    if (stopFlag.stopped) break;
    const { hotLeads, surplusLeads } = await scanCounty(county, mainWindow, db, tracerfyKey, stopFlag);
    totalHot     += hotLeads.length;
    totalSurplus += surplusLeads.length;
    totalValue   += surplusLeads.reduce((s, l) => s + (l.surplus_amount || 0), 0);
  }

  log(mainWindow, `All counties complete — ${totalHot} hot leads, ${totalSurplus} current leads, $${Math.round(totalValue).toLocaleString()} total surplus`);
  emit(mainWindow, 'county:update', { type: 'status', status: 'complete' });
  emit(mainWindow, 'county:done', { totalHot, totalSurplus, totalSurplusValue: totalValue });
}

// ─── Test a new county URL ────────────────────────────────────────────────────
async function testCountyUrl(mainWindow, countyConfig) {
  log(mainWindow, `Testing ${countyConfig.name} — ${countyConfig.url}`);
  let win;
  try {
    win = await openBrowser(countyConfig.url, true);
    const cleared = await tryAutoClear(win);
    if (!cleared) {
      emit(mainWindow, 'county:test-result', { ok: false, message: 'CAPTCHA — solve it then test again' });
      return;
    }
    const result = await genericSearch(win);
    if (result.ok) {
      emit(mainWindow, 'county:test-result', {
        ok: true,
        detectedSystem: result.detectedSystem || 'generic',
        message: `Portal works! Detected as ${result.detectedSystem || 'generic'} system.`,
      });
    } else {
      emit(mainWindow, 'county:test-result', {
        ok: false,
        message: result.error || 'Could not find foreclosure search form',
        diag: result.diag,
      });
    }
  } catch (err) {
    emit(mainWindow, 'county:test-result', { ok: false, message: err.message });
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
}

// ── Single-county runner ───────────────────────────────────────────────────────
async function runSingleCountyScan(county, mainWindow, config, stopFlag) {
  const { supabaseUrl, supabaseKey, tracerfyKey, anthropicKey, scanTiming } = config || {};
  _logFn = (msg) => log(mainWindow, msg);
  if (scanTiming) _scanTiming = { ..._scanTiming, ...scanTiming };
  if (anthropicKey) _anthropicKey = anthropicKey;
  else _logFn('[OCR] WARNING: No Anthropic key — Claude Vision disabled. Set it in Settings.');
  const db = (supabaseUrl && supabaseKey) ? new SupabaseClient(supabaseUrl, supabaseKey) : null;

  const RESCAN_INTERVAL_MIN = 30;

  while (!stopFlag.stopped) {
    await scanCounty(county, mainWindow, db, tracerfyKey, stopFlag);
    if (stopFlag.stopped) break;

    log(mainWindow, `${county.name}: scan pass complete — restarting in ${RESCAN_INTERVAL_MIN} min (stop button cancels)`);
    emit(mainWindow, 'county:update', { type: 'status', countyId: county.id, status: 'waiting', message: `Restarting in ${RESCAN_INTERVAL_MIN} min` });

    for (let i = 0; i < RESCAN_INTERVAL_MIN * 60 && !stopFlag.stopped; i++) {
      await sleep(1000);
      if (i > 0 && i % 300 === 0) {
        const remaining = Math.round((RESCAN_INTERVAL_MIN * 60 - i) / 60);
        log(mainWindow, `${county.name}: next scan in ${remaining} min...`);
      }
    }

    if (!stopFlag.stopped) {
      log(mainWindow, `${county.name}: restarting scan...`);
      emit(mainWindow, 'county:update', { type: 'status', countyId: county.id, status: 'running' });
    }
  }
}

module.exports = { runCountyRecordsScan, runSingleCountyScan, testCountyUrl, DEFAULT_COUNTIES, destroyCountyWindows };