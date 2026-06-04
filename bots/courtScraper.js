'use strict';

// Court Records Scraper
// Hits the Florida CORE clerk portal (public access mode) and pulls every
// Homestead Residential Foreclosure case — open AND closed.
//
// Open cases  → people still in the foreclosure process (pre-sale leads)
// Closed cases → auction already happened, potential surplus funds sitting unclaimed
//
// Flow:
//   1. Open a BrowserWindow pointed at the portal
//   2. Auto-dismiss any simple disclaimer / checkbox CAPTCHA
//   3. If hard CAPTCHA → emit court:captcha-required, wait for human
//   4. Select case type, run search, paginate through ALL pages
//   5. Upsert every case into Supabase `court_cases`
//   6. Push recently-closed cases to `raw_auctions` for the Bot 1 pipeline
//
// ── Supabase SQL (run once in SQL editor) ──────────────────────────────────
//   CREATE TABLE IF NOT EXISTS court_cases (
//     id              UUID         DEFAULT gen_random_uuid() PRIMARY KEY,
//     county          TEXT         NOT NULL,
//     state           TEXT         NOT NULL DEFAULT 'FL',
//     case_number     TEXT         NOT NULL,
//     defendant_name  TEXT,
//     filing_date     TEXT,
//     case_status     TEXT         DEFAULT 'open',
//     case_type       TEXT,
//     judgment_amount NUMERIC,
//     sale_amount     NUMERIC,
//     surplus_amount  NUMERIC,
//     address         TEXT,
//     case_url        TEXT,
//     pushed_to_leads BOOLEAN      DEFAULT false,
//     last_checked_at TIMESTAMPTZ  DEFAULT NOW(),
//     created_at      TIMESTAMPTZ  DEFAULT NOW(),
//     UNIQUE(county, case_number)
//   );
// ───────────────────────────────────────────────────────────────────────────

const { BrowserWindow } = require('electron');
const { SupabaseClient, sleep } = require('./utils');

// ─── County registry ─────────────────────────────────────────────────────────
// system: 'core'      → Florida CORE portal  (CoreCms.aspx)
// system: 'benchmark' → Tyler Benchmark portal (Benchmark/CourtCase.aspx)
//
// Add more counties as confirmed working. Any county clerk URL that loads
// in a browser and has a foreclosure case search can be added here.
const COURT_COUNTIES = [
  // ── CORE system ────────────────────────────────────────────────────────────
  {
    id:     'duval',
    name:   'Duval',
    state:  'FL',
    url:    'https://core.duvalclerk.com/CoreCms.aspx?mode=PublicAccess',
    system: 'core',
  },

  // ── Benchmark system ───────────────────────────────────────────────────────
  {
    id:     'stjohns',
    name:   'St. Johns',
    state:  'FL',
    url:    'https://apps.stjohnsclerk.com/Benchmark/CourtCase.aspx/CaseSearch',
    system: 'benchmark',
  },
];

// Keep legacy alias so nothing else breaks
const CORE_COUNTIES = COURT_COUNTIES;

// ─── IPC helpers ─────────────────────────────────────────────────────────────

function emit(win, channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function log(mainWindow, msg) {
  emit(mainWindow, 'court:update', { type: 'log', message: `[Court] ${msg}` });
}

// ─── Browser lifecycle ────────────────────────────────────────────────────────

async function openBrowser(url, visible = true) {
  const win = new BrowserWindow({
    show: visible,
    width: 1280,
    height: 900,
    title: 'Money Printer — Court Scraper',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      javascript: true,
    },
  });

  win.webContents.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/124.0.0.0 Safari/537.36'
  );

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => { try { win.destroy(); } catch (_) {} reject(new Error('Page load timeout')); }, 45000);
    win.webContents.on('did-finish-load', () => { clearTimeout(t); resolve(); });
    win.webContents.on('did-fail-load', (_, code, desc) => { clearTimeout(t); reject(new Error(`Load failed (${code}): ${desc}`)); });
    win.loadURL(url);
  });

  // Give JS frameworks time to render
  await sleep(3000);
  return win;
}

// ─── CAPTCHA / disclaimer handling ───────────────────────────────────────────

// Tries common auto-solvable patterns.
// Returns 'done' if cleared, 'needs-human' if a hard CAPTCHA is present.
async function tryAutoClearCaptcha(win) {
  await sleep(1500);

  const result = await win.webContents.executeJavaScript(`
    (function() {
      // Pattern 1 — "I Agree" / "Accept" / "Continue" / "Acknowledge" button
      const btns = Array.from(document.querySelectorAll('button, input[type=button], input[type=submit], a.btn, a.button'));
      const agreeBtn = btns.find(el =>
        /\\b(i\\s+agree|accept|continue|proceed|acknowledge|ok|close|dismiss)\\b/i.test(el.textContent || el.value || '')
      );
      if (agreeBtn) { agreeBtn.click(); return 'clicked_agree'; }

      // Pattern 2 — Simple checkbox ("I am not a robot", "I acknowledge", disclaimer)
      const cbs = Array.from(document.querySelectorAll('input[type=checkbox]'));
      const agreeCb = cbs.find(el => {
        const lbl = (el.labels?.[0]?.textContent || el.closest('label')?.textContent || el.name || '');
        return /robot|human|agree|accept|disclaim|acknowledge/i.test(lbl);
      });
      if (agreeCb && !agreeCb.checked) { agreeCb.click(); return 'clicked_checkbox'; }

      // Pattern 3 — Any unchecked checkbox inside a modal/overlay
      const modal = document.querySelector('.modal-dialog, .modal-content, .disclaimer, [role=dialog], .popup');
      if (modal) {
        const cb = modal.querySelector('input[type=checkbox]:not(:checked)');
        if (cb) { cb.click(); return 'clicked_modal_checkbox'; }
        const b = modal.querySelector('button, input[type=submit]');
        if (b) { b.click(); return 'clicked_modal_button'; }
      }

      // Pattern 4 — Hard CAPTCHA iframe present (Google reCAPTCHA / hCaptcha)
      const captchaFrame = document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"]');
      if (captchaFrame) return 'hard_captcha';

      // Pattern 5 — Check if already past any gate (search form visible)
      const searchEl = document.querySelector('select, input[type=search], .search-form, form');
      if (searchEl) return 'already_clear';

      return 'needs-human';
    })()
  `);

  if (result === 'hard_captcha' || result === 'needs-human') return false;
  await sleep(2000);
  return true;
}

// ─── Search execution ─────────────────────────────────────────────────────────

async function runSearch(win) {
  // Wait a bit for any post-CAPTCHA animations
  await sleep(2000);

  return await win.webContents.executeJavaScript(`
    (async function() {
      // ── Step 1: find the case-type select ───────────────────────────────
      let caseTypeSel = null;

      // Try common ID patterns used in FL CORE portals
      const idCandidates = ['ddlCaseType','ctl00_ContentPlaceHolder1_ddlCaseType','caseType','cboType'];
      for (const id of idCandidates) {
        const el = document.getElementById(id);
        if (el && el.tagName === 'SELECT') { caseTypeSel = el; break; }
      }

      // Fallback: first select whose options mention "foreclosure"
      if (!caseTypeSel) {
        for (const sel of document.querySelectorAll('select')) {
          const hasForeclosure = Array.from(sel.options).some(o =>
            /foreclos/i.test(o.text)
          );
          if (hasForeclosure) { caseTypeSel = sel; break; }
        }
      }

      if (!caseTypeSel) {
        const allSelects = Array.from(document.querySelectorAll('select')).map(s => ({
          id: s.id, name: s.name,
          options: Array.from(s.options).slice(0,10).map(o => o.text)
        }));
        return { ok: false, error: 'No case-type select found', allSelects };
      }

      // ── Step 2: find the best matching option ───────────────────────────
      const patterns = [
        /homestead\\s+residential\\s+foreclos/i,
        /residential\\s+foreclos/i,
        /homestead\\s+foreclos/i,
        /foreclos/i,
      ];

      let targetOpt = null;
      for (const pat of patterns) {
        targetOpt = Array.from(caseTypeSel.options).find(o => pat.test(o.text));
        if (targetOpt) break;
      }

      if (!targetOpt) {
        return {
          ok: false,
          error: 'Foreclosure option not found',
          available: Array.from(caseTypeSel.options).map(o => o.text),
        };
      }

      caseTypeSel.value = targetOpt.value;
      caseTypeSel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 1500));

      // ── Step 3: find and click Search ───────────────────────────────────
      const searchBtn = Array.from(
        document.querySelectorAll('button, input[type=submit], input[type=button]')
      ).find(el => /search|find|go|submit/i.test(el.textContent || el.value || ''));

      if (!searchBtn) return { ok: false, error: 'Search button not found' };

      searchBtn.click();
      return { ok: true, selectedOption: targetOpt.text };
    })()
  `);
}

// ─── Wait for results table ───────────────────────────────────────────────────

async function waitForResultsTable(win, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ready = await win.webContents.executeJavaScript(`
      (function() {
        const t = document.querySelector('table');
        const noData = /no\\s+(cases?|records?|results?)|0\\s+(cases?|records?)/i.test(document.body.innerText);
        return !!(t || noData);
      })()
    `);
    if (ready) return;
    await sleep(1500);
  }
  throw new Error('Results table never appeared');
}

// ─── Extract cases from current page ─────────────────────────────────────────

async function extractPageCases(win) {
  return await win.webContents.executeJavaScript(`
    (function() {
      // ── Find the results table ───────────────────────────────────────────
      const tables = Array.from(document.querySelectorAll('table'));
      let resultsTable = null;

      for (const t of tables) {
        const headers = Array.from(t.querySelectorAll('th')).map(h => h.textContent.trim().toLowerCase());
        const hasCaseCol = headers.some(h => /case.*(num|no)|number/i.test(h));
        const hasNameCol = headers.some(h => /name|style|party|defendant/i.test(h));
        if (hasCaseCol || hasNameCol) { resultsTable = t; break; }
      }

      // Fallback: largest table on page
      if (!resultsTable && tables.length > 0) {
        resultsTable = tables.reduce((a, b) =>
          (a.querySelectorAll('tr').length >= b.querySelectorAll('tr').length ? a : b)
        );
      }

      if (!resultsTable) return { cases: [], hasNext: false, total: 0 };

      // ── Map column indices ───────────────────────────────────────────────
      const headerEls = Array.from(resultsTable.querySelectorAll('th'));
      const headers   = headerEls.map(h => h.textContent.trim().toLowerCase());

      const idx = {
        caseNum:  headers.findIndex(h => /case.*(num|no)|number/i.test(h)),
        name:     headers.findIndex(h => /name|style|party|defendant/i.test(h)),
        date:     headers.findIndex(h => /fil(ed|ing)|date/i.test(h)),
        status:   headers.findIndex(h => /status|disp(osed)?/i.test(h)),
        type:     headers.findIndex(h => /type/i.test(h)),
      };

      // ── Extract rows ─────────────────────────────────────────────────────
      const rows  = Array.from(resultsTable.querySelectorAll('tbody tr, tr:not(:first-child)'));
      const cases = [];

      for (const row of rows) {
        const cells = Array.from(row.querySelectorAll('td'));
        if (cells.length < 2) continue;

        const get = (i) => (i >= 0 && cells[i] ? cells[i].textContent.trim() : '');
        const caseNum = get(idx.caseNum) || get(0);
        if (!caseNum || !/\\d/.test(caseNum)) continue; // skip header-like rows

        const link = (idx.caseNum >= 0 ? cells[idx.caseNum] : cells[0])?.querySelector('a');

        cases.push({
          caseNum:  caseNum,
          name:     get(idx.name),
          date:     get(idx.date),
          status:   get(idx.status),
          caseType: get(idx.type),
          href:     link?.href || '',
        });
      }

      // ── Pagination ───────────────────────────────────────────────────────
      const bodyText = document.body.innerText;
      const totalMatch = bodyText.match(/([\d,]+)\\s*(cases?|records?|results?)/i);
      const total = totalMatch ? parseInt(totalMatch[1].replace(/,/g,'')) : cases.length;

      // "Next" link — common patterns in ASP.NET GridViews
      const nextEl = Array.from(document.querySelectorAll('a, input[type=submit]'))
        .find(el => {
          const txt = (el.textContent || el.value || '').trim();
          return txt === '>' || txt === 'Next' || txt === '>>' || /next page/i.test(txt);
        });

      return { cases, total, hasNext: !!(nextEl && !nextEl.disabled) };
    })()
  `);
}

// ─── Navigate to next page ────────────────────────────────────────────────────

async function goNext(win) {
  const clicked = await win.webContents.executeJavaScript(`
    (function() {
      const nextEl = Array.from(document.querySelectorAll('a, input[type=submit]'))
        .find(el => {
          const txt = (el.textContent || el.value || '').trim();
          return txt === '>' || txt === 'Next' || txt === '>>' || /next page/i.test(txt);
        });
      if (nextEl) { nextEl.click(); return true; }
      return false;
    })()
  `);
  if (clicked) await sleep(2500);
  return clicked;
}

// ─── Fetch case detail for address / judgment amount ─────────────────────────

async function fetchCaseDetail(detailWin, href) {
  if (!href) return {};
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Detail page timeout')), 20000);
      detailWin.webContents.once('did-finish-load', () => { clearTimeout(t); resolve(); });
      detailWin.webContents.once('did-fail-load', (_, c, d) => { clearTimeout(t); reject(new Error(d)); });
      detailWin.loadURL(href);
    });
    await sleep(2000);

    return await detailWin.webContents.executeJavaScript(`
      (function() {
        const txt = document.body.innerText;

        // Address: "123 Main St" pattern
        const addrM = txt.match(/(\\d{3,}\\s+[A-Z][a-zA-Z\\s]+(?:St(?:reet)?|Ave(?:nue)?|Blvd|Dr(?:ive)?|Rd|Lane|Ln|Ct|Court|Way|Place|Pl|Circle|Cir|Terr?|Ter)[^\\n,]{0,40})/);
        const address = addrM ? addrM[1].trim() : '';

        // Judgment amount
        const jM = txt.match(/[Jj]udgment[^$\\d]*\\$?([\\d,]+(?:\\.\\d{2})?)/);
        const judgmentAmount = jM ? parseFloat(jM[1].replace(/,/g,'')) : null;

        // Sale / high bid amount
        const sM = txt.match(/(?:[Ss]ale\\s+[Aa]mount|[Hh]igh\\s+[Bb]id|[Ss]old\\s+for)[^$\\d]*\\$?([\\d,]+(?:\\.\\d{2})?)/);
        const saleAmount = sM ? parseFloat(sM[1].replace(/,/g,'')) : null;

        const surplus = (saleAmount && judgmentAmount && saleAmount > judgmentAmount)
          ? saleAmount - judgmentAmount : null;

        return { address, judgmentAmount, saleAmount, surplus };
      })()
    `);
  } catch {
    return {};
  }
}

// ─── Benchmark system: search + extraction ───────────────────────────────────
//
// The Tyler Benchmark portal (apps.stjohnsclerk.com/Benchmark/...) has a
// different form structure than CORE. From the live search results we know:
//   Opened (date range), Party Types, Court Types, Causes of Action, Divisions
// We select ALL foreclosure Causes of Action and a 6-month date window.

async function runBenchmarkSearch(win) {
  await sleep(2500);

  return await win.webContents.executeJavaScript(`
    (async function() {
      // ── Date helpers ──────────────────────────────────────────────────
      function fmt(d) {
        const m = String(d.getMonth()+1).padStart(2,'0');
        const dy= String(d.getDate()).padStart(2,'0');
        return m+'/'+dy+'/'+d.getFullYear();
      }
      const today = new Date();
      const sixMo  = new Date(today); sixMo.setMonth(sixMo.getMonth()-6);
      const fromStr = fmt(sixMo);
      const toStr   = fmt(today);

      function setVal(el, val) {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype
                                  : window.HTMLInputElement.prototype,
          'value'
        )?.set;
        if (nativeSetter) nativeSetter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input',  { bubbles:true }));
        el.dispatchEvent(new Event('change', { bubbles:true }));
      }

      // ── Step 1: Set date range ────────────────────────────────────────
      // Try multiple ID/name patterns used by Benchmark portals
      const fromPatterns = ['OpenedFrom','txtOpenedFrom','dateFrom','startDate','fromDate','FiledFrom'];
      const toPatterns   = ['OpenedTo',  'txtOpenedTo',  'dateTo',  'endDate',  'toDate',  'FiledTo'];

      let fromEl = null, toEl = null;
      for (const p of fromPatterns) {
        fromEl = document.getElementById(p) ||
                 document.querySelector('[name="'+p+'"]') ||
                 document.querySelector('[placeholder*="From"],[placeholder*="Start"],[placeholder*="Begin"]');
        if (fromEl) break;
      }
      for (const p of toPatterns) {
        toEl = document.getElementById(p) ||
               document.querySelector('[name="'+p+'"]') ||
               document.querySelector('[placeholder*="To"],[placeholder*="End"],[placeholder*="Through"]');
        if (toEl) break;
      }

      if (fromEl) setVal(fromEl, fromStr);
      if (toEl)   setVal(toEl,   toStr);

      // ── Step 2: Select ALL foreclosure Causes of Action ──────────────
      // Benchmark uses a listbox or checkboxes labeled "Causes of Action"
      let selectedCount = 0;

      // Pattern A: <select multiple> or listbox with foreclosure options
      const multiSelects = Array.from(document.querySelectorAll('select[multiple], select[size]'));
      for (const sel of multiSelects) {
        const hasForeclosure = Array.from(sel.options).some(o => /foreclos/i.test(o.text));
        if (!hasForeclosure) continue;
        // Select ALL foreclosure options
        for (const opt of sel.options) {
          if (/foreclos/i.test(opt.text)) {
            opt.selected = true;
            selectedCount++;
          }
        }
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }

      // Pattern B: individual checkboxes for causes of action
      if (selectedCount === 0) {
        const cbs = Array.from(document.querySelectorAll('input[type=checkbox]'));
        for (const cb of cbs) {
          const lbl = cb.closest('label')?.textContent ||
                      document.querySelector('label[for="'+cb.id+'"]')?.textContent || '';
          if (/foreclos/i.test(lbl) && !cb.checked) {
            cb.click();
            selectedCount++;
          }
        }
      }

      // ── Step 3: Find and click Search ────────────────────────────────
      await new Promise(r => setTimeout(r, 800));

      const searchBtn = Array.from(
        document.querySelectorAll('button, input[type=submit], input[type=button], a')
      ).find(el => /\\b(search|find|go|submit|run)\\b/i.test(el.textContent || el.value || ''));

      if (!searchBtn) {
        // Last resort: submit the form
        const form = document.querySelector('form');
        if (form) { form.submit(); return { ok:true, method:'form-submit', selectedCount }; }
        return { ok:false, error:'Search button not found' };
      }

      searchBtn.click();
      return {
        ok: true,
        method: 'button-click',
        dateFrom: fromStr,
        dateTo: toStr,
        selectedCount,
        hasFromDate: !!fromEl,
        hasToDate: !!toEl,
      };
    })()
  `);
}

// Extract cases from a Benchmark results page
// Benchmark typically renders an HTML table but may also use a React/Angular
// data grid — we handle both the classic table and a list-of-divs pattern.
async function extractBenchmarkCases(win) {
  return await win.webContents.executeJavaScript(`
    (function() {
      const cases = [];

      // ── Pattern A: standard <table> ──────────────────────────────────
      const tables = Array.from(document.querySelectorAll('table'));
      let resultsTable = null;
      for (const t of tables) {
        const hdrs = Array.from(t.querySelectorAll('th')).map(h => h.textContent.toLowerCase());
        if (hdrs.some(h => /case/i.test(h)) || hdrs.some(h => /party|name|defendant/i.test(h))) {
          resultsTable = t;
          break;
        }
      }

      if (resultsTable) {
        const hdrs = Array.from(resultsTable.querySelectorAll('th')).map(h => h.textContent.trim().toLowerCase());
        const idx = {
          caseNum: hdrs.findIndex(h => /case.*(num|no)|number/i.test(h)),
          name:    hdrs.findIndex(h => /party|name|defendant|style/i.test(h)),
          date:    hdrs.findIndex(h => /open|filed|date/i.test(h)),
          status:  hdrs.findIndex(h => /status|disp/i.test(h)),
          cause:   hdrs.findIndex(h => /cause|type|action/i.test(h)),
        };

        for (const row of resultsTable.querySelectorAll('tbody tr')) {
          const cells = Array.from(row.querySelectorAll('td'));
          if (cells.length < 2) continue;
          const get = i => (i >= 0 && cells[i] ? cells[i].textContent.trim() : '');
          const caseNum = get(idx.caseNum) || get(0);
          if (!caseNum || !/\\d/.test(caseNum)) continue;
          const link = (idx.caseNum >= 0 ? cells[idx.caseNum] : cells[0])?.querySelector('a');
          cases.push({
            caseNum,
            name:     get(idx.name),
            date:     get(idx.date),
            status:   get(idx.status),
            caseType: get(idx.cause),
            href:     link?.href || '',
          });
        }
      }

      // ── Pattern B: div/li based results ──────────────────────────────
      if (cases.length === 0) {
        // Look for repeating case-number patterns in plain text
        const text = document.body.innerText;
        const casePattern = /([A-Z0-9]{2}-[0-9]{4}-[A-Z]{2}-[0-9]+|[A-Z]{2}-[0-9]+-[A-Z]+)/g;
        let m;
        while ((m = casePattern.exec(text)) !== null) {
          cases.push({ caseNum: m[1], name: '', date: '', status: '', caseType: '', href: '' });
        }
      }

      // ── Pagination ────────────────────────────────────────────────────
      const bodyText = document.body.innerText;
      const totalMatch = bodyText.match(/([\d,]+)\\s*(cases?|records?|results? found)/i);
      const total = totalMatch ? parseInt(totalMatch[1].replace(/,/g,'')) : cases.length;

      const nextEl = Array.from(document.querySelectorAll('a, button, input[type=submit]'))
        .find(el => {
          const txt = (el.textContent || el.value || '').trim();
          return txt === '>' || txt === 'Next' || /next/i.test(txt);
        });

      // Diagnostic: return form field info if no cases found
      const diag = cases.length === 0 ? {
        pageTitle: document.title,
        forms: Array.from(document.forms).map(f => ({
          id: f.id, action: f.action,
          fields: Array.from(f.elements).map(e => ({ tag:e.tagName, type:e.type, id:e.id, name:e.name })).slice(0,20),
        })),
      } : null;

      return { cases, total, hasNext: !!nextEl, diag };
    })()
  `);
}

// ─── Main runner ──────────────────────────────────────────────────────────────

async function runCourtScraper(mainWindow, config, stopFlag) {
  const {
    supabaseUrl, supabaseKey,
    countyIds,
    fetchDetails = false,   // set true to also pull address + judgment per case
    daysBack = 180,         // how far back to consider a "closed" case as a lead
  } = config;

  const db = (supabaseUrl && supabaseKey)
    ? new SupabaseClient(supabaseUrl, supabaseKey)
    : null;

  const counties = (countyIds?.length)
    ? CORE_COUNTIES.filter(c => countyIds.includes(c.id))
    : CORE_COUNTIES;

  emit(mainWindow, 'court:update', { type: 'status', status: 'running' });
  log(mainWindow, `Starting — ${counties.length} county portal(s)`);

  let totalOpen = 0, totalClosed = 0, totalLeads = 0;

  for (const county of counties) {
    if (stopFlag.stopped) break;

    log(mainWindow, `Opening ${county.name} County portal...`);
    emit(mainWindow, 'court:update', { type: 'county-start', countyId: county.id });

    let scraperWin;
    try {
      scraperWin = await openBrowser(county.url, true);

      // ── CAPTCHA phase ──────────────────────────────────────────────────
      const autoClear = await tryAutoClearCaptcha(scraperWin);
      if (!autoClear) {
        log(mainWindow, `CAPTCHA detected — browser window is open. Solve it then click "Resume" in the app.`);
        emit(mainWindow, 'court:captcha-required', { countyId: county.id, countyName: county.name });

        // Wait for user to signal via IPC, or 3-minute timeout
        let resolved = false;
        await new Promise((res) => {
          const { ipcMain } = require('electron');
          const handler = (_, data) => {
            if (!data.countyId || data.countyId === county.id) {
              ipcMain.removeListener('court:captcha-done', handler);
              resolved = true;
              res();
            }
          };
          ipcMain.on('court:captcha-done', handler);
          setTimeout(() => {
            ipcMain.removeListener('court:captcha-done', handler);
            res();
          }, 180000);
        });

        if (!resolved) {
          log(mainWindow, `CAPTCHA timed out for ${county.name} — skipping`);
          continue;
        }
        log(mainWindow, `CAPTCHA cleared. Resuming...`);
        await sleep(1500);
      }

      // ── Search phase — routed by system type ──────────────────────────
      let searchRes;
      if (county.system === 'benchmark') {
        log(mainWindow, `Benchmark portal — setting date range (6 months) and selecting all foreclosure types...`);
        searchRes = await runBenchmarkSearch(scraperWin);
        if (!searchRes?.ok) {
          log(mainWindow, `Benchmark search error: ${searchRes?.error}`);
          log(mainWindow, `Diagnostics: ${JSON.stringify(searchRes)}`);
          continue;
        }
        log(mainWindow, `Benchmark search submitted — from ${searchRes.dateFrom} to ${searchRes.dateTo}, ${searchRes.selectedCount} foreclosure types selected`);
      } else {
        // Default: CORE system
        log(mainWindow, `CORE portal — selecting "Homestead Residential Foreclosure"...`);
        searchRes = await runSearch(scraperWin);
        if (!searchRes?.ok) {
          log(mainWindow, `Search error: ${searchRes?.error}`);
          if (searchRes?.available)   log(mainWindow, `Available options: ${searchRes.available.join(' | ')}`);
          if (searchRes?.allSelects)  log(mainWindow, `Selects found: ${JSON.stringify(searchRes.allSelects)}`);
          continue;
        }
        log(mainWindow, `Searching "${searchRes.selectedOption}"...`);
      }

      await waitForResultsTable(scraperWin);
      await sleep(1000);

      // ── Extraction phase ───────────────────────────────────────────────
      let allCases = [];
      let pageNum  = 1;

      while (!stopFlag.stopped) {
        log(mainWindow, `Extracting page ${pageNum}...`);
        const { cases, total, hasNext, diag } = county.system === 'benchmark'
          ? await extractBenchmarkCases(scraperWin)
          : await extractPageCases(scraperWin);

        if (pageNum === 1 && diag) {
          log(mainWindow, `Page diagnostic: ${JSON.stringify(diag).substring(0, 300)}`);
        }

        allCases = allCases.concat(cases);

        if (pageNum === 1 && total > 0) {
          log(mainWindow, `Total cases: ${total}`);
          emit(mainWindow, 'court:update', { type: 'total', countyId: county.id, total });
        }

        emit(mainWindow, 'court:update', {
          type: 'progress', countyId: county.id,
          extracted: allCases.length, page: pageNum,
        });

        if (!hasNext || pageNum >= 500) break;  // safety cap at 500 pages
        // Both systems use the same "Next" button click logic
        const moved = await goNext(scraperWin);
        if (!moved) break;
        pageNum++;
      }

      log(mainWindow, `${county.name}: ${allCases.length} cases extracted`);

      // ── Categorize ─────────────────────────────────────────────────────
      const openCases   = allCases.filter(c => !/clos|final|dispos/i.test(c.status));
      const closedCases = allCases.filter(c =>  /clos|final|dispos/i.test(c.status));

      totalOpen   += openCases.length;
      totalClosed += closedCases.length;

      // Send first 200 to UI for display
      emit(mainWindow, 'court:update', {
        type: 'cases',
        countyId: county.id,
        countyName: county.name,
        state: county.state,
        openCount: openCases.length,
        closedCount: closedCases.length,
        openCases:   openCases.slice(0, 200),
        closedCases: closedCases.slice(0, 200),
      });

      // ── Supabase upsert ────────────────────────────────────────────────
      if (db && allCases.length > 0) {
        const records = allCases.map(c => ({
          county:         county.name.toLowerCase(),
          state:          county.state,
          case_number:    c.caseNum,
          defendant_name: c.name,
          filing_date:    c.date || null,
          case_status:    /clos|final|dispos/i.test(c.status) ? 'closed' : 'open',
          case_type:      c.caseType || 'Homestead Residential Foreclosure',
          case_url:       c.href    || null,
          last_checked_at: new Date().toISOString(),
        }));

        // Batch in 500s
        for (let i = 0; i < records.length; i += 500) {
          await db.upsert('court_cases', records.slice(i, i + 500), 'county,case_number');
        }
        log(mainWindow, `Saved ${records.length} cases to Supabase`);

        // Push recently-closed cases to raw_auctions as surplus leads
        const cutoff = new Date(Date.now() - daysBack * 86400000).toISOString().split('T')[0];
        const recentClosed = closedCases.filter(c => !c.date || c.date >= cutoff);

        if (recentClosed.length > 0) {
          const leads = recentClosed.map(c => ({
            source:       `court_${county.id}`,
            platform:     `${county.name} County Clerk`,
            address:      c.name,           // defendant name as placeholder
            state:        county.state,
            county:       county.name,
            auction_type: 'foreclosure',
            scraped_at:   new Date().toISOString(),
            raw_data:     JSON.stringify(c),
          }));
          await db.upsert('raw_auctions', leads, 'source,address');
          totalLeads += recentClosed.length;
          log(mainWindow, `Pushed ${recentClosed.length} closed cases to surplus pipeline`);
        }
      }

    } catch (err) {
      log(mainWindow, `${county.name} error: ${err.message}`);
      emit(mainWindow, 'court:update', { type: 'county-error', countyId: county.id, error: err.message });
    } finally {
      if (scraperWin && !scraperWin.isDestroyed()) scraperWin.destroy();
    }
  }

  const summary = `Complete — ${totalOpen} open, ${totalClosed} closed, ${totalLeads} surplus leads pushed`;
  log(mainWindow, summary);
  emit(mainWindow, 'court:update', { type: 'status', status: 'complete' });
  emit(mainWindow, 'court:done', { totalOpen, totalClosed, totalLeads });
}

module.exports = { runCourtScraper, CORE_COUNTIES };
