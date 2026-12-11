// CI-only mock licence server for the Sho test rig.
// This key pair is a throwaway generated for the test rig only: it is NOT the product
// signing key, it signs nothing that ships, and it only ever runs inside a CI runner.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const priv = crypto.createPrivateKey({ key: fs.readFileSync(path.join(here, 'ci-test-key.der')), format: 'der', type: 'pkcs8' });
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sign = (o) => { const d = Buffer.from(JSON.stringify(o), 'utf8'); return 'v3.' + b64u(d) + '.' + b64u(crypto.sign('sha256', d, { key: priv, dsaEncoding: 'ieee-p1363' })); };

http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => b += c);
  req.on('end', () => {
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    console.log(new Date().toISOString(), req.method, req.url);
    if (req.url === '/api/license/activate') {
      let j = {}; try { j = JSON.parse(b || '{}'); } catch { }
      if (String(j.code || '').toUpperCase().startsWith('GOOD')) {
        return send({ ok: true, blob: sign({ v: 3, device: j.fpHash, issued: new Date().toISOString(), expires: new Date(Date.now() + 365 * 864e5).toISOString(), customer: 'CI test rig', lifetime: false }) });
      }
      return send({ ok: false, need: 'bad_code', error: 'bad' });
    }
    if (req.url === '/api/license/checkin') return send({ ok: true, renewed: false });
    if (req.url === '/updates/offline/manifest.json') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"not found"}'); }
    send({ ok: true });
  });
}).listen(8911, '127.0.0.1', () => console.log('mock licence on 127.0.0.1:8911'));
