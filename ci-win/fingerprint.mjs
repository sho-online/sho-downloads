// Sho offline — hardware fingerprint.
// Built from identifiers that survive a Windows reinstall:
//   1. motherboard/system UUID  (Win32_ComputerSystemProduct.UUID)
//   2. CPU id                   (Win32_Processor.ProcessorId)
//   3. system disk serial       (disk that hosts the Windows drive)
// Deliberately NOT MachineGuid or anything from the registry/OS install.
// Linux branch exists only for development/testing of the pipeline.
//
// Every hardware query is bounded on its own. If a query hangs, the app carries
// on with the value it used last time (kept in fp-cache.json next to the data),
// so the machine keeps the same identity and the licence keeps working. A slow
// machine can never stop the app from opening.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const GENERIC = new Set([
  '', '0', 'NONE', 'UNKNOWN', 'DEFAULT STRING', 'TO BE FILLED BY O.E.M.',
  'SYSTEM SERIAL NUMBER', 'SERIALNUMBER', '00000000-0000-0000-0000-000000000000',
  'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', '03000200-0400-0500-0006-000700080009',
]);

const PER_QUERY_MS = Number(process.env.SHO_FP_QUERY_MS || 2000);
const TOTAL_MS = Number(process.env.SHO_FP_TOTAL_MS || 6000);
// test/CI hook: behave like a machine whose hardware queries all time out
const NO_HW = process.env.SHO_FP_NO_HARDWARE === '1';

function clean(v) {
  const s = String(v == null ? '' : v).trim().toUpperCase();
  return GENERIC.has(s) ? '' : s;
}

// Run a command with a hard deadline. Resolves with stdout, or '' when the
// command is slow, fails or is killed. Never rejects, never waits past `ms`.
function runBounded(cmd, args, ms) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const child = spawn(cmd, args, { windowsHide: true });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        } else {
          child.kill('SIGKILL');
        }
      } catch { /* already gone */ }
      finish('');
    }, ms);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', () => {});
    child.on('error', () => finish(''));
    child.on('close', () => finish(out));
  });
}

function psQuery(body, ms) {
  const slow = process.env.SHO_FP_SLOW || '';
  const wait = slow && body.includes(slow) ? 'Start-Sleep -Seconds 45; ' : '';
  return runBounded('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', wait + body], ms);
}

function readCache(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
}

function writeCache(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  } catch { }
}

function fallbackId(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (raw) return raw;
  } catch { }
  const id = crypto.randomBytes(16).toString('hex');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, id);
  } catch { }
  return id;
}

async function windowsParts(cacheFile) {
  const cache = readCache(cacheFile);
  if (NO_HW) return { parts: [], slowOnes: ['forced'], cache };
  const started = Date.now();
  const budget = () => Math.max(500, Math.min(PER_QUERY_MS, TOTAL_MS - (Date.now() - started)));

  const queries = [
    ['board_uuid', '$u = (Get-CimInstance Win32_ComputerSystemProduct).UUID; Write-Output $u', 'Win32_ComputerSystemProduct'],
    ['cpu_id', '$c = (Get-CimInstance Win32_Processor | Select-Object -First 1).ProcessorId; Write-Output $c', 'Win32_Processor'],
    ['disk_serial', 'try { $d = (Get-Partition -DriveLetter ($env:SystemDrive.TrimEnd(":")) | Get-Disk | Select-Object -First 1).SerialNumber } catch { $d = "" }; Write-Output $d', 'Get-Partition'],
  ];

  const parts = [];
  const slowOnes = [];
  for (const [key, body, marker] of queries) {
    let value = '';
    if (Date.now() - started < TOTAL_MS) {
      const raw = await psQuery(body, budget());
      value = clean(raw);
      if (!value && (process.env.SHO_FP_SLOW || '').includes(marker)) slowOnes.push(key);
      if (!value && !process.env.SHO_FP_SLOW) slowOnes.push(key);
    } else {
      slowOnes.push(key);
    }
    if (!value && cache[key]) { value = cache[key]; }
    if (value) { parts.push([key, value]); cache[key] = value; }
  }
  return { parts, slowOnes, cache };
}

// Development fallback (Linux sandbox): machine-id + DMI product uuid.
function linuxParts() {
  const parts = [];
  if (NO_HW) return parts;
  try {
    const mid = clean(fs.readFileSync('/etc/machine-id', 'utf8'));
    if (mid) parts.push(['machine_id', mid]);
  } catch { }
  try {
    const du = clean(fs.readFileSync('/sys/class/dmi/id/product_uuid', 'utf8'));
    if (du) parts.push(['board_uuid', du]);
  } catch { }
  return parts;
}

export async function deviceFingerprint(opts = {}) {
  const cacheFile = opts.cacheFile || path.join(process.env.SHO_DATA_DIR || '.', 'fp-cache.json');
  const cache = readCache(cacheFile);
  // A stored identity is the identity: once this install had to fall back to a
  // local id, it keeps that id forever. Without this, a machine that was slow on
  // its very first boot would change identity as soon as the hardware answered,
  // and the licence it just activated would stop matching. (defect 1, Dec 11)
  const pinned = Array.isArray(cache.__pin) ? cache.__pin.filter(a => Array.isArray(a) && a.length === 2) : null;
  let parts;
  let slow = [];
  if (pinned && pinned.length) {
    parts = pinned.map(([k, v]) => [String(k), String(v)]);
    slow = ['stored'];
  } else {
    if (process.platform === 'win32') {
      const got = await windowsParts(cacheFile);
      parts = got.parts;
      slow = got.slowOnes;
      Object.assign(cache, got.cache || {});
    } else {
      parts = linuxParts();
    }
    if (!parts.length) {
      // nothing readable and nothing cached: keep a stable local identity so the
      // app still opens and can still be activated; the log line is the only trace.
      parts = [['local_id', fallbackId(cacheFile.replace(/\.json$/, '') + '-fallback.id').toUpperCase()]];
      slow.push('local_id');
    }
    if (parts.length < 2) {
      // One hardware part alone (a CPU id, say) repeats across machines of the same
      // model, so two customers would collide on one identity. A random per-install
      // part makes the identity unique without needing a second hardware source.
      parts.push(['install_id', fallbackId(cacheFile.replace(/\.json$/, '') + '-install.id').toUpperCase()]);
      slow.push('install_id');
    }
    if (parts.some(([k]) => k === 'local_id' || k === 'install_id')) {
      cache.__pin = parts;
    }
    writeCache(cacheFile, cache);
  }
  const material = parts.map(([k, v]) => k + '=' + v).join('|');
  const hash = crypto.createHash('sha256').update('sho-fp-v1|' + material).digest('hex');
  return {
    hash,
    short: hash.slice(0, 4) + '-' + hash.slice(4, 8) + '-' + hash.slice(8, 12),
    components: parts.map(([k]) => k),
    slow,
  };
}
