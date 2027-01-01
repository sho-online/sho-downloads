// Sho 31.48 trial driver: drives the app that the host is serving on 127.0.0.1:PORT.
// Phase A: first-run setup -> login -> create a product -> record a sale (invoice) -> screenshot.
// Phase B (after the host is restarted): reload, prove the invoice is still there, screenshot.
// Uses CDP over the global WebSocket in Node 22. No npm packages.
import fs from 'node:fs';
import process from 'node:process';

const PORT = process.env.SHO_PORT || '8787';
const DBG = process.env.SHO_DBG || '9222';
const OUT = process.env.SHO_SHOTS || '.';
const PHASE = process.argv[2] || 'A';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets() {
  const r = await fetch(`http://127.0.0.1:${DBG}/json/list`);
  return r.json();
}

async function connect() {
  for (let i = 0; i < 40; i++) {
    try {
      const ts = await targets();
      const page = ts.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch (e) { }
    await sleep(500);
  }
  throw new Error('no CDP page target');
}

function cdp(ws) {
  let id = 0;
  const waiting = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  });
  return (method, params = {}) => new Promise((res, rej) => {
    const myId = ++id;
    waiting.set(myId, (m) => m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m.result));
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
}

async function main() {
  const url = await connect();
  const ws = new WebSocket(url);
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  const send = cdp(ws);
  await send('Page.enable');
  await send('Runtime.enable');

  const shot = async (name) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(`${OUT}/${name}.png`, Buffer.from(data, 'base64'));
    console.log('SHOT ' + name);
  };
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('JS: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };
  const clickByText = async (txt) => {
    const rect = await evalJs(`(() => {
      const t = ${JSON.stringify(txt)};
      const els = [...document.querySelectorAll('body *')].filter((e) => e.children.length === 0 && e.textContent.trim() === t);
      if (!els.length) return null;
      const r = els[0].getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    if (!rect) return { clicked: false, reason: 'text not found: ' + txt };
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
      await sleep(120);
    }
    await sleep(2500);
    const head = await evalJs(`document.body.innerText.replace(/\\s+/g, ' ').slice(0, 400)`);
    return { clicked: true, at: rect, head };
  };

  const goto = async (u) => { await send('Page.navigate', { url: u }); await sleep(4000); };

  const base = `http://127.0.0.1:${PORT}`;
  await goto(base + '/');
  await sleep(2000);

  if (PHASE === 'A') {
    await shot('01-activation-or-first-run');
    const r = await evalJs(`(async () => {
      const post = async (p, b) => {
        const r = await fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b), credentials: 'same-origin' });
        let j = null; try { j = await r.json(); } catch (e) { j = { parse: 'fail' }; }
        return { status: r.status, body: j };
      };
      const out = {};
      out.setup = await post('/api/setup', { name: 'مالك الاختبار', phone: '01000000001', password: 'ShoTest123', shopName: 'محل الاختبار', shopPhone: '01000000001', shopAddress: 'المنصورة' });
      out.login = await post('/api/login', { phone: '01000000001', password: 'ShoTest123' });
      out.prod = await post('/api/products', { name: 'صنف الاختبار', cost: '50', price: '70', qty: '10' });
      let pid = out.prod.body && (out.prod.body.id || out.prod.body.productId);
      if (!pid) {
        const lr = await fetch('/api/products-page?q=&limit=5', { credentials: 'same-origin' });
        const lj = await lr.json().catch(() => ({}));
        const list = lj.products || lj.rows || lj.items || [];
        if (list.length) pid = list[0].id;
      }
      out.pid = pid;
      if (pid) out.sale = await post('/api/sales', { method: 'cash', customer: 'زبون نقدي', ref: 'ci-trial-' + Date.now(), lines: [{ productId: String(pid), qty: 1 }] });
      return out;
    })()`);
    console.log('RESULT_A ' + JSON.stringify(r));
    await goto(base + '/');
    await sleep(2500);
    await shot('02-app-after-sale');
    // open the real sales list by clicking the sidebar item, then screenshot it
    const cA = await clickByText('المبيعات');
    console.log('CLICK_A ' + JSON.stringify(cA));
    await shot('03-sales-list');
    ws.close();
    return;
  }

  // Phase B (after a restart) and Phase C (after an in-app update): the data must still be there.
  const tag = PHASE === 'C' ? 'update' : 'restart';
  const check = await evalJs(`(async () => {
    const lr = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '01000000001', password: 'ShoTest123' }), credentials: 'same-origin' });
    const lj = await lr.json().catch(() => ({}));
    const before = Date.now() + 86400000;
    const sp = await fetch('/api/sales-page?beforeTs=' + before + '&limit=50', { credentials: 'same-origin' });
    const sj = await sp.json().catch(() => ({}));
    const rows = sj.sales || sj.rows || [];
    const bs = await fetch('/api/bootstrap', { credentials: 'same-origin' });
    const bj = await bs.json().catch(() => ({}));
    return { loginStatus: lr.status, login: lj.ok, salesCount: rows.length, firstSale: rows[0] ? { id: rows[0].id, inv: rows[0].inv_no, total: rows[0].total, ts: rows[0].ts } : null, bootstrapKeys: Object.keys(bj).slice(0, 12) };
  })()`);
  console.log('RESULT_B ' + JSON.stringify(check));
  await goto(base + '/');
  await sleep(3000);
  await shot(PHASE === 'C' ? '06-after-update' : '04-after-restart');
  const cB = await clickByText('المبيعات');
  console.log('CLICK_' + PHASE + ' ' + JSON.stringify(cB));
  await shot(PHASE === 'C' ? '07-sales-after-update' : '05-sales-list-after-restart');
  ws.close();
}

main().then(() => process.exit(0)).catch((e) => { console.error('DRIVER FAIL ' + (e && e.stack || e)); process.exit(1); });
