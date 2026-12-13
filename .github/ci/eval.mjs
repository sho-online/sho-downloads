const EXPR = process.env.EXPR || '1';
const TIMEOUT = Number(process.env.CDP_TIMEOUT || 20000);
function done(v) { try { console.log(typeof v === 'string' ? v : JSON.stringify(v)); } catch { console.log('UNSERIALIZABLE'); } process.exit(0); }
const t = setTimeout(() => done('TIMEOUT'), TIMEOUT);
let list;
try { list = await (await fetch('http://127.0.0.1:9222/json')).json(); } catch { done('NO_PAGE'); }
const page = (list || []).find(x => x.type === 'page' && x.webSocketDebuggerUrl);
if (!page) done('NO_PAGE');
const ws = new WebSocket(page.webSocketDebuggerUrl);
ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: EXPR, awaitPromise: true, returnByValue: true } }));
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id !== 1) return;
  clearTimeout(t);
  const r = m.result && m.result.result;
  if (r && 'value' in r) done(r.value);
  else done(m.result && m.result.exceptionDetails ? 'EXC ' + JSON.stringify(m.result.exceptionDetails.text) : 'NOVAL');
};
ws.onerror = () => done('NO_PAGE');
