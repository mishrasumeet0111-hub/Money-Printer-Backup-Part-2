'use strict';

// Skip Tracer Engine — Tracerfy API
// Each worker claims an address, calls Tracerfy, writes result to Supabase.
// When a county batch fully traces → signals Bot Terminal Bot 2 → Bot 3.

const { SupabaseClient, sleep } = require('./utils');

const NUM_WORKERS    = 10;
const WORKER_STAGGER = 400; // ms between worker launches

// ─── TRACERFY API ─────────────────────────────────────────────────────────────
async function traceWithTracerfy(addr, city, state, zip, apiKey) {
  if (!apiKey) return null;
  try {
    const res = await fetch('https://tracerfy.com/v1/api/trace/lookup/', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: addr, city, state, zip: zip || '', find_owner: true }),
    });
    if (!res.ok) return null;
    const data = await res.json();

    if (!data.hit || !Array.isArray(data.persons) || data.persons.length === 0) return null;

    // Prefer confirmed property owner; fall back to first non-deceased person
    const person = data.persons.find((p) => p.property_owner === true && !p.deceased)
      || data.persons.find((p) => !p.deceased)
      || data.persons[0];

    const name = person.full_name
      || [person.first_name, person.last_name].filter(Boolean).join(' ').trim()
      || null;

    const rawPhones = Array.isArray(person.phones) ? person.phones : [];
    const sortedPhones = [...rawPhones].sort((a, b) => (a.rank || 99) - (b.rank || 99));
    const phones = sortedPhones.map((p) => {
      const digits = (p.number || '').replace(/\D/g, '');
      if (digits.length === 10) return `(${digits.slice(0,3)}) ${digits.slice(3,6)}-${digits.slice(6)}`;
      return null;
    }).filter(Boolean);

    const rawEmails = Array.isArray(person.emails) ? person.emails : [];
    const emails = rawEmails
      .sort((a, b) => (a.rank || 99) - (b.rank || 99))
      .map((e) => e.email).filter(Boolean);

    const confidence = name
      ? Math.min(2 + (phones.length > 0 ? 1 : 0) + (phones.length >= 3 ? 1 : 0) + (emails.length > 0 ? 1 : 0), 5)
      : 0;

    return { name, phones, emails, confidence };
  } catch (_) {
    return null;
  }
}

// ─── TRACE ONE ADDRESS ────────────────────────────────────────────────────────
async function traceAddress(rec, workerId, win, tracerfyKey) {
  const addr  = (rec.address || '').trim();
  const city  = (rec.county  || '').trim();
  const state = (rec.state   || '').trim().toUpperCase();
  const zip   = (rec.zip     || '').trim();

  if (win && !win.isDestroyed()) {
    win.webContents.send('skip-tracer:update', {
      workerId, status: 'searching', source: 'Tracerfy',
      address: addr, county: city, state, amount: rec.amount,
      message: 'Checking Tracerfy...',
    });
  }

  const tf = await traceWithTracerfy(addr, city, state, zip, tracerfyKey);
  return tf && tf.name
    ? { name: tf.name, phone: tf.phones[0] || null, email: tf.emails[0] || null, confidence: tf.confidence }
    : { name: null, phone: null, email: null, confidence: 0 };
}

// ─── SINGLE WORKER ───────────────────────────────────────────────────────────
async function runWorker(workerId, win, db, stopFlag, claimNext, batchCounters, onBatchComplete, tracerfyKey) {
  while (!stopFlag.stopped) {
    const rec = claimNext();
    if (!rec) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('skip-tracer:update', {
          workerId, status: 'idle', message: 'Queue empty.', address: '', source: '',
        });
      }
      break;
    }

    const result = await traceAddress(rec, workerId, win, tracerfyKey);

    if (result.name) {
      try {
        await db.update('surplus_funds', {
          owner_name:    result.name,
          phone:         result.phone  || null,
          contact_email: result.email  || null,
        }, `id=eq.${rec.id}`);
      } catch (_) {}
    }

    if (win && !win.isDestroyed()) {
      win.webContents.send('skip-tracer:update', {
        workerId,
        status:     result.name ? 'found' : 'not_found',
        address:    rec.address,
        county:     rec.county,
        state:      rec.state,
        amount:     rec.amount,
        ownerName:  result.name,
        phone:      result.phone,
        confidence: result.confidence,
        source:     'Tracerfy',
        message:    result.name
          ? `Found: ${result.name}${result.phone ? ' | ' + result.phone : ''}`
          : `No owner found — ${rec.address}`,
      });
    }

    // Track batch completion
    const batchKey = rec.batch_id || `${rec.state}_${rec.county}`;
    if (batchCounters[batchKey]) {
      batchCounters[batchKey].done++;
      if (batchCounters[batchKey].done >= batchCounters[batchKey].total) {
        onBatchComplete(rec.county, rec.state, batchKey, batchCounters[batchKey].total);
      }
    }
  }
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
async function runSkipTracer(win, config, stopFlag) {
  const { supabaseUrl, supabaseKey, tracerfyKey } = config;
  const db = new SupabaseClient(supabaseUrl, supabaseKey);

  for (let i = 1; i <= NUM_WORKERS; i++) {
    if (win && !win.isDestroyed()) {
      win.webContents.send('skip-tracer:update', {
        workerId: i, status: 'idle', message: 'Loading queue...', address: '', source: '',
      });
    }
  }

  let records;
  try {
    records = await db.select(
      'surplus_funds',
      'select=id,address,county,state,amount,batch_id&owner_name=is.null&address=not.is.null&order=amount.desc&limit=2000'
    );
  } catch (err) {
    for (let i = 1; i <= NUM_WORKERS; i++) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('skip-tracer:update', {
          workerId: i, status: 'error', message: `DB error: ${err.message}`, address: '', source: '',
        });
      }
    }
    return;
  }

  const valid = (records || []).filter(r =>
    r.address && r.address.length > 5 && /\d/.test(r.address)
  );

  if (valid.length === 0) {
    for (let i = 1; i <= NUM_WORKERS; i++) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('skip-tracer:update', {
          workerId: i, status: 'idle', message: 'No addresses. Run Bot 1 first.', address: '', source: '',
        });
      }
    }
    return;
  }

  const batchCounters = {};
  for (const rec of valid) {
    const key = rec.batch_id || `${rec.state}_${rec.county}`;
    if (!batchCounters[key]) {
      batchCounters[key] = { total: 0, done: 0, county: rec.county, state: rec.state };
    }
    batchCounters[key].total++;
  }

  let queueIdx = 0;
  const claimed = new Set();
  function claimNext() {
    while (queueIdx < valid.length) {
      const rec = valid[queueIdx++];
      if (!claimed.has(rec.id)) { claimed.add(rec.id); return rec; }
    }
    return null;
  }

  function onBatchComplete(county, state, batchKey, count) {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('bot:update', {
      botNum: 2, status: 'running', processed: count, queued: 0,
      log: `[Skip Tracer] BATCH COMPLETE — ${county}, ${state}: ${count} records traced. Passing to Bot 3 (Sorter)...`,
    });
    win.webContents.send('skip-tracer:county-complete', { county, state, batchKey, count });
  }

  const workerPromises = [];
  for (let i = 1; i <= NUM_WORKERS; i++) {
    await sleep(WORKER_STAGGER);
    if (stopFlag.stopped) break;
    workerPromises.push(
      runWorker(i, win, db, stopFlag, claimNext, batchCounters, onBatchComplete, tracerfyKey || '')
    );
  }

  await Promise.all(workerPromises);

  if (win && !win.isDestroyed()) {
    win.webContents.send('skip-tracer:done', { total: valid.length });
  }
}

// ─── SINGLE-ADDRESS TEST ──────────────────────────────────────────────────────
async function testSingleAddress(win, { address, city, state, zip, tracerfyKey }, stopFlag) {
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('skip-tracer:test-update', data);
  };

  send({ phase: 'checking', sourceIndex: 0, source: 'Tracerfy' });

  let row;
  if (tracerfyKey) {
    const tf = await traceWithTracerfy(address, city, state, zip, tracerfyKey);
    if (tf && (tf.name || tf.phones.length > 0)) {
      row = { source: 'Tracerfy', status: 'found', names: tf.name ? [tf.name] : [], phones: tf.phones.slice(0, 3), emails: tf.emails.slice(0, 3) };
    } else {
      row = { source: 'Tracerfy', status: 'no_match', names: [], phones: [], emails: [] };
    }
  } else {
    row = { source: 'Tracerfy', status: 'no_key', names: [], phones: [], emails: [] };
  }

  send({ phase: 'source_done', sourceIndex: 0, ...row });

  const final = row.names.length > 0
    ? { name: row.names[0], phone: row.phones[0] || null, email: row.emails?.[0] || null, confidence: 5, candidates: [] }
    : { name: null, phone: null, email: null, confidence: 0, candidates: [] };

  if (win && !win.isDestroyed()) {
    win.webContents.send('skip-tracer:test-result', {
      address, city, state, zip,
      sourceResults: [row],
      final,
    });
  }
}

module.exports = { runSkipTracer, testSingleAddress };
