'use strict';
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { exec } = require('child_process');

function readFile(filePath) {
  try {
    const abs = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
    if (!fs.existsSync(abs)) return { ok: false, error: `File not found: ${abs}` };
    const stat = fs.statSync(abs);
    if (stat.size > 5 * 1024 * 1024) return { ok: false, error: 'File too large (5 MB limit)' };
    const content = fs.readFileSync(abs, 'utf8');
    return { ok: true, path: abs, sizeBytes: stat.size, content };
  } catch (e) { return { ok: false, error: e.message }; }
}

function writeFile(filePath, content) {
  try {
    const abs = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return { ok: true, path: abs, bytes: Buffer.byteLength(content, 'utf8') };
  } catch (e) { return { ok: false, error: e.message }; }
}

function listDir(dirPath) {
  try {
    const abs = dirPath
      ? (path.isAbsolute(dirPath) ? dirPath : path.resolve(dirPath))
      : os.homedir();
    if (!fs.existsSync(abs)) return { ok: false, error: `Not found: ${abs}` };
    const entries = fs.readdirSync(abs, { withFileTypes: true }).map(e => {
      const full = path.join(abs, e.name);
      let sizeBytes = null;
      if (e.isFile()) try { sizeBytes = fs.statSync(full).size; } catch {}
      return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', path: full, sizeBytes };
    });
    return { ok: true, path: abs, count: entries.length, entries };
  } catch (e) { return { ok: false, error: e.message }; }
}

function runCommand(cmd, timeoutMs = 20000) {
  return new Promise(resolve => {
    exec(cmd, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok:       !err || err.code === 0,
        exitCode: err?.code ?? 0,
        stdout:   (stdout || '').slice(0, 10000),
        stderr:   (stderr || '').slice(0, 3000),
      });
    });
  });
}

function getSysInfo() {
  const cpus = os.cpus();
  return {
    ok:          true,
    platform:    os.platform(),
    arch:        os.arch(),
    hostname:    os.hostname(),
    uptimeHours: Math.round(os.uptime() / 360) / 10,
    totalMemMB:  Math.round(os.totalmem() / 1024 / 1024),
    freeMemMB:   Math.round(os.freemem()  / 1024 / 1024),
    cpuCores:    cpus.length,
    cpuModel:    cpus[0]?.model || 'unknown',
    homeDir:     os.homedir(),
    nodeVersion: process.version,
    pid:         process.pid,
  };
}

module.exports = { readFile, writeFile, listDir, runCommand, getSysInfo };
