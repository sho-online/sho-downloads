// RFC 8291 (aes128gcm) push payload encryption, pure WebCrypto, no dependencies.
// Verified against the RFC 8291 Appendix A test vector (tests in push-vector.test.mjs).
export const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const b64urlToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)).buffer;
export const concatBuf = (...bufs) => { const out = new Uint8Array(bufs.reduce((n, b) => n + b.byteLength, 0)); let o = 0; for (const b of bufs) { out.set(new Uint8Array(b), o); o += b.byteLength; } return out.buffer; };
export const hmac = async (keyBuf, dataBuf) => {
    const k = await crypto.subtle.importKey('raw', keyBuf, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return crypto.subtle.sign('HMAC', k, dataBuf);
};
// Derive CEK/nonce/header material for one subscription. fixed {salt, asKeys} only for deterministic tests.
export async function derivePushKeys(uaPubB64, authB64, fixed = {}) {
    const enc = new TextEncoder();
    const uaPub = b64urlToBuf(uaPubB64);
    const auth = b64urlToBuf(authB64);
    const asKeys = fixed.asKeys || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const asPubRaw = await crypto.subtle.exportKey('raw', asKeys.publicKey);
    const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256);
    const prkKey = await hmac(auth, shared);
    const ikm = await hmac(prkKey, concatBuf(enc.encode('WebPush: info\0'), uaPub, asPubRaw, new Uint8Array([1]).buffer));
    const salt = fixed.salt || crypto.getRandomValues(new Uint8Array(16)).buffer;
    const prk = await hmac(salt, ikm);
    const cek = (await hmac(prk, concatBuf(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1]).buffer))).slice(0, 16);
    const nonce = (await hmac(prk, concatBuf(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1]).buffer))).slice(0, 12);
    const header = concatBuf(salt, new Uint8Array([0, 0, 16, 0]).buffer, new Uint8Array([65]).buffer, asPubRaw);
    return { cek, nonce, header };
}
// Encrypt one push payload for one subscription (single aes128gcm record).
export async function encryptPushPayload(uaPubB64, authB64, payloadObj, fixed = {}) {
    const { cek, nonce, header } = await derivePushKeys(uaPubB64, authB64, fixed);
    const enc = new TextEncoder();
    const plain = concatBuf(enc.encode(JSON.stringify(payloadObj)), new Uint8Array([2]).buffer); // 0x02 = last-record delimiter
    const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plain);
    return concatBuf(header, cipher);
}
