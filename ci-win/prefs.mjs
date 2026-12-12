// merges the anti-browser-chrome preferences into an existing Chrome/Edge profile
import fs from 'node:fs';
import path from 'node:path';
const pref = process.argv[2], seed = process.argv[3];
function merge(a, b) {
  for (const k of Object.keys(b)) {
    const v = b[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      a[k] = merge(a[k] && typeof a[k] === 'object' && !Array.isArray(a[k]) ? a[k] : {}, v);
    } else a[k] = v;
  }
  return a;
}
try {
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(pref, 'utf8')); } catch { cur = {}; }
  const sd = JSON.parse(fs.readFileSync(seed, 'utf8'));
  merge(cur, sd);
  fs.mkdirSync(path.dirname(pref), { recursive: true });
  fs.writeFileSync(pref, JSON.stringify(cur));
  process.exit(0);
} catch { process.exit(0); }
