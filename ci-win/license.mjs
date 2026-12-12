// Sho offline — license file verification + optional online renewal.
// Mirrors the server's format: base64url(iv+aesgcm(payload)) + "." + base64url(ecdsa-p256 sig).
// The build embeds ONLY the signature public key and the content key:
// extraction lets someone read a license, never forge one (private key stays on the server).

const td = new TextDecoder();

function b64urlDec(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(Buffer.from(s, 'base64'));
}

export async function makeVerifier({ signPublicKey, licenseContentKey }) {
  const pub = await crypto.subtle.importKey('spki', b64urlDec(signPublicKey),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  // v3 (offline) licenses are sign-only: no content key needed in customer builds
  const contentKey = licenseContentKey ? await crypto.subtle.importKey('raw', b64urlDec(licenseContentKey),
    'AES-GCM', false, ['decrypt']) : null;

  return async function verify(blob) {
    try {
      const parts = String(blob || '').trim().split('.');
      if (parts[0] === 'v3' && parts.length === 3) {
        const data = b64urlDec(parts[1]), sig = b64urlDec(parts[2]);
        const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, data);
        if (!ok) return null;
        return JSON.parse(td.decode(data));
      }
      if (parts.length !== 2 || !contentKey) return null;
      const packed = b64urlDec(parts[0]), sig = b64urlDec(parts[1]);
      const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, packed);
      if (!ok) return null;
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: packed.slice(0, 12) }, contentKey, packed.slice(12));
      return JSON.parse(td.decode(pt));
    } catch { return null; }
  };
}

// Local state from the license payload alone.
// active -> grace (works, warn) -> needs_checkin (locked until online renewal) ; expired = hard lock.
export function licenseState(payload, deviceHash, forced, appVersion) {
  if (!payload) return { state: 'no_license' };
  if (payload.device && payload.device !== deviceHash) return { state: 'wrong_device', payload };
  // every refusal the server can send on a checkin locks the app at once
  // (Eslam, Dec 7): suspended, revoked device, a licence deleted on the server,
  // or a device the server no longer knows
  if (forced === 'suspended' || forced === 'device_revoked' || forced === 'unknown_device' || forced === 'bad_license' || forced === 'unknown_serial' || forced === 'not_found') return { state: 'suspended', payload };
  if (forced === 'expired') return { state: 'expired', payload };
  // version lock (Eslam, Dec 4): a license issued for another app version never unlocks this build
  if (payload.appv && appVersion && payload.appv !== appVersion) return { state: 'version_mismatch', payload };
  if (forced === 'version_mismatch') return { state: 'version_mismatch', payload };
  const now = Date.now();
  if (payload.expires && now > new Date(payload.expires).getTime()) return { state: 'expired', payload };
  // One window, decided by Eslam (Dec 11): the licence works for 7 days from the last
  // successful check-in and then locks. There is no extra grace on top of it; the
  // renew warning simply lives inside the last two days of the window.
  const dueMs = payload.due ? new Date(payload.due).getTime() : 0;
  const graceMs = payload.grace ? new Date(payload.grace).getTime() : 0;
  if (graceMs && now > graceMs) return { state: 'needs_checkin', payload };
  if (dueMs && now > dueMs) return { state: 'needs_checkin', payload };
  if (dueMs && now > dueMs - 2 * 864e5) return { state: 'grace', payload };
  return { state: 'active', payload };
}

// First activation (and any re-activation after a new Windows): the SERVER must
// confirm the license is genuine and bind this device before anything unlocks.
// Two routes (Eslam, Dec 4): pass blob (license file) OR serial (typed by the customer).
// appv = this build's version; the server refuses serials locked to another version.
// Returns { ok:true, blob } with the device-bound file, { ok:false, status } on a
// server refusal, and { ok:false, status:'no_internet' } when unreachable.
export async function tryActivate(serverUrl, { blob, serial, device, appv }, timeoutMs = 12000) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    const res = await fetch(serverUrl.replace(/\/$/, '') + '/api/offline-activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blob, serial, device, appv }),
      signal: ac.signal,
    });
    clearTimeout(t);
    const data = await res.json().catch(() => ({}));
    if (data.status === 'active' && data.blob) return { ok: true, blob: data.blob, expires: data.expires || null };
    return { ok: false, status: data.status || 'server_error' };
  } catch { return { ok: false, status: 'no_internet' }; }
}

// Ask the license server for a fresh license file. Returns { renewed, forced } or null offline.
export async function tryCheckin(serverUrl, blob, deviceHash, appv, timeoutMs = 8000) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    const res = await fetch(serverUrl.replace(/\/$/, '') + '/api/checkin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blob, device: deviceHash, appv }),
      signal: ac.signal,
    });
    clearTimeout(t);
    const data = await res.json().catch(() => ({}));
    if (data.status === 'active' && data.blob) return { renewed: true, blob: data.blob, forced: null };
    if (['suspended', 'expired', 'device_revoked', 'unknown_device', 'bad_license', 'version_mismatch', 'unknown_serial', 'not_found'].includes(data.status)) {
      // the reason Eslam types in the panel travels with the refusal, so the lock
      // screen can tell the shop exactly why (Dec 11)
      return { renewed: false, forced: data.status, reason: typeof data.reason === 'string' ? data.reason : null };
    }
    return null;
  } catch { return null; } // no internet: local dates decide
}

// ---- new flow (Dec 7): activation by one-time code bound to the device id ----
// The customer sends the device id, the panel issues a single-use code, and this
// call turns {phone, code} into a device-bound signed licence file (blob).
// TOTP is only needed when the licence already has a device (a new machine).
export async function tryActivateCode(serverUrl, { phone, code, totp, deviceId, fpHash, licv, pub, device, appv }, timeoutMs = 15000) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    const res = await fetch(serverUrl.replace(/\/$/, '') + '/api/license/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, code, totp: totp || '', deviceId, fpHash, licv, pub, device, appv }),
      signal: ac.signal,
    });
    clearTimeout(t);
    const data = await res.json().catch(() => ({}));
    if (data.ok && data.blob) return { ok: true, blob: data.blob, lid: data.lid, expires: data.expires || null };
    return { ok: false, error: data.error || 'حصلت مشكلة، حاول تاني.', need: data.need || null };
  } catch {
    return { ok: false, error: 'لازم إنترنت عشان التفعيل. اتأكد من الاتصال وحاول تاني.', need: 'no_internet' };
  }
}
