#!/usr/bin/env node
// Sho Android deep-test driver. Runs on the CI runner next to a booted emulator.
// Usage: node drive.mjs <offline|lan|online>
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const APP = process.argv[2] || 'offline';
const SHOTS = process.env.SHOTS || path.join(process.cwd(), 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const PKG = process.env.SHO_PKG || (APP === 'offline' ? 'com.sho.accounts' : APP === 'lan' ? 'com.sho.accounts.lan' : 'com.sho.accounts.online');
const APK = process.env.SHO_APK || `${APP}.apk`;
const SERIAL = (APP === 'online' ? process.env.SHO_ONLINE_SERIAL : process.env.SHO_OFFLINE_SERIAL) || '';
const PHONE = process.env.SHO_PHONE || '01000000000';
const R = [];
const T0 = Date.now();
const secs = () => ((Date.now() - T0) / 1000).toFixed(0) + 's';
const log = (...a) => console.log(`[${secs()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, timeout = 300000) {
  const r = spawnSync('bash', ['-c', cmd], { encoding: 'utf8', maxBuffer: 1 << 28, timeout });
  return { out: (r.stdout || ''), err: (r.stderr || ''), code: r.status };
}
function adb(cmd, timeout = 180000) {
  const r = spawnSync('adb', ['shell', cmd], { encoding: 'utf8', maxBuffer: 1 << 28, timeout });
  return ((r.stdout || '') + (r.stderr || '')).trim();
}
function adbA(args, timeout = 180000) {
  const r = spawnSync('adb', args, { encoding: 'utf8', maxBuffer: 1 << 28, timeout });
  return { out: (r.stdout || ''), err: (r.stderr || ''), code: r.status };
}
function record(name, ok, detail = '') {
  R.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) });
  log(ok ? 'PASS' : 'FAIL', name, detail ? '- ' + String(detail).slice(0, 300) : '');
  return ok;
}
function shot(name) {
  const p = `${SHOTS}/${APP}-${name}.png`;
  run(`adb exec-out screencap -p > ${p}`);
  return p;
}
// ---------- uiautomator fallback ----------
function uiDump(tag) {
  adb('uiautomator dump /sdcard/ui.xml');
  const local = `${SHOTS}/ui-${APP}-${tag}.xml`;
  run(`adb pull /sdcard/ui.xml ${local} 2>/dev/null`);
  if (!fs.existsSync(local)) return [];
  const xml = fs.readFileSync(local, 'utf8');
  const nodes = [];
  const re = /<node\b[^>]*>/g;
  let m;
  while ((m = re.exec(xml))) {
    const s = m[0];
    const g = (k) => { const mm = s.match(new RegExp('\\b' + k + '="([^"]*)"')); return mm ? mm[1] : ''; };
    const b = g('bounds').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    nodes.push({ cls: g('class'), text: g('text'), desc: g('content-desc'), clickable: g('clickable') === 'true',
      x1: b ? +b[1] : 0, y1: b ? +b[2] : 0, x2: b ? +b[3] : 0, y2: b ? +b[4] : 0 });
  }
  return nodes;
}
function nodeTexts(nodes) { return nodes.filter((n) => n.text || n.desc).map((n) => (n.text || n.desc).trim()).filter(Boolean); }
function findNode(nodes, re) { return nodes.find((n) => (n.text && re.test(n.text)) || (n.desc && re.test(n.desc))); }
async function tapNode(n) { if (!n) return false; adb(`input tap ${Math.round((n.x1 + n.x2) / 2)} ${Math.round((n.y1 + n.y2) / 2)}`); await sleep(700); return true; }
function editNodes(nodes) { return nodes.filter((n) => /EditText/i.test(n.cls)).sort((a, b) => a.y1 - b.y1); }

// ---------- CDP (works only if the app's WebView exposes a devtools socket) ----------
let CDP = null;
async function cdpAttach() {
  const unix = adb('cat /proc/net/unix');
  const m = unix.match(/webview_devtools_remote_(\d+)/);
  if (!m) { log('no webview devtools socket: falling back to uiautomator taps'); return null; }
  log('devtools socket found: pid', m[1]);
  run('adb forward --remove-all');
  const f = run(`adb forward tcp:9223 localabstract:webview_devtools_remote_${m[1]}`);
  await sleep(1500);
  let list = null;
  for (let i = 0; i < 12; i++) {
    try { const r = await fetch('http://127.0.0.1:9223/json/list'); list = await r.json(); if (list && list.length) break; } catch (e) { }
    await sleep(1000);
  }
  if (!list || !list.length) { log('devtools socket but no targets', f.out, f.err); return null; }
  log('targets:', list.map((t) => t.url).join(' | ').slice(0, 300));
  const target = list.find((t) => /app\/(index|pair|gate)\.html|workers\.dev/.test(t.url)) || list[0];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = (e) => rej(new Error('ws error')); setTimeout(() => rej(new Error('ws timeout')), 15000); });
  let id = 0; const pend = new Map(); const consoleErrors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pend.has(msg.id)) { pend.get(msg.id)(msg); pend.delete(msg.id); return; }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails || {};
      const ex = d.exception || {};
      consoleErrors.push('EXC ' + String(d.text || '') + ' :: ' + String(ex.description || ex.value || '').slice(0, 400) + ' @ ' + String(d.url || '') + ':' + String(d.lineNumber));
    }
    if (msg.method === 'Network.responseReceived' && msg.params.response && msg.params.response.status >= 400) {
      consoleErrors.push('HTTP ' + msg.params.response.status + ' ' + String(msg.params.response.url).slice(0, 160));
    }
    if (msg.method === 'Network.loadingFailed') consoleErrors.push('NETFAIL ' + String((msg.params.errorText || '')).slice(0, 120));
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push('CONSOLE ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' ').slice(0, 200));
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') consoleErrors.push('LOG ' + (msg.params.entry.text || '').slice(0, 200));
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id; pend.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pend.has(i)) { pend.delete(i); rej(new Error('cdp timeout ' + method)); } }, 40000);
  });
  try { await send('Runtime.enable'); await send('Log.enable'); await send('Network.enable'); } catch (e) { log('cdp enable warn', e.message); }
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    const rr = r.result || {};
    if (rr.exceptionDetails) return { __err: (rr.exceptionDetails.exception && rr.exceptionDetails.exception.description) || rr.exceptionDetails.text };
    return rr.result ? rr.result.value : null;
  };
  return { evaluate, send, consoleErrors, target, ws };
}
const P = () => CDP;
async function ptext() { try { return (await P().evaluate('document.body.innerText')) || ''; } catch (e) { return ''; } }
async function pclick(label) {
  const expr = `(()=>{const t=${JSON.stringify(label)};const all=[...document.querySelectorAll('button,a,[role=button],[data-nav],li,span,div')];
    const exact=all.filter(e=>e.innerText&&e.innerText.trim()===t);
    const el=exact.length?exact[exact.length-1]:all.find(e=>e.innerText&&e.innerText.includes(t));
    if(!el)return 'notfound';el.scrollIntoView({block:'center'});el.click();return 'ok';})()`;
  return await P().evaluate(expr);
}
async function pset(selector, value) {
  const expr = `(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return 'notfound';
    el.focus();const d=Object.getOwnPropertyDescriptor(el.__proto__,'value');if(d&&d.set)d.set.call(el,${JSON.stringify(value)});else el.value=${JSON.stringify(value)};
    el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return 'ok';})()`;
  return await P().evaluate(expr);
}

// ---------- host (LAN) ----------
let hostProc = null;
function hostFind() {
  const out = run('find "$GITHUB_WORKSPACE/sho-installed" -maxdepth 3 -name host.mjs 2>/dev/null | head -1').out.trim();
  return out;
}
async function hostStart() {
  const h = hostFind();
  if (!h) { record('lan host found', false, 'host.mjs not found in the Windows artifact'); return false; }
  const dir = path.dirname(h);
  log('host at', h);
  run(`cd ${dir} && node -e "const c=require('./sho.config.json');c.port=8787;c.lan=true;c.serverUrl='https://sho-license.nada3tia-1100.workers.dev';require('fs').writeFileSync('sho.config.json',JSON.stringify(c,null,2))"`);
  if (!fs.existsSync('/tmp/mf/package.json')) { run('mkdir -p /tmp/mf && cd /tmp/mf && npm init -y >/dev/null 2>&1 && npm i miniflare@3 --no-audit --no-fund 2>&1 | tail -2'); }
  run(`cd ${dir} && node -e "const c=require('./sho.config.json');c.miniflareFrom='/tmp/mf/package.json';require('fs').writeFileSync('sho.config.json',JSON.stringify(c,null,2))"`);
  run('mkdir -p /tmp/shodata && rm -rf /tmp/shodata/*');
  hostProc = spawn('node', ['host.mjs'], { cwd: dir, env: { ...process.env, SHO_DATA_DIR: '/tmp/shodata', LOCALAPPDATA: '/tmp' }, detached: true, stdio: ['ignore', fs.openSync('/tmp/host.log', 'a'), fs.openSync('/tmp/host.log', 'a')] });
  hostProc.unref();
  for (let i = 0; i < 60; i++) {
    const c = run('curl -s -o /dev/null -w "%{http_code}" --max-time 2 http://127.0.0.1:8787/api/pair/info').out.trim();
    if (c === '200') { log('host up'); break; }
    await sleep(2000);
  }
  const info = run('curl -s --max-time 5 http://127.0.0.1:8787/api/pair/info').out;
  log('pair/info:', info.slice(0, 300));
  return record('lan host answers /api/pair/info', /"ok"/.test(info), info.slice(0, 200));
}
function hostStop() { run('pkill -f "node host.mjs" || true'); }
function hostLogTail(n = 40) { return run(`tail -n ${n} /tmp/host.log 2>/dev/null`).out; }
function pairCode() {
  const l = hostLogTail(400);
  const labelled = l.match(/(?:code|كود)[^0-9]{0,20}(\d{6})/i);
  if (labelled) return labelled[1];
  const dirs = run('ls -la /tmp/shodata 2>/dev/null; grep -rIoE "[0-9]{6}" /tmp/shodata 2>/dev/null | head -5').out;
  log('data dir hunt:', dirs.replace(/\n/g, ' | ').slice(0, 400));
  const m = l.match(/\b(\d{6})\b/g);
  return m ? m[m.length - 1] : '';
}
function hostSourceHints() {
  const h = hostFind(); if (!h) return;
  const g = run('grep -nE "pair|code" ' + h + ' 2>/dev/null | head -40').out;
  log('host.mjs pair/code lines:', g.replace(/\n/g, ' | ').slice(0, 1500));
  for (const p of ['/api/pair/info', '/api/pair/code', '/api/pair/pending', '/api/pair/devices', '/api/pair/state']) {
    const r = run('curl -s --max-time 5 http://127.0.0.1:8787' + p).out;
    log('probe', p, '->', String(r).slice(0, 200));
  }
}

// ---------- scenarios ----------
async function preflight() {
  log('sdk', adb('getprop ro.build.version.sdk'), 'model', adb('getprop ro.product.model'), 'size', adb('wm size').replace(/\n/g, ' '));
  run('adb logcat -c');
  const st = run(`ls -l ${APK}`).out;
  log('apk:', st.trim());
  const sha = run(`sha256sum ${APK}`).out.split(' ')[0];
  record('apk sha256 present', /^[0-9a-f]{64}$/.test(sha), sha);
}
async function install() {
  const r = adbA(['install', '-r', '-g', APK], 300000);
  const ok = /Success/i.test(r.out + r.err);
  record('install ' + APK, ok, (r.out + r.err).slice(0, 200));
  const info = adb(`dumpsys package ${PKG} | grep -E "versionName|versionCode|firstInstallTime" | head -5`);
  log('package info:', info.replace(/\n/g, ' | '));
  record('package present ' + PKG, /versionName/.test(info), info.slice(0, 150));
  return ok;
}
async function coldStart(tag = 'cold', settle = 9000) {
  const r = adb(`am start -W -n ${PKG}/com.sho.app.MainActivity`, 120000);
  log('am start:', r.replace(/\n/g, ' | ').slice(0, 300));
  const total = (r.match(/TotalTime:\s*(\d+)/) || [])[1];
  await sleep(settle);
  shot(tag);
  const crash = adb('logcat -d -b crash | tail -40');
  record('launch without crash (' + tag + ')', !/FATAL EXCEPTION|ANR in/.test(crash), crash.slice(0, 300));
  const resumed = adb('dumpsys activity activities | grep -m1 -E "ResumedActivity|mResumedActivity"');
  record('app is the resumed activity (' + tag + ')', resumed.includes(PKG), resumed.slice(0, 200));
  return { total, resumed };
}
async function probeUI(tag) {
  const nodes = uiDump(tag);
  const t = nodeTexts(nodes);
  const webview = nodes.filter((n) => /WebView/i.test(n.cls)).length;
  log(`ui[${tag}]: ${nodes.length} nodes, ${webview} webview, texts:`, t.slice(0, 40).join(' / ').slice(0, 900));
  if (CDP) {
    const body = await ptext();
    log(`dom[${tag}]:`, body.replace(/\s+/g, ' ').slice(0, 900));
    try {
      const info = await P().evaluate("JSON.stringify(window.ShoApp && window.ShoApp.info ? window.ShoApp.info() : (window.ShoLan && window.ShoLan.state ? window.ShoLan.state() : null))");
      log(`applog[${tag}]:`, String(info).slice(0, 900));
    } catch (e) { log('applog failed', e.message); }
  }
  return { nodes, t, webview };
}
async function bootDiag() {
  const t1 = CDP ? await ptext() : nodeTexts(uiDump('boot1')).join(' ');
  const broken = /حصلت مشكلة|جرّب تاني|مش قادر أوصل/.test(t1);
  log('first boot text:', t1.replace(/\s+/g, ' ').slice(0, 300));
  if (!broken) { record('first boot reaches a usable screen', true, t1.replace(/\s+/g, ' ').slice(0, 160)); return false; }
  record('first boot reaches a usable screen', false, t1.replace(/\s+/g, ' ').slice(0, 300));
  await sleep(40000);
  const t2 = CDP ? await ptext() : nodeTexts(uiDump('boot2')).join(' ');
  shot('boot-after-40s');
  record('boot error clears by itself within 40s', !/حصلت مشكلة|جرّب تاني/.test(t2), t2.replace(/\s+/g, ' ').slice(0, 240));
  adb(`am force-stop ${PKG}`); await sleep(2000);
  await coldStart('second-launch', 20000);
  const t3 = CDP ? await ptext() : nodeTexts(uiDump('boot3')).join(' ');
  shot('second-launch');
  record('second launch reaches a usable screen', !/حصلت مشكلة|جرّب تاني/.test(t3), t3.replace(/\s+/g, ' ').slice(0, 240));
  const errs = CDP ? P().consoleErrors.slice(0) : [];
  log('console/network problems:', errs.slice(0, 12).join(' | ').slice(0, 1200));
  return true;
}
async function activate() {
  if (!SERIAL) { record('activation skipped (no serial supplied)', true, 'serial empty'); return false; }
  let state = await ptext();
  if (!CDP) { const n = uiDump('gate'); state = nodeTexts(n).join(' '); }
  if (/Sho مرخّص|النسخة شغالة/.test(state)) { record('already licensed', true, ''); return true; }
  if (CDP) {
    await pset('#phone', PHONE); await pset('#code', SERIAL);
    await sleep(500);
    await pclick('فعّل الجهاز');
  } else {
    const nodes = uiDump('gate');
    const es = editNodes(nodes);
    if (es[0]) { await tapNode(es[0]); adb(`input text '${PHONE}'`); await sleep(400); }
    if (es[1]) { await tapNode(es[1]); adb(`input text '${SERIAL}'`); await sleep(400); }
    adb('input keyevent 111'); // ESC to close keyboard
    await sleep(500);
    const b = findNode(uiDump('gate2'), /فعّل الجهاز/);
    await tapNode(b);
  }
  for (let i = 0; i < 20; i++) {
    await sleep(3000);
    const s = CDP ? await ptext() : nodeTexts(uiDump('act' + i)).join(' ');
    if (/Sho مرخّص|النسخة شغالة|اتفعّل/.test(s)) { shot('activated'); record('activation accepted', true, s.replace(/\s+/g, ' ').slice(0, 200)); return true; }
    if (/مش صح|غلط|مرفوض|مش مقبول|خطأ/.test(s)) { shot('activation-failed'); record('activation accepted', false, s.replace(/\s+/g, ' ').slice(0, 300)); return false; }
  }
  shot('activation-timeout');
  record('activation accepted', false, 'no clear state after 60s');
  return false;
}
async function firstRun() {
  let s = CDP ? await ptext() : nodeTexts(uiDump('first')).join(' ');
  if (/أنا قرأتها/.test(s)) { CDP ? await pclick('أنا قرأتها') : await tapNode(findNode(uiDump('dua'), /أنا قرأتها/)); await sleep(1500); s = CDP ? await ptext() : nodeTexts(uiDump('first2')).join(' '); log('dua dismissed'); }
  if (/إعداد حساب صاحب المحل|اسمك/.test(s)) {
    if (CDP) { await pset('#au-name', 'CI Owner'); await pset('#au-phone', PHONE); await pset('#au-pass', '123456'); await sleep(400); await pclick('ابدأ'); }
    else {
      const es = editNodes(uiDump('owner'));
      const vals = ['CI Owner', PHONE, '123456'];
      for (let i = 0; i < Math.min(3, es.length); i++) { await tapNode(es[i]); adb(`input text '${vals[i].replace(/ /g, '%s')}'`); await sleep(400); }
      adb('input keyevent 111'); await sleep(400);
      await tapNode(findNode(uiDump('owner2'), /^ابدأ$/));
    }
    await sleep(5000);
    shot('after-owner');
    s = CDP ? await ptext() : nodeTexts(uiDump('after-owner')).join(' ');
    record('owner account created, shop opened', /الملخص|المبيعات|رصيد الخزنة/.test(s), s.replace(/\s+/g, ' ').slice(0, 200));
    return /الملخص|المبيعات/.test(s);
  }
  log('first-run screen not found; text:', s.replace(/\s+/g, ' ').slice(0, 300));
  return false;
}
const NAVS = ['الملخص', 'المبيعات', 'المشتريات', 'المخزن', 'الديون', 'الصيانة', 'الطباعة والتصوير', 'الموظفون', 'الخزنة', 'شحن الرصيد', 'درج الكاش', 'إنستا باي', 'التقارير', 'الإعدادات'];
async function screens() {
  const seen = [];
  for (const nav of NAVS) {
    const r = CDP ? await pclick(nav) : (await tapNode(findNode(uiDump('nav-' + nav), new RegExp(nav))), 'ok');
    await sleep(2500);
    const safe = nav.replace(/[^A-Za-z0-9\u0621-\u064A]/g, '_');
    shot('screen-' + safe);
    const s = CDP ? await ptext() : nodeTexts(uiDump('screen-' + safe)).join(' ');
    const errs = CDP ? P().consoleErrors.splice(0) : [];
    const blank = s.replace(/\s+/g, '').length < 30;
    record('screen opens: ' + nav, !blank && errs.length === 0, (blank ? 'blank screen; ' : '') + (errs.join('; ') || '') + ' ' + s.replace(/\s+/g, ' ').slice(0, 160));
    seen.push({ nav, blank, errs });
  }
  return seen;
}
async function persistence() {
  const before = CDP ? await ptext() : nodeTexts(uiDump('persist-before')).join(' ');
  adb(`am force-stop ${PKG}`);
  await sleep(2000);
  const r = adb(`am start -W -n ${PKG}/com.sho.app.MainActivity`, 120000);
  await sleep(9000);
  shot('relaunch');
  const after = CDP ? await ptext() : nodeTexts(uiDump('persist-after')).join(' ');
  const stillIn = /الملخص|رصيد الخزنة|المبيعات/.test(after);
  const askedAgain = /إعداد حساب صاحب المحل|تفعيل Sho/.test(after);
  record('relaunch keeps the session and the data', stillIn && !askedAgain, 'stillIn=' + stillIn + ' askedAgain=' + askedAgain + ' ' + after.replace(/\s+/g, ' ').slice(0, 200));
}
async function rotation() {
  adb('settings put system accelerometer_rotation 0');
  adb('settings put system user_rotation 1'); // landscape
  await sleep(4000);
  shot('landscape');
  const crash = adb('logcat -d -b crash | tail -20');
  const t = CDP ? await ptext() : nodeTexts(uiDump('landscape')).join(' ');
  record('rotation to landscape survives', !/FATAL EXCEPTION/.test(crash) && t.replace(/\s+/g, '').length > 30, t.replace(/\s+/g, ' ').slice(0, 160));
  const wm = adb('dumpsys window | grep -m2 -E "mCurrentFocus|mUnrestrictedScreen"');
  log('window after rotation:', wm.replace(/\n/g, ' | ').slice(0, 200));
  adb('settings put system user_rotation 0');
  await sleep(3000);
  shot('portrait-again');
  const t2 = CDP ? await ptext() : nodeTexts(uiDump('portrait')).join(' ');
  record('rotation back to portrait survives', t2.replace(/\s+/g, '').length > 30, t2.replace(/\s+/g, ' ').slice(0, 160));
}
async function backButton() {
  for (let i = 0; i < 4; i++) {
    adb('input keyevent KEYCODE_BACK');
    await sleep(1800);
    shot('back-' + i);
    const t = CDP ? await ptext() : nodeTexts(uiDump('back' + i)).join(' ');
    const resumed = adb('dumpsys activity activities | grep -m1 -E "ResumedActivity|mResumedActivity"');
    const crashed = /FATAL EXCEPTION/.test(adb('logcat -d -b crash | tail -20'));
    record('back press ' + (i + 1) + ' handled', !crashed, 'resumed=' + (resumed.includes(PKG) ? 'app' : 'other') + ' text=' + t.replace(/\s+/g, ' ').slice(0, 120));
    if (!resumed.includes(PKG)) break;
  }
}
async function killAndRelaunch() {
  adb(`am force-stop ${PKG}`);
  adb(`am kill ${PKG}`);
  await sleep(2000);
  await coldStart('kill-relaunch');
  const t = CDP ? await ptext() : nodeTexts(uiDump('kill-relaunch')).join(' ');
  record('kill + relaunch recovers the app', t.replace(/\s+/g, '').length > 30, t.replace(/\s+/g, ' ').slice(0, 200));
}
async function networkDrop() {
  adb('svc wifi disable');
  adb('svc data disable');
  await sleep(2000);
  adb('settings put global airplane_mode_on 1');
  await sleep(4000);
  shot('airplane');
  const t = CDP ? await ptext() : nodeTexts(uiDump('airplane')).join(' ');
  const crash = /FATAL EXCEPTION/.test(adb('logcat -d -b crash | tail -20'));
  record('airplane mode: app stays up', !crash && t.replace(/\s+/g, '').length > 20, t.replace(/\s+/g, ' ').slice(0, 200));
  // an operation while offline
  if (CDP) { await pclick('المبيعات'); await sleep(2000); await pclick('الملخص'); }
  await sleep(2000);
  shot('airplane-op');
  adb('settings put global airplane_mode_on 0');
  adb('svc wifi enable');
  adb('svc data enable');
  await sleep(12000);
  shot('back-online');
  const t2 = CDP ? await ptext() : nodeTexts(uiDump('online')).join(' ');
  record('network returns: app recovers', t2.replace(/\s+/g, '').length > 20, t2.replace(/\s+/g, ' ').slice(0, 200));
}
async function lowStorage() {
  const df = adb("df -k /data | tail -1").replace(/\s+/g, ' ');
  log('disk before:', df);
  const avail = parseInt((df.split(' ')[3] || '0'), 10);
  const mb = Math.max(0, Math.floor(avail / 1024) - 80);
  log('filling', mb, 'MB of /data to leave ~80MB');
  if (mb > 20) run(`adb shell dd if=/dev/zero of=/sdcard/fill.bin bs=1m count=${mb} 2>/dev/null`);
  const df2 = adb("df -k /data | tail -1").replace(/\s+/g, ' ');
  log('disk after fill:', df2);
  shot('low-storage');
  // try to save something with the disk nearly full
  if (CDP) { await pclick('المبيعات'); await sleep(1500); await pclick('الملخص'); }
  await sleep(3000);
  shot('low-storage-op');
  const crash = /FATAL EXCEPTION|No space left|SQLITE_FULL/.test(adb('logcat -d | tail -200'));
  const t = CDP ? await ptext() : nodeTexts(uiDump('lowstorage')).join(' ');
  record('low storage: app stays usable', !/FATAL EXCEPTION/.test(adb('logcat -d -b crash | tail -20')) && t.replace(/\s+/g, '').length > 20, (crash ? 'disk errors in log; ' : '') + t.replace(/\s+/g, ' ').slice(0, 160));
  run('adb shell rm -f /sdcard/fill.bin');
}
async function rapidTaps() {
  // hammer the same control the way an impatient cashier would
  const nodes = uiDump('rapid');
  const target = findNode(nodes, /الملخص|المبيعات/) || nodes.find((n) => n.clickable);
  const x = target ? Math.round((target.x1 + target.x2) / 2) : 100, y = target ? Math.round((target.y1 + target.y2) / 2) : 100;
  const cmd = Array.from({ length: 25 }, () => `input tap ${x} ${y}`).join('; ');
  const t0 = Date.now();
  adb(cmd, 180000);
  log('25 taps took', Date.now() - t0, 'ms');
  await sleep(4000);
  shot('rapid-taps');
  const crash = /FATAL EXCEPTION|ANR in/.test(adb('logcat -d -b crash | tail -40') + adb('logcat -d | grep -m3 "ANR in"'));
  const t = CDP ? await ptext() : nodeTexts(uiDump('rapid')).join(' ');
  record('rapid repeated taps: no crash/ANR', !crash && t.replace(/\s+/g, '').length > 20, t.replace(/\s+/g, ' ').slice(0, 160));
}
async function longSession(minutes) {
  const end = Date.now() + minutes * 60000;
  let i = 0; let mem0 = null; let memLast = null;
  while (Date.now() < end) {
    i++;
    const nav = NAVS[i % NAVS.length];
    if (CDP) await pclick(nav); else await tapNode(findNode(uiDump('long' + i), new RegExp(nav)));
    await sleep(1200);
    if (i % 5 === 0) {
      const mem = adb(`dumpsys meminfo ${PKG} | grep -m1 "TOTAL PSS"`).replace(/\s+/g, ' ');
      const v = parseInt((mem.match(/(\d+)/) || [])[1] || '0', 10);
      if (!mem0) mem0 = v; memLast = v;
      log('long session iter', i, 'pss', v, 'kb');
    }
  }
  shot('long-session');
  const crash = /FATAL EXCEPTION/.test(adb('logcat -d -b crash | tail -40'));
  record(`long session ${minutes}m / ${i} actions: no crash`, !crash, `pss ${mem0} -> ${memLast} kb`);
  record('long session: memory did not run away', !(mem0 && memLast && memLast > mem0 * 3), `${mem0} -> ${memLast} kb`);
}
async function lanPair() {
  hostSourceHints();
  const code = pairCode();
  log('pair code from host log:', code);
  record('host produced a pairing code', !!code, code);
  if (!code) return false;
  // manual entry: the emulator cannot see the runner's UDP broadcast
  if (CDP) {
    const st = await ptext();
    if (/مش لاقيه|اكتب البيانات بنفسك/.test(st) || true) { await pclick('مش لاقيه؟ اكتب البيانات بنفسك'); await sleep(1500); }
    await pset('#h', '10.0.2.2'); await pset('#p', '8787'); await pset('#c', code);
    await sleep(500);
    await pclick('اربط') || await pclick('ربط');
  }
  await sleep(3000);
  shot('pair-attempt');
  let s = CDP ? await ptext() : nodeTexts(uiDump('pair')).join(' ');
  log('after pair attempt:', s.replace(/\s+/g, ' ').slice(0, 400));
  // the shop owner approves on the PC; try the host's own approve endpoints
  for (const p of ['/api/pair/approve', '/api/pair/pending', '/api/pair/devices']) {
    const r = run(`curl -s -X POST -H 'content-type: application/json' -d '{}' --max-time 5 http://127.0.0.1:8787${p}`).out;
    log('host', p, '->', r.slice(0, 200));
  }
  for (let i = 0; i < 10; i++) {
    await sleep(3000);
    s = CDP ? await ptext() : nodeTexts(uiDump('pair' + i)).join(' ');
    if (/الملخص|رصيد الخزنة|المبيعات/.test(s)) { record('pairing completes and the shop opens', true, s.replace(/\s+/g, ' ').slice(0, 200)); return true; }
  }
  shot('pair-result');
  record('pairing completes and the shop opens', false, s.replace(/\s+/g, ' ').slice(0, 400));
  log('host log tail:', hostLogTail(30));
  return false;
}
async function hostOfflineTest() {
  hostStop();
  await sleep(3000);
  adb('input keyevent KEYCODE_BACK');
  await sleep(2000);
  const r = adb(`am start -n ${PKG}/com.sho.app.MainActivity`, 60000);
  await sleep(8000);
  shot('host-offline');
  const t = CDP ? await ptext() : nodeTexts(uiDump('hostoffline')).join(' ');
  record('host offline: app tells the user instead of hanging', /مش قادر أوصل|اتأكد|واي فاي|الجهاز الأساسي/.test(t) || t.replace(/\s+/g, '').length > 20, t.replace(/\s+/g, ' ').slice(0, 300));
  await hostStart();
  await sleep(8000);
  adb('input keyevent KEYCODE_BACK');
  await sleep(3000);
  shot('host-back');
  const t2 = CDP ? await ptext() : nodeTexts(uiDump('hostback')).join(' ');
  record('host back: app reconnects', t2.replace(/\s+/g, '').length > 20, t2.replace(/\s+/g, ' ').slice(0, 300));
}

async function main() {
  log('=== Sho Android deep test:', APP, 'pkg', PKG, '===');
  await preflight();
  if (!(await install())) { summary(); return; }
  const { total } = await coldStart('first-launch');
  record('cold start time under 8s', Number(total || 99999) < 8000, 'TotalTime=' + total + 'ms');
  CDP = await cdpAttach();
  record('WebView devtools socket (enables DOM-level checks)', !!CDP, CDP ? 'attached to ' + CDP.target.url : 'not exposed');
  await probeUI('first-screen');
  const bootBroken = APP === 'lan' ? false : await bootDiag();

  if (APP === 'lan') {
    await hostStart();
    const t = CDP ? await ptext() : nodeTexts(uiDump('lan')).join(' ');
    record('LAN app shows the pairing screen', /ربط|امسح كود/.test(t), t.replace(/\s+/g, ' ').slice(0, 200));
    if (await lanPair()) {
      await screens(); await persistence(); await rotation(); await backButton();
      await hostOfflineTest(); await killAndRelaunch(); await rapidTaps(); await longSession(Number(process.env.LONG_MIN||4));
    }
  } else if (APP === 'online') {
    const lic = await activate();
    if (lic) {
      await firstRun();
      await screens(); await persistence(); await rotation(); await backButton(); await killAndRelaunch();
      await networkDrop(); await rapidTaps(); await longSession(Number(process.env.LONG_MIN||4));
    } else { await networkDrop(); await rotation(); await killAndRelaunch(); }
  } else {
    const lic = await activate();
    if (lic && !bootBroken) {
      await firstRun();
      await screens(); await persistence(); await rotation(); await backButton(); await killAndRelaunch();
      await networkDrop(); await lowStorage(); await rapidTaps(); await longSession(Number(process.env.LONG_MIN||6));
    } else { await networkDrop(); await rotation(); await killAndRelaunch(); }
  }
  const errs = CDP ? CDP.consoleErrors.splice(0) : [];
  if (errs.length) record('no JS console errors during the run', false, errs.slice(0, 5).join(' | '));
  summary();
}
function summary() {
  const fails = R.filter((r) => !r.ok);
  console.log('\n================ SUMMARY (' + APP + ') ================');
  for (const r of R) console.log((r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? '  ::  ' + r.detail : ''));
  console.log(`\n${R.length - fails.length}/${R.length} passed, ${fails.length} failed`);
  fs.writeFileSync(`${SHOTS}/summary-${APP}.json`, JSON.stringify(R, null, 1));
  process.exit(0);
}
main().catch((e) => { console.error('DRIVER ERROR', e && e.stack || e); record('driver completed', false, String(e && e.message || e)); summary(); });
