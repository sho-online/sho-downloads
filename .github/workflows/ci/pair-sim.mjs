// Protocol-faithful stand-in for the Sho Windows host's pairing endpoints.
// Shapes copied from the real host (host.mjs) responses captured 2026-12-11:
//   GET  /api/pair/info            -> {ok,shop,ver,host,port}
//   POST /api/pair {code,deviceName}-> {ok,deviceId,status:"pending"}
//   GET  /api/pair/status?deviceId -> {ok,status} then {ok,status:"approved",token}
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';

const PORT = Number(process.env.SIM_PORT || 8787);
const CODE = String(process.env.SIM_CODE || '123456');
const LOG = process.env.SIM_LOG || 'sim.log';
const devices = new Map();
const log = (m) => { const line = `${new Date().toISOString()} ${m}`; fs.appendFileSync(LOG, line + '\n'); console.log(line); };

const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let raw = '';
  req.on('data', c => raw += c);
  req.on('end', () => {
    log(`${req.method} ${u.pathname}${u.search} from=${req.socket.remoteAddress} body=${raw.slice(0, 200)}`);
    if (u.pathname === '/api/pair/info') {
      return send(res, 200, { ok: true, shop: 'windows-offline', ver: '1.0.0', host: '10.0.2.2', port: PORT });
    }
    if (u.pathname === '/api/pair' && req.method === 'POST') {
      let b = {}; try { b = JSON.parse(raw || '{}'); } catch { }
      if (String(b.code || '') !== CODE) { log(`REJECT wrong code ${b.code}`); return send(res, 403, { ok: false, error: 'الكود غلط.' }); }
      const id = crypto.randomBytes(12).toString('hex');
      devices.set(id, { name: String(b.deviceName || 'phone'), approvedAt: Date.now() + 1500, token: 'simtoken-' + id.slice(0, 8) });
      log(`PAIRED deviceId=${id} name=${b.deviceName}`);
      return send(res, 200, { ok: true, deviceId: id, status: 'pending' });
    }
    if (u.pathname === '/api/pair/status' && req.method === 'GET') {
      const d = devices.get(u.searchParams.get('deviceId') || '');
      if (!d) return send(res, 404, { ok: false, status: 'unknown' });
      if (Date.now() < d.approvedAt) return send(res, 200, { ok: true, status: 'pending' });
      log('APPROVED handed out to the phone');
      return send(res, 200, { ok: true, status: 'approved', token: d.token });
    }
    send(res, 404, { error: 'not found' });
  });
}).listen(PORT, '0.0.0.0', () => log(`pair simulator listening on 0.0.0.0:${PORT} code=${CODE}`));
