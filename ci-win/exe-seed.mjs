import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
const work = process.cwd(), dataDir = work + '/data', port = 8951;
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir + '/home', { recursive: true });
const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pub = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const cfg = JSON.parse(fs.readFileSync(work + '/cfg.good.json', 'utf8'));
cfg.serverUrl = 'http://127.0.0.1:8952'; cfg.port = port; cfg.lan = false; cfg.signPublicKey = pub;
fs.writeFileSync(work + '/sho.config.json', JSON.stringify(cfg, null, 2));
const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sign = o => { const d = Buffer.from(JSON.stringify(o), 'utf8'); return 'v3.' + b64u(d) + '.' + b64u(crypto.sign('sha256', d, { key: kp.privateKey, dsaEncoding: 'ieee-p1363' })); };
let mode = 'active';
const mock = http.createServer((rq, rs) => { let b = ''; rq.on('data', c => b += c); rq.on('end', () => {
  const send = o => { rs.writeHead(200, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(o)); };
  if (rq.url === '/api/license/activate') { let j = {}; try { j = JSON.parse(b); } catch { } return send({ ok: true, blob: sign({ v: 3, device: j.fpHash, issued: new Date().toISOString(), expires: new Date(Date.now() + 365 * 864e5).toISOString(), customer: 'CI' }) }); }
  if (rq.url === '/api/checkin') { if (mode === 'suspended') return send({ status: 'suspended', reason: 'الجهاز ده اتقفل عشان الشيك رجع.' }); return send({ status: 'active', blob: sign({ v: 3, device: JSON.parse(b).device, issued: new Date().toISOString(), expires: new Date(Date.now() + 365 * 864e5).toISOString(), customer: 'CI' }) }); }
  if (rq.url === '/') { rs.writeHead(200); rs.end('ok'); return; }
  rs.writeHead(404); rs.end('{}');
}); });
await new Promise(r => mock.listen(8952, '127.0.0.1', r));
const env = { ...process.env, SHO_DATA_DIR: dataDir, SHO_PORT: String(port), HOME: dataDir + '/home', LOCALAPPDATA: dataDir + '/home/AppData/Local', SHO_FP_NO_HARDWARE: '1' };
const NODE_EXE = fs.existsSync(work + '/node.exe') ? (work + '/node.exe') : process.execPath;
const host = spawn(NODE_EXE, [work + '/host.mjs'], { cwd: work, env });
let log = ''; host.stdout.on('data', d => log += d); host.stderr.on('data', d => log += d);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let cookie = '';
function req(path, method = 'GET', body = null) {
  return new Promise(res => {
    const d = body ? JSON.stringify(body) : null;
    const q = http.request({ host: '127.0.0.1', port, path, method, timeout: 90000, headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip', ...(cookie ? { Cookie: cookie } : {}), ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) } }, r => {
      const chunks = []; const sc = r.headers['set-cookie']; if (sc) cookie = String(sc[0]).split(';')[0];
      r.on('data', c => chunks.push(c));
      r.on('end', () => {
        let buf = Buffer.concat(chunks); const wire = buf.length;
        if (String(r.headers['content-encoding'] || '').includes('gzip')) { try { buf = zlib.gunzipSync(buf); } catch (e) { } }
        res({ s: r.statusCode, b: buf.toString('utf8'), wire, plain: buf.length });
      });
    });
    q.on('timeout', () => { q.destroy(); res({ s: 0, b: 'timeout' }); }); q.on('error', e => res({ s: 0, b: String(e.message) }));
    if (d) q.end(d); else q.end();
  });
}
let st = null;
for (let i = 0; i < 90; i++) { const r = await req('/__gate/api/state'); if (r.s === 200) { st = r.b; break; } await sleep(500); }
if (!st) { console.log('FAIL boot\n' + log.slice(-1000)); host.kill(); process.exit(1); }
const act = await req('/__gate/api/activate', 'POST', { phone: '01090926213', code: 'GOOD-CI-1' });
console.log('activate:', act.s, act.b.slice(0, 90));
const s1 = await req('/api/setup', 'POST', { name: 'محل', phone: '01090926213', password: '123456', shopName: 'محل النور' });
console.log('setup:', s1.s, s1.b.slice(0, 90));
const lg = await req('/api/login', 'POST', { phone: '01090926213', password: '123456' });
console.log('login:', lg.s, lg.b.slice(0, 80));
for (const [label, body] of [['empty body', {}], ['no debtId', { amount: 100 }], ['bad debtId', { debtId: 'nope', amount: 100 }], ['no amount', { debtId: 'nope' }]]) {
  const t = await req('/api/payments', 'POST', body);
  console.log(label.padEnd(12) + '->', t.s, t.b.slice(0, 140));
}

// ---- seed N rows and measure the first-screen load ----
const N = Number(process.argv[2] || 1000);
const fs2 = fs;
const kill = () => { try { spawnSync('taskkill', ['/pid', String(host.pid), '/T', '/F']); } catch { } try { host.kill(); } catch { } };
kill();
await new Promise(r => setTimeout(r, 1500));
const dir = fs.readdirSync(dataDir + '/d1/miniflare-D1DatabaseObject').find(f => f.endsWith('.sqlite') && !f.startsWith('metadata'));
const dbPath = dataDir + '/d1/miniflare-D1DatabaseObject/' + dir;
const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(dbPath);
const nowMs = Date.now();
const t0 = Date.now();
db.exec('BEGIN');
const ip = db.prepare('INSERT INTO products (id, name, category, barcode, qty, cost, price, created_at) VALUES (?,?,?,?,?,?,?,?)');
// (Dec 12) أعداد قابلة للتحكم من البيئة عشان نقيس مقاس المحل الحقيقي (4,000 منتج / 20,000 عميل / 5,000 فاتورة)
const NP = Number(process.env.SEED_PRODUCTS || Math.min(N, 2000));
const NC = Number(process.env.SEED_CUSTOMERS || Math.min(N, 2000));
const NS = Number(process.env.SEED_SALES || N);
for (let i = 0; i < NP; i++) ip.run('p' + i, 'منتج رقم ' + i, 'عام', '6220000' + String(i).padStart(6, '0'), 50, 700 + i, 1000 + i, nowMs - i * 1000);
const ic = db.prepare("INSERT INTO parties (id, kind, name, created_at) VALUES (?,?,?,?)");
for (let i = 0; i < NC; i++) ic.run('c' + i, 'customer', 'عميل ' + i, nowMs - i * 1000);
const is = db.prepare('INSERT INTO sales (id, product_id, name, qty, price, cost, total, customer, method, created_by, ts, invoice_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
for (let i = 0; i < NS; i++) is.run('s' + i, 'p' + (i % NP), 'منتج رقم ' + (i % NP), 1, 5000, 3000, 5000, 'عميل ' + (i % NC), 'cash', null, nowMs - i * 1000, 'inv' + i);
db.exec('COMMIT');
// a real shop's sales all carry an invoice number; give the seed one so the app's
// legacy-number backfill does not run (that path is not what this ladder measures)
try { db.exec('ALTER TABLE sales ADD COLUMN inv_no INTEGER'); } catch (e) { }
try { db.exec('UPDATE sales SET inv_no = (SELECT COUNT(*) FROM sales) - rowid + 1 WHERE inv_no IS NULL'); } catch (e) { console.log('inv_no seed skipped: ' + e.message); }
{ const QS = ['SELECT * FROM products ORDER BY created_at','SELECT * FROM sales ORDER BY ts DESC','SELECT * FROM parties','SELECT * FROM stock_qty','SELECT * FROM expenses ORDER BY ts DESC','SELECT * FROM payments ORDER BY ts DESC','SELECT * FROM debts ORDER BY ts DESC','SELECT * FROM purchase_lines','SELECT * FROM return_log ORDER BY ts','SELECT id,name,category,barcode,qty,cost,price,low_at,created_at FROM products ORDER BY created_at','SELECT COUNT(*) c FROM sales'];
  for (const q of QS) { const t = Date.now(); let n = 0; try { n = db.prepare('SELECT COUNT(*) c FROM (' + q + ')').get().c; } catch (e) { console.log('QERR ' + q + ' ' + e.message); continue; } console.log('Q ' + (Date.now() - t) + 'ms rows=' + n + ' :: ' + q.slice(0, 70)); } }
db.close();
console.log('seeded ' + N + ' products/customers/sales in ' + (Date.now() - t0) + 'ms');

// restart the host on the same data dir and log in again
const env2 = { ...process.env, SHO_DATA_DIR: dataDir, SHO_PORT: String(port), HOME: dataDir + '/home', LOCALAPPDATA: dataDir + '/home/AppData/Local', SHO_FP_NO_HARDWARE: '1' };
const host2 = spawn(NODE_EXE, [work + '/host.mjs'], { cwd: work, env: env2 });
let log2 = ''; host2.stdout.on('data', d => log2 += d); host2.stderr.on('data', d => log2 += d);
cookie = '';
let up2 = false;
for (let i = 0; i < 120; i++) { const r = await req('/__gate/api/state'); if (r.s === 200) { up2 = true; break; } await sleep(500); }
if (!up2) { console.log('FAIL restart\n' + log2.slice(-800)); process.exit(1); }
await req('/api/login', 'POST', { phone: '01090926213', password: '123456' });
const t1 = Date.now();
const bs = await req('/api/bootstrap');
const ms = Date.now() - t1;
console.log('SHOLOG '+(log2.split('SHOTIMING').slice(1).map(x=>'SHOTIMING'+x.split('\n')[0]).join(' | ')));if (bs.s !== 200) console.log('SHOLOG ' + log2.slice(-600).replace(/\n/g,' | '));
console.log('bootstrap full: ' + ms + 'ms, wire ' + ((bs.wire||0) / 1048576).toFixed(2) + ' MB, plain ' + (Buffer.byteLength(bs.b) / 1048576).toFixed(2) + ' MB, HTTP ' + bs.s);
const bs2 = await req('/api/bootstrap'); const ms1b = Date.now() - t1 - ms;
console.log('bootstrap full (2nd, warm): HTTP ' + bs2.s + ', ' + ms1b + 'ms, wire ' + ((bs2.wire||0) / 1048576).toFixed(2) + ' MB, plain ' + (Buffer.byteLength(bs2.b) / 1048576).toFixed(2) + ' MB');
const t2 = Date.now();
const sh = await req('/api/bootstrap?shell=1');
const ms2 = Date.now() - t2;
console.log('2nd body: ' + bs2.b.slice(0, 300));
if (bs2.s !== 200) console.log('HOSTLOG: ' + log2.slice(-1200).replace(/\n/g, ' | '));
if (process.env.KEEP_HOST === '1') { console.log('HOSTUP ' + port); await new Promise(r => setTimeout(r, 900000)); }
if (bs.s === 200) {
  try {
    const j = JSON.parse(bs.b); const st = j.state || j;
    console.log('window: sales=' + ((st.sales||[]).length) + ' salesTotal=' + st.salesTotal + ' windowFrom=' + st.salesWindowFrom);
    let acc = (st.sales||[]).slice(); let guard = 0;
    let from = acc.length ? acc[acc.length-1].ts : st.salesWindowFrom;
    const t0 = Date.now();
    while (from && guard++ < 400) {
      const p = await req('/api/sales-page?beforeTs=' + encodeURIComponent(from) + '&limit=2000');
      if (p.s !== 200) { console.log('PAGE FAILED http ' + p.s + ' :: ' + String(p.b).slice(0,120)); break; }
      const pj = JSON.parse(p.b);
      if (!pj.sales || !pj.sales.length) break;
      acc = acc.concat(pj.sales); from = pj.sales[pj.sales.length-1].ts;
    }
    const sum = acc.reduce((a,x)=>a + Number(x.total||0), 0);
    console.log('pages: rows=' + acc.length + ' (total says ' + st.salesTotal + ') sum=' + sum.toFixed(2) + ' in ' + (Date.now()-t0) + 'ms');
  } catch (e) { console.log('page walk failed: ' + e.message); }
}
console.log('bootstrap shell: ' + ms2 + 'ms, wire ' + ((sh.wire||0) / 1048576).toFixed(3) + ' MB, HTTP ' + sh.s);
try { const j = JSON.parse(sh.b); console.log('shell keys: ' + Object.keys(j).join(',') + ' shop=' + ((j.settings || {}).shopName || '(none)')); } catch (e) { console.log('shell body: ' + sh.b.slice(0, 120)); }
try { spawnSync('taskkill', ['/pid', String(host2.pid), '/T', '/F']); } catch { }
host2.kill(); mock.close();
process.exit(0);
