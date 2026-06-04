'use strict';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function withRetry(fn, maxRetries = 3, baseDelayMs = 1000) {
  let lastErr;
  for (let i = 0; i < maxRetries; i++) {
    try { return await fn(); } catch (e) {
      lastErr = e;
      if (i < maxRetries - 1) await sleep(baseDelayMs * Math.pow(2, i));
    }
  }
  throw lastErr;
}

function rateLimiter(callsPerSecond = 1) {
  let lastCall = 0;
  const gap = 1000 / callsPerSecond;
  return async () => {
    const now  = Date.now();
    const wait = gap - (now - lastCall);
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
  };
}

function timer(label) {
  const start = Date.now();
  return () => ({ label, ms: Date.now() - start });
}

module.exports = { sleep, withRetry, rateLimiter, timer };
