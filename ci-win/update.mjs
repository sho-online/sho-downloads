// Sho — update channel, client side.
// The app ships with the public keys of both signing slots (A signs today, B is
// the pre-provisioned standby), so a manifest signed by either one verifies and
// anything else is ignored. Nothing is ever installed from an unsigned manifest,
// and a "full" update (one that carries an exe) is only ever offered to the user,
// never downloaded or applied on its own.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const td = new TextDecoder();

function b64urlDec(s) {
  s = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(Buffer.from(s, 'base64'));
}

export async function importUpdateKeys(pubBySlot) {
  const out = {};
  for (const [slot, b64] of Object.entries(pubBySlot || {})) {
    try {
      out[slot] = await crypto.subtle.importKey('spki', b64urlDec(b64), { name: 'Ed25519' }, false, ['verify']);
    } catch { }
  }
  return out;
}

// envelope = { key_id, sig, manifest } where manifest is the exact string that was signed
export async function verifyManifest(envelope, keys) {
  try {
    const body = String((envelope && envelope.manifest) || '');
    const sig = b64urlDec(envelope && envelope.sig);
    const key = keys && keys[String((envelope && envelope.key_id) || '')];
    if (!body || !sig.length || !key) return null;
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, new TextEncoder().encode(body));
    if (!ok) return null;
    const m = JSON.parse(body);
    if (!m || !m.channel || !m.version || !m.url || !m.sha256 || !(m.size > 0)) return null;
    return m;
  } catch { return null; }
}

// "31.41" < "31.42"; anything non-numeric in a segment counts as 0
export function compareVersions(a, b) {
  const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

export function decideUpdate(currentVersion, manifest, channel) {
  if (!manifest) return { action: 'none', reason: 'no_manifest' };
  if (channel && manifest.channel !== channel) return { action: 'none', reason: 'wrong_channel' };
  if (manifest.kind !== 'app' && manifest.kind !== 'full') return { action: 'none', reason: 'unknown_kind' };
  if (compareVersions(manifest.version, currentVersion) <= 0) return { action: 'none', reason: 'up_to_date' };
  if (manifest.min_from && compareVersions(currentVersion, manifest.min_from) < 0) return { action: 'none', reason: 'needs_full' };
  // an update that carries an exe is offered, never installed by itself
  return { action: manifest.kind === 'full' ? 'offer_full' : 'app_update', manifest };
}

export async function fetchManifest(serverUrl, channel, keys, { timeoutMs = 8000 } = {}) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    const res = await fetch(String(serverUrl).replace(/\/$/, '') + '/updates/' + channel + '/manifest.json', { signal: ac.signal });
    clearTimeout(t);
    if (!res.ok) return null; // no manifest published yet is not an error
    const env = await res.json().catch(() => null);
    return await verifyManifest(env, keys);
  } catch { return null; } // offline: try again next launch
}

export async function downloadArtifact(url, dest, { sha256, size, timeoutMs = 180000 } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) return { ok: false, error: 'http_' + res.status };
    const buf = Buffer.from(await res.arrayBuffer());
    if (size && buf.length !== size) return { ok: false, error: 'size_mismatch' };
    const got = crypto.createHash('sha256').update(buf).digest('hex');
    if (sha256 && got !== String(sha256).toLowerCase()) return { ok: false, error: 'sha256_mismatch' };
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    return { ok: true, path: dest, size: buf.length, sha256: got };
  } catch (e) {
    return { ok: false, error: 'download_failed' };
  } finally { clearTimeout(t); }
}

// an update may add or replace program files, never touch the shop's data
function safeEntry(rel) {
  const p = String(rel).replace(/\\/g, '/');
  if (!p || p.startsWith('/') || p.split('/').includes('..')) return false;
  const top = p.split('/')[0].toLowerCase();
  if (top === 'data' || top === 'backups') return false;
  return true;
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full));
  }
  return out;
}

export function extractArchive(archive, stagingDir) {
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  const r = spawnSync('tar', ['-xzf', archive, '-C', stagingDir], { windowsHide: true, timeout: 180000, encoding: 'utf8' });
  if (r.status !== 0) return { ok: false, error: 'extract_failed', detail: String(r.stderr || '').slice(-400) };
  const files = walk(stagingDir);
  if (!files.length) return { ok: false, error: 'empty_archive' };
  for (const rel of files) if (!safeEntry(rel)) return { ok: false, error: 'bad_entry', file: rel };
  return { ok: true, files };
}

// swap in the staged files, keeping every replaced file so the swap can be undone
export function applyStaged(stagingDir, appDir, rollbackDir) {
  const files = walk(stagingDir);
  if (!files.length) return { ok: false, error: 'empty_archive' };
  for (const rel of files) if (!safeEntry(rel)) return { ok: false, error: 'bad_entry', file: rel };
  fs.rmSync(rollbackDir, { recursive: true, force: true });
  const done = [];
  try {
    for (const rel of files) {
      const src = path.join(stagingDir, rel);
      const dst = path.join(appDir, rel);
      if (fs.existsSync(dst)) {
        const bak = path.join(rollbackDir, rel);
        fs.mkdirSync(path.dirname(bak), { recursive: true });
        // the temp folder can be on another drive: fall back to copy + delete
        try { fs.renameSync(dst, bak); } catch { fs.copyFileSync(dst, bak); fs.rmSync(dst, { force: true }); }
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      done.push(rel);
    }
    return { ok: true, files: done.length, rollbackDir };
  } catch (e) {
    rollback(rollbackDir, appDir, done);
    return { ok: false, error: 'swap_failed', detail: String((e && e.message) || '').slice(-400) };
  }
}

export function rollback(rollbackDir, appDir, done) {
  for (const rel of done || []) {
    const bak = path.join(rollbackDir, rel);
    const dst = path.join(appDir, rel);
    try {
      if (fs.existsSync(bak)) {
        fs.rmSync(dst, { force: true });
        try { fs.renameSync(bak, dst); } catch { fs.copyFileSync(bak, dst); fs.rmSync(bak, { force: true }); }
      }
      else fs.rmSync(dst, { force: true }); // it was a new file
    } catch { }
  }
}

// undo a finished swap: put back every replaced file and remove the ones the
// update added. The list of new files is taken BEFORE restoring, because
// restoring moves each backup out of the rollback folder.
export function restoreAll(stagedFiles, rollbackDir, appDir) {
  const newFiles = stagedFiles.filter(rel => !fs.existsSync(path.join(rollbackDir, rel)));
  rollback(rollbackDir, appDir, stagedFiles);
  for (const rel of newFiles) {
    try { fs.rmSync(path.join(appDir, rel), { force: true }); } catch { }
  }
  return { restored: stagedFiles.length - newFiles.length, removed: newFiles.length };
}

// the new tree has to prove it loads before we keep it
export function selfCheck(nodeExe, appDir, timeoutMs = 30000) {
  const r = spawnSync(nodeExe, [path.join(appDir, 'host.mjs'), '--selfcheck'], {
    cwd: appDir, windowsHide: true, timeout: timeoutMs, encoding: 'utf8',
  });
  return { ok: r.status === 0, status: r.status, out: String(r.stdout || '').slice(-600), err: String(r.stderr || '').slice(-600) };
}

// whole app-update flow. preUpdateBackup MUST succeed or nothing is applied.
export async function runAppUpdate({ serverUrl, channel, keys, currentVersion, appDir, nodeExe, workDir, preUpdateBackup, onStep = () => { } }) {
  const manifest = await fetchManifest(serverUrl, channel, keys);
  const d = decideUpdate(currentVersion, manifest, channel);
  if (d.action !== 'app_update') return { ok: true, action: d.action, reason: d.reason };
  const m = d.manifest;
  onStep('download');
  const archive = path.join(workDir, 'update-' + m.version + '.tar.gz');
  const dl = await downloadArtifact(m.url, archive, { sha256: m.sha256, size: m.size });
  if (!dl.ok) return { ok: false, action: 'app_update', error: dl.error };
  onStep('backup');
  try {
    const b = await preUpdateBackup();
    if (!b || b.ok === false) return { ok: false, action: 'app_update', error: 'backup_failed' };
  } catch {
    return { ok: false, action: 'app_update', error: 'backup_failed' };
  }
  onStep('extract');
  const ex = extractArchive(archive, path.join(workDir, 'staging'));
  if (!ex.ok) return { ok: false, action: 'app_update', error: ex.error };
  onStep('apply');
  const rollbackDir = path.join(workDir, 'rollback-' + m.version);
  const ap = applyStaged(path.join(workDir, 'staging'), appDir, rollbackDir);
  if (!ap.ok) return { ok: false, action: 'app_update', error: ap.error };
  onStep('check');
  const hc = selfCheck(nodeExe, appDir);
  if (!hc.ok) {
    const undo = restoreAll(walk(path.join(workDir, 'staging')), rollbackDir, appDir);
    return { ok: false, action: 'app_update', error: 'health_failed', detail: hc.err || hc.out, undo };
  }
  return { ok: true, action: 'app_update', version: m.version, files: ap.files };
}
