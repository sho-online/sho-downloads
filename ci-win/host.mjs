// Sho offline — local host: license gate in front of the Sho app.
// Serves on 127.0.0.1 only. App data lives in ./data (D1 SQLite), license in ./data/license.key.

import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// (Dec 12) حد أقصى اتنين طلبات في نفس الوقت على miniflare: أكتر من كده بيرجّع "fetch failed".
let _mfActive = 0; const _mfQueue = [];
function mfSlot() {
  return new Promise(res => { if (_mfActive < 2) { _mfActive++; res(); } else _mfQueue.push(res); });
}
function mfFree() {
  const next = _mfQueue.shift();
  if (next) next(); else if (_mfActive > 0) _mfActive--;
}
import { deviceFingerprint } from './fingerprint.mjs';
import { osInstallId, activationDir } from './osinstall.mjs';
import { makeVerifier, licenseState, tryCheckin, tryActivateCode } from './license.mjs';
import { importUpdateKeys, fetchManifest, decideUpdate, runAppUpdate } from './update.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.on('uncaughtException', e => console.error('[sho] uncaught:', (e && e.code) || '', e && e.message));
process.on('unhandledRejection', e => console.error('[sho] unhandled:', (e && e.code) || '', (e && e.message) || String(e)));
const T0 = Date.now();
const stage = n => console.log('[sho] +' + (Date.now() - T0) + 'ms ' + n);
// ---- config (Dec 11, defect 2) ----
// A truncated or hand-edited sho.config.json used to throw *after* the port was
// open: the process kept the port, never finished booting, and the customer got a
// page that spins forever with no message. Parse it here, validate it before the
// app starts, and if it is unusable serve one clear page instead of a dead port.
const CONFIG_FILE = path.join(__dirname, 'sho.config.json');
let config = {};
const CONFIG_PROBLEMS = [];
try {
  config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  if (!config || typeof config !== 'object' || Array.isArray(config)) { CONFIG_PROBLEMS.push('config_not_object'); config = {}; }
} catch (e) {
  CONFIG_PROBLEMS.push('config_json');
  console.log('[sho] sho.config.json is not readable JSON: ' + (e && e.message));
}

// What makes the config unusable. Checked before miniflare and before the licence
// verifier, so a bad key can never surface as an exception mid-boot.
async function configProblems() {
  const p = CONFIG_PROBLEMS.slice();
  const c = config || {};
  if (!/^https?:\/\/[^\s]+$/i.test(String(c.serverUrl || ''))) p.push('serverUrl');
  if (!c.appDir || typeof c.appDir !== 'string') p.push('appDir');
  else if (!fs.existsSync(path.resolve(__dirname, c.appDir))) p.push('appDir_missing');
  if (c.port != null && !(Number.isInteger(Number(c.port)) && Number(c.port) > 0 && Number(c.port) < 65536)) p.push('port');
  try { await makeVerifier(c); } catch { p.push('signPublicKey'); }
  try { const k = await importUpdateKeys(c.updateKeys || {}); if (!Object.keys(k || {}).length) console.log('[sho] warning: no usable update key in the config - app updates are off'); } catch { console.log('[sho] warning: update keys unusable - app updates are off'); }
  return p;
}

const FATAL_TEXT = {
  config_json: 'ملف إعدادات البرنامج تلف أو اتعدل غلط',
  config_not_object: 'ملف إعدادات البرنامج تلف أو اتعدل غلط',
  signPublicKey: 'مفتاح الترخيص في ملف الإعدادات مش سليم',
  serverUrl: 'عنوان سيرفر الترخيص في ملف الإعدادات مش سليم',
  appDir: 'ملفات البرنامج نفسه ناقصة',
  appDir_missing: 'ملفات البرنامج نفسه ناقصة',
  port: 'رقم البورت في ملف الإعدادات مش سليم',
  boot_error: 'حصلت مشكلة والبرنامج وقف وهو بيفتح',
  boot_timeout: 'البرنامج خد وقت طويل وهو بيفتح',
  request: 'حصلت مشكلة في الصفحة',
};

// One page the customer can read, instead of a page that spins with nothing on it.
function bootErrorPage(err) {
  const code = String((err && err.code) || 'boot_error');
  const starting = code === 'boot_timeout';
  const why = FATAL_TEXT[code] || FATAL_TEXT.boot_error;
  const head = starting
    ? 'البرنامج لسه بيفتح…'
    : 'البرنامج مش قادر يفتح';
  const body = starting
    ? 'لو الصفحة فضلت كده أكتر من دقيقتين، اقفل البرنامج وافتحه تاني من الاختصار اللي على الديسكتوب.'
    : 'اقفل البرنامج وافتحه تاني من الاختصار اللي على الديسكتوب. لو المشكلة فضلت، اعمل تثبيت من جديد بنفس ملف الإعداد اللي جالك — بيانات المحل والترخيص مش هيتأثروا.';
  return '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + (starting ? '<meta http-equiv="refresh" content="5">' : '')
    + '<title>شو</title><style>'
    + 'html,body{margin:0;height:100%;background:#0f172a;color:#e2e8f0;font-family:system-ui,"Segoe UI",Tahoma,sans-serif}'
    + '.w{max-width:560px;margin:0 auto;padding:14vh 24px;text-align:center}'
    + 'h1{font-size:26px;margin:0 0 18px;font-weight:700}'
    + 'p{font-size:17px;line-height:1.9;margin:0 0 14px;color:#cbd5e1}'
    + '.b{display:inline-block;margin-top:10px;padding:10px 18px;border-radius:10px;background:#1e293b;color:#94a3b8;font-size:13px}'
    + '</style></head><body data-boot-error="' + code + '"><div class="w">'
    + '<h1>' + head + '</h1><p>' + why + '.</p><p>' + body + '</p>'
    + '<div class="b">كود المشكلة: ' + code + '</div>'
    + '</div></body></html>';
}

function serveBootError(res, err) {
  const code = String((err && err.code) || 'boot_error');
  const starting = code === 'boot_timeout';
  try {
    res.writeHead(starting ? 503 : 500, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': starting ? '5' : '0', 'Cache-Control': 'no-store' });
    res.end(bootErrorPage(err));
  } catch { try { res.end(); } catch { } }
}

// ---- minimum OS (Eslam, Dec 4): Windows 10 or 11 only. Older Windows has
// weaker protection, so the program refuses to run there and says why.
// os.release(): Windows 10/11 = 10.0.x, 8.1 = 6.3, 8 = 6.2, 7 = 6.1.
export function windowsTooOld(release) {
  const maj = parseInt(String(release).split('.')[0], 10);
  return Number.isFinite(maj) && maj < 10;
}
if (process.platform === 'win32' && windowsTooOld(os.release())) {
  console.log('');
  console.log('  البرنامج ده بيشتغل على ويندوز 10 أو 11 بس.');
  console.log('  نسخة الويندوز عندك أقدم (' + os.release() + ') وحمايتها أضعف،');
  console.log('  عشان كده البرنامج مش هيفتح عليها. حدّث الويندوز لـ 10 أو 11.');
  console.log('');
  setTimeout(() => process.exit(1), 30000);
  await new Promise(() => { });
}
// LAN mode (Eslam, Dec 4: offline edition = computers only, two PCs on one Wi-Fi).
// When true, PC1 serves the app to the whole network and the second PC just
// opens a browser to PC1's address — one dataset, no sync. Default off.
const LAN = config.lan === true;
function lanAddresses() {
  // the address the phone should use: the shop's own Wi-Fi/Ethernet first, virtual
  // adapters (VMware, VirtualBox, Hyper-V, VPN clients) last, private ranges before others.
  const score = (name, ip) => {
    const n = String(name || '').toLowerCase();
    let s = 0;
    if (/wi-?fi|wlan|wireless/.test(n)) s -= 40;
    if (/ethernet|eth|lan/.test(n)) s -= 30;
    if (/vmware|virtualbox|vbox|hyper-v|vethernet|docker|tailscale|zerotier|tap|tun|loopback|bluetooth/.test(n)) s += 60;
    if (/^192\.168\./.test(ip)) s -= 6;
    else if (/^10\./.test(ip)) s -= 4;
    else if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(ip)) s -= 2;
    else s += 20;
    return s;
  };
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ ip: a.address, s: score(name, a.address) });
    }
  }
  out.sort((x, y) => x.s - y.s);
  return out.map(x => x.ip);
}
// the Wi-Fi name shown next to the code and carried in the QR (Windows only, best effort)
let ssidCache = { at: 0, v: '' };
function wifiSsid() {
  if (Date.now() - ssidCache.at < 30000) return ssidCache.v;
  let v = '';
  try {
    const txt = String(execFileSync('netsh', ['wlan', 'show', 'interfaces'], { timeout: 4000, windowsHide: true }) || '');
    const m = txt.match(/^\s*SSID\s*:\s*(.+)$/m);
    if (m) v = m[1].trim();
  } catch { }
  ssidCache = { at: Date.now(), v };
  return v;
}
// codes are shown in Arabic-Indic digits; accept either form from the phone
function normDigits(v) {
  return String(v == null ? '' : v)
    .replace(/[\u0660-\u0669]/g, c => String(c.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, c => String(c.charCodeAt(0) - 0x06F0))
    .replace(/\D/g, '');
}
// A browser on the second PC is not loopback: it gets a gate that points to PC1.
function renderGate(isRemote) {
  if (!isRemote) return gateHtml;
  return gateHtml.replace('<head>', '<head>\n<script>window.SHO_REMOTE=true</script>');
}
// This build's licensing version; serials are locked per version.
// Single source of truth: app/dist/version.json -> "lic" (falls back to the config field),
// so a new build cannot drift and refuse every licence already sold.
const APP_VERSION = (() => {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(__dirname, config.appDir || 'app', 'dist', 'version.json'), 'utf8'));
    return v.lic || config.appVersion || v.id || '1.0.0';
  } catch (e) { return config.appVersion || '1.0.0'; }
})();

// ---- self check (Dec 10): after an update the updater runs this to prove the new
// tree loads before it is kept. Side effect free: no server, no miniflare, no files.
if (process.argv.includes('--selfcheck')) {
  const problems = [];
  try { JSON.parse(fs.readFileSync(path.join(__dirname, 'sho.config.json'), 'utf8')); } catch { problems.push('config'); }
  for (const f of ['gate.html', 'host.mjs', 'license.mjs', 'update.mjs', 'osinstall.mjs', 'fingerprint.mjs', 'eod.js']) {
    if (!fs.existsSync(path.join(__dirname, f))) problems.push(f);
  }
  try {
    await makeVerifier(config);
  } catch { problems.push('license-key'); }
  try {
    await importUpdateKeys(config.updateKeys || {});
  } catch { problems.push('update-keys'); }
  if (licenseState({ device: 'x' }, 'x', null, APP_VERSION).state !== 'active') problems.push('license-state');
  console.log(problems.length ? 'selfcheck FAILED: ' + problems.join(',') : 'selfcheck ok');
  process.exit(problems.length ? 1 : 0);
}
if (config.appVersion && config.appVersion !== APP_VERSION) {
  console.log('[sho] warning: sho.config.json appVersion ' + config.appVersion + ' differs from version.json ' + APP_VERSION + ' - using ' + APP_VERSION);
}
const appDir = path.resolve(__dirname, String(config.appDir || 'app'));
// The data folder NEVER lives inside a build folder (Dec 10, final25): every build
// installs into its own folder, and the installer clears older folders - a data
// folder under them was wiped with every upgrade (licence, fingerprint, shop DB).
// The launcher passes the one stable path; the fallback keeps dev runs working.
const dataDir = process.env.SHO_DATA_DIR || path.join(process.env.LOCALAPPDATA || path.dirname(__dirname), 'Sho-Offline', 'data');
fs.mkdirSync(dataDir, { recursive: true });
// every write in this file creates its folder first: no open() on a missing folder
fs.mkdirSync(path.join(dataDir, 'd1'), { recursive: true });

// ---- LAN linking (Dec 11): the phone pairs with this machine over the shop Wi-Fi only.
// State lives in <data>/link.json: the allowed-device count, the paired devices and the
// one-time pairing code. No internet is involved at any step.
const LINK_FILE = path.join(dataDir, 'link.json');
const LINK_DEFAULT_LIMIT = 3;
function linkLoad() {
  try { return JSON.parse(fs.readFileSync(LINK_FILE, 'utf8')); } catch { }
  return { limit: LINK_DEFAULT_LIMIT, devices: [], code: null };
}
function linkSave(st) {
  try { fs.writeFileSync(LINK_FILE, JSON.stringify(st)); } catch (e) { console.log('[sho] link save failed', e && e.message); }
}
function linkCodeNew(st) {
  const v = String(Math.floor(100000 + Math.random() * 900000));
  st.code = { value: v, expires: Date.now() + 10 * 60 * 1000, attempts: 0 };
  return st.code;
}
function linkApproved(st) { return (st.devices || []).filter(d => d.approved).length; }
function linkHash(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }
function linkFindByToken(st, token) {
  if (!token) return null;
  const h = linkHash(token);
  return (st.devices || []).find(d => d.approved && d.tokenHash === h) || null;
}
function readBody(req) {
  return (async () => { const c = []; for await (const x of req) c.push(x); try { return JSON.parse(Buffer.concat(c).toString('utf8') || '{}'); } catch { return {}; } })();
}
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const LINK_FULL_MSG = '\u0648\u0635\u0644\u062a \u0644\u0644\u062d\u062f \u0627\u0644\u0623\u0642\u0635\u0649 \u0644\u0639\u062f\u062f \u0627\u0644\u0623\u062c\u0647\u0632\u0629 \u0627\u0644\u0645\u0631\u0628\u0648\u0637\u0629. \u0627\u0632\u0648\u062f \u0627\u0644\u0631\u0642\u0645 \u0645\u0646 \u0625\u0639\u062f\u0627\u062f\u0627\u062a \u0627\u0644\u0631\u0628\u0637 \u0623\u0648 \u0627\u0645\u0633\u062d \u062c\u0647\u0627\u0632 \u0645\u0646 \u0627\u0644\u0642\u0627\u0626\u0645\u0629.';

const ensureDir = p => { try { fs.mkdirSync(p, { recursive: true }); } catch { } };
const readJsonEarly = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJsonEarly = (p, o) => { try { ensureDir(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(o, null, 2)); } catch { } };
const DRIVES_FILE = path.join(dataDir, 'drives.json');
const SCHEMA_STAMP = path.join(dataDir, 'schema.stamp');
const LOCK_FILE = path.join(dataDir, 'instance.lock');
const PORT_DIR = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Sho-Offline');

// ---- one copy per data folder (Dec 10): two builds installed today can both be
// launched, and two servers on one D1 folder is what produced the ENOENT pair and
// the "could not start" dialog. The second copy never starts a server: it reports
// the running one (pid + port) and exits, and the launcher opens that window.
function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}
async function pingLocal(p) {
  if (!p) return false;
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1500);
    const r = await fetch('http://127.0.0.1:' + p + '/__gate/api/ping', { signal: ac.signal });
    clearTimeout(t);
    return !!r.ok;
  } catch { return false; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function postShutdown(p) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 2000);
    await fetch('http://127.0.0.1:' + p + '/__gate/api/shutdown', { method: 'POST', signal: ac.signal });
    clearTimeout(t);
    return true;
  } catch { return false; }
}
const prevLock = readJsonEarly(LOCK_FILE, null);
if (prevLock && pidAlive(prevLock.pid)) {
  const p = Number(prevLock.port) || 0;
  const sameBuild = String(prevLock.build || '') === __dirname;
  if (await pingLocal(p)) {
    if (sameBuild) {
      try { ensureDir(PORT_DIR); fs.writeFileSync(path.join(PORT_DIR, 'port.txt'), String(p)); } catch { }
      console.log('[sho] already running: pid ' + prevLock.pid + ' port ' + p + ' (this copy will not start a second server)');
      process.exit(3);
    }
    // an older build is holding the shop's data: take over without asking the user
    console.log('[sho] an older copy is serving on port ' + p + ' (' + (prevLock.build || 'unknown build') + ') - asking it to stop');
    await postShutdown(p);
    for (let i = 0; i < 20; i++) { if (!(await pingLocal(p))) break; await sleep(200); }
    if (await pingLocal(p)) {
      console.log('[sho] older copy did not stop on its own - stopping pid ' + prevLock.pid);
      try { process.kill(prevLock.pid); } catch { }
      await sleep(600);
    }
    try { fs.rmSync(LOCK_FILE, { force: true }); } catch { }
  } else {
    console.log('[sho] stale lock: pid ' + prevLock.pid + ' (port ' + (p || '?') + ') is not answering - removing it');
    try { fs.rmSync(LOCK_FILE, { force: true }); } catch { }
  }
} else if (prevLock) {
  console.log('[sho] stale lock: pid ' + (prevLock.pid || '?') + ' is gone - removing it');
  try { fs.rmSync(LOCK_FILE, { force: true }); } catch { }
}
try { ensureDir(path.dirname(LOCK_FILE)); fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, port: 0, build: __dirname, at: new Date().toISOString() })); } catch { }
const clearLock = () => {
  try { const l = readJsonEarly(LOCK_FILE, null); if (l && l.pid === process.pid) fs.rmSync(LOCK_FILE, { force: true }); } catch { }
};
process.on('exit', clearLock);
process.on('SIGINT', () => { clearLock(); process.exit(0); });
process.on('SIGTERM', () => { clearLock(); process.exit(0); });

// ---- early bind (Dec 10): the window opens on the app URL immediately, so the port
// must exist within a few hundred ms. Requests wait on readyPromise until the app is
// actually up, instead of the user waiting on a splash screen.
let markReady;
let readyDone = false, readyError = null;
const readyPromise = new Promise(r => {
  markReady = (err) => { if (readyDone) return; readyDone = true; readyError = err || null; r(); };
});
// A boot that throws must not leave the port open with no answer: the request
// gets a readable page instead of a spinner. (defect 2)
process.on('uncaughtException', () => { if (!readyDone) markReady({ code: 'boot_error' }); });
process.on('unhandledRejection', () => { if (!readyDone) markReady({ code: 'boot_error' }); });
const handler = async (req, res) => {
  try {
    await readyPromise;
    if (readyError) return serveBootError(res, readyError);
    return await handleRequest(req, res);
  } catch (e) {
    console.log('[sho] request failed: ' + ((e && e.message) || e));
    return serveBootError(res, { code: 'request' });
  }
};
const PORT_FILE = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Sho-Offline', 'port.txt');
try { fs.rmSync(PORT_FILE, { force: true }); } catch { }
function listenOnce(p) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    const onErr = (e) => { srv.removeListener('listening', onOk); srv.removeAllListeners('error'); try { srv.close(); } catch { } reject(e); };
    const onOk = () => { srv.removeListener('error', onErr); resolve(srv); };
    srv.once('error', onErr);
    srv.once('listening', onOk);
    try { srv.listen(p, LAN ? '0.0.0.0' : '127.0.0.1'); }
    catch (e) { onErr(e); }
  });
}
// (Dec 12) النسخة اليومية بتتعمل من الهوست في الخلفية بعد ما البرنامج يفتح، مش جوه أول
// تحميل للشاشة: محل كبير كان بيتوقف لما النسخة تيجي في نص الفتح.
async function autoBackupTick() {
  try { await mf.dispatchFetch('http://sho.local/api/__auto-backup', { method: 'POST' }); } catch (e) { }
}
setTimeout(autoBackupTick, 120000);
setInterval(autoBackupTick, 60 * 60 * 1000);

// (Dec 12) تسخين تقارير: بعد أي تعديل بنعيد حساب آخر التقارير اللي اتفتحت، عشان فتحها يبقى فوري.
async function prewarmTick() {
  try { await mf.dispatchFetch('http://sho.local/api/__prewarm', { method: 'POST' }); } catch (e) { }
}
setTimeout(prewarmTick, 6000);
setInterval(prewarmTick, 3000);

const wantPort = Number(process.env.SHO_PORT) || 0;
const candidates = [];
if (wantPort) candidates.push(wantPort);
const cfgPort = Number(config.port) || 8787;
// final30: stay inside the range the installer opens in the firewall (8787-8836)
for (let i = 0; i < 50; i++) candidates.push(cfgPort + i);
for (let i = 0; i < 30; i++) candidates.push(20000 + Math.floor(Math.random() * 20000));
let server = null, port = null;
for (const cand of candidates) {
  try { server = await listenOnce(cand); port = cand; break; }
  catch (e) { /* busy: try the next one, silently */ }
}
if (port === null) {
  console.error('[sho] no free port for the local server');
  process.exit(1);
}
stage('port bound: ' + port);
try { fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, port, build: __dirname, at: new Date().toISOString() })); } catch { }
try { ensureDir(path.dirname(PORT_FILE)); fs.writeFileSync(PORT_FILE, String(port)); } catch { }
// the port is open from here on: whatever happens next, the browser gets an answer
const bootWatchdog = setTimeout(() => { if (!readyDone) markReady({ code: 'boot_timeout' }); }, 45000);
if (bootWatchdog.unref) bootWatchdog.unref();
const CFG_PROBLEMS = await configProblems();
if (CFG_PROBLEMS.length) {
  console.log('[sho] config unusable (' + CFG_PROBLEMS.join(',') + ') - serving the error page on ' + port);
  markReady({ code: CFG_PROBLEMS[0] });
  await new Promise(() => { });   // keep serving the page; never boot the app on a broken config
}

// miniflare: ships in ./node_modules for customers; dev overrides with miniflareFrom in config
const require = createRequire(config.miniflareFrom || path.join(__dirname, 'host.mjs'));
const { Miniflare } = require('miniflare');

const FP_FILE = path.join(dataDir, 'fingerprint.json');
const CHECKIN_EVERY_MS = 2 * 60 * 60 * 1000; // every 2 hours (Eslam, Dec 11): a suspended licence stops within two hours online; a restart always checks

// Activation state lives OUTSIDE the Sho folder, tied to this Windows install
// (Eslam, Dec 4: no activation without internet, first time or after any new
// Windows). A fresh Windows wipes ProgramData -> activation required again.
// The folder alone never carries activation: copying it to another PC gives
// nothing, and a folder backup cannot smuggle a suspended license back.
const actDir = activationDir();
const ACT_FILE = path.join(actDir, 'activation.json');
const OSID_FILE = path.join(dataDir, 'osid.json');
let osId = (readJsonEarly(OSID_FILE, null) || {}).id || '';
if (osId) { stage('os id from cache'); }
else {
  // '' means the read was incomplete: fall back to the id the activation marker
  // already carries rather than inventing a new one for this Windows install.
  const prevForOs = readJsonEarly(ACT_FILE, null);
  osId = (await osInstallId()) || (prevForOs && prevForOs.osId) || '';
  if (osId) writeJsonEarly(OSID_FILE, { id: osId, at: new Date().toISOString() });
  stage('os id computed');
}
const readMarker = () => readJson(ACT_FILE, null);

// ---- no stale licence identity may survive (Dec 10) -------------------------
// The trap Eslam kept hitting: an activation marker or licence file left on this
// PC by an earlier build, a copied data folder, or a previous Windows install
// makes a NEW install look like a device already bound to someone else's licence.
// On every start, if what is on disk was written for a different Windows install
// (or is half-written: an activation with no device key behind it),
// it is forgotten here so the program opens on a clean activation screen instead
// of arguing with the customer. The shop database is never touched.
//
// Dec 10 (final26) — the bug that made every restart ask for activation again:
// this edition keeps the signed licence INSIDE the activation marker and never
// writes a separate data\license.key, but the guard demanded license.key and
// device.json together and wiped both when license.key was missing. Activation
// therefore survived exactly one run. The marker alone is now the unit that
// matters, and osid.json is never deleted (it is the Windows-install cache, not
// licence identity, and deleting it made the OS id flip on the next start).
function wipeLicenceIdentity(why) {
  const targets = [
    ACT_FILE,
    path.join(dataDir, 'license.key'),
    path.join(dataDir, 'device.json'),
    path.join(dataDir, 'clock.json'),
  ];
  const gone = [];
  for (const f of targets) {
    try { if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); gone.push(path.basename(f)); } } catch { }
  }
  // the Windows-install cache stays, and always holds the id this run is using
  try { writeJsonEarly(OSID_FILE, { id: osId, at: new Date().toISOString() }); } catch { }
  console.log('[sho] cleared stale licence identity (' + why + '):', gone.join(', ') || 'nothing to clear');
  return gone;
}
try {
  const prevMarker = readJsonEarly(ACT_FILE, null);
  const hasDev = fs.existsSync(path.join(dataDir, 'device.json'));
  if (prevMarker && prevMarker.osId && prevMarker.osId !== osId) wipeLicenceIdentity('activation marker belongs to another Windows install');
  else if (prevMarker && !hasDev) wipeLicenceIdentity('activation without its device key');
  else if (prevMarker) console.log('[sho] activation kept for this Windows install');
} catch (e) { console.log('[sho] licence identity check skipped:', e && e.message); }

// ---- this install's identity: a stable device id shown to the customer, and a
// per-install ECDSA key pair whose public half the licence server records ----
const DEV_FILE = path.join(dataDir, 'device.json');
async function deviceIdentity() {
  let d = readJson(DEV_FILE, null);
  if (d && d.code && d.pub && d.priv) return d;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pj = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const sj = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const h = String(fp.hash || '').replace(/[^a-z0-9]/gi, '').toUpperCase().padEnd(12, '0');
  d = {
    code: 'SHO-' + h.slice(0, 4) + '-' + h.slice(4, 8) + '-' + h.slice(8, 12),
    pub: { kty: pj.kty, crv: pj.crv, x: pj.x, y: pj.y },
    priv: sj,
  };
  writeJson(DEV_FILE, d);
  return d;
}
const writeMarker = m => { ensureDir(actDir); fs.writeFileSync(ACT_FILE, JSON.stringify(m, null, 2)); };

// ---- clock-rollback guard (Eslam, Dec 4): the SERVER is the source of truth
// for time. Activation and every checkin return a signed licence file whose
// `issued` is the server's real time; the newest one seen is persisted as
// serverNow, and the newest local time seen is persisted as lastSeen (plus a
// second copy in the data folder). Any clock reading earlier than that anchor
// is tampering -> lock until the clock is corrected. Date.now() is UTC, so
// daylight-saving and timezone changes never move it, and correcting a wrong
// clock FORWARD can never trip this. Only a backwards jump locks.
const CLOCK_FILE = path.join(dataDir, 'clock.json');
const CLOCK_TOLERANCE_MS = 10 * 60 * 1000; // small NTP nudges are not attacks
function clockAnchor(marker) {
  const cf = readJson(CLOCK_FILE, null);
  return Math.max(marker?.serverNow || 0, marker?.lastSeen || 0, cf?.t || 0);
}
function clockTampered(marker) {
  const a = clockAnchor(marker);
  return a > 0 && Date.now() < a - CLOCK_TOLERANCE_MS;
}
// advance the watermarks; never lets them move backwards. serverIso = signed
// server time from a freshly minted licence file (activation / checkin).
function noteSeenTime(marker, serverIso) {
  const serverMs = serverIso ? Date.parse(serverIso) || 0 : 0;
  const w = Math.max(clockAnchor(marker), serverMs, Date.now());
  writeJson(CLOCK_FILE, { t: w, at: new Date(w).toISOString() });
  if (marker) {
    marker.lastSeen = Math.max(marker.lastSeen || 0, Date.now(), w);
    if (serverMs) marker.serverNow = Math.max(marker.serverNow || 0, serverMs);
  }
  return marker;
}
setInterval(() => {
  try {
    const m = readMarker();
    if (m) writeMarker(noteSeenTime(m)); else noteSeenTime(null);
  } catch { }
}, 5 * 60 * 1000).unref();
console.log('[sho] activation marker:', ACT_FILE);

// The hardware fingerprint is the device code the customer sends for activation.
// It must NEVER move on its own (Dec 10: it did, and every move looked like
// "this licence belongs to another device"). Two rules:
//   1. once a fingerprint is on disk it is used as-is, never recomputed;
//   2. it is mirrored outside the data folder, so a data reset cannot lose it and
//      a partial hardware read can never become a new identity.
// Three durable homes, all outside any build folder:
//   a) the stable data folder  (%LOCALAPPDATA%\Sho-Offline\data)
//   b) ProgramData\Sho        (survives a data reset, wiped only with Windows)
//   c) the device file         (device.json keeps the hash next to the key pair)
// If ANY of them has a fingerprint, it is used as-is and never recomputed: a partial
// hardware read can then never become a new device code (Dec 10: C818 -> 1826).
const FP_HOMES = [
  FP_FILE,
  path.join(process.env.LOCALAPPDATA || os.homedir(), 'Sho-Offline', 'fingerprint.json'),
  path.join(actDir, 'fingerprint.json'),
];
const validFp = o => !!(o && typeof o.hash === 'string' && o.hash.length >= 12 && o.short);
let fp = null;
let fpFrom = '';
for (const f of FP_HOMES) {
  const got = readJsonEarly(f, null);
  if (validFp(got)) { fp = got; fpFrom = f; break; }
}
if (!fp) {
  const dv = readJsonEarly(path.join(dataDir, 'device.json'), null);
  if (dv && typeof dv.code === 'string' && /^SHO-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(dv.code)) {
    const h = dv.code.replace(/[^0-9A-F]/g, '').toLowerCase();
    if (h.length >= 12) { fp = { hash: h.padEnd(64, '0'), short: dv.code.slice(4), components: [], fromDevice: true }; fpFrom = 'device.json'; }
  }
}
if (fp) {
  stage('fingerprint restored (' + fpFrom + ')');
} else {
  const f = await deviceFingerprint({ cacheFile: path.join(dataDir, 'fp-cache.json') });
  fp = { hash: f.hash, components: f.components, short: f.short, at: new Date().toISOString() };
  if (f.slow && f.slow.length) console.log('[sho] slow hardware ids, used the stored values for: ' + f.slow.join(', '));
  stage('fingerprint computed (' + fp.components.join(',') + ')');
}
// keep every home filled so no future reset can lose it
for (const f of FP_HOMES) {
  try { writeJsonEarly(f, fp); } catch { }
}
console.log('[sho] device fingerprint', fp.short, '(' + (fp.components || []).join(', ') + ') from', fpFrom || 'hardware');

const verify = await makeVerifier(config);

// ---- Sho app on miniflare (worker + local D1) ----
// miniflare API mode does not bundle, so prefer the esbuild bundle (wrangler deploy --dry-run output)
const bundlePath = path.join(appDir, 'bundle-out', 'worker.js');
const scriptPath = fs.existsSync(bundlePath) ? bundlePath : path.join(appDir, 'worker.js');
// createMf is also used to swap databases after a restore: the schema probe
// doubles as a health check, so a broken backup throws here and we roll back.
async function createMf() {
  const m = new Miniflare({
    modules: true,
    modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
    scriptPath,
    compatibilityDate: '2026-01-01',
    d1Databases: { DB: 'sho-offline-db' },
    // Shosho AI relay: the worker asks this function, which adds THIS copy's licence + device and forwards to the owner's licence server.
    serviceBindings: {
      SHO_RELAY: async (request) => {
        const out = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
        try {
          const { q } = await request.json();
          const m = readMarker();
          if (!m || !m.blob) return out({ ok: false });
          const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 12000);
          const r = await fetch(config.serverUrl.replace(/\/$/, '') + '/api/shosho-ai', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ blob: m.blob, device: fp.hash, q }), signal: ac.signal });
          clearTimeout(tm);
          return out(await r.json().catch(() => ({ ok: false })));
        } catch { return out({ offline: true }); }
      },
      // The app worker asks this for the licence it must enforce (app/license-guard.js).
      // It hands over the activation marker's signed blob plus this machine's fingerprint;
      // the worker verifies the signature itself, so a patched host cannot invent a licence.
      SHO_LIC: async () => new Response(JSON.stringify({
        blob: (readMarker() || {}).blob || '', device: fp.hash, appv: APP_VERSION,
      }), { headers: { 'content-type': 'application/json' } }),
    },
    // LIC_GATE off: the licence is enforced HERE, before the app is reachable at all
    // (unlicensed requests get gate.html, /api included). Leaving the app's own gate on
    // produced a second activation screen with a second device code (Dec 10, final25).
    bindings: { PRAYER_FORCED: config.prayerLockForced === true ? '1' : '0', LIC_GATE: 'off' },   // this copy's prayer lock cannot be switched off (his own shop)
    d1Persist: path.join(dataDir, 'd1'),
    logLevel: 'error',
  });
  // first run: empty DB -> apply the app's own schema.sql (fresh shop, NOT anyone's backup).
  // The app also lazily creates later tables itself; these are the core ones (users/sessions/...).
  // D1 exec() is picky about batches, so statements go in one by one.
  const d1 = await m.getD1Database('DB');
  // schema.sql is applied ONCE per database; the stamp makes later launches skip
  // the whole check so a shop PC never pays for it again.
  let schemaRaw = '';
  try { schemaRaw = fs.readFileSync(path.join(appDir, 'schema.sql'), 'utf8'); } catch { }
  const schemaHash = schemaRaw ? crypto.createHash('sha256').update(schemaRaw).digest('hex').slice(0, 16) : '';
  const stamp = readJsonEarly(SCHEMA_STAMP, null);
  if (schemaHash && stamp && stamp.hash === schemaHash) {
    stage('schema already applied (stamp ' + schemaHash + ')');
  } else {
    const { c } = await d1.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").first();
    if (!c) {
      console.log('[sho] empty database, applying schema.sql');
      const stmts = schemaRaw.split(/;\s*\n/).map(s =>
        s.split('\n').filter(l => l.trim() && !l.trim().startsWith('--')).join('\n').trim()
      ).filter(Boolean);
      for (const stmt of stmts) await d1.prepare(stmt).run();
      console.log('[sho] schema applied:', stmts.length, 'statements');
    } else {
      stage('schema present in database');
    }
    if (schemaHash) writeJsonEarly(SCHEMA_STAMP, { hash: schemaHash, at: new Date().toISOString() });
  }
  return m;
}
let mf = await createMf();

// Fail loud, not silent: if the worker never received the licence binding it would
// refuse every request and look like a licence problem. Runs in the background once the
// server is listening (Dec 10), so it never delays the first page load.
async function checkLicenseBinding() {
  try {
    const probe = await mf.dispatchFetch('http://sho.local/api/__license-probe');
    const j = await probe.json().catch(() => null);
    if (j && j.state === 'no_binding') {
      console.error('[sho] FATAL: the app worker did not receive the SHO_LIC binding.');
      process.exit(1);
    }
  } catch (e) { }
}

// ---- license state ----
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJson = (p, o) => { ensureDir(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(o, null, 2)); };

async function currentLicense() {
  const m = readMarker();
  // the marker must match THIS hardware and THIS Windows install, and carry a
  // valid signed license file bound to this device; anything else = not activated
  const usable = m && m.device === fp.hash && m.osId === osId ? m : null;
  const payload = usable && usable.blob ? await verify(usable.blob) : null;
  const valid = payload && (!payload.device || payload.device === fp.hash);
  let st = valid ? licenseState(payload, fp.hash, usable.forced, APP_VERSION) : { state: 'no_license' };
  // clock rolled back behind the last server-confirmed time = tampering
  if (valid && clockTampered(usable)) st = { state: 'clock_tamper', payload };
  return { payload: valid ? payload : null, st, marker: valid ? usable : null };
}

async function refreshCheckin(force = false) {
  const { payload, marker } = await currentLicense();
  if (!payload || !marker) return;
  if (!force && marker.lastCheckin && Date.now() - marker.lastCheckin < CHECKIN_EVERY_MS) return;
  // Always ask the server while we have a licence (Eslam, Dec 7): a licence
  // suspended or revoked from the panel must lock the app at the first check,
  // not at the end of the 7-day window. No internet -> tryCheckin returns null
  // and the local signed dates decide, so the offline grace is untouched.
  const r = await tryCheckin(config.serverUrl, marker.blob, fp.hash, APP_VERSION);
  marker.lastCheckin = Date.now();
  if (r && r.renewed) {
    marker.blob = r.blob; delete marker.forced; delete marker.forcedReason; console.log('[sho] license renewed online');
    const p = await verify(r.blob); // signed server time = the clock anchor
    noteSeenTime(marker, p && p.issued);
  }
  else if (r && r.forced) { marker.forced = r.forced; marker.forcedReason = r.reason || null; console.log('[sho] server says:', r.forced, r.reason ? '(' + r.reason + ')' : ''); }
  else noteSeenTime(marker);
  writeMarker(marker);
}

// Startup order (Dec 10): the checkin used to run BEFORE server.listen, so a slow or
// unreachable licence server delayed the local server, and with it the browser window,
// by up to 8 s. It now runs after the server is listening: the signed marker on disk
// decides the licence state and the server call only refreshes it.
let netOnline = null;   // null = not probed yet, true/false = last known answer
let probing = false;
async function probeOnline() {
  if (probing) return;
  probing = true;
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 5000);
    const r = await fetch(config.serverUrl, { signal: ac.signal });
    clearTimeout(t);
    netOnline = r.status > 0; // any HTTP answer (even 404) means the network path works
  } catch { netOnline = false; }
  finally { probing = false; }
}
setInterval(() => refreshCheckin().catch(() => { }), CHECKIN_EVERY_MS).unref();

// ---- update channel (Dec 10): a signed manifest is the only thing that can cause
// an update. The signature is checked against the two keys baked into this build;
// "full" updates (any exe) are only ever offered, never downloaded or applied.
const UPDATE_CHANNEL = config.updateChannel || 'offline';
let updateKeys = null;
const updateState = { checked: null, action: 'none', version: null, notes: '', url: null, error: null, applied: null };
async function checkUpdates(apply = true) {
  try {
    if (!updateKeys) updateKeys = await importUpdateKeys(config.updateKeys || {});
    const manifest = await fetchManifest(config.serverUrl, UPDATE_CHANNEL, updateKeys);
    const d = decideUpdate(APP_VERSION, manifest, UPDATE_CHANNEL);
    updateState.checked = new Date().toISOString();
    updateState.action = d.action;
    updateState.version = manifest ? manifest.version : null;
    updateState.notes = manifest ? (manifest.notes || '') : '';
    updateState.url = manifest ? manifest.url : null;
    updateState.error = null;
    if (d.action === 'app_update' && apply) {
      const r = await runAppUpdate({
        serverUrl: config.serverUrl, channel: UPDATE_CHANNEL, keys: updateKeys,
        currentVersion: APP_VERSION, appDir: __dirname, nodeExe: process.execPath,
        workDir: path.join(os.tmpdir(), 'sho-update'),
        // mandatory: the shop's data is backed up before a single file is replaced
        preUpdateBackup: async () => {
          const root = detectBackupRoot();
          if (!root) return { ok: false, error: 'no_drive' };
          const b = await doBackup(root);
          return { ok: true, path: b.dest };
        },
      });
      updateState.error = r.ok ? null : r.error;
      updateState.applied = r.ok ? r.version : null;
      console.log('[sho] update ' + (r.ok ? 'applied ' + r.version + ' (restart to use it)' : 'failed: ' + r.error));
    }
    return updateState;
  } catch (e) {
    updateState.error = 'check_failed';
    return updateState;
  }
}

// ---- backups (Eslam, Dec 4): daily automatic copy on a DIFFERENT partition
// from the program, so formatting C: never takes the shop's data with it.
// No second partition -> no silent fallback to C:: we say so and ask for a USB.
// After a reinstall the restore picker finds backups by scanning every drive
// for a ShoBackups folder, so nothing depends on remembered settings.
const BACKUP_PREF = path.join(dataDir, 'backup-pref.json');

const isWin = process.platform === 'win32';
const progRoot = path.parse(__dirname).root; // e.g. C:\ on Windows
const sameDrive = p => path.parse(path.resolve(p)).root.toUpperCase() === progRoot.toUpperCase();

// Drives are read from a cache that is refreshed in the background (Dec 10).
// The old version ran PowerShell synchronously on every eod-status/backupinfo
// request, which froze the page for seconds right after it opened.
let driveCache = readJsonEarly(DRIVES_FILE, []);
if (!Array.isArray(driveCache)) driveCache = [];
let drivesRefreshing = false;
function listDrives() { return driveCache; }
function refreshDrives() {
  if (!isWin || drivesRefreshing) return;
  drivesRefreshing = true;
  const ps = 'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType | ConvertTo-Json';
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 20000, windowsHide: true }, (err, stdout) => {
    drivesRefreshing = false;
    if (err) return;
    try {
      let a = JSON.parse(stdout); if (!Array.isArray(a)) a = [a];
      driveCache = (a || []).filter(d => d && d.DeviceID).map(d => ({ letter: d.DeviceID + '\\', fixed: d.DriveType === 3 }));
      writeJsonEarly(DRIVES_FILE, driveCache);
    } catch { }
  });
}

function detectBackupRoot() {
  if (config.backupRoot) return config.backupRoot; // explicit override (testing / special cases)
  if (isWin) {
    const other = listDrives().find(d => d.fixed && d.letter.toUpperCase() !== progRoot.toUpperCase());
    if (other) return other.letter + 'ShoBackups'; // the other partition always wins
    const pref = readJson(BACKUP_PREF, null);      // no second partition: his remembered USB
    if (pref && pref.dir && !sameDrive(pref.dir) && fs.existsSync(pref.dir)) return pref.dir;
    return null;                                   // nothing safe: the page asks for a USB
  }
  const pref = readJson(BACKUP_PREF, null);        // dev box
  if (pref && pref.dir && fs.existsSync(pref.dir)) return pref.dir;
  return path.join(__dirname, 'backups');
}

function stampParts(d = new Date()) {
  const p2 = n => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  return { day, stamp: `${day}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}` };
}

async function doBackup(root, prefix = 'sho-backup-') {
  const { stamp } = stampParts();
  let dest = path.join(root, prefix + stamp);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(root, prefix + stamp + '-' + i);
  // checkpoint first so the copy is current; if D1 refuses the PRAGMA the WAL
  // files are copied along and SQLite recovers them on open, so copy regardless
  try { const db = await mf.getD1Database('DB'); await db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').run(); } catch { }
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(path.join(dataDir, 'd1'), path.join(dest, 'd1'), { recursive: true });
  let files = 0, bytes = 0;
  const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else { files++; bytes += fs.statSync(p).size; } } };
  walk(path.join(dest, 'd1'));
  fs.writeFileSync(path.join(dest, 'اقرأني-الاسترجاع.txt'),
    'نسخة احتياطية من بيانات Sho — ' + stamp + '\r\n\r\n' +
    'الاسترجاع بيتم من داخل البرنامج: افتح صفحة الترخيص واختار النسخة دي من زرار الاسترجاع.\r\n' +
    'الترخيص مش جزء من النسخة دي — على جهاز جديد التفعيل بيتم عن طريق مندوب التفعيل.\r\n');
  return { dest, files, bytes };
}

function pruneBackups(root, keep = 14) {
  try {
    const names = fs.readdirSync(root).filter(n => /^sho-backup-\d{4}-\d{2}-\d{2}-\d{6}(-\d+)?$/.test(n)).sort().reverse();
    for (const n of names.slice(keep)) fs.rmSync(path.join(root, n), { recursive: true, force: true });
  } catch { }
}

async function autoBackupIfDue() {
  const root = detectBackupRoot();
  if (!root) { console.log('[sho] auto backup: no safe backup drive — page asks for a USB'); return; }
  try {
    const today = stampParts().day;
    if (fs.existsSync(root) && fs.readdirSync(root).some(n => n.startsWith('sho-backup-' + today))) return;
    const r = await doBackup(root);
    console.log('[sho] auto backup ->', r.dest);
    pruneBackups(root);
  } catch (e) { console.log('[sho] auto backup failed:', e && e.message); }
}
setTimeout(() => autoBackupIfDue(), 8000).unref();
setInterval(() => autoBackupIfDue(), 3600 * 1000).unref();

// ---- mandatory end-of-day backup (Eslam, Dec 4: «النسخة الاحتياطية دي إجباري
// مش اختياري»). After eodHour, a full-screen reminder shows inside the app
// until today's backup exists. Snoozable for 30 minutes so a genuine problem
// never blocks selling, but it keeps coming back — it cannot be forgotten.
const EOD_HOUR = config.eodHour ?? 20;
let eodSnoozeUntil = 0;
function todaysBackup(root) {
  if (!root) return null;
  try {
    const today = stampParts().day;
    const n = fs.readdirSync(root).find(n => n.startsWith('sho-backup-' + today));
    return n ? path.join(root, n) : null;
  } catch { return null; }
}
function eodState() {
  const root = detectBackupRoot();
  const bk = todaysBackup(root);
  return {
    due: new Date().getHours() >= EOD_HOUR && !bk,
    snoozed: Date.now() < eodSnoozeUntil,
    needsDrive: !root,
    todayBackup: bk,
    eodHour: EOD_HOUR,
  };
}

// every backup set reachable from this machine: the detected root plus a scan
// of every other drive's ShoBackups folder (this is what survives a format)
function scanBackupSets() {
  const roots = new Set();
  const br = detectBackupRoot(); if (br) roots.add(br);
  if (isWin) for (const d of listDrives()) if (d.letter.toUpperCase() !== progRoot.toUpperCase()) roots.add(d.letter + 'ShoBackups');
  else roots.add(path.join(__dirname, 'backups'));
  const found = new Map();
  for (const r of roots) {
    try {
      for (const name of fs.readdirSync(r)) {
        if (!/^sho-(backup|before-restore)-\d{4}-\d{2}-\d{2}-\d{6}(-\d+)?$/.test(name)) continue;
        const p = path.join(r, name);
        if (!fs.existsSync(path.join(p, 'd1'))) continue;
        found.set(p, { name, path: p, time: fs.statSync(p).mtimeMs });
      }
    } catch { }
  }
  return [...found.values()].sort((a, b) => b.time - a.time);
}

// restore: safety-copy the live data first, then swap. Never silent.
async function restoreFrom(srcPath) {
  // a restorable set must be a real Sho backup: d1/miniflare-D1DatabaseObject with
  // the metadata db plus at least one data db. Anything less would make miniflare
  // open an EMPTY database and silently wipe the shop — refuse it instead.
  const srcD1 = path.join(srcPath, 'd1');
  const srcObj = path.join(srcD1, 'miniflare-D1DatabaseObject');
  try {
    const names = fs.readdirSync(srcObj);
    const ok = names.includes('metadata.sqlite') && names.some(n => n.endsWith('.sqlite') && n !== 'metadata.sqlite');
    if (!ok) return { ok: false, error: 'no_data' };
  } catch { return { ok: false, error: 'no_data' }; }
  const safetyRoot = detectBackupRoot() || path.join(__dirname, 'backups');
  const safety = await doBackup(safetyRoot, 'sho-before-restore-');
  const dstD1 = path.join(dataDir, 'd1');
  const tmpOld = path.join(dataDir, 'd1.old-' + Date.now());
  try { await mf.dispose(); } catch { } // close handles so files can move on Windows
  fs.renameSync(dstD1, tmpOld);
  try {
    fs.cpSync(srcD1, dstD1, { recursive: true });
    mf = await createMf(); // health check: throws on an unreadable database
  } catch (e) {
    console.error('[sho] restore failed, rolling back:', e && e.message);
    try { fs.rmSync(dstD1, { recursive: true, force: true }); } catch { }
    try { fs.renameSync(tmpOld, dstD1); } catch { }
    try { mf = await createMf(); } catch { }
    return { ok: false, error: 'restore_failed', safety: safety.dest };
  }
  try { fs.rmSync(tmpOld, { recursive: true, force: true }); } catch { }
  return { ok: true, safety: safety.dest };
}

// ---- static app files (non-/api paths) ----
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
const distDir = path.join(appDir, 'dist');
// the app's own pages get the end-of-day backup reminder injected at serve
// time (his app files on disk stay untouched)
let appIndexCache = null;
let iconBuf = null;
function appIndex() {
  if (!appIndexCache) {
    const idx = path.join(distDir, 'index.html');
    let raw;
    try {
      raw = fs.readFileSync(idx, 'utf8');
    } catch (e) {
      console.log('[sho] app page unreadable (non-fatal):', idx, '|', e && e.code, e && e.message);
      return '<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>Sho</title></head>' +
        '<body style="font-family:Tahoma,Arial,sans-serif;padding:28px;background:#0d1f1a;color:#e8f5ee;line-height:1.9">' +
        'ملفات البرنامج ناقصة على الجهاز ده. أعد تثبيت شو من نفس ملف التسطيب.</body></html>';
    }
    if (!/name=["']google["']/.test(raw)) raw = raw.replace(/<head([^>]*)>/i, '<head$1><meta name="google" content="notranslate">');
    // the window and taskbar icon: Sho's own multi-size .ico + a manifest, so Windows
    // never falls back to a generic page icon
    raw = raw.replace(/<head([^>]*)>/i,
      '<head$1><link rel="icon" type="image/x-icon" href="/__gate/icon.ico" sizes="any">' +
      '<link rel="shortcut icon" href="/__gate/icon.ico">' +
      '<link rel="manifest" href="/__gate/manifest.json">');
    // the app has literal </body> strings inside its own scripts — inject before the LAST one
    const at = raw.lastIndexOf('</body>');
    appIndexCache = at >= 0 ? raw.slice(0, at) + '<script src="/__gate/eod.js"></script><script src="/__gate/pairlink.js"></script>\n</body>' + raw.slice(at + 7) : raw + '\n<script src="/__gate/eod.js"></script><script src="/__gate/pairlink.js"></script>';
  }
  return appIndexCache;
}
// (Dec 12) بنضغط صفحة البرنامج وملفاتها قبل ما تتبعت: الصفحة ١.٢٦ ميجا، ومضغوطة بتبقى ~٣٠٠ كيلو.
let appIndexGz = null, appIndexGzAt = 0;
function sendBuf(req, res, buf, type, extra) {
  const headers = Object.assign({ 'Content-Type': type }, extra || {});
  const ae = String(req.headers['accept-encoding'] || '');
  if (buf.length > 1024 && /\bgzip\b/.test(ae)) {
    let gz;
    if (type.indexOf('text/html') === 0 && buf === appIndexBuf) { if (!appIndexGz) appIndexGz = zlib.gzipSync(buf, { level: 6 }); gz = appIndexGz; }
    else gz = zlib.gzipSync(buf, { level: 6 });
    headers['Content-Encoding'] = 'gzip'; headers['Vary'] = 'Accept-Encoding'; headers['Content-Length'] = gz.length;
    res.writeHead(200, headers); return res.end(gz);
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(200, headers); return res.end(buf);
}
let appIndexBuf = null;
function serveStatic(req, res, pathname) {
  let p = path.normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  let file = path.join(distDir, p);
  if (!file.startsWith(distDir)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(distDir, 'index.html');
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
  if (path.basename(file) === 'index.html') {
    appIndexBuf = Buffer.from(appIndex(), 'utf8');
    return sendBuf(req, res, appIndexBuf, 'text/html; charset=utf-8');
  }
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { res.writeHead(404); return res.end('not found'); }
  return sendBuf(req, res, buf, MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
}

const gateHtml = fs.readFileSync(path.join(__dirname, 'gate.html'), 'utf8');
const eodJs = fs.readFileSync(path.join(__dirname, 'eod.js'), 'utf8');
const UNLOCKED = new Set(['active', 'grace']);

function publicState(cur) {
  const p = cur.st.payload || {};
  return {
    state: cur.st.state, lifetime: !!p.lifetime, deviceCode: fp.hash, shortCode: fp.short,
    components: fp.components, customer: p.customer || null, expires: p.expires || null,
    due: p.due || null, grace: p.grace || null, edition: config.edition,
    updateAction: updateState.action, updateVersion: updateState.version, updateNotes: updateState.notes,
    updateUrl: updateState.url, updateError: updateState.error, updateApplied: updateState.applied,
    // the panel's suspension reason, shown on the lock screen exactly as typed
    reason: (cur.st.state === 'suspended' && cur.marker && cur.marker.forcedReason) ? cur.marker.forcedReason : null,
  };
}

async function handleRequest(req, res) {
  const u = new URL(req.url, 'http://127.0.0.1');
  const isRemote = !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');
  try {
    // LAN clients (a second PC or a phone on the shop's Wi-Fi) get the shop app only.
    // Activation, licence state, backups, restore and shutdown stay on this machine:
    // turning LAN mode on must never put them on the network. Only the harmless
    // end-of-day reminder script and its two calls are served to the network.
    if (isRemote && u.pathname.startsWith('/__gate/')) {
      const LAN_SAFE = new Set([
        '/__gate/eod.js', '/__gate/api/eod-status', '/__gate/api/eod-snooze',
        '/__gate/icon.ico', '/__gate/manifest.json', '/__gate/api/ping', '/__gate/api/ping.png',
      ]);
      if (!LAN_SAFE.has(u.pathname)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: '\u0627\u0644\u062d\u0627\u062c\u0629 \u062f\u064a \u0645\u062a\u0627\u062d\u0629 \u0639\u0644\u0649 \u0627\u0644\u062c\u0647\u0627\u0632 \u0627\u0644\u0623\u0633\u0627\u0633\u064a \u0628\u0633.' }));
      }
    }

    // ---- LAN linking: the pairing screen lives on THIS machine, the phone talks over the LAN.
    // ---- network access (Dec 11): Windows Firewall is what stops a phone on the shop
    // Wi-Fi from reaching this PC. The pairing screen asks here whether the rules exist,
    // and can open them with one UAC prompt (the user clicks "yes" once, nothing to run).
    if (u.pathname === '/__gate/api/net/status' && !isRemote) {
      return sendJson(res, 200, { ok: true, lan: LAN, rules: netRulesState() });
    }
    if (u.pathname === '/__gate/api/net/open' && req.method === 'POST' && !isRemote) {
      return sendJson(res, 200, { ok: true, started: netOpenFirewall() });
    }
    if (u.pathname === '/__gate/api/link/info' && !isRemote) {
      const st = linkLoad();
      if (!st.code || st.code.expires < Date.now()) linkCodeNew(st), linkSave(st);
      return sendJson(res, 200, {
        ok: true, limit: st.limit, approved: linkApproved(st),
        code: st.code.value, expiresIn: Math.max(0, Math.round((st.code.expires - Date.now()) / 1000)),
        ssid: wifiSsid(), host: (lanAddresses()[0] || ''), port,
        limitReached: linkApproved(st) >= st.limit,
        devices: (st.devices || []).map(d => ({
          id: d.id, name: d.name, approved: !!d.approved, rejected: !!d.rejected,
          lastSeen: d.lastSeen || 0, linkedAt: d.approvedAt || d.createdAt || 0,
        })),
      });
    }
    if (u.pathname === '/__gate/api/link/code' && req.method === 'POST' && !isRemote) {
      const st = linkLoad(); linkCodeNew(st); linkSave(st);
      return sendJson(res, 200, { ok: true, code: st.code.value, expiresIn: 600 });
    }
    if (u.pathname === '/__gate/api/link/limit' && req.method === 'POST' && !isRemote) {
      const b = await readBody(req);
      const n = Number(b.limit);
      if (!Number.isInteger(n) || n < 1 || n > 20) return sendJson(res, 400, { ok: false, error: '\u0627\u0643\u062a\u0628 \u0631\u0642\u0645 \u0645\u0646 1 \u0644\u062d\u062f 20.' });
      const st = linkLoad(); st.limit = n; linkSave(st);
      return sendJson(res, 200, { ok: true, limit: st.limit, approved: linkApproved(st) });
    }
    if (u.pathname === '/__gate/api/link/approve' && req.method === 'POST' && !isRemote) {
      const b = await readBody(req);
      const st = linkLoad();
      const d = (st.devices || []).find(x => x.id === String(b.id || ''));
      if (!d) return sendJson(res, 404, { ok: false, error: '\u0627\u0644\u062c\u0647\u0627\u0632 \u062f\u0647 \u0645\u0634 \u0645\u0648\u062c\u0648\u062f.' });
      if (!d.approved && linkApproved(st) >= st.limit) return sendJson(res, 409, { ok: false, error: LINK_FULL_MSG, limit: st.limit, approved: linkApproved(st) });
      d.approved = true; d.rejected = false; d.approvedAt = Date.now();
      d.tokenRaw = crypto.randomBytes(32).toString('base64url');
      d.tokenHash = linkHash(d.tokenRaw);
      linkSave(st);
      return sendJson(res, 200, { ok: true, approved: linkApproved(st), limit: st.limit });
    }
    if (u.pathname === '/__gate/api/link/reject' && req.method === 'POST' && !isRemote) {
      const b = await readBody(req);
      const st = linkLoad();
      const d = (st.devices || []).find(x => x.id === String(b.id || ''));
      if (!d) return sendJson(res, 404, { ok: false, error: '\u0627\u0644\u062c\u0647\u0627\u0632 \u062f\u0647 \u0645\u0634 \u0645\u0648\u062c\u0648\u062f.' });
      d.rejected = true; d.approved = false; d.tokenHash = null; d.tokenRaw = null;
      linkSave(st);
      return sendJson(res, 200, { ok: true });
    }
    if (u.pathname === '/__gate/api/link/remove' && req.method === 'POST' && !isRemote) {
      const b = await readBody(req);
      const st = linkLoad();
      const before = (st.devices || []).length;
      st.devices = (st.devices || []).filter(x => x.id !== String(b.id || ''));
      linkSave(st);
      return sendJson(res, 200, { ok: true, removed: before - st.devices.length, approved: linkApproved(st), limit: st.limit });
    }
    if (u.pathname === '/api/pair/info' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, shop: config.edition || 'sho', ver: APP_VERSION, host: (lanAddresses()[0] || ''), port });
    }
    if (u.pathname === '/api/pair' && req.method === 'POST') {
      const b = await readBody(req);
      const st = linkLoad();
      if (!st.code || st.code.expires < Date.now()) return sendJson(res, 403, { ok: false, error: '\u0627\u0644\u0643\u0648\u062f \u0627\u0646\u062a\u0647\u0649. \u0627\u0637\u0644\u0628 \u0643\u0648\u062f \u062c\u062f\u064a\u062f \u0645\u0646 \u0627\u0644\u062c\u0647\u0627\u0632 \u0627\u0644\u0623\u0633\u0627\u0633\u064a.' });
      if (normDigits(b.code) !== String(st.code.value)) {
        st.code.attempts = (st.code.attempts || 0) + 1;
        if (st.code.attempts >= 5) st.code = null;
        linkSave(st);
        return sendJson(res, 403, { ok: false, error: '\u0627\u0644\u0643\u0648\u062f \u063a\u0644\u0637.' });
      }
      st.code = null; // single use
      const id = crypto.randomBytes(12).toString('hex');
      st.devices = st.devices || [];
      st.devices.push({ id, name: String(b.deviceName || '\u0645\u0648\u0628\u0627\u064a\u0644').slice(0, 60), approved: false, rejected: false, createdAt: Date.now(), lastSeen: 0 });
      linkSave(st);
      return sendJson(res, 200, { ok: true, deviceId: id, status: 'pending' });
    }
    if (u.pathname === '/api/pair/status' && req.method === 'GET') {
      const st = linkLoad();
      const id = u.searchParams.get('deviceId') || '';
      const d = (st.devices || []).find(x => x.id === id);
      if (!d) return sendJson(res, 404, { ok: false, status: 'unknown' });
      if (d.rejected) return sendJson(res, 200, { ok: true, status: 'rejected' });
      if (!d.approved) return sendJson(res, 200, { ok: true, status: 'pending' });
      // the token is handed out until the phone actually uses it once: a lost reply
      // (app killed mid-pair) can be recovered by polling again, and the primary stops
      // handing it out the moment it sees the token in a real request.
      if (d.tokenRaw) return sendJson(res, 200, { ok: true, status: 'approved', token: d.tokenRaw });
      return sendJson(res, 200, { ok: true, status: 'approved' });
    }
    // gate API (always reachable)
    if (u.pathname === '/__gate/api/who') {
      // the launcher asks this to tell one build from another (same data folder)
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(__dirname + '|' + process.pid);
    }
    if (u.pathname === '/__gate/api/shutdown' && req.method === 'POST') {
      // a newer copy of Sho is taking over the shop data: step aside cleanly
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('bye');
      setTimeout(async () => {
        try { await mf.dispose(); } catch { }
        try { server && server.close(); } catch { }
        clearLock();
        process.exit(0);
      }, 150);
      return;
    }
    if ((u.pathname === '/__gate/pair' || u.pathname === '/__gate/pair.html') && !isRemote) {
      try {
        const html = fs.readFileSync(path.join(__dirname, 'pair.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(html);
      } catch { res.writeHead(404); return res.end(); }
    }
    if (u.pathname === '/__gate/qrcode.js' && !isRemote) {
      try {
        const js = fs.readFileSync(path.join(__dirname, 'qrcode.js'));
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'max-age=86400' });
        return res.end(js);
      } catch { res.writeHead(404); return res.end(); }
    }
    if (u.pathname === '/__gate/pairlink.js' && !isRemote) {
      try {
        const js = fs.readFileSync(path.join(__dirname, 'pairlink.js'));
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(js);
      } catch { res.writeHead(404); return res.end(); }
    }
    if (u.pathname === '/__gate/icon.ico') {
      try {
        if (!iconBuf) iconBuf = fs.readFileSync(path.join(__dirname, 'Sho.ico'));
        res.writeHead(200, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'max-age=86400' });
        return res.end(iconBuf);
      } catch { res.writeHead(404); return res.end(); }
    }
    if (u.pathname === '/__gate/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
      return res.end(JSON.stringify({
        name: 'Sho', short_name: 'Sho', start_url: '/', display: 'standalone',
        background_color: '#0b1f19', theme_color: '#0e3a34',
        icons: [
          { src: '/brand/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/brand/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      }));
    }
    if (u.pathname === '/__gate/api/ping.png') {
      // a real 1x1 PNG: the loading screen waits for this, so it needs no CORS
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
    }
    if (u.pathname === '/__gate/api/ping') {
      // Liveness probe for the launcher and the activation screen. It has to answer
      // instantly: the launcher opens the browser on the first successful ping. The
      // internet check runs in the background (probeOnline) and is never awaited here.
      if (netOnline === null) probeOnline().catch(() => { });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(JSON.stringify({ online: netOnline !== false, build: __dirname, pid: process.pid }));
    }
    if (u.pathname === '/__gate/api/laninfo') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ lan: LAN, port, addresses: LAN ? lanAddresses() : [], backupDefault: path.join(__dirname, 'backups') }));
    }
    // Backups: manual button, daily auto (see autoBackupIfDue), safe restore.
    // Allowed even when locked — his data is his, whatever the license state.
    if (u.pathname === '/__gate/api/backup' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      let dir = '';
      try { dir = String(JSON.parse(body || '{}').dir || '').trim(); } catch { }
      const root = dir ? path.resolve(dir) : detectBackupRoot();
      if (!root) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: 'no_drive' }));
      }
      try {
        const r = await doBackup(root);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: true, path: r.dest, files: r.files, bytes: r.bytes }));
      } catch (e) {
        console.error('[sho] backup failed', e && e.message);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: 'backup_failed' }));
      }
    }
    if (u.pathname === '/__gate/api/backupinfo') {
      const root = detectBackupRoot();
      const sets = scanBackupSets();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        root, needsDrive: !root,
        backups: sets.slice(0, 30).map(s => ({ name: s.name, path: s.path, time: s.time })),
        lastBackup: sets.find(s => s.name.startsWith('sho-backup-')) || null,
      }));
    }
    // remembered backup place for the no-second-partition case (his USB)
    if (u.pathname === '/__gate/api/backup-location' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      let dir = '';
      try { dir = String(JSON.parse(body || '{}').dir || '').trim(); } catch { }
      const fail = (error) => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ ok: false, error })); };
      if (!dir) return fail('empty');
      if (isWin && sameDrive(dir)) return fail('same_drive');
      try {
        fs.mkdirSync(dir, { recursive: true });
        const probe = path.join(dir, '.sho-write-test');
        fs.writeFileSync(probe, 'x'); fs.rmSync(probe, { force: true });
      } catch { return fail('not_writable'); }
      writeJson(BACKUP_PREF, { dir, at: new Date().toISOString() });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true, root: detectBackupRoot() }));
    }
    if (u.pathname === '/__gate/api/restore' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      let inp = {};
      try { inp = JSON.parse(body || '{}'); } catch { }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      if (!inp.confirm) return res.end(JSON.stringify({ ok: false, error: 'confirm_required' }));
      const src = String(inp.path || '').trim();
      if (!src) return res.end(JSON.stringify({ ok: false, error: 'no_path' }));
      const r = await restoreFrom(src);
      return res.end(JSON.stringify(r));
    }
    if (u.pathname === '/__gate/api/eod-status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(eodState()));
    }
    if (u.pathname === '/__gate/api/eod-snooze' && req.method === 'POST') {
      eodSnoozeUntil = Date.now() + 30 * 60 * 1000;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (u.pathname === '/__gate/eod.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      return res.end(eodJs);
    }
    if (u.pathname === '/__gate/api/update') {
      if (req.method === 'POST') await checkUpdates(true);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true, ...updateState }));
    }
    if (u.pathname === '/__gate/api/state') {
      const cur = await currentLicense();
      // the code the customer reads out and sends on WhatsApp is the device
      // identity (SHO-XXXX-XXXX-XXXX) the licence server binds the code to,
      // never the raw fingerprint hash
      const idn = await deviceIdentity();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ...publicState(cur), deviceCode: idn.code }));
    }
    if (u.pathname === '/__gate/api/refresh' && req.method === 'POST') {
      await refreshCheckin(true);
      const cur = await currentLicense();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: UNLOCKED.has(cur.st.state), ...publicState(cur) }));
    }
    if (u.pathname === '/__gate/api/activate' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { phone, code, totp } = JSON.parse(body || '{}');
      // Activation by one-time code (Dec 7): the customer sends the device id,
      // the panel issues a single-use code bound to it, and the server returns a
      // device-bound signed licence file. Internet is required, once.
      const idn = await deviceIdentity();
      // A fallback identity is a working identity (Dec 11, defect 1). This used to
      // refuse activation with ok:false/weak_fingerprint when the hardware queries
      // came back empty - which is exactly what a slow or locked-down shop PC does,
      // so a valid code was refused on the machines the shop actually sells. The
      // fingerprint now adds a random per-install part when the hardware is not
      // readable, so the identity is unique and the code binds to it like any other.
      if ((fp.components || []).length < 2) console.log('[sho] activating on a stored identity (' + (fp.components || []).join('+') + ')');
      const act = await tryActivateCode(config.serverUrl, {
        phone: String(phone || '').trim(),
        code: String(code || '').trim().toUpperCase(),
        totp: String(totp || '').replace(/\D/g, ''),
        deviceId: idn.code,
        fpHash: fp.hash,
        licv: APP_VERSION,
        pub: idn.pub,
        device: String(os.hostname() || 'PC').slice(0, 120),
        appv: APP_VERSION,
      });
      if (!act.ok) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: act.error, need: act.need || null, state: act.need || 'activate_failed' }));
      }
      const fresh = await verify(act.blob);
      if (!fresh || (fresh.appv && fresh.appv !== APP_VERSION)) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, state: 'version_mismatch', error: 'الترخيص ده لنسخة تانية من البرنامج.' }));
      }
      writeMarker(noteSeenTime({ blob: act.blob, device: fp.hash, osId, lastCheckin: Date.now() }, fresh.issued));
      const cur = await currentLicense();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: UNLOCKED.has(cur.st.state), ...publicState(cur) }));
    }

    if (u.pathname === '/__gate/api/reset-license' && req.method === 'POST') {
      // Local reset (Dec 10, Eslam): forget THIS PC's activation so a fresh code
      // can be typed in. Shop data, backups and the licence on the server are
      // never touched - only the activation marker of this Windows install.
      let body = '';
      for await (const chunk of req) body += chunk;
      let inp = {};
      try { inp = JSON.parse(body || '{}'); } catch { }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      if (!inp.confirm) return res.end(JSON.stringify({ ok: false, error: 'confirm_required' }));
      try { fs.rmSync(ACT_FILE, { force: true }); } catch { }
      try { fs.rmSync(path.join(dataDir, 'license.key'), { force: true }); } catch { }
      const after = await currentLicense();
      return res.end(JSON.stringify({ ok: true, ...publicState(after) }));
    }

    const cur = await currentLicense();
    if (!UNLOCKED.has(cur.st.state)) {
      if (u.pathname.startsWith('/api/')) {
        res.writeHead(402, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: false, error: 'license', state: cur.st.state }));
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderGate(isRemote));
    }
    if (u.pathname === '/license-status') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderGate(isRemote));
    }
    if (u.pathname.startsWith('/api/') && isRemote) {
      // A phone or second PC on the shop Wi-Fi may only use the app once it is paired
      // with this machine. The token never leaves the local network.
      const tok = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
      const st = linkLoad();
      const dev = linkFindByToken(st, tok);
      if (!dev) return sendJson(res, 403, { ok: false, error: '\u0627\u0644\u062c\u0647\u0627\u0632 \u062f\u0647 \u0645\u0634 \u0645\u0631\u0628\u0648\u0637 \u0628\u0627\u0644\u062c\u0647\u0627\u0632 \u0627\u0644\u0623\u0633\u0627\u0633\u064a. \u0627\u0631\u0628\u0637\u0647 \u0645\u0646 \u0634\u0627\u0634\u0629 \u0627\u0644\u0631\u0628\u0637.', paired: false });
      dev.lastSeen = Date.now();
      if (dev.tokenRaw) dev.tokenRaw = null; // first real use: stop handing the token out
      linkSave(st);
    }
    if (u.pathname.startsWith('/api/')) {
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined :
        await (async () => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c); })();
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) {
        // origin/referer: the browser says 127.0.0.1:8787 but the app worker
        // sees its internal URL (sho.local) and rejects mismatches (403).
        if (!['host', 'content-length', 'connection', 'origin', 'referer'].includes(k)) headers[k] = v;
      }
      // (Dec 12) miniflare بيرمي "fetch failed" لما أكتر من طلب تقيل يشتغل في نفس الوقت على D1.
      // بنسمح باتنين في نفس الوقت بس، وبنعيد محاولة القراءات (GET/HEAD) مرة واحدة.
      await mfSlot();
      let wres;
      try {
        wres = await mf.dispatchFetch('http://sho.local' + u.pathname + u.search, {
          method: req.method, headers, body,
        });
      } catch (e1) {
        const isRead = req.method === 'GET' || req.method === 'HEAD';
        if (!isRead) { mfFree(); throw e1; }
        await new Promise(r => setTimeout(r, 250));
        try {
          wres = await mf.dispatchFetch('http://sho.local' + u.pathname + u.search, {
            method: req.method, headers, body,
          });
        } catch (e2) { mfFree(); throw e2; }
      }
      mfFree();
      const out = {};
      wres.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'connection', 'set-cookie'].includes(k)) out[k] = v; });
      // loopback is http, and the app marks cookies Secure (it expects https): strip that here.
      // Also pass each Set-Cookie as its own header line (an array keeps them separate).
      const setCookies = wres.headers.getSetCookie ? wres.headers.getSetCookie() : [];
      if (setCookies.length) out['set-cookie'] = setCookies.map(c => c.replace(/;\s*Secure/gi, ''));
      let _buf = Buffer.from(await wres.arrayBuffer());
      // (Dec 12) miniflare بيرجّع جسم مضغوط ومبيحطّش content-encoding، بيحطّ mf-content-encoding بس.
      // يعني أي عميل (fetch/curl/المتصفح) كان بياخد بايتات مضغوطة على إنها JSON. نفكّها هنا.
      if (out['mf-content-encoding'] && _buf.length > 2 && _buf[0] === 0x1f && _buf[1] === 0x8b) {
        try { _buf = zlib.gunzipSync(_buf); } catch (e) { }
      }
      delete out['mf-content-encoding'];
      // (Dec 12) ردود الـAPI كانت بتتبعت من غير ضغط: bootstrap عند 100 ألف فاتورة 7 ميجا.
      // نفس الجسم، مضغوط على السلك.
      const _ae = String(req.headers['accept-encoding'] || '');
      const _ct = String(out['content-type'] || '');
      if (_buf.length > 1024 && /\bgzip\b/.test(_ae) && _ct.indexOf('application/json') === 0) {
        const _gz = zlib.gzipSync(_buf, { level: 6 });
        delete out['content-length'];
        out['content-encoding'] = 'gzip'; out['vary'] = 'Accept-Encoding';
        res.writeHead(wres.status, out);
        return res.end(_gz);
      }
      res.writeHead(wres.status, out);
      return res.end(_buf);
    }
    return serveStatic(req, res, u.pathname);
  } catch (e) {
    const p = (e && (e.path || e.dest || e.filename)) || '';
    if (e && e.code === 'ENOENT') {
      console.log('[sho] missing file (non-fatal):', p || '(no path)', '| request:', req.method, u.pathname);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    console.error('[sho] host error', (e && e.code) || '', p, '|', e && e.message, '| request:', req.method, u.pathname);
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('مشكلة في التشغيل');
  }
}

// ---- startup paths (Dec 10): every path the app writes is printed with its full
// location and whether it exists, so a customer log names the missing one itself.
function reportPaths() {
  const rows = [
    ['install', __dirname],
    ['data', dataDir],
    ['data/d1', path.join(dataDir, 'd1')],
    ['app page', path.join(distDir, 'index.html')],
    ['gate page', path.join(__dirname, 'gate.html')],
    ['activation dir', actDir],
    ['activation file', ACT_FILE],
    ['port file', PORT_FILE],
    ['browser profile', path.join(process.env.LOCALAPPDATA || os.homedir(), 'Sho-Offline', 'browser')],
  ];
  for (const [k, v] of rows) {
    let st = 'MISSING';
    try { st = fs.existsSync(v) ? 'ok' : 'MISSING'; } catch { st = 'ERROR'; }
    console.log('[sho] path ' + k + ': ' + v + ' -> ' + st);
  }
  try { console.log('[sho] data dir resolves to: ' + fs.realpathSync(dataDir)); } catch (e) { console.log('[sho] data dir UNREADABLE: ' + (e && e.message)); }
  try { fs.accessSync(actDir, fs.constants.W_OK); console.log('[sho] activation dir writable: yes'); } catch { console.log('[sho] activation dir writable: NO -> ' + actDir); }
}
reportPaths();


// ---- firewall helpers: reading a rule needs no admin, adding one does (one UAC prompt).
function netRulesState() {
  if (process.platform !== 'win32') return null;   // nothing to open off Windows
  try {
    const out = String(execFileSync('netsh', ['advfirewall', 'firewall', 'show', 'rule', 'name=Sho offline ports'], { timeout: 6000, windowsHide: true }) || '');
    if (/No rules match|لا توجد قواعد/i.test(out)) return false;
    return /8787-8836/.test(out) || /Sho offline ports/.test(out);
  } catch { return false; }
}
function netOpenFirewall() {
  if (process.platform !== 'win32') return false;
  try {
    const vbs = path.join(__dirname, 'net-allow.vbs');
    if (!fs.existsSync(vbs)) return false;
    const child = spawn('wscript.exe', ['//nologo', vbs], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  } catch { return false; }
}

// ---- LAN discovery (Dec 11): the phone finds the shop without a camera.
// The phone broadcasts a small text packet carrying SHO_DISCOVER; this machine answers
// once with the shop name, the version, its LAN address, the port the app really
// listens on and the Wi-Fi name. Nothing else is ever sent, and only addresses on the
// local network get an answer. Camera-free pairing: the phone needs the 6-digit code
// only, and the address comes from here.
const DISCOVER_PORT = Number(process.env.SHO_DISCOVER_PORT) || 8790;
const BUILD_LABEL = (() => {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(__dirname, config.appDir || 'app', 'dist', 'version.json'), 'utf8'));
    return String(v.id || '');
  } catch { return ''; }
})();
function localNetAddress(a) {
  const ip = String(a || '');
  return /^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip) ||
    /^172\.(1[6-9]|2[0-9]|3[01])\./.test(ip) || /^169\.254\./.test(ip);
}
let shopNameCache = { at: 0, v: '' };
async function shopNameForDiscovery() {
  if (shopNameCache.v && Date.now() - shopNameCache.at < 60000) return shopNameCache.v;
  try {
    const db = await mf.getD1Database('DB');
    const v = await db.prepare("SELECT value FROM settings WHERE key = 'shop_name'").first('value');
    shopNameCache = { at: Date.now(), v: String(v || '').trim() };
  } catch { shopNameCache = { at: Date.now(), v: shopNameCache.v || '' }; }
  return shopNameCache.v;
}
function startDiscovery() {
  try {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', () => { try { sock.close(); } catch { } });
    sock.on('message', async (buf, rinfo) => {
      try {
        if (!localNetAddress(rinfo.address)) return;
        if (String(buf).indexOf('SHO_DISCOVER') < 0) return;
        const reply = JSON.stringify({
          sho: 'discover',
          v: 1,
          name: (await shopNameForDiscovery()) || 'شو',
          version: BUILD_LABEL || APP_VERSION,
          ip: lanAddresses()[0] || '',
          port,
          ssid: wifiSsid() || '',
        });
        sock.send(Buffer.from(reply, 'utf8'), rinfo.port, rinfo.address);
      } catch { }
    });
    sock.bind(DISCOVER_PORT, '0.0.0.0');
    console.log('[sho] discovery listening on udp/' + DISCOVER_PORT);
  } catch (e) { console.log('[sho] discovery off: ' + (e && e.message)); }
}
startDiscovery();

stage('app ready on ' + port);
clearTimeout(bootWatchdog);
markReady();
console.log('[sho] Sho offline ready: http://127.0.0.1:' + port);
setTimeout(refreshDrives, 30);
setInterval(refreshDrives, 60 * 1000).unref();
if (LAN) for (const a of lanAddresses()) console.log('[sho] LAN: http://' + a + ':' + port);
// everything below is background work: the page must never wait for it
checkLicenseBinding().catch(() => { });
// every startup asks the server (Dec 11, Eslam): the hourly window only paces the
// periodic check. A restart inside the hour used to skip the check-in, so a licence
// suspended in the panel kept working until the hour ran out. No internet -> the
// stored signed state decides, exactly as before.
refreshCheckin(true).catch(() => { });
probeOnline().catch(() => { });
checkUpdates().catch(() => { });
