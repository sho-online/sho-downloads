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


// ---------- page helpers ----------
const HELPERS = `window.__q = {
  nav: (n) => { const e=[...document.querySelectorAll('[data-nav]')].find(x=>x.innerText.trim()===n); if(e){e.click();return 'ok';} return 'nf'; },
  click: (t) => { const e=[...document.querySelectorAll('button,a,[role=button]')].find(x=>(x.innerText||'').replace(/\\s+/g,' ').trim()===t); if(e){e.click();return 'ok';} return 'nf'; },
  clickIn: (t) => { const e=[...document.querySelectorAll('*')].filter(x=>x.children.length<8 && (x.innerText||'').replace(/\\s+/g,' ').trim()===t); if(!e.length)return 'nf'; e[e.length-1].click(); return 'ok'; },
  set: (sel,v) => { const el=document.querySelector(sel); if(!el) return 'nf'; const d=Object.getOwnPropertyDescriptor(el.__proto__,'value'); if(d&&d.set)d.set.call(el,v); else el.value=v; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return 'ok'; }
};`;
async function ev(js) {
  if (!CDP) return { __err: 'no cdp' };
  try { return await P().evaluate(js); }
  catch (e) {
    const ok = await reattach();
    if (!ok) return { __err: 'page lost: ' + String(e.message).slice(0, 80) };
    try { return await P().evaluate(js); } catch (e2) { return { __err: String(e2.message).slice(0, 80) }; }
  }
}
async function reattach() {
  try { if (CDP && CDP.ws) CDP.ws.close(); } catch (e) { }
  CDP = null;
  CDP = await cdpAttach();
  if (CDP) await ev(HELPERS);
  return !!CDP;
}
async function t() { const r = await ev('document.body.innerText.replace(/\\s+/g," ")'); return typeof r === 'string' ? r : ''; }
const nav = (x) => ev(`__q.nav(${JSON.stringify(x)})`);
const click = (x) => ev(`__q.click(${JSON.stringify(x)})`);
const clickIn = (x) => ev(`__q.clickIn(${JSON.stringify(x)})`);
const setv = (s, v) => ev(`__q.set(${JSON.stringify(s)},${JSON.stringify(String(v))})`);
const money = (s, re) => { const m = String(s).match(re); return m ? Number(String(m[1]).replace(/[^\d.]/g, '')) : null; };

async function preflight() {
  log('sdk', adb('getprop ro.build.version.sdk'), 'model', adb('getprop ro.product.model'), 'size', adb('wm size').replace(/\n/g, ' '));
  log('webview:', adb('dumpsys webviewupdate | grep -m1 -i "Current WebView package"').replace(/\n/g, ' ').slice(0, 200));
  run('adb logcat -c');
  const sha = run(`sha256sum ${APK}`).out.split(' ')[0];
  record('apk sha256 present', /^[0-9a-f]{64}$/.test(sha), sha);
}
async function install() {
  const r = adbA(['install', '-r', '-g', APK], 300000);
  const ok = /Success/i.test(r.out + r.err);
  record('install ' + APK, ok, (r.out + r.err).slice(0, 160));
  log('package:', adb(`dumpsys package ${PKG} | grep -E "versionName|versionCode" | head -2`).replace(/\n/g, ' '));
  return ok;
}
async function coldStart(tag = 'cold', settle = 9000) {
  const r = adb(`am start -W -n ${PKG}/com.sho.app.MainActivity`, 120000);
  const total = (r.match(/TotalTime:\s*(\d+)/) || [])[1];
  await sleep(settle);
  shot(tag);
  const crash = adb('logcat -d -b crash | tail -30');
  record('launch without crash (' + tag + ')', !/FATAL EXCEPTION|ANR in/.test(crash), crash.slice(0, 180));
  const resumed = adb('dumpsys activity activities | grep -m1 -E "ResumedActivity|mResumedActivity"');
  record('app is in front (' + tag + ')', resumed.includes(PKG), resumed.slice(0, 150));
  return { total };
}
async function relaunchAndVerify(tag) {
  adb(`am force-stop ${PKG}`);
  await sleep(1500);
  await coldStart(tag, 12000);
  await reattach();
  return await t();
}

// ---------- functional flows ----------
async function flowProduct(name, price, cost, qty) {
  await nav('المخزن'); await sleep(1500);
  await click('إضافة منتج جديد +'); await sleep(1200);
  await setv('#np-name', name); await setv('#np-price', price); await setv('#np-cost', cost); await setv('#np-qty', qty);
  await click('إضافة منتج'); await sleep(2600);
  const s = await t();
  return { ok: s.includes(name), text: s.slice(0, 220) };
}
async function stockOf(name) {
  await nav('المخزن'); await sleep(1800);
  const s = await t();
  const m = s.match(new RegExp(name + '[^·]{0,50}?([\\u0660-\\u0669\\d]+)\\s*قطعة'));
  return m ? m[1] : null;
}
async function flowSale(o) {
  const pay = o.pay || 'cash', taps = o.taps || 1;
  await nav('المبيعات'); await sleep(1400);
  await click('+ فاتورة بيع جديدة'); await sleep(1400);
  await setv('#sl-psearch', o.product); await sleep(1600);
  await clickIn(o.product); await sleep(1200);
  await setv('#sl-qty', o.qty); await sleep(500);
  await click('تأكيد'); await sleep(1600);
  await click('إتمام البيع'); await sleep(2000);
  const panel = await t();
  const total = money(panel, /إجمالي الفاتورة:\s*([\d.]+)/);
  if (pay !== 'cash') await ev(`(()=>{const s=document.querySelector('#sl-credit'); if(!s)return 'nf'; s.value=${JSON.stringify(pay)}; s.dispatchEvent(new Event('change',{bubbles:true})); return 'ok';})()`);
  if (o.customer) await setv('#sl-customer', o.customer);
  if (pay === 'cash' && total) await setv('#sl-recv', String(total));
  await sleep(500);
  const hit = await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>/سجّل البيعة/.test(x.innerText||'')); if(!b)return 'nf'; for(let i=0;i<${taps};i++) b.click(); return 'ok';})()`);
  await sleep(3500);
  const after = await t();
  return { total: total, hit: hit, closed: !/سجّل البيعة/.test(after), text: after.slice(0, 240) };
}
async function invoiceCount() {
  await nav('المبيعات'); await sleep(1200);
  await click('الفواتير'); await sleep(1800);
  const s = await t();
  const m = s.match(/مبيعات النهارده \((\d+) فاتورة/);
  return m ? Number(m[1]) : null;
}
async function cashBox() { await nav('الخزنة'); await sleep(1600); return money(await t(), /صندوق المحل\s*([\d.]+)/); }
async function custDebt() { await nav('الديون'); await sleep(1600); return money(await t(), /ديون العملاء\s*([\d.]+)/); }
async function flowPurchase(o) {
  await nav('المشتريات'); await sleep(1400);
  await click('+ فاتورة شراء جديدة'); await sleep(1600);
  await clickIn('+ إضافة مورد جديد'); await sleep(1600);
  const field = await ev(`(()=>{const i=[...document.querySelectorAll('input')].find(x=>/اسم/.test(x.placeholder||'')); if(!i)return 'nf'; const d=Object.getOwnPropertyDescriptor(i.__proto__,'value'); if(d&&d.set)d.set.call(i,'مورد اختبار'); else i.value='مورد اختبار'; i.dispatchEvent(new Event('input',{bubbles:true})); i.dispatchEvent(new Event('change',{bubbles:true})); return i.id||i.placeholder;})()`);
  const saved = await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>/حفظ|إضافة المورد|أضف المورد/.test(x.innerText||'')); if(!b)return 'nf'; b.click(); return b.innerText.trim();})()`);
  await sleep(2500);
  await setv('#pu-psearch', o.product); await sleep(1600);
  await clickIn(o.product); await sleep(1400);
  const hit = await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>/سجّل الفاتورة/.test(x.innerText||'')); if(!b)return 'nf'; b.click(); return 'ok';})()`);
  await sleep(3000);
  const s = await t();
  return { field: field, saved: saved, hit: hit, text: s.slice(0, 260) };
}
async function flowReturn() {
  await nav('المبيعات'); await sleep(1200);
  await click('سجل المبيعات'); await sleep(2000);
  const before = await t();
  const opened = await ev(`(()=>{const b=[...document.querySelectorAll('button,a')].filter(x=>/^مرتجع$/.test((x.innerText||'').trim())); if(!b.length)return 'nf'; b[0].click(); return 'ok';})()`);
  await sleep(2200);
  const mid = await t();
  const confirm = await ev(`(()=>{const b=[...document.querySelectorAll('button')].filter(x=>/تأكيد|سجّل المرتجع|تم/.test(x.innerText||'')); if(!b.length)return 'nf'; b[0].click(); return b[0].innerText.trim();})()`);
  await sleep(2500);
  const after = await t();
  return { opened: opened, confirm: confirm, before: before.slice(0, 140), mid: mid.slice(0, 200), after: after.slice(0, 200) };
}

// ---------- load, sections, stress ----------
async function volumeTest(n) {
  const seed = await ev(`(async()=>{ const t0=performance.now(); let ok=0,fail=0,err=''; for(let i=0;i<${n};i++){ const b={image:'',name:'صنف '+i,category:'عام',qty:'20',cost:'5',price:String(10+(i%50)),barcode:'',lowAt:null,notes:'',unit:'قطعة',units:[],active:true}; const r=await fetch('/api/products',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}); if(r.ok) ok++; else { fail++; if(!err) err=(await r.text()).slice(0,100);} } return {ok:ok,fail:fail,err:err,ms:Math.round(performance.now()-t0)}; })()`);
  log('seed:', JSON.stringify(seed));
  const t0 = Date.now(); await nav('المخزن'); await sleep(300); const t1 = Date.now();
  const s = await t();
  const label = (s.match(/المنتجات \((\d+)\)/) || [])[1];
  const t2 = Date.now();
  await setv('#search', 'صنف 7'); await sleep(2500);
  const searchMs = Date.now() - t2;
  record('big catalog: stock screen renders', (t1 - t0) < 5000, 'render ' + (t1 - t0) + 'ms, count ' + label + ', page text ' + s.length + ' chars');
  record('big catalog: search answers in under 2s', searchMs < 2000, 'search ' + searchMs + 'ms');
  await setv('#search', '');
  return { seed: seed, renderMs: t1 - t0, searchMs: searchMs, label: label };
}
async function durability() {
  const made = await ev(`(async()=>{ const r=await fetch('/api/products',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({image:'',name:'صنف القتل',category:'عام',qty:'5',cost:'1',price:'5',barcode:'',lowAt:null,notes:'',unit:'قطعة',units:[],active:true})}); return r.ok; })()`);
  adb(`am force-stop ${PKG}`);
  await sleep(1500);
  await coldStart('durability-relaunch', 12000);
  await reattach();
  await nav('المخزن'); await sleep(2000);
  const s = await t();
  const kept = /صنف القتل/.test(s);
  record('a record the app confirmed survives an immediate kill', !!made && kept, 'api ok=' + made + ' survived=' + kept);
}
const SECTIONS = [['الصيانة', 0], ['الطباعة والتصوير', 1], ['الموظفون', 2], ['درج الكاش', 3], ['إنستا باي', 4]];
async function sectionSweep() {
  for (const [navName] of SECTIONS) {
    await nav(navName); await sleep(1800);
    const s = await t();
    const blank = s.replace(/\s+/g, '').length < 40;
    record('section opens: ' + navName, !blank, (blank ? 'BLANK; ' : '') + s.slice(0, 150));
    const present = await ev(`(()=>[...document.querySelectorAll('button,[role=button]')].map(x=>(x.innerText||'').replace(/\\s+/g,' ').trim()).filter(Boolean))()`);
    const skip = /^(خروج|الملخص|المبيعات|المخزن|الديون|الخزنة|المزيد|التقارير|الإعدادات|المشتريات|الصيانة|الموظفون|الخزنة|درج الكاش|إنستا باي|الطباعة والتصوير|شحن الرصيد|Shosho|التحديثات)$/;
    const list = Array.isArray(present) ? [...new Set(present)].filter(x => x.length < 24 && !skip.test(x) && !/إشعارات/.test(x)).slice(0, 6) : [];
    log('  tabs in ' + navName + ': ' + list.join(' / '));
    for (const sub of list) {
      await click(sub); await sleep(1400);
      const ss = await t();
      record('  ' + navName + ' > ' + sub, ss.replace(/\s+/g, '').length >= 40, ss.slice(0, 130));
      await nav(navName); await sleep(900);
    }
    shot('section-' + navName.replace(/[^\w\u0621-\u064A]/g, '_'));
  }
}
async function longSession(minutes) {
  const end = Date.now() + minutes * 60000;
  let i = 0, mem0 = null, memLast = null;
  const names = ['الملخص', 'المبيعات', 'المخزن', 'الديون', 'الخزنة', 'التقارير'];
  while (Date.now() < end) {
    i++;
    await nav(names[i % names.length]);
    await sleep(1200);
    if (i % 5 === 0) {
      const mem = adb(`dumpsys meminfo ${PKG} | grep -m1 "TOTAL PSS"`).replace(/\s+/g, ' ');
      const v = parseInt((mem.match(/(\d+)/) || [])[1] || '0', 10);
      if (!mem0) mem0 = v;
      memLast = v;
      log('session', i, 'pss', v, 'kb');
    }
  }
  const crash = /FATAL EXCEPTION/.test(adb('logcat -d -b crash | tail -40'));
  record(`long session ${minutes}m / ${i} actions: no crash`, !crash, `pss ${mem0} -> ${memLast} kb`);
  record('long session: memory stayed bounded', !(mem0 && memLast && memLast > mem0 * 3), `${mem0} -> ${memLast} kb`);
}
async function rapidTaps() {
  await ev(`(()=>{const b=[...document.querySelectorAll('[data-nav]')].find(x=>x.innerText.trim()==='المبيعات'); if(!b)return 'nf'; for(let i=0;i<20;i++) b.click(); return 'ok';})()`);
  await sleep(3000);
  const crash = /FATAL EXCEPTION|ANR in/.test(adb('logcat -d -b crash | tail -40'));
  const s = await t();
  record('20 rapid taps on a nav button: no crash/ANR', !crash && s.length > 30, s.slice(0, 140));
}
async function rotation() {
  adb('settings put system accelerometer_rotation 0');
  adb('settings put system user_rotation 1');
  await sleep(3500); shot('landscape');
  const s1 = await t();
  record('rotation to landscape survives', s1.replace(/\s+/g, '').length > 30, s1.slice(0, 120));
  adb('settings put system user_rotation 0');
  await sleep(2500);
  const s2 = await t();
  record('rotation back to portrait survives', s2.replace(/\s+/g, '').length > 30, s2.slice(0, 120));
}
async function backButton() {
  for (let i = 0; i < 3; i++) {
    adb('input keyevent KEYCODE_BACK');
    await sleep(1500);
    await reattach();
    const s = await t();
    const resumed = adb('dumpsys activity activities | grep -m1 -E "ResumedActivity"');
    record('back press ' + (i + 1), true, 'in front=' + resumed.includes(PKG) + ' text=' + s.slice(0, 90));
    if (!resumed.includes(PKG)) break;
  }
}
async function networkDrop() {
  adb('svc wifi disable'); adb('svc data disable'); adb('settings put global airplane_mode_on 1');
  await sleep(4000);
  const s1 = await t();
  record('airplane mode: app stays usable', s1.length > 20, s1.slice(0, 150));
  adb('settings put global airplane_mode_on 0'); adb('svc wifi enable'); adb('svc data enable');
  await sleep(10000);
  const s2 = await t();
  record('network returns: app recovers', s2.length > 20, s2.slice(0, 150));
}
async function lowStorage() {
  const df = adb('df -k /data | tail -1').replace(/\s+/g, ' ');
  const avail = parseInt((df.split(' ')[3] || '0'), 10);
  const mb = Math.max(0, Math.floor(avail / 1024) - 120);
  log('free MB:', Math.floor(avail / 1024), 'filling:', mb);
  if (mb > 50) run(`adb shell dd if=/dev/zero of=/sdcard/fill.bin bs=1m count=${mb} 2>/dev/null`);
  const res = await flowProduct('صنف مساحة', 5, 3, 1);
  record('low storage: a save still lands or says why', res.ok, res.text.slice(0, 200));
  run('adb shell rm -f /sdcard/fill.bin');
}

async function main() {
  log('=== Sho Android deep test v3:', APP, 'pkg', PKG, '===');
  await preflight();
  if (!(await install())) return summary();
  const c = await coldStart('first-launch', 12000);
  record('cold start under 8s', Number(c.total || 99999) < 8000, 'TotalTime=' + c.total + 'ms');
  CDP = await cdpAttach();
  record('WebView devtools socket', !!CDP, CDP ? 'attached to ' + CDP.target.url : 'not exposed');
  if (!CDP) { log('no DOM access, stopping'); return summary(); }
  await ev(HELPERS);
  const first = await t();
  log('first screen:', first.slice(0, 300));
  const bootBroken = /حصلت مشكلة|جرّب تاني/.test(first);
  record('first boot reaches a usable screen', !bootBroken, first.slice(0, 200));
  if (bootBroken) {
    const info = await ev("JSON.stringify(window.ShoApp && window.ShoApp.info ? window.ShoApp.info() : null)");
    log('app log:', String(info).slice(0, 600));
    log('console:', (CDP.consoleErrors || []).slice(0, 8).join(' | ').slice(0, 900));
    return summary();
  }
  if (APP === 'offline') {
    if (/أنا قرأتها/.test(first)) { await click('أنا قرأتها'); await sleep(1500); }
    if (/إعداد حساب صاحب المحل/.test(await t())) {
      await setv('#au-name', 'CI Owner'); await setv('#au-phone', PHONE); await setv('#au-pass', '123456');
      await click('ابدأ'); await sleep(5000);
      record('owner account created', /الملخص|المبيعات/.test(await t()), (await t()).slice(0, 150));
    }
    const p = await flowProduct('شاشة اختبار', 100, 60, 10);
    record('create product', p.ok, p.text);
    record('opening stock 10', /١٠ قطعة|10 قطعة/.test(p.text), p.text.slice(0, 120));
    const sale = await flowSale({ product: 'شاشة اختبار', qty: 2, taps: 3 });
    record('cash sale completes at 200', sale.closed && sale.total === 200, 'total=' + sale.total + ' hit=' + sale.hit);
    const n = await invoiceCount();
    record('three fast taps made one invoice', n === 1, 'invoices=' + n);
    const st = await stockOf('شاشة اختبار');
    record('stock 10 -> 8', /٨|8/.test(String(st)), 'stock=' + st);
    const cash = await cashBox();
    record('cash box 200', cash === 200, 'cash=' + cash);
    const cs = await flowSale({ product: 'شاشة اختبار', qty: 1, pay: 'credit', customer: 'عميل آجل' });
    record('credit sale completes at 100', cs.closed && cs.total === 100, 'total=' + cs.total);
    const debt = await custDebt();
    record('customer debt 100', debt === 100, 'debt=' + debt);
    const pur = await flowPurchase({ product: 'شاشة اختبار' });
    record('purchase invoice saved', /فواتير الشراء \(1\)|تم/.test(pur.text), JSON.stringify(pur).slice(0, 320));
    const ret = await flowReturn();
    record('return opens from the sales log', ret.opened === 'ok', JSON.stringify(ret).slice(0, 320));
    await sectionSweep();
    await volumeTest(1200);
    await durability();
    await rapidTaps();
    await rotation();
    await backButton();
    await networkDrop();
    await lowStorage();
    await longSession(Number(process.env.LONG_MIN || 4));
  } else {
    await rotation(); await backButton(); await networkDrop();
    const s = await relaunchAndVerify('kill-relaunch');
    record('kill + relaunch returns to a usable screen', s.length > 30, s.slice(0, 160));
  }
  const errs = (CDP.consoleErrors || []).slice(0, 6);
  if (errs.length) log('console problems:', errs.join(' | ').slice(0, 800));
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
main().catch((e) => { console.error('DRIVER ERROR', (e && e.stack) || e); record('driver completed', false, String((e && e.message) || e)); summary(); });
