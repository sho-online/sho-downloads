// FORCED TRANSITION (Dec 8, 2026): the v31.7 shell ships the licence gate, but the previous
// build's sw.js was byte-identical, so browsers never ran a service-worker update and kept
// serving the old shell from cache - which read every 402 from /api/* as a connection failure.
// This build changes the script on purpose: it precaches the new shell into the same cache,
// takes over at once (skipWaiting + claim), drops every other cache, and reloads open windows
// onto the new shell, so a stale device lands on the activation screen by itself.
// Pinning stays for future builds (only «تحديث الآن» moves it).
const BUILD = 'v31.24-sw1'; // label used for the one-shot takeover marker and the reload query
const FORCE_ONCE = false; // this build forces the new shell on devices stuck on an old cache; set false in the next build
// Version pinning (restored Dec 1): a new build NEVER installs itself. CACHE, STATIC and
// ASSETS are filled in by build.mjs. Each worker precaches its own version, but the page keeps
// being served from the PINNED version (named in the 'bel-pin' cache) until the owner opens
// التحديثات and taps «تحديث الآن», which clears every cache, unregisters and reloads.
// Neither a refresh nor closing and reopening the app moves the pin.
const CACHE = 'bel-v31.41-d2f4943300';
// big files that rarely change (face models, scanner) live in a shared cache named by their content, so an update does not re-download them
const STATIC = 'bel-static-8a49a77b50';
// Security-alert push: shown only when the owner enabled notifications from the security
// tab. Clicking opens the app. No data is fetched here; the app loads live state on open.
self.addEventListener('push', (e) => {
    let d = { title: 'B E L', body: 'تنبيه أمني جديد — افتح التطبيق.' };
    try { if (e.data) d = e.data.json(); } catch { }
    e.waitUntil(self.registration.showNotification(d.title || 'B E L', {
        body: d.body || '', dir: 'rtl', lang: 'ar', tag: 'bel-security',
    }));
});
self.addEventListener('notificationclick', (e) => {
    e.notification.close();
    e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
        for (const c of list) if ('focus' in c) return c.focus();
        return clients.openWindow('./#/employees');
    }));
});
const ASSETS = ["./","./index.html","./audio/dua-rizq.mp3","./audio/salat.mp3","./audio/welcome.mp3","./brand/icon-192.png","./brand/icon-512.png","./brand/icon-64.png","./brand/sho-dark.png","./brand/sho-light.png","./shoshu/dominoes.js","./shoshu/shoshu.js","./shoshu/snakes.js"];
const PIN = 'bel-pin';
async function getPin() { try { const c = await caches.open(PIN); const r = await c.match('/pin'); return r ? await r.text() : ''; } catch { return ''; } }
async function setPin(v) { const c = await caches.open(PIN); await c.put('/pin', new Response(v)); }
// A navigation can never be answered with a redirected response (Safari/Chrome refuse: "Response served by service worker has redirections").
// The host answers /index.html with a redirect to /, so any response that followed a redirect is copied into a plain one before it is stored or served.
async function clean(res) { if (!res || !res.redirected) return res; return new Response(await res.blob(), { status: 200, statusText: 'OK', headers: res.headers }); }
async function precache() { const c = await caches.open(CACHE); await Promise.all(ASSETS.map((u) => fetch(new Request(u, { cache: 'reload' })).then(async (r) => { if (r.ok) await c.put(u, await clean(r)); }).catch(() => { }))); }
self.addEventListener('install', (e) => {
    e.waitUntil((async () => {
        await precache();
        if (FORCE_ONCE) { await setPin(CACHE); await self.skipWaiting(); return; }
        if (!(await getPin())) await setPin(CACHE);
    })());
});
// One-shot takeover: recorded in the pin cache BEFORE any window is moved, so a device is
// redirected to the new shell exactly once even if this worker activates again.
async function takeoverDone() { try { const c = await caches.open(PIN); const r = await c.match('/takeover'); return r ? await r.text() : ''; } catch (e) { return ''; } }
async function markTakeover() { try { const c = await caches.open(PIN); await c.put('/takeover', new Response(BUILD)); } catch (e) { } }
self.addEventListener('activate', (e) => {
    if (!FORCE_ONCE) {
        // normal build: keep the pinned version; only «تحديث الآن» moves it
        e.waitUntil((async () => { const pin = await getPin(); const keep = [CACHE, STATIC, PIN, pin]; for (const k of await caches.keys()) if (!keep.includes(k)) await caches.delete(k); })());
        return;
    }
    e.waitUntil((async () => {
        for (const k of await caches.keys()) if (k !== CACHE && k !== STATIC) await caches.delete(k);
        await setPin(CACHE);
        await self.clients.claim();
        if ((await takeoverDone()) === BUILD) return; // already moved this device; never again
        await markTakeover();
        const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const c of list) {
            try {
                const u = new URL(c.url);
                if (u.origin !== self.location.origin) continue;
                if (u.search) continue; // already on a cache-busted URL
                u.search = 'v=' + BUILD;
                c.navigate(u.toString());
            } catch (err) { }
        }
    })());
});
async function pinnedMatch(req, opts) {
    const pin = await getPin();
    if (pin) { const c = await caches.open(pin); const hit = await c.match(req, opts); if (hit) return hit; }
    return null;
}
self.addEventListener('fetch', (e) => {
    if (e.request.method !== 'GET') return;
    const url = new URL(e.request.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname.startsWith('/api/') || url.pathname === '/version.json' || url.pathname === '/sw.js') return; // data is always live from the server
    if (url.search) return; // cache-busted URLs (the update button's download, the post-update reload) always hit the network, never the pinned shell
    if (url.pathname.startsWith('/face/') || url.pathname.startsWith('/scan/')) {
        e.respondWith(caches.open(STATIC).then((c) => c.match(e.request).then((hit) => hit || fetch(e.request).then((res) => { if (res.ok) c.put(e.request, res.clone()); return res; }))));
        return;
    }
    if (e.request.mode === 'navigate') {
        e.respondWith((async () => {
            const hit = await pinnedMatch('./index.html');
            if (hit) return clean(hit);
            // no pinned copy (first run after the update button cleared everything): take the live shell and pin this version
            const res = await fetch(e.request);
            e.waitUntil((async () => { await precache(); await setPin(CACHE); })());
            return res;
        })());
        return;
    }
    e.respondWith((async () => { const hit = await pinnedMatch(e.request, { ignoreSearch: true }); if (hit) return clean(hit); return fetch(e.request).catch(async () => clean(await pinnedMatch('./index.html'))); })());
});
