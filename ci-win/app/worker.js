import RELEASE from './release.gen.js';
// Sho — Cloudflare Worker API (module syntax). Bindings: env.DB (D1), env.ASSETS (static UI).
// Money: integer piastres. All multi-statement mutations run as one D1 batch transaction.
// D1 batch semantics (developers.cloudflare.com/d1/work-api): batched statements are a SQL
// transaction; a failed statement rolls back the whole sequence.

import { b64url, encryptPushPayload } from './push-crypto.js';
import * as Model from './model.js';
import './shoshu/dominoes.js';
import './shoshu/snakes.js';

const COOKIE = 'bel_session';
const SESSION_TTL = 30 * 86400000; // 30 days
const PBKDF2_ITER = 100000;

// ---------- crypto helpers (WebCrypto) ----------
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function pbkdf2(password, saltHex) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: hexToBuf(saltHex), iterations: PBKDF2_ITER, hash: 'SHA-256' }, key, 256);
    return hex(bits);
}
const hexToBuf = (h) => Uint8Array.from(h.match(/../g).map(b => parseInt(b, 16)));
async function sha256(text) {
    return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}
const newId = () => crypto.randomUUID().replace(/-/g, '');
const randomSalt = () => hex(crypto.getRandomValues(new Uint8Array(16)).buffer);

// ---------- small helpers ----------
const json = (body, status = 200, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
let __testNow = 0;   // set only when the TEST_CLOCK binding exists (tests); never in production
const now = () => __testNow || Date.now();

// Arabic-Indic / Persian digits and Arabic separators become plain ASCII before any numeric check.
function normDigits(v) {
    if (typeof v !== 'string' && typeof v !== 'number') return '';
    return String(v).replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660)).replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x6F0)).replace(/٫/g, '.').replace(/[٬\s]/g, '');
}
// Whole-unit quantity: strict. Returns an integer >= 0, 0 for empty when allowed, or null when it is not a clean whole number.
function parseQty(v, emptyIsZero = false) {
    if (v == null || v === '') return emptyIsZero ? 0 : null;
    if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
    const t = normDigits(v);
    return /^\d{1,9}$/.test(t) ? parseInt(t, 10) : null;
}
// الوحدات: «متر» و«كيلو» بيقبلوا كسور لحد 3 خانات عشرية، و«قطعة» أعداد صحيحة بس (زي parseQty).
const PROD_UNITS = ['قطعة', 'متر', 'كيلو'];
const DEC_UNITS = ['متر', 'كيلو'];
const prodUnit = (u) => PROD_UNITS.includes(String(u == null ? '' : u).trim()) ? String(u).trim() : 'قطعة';
const q3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
// كمية مبدئية مرنة: عدد صحيح أو كسر لحد 3 خانات. التحقق النهائي حسب وحدة المنتج بعد ما نجيبه.
function parseQtyLoose(v) {
    if (v == null || v === '') return null;
    const t = typeof v === 'number' ? String(v) : normDigits(v);
    if (!/^\d{1,6}(\.\d{1,3})?$/.test(t)) return null;
    const n = Number(t);
    return n > 0 && n <= 100000 ? q3(n) : null;
}
function parseQtyFor(unit, v, emptyIsZero = false) {
    if (!DEC_UNITS.includes(prodUnit(unit))) return parseQty(v, emptyIsZero);
    if (v == null || v === '') return emptyIsZero ? 0 : null;
    const t = typeof v === 'number' ? String(v) : normDigits(v);
    if (!/^\d{1,6}(\.\d{1,3})?$/.test(t)) return null;
    const n = Number(t);
    if (!(n >= 0) || n > 100000) return null;
    return q3(n);
}
// Money input: max 2 fraction digits, never rounded. Returns piastres or null.
const MAX_PI = 1e15; // largest single total (10 trillion EGP in piastres), well under 2^53
function toPiastres(value) {
    if (value == null || value === '') return null;
    const s = normDigits(value).replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    if ((s.indexOf('.') === -1 ? s.length : s.indexOf('.')) > 12) return null; // cap: under 1 trillion EGP, keeps every total an exact integer
    const dot = s.indexOf('.');
    const whole = dot === -1 ? s : s.slice(0, dot);
    const frac = dot === -1 ? '' : (s.slice(dot + 1) + '00').slice(0, 2);
    return parseInt(whole, 10) * 100 + (frac ? parseInt(frac, 10) : 0);
}

// ---------- auth ----------

// ---- Per-account device ledger. Written ONLY after the account's own password was correct, so a stranger typing a phone number cannot create an entry. One row per (account, browser).
// status: owner (owner exemption, any browser) | approved | pending (refused, waiting for the owner) | rejected (owner said no) | replaced (old device of an employee, ended by the owner).
let dlReady = false;
async function ensureDevLogin(env) {
    if (!dlReady) { await env.DB.prepare('CREATE TABLE IF NOT EXISTS dev_login (user_id TEXT NOT NULL, device_id TEXT NOT NULL, status TEXT NOT NULL, first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, device_id))').run(); dlReady = true; }
}
async function noteDevLogin(env, userId, devId, status) {
    await ensureDevLogin(env);
    const t = now();
    await env.DB.prepare("INSERT INTO dev_login (user_id, device_id, status, first_ts, last_ts, n) VALUES (?,?,?,?,?,1) ON CONFLICT(user_id, device_id) DO UPDATE SET last_ts = excluded.last_ts, n = n + 1, status = CASE WHEN excluded.status = 'pending' AND dev_login.status = 'rejected' THEN 'rejected' ELSE excluded.status END").bind(userId, devId, status, t, t).run();
}
async function setDevStatus(env, userId, devId, status) {
    await ensureDevLogin(env);
    await env.DB.prepare('UPDATE dev_login SET status = ? WHERE user_id = ? AND device_id = ?').bind(status, userId, devId).run();
}
async function currentUser(req, env) {
    const m = (req.headers.get('cookie') || '').match(new RegExp(`${COOKIE}=([A-Za-z0-9_-]+)`));
    if (!m) return null;
    const sid = await sha256(m[1]);
    const row = await env.DB.prepare(
        'SELECT u.id, u.phone, u.role, u.display_name, u.pass_hash, u.salt, s.id AS sid, s.device_id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?'
    ).bind(sid, now()).first();
    return row || null;
}
function requireRole(user, roles) {
    if (!user) return 'سجل الدخول الأول.';
    if (!roles.includes(user.role)) return 'مش من صلاحياتك تعمل كده.';
    return null;
}
// The LAN runs over plain http (http://192.168.x.x:8787): a Secure cookie is never stored there,
// so the device identity and the session were lost on every request from a phone on the shop
// network. Secure is now set only when the request itself arrived over https.
const secureOf = (req) => {
    try { const p = (req.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase(); if (p) return p === 'https'; } catch (e) { }
    try { return new URL(req.url).protocol === 'https:'; } catch (e) { return false; }
};
const sessionCookie = (token, maxAge, secure = true) =>
    `${COOKIE}=${token}; Path=/; HttpOnly${secure ? '; Secure' : ''}; SameSite=Lax; Max-Age=${maxAge}`;

// ---------- role gates (server-side, per endpoint) ----------
const CASHIER_OK = ['owner', 'manager', 'cashier'];           // sell / pay / services; 'custom' is read-only until granular permissions are built
// DEFERRED (user 23:45: cashier will become sale-only LATER; do not change cashier permissions now). When true, non-manager roles receive no cost figure and no purchases in
// the bootstrap state and the cost-driven reports are hidden. Kept off so cashier permissions are exactly as before; flipping it is a one-line change.
const COST_STRIP_FOR_STAFF = false;
const MANAGER_UP = ['owner', 'manager'];                        // purchases edit, settings, expenses delete

// ---------- route handlers ----------
async function handleSetup(req, env) {
    // First run only: an activated device that has no owner account yet creates it here.
    // Once an owner exists, the account is managed from the licence panel and never from the app.
    const cRow = await env.DB.prepare('SELECT COUNT(*) c FROM users').first();
    const count = Number((cRow && (cRow.c != null ? cRow.c : cRow)) || 0);
    if (count > 0) return json({ ok: false, error: 'حساب صاحب المحل موجود بالفعل. سجّل دخولك من شاشة الدخول.' }, 403);
    const { name, phone, password, shopName, shopPhone, shopAddress } = await req.json().catch(() => ({}));
    if (!name || !phone || !password || String(password).length < 6)
        return json({ ok: false, error: 'اكتب الاسم ورقم الهاتف وكلمة مرور 6 أحرف أو أكتر.' }, 400);
    // (Dec 11) the shop's own identity is asked for here, once: without it the invoice header printed «فاتورة»
    // with no shop name, no phone and no address, which is the first thing the customer sees.
    const shop = String(shopName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!shop) return json({ ok: false, error: 'اكتب اسم المحل، هو اللي بيتطبع على الفاتورة.' }, 400);
    const salt = randomSalt();
    await env.DB.prepare('INSERT INTO users (id, phone, pass_hash, salt, role, display_name, created_at) VALUES (?,?,?,?,?,?,?)')
        .bind(newId(), String(phone).trim(), await pbkdf2(password, salt), salt, 'owner', String(name).trim(), now()).run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
    const setS = (k, v) => env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, v);
    await env.DB.batch([setS('shop_name', shop), setS('shop_phone', String(shopPhone || '').replace(/\s+/g, ' ').trim().slice(0, 40)), setS('shop_address', String(shopAddress || '').replace(/\s+/g, ' ').trim().slice(0, 120))]);
    return json({ ok: true });
}

// Brute-force guard: failed sign-ins are counted per phone number and per client IP in a
// 15-minute window. Too many failures answer 429 before any password hashing happens.
let loginTblReady = false;
async function ensureLoginTbl(env) {
    if (loginTblReady) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS login_attempts (k TEXT NOT NULL, ts INTEGER NOT NULL)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_login_attempts ON login_attempts (k, ts)').run();
    loginTblReady = true;
}
const LOGIN_WINDOW = 15 * 60 * 1000, LOGIN_MAX_PHONE = 8, LOGIN_MAX_IP = 30;
// The shop owner's login is created in the licence panel. The app never stores that password:
// it asks the licence server to check it, over a server-to-server call, for this device's licence.
async function licAdminLogin(env, lid, user, pass) {
    const base = String(env.LIC_SERVER || 'https://sho-license.nada3tia-1100.workers.dev').replace(/\/+$/, '');
    try {
        const ac = new AbortController(), to = setTimeout(() => ac.abort(), 6000);
        let r;
        try {
            r = await fetch(base + '/api/license/admin-auth', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ lid, user, pass }),
                signal: ac.signal
            });
        } finally { clearTimeout(to); }
        const j = await r.json().catch(() => ({}));
        if (j && j.ok) return { ok: true, admin_user: String(j.admin_user || user), customer: j.customer || null, edition: j.edition || null };
        return { ok: false, error: (j && j.error) || 'bad_credentials' };
    } catch (e) { return { ok: false, error: 'offline' }; }
}
async function handleLogin(req, env) {
    const body = await req.json().catch(() => ({}));
    const { phone, password } = body;
    await ensureLoginTbl(env);
    const ip = req.headers.get('cf-connecting-ip') || 'noip';
    const pk = 'p:' + String(phone || '').replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632)).replace(/\D/g, '').slice(-10);
    const ik = 'i:' + ip, since = now() - LOGIN_WINDOW;
    await env.DB.prepare('DELETE FROM login_attempts WHERE ts < ?').bind(since).run();
    const cnt = async (k) => (await env.DB.prepare('SELECT COUNT(*) c FROM login_attempts WHERE k = ? AND ts > ?').bind(k, since).first('c')) || 0;
    if ((await cnt(pk)) >= LOGIN_MAX_PHONE || (await cnt(ik)) >= LOGIN_MAX_IP)
        return json({ ok: false, error: 'محاولات دخول غلط كتير. استنى ١٥ دقيقة وجرب تاني.' }, 429);
    const fail = async () => { await env.DB.batch([env.DB.prepare('INSERT INTO login_attempts (k, ts) VALUES (?,?)').bind(pk, now()), env.DB.prepare('INSERT INTO login_attempts (k, ts) VALUES (?,?)').bind(ik, now())]); };
    // Accept the same number in any common form: 010..., +2010..., 2010..., spaces, Arabic digits.
    const canon = (v) => { const d = String(v || '').replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632)).replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : d; };
    // Panel-managed owner (Eslam, Dec 8): if this device has a licence id and the licence server
    // accepts the name+password the panel created, the owner row is provisioned here with no
    // usable local password. Staff and local accounts fall through to the normal path below.
    let licAuth = null;
    if (body.lid) {
        const lr = await licAdminLogin(env, String(body.lid), String(phone || ''), String(password || ''));
        if (lr.ok) licAuth = lr;
        else if (lr.error === 'too_many_attempts' || lr.error === 'too_many') return json({ ok: false, error: 'محاولات كتير. استنى شوية وجرب تاني.' }, 429);
    }
    let user = await env.DB.prepare('SELECT * FROM users WHERE phone = ?').bind(String(phone || '').trim()).first();
    if (licAuth && !user) {
        const oid = newId();
        await env.DB.prepare('INSERT INTO users (id, phone, pass_hash, salt, role, display_name, created_at) VALUES (?,?,?,?,?,?,?)')
            .bind(oid, licAuth.admin_user, '', '', 'owner', licAuth.customer || licAuth.admin_user, now()).run();
        user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(oid).first();
    } else if (licAuth && user && user.role !== 'owner') {
        return json({ ok: false, error: 'الحساب ده مش حساب مالك.' }, 403);
    }
    if (!user && canon(phone).length >= 10) {
        const all = await env.DB.prepare('SELECT * FROM users').all();
        const m = all.results.filter(u => canon(u.phone) === canon(phone));
        if (m.length === 1) user = m[0];
    }
    if (!user) { await fail(); return json({ ok: false, error: 'رقم الهاتف أو كلمة المرور غلط.' }, 401); }
    if (!licAuth) {
        const hash = await pbkdf2(String(password || ''), user.salt);
        if (hash !== user.pass_hash) { await fail(); return json({ ok: false, error: 'رقم الهاتف أو كلمة المرور غلط.' }, 401); }
    }
    await env.DB.prepare('DELETE FROM login_attempts WHERE k = ?').bind(pk).run();
    if (user.role !== 'owner' && await accountBlockOf(env, user.id)) return json({ ok: false, error: 'الحساب ده موقوف من صاحب المحل.', accountBlocked: true }, 403);

    // Optional device restriction (settings.device_lock): non-owner accounts may sign in
    // only from a device the owner approved. The owner is never locked out — they are the
    // one who approves devices. A blocked attempt is recorded as a security event and the
    // device is kept as pending so the owner can approve it and the retry then works.
    await ensureEmpSchema(env);
    const ua = (req.headers.get('user-agent') || '').slice(0, 120);
    const dm = (req.headers.get('cookie') || '').match(/bel_dev=([A-Za-z0-9_-]+)/);
    let devToken = dm ? dm[1] : (newId() + newId());
    let devId = await sha256(devToken);
    let dev = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(devId).first();
    if (!dev) {
        await env.DB.prepare('INSERT INTO devices (id, label, approved, created_at, last_seen) VALUES (?,?,0,?,?)').bind(devId, ua, now(), now()).run();
        dev = { id: devId, approved: 0 };
    }
            // المصادقة الثنائية: لو مفعّلة، كود التطبيق بيكفي للدخول من أي جهاز، والجهاز بيتربط من غير موافقة.
let twofaOK = false, totpRow = null;
try { await ensureTotpSchema(env); totpRow = await env.DB.prepare('SELECT secret, enabled FROM totp WHERE user_id = ?').bind(user.id).first(); } catch (e) { }
if (totpRow && totpRow.enabled && user.role === 'owner') {
    const tlock = await totpLocked(env, user.id);
    if (tlock) return json({ ok: false, need2fa: true, error: `الحساب مقفول ${tlock} دقيقة بعد ٥ أكواد غلط.` }, 429);
    const code2 = String(body.code || '').replace(/\D/g, '').trim();
    if (!code2) return json({ ok: false, need2fa: true, error: 'اكتب كود التطبيق عشان تدخل.' }, 401);
    const bk = await env.DB.prepare('SELECT code FROM totp_backup WHERE user_id = ? AND code = ? AND used = 0').bind(user.id, code2).first();
    const goodCode = bk ? true : await totpVerify(env, user.id, totpRow.secret, code2);
    if (!goodCode) { const locked = await totpFail(env, user.id); return json({ ok: false, need2fa: true, error: locked ? 'أكود غلط ٥ مرات، الحساب مقفول ١٥ دقيقة.' : 'الكود مش صح.' }, locked ? 429 : 401); }
    if (bk) await env.DB.prepare('UPDATE totp_backup SET used = 1 WHERE user_id = ? AND code = ?').bind(user.id, code2).run();
    await env.DB.prepare('DELETE FROM totp_fails WHERE user_id = ?').bind(user.id).run();
    await ensureDevBind(env);
    await env.DB.prepare("INSERT INTO emp_device (user_id, device_id, status, ts) VALUES (?,?, 'bound', ?) ON CONFLICT(user_id) DO UPDATE SET device_id = excluded.device_id, status = 'bound', ts = excluded.ts").bind(user.id, devId, now()).run();
    twofaOK = true;
}
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
    if (!twofaOK && user.role !== 'owner') {
        const why = await empDeviceVerdict(env, user.id, devId);
        if (why) {
            await recordSecurity(env, 'device_blocked', `محاولة دخول مرفوضة: ${user.display_name} (${user.phone}) من جهاز غير مربوط`);
            await noteDevLogin(env, user.id, devId, 'pending');
            // One notification to the owner, carrying the employee's name, throttled to once per 5 minutes
            // per employee+device so a retry loop cannot storm him. Nothing else is raised.
            const recent = await env.DB.prepare("SELECT 1 x FROM security_events WHERE kind = 'device_notice' AND substr(detail, 1, length(?)) = ? AND ts > ?").bind('uid:' + user.id + '|dev:' + devId + '|', 'uid:' + user.id + '|dev:' + devId + '|', now() - 300000).first();
            if (!recent) {
                await env.DB.prepare('INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)').bind(newId(), 'device_notice', ('uid:' + user.id + '|dev:' + devId + '|' + (user.display_name || 'موظف')).slice(0, 260), now()).run();
                await notifyOwner(env, 'Sho — جهاز جديد بيحاول يدخل', `${user.display_name} بيحاول يدخل من جهاز جديد. لو ده جهازه، اعتمده من الإعدادات ← الأجهزة.`);
            }
            headers.append('set-cookie', devCookie(devToken, DEV_COOKIE_TTL, secureOf(req)));
            return new Response(JSON.stringify({ ok: false, error: 'الجهاز ده لسه مش معتمد. قول لصاحب المحل يعتمده من الإعدادات ← الأجهزة، وبعدين ادخل تاني.', deviceBlocked: true, awaitingOwner: why === 'awaiting' }), { status: 403, headers });
        }
    }
    await env.DB.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').bind(now(), devId).run();
    await noteDevLogin(env, user.id, devId, user.role === 'owner' ? 'owner' : 'approved');

    const token = newId() + newId();
    await env.DB.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, last_seen, device_id) VALUES (?,?,?,?,?,?)')
        .bind(await sha256(token), user.id, now(), now() + SESSION_TTL, now(), devId).run();
    // A new login never skips the personal secret: knowing the account password (e.g. the owner who created it) is not enough to act as the employee.
    if (user.role !== 'owner') { await ensureLockSchema(env); await env.DB.prepare('INSERT OR REPLACE INTO session_locks (sid, ts) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM user_lock WHERE user_id = ?)').bind(await sha256(token), now(), user.id).run(); }
    headers.append('set-cookie', sessionCookie(token, SESSION_TTL / 1000, secureOf(req)));
    headers.append('set-cookie', devCookie(devToken, DEV_COOKIE_TTL, secureOf(req)));
    return new Response(JSON.stringify({ ok: true, user: { id: user.id, name: user.display_name, role: user.role } }), { status: 200, headers });
}

async function handleLogout(req, env) {
    const m = (req.headers.get('cookie') || '').match(new RegExp(`${COOKIE}=([A-Za-z0-9_-]+)`));
    if (m) await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(await sha256(m[1])).run();
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie('x', 0, secureOf(req)) });
}

// The settings block the first screen needs. Kept in one place so the fast shell (?shell=1) and the full
// bootstrap can never drift apart.
function settingsState(s, env) {
    return { prayer: prayerCfgFromMap(s, env), deviceBindActive: env.EMP_DEVICE_BIND !== 'off', currency: s.currency || 'ج.م', lowAt: parseInt(s.low_at || '3', 10), footer: s.footer || '', shopName: s.shop_name || '', shopAddress: s.shop_address || '', shopPhone: s.shop_phone || '', companyWa: s.company_wa || '', openCash: parseInt(s.open_cash || '0', 10) || 0, openCashLocked: s.opening_locked_cash === '1' || s.open_cash !== undefined, openVodLocked: s.opening_locked_vod === '1' || s.open_vodafone !== undefined, openVodafone: parseInt(s.open_vodafone || '0', 10) || 0, svcCoFee: parseInt(s.svc_co_fee || '0', 10) || 0, svcCoSrc: s.svc_co_src || '', svcTrFee: parseInt(s.svc_tr_fee || '0', 10) || 0, svcTrCoFee: parseInt(s.svc_tr_cofee || '0', 10) || 0, svcIpCoFee: parseInt(s.svc_ip_cofee || '0', 10) || 0, deviceLock: s.device_lock === '1', resetPwSet: !!s.reset_hash, waLinked: !!(env.WA_TOKEN && s.wa_phone_id), payMethods: payMethodsFrom(s), maintStatuses: maintStatusesFrom(s), svcCat: (() => { try { const v = JSON.parse(s.svc_cat || 'null'); return Array.isArray(v) && v.length ? v : null; } catch (e) { return null; } })(), svcCosts: (() => { try { const v = JSON.parse(s.svc_costs || 'null'); return v && typeof v === 'object' ? v : null; } catch (e) { return null; } })() };
}

// Full state for the UI. Same shape the tested client model expects (piastres).
// (Dec 12) a shop with 100k sales made this endpoint build ~92MB of JSON in one go and the
// socket died. The first screen now gets a bounded window plus the totals, and older rows are
// fetched a page at a time through /api/sales-page; the shop's reports keep the same numbers
// because the page keeps filling state.sales in the background.
const SALES_WINDOW = 300;
const SALES_PAGE = 20000;
function mapSale(x, refunds, cashierNames) {
    return {
        id: x.id, productId: x.product_id, name: x.name, qty: x.qty, price: x.price, cost: x.cost,
        costUnknown: !!x.cost_unknown, total: x.total, customer: x.customer, method: x.method, methodLabel: x.method_label || null,
        invNo: x.inv_no == null ? null : x.inv_no, credit: x.method === 'credit', ts: x.ts, returnedQty: x.returned_qty, uncoded: !x.product_id, invoiceId: x.invoice_id || x.id, listPrice: x.list_price == null ? x.price : x.list_price, discountUnit: x.discount_unit || 0, belowCostAuth: !!x.below_cost_auth, deviceId: x.device_id || null, cashier: cashierNames.get(x.created_by) || '', createdBy: x.created_by || '',
        refunds: refunds.filter(r => r.sale_id === x.id).map(r => ({ qty: r.qty, amount: r.amount, ts: r.ts, wallet: r.wallet })),
        tax: x.tax || 0, taxRate: x.tax_rate || 0, taxIncl: !!x.tax_incl, invDisc: x.inv_disc || 0,
    };
}

// (Dec 12) كاش التقارير: نفس ناتج الحساب بالظبط، متخزّن ومربوط بعدّاد التغييرات (rev).
// أول طلب بعد أي تعديل بيحسب، وبعد كده بيرجع فورًا لحد ما البيانات تتغير تاني.
let reportCacheReady = false;
let prewarming = false;
async function ensureReportCache(env) {
    if (reportCacheReady) return;
    try {
        await env.DB.prepare('CREATE TABLE IF NOT EXISTS report_cache (key TEXT PRIMARY KEY, rev TEXT NOT NULL, sig TEXT, payload TEXT NOT NULL, ts INTEGER)').run();
        const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('report_cache')").all();
        if (!((cols && cols.results) || []).some(c => c.name === 'sig')) {
            await env.DB.prepare('DROP TABLE IF EXISTS report_cache').run();
            await env.DB.prepare('CREATE TABLE report_cache (key TEXT PRIMARY KEY, rev TEXT NOT NULL, sig TEXT, payload TEXT NOT NULL, ts INTEGER)').run();
        }
        reportCacheReady = true;
    } catch (e) { }
}
async function reportCacheGet(env, key) {
    try { return (await env.DB.prepare('SELECT rev, sig, payload FROM report_cache WHERE key = ?').bind(key).first()) || null; } catch (e) { return null; }
}
async function reportCachePut(env, key, rev, sig, payload) {
    try {
        await env.DB.prepare('CREATE TABLE IF NOT EXISTS report_cache (key TEXT PRIMARY KEY, rev TEXT NOT NULL, sig TEXT, payload TEXT NOT NULL, ts INTEGER)').run();
        await env.DB.prepare('INSERT INTO report_cache(key, rev, sig, payload, ts) VALUES(?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET rev = excluded.rev, sig = excluded.sig, payload = excluded.payload, ts = excluded.ts').bind(key, rev, sig, payload, Date.now()).run();
    } catch (e) { }
}
// بصمة رخيصة للبيانات: عدد صفوف المبيعات — بتتقري من الفهرس في أجزاء من الثانية، وبتكشف أي
// إضافة حتى لو العدّاد نفسه ما اتغيّرش لأي سبب. الاتنين مع بعض = الكاش ما يبقاش قديم أبدًا.
async function reportSig(env) {
    const tabs = ['sales', 'purchases', 'purchase_lines', 'expenses', 'sale_refunds', 'sale_returns', 'payments', 'debts', 'writeoffs', 'services', 'repairs', 'advances', 'advance_repayments', 'adjustments', 'attendance', 'supplier_payments', 'box_moves', 'cash_moves', 'parties', 'products'];
    try {
        const sql = 'SELECT ' + tabs.map((t, i) => '(SELECT MAX(rowid) FROM ' + t + ') AS t' + i).join(', ');
        const r = await env.DB.prepare(sql).first() || {};
        return tabs.map((t, i) => String(r['t' + i] || 0)).join('.');
    } catch (e) { return ''; }
}

// (Dec 12) سجل تغييرات لمزامنة الفروق: أي إضافة/تعديل/مسح على جدول مهم بيتسجل هنا
// بـtrigger، فالجهاز التاني بيطلب اللي اتغير بعده بس بدل ما يسحب الصفحة الأولى كلها.
// (Dec 12) الحقول الفاضية بتاكل بايت في كل صف: بنشيل null و'' بس (الصفر وfalse قيم حقيقية ومبنشيلهاش).
const trimRow = (o) => { const r = {}; for (const k in o) { const v = o[k]; if (v === null || v === '') continue; r[k] = v; } return r; };
const NUM_NET = "(qty - COALESCE(returned_qty,0)) * price - CAST(ROUND(COALESCE(inv_disc,0) * ((qty - COALESCE(returned_qty,0)) * 1.0 / CASE WHEN qty > 0 THEN qty ELSE 1 END)) AS INTEGER) + (CASE WHEN tax_incl = 1 THEN 0 ELSE CAST(ROUND(COALESCE(tax,0) * ((qty - COALESCE(returned_qty,0)) * 1.0 / CASE WHEN qty > 0 THEN qty ELSE 1 END)) AS INTEGER) END)";
const SYNC_TABLES = ['sales', 'products', 'parties', 'debts', 'payments', 'expenses', 'purchases', 'purchase_lines', 'sale_refunds', 'sale_returns', 'writeoffs', 'services', 'repairs', 'settings', 'box_moves', 'cash_moves', 'adjustments', 'advances', 'advance_repayments', 'supplier_payments'];
let syncReady = false;
// (Dec 12) سجل التغييرات مايكبرش للأبد: بنمسح الأقدم ونسيب علامة مائية (watermark).
// أي جهاز متأخر عن العلامة بيرجع لسحب كامل بدل ما يفقد تغييرات.
const SYNC_KEEP = 20000;
async function pruneSyncLog(env) {
    try {
        const top = ((await env.DB.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM sync_log').first().catch(() => ({ m: 0 }))) || { m: 0 }).m || 0;
        const wm = Number((((await env.DB.prepare("SELECT v FROM sync_meta WHERE k = 'watermark'").first().catch(() => null)) || {}).v) || 0) || 0;
        if (top - wm < SYNC_KEEP) return;
        const cut = top - Math.floor(SYNC_KEEP / 2);
        await env.DB.prepare('DELETE FROM sync_log WHERE seq <= ?').bind(cut).run();
        await env.DB.prepare("INSERT INTO sync_meta (k, v) VALUES ('watermark', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(String(cut)).run();
    } catch (e) { }
}
async function ensureSyncLog(env) {
    if (syncReady) return;
    try {
        await env.DB.prepare('CREATE TABLE IF NOT EXISTS sync_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, rid INTEGER NOT NULL, op TEXT NOT NULL, ts INTEGER NOT NULL)').run();
        await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_sync_seq ON sync_log(seq)').run();
        try { await env.DB.prepare('ALTER TABLE sync_log ADD COLUMN key TEXT').run(); } catch (e) { }
        try { await env.DB.prepare('CREATE TABLE IF NOT EXISTS sync_meta (k TEXT PRIMARY KEY, v TEXT)').run(); } catch (e) { }
        const KEYED = { sales: 1, products: 1 };
        for (const t of SYNC_TABLES) {
            for (const [ev, op] of [['INSERT', 'i'], ['UPDATE', 'u'], ['DELETE', 'd']]) {
                try { await env.DB.prepare('DROP TRIGGER IF EXISTS sy_' + t + '_' + op).run(); } catch (e) { }
                const name = 'sy2_' + t + '_' + op;
                const idExpr = KEYED[t] ? (ev === 'DELETE' ? 'OLD.id' : 'NEW.id') : 'NULL';
                try {
                    await env.DB.prepare('CREATE TRIGGER IF NOT EXISTS ' + name + ' AFTER ' + ev + ' ON ' + t + ' BEGIN INSERT INTO sync_log (tbl, rid, key, op, ts) VALUES (' + "'" + t + "', " + (ev === 'DELETE' ? 'OLD.rowid' : 'NEW.rowid') + ", " + idExpr + ", '" + op + "', CAST(strftime('%s','now') AS INTEGER) * 1000); END").run();
                } catch (e) { }
            }
        }
        syncReady = true;
    } catch (e) { }
}

// (Dec 12) صفوف تقارير التفاصيل على السيرفر: كل صفحة بتيجي من الداتابيز، والإجمالي محسوب
// على كل الصفوف مش على الصفحة — عشان التصدير والطباعة ياخدوا النتيجة الكاملة.
async function sqlReportRows(env, kind, from, to, offset, limit) {
    const one = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).first()) || {}; } catch (e) { return {}; } };
    const rows = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results || []; } catch (e) { return []; } };
    if (kind === 'sales-all') {
        const NET = 'total - COALESCE((SELECT SUM(r.amount) FROM sale_refunds r WHERE r.sale_id = sales.id), 0)';
        // (Dec 12) العدّاد المعروض لازم يكون عدد فواتير مختلفة، مش عدد صفوف بنود:
        // صف واحد لكل بند، والعميل بيقرا «350 عملية» على إنها 350 بيعة.
        const agg = await one('SELECT COUNT(*) AS n, COUNT(DISTINCT COALESCE(invoice_id, id)) AS inv, COALESCE(SUM(' + NET + '), 0) AS t FROM sales WHERE ts >= ? AND ts < ?', from, to);
        const list = await rows('SELECT name, qty, returned_qty, customer, method, ts, ' + NET + ' AS net FROM sales WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ? OFFSET ?', from, to, limit, offset);
        return { kind, total: agg.n || 0, invoices: agg.inv || 0, totalAmount: agg.t || 0, offset, limit,
            rows: list.map(r => ({ name: r.name, qty: r.qty, returnedQty: r.returned_qty, customer: r.customer, credit: r.method === 'credit', ts: r.ts, amount: r.net })) };
    }
    return { kind, error: 'unknown' };
}

// (Dec 12) قسم المبيعات في تقرير الفترة — نفس حسابات الموديل بالظبط، بس بتجميع في SQL
// عشان الصفحة ما تحتاجش تحمّل كل صفوف المبيعات.
async function sqlSalesSection(env, from, to) {
    const one = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).first()) || {}; } catch (e) { return {}; } };
    const rows = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results || []; } catch (e) { return []; } };
    const head = await one("SELECT COUNT(DISTINCT COALESCE(invoice_id, id)) AS inv, COUNT(*) AS lines, COALESCE(SUM(qty),0) AS qty, COALESCE(SUM(total),0) AS gross, COALESCE(SUM(CASE WHEN method='credit' THEN total ELSE 0 END),0) AS creditTotal FROM sales WHERE ts >= ? AND ts < ?", from, to);
    const rf = await one('SELECT COALESCE(SUM(amount),0) AS a FROM sale_refunds WHERE ts >= ? AND ts < ?', from, to);
    const sr = await one('SELECT COALESCE(SUM(amount),0) AS a FROM sale_returns WHERE credit = 1 AND ts >= ? AND ts < ?', from, to);
    const methods = {};
    // ترتيب طرق الدفع زي ما الشاشة بتعمله: أول طريقة ظهرت في أحدث الصفوف الأول.
    for (const r of await rows("SELECT CASE WHEN method='credit' THEN 'آجل' WHEN method='vodafone' THEN 'فودافون كاش' WHEN method='instapay' THEN 'إنستا باي' ELSE 'نقدي' END AS k, COALESCE(SUM(total),0) AS v, MAX(ts) AS mt FROM sales WHERE ts >= ? AND ts < ? GROUP BY k ORDER BY mt DESC", from, to)) methods[r.k] = r.v;
    const products = (await rows('SELECT name, COALESCE(SUM(qty),0) AS qty, COALESCE(SUM(total),0) AS total, COALESCE(SUM(CASE WHEN cost_unknown = 1 THEN 0 ELSE cost * qty END),0) AS cost FROM sales WHERE ts >= ? AND ts < ? GROUP BY name ORDER BY total DESC, MAX(ts) DESC', from, to)).map(r => ({ name: r.name, qty: r.qty, total: r.total, cost: r.cost }));
    // (Dec 12) قائمة أحدث الفواتير: بنقرا أحدث الصفوف من الفهرس (سريع جدًا) ونجمّع الفواتير المطلوبة بس،
    // بدل ما نلف على كل صفوف الفترة بالفواتير.
    const want = 200; const picked = []; const seenK = new Set(); let cursor = to;
    for (let page = 0; page < 6 && picked.length < want; page++) {
        const chunk = await rows('SELECT COALESCE(invoice_id, id) AS k, invoice_id, ts, customer, total, method FROM sales WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT 4000', from, cursor);
        if (!chunk.length) break;
        for (const r of chunk) { if (seenK.has(r.k)) continue; seenK.add(r.k); picked.push(r); if (picked.length >= want) break; }
        cursor = chunk[chunk.length - 1].ts;
        if (chunk.length < 4000) break;
        if (cursor <= from) break;
    }
    const invIds = picked.filter(r => r.invoice_id).map(r => r.invoice_id);
    const sums = new Map();
    for (let i = 0; i < invIds.length; i += 300) {
        const ch = invIds.slice(i, i + 300);
        for (const r of await rows('SELECT invoice_id AS k, COALESCE(SUM(total),0) AS total, MAX(CASE WHEN method = \'credit\' THEN 1 ELSE 0 END) AS credit FROM sales WHERE invoice_id IN (' + ch.map(() => '?').join(',') + ') AND ts >= ? AND ts < ? GROUP BY invoice_id', ...ch, from, to)) sums.set(r.k, r);
    }
    const invoiceList = picked.map(r => { const ag = r.invoice_id ? sums.get(r.invoice_id) : null; return { key: r.k, ts: r.ts, customer: r.customer, total: ag ? ag.total : r.total, credit: ag ? !!ag.credit : r.method === 'credit' }; }); (sr.a || 0);
    const gross = head.gross || 0, creditTotal = head.creditTotal || 0, returns = (rf.a || 0) + (sr.a || 0);
    return { invoices: head.inv || 0, lines: head.lines || 0, qty: head.qty || 0, gross, returns, net: gross - returns, cashTotal: gross - creditTotal, creditTotal, methods, products, invoiceList };
}

// (Dec 12) قسم الأرباح: نفس دفتر الربح بالتاريخ (الأساس: التحصيل) — المبيعات النقدية والمرتجعات والخدمات.
async function sqlProfitSection(env, from, to) {
    const one = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).first()) || {}; } catch (e) { return {}; } };
    const rows = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results || []; } catch (e) { return []; } };
    const grp = { ordinary: { profit: 0, collected: 0, n: 0 }, uncoded: { profit: 0, collected: 0, n: 0 }, maint: { profit: 0, collected: 0, n: 0 }, svc: { profit: 0, collected: 0, n: 0 } };
    const cashSales = await rows("SELECT CASE WHEN product_id IS NULL OR product_id = '' THEN 'uncoded' ELSE 'ordinary' END AS g, COUNT(*) AS n, COALESCE(SUM(price * qty - cost * qty),0) AS profit, COALESCE(SUM(price * qty),0) AS collected FROM sales WHERE method <> 'credit' AND COALESCE(cost_unknown,0) = 0 AND ts >= ? AND ts < ? GROUP BY g", from, to);
    for (const r of cashSales) { grp[r.g].profit += r.profit; grp[r.g].collected += r.collected; grp[r.g].n += r.n; }
    const refs = await rows("SELECT CASE WHEN s.product_id IS NULL OR s.product_id = '' THEN 'uncoded' ELSE 'ordinary' END AS g, COUNT(*) AS n, COALESCE(SUM(-(r.amount - r.qty * s.cost)),0) AS profit, COALESCE(SUM(-r.amount),0) AS collected FROM sale_refunds r JOIN sales s ON s.id = r.sale_id WHERE s.method <> 'credit' AND COALESCE(s.cost_unknown,0) = 0 AND r.ts >= ? AND r.ts < ? GROUP BY g", from, to);
    for (const r of refs) { grp[r.g].profit += r.profit; grp[r.g].collected += r.collected; grp[r.g].n += r.n; }
    const all = { profit: 0, collected: 0, adjustment: 0, n: 0 };
    // المبيعات الآجلة: الربح بيتحسب على أساس المحصّل — كل دفعة/مرتجع بيحرّك الربح بمقدار الفرق.
    const CREDIT_SQL = "WITH ev AS (SELECT s.id AS sale_id, p.ts AS ts, CASE WHEN p.amount < 0 THEN 2 ELSE 1 END AS rank, p.id AS eid, p.amount AS pay, 0 AS ret, 'p' AS kind FROM sales s JOIN payments p ON p.sale_id = s.id WHERE s.method = 'credit' UNION ALL SELECT s.id, p.ts, CASE WHEN p.amount < 0 THEN 2 ELSE 1 END, p.id, p.amount, 0, 'p' FROM sales s JOIN debts d ON d.sale_id = s.id JOIN payments p ON p.debt_id = d.id AND (p.sale_id IS NULL OR p.sale_id = '') WHERE s.method = 'credit' UNION ALL SELECT s.id, r.ts, 0, r.id, 0, r.qty, 'r' FROM sale_returns r JOIN sales s ON s.id = r.sale_id WHERE s.method = 'credit'), ord AS (SELECT ev.*, ROW_NUMBER() OVER (PARTITION BY sale_id ORDER BY ts, rank, eid) AS rn FROM ev), cum AS (SELECT ord.*, SUM(pay) OVER (PARTITION BY sale_id ORDER BY rn) AS c, SUM(ret) OVER (PARTITION BY sale_id ORDER BY rn) AS q FROM ord), val AS (SELECT cum.*, s.ts AS saleTs, s.price AS price, s.cost AS cost, s.qty AS sqty, (s.product_id IS NULL OR s.product_id = '') AS uncoded, MAX(0, MIN(cum.c, s.price * (s.qty - cum.q)) - s.cost * (s.qty - cum.q)) AS F, MAX(0, MIN(COALESCE(LAG(cum.c) OVER (PARTITION BY sale_id ORDER BY rn), 0), s.price * (s.qty - COALESCE(LAG(cum.q) OVER (PARTITION BY sale_id ORDER BY rn), 0))) - s.cost * (s.qty - COALESCE(LAG(cum.q) OVER (PARTITION BY sale_id ORDER BY rn), 0))) AS Fprev FROM cum JOIN sales s ON s.id = cum.sale_id WHERE COALESCE(s.cost_unknown, 0) = 0) ";
    const crRows = await rows(CREDIT_SQL + "SELECT kind, uncoded, COUNT(*) AS n, COALESCE(SUM(F - Fprev),0) AS profit, COALESCE(SUM(pay),0) AS collected FROM val WHERE ts >= ? AND ts < ? GROUP BY kind, uncoded", from, to);
    for (const r of crRows) {
        const g = r.uncoded ? 'uncoded' : 'ordinary';
        if (r.kind === 'r') all.adjustment += r.profit; else { grp[g].profit += r.profit; grp[g].collected += r.collected; }
        grp[g].n += r.n;
    }
    const svc = await one('SELECT COUNT(*) AS n, COALESCE(SUM(price - cost),0) AS profit, COALESCE(SUM(price),0) AS collected FROM services WHERE ts >= ? AND ts < ?', from, to);
    grp.maint.profit += svc.profit || 0; grp.maint.collected += svc.collected || 0; grp.maint.n += svc.n || 0;
    for (const g of ['ordinary', 'uncoded', 'maint', 'svc']) { all.profit += grp[g].profit; all.collected += grp[g].collected; all.n += grp[g].n; }
    const expT = await one('SELECT COALESCE(SUM(amount),0) AS t FROM expenses WHERE ts >= ? AND ts < ?', from, to);
    return { gross: all.profit, adjustment: all.adjustment, collected: all.collected, groups: { ordinary: grp.ordinary.profit, uncoded: grp.uncoded.profit, maint: grp.maint.profit, svc: grp.svc.profit }, net: all.profit - (expT.t || 0), rows: all.n };
}

// (Dec 12) باقي أقسام التقرير محسوبة بـSQL: مشتريات، مصروفات، منتجات، توالف، ديون، صيانة، موظفين، عملاء.
async function sqlRestSection(env, from, to) {
    const one = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).first()) || {}; } catch (e) { return {}; } };
    const rows = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results || []; } catch (e) { return []; } };
    // المشتريات: الفواتير والكميات المضافة وسعر المنتجات
    const pur = await one('SELECT COUNT(*) AS invoices, COALESCE(SUM(l.total),0) AS total, COALESCE(SUM(l.qty),0) AS qtyAdded, COALESCE(SUM(CASE WHEN COALESCE(p.from_maint,0) = 1 THEN l.total ELSE 0 END),0) AS maintTotal FROM purchases p JOIN purchase_lines l ON l.purchase_id = p.id AND COALESCE(l.returned,0) = 0 WHERE p.ts >= ? AND p.ts < ?', from, to).catch(() => ({}));
    const purProds = (await rows('SELECT l.name AS name, COALESCE(SUM(l.qty),0) AS qty, COALESCE(SUM(l.total),0) AS total FROM purchases p JOIN purchase_lines l ON l.purchase_id = p.id AND COALESCE(l.returned,0) = 0 WHERE p.ts >= ? AND p.ts < ? GROUP BY l.name ORDER BY total DESC', from, to)).map(r => ({ name: r.name, qty: r.qty, total: r.total }));
    const newProd = await one('SELECT COUNT(*) AS c FROM products WHERE created_at >= ? AND created_at < ?', from, to);
    const purCnt = await one('SELECT COUNT(*) AS c FROM purchases WHERE ts >= ? AND ts < ?', from, to);
    const purchases = { invoices: purCnt.c || 0, total: pur.total || 0, qtyAdded: pur.qtyAdded || 0, maintTotal: pur.maintTotal || 0, products: purProds, newProducts: newProd.c || 0 };
    // المصروفات
    const ex = await one('SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS t FROM expenses WHERE ts >= ? AND ts < ?', from, to);
    const exList = (await rows('SELECT id, label, amount, ts, cat FROM expenses WHERE ts >= ? AND ts < ? ORDER BY ts DESC', from, to)).map(r => ({ id: r.id, label: r.label, amount: r.amount, ts: r.ts, cat: r.cat || '', noCash: false }));
    const expenses = { count: ex.c || 0, total: ex.t || 0, list: exList };
    // المنتجات: الجديد + النواقص
    const imgIds2 = new Set((await rows('SELECT product_id FROM product_images')).map(r => r.product_id));
    const prods = (await rows('SELECT * FROM products')).map(p => ({ hasImage: imgIds2.has(p.id), id: p.id, createdAt: p.created_at, name: p.name, category: p.category, barcode: p.barcode, qty: p.qty, cost: p.cost, price: p.price, lowAt: p.low_at, trackImei: p.track_imei === 1, imeiLegacy: p.imei_legacy || 0, wholesale: p.wholesale == null ? null : p.wholesale, minPrice: p.min_price == null ? null : p.min_price, notes: p.notes || '', active: p.active === 0 ? 0 : 1, unit: p.unit || 'قطعة', units: (() => { try { return p.units ? JSON.parse(p.units) : []; } catch (e) { return []; } })() }));
    const products = { total: prods.length, newList: prods.filter(p => p.createdAt >= from && p.createdAt < to).sort((a, b) => b.createdAt - a.createdAt), outList: prods.filter(p => p.qty === 0), lowList: prods.filter(p => p.qty > 0 && p.qty <= (Number(p.lowAt) || 0)) };
    // التوالف
    const wo = await one('SELECT COUNT(*) AS c, COALESCE(SUM(qty),0) AS qty, COALESCE(SUM(total),0) AS t, COALESCE(SUM(CASE WHEN COALESCE(maint,0) = 1 THEN total ELSE 0 END),0) AS mt FROM writeoffs WHERE ts >= ? AND ts < ?', from, to);
    const woList = (await rows('SELECT * FROM writeoffs WHERE ts >= ? AND ts < ? ORDER BY ts DESC', from, to)).map(r => ({ id: r.id, productId: r.product_id, name: r.name, qty: r.qty, unitCost: r.unit_cost, total: r.total, reason: r.reason, ts: r.ts, maint: !!r.maint }));
    const rfA = await one('SELECT COALESCE(SUM(amount),0) AS a FROM sale_refunds WHERE ts >= ? AND ts < ?', from, to);
    const srA = await one('SELECT COALESCE(SUM(amount),0) AS a FROM sale_returns WHERE credit = 1 AND ts >= ? AND ts < ?', from, to);
    const returnsValue = (rfA.a || 0) + (srA.a || 0);
    // الديون
    const db2 = await one('SELECT COUNT(*) AS c, COALESCE(SUM(total),0) AS t FROM debts WHERE ts >= ? AND ts < ?', from, to);
    const pay = await one("SELECT COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END),0) AS inn, COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END),0) AS back FROM payments WHERE ts >= ? AND ts < ?", from, to);
    const outNow = await one('SELECT COALESCE(SUM(CASE WHEN total - paid > 0 THEN total - paid ELSE 0 END),0) AS o FROM debts', );
    const supPaid = await one('SELECT COALESCE(SUM(amount),0) AS t FROM supplier_payments WHERE ts >= ? AND ts < ?', from, to);
    const debts = { newCount: db2.c || 0, newTotal: db2.t || 0, collected: pay.inn || 0, refunded: pay.back || 0, outstandingNow: outNow.o || 0, supplierPaid: supPaid.t || 0 };
    // الصيانة
    const sv = await one('SELECT COUNT(*) AS ops, COALESCE(SUM(price),0) AS income, COALESCE(SUM(cost),0) AS cost FROM services WHERE ts >= ? AND ts < ?', from, to);
    const rp = await one("SELECT COUNT(*) AS c FROM repairs WHERE ts >= ? AND ts < ?", from, to);
    const rpd = await one("SELECT COUNT(*) AS c FROM repairs WHERE updated_at >= ? AND updated_at < ? AND (status LIKE '%تم%' OR status LIKE '%done%')", from, to);
    const ms = await one('SELECT COALESCE(SUM(price * qty),0) AS t FROM maint_sales WHERE created_at >= ? AND created_at < ?', from, to);
    const maintenance = { income: sv.income || 0, cost: sv.cost || 0, profit: (sv.income || 0) - (sv.cost || 0), ops: sv.ops || 0, ticketsNew: rp.c || 0, ticketsDone: rpd.c || 0, partsSold: ms.t || 0 };
    // الموظفين
    const at = await one("SELECT COALESCE(SUM(CASE WHEN action = 'in' THEN 1 ELSE 0 END),0) AS c FROM attendance WHERE ts >= ? AND ts < ?", from, to);
    const av = await one('SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS t FROM advances WHERE ts >= ? AND ts < ?', from, to);
    const ar = await one('SELECT COALESCE(SUM(r.amount),0) AS t FROM advance_repayments r JOIN advances a ON a.id = r.advance_id WHERE r.ts >= ? AND r.ts < ?', from, to);
    const aj = await rows("SELECT kind, COALESCE(SUM(amount),0) AS t FROM adjustments WHERE ts >= ? AND ts < ? AND kind <> 'advance' GROUP BY kind", from, to);
    const ajm = Object.fromEntries(aj.map(r => [r.kind, r.t]));
    const employees = { checkins: at.c || 0, advances: av.t || 0, advancesCount: av.c || 0, deductions: (ajm.deduction || 0) + (ajm.penalty || 0), bonuses: ajm.bonus || 0, salaryPaid: ajm.salary_payment || 0, repaid: ar.t || 0 };
    // العملاء
    const custRows = (await rows("SELECT customer AS name, COUNT(DISTINCT COALESCE(invoice_id, id)) AS invoices, COALESCE(SUM(total),0) AS total, COALESCE(SUM(CASE WHEN method <> 'credit' THEN total ELSE 0 END),0) AS paid, MAX(ts) AS lastTs FROM sales WHERE ts >= ? AND ts < ? AND customer IS NOT NULL AND customer <> '' AND customer <> 'زبون نقدي' GROUP BY customer", from, to)).map(r => ({ name: r.name, invoices: r.invoices, total: r.total, paid: r.paid, lastTs: r.lastTs }));
    const payByCust = await rows("SELECT customer, COALESCE(SUM(amount),0) AS t FROM payments WHERE ts >= ? AND ts < ? AND amount > 0 AND customer IS NOT NULL AND customer <> '' AND customer <> 'زبون نقدي' GROUP BY customer", from, to);
    const cmap = new Map(custRows.map(r => [r.name, r]));
    for (const p of payByCust) { const r = cmap.get(p.customer); if (r) r.paid += p.t; else { const nr = { name: p.customer, invoices: 0, total: 0, paid: p.t }; cmap.set(p.customer, nr); custRows.push(nr); } }
    custRows.sort((a, b) => (b.total - a.total) || ((b.lastTs || 0) - (a.lastTs || 0)));
    for (const r of custRows) delete r.lastTs;
    const newCust = await one("SELECT COUNT(*) AS c FROM parties WHERE kind = 'customer' AND created_at >= ? AND created_at < ?", from, to);
    const customers = { newCount: newCust.c || 0, buyers: custRows.filter(r => r.invoices > 0).length, paid: custRows.reduce((a, r) => a + r.paid, 0), rows: custRows };
    return { purchases, expenses, products, losses: { count: wo.c || 0, qty: wo.qty || 0, total: wo.t || 0, maintTotal: wo.mt || 0, list: woList, returnsValue, truncated: false }, debts, maintenance, employees, customers };
}

// (Dec 12) حالة مصغّرة لتقرير فترة واحدة: بنجيب صفوف المبيعات اللي في الفترة، وأي صف قديم
// ليه تحصيل/مرتجع/دفعة داخل الفترة (عشان حساب الربح على أساس التحصيل يفضل زي ما هو بالظبط).
async function periodState(env, from, to) {
    const q = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results || []; } catch (e) { return []; } };
    const all = async (sql) => { try { return (await env.DB.prepare(sql).all()).results || []; } catch (e) { return []; } };
    const sales = await q('SELECT * FROM sales WHERE ts >= ? AND ts < ? ORDER BY ts DESC, id DESC', from, to);
    const refIds = new Set();
    for (const r of await q('SELECT sale_id FROM sale_refunds WHERE ts >= ? AND ts < ?', from, to)) if (r.sale_id) refIds.add(r.sale_id);
    for (const r of await q('SELECT sale_id FROM sale_returns WHERE ts >= ? AND ts < ?', from, to)) if (r.sale_id) refIds.add(r.sale_id);
    for (const r of await q('SELECT sale_id FROM payments WHERE ts >= ? AND ts < ? AND sale_id IS NOT NULL', from, to)) if (r.sale_id) refIds.add(r.sale_id);
    const have = new Set(sales.map(x => x.id));
    const extraIds = [...refIds].filter(id => !have.has(id));
    for (let i = 0; i < extraIds.length; i += 400) {
        const chunk = extraIds.slice(i, i + 400);
        const rows = await q('SELECT * FROM sales WHERE id IN (' + chunk.map(() => '?').join(',') + ') ORDER BY ts DESC, id DESC', ...chunk);
        for (const r of rows) sales.push(r);
    }
    const imgIds = new Set((await all('SELECT product_id FROM product_images')).map(r => r.product_id));
    const refunds = await all('SELECT * FROM sale_refunds');
    const cashierNames = new Map((await all('SELECT id, display_name FROM users')).map(u => [u.id, u.display_name || '']));
    const settingsRows = await all('SELECT * FROM settings');
    const st = {
        sales: sales.map(x => mapSale(x, refunds, cashierNames)),
        saleReturns: (await all('SELECT * FROM sale_returns')).map(r => ({ saleId: r.sale_id, qty: r.qty, amount: r.amount, ts: r.ts, credit: !!r.credit })),
        products: (await all('SELECT * FROM products')).map(p => ({ hasImage: imgIds.has(p.id), id: p.id, createdAt: p.created_at, name: p.name, category: p.category, barcode: p.barcode, qty: p.qty, cost: p.cost, price: p.price, lowAt: p.low_at, trackImei: p.track_imei === 1, imeiLegacy: p.imei_legacy || 0, wholesale: p.wholesale ?? null, minPrice: p.min_price ?? null, notes: p.notes || '', active: p.active === 0 ? 0 : 1, unit: p.unit || 'قطعة', units: (() => { try { return p.units ? JSON.parse(p.units) : []; } catch { return []; } })() })).map(trimRow),
        customers: (await all('SELECT * FROM parties')).filter(p => p.kind === 'customer').map(p => ({ id: p.id, name: p.name, phone: p.phone || '', noCredit: !!(p.no_credit), createdAt: p.created_at })).map(trimRow),
        purchases: [], expenses: [], debts: [], payments: [], writeoffs: [], boxMoves: [], services: [], maintSales: [],
        settings: settingsState(Object.fromEntries(settingsRows.map(r => [r.key, r.value])), env),
    };
    return st;
}

async function handleBootstrap(req, env, user) {
    // (Dec 11) first screen before the shop data: the panel asks for ?shell=1 and paints the frame from this
    // small answer in a few milliseconds, then loads the full state in the background. With 50k rows the window
    // used to sit empty until the whole shop arrived.
    let shell = false;
    try { shell = new URL(req.url).searchParams.get('shell') === '1'; } catch (e) { shell = false; }
    if (shell) {
        const rows = await env.DB.prepare('SELECT * FROM settings').all().catch(() => ({ results: [] }));
        const s = Object.fromEntries(((rows && rows.results) || []).map(r => [r.key, r.value]));
        return json({ ok: true, user, settings: settingsState(s, env) });
    }
    // (Dec 12) كاش للحالة الكاملة: مفتاحه عدّاد التغييرات + بصمة الجداول + المستخدم. الفتحة
    // التانية بترجع الجسم الجاهز بدل ما تبنيه من الأول (بناء 7 ميجا JSON هو اللي بيخلي الفتح 4 ثواني).
    let bootKey = null, bootRev = null, bootSig = null;
    if (!handleBootstrap.full && user && user.id) {
        try {
            await ensureReportCache(env);
            bootKey = 'boot|' + user.id + '|' + user.role;
            bootRev = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || '0');
            bootSig = await reportSig(env);
            const hitB = await reportCacheGet(env, bootKey);
            if (hitB && hitB.payload && hitB.rev === bootRev && String(hitB.sig) === bootSig) return new Response(hitB.payload, { headers: { 'content-type': 'application/json; charset=utf-8', 'x-boot-cache': 'hit' } });
        } catch (e) { bootKey = null; }
    }
    // After the first full pass in this isolate, the legacy-number backfill checks run as part of the single read batch below (still checked on every request).
    const nosWarm = handleBootstrap.nosWarm === true;
    if (!nosWarm) { await ensureSaleNos(env); await ensurePurchaseNos(env); await ensureReturnNos(env); }
    // One D1 round trip for everything the role may see (was ~12 sequential trips).
    await ensureReturnLog(env); await ensureImgTable(env); await ensureEmpSchema(env); await ensureSupplierSchema(env); await ensureDeviceSchema(env);
    const isMgr = MANAGER_UP.includes(user.role), isOwner = user.role === 'owner';
    const Q = (q, ...b) => env.DB.prepare(q).bind(...b);
    const extra = [];
    if (isMgr) extra.push(
        Q('SELECT * FROM employees ORDER BY created_at'),
        Q("SELECT * FROM attendance WHERE employee_id <> 'owner' ORDER BY ts DESC LIMIT 500"),
        Q('SELECT * FROM adjustments WHERE ts >= ? OR id IN (SELECT id FROM adjustments ORDER BY ts DESC LIMIT 500) ORDER BY ts DESC', now() - 35 * 86400000),
        Q('SELECT * FROM writeoffs ORDER BY ts DESC LIMIT 300'),
        Q('SELECT * FROM emp_audit ORDER BY ts DESC LIMIT 100'),
        Q('SELECT COALESCE(maint, 0) AS m, COUNT(*) AS c, COALESCE(SUM(total), 0) AS s FROM writeoffs GROUP BY COALESCE(maint, 0)'),
        Q('SELECT * FROM dept_links'),
        Q('SELECT * FROM svc_ops ORDER BY ts DESC'),
        Q('SELECT * FROM cash_moves ORDER BY ts DESC LIMIT 500'),
        Q('SELECT * FROM advances ORDER BY ts DESC LIMIT 500'),
        Q('SELECT * FROM advance_repayments ORDER BY ts'),
        Q('SELECT * FROM box_moves ORDER BY ts DESC LIMIT 500'));
    if (isMgr && isOwner) extra.push(
        Q('SELECT d.*, u.display_name FROM devices d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.created_at DESC'),
        Q('SELECT * FROM security_events ORDER BY ts DESC LIMIT 100'),
        Q('SELECT u.id, u.display_name, u.role, MAX(s.last_seen) AS last_seen FROM users u LEFT JOIN sessions s ON s.user_id = u.id AND s.expires_at > ? GROUP BY u.id ORDER BY u.created_at', now()),
        Q('SELECT COUNT(*) c FROM push_subscriptions'));
    await ensureRepairs(env); await ensureNoPrintTables(env); if (!nosWarm) await ensureTrNos(env); await ensureTasksSchema(env);
            const nosChecks = ['SELECT 1 AS x FROM sales WHERE inv_no IS NULL LIMIT 1', 'SELECT 1 AS x FROM purchases WHERE inv_no IS NULL LIMIT 1', 'SELECT 1 AS x FROM return_log WHERE ret_no IS NULL LIMIT 1', 'SELECT 1 AS x FROM maint_sales WHERE inv_no IS NULL LIMIT 1'];
    const readAll = () => env.DB.batch([
        ...(nosWarm ? nosChecks.map(q => env.DB.prepare(q)) : []),
        env.DB.prepare('SELECT rp.id, rp.repair_id, rp.product_id, rp.qty, rp.cost, rp.price, rp.consumed, rp.addon, p.name FROM repair_parts rp LEFT JOIN products p ON p.id = rp.product_id ORDER BY rp.created_at'),
        env.DB.prepare('SELECT id, repair_id, amount, val, offs, reason, created_at FROM repair_returns ORDER BY created_at'),
        env.DB.prepare('SELECT return_id, part_line_id, qty, disposition FROM repair_return_parts'),
        env.DB.prepare('SELECT id, repair_id, descr, cost, price, addon FROM repair_work ORDER BY created_at'),
        env.DB.prepare('SELECT id, repair_id, kind, amount, method, reason, service_id, created_at FROM repair_adj ORDER BY created_at'),
        env.DB.prepare('SELECT id, sale_id, qty, amount, disposition, reason, created_at FROM maint_sale_returns ORDER BY created_at'),
        env.DB.prepare('SELECT ms.id, ms.service_id, ms.product_id, ms.qty, ms.price, ms.cost, ms.trader, ms.created_at, ms.invoice_id, ms.inv_no, p.name FROM maint_sales ms LEFT JOIN products p ON p.id = ms.product_id ORDER BY ms.created_at DESC'),
        env.DB.prepare('SELECT r.id, r.no, r.party_id, COALESCE(r.cname, p.name) AS cname, r.phone, r.cust_id, r.device, r.fault, r.specs, r.serial, r.due, r.price, r.status, r.created_at, r.updated_at, r.acc_has, r.acc_text, r.service_id, r.gross, r.discount, r.paid, r.notes, r.pay_method, r.device_id, r.technician, r.warranty_days, r.deposit, r.deposit_method, r.deposit_ts, r.deposit_refunded, r.deposit_refund_ts FROM repairs r LEFT JOIN parties p ON p.id = r.party_id ORDER BY r.no DESC'),

        env.DB.prepare('SELECT * FROM products ORDER BY created_at'),
        env.DB.prepare('SELECT * FROM sales ORDER BY ts DESC LIMIT ' + (handleBootstrap.full ? 3000000 : SALES_WINDOW)),
        env.DB.prepare('SELECT * FROM sale_refunds'),
        env.DB.prepare('SELECT * FROM purchases ORDER BY ts DESC'),
        env.DB.prepare('SELECT * FROM purchase_lines ORDER BY purchase_id, line_index'),
        env.DB.prepare('SELECT * FROM services ORDER BY ts DESC'),
        env.DB.prepare('SELECT * FROM expenses ORDER BY ts DESC'),
        env.DB.prepare('SELECT * FROM parties'),
        env.DB.prepare('SELECT * FROM debts ORDER BY ts DESC'),
        env.DB.prepare('SELECT * FROM payments ORDER BY ts DESC'),
        env.DB.prepare('SELECT * FROM settings'),
        env.DB.prepare('SELECT * FROM categories ORDER BY name'),
        env.DB.prepare('SELECT product_id FROM product_images'),
        env.DB.prepare('SELECT invoice_id, ts, ret_no FROM return_log ORDER BY ts'),
        ...extra,
        env.DB.prepare('SELECT sale_id, qty, amount, ts, credit FROM sale_returns ORDER BY ts'),
        env.DB.prepare('SELECT id, amount, note, ts FROM maint_funds ORDER BY ts'),
        env.DB.prepare('SELECT user_id, reason, until_ts FROM emp_stops WHERE until_ts > ?').bind(now()),
        env.DB.prepare('SELECT purchase_id FROM supplier_credit'), env.DB.prepare('SELECT * FROM supplier_payments ORDER BY ts'), env.DB.prepare('SELECT * FROM supplier_old_debts ORDER BY ts'),
        isOwner ? env.DB.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT 400') : env.DB.prepare("SELECT * FROM tasks WHERE (kind = 'reminder' OR assignee IN ('*', ?)) ORDER BY created_at DESC LIMIT 400").bind(user.id),
        env.DB.prepare('SELECT * FROM task_done'), env.DB.prepare('SELECT id, display_name, role FROM users ORDER BY created_at'),
        env.DB.prepare('SELECT d.id, d.product_id, d.imei1, d.imei2, d.color, d.storage, d.cond, d.status, d.sale_id, d.repair_id, d.notes, d.created_at, d.updated_at, d.sold_at, d.warranty_months, d.warranty_until, d.customer, d.claim_status, d.cost, p.name AS pname FROM imei_devices d LEFT JOIN products p ON p.id = d.product_id ORDER BY d.created_at DESC'),
        env.DB.prepare('SELECT COUNT(*) c FROM sales'),
    ]);
    // ONE round trip for everything (was ~24 sequential ones). If a legacy-number backfill is pending, run it and read again.
    let all = await readAll();
    if (nosWarm && all.slice(0, nosChecks.length).some(c => c.results.length)) { await ensureSaleNos(env); await ensurePurchaseNos(env); await ensureReturnNos(env); await ensureTrNos(env); all = await readAll(); }
    if (!nosWarm) handleBootstrap.nosWarm = true;
    all = all.slice(nosWarm ? nosChecks.length : 0);
    const rpImgRows = await env.DB.prepare('SELECT repair_id, seq FROM repair_images ORDER BY repair_id, seq').all().catch(() => ({ results: [] }));
    const exRows = await env.DB.prepare('SELECT * FROM exchanges ORDER BY ts DESC').all().catch(() => ({ results: [] }));
    const NX = extra.length;
    const [partRows, retRows, retPartRows, workRows, adjRows, msRetRows, msRows, repRows, products, sales, refunds, purchases, lines, services, expenses, parties, debts, payments, settings, categories, imgRows, rlog] = all;
    const rest = all.slice(22, 22 + NX);
    const [saleRetRows, maintFundRows, stopRows, scRows, spRows, odRows, taskRows, taskDoneRows, userRows] = all.slice(22 + NX);
    const [devRows] = all.slice(22 + NX + 9);
    const imgIds = new Set(imgRows.results.map(r => r.product_id));
    const maintIds = new Set(products.results.filter(p => p.maint).map(p => p.id));
    const s = Object.fromEntries(settings.results.map(r => [r.key, r.value]));
    const cashierNames = new Map(((await env.DB.prepare('SELECT id, display_name FROM users').all()).results || []).map(u => [u.id, u.display_name || '']));
    const salesTotalRow = all[all.length - 1];
    const state = {
        // (Dec 12) the window above is only the newest rows; the page keeps fetching the rest
        // in the background through /api/sales-page until it has them all.
        salesTotal: (salesTotalRow && salesTotalRow.results && salesTotalRow.results[0] && salesTotalRow.results[0].c) || sales.results.length,
        salesWindowFrom: sales.results.length ? sales.results[sales.results.length - 1].ts : null,
        returnLog: rlog.results.map(r => ({ invoiceId: r.invoice_id, ts: r.ts, retNo: r.ret_no == null ? null : r.ret_no })),
        products: products.results.filter(p => !p.maint).map(p => ({ hasImage: imgIds.has(p.id), id: p.id, createdAt: p.created_at, name: p.name, category: p.category, barcode: p.barcode, qty: p.qty, cost: p.cost, price: p.price, lowAt: p.low_at, trackImei: p.track_imei === 1, imeiLegacy: p.imei_legacy || 0, wholesale: p.wholesale ?? null, minPrice: p.min_price ?? null, notes: p.notes ?? '', active: p.active === 0 ? 0 : 1, unit: p.unit || 'قطعة', units: (() => { try { return p.units ? JSON.parse(p.units) : []; } catch { return []; } })() })).map(trimRow),
        maintProducts: products.results.filter(p => p.maint).map(p => ({ id: p.id, createdAt: p.created_at, name: p.name, category: p.category, barcode: p.barcode, qty: p.qty, cost: p.cost, price: p.price, lowAt: p.low_at, notes: p.notes ?? '', active: p.active === 0 ? 0 : 1 })),
        exchanges: (exRows.results || []).map(x => ({ id: x.id, saleId: x.sale_id, invoiceId: x.invoice_id, backTotal: x.back_total, takeTotal: x.take_total, diff: x.diff, method: x.method || '', note: x.note || '', ts: x.ts })),
        sales: handleBootstrap.probe ? [] : sales.results.map(x => mapSale(x, refunds.results, cashierNames)),
        purchases: purchases.results.map(p => ({
            id: p.id, supplier: p.supplier, ts: p.ts, invNo: p.inv_no == null ? null : p.inv_no, fromMaint: !!p.from_maint, maint: (() => { const ls = lines.results.filter(l => l.purchase_id === p.id); return ls.length > 0 && ls.every(l => maintIds.has(l.product_id)); })(),
            lines: lines.results.filter(l => l.purchase_id === p.id).map(l => ({ productId: l.product_id, name: l.name, qty: l.qty, cost: l.cost, total: l.total, returned: !!l.returned })),
        })),
        services: services.results.map(x => ({ id: x.id, desc: x.descr, customer: x.customer, price: x.price, done: !!x.done, ts: x.ts, cost: x.cost || 0, method: x.method || '' })),
        maintSales: msRows.results.map(x => ({ id: x.id, serviceId: x.service_id, productId: x.product_id, name: x.name || '', qty: x.qty, price: x.price, cost: x.cost, trader: x.trader, ts: x.created_at, invoiceId: x.invoice_id || x.id, invNo: x.inv_no || null, returns: msRetRows.results.filter(q => q.sale_id === x.id).map(q => ({ id: q.id, qty: q.qty, amount: q.amount, disposition: q.disposition, reason: q.reason, ts: q.created_at })) })),
        repairs: repRows.results.map(r => ({ id: r.id, no: r.no, partyId: r.party_id, custId: r.cust_id || '', customer: r.cname, phone: r.phone, device: r.device, deviceId: r.device_id || null, fault: r.fault, specs: r.specs || '', serial: r.serial || '', due: r.due || '', price: r.price == null ? null : r.price, status: r.status, accHas: !!r.acc_has, accText: r.acc_text || '', serviceId: r.service_id || '', notes: r.notes || '', gross: r.gross == null ? null : r.gross, discount: r.discount || 0, paid: r.paid == null ? null : r.paid, payMethod: r.pay_method || '', technician: r.technician || '', warrantyDays: r.warranty_days || 0, deposit: r.deposit || 0, depositMethod: r.deposit_method || '', depositTs: r.deposit_ts || 0, depositRefunded: !!r.deposit_refunded, depositRefundTs: r.deposit_refund_ts || 0, imgs: rpImgRows.results.filter(q => q.repair_id === r.id).map(q => q.seq), adj: adjRows.results.filter(q => q.repair_id === r.id).map(q => ({ id: q.id, kind: q.kind, amount: q.amount, method: q.method || '', reason: q.reason || '', serviceId: q.service_id || '', ts: q.created_at })), ts: r.created_at, upd: r.updated_at, parts: partRows.results.filter(q => q.repair_id === r.id).map(q => ({ id: q.id, productId: q.product_id, name: q.name || '', qty: q.qty, cost: q.cost, price: q.price == null ? 0 : q.price, consumed: q.consumed !== 0, addon: !!q.addon })), returns: retRows.results.filter(q => q.repair_id === r.id).map(q => ({ id: q.id, amount: q.amount, value: q.val == null ? q.amount : q.val, offset: q.offs || 0, reason: q.reason, ts: q.created_at, parts: retPartRows.results.filter(z => z.return_id === q.id).map(z => ({ lineId: z.part_line_id, qty: z.qty, disposition: z.disposition })) })), work: workRows.results.filter(q => q.repair_id === r.id).map(q => ({ id: q.id, descr: q.descr, cost: q.cost, price: q.price, addon: !!q.addon })) })),
        expenses: expenses.results.map(x => ({ id: x.id, label: x.label, amount: x.amount, ts: x.ts, cat: x.cat || '', noCash: !!x.no_cash })),
        categories: categories.results.map(c => ({ id: c.id, name: c.name })),
        maintCategories: (() => { try { const a = JSON.parse(s.maint_cats || '[]'); return Array.isArray(a) ? a.filter(x => typeof x === 'string') : []; } catch (e) { return []; } })(),
        customers: parties.results.filter(p => p.kind === 'customer').map(p => ({ id: p.id, name: p.name, phone: p.phone || '', noCredit: !!(p.no_credit), createdAt: p.created_at })).map(trimRow),
        suppliers: parties.results.filter(p => p.kind === 'supplier').map(p => ({ id: p.id, name: p.name, createdAt: p.created_at })).map(trimRow),
        debts: debts.results.map(d => ({ id: d.id, customer: d.customer, total: d.total, paid: d.paid, ts: d.ts, saleId: d.sale_id })),
        payments: payments.results.map(p => ({ id: p.id, debtId: p.debt_id, saleId: p.sale_id || null, customer: p.customer, amount: p.amount, ts: p.ts, wallet: p.wallet === 'vodafone' ? 'vodafone' : (p.wallet === 'ip' ? 'ip' : 'cash') })),
        saleReturns: saleRetRows.results.map(r => ({ saleId: r.sale_id, qty: r.qty, amount: r.amount, ts: r.ts, credit: !!r.credit })),
        settings: settingsState(s, env),
    };
    // IMEI devices (group 1): every role that can see products gets them, because selling a phone means picking the unit.
    state.imeiDevices = devRows.results.map(d => ({ id: d.id, productId: d.product_id, product: d.pname || '', imei1: d.imei1, imei2: d.imei2 || '', color: d.color || '', storage: d.storage || '', cond: d.cond || 'new', status: d.status, saleId: d.sale_id || null, repairId: d.repair_id || null, notes: d.notes || '', createdAt: d.created_at, updatedAt: d.updated_at, soldAt: d.sold_at || null, warrantyMonths: d.warranty_months || 0, warrantyUntil: d.warranty_until || null, customer: d.customer || '', claimStatus: d.claim_status || '', cost: d.cost == null ? null : Number(d.cost) }));
    state.warrantyCfg = warrantyCfgFrom(s.warranty_cfg);
    try {
        await ensureInstSchema(env);
        const ipR = await env.DB.prepare('SELECT * FROM inst_plans ORDER BY created_at DESC LIMIT 500').all();
        const iiR = await env.DB.prepare('SELECT * FROM inst_items ORDER BY plan_id, no').all();
        await ensureStockSchema(env);
        await stockReconcile(env);
        state.warehouses = (await env.DB.prepare('SELECT * FROM warehouses WHERE active = 1 ORDER BY is_default DESC, created_at').all()).results.map(x => ({ id: x.id, name: x.name, isDefault: !!x.is_default }));
        try {
            await ensureBranchSchema(env);
            const q = async (sql) => { try { return (await env.DB.prepare(sql).all()).results; } catch (e) { return []; } };
            const brs = await q('SELECT * FROM branches ORDER BY created_at');
            const bu = await q('SELECT id, display_name AS name, branch_id FROM users WHERE branch_id IS NOT NULL');
            const bw = await q('SELECT id, name, branch_id FROM warehouses WHERE branch_id IS NOT NULL');
            const bk = await q('SELECT id, name, branch_id FROM bank_boxes WHERE branch_id IS NOT NULL');
            state.branches = brs.map(x => ({ id: x.id, name: x.name, phone: x.phone || '', address: x.address || '', active: !!x.active, users: [], warehouses: [], banks: [], boxes: [] }));
            const bm = new Map(state.branches.map(x => [x.id, x]));
            for (const r of bu) { const o = bm.get(r.branch_id); if (o) o.users.push(r.id); }
            for (const r of bw) { const o = bm.get(r.branch_id); if (o) o.warehouses.push(r.id); }
            for (const r of bk) { const o = bm.get(r.branch_id); if (o) o.banks.push(r.id); }
            const ubm = new Map((await q('SELECT id, branch_id FROM users WHERE branch_id IS NOT NULL')).map(r => [r.id, r.branch_id]));
            for (const s of (state.sales || [])) s.branchId = ubm.get(s.createdBy) || '';
            const bx = await q('SELECT box, branch_id FROM box_branch');
            for (const r of bx) { const o = bm.get(r.branch_id); if (o) { o.boxes = o.boxes || []; o.boxes.push(r.box); } }
            state.branchPick = {
                users: await q("SELECT id, display_name AS name FROM users ORDER BY created_at"),
                warehouses: await q('SELECT id, name FROM warehouses WHERE active = 1 ORDER BY is_default DESC, created_at'),
                banks: await q('SELECT id, name FROM bank_boxes WHERE active = 1 ORDER BY created_at'),
                boxes: [{ id: 'main', name: 'الصندوق (كاش)' }, { id: 'wallets', name: 'محفظة فودافون كاش' }],
            };
        } catch (e) { state.branches = []; state.branchPick = { users: [], warehouses: [], banks: [] }; }
        state.stockQty = (await env.DB.prepare('SELECT * FROM stock_qty').all()).results.map(x => ({ productId: x.product_id, warehouseId: x.warehouse_id, qty: x.qty }));
        state.stockMoves = (await env.DB.prepare('SELECT * FROM stock_moves ORDER BY ts DESC LIMIT 800').all()).results.map(x => ({ id: x.id, productId: x.product_id, warehouseId: x.warehouse_id, delta: x.delta, after: x.qty_after, kind: x.kind, reason: x.reason || '', note: x.note || '', ts: x.ts }));
        state.stockReserves = (await env.DB.prepare('SELECT * FROM stock_reserves WHERE released_ts IS NULL ORDER BY ts DESC LIMIT 300').all()).results.map(x => ({ id: x.id, productId: x.product_id, customer: x.customer, qty: x.qty, note: x.note || '', ts: x.ts }));
        state.stockCounts = (await env.DB.prepare("SELECT * FROM stock_counts WHERE status = 'pending' ORDER BY ts DESC LIMIT 200").all()).results.map(x => ({ id: x.id, warehouseId: x.warehouse_id, productId: x.product_id, book: x.book_qty, actual: x.actual_qty, diff: x.diff, note: x.note || '', ts: x.ts }));
        state.stockLosses = (await env.DB.prepare('SELECT * FROM stock_losses ORDER BY ts DESC LIMIT 200').all()).results.map(x => ({ id: x.id, productId: x.product_id, qty: x.qty, cost: x.cost, kind: x.kind, ts: x.ts }));
        state.priceHistory = (await env.DB.prepare('SELECT * FROM price_history ORDER BY ts DESC LIMIT 300').all()).results.map(x => ({ id: x.id, productId: x.product_id, oldCost: x.old_cost, newCost: x.new_cost, oldPrice: x.old_price, newPrice: x.new_price, ts: x.ts }));
        state.acctCfg = await accCfg(env);
        state.discMax = await cashierDiscMax(env);
        try { await ensureTotpSchema(env); const t2 = await env.DB.prepare('SELECT enabled FROM totp WHERE user_id = ?').bind(user.id).first(); state.totpOn = !!(t2 && t2.enabled); } catch (e) { state.totpOn = false; }
        // (Dec 12) النسخة اليومية اتشالت من هنا: محل فيه مليون صف كان بيفضل واقف على
        // «بنجهّز الشاشة» لأن النسخة بتتبني في نفس الطلب. الهوست بينادي /api/__auto-backup في الخلفية.
        try {
            await ensureBackupSchema(env);
            state.backups = (await env.DB.prepare('SELECT id, ts, kind, size FROM backups ORDER BY ts DESC LIMIT 20').all()).results.map(r => ({ id: r.id, ts: r.ts, kind: r.kind, size: r.size }));
        } catch (e) { state.backups = []; }
        await ensureAccSchema(env);
        state.expenseCats = (await env.DB.prepare('SELECT * FROM expense_cats ORDER BY ts').all()).results.map(c => c.name);
        state.bankBoxes = (await env.DB.prepare('SELECT * FROM bank_boxes WHERE active = 1 ORDER BY created_at').all()).results.map(x => ({ id: x.id, name: x.name, opening: x.opening }));
        state.bankEntries = (await env.DB.prepare('SELECT * FROM box_entries ORDER BY ts DESC LIMIT 500').all()).results.map(x => ({ id: x.id, boxId: x.box_id, kind: x.kind, amount: x.amount, note: x.note || '', ts: x.ts }));
        state.cashCloses = (await env.DB.prepare('SELECT * FROM cash_closes ORDER BY ts DESC LIMIT 200').all()).results.map(x => ({ id: x.id, box: x.box, day: x.day, book: x.book, actual: x.actual, diff: x.diff, note: x.note || '', ts: x.ts }));
        state.capitalMoves = (await env.DB.prepare('SELECT * FROM capital_moves ORDER BY ts DESC LIMIT 300').all()).results.map(x => ({ id: x.id, kind: x.kind, amount: x.amount, note: x.note || '', ts: x.ts }));
        state.instCfg = await instCfg(env);
        const ifR = await env.DB.prepare('SELECT * FROM inst_fees ORDER BY ts DESC LIMIT 500').all();
        state.instFees = (ifR.results || []).map(f => ({ id: f.id, planId: f.plan_id, no: f.item_no, customer: f.customer, amount: f.amount, ts: f.ts }));
        state.instPlans = (ipR.results || []).map(p => ({ id: p.id, saleId: p.sale_id, debtId: p.debt_id || '', customer: p.customer, total: p.total, months: p.months, interest: p.interest, late: p.late, startTs: p.start_ts, note: p.note || '', ts: p.created_at, items: (iiR.results || []).filter(i => i.plan_id === p.id).map(i => ({ no: i.no, dueTs: i.due_ts, amount: i.amount, paidAmount: i.paid_amount, paidTs: i.paid_ts || null })) }));
    } catch (e) { state.instPlans = []; state.instFees = []; state.instCfg = INST_DEFAULT; }
    try { const sd = await env.DB.prepare("SELECT purchase_id, due FROM supplier_credit WHERE due IS NOT NULL AND due <> ''").all().catch(() => ({ results: [] })); state.supplierDue = Object.fromEntries((sd.results || []).map(x => [x.purchase_id, x.due])); } catch (e) { state.supplierDue = {}; }
    try { let wt; try { wt = await env.DB.prepare('SELECT id, account, amount, note, invoice_id, payment_id, ts FROM wallet_transfers ORDER BY ts DESC LIMIT 1000').all(); } catch (e0) { wt = await env.DB.prepare('SELECT id, account, amount, note, ts FROM wallet_transfers ORDER BY ts DESC LIMIT 1000').all(); } state.walletTransfers = (wt.results || []).map(x => ({ id: x.id, account: x.account, amount: x.amount, note: x.note, invoiceId: x.invoice_id || '', paymentId: x.payment_id || '', ts: x.ts })); } catch (e) { state.walletTransfers = []; }
    try { const nr = await env.DB.prepare('SELECT repair_id, ts FROM repair_notices ORDER BY ts DESC LIMIT 500').all(); state.repairNotices = nr.results.map(x => ({ repairId: x.repair_id, ts: x.ts })); } catch (e) { state.repairNotices = []; }
    try { const sp = await env.DB.prepare('SELECT id, invoice_id, method, amount, ts FROM sale_pays ORDER BY ts DESC LIMIT 2000').all(); state.salePays = sp.results.map(x => ({ id: x.id, invoiceId: x.invoice_id, method: x.method, amount: x.amount, ts: x.ts })); } catch (e) { state.salePays = []; }
    { const cnt = new Map();
      for (const d of state.imeiDevices) if (d.status !== 'sold') cnt.set(d.productId, (cnt.get(d.productId) || 0) + 1);
      for (const p of state.products) if (p.trackImei) p.qty = (cnt.get(p.id) || 0) + Number(p.imeiLegacy || 0); }
    // Employees / presence payload: manager+ only; devices and security events owner-only.
    if (MANAGER_UP.includes(user.role)) {
        const [emps, att, adj, wo, ea, wtr, dlk, sv, cm, av, rp, bx, devs, evs, pres, subsR] = rest;
        state.employees = emps.results.map(e => ({ id: e.id, name: e.name, phone: e.phone, monthlySalary: e.monthly_salary, active: !!e.active, notes: e.notes, userId: e.user_id, createdAt: e.created_at }));
        state.attendance = att.results.map(a => ({ id: a.id, employeeId: a.employee_id, action: a.action, ts: a.ts, note: a.note }));
        state.adjustments = adj.results.map(a => ({ id: a.id, employeeId: a.employee_id, kind: a.kind, amount: a.amount, reason: a.reason, ts: a.ts }));
        { const g = wtr.results; const sm = k => g.filter(x => !!x.m === k).reduce((a, x) => ({ count: a.count + x.c, total: a.total + x.s }), { count: 0, total: 0 }); const o = sm(false), m = sm(true); state.writeoffTotal = { count: o.count + m.count, total: o.total + m.total }; state.writeoffMaintTotal = m; state.writeoffOrdTotal = o; }
        state.writeoffs = wo.results.map(w => ({ id: w.id, productId: w.product_id, name: w.name, qty: w.qty, unitCost: w.unit_cost, total: w.total, reason: w.reason, ts: w.ts, maint: !!w.maint }));
        { state.deptLinks = dlk.results.map(x => ({ kind: x.ref_kind, id: x.ref_id, account: x.account })); }
        { state.svc = sv.results.map(x => ({ id: x.id, kind: x.kind, name: x.name, amount: x.amount, cost: x.cost, fee: x.fee || 0, note: x.note, extra: x.extra || '', ts: x.ts })); }
        { state.cashIns = cm.results.map(c => ({ id: c.id, wallet: c.wallet, amount: c.amount, note: c.note, ts: c.ts })); }
        { state.boxMoves = bx.results.map(x => ({ id: x.id, box: x.box, kind: x.kind, amount: x.amount, note: x.note, ts: x.ts })); }
        { state.advances = av.results.map(a => ({ id: a.id, kind: a.kind, person: a.person, employeeId: a.employee_id, amount: a.amount, note: a.note, ts: a.ts,
              repayments: rp.results.filter(r => r.advance_id === a.id).map(r => ({ id: r.id, amount: r.amount, ts: r.ts })) })); }
        state.empAudit = ea.results.map(a => ({ id: a.id, employeeId: a.employee_id, kind: a.kind, detail: a.detail, ts: a.ts }));
        if (user.role === 'owner') {
            state.devices = devs.results.map(d => ({ id: d.id, label: d.label, userName: d.display_name || null, approved: !!d.approved, createdAt: d.created_at, lastSeen: d.last_seen }));
            await settleAbsences(env).catch(() => null);
            await ensureDevBind(env); await ensureDevLogin(env); await ensureBlockSchema(env);
            // Independent reads run together (was 12 one-after-another round trips).
            const gs = (k) => env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(k).first('value').catch(() => null);
            const rd = (q, ...b) => env.DB.prepare(q).bind(...b).all();
            const rdc = (q) => env.DB.prepare(q).all().catch(() => ({ results: [] }));
            const [gAuto, gFrom, gRest, amR, arR, aeR, edR, alR, pendR, dlR, blR] = await Promise.all([
                gs('absence_auto'), gs('absence_from'), gs('absence_rest'),
                rdc('SELECT employee_id, day, status, amount FROM absence_marks ORDER BY day DESC LIMIT 100'),
                rdc('SELECT employee_id, rest FROM absence_rest'),
                rdc('SELECT employee_id, day, reason, ts FROM absence_exceptions ORDER BY day DESC LIMIT 200'),
                rd('SELECT user_id, status FROM emp_device'),
                rd("SELECT id, detail, ts FROM security_events WHERE kind = 'device_alert' AND ts > ? ORDER BY ts DESC LIMIT 5", now() - 30 * 60000),
                rd('SELECT id FROM devices WHERE approved = 0'),
                rd('SELECT l.user_id, l.device_id, l.status, l.first_ts, l.last_ts, l.n, d.label FROM dev_login l LEFT JOIN devices d ON d.id = l.device_id ORDER BY l.last_ts DESC LIMIT 300'),
                rd('SELECT user_id, until, kind FROM user_block')]);
            state.absencePolicy = { enabled: gAuto === '1', from: gFrom || '', rest: gRest == null ? null : String(gRest).split(',').filter(x => x !== '').map(Number) };
            state.absenceBlocked = [];
            state.absenceMarks = amR.results.map(x => ({ employeeId: x.employee_id, day: x.day, status: x.status, amount: x.amount }));
            state.absenceRest = Object.fromEntries(arR.results.map(x => [x.employee_id, String(x.rest).split(',').filter(y => y !== '').map(Number)]));
            state.absenceExceptions = aeR.results.map(x => ({ employeeId: x.employee_id, day: x.day, reason: x.reason || '', ts: x.ts }));
            state.empDevices = edR.results.map(x => ({ userId: x.user_id, status: x.status }));
            const rawAl = alR.results.map(e => ({ id: e.id, det: e.detail, userId: String(e.detail).split('|')[0].slice(4), name: String(e.detail).split('|').slice(2).join('|'), ts: e.ts }));
            { const pendIds = new Set(pendR.results.map(x => x.id)); state.deviceAlerts = rawAl.filter(x => { const d = (String(x.det).split('|')[1] || '').slice(4); return pendIds.has(d); }).map(({ det, ...x }) => x); }
            state.devLogins = dlR.results.map(x => ({ userId: x.user_id, deviceId: x.device_id, status: x.status, firstTs: x.first_ts, lastTs: x.last_ts, n: x.n, label: String(x.label || '').slice(0, 60) }));
            state.accountBlocks = blR.results.filter(b => b.until == null || b.until > now()).map(b => ({ userId: b.user_id, until: b.until, kind: 'temp' }));
            state.securityEvents = evs.results.map(e => ({ id: e.id, kind: e.kind, detail: e.detail, ts: e.ts }));
            state.presence = pres.results.map(r => ({ userId: r.id, name: r.display_name, role: r.role, lastSeen: r.last_seen || null }));
            state.pushSubs = (subsR.results[0] && subsR.results[0].c) || 0;
        }
    }
    { state.maintFunds = maintFundRows.results.map(x => ({ id: x.id, amount: x.amount, note: x.note || '', ts: x.ts })); } // every role: the maintenance safe tab shows the true balance to cashiers too
    { const t = now(); const rows = stopRows.results;
      const mine = rows.find(r => r.user_id === user.id); state.myStop = mine ? { reason: mine.reason, until: mine.until_ts } : null;
      if (isOwner) state.stops = rows.map(r => ({ userId: r.user_id, reason: r.reason, until: r.until_ts })); }
    { const sc = scRows, sp = spRows, od = odRows;
      state.supplierOldDebts = od.results.map(x => ({ id: x.id, supplier: x.supplier, amount: x.amount, note: x.note || '', ts: x.ts }));
      state.supplierCredits = sc.results.map(x => x.purchase_id);
      state.supplierPayments = sp.results.map(x => ({ id: x.id, purchaseId: x.purchase_id, supplier: x.supplier, amount: x.amount, wallet: x.wallet === 'vodafone' ? 'vodafone' : 'cash', ts: x.ts })); }
    { const tk = await loadTasks(env, user, { rows: taskRows.results, dn: taskDoneRows.results, users: userRows.results }); state.tasks = tk.tasks; state.taskStaff = tk.taskStaff; }
    // Cost privacy (user 23:32): purchase cost and margin are for owner/manager only. Other roles never receive any cost figure; the only hint they get is
    // `priceBlocked` (catalog price is below cost, so the product cannot be sold). Server-side sale checks still use the stored cost.
    Object.assign(state, await workDayState(env, user));
    const permsRow = user.role !== 'owner' ? await getPerms(env, user) : null;
    if ((COST_STRIP_FOR_STAFF || (permsRow && permsRow.data && permsRow.data.hideCost === true)) && !MANAGER_UP.includes(user.role)) {
        const strip = (p) => { p.priceBlocked = p.cost != null && p.price != null && p.price < p.cost; p.cost = null; p.wholesale = null; p.minPrice = null; return p; };
        state.products.forEach(strip); (state.maintProducts || []).forEach(strip);
        state.sales.forEach(x => { x.cost = null; });
        state.services.forEach(x => { x.cost = null; });
        (state.maintSales || []).forEach(x => { x.cost = null; });
        (state.repairs || []).forEach(r => (r.parts || []).forEach(q => { q.cost = null; }));
        state.purchases = [];
        state.costHidden = true;
    }
    if (permsRow && permsRow.view && permsRow.view.employees === true && permsRow.sections && permsRow.sections.employees !== false && !MANAGER_UP.includes(user.role)) {
        // View-only employees: team list, attendance and deductions records. No accounts, devices, security events or lock data.
        await ensureEmpSchema(env);
        const [e1, a1, j1] = await env.DB.batch([env.DB.prepare('SELECT * FROM employees ORDER BY created_at'), env.DB.prepare("SELECT * FROM attendance WHERE employee_id <> 'owner' ORDER BY ts DESC LIMIT 500"), env.DB.prepare('SELECT * FROM adjustments ORDER BY ts DESC LIMIT 500')]);
        state.employees = e1.results.map(e => ({ id: e.id, name: e.name, phone: e.phone, monthlySalary: e.monthly_salary, active: !!e.active, notes: e.notes, userId: e.user_id, createdAt: e.created_at }));
        state.attendance = a1.results.map(a => ({ id: a.id, employeeId: a.employee_id, action: a.action, ts: a.ts, note: a.note }));
        state.adjustments = j1.results.map(a => ({ id: a.id, employeeId: a.employee_id, kind: a.kind, amount: a.amount, reason: a.reason, ts: a.ts }));
    }
    if (user.role !== 'owner') applyPermsToState(state, permsRow, user.role);
    // نوع الاشتراك اللي بيتكتب في التاج: بيتقرا من الإعدادات (plan)، ولو مش متسجل بيفضل «مدى الحياة» زي ما الحساب ده كان دايماً.
    const planKey = String(s.plan || 'life');
    const sub = { plan: planKey, planAr: planKey === 'life' ? 'مدى الحياة' : String(s.plan_label || planKey), status: 'active', valid: true, expires: s.plan_expires || null };
    const bootBody = JSON.stringify({ ok: true, user: { id: user.id, name: user.display_name, role: user.role, theme: s['theme_u_' + user.id] || '', sub }, state });
    if (bootKey) {
        try {
            // بنقرا العدّاد والبصمة بعد البناء، عشان اللي بيتكتب يطابق اللي الطلب الجاي هيقراه.
            const revA = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || '0');
            const sigA = await reportSig(env);
            await reportCachePut(env, bootKey, revA, sigA, bootBody);
        } catch (e) { }
    }
    return new Response(bootBody, { headers: { 'content-type': 'application/json; charset=utf-8', 'x-boot-cache': bootKey ? 'miss' : 'none' } });
}

async function ensureParty(env, kind, name, batch) {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    batch.push(env.DB.prepare('INSERT OR IGNORE INTO parties (id, kind, name, created_at) VALUES (?,?,?,?)')
        .bind(newId(), kind, trimmed, now()));
}

// POST /api/products
// Additive, nullable product columns (no existing data touched). Safe to re-run: duplicate-column errors are ignored.
let prodColsDone = false;
async function ensureProdCols(env) {
    if (prodColsDone) return;
    for (const ddl of ['ALTER TABLE products ADD COLUMN wholesale INTEGER', 'ALTER TABLE products ADD COLUMN min_price INTEGER', 'ALTER TABLE products ADD COLUMN notes TEXT', 'ALTER TABLE products ADD COLUMN active INTEGER DEFAULT 1', 'ALTER TABLE products ADD COLUMN unit TEXT', 'ALTER TABLE products ADD COLUMN units TEXT', 'ALTER TABLE products ADD COLUMN maint INTEGER NOT NULL DEFAULT 0']) {
        try { await env.DB.prepare(ddl).run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    }
    prodColsDone = true;
}
let imgTblDone = false;
async function ensureImgTable(env) {
    if (imgTblDone) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS product_images (product_id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER)').run();
    imgTblDone = true;
}
const IMG_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/;
// Printing was removed on Dec 7 2026 (Eslam): the printer app, its routes and its tables are gone for good.
// An install that still carries the old print tables loses them on the next boot; nothing reads or writes them.
let noPrintDone = false;
async function ensureNoPrintTables(env) {
    if (noPrintDone) return;
    for (const t of ['print_devices', 'print_sessions', 'print_attempts']) { try { await env.DB.prepare('DROP TABLE IF EXISTS ' + t).run(); } catch (e) { } }
    noPrintDone = true;
}
async function handleProductImage(req, env) {
    const id = new URL(req.url).searchParams.get('id') || '';
    let row = null;
    try { row = await env.DB.prepare('SELECT data FROM product_images WHERE product_id = ?').bind(id).first(); } catch { row = null; }
    if (!row) return new Response('', { status: 404 });
    const bin = Uint8Array.from(atob(row.data.slice(row.data.indexOf(',') + 1)), c => c.charCodeAt(0));
    return new Response(bin, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
}
// ---------- Group 9 item 1 (Dec 7 2026): photos of the device taken before the repair ----------
// Same convention as product_images (small JPEG data URL), but up to 3 per order, kept as evidence of the
// device's condition at intake. seq 1..3, appended never overwritten.
let repImgDone = false;
const REP_IMG_MAX = 3;
const REP_IMG_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/;
async function ensureRepairImgTable(env) {
    if (repImgDone) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS repair_images (repair_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, created_at INTEGER, PRIMARY KEY (repair_id, seq))').run();
    repImgDone = true;
}
async function repImgSave(env, repairId, images, t) {
    const list = (Array.isArray(images) ? images : []).filter(x => typeof x === 'string' && REP_IMG_RE.test(x) && x.length <= 90000).slice(0, REP_IMG_MAX);
    if (!list.length) return 0;
    const have = (await env.DB.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM repair_images WHERE repair_id = ?').bind(repairId).first()).m || 0;
    const room = Math.max(0, REP_IMG_MAX - have);
    const take = list.slice(0, room);
    if (!take.length) return 0;
    await env.DB.batch(take.map((d, i) => env.DB.prepare('INSERT OR REPLACE INTO repair_images (repair_id, seq, data, created_at) VALUES (?,?,?,?)').bind(repairId, have + i + 1, d, t)));
    return take.length;
}
async function handleRepairImage(req, env) {
    const u = new URL(req.url), id = u.searchParams.get('id') || '', n = Number(u.searchParams.get('n') || 0);
    let row = null;
    try { row = await env.DB.prepare('SELECT data FROM repair_images WHERE repair_id = ? AND seq = ?').bind(id, n).first(); } catch { row = null; }
    if (!row) return new Response('', { status: 404 });
    const bin = Uint8Array.from(atob(row.data.slice(row.data.indexOf(',') + 1)), c => c.charCodeAt(0));
    return new Response(bin, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
}
// POST /api/repairs/images {id, images:[dataURL]} — add photos to an existing order.
async function handleRepairImagesAdd(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env); await ensureRepairImgTable(env);
    const b = await req.json().catch(() => ({}));
    const r = await env.DB.prepare('SELECT id FROM repairs WHERE id = ?').bind(String(b.id || '')).first();
    if (!r) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    const have = (await env.DB.prepare('SELECT COUNT(*) AS c FROM repair_images WHERE repair_id = ?').bind(r.id).first()).c || 0;
    if (have >= REP_IMG_MAX) return json({ ok: false, error: 'الطلب فيه ' + REP_IMG_MAX + ' صور خلاص. شيل واحدة الأول لو عايز تبدّلها.' }, 400);
    const n = await repImgSave(env, r.id, b.images, now());
    if (!n) return json({ ok: false, error: 'الصور ما وصلتش صح. جرّب تاني.' }, 400);
    return json({ ok: true, added: n });
}
// ---------- IMEI device registry (group 1, Dec 7 2026) ----------
// A phone product stays exactly as it is (stock line, reports, purchases). Each physical unit is a row in
// `imei_devices`, linked to that product, carrying its own IMEI, condition and status plus a movement history.
// For a tracked product (products.track_imei = 1) the stock number is the count of its imei_devices that are not sold,
// so a sold phone leaves the shelf count and a returned one comes back, without touching any other screen.
const DEV_STATUSES = ['available', 'reserved', 'sold', 'returned', 'maint'];
const DEV_CONDS = ['new', 'used', 'refurb'];
const DEV_AR = { available: 'متاح', reserved: 'محجوز', sold: 'مباع', returned: 'مرتجع', maint: 'تحت الصيانة', new: 'جديد', used: 'مستعمل', refurb: 'مجدد' };
const DEV_KIND_AR = { in: 'دخل المخزن', sale: 'اتبيع', return: 'رجع للمخزن', reserve: 'اتحجز', unreserve: 'الحجز اتلغى', maint_in: 'دخل الصيانة', maint_out: 'خرج من الصيانة', status: 'تغيير حالة', edit: 'تعديل بيانات', remove: 'اتمسح من السجل' };
let devSchemaDone = false;
async function ensureDeviceSchema(env) {
    if (devSchemaDone) return;
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS imei_devices (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, imei1 TEXT NOT NULL, imei2 TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '', storage TEXT NOT NULL DEFAULT '', cond TEXT NOT NULL DEFAULT 'new', status TEXT NOT NULL DEFAULT 'available', purchase_id TEXT, sale_id TEXT, repair_id TEXT, notes TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, created_by TEXT)").run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS imei_device_events (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, kind TEXT NOT NULL, from_status TEXT, to_status TEXT, note TEXT, ref TEXT, ts INTEGER NOT NULL, by_user TEXT)').run();
    await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS uniq_dev_imei1 ON imei_devices(imei1)').run();
    await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS uniq_dev_imei2 ON imei_devices(imei2) WHERE imei2 <> ''").run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_dev_product ON imei_devices(product_id)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_devev ON imei_device_events(device_id, ts)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS warranty_claims (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, sale_id TEXT, product_id TEXT, customer TEXT, kind TEXT NOT NULL, status TEXT NOT NULL, note TEXT, new_device_id TEXT, created_at INTEGER NOT NULL, created_by TEXT, closed_at INTEGER)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_wclaims ON warranty_claims(device_id, created_at)').run();
    for (const ddl of ['ALTER TABLE products ADD COLUMN track_imei INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE sales ADD COLUMN device_id TEXT', 'ALTER TABLE products ADD COLUMN imei_legacy INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE imei_devices ADD COLUMN cost INTEGER', 'ALTER TABLE imei_devices ADD COLUMN sold_at INTEGER', 'ALTER TABLE imei_devices ADD COLUMN warranty_months INTEGER', 'ALTER TABLE imei_devices ADD COLUMN warranty_until INTEGER', 'ALTER TABLE imei_devices ADD COLUMN customer TEXT', 'ALTER TABLE imei_devices ADD COLUMN claim_status TEXT']) {
        try { await env.DB.prepare(ddl).run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    }
    // repairs is created lazily by its own screen; if it is not there yet the repair screen adds the column itself.
    try { await env.DB.prepare('ALTER TABLE repairs ADD COLUMN device_id TEXT').run(); } catch (e) { if (!/duplicate column|no such table/i.test(String(e && e.message))) throw e; }
    devSchemaDone = true;
}
// Installments (group 3): an internal plan on a credit invoice. Nothing external, no finance company.
let instSchemaDone = false;
const INST_DEFAULT = { interest: 0, late: 0, maxMonths: 12 };
function instCfgFrom(v) {
    let o = {}; try { o = JSON.parse(v || '{}'); } catch (e) { o = {}; }
    const out = { ...INST_DEFAULT };
    const n = (k, lo, hi) => { const x = Number(o[k]); return Number.isFinite(x) && x >= lo && x <= hi ? Math.round(x) : null; };
    const i = n('interest', 0, 100); if (i != null) out.interest = i;
    const l = n('late', 0, 100000000); if (l != null) out.late = l;
    const m = n('maxMonths', 1, 120); if (m != null) out.maxMonths = m;
    return out;
}
async function instCfg(env) {
    const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'inst_cfg'").first('value').catch(() => null);
    return instCfgFrom(r);
}
async function ensureInstSchema(env) {
    if (instSchemaDone) return;
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS inst_plans (id TEXT PRIMARY KEY, sale_id TEXT NOT NULL, debt_id TEXT, customer TEXT NOT NULL DEFAULT '', total INTEGER NOT NULL, months INTEGER NOT NULL, interest INTEGER NOT NULL DEFAULT 0, late INTEGER NOT NULL DEFAULT 0, start_ts INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, created_by TEXT)").run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS inst_items (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, no INTEGER NOT NULL, due_ts INTEGER NOT NULL, amount INTEGER NOT NULL, paid_amount INTEGER NOT NULL DEFAULT 0, paid_ts INTEGER, payment_id TEXT)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_inst_items ON inst_items(plan_id, no)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_inst_plans ON inst_plans(sale_id)').run();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS inst_fees (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, item_no INTEGER NOT NULL, customer TEXT NOT NULL DEFAULT '', amount INTEGER NOT NULL, ts INTEGER NOT NULL, by_user TEXT)").run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_inst_fees ON inst_fees(ts)').run();
    try { await env.DB.prepare('ALTER TABLE parties ADD COLUMN no_credit INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    instSchemaDone = true;
}
// Inventory (group 5): more than one warehouse, transfers, stock counts, a full movement log, reservations,
// price history, valuation at cost and losses. products.qty stays the shop-wide total (every old screen keeps working);
// stock_qty holds the per-warehouse split and is reconciled to the total on every boot.
const STOCK_DEFAULT_WH = 'المخزن الرئيسي';
let stockSchemaDone = false;
async function ensureStockSchema(env) {
    if (stockSchemaDone) return;
    await env.DB.batch([
        env.DB.prepare("CREATE TABLE IF NOT EXISTS warehouses (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, is_default INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS stock_qty (product_id TEXT NOT NULL, warehouse_id TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (product_id, warehouse_id))"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS stock_moves (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, warehouse_id TEXT NOT NULL, delta INTEGER NOT NULL, qty_after INTEGER NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', ref TEXT, note TEXT, ts INTEGER NOT NULL, by_user TEXT)"),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_stock_moves ON stock_moves(product_id, ts)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS stock_reserves (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, customer TEXT NOT NULL DEFAULT '', qty INTEGER NOT NULL, note TEXT, ts INTEGER NOT NULL, by_user TEXT, released_ts INTEGER)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS price_history (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, old_cost INTEGER, new_cost INTEGER, old_price INTEGER, new_price INTEGER, ts INTEGER NOT NULL, by_user TEXT)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS stock_counts (id TEXT PRIMARY KEY, warehouse_id TEXT NOT NULL, product_id TEXT NOT NULL, book_qty INTEGER NOT NULL, actual_qty INTEGER NOT NULL, diff INTEGER NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'pending', ts INTEGER NOT NULL, by_user TEXT, approved_ts INTEGER, approved_by TEXT)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS stock_losses (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, warehouse_id TEXT NOT NULL, qty INTEGER NOT NULL, cost INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'loss', note TEXT, ts INTEGER NOT NULL, by_user TEXT)"),
    ]);
    const ts = now();
    await env.DB.prepare('INSERT OR IGNORE INTO warehouses (id, name, is_default, active, created_at) VALUES (?,?,1,1,?)').bind('wh-main', STOCK_DEFAULT_WH, ts).run();
    // Every quantity that exists today moves onto the main warehouse so no product is left without one.
    await env.DB.prepare("INSERT OR IGNORE INTO stock_qty (product_id, warehouse_id, qty) SELECT id, 'wh-main', qty FROM products").run();
    stockSchemaDone = true;
}
async function defaultWarehouseId(env) {
    await ensureStockSchema(env);
    const r = await env.DB.prepare('SELECT id FROM warehouses WHERE is_default = 1 LIMIT 1').first();
    return r ? r.id : 'wh-main';
}
// Keeps the per-warehouse split and the shop-wide total in step, and writes the movement with the balance after it.
async function stockApply(env, o) {
    await ensureStockSchema(env);
    const wh = o.warehouseId || await defaultWarehouseId(env);
    const cur = await env.DB.prepare('SELECT qty FROM stock_qty WHERE product_id = ? AND warehouse_id = ?').bind(o.productId, wh).first();
    const before = cur ? cur.qty : 0;
    const after = before + Number(o.delta || 0);
    await env.DB.prepare('INSERT INTO stock_qty (product_id, warehouse_id, qty) VALUES (?,?,?) ON CONFLICT(product_id, warehouse_id) DO UPDATE SET qty = excluded.qty').bind(o.productId, wh, after).run();
    await env.DB.prepare('UPDATE products SET qty = (SELECT COALESCE(SUM(qty),0) FROM stock_qty WHERE product_id = ?) WHERE id = ?').bind(o.productId, o.productId).run();
    await env.DB.prepare('INSERT INTO stock_moves (id, product_id, warehouse_id, delta, qty_after, kind, reason, ref, note, ts, by_user) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .bind(uid(), o.productId, wh, Number(o.delta || 0), after, o.kind || 'other', String(o.reason || '').slice(0, 40), o.ref || null, String(o.note || '').slice(0, 200), o.ts || now(), o.userId || null).run();
    return after;
}
// After a sale, a purchase, a return or a write-off changed products.qty, the split is brought to the same number and the
// movement is written with its reason, the person and the balance after it.
async function stockSyncProduct(env, productId, kind, reason, ref, userId) {
    if (!productId) return;
    await ensureStockSchema(env);
    const wh = await defaultWarehouseId(env);
    const p = await env.DB.prepare('SELECT qty FROM products WHERE id = ?').bind(productId).first();
    if (!p) return;
    const s = await env.DB.prepare('SELECT COALESCE(SUM(qty),0) AS n FROM stock_qty WHERE product_id = ?').bind(productId).first();
    const d = (p.qty || 0) - (s ? s.n : 0);
    if (!d) return;
    await stockApply(env, { productId, warehouseId: wh, delta: d, kind, reason, ref, userId });
}
// Same as stockSyncProduct but for every product whose total moved (a maintenance part, an edited invoice): each change
// lands in the log with its own reason instead of being corrected quietly.
async function stockSyncAll(env, kind, reason, userId) {
    await ensureStockSchema(env);
    const wh = await defaultWarehouseId(env);
    const rows = await env.DB.prepare('SELECT p.id, p.qty, COALESCE((SELECT SUM(qty) FROM stock_qty q WHERE q.product_id = p.id), 0) AS split FROM products p').all();
    for (const r of (rows.results || [])) {
        const d = (r.qty || 0) - (r.split || 0);
        if (d) await stockApply(env, { productId: r.id, warehouseId: wh, delta: d, kind, reason, userId });
    }
}
// The split must always add up to the shop total: anything that drifted lands on the main warehouse.
async function stockReconcile(env) {
    await ensureStockSchema(env);
    const wh = await defaultWarehouseId(env);
    await env.DB.prepare("INSERT OR IGNORE INTO stock_qty (product_id, warehouse_id, qty) SELECT id, ?, qty FROM products").bind(wh).run();
    const rows = await env.DB.prepare('SELECT p.id, p.qty, COALESCE((SELECT SUM(qty) FROM stock_qty q WHERE q.product_id = p.id), 0) AS split FROM products p').all();
    const fix = [];
    for (const r of (rows.results || [])) {
        const d = (r.qty || 0) - (r.split || 0);
        if (d) fix.push(env.DB.prepare('INSERT INTO stock_qty (product_id, warehouse_id, qty) VALUES (?,?,?) ON CONFLICT(product_id, warehouse_id) DO UPDATE SET qty = stock_qty.qty + excluded.qty').bind(r.id, wh, d));
    }
    if (fix.length) await env.DB.batch(fix);
}

// Accounting (group 4): tax, fiscal year, bank cashboxes, the daily close, expense categories and capital.
// Tax is off by default; the owner alone turns it on and picks inclusive or added.
const ACC_DEFAULT = { taxOn: false, taxRate: 0, taxInclusive: false, fiscalStart: 1, dayLock: false };
function accCfgFrom(v) {
    let o = {}; try { o = JSON.parse(v || '{}'); } catch (e) { o = {}; }
    const out = { ...ACC_DEFAULT };
    out.taxOn = o.taxOn === true;
    out.taxInclusive = o.taxInclusive === true;
    out.dayLock = o.dayLock === true;
    const r = Number(o.taxRate); if (Number.isFinite(r) && r >= 0 && r <= 100) out.taxRate = Math.round(r * 100) / 100;
    const m = Number(o.fiscalStart); if (Number.isInteger(m) && m >= 1 && m <= 12) out.fiscalStart = m;
    return out;
}
async function accCfg(env) {
    const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'acc_cfg'").first('value').catch(() => null);
    return accCfgFrom(r);
}
// A day the owner really closed: the switch is off by default; when it is on, a day that already has a close
// takes no new money movements. Nothing is rewritten, the movement is simply refused with a plain message.
async function dayClosed(env, ts) {
    const cfg = await accCfg(env);
    if (!cfg.dayLock) return false;
    const day = Math.floor(Number(ts || Date.now()) / 86400000);
    const r = await env.DB.prepare('SELECT 1 AS x FROM cash_closes WHERE day = ?').bind(day).first().catch(() => null);
    return !!r;
}
const DAY_CLOSED_MSG = 'اليوم ده مقفول. صاحب المحل قافل اليوم، افتحه من الإعدادات الأول قبل ما تسجل حركة فيه.';
const EXP_CATS = ['كهربا', 'مياه', 'إيجار', 'مرتبات', 'إنترنت', 'بضاعة', 'صيانة', 'مواصلات', 'مستلزمات', 'ضرائب', 'تالف/فقد', 'أخرى'];
let accSchemaDone = false;
async function ensureAccSchema(env) {
    if (accSchemaDone) return;
    await env.DB.batch([
        env.DB.prepare("CREATE TABLE IF NOT EXISTS expense_cats (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS bank_boxes (id TEXT PRIMARY KEY, name TEXT NOT NULL, opening INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS box_entries (id TEXT PRIMARY KEY, box_id TEXT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL, note TEXT, ts INTEGER NOT NULL, by_user TEXT)"),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_box_entries ON box_entries(box_id, ts)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS cash_closes (id TEXT PRIMARY KEY, box TEXT NOT NULL, day INTEGER NOT NULL, book INTEGER NOT NULL, actual INTEGER NOT NULL, diff INTEGER NOT NULL, note TEXT, ts INTEGER NOT NULL, by_user TEXT)"),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_cash_closes ON cash_closes(day)"),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS capital_moves (id TEXT PRIMARY KEY, kind TEXT NOT NULL, amount INTEGER NOT NULL, note TEXT, ts INTEGER NOT NULL, by_user TEXT)"),
    ]);
    try { await env.DB.prepare("ALTER TABLE expenses ADD COLUMN cat TEXT NOT NULL DEFAULT ''").run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    // A loss or damage expense is booked as an expense but never touches the safe.
    try { await env.DB.prepare('ALTER TABLE expenses ADD COLUMN no_cash INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    const ts = now();
    for (const n of EXP_CATS) await env.DB.prepare('INSERT OR IGNORE INTO expense_cats (id, name, ts) VALUES (?,?,?)').bind('cat-' + n, n, ts).run();
    accSchemaDone = true;
}
// ---- المصادقة الثنائية (المجموعة السادسة) ----
// كود ٦ أرقام من تطبيق مصادقة على الموبايل (TOTP، ٣٠ ثانية)، و٨ أكواد احتياطية بتتعرض مرة واحدة.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
    let bits = 0, val = 0, out = '';
    for (const byte of buf) { val = (val << 8) | byte; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
    if (bits > 0) out += B32[(val << (5 - bits)) & 31];
    return out;
}
function b32decode(str) {
    const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    let bits = 0, val = 0; const out = [];
    for (const ch of clean) { const i = B32.indexOf(ch); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
    return new Uint8Array(out);
}
async function totpAt(secret, stepSeconds, tMs) {
    const key = await crypto.subtle.importKey('raw', b32decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const counter = Math.floor(tMs / 1000 / stepSeconds);
    const buf = new ArrayBuffer(8); const dv = new DataView(buf);
    dv.setUint32(0, Math.floor(counter / 4294967296)); dv.setUint32(4, counter % 4294967296);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
    const off = sig[sig.length - 1] & 15;
    const code = ((sig[off] & 127) << 24 | sig[off + 1] << 16 | sig[off + 2] << 8 | sig[off + 3]) % 1000000;
    return String(code).padStart(6, '0');
}
async function ensureTotpSchema(env) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS totp (user_id TEXT PRIMARY KEY, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, pending TEXT)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS totp_backup (user_id TEXT NOT NULL, code TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, code))').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS totp_fails (user_id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, until_ts INTEGER NOT NULL DEFAULT 0)').run();
}
async function totpVerify(env, userId, secret, code) {
    const nowMs = now();
    for (const d of [-1, 0, 1]) { if (await totpAt(secret, 30, nowMs + d * 30000) === String(code).trim()) return true; }
    return false;
}
async function totpLocked(env, userId) {
    const r = await env.DB.prepare('SELECT n, until_ts FROM totp_fails WHERE user_id = ?').bind(userId).first();
    return r && r.until_ts > now() ? Math.ceil((r.until_ts - now()) / 60000) : 0;
}
async function totpFail(env, userId) {
    const r = await env.DB.prepare('SELECT n FROM totp_fails WHERE user_id = ?').bind(userId).first();
    const n = ((r && r.n) || 0) + 1;
    const until = n >= 5 ? now() + 15 * 60000 : 0;
    await env.DB.prepare('INSERT INTO totp_fails (user_id, n, until_ts) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET n = excluded.n, until_ts = excluded.until_ts').bind(userId, n >= 5 ? 0 : n, until).run();
    return n >= 5;
}
// POST /api/2fa/start: مفتاح جديد + رابط otpauth للتطبيق (لسه مش مفعّل لحد ما يتأكد بكود).
async function handle2faStart(req, env, user) {
    await ensureTotpSchema(env);
    const secret = b32encode(crypto.getRandomValues(new Uint8Array(20)));
    await env.DB.prepare('INSERT INTO totp (user_id, secret, enabled, created_at, pending) VALUES (?,?,0,?,?) ON CONFLICT(user_id) DO UPDATE SET secret = excluded.secret, enabled = 0, created_at = excluded.created_at, pending = excluded.pending').bind(user.id, secret, now(), secret).run();
    const label = encodeURIComponent((user.display_name || user.username || 'sho') + '@sho');
    return json({ ok: true, secret, otpauth: `otpauth://totp/Sho:${label}?secret=${secret}&issuer=Sho&algorithm=SHA1&digits=6&period=30` });
}
// POST /api/2fa/enable {code}: تأكيد الكود، وتوليد ٨ أكواد احتياطية بتتعرض مرة واحدة بس.
async function handle2faEnable(req, env, user) {
    await ensureTotpSchema(env);
    const b = await req.json().catch(() => ({}));
    const lock = await totpLocked(env, user.id);
    if (lock) return json({ ok: false, error: `الحساب مقفول ${lock} دقيقة بعد ٥ أكواد غلط.` }, 429);
    const row = await env.DB.prepare('SELECT * FROM totp WHERE user_id = ?').bind(user.id).first();
    if (!row) return json({ ok: false, error: 'ابدأ التفعيل الأول.' }, 400);
    if (!(await totpVerify(env, user.id, row.secret, b.code))) { const locked = await totpFail(env, user.id); return json({ ok: false, error: locked ? 'أكود غلط ٥ مرات، الحساب مقفول ١٥ دقيقة.' : 'الكود مش صح. جرّب الكود اللي في التطبيق دلوقتي.' }, 401); }
    await env.DB.prepare('DELETE FROM totp_fails WHERE user_id = ?').bind(user.id).run();
    const codes = [];
    for (let i = 0; i < 8; i++) { const c = b32encode(crypto.getRandomValues(new Uint8Array(5))).slice(0, 10); codes.push(c); await env.DB.prepare('INSERT OR REPLACE INTO totp_backup (user_id, code, used) VALUES (?,?,0)').bind(user.id, c).run(); }
    await env.DB.prepare('UPDATE totp SET enabled = 1, pending = NULL WHERE user_id = ?').bind(user.id).run();
    return json({ ok: true, backupCodes: codes });
}
// POST /api/2fa/disable {code}: كود من التطبيق أو كود احتياطي.
async function handle2faDisable(req, env, user) {
    await ensureTotpSchema(env);
    const b = await req.json().catch(() => ({}));
    const lock = await totpLocked(env, user.id);
    if (lock) return json({ ok: false, error: `الحساب مقفول ${lock} دقيقة.` }, 429);
    const row = await env.DB.prepare('SELECT * FROM totp WHERE user_id = ?').bind(user.id).first();
    if (!row || !row.enabled) return json({ ok: false, error: 'المصادقة الثنائية مش مفعّلة.' }, 400);
    const code = String(b.code || '').trim();
    const backup = await env.DB.prepare('SELECT * FROM totp_backup WHERE user_id = ? AND code = ? AND used = 0').bind(user.id, code).first();
    const okCode = backup ? true : await totpVerify(env, user.id, row.secret, code);
    if (!okCode) { const locked = await totpFail(env, user.id); return json({ ok: false, error: locked ? 'أكود غلط ٥ مرات، الحساب مقفول ١٥ دقيقة.' : 'الكود مش صح.' }, locked ? 429 : 401); }
    if (backup) await env.DB.prepare('UPDATE totp_backup SET used = 1 WHERE user_id = ? AND code = ?').bind(user.id, code).run();
    await env.DB.prepare('DELETE FROM totp WHERE user_id = ?').bind(user.id).run();
    await env.DB.prepare('DELETE FROM totp_backup WHERE user_id = ?').bind(user.id).run();
    await env.DB.prepare('DELETE FROM totp_fails WHERE user_id = ?').bind(user.id).run();
    return json({ ok: true });
}
// POST /api/2fa/revoke-sessions: يقفل الجلسات على كل الأجهزة التانية.
async function handle2faRevoke(req, env, user) {
    const r = await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').bind(user.id, user.sid).run();
    return json({ ok: true, closed: r.meta ? r.meta.changes : 0 });
}

// ---- النسخ الاحتياطي (المجموعة السادسة) ----
// نسخة كاملة من كل الجداول محفوظة جوه قاعدة البيانات نفسها، آخر ١٤ نسخة بس، ونسخة تلقائية كل يوم ٢ بالليل بتوقيت مصر.
const BACKUP_KEEP = 14;
async function ensureBackupSchema(env) {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS backups (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'auto', size INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL)").run();
    // (Dec 12) النسخة بتتخزن أجزاء صغيرة: النسخة الواحدة كانت بتتحط في صف واحد، ولما البيانات
    // كبرت عن حد القيمة في قاعدة البيانات النسخة كانت بتفشل (SQLITE_TOOBIG) من غير ما حد يعرف.
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS backup_chunks (backup_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (backup_id, seq))').run();
}
// بنجمع أجزاء النسخة. أي نسخة قديمة (صف واحد) بتتقري زي ما هي.
async function backupJson(env, row) {
    if (!row) return '';
    const parts = await env.DB.prepare('SELECT data FROM backup_chunks WHERE backup_id = ? ORDER BY seq').bind(row.id).all().catch(() => ({ results: [] }));
    const list = (parts && parts.results) || [];
    if (list.length) return list.map(r => r.data).join('');
    return row.data || '';
}
async function dumpTables(env) {
    const t = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'backups' AND name <> 'backup_chunks' AND name <> 'report_cache' AND name <> 'report_recent'").all();
    const out = {};
    for (const r of (t.results || [])) {
        try { const rows = await env.DB.prepare('SELECT * FROM "' + r.name + '"').all(); out[r.name] = rows.results || []; } catch (e) { }
    }
    return out;
}
async function makeBackup(env, kind) {
    await ensureBackupSchema(env);
    const id = uid();
    const ts0 = now();
    await env.DB.prepare('INSERT INTO backups (id, ts, kind, size, data) VALUES (?,?,?,?,?)').bind(id, ts0, kind, 0, '').run();
    let seq = 0, size = 0;
    const push = async (str) => { if (!str) return; await env.DB.prepare('INSERT INTO backup_chunks (backup_id, seq, data) VALUES (?,?,?)').bind(id, seq++, str).run(); size += str.length; };
    await push('{"v":1,"ts":' + ts0 + ',"tables":{');
    let tlist = [];
    try { tlist = ((await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT IN ('backups','backup_chunks','report_cache','report_recent','sync_log')").all()).results || []).map(r => r.name); } catch (e) { tlist = []; }
    for (let ti = 0; ti < tlist.length; ti++) {
        const t = tlist[ti];
        await push((ti ? ',' : '') + JSON.stringify(t) + ':[');
        let first = true, last = null;
        for (let guard = 0; guard < 100000; guard++) {
            const rows = await env.DB.prepare('SELECT rowid AS __r, * FROM ' + t + (last == null ? '' : ' WHERE rowid > ?') + ' ORDER BY rowid LIMIT 2000').bind(...(last == null ? [] : [last])).all().catch(() => ({ results: [] }));
            const list = (rows && rows.results) || [];
            if (!list.length) break;
            last = list[list.length - 1].__r;
            const frag = list.map(r => { const o = {}; for (const k of Object.keys(r)) if (k !== '__r') o[k] = r[k]; return JSON.stringify(o); }).join(',');
            await push((first ? '' : ',') + frag);
            first = false;
            if (list.length < 2000) break;
        }
        await push(']');
    }
    await push('}}');
    await env.DB.prepare('UPDATE backups SET size = ? WHERE id = ?').bind(size, id).run();
    const keep = (await env.DB.prepare('SELECT id FROM backups ORDER BY ts DESC LIMIT ?').bind(BACKUP_KEEP).all()).results.map(r => r.id);
    if (keep.length) await env.DB.prepare('DELETE FROM backups WHERE id NOT IN (' + keep.map(() => '?').join(',') + ')').bind(...keep).run();
    try { await env.DB.prepare('DELETE FROM backup_chunks WHERE backup_id NOT IN (' + keep.map(() => '?').join(',') + ')').bind(...keep).run(); } catch (e) { }
    return { id, size };
}
// ٢ بالليل بتوقيت القاهرة: أول طلب بعد الموعد بيعمل نسخة اليوم، وأي طلب تاني في نفس اليوم مش بيعمل حاجة.
async function autoBackupTick(env) {
    try {
        await ensureBackupSchema(env);
        const nowMs = now();
        const cairo = new Date(nowMs + 2 * 3600000); // مصر UTC+2
        const dayStart = Date.UTC(cairo.getUTCFullYear(), cairo.getUTCMonth(), cairo.getUTCDate()) - 2 * 3600000;
        const dueAt = dayStart + 2 * 3600000; // ٢ ص بتوقيت مصر من نفس اليوم
        if (nowMs < dueAt) return;
        const last = await env.DB.prepare("SELECT ts FROM backups WHERE kind = 'auto' ORDER BY ts DESC LIMIT 1").first();
        if (last && last.ts >= dueAt) return;
        await makeBackup(env, 'auto');
    } catch (e) { }
}
// POST /api/backups (owner): نسخة دلوقتي.
async function handleMakeBackup(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'النسخ الاحتياطي لصاحب المحل بس.' }, 403);
    const r = await makeBackup(env, 'manual');
    return json({ ok: true, id: r.id, size: r.size });
}
// GET /api/backups (owner): القايمة من غير محتوى النسخ.
async function handleListBackups(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'النسخ الاحتياطي لصاحب المحل بس.' }, 403);
    await ensureBackupSchema(env);
    const rows = await env.DB.prepare('SELECT id, ts, kind, size FROM backups ORDER BY ts DESC').all();
    return json({ ok: true, backups: rows.results.map(r => ({ id: r.id, ts: r.ts, kind: r.kind, size: r.size })) });
}
// GET /api/backups/download?id= (owner): ملف واحد فيه كل الجداول.
async function handleDownloadBackup(req, env, user, url) {
    if (user.role !== 'owner') return json({ ok: false, error: 'النسخ الاحتياطي لصاحب المحل بس.' }, 403);
    await ensureBackupSchema(env);
    const id = url.searchParams.get('id');
    let row = id
        ? await env.DB.prepare('SELECT * FROM backups WHERE id = ?').bind(id).first()
        : await env.DB.prepare('SELECT * FROM backups ORDER BY ts DESC LIMIT 1').first();
    // مفيش نسخة محفوظة لسه؟ بنعمل واحدة دلوقتي بدل ما نقول له مفيش حاجة — الزرار لازم ينزّل ملف فيه بياناته فعلاً.
    if (!row && !id) {
        const made = await makeBackup(env, 'manual');
        row = await env.DB.prepare('SELECT * FROM backups WHERE id = ?').bind(made.id).first();
    }
    if (!row) return json({ ok: false, error: 'مفيش نسخة محفوظة.' }, 404);
    const stamp = new Date(row.ts + 2 * 3600000).toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const blob = await backupJson(env, row);
    return new Response(blob, { headers: { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="sho-backup-${stamp}.json"`, 'cache-control': 'no-store' } });
}
// POST /api/backups/restore {id, confirm} (owner): نسخة أمان من الوضع الحالي الأول، وبعدين رجوع للنسخة المختارة.
async function handleRestoreBackup(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'الاستعادة لصاحب المحل بس.' }, 403);
    await ensureBackupSchema(env);
    const b = await req.json().catch(() => ({}));
    if (String(b.confirm || '').trim() !== 'استعادة') return json({ ok: false, error: 'اكتب كلمة «استعادة» عشان نتأكد إنك قاصد.' }, 400);
    const row = await env.DB.prepare('SELECT * FROM backups WHERE id = ?').bind(String(b.id || '')).first();
    if (!row) return json({ ok: false, error: 'النسخة مش موجودة.' }, 404);
    let dump;
    try { dump = JSON.parse(await backupJson(env, row)); } catch (e) { return json({ ok: false, error: 'النسخة دي تالفة.' }, 400); }
    const safety = await makeBackup(env, 'before-restore');
    const tables = dump && dump.tables ? dump.tables : {};
    // كله في عملية واحدة: قيود المفاتيح بتتراجع في الآخر، فترتيب المسح والإدخال مش بيفرق.
    const stmts = [env.DB.prepare('PRAGMA defer_foreign_keys = ON')];
    for (const name of Object.keys(tables)) {
        if (name === 'backups') continue;
        const rows = tables[name];
        if (!Array.isArray(rows)) continue;
        stmts.push(env.DB.prepare('DELETE FROM "' + name + '"'));
        if (!rows.length) continue;
        const cols = Object.keys(rows[0]);
        const ins = 'INSERT INTO "' + name + '" (' + cols.map(c => '"' + c + '"').join(',') + ') VALUES (' + cols.map(() => '?').join(',') + ')';
        for (const r of rows) stmts.push(env.DB.prepare(ins).bind(...cols.map(c => r[c])));
    }
    try { await env.DB.batch(stmts); } catch (e) { return json({ ok: false, error: 'الاستعادة ما تمتش، والبيانات زي ما هي. النسخة دي مش متوافقة مع البرنامج.' }, 409); }
    return json({ ok: true, safetyId: safety.id });
}

// ---------- الفروع: فرع لكل مجموعة موظفين ومخازن وخزائن ----------
let branchMigrated = false;
async function ensureBranchSchema(env) {
    if (branchMigrated) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS branches (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, phone TEXT, address TEXT, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)').run();
    // خزنة كل فرع: الصندوق اليومي (main) ومحفظة فودافون كاش (wallets) — خزنة واحدة تتبع فرع واحد بس.
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS box_branch (box TEXT PRIMARY KEY, branch_id TEXT NOT NULL)').run();
    for (const t of ['users', 'warehouses', 'bank_boxes']) {
        try { await env.DB.prepare('ALTER TABLE ' + t + ' ADD COLUMN branch_id TEXT').run(); } catch (e) { }
    }
    branchMigrated = true;
}
// POST /api/branches {id?, name, phone, address, active?, users[], warehouses[], banks[]}: صاحب المحل بس.
async function handleBranches(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureBranchSchema(env);
    const b = await req.json().catch(() => ({}));
    const id = String(b.id || '');
    if (id && b.active === false && !b.name) { await env.DB.prepare('UPDATE branches SET active = 0 WHERE id = ?').bind(id).run(); return json({ ok: true }); }
    if (id && b.active === true && !b.name) { await env.DB.prepare('UPDATE branches SET active = 1 WHERE id = ?').bind(id).run(); return json({ ok: true }); }
    const name = String(b.name || '').trim();
    if (!name) return json({ ok: false, error: 'اكتب اسم الفرع.' }, 400);
    const dup = await env.DB.prepare('SELECT id FROM branches WHERE name = ?' + (id ? ' AND id <> ?' : '')).bind(...(id ? [name, id] : [name])).first();
    if (dup) return json({ ok: false, error: 'فيه فرع بالاسم ده.' }, 409);
    const phone = String(b.phone || '').trim().slice(0, 20), address = String(b.address || '').trim().slice(0, 120);
    let bid = id;
    if (!bid) { bid = uid(); await env.DB.prepare('INSERT INTO branches (id, name, phone, address, active, created_at) VALUES (?,?,?,?,1,?)').bind(bid, name.slice(0, 40), phone, address, now()).run(); }
    else await env.DB.prepare('UPDATE branches SET name = ?, phone = ?, address = ? WHERE id = ?').bind(name.slice(0, 40), phone, address, bid).run();
    try {
        await env.DB.prepare('DELETE FROM box_branch WHERE branch_id = ?').bind(bid).run();
        for (const x of (Array.isArray(b.boxes) ? b.boxes : [])) {
            const k = String(x); if (k !== 'main' && k !== 'wallets') continue;
            await env.DB.prepare('INSERT INTO box_branch (box, branch_id) VALUES (?,?) ON CONFLICT(box) DO UPDATE SET branch_id = excluded.branch_id').bind(k, bid).run();
        }
    } catch (e) { }
    const sets = [['users', b.users], ['warehouses', b.warehouses], ['bank_boxes', b.banks]];
    // كل جدول لوحده: لو جدول لسه مش موجود (محل جديد مفيهوش مخازن أو حسابات بنكية) الباقي بيكمل عادي.
    for (const [t, ids] of sets) {
        try {
            const stmts = [env.DB.prepare('UPDATE ' + t + ' SET branch_id = NULL WHERE branch_id = ?').bind(bid)];
            for (const x of (Array.isArray(ids) ? ids : [])) stmts.push(env.DB.prepare('UPDATE ' + t + ' SET branch_id = ? WHERE id = ?').bind(bid, String(x)));
            await env.DB.batch(stmts);
        } catch (e) { }
    }
    return json({ ok: true, id: bid });
}

// POST /api/warehouses {name}: another warehouse next to the main one.
async function handleAddWarehouse(req, env, user) {
    if (!MANAGER_UP.includes(user.role)) return json({ ok: false, error: 'إضافة مخزن للمدير أو المالك بس.' }, 403);
    await ensureStockSchema(env);
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return json({ ok: false, error: 'اكتب اسم المخزن.' }, 400);
    const dup = await env.DB.prepare('SELECT id FROM warehouses WHERE name = ?').bind(name).first();
    if (dup) return json({ ok: false, error: 'فيه مخزن بالاسم ده.' }, 409);
    await env.DB.prepare('INSERT INTO warehouses (id, name, is_default, active, created_at) VALUES (?,?,0,1,?)').bind(uid(), name.slice(0, 40), now()).run();
    return json({ ok: true });
}
// POST /api/stock/transfer {productId, fromId, toId, qty, note}: owner only. Out of one warehouse, into the other.
async function handleStockTransfer(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'التحويل بين المخازن لصاحب المحل بس.' }, 403);
    await ensureStockSchema(env);
    const b = await req.json().catch(() => ({}));
    const prod = await env.DB.prepare('SELECT id, name, unit FROM products WHERE id = ?').bind(String(b.productId || '')).first();
    if (!prod) return json({ ok: false, error: 'الصنف مش موجود.' }, 404);
    const qty = parseQtyFor(prod.unit, b.qty);
    if (qty == null || !(qty > 0)) return json({ ok: false, error: 'اكتب كمية صحيحة.' }, 400);
    const from = await env.DB.prepare('SELECT * FROM warehouses WHERE id = ?').bind(String(b.fromId || '')).first();
    const to = await env.DB.prepare('SELECT * FROM warehouses WHERE id = ?').bind(String(b.toId || '')).first();
    if (!from || !to) return json({ ok: false, error: 'اختار المخزن اللي منه واللي عليه.' }, 400);
    if (from.id === to.id) return json({ ok: false, error: 'اختار مخزنين مختلفين.' }, 400);
    const have = await env.DB.prepare('SELECT qty FROM stock_qty WHERE product_id = ? AND warehouse_id = ?').bind(prod.id, from.id).first();
    if (!have || have.qty < qty) return json({ ok: false, error: `الكمية في «${from.name}» ${have ? have.qty : 0} بس.` }, 409);
    const ts = now(), ref = uid();
    await stockApply(env, { productId: prod.id, warehouseId: from.id, delta: -qty, kind: 'transfer', reason: 'تحويل صادر', ref, note: String(b.note || '') + ' → ' + to.name, userId: user.id, ts });
    await stockApply(env, { productId: prod.id, warehouseId: to.id, delta: qty, kind: 'transfer', reason: 'تحويل وارد', ref, note: String(b.note || '') + ' ← ' + from.name, userId: user.id, ts });
    return json({ ok: true });
}
// POST /api/stock/count {warehouseId, productId, actual, note}: the counted quantity is filed as a pending
// adjustment; nothing changes until the owner approves it.
async function handleStockCount(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureStockSchema(env);
    const b = await req.json().catch(() => ({}));
    const wh = await env.DB.prepare('SELECT * FROM warehouses WHERE id = ?').bind(String(b.warehouseId || '')).first();
    if (!wh) return json({ ok: false, error: 'اختار المخزن.' }, 400);
    const prod = await env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(String(b.productId || '')).first();
    if (!prod) return json({ ok: false, error: 'الصنف مش موجود.' }, 404);
    const actual = Math.floor(Number(b.actual));
    if (!Number.isInteger(actual) || actual < 0) return json({ ok: false, error: 'اكتب الكمية الفعلية.' }, 400);
    const cur = await env.DB.prepare('SELECT qty FROM stock_qty WHERE product_id = ? AND warehouse_id = ?').bind(prod.id, wh.id).first();
    const book = cur ? cur.qty : 0;
    const id = uid();
    await env.DB.prepare("INSERT INTO stock_counts (id, warehouse_id, product_id, book_qty, actual_qty, diff, note, status, ts, by_user) VALUES (?,?,?,?,?,?,?, 'pending', ?, ?)")
        .bind(id, wh.id, prod.id, book, actual, actual - book, String(b.note || '').slice(0, 200), now(), user.id).run();
    return json({ ok: true, id, book, diff: actual - book });
}
// POST /api/stock/count/approve {id}: owner only. The difference is written into the stock as an adjustment.
async function handleStockCountApprove(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'اعتماد الجرد لصاحب المحل بس.' }, 403);
    await ensureStockSchema(env);
    const b = await req.json().catch(() => ({}));
    const c = await env.DB.prepare('SELECT * FROM stock_counts WHERE id = ?').bind(String(b.id || '')).first();
    if (!c) return json({ ok: false, error: 'الجرد مش موجود.' }, 404);
    if (c.status !== 'pending') return json({ ok: false, error: 'الجرد ده اتعتمد قبل كده.' }, 409);
    await stockApply(env, { productId: c.product_id, warehouseId: c.warehouse_id, delta: c.diff, kind: 'adjust', reason: 'تسوية جرد', ref: c.id, note: c.note || '', userId: user.id });
    await env.DB.prepare("UPDATE stock_counts SET status = 'approved', approved_ts = ?, approved_by = ? WHERE id = ?").bind(now(), user.id, c.id).run();
    return json({ ok: true, diff: c.diff });
}
// POST /api/stock/reserve {productId, customer, qty}: holds a piece for a customer. It leaves «المتاح» but stays in
// the warehouse, and it never blocks a sale (the sale only warns).
async function handleStockReserve(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureStockSchema(env);
    const b = await req.json().catch(() => ({}));
    const prod = await env.DB.prepare('SELECT id, name, qty, unit FROM products WHERE id = ?').bind(String(b.productId || '')).first();
    if (!prod) return json({ ok: false, error: 'الصنف مش موجود.' }, 404);
    const qty = parseQtyFor(prod.unit, b.qty);
    if (qty == null || !(qty > 0)) return json({ ok: false, error: 'اكتب كمية صحيحة.' }, 400);
    const held = await env.DB.prepare('SELECT COALESCE(SUM(qty),0) AS n FROM stock_reserves WHERE product_id = ? AND released_ts IS NULL').bind(prod.id).first();
    if (qty > Math.max(0, (prod.qty || 0) - (held ? held.n : 0))) return json({ ok: false, error: 'المتاح من الصنف أقل من الكمية دي.' }, 409);
    const customer = String(b.customer || '').trim();
    if (!customer) return json({ ok: false, error: 'اكتب اسم العميل اللي هتتحجز له.' }, 400);
    await env.DB.prepare('INSERT INTO stock_reserves (id, product_id, customer, qty, note, ts, by_user) VALUES (?,?,?,?,?,?,?)').bind(uid(), prod.id, customer.slice(0, 60), qty, String(b.note || '').slice(0, 200), now(), user.id).run();
    return json({ ok: true });
}
// POST /api/stock/reserve/release {id}: the hold ends (sold, picked up, or cancelled).
async function handleStockReserveRelease(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureStockSchema(env);
    const b = await req.json().catch(() => ({}));
    const r = await env.DB.prepare('SELECT * FROM stock_reserves WHERE id = ?').bind(String(b.id || '')).first();
    if (!r) return json({ ok: false, error: 'الحجز مش موجود.' }, 404);
    if (r.released_ts) return json({ ok: true });
    await env.DB.prepare('UPDATE stock_reserves SET released_ts = ? WHERE id = ?').bind(now(), r.id).run();
    return json({ ok: true });
}
// POST /api/stock/loss {productId, warehouseId, qty, kind: loss|damage, note}: out of the stock as a loss and booked
// as an expense named «تالف/فقد» — an expense that never touches the safe.
async function handleStockLoss(req, env, user) {
    if (!MANAGER_UP.includes(user.role)) return json({ ok: false, error: 'تسجيل الفقد للمدير أو المالك بس.' }, 403);
    await ensureStockSchema(env);
    const b = await req.json().catch(() => ({}));
    const prod = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(String(b.productId || '')).first();
    if (!prod) return json({ ok: false, error: 'الصنف مش موجود.' }, 404);
    const qty = parseQtyFor(prod.unit, b.qty);
    if (qty == null || !(qty > 0)) return json({ ok: false, error: 'اكتب كمية صحيحة.' }, 400);
    const wh = String(b.warehouseId || '') || await defaultWarehouseId(env);
    const cur = await env.DB.prepare('SELECT qty FROM stock_qty WHERE product_id = ? AND warehouse_id = ?').bind(prod.id, wh).first();
    if (!cur || cur.qty < qty) return json({ ok: false, error: `الكمية في المخزن ${cur ? cur.qty : 0} بس.` }, 409);
    const kind = b.kind === 'damage' ? 'damage' : 'loss';
    const cost = (prod.cost || 0) * qty;
    await stockApply(env, { productId: prod.id, warehouseId: wh, delta: -qty, kind: 'loss', reason: kind === 'damage' ? 'تالف' : 'فقد', note: String(b.note || ''), userId: user.id });
    await env.DB.prepare('INSERT INTO stock_losses (id, product_id, warehouse_id, qty, cost, kind, note, ts, by_user) VALUES (?,?,?,?,?,?,?,?,?)').bind(uid(), prod.id, wh, qty, cost, kind, String(b.note || '').slice(0, 200), now(), user.id).run();
    await ensureAccSchema(env);
    await env.DB.prepare("INSERT INTO expenses (id, label, amount, ts, cat, no_cash) VALUES (?,?,?,?,?,1)").bind(uid(), (kind === 'damage' ? 'تالف: ' : 'فقد: ') + prod.name + ' × ' + qty, cost, now(), 'تالف/فقد').run();
    return json({ ok: true, cost });
}

// POST /api/acct/cfg (owner): tax on/off, its rate, inclusive or added, and the fiscal year's first month.
async function handleAccCfg(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'إعدادات الضريبة والسنة المالية لصاحب المحل بس.' }, 403);
    const b = await req.json().catch(() => ({}));
    const cur = await accCfg(env);
    const next = accCfgFrom(JSON.stringify({ ...cur, ...b }));
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('acc_cfg', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(next)).run();
    return json({ ok: true, cfg: next });
}
// Bank accounts are cashboxes of type bank: a name, an opening balance and their own movements.
async function handleAddBank(req, env, user) {
    if (!MANAGER_UP.includes(user.role)) return json({ ok: false, error: 'إضافة حساب بنكي للمدير أو المالك بس.' }, 403);
    await ensureAccSchema(env);
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return json({ ok: false, error: 'اكتب اسم الحساب البنكي.' }, 400);
    const opening = toPiastres(b.opening) || 0;
    const id = uid();
    await env.DB.prepare('INSERT INTO bank_boxes (id, name, opening, active, created_at) VALUES (?,?,?,1,?)').bind(id, name.slice(0, 60), opening, now()).run();
    return json({ ok: true, id });
}
// POST /api/banks/move {boxId, kind: deposit|withdraw, amount, note}: money in or out of a bank account.
async function handleBankMove(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureAccSchema(env);
    const b = await req.json().catch(() => ({}));
    const box = await env.DB.prepare('SELECT * FROM bank_boxes WHERE id = ?').bind(String(b.boxId || '')).first();
    if (!box) return json({ ok: false, error: 'الحساب البنكي مش موجود.' }, 404);
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    const kind = b.kind === 'withdraw' ? 'withdraw' : 'deposit';
    await env.DB.prepare('INSERT INTO box_entries (id, box_id, kind, amount, note, ts, by_user) VALUES (?,?,?,?,?,?,?)').bind(uid(), box.id, kind, amount, String(b.note || '').slice(0, 200), now(), user.id || null).run();
    return json({ ok: true });
}
// POST /api/cash/close {box, book, actual, note}: one tap at the end of the day. A snapshot plus the difference between
// what the books say and what was counted. Nothing is rewritten: the difference stays visible as its own row.
async function handleCashClose(req, env, user) {
    if (!MANAGER_UP.includes(user.role)) return json({ ok: false, error: 'إقفال الخزنة للمدير أو المالك بس.' }, 403);
    await ensureAccSchema(env);
    const b = await req.json().catch(() => ({}));
    const book = toPiastres(b.book), actual = toPiastres(b.actual);
    if (book == null || actual == null) return json({ ok: false, error: 'اكتب المبلغ الفعلي اللي عدّيته.' }, 400);
    const box = ['cash', 'vodafone'].includes(b.box) ? b.box : 'cash';
    const day = Math.floor(Number(b.day) || (Date.now() / 86400000));
    const id = uid();
    await env.DB.prepare('INSERT INTO cash_closes (id, box, day, book, actual, diff, note, ts, by_user) VALUES (?,?,?,?,?,?,?,?,?)').bind(id, box, day, book, actual, actual - book, String(b.note || '').slice(0, 200), now(), user.id || null).run();
    return json({ ok: true, id, diff: actual - book });
}
// Expense categories: a ready list the owner extends; every expense must carry one.
async function handleExpCatAdd(req, env, user) {
    if (!MANAGER_UP.includes(user.role)) return json({ ok: false, error: 'إضافة صنف مصروف للمدير أو المالك بس.' }, 403);
    await ensureAccSchema(env);
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return json({ ok: false, error: 'اكتب اسم الصنف.' }, 400);
    await env.DB.prepare('INSERT OR IGNORE INTO expense_cats (id, name, ts) VALUES (?,?,?)').bind('cat-' + name, name.slice(0, 40), now()).run();
    return json({ ok: true, name });
}
// Capital: money the owner puts into the shop and takes out of it, on its own screen.
async function handleCapitalAdd(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'رأس المال لصاحب المحل بس.' }, 403);
    await ensureAccSchema(env);
    if (await dayClosed(env, Date.now())) return json({ ok: false, error: DAY_CLOSED_MSG }, 409);
    const b = await req.json().catch(() => ({}));
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    const kind = b.kind === 'out' ? 'out' : 'in';
    await env.DB.prepare('INSERT INTO capital_moves (id, kind, amount, note, ts, by_user) VALUES (?,?,?,?,?,?)').bind(uid(), kind, amount, String(b.note || '').slice(0, 200), now(), user.id || null).run();
    return json({ ok: true });
}

// Warranty (group 2): months per condition, editable by the owner only. Defaults: new 12, used 3, refurb 6.
const WARRANTY_DEFAULT = { new: 12, used: 3, refurb: 6, terms: 'الضمان ما بيغطيش الكسر ولا السوائل ولا سوء الاستخدام.' };
function warrantyCfgFrom(v) {
    let o = {}; try { o = JSON.parse(v || '{}'); } catch (e) { o = {}; }
    const out = { ...WARRANTY_DEFAULT };
    for (const k of ['new', 'used', 'refurb']) { const n = Number(o[k]); if (Number.isInteger(n) && n >= 0 && n <= 120) out[k] = n; }
    if (typeof o.terms === 'string') out.terms = o.terms.slice(0, 300);
    return out;
}
async function warrantyCfg(env) {
    const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'warranty_cfg'").first('value').catch(() => null);
    return warrantyCfgFrom(r);
}
// The warranty ends on the same day-of-month N months later (never a fixed 30-day count).
function addMonths(ts, months) {
    const d = new Date(Number(ts));
    const day = d.getDate();
    d.setMonth(d.getMonth() + Number(months));
    if (d.getDate() < day) d.setDate(0);
    return d.getTime();
}
const imeiNorm = (v) => String(v == null ? '' : v).replace(/[^0-9]/g, '').slice(0, 20);
const imeiOk = (v) => /^\d{14,16}$/.test(imeiNorm(v));
const devSellable = (st) => st === 'available' || st === 'returned';
async function devInShopCount(env, productId) {
    const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM imei_devices WHERE product_id = ? AND status <> 'sold'").bind(productId).first();
    return (r && r.n) || 0;
}
// The shelf number of a tracked product always follows its imei_devices; other products keep their own stock.
async function devSyncQty(env, productId) {
    if (!productId) return 0;
    const n = await devInShopCount(env, productId);
    // Stock from before the tracking keeps its own number (imei_legacy) and stays sellable by quantity until it runs out.
    await env.DB.prepare('UPDATE products SET qty = imei_legacy + ? WHERE id = ? AND track_imei = 1').bind(n, productId).run();
    const q = await env.DB.prepare('SELECT qty FROM products WHERE id = ?').bind(productId).first();
    return (q && q.qty) || 0;
}
function devEventStmt(env, deviceId, kind, fromStatus, toStatus, note, ref, userId, ts) {
    return env.DB.prepare('INSERT INTO imei_device_events (id, device_id, kind, from_status, to_status, note, ref, ts, by_user) VALUES (?,?,?,?,?,?,?,?,?)')
        .bind(uid(), deviceId, kind, fromStatus || null, toStatus || null, note ? String(note).slice(0, 200) : null, ref || null, ts, userId || null);
}
// POST /api/imei-imei_devices {productId, rows:[{imei1,imei2}], color, storage, cond, status, convert}
// The whole save is checked first (format, repeats inside the request, repeats in the database) and written in one batch.
async function handleAddDevices(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureDeviceSchema(env);
    const b = await req.json().catch(() => ({}));
    const product = await env.DB.prepare('SELECT id, name, qty, maint, track_imei FROM products WHERE id = ?').bind(String(b.productId || '')).first();
    if (!product) return json({ ok: false, error: 'اختار المنتج الأول.' }, 400);
    if (product.maint) return json({ ok: false, error: 'قطع الصيانة مش بتتتبع بالأجهزة.' }, 400);
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (!rows.length) return json({ ok: false, error: 'اكتب IMEI جهاز واحد على الأقل.' }, 400);
    if (rows.length > 60) return json({ ok: false, error: 'أقصى عدد في المرة الواحدة 60 جهاز.' }, 400);
    const color = String(b.color || '').trim().slice(0, 30);
    const storage = String(b.storage || '').trim().slice(0, 30);
    const cond = DEV_CONDS.includes(b.cond) ? b.cond : 'new';
    const status = ['available', 'reserved', 'maint'].includes(b.status) ? b.status : 'available';
    // Per-device margin (Eslam, Dec 8): the cost of THIS handset, not the model's average, so two phones of the
    // same model bought at different prices each show their own margin. Left empty when nobody knows it.
    let devCost = null;
    if (b.cost != null && b.cost !== '') { const c = toPiastres(b.cost); if (c == null || c < 0) return json({ ok: false, error: 'تكلفة الجهاز غلط.' }, 400); devCost = c; }
    const clean = [], seen = new Map();
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i] || {};
        const i1 = imeiNorm(r.imei1), i2 = imeiNorm(r.imei2);
        if (!imeiOk(i1)) return json({ ok: false, error: `الـIMEI الأول في السطر ${i + 1} مش مظبوط: أرقام بس من 14 لـ16 رقم.` }, 400);
        if (i2 && !imeiOk(i2)) return json({ ok: false, error: `الـIMEI التاني في السطر ${i + 1} مش مظبوط: أرقام بس من 14 لـ16 رقم.` }, 400);
        if (i2 && i1 === i2) return json({ ok: false, error: `السطر ${i + 1}: الـIMEI الأول والتاني نفس الرقم.` }, 400);
        for (const v of [i1, i2].filter(Boolean)) {
            if (seen.has(v)) return json({ ok: false, error: `الـIMEI ${v} متكرر في نفس التسجيل (السطر ${seen.get(v)} والسطر ${i + 1}).` }, 409);
            seen.set(v, i + 1);
        }
        clean.push({ imei1: i1, imei2: i2 || '' });
    }
    const all = [...seen.keys()], ph = all.map(() => '?').join(',');
    const dup = await env.DB.prepare(`SELECT d.imei1, d.imei2, d.status, p.name FROM imei_devices d LEFT JOIN products p ON p.id = d.product_id WHERE d.imei1 IN (${ph}) OR d.imei2 IN (${ph})`).bind(...all, ...all).all();
    if (dup.results.length) {
        const x = dup.results[0], num = all.includes(x.imei1) ? x.imei1 : x.imei2;
        return json({ ok: false, dup: true, error: `الـIMEI ${num} متسجل قبل كده على «${x.name || 'منتج'}» وحالته ${DEV_AR[x.status] || x.status}. مينفعش يتسجل مرتين.` }, 409);
    }
    if (!product.track_imei && b.convert !== true) return json({ ok: false, needConvert: true, qty: product.qty, error: `«${product.name}» لسه مش متسجل كجهاز. لما تفعّل تتبع الأجهزة: الـ${product.qty} قطعة اللي في المخزن هتفضل رصيد من غير IMEI وتقدر تبيعها بالعدد عادي، وكل جهاز جديد بيتسجل بالـIMEI بتاعه. نكمل؟` }, 409);
    const ts = now(), batch = [];
    if (!product.track_imei) batch.push(env.DB.prepare('UPDATE products SET track_imei = 1, imei_legacy = qty WHERE id = ?').bind(product.id));
    for (const c of clean) {
        const id = uid();
        batch.push(env.DB.prepare('INSERT INTO imei_devices (id, product_id, imei1, imei2, color, storage, cond, status, created_at, updated_at, created_by, cost) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').bind(id, product.id, c.imei1, c.imei2, color, storage, cond, status, ts, ts, user.id || null, devCost));
        batch.push(devEventStmt(env, id, 'in', null, status, 'دخل المخزن', '', user.id, ts));
    }
    try { await env.DB.batch(batch); }
    catch (e) {
        if (/UNIQUE/i.test(String(e && e.message))) return json({ ok: false, dup: true, error: 'الـIMEI ده اتسجل في نفس اللحظة. حدّث الصفحة وجرب تاني.' }, 409);
        return json({ ok: false, error: 'حصلت مشكلة في التسجيل، حاول تاني.' }, 500);
    }
    const qty = await devSyncQty(env, product.id);
    return json({ ok: true, added: clean.length, qty });
}
// POST /api/warranty/cfg {new, used, refurb} — months per condition. The owner alone changes them; everyone can read them.
async function handleWarrantyCfg(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'مدة الضمان بيعدّلها صاحب المحل بس.' }, 403);
    const b = await req.json().catch(() => ({}));
    const out = {};
    for (const k of ['new', 'used', 'refurb']) {
        const n = Number(b[k]);
        if (!Number.isInteger(n) || n < 0 || n > 120) return json({ ok: false, error: 'مدة الضمان لازم تكون عدد شهور من 0 لـ120.' }, 400);
        out[k] = n;
    }
    if (b.terms !== undefined) out.terms = String(b.terms || '').trim().slice(0, 300);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('warranty_cfg', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(out)).run();
    return json({ ok: true, cfg: out });
}
// GET /api/warranty/claims?id= — the claim history of one device.
async function handleWarrantyClaims(req, env, user) {
    await ensureDeviceSchema(env);
    const id = new URL(req.url).searchParams.get('id') || '';
    const rows = await env.DB.prepare('SELECT * FROM warranty_claims WHERE device_id = ? ORDER BY created_at DESC LIMIT 100').bind(id).all();
    return json({ ok: true, claims: (rows.results || []).map(c => ({ id: c.id, kind: c.kind, status: c.status, note: c.note || '', newDeviceId: c.new_device_id || null, createdAt: c.created_at, closedAt: c.closed_at || null })) });
}
// POST /api/warranty/claim {deviceId, kind: 'repair'|'replace', newDeviceId?, note}
// One tap from the device: either the same unit goes to maintenance, or another unit of the same product is handed over
// and keeps the same warranty end date. The old unit goes back to the shelf as a returned device.
async function handleWarrantyClaim(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureDeviceSchema(env);
    const b = await req.json().catch(() => ({}));
    const d = await env.DB.prepare('SELECT * FROM imei_devices WHERE id = ?').bind(String(b.deviceId || '')).first();
    if (!d) return json({ ok: false, error: 'الجهاز مش موجود.' }, 404);
    if (d.status !== 'sold') return json({ ok: false, error: 'مطالبة الضمان بتكون على جهاز اتباع.' }, 400);
    if (d.claim_status === 'open') return json({ ok: false, error: 'فيه مطالبة ضمان مفتوحة على الجهاز ده. اقفلها الأول.' }, 409);
    const ts = now();
    if (!d.warranty_until) return json({ ok: false, error: 'الجهاز ده اتسجل قبل ما نفعّل الضمان، فمفيش مدة ضمان عليه.' }, 400);
    if (Number(d.warranty_until) < ts) return json({ ok: false, error: `ضمان الجهاز ده خلص يوم ${new Date(Number(d.warranty_until)).toISOString().slice(0, 10)}. مينفعش تفتح مطالبة.` }, 400);
    const kind = b.kind === 'replace' ? 'replace' : 'repair';
    const note = String(b.note || '').trim().slice(0, 200);
    const claimId = uid();
    if (kind === 'repair') {
        await env.DB.batch([
            env.DB.prepare("UPDATE imei_devices SET status = 'maint', claim_status = 'open', updated_at = ? WHERE id = ? AND status = 'sold'").bind(ts, d.id),
            devEventStmt(env, d.id, 'warranty_repair', 'sold', 'maint', note || 'مطالبة ضمان — دخل الصيانة', claimId, user.id, ts),
            env.DB.prepare('INSERT INTO warranty_claims (id, device_id, sale_id, product_id, customer, kind, status, note, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)').bind(claimId, d.id, d.sale_id || null, d.product_id, d.customer || '', 'repair', 'open', note, ts, user.id || null),
        ]);
        await devSyncQty(env, d.product_id);
        return json({ ok: true, claimId, kind, message: 'الجهاز دخل الصيانة على حساب الضمان.' });
    }
    const nd = await env.DB.prepare('SELECT * FROM imei_devices WHERE id = ?').bind(String(b.newDeviceId || '')).first();
    if (!nd || nd.product_id !== d.product_id) return json({ ok: false, error: 'اختار جهاز بديل من نفس المنتج.' }, 400);
    if (!devSellable(nd.status)) return json({ ok: false, error: `الجهاز البديل مش متاح (حالته ${DEV_AR[nd.status] || nd.status}).` }, 409);
    await env.DB.batch([
        env.DB.prepare("UPDATE imei_devices SET status = 'returned', claim_status = 'done', updated_at = ? WHERE id = ?").bind(ts, d.id),
        devEventStmt(env, d.id, 'warranty_replace', 'sold', 'returned', note || 'اتستبدل على حساب الضمان', claimId, user.id, ts),
        env.DB.prepare("UPDATE imei_devices SET status = 'sold', sold_at = ?, warranty_months = ?, warranty_until = ?, customer = ?, sale_id = ?, updated_at = ? WHERE id = ? AND status IN ('available','returned')").bind(ts, d.warranty_months || 0, d.warranty_until, d.customer || '', d.sale_id || null, ts, nd.id),
        devEventStmt(env, nd.id, 'warranty_swap_in', nd.status, 'sold', 'بديل ضمان للجهاز ' + d.imei1, claimId, user.id, ts),
        env.DB.prepare('INSERT INTO warranty_claims (id, device_id, sale_id, product_id, customer, kind, status, note, new_device_id, created_at, created_by, closed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').bind(claimId, d.id, d.sale_id || null, d.product_id, d.customer || '', 'replace', 'done', note, nd.id, ts, user.id || null, ts),
    ]);
    await devSyncQty(env, d.product_id);
    return json({ ok: true, claimId, kind, message: 'اتسجل الاستبدال، والجهاز البديل بقى على ضمان الجهاز القديم.' });
}
// POST /api/installments/cfg {interest, late, maxMonths} — the owner alone. Defaults: no interest, no late fee, 12 months max.
async function handleInstCfg(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'إعدادات التقسيط بيعدّلها صاحب المحل بس.' }, 403);
    const b = await req.json().catch(() => ({}));
    const cur = await instCfg(env);
    const out = { ...cur };
    if (b.interest != null) { const n = Number(b.interest); if (!Number.isFinite(n) || n < 0 || n > 100) return json({ ok: false, error: 'الفايدة نسبة من 0 لـ 100.' }, 400); out.interest = Math.round(n * 100) / 100; }
    if (b.late != null) { const n = Number(b.late); if (!Number.isFinite(n) || n < 0 || n > 100000000) return json({ ok: false, error: 'الغرامة مبلغ صح.' }, 400); out.late = Math.round(n); }
    if (b.maxMonths != null) { const n = Number(b.maxMonths); if (!Number.isInteger(n) || n < 1 || n > 120) return json({ ok: false, error: 'أقصى مدة من 1 لـ 120 شهر.' }, 400); out.maxMonths = n; }
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('inst_cfg', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(out)).run();
    return json({ ok: true, cfg: out });
}
// POST /api/installments/plan {saleId, months, startDate, note} — one tap from a credit invoice.
async function handleInstPlan(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureInstSchema(env);
    const b = await req.json().catch(() => ({}));
    const saleId = String(b.saleId || '');
    const sale = await env.DB.prepare('SELECT * FROM sales WHERE id = ? OR invoice_id = ?').bind(saleId, saleId).first();
    if (!sale) return json({ ok: false, error: 'الفاتورة مش موجودة.' }, 404);
    if (sale.method !== 'credit') return json({ ok: false, error: 'خطة الأقساط بتتعمل على فاتورة آجلة بس.' }, 400);
    const debt = await env.DB.prepare('SELECT * FROM debts WHERE sale_id = ?').bind(sale.id).first();
    const left = debt ? Math.max(0, debt.total - debt.paid) : 0;
    if (!left) return json({ ok: false, error: 'الفاتورة دي اتسددت، مفيش حاجة تتقسم.' }, 409);
    const dup = await env.DB.prepare('SELECT id FROM inst_plans WHERE sale_id = ?').bind(sale.id).first();
    if (dup) return json({ ok: false, error: 'الفاتورة دي عليها خطة أقساط بالفعل.' }, 409);
    const cfg = await instCfg(env);
    const months = Number(b.months);
    if (!Number.isInteger(months) || months < 1) return json({ ok: false, error: 'اكتب عدد الشهور.' }, 400);
    if (months > cfg.maxMonths) return json({ ok: false, error: 'أقصى مدة ' + cfg.maxMonths + ' شهر.' }, 400);
    const start = b.startDate ? Date.parse(String(b.startDate)) : now();
    if (!Number.isFinite(start)) return json({ ok: false, error: 'تاريخ البداية غلط.' }, 400);
    const interestAmt = Math.round(left * (Number(cfg.interest) || 0) / 100);
    const grand = left + interestAmt;
    const base = Math.floor(grand / months), rem = grand - base * months;
    const planId = uid(), ts = now();
    const stmts = [env.DB.prepare('INSERT INTO inst_plans (id, sale_id, debt_id, customer, total, months, interest, late, start_ts, note, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(planId, sale.id, debt ? debt.id : null, sale.customer || '', grand, months, interestAmt, cfg.late, start, String(b.note || '').trim().slice(0, 200), ts, user.id || null)];
    for (let i = 1; i <= months; i++) {
        const d = new Date(start); d.setMonth(d.getMonth() + (i - 1));
        stmts.push(env.DB.prepare('INSERT INTO inst_items (id, plan_id, no, due_ts, amount) VALUES (?,?,?,?,?)').bind(uid(), planId, i, d.getTime(), base + (i === months ? rem : 0)));
    }
    await env.DB.batch(stmts);
    return json({ ok: true, planId, months, total: grand, interest: interestAmt });
}
// POST /api/installments/pay {planId, no?, amount, method} — collects one installment into the safe.
async function handleInstPay(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureInstSchema(env);
    if (await dayClosed(env, Date.now())) return json({ ok: false, error: DAY_CLOSED_MSG }, 409);
    const b = await req.json().catch(() => ({}));
    const plan = await env.DB.prepare('SELECT * FROM inst_plans WHERE id = ?').bind(String(b.planId || '')).first();
    if (!plan) return json({ ok: false, error: 'الخطة مش موجودة.' }, 404);
    const item = await env.DB.prepare('SELECT * FROM inst_items WHERE plan_id = ? AND no = ?').bind(plan.id, Number(b.no) || 1).first();
    if (!item) return json({ ok: false, error: 'القسط مش موجود.' }, 404);
    if (item.paid_ts && item.paid_amount >= item.amount) return json({ ok: false, error: 'القسط ده اتحصّل قبل كده.' }, 409);
    const debt = plan.debt_id ? await env.DB.prepare('SELECT * FROM debts WHERE id = ?').bind(plan.debt_id).first() : null;
    const want = Math.max(0, item.amount - item.paid_amount);
    // Late fee: charged on an overdue installment the moment it is collected, as its own line.
    // It is never added to the amount due by itself, and only the owner can drop it before confirming.
    const today0 = Math.floor(Date.now() / 86400000);
    const overdue = Math.floor(Number(item.due_ts || 0) / 86400000) < today0;
    let fee = overdue ? Math.max(0, Number(plan.late) || 0) : 0;
    if (fee && (b.noFee === true || b.noFee === 1) && user.role === 'owner') fee = 0;
    const amount = toPiastres(b.amount);
    const pay = amount == null || amount <= 0 ? want : Math.min(amount, want);
    const applied = debt ? Math.min(pay, Math.max(0, debt.total - debt.paid)) : pay;
    const ts = now(), payId = uid();
    const stmts = [];
    if (debt && applied > 0) {
        stmts.push(env.DB.prepare('UPDATE debts SET paid = paid + ? WHERE id = ? AND paid + ? <= total').bind(applied, debt.id, applied));
        stmts.push(env.DB.prepare("INSERT INTO payments (id, debt_id, customer, amount, kind, ts, sale_id) VALUES (?,?,?,?,'payment',?,?)").bind(payId, debt.id, debt.customer, applied, ts, debt.sale_id || null));
    }
    stmts.push(env.DB.prepare('UPDATE inst_items SET paid_amount = paid_amount + ?, paid_ts = ?, payment_id = ? WHERE id = ? AND paid_amount < amount').bind(applied || pay, ts, payId, item.id));
    if (fee > 0) stmts.push(env.DB.prepare('INSERT INTO inst_fees (id, plan_id, item_no, customer, amount, ts, by_user) VALUES (?,?,?,?,?,?,?)').bind(uid(), plan.id, item.no, plan.customer || '', fee, ts, user.id || null));
    await env.DB.batch(stmts);
    const after = await env.DB.prepare('SELECT paid_amount FROM inst_items WHERE id = ?').bind(item.id).first();
    return json({ ok: true, paid: applied || pay, fee, itemNo: item.no, itemDone: !!(after && after.paid_amount >= item.amount) });
}
// POST /api/customers/no-credit {customer, on} — the switch that stops credit invoices for someone who does not pay.
async function handleNoCredit(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureInstSchema(env);
    const b = await req.json().catch(() => ({}));
    const name = String(b.customer || '').trim();
    if (!name) return json({ ok: false, error: 'اختار العميل الأول.' }, 400);
    const on = b.on === true || b.on === 1;
    await env.DB.prepare('UPDATE parties SET no_credit = ? WHERE kind = ? AND name = ?').bind(on ? 1 : 0, 'customer', name).run();
    return json({ ok: true, customer: name, noCredit: on });
}
// POST /api/imei-imei_devices/status {id, status, note}: manual status moves (reserve / unreserve / under repair / back).
// «مباع» is never set by hand: it only comes from a real invoice, so the shelf count can't lie.
// POST /api/imei-devices/cost {id, cost}: remember what THIS handset cost us, so its own margin is real
// (two phones of the same model can be bought at different prices). Empty cost clears it.
async function handleDeviceCost(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureDeviceSchema(env);
    const b = await req.json().catch(() => ({}));
    const id = String(b.id || '');
    const d = await env.DB.prepare('SELECT id FROM imei_devices WHERE id = ?').bind(id).first();
    if (!d) return json({ ok: false, error: 'الجهاز مش موجود.' }, 404);
    let cost = null;
    if (b.cost != null && b.cost !== '') { const c = toPiastres(b.cost); if (c == null || c < 0) return json({ ok: false, error: 'التكلفة غلط.' }, 400); cost = c; }
    await env.DB.prepare('UPDATE imei_devices SET cost = ?, updated_at = ? WHERE id = ?').bind(cost, now(), id).run();
    return json({ ok: true, cost });
}
async function handleDeviceStatus(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureDeviceSchema(env);
    const b = await req.json().catch(() => ({}));
    const d = await env.DB.prepare('SELECT id, product_id, status FROM imei_devices WHERE id = ?').bind(String(b.id || '')).first();
    if (!d) return json({ ok: false, error: 'الجهاز مش موجود.' }, 404);
    const to = String(b.status || '');
    if (!DEV_STATUSES.includes(to)) return json({ ok: false, error: 'الحالة مش معروفة.' }, 400);
    if (to === 'sold') return json({ ok: false, error: '«مباع» بتتسجل من فاتورة البيع بس. سجّل بيعة واختار الجهاز.' }, 400);
    if (d.status === 'sold') return json({ ok: false, error: 'الجهاز ده اتباع. لو رجع للمحل، اعمل مرتجع من الفاتورة.' }, 409);
    if (to === d.status) return json({ ok: true, unchanged: true });
    const ts = now(), note = String(b.note || '').trim().slice(0, 200);
    const kind = to === 'maint' ? 'maint_in' : (d.status === 'maint' ? 'maint_out' : (to === 'reserved' ? 'reserve' : (d.status === 'reserved' ? 'unreserve' : 'status')));
    const g = await env.DB.prepare('UPDATE imei_devices SET status = ?, updated_at = ? WHERE id = ? AND status = ?').bind(to, ts, d.id, d.status).run();
    if (!g.meta.changes) return json({ ok: false, error: 'حالة الجهاز اتغيرت في نفس اللحظة. حدّث الصفحة وجرب تاني.' }, 409);
    await devEventStmt(env, d.id, kind, d.status, to, note || DEV_KIND_AR[kind], '', user.id, ts).run();
    await devSyncQty(env, d.product_id);
    return json({ ok: true });
}
// POST /api/imei-imei_devices/delete {id}: only a device that never left the shop, and only manager/owner.
async function handleDeleteDevice(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureDeviceSchema(env);
    const b = await req.json().catch(() => ({}));
    const d = await env.DB.prepare('SELECT id, product_id, status, sale_id FROM imei_devices WHERE id = ?').bind(String(b.id || '')).first();
    if (!d) return json({ ok: false, error: 'الجهاز مش موجود.' }, 404);
    if (d.status === 'sold' || d.sale_id) return json({ ok: false, error: 'الجهاز ده اتباع، فمينفعش يتمسح. سجّل مرتجع لو رجع.' }, 409);
    await env.DB.batch([env.DB.prepare('DELETE FROM imei_device_events WHERE device_id = ?').bind(d.id), env.DB.prepare('DELETE FROM warranty_claims WHERE device_id = ?').bind(d.id), env.DB.prepare('DELETE FROM imei_devices WHERE id = ?').bind(d.id)]);
    await devSyncQty(env, d.product_id);
    return json({ ok: true });
}
// GET /api/imei-imei_devices/events?id=... — the device with its full movement history (purchase → maintenance → sale).
async function handleDeviceEvents(req, env, user) {
    await ensureDeviceSchema(env);
    const id = new URL(req.url).searchParams.get('id') || '';
    const d = await env.DB.prepare('SELECT d.*, p.name AS pname FROM imei_devices d LEFT JOIN products p ON p.id = d.product_id WHERE d.id = ?').bind(id).first();
    if (!d) return json({ ok: false, error: 'الجهاز مش موجود.' }, 404);
    const ev = await env.DB.prepare('SELECT id, kind, from_status, to_status, note, ref, ts, by_user FROM imei_device_events WHERE device_id = ? ORDER BY ts DESC, rowid DESC LIMIT 300').bind(id).all();
    const names = new Map(((await env.DB.prepare('SELECT id, display_name FROM users').all()).results || []).map(u => [u.id, u.display_name || '']));
    return json({ ok: true, device: { id: d.id, productId: d.product_id, product: d.pname || '', imei1: d.imei1, imei2: d.imei2 || '', color: d.color || '', storage: d.storage || '', cond: d.cond, status: d.status, notes: d.notes || '', saleId: d.sale_id || null, repairId: d.repair_id || null, createdAt: d.created_at, updatedAt: d.updated_at },
        events: ev.results.map(e => ({ id: e.id, kind: e.kind, from: e.from_status || '', to: e.to_status || '', note: e.note || '', ref: e.ref || '', ts: e.ts, by: names.get(e.by_user) || '' })) });
}
// A sold device that comes back through the invoice return flow.
function devReturnStmt(env, deviceId, saleId, userId, ts) {
    return [env.DB.prepare("UPDATE imei_devices SET status = 'returned', updated_at = ? WHERE id = ? AND status = 'sold'").bind(ts, deviceId),
        devEventStmt(env, deviceId, 'return', 'sold', 'returned', 'رجع للمخزن بمرتجع', saleId, userId, ts)];
}
// Maintenance link: a repair whose IMEI/serial matches a registered device puts that device under repair and
// gives it back to the shelf when the job is collected or rejected. A device already sold is left alone.
async function devRepairLink(env, serial, repairId, on, userId, ts) {
    const s = imeiNorm(serial);
    if (!s || s.length < 10) return null;
    const d = await env.DB.prepare('SELECT id, product_id, status FROM imei_devices WHERE imei1 = ? OR imei2 = ?').bind(s, s).first();
    if (!d) return null;
    if (on) {
        if (d.status === 'sold' || d.status === 'maint') { await env.DB.prepare('UPDATE repairs SET device_id = ? WHERE id = ?').bind(d.id, repairId).run(); return d.id; }
        const g = await env.DB.prepare("UPDATE imei_devices SET status = 'maint', repair_id = ?, updated_at = ? WHERE id = ? AND status = ?").bind(repairId, ts, d.id, d.status).run();
        if (g.meta.changes) await devEventStmt(env, d.id, 'maint_in', d.status, 'maint', 'دخل الصيانة', repairId, userId, ts).run();
        await env.DB.prepare('UPDATE repairs SET device_id = ? WHERE id = ?').bind(d.id, repairId).run();
        await devSyncQty(env, d.product_id);
        return d.id;
    }
    if (d.status !== 'maint') return d.id;
    const g = await env.DB.prepare("UPDATE imei_devices SET status = 'available', repair_id = NULL, claim_status = CASE WHEN claim_status = 'open' THEN 'done' ELSE claim_status END, updated_at = ? WHERE id = ? AND status = 'maint'").bind(ts, d.id).run();
    if (g.meta.changes) await devEventStmt(env, d.id, 'maint_out', 'maint', 'available', 'خرج من الصيانة ورجع للمخزن', repairId, userId, ts).run();
    await devSyncQty(env, d.product_id);
    return d.id;
}

// POST /api/theme: remember the look each account picked, so it follows them on another device.
async function handleSetTheme(req, env, user) {
    const b = await req.json().catch(() => ({}));
    const t = String(b.theme || '').slice(0, 20);
    if (t !== 'colors') return json({ ok: false, error: 'ثيم غير معروف.' }, 400);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind('theme_u_' + user.id, t).run();
    return json({ ok: true });
}

// POST /api/import-data (owner/manager): save the rows the app already showed in the preview. Products or customers.
async function handleImportData(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const kind = b.kind === 'customers' ? 'customers' : 'products';
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 500) : [];
    if (!rows.length) return json({ ok: false, error: 'مفيش سطور تستورد.' }, 400);
    const added = [], errors = [], skipped = [];
    if (kind === 'customers') {
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i] || {};
            const name = String(r.name || '').replace(/\s+/g, ' ').trim();
            const phone = String(r.phone || '').replace(/[^\d+]/g, '').slice(0, 20);
            if (!name) { errors.push({ row: i + 1, error: 'مفيش اسم.' }); continue; }
            if (name.length > 80) { errors.push({ row: i + 1, name, error: 'الاسم طويل (أقصى 80 حرف).' }); continue; }
            if (name === 'زبون نقدي') { errors.push({ row: i + 1, name, error: 'الاسم ده محجوز للبيع النقدي.' }); continue; }
            const ex = await env.DB.prepare("SELECT id FROM parties WHERE kind = 'customer' AND name = ?").bind(name).first();
            if (ex) { skipped.push({ row: i + 1, name, error: 'العميل موجود بالفعل.' }); continue; }
            await env.DB.prepare("INSERT INTO parties (id, kind, name, phone, created_at) VALUES (?,?,?,?,?)").bind(uid(), 'customer', name, phone || null, now()).run();
            added.push({ row: i + 1, name });
        }
        return json({ ok: true, added: added.length, skipped, errors });
    }
    await ensureProdCols(env); await ensureStockSchema(env);
    const wh = await defaultWarehouseId(env);
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i] || {};
        const name = String(r.name || '').replace(/\s+/g, ' ').trim();
        if (!name) { errors.push({ row: i + 1, error: 'مفيش اسم صنف.' }); continue; }
        if (name.length > 60) { errors.push({ row: i + 1, name, error: 'اسم الصنف طويل (أقصى 60 حرف).' }); continue; }
        const price = toPiastres(r.price), cost = toPiastres(r.cost);
        if (price == null || !(price > 0)) { errors.push({ row: i + 1, name, error: 'سعر البيع ناقص أو مش رقم.' }); continue; }
        const costV = cost == null ? 0 : cost;
        if (price <= costV) { errors.push({ row: i + 1, name, error: 'سعر البيع لازم يكون أعلى من سعر الشراء.' }); continue; }
        const qty = (r.qty == null || String(r.qty).trim() === '') ? 0 : parseQty(r.qty, true);
        if (qty == null) { errors.push({ row: i + 1, name, error: 'الكمية مش رقم صحيح.' }); continue; }
        // نفس الصنف الموجود بيتخطى الأول (مهم عشان الملف المصدَّر يترجع يتستورد من غير ما يتعامل كخطأ باركود).
        const dup = await env.DB.prepare('SELECT id FROM products WHERE name = ?').bind(name).first();
        if (dup) { skipped.push({ row: i + 1, name, error: 'الصنف موجود بالفعل.' }); continue; }
        const barcode = String(r.barcode || '').replace(/[^\w-]/g, '').slice(0, 40);
        if (barcode) {
            const bc = await env.DB.prepare('SELECT id FROM products WHERE barcode = ?').bind(barcode).first();
            if (bc) { errors.push({ row: i + 1, name, error: 'الباركود ده مستخدم لصنف تاني.' }); continue; }
        }
        const pid = uid();
        await env.DB.prepare('INSERT INTO products (id, name, category, barcode, qty, cost, price, low_at, created_at, wholesale, min_price, notes, active, unit, units) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
            .bind(pid, name, String(r.category || '').trim() || 'عام', barcode, qty, costV, price, null, now(), null, null, null, 1, 'قطعة', null).run();
        if (qty > 0) await stockApply(env, { productId: pid, warehouseId: wh, delta: qty, kind: 'purchase', reason: 'رصيد افتتاحي (استيراد)', userId: user.id });
        await env.DB.prepare('INSERT INTO price_history (id, product_id, old_cost, new_cost, old_price, new_price, ts, by_user) VALUES (?,?,NULL,?,NULL,?,?,?)').bind(uid(), pid, costV, price, now(), user.id).run();
        added.push({ row: i + 1, name });
    }
    return json({ ok: true, added: added.length, skipped, errors });
}

// POST /api/barcode/gen: hand out barcodes no product uses yet (owner/manager). Body: {ids:[productId]} fills the empty ones, {count:n} returns fresh codes.
async function handleBarcodeGen(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const ids = Array.isArray(b.ids) ? b.ids.slice(0, 300).map(String) : [];
    const want = Math.min(50, Math.max(0, Math.round(Number(b.count) || 0)));
    const free = async () => {
        for (let i = 0; i < 40; i++) {
            const c = '2' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0');
            const hit = await env.DB.prepare('SELECT 1 AS x FROM products WHERE barcode = ?').bind(c).first();
            if (!hit) return c;
        }
        return '';
    };
    const codes = [];
    for (const id of ids) {
        const p = await env.DB.prepare('SELECT barcode FROM products WHERE id = ?').bind(id).first();
        if (!p) continue;
        let code = p.barcode ? String(p.barcode) : '';
        if (!code) {
            code = await free();
            if (!code) continue;
            await env.DB.prepare('UPDATE products SET barcode = ? WHERE id = ?').bind(code, id).run();
        }
        codes.push({ id, barcode: code });
    }
    for (let i = 0; i < want; i++) { const c = await free(); if (c) codes.push({ id: '', barcode: c }); }
    return json({ ok: true, codes });
}

async function handleAddProduct(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const cost = toPiastres(b.cost), price = toPiastres(b.price);
    if (!b.name || !String(b.name).trim()) return json({ ok: false, error: 'اكتب اسم المنتج.' }, 400);
    const unitV = prodUnit(b.unit);
    const qty = parseQtyFor(unitV, b.qty, true);
    if (qty == null) return json({ ok: false, error: 'راجع الكمية: للمتر والكيلو ينفع كسور لحد 3 خانات، وللقطعة أعداد صحيحة بس.' }, 400);
    const lowAtV = (b.lowAt == null || b.lowAt === '') ? null : parseQty(b.lowAt);
    if (b.lowAt != null && b.lowAt !== '' && lowAtV == null) return json({ ok: false, error: 'حد التنبيه لازم يكون رقم صحيح من غير حروف أو كسور.' }, 400);
    if (qty < 0 || cost == null || price == null) return json({ ok: false, error: 'راجع الأرقام: الكمية صفر أو أكتر والأسعار بحد أقصى خانتين بعد العلامة.' }, 400);
    if (String(b.name).trim().length > 60) return json({ ok: false, error: 'اسم المنتج طويل (أقصى 60 حرف).' }, 400);
    // Registration rule (user 23:17:21): a sale product's selling price must be strictly higher than its purchase price. Maintenance parts can now be sold to traders, so the same rule covers them.
    if (price <= cost) return json({ ok: false, error: 'سعر البيع لازم يكون أعلى من سعر الشراء.' }, 400);
    // Wholesale price, minimum sale price and fractional pack units were removed (user): never stored for new products; old rows keep their data.
    const wholesale = null, minPrice = null;
    const notes = String(b.notes || '').trim(); if (notes.length > 300) return json({ ok: false, error: 'الملاحظات أقصاها 300 حرف.' }, 400);
    const unit = unitV;
    let unitsJson = null;
    if (false && Array.isArray(b.units) && b.units.length) {
        if (b.units.length > 5) return json({ ok: false, error: 'أقصى عدد وحدات إضافية 5.' }, 400);
        const us = [];
        for (const u of b.units) {
            const nm = String((u && u.name) || '').trim(), f = Number(u && u.factor), hasP = u && u.price != null && String(u.price).trim() !== '', pp = hasP ? toPiastres(u.price) : null;
            if (!nm || nm.length > 30 || !Number.isInteger(f) || f < 2 || f > 100000 || (hasP && pp == null)) return json({ ok: false, error: 'راجع الوحدات: اسم، وعدد القطع (رقم صحيح 2 أو أكتر)، وسعر صحيح.' }, 400);
            us.push({ name: nm, factor: f, price: pp });
        }
        unitsJson = JSON.stringify(us);
    }
    const image = b.image == null || b.image === '' ? null : String(b.image);
    if (image && (image.length > 70000 || !IMG_RE.test(image))) return json({ ok: false, error: 'الصورة لازم تكون JPEG صغيرة (أقصى حوالي 50 كيلو).' }, 400);
    // A product that is tracked by IMEI starts with no stock: every unit is a device row registered with its IMEI.
    const trackImei = b.trackImei === true && b.maint !== true;
    if (trackImei && qty > 0) return json({ ok: false, error: 'المنتج اللي بيتتبع بالأجهزة مابيدخلوش كمية افتتاحية. سيبها صفر وسجّل كل جهاز بالـIMEI من شاشة الأجهزة.' }, 400);
    const newPid = uid();
    await ensureProdCols(env);
    await ensureStockSchema(env); // before the row exists, so the opening quantity is not counted twice
    if (b.maint === true && String(b.category || '').trim()) { const mr = await env.DB.prepare("SELECT value FROM settings WHERE key = 'maint_cats'").first(); let ml = []; try { ml = JSON.parse((mr && mr.value) || '[]'); } catch (e) { ml = []; } if (!Array.isArray(ml) || !ml.includes(String(b.category).trim())) return json({ ok: false, error: 'صنف الصيانة ده مش موجود. أضفه من أصناف الصيانة.' }, 400); }
    await env.DB.prepare('INSERT INTO products (id, name, category, barcode, qty, cost, price, low_at, created_at, wholesale, min_price, notes, active, unit, units) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(newPid, String(b.name).trim(), (b.category || '').trim() || 'عام', (b.barcode || '').trim(), qty, cost, price,
            lowAtV, now(), wholesale, minPrice, notes || null, b.active === false || b.active === 0 || b.active === '0' ? 0 : 1, unit, unitsJson).run();
    if (b.maint === true) await env.DB.prepare('UPDATE products SET maint = 1 WHERE id = ?').bind(newPid).run();
    if (trackImei) { await ensureDeviceSchema(env); await env.DB.prepare('UPDATE products SET track_imei = 1 WHERE id = ?').bind(newPid).run(); }
    if (image) { await ensureImgTable(env); await env.DB.prepare('INSERT OR REPLACE INTO product_images (product_id, data, created_at) VALUES (?,?,?)').bind(newPid, image, now()).run(); }
    if (qty > 0) {
        const wh = await defaultWarehouseId(env);
        await stockApply(env, { productId: newPid, warehouseId: wh, delta: qty, kind: 'purchase', reason: 'رصيد افتتاحي', userId: user.id });
    }
    await env.DB.prepare('INSERT INTO price_history (id, product_id, old_cost, new_cost, old_price, new_price, ts, by_user) VALUES (?,?,NULL,?,NULL,?,?,?)').bind(uid(), newPid, cost, price, now(), user.id).run();
    return json({ ok: true });
}

// Coded sale guards shared by edit/delete: cash/vodafone only, nothing returned, no customer debt on the invoice.
async function codedSaleGuard(env, sale) {
    if (sale.device_id) return 'البيعة دي مربوطة بجهاز بالـIMEI، فماتتعدلش وماتتمسحش. لو رجع، اعمل مرتجع من الفاتورة.';
    if (sale.returned_qty > 0) return 'البيعة دي عليها مرتجع مسجل، فماتتغيرش حفاظًا على السجل. كمّل بالمرتجع.';
    if (sale.method === 'credit') return 'البيعة الآجل المكوّدة اعملها مرتجع علشان الدين والمخزون يفضلوا مظبوطين.';
    const ids = sale.invoice_id ? (await env.DB.prepare('SELECT id FROM sales WHERE invoice_id = ?').bind(sale.invoice_id).all()).results.map(r => r.id) : [sale.id];
    for (const id of ids) {
        const d = await env.DB.prepare('SELECT id FROM debts WHERE sale_id = ?').bind(id).first();
        if (d) return 'الفاتورة دي عليها دين جزئي على العميل، فماتتغيرش من هنا. اعمل مرتجع.';
    }
    return null;
}
async function editCodedSale(req, env, sale, user) {
    const bad = await codedSaleGuard(env, sale); if (bad) return json({ ok: false, error: bad }, 409);
    const b = await req.json().catch(() => ({}));
    const qty = parseQty(b.qty), price = toPiastres(b.price);
    if (qty == null || qty < 1 || price == null) return json({ ok: false, error: 'راجع الكمية والسعر (بحد أقصى خانتين بعد العلامة).' }, 400);
    if (price < sale.cost) return json({ ok: false, error: 'هذا السعر ممنوع البيع به.' }, 409);
    const prod = await env.DB.prepare('SELECT id, qty FROM products WHERE id = ?').bind(sale.product_id).first();
    if (!prod) return json({ ok: false, error: 'المنتج مش موجود.' }, 404);
    const delta = qty - sale.qty;
    if (delta > prod.qty) return json({ ok: false, error: `المتاح في المخزون ${prod.qty} بس.` }, 409);
    const disc = sale.list_price == null ? 0 : Math.max(0, sale.list_price - price);
    const r = await env.DB.batch([
        env.DB.prepare('UPDATE products SET qty = qty - ? WHERE id = ? AND qty - ? >= 0').bind(delta, sale.product_id, delta),
        env.DB.prepare('UPDATE sales SET qty = ?, price = ?, total = ?, discount_unit = ? WHERE id = ? AND returned_qty = 0').bind(qty, price, price * qty, disc, sale.id),
    ]);
    if (!r[0].meta.changes) return json({ ok: false, error: 'المخزون اتغير. حدّث الصفحة وجرب تاني.' }, 409);
    await stockSyncProduct(env, sale.product_id, 'edit', 'تعديل فاتورة', sale.id, user && user.id);
    return json({ ok: true });
}
async function deleteCodedSale(env, sale, user) {
    const bad = await codedSaleGuard(env, sale); if (bad) return json({ ok: false, error: bad }, 409);
    await env.DB.batch([
        env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(sale.qty, sale.product_id),
        env.DB.prepare('DELETE FROM sale_refunds WHERE sale_id = ?').bind(sale.id),
        env.DB.prepare("DELETE FROM dept_links WHERE ref_kind = 'sale' AND ref_id = ?").bind(sale.id),
        env.DB.prepare('DELETE FROM sales WHERE id = ? AND returned_qty = 0').bind(sale.id),
    ]);
    await stockSyncProduct(env, sale.product_id, 'edit', 'حذف فاتورة', sale.id, user && user.id);
    return json({ ok: true });
}

// POST /api/sales/:id/edit (manager+) — uncoded: name/qty/price/cost. Coded: qty/price only, cash/vodafone, no returns, stock adjusted.
async function handleEditSale(req, env, user, saleId) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const sale = await env.DB.prepare('SELECT * FROM sales WHERE id = ?').bind(saleId).first();
    if (!sale) return json({ ok: false, error: 'البيعة مش موجودة.' }, 404);
    if (sale.product_id) return await editCodedSale(req, env, sale, user);
    if (sale.returned_qty > 0) return json({ ok: false, error: 'البيعة دي عليها مرتجع مسجل، فماتتعدلش حفاظًا على السجل. ارجع الباقي أو سجّل بيعة جديدة.' }, 409);
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').trim();
    const qty = parseQty(b.qty);
    if (qty == null) return json({ ok: false, error: 'الكمية لازم تكون رقم صحيح من غير حروف أو كسور.' }, 400);
    const price = toPiastres(b.price);
    const cost = (b.cost == null || b.cost === '') ? null : toPiastres(b.cost);
    if (!name || qty < 1 || price == null || ((b.cost != null && b.cost !== '') && cost == null))
        return json({ ok: false, error: 'راجع الاسم والكمية والسعر (بحد أقصى خانتين بعد العلامة).' }, 400);
    if (price * qty > MAX_PI) return json({ ok: false, error: 'إجمالي كبير جدًا.' }, 400);
    if (cost != null && price < cost) return json({ ok: false, error: 'هذا السعر ممنوع البيع به.' }, 409);
    const total = price * qty;
    if (sale.method === 'credit') {
        const debt = await env.DB.prepare('SELECT * FROM debts WHERE sale_id = ?').bind(saleId).first();
        if (debt && debt.paid > total)
            return json({ ok: false, error: `العميل دفع ${(debt.paid / 100).toFixed(2)} من الدين، والإجمالي الجديد أقل من المدفوع. راجع المديونية الأول.` }, 409);
        await env.DB.batch([
            env.DB.prepare('UPDATE sales SET name = ?, qty = ?, price = ?, cost = ?, cost_unknown = ?, total = ? WHERE id = ?')
                .bind(name, qty, price, cost ?? 0, cost == null ? 1 : 0, total, saleId),
            ...(debt ? [env.DB.prepare('UPDATE debts SET total = ? WHERE id = ?').bind(total, debt.id)] : []),
        ]);
    } else {
        await env.DB.prepare('UPDATE sales SET name = ?, qty = ?, price = ?, cost = ?, cost_unknown = ?, total = ? WHERE id = ?')
            .bind(name, qty, price, cost ?? 0, cost == null ? 1 : 0, total, saleId).run();
    }
    return json({ ok: true });
}

// POST /api/sales/:id/delete (manager+) — uncoded only, and only while no return or payment touched it.
async function handleDeleteSale(req, env, user, saleId) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const sale = await env.DB.prepare('SELECT * FROM sales WHERE id = ?').bind(saleId).first();
    if (!sale) return json({ ok: false, error: 'البيعة مش موجودة.' }, 404);
    if (sale.product_id) return await deleteCodedSale(env, sale, user);
    if (sale.returned_qty > 0) return json({ ok: false, error: 'البيعة دي عليها مرتجع مسجل، فماتتحذفش حفاظًا على السجل.' }, 409);
    const debt = sale.method === 'credit' ? await env.DB.prepare('SELECT * FROM debts WHERE sale_id = ?').bind(saleId).first() : null;
    if (debt && debt.paid > 0) return json({ ok: false, error: 'العميل سدد من الدين ده، فالفاتورة ماتتحذفش. اعمل مرتجع بالتسوية المناسبة.' }, 409);
    await env.DB.batch([
        env.DB.prepare('DELETE FROM debts WHERE sale_id = ?').bind(saleId),
        env.DB.prepare('DELETE FROM sale_refunds WHERE sale_id = ?').bind(saleId),
        env.DB.prepare("DELETE FROM dept_links WHERE ref_kind = 'sale' AND ref_id = ?").bind(saleId),
        env.DB.prepare('DELETE FROM sales WHERE id = ?').bind(saleId),
    ]);
    return json({ ok: true });
}

// POST /api/products/delete (manager+) — only when nothing references the product; history-bearing products stay for audit.
async function handleDeleteProduct(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    if (!b.id) return json({ ok: false, error: 'حدد المنتج.' }, 400);
    const id = String(b.id);
    await ensureRepairs(env);
    const refs = await env.DB.prepare('SELECT (SELECT COUNT(*) FROM sales WHERE product_id = ?) AS s, (SELECT COUNT(*) FROM purchase_lines WHERE product_id = ?) AS p, (SELECT COUNT(*) FROM repair_parts WHERE product_id = ?) AS r, (SELECT COUNT(*) FROM maint_sales WHERE product_id = ?) AS m').bind(id, id, id, id).first();
    if ((refs && refs.s) || (refs && refs.p) || (refs && refs.r) || (refs && refs.m)) return json({ ok: false, error: 'المنتج ده ليه حركات بيع أو شراء، مينفعش يتمسح علشان السجلات تفضل مظبوطة.' }, 409);
    await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
    return json({ ok: true });
}


// POST /api/maint-categories {op:'add'|'rename'|'delete', name, to?}: maintenance-only categories, kept apart from the shop categories table (settings row maint_cats).
async function handleMaintCategories(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureProdCols(env);
    const b = await req.json().catch(() => ({}));
    const norm = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'maint_cats'").first();
    let list = []; try { const a = JSON.parse((row && row.value) || '[]'); if (Array.isArray(a)) list = a.filter(x => typeof x === 'string'); } catch (e) { list = []; }
    const name = norm(b.name), op = String(b.op || 'add');
    if (!name) return json({ ok: false, error: 'اكتب اسم الصنف.' }, 400);
    if (name.length > 40) return json({ ok: false, error: 'اسم الصنف أطول من المسموح.' }, 400);
    const save = (l) => env.DB.prepare("INSERT INTO settings (key, value) VALUES ('maint_cats', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(l));
    if (op === 'add') {
        if (list.includes(name)) return json({ ok: false, error: 'الصنف ده موجود قبل كده.' }, 409);
        await save([...list, name]).run(); return json({ ok: true });
    }
    if (!list.includes(name)) return json({ ok: false, error: 'الصنف مش موجود.' }, 404);
    if (op === 'rename') {
        const to = norm(b.to); if (!to) return json({ ok: false, error: 'اكتب الاسم الجديد.' }, 400); if (to.length > 40) return json({ ok: false, error: 'اسم الصنف أطول من المسموح.' }, 400);
        if (to !== name && list.includes(to)) return json({ ok: false, error: 'الصنف ده موجود قبل كده.' }, 409);
        await env.DB.batch([save(list.map(x => x === name ? to : x)), env.DB.prepare('UPDATE products SET category = ? WHERE maint = 1 AND category = ?').bind(to, name)]);
        return json({ ok: true });
    }
    if (op === 'delete') {
        const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM products WHERE maint = 1 AND category = ?').bind(name).first()).n;
        if (n > 0) return json({ ok: false, error: 'في ' + n + ' قطعة على الصنف ده. غيّر صنفها الأول (أو أعد تسميته).' }, 409);
        await save(list.filter(x => x !== name)).run(); return json({ ok: true });
    }
    return json({ ok: false, error: 'عملية غير معروفة.' }, 400);
}
// POST /api/categories — add a product category (same permission as adding a product).
async function handleAddCategory(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return json({ ok: false, error: 'اكتب اسم الصنف.' }, 400);
    try {
        await env.DB.prepare('INSERT INTO categories (id, name, created_at) VALUES (?,?,?)').bind(uid(), name, now()).run();
    } catch (e) {
        return json({ ok: false, error: 'الصنف ده موجود قبل كده.' }, 409);
    }
    return json({ ok: true });
}

// POST /api/categories/rename (manager+) — renames the category and every product tagged with it, atomically.
async function handleRenameCategory(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').trim();
    if (!name) return json({ ok: false, error: 'اكتب الاسم الجديد.' }, 400);
    if (name.length > 30) return json({ ok: false, error: 'اسم الصنف أقصاه 30 حرف.' }, 400);
    let oldName = null, id = null;
    if (b.id) { const old = await env.DB.prepare('SELECT id, name FROM categories WHERE id = ?').bind(String(b.id)).first(); if (!old) return json({ ok: false, error: 'الصنف مش موجود.' }, 404); oldName = old.name; id = old.id; }
    else { oldName = String(b.from || '').trim(); if (!oldName) return json({ ok: false, error: 'حدد الصنف.' }, 400); const row = await env.DB.prepare('SELECT id FROM categories WHERE name = ?').bind(oldName).first(); id = row ? row.id : null; }
    if (name === oldName) return json({ ok: true });
    const dupC = await env.DB.prepare('SELECT 1 FROM categories WHERE name = ?').bind(name).first();
    const dupP = await env.DB.prepare('SELECT 1 FROM products WHERE category = ? LIMIT 1').bind(name).first();
    if (dupC || dupP) return json({ ok: false, error: 'فيه صنف بالاسم ده قبل كده.' }, 409);
    const stmts = [env.DB.prepare('UPDATE products SET category = ? WHERE category = ?').bind(name, oldName)];
    if (id) stmts.unshift(env.DB.prepare('UPDATE categories SET name = ? WHERE id = ?').bind(name, id));
    await env.DB.batch(stmts);
    return json({ ok: true });
}

// POST /api/categories/delete (manager+) — removes it from the list; products keep their tag text.
async function handleDeleteCategory(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    let name = null;
    if (b.id) { const row = await env.DB.prepare('SELECT name FROM categories WHERE id = ?').bind(String(b.id)).first(); if (!row) return json({ ok: false, error: 'الصنف مش موجود.' }, 404); name = row.name; }
    else name = String(b.name || '').trim();
    if (!name) return json({ ok: false, error: 'حدد الصنف.' }, 400);
    // Products are never deleted. If any use this category, the caller must pick the destination category (moveTo).
    const cnt = (await env.DB.prepare('SELECT COUNT(*) AS n FROM products WHERE category = ?').bind(name).first()).n;
    const moveTo = String(b.moveTo || '').trim();
    if (cnt > 0 && (!moveTo || moveTo === name || moveTo.length > 30)) return json({ ok: false, error: 'اختار الصنف اللي هتنقل له المنتجات قبل المسح.' }, 400);
    const stmts = [];
    if (cnt > 0) stmts.push(env.DB.prepare('UPDATE products SET category = ? WHERE category = ?').bind(moveTo, name));
    stmts.push(env.DB.prepare('DELETE FROM categories WHERE name = ?').bind(name));
    await env.DB.batch(stmts);
    return json({ ok: true });
}

// POST /api/sales  — coded: {productId, qty, customer, method}; uncoded: {name, qty, price, cost?, customer, method}
// Durable sales invoice numbers (ES01, ES02...): sales.inv_no, one per invoice (lines share it), from a monotonic counter that never reuses a number even after a sale is cancelled.
// Legacy rows (and rows from a restore/import that carries no inv_no) are numbered once, oldest first, and never renumbered. Original ids are untouched.
const ES_BUMP = "INSERT INTO counters (name, val) VALUES ('es', (SELECT COALESCE(MAX(inv_no),0) FROM sales) + 1) ON CONFLICT(name) DO UPDATE SET val = MAX(val, (SELECT COALESCE(MAX(inv_no),0) FROM sales)) + 1";
const ES_CUR = "(SELECT val FROM counters WHERE name = 'es')";
async function ensureSaleNos(env) {
    await ensureSalesSchema(env);
    if (!ensureSaleNos.tbl) {
        await env.DB.prepare('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, val INTEGER NOT NULL)').run();
        const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('sales')").all();
        if (!cols.results.some(c => c.name === 'inv_no')) await env.DB.prepare('ALTER TABLE sales ADD COLUMN inv_no INTEGER').run();
        ensureSaleNos.tbl = true;
    }
    const miss = await env.DB.prepare('SELECT 1 AS x FROM sales WHERE inv_no IS NULL LIMIT 1').first();
    if (!miss) return;
    const groups = (await env.DB.prepare('SELECT COALESCE(invoice_id, id) AS k, MIN(ts) AS t, MIN(id) AS m FROM sales WHERE inv_no IS NULL GROUP BY COALESCE(invoice_id, id) ORDER BY t, m').all()).results;
    const base = (await env.DB.prepare("SELECT MAX(COALESCE((SELECT MAX(inv_no) FROM sales), 0), COALESCE((SELECT val FROM counters WHERE name = 'es'), 0)) AS v").first()).v || 0;
    // (Dec 11) one statement instead of one UPDATE per invoice. Legacy rows used to cost one write each, in batches
    // of 90, on every fresh isolate until the run finished: measured 25k rows 48s and 50k rows 190s on first open.
    // Same numbering as before: oldest invoice first, assigned once, never renumbered.
    await env.DB.prepare(`WITH g AS (SELECT COALESCE(invoice_id, id) AS k, MIN(ts) AS t, MIN(id) AS m FROM sales WHERE inv_no IS NULL GROUP BY COALESCE(invoice_id, id)),
        o AS (SELECT k, ROW_NUMBER() OVER (ORDER BY t, m) AS rn FROM g)
        UPDATE sales SET inv_no = ? + (SELECT rn FROM o WHERE o.k = COALESCE(sales.invoice_id, sales.id)) WHERE inv_no IS NULL`).bind(base).run();
    await env.DB.prepare("INSERT INTO counters (name, val) VALUES ('es', ?) ON CONFLICT(name) DO UPDATE SET val = MAX(val, excluded.val)").bind(base + groups.length).run();
}
// MA01, MA02... for purchase invoices and ER01, ER02... for return invoices (user voice Nov 29: every invoice in the
// shop carries one of ES/ER/SH/TR/MA and no other codes). Same durable-counter pattern as ES: assigned once by the
// server, never reused, legacy rows numbered once oldest-first and never renumbered. Stored ids are never rewritten.
const MA_BUMP = "INSERT INTO counters (name, val) VALUES ('ma', (SELECT COALESCE(MAX(inv_no),0) FROM purchases) + 1) ON CONFLICT(name) DO UPDATE SET val = MAX(val, (SELECT COALESCE(MAX(inv_no),0) FROM purchases)) + 1";
const MA_CUR = "(SELECT val FROM counters WHERE name = 'ma')";
async function ensurePurchaseNos(env) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, val INTEGER NOT NULL)').run();
    if (!ensurePurchaseNos.col) {
        const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('purchases')").all();
        if (!cols.results.some(c => c.name === 'inv_no')) await env.DB.prepare('ALTER TABLE purchases ADD COLUMN inv_no INTEGER').run();
        ensurePurchaseNos.col = true;
    }
    const miss = await env.DB.prepare('SELECT 1 AS x FROM purchases WHERE inv_no IS NULL LIMIT 1').first();
    if (!miss) return;
    const rows = (await env.DB.prepare('SELECT id FROM purchases WHERE inv_no IS NULL ORDER BY ts, id').all()).results;
    const base = (await env.DB.prepare("SELECT MAX(COALESCE((SELECT MAX(inv_no) FROM purchases), 0), COALESCE((SELECT val FROM counters WHERE name = 'ma'), 0)) AS v").first()).v || 0;
    // (Dec 11) same single-statement numbering as ensureSaleNos: one write for the whole backlog, oldest first.
    await env.DB.prepare(`WITH o AS (SELECT id, ROW_NUMBER() OVER (ORDER BY ts, id) AS rn FROM purchases WHERE inv_no IS NULL)
        UPDATE purchases SET inv_no = ? + (SELECT rn FROM o WHERE o.id = purchases.id) WHERE inv_no IS NULL`).bind(base).run();
    await env.DB.prepare("INSERT INTO counters (name, val) VALUES ('ma', ?) ON CONFLICT(name) DO UPDATE SET val = MAX(val, excluded.val)").bind(base + rows.length).run();
}
const ER_BUMP = "INSERT INTO counters (name, val) VALUES ('er', (SELECT COALESCE(MAX(ret_no),0) FROM return_log) + 1) ON CONFLICT(name) DO UPDATE SET val = MAX(val, (SELECT COALESCE(MAX(ret_no),0) FROM return_log)) + 1";
const ER_CUR = "(SELECT val FROM counters WHERE name = 'er')";
async function ensureReturnNos(env) {
    await ensureReturnLog(env);
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, val INTEGER NOT NULL)').run();
    if (!ensureReturnNos.col) {
        const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('return_log')").all();
        if (!cols.results.some(c => c.name === 'ret_no')) await env.DB.prepare('ALTER TABLE return_log ADD COLUMN ret_no INTEGER').run();
        ensureReturnNos.col = true;
    }
    const miss = await env.DB.prepare('SELECT 1 AS x FROM return_log WHERE ret_no IS NULL LIMIT 1').first();
    if (!miss) return;
    const rows = (await env.DB.prepare('SELECT id FROM return_log WHERE ret_no IS NULL ORDER BY ts, id').all()).results;
    const base = (await env.DB.prepare("SELECT MAX(COALESCE((SELECT MAX(ret_no) FROM return_log), 0), COALESCE((SELECT val FROM counters WHERE name = 'er'), 0)) AS v").first()).v || 0;
    // (Dec 11) one statement, same numbering: oldest return first.
    await env.DB.prepare(`WITH o AS (SELECT id, ROW_NUMBER() OVER (ORDER BY ts, id) AS rn FROM return_log WHERE ret_no IS NULL)
        UPDATE return_log SET ret_no = ? + (SELECT rn FROM o WHERE o.id = return_log.id) WHERE ret_no IS NULL`).bind(base).run();
    await env.DB.prepare("INSERT INTO counters (name, val) VALUES ('er', ?) ON CONFLICT(name) DO UPDATE SET val = MAX(val, excluded.val)").bind(base + rows.length).run();
}
async function ensureSalesSchema(env) {
    if (ensureSalesSchema.done) return;
    // Group 10 (Dec 7 2026): one-step exchange — the old items come back and the new ones go out on the same
    // invoice, and only the difference is settled. One row per exchange keeps the audit trail.
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS exchanges (id TEXT PRIMARY KEY, sale_id TEXT NOT NULL, invoice_id TEXT NOT NULL, back_total INTEGER NOT NULL, take_total INTEGER NOT NULL, diff INTEGER NOT NULL, method TEXT NOT NULL, note TEXT, ts INTEGER NOT NULL, created_by TEXT)').run();
    // تقسيم الدفع (بند 1): أكتر من طريقة على نفس الفاتورة، سطر لكل مبلغ عشان الخزنة والمحفظة يتقفلوا صح.
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS sale_pays (id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL, method TEXT NOT NULL, amount INTEGER NOT NULL, ts INTEGER NOT NULL, created_by TEXT)').run();
    const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('sales')").all();
    if (!cols.results.some(c => c.name === 'invoice_id')) await env.DB.prepare('ALTER TABLE sales ADD COLUMN invoice_id TEXT').run();
    if (!cols.results.some(c => c.name === 'list_price')) await env.DB.prepare('ALTER TABLE sales ADD COLUMN list_price INTEGER').run();
    if (!cols.results.some(c => c.name === 'discount_unit')) await env.DB.prepare('ALTER TABLE sales ADD COLUMN discount_unit INTEGER NOT NULL DEFAULT 0').run();
    if (!cols.results.some(c => c.name === 'below_cost_auth')) await env.DB.prepare('ALTER TABLE sales ADD COLUMN below_cost_auth INTEGER NOT NULL DEFAULT 0').run();
    // Tax (group 4): the tax booked on this line and the rate/inclusive flag it was booked with, so an old invoice keeps its own numbers.
    if (!cols.results.some(c => c.name === 'tax')) await env.DB.prepare('ALTER TABLE sales ADD COLUMN tax INTEGER NOT NULL DEFAULT 0').run();
    if (!cols.results.some(c => c.name === 'tax_rate')) await env.DB.prepare('ALTER TABLE sales ADD COLUMN tax_rate REAL NOT NULL DEFAULT 0').run();
    if (!cols.results.some(c => c.name === 'tax_incl')) await env.DB.prepare('ALTER TABLE sales ADD COLUMN tax_incl INTEGER NOT NULL DEFAULT 0').run();
    const pc = await env.DB.prepare("SELECT name FROM pragma_table_info('payments')").all();
    if (!pc.results.some(c => c.name === 'wallet')) await env.DB.prepare('ALTER TABLE payments ADD COLUMN wallet TEXT').run();
    // Additive (dated profit ledger): keep the sale link on payments even after a debt row is deleted, and record every return with its date.
    if (!pc.results.some(c => c.name === 'sale_id')) await env.DB.prepare('ALTER TABLE payments ADD COLUMN sale_id TEXT').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS sale_returns (id TEXT PRIMARY KEY, sale_id TEXT NOT NULL, qty INTEGER NOT NULL, amount INTEGER NOT NULL, ts INTEGER NOT NULL, credit INTEGER NOT NULL DEFAULT 0)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS invoice_discounts (invoice_id TEXT PRIMARY KEY, kind TEXT NOT NULL, value INTEGER NOT NULL, amount INTEGER NOT NULL, ts INTEGER NOT NULL, by_user TEXT)').run();
    try { await env.DB.prepare('ALTER TABLE sales ADD COLUMN inv_disc INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    // اسم طريقة الدفع اللي الكاشير شافها على الشاشة (المجموعة السابعة، بند ٤): بيتطبع على الفاتورة، والحسابات على الهدف.
    try { await env.DB.prepare('ALTER TABLE sales ADD COLUMN method_label TEXT').run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    await env.DB.prepare('UPDATE payments SET sale_id = (SELECT d.sale_id FROM debts d WHERE d.id = payments.debt_id) WHERE sale_id IS NULL AND debt_id IS NOT NULL').run();
    ensureSalesSchema.done = true;
}
// POST /api/sales with {lines:[{productId,qty}|{name,price,cost,qty}], customer, method, deptAccount, ref}: one invoice, several lines.
// Every line is its own sales row (so returns, debts, cash and reports keep working per line), tied by invoice_id. Stock is all-or-nothing.
// Tax on one line: 'added' raises the line (and the debt) by the tax, 'inclusive' leaves the total alone and only
// books the portion that is tax, so the invoice can show it as its own line.
function taxOnLine(amount, cfg) {
    if (!cfg || !cfg.taxOn || !(cfg.taxRate > 0) || !(amount > 0)) return 0;
    return cfg.taxInclusive ? Math.round(amount * cfg.taxRate / (100 + cfg.taxRate)) : Math.round(amount * cfg.taxRate / 100);
}

// An invoice-level discount is a percent or a fixed amount taken off the whole invoice after the item discounts and
// before the tax. The cashier is limited by the percent the owner sets in the settings (10% by default).
function parseInvoiceDiscount(d, grand) {
    if (!d || d.value == null || String(d.value).trim() === '') return { kind: '', value: 0, amount: 0 };
    const raw = String(d.value).trim();
    if (d.type === 'percent') {
        const pct = Number(raw.replace(/[^0-9.]/g, ''));
        if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) return { err: 'نسبة خصم الفاتورة لازم تكون أكبر من صفر وأقل من 100.' };
        return { kind: 'percent', value: pct, amount: Math.min(grand, Math.round(grand * pct / 100)) };
    }
    const amt = toPiastres(raw);
    if (amt == null || amt < 1) return { err: 'اكتب مبلغ خصم صحيح (بحد أقصى خانتين بعد العلامة).' };
    if (amt >= grand) return { err: 'خصم الفاتورة لازم يكون أقل من إجمالي الفاتورة.' };
    return { kind: 'amount', value: amt, amount: amt };
}
async function cashierDiscMax(env) {
    const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'discMax'").first();
    const n = r ? Number(r.value) : NaN;
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 10;
}

async function handleRecordInvoice(b, env, user) {
    if (b.method != null && b.method !== '' && !['cash', 'vodafone', 'credit'].includes(b.method)) return json({ ok: false, error: 'طريقة الدفع غير معروفة.' }, 400);
    const method0 = b.method === 'credit' ? 'credit' : (b.method === 'vodafone' ? 'vodafone' : 'cash');
    // Partial payment: received amount goes to the chosen destination (cash/vodafone), the remainder is a customer debt.
    const hasRecv = b.received != null && String(b.received).trim() !== '' && method0 !== 'credit';
    let recvP = 0;
    if (hasRecv) { recvP = toPiastres(b.received); if (recvP == null || recvP < 0) return json({ ok: false, error: 'اكتب المبلغ المستلم صح.' }, 400); }
    const method = method0;
    if (b.deptAccount === 'wallet') return json({ ok: false, error: 'التحصيل في محفظة فودافون كاش اتقفل. اختار فودافون كاش وهيدخل خزنة المحل.' }, 400);
    const deptAcct = ['drawer', 'ip', 'ipname'].includes(b.deptAccount) ? b.deptAccount : ''; // Vodafone Cash sales no longer go to the service wallet: the money lands in the main shop safe (VF_MAIN_FROM).
    if (deptAcct && !(method === 'cash' || (deptAcct === 'wallet' && method === 'vodafone'))) return json({ ok: false, error: 'التحصيل في درج الكاش للبيع النقدي أو فودافون كاش بس.' }, 400);
    if (deptAcct) await ensureEmpSchema(env);
    if (!Array.isArray(b.lines) || b.lines.length < 1 || b.lines.length > 40) return json({ ok: false, error: 'الفاتورة لازم يكون فيها صنف واحد على الأقل (حد أقصى 40).' }, 400);
    const customer = (b.customer || '').trim() || (method === 'credit' ? '' : 'زبون نقدي');
    if (method === 'credit' && !customer) return json({ ok: false, error: 'البيع الآجل محتاج اسم العميل.' }, 400);
    // «منع الآجل»: a customer the owner switched off gets no credit invoice at all, on any device.
    if (method === 'credit' && customer) {
        try {
            await ensureInstSchema(env);
            const nc = await env.DB.prepare("SELECT no_credit FROM parties WHERE kind = 'customer' AND name = ?").bind(customer).first();
            if (nc && nc.no_credit) return json({ ok: false, error: 'العميل «' + customer + '» متوقف عنه الآجل. خليه يدفع كاش أو اقفل المفتاح من كارت العميل.' }, 400);
        } catch (e) { }
    }
    const ref = b.ref ? String(b.ref) : null;
    await ensureSaleNos(env);
    await ensureSalesSchema(env);
    await ensureDeviceSchema(env);
    // retry of an invoice already written: hand back the same invoice id, no second sale, no second stock movement
    if (ref) { const dup = await env.DB.prepare('SELECT id, invoice_id, inv_no FROM sales WHERE ref = ?').bind(ref + '#0').first(); if (dup) return json({ ok: true, deduped: true, invoiceId: dup.invoice_id || dup.id, invNo: dup.inv_no == null ? null : dup.inv_no }); }
    const parsed = [];
    for (const l of b.lines) {
        const qty = parseQtyLoose(l && l.qty);
        if (qty == null || !(qty > 0)) return json({ ok: false, error: 'الكمية لازم تكون أكبر من صفر.' }, 400);
        if (l.productId) {
            parsed.push({ productId: String(l.productId), qty, deviceId: l.deviceId ? String(l.deviceId) : null, expectPrice: Number.isInteger(l.expectPrice) ? l.expectPrice : null, discount: l.discount || null, unitPrice: l.unitPrice == null || l.unitPrice === '' ? null : l.unitPrice });
        if (l.discount) {
            // خصم الصنف اتشال: السعر بيتكتب في سطر الفاتورة، والخصم على الفاتورة كلها.
            return json({ ok: false, error: 'خصم الصنف اتشال. اكتب سعر الوحدة اللي عايزه في السطر، أو حط خصم على الفاتورة كلها.' }, 400);
        }
        if (l.unitPrice != null && l.unitPrice !== '') {
            // سعر مكتوب في سطر الفاتورة: ما بيغيّرش سعر الصنف في القايمة. الكاشير في حدود نسبة الخصم المسموحة.
            const up = toPiastres(String(l.unitPrice));
            if (up == null || up < 1) return json({ ok: false, error: 'اكتب سعر بيع صحيح للقطعة.' }, 400);
            parsed[parsed.length - 1].unitPrice = up;
        }
        }
        else {
            if (!l.name || !String(l.name).trim()) return json({ ok: false, error: 'اكتب اسم الصنف.' }, 400);
            if (!Number.isInteger(qty)) return json({ ok: false, error: 'الصنف غير المكوّد بيتسجل بعدد صحيح بس.' }, 400);
            const price = toPiastres(l.price), cost = toPiastres(l.cost);
            if (price == null || price < 1) return json({ ok: false, error: 'اكتب سعر صحيح.' }, 400);
            if (cost == null && l.cost != null && String(l.cost).trim() !== '') return json({ ok: false, error: 'راجع التكلفة، رقم صحيح من غير سالب.' }, 400);
            if (cost != null && price < cost) return json({ ok: false, belowCost: true, error: 'هذا السعر ممنوع البيع به.' }, 409);
            parsed.push({ product_id: null, name: String(l.name).trim(), price, cost: cost == null ? 0 : cost, cost_unknown: cost == null ? 1 : 0, qty });
        }
    }
    const guarded = [], devBack = [], stockOps = [], legacyBack = [];
    const rollback = async () => {
        for (const g of guarded) await env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(g.qty, g.productId).run();
        for (const d of devBack) await env.DB.prepare('UPDATE imei_devices SET status = ?, updated_at = ? WHERE id = ?').bind(d.status, now(), d.id).run();
    };
    const rows = [];
    const ts = now();
    for (const l of parsed) {
        if (!l.productId) { rows.push(l); continue; }
        const product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(l.productId).first();
        if (!product) { await rollback(); return json({ ok: false, error: 'في صنف في الفاتورة مش موجود.' }, 400); }
        if (product.maint) { await rollback(); return json({ ok: false, error: 'قطع الصيانة مش للبيع من هنا.' }, 400); }
        if (parseQtyFor(product.unit, l.qty) == null) { await rollback(); return json({ ok: false, error: `«${product.name}» وحدته ${prodUnit(product.unit)}: ${DEC_UNITS.includes(prodUnit(product.unit)) ? 'ينفع كسور لحد 3 خانات عشرية' : 'أعداد صحيحة بس'}.` }, 400); }
        if (l.expectPrice != null && l.expectPrice !== product.price) { await rollback(); return json({ ok: false, priceChanged: true, error: `سعر «${product.name}» اتغيّر من ${l.expectPrice / 100} إلى ${product.price / 100} ج.م. راجع الفاتورة وسجّلها تاني. ما اتسجلش حاجة.` }, 409); }
        let disc = 0, listP = product.price;
        if (l.discount) {
            disc = l.discount.type === 'percent' ? Math.round(product.price * l.discount.pct / 100) : l.discount.unit;
            if (!(disc >= 1) || disc >= product.price) { await rollback(); return json({ ok: false, error: `الخصم على «${product.name}» لازم يكون أقل من سعر القطعة (${product.price / 100} ج.م) وأكبر من صفر.` }, 400); }
            if (product.price - disc < product.cost) { await rollback(); return json({ ok: false, belowCost: true, error: 'هذا السعر ممنوع البيع به.' }, 409); }
        }
        let unitNet = product.price - disc;
        if (l.unitPrice != null) {
            if (product.cost != null && l.unitPrice < product.cost) { await rollback(); return json({ ok: false, belowCost: true, error: `السعر أقل من سعر الشراء في «${product.name}» (${product.cost / 100} ج.م).` }, 409); }
            unitNet = l.unitPrice; disc = Math.max(0, product.price - unitNet);
        }
        if (unitNet < product.cost) { await rollback(); return json({ ok: false, belowCost: true, error: 'هذا السعر ممنوع البيع به.' }, 409); }
        l.disc = disc; l.listP = listP; l.unitNet = unitNet;
        let devId = null, devFrom = null;
        if (l.deviceId) {
            // A phone is sold as the exact unit: the device row is the stock movement, not a quantity.
            if (!product.track_imei) { await rollback(); return json({ ok: false, error: `«${product.name}» مش متسجل كجهاز، فمينفعش تختار له IMEI.` }, 400); }
            if (l.qty !== 1) { await rollback(); return json({ ok: false, error: 'الجهاز الواحد بيتسجل قطعة واحدة في السطر.' }, 400); }
            const dv = await env.DB.prepare('SELECT id, product_id, status, imei1, cond FROM imei_devices WHERE id = ?').bind(l.deviceId).first();
            if (!dv || dv.product_id !== l.productId) { await rollback(); return json({ ok: false, error: 'الجهاز المختار مش تابع للمنتج ده. ما اتسجلش حاجة من الفاتورة.' }, 400); }
            if (!devSellable(dv.status)) { await rollback(); return json({ ok: false, deviceBusy: true, error: `الجهاز ${dv.imei1} حالته ${DEV_AR[dv.status] || dv.status}، مش متاح للبيع. حدّث الصفحة واختار جهاز تاني.` }, 409); }
            const wCfg = await warrantyCfg(env), wMonths = wCfg[dv.cond] != null ? wCfg[dv.cond] : wCfg.new;
            const wUntil = wMonths > 0 ? addMonths(ts, wMonths) : null;
            const wCust = String(b.customer || '').trim() || 'زبون نقدي';
            // (Dec 11) the unit leaves the shelf in the same write as the invoice row, never before it.
            stockOps.push(env.DB.prepare("UPDATE imei_devices SET status = 'sold', sold_at = ?, warranty_months = ?, warranty_until = ?, customer = ?, updated_at = ? WHERE id = ? AND status IN ('available','returned')").bind(ts, wMonths, wUntil, wCust, ts, dv.id));
            devBack.push({ id: dv.id, status: dv.status });
            devId = dv.id; devFrom = dv.status;
        } else {
            if (product.track_imei) {
                // Old stock registered before the IMEI tracking: sellable by quantity until it runs out.
                const legacy = Number(product.imei_legacy || 0);
                if (l.qty > legacy) { await rollback(); return json({ ok: false, error: legacy > 0 ? `«${product.name}» بيتتبع بالأجهزة: اختار الجهاز بالـIMEI، أو بيع من الرصيد القديم اللي من غير IMEI (فيه ${legacy} بس).` : `«${product.name}» بيتتبع بالأجهزة: اختار الجهاز بالـIMEI الأول.` }, 400); }
                stockOps.push(env.DB.prepare('UPDATE products SET imei_legacy = imei_legacy - ?, qty = qty - ? WHERE id = ? AND imei_legacy >= ?').bind(l.qty, l.qty, product.id, l.qty));
                legacyBack.push({ id: product.id, qty: l.qty });
            }
            // (Dec 11) moved into the invoice's single write: the shelf and the invoice can no longer disagree
            // when the machine dies between the two writes. Still refuses to go below zero.
            if (l.qty > Number(product.qty || 0)) { await rollback(); return json({ ok: false, error: `المخزون مش كفاية في «${product.name}»، المتاح ${product.qty} قطعة. ما اتسجلش حاجة من الفاتورة.` }, 409); }
            stockOps.push(env.DB.prepare('UPDATE products SET qty = ROUND(qty - ?, 3) WHERE id = ? AND qty >= ?').bind(l.qty, l.productId, l.qty));
            guarded.push({ productId: l.productId, qty: l.qty });
        }
        rows.push({ product_id: l.productId, name: product.name, price: unitNet, cost: product.cost, cost_unknown: 0, qty: l.qty, list_price: l.listP, discount_unit: l.disc, below_cost_auth: 0, device_id: devId, device_from: devFrom });
    }
    if (await dayClosed(env, Date.now())) return json({ ok: false, error: DAY_CLOSED_MSG }, 409);
    const invoiceId = uid(), batch = [];
    const accC = await accCfg(env);
    const grand = rows.reduce((a, l) => a + l.price * l.qty, 0);
    if (rows.some(l => l.price * l.qty > MAX_PI) || grand > MAX_PI) { await rollback(); return json({ ok: false, error: 'إجمالي الفاتورة كبير جدًا.' }, 400); }
    // خصم الفاتورة: بيتخصم بعد خصم الأصناف وقبل الضريبة. الكاشير محدود بنسبة من الإعدادات.
    const invD = parseInvoiceDiscount(b.invDiscount, grand);
    if (invD.err) { await rollback(); return json({ ok: false, error: invD.err }, 400); }
    if (invD.amount > 0) {
        if (user.role !== 'owner') {
            const grossList = rows.reduce((a, l) => a + (l.list_price == null ? l.price : l.list_price) * l.qty, 0);
            const itemDisc = grossList - grand;
            const cap = await cashierDiscMax(env);
            if (grossList > 0 && (itemDisc + invD.amount) * 100 > Math.round(grossList * cap)) {
                await rollback();
                return json({ ok: false, code: 'discCap', error: `أقصى خصم مسموح لك ${cap}% من الفاتورة. الخصم اللي طلبته أكبر، فمحتاج صاحب المحل.` }, 403);
            }
        }
        let leftD = invD.amount;
        rows.forEach((l, i) => {
            const base = l.price * l.qty;
            const share = i === rows.length - 1 ? leftD : Math.min(leftD, Math.round(base * invD.amount / grand));
            l.inv_disc = share; leftD -= share;
        });
    }
    const netGrand = rows.reduce((a, l) => a + l.price * l.qty - (l.inv_disc || 0), 0);
    // الضريبة بتتحسب على الصافي بعد خصم الأصناف وخصم الفاتورة.
    for (const l of rows) { const base = l.price * l.qty - (l.inv_disc || 0); l.tax = taxOnLine(base, accC); l.tax_added = (accC.taxOn && !accC.taxInclusive) ? l.tax : 0; }
    let splitPays = [];
    if (Array.isArray(b.pays) && b.pays.length) {
        await ensureSalesSchema(env);
        let sumP = 0;
        for (const p of b.pays) {
            const m = p && p.method === 'vodafone' ? 'vodafone' : (p && p.method === 'cash' ? 'cash' : '');
            if (!m) { await rollback(); return json({ ok: false, error: 'طريقة الدفع في التقسيم لازم تكون نقدي أو فودافون كاش.' }, 400); }
            const amt = toPiastres(p.amount);
            if (amt == null || amt < 1) { await rollback(); return json({ ok: false, error: 'اكتب مبلغ صحيح في كل سطر من سطور التقسيم.' }, 400); }
            splitPays.push({ method: m, amount: amt }); sumP += amt;
        }
        if (splitPays.length < 2) { await rollback(); return json({ ok: false, error: 'التقسيم محتاج طريقتين دفع على الأقل.' }, 400); }
        if (deptAcct) { await rollback(); return json({ ok: false, error: 'التقسيم مش متاح مع التحصيل في درج الكاش.' }, 400); }
        const dueSplit = netGrand + rows.reduce((a, l) => a + (l.tax_added || 0), 0);
        if (sumP !== dueSplit) { await rollback(); return json({ ok: false, error: `مجموع التقسيم (${sumP / 100} ج.م) لازم يساوي إجمالي الفاتورة (${dueSplit / 100} ج.م).` }, 400); }
        if (method === 'credit') { await rollback(); return json({ ok: false, error: 'فاتورة التقسيم مدفوعة، ما ينفعش تتسجل آجلة.' }, 400); }
        splitPays.sort((x, y) => y.amount - x.amount);
    }
    const mLbl = splitPays.length ? 'مقسّم' : (String(b.methodLabel || '').replace(/\s+/g, ' ').trim().slice(0, 24) || null);
    for (const l of rows) l.method_label = mLbl;
    if (hasRecv && recvP > netGrand) { await rollback(); return json({ ok: false, error: `المبلغ المستلم (${recvP / 100} ج.م) أكبر من إجمالي الفاتورة (${netGrand / 100} ج.م). اكتب المبلغ المستلم الفعلي من غير الباقي للعميل.` }, 400); }
    const partial = hasRecv && recvP < netGrand;
    if (partial && !(b.customer || '').trim()) { await rollback(); return json({ ok: false, error: 'الدفع الجزئي محتاج اسم العميل عشان الباقي يتسجل دين عليه.' }, 400); }
    if (partial && deptAcct && deptAcct !== 'ipname' && !(deptAcct === 'wallet' && method === 'vodafone')) { await rollback(); return json({ ok: false, error: 'الدفع الجزئي مش متاح مع التحصيل في درج الكاش.' }, 400); }
    let recvLeft = partial ? recvP : 0;
    if (partial) await ensureSalesSchema(env);
    batch.push(env.DB.prepare(ES_BUMP));
    const guardAt = [];
    for (const st of stockOps) { guardAt.push(batch.length); batch.push(st); }
    rows.forEach((line, i) => {
        const saleId = uid(), total = line.price * line.qty - (line.inv_disc || 0), taxAdd = line.tax_added || 0;
        const rm = partial ? 'credit' : method;
        batch.push(env.DB.prepare('INSERT INTO sales (id, product_id, name, qty, price, cost, cost_unknown, total, customer, method, returned_qty, created_by, ts, ref, invoice_id, list_price, discount_unit, below_cost_auth, inv_no, device_id, tax, tax_rate, tax_incl, inv_disc, method_label) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,' + ES_CUR + ',?,?,?,?,?,?)')
            .bind(saleId, line.product_id, line.name, line.qty, line.price, line.cost, line.cost_unknown, total, customer, rm, user.id, ts, ref ? ref + '#' + i : null, invoiceId, line.list_price == null ? null : line.list_price, line.discount_unit || 0, line.below_cost_auth ? 1 : 0, line.device_id || null, line.tax || 0, accC.taxOn ? accC.taxRate : 0, accC.taxInclusive ? 1 : 0, line.inv_disc || 0, line.method_label || null));
        if (line.device_id) {
            batch.push(env.DB.prepare('UPDATE imei_devices SET sale_id = ? WHERE id = ?').bind(saleId, line.device_id));
            batch.push(devEventStmt(env, line.device_id, 'sale', line.device_from || 'available', 'sold', 'اتبيع', saleId, user.id, ts));
        }
        if (rm === 'credit') {
            const pay = Math.min(recvLeft, total); recvLeft -= pay;
            batch.push(env.DB.prepare('INSERT INTO debts (id, customer, total, paid, sale_id, ts) VALUES (?,?,?,?,?,?)').bind('d' + saleId, customer, total + taxAdd, pay, saleId, ts));
            const payId = uid();
            if (pay > 0 && deptAcct) batch.push(env.DB.prepare("INSERT INTO dept_links (ref_kind, ref_id, account, ts) VALUES ('payment', ?, ?, ?)").bind(payId, deptAcct, ts));
            if (pay > 0) batch.push(env.DB.prepare("INSERT INTO payments (id, debt_id, customer, amount, kind, ts, ref, wallet, sale_id) VALUES (?,?,?,?,'payment',?,?,?,?)").bind(payId, 'd' + saleId, customer, pay, ts, ref ? ref + '#p' + i : null, 'cash', saleId)); // new VF-paid sales book into the main safe
        }
        if (deptAcct && !partial) batch.push(env.DB.prepare("INSERT INTO dept_links (ref_kind, ref_id, account, ts) VALUES ('sale', ?, ?, ?)").bind(saleId, deptAcct, ts));
    });
    for (const p of splitPays) batch.push(env.DB.prepare('INSERT INTO sale_pays (id, invoice_id, method, amount, ts, created_by) VALUES (?,?,?,?,?,?)').bind(uid(), invoiceId, p.method, p.amount, ts, user.id));
    await ensureParty(env, 'customer', customer, batch);
    if (invD.amount > 0) batch.push(env.DB.prepare('INSERT OR REPLACE INTO invoice_discounts (invoice_id, kind, value, amount, ts, by_user) VALUES (?,?,?,?,?,?)').bind(invoiceId, invD.kind, Math.round(invD.value), invD.amount, ts, user.id));
    // One batch = one transaction: every invoice row, every shelf movement and every device status land together or not at all.
    let bres = null;
    try { bres = await env.DB.batch(batch); } catch (e) { return json({ ok: false, error: 'حصلت مشكلة في التسجيل، حاول تاني.' }, 500); }
    if (guardAt.some(i => !(bres && bres[i] && bres[i].meta && bres[i].meta.changes))) {
        // a shelf guard lost the race: take the whole invoice back out in one step, nothing half-written stays
        const undo = [
            env.DB.prepare('DELETE FROM debts WHERE sale_id IN (SELECT id FROM sales WHERE invoice_id = ?)').bind(invoiceId),
            env.DB.prepare("DELETE FROM dept_links WHERE ref_kind = 'sale' AND ref_id IN (SELECT id FROM sales WHERE invoice_id = ?)").bind(invoiceId),
            env.DB.prepare('DELETE FROM sale_pays WHERE invoice_id = ?').bind(invoiceId),
            env.DB.prepare('DELETE FROM invoice_discounts WHERE invoice_id = ?').bind(invoiceId),
            env.DB.prepare('DELETE FROM sales WHERE invoice_id = ?').bind(invoiceId)];
        for (const g of guarded) undo.push(env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(g.qty, g.productId));
        for (const g of legacyBack) undo.push(env.DB.prepare('UPDATE products SET imei_legacy = imei_legacy + ? WHERE id = ?').bind(g.qty, g.id));
        for (const d of devBack) undo.push(env.DB.prepare('UPDATE imei_devices SET status = ?, sale_id = NULL WHERE id = ?').bind(d.status, d.id));
        await env.DB.batch(undo);
        return json({ ok: false, error: 'المخزون اتغيّر في نفس اللحظة. ما اتسجلش حاجة من الفاتورة، حدّث الصفحة وجرب تاني.' }, 409);
    }
    for (const pid of new Set(rows.filter(r => r.device_id).map(r => r.product_id))) await devSyncQty(env, pid);
    for (const l of rows) await stockSyncProduct(env, l.product_id, 'sale', 'بيع', invoiceId, user.id);
    return json({ ok: true, invoiceId });
}

// Vodafone Cash sales made from this moment on are booked in the main shop safe (the sale keeps its «فودافون كاش» tag). Older records are untouched.
const VF_MAIN_FROM = 1796148000000;
const VF_WALLET_FROM = 1796680800000; // ٨ ديسمبر ٢٠٢٦ ٠٠:٠٠ (القاهرة): بيع فودافون كاش بيرجع لمحفظة فودافون كاش من هنا ورايح
async function handleRecordSale(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    if (b.method != null && b.method !== '' && !['cash', 'vodafone', 'credit'].includes(b.method)) return json({ ok: false, error: 'طريقة الدفع غير معروفة.' }, 400);
    if (Array.isArray(b.lines)) return handleRecordInvoice(b, env, user);
    const method = b.method === 'credit' ? 'credit' : (b.method === 'vodafone' ? 'vodafone' : 'cash');
    // collected by the cash department (independent drawer/wallet): the sale stays a normal shop sale, money lands there and it owes the shop
    if (b.deptAccount === 'wallet') return json({ ok: false, error: 'التحصيل في محفظة فودافون كاش اتقفل. اختار فودافون كاش وهيدخل خزنة المحل.' }, 400);
    const deptAcct = ['drawer', 'ip', 'ipname'].includes(b.deptAccount) ? b.deptAccount : ''; // Vodafone Cash sales no longer go to the service wallet: the money lands in the main shop safe (VF_MAIN_FROM).
    if (deptAcct && !(method === 'cash' || (deptAcct === 'wallet' && method === 'vodafone'))) return json({ ok: false, error: 'التحصيل في درج الكاش للبيع النقدي أو فودافون كاش بس.' }, 400);
    if (deptAcct) await ensureEmpSchema(env);
    const qty = parseQty(b.qty);
    if (qty == null) return json({ ok: false, error: 'الكمية لازم تكون رقم صحيح من غير حروف أو كسور.' }, 400);
    if (qty < 1) return json({ ok: false, error: 'الكمية لازم تكون قطعة على الأقل.' }, 400);
    const customer = (b.customer || '').trim() || (method === 'credit' ? '' : 'زبون نقدي');
    if (method === 'credit' && !customer) return json({ ok: false, error: 'البيع الآجل محتاج اسم العميل.' }, 400);
    // «منع الآجل»: a customer the owner switched off gets no credit invoice at all, on any device.
    if (method === 'credit' && customer) {
        try {
            await ensureInstSchema(env);
            const nc = await env.DB.prepare("SELECT no_credit FROM parties WHERE kind = 'customer' AND name = ?").bind(customer).first();
            if (nc && nc.no_credit) return json({ ok: false, error: 'العميل «' + customer + '» متوقف عنه الآجل. خليه يدفع كاش أو اقفل المفتاح من كارت العميل.' }, 400);
        } catch (e) { }
    }
    await ensureSaleNos(env);
    if (b.ref) {
        const dup = await env.DB.prepare('SELECT id, inv_no FROM sales WHERE ref = ?').bind(String(b.ref)).first();
        // retry of an already-recorded sale: the till gets the same invoice back, and no second stock movement happens
        if (dup) return json({ ok: true, deduped: true, saleId: dup.id, invNo: dup.inv_no == null ? null : dup.inv_no });
    }

    let line;
    let devSold = null, stockGuard = null;
    if (b.productId) {
        const product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(b.productId).first();
        if (!product) return json({ ok: false, error: 'اختار المنتج.' }, 400);
        if (product.maint) return json({ ok: false, error: 'قطع الصيانة مش للبيع من هنا.' }, 400);
        if (product.price < product.cost) return json({ ok: false, belowCost: true, error: 'هذا السعر ممنوع البيع به.' }, 409);
        if (b.deviceId) {
            if (!product.track_imei) return json({ ok: false, error: `«${product.name}» مش متسجل كجهاز.` }, 400);
            if (qty !== 1) return json({ ok: false, error: 'الجهاز الواحد بيتسجل قطعة واحدة.' }, 400);
            const dv = await env.DB.prepare('SELECT id, product_id, status, imei1, cond FROM imei_devices WHERE id = ?').bind(String(b.deviceId)).first();
            if (!dv || dv.product_id !== product.id) return json({ ok: false, error: 'الجهاز المختار مش تابع للمنتج ده.' }, 400);
            if (!devSellable(dv.status)) return json({ ok: false, deviceBusy: true, error: `الجهاز ${dv.imei1} حالته ${DEV_AR[dv.status] || dv.status}، مش متاح للبيع.` }, 409);
            const wCfg2 = await warrantyCfg(env), wMonths2 = wCfg2[dv.cond] != null ? wCfg2[dv.cond] : wCfg2.new;
            const wUntil2 = wMonths2 > 0 ? addMonths(now(), wMonths2) : null;
            // (Dec 11) the unit leaves the shelf in the SAME write as the sale row, not before it.
            stockGuard = env.DB.prepare("UPDATE imei_devices SET status = 'sold', sold_at = ?, warranty_months = ?, warranty_until = ?, customer = ?, updated_at = ? WHERE id = ? AND status IN ('available','returned')").bind(now(), wMonths2, wUntil2, String(b.customer || '').trim() || 'زبون نقدي', now(), dv.id);
            devSold = { id: dv.id, status: dv.status, productId: product.id };
        } else {
            if (product.track_imei) {
                const legacy = Number(product.imei_legacy || 0);
                if (qty > legacy) return json({ ok: false, error: legacy > 0 ? `«${product.name}» بيتتبع بالأجهزة: اختار الجهاز بالـIMEI، أو بيع من الرصيد القديم اللي من غير IMEI (فيه ${legacy} بس).` : `«${product.name}» بيتتبع بالأجهزة: اختار الجهاز بالـIMEI الأول.` }, 409);
                stockGuard = env.DB.prepare('UPDATE products SET imei_legacy = imei_legacy - ?, qty = qty - ? WHERE id = ? AND imei_legacy >= ?').bind(qty, qty, product.id, qty);
            } else {
            // (Dec 11) stock guard moved into the sale's single write: the sale row and the shelf can no longer
            // disagree when the machine dies mid-sale. Succeeds only when enough stock exists.
            stockGuard = env.DB.prepare('UPDATE products SET qty = ROUND(qty - ?, 3) WHERE id = ? AND qty >= ?').bind(qty, b.productId, qty);
            }
        }
        line = { product_id: b.productId, name: product.name, price: product.price, cost: product.cost, cost_unknown: 0 };
    } else {
        if (!b.name || !String(b.name).trim()) return json({ ok: false, error: 'اكتب اسم الصنف.' }, 400);
        const price = toPiastres(b.price);
        const cost = toPiastres(b.cost);
        if (price == null || price < 1) return json({ ok: false, error: 'اكتب سعر صحيح.' }, 400);
        if (cost != null && price < cost) return json({ ok: false, belowCost: true, error: 'هذا السعر ممنوع البيع به.' }, 409);
        line = { product_id: null, name: String(b.name).trim(), price, cost: cost == null ? 0 : cost, cost_unknown: cost == null ? 1 : 0 };
    }

    if (line.price * qty > MAX_PI) return json({ ok: false, error: 'إجمالي كبير جدًا.' }, 400);
    const saleId = uid(), ts = now(), total = line.price * qty;
    if (await dayClosed(env, Date.now())) return json({ ok: false, error: DAY_CLOSED_MSG }, 409);
    const accC1 = await accCfg(env);
    const tax1 = taxOnLine(total, accC1), taxAdd1 = (accC1.taxOn && !accC1.taxInclusive) ? tax1 : 0;
    const batch = [env.DB.prepare(ES_BUMP)];
    let guardIdx = -1;
    if (stockGuard) { guardIdx = batch.length; batch.push(stockGuard); }
    batch.push(env.DB.prepare('INSERT INTO sales (id, product_id, name, qty, price, cost, cost_unknown, total, customer, method, returned_qty, created_by, ts, ref, inv_no, device_id, tax, tax_rate, tax_incl, method_label) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?,' + ES_CUR + ',?,?,?,?,?)')
            .bind(saleId, line.product_id, line.name, qty, line.price, line.cost, line.cost_unknown, total, customer, method, user.id, ts, b.ref ? String(b.ref) : null, devSold ? devSold.id : null, tax1, accC1.taxOn ? accC1.taxRate : 0, accC1.taxInclusive ? 1 : 0, String(b.methodLabel || '').replace(/\s+/g, ' ').trim().slice(0, 24) || null));
    if (devSold) {
        batch.push(env.DB.prepare('UPDATE imei_devices SET sale_id = ? WHERE id = ?').bind(saleId, devSold.id));
        batch.push(devEventStmt(env, devSold.id, 'sale', devSold.status, 'sold', 'اتبيع', saleId, user.id, ts));
    }
    if (method === 'credit') {
        batch.push(env.DB.prepare('INSERT INTO debts (id, customer, total, paid, sale_id, ts) VALUES (?,?,?,0,?,?)').bind('d' + saleId, customer, total + taxAdd1, saleId, ts));
    }
    if (deptAcct) batch.push(env.DB.prepare("INSERT INTO dept_links (ref_kind, ref_id, account, ts) VALUES ('sale', ?, ?, ?)").bind(saleId, deptAcct, ts));
    await ensureParty(env, 'customer', customer, batch);
    // One batch = one transaction: the invoice row, the shelf movement and the device status land together or not at all.
    let bres = null;
    try {
        bres = await env.DB.batch(batch);
    } catch (e) {
        // nothing landed, so nothing is put back
        return json({ ok: false, error: 'حصلت مشكلة في التسجيل، حاول تاني.' }, 500);
    }
    if (guardIdx >= 0 && !(bres && bres[guardIdx] && bres[guardIdx].meta && bres[guardIdx].meta.changes)) {
        // lost the race for the last unit: undo this invoice in one step so no half sale stays
        const undo = [env.DB.prepare('DELETE FROM sales WHERE id = ?').bind(saleId),
            env.DB.prepare('DELETE FROM debts WHERE sale_id = ?').bind(saleId),
            env.DB.prepare("DELETE FROM dept_links WHERE ref_kind = 'sale' AND ref_id = ?").bind(saleId)];
        if (devSold) undo.push(env.DB.prepare('UPDATE imei_devices SET status = ?, sale_id = NULL WHERE id = ?').bind(devSold.status, devSold.id));
        else if (line.product_id) undo.push(env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(qty, line.product_id));
        await env.DB.batch(undo);
        return json({ ok: false, error: 'المخزون مش كفاية. حدّث الصفحة وجرب تاني.' }, 409);
    }
    if (devSold) await devSyncQty(env, devSold.productId);
    await stockSyncProduct(env, line.product_id, 'sale', 'بيع', saleId, user.id);
    return json({ ok: true });
}

// POST /api/sales/:id/returns  {qty?} — partial-return aware (mirrors the tested model semantics).
async function appendReturn(env, sale, saleId, qty, ts, batch, userId) {
    const amount = sale.price * qty;
    await ensureSalesSchema(env);
    batch.push(env.DB.prepare('INSERT INTO sale_returns (id, sale_id, qty, amount, ts, credit) VALUES (?,?,?,?,?,?)').bind(uid(), saleId, qty, amount, ts, sale.method === 'credit' ? 1 : 0));
    if (sale.device_id) { batch.push(...devReturnStmt(env, sale.device_id, saleId, userId, ts)); }
    else if (sale.product_id) batch.push(env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(qty, sale.product_id));
    if (sale.method === 'credit') {
        const debt = await env.DB.prepare('SELECT * FROM debts WHERE sale_id = ?').bind(saleId).first();
        if (debt) {
            const newTotal = Math.max(0, debt.total - amount);
            const overpaid = Math.max(0, debt.paid - newTotal);
            if (overpaid > 0) {
                // Refund goes back to the wallet(s) the customer actually paid into (newest payment first), never silently from the drawer.
                await ensureSalesSchema(env);
                const prs = (await env.DB.prepare("SELECT p.amount, CASE WHEN d.account = 'ip' THEN 'ip' WHEN d.account IS NOT NULL THEN 'cash' ELSE p.wallet END AS wallet, p.ts FROM payments p LEFT JOIN dept_links d ON d.ref_kind = 'payment' AND d.ref_id = p.id WHERE p.debt_id = ? ORDER BY p.ts DESC, p.rowid DESC").bind(debt.id).all()).results;
                const avail = { cash: 0, vodafone: 0 }, order = [];
                for (const p of prs) { const k = p.wallet === 'vodafone' ? 'vodafone' : 'cash'; avail[k] += p.amount; if (p.amount > 0 && !order.includes(k)) order.push(k); }
                let left = overpaid;
                for (const k of order.concat(['cash', 'vodafone'].filter(x => !order.includes(x)))) {
                    const take = Math.min(left, Math.max(0, avail[k])); if (take <= 0) continue; left -= take;
                    batch.push(env.DB.prepare("INSERT INTO payments (id, debt_id, customer, amount, kind, ts, wallet, sale_id) VALUES (?,?,?,?,'refund',?,?,?)").bind('r' + uid(), debt.id, debt.customer, -take, ts, k, saleId));
                }
                if (left > 0) batch.push(env.DB.prepare("INSERT INTO payments (id, debt_id, customer, amount, kind, ts, wallet, sale_id) VALUES (?,?,?,?,'refund',?,?,?)").bind('r' + uid(), debt.id, debt.customer, -left, ts, 'cash', saleId));
            }
            if (newTotal === 0) {
                batch.push(env.DB.prepare('UPDATE payments SET sale_id = ?, debt_id = NULL WHERE debt_id = ?').bind(saleId, debt.id)); // keep audit rows and the sale link, drop FK
                batch.push(env.DB.prepare('DELETE FROM debts WHERE id = ?').bind(debt.id));
            }
            else batch.push(env.DB.prepare('UPDATE debts SET total = ?, paid = paid - ? WHERE id = ?').bind(newTotal, overpaid, debt.id));
        }
    } else {
        batch.push(env.DB.prepare('INSERT INTO sale_refunds (id, sale_id, qty, amount, wallet, ts) VALUES (?,?,?,?,?,?)').bind(uid(), saleId, qty, amount, (sale.method === 'vodafone' && Number(sale.ts) >= VF_MAIN_FROM && Number(sale.ts) < VF_WALLET_FROM) ? 'cash' : sale.method, ts));
    }
}

async function ensureReturnLog(env) {
    if (ensureReturnLog.done) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS return_log (id TEXT PRIMARY KEY, ref TEXT UNIQUE, invoice_id TEXT, category TEXT, reason TEXT, note TEXT, user_id TEXT, ts INTEGER NOT NULL)').run();
    ensureReturnLog.done = true;
}
const RETURN_CATS = ['defect', 'wrong', 'customer', 'other'];
// POST /api/invoices/:invoiceId/returns {lines:[{saleId,qty}], category, reason, note, ref}: all-or-nothing multi-line customer return.
// Refund goes back to the wallet(s) the customer actually paid into; unpaid debt is cancelled. Amounts are the discounted prices actually charged.
async function handleReturnInvoice(req, env, user, invoiceId) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    await ensureSalesSchema(env); await ensureReturnNos(env);
    const ref = b.ref ? String(b.ref).slice(0, 80) : null;
    if (ref) { const dup = await env.DB.prepare('SELECT id FROM return_log WHERE ref = ?').bind(ref).first(); if (dup) return json({ ok: true, deduped: true }); }
    if (!Array.isArray(b.lines) || b.lines.length < 1 || b.lines.length > 40) return json({ ok: false, error: 'اختار صنف واحد على الأقل للمرتجع.' }, 400);
    const category = RETURN_CATS.includes(b.category) ? b.category : 'other';
    const reason = String(b.reason || '').trim().slice(0, 120), note = String(b.note || '').trim().slice(0, 300);
    const seen = new Set(), picks = [];
    for (const l of b.lines) {
        const sid = String(l && l.saleId || ''); if (!sid || seen.has(sid)) return json({ ok: false, error: 'الأصناف المختارة فيها تكرار أو صنف غير صحيح.' }, 400);
        seen.add(sid);
        const sale = await env.DB.prepare('SELECT * FROM sales WHERE id = ?').bind(sid).first();
        if (!sale || (sale.invoice_id || sale.id) !== invoiceId) return json({ ok: false, error: 'في صنف مش تابع للفاتورة دي. ما اتسجلش مرتجع.' }, 404);
        const remaining = sale.qty - sale.returned_qty;
        const qty = l.qty == null ? remaining : parseQty(l.qty);
        if (qty == null || qty < 1) return json({ ok: false, error: `كمية المرتجع من «${sale.name}» لازم تكون رقم صحيح أكبر من صفر.` }, 400);
        if (qty > remaining) return json({ ok: false, error: `«${sale.name}»: أكبر كمية ممكن ترجع ${remaining}. ما اتسجلش مرتجع.` }, 409);
        picks.push({ sale, qty });
    }
    // Atomic cap guards, rolled back together if any line loses a race.
    const done = [];
    for (const p of picks) {
        const g = await env.DB.prepare('UPDATE sales SET returned_qty = returned_qty + ? WHERE id = ? AND returned_qty + ? <= qty').bind(p.qty, p.sale.id, p.qty).run();
        if (!g.meta.changes) { for (const d of done) await env.DB.prepare('UPDATE sales SET returned_qty = returned_qty - ? WHERE id = ?').bind(d.qty, d.sale.id).run(); return json({ ok: false, error: `«${p.sale.name}» اترجع في نفس اللحظة. ما اتسجلش مرتجع.` }, 409); }
        done.push(p);
    }
    const ts = now(), batch = [];
    try {
        for (const p of picks) await appendReturn(env, p.sale, p.sale.id, p.qty, ts, batch, user.id);
        batch.push(env.DB.prepare(ER_BUMP));
        batch.push(env.DB.prepare('INSERT INTO return_log (id, ref, invoice_id, category, reason, note, user_id, ts, ret_no) VALUES (?,?,?,?,?,?,?,?,' + ER_CUR + ')').bind(uid(), ref, invoiceId, category, reason, note, user.id, ts));
        await env.DB.batch(batch);
        for (const p of picks) if (p.sale.device_id) await devSyncQty(env, p.sale.product_id);
        for (const p of picks) await stockSyncProduct(env, p.sale.product_id, 'return', 'مرتجع', p.sale.id, user.id);
    } catch (e) {
        for (const d of done) await env.DB.prepare('UPDATE sales SET returned_qty = returned_qty - ? WHERE id = ?').bind(d.qty, d.sale.id).run();
        const dup = ref && await env.DB.prepare('SELECT id FROM return_log WHERE ref = ?').bind(ref).first();
        if (dup) return json({ ok: true, deduped: true });
        return json({ ok: false, error: 'حصلت مشكلة في تسجيل المرتجع، حاول تاني. ما اتسجلش حاجة.' }, 500);
    }
    return json({ ok: true, total: picks.reduce((a, p) => a + p.sale.price * p.qty, 0) });
}

async function handleReturnSale(req, env, user, saleId) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const sale = await env.DB.prepare('SELECT * FROM sales WHERE id = ?').bind(saleId).first();
    if (!sale) return json({ ok: false, error: 'البيعة مش موجودة.' }, 404);
    const remaining = sale.qty - sale.returned_qty;
    if (remaining < 1) return json({ ok: false, error: 'البيعة دي اترجعت بالكامل قبل كده.' }, 409);
    const qty = b.qty == null ? remaining : parseQty(b.qty);
    if (qty == null) return json({ ok: false, error: 'الكمية لازم تكون رقم صحيح من غير حروف أو كسور.' }, 400);
    if (qty < 1) return json({ ok: false, error: 'اكتب كمية مرتجع صحيحة.' }, 400);
    if (qty > remaining) return json({ ok: false, error: `أكبر كمية ممكن ترجع من البيعة دي ${remaining} قطعة.` }, 409);

    // Atomic cap guard: only one concurrent return can pass the cap.
    const guard = await env.DB.prepare('UPDATE sales SET returned_qty = returned_qty + ? WHERE id = ? AND returned_qty + ? <= qty').bind(qty, saleId, qty).run();
    if (!guard.meta.changes) return json({ ok: false, error: 'الكمية المرتجعة اتخطت المتبقي (يمكن اترجعت في نفس اللحظة).' }, 409);

    const ts = now(), batch = [];
    await ensureReturnNos(env);
    await appendReturn(env, sale, saleId, qty, ts, batch, user.id);
    batch.push(env.DB.prepare(ER_BUMP));
    batch.push(env.DB.prepare('INSERT INTO return_log (id, ref, invoice_id, category, reason, note, user_id, ts, ret_no) VALUES (?,?,?,?,?,?,?,?,' + ER_CUR + ')').bind(uid(), null, sale.invoice_id || saleId, 'sale_line', '', '', user.id, ts));
    try {
        await env.DB.batch(batch);
        if (sale.device_id) await devSyncQty(env, sale.product_id);
        await stockSyncProduct(env, sale.product_id, 'return', 'مرتجع', saleId, user.id);
    } catch (e) {
        await env.DB.prepare('UPDATE sales SET returned_qty = returned_qty - ? WHERE id = ?').bind(qty, saleId).run(); // compensate
        return json({ ok: false, error: 'حصلت مشكلة في تسجيل المرتجع، حاول تاني.' }, 500);
    }
    return json({ ok: true });
}

// POST /api/sales/:id/exchange {back:[{lineId,qty}], take:[{productId,qty,price?}], note}
// Group 10 (Dec 7 2026): استبدال في خطوة واحدة. The returning lines go back through the normal return path
// (stock back, cost snapshot, debt/refund rules), the new lines are added to the SAME invoice, and the
// difference is what the customer pays or gets back — never two separate invoices.
async function handleExchangeSale(req, env, user, saleId) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    await ensureSalesSchema(env); await ensureProdCols(env);
    const base = await env.DB.prepare('SELECT * FROM sales WHERE id = ?').bind(saleId).first();
    if (!base) return json({ ok: false, error: 'البيعة مش موجودة.' }, 404);
    const invId = base.invoice_id || base.id;
    const lines = (await env.DB.prepare('SELECT * FROM sales WHERE invoice_id = ? ORDER BY ts, id').bind(invId).all()).results;
    const byId = new Map(lines.map(l => [l.id, l]));
    if (!base.invoice_id) byId.set(base.id, base);
    const back = Array.isArray(b.back) ? b.back : [], take = Array.isArray(b.take) ? b.take : [];
    if (!back.length) return json({ ok: false, error: 'اختار الحاجة اللي راجعة الأول.' }, 400);
    if (!take.length) return json({ ok: false, error: 'اختار الحاجة الجديدة اللي هتخرج.' }, 400);
    if (back.length > 40 || take.length > 40) return json({ ok: false, error: 'عدد الأصناف كبير.' }, 400);
    // The exchange settles the way the invoice itself was settled: a cash invoice moves cash, a credit invoice
    // moves the customer's debt. So the return refund and the new line always net out to the difference alone.
    const method = base.method === 'credit' ? 'credit' : (base.method === 'vodafone' ? 'vodafone' : 'cash');
    const mLbl = base.method_label || null;
    if (await dayClosed(env, Date.now())) return json({ ok: false, error: DAY_CLOSED_MSG }, 409);
    const accC = await accCfg(env);
    const ts = now();
    const backRows = [];
    for (const x of back) {
        const l = byId.get(String((x && x.lineId) || ''));
        if (!l) return json({ ok: false, error: 'في صنف في المرتجع مش تابع للفاتورة دي.' }, 400);
        const qty = Number(x && x.qty), remaining = l.qty - (l.returned_qty || 0);
        if (!Number.isInteger(qty) || qty < 1) return json({ ok: false, error: 'كمية المرتجع لازم تكون رقم صحيح.' }, 400);
        if (qty > remaining) return json({ ok: false, error: 'أكبر كمية ترجع من «' + l.name + '» ' + Math.max(0, remaining) + ' قطعة.' }, 409);
        backRows.push({ l, qty });
    }
    const takeRows = [];
    for (const x of take) {
        const qty = Number(x && x.qty);
        if (!Number.isInteger(qty) || qty < 1 || qty > 100000) return json({ ok: false, error: 'كمية الصنف الجديد لازم تكون رقم صحيح.' }, 400);
        const p = await env.DB.prepare('SELECT id, name, qty, cost, price, track_imei FROM products WHERE id = ?').bind(String((x && x.productId) || '')).first();
        if (!p) return json({ ok: false, error: 'الصنف الجديد مش موجود.' }, 400);
        let price = p.price;
        if (x.price != null && x.price !== '') { const pp = toPiastres(x.price); if (pp == null || pp < 1) return json({ ok: false, error: 'سعر الصنف الجديد غلط.' }, 400); price = pp; }
        if (price != null && p.cost != null && price < p.cost) return json({ ok: false, error: 'هذا السعر ممنوع البيع به.' }, 409);
        if (!p.track_imei && (p.qty || 0) < qty) return json({ ok: false, error: 'الكمية المتاحة من «' + p.name + '» ' + Math.max(0, p.qty || 0) + ' بس.' }, 409);
        takeRows.push({ p, qty, price: price || 0 });
    }
    const backTotal = backRows.reduce((n, r) => n + r.l.price * r.qty, 0);
    const takeTotal = takeRows.reduce((n, r) => n + r.price * r.qty, 0);
    const diff = takeTotal - backTotal;
    const batch = [];
    // returning lines: same atomic cap guard the normal return uses
    for (const r of backRows) {
        batch.push(env.DB.prepare('UPDATE sales SET returned_qty = returned_qty + ? WHERE id = ? AND returned_qty + ? <= qty').bind(r.qty, r.l.id, r.qty));
        await appendReturn(env, r.l, r.l.id, r.qty, ts, batch, user.id);
    }
    batch.push(env.DB.prepare(ER_BUMP));
    // new lines: on the same invoice, same customer, normal sale rules (tax snapshot, cost snapshot)
    for (const r of takeRows) {
        const total = r.price * r.qty;
        const tax = taxOnLine(total, accC), taxAdd = (accC.taxOn && !accC.taxInclusive) ? tax : 0;
        const newId = uid();
        batch.push(env.DB.prepare('INSERT INTO sales (id, product_id, name, qty, price, cost, cost_unknown, total, customer, method, returned_qty, created_by, ts, ref, invoice_id, device_id, tax, tax_rate, tax_incl, method_label) VALUES (?,?,?,?,?,?,0,?,?,?,0,?,?,NULL,?,NULL,?,?,?,?)')
            .bind(newId, r.p.id, r.p.name, r.qty, r.price, r.p.cost || 0, total, base.customer, method, user.id, ts, invId, tax, accC.taxOn ? accC.taxRate : 0, accC.taxInclusive ? 1 : 0, mLbl));
        batch.push(env.DB.prepare('UPDATE products SET qty = qty - ? WHERE id = ? AND qty >= ?').bind(r.qty, r.p.id, r.qty));
        if (method === 'credit') batch.push(env.DB.prepare('INSERT INTO debts (id, customer, total, paid, sale_id, ts) VALUES (?,?,?,0,?,?)').bind('d' + newId, base.customer, total + taxAdd, newId, ts));
    }
    batch.push(env.DB.prepare('INSERT INTO exchanges (id, sale_id, invoice_id, back_total, take_total, diff, method, note, ts, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .bind(uid(), saleId, invId, backTotal, takeTotal, diff, method, String(b.note || '').replace(/\s+/g, ' ').trim().slice(0, 200) || null, ts, user.id || null));
    batch.push(env.DB.prepare('INSERT INTO return_log (id, ref, invoice_id, category, reason, note, user_id, ts, ret_no) VALUES (?,?,?,?,?,?,?,?,' + ER_CUR + ')').bind(uid(), null, invId, 'exchange', String(b.note || '').slice(0, 120), '', user.id, ts));
    batch.push(env.DB.prepare(ER_BUMP));
    try { await env.DB.batch(batch); }
    catch (e) { return json({ ok: false, error: 'الاستبدال ما اتحفظش. اتأكد من الكميات وجرّب تاني.' }, 500); }
    for (const r of backRows) { if (r.l.product_id) await stockSyncProduct(env, r.l.product_id, 'return', 'استبدال', r.l.id, user.id).catch(() => null); }
    for (const r of takeRows) { await stockSyncProduct(env, r.p.id, 'sale', 'استبدال', invId, user.id).catch(() => null); }
    return json({ ok: true, backTotal, takeTotal, diff, invoiceId: invId });
}

// Maintenance safe balance, computed with the same ledger the app shows (single source of truth).
async function maintSafeBalance(req, env, user) {
    const r = await handleBootstrap(req, env, { ...user, role: 'owner' });
    const st = (await r.json()).state;
    return Model.cashLedger(st).maintBalance || 0;
}
const fmtEgp = (p) => (p / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
// Guarded write of anything that takes money out of the maintenance safe. The balance is read together with a lock token; the write batch (one D1 transaction) first swaps the token
// (only if nobody else swapped it since) and then checks the swap landed. A check that fails is a SQL constraint error, which rolls the WHOLE batch back (stock, lines, payments).
// So two simultaneous requests cannot both spend the same balance: the loser changes nothing and retries against the new balance.
// `build()` returns the statements to run; `stockChecks` (optional) are {id, delta} product stock deltas that must not go below zero (checked inside the same transaction).
async function maintGuardedBatch(req, env, user, need, build) {
    await ensureEmpSchema(env);
    await env.DB.prepare("INSERT OR IGNORE INTO maint_lock (id, token) VALUES (1, 'init')").run();
    for (let attempt = 0; attempt < 4; attempt++) {
        const t0 = (await env.DB.prepare('SELECT token FROM maint_lock WHERE id = 1').first()).token;
        const have = await maintSafeBalance(req, env, user);
        if (need > have) return { ok: false, insufficient: true, have, need };
        const t1 = uid();
        const stmts = [
            env.DB.prepare('UPDATE maint_lock SET token = ? WHERE id = 1 AND token = ?').bind(t1, t0),
            env.DB.prepare('UPDATE maint_lock SET chk = CASE WHEN token = ? THEN 1 ELSE NULL END WHERE id = 1').bind(t1),
            ...build(),
        ];
        try { await env.DB.batch(stmts); return { ok: true }; }
        catch (e) {
            const m = String(e && (e.message || e));
            if (m.includes('chk2')) return { ok: false, stock: true };
            if (m.includes('chk')) continue; // someone else spent or changed the safe in the meantime: re-read the balance and try again
            throw e;
        }
    }
    return { ok: false, conflict: true };
}
const insufficientJson = (r, what) => json({ ok: false, error: `رصيد خزنة الصيانة (${fmtEgp(r.have)} ج.م) مش مكفّي ${what} ${fmtEgp(r.need)} ج.م. أضف دعم من الإدارة للخزنة الأول${what.startsWith('لفاتورة') ? '، أو سجّل الفاتورة آجل للمورد' : ''}.`, insufficient: true, balance: r.have, needed: r.need }, 400);
const conflictJson = () => json({ ok: false, error: 'حصل تعديل على خزنة الصيانة في نفس اللحظة. اتأكد من الرصيد وحاول تاني.', conflict: true }, 409);

// POST /api/purchases {supplier, lines:[{productId, qty, cost}]}
async function handleRecordPurchase(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const sup = (b.supplier || '').trim() || 'مورد';
    const deptAcct = ['drawer', 'wallet', 'ip'].includes(b.deptAccount) ? b.deptAccount : '';
    if (b.deptAccount === 'wallet') return json({ ok: false, error: 'الشراء بفودافون كاش مش متاح. ادفع للمورد من خزنة المحل.' }, 400);
    if (deptAcct) await ensureEmpSchema(env);
    const onCredit = b.credit === true;
    // تاريخ استحقاق السداد (اختياري) بيتسجل مع الفاتورة الآجلة: YYYY-MM-DD، وأي حاجة تانية بتتجاهل.
    const dueOn = onCredit && /^\d{4}-\d{2}-\d{2}$/.test(String(b.due || '')) ? String(b.due) : '';
    if (onCredit && deptAcct) return json({ ok: false, error: 'الشراء الآجل مينفعش يتربط بحساب القسم.' }, 400);
    if (onCredit) await ensureSupplierSchema(env);
    if (!Array.isArray(b.lines) || !b.lines.length) return json({ ok: false, error: 'الفاتورة محتاجة صنف واحد على الأقل.' }, 400);
    const parsed = [];
    for (const l of b.lines) {
        const product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(l.productId).first();
        if (!product) return json({ ok: false, error: 'في صنف مش موجود في المخزون.' }, 400);
        if (!!product.maint !== (b.maint === true)) return json({ ok: false, error: b.maint === true ? 'فاتورة الصيانة فيها صنف مش من منتجات الصيانة.' : 'الفاتورة العادية فيها صنف من منتجات الصيانة. اختار «خاصة بقسم الصيانة».' }, 400);
        const qty = parseQtyFor(product.unit, l.qty), cost = toPiastres(l.cost);
        if (qty == null || !(qty > 0) || cost == null || qty * cost > MAX_PI) return json({ ok: false, error: 'راجع الكميات وأسعار الشراء: أكبر من صفر، والكسر للمتر والكيلو بس.' }, 400);
        parsed.push({ productId: l.productId, name: product.name, qty, cost, total: qty * cost });
    }
    await ensureRepairs(env); await ensurePurchaseNos(env);
    const pid = uid(), ts = now();
    const batch = [env.DB.prepare(MA_BUMP), env.DB.prepare('INSERT INTO purchases (id, supplier, created_by, ts, inv_no) VALUES (?,?,?,?,' + MA_CUR + ')').bind(pid, sup, user.id, ts)];
    if (b.maint === true && !deptAcct && !onCredit) batch.push(env.DB.prepare('UPDATE purchases SET from_maint = 1 WHERE id = ?').bind(pid));
    await ensureStockSchema(env);
    const beforeBuy = new Map();
    for (const l of parsed) { const r = await env.DB.prepare('SELECT qty, cost, price, track_imei FROM products WHERE id = ?').bind(l.productId).first(); if (r) beforeBuy.set(l.productId, r); }
    parsed.forEach((l, i) => {
        batch.push(env.DB.prepare('INSERT INTO purchase_lines (purchase_id, line_index, product_id, name, qty, cost, total, returned) VALUES (?,?,?,?,?,?,?,0)').bind(pid, i, l.productId, l.name, l.qty, l.cost, l.total));
        // A normal item's cost is the weighted average of what is in stock and what just came in; a phone keeps its own device price.
        const cr = beforeBuy.get(l.productId) || { qty: 0, cost: 0 };
        const newCost = cr.track_imei ? l.cost : ((cr.qty + l.qty) > 0 ? Math.round((cr.qty * (cr.cost || 0) + l.qty * l.cost) / (cr.qty + l.qty)) : l.cost);
        batch.push(env.DB.prepare('UPDATE products SET qty = ROUND(qty + ?, 3), cost = ? WHERE id = ?').bind(l.qty, newCost, l.productId));
        if ((cr.cost || 0) !== newCost) batch.push(env.DB.prepare('INSERT INTO price_history (id, product_id, old_cost, new_cost, old_price, new_price, ts, by_user) VALUES (?,?,?,?,NULL,NULL,?,?)').bind(uid(), l.productId, cr.cost || 0, newCost, ts, user.id));
    });
    if (deptAcct) batch.push(env.DB.prepare("INSERT INTO dept_links (ref_kind, ref_id, account, ts) VALUES ('purchase', ?, ?, ?)").bind(pid, deptAcct, ts));
    if (onCredit) batch.push(env.DB.prepare('INSERT INTO supplier_credit (purchase_id, ts, due) VALUES (?,?,?)').bind(pid, ts, dueOn));
    if (!b.maint) await ensureParty(env, 'supplier', sup, batch); // maintenance purchases keep the supplier as typed text only (user 01:34)
    if (b.maint === true && !deptAcct && !onCredit) {
        const need = parsed.reduce((a, l) => a + l.total, 0);
        const g = await maintGuardedBatch(req, env, user, need, () => batch);
        if (g.insufficient) return insufficientJson(g, 'لفاتورة');
        if (g.conflict) return conflictJson();
        return json({ ok: true });
    }
    await env.DB.batch(batch);
    for (const l of parsed) await stockSyncProduct(env, l.productId, 'purchase', 'شراء', pid, user.id);
    return json({ ok: true });
}

// POST /api/supplier-payments {supplier | purchaseId, amount, wallet?} (manager+). Pays down credit purchases (oldest first
// when paying a supplier); clamps to what is still owed. Records a cash (or wallet) outflow; never touches stock or sales.
async function handleSupplierPayment(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureSupplierSchema(env);
    await ensureProdCols(env);
    const b = await req.json().catch(() => ({}));
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    let rows = [];
    if (b.purchaseId) {
        rows = (await env.DB.prepare(`SELECT p.id, p.supplier, p.ts,
            COALESCE((SELECT SUM(total) FROM purchase_lines l WHERE l.purchase_id = p.id AND l.returned = 0), 0) AS tot,
            COALESCE((SELECT SUM(amount) FROM supplier_payments s WHERE s.purchase_id = p.id), 0) AS paid
            FROM purchases p JOIN supplier_credit c ON c.purchase_id = p.id WHERE p.id = ? ORDER BY p.ts, p.id`).bind(String(b.purchaseId)).all()).results;
    } else if (b.supplier) {
        const sup = String(b.supplier);
        rows = (await env.DB.prepare(`SELECT p.id, p.supplier, p.ts,
            COALESCE((SELECT SUM(total) FROM purchase_lines l WHERE l.purchase_id = p.id AND l.returned = 0), 0) AS tot,
            COALESCE((SELECT SUM(amount) FROM supplier_payments s WHERE s.purchase_id = p.id), 0) AS paid
            FROM purchases p JOIN supplier_credit c ON c.purchase_id = p.id WHERE p.supplier = ? ORDER BY p.ts, p.id`).bind(sup).all()).results;
        const olds = (await env.DB.prepare(`SELECT d.id, d.supplier, d.ts, d.amount AS tot,
            COALESCE((SELECT SUM(amount) FROM supplier_payments s WHERE s.purchase_id = 'od:' || d.id), 0) AS paid
            FROM supplier_old_debts d WHERE d.supplier = ?`).bind(sup).all()).results;
        rows = rows.concat(olds.map(o => ({ ...o, id: 'od:' + o.id }))).sort((x, y) => x.ts - y.ts);
    } else return json({ ok: false, error: 'اختار المورد.' }, 400);
    if (!rows.length) return json({ ok: false, error: 'مفيش فواتير آجلة أو ديون قديمة للمورد ده.' }, 404);
    const wallet = b.wallet === 'vodafone' ? 'vodafone' : 'cash';
    const totalOwed = rows.reduce((a, r) => a + Math.max(0, r.tot - r.paid), 0);
    if (totalOwed <= 0) return json({ ok: false, error: 'مفيش مبلغ متبقي على المورد ده.' }, 400);
    if (amount > totalOwed) return json({ ok: false, error: `المبلغ أكبر من المتبقي للمورد. المتبقي ${(totalOwed / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ج.م، اكتب المتبقي أو أقل.`, remaining: totalOwed }, 400);
    // Maintenance invoices are repaid from the maintenance safe (cash only, and only up to its balance).
    let maintPart = 0;
    {
        const ms = new Set((await env.DB.prepare("SELECT DISTINCT l.purchase_id AS id FROM purchase_lines l JOIN products pr ON pr.id = l.product_id WHERE pr.maint = 1").all()).results.map(x => x.id));
        let left0 = amount, mAmt = 0;
        for (const r of rows) { const ow = Math.max(0, r.tot - r.paid); if (ow <= 0 || left0 <= 0) continue; const x = Math.min(left0, ow); left0 -= x; if (ms.has(r.id)) mAmt += x; }
        if (mAmt > 0 && wallet === 'vodafone') return json({ ok: false, error: 'السداد ده هيغطي فواتير صيانة، وفواتير الصيانة بتتسدد من خزنة الصيانة نقدي بس. سدّد نقدي، أو سدّد الفاتورة العادية لوحدها.' }, 400);
        maintPart = mAmt;
    }
    let left = amount, applied = 0; const batch = [], ts = now();
    for (const r of rows) {
        const owed = Math.max(0, r.tot - r.paid);
        if (owed <= 0 || left <= 0) continue;
        const x = Math.min(left, owed); left -= x; applied += x;
        batch.push(env.DB.prepare('INSERT INTO supplier_payments (id, purchase_id, supplier, amount, wallet, ts, by_user) VALUES (?,?,?,?,?,?,?)').bind(uid(), r.id, r.supplier, x, wallet, ts, user.id));
    }
    if (maintPart > 0) {
        const g = await maintGuardedBatch(req, env, user, maintPart, () => batch);
        if (g.insufficient) return insufficientJson(g, 'لسداد');
        if (g.conflict) return conflictJson();
        return json({ ok: true, applied });
    }
    await env.DB.batch(batch);
    return json({ ok: true, applied });
}

// POST /api/supplier-debts {supplier, amount, note?} (manager+). Records an old supplier debt with no purchase, no stock and no cash movement.
async function handleAddSupplierDebt(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureSupplierSchema(env);
    const b = await req.json().catch(() => ({}));
    const sup = (b.supplier || '').trim();
    const amount = toPiastres(b.amount);
    if (!sup) return json({ ok: false, error: 'اكتب اسم المورد.' }, 400);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    const batch = [env.DB.prepare('INSERT INTO supplier_old_debts (id, supplier, amount, note, ts, by_user) VALUES (?,?,?,?,?,?)').bind(uid(), sup, amount, String(b.note || '').slice(0, 200), now(), user.id)];
    await ensureParty(env, 'supplier', sup, batch);
    await env.DB.batch(batch);
    return json({ ok: true });
}

// POST /api/purchases/:id/edit {supplier, lines:[...]} — delta-based, blocks negative stock.
async function handleEditPurchase(req, env, user, purchaseId) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const purchase = await env.DB.prepare('SELECT * FROM purchases WHERE id = ?').bind(purchaseId).first();
    if (!purchase) return json({ ok: false, error: 'الفاتورة مش موجودة.' }, 404);
    if (!Array.isArray(b.lines) || !b.lines.length) return json({ ok: false, error: 'الفاتورة محتاجة صنف واحد على الأقل، ولو عايز تلغيها ارجع الأصناف مرتجع.' }, 400);
    const oldLines = await env.DB.prepare('SELECT * FROM purchase_lines WHERE purchase_id = ? AND returned = 0').bind(purchaseId).all();
    const anyOld = oldLines.results[0] || (await env.DB.prepare('SELECT * FROM purchase_lines WHERE purchase_id = ? LIMIT 1').bind(purchaseId).first());
    const wasMaint = anyOld ? !!(await env.DB.prepare('SELECT maint FROM products WHERE id = ?').bind(anyOld.product_id).first() || {}).maint : false;
    const parsed = [];
    for (const l of b.lines) {
        const product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(l.productId).first();
        if (!product) return json({ ok: false, error: 'في صنف مش موجود في المخزون.' }, 400);
        if (!!product.maint !== wasMaint) return json({ ok: false, error: 'مينفعش تخلط أصناف الصيانة مع أصناف البيع في نفس الفاتورة.' }, 400);
        const qty = parseQtyFor(product.unit, l.qty), cost = toPiastres(l.cost);
        if (qty == null || !(qty > 0) || cost == null || qty * cost > MAX_PI) return json({ ok: false, error: 'راجع الكميات وأسعار الشراء: أكبر من صفر، والكسر للمتر والكيلو بس.' }, 400);
        parsed.push({ productId: l.productId, name: product.name, qty, cost, total: qty * cost });
    }
    const deltas = new Map();
    for (const l of oldLines.results) deltas.set(l.product_id, (deltas.get(l.product_id) || 0) - l.qty);
    for (const l of parsed) deltas.set(l.productId, (deltas.get(l.productId) || 0) + l.qty);
    // A maintenance purchase paid from the maintenance safe cannot be edited upward past the safe balance. That path runs as one guarded transaction (stock, lines, balance together).
    const oldTot = oldLines.results.reduce((a, l) => a + l.total, 0), newTot = parsed.reduce((a, l) => a + l.total, 0), up = newTot - oldTot;
    const guardedEdit = wasMaint && !!purchase.from_maint && up > 0;
    // Atomic negative-stock guard per affected product.
    if (!guardedEdit) for (const [prodId, delta] of deltas) {
        if (delta === 0) continue;
        const guard = delta > 0
            ? await env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(delta, prodId).run()
            : await env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ? AND qty + ? >= 0').bind(delta, prodId, delta).run();
        if (!guard.meta.changes) {
            const product = await env.DB.prepare('SELECT name FROM products WHERE id = ?').bind(prodId).first();
            return json({ ok: false, error: `التعديل هيخلي مخزون «${product ? product.name : ''}» بالسالب، راجع الكميات.` }, 409);
        }
    }
    const batch = [
        env.DB.prepare('UPDATE purchases SET supplier = ? WHERE id = ?').bind((b.supplier || '').trim() || purchase.supplier, purchaseId),
        env.DB.prepare('DELETE FROM purchase_lines WHERE purchase_id = ?').bind(purchaseId),
    ];
    parsed.forEach((l, i) => batch.push(env.DB.prepare('INSERT INTO purchase_lines (purchase_id, line_index, product_id, name, qty, cost, total, returned) VALUES (?,?,?,?,?,?,?,0)').bind(purchaseId, i, l.productId, l.name, l.qty, l.cost, l.total)));
    for (const l of parsed) batch.push(env.DB.prepare('UPDATE products SET cost = ? WHERE id = ?').bind(l.cost, l.productId));
    if (guardedEdit) {
        const sb = [];
        for (const [prodId, delta] of deltas) { if (delta === 0) continue; sb.push(env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(delta, prodId)); sb.push(env.DB.prepare('UPDATE maint_lock SET chk2 = CASE WHEN (SELECT qty FROM products WHERE id = ?) >= 0 THEN 1 ELSE NULL END WHERE id = 1').bind(prodId)); }
        let g;
        try { g = await maintGuardedBatch(req, env, user, up, () => [...sb, ...batch]); } catch (e) { return json({ ok: false, error: 'حصلت مشكلة في تعديل الفاتورة، راجع المخزون وحاول تاني.' }, 500); }
        if (g.insufficient) return insufficientJson(g, 'لزيادة الفاتورة');
        if (g.stock) return json({ ok: false, error: 'التعديل هيخلي مخزون صنف بالسالب، راجع الكميات.' }, 409);
        if (g.conflict) return conflictJson();
        return json({ ok: true });
    }
    try {
        await env.DB.batch(batch);
    } catch (e) {
        return json({ ok: false, error: 'حصلت مشكلة في تعديل الفاتورة، راجع المخزون وحاول تاني.' }, 500);
    }
    return json({ ok: true });
}

// POST /api/purchases/:id/returns {lineIndex}
async function handleReturnPurchaseLine(req, env, user, purchaseId) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const idx = Math.round(Number(b.lineIndex !== undefined ? b.lineIndex : b.index));
    const line = await env.DB.prepare('SELECT * FROM purchase_lines WHERE purchase_id = ? AND line_index = ?').bind(purchaseId, idx).first();
    if (!line) return json({ ok: false, error: 'الفاتورة مش موجودة.' }, 404);
    if (line.returned) return json({ ok: false, error: 'السطر ده اترجع قبل كده.' }, 409);
    const guard = await env.DB.prepare('UPDATE products SET qty = qty - ? WHERE id = ? AND qty >= ?').bind(line.qty, line.product_id, line.qty).run();
    if (!guard.meta.changes) {
        const product = await env.DB.prepare('SELECT name, qty FROM products WHERE id = ?').bind(line.product_id).first();
        return json({ ok: false, error: `مش هينفع المرتجع، المتاح من «${product ? product.name : ''}» دلوقتي ${product ? product.qty : 0} قطعة بس.` }, 409);
    }
    try {
        await ensureReturnNos(env);
        await env.DB.batch([env.DB.prepare('UPDATE purchase_lines SET returned = 1 WHERE purchase_id = ? AND line_index = ?').bind(purchaseId, idx),
            env.DB.prepare(ER_BUMP),
            env.DB.prepare('INSERT INTO return_log (id, ref, invoice_id, category, reason, note, user_id, ts, ret_no) VALUES (?,?,?,?,?,?,?,?,' + ER_CUR + ')').bind(uid(), null, 'PUR:' + purchaseId + ':' + idx, 'purchase_line', '', '', user.id, Date.now())]);
    } catch (e) {
        await env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(line.qty, line.product_id).run();
        return json({ ok: false, error: 'حصلت مشكلة في تسجيل المرتجع، حاول تاني.' }, 500);
    }
    return json({ ok: true });
}

// POST /api/services /api/services/:id/toggle /api/expenses /api/debts /api/payments /api/settings
async function handleAddService(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const price = toPiastres(b.price);
    if (!b.desc || !String(b.desc).trim()) return json({ ok: false, error: 'اكتب وصف الخدمة.' }, 400);
    if (price == null || price <= 0) return json({ ok: false, error: 'اكتب سعر بيع صحيح.' }, 400);
    // Purchase price (optional, blank = 0). Stored as the row's cost: profit = sale price - purchase price. Cash gets the sale price only (same as parts sales).
    let costP = 0;
    if (b.cost != null && String(b.cost).trim() !== '') { costP = toPiastres(b.cost); if (costP == null) return json({ ok: false, error: 'اكتب سعر شراء صحيح (حد أقصى خانتين بعد العلامة).' }, 400); }
    if (price < costP) return json({ ok: false, belowCost: true, error: 'هذا السعر ممنوع البيع به. سعر البيع أقل من سعر الشراء.' }, 409);
    await ensureRepairs(env);
    const batch = [env.DB.prepare('INSERT INTO services (id, descr, customer, price, done, ts, cost) VALUES (?,?,?,?,0,?,?)')
        .bind(uid(), String(b.desc).trim(), (b.customer || '').trim() || 'زبون', price, now(), costP)];
    if (!b.plain) await ensureParty(env, 'customer', b.customer, batch);
    await env.DB.batch(batch);
    return json({ ok: true });
}
// ---- Repair intake board (additive table; no money, no stock, no ledger effect) ----
// Held: repaired is not collected. Revenue is NOT recorded on status change; a separate collect action is pending the user's decision.
const REPAIR_REVENUE_ON_DONE = false;
const REPAIR_STATUSES = ['await_pay', 'doing', 'queue', 'done', 'rejected'];
// الحالات المسموحة = الأساسية + اللي اتضافت من الإعدادات (بند ٥، المجموعة السابعة).
async function repairStatusIds(env) {
    try {
        const r = await env.DB.prepare("SELECT value FROM settings WHERE key = 'maint_statuses'").first();
        if (r && r.value) { const a = JSON.parse(r.value); if (Array.isArray(a) && a.length) return [...new Set([...REPAIR_STATUSES, ...a.map(m => String(m.id))])]; }
    } catch (e) { }
    return REPAIR_STATUSES;
}
let repairsReady = false;
async function ensureRepairs(env) {
    if (repairsReady) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS repairs (id TEXT PRIMARY KEY, no INTEGER NOT NULL UNIQUE, party_id TEXT NOT NULL, phone TEXT NOT NULL, device TEXT NOT NULL, fault TEXT NOT NULL, specs TEXT, serial TEXT, due TEXT, price INTEGER, status TEXT NOT NULL, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, acc_has INTEGER NOT NULL DEFAULT 0, acc_text TEXT, service_id TEXT, device_id TEXT)').run();
    for (const c of ['acc_has INTEGER NOT NULL DEFAULT 0', 'acc_text TEXT', 'service_id TEXT', 'cname TEXT', 'device_id TEXT', 'technician TEXT', 'warranty_days INTEGER', 'deposit INTEGER NOT NULL DEFAULT 0', 'deposit_method TEXT', 'deposit_ts INTEGER', 'deposit_refunded INTEGER NOT NULL DEFAULT 0', 'deposit_refund_ts INTEGER']) { try { await env.DB.prepare('ALTER TABLE repairs ADD COLUMN ' + c).run(); } catch (e) { /* already there */ } }
    try { await env.DB.prepare('ALTER TABLE services ADD COLUMN cost INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { /* already there */ }
    try { await env.DB.prepare('ALTER TABLE repairs ADD COLUMN cust_id TEXT').run(); } catch (e) { /* already there */ }
    try { await env.DB.prepare('ALTER TABLE parties ADD COLUMN phone TEXT').run(); } catch (e) { /* already there */ }
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS repair_returns (id TEXT PRIMARY KEY, repair_id TEXT NOT NULL, amount INTEGER NOT NULL, reason TEXT NOT NULL, service_id TEXT, created_at INTEGER NOT NULL, created_by TEXT)').run();
    try { await env.DB.prepare('ALTER TABLE repair_returns ADD COLUMN val INTEGER').run(); } catch (e) { /* already there */ }
    try { await env.DB.prepare('ALTER TABLE repair_returns ADD COLUMN offs INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { /* already there */ }
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS repair_return_parts (id TEXT PRIMARY KEY, return_id TEXT NOT NULL, part_line_id TEXT NOT NULL, product_id TEXT NOT NULL, qty INTEGER NOT NULL, cost INTEGER NOT NULL, disposition TEXT NOT NULL)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS repair_parts (id TEXT PRIMARY KEY, repair_id TEXT NOT NULL, product_id TEXT NOT NULL, qty INTEGER NOT NULL, cost INTEGER NOT NULL, created_at INTEGER NOT NULL)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS repair_work (id TEXT PRIMARY KEY, repair_id TEXT NOT NULL, descr TEXT NOT NULL, cost INTEGER NOT NULL, price INTEGER NOT NULL, created_at INTEGER NOT NULL)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS maint_sales (id TEXT PRIMARY KEY, service_id TEXT, product_id TEXT NOT NULL, qty INTEGER NOT NULL, price INTEGER NOT NULL, cost INTEGER NOT NULL, trader TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT)').run();
    try { await env.DB.prepare('ALTER TABLE repair_parts ADD COLUMN price INTEGER').run(); } catch (e) { /* already there */ }
    // consumed: 1 = stock already left (every row created before this change), 0 = attached to the job only; stock leaves once, when the job becomes 'done'.
    try { await env.DB.prepare('ALTER TABLE repair_parts ADD COLUMN consumed INTEGER NOT NULL DEFAULT 1').run(); } catch (e) { /* already there */ }
    try { await env.DB.prepare('ALTER TABLE maint_sales ADD COLUMN invoice_id TEXT').run(); } catch (e) { /* already there */ }
    // inv_no: durable trader invoice number (TR01...). Stored once per invoice, never renumbered. Older invoices get theirs once, in creation order, after the highest existing number.
    try { await env.DB.prepare('ALTER TABLE maint_sales ADD COLUMN inv_no INTEGER').run(); } catch (e) { /* already there */ }
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS maint_sale_returns (id TEXT PRIMARY KEY, sale_id TEXT NOT NULL, qty INTEGER NOT NULL, amount INTEGER NOT NULL, disposition TEXT NOT NULL, reason TEXT NOT NULL, service_id TEXT, created_at INTEGER NOT NULL, created_by TEXT)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS bel_guard (x INTEGER NOT NULL)').run();
    await ensureRepairImgTable(env);
    // Invoice columns: gross = agreed invoice amount (NULL on older collected jobs = what was collected), discount = total discount, paid = money actually received, notes = intake notes.
    for (const c of ['gross INTEGER', 'discount INTEGER NOT NULL DEFAULT 0', 'paid INTEGER', 'notes TEXT', 'pay_method TEXT']) { try { await env.DB.prepare('ALTER TABLE repairs ADD COLUMN ' + c).run(); } catch (e) { /* already there */ } }
    for (const t of ['repair_work', 'repair_parts']) { try { await env.DB.prepare('ALTER TABLE ' + t + ' ADD COLUMN addon INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { /* already there */ } }
    try { await env.DB.prepare('ALTER TABLE services ADD COLUMN method TEXT').run(); } catch (e) { /* already there */ }
    // from_maint: a maintenance purchase paid from the maintenance safe (new purchases only; older ones keep their old drawer attribution).
    try { await env.DB.prepare('ALTER TABLE purchases ADD COLUMN from_maint INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { /* already there */ }
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS repair_adj (id TEXT PRIMARY KEY, repair_id TEXT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT, reason TEXT, ref TEXT UNIQUE, service_id TEXT, created_at INTEGER NOT NULL, created_by TEXT)').run();
    // إبلاغ العميل (المجموعة ٩، بند ٣): سجل بس — الرسالة نفسها بتتفتح على واتساب من المتصفح، مفيش أي API مدفوع.
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS repair_notices (id TEXT PRIMARY KEY, repair_id TEXT NOT NULL, ts INTEGER NOT NULL, by_user TEXT)').run();
    repairsReady = true;
}
async function handleAddRepair(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    const phone = String(b.phone || '').replace(/\s+/g, '').slice(0, 20);
    const device = String(b.device || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const fault = String(b.fault || '').trim().slice(0, 300);
    if (!(await repairStatusIds(env)).includes(b.status)) return json({ ok: false, error: 'اختار الحالة الأول.' }, 400);
    // User 23:45: the maintenance customer is just a name + phone on the repair (like a note). No link to the general customer list, nothing is created there.
    let cname = String(b.customer || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!cname && b.partyId) { const pr = await env.DB.prepare("SELECT name FROM parties WHERE id = ? AND kind = 'customer'").bind(String(b.partyId)).first(); if (pr) cname = String(pr.name || '').slice(0, 60); } // older API callers: copy the name only, no link kept
    if (!cname) return json({ ok: false, error: 'اكتب اسم العميل.' }, 400);
    if (!(b.noPhone === true && phone === '') && !/^[0-9+]{7,20}$/.test(phone)) return json({ ok: false, error: 'اكتب رقم تليفون العميل.' }, 400); // noPhone: only the standalone uncoded-service job may save without a phone (stored empty, never a made-up number)
    const specs = String(b.specs || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const serial = String(b.serial || '').replace(/\s+/g, '').slice(0, 40);
    const due = String(b.due || '').trim();
    if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) return json({ ok: false, error: 'تاريخ التسليم مش صحيح.' }, 400);
    let price = null;
    if (b.price != null && String(b.price).trim() !== '') { price = toPiastres(b.price); if (price == null || price < 0) return json({ ok: false, error: 'السعر مش صحيح.' }, 400); }
    // عربون على تذكرة الصيانة (٨ ديسمبر): بيتحسب في الخزنة/المحفظة وقت الاستلام، وبينخصم من المبلغ عند التحصيل.
    let deposit = 0, depMethod = null, depTs = null;
    if (b.deposit != null && String(b.deposit).trim() !== '') {
        deposit = toPiastres(b.deposit);
        if (deposit == null || deposit < 0) return json({ ok: false, error: 'العربون مش صح.' }, 400);
        if (deposit > MAX_PI) return json({ ok: false, error: 'مبلغ العربون كبير أوي.' }, 400);
        if (deposit > 0) { depMethod = ['cash', 'vodafone'].includes(b.depositMethod) ? b.depositMethod : 'cash'; depTs = now(); }
        else deposit = 0;
    }
    if (b.accHas !== true && b.accHas !== false) return json({ ok: false, error: 'اختار: الجهاز جه بملحقات ولا لأ.' }, 400);
    const accText = b.accHas ? String(b.accText || '').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (b.accHas && !accText) return json({ ok: false, error: 'اكتب الملحقات اللي استلمتها.' }, 400);
    if (!device) return json({ ok: false, error: 'اكتب نوع الجهاز.' }, 400);
    if (!fault) return json({ ok: false, error: 'اكتب وصف العطل.' }, 400);
    const notes = String(b.notes || '').trim().slice(0, 600);
    // Parts chosen at intake: attached now (price defines the expected total from the start), stock still leaves once at «تم الإصلاح».
    const wantParts = Array.isArray(b.parts) ? b.parts : [], pl = [], need = new Map();
    if (wantParts.length > 30) return json({ ok: false, error: 'قطع كتير.' }, 400);
    await ensureProdCols(env);
    for (const q of wantParts) {
        const qty = Number(q && q.qty); if (!Number.isInteger(qty) || qty < 1 || qty > 100000) return json({ ok: false, error: 'كمية القطعة لازم تكون رقم كامل.' }, 400);
        const p = await env.DB.prepare('SELECT id, name, qty, maint, cost, price FROM products WHERE id = ?').bind(String(q.productId || '')).first();
        if (!p) return json({ ok: false, error: 'القطعة مش موجودة.' }, 400);   // v30.13: any product (maintenance or shop) can be attached to an order
        if (p.price != null && p.cost != null && p.price < p.cost) return json({ ok: false, error: 'هذا السعر ممنوع البيع به.' }, 400);
        need.set(p.id, (need.get(p.id) || 0) + qty);
        const held = (await env.DB.prepare("SELECT COALESCE(SUM(rp.qty), 0) AS s FROM repair_parts rp JOIN repairs r ON r.id = rp.repair_id WHERE rp.product_id = ? AND rp.consumed = 0 AND r.status <> 'rejected'").bind(p.id).first()).s || 0;
        if (b.status === 'done' && p.qty - held < need.get(p.id)) return json({ ok: false, error: 'الكمية المتاحة من «' + p.name + '» ' + Math.max(0, p.qty - held) + ' بس.' }, 400);
        pl.push({ p, qty });
    }
    // User Nov 29 13:10: a standard maintenance order is never created without an installation part; only the standalone uncoded-service flow (noPhone) has none.
    if (!pl.length && b.noPhone !== true) return json({ ok: false, error: 'ممنوع تتعمل الفاتورة بدون قطعة تركيب. ضيف القطعة الأول.' }, 400);
    if (price == null && pl.length) price = pl.reduce((n, x) => n + x.qty * (x.p.price || 0), 0) || null;
    const newId = uid();
    const t = now();
    // Created straight as «تم الإصلاح»: the parts leave stock at once, exactly like reaching done through the status flow.
    const consumeNow = b.status === 'done';
    for (let i = 0; i < 3; i++) {
        try {
            await env.DB.prepare('INSERT INTO repairs (id, no, party_id, cname, phone, device, fault, specs, serial, due, price, status, created_by, created_at, updated_at, acc_has, acc_text, notes, technician, warranty_days, deposit, deposit_method, deposit_ts) VALUES (?, (SELECT COALESCE(MAX(no),0)+1 FROM repairs), ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
                .bind(newId, '', cname, phone, device, fault, specs || null, serial || null, due || null, price, b.status, user.id || null, t, t, b.accHas ? 1 : 0, accText || null, notes || null, (String(b.technician || '').trim().slice(0, 40) || null), (Number(b.warrantyDays) > 0 ? Math.min(3650, Math.round(Number(b.warrantyDays))) : null), deposit, depMethod, depTs).run();
            if (pl.length) {
                const stmts = pl.map(x => env.DB.prepare('INSERT INTO repair_parts (id, repair_id, product_id, qty, cost, price, created_at, consumed) VALUES (?,?,?,?,?,?,?,?)').bind(uid(), newId, x.p.id, x.qty, x.p.cost || 0, x.p.price || 0, t, consumeNow ? 1 : 0));
                if (consumeNow) for (const x of pl) stmts.push(env.DB.prepare('UPDATE products SET qty = qty - ? WHERE id = ? AND qty >= ?').bind(x.qty, x.p.id, x.qty));
                await env.DB.batch(stmts);
            }
            await devRepairLink(env, serial, newId, true, user.id, t).catch(() => null);
            await repImgSave(env, newId, b.images, t).catch(() => null);
            return json({ ok: true, id: newId });
        } catch (e) { if (i === 2) return json({ ok: false, error: 'تعذر الحفظ، حاول تاني.' }, 500); }
    }
}
const SHNO = n => 'SH' + String(n).padStart(2, '0');
// POST /api/repairs/{id}/deposit-refund — رد العربون للعميل قبل التسليم (المحفظة/الخزنة بتنقص بنفس المبلغ).
async function handleRepairDepositRefund(req, env, user, id) {
    const err = requireRole(user, ['owner', 'manager']); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const r = await env.DB.prepare('SELECT id, deposit, deposit_refunded, service_id FROM repairs WHERE id = ?').bind(String(id || '')).first();
    if (!r) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (!(r.deposit > 0)) return json({ ok: false, error: 'الطلب ده مفيهوش عربون.' }, 400);
    if (r.deposit_refunded) return json({ ok: false, error: 'العربون اترد قبل كده.' }, 400);
    if (r.service_id) return json({ ok: false, error: 'الطلب اتسلم بالفعل، مينفعش يترد عربون.' }, 400);
    await env.DB.prepare('UPDATE repairs SET deposit_refunded = 1, deposit_refund_ts = ?, updated_at = ? WHERE id = ? AND deposit_refunded = 0 AND service_id IS NULL').bind(now(), now(), r.id).run();
    return json({ ok: true });
}
// POST /api/repairs/notify {id} — the shop told the customer the device is ready (the wa.me message is opened by the screen).
async function handleRepairNotify(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    const r = await env.DB.prepare('SELECT id, phone FROM repairs WHERE id = ?').bind(String(b.id || '')).first();
    if (!r) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (!String(r.phone || '').replace(/[^0-9]/g, '')) return json({ ok: false, error: 'مفيش رقم تليفون للعميل في الطلب.' }, 400);
    await env.DB.prepare('INSERT INTO repair_notices (id, repair_id, ts, by_user) VALUES (?,?,?,?)').bind(uid(), r.id, now(), user.id || null).run();
    return json({ ok: true });
}
async function handleRepairStatus(req, env, user, id) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    if (!(await repairStatusIds(env)).includes(b.status)) return json({ ok: false, error: 'الحالة غير صحيحة.' }, 400);
    const rep = await env.DB.prepare('SELECT r.id, r.no, r.device, r.fault, r.price, r.status, r.service_id, r.serial, COALESCE(r.cname, p.name) AS cname FROM repairs r LEFT JOIN parties p ON p.id = r.party_id WHERE r.id = ?').bind(id).first();
    if (!rep) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    // Finalized: once the job is «تم الإصلاح» it can never change status again. Problems after that go through the return flow, not through editing or reopening the job.
    // Rejected is terminal for this request: no status change, no continued repair. A new independent request can always be created for the same device.
    if (rep.status === 'rejected') { if (b.status === 'rejected') return json({ ok: true, unchanged: true }); return json({ ok: false, finalized: true, error: 'الطلب «مرفوض» نهائي. سجّل طلب جديد لو عايز.' }, 409); }
    if (rep.status === 'done' || rep.service_id) { if (rep.status === 'done' && b.status === 'done') return json({ ok: true, unchanged: true }); return json({ ok: false, finalized: true, error: rep.service_id ? 'الطلب اتحصّل واتقفل. أي مشكلة بعد كده بتتسجل كمرتجع.' : 'القطع اتخصمت من المخزون عند «تم الإصلاح»، فمينفعش الحالة ترجع. كمّل بـ «تم الاستلام والتحصيل».' }, 409); }
    const t = now();
    const batch = [];
    if (b.status === 'done') {
        // Parts leave maintenance stock exactly once, here, all-or-nothing. The cost is snapshotted at this moment.
        const lines = (await env.DB.prepare('SELECT rp.id, rp.product_id, rp.qty, p.qty AS have, p.name FROM repair_parts rp LEFT JOIN products p ON p.id = rp.product_id WHERE rp.repair_id = ? AND rp.consumed = 0').bind(id).all()).results;
        const need = new Map(); for (const l of lines) need.set(l.product_id, (need.get(l.product_id) || 0) + l.qty);
        for (const l of lines) if (l.have == null || l.have < need.get(l.product_id)) return json({ ok: false, error: 'مفيش كمية كفاية من «' + (l.name || 'القطعة') + '» في مخزون الصيانة (المتاح ' + (l.have || 0) + ' والمطلوب ' + need.get(l.product_id) + '). الحالة ما اتغيرتش.' }, 409);
        for (const l of lines) {
            batch.push(env.DB.prepare('UPDATE products SET qty = qty - ? WHERE id = ? AND qty >= ? AND EXISTS (SELECT 1 FROM repair_parts WHERE id = ? AND consumed = 0)').bind(l.qty, l.product_id, l.qty, l.id));
            batch.push(env.DB.prepare('UPDATE repair_parts SET consumed = 1, cost = (SELECT cost FROM products WHERE id = repair_parts.product_id) WHERE id = ? AND consumed = 0 AND NOT EXISTS (SELECT 1 FROM bel_guard WHERE 0)').bind(l.id));
        }
        batch.push(env.DB.prepare('INSERT INTO bel_guard (x) SELECT NULL WHERE EXISTS (SELECT 1 FROM repair_parts WHERE repair_id = ? AND consumed = 0)').bind(id));
    }
    batch.push(env.DB.prepare("UPDATE repairs SET status = ?, updated_at = ? WHERE id = ? AND status <> 'done' AND service_id IS NULL").bind(b.status, t, id));
    try { await env.DB.batch(batch); await stockSyncAll(env, 'maint', 'قطع صيانة', user.id); } catch (e) { return json({ ok: false, error: 'المخزون اتغيّر، الحالة ما اتغيرتش. جرّب تاني.' }, 409); }
    if (b.status === 'rejected') await devRepairLink(env, rep.serial, id, false, user.id, t).catch(() => null);
    return json({ ok: true });
}
// POST /api/repairs/:id/parts {productId, qty}: use a maintenance part on a repair (same conventions as a sale: stock leaves now, unit cost is
// snapshotted now, one atomic batch, refused when stock is short). Only before collection. POST /api/repairs/:id/parts/:pid/remove undoes one line.
async function handleRepairPartAdd(req, env, user, id, addon) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env); await ensureProdCols(env);
    const b = await req.json().catch(() => ({}));
    const qty = Number(b.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100000) return json({ ok: false, error: 'اكتب كمية صحيحة.' }, 400);
    const pid = String(b.productId || '');
    const rep = await env.DB.prepare('SELECT id, no, device, service_id, status, gross FROM repairs WHERE id = ?').bind(id).first();
    if (!rep) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (rep.service_id && !addon) return json({ ok: false, finalized: true, error: 'الطلب اتحصّل واتقفل. الإضافة من زر «إضافة خدمة إصلاح جديدة».' }, 409);
    if (addon && !rep.service_id) { if (rep.status !== 'done') return json({ ok: false, error: 'الإضافة بعد «تم الإصلاح».' }, 409); addon = false; } // before collection the add-on joins the same open invoice (it is just another line, consumed now)
    if (rep.status === 'rejected') return json({ ok: false, error: 'الطلب مرفوض.' }, 409);
    const p = await env.DB.prepare('SELECT id, qty, maint, cost, price FROM products WHERE id = ?').bind(pid).first();
    if (!p) return json({ ok: false, error: 'القطعة مش موجودة.' }, 400);
    if (p.price != null && p.cost != null && p.price < p.cost) return json({ ok: false, error: 'هذا السعر ممنوع البيع به.' }, 400);
    const held = (await env.DB.prepare('SELECT COALESCE(SUM(rp.qty), 0) AS s FROM repair_parts rp JOIN repairs r ON r.id = rp.repair_id WHERE rp.product_id = ? AND rp.consumed = 0 AND r.status <> \'rejected\'').bind(pid).first()).s || 0;
    const immediate0 = rep.status === 'done' || !!rep.service_id;   // stock leaves now only in that case; before done the part is just attached
    if (immediate0 && p.qty - held < qty) return json({ ok: false, error: 'الكمية المتاحة من القطعة دي ' + Math.max(0, p.qty - held) + ' بس (فيه ' + held + ' محجوزة على طلبات تانية).' }, 400);
    const lid = uid(), t = now();
    // Before «تم الإصلاح»: attached only (stock leaves once at done). After it (not yet collected, or an add-on after collection): the new line is consumed right now, once.
    const immediate = rep.status === 'done' || !!rep.service_id ? 1 : 0;
    const avail = "qty - COALESCE((SELECT SUM(rp.qty) FROM repair_parts rp JOIN repairs r ON r.id = rp.repair_id WHERE rp.product_id = ? AND rp.consumed = 0 AND r.status <> 'rejected'), 0) >= ?";
    const batch = [env.DB.prepare('INSERT INTO repair_parts (id, repair_id, product_id, qty, cost, price, created_at, consumed, addon) SELECT ?,?,?,?, cost, COALESCE(price, 0), ?, ?, ? FROM products WHERE id = ? AND ' + (immediate ? avail : '1 = 1') + ' AND EXISTS (SELECT 1 FROM repairs WHERE id = ? AND ((? = 1 AND service_id IS NOT NULL) OR (? = 0 AND service_id IS NULL)))').bind(lid, id, pid, qty, t, immediate, addon ? 1 : 0, ...(immediate ? [pid, pid, qty] : [pid]), id, addon ? 1 : 0, addon ? 1 : 0)];
    if (immediate) batch.push(env.DB.prepare('UPDATE products SET qty = qty - ? WHERE id = ? AND qty >= ? AND EXISTS (SELECT 1 FROM repair_parts WHERE id = ?)').bind(qty, pid, qty, lid));
    if (addon) {
        batch.push(env.DB.prepare('INSERT INTO services (id, descr, customer, price, done, ts, cost) SELECT ?,?,?,0,1,?, qty * cost FROM repair_parts WHERE id = ?').bind(uid(), 'تكلفة إضافة على ' + SHNO(rep.no) + ': ' + rep.device, 'زبون', t, lid));
        batch.push(env.DB.prepare('UPDATE repairs SET gross = COALESCE(gross, (SELECT price FROM services WHERE id = repairs.service_id)) + (SELECT qty * COALESCE(price, 0) FROM repair_parts WHERE id = ?), updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM repair_parts WHERE id = ?)').bind(lid, t, id, lid));
    }
    try { await env.DB.batch(batch); if (immediate) await stockSyncAll(env, 'maint', 'قطع صيانة', user.id); } catch (e) { return json({ ok: false, error: 'تعذر الحفظ، جرّب تاني.' }, 409); }
    const ok = await env.DB.prepare('SELECT 1 AS x FROM repair_parts WHERE id = ?').bind(lid).first();
    if (!ok) return json({ ok: false, error: 'الكمية المتاحة اتغيرت أو حالة الطلب اتغيرت، جرّب تاني.' }, 409);
    return json({ ok: true });
}
// Free-text repair work (e.g. board repair): description, own cost, price. No catalog item, no stock. It only adds to the repair's expected total and its cost; revenue is
// recognised ONCE, when the repair is collected (cash into the main drawer that day), so nothing is counted twice. Selling below cost is refused.
async function handleRepairWorkAdd(req, env, user, id, addon) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    const descr = String(b.descr || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const cost = toPiastres(b.cost), price = toPiastres(b.price);
    if (!descr) return json({ ok: false, error: 'اكتب وصف الشغل.' }, 400);
    if (cost == null || cost < 0 || price == null || price < 1) return json({ ok: false, error: 'راجع التكلفة والسعر (حد أقصى خانتين بعد العلامة).' }, 400);
    if (price < cost) return json({ ok: false, belowCost: true, error: 'هذا السعر ممنوع البيع به.' }, 409);
    if (price > MAX_PI) return json({ ok: false, error: 'سعر كبير جدًا.' }, 400);
    const rep = await env.DB.prepare('SELECT id, no, device, service_id, status FROM repairs WHERE id = ?').bind(id).first();
    if (!rep) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (rep.service_id && !addon) return json({ ok: false, finalized: true, error: 'الطلب اتحصّل واتقفل. الإضافة من زر «إضافة خدمة إصلاح جديدة».' }, 409);
    if (addon && !rep.service_id) { if (rep.status !== 'done') return json({ ok: false, error: 'الإضافة بعد «تم الإصلاح».' }, 409); addon = false; } // before collection the add-on joins the same open invoice (it is just another line, consumed now)
    if (rep.status === 'rejected') return json({ ok: false, error: 'الطلب مرفوض.' }, 409);
    const wid = uid(), t = now(), ad = addon ? 1 : 0;
    const batch = [env.DB.prepare('INSERT INTO repair_work (id, repair_id, descr, cost, price, created_at, addon) SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM repairs WHERE id = ? AND ((? = 1 AND service_id IS NOT NULL) OR (? = 0 AND service_id IS NULL)))').bind(wid, id, descr, cost, price, t, ad, id, ad, ad)];
    if (addon) {
        batch.push(env.DB.prepare('INSERT INTO services (id, descr, customer, price, done, ts, cost) SELECT ?,?,?,0,1,?,? WHERE EXISTS (SELECT 1 FROM repair_work WHERE id = ?)').bind(uid(), 'تكلفة إضافة على ' + SHNO(rep.no) + ': ' + descr.slice(0, 40), 'زبون', t, cost, wid));
        batch.push(env.DB.prepare('UPDATE repairs SET gross = COALESCE(gross, (SELECT price FROM services WHERE id = repairs.service_id)) + ?, updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM repair_work WHERE id = ?)').bind(price, t, id, wid));
    }
    await env.DB.batch(batch);
    const ok = await env.DB.prepare('SELECT 1 AS x FROM repair_work WHERE id = ?').bind(wid).first();
    if (!ok) return json({ ok: false, error: 'حالة الطلب اتغيرت، جرّب تاني.' }, 409);
    return json({ ok: true });
}
async function handleRepairWorkRemove(req, env, user, id, wid) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const row = await env.DB.prepare('SELECT w.id, r.service_id FROM repair_work w JOIN repairs r ON r.id = w.repair_id WHERE w.id = ? AND w.repair_id = ?').bind(wid, id).first();
    if (!row) return json({ ok: false, error: 'البند مش موجود.' }, 404);
    if (row.service_id) return json({ ok: false, error: 'الطلب اتحصّل خلاص، الشغل مقفول.' }, 409);
    await env.DB.prepare('DELETE FROM repair_work WHERE id = ? AND EXISTS (SELECT 1 FROM repairs WHERE id = ? AND service_id IS NULL)').bind(wid, id).run();
    return json({ ok: true });
}
async function handleRepairPartRemove(req, env, user, id, lid) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const row = await env.DB.prepare('SELECT rp.id, rp.product_id, rp.qty, rp.consumed, r.service_id, r.status FROM repair_parts rp JOIN repairs r ON r.id = rp.repair_id WHERE rp.id = ? AND rp.repair_id = ?').bind(lid, id).first();
    if (!row) return json({ ok: false, error: 'القطعة دي مش على الطلب ده.' }, 404);
    if (row.service_id) return json({ ok: false, finalized: true, error: 'الطلب اتحصّل واتقفل، القطع مقفولة.' }, 409);
    // unconsumed = attached only, nothing to put back. consumed = legacy line created before deferred consumption: stock goes back as before.
    await env.DB.batch([
        env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ? AND EXISTS (SELECT 1 FROM repair_parts WHERE id = ? AND consumed = 1)').bind(row.qty, row.product_id, lid),
        env.DB.prepare("DELETE FROM repair_parts WHERE id = ? AND EXISTS (SELECT 1 FROM repairs WHERE id = ? AND service_id IS NULL)").bind(lid, id)]);
    return json({ ok: true });
}
// DRAFT (local only, policy NOT approved by the user): POST /api/repairs/:id/return {amount, reason, parts:[{lineId, qty, disposition:'restock'|'writeoff'}]}.
// Nothing is preselected: amount, reason and a disposition for every returned part must be typed. Cumulative refund <= collected total; cumulative part qty <= installed qty.
// Cash goes out of the MAIN drawer as a negative maintenance services row; restocked parts return to stock at their snapshotted cost (cost row reduced), written-off parts stay a cost.
async function handleRepairReturn(req, env, user, id) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    const rep = await env.DB.prepare('SELECT r.id, r.no, r.device, r.service_id, COALESCE(r.cname, \'\') AS cname FROM repairs r WHERE r.id = ?').bind(id).first();
    if (!rep) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (!rep.service_id) return json({ ok: false, error: 'المرتجع بعد التحصيل بس.' }, 409);
    const reason = String(b.reason || '').trim().slice(0, 200);
    // The owner picks per return: 'refund' = pay back the whole return value and leave the debt unchanged; 'offset' = reduce the outstanding debt first and refund only the excess.
    // Legacy callers send only `amount` (= refund, debt untouched).
    let amount, value, offs = 0;
    const g0 = await env.DB.prepare('SELECT gross, discount, paid, (SELECT price FROM services WHERE id = r.service_id) AS sp, (SELECT COALESCE(SUM(offs),0) FROM repair_returns WHERE repair_id = r.id) AS offs, (SELECT COALESCE(SUM(COALESCE(val, amount)),0) FROM repair_returns WHERE repair_id = r.id) AS rv, (SELECT COALESCE(SUM(amount),0) FROM repair_returns WHERE repair_id = r.id) AS rf FROM repairs r WHERE r.id = ?').bind(id).first();
    if (b.value != null && String(b.value).trim() !== '') {
        if (b.mode !== 'refund' && b.mode !== 'offset') return json({ ok: false, error: 'اختار: ترجّع الفلوس كاملة ولا تخصم من الدين الأول.' }, 400);
        value = toPiastres(b.value); if (value == null || value < 1) return json({ ok: false, error: 'اكتب قيمة المرتجع.' }, 400);
        const gross0 = g0.gross == null ? g0.sp : g0.gross, paid0 = g0.paid == null ? g0.sp : g0.paid, bal0 = Math.max(0, gross0 - (g0.discount || 0) - paid0 - (g0.offs || 0));
        if (value + (g0.rv || 0) > gross0 - (g0.discount || 0)) return json({ ok: false, error: 'قيمة المرتجع أكبر من صافي الفاتورة.' }, 409);
        if (b.mode === 'offset') { offs = Math.min(value, bal0); amount = value - offs; }
        else { const kept0 = Math.max(0, paid0 - (g0.rf || 0)); amount = Math.min(value, kept0); offs = value - amount; } // refund: the whole value when what the customer paid covers it, otherwise only what was paid; the rest of the value can only reduce the debt (net invoice must stay equal to kept payment + debt)
    } else { amount = toPiastres(b.amount); value = amount; }
    if (amount == null || amount < 0) return json({ ok: false, error: 'اكتب مبلغ الاسترداد (ممكن صفر).' }, 400);
    if (!reason) return json({ ok: false, error: 'اكتب سبب المرتجع.' }, 400);
    const sv0 = await env.DB.prepare('SELECT price FROM services WHERE id = ?').bind(rep.service_id).first();
    const rp0 = await env.DB.prepare('SELECT paid FROM repairs WHERE id = ?').bind(id).first();
    const sv = sv0 && { price: rp0 && rp0.paid != null ? rp0.paid : sv0.price }; // refund is capped by what was actually received (older jobs: what was collected)
    const prev = await env.DB.prepare('SELECT COALESCE(SUM(amount),0) AS s FROM repair_returns WHERE repair_id = ?').bind(id).first();
    if (!sv || amount + (prev.s || 0) > sv.price) return json({ ok: false, error: 'المبلغ أكبر من اللي اتحصّل فعلًا.' }, 409);
    const lines = Array.isArray(b.parts) ? b.parts : [];
    const batch = [], rows = []; let restockCost = 0, wroteOff = 0; const seen = new Set(), pend = new Map();
    for (const l of lines) {
        const qty = Number(l.qty);
        if (!Number.isInteger(qty) || qty < 1) return json({ ok: false, error: 'كمية القطعة لازم تكون رقم كامل.' }, 400);
        if (l.disposition !== 'restock' && l.disposition !== 'writeoff') return json({ ok: false, error: 'اختار مصير كل قطعة (ترجع للمخزن أو تتشال).' }, 400);
        const pl = await env.DB.prepare('SELECT id, product_id, qty, cost FROM repair_parts WHERE id = ? AND repair_id = ?').bind(String(l.lineId || ''), id).first();
        if (!pl || seen.has(pl.id + '|' + l.disposition)) return json({ ok: false, error: 'القطعة مش على الجهاز ده.' }, 400);
        seen.add(pl.id + '|' + l.disposition);
        const done = await env.DB.prepare('SELECT COALESCE(SUM(qty),0) AS s FROM repair_return_parts WHERE part_line_id = ?').bind(pl.id).first();
        const inReq = (pend.get(pl.id) || 0) + qty; pend.set(pl.id, inReq); if (inReq + (done.s || 0) > pl.qty) return json({ ok: false, error: 'الكمية أكبر من المركّب.' }, 409);
        rows.push({ pl, qty, d: l.disposition });
        if (l.disposition === 'restock') restockCost += qty * pl.cost; else wroteOff += qty * pl.cost;
    }
    const rid = uid(), sid = uid(), t = now();
    // negative maintenance service row: price = -refund, cost = -(restocked parts cost) so profit = -refund + restocked cost; write-offs stay as already-booked cost.
    const sv1 = await env.DB.prepare('SELECT method FROM services WHERE id = ?').bind(rep.service_id).first();
    const dl1 = await env.DB.prepare("SELECT account FROM dept_links WHERE ref_kind = 'service' AND ref_id = ?").bind(rep.service_id).first();
    // The refund leaves the same account the collection entered (maintenance safe, wallet department account, or the older drawer/Vodafone routes).
    batch.push(env.DB.prepare('INSERT INTO services (id, descr, customer, price, done, ts, cost, method) VALUES (?,?,?,?,1,?,?,?)').bind(sid, 'مرتجع صيانة ' + SHNO(rep.no) + ': ' + rep.device, rep.cname, -amount, t, -restockCost, (sv1 && sv1.method) || null));
    if (dl1 && dl1.account) batch.push(env.DB.prepare("INSERT INTO dept_links (ref_kind, ref_id, account, ts) VALUES ('service', ?, ?, ?)").bind(sid, dl1.account, t));
    batch.push(env.DB.prepare('INSERT INTO repair_returns (id, repair_id, amount, val, offs, reason, service_id, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?)').bind(rid, id, amount, value, offs, reason, sid, t, user.id || user.username || ''));
    for (const r of rows) {
        batch.push(env.DB.prepare('INSERT INTO repair_return_parts (id, return_id, part_line_id, product_id, qty, cost, disposition) VALUES (?,?,?,?,?,?,?)').bind(uid(), rid, r.pl.id, r.pl.product_id, r.qty, r.pl.cost, r.d));
        if (r.d === 'restock') batch.push(env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(r.qty, r.pl.product_id));
    }
    if (sv1 && sv1.method === 'maint' && amount > 0) {
        // The refund leaves the maintenance safe: never negative. Nothing is written (no return, no debt change, no cash-out) until the safe holds the amount.
        const g = await maintGuardedBatch(req, env, user, amount, () => batch);
        if (g.insufficient) return json({ ok: false, error: `رصيد خزنة الصيانة (${fmtEgp(g.have)} ج.م) مش مكفّي لرد ${fmtEgp(g.need)} ج.م. اطلب دعم من الإدارة وأضفه للخزنة الأول، وبعدها سجّل المرتجع. لسه ما اتسجلش حاجة.`, insufficient: true, balance: g.have, needed: g.need, shortfall: g.need - g.have }, 400);
        if (g.conflict) return conflictJson();
        return json({ ok: true, refund: amount, offset: offs, value });
    }
    await env.DB.batch(batch);
    return json({ ok: true, refund: amount, offset: offs, value });
}
// Collection (تم الاستلام والتحصيل) is the final step. Routes are the shop's existing ones: cash, Vodafone Cash, or credit (آجل). The invoice is gross - discount;
// what was actually received now becomes the maintenance service row (cash or Vodafone wallet that day); the rest stays as the customer's balance on the repair.
// Revenue is recognised only as money arrives (this row, then each balance payment), the same cash-basis the shop uses for credit sales. Cost is booked once, here.
const REPAIR_METHODS = ['maint', 'wallet', 'drawer', 'credit', 'cash', 'vodafone'];
// Destination of the money received: maint = خزنة الصيانة (own ledger), wallet / drawer = the wallet department's own account (dept_links, same mechanism as shop sales paid into it),
// cash / vodafone = older routes kept for API callers. The chosen account is the only one that receives the amount.
const svcMethodOf = (m) => m === 'maint' ? 'maint' : m === 'vodafone' ? 'vodafone' : null;
const deptLinkStmt = (env, m, sid, t) => (m === 'wallet' || m === 'drawer') ? [env.DB.prepare("INSERT INTO dept_links (ref_kind, ref_id, account, ts) SELECT 'service', ?, ?, ? WHERE EXISTS (SELECT 1 FROM services WHERE id = ?)").bind(sid, m, t, sid)] : [];
// Find-or-create the customer account of a repair, keyed by exact phone identity: an account is never matched by name alone, two
// different people are never merged on a name collision (the new one is stored «name - phone»), and more than one account on the same
// phone is a conflict to review, never a merge. Idempotent: an already-linked repair returns its linked account.
async function autoRepairCustomer(env, id, cnameFallback) {
    const rr = await env.DB.prepare('SELECT no, phone, cname, cust_id FROM repairs WHERE id = ?').bind(id).first();
    if (!rr) return { status: 404, error: 'الطلب مش موجود.' };
    if (rr.cust_id) {
        const p = await env.DB.prepare("SELECT id, name, phone FROM parties WHERE id = ? AND kind = 'customer'").bind(rr.cust_id).first();
        if (p) return { custId: p.id, party: p };
    }
    const nm = String(rr.cname || cnameFallback || '').trim(), ph = String(rr.phone || '').trim();
    if (!nm) return { status: 400, error: 'اكتب اسم العميل في الطلب الأول عشان يتسجل حسابه.' };
    if (ph) {
        const samePh = (await env.DB.prepare("SELECT id, name, phone FROM parties WHERE kind = 'customer' AND phone = ?").bind(ph).all()).results || [];
        if (samePh.length > 1) return { status: 409, error: 'فيه أكتر من حساب عميل بنفس الرقم. راجع قائمة العملاء.' };
        if (samePh[0]) return { custId: samePh[0].id, party: samePh[0] };
    }
    let pn = nm;
    if (await env.DB.prepare("SELECT id FROM parties WHERE kind = 'customer' AND name = ?").bind(pn).first()) {
        pn = (nm + (ph ? ' - ' + ph : ' - ' + SHNO(rr.no))).slice(0, 80);
        if (await env.DB.prepare("SELECT id FROM parties WHERE kind = 'customer' AND name = ?").bind(pn).first()) return { status: 409, error: 'فيه حساب بنفس الاسم والرقم. راجع قائمة العملاء.' };
    }
    return { newParty: { id: uid(), name: pn, phone: ph || null } };
}
// POST /api/repairs/:id/resolve-customer: choosing آجل in the collect form creates/links the customer account on the spot (user rule
// Nov 29 13:22: the account is made the moment credit is chosen, keyed by the order's phone). Idempotent: repeats return the same
// account, never a duplicate; a concurrent resolve reuses the winner's account instead of erroring or duplicating.
async function handleRepairResolveCustomer(req, env, user, id) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const rep = await env.DB.prepare('SELECT id, cname, service_id FROM repairs WHERE id = ?').bind(id).first();
    if (!rep) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (rep.service_id) return json({ ok: false, error: 'الطلب اتحصّل قبل كده.' }, 409);
    const r0 = await autoRepairCustomer(env, id, rep.cname);
    if (r0.error) return json({ ok: false, error: r0.error }, r0.status);
    let party = r0.party || null, created = false;
    if (r0.newParty) {
        try {
            await env.DB.batch([
                env.DB.prepare("INSERT INTO parties (id, kind, name, phone, created_at) VALUES (?, 'customer', ?, ?, ?)").bind(r0.newParty.id, r0.newParty.name, r0.newParty.phone, now()),
                env.DB.prepare('UPDATE repairs SET cust_id = ? WHERE id = ? AND cust_id IS NULL').bind(r0.newParty.id, id),
            ]);
            created = true; party = r0.newParty;
        } catch (e) { /* a concurrent resolve created the same-named account first; reuse it below */ }
        if (!party) {
            party = r0.newParty.phone
                ? (((await env.DB.prepare("SELECT id, name, phone FROM parties WHERE kind = 'customer' AND phone = ?").bind(r0.newParty.phone).all()).results || [])[0] || null)
                : await env.DB.prepare("SELECT id, name, phone FROM parties WHERE kind = 'customer' AND name = ?").bind(r0.newParty.name).first();
        }
        if (!party) return json({ ok: false, error: 'مشكلة في تجهيز حساب العميل. راجع قائمة العملاء.' }, 409);
        await env.DB.prepare('UPDATE repairs SET cust_id = ? WHERE id = ? AND cust_id IS NULL').bind(party.id, id).run();
    }
    return json({ ok: true, created, customer: { id: party.id, name: party.name, phone: party.phone || '' } });
}
async function handleRepairCollect(req, env, user, id) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    const rep = await env.DB.prepare('SELECT r.id, r.no, r.device, r.fault, r.price, r.status, r.service_id, r.discount, r.deposit, r.deposit_refunded, COALESCE(r.cname, p.name) AS cname FROM repairs r LEFT JOIN parties p ON p.id = r.party_id WHERE r.id = ?').bind(id).first();
    if (!rep) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (rep.status !== 'done') return json({ ok: false, error: 'التحصيل بعد «تم الإصلاح» بس.' }, 400);
    if (rep.service_id) return json({ ok: false, error: 'اتحصّل قبل كده.' }, 409);
    const gross = toPiastres(b.amount != null && String(b.amount).trim() !== '' ? b.amount : (rep.price != null ? rep.price / 100 : null));
    if (gross == null || gross <= 0 || gross > MAX_PI) return json({ ok: false, error: 'اكتب مبلغ الفاتورة.' }, 400);
    const discount = b.discount != null && String(b.discount).trim() !== '' ? toPiastres(b.discount) : (rep.discount || 0);
    if (discount == null || discount < 0) return json({ ok: false, error: 'الخصم مش صحيح.' }, 400);
    if (discount >= gross) return json({ ok: false, error: 'الخصم لازم يكون أقل من مبلغ الفاتورة.' }, 409);
    const net = gross - discount;
    // العربون اللي اتدفع وقت الاستلام بيتحسب مدفوع من الفاتورة. لو اترد للعميل مايتحسبش.
    const dep = rep.deposit_refunded ? 0 : (rep.deposit || 0);
    if (dep > 0 && dep >= net) return json({ ok: false, error: 'العربون (' + (dep / 100) + ') أكبر من صافي الفاتورة (' + (net / 100) + '). ارد العربون الأول من الطلب وبعدها حصّل عادي.' }, 409);
    const dueNow = net - dep;
    const method = String(b.method || 'cash');
    if (!REPAIR_METHODS.includes(method)) return json({ ok: false, error: 'طريقة الدفع غير صحيحة.' }, 400);
    let paid;
    if (method === 'credit') { paid = 0; if (b.paid != null && String(b.paid).trim() !== '' && toPiastres(b.paid) !== 0) return json({ ok: false, error: 'آجل معناه إنه لسه ما دفعش. لو دفع جزء اختار مكان التحصيل (خزنة الصيانة أو محفظة الكاش أو درج الكاش) واكتب المدفوع.' }, 400); }
    else { paid = b.paid != null && String(b.paid).trim() !== '' ? toPiastres(b.paid) : dueNow; if (paid == null || paid < 1) return json({ ok: false, error: 'اكتب المبلغ المدفوع.' }, 400); if (paid > dueNow) return json({ ok: false, error: (dep > 0 ? 'المدفوع أكبر من المتبقي بعد العربون (' : 'المدفوع أكبر من صافي الفاتورة (') + (dueNow / 100) + ').' }, 409); }
    // Any remainder stays on a customer account. User rule Nov 29 13:10/13:22: handled automatically — choosing آجل already
    // resolved/created the account (autoRepairCustomer, exact phone identity, never a name-only match, never a merge); otherwise it
    // is created here from the order's name+phone. An explicit custId from an older app version is still honored.
    let custId = '', newParty = null;
    if (dueNow - paid > 0) {
        if (b.custId) { const cp = await env.DB.prepare("SELECT id FROM parties WHERE id = ? AND kind = 'customer'").bind(String(b.custId)).first(); if (!cp) return json({ ok: false, error: 'حساب العميل المختار مش موجود.' }, 400); custId = cp.id; }
        else {
            const r0 = await autoRepairCustomer(env, id, rep.cname);
            if (r0.error) return json({ ok: false, error: r0.error }, r0.status);
            custId = r0.custId || (r0.newParty ? r0.newParty.id : ''); newParty = r0.newParty || null;
        }
    }
    const sid = uid(), t = now();
    const desc = 'صيانة ' + SHNO(rep.no) + ': ' + rep.device + ' - ' + rep.fault.slice(0, 60);
    await env.DB.batch([
        ...(newParty ? [env.DB.prepare("INSERT INTO parties (id, kind, name, phone, created_at) VALUES (?, 'customer', ?, ?, ?)").bind(newParty.id, newParty.name, newParty.phone, t)] : []),
        env.DB.prepare("INSERT INTO services (id, descr, customer, price, done, ts, cost, method) SELECT ?,?,?,?,1,?, COALESCE((SELECT SUM(qty * cost) FROM repair_parts WHERE repair_id = ?), 0) + COALESCE((SELECT SUM(cost) FROM repair_work WHERE repair_id = ?), 0), ? WHERE EXISTS (SELECT 1 FROM repairs WHERE id = ? AND status = 'done' AND service_id IS NULL)").bind(sid, desc, rep.cname, paid, t, id, id, svcMethodOf(method), id),
        env.DB.prepare('UPDATE repairs SET service_id = ?, gross = ?, discount = ?, paid = ?, pay_method = ?, updated_at = ? WHERE id = ? AND service_id IS NULL AND EXISTS (SELECT 1 FROM services WHERE id = ?)').bind(sid, gross, discount, paid, method, t, id, sid), ...(paid > 0 ? deptLinkStmt(env, method, sid, t) : []),
        ...(custId ? [env.DB.prepare('UPDATE repairs SET cust_id = ? WHERE id = ? AND service_id = ?').bind(custId, id, sid)] : []),
    ]);
    const chk = await env.DB.prepare('SELECT service_id FROM repairs WHERE id = ?').bind(id).first();
    if (!chk || chk.service_id !== sid) return json({ ok: false, error: 'اتحصّل قبل كده.' }, 409);
    { const dv = await env.DB.prepare('SELECT device_id, serial FROM repairs WHERE id = ?').bind(id).first(); if (dv && (dv.device_id || dv.serial)) await devRepairLink(env, dv.serial, id, false, user.id, t).catch(() => null); }
    return json({ ok: true });
}
// POST /api/repairs/:id/link-customer {custId}: deliberate link of an old collected repair (no account yet) to ONE chosen existing customer. Never overwrites a link, never auto-matches.
async function handleRepairLinkCustomer(req, env, user, id) {
    const err = requireRole(user, ['owner', 'manager']); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    const cp = await env.DB.prepare("SELECT id FROM parties WHERE id = ? AND kind = 'customer'").bind(String(b.custId || '')).first();
    if (!cp) return json({ ok: false, error: 'اختار حساب عميل موجود.' }, 400);
    const r = await env.DB.prepare('SELECT service_id, cust_id FROM repairs WHERE id = ?').bind(id).first();
    if (!r) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (!r.service_id) return json({ ok: false, error: 'الربط بعد التحصيل بس.' }, 409);
    if (r.cust_id) return json({ ok: false, error: 'الطلب مربوط بحساب بالفعل.' }, 409);
    await env.DB.prepare('UPDATE repairs SET cust_id = ? WHERE id = ? AND cust_id IS NULL').bind(cp.id, id).run();
    return json({ ok: true });
}
// POST /api/repairs/:id/delete: removes an order only while nothing financial or stock-related ever happened on it — never collected,
// no parts, no work, no returns, no adjustments. Such an order is intake data only, so deleting it moves no money and no stock.
async function handleRepairDelete(req, env, user, id) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const rep = await env.DB.prepare('SELECT id, service_id FROM repairs WHERE id = ?').bind(id).first();
    if (!rep) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (rep.service_id) return json({ ok: false, error: 'الطلب اتحصّل، مينفعش يتمسح. لو فيه مشكلة سجّل مرتجع.' }, 409);
    const has = async (sql) => { try { const row = await env.DB.prepare(sql).bind(id).first(); return !!(row && row.c > 0); } catch (e) { return false; } };
    if (await has('SELECT COUNT(*) AS c FROM repair_parts WHERE repair_id = ?')) return json({ ok: false, error: 'الطلب فيه قطع. شيل القطع الأول وبعدها امسحه.' }, 409);
    if (await has('SELECT COUNT(*) AS c FROM repair_work WHERE repair_id = ?')) return json({ ok: false, error: 'الطلب فيه شغل مسجل، مينفعش يتمسح.' }, 409);
    if (await has('SELECT COUNT(*) AS c FROM repair_returns WHERE repair_id = ?')) return json({ ok: false, error: 'الطلب له مرتجعات، مينفعش يتمسح.' }, 409);
    if (await has('SELECT COUNT(*) AS c FROM repair_adj WHERE repair_id = ?')) return json({ ok: false, error: 'الطلب له حركات حساب، مينفعش يتمسح.' }, 409);
    { const dv = await env.DB.prepare('SELECT device_id FROM repairs WHERE id = ?').bind(id).first();
      if (dv && dv.device_id) {
          const t = now();
          const g = await env.DB.prepare("UPDATE imei_devices SET status = 'available', repair_id = NULL, claim_status = CASE WHEN claim_status = 'open' THEN 'done' ELSE claim_status END, updated_at = ? WHERE id = ? AND status = 'maint'").bind(t, dv.device_id).run();
          if (g.meta.changes) { const pd = await env.DB.prepare('SELECT product_id FROM imei_devices WHERE id = ?').bind(dv.device_id).first(); await devEventStmt(env, dv.device_id, 'maint_out', 'maint', 'available', 'اتمسح طلب الصيانة ورجع للمخزن', id, user.id, t).run(); await devSyncQty(env, pd && pd.product_id); }
      } }
    await env.DB.prepare('DELETE FROM repairs WHERE id = ? AND service_id IS NULL').bind(id).run();
    return json({ ok: true });
}
// POST /api/repairs/:id/pay {amount, method:'cash'|'vodafone', ref}: the customer pays part or all of the remaining balance. Cash/wallet in now, as its own maintenance service row (no cost: cost was booked at collection).
async function handleRepairPay(req, env, user, id) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    const ref = String(b.ref || '').slice(0, 60);
    if (ref) { const dup = await env.DB.prepare('SELECT id FROM repair_adj WHERE ref = ?').bind('pay:' + ref).first(); if (dup) return json({ ok: true, deduped: true }); }
    const method = String(b.method || 'cash'); if (!REPAIR_METHODS.includes(method) || method === 'credit') return json({ ok: false, error: 'طريقة الدفع غير صحيحة.' }, 400);
    const amount = toPiastres(b.amount); if (amount == null || amount < 1) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    const rep = await env.DB.prepare('SELECT r.id, r.no, r.device, r.service_id, r.gross, r.discount, r.paid, r.deposit, r.deposit_refunded, COALESCE(r.cname, \'زبون\') AS cname, (SELECT price FROM services WHERE id = r.service_id) AS sp, (SELECT COALESCE(SUM(offs),0) FROM repair_returns WHERE repair_id = r.id) AS offs FROM repairs r WHERE r.id = ?').bind(id).first();
    if (!rep) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    if (!rep.service_id) return json({ ok: false, error: 'التحصيل الأول.' }, 409);
    const dep = rep.deposit_refunded ? 0 : (rep.deposit || 0);
    const gross = rep.gross == null ? rep.sp : rep.gross, paid = rep.paid == null ? rep.sp : rep.paid, bal = gross - (rep.discount || 0) - paid - (rep.offs || 0) - dep;
    if (bal <= 0) return json({ ok: false, error: 'مفيش باقي على الطلب ده.' }, 409);
    if (amount > bal) return json({ ok: false, error: 'المبلغ أكبر من الباقي (' + (bal / 100) + ').' }, 409);
    const sid = uid(), t = now();
    await env.DB.batch([
        env.DB.prepare('UPDATE repairs SET gross = ?, paid = ?, updated_at = ? WHERE id = ? AND ? - discount - ? - ? >= ?').bind(gross, paid + amount, t, id, gross, paid, dep, amount),
        env.DB.prepare("INSERT INTO services (id, descr, customer, price, done, ts, cost, method) SELECT ?,?,?,?,1,?,0,? WHERE EXISTS (SELECT 1 FROM repairs WHERE id = ? AND paid = ?)").bind(sid, 'سداد باقي صيانة ' + SHNO(rep.no) + ': ' + rep.device, rep.cname, amount, t, svcMethodOf(method), id, paid + amount),
        env.DB.prepare("INSERT INTO repair_adj (id, repair_id, kind, amount, method, reason, ref, service_id, created_at, created_by) SELECT ?,?, 'payment', ?,?, '', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM services WHERE id = ?)").bind(uid(), id, amount, method, ref ? 'pay:' + ref : null, sid, t, user.id || user.username || '', sid), ...deptLinkStmt(env, method, sid, t)]);
    const ok = await env.DB.prepare('SELECT 1 AS x FROM services WHERE id = ?').bind(sid).first();
    if (!ok) return json({ ok: false, error: 'الباقي اتغيّر، حدّث الصفحة.' }, 409);
    return json({ ok: true });
}
// POST /api/repairs/:id/discount {amount, reason, ref}: customer negotiation. Before collection it sets the discount that the collect form starts from. After collection it is a recorded adjustment
// that only reduces the unpaid balance: it can never exceed it, and it moves no cash. A discount bigger than the balance would mean giving money back, which is a return decision, so it is refused.
async function handleRepairDiscount(req, env, user, id) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: 'الخصم للمالك والمدير بس.' }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    const ref = String(b.ref || '').slice(0, 60);
    if (ref) { const dup = await env.DB.prepare('SELECT id FROM repair_adj WHERE ref = ?').bind('disc:' + ref).first(); if (dup) return json({ ok: true, deduped: true }); }
    const amount = toPiastres(b.amount); if (amount == null || amount < 1) return json({ ok: false, error: 'اكتب مبلغ الخصم.' }, 400);
    const reason = String(b.reason || '').trim().slice(0, 200);
    const rep = await env.DB.prepare('SELECT r.id, r.status, r.service_id, r.gross, r.discount, r.paid, r.price, r.deposit, r.deposit_refunded, (SELECT price FROM services WHERE id = r.service_id) AS sp, (SELECT COALESCE(SUM(offs),0) FROM repair_returns WHERE repair_id = r.id) AS offs FROM repairs r WHERE r.id = ?').bind(id).first();
    if (!rep) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
    const t = now();
    if (!rep.service_id) {
        if (rep.status === 'rejected') return json({ ok: false, error: 'الطلب مرفوض.' }, 409);
        const wsum = (await env.DB.prepare('SELECT COALESCE((SELECT SUM(qty * COALESCE(price,0)) FROM repair_parts WHERE repair_id = ?),0) + COALESCE((SELECT SUM(price) FROM repair_work WHERE repair_id = ?),0) AS s').bind(id, id).first()).s;
        const base = wsum > 0 ? wsum : (rep.price || 0);
        if (amount >= base) return json({ ok: false, error: 'الخصم لازم يكون أقل من مبلغ الطلب (' + (base / 100) + ').' }, 409);
        await env.DB.batch([env.DB.prepare('UPDATE repairs SET discount = ?, updated_at = ? WHERE id = ? AND service_id IS NULL').bind(amount, t, id),
            env.DB.prepare("INSERT INTO repair_adj (id, repair_id, kind, amount, method, reason, ref, created_at, created_by) VALUES (?,?, 'discount_set', ?, '', ?, ?, ?, ?)").bind(uid(), id, amount, reason, ref ? 'disc:' + ref : null, t, user.id || user.username || '')]);
        return json({ ok: true });
    }
    const dep = rep.deposit_refunded ? 0 : (rep.deposit || 0);
    const gross = rep.gross == null ? rep.sp : rep.gross, paid = rep.paid == null ? rep.sp : rep.paid, bal = gross - (rep.discount || 0) - paid - (rep.offs || 0) - dep;
    if (amount > bal) return json({ ok: false, overBalance: true, error: bal > 0 ? 'الخصم أكبر من الباقي على الزبون (' + (bal / 100) + '). لو عايز ترجّع فلوس اعملها مرتجع.' : 'الزبون دفع كل الفاتورة، مفيش باقي يتخصم منه. لو عايز ترجّع فلوس اعملها مرتجع.' }, 409);
    await env.DB.batch([
        env.DB.prepare('UPDATE repairs SET discount = discount + ?, gross = ?, paid = ?, updated_at = ? WHERE id = ? AND ? - discount - ? - ? >= ?').bind(amount, gross, paid, t, id, gross, paid, dep, amount),
        env.DB.prepare("INSERT INTO repair_adj (id, repair_id, kind, amount, method, reason, ref, created_at, created_by) SELECT ?,?, 'discount', ?, '', ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM repairs WHERE id = ? AND discount = ? + ?)").bind(uid(), id, amount, reason, ref ? 'disc:' + ref : null, t, user.id || user.username || '', id, rep.discount || 0, amount)]);
    const chk = await env.DB.prepare('SELECT discount FROM repairs WHERE id = ?').bind(id).first();
    if (!chk || chk.discount !== (rep.discount || 0) + amount) return json({ ok: false, error: 'الباقي اتغيّر، حدّث الصفحة.' }, 409);
    return json({ ok: true });
}
// POST /api/maint-sales {productId, qty, trader?, unitPrice?}: sell a maintenance part (screen, flex, socket...) to a trader. The trader is free text kept on the
// row (never a customer record). Stock leaves now, unit cost snapshotted, price never below cost; money lands as a collected maintenance services row (profit group "maint").
// TR01, TR02... for trader part-sale invoices: durable server-assigned numbers from the same atomic counters table as
// ES/MA/ER. The old read-MAX-then-insert could hand one number to two simultaneous invoices (pressure-tested Nov 29).
const TR_BUMP = "INSERT INTO counters (name, val) VALUES ('tr', (SELECT COALESCE(MAX(inv_no),0) FROM maint_sales) + 1) ON CONFLICT(name) DO UPDATE SET val = MAX(val, (SELECT COALESCE(MAX(inv_no),0) FROM maint_sales)) + 1";
const TR_CUR = "(SELECT val FROM counters WHERE name = 'tr')";
async function ensureTrNos(env) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, val INTEGER NOT NULL)').run();
    const rows = (await env.DB.prepare('SELECT COALESCE(invoice_id, id) AS k, MIN(created_at) AS t FROM maint_sales WHERE inv_no IS NULL GROUP BY COALESCE(invoice_id, id) ORDER BY t, k').all()).results;
    if (!rows.length) return;
    let n = (await env.DB.prepare("SELECT MAX(COALESCE((SELECT MAX(inv_no) FROM maint_sales), 0), COALESCE((SELECT val FROM counters WHERE name = 'tr'), 0)) AS m").first()).m || 0;
    // (Dec 11) one statement, same numbering: oldest trader invoice first.
    await env.DB.prepare(`WITH g AS (SELECT COALESCE(invoice_id, id) AS k, MIN(created_at) AS t FROM maint_sales WHERE inv_no IS NULL GROUP BY COALESCE(invoice_id, id)),
        o AS (SELECT k, ROW_NUMBER() OVER (ORDER BY t, k) AS rn FROM g)
        UPDATE maint_sales SET inv_no = ? + (SELECT rn FROM o WHERE o.k = COALESCE(maint_sales.invoice_id, maint_sales.id)) WHERE inv_no IS NULL`).bind(n).run();
    await env.DB.prepare("INSERT INTO counters (name, val) VALUES ('tr', ?) ON CONFLICT(name) DO UPDATE SET val = MAX(val, excluded.val)").bind(n + rows.length).run();
}
async function handleMaintSale(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env); await ensureProdCols(env); await ensureTrNos(env);
    const b = await req.json().catch(() => ({}));
    // One trader invoice = one or more lines; either every line is recorded or none (guard insert below aborts the whole batch).
    const raw = Array.isArray(b.lines) ? b.lines : [{ productId: b.productId, qty: b.qty, unitPrice: b.unitPrice }];
    if (!raw.length || raw.length > 60) return json({ ok: false, error: 'الفاتورة لازم يكون فيها صنف واحد على الأقل.' }, 400);
    const trader = String(b.trader || '').trim().slice(0, 60) || 'تاجر';
    const prods = new Map(), want = new Map(), lines = [];
    for (const l of raw) {
        const qty = Number(l && l.qty);
        if (!Number.isInteger(qty) || qty < 1 || qty > 100000) return json({ ok: false, error: 'اكتب كمية صحيحة (قطع كاملة).' }, 400);
        const pid = String((l && l.productId) || '');
        if (!prods.has(pid)) prods.set(pid, await env.DB.prepare('SELECT id, name, qty, cost, price, maint FROM products WHERE id = ?').bind(pid).first());
        const p = prods.get(pid);
        if (!p || !p.maint) return json({ ok: false, error: 'القطعة دي مش من مخزون الصيانة.' }, 400);
        let unit = p.price;
        if (l.unitPrice != null && String(l.unitPrice).trim() !== '') {
            const e2 = requireRole(user, ['owner', 'manager']); if (e2) return json({ ok: false, error: 'تعديل السعر للمالك والمدير بس.' }, 403);
            unit = toPiastres(l.unitPrice);
            if (unit == null || unit < 1) return json({ ok: false, error: 'اكتب سعر صحيح.' }, 400);
        }
        if (unit == null || unit < p.cost) return json({ ok: false, belowCost: true, error: 'هذا السعر ممنوع البيع به.' }, 409);
        want.set(pid, (want.get(pid) || 0) + qty);
        if (!l.__held) { l.__held = 1; p.held = (await env.DB.prepare("SELECT COALESCE(SUM(rp.qty), 0) AS s FROM repair_parts rp JOIN repairs r ON r.id = rp.repair_id WHERE rp.product_id = ? AND rp.consumed = 0 AND r.status <> 'rejected'").bind(pid).first()).s || 0; }
        if (p.qty - (p.held || 0) < want.get(pid)) return json({ ok: false, error: 'الكمية المتاحة من القطعة دي ' + Math.max(0, p.qty - (p.held || 0)) + ' بس' + (p.held ? ' (فيه ' + p.held + ' محجوزة على طلبات صيانة).' : '.') }, 409);
        if (unit * qty > MAX_PI) return json({ ok: false, error: 'إجمالي كبير جدًا.' }, 400);
        lines.push({ p, qty, unit });
    }
    const inv = uid(), t = now(), batch = [env.DB.prepare(TR_BUMP)], sids = [];
    for (const L of lines) {
        const mid = uid(), sid = uid(), desc = 'بيع قطعة لتاجر: ' + L.p.name + ' × ' + L.qty;
        sids.push([mid, sid]);
        batch.push(
            env.DB.prepare('INSERT INTO maint_sales (id, service_id, product_id, qty, price, cost, trader, created_at, created_by, invoice_id, inv_no) SELECT ?,NULL,id,?,?,cost,?,?,?,?,' + TR_CUR + ' FROM products WHERE id = ? AND maint = 1 AND qty >= ? AND ? >= cost').bind(mid, L.qty, L.unit, trader, t, user.id, inv, L.p.id, L.qty, L.unit),
            env.DB.prepare('UPDATE products SET qty = qty - ? WHERE id = ? AND EXISTS (SELECT 1 FROM maint_sales WHERE id = ? AND service_id IS NULL)').bind(L.qty, L.p.id, mid),
            env.DB.prepare('INSERT INTO services (id, descr, customer, price, done, ts, cost) SELECT ?,?,?,?,1,?, qty * cost FROM maint_sales WHERE id = ? AND service_id IS NULL').bind(sid, desc, trader, L.unit * L.qty, t, mid),
            env.DB.prepare('UPDATE maint_sales SET service_id = ? WHERE id = ? AND EXISTS (SELECT 1 FROM services WHERE id = ?)').bind(sid, mid, sid));
    }
    // All-or-nothing: if any line did not land, this NOT NULL violation aborts and rolls back the whole batch.
    batch.push(env.DB.prepare('INSERT INTO bel_guard (x) SELECT NULL WHERE (SELECT COUNT(*) FROM maint_sales WHERE invoice_id = ? AND service_id IS NOT NULL) < ?').bind(inv, lines.length));
    try { await env.DB.batch(batch); } catch (e) { return json({ ok: false, error: 'الكمية المتاحة اتغيرت، الفاتورة ما اتسجلتش. جرّب تاني.' }, 409); }
    return json({ ok: true });
}
// POST /api/maint-sales/:id/return {qty, disposition:'restock'|'writeoff', reason} (owner/manager). Trader return of one invoice line: the refund is exactly qty x the sold unit price
// and leaves the MAIN drawer as a negative maintenance services row. restock: the parts go back to maintenance stock and their cost is reversed (net effect on profit = zero for that quantity);
// writeoff: cash is refunded but the parts are gone, so their cost stays booked (profit falls by the refund less nothing). Cumulative returned qty never exceeds the qty sold.
async function handleMaintSaleReturn(req, env, user, id) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const b = await req.json().catch(() => ({}));
    const qty = Number(b.qty), reason = String(b.reason || '').trim().slice(0, 200), disp = b.disposition;
    if (!Number.isInteger(qty) || qty < 1) return json({ ok: false, error: 'اكتب كمية المرتجع (قطع كاملة).' }, 400);
    if (disp !== 'restock' && disp !== 'writeoff') return json({ ok: false, error: 'اختار مصير القطعة (ترجع للمخزن أو تتشال).' }, 400);
    if (!reason) return json({ ok: false, error: 'اكتب سبب المرتجع.' }, 400);
    const ms = await env.DB.prepare('SELECT id, product_id, qty, price, cost, trader, service_id FROM maint_sales WHERE id = ?').bind(id).first();
    if (!ms || !ms.service_id) return json({ ok: false, error: 'فاتورة البيع مش موجودة.' }, 404);
    const done = await env.DB.prepare('SELECT COALESCE(SUM(qty),0) AS s FROM maint_sale_returns WHERE sale_id = ?').bind(id).first();
    if (qty + (done.s || 0) > ms.qty) return json({ ok: false, error: 'الكمية أكبر من اللي اتباع (المتبقي ' + (ms.qty - (done.s || 0)) + ').' }, 409);
    const prod = await env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(ms.product_id).first();
    if (!prod && disp === 'restock') return json({ ok: false, error: 'القطعة اتشالت من الكتالوج، اختار «تتشال».' }, 409);
    const rid = uid(), sid = uid(), t = now(), amount = ms.price * qty, restockCost = disp === 'restock' ? ms.cost * qty : 0;
    const batch = [
        env.DB.prepare('INSERT INTO services (id, descr, customer, price, done, ts, cost) VALUES (?,?,?,?,1,?,?)').bind(sid, 'مرتجع بيع لتاجر × ' + qty, ms.trader, -amount, t, -restockCost),
        env.DB.prepare('INSERT INTO maint_sale_returns (id, sale_id, qty, amount, disposition, reason, service_id, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?)').bind(rid, id, qty, amount, disp, reason, sid, t, user.id || user.username || '')];
    if (disp === 'restock') batch.push(env.DB.prepare('UPDATE products SET qty = qty + ? WHERE id = ?').bind(qty, ms.product_id));
    batch.push(env.DB.prepare('INSERT INTO bel_guard (x) SELECT NULL WHERE (SELECT COALESCE(SUM(qty),0) FROM maint_sale_returns WHERE sale_id = ?) > ?').bind(id, ms.qty));
    try { await env.DB.batch(batch); if (disp === 'restock') await stockSyncProduct(env, ms.product_id, 'return', 'مرتجع بيع', id, user.id); } catch (e) { return json({ ok: false, error: 'الكمية اتغيرت، المرتجع ما اتسجلش. جرّب تاني.' }, 409); }
    return json({ ok: true });
}
async function handleToggleService(req, env, user, id) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureRepairs(env);
    const lk0 = await env.DB.prepare('SELECT 1 AS x FROM maint_sales WHERE service_id = ?').bind(id).first();
    if (lk0) return json({ ok: false, error: 'ده بيع قطعة لتاجر، مش خدمة تتقلب حالتها.' }, 409);
    const lk = await env.DB.prepare('SELECT 1 AS x FROM repairs WHERE service_id = ?').bind(id).first();
    if (lk) return json({ ok: false, error: 'الخدمة دي مربوطة بطلب صيانة اتحصّل، حالتها بتتحدد من طلب الصيانة.' }, 409);
    await env.DB.prepare('UPDATE services SET done = 1 - done WHERE id = ?').bind(id).run();
    return json({ ok: true });
}
async function handleAddExpense(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureAccSchema(env);
    if (await dayClosed(env, Date.now())) return json({ ok: false, error: DAY_CLOSED_MSG }, 409);
    const b = await req.json().catch(() => ({}));
    const amount = toPiastres(b.amount);
    if (!b.label || !String(b.label).trim()) return json({ ok: false, error: 'اكتب بيان المصروف.' }, 400);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    const cat = String(b.cat || '').trim();
    if (!cat) return json({ ok: false, error: 'اختار صنف المصروف الأول.' }, 400);
    const known = await env.DB.prepare('SELECT 1 AS x FROM expense_cats WHERE name = ?').bind(cat).first();
    if (!known) return json({ ok: false, error: 'صنف المصروف ده مش في القائمة. ضيفه من إعدادات الأصناف الأول.' }, 400);
    await env.DB.prepare('INSERT INTO expenses (id, label, amount, ts, cat) VALUES (?,?,?,?,?)').bind(uid(), String(b.label).trim(), amount, now(), cat).run();
    return json({ ok: true });
}

// ---------- tasks & reminders (additive table; in-app only, nothing is ever sent to anyone) ----------
// Task: something the owner assigns to one staff member or to all staff ('*'), or keeps for himself.
// Reminder: a dated note every signed-in user sees. Create / delete / close a reminder: owner only (the user's words:
// tasks are what HE assigns; reminders show to him and staff). A task is closed by the owner or its assignee
// (any staff for an all-staff task). Managers have no extra task rights; they are treated like staff here.
let tasksMigrated = false;
async function ensureTasksSchema(env) {
    if (tasksMigrated) return;
    await env.DB.batch([
        env.DB.prepare("CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, note TEXT, assignee TEXT NOT NULL DEFAULT '*', due_at INTEGER, status TEXT NOT NULL DEFAULT 'open', done_by TEXT, done_at INTEGER, created_by TEXT, created_at INTEGER NOT NULL)"),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS task_done (task_id TEXT NOT NULL, user_id TEXT NOT NULL, done_at INTEGER NOT NULL, PRIMARY KEY (task_id, user_id))'),
    ]);
    tasksMigrated = true;
}
// Completion is per person: each staff member closes a task only for himself, and it stays open for the others.
// A reminder has one shared status (owner closes it). The owner sees progress on tasks he assigned.
async function loadTasks(env, user, pre) {
    await ensureTasksSchema(env);
    const owner = user.role === 'owner';
    const where = owner ? '' : " WHERE (kind = 'reminder' OR assignee IN ('*', ?))";
    let rows, dn, users;
    if (pre) { rows = pre.rows; dn = pre.dn; users = pre.users; } else {
        const q = env.DB.prepare('SELECT * FROM tasks' + where + ' ORDER BY created_at DESC LIMIT 400');
        rows = (owner ? await q.all() : await q.bind(user.id).all()).results;
        dn = (await env.DB.prepare('SELECT * FROM task_done').all()).results;
        users = (await env.DB.prepare('SELECT id, display_name, role FROM users ORDER BY created_at').all()).results;
    }
    const nameOf = new Map(users.map(u => [u.id, u.display_name]));
    const staffIds = users.filter(u => u.role === 'manager' || u.role === 'cashier').map(u => u.id);
    const out = rows.map(t => {
        const mine = dn.find(d => d.task_id === t.id && d.user_id === user.id);
        const x = { id: t.id, kind: t.kind, title: t.title, note: t.note || '', assignee: t.assignee, dueAt: t.due_at, createdBy: t.created_by, createdAt: t.created_at, myDone: !!mine, doneAt: mine ? mine.done_at : null, status: 'open' };
        if (t.kind === 'reminder') { x.status = t.status; x.doneAt = t.done_at; return x; }
        const isTarget = t.assignee === user.id || (t.assignee === '*' && !owner);
        if (isTarget) x.status = mine ? 'done' : 'open';
        if (owner && !isTarget) {
            const mine2 = dn.filter(d => d.task_id === t.id);
            if (t.assignee === '*') {
                const got = staffIds.filter(id => mine2.some(d => d.user_id === id));
                x.progress = { done: got.length, total: staffIds.length, doneNames: got.map(id => nameOf.get(id)), pendingNames: staffIds.filter(id => !got.includes(id)).map(id => nameOf.get(id)) };
                x.status = staffIds.length > 0 && got.length === staffIds.length ? 'done' : 'open';
            } else {
                const d = mine2.find(r => r.user_id === t.assignee);
                x.status = d ? 'done' : 'open'; x.doneAt = d ? d.done_at : null;
            }
        }
        return x;
    });
    out.sort((a, b) => ((a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1)) || ((a.dueAt || 9e15) - (b.dueAt || 9e15)) || (b.createdAt - a.createdAt));
    return { tasks: out, taskStaff: users.map(u => ({ id: u.id, name: u.display_name, role: u.role })) };
}
async function handleAddTask(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureTasksSchema(env);
    const b = await req.json().catch(() => ({}));
    const kind = b.kind === 'reminder' ? 'reminder' : (b.kind === 'task' ? 'task' : '');
    if (!kind) return json({ ok: false, error: 'اختار مهمة أو تذكير.' }, 400);
    const title = String(b.title || '').replace(/\s+/g, ' ').trim();
    if (!title) return json({ ok: false, error: 'اكتب عنوان.' }, 400);
    if (title.length > 120) return json({ ok: false, error: 'العنوان طويل (أقصى 120 حرف).' }, 400);
    const note = String(b.note || '').trim();
    if (note.length > 300) return json({ ok: false, error: 'الملاحظة طويلة (أقصى 300 حرف).' }, 400);
    let due = null;
    if (b.dueAt != null && b.dueAt !== '') {
        due = Number(b.dueAt);
        if (!Number.isFinite(due) || due < now() - 86400000 || due > now() + 5 * 365 * 86400000) return json({ ok: false, error: 'الموعد مش مظبوط.' }, 400);
        due = Math.round(due);
    }
    let assignee = '*';
    if (kind === 'task') {
        assignee = String(b.assignee || '');
        if (!assignee) return json({ ok: false, error: 'اختار الموظف اللي المهمة ليه.' }, 400);
        if (assignee !== '*') {
            const u = await env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(assignee).first();
            if (!u) return json({ ok: false, error: 'الموظف ده مش موجود.' }, 400);
            if (u.role === 'custom') return json({ ok: false, error: 'الحساب ده للعرض بس ومينفعش تتحدد له مهمة.' }, 400);
        }
    }
    const id = uid();
    await env.DB.prepare('INSERT INTO tasks (id, kind, title, note, assignee, due_at, status, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .bind(id, kind, title, note, assignee, due, 'open', user.id, now()).run();
    return json({ ok: true, id });
}
async function handleTaskDone(req, env, user) {
    await ensureTasksSchema(env);
    const b = await req.json().catch(() => ({}));
    const t = await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(String(b.id || '')).first();
    if (!t) return json({ ok: false, error: 'مش لاقي المهمة دي.' }, 404);
    if (t.kind === 'reminder') {
        if (user.role !== 'owner') return json({ ok: false, error: 'مش من صلاحياتك تعمل كده.' }, 403);
        if (b.done === false) await env.DB.prepare("UPDATE tasks SET status = 'open', done_by = NULL, done_at = NULL WHERE id = ?").bind(t.id).run();
        else await env.DB.prepare("UPDATE tasks SET status = 'done', done_by = ?, done_at = ? WHERE id = ? AND status = 'open'").bind(user.id, now(), t.id).run();
        return json({ ok: true });
    }
    if (user.role === 'custom') return json({ ok: false, error: 'مش من صلاحياتك تعمل كده.' }, 403);
    if (t.assignee === '*' && user.role === 'owner') return json({ ok: false, error: 'المهمة دي لكل الموظفين، وكل موظف بيقفلها لنفسه.' }, 403);
    if (t.assignee !== '*' && t.assignee !== user.id) return json({ ok: false, error: 'مش من صلاحياتك تعمل كده.' }, 403);
    if (b.done === false) await env.DB.prepare('DELETE FROM task_done WHERE task_id = ? AND user_id = ?').bind(t.id, user.id).run();
    else await env.DB.prepare('INSERT OR IGNORE INTO task_done (task_id, user_id, done_at) VALUES (?,?,?)').bind(t.id, user.id, now()).run();
    return json({ ok: true });
}
async function handleDeleteTask(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureTasksSchema(env);
    const b = await req.json().catch(() => ({}));
    await env.DB.batch([env.DB.prepare('DELETE FROM task_done WHERE task_id = ?').bind(String(b.id || '')), env.DB.prepare('DELETE FROM tasks WHERE id = ?').bind(String(b.id || ''))]);
    return json({ ok: true });
}
// POST /api/customers: add a customer name only (no money, no invoice). Same roles that can sell.
async function handleAddCustomer(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').replace(/\s+/g, ' ').trim();
    if (!name) return json({ ok: false, error: 'اكتب اسم العميل.' }, 400);
    if (name.length > 80) return json({ ok: false, error: 'الاسم طويل (أقصى 80 حرف).' }, 400);
    if (name === 'زبون نقدي') return json({ ok: false, error: 'الاسم ده محجوز للبيع النقدي.' }, 400);
    const ex = await env.DB.prepare("SELECT id FROM parties WHERE kind = 'customer' AND name = ?").bind(name).first();
    if (ex) return json({ ok: false, error: 'العميل ده موجود بالفعل.' }, 409);
    await env.DB.prepare("INSERT INTO parties (id, kind, name, created_at) VALUES (?,?,?,?)").bind(uid(), 'customer', name, now()).run();
    return json({ ok: true });
}
// POST /api/suppliers: add a supplier name only (no money, no invoice).
async function handleAddSupplier(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const name = String(b.name || '').replace(/\s+/g, ' ').trim();
    if (!name) return json({ ok: false, error: 'اكتب اسم المورد.' }, 400);
    if (name.length > 80) return json({ ok: false, error: 'الاسم طويل (أقصى 80 حرف).' }, 400);
    const ex = await env.DB.prepare("SELECT id FROM parties WHERE kind = 'supplier' AND name = ?").bind(name).first();
    if (ex) return json({ ok: false, error: 'المورد ده موجود بالفعل.' }, 409);
    await env.DB.prepare("INSERT INTO parties (id, kind, name, created_at) VALUES (?,?,?,?)").bind(uid(), 'supplier', name, now()).run();
    return json({ ok: true });
}
// POST /api/cash/topup (owner only): money put into the cashbox or Vodafone wallet.
// An independent cash movement: raises the wallet balance, never a sale, never profit. Deposits/withdrawals are owner-only (user rule: السحب والإيداع للمالك بس).
async function handleCashTopup(req, env, user) {
    if (await dayClosed(env, Date.now())) return json({ ok: false, error: DAY_CLOSED_MSG }, 409);
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    const wallet = b.wallet === 'vodafone' ? 'vodafone' : 'cash';
    await env.DB.prepare('INSERT INTO cash_moves (id, wallet, amount, note, ts, by_user) VALUES (?,?,?,?,?,?)')
        .bind(uid(), wallet, amount, String(b.note || '').trim().slice(0, 120), now(), user.id).run();
    return json({ ok: true });
}
// POST /api/boxmove (owner only): a deposit into / withdrawal from one of the two owner cashboxes (صندوق المحل / صندوق المحافظ وفوري).
// A pure money movement: never a sale, never an expense, excluded from every report; it only shifts the box totals and the owner's running balance.
// Backdating is allowed (his call): any timestamp from 2020 up to a small future grace.
async function handleBoxMove(req, env, user) {
    if (await dayClosed(env, Date.now())) return json({ ok: false, error: DAY_CLOSED_MSG }, 409);
    if (user.role !== 'owner') return json({ ok: false, error: 'السحب والإيداع للمالك بس.' }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    if (!['main', 'wallets'].includes(b.box)) return json({ ok: false, error: 'اختار الصندوق.' }, 400);
    if (!['deposit', 'withdraw'].includes(b.kind)) return json({ ok: false, error: 'اختار إيداع أو سحب.' }, 400);
    const box = b.box, kind = b.kind;
    const note = String(b.note || '').trim().slice(0, 300);
    let ts = Number(b.ts);
    if (!Number.isFinite(ts)) ts = now();
    if (ts < 1577836800000 || ts > now() + 5 * 60000) return json({ ok: false, error: 'التاريخ مش صحيح.' }, 400);
    // Optional client ref makes a network retry or a double tap record once.
    const id = /^[A-Za-z0-9_-]{6,64}$/.test(String(b.ref || '')) ? 'bx:' + b.ref : uid();
    await env.DB.prepare('INSERT OR IGNORE INTO box_moves (id, box, kind, amount, note, ts, by_user) VALUES (?,?,?,?,?,?,?)').bind(id, box, kind, amount, note, ts, user.id).run();
    return json({ ok: true });
}
// POST /api/maint-fund {amount, note?} (owner/manager): management support put into the maintenance safe. Its own table and ledger entry, never a sale, never profit, never the shop safe.
async function handleMaintFund(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    // Optional client ref makes a network retry or a double submit record once.
    const fid = /^[A-Za-z0-9_-]{6,64}$/.test(String(b.ref || '')) ? 'mf:' + b.ref : uid();
    await env.DB.prepare('INSERT OR IGNORE INTO maint_funds (id, amount, note, ts, by_user) VALUES (?,?,?,?,?)').bind(fid, amount, String(b.note || '').trim().slice(0, 120), now(), user.id).run();
    return json({ ok: true });
}
// POST /api/svc (owner/manager): services ledger, separate from product sales.
// kinds: vf_to_fawry {amount, commission} Vodafone wallet -> terminal funding | fawry_open {amount} terminal opening balance | card_sale {name, price(amount), cost} |
// rep_fund {amount} terminal topped up on credit (owed to the rep) | rep_repay {amount} paid from the shared drawer.
// The services business has its OWN drawer and wallet, fully separate from the shop cashbox (user instruction 12:41).
// cash_open/wallet_open/fawry_open: daily opening balances. card_sale adds its price to the services drawer, rep_repay removes it.
// Openings and terminal funding are never profit. Nothing here touches the shop ledger.
// WhatsApp send. There is NO real integration yet: it only reports a real send when a Meta access token
// (Worker secret WA_TOKEN) and phone-number id are configured AND the API confirms. Until then it refuses clearly.
async function waConfigured(env) {
    if (!env.WA_TOKEN) return false;
    const id = await env.DB.prepare("SELECT value FROM settings WHERE key = 'wa_phone_id'").first('value');
    return !!id;
}
async function handleWaSend(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const phone = String(b.phone || '');
    if (!/^20[0-9]{10}$/.test(phone)) return json({ ok: false, error: 'رقم العميل مش صحيح.' }, 400);
    if (!(await waConfigured(env))) return json({ ok: false, sent: false, code: 'not_linked', error: 'واتساب مش مربوط.' }, 409);
    return json({ ok: false, sent: false, code: 'not_implemented', error: 'الربط متفعّل لكن الإرسال الفعلي لسه ما اتبناش واتختبرش.' }, 501);
}
const IP_CO_PCT = 0.1, IP_CO_MIN = 50, IP_CO_MAX = 2000; // InstaPay company fee: 0.1% of the amount, min 0.50, max 20 EGP (piastres), computed
const OFFER_AMOUNT = 500000, OFFER_FEE = 600; // company offer (عروض): 5000 EGP to the agent, flat 6 EGP fee, fixed for this amount only (piastres)
const REP_MANUAL_FEE = 300; // flat fee in piastres (3 EGP) on a manual rep settlement, fixed, not editable
const MACHINE_FEE_PCT = 0.5; // fee on money moved to the machine from the drawer or the wallet, percent of the amount, computed, on top of it
const IP_FEE_PCT = 1; // InstaPay rate, percent of the amount, both directions (computed, never typed)
const WITHDRAW_FEE_PCT = 1; // withdrawal fee: percent of the amount, his profit, one edit to change
// Cashier may only record customer-facing operations here; openings, funding, settlements, owner money and debts stay manager/owner.
const CASHIER_SVC_KINDS = ['tr_send', 'vf_withdraw', 'ip_send', 'ip_recv', 'card_sale'];
async function handleSvc(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const kind = String(b.kind || '');
    if (!MANAGER_UP.includes(user.role) && !CASHIER_SVC_KINDS.includes(kind)) return json({ ok: false, error: 'العملية دي للمدير أو المالك بس.' }, 403);
    if (!['fawry_open', 'fawry_cash_open', 'fawry_settle_out', 'cash_open', 'wallet_open', 'card_sale', 'rep_fund', 'rep_repay', 'vf_to_fawry', 'vf_withdraw', 'vf_deposit', 'vf_buy', 'vf_settle', 'tr_send', 'ip_send', 'ip_recv', 'ip_buy', 'ip_settle', 'ip_pays_shop', 'ip_to_vf', 'own_fund', 'own_take', 'rep_offer', 'machine_fund', 'settle_main_pays', 'settle_dept_pays'].includes(kind)) return json({ ok: false, error: 'نوع غير معروف.' }, 400);
    const amount = kind === 'rep_offer' ? OFFER_AMOUNT : toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    let cost = 0, name = String(b.name || '').trim().slice(0, 80);
    if (kind === 'card_sale') {
        if (!name) return json({ ok: false, error: 'اكتب اسم/فئة الكارت.' }, 400);
        cost = toPiastres(b.cost);
        if (cost == null || cost < 0) return json({ ok: false, error: 'اكتب تكلفة صحيحة.' }, 400);
    }
    if (kind === 'vf_to_fawry') {
        // Commission is added on top: wallet falls by amount + commission, terminal rises by amount only.
        cost = toPiastres(b.commission == null || b.commission === '' ? '0' : b.commission);
        if (cost == null || cost < 0) return json({ ok: false, error: 'اكتب عمولة صحيحة.' }, 400);
    }
    let fee = 0;
    if (kind === 'vf_withdraw' || kind === 'vf_deposit') {
        // Fee is typed by the owner (no fixed rate). withdraw/in_cash: wallet +amount, drawer -(amount-fee).
        // withdraw/on_wallet: wallet +(amount+fee), drawer -amount. deposit: wallet -amount, drawer +(amount+fee).
        // Provider cost is NOT recorded until its balance side is decided; fee counts once as profit.
        fee = toPiastres(b.fee == null || b.fee === '' ? '0' : b.fee);
        if (fee == null || fee < 0) return json({ ok: false, error: 'اكتب رسوم صحيحة.' }, 400);
        // Withdrawal (new rule): fee is WITHDRAW_FEE_PCT percent of the amount, computed here, never typed; no company fee; drawer pays amount - fee. Old rows are untouched.
        if (kind === 'vf_withdraw') { fee = Math.round(amount * WITHDRAW_FEE_PCT / 100); b.mode = 'in_cash'; b.cost = 0; }
        name = kind === 'vf_deposit' ? 'cash_on_top' : String(b.mode);
        if (kind === 'vf_deposit') { const src = String(b.costSrc || ''); if (src !== 'none' && !['wallet', 'cash'].includes(src) && b.cost != null && b.cost !== '' && toPiastres(b.cost) > 0) return json({ ok: false, error: 'اختار رسوم الشركة بتتخصم من المحفظة ولا الدرج.' }, 400); name = 'cash_on_top:' + (src || 'none'); }
        if (kind === 'vf_deposit' && b.cost != null && b.cost !== '') { cost = toPiastres(b.cost); if (cost == null || cost < 0) return json({ ok: false, error: 'اكتب رسوم الشركة صح.' }, 400); if (cost > 0 && !['wallet', 'cash'].includes(String(b.costSrc))) return json({ ok: false, error: 'اختار رسوم الشركة بتتخصم من المحفظة ولا الدرج.' }, 400); } // company fee: deposits only, editable; owner picks the debit source (wallet|cash), also reduces profit
        if (kind === 'vf_withdraw' && !['in_cash', 'on_wallet'].includes(name)) return json({ ok: false, error: 'اختار طريقة الرسوم.' }, 400);
        if (name === 'in_cash' && fee > amount) return json({ ok: false, error: 'الرسوم أكبر من المبلغ.' }, 400);
    }
    let requested = 0, collected = 0;
    if (kind === 'tr_send') {
        // Cash transfer (send): every number is typed per operation, nothing derived from a rate.
        // amount = entered on the machine (wallet rises by it). collected = cash taken from the customer (drawer rises by it).
        // fee = fee charged to the customer (shown only). cost = company service fee (zero is valid). extra keeps requested + collected.
        requested = toPiastres(b.requested);
        collected = toPiastres(b.collected);
        fee = toPiastres(b.fee == null || b.fee === '' ? '0' : b.fee);
        cost = toPiastres(b.coFee == null || b.coFee === '' ? '0' : b.coFee);
        name = String(b.phone || '').trim().slice(0, 20);
        if (!name) return json({ ok: false, error: 'اكتب تليفون الزبون.' }, 400);
        if (requested == null || requested <= 0) return json({ ok: false, error: 'اكتب المبلغ المطلوب صح.' }, 400);
        if (collected == null || collected < 0) return json({ ok: false, error: 'اكتب المحصل من الزبون صح.' }, 400);
        if (fee == null || fee < 0) return json({ ok: false, error: 'اكتب رسومك صح.' }, 400);
        if (cost == null || cost < 0) return json({ ok: false, error: 'اكتب رسوم الشركة صح (صفر ينفع).' }, 400);
    }
    let ipCollected = 0;
    if (kind === 'ip_send' || kind === 'ip_recv') {
        // InstaPay: fee = IP_FEE_PCT percent of the amount in both directions, computed here. Company fee exists on send only (typed, zero valid).
        fee = Math.round(amount * IP_FEE_PCT / 100);
        name = String(b.phone || '').trim().slice(0, 20);
        if (kind === 'ip_send') {
            if (!name) return json({ ok: false, error: 'اكتب تليفون الزبون.' }, 400);
            cost = Math.max(IP_CO_MIN, Math.min(IP_CO_MAX, Math.round(amount * IP_CO_PCT / 100)));
            ipCollected = amount + fee;
        } else cost = 0;
    }
    let guardSql = '', guardErr = '';
    if (['cash_open', 'wallet_open', 'fawry_cash_open', 'fawry_open'].includes(kind)) {
        // Opening balance: once per kind for the life of the program (everyone, owner included). Atomic: the insert only happens while no row of this kind exists.
        const r = await env.DB.prepare('INSERT INTO svc_ops (id, kind, name, amount, cost, fee, note, ts, by_user) SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM svc_ops WHERE kind = ?)').bind(uid(), kind, name, amount, 0, 0, String(b.note || '').trim().slice(0, 120), now(), user.id, kind).run();
        if (!r.meta || r.meta.changes !== 1) return json({ ok: false, error: 'الرصيد الافتتاحي ده اتسجل قبل كده ومينفعش يتعدل.' }, 409);
        return json({ ok: true });
    }
    if (kind === 'own_fund' || kind === 'own_take') {
        // The owner's own money: funding raises, a personal withdrawal lowers his running balance with the shop. Owner only. The machine takes funding only.
        if (user.role !== 'owner') return json({ ok: false, error: 'الحاجة دي للمالك بس.' }, 403);
        name = String(b.account || '');
        if (!['cash', 'machine', 'svc_drawer', 'svc_wallet', 'ip_wallet', 'ip_drawer'].includes(name)) return json({ ok: false, error: 'اختار الخزنة.' }, 400);
        if (kind === 'own_take' && name === 'machine') return json({ ok: false, error: 'رصيد المكنة بيتدعم بس، مفيش سحب منه.' }, 400);
        cost = 0; fee = 0;
    }
    if (kind === 'ip_to_vf') {
        // Internal move from the InstaPay wallet to the Vodafone Cash wallet. No customer, no customer fee, no drawer. Company fee computed.
        name = ''; fee = 0;
        cost = Math.max(IP_CO_MIN, Math.min(IP_CO_MAX, Math.round(amount * IP_CO_PCT / 100)));
    }
    if (kind === 'vf_buy') {
        // Purchase paid out of the services money. src 'wallet' (default): the wallet goes down, the shop owes the wallet
        // (settled via vf_settle). src 'drawer': the services drawer goes down, the shop owes the drawer
        // (settled via settle_main_pays on الخزنة). Append-only row; the source is stored in extra.
        name = String(b.note || '').trim().slice(0, 60);
    }
    if (kind === 'vf_settle') {
        // The shop treasury pays the Vodafone Cash wallet back. Guarded in one statement so it cannot exceed what is owed.
        const gq = "SELECT (SELECT COALESCE(SUM(CASE WHEN kind='vf_buy' AND COALESCE(json_extract(extra,'$.src'),'wallet')='wallet' THEN amount WHEN kind='vf_settle' THEN -amount ELSE 0 END),0) FROM svc_ops)";
        const r0 = await env.DB.prepare(gq).first(); const owed0 = r0 ? Object.values(r0)[0] : 0;
        if (amount > owed0) return json({ ok: false, error: 'المبلغ أكبر من اللي المحل مدين به لفودافون كاش.' }, 400);
        guardSql = gq; guardErr = 'المبلغ أكبر من اللي المحل مدين به لفودافون كاش.';
    }
    if (kind === 'ip_buy') {
        // Purchase paid out of the InstaPay wallet: wallet goes down, the shop then owes the InstaPay wallet. Append-only row.
        name = String(b.note || '').trim().slice(0, 60);
    }
    if (kind === 'ip_settle') {
        // The shop treasury pays the InstaPay wallet back. Guarded in one statement so it cannot exceed what is owed.
        const gq = "SELECT (SELECT COALESCE(SUM(CASE WHEN kind='ip_buy' THEN amount WHEN kind='ip_settle' THEN -amount ELSE 0 END),0) FROM svc_ops) + (SELECT COALESCE(SUM(pl.total),0) FROM purchase_lines pl JOIN dept_links d ON d.ref_kind='purchase' AND d.ref_id=pl.purchase_id AND d.account='ip' WHERE pl.returned=0)";
        const r0 = await env.DB.prepare(gq).first(); const owed0 = r0 ? Object.values(r0)[0] : 0;
        if (amount > owed0) return json({ ok: false, error: 'المبلغ أكبر من اللي المحل مدين به لإنستا باي.' }, 400);
        guardSql = gq; guardErr = 'المبلغ أكبر من اللي المحل مدين به لإنستا باي.';
    }
    if (kind === 'ip_pays_shop') {
        // Money from invoices paid into the InstaPay wallet: the wallet hands it to the shop treasury. Guarded in one statement so it cannot exceed what the wallet holds for the shop.
        const gq = "SELECT (SELECT COALESCE(SUM(s.total),0) FROM sales s JOIN dept_links d ON d.ref_kind='sale' AND d.ref_id=s.id AND d.account='ip') - (SELECT COALESCE(SUM(r.amount),0) FROM sale_refunds r JOIN dept_links d ON d.ref_kind='sale' AND d.ref_id=r.sale_id AND d.account='ip') - (SELECT COALESCE(SUM(amount),0) FROM svc_ops WHERE kind='ip_pays_shop')";
        const r0 = await env.DB.prepare(gq).first(); const held0 = r0 ? Object.values(r0)[0] : 0;
        if (amount > held0) return json({ ok: false, error: 'المبلغ أكبر من فلوس الفواتير اللي في محفظة إنستا باي.' }, 400);
        guardSql = gq; guardErr = 'المبلغ أكبر من فلوس الفواتير اللي في محفظة إنستا باي.';
    }
    if (kind === 'settle_main_pays' || kind === 'settle_dept_pays') {
        name = String(b.account || '');
        if (!['drawer', 'wallet'].includes(name)) return json({ ok: false, error: 'اختار التسوية على الدرج ولا المحفظة.' }, 400);
        const main = kind === 'settle_main_pays';
        const q = main
            ? "SELECT (SELECT COALESCE(SUM(pl.total),0) FROM purchase_lines pl JOIN dept_links d ON d.ref_kind='purchase' AND d.ref_id=pl.purchase_id JOIN purchases pu0 ON pu0.id = pl.purchase_id WHERE pl.returned=0 AND d.account='" + name + "') - (SELECT COALESCE(SUM(amount),0) FROM svc_ops WHERE kind='settle_main_pays' AND name='" + name + "') + (SELECT COALESCE(SUM(amount),0) FROM svc_ops WHERE kind='vf_buy' AND '" + name + "'='drawer' AND json_extract(extra,'$.src')='drawer') AS owed"
            : "SELECT (SELECT COALESCE(SUM(s.total),0) FROM sales s JOIN dept_links d ON d.ref_kind='sale' AND d.ref_id=s.id AND d.account='" + name + "') + (SELECT COALESCE(SUM(p.amount),0) FROM payments p JOIN dept_links d ON d.ref_kind='payment' AND d.ref_id=p.id AND d.account='" + name + "' AND p.amount > 0) + (SELECT COALESCE(SUM(sv.price),0) FROM services sv JOIN dept_links d ON d.ref_kind='service' AND d.ref_id=sv.id AND d.account='" + name + "') - (SELECT COALESCE(SUM(r.amount),0) FROM sale_refunds r JOIN dept_links d ON d.ref_kind='sale' AND d.ref_id=r.sale_id AND d.account='" + name + "' AND d.account <> 'wallet') - (SELECT COALESCE(SUM(amount),0) FROM svc_ops WHERE kind='settle_dept_pays' AND name='" + name + "') AS owed";
        const r = await env.DB.prepare(q).first();
        if (amount > (r ? r.owed : 0)) return json({ ok: false, error: main ? (name === 'wallet' ? 'المبلغ أكبر من اللي المحل مدين به لمحفظة الكاش.' : 'المبلغ أكبر من اللي المحل مدين به لدرج الكاش.') : 'المبلغ أكبر من المستحق في الاتجاه ده.' }, 400);
        guardSql = q.replace(/ AS owed$/, '');
        guardErr = 'المبلغ أكبر من المستحق في الاتجاه ده.';
    }
    if (kind === 'fawry_settle_out') {
        // Fawry drawer pays the shop treasury: one statement checks the Fawry drawer balance and inserts, so concurrent requests cannot overdraw it.
        guardSql = "SELECT COALESCE(SUM(CASE WHEN kind IN ('fawry_cash_open','card_sale') THEN amount WHEN kind IN ('rep_repay','fawry_settle_out') THEN -amount ELSE 0 END),0) FROM svc_ops";
        guardErr = 'المبلغ أكبر من رصيد خزنة ماكينة فوري.';
    }
    if (kind === 'rep_offer') cost = OFFER_FEE;
    if (kind === 'machine_fund') {
        name = String(b.account || '');
        if (!['drawer', 'wallet'].includes(name)) return json({ ok: false, error: 'اختار الدرج ولا المحفظة.' }, 400);
        cost = Math.round(amount * MACHINE_FEE_PCT / 100);
    }
    if (kind === 'rep_repay') {
        const r = await env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN kind='rep_fund' THEN amount WHEN kind='rep_repay' THEN -amount ELSE 0 END),0) AS owed FROM svc_ops").first();
        if (amount > (r ? r.owed : 0)) return json({ ok: false, error: 'المبلغ أكبر من فلوس المندوب.' }, 400);
    }
    if (kind === 'rep_repay') {
        // v30.15: two settlement modes. 'vf' = from the VF wallet with the 0.5% fee on top; 'manual' = out of the Fawry drawer with a flat fixed fee. Old rows (no mode, no fee) read as manual.
        name = b.via === 'vf' ? 'vf' : 'manual';
        cost = name === 'vf' ? Math.round(amount * MACHINE_FEE_PCT / 100) : REP_MANUAL_FEE;
        const r = await env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN kind='rep_fund' THEN amount WHEN kind='rep_repay' THEN -amount ELSE 0 END),0) AS owed FROM svc_ops").first();
        if (amount > (r ? r.owed : 0)) return json({ ok: false, error: 'المبلغ أكبر من فلوس المندوب.' }, 400);
        guardSql = "SELECT COALESCE(SUM(CASE WHEN kind='rep_fund' THEN amount WHEN kind='rep_repay' THEN -amount ELSE 0 END),0) FROM svc_ops";
        guardErr = 'المبلغ أكبر من فلوس المندوب.';
    }
    // Money guard: for settlements and rep repayments the "owed" check and the insert are ONE
    // statement, so concurrent requests cannot each pass the check and over-settle.
    if (guardSql) {
        const res = await env.DB.prepare('INSERT INTO svc_ops (id, kind, name, amount, cost, fee, note, ts, by_user) SELECT ?,?,?,?,?,?,?,?,? WHERE ? <= (' + guardSql + ')')
            .bind(uid(), kind, name, amount, cost, fee, String(b.note || '').trim().slice(0, 120), now(), user.id, amount).run();
        if (!res.meta || res.meta.changes !== 1) return json({ ok: false, error: guardErr }, 409);
        return json({ ok: true });
    }
    const extra = kind === 'tr_send' ? JSON.stringify({ requested, collected }) : (kind === 'ip_send' ? JSON.stringify({ collected: ipCollected }) : (kind === 'vf_buy' ? JSON.stringify({ src: b.src === 'drawer' ? 'drawer' : 'wallet' }) : null));
    const stmts = [env.DB.prepare('INSERT INTO svc_ops (id, kind, name, amount, cost, fee, note, ts, by_user, extra) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .bind(uid(), kind, name, amount, cost, fee, String(b.note || '').trim().slice(0, 120), now(), user.id, extra)];
    if (kind === 'tr_send') {
        // Convenience defaults only; the form is editable on every operation.
        stmts.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('svc_tr_fee', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(fee)));
        stmts.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('svc_tr_cofee', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(cost)));
    }
    if (kind === 'ip_send') stmts.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('svc_ip_cofee', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(cost)));
    await env.DB.batch(stmts);
    return json({ ok: true });
}
// POST /api/wallet-transfer {account, amount}: «نقل فلوس المحافظ للخزنة الرئيسية». حركة داخلية واحدة:
// المحفظة بتنقص والخزنة بتزيد بنفس المبلغ، ومش دخل ولا مصروف ولا ربح. المالك أو المدير بس.
const WALLET_ACCOUNTS = ['vodafone', 'ip', 'svc_wallet', 'fawry', 'fawry_cash'];
async function handleWalletTransfer(req, env, user) {
    const err = requireRole(user, ['owner', 'manager']); if (err) return json({ ok: false, error: err }, 403);
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS wallet_transfers (id TEXT PRIMARY KEY, account TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, invoice_id TEXT, ts INTEGER NOT NULL, by_user TEXT)').run();
    try { await env.DB.prepare('ALTER TABLE wallet_transfers ADD COLUMN invoice_id TEXT').run(); } catch (e) {}
    try { await env.DB.prepare('ALTER TABLE wallet_transfers ADD COLUMN payment_id TEXT').run(); } catch (e) {}
    const b = await req.json().catch(() => ({}));
    const account = String(b.account || '');
    if (!WALLET_ACCOUNTS.includes(account)) return json({ ok: false, error: 'اختار المحفظة.' }, 400);
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح أكبر من صفر.' }, 400);
    if (amount > MAX_PI) return json({ ok: false, error: 'المبلغ كبير أوي.' }, 400);
    await env.DB.prepare('INSERT INTO wallet_transfers (id, account, amount, note, invoice_id, payment_id, ts, by_user) VALUES (?,?,?,?,?,?,?,?)')
        .bind(uid(), account, amount, String(b.note || '').trim().slice(0, 120), String(b.invoiceId || '').trim().slice(0, 60) || null, String(b.paymentId || '').trim().slice(0, 60) || null, now(), user.id || null).run();
    return json({ ok: true });
}
// POST /api/advances (owner only) {kind: employee|manager|other, employeeId?, person?, amount, note}
// Money leaves the cashbox. Employee: also recorded as a salary advance (deducted from the month's due).
// Manager / other person: stays owed until repaid, never touches salary. Never an expense, never profit.
async function handleAddAdvance(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح أكبر من صفر.' }, 400);
    if (!['employee', 'manager', 'other'].includes(b.kind)) return json({ ok: false, error: 'اختار نوع السلفة.' }, 400);
    const id = newId(); const ts = now(); const note = String(b.note || '').trim().slice(0, 120);
    if (b.kind === 'employee') {
        const emp = b.employeeId ? await env.DB.prepare('SELECT id, name FROM employees WHERE id = ? AND active = 1').bind(String(b.employeeId)).first() : null;
        if (!emp) return json({ ok: false, error: 'اختار الموظف.' }, 400);
        const adjId = newId();
        await env.DB.batch([
            env.DB.prepare('INSERT INTO adjustments (id, employee_id, kind, amount, reason, ts, by_user) VALUES (?,?,?,?,?,?,?)').bind(adjId, emp.id, 'advance', amount, note || 'سلفة من الخزنة', ts, user.id),
            env.DB.prepare('INSERT INTO advances (id, kind, person, employee_id, amount, note, ts, by_user, adj_id) VALUES (?,?,?,?,?,?,?,?,?)').bind(id, 'employee', emp.name, emp.id, amount, note, ts, user.id, adjId),
        ]);
    } else {
        const person = String(b.person || '').trim().slice(0, 60);
        if (!person) return json({ ok: false, error: 'اكتب الاسم.' }, 400);
        await env.DB.prepare('INSERT INTO advances (id, kind, person, employee_id, amount, note, ts, by_user, adj_id) VALUES (?,?,?,?,?,?,?,?,NULL)').bind(id, b.kind, person, null, amount, note, ts, user.id).run();
    }
    return json({ ok: true });
}
// POST /api/advances/repay (owner only) {advanceId, amount}: manager / other-person advances only.
async function handleRepayAdvance(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const adv = await env.DB.prepare('SELECT * FROM advances WHERE id = ?').bind(String(b.advanceId || '')).first();
    if (!adv) return json({ ok: false, error: 'السلفة مش موجودة.' }, 404);
    if (adv.kind === 'employee') return json({ ok: false, error: 'سلفة الموظف بتتخصم من المرتب مش بتتسدد كاش.' }, 400);
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح أكبر من صفر.' }, 400);
    const paid = (await env.DB.prepare('SELECT COALESCE(SUM(amount),0) s FROM advance_repayments WHERE advance_id = ?').bind(adv.id).first('s')) || 0;
    if (amount > adv.amount - paid) return json({ ok: false, error: 'المبلغ أكبر من المتبقي على السلفة.' }, 400);
    await env.DB.prepare('INSERT INTO advance_repayments (id, advance_id, amount, ts, by_user) VALUES (?,?,?,?,?)').bind(newId(), adv.id, amount, now(), user.id).run();
    return json({ ok: true });
}
async function handleAddDebt(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const amount = toPiastres(b.amount);
    const cust = (b.customer || '').trim();
    if (!cust) return json({ ok: false, error: 'اكتب اسم العميل.' }, 400);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    const batch = [env.DB.prepare('INSERT INTO debts (id, customer, total, paid, sale_id, ts) VALUES (?,?,?,0,NULL,?)').bind(uid(), cust, amount, now())];
    await ensureParty(env, 'customer', cust, batch);
    await env.DB.batch(batch);
    return json({ ok: true });
}
async function handleDebtPayment(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    await ensureSalesSchema(env);
    // validate before touching the database (Dec 11): an empty body or a body with
    // no debtId used to bind undefined into the query, throw, and surface as a
    // 500 «مشكلة في السيرفر» with an errId the cashier cannot act on.
    const debtId = b && b.debtId != null ? String(b.debtId).trim() : '';
    if (!debtId) return json({ ok: false, error: 'اختار العميل اللي عليه الدين الأول.' }, 400);
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح.' }, 400);
    const debt = await env.DB.prepare('SELECT * FROM debts WHERE id = ?').bind(debtId).first();
    if (!debt) return json({ ok: false, error: 'الدين مش موجود.' }, 404);
    if (b.ref) {
        const dup = await env.DB.prepare('SELECT id FROM payments WHERE ref = ?').bind(String(b.ref)).first();
        if (dup) return json({ ok: true, deduped: true });
    }
    const applied = Math.min(amount, Math.max(0, debt.total - debt.paid));
    if (applied <= 0) return json({ ok: false, error: 'الدين ده اتسدد كامل.' }, 409);
    // Atomic clamp guard: paid never exceeds total even under concurrent payments.
    const guard = await env.DB.prepare('UPDATE debts SET paid = paid + ? WHERE id = ? AND paid + ? <= total').bind(applied, debt.id, applied).run();
    if (!guard.meta.changes) return json({ ok: false, error: 'الدين ده اتسدد في نفس اللحظة، حدّث الصفحة.' }, 409);
    // v31.18: طريقة التحصيل (نقدي / فودافون كاش / إنستا باي) — بيعامل زي بيع المحفظة.
    const method = ['cash', 'vodafone', 'ip'].includes(String(b.method || '')) ? String(b.method) : 'cash';
    const payId = uid(), payTs = now();
    const stmts = [env.DB.prepare("INSERT INTO payments (id, debt_id, customer, amount, kind, ts, ref, sale_id, wallet) VALUES (?,?,?,?,'payment',?,?,?,?)").bind(payId, debt.id, debt.customer, applied, payTs, b.ref ? String(b.ref) : null, debt.sale_id || null, method === 'cash' ? null : method)];
    if (method === 'ip') stmts.push(env.DB.prepare("INSERT OR REPLACE INTO dept_links (ref_kind, ref_id, account, ts) VALUES ('payment', ?, 'ip', ?)").bind(payId, payTs));
    try {
        await env.DB.batch(stmts);
    } catch (e) {
        await env.DB.prepare('UPDATE debts SET paid = paid - ? WHERE id = ?').bind(applied, debt.id).run();
        return json({ ok: false, error: 'حصلت مشكلة في تسجيل السداد، حاول تاني.' }, 500);
    }
    return json({ ok: true });
}
// ---- طرق الدفع (المجموعة السابعة، بند ٤) ----
// الأسامي بقت من الإعدادات، لكن كل طريقة ليها «هدف» ثابت (خزنة الكاش / محفظة فودافون / إنستا باي / آجل)
// عشان الحسابات والخزنة تفضل صح زي ما هي.
const PAY_METHODS_DEFAULT = [
    { id: 'cash', label: 'نقدي', target: 'cash', on: true },
    { id: 'vodafone', label: 'فودافون كاش', target: 'vodafone', on: true },
    { id: 'instapay', label: 'إنستا باي', target: 'ip', on: true },
    { id: 'credit', label: 'آجل', target: 'credit', on: true },
];
const PAY_TARGETS = ['cash', 'vodafone', 'ip', 'credit'];

// ---- حالات الصيانة (المجموعة السابعة، بند ٥) ----
// الاسم والترتيب من الإعدادات. الحالات الخمسة الأساسية بتحتفظ بمعناها في الحسابات
// (تم الإصلاح = يقفل الطلب، مرفوض = نهائي)، والزيادة بتبقى أدراج إضافية.
const MAINT_STATUS_DEFAULT = [
    { id: 'queue', label: 'تم الاستلام' },
    { id: 'await_pay', label: 'انتظار الدفع' },
    { id: 'doing', label: 'جاري العمل' },
    { id: 'done', label: 'تم الإصلاح' },
    { id: 'rejected', label: 'مرفوض' },
];
function maintStatusesFrom(s) {
    try {
        const a = JSON.parse((s && s.maint_statuses) || 'null');
        if (Array.isArray(a) && a.length) {
            const out = a.filter(m => m && m.id && m.label).map(m => ({ id: String(m.id), label: String(m.label) }));
            if (out.length) return out;
        }
    } catch (e) { }
    return MAINT_STATUS_DEFAULT;
}
async function handleMaintStatuses(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const list = Array.isArray(b.list) ? b.list : null;
    if (!list || !list.length) return json({ ok: false, error: 'لازم حالة واحدة على الأقل.' }, 400);
    if (list.length > 12) return json({ ok: false, error: 'الحد الأقصى ١٢ حالة.' }, 400);
    const out = [], seen = new Set();
    for (const m of list) {
        const label = String((m && m.label) || '').replace(/\s+/g, ' ').trim();
        if (!label) return json({ ok: false, error: 'كل حالة لازم يكون لها اسم.' }, 400);
        if (label.length > 24) return json({ ok: false, error: 'اسم الحالة أطول من ٢٤ حرف.' }, 400);
        let id = String((m && m.id) || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
        if (id.length < 2 || id.length > 16) id = 'ms_' + Math.random().toString(36).slice(2, 8);
        while (seen.has(id)) id = 'ms_' + Math.random().toString(36).slice(2, 8);
        seen.add(id);
        out.push({ id, label });
    }
    for (const must of ['queue', 'done', 'rejected']) if (!seen.has(must)) return json({ ok: false, error: 'الحالات الأساسية (تم الاستلام / تم الإصلاح / مرفوض) مينفعش تتمسح.' }, 400);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('maint_statuses', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(out)).run();
    return json({ ok: true, list: out });
}
function payMethodsFrom(s) {
    try {
        const a = JSON.parse((s && s.pay_methods) || 'null');
        if (Array.isArray(a) && a.length) return a.filter(m => m && m.id && m.label && PAY_TARGETS.includes(m.target)).map(m => ({ id: String(m.id), label: String(m.label), target: m.target, on: m.on !== false }));
    } catch (e) { }
    return PAY_METHODS_DEFAULT;
}
// بند 8: أسعار كتالوج الطباعة والتصوير (فئات + باقات) — بتتحفظ في الإعدادات وبتوصل لكل الأجهزة.
// تكاليف الطباعة: سعر عبوة الحبر وعدد الورق اللي بتطبعه، وسعر رابطة الورق وعدد ورقها.
// تكلفة الورقة = (سعر الحبر ÷ ورق العبوة) + (سعر الرابطة ÷ ورق الرابطة). حبر وورق بس، من غير كهربا ولا صيانة.
async function handleSvcCosts(req, env, user) {
    if (!user || user.role !== 'owner') return json({ ok: false, error: 'تعديل التكاليف لصاحب المحل بس.' }, 403);
    const b = await req.json().catch(() => ({}));
    const num = (v, min, max, name) => {
        const n = parseInt(v, 10);
        if (!Number.isFinite(n) || n < min || n > max) return { err: name };
        return { n };
    };
    const ink = num(b.ink, 0, 10000000, 'سعر عبوة الحبر');
    if (ink.err) return json({ ok: false, error: 'اكتب سعر حبر صحيح (بالقروش).' }, 400);
    const inkSheets = num(b.inkSheets, 0, 1000000, 'عدد ورق العبوة');
    if (inkSheets.err) return json({ ok: false, error: 'اكتب عدد ورق العبوة صح (رقم صحيح).' }, 400);
    const ream = num(b.ream, 0, 10000000, 'سعر رابطة الورق');
    if (ream.err) return json({ ok: false, error: 'اكتب سعر رابطة الورق صح.' }, 400);
    const reamSheets = num(b.reamSheets, 0, 100000, 'عدد ورق الرابطة');
    if (reamSheets.err) return json({ ok: false, error: 'اكتب عدد ورق الرابطة صح (رقم صحيح).' }, 400);
    if (ink.n > 0 && inkSheets.n < 1) return json({ ok: false, error: 'لو حطيت سعر حبر، لازم تكتب عدد الورق اللي العبوة بتطبعه.' }, 400);
    if (ream.n > 0 && reamSheets.n < 1) return json({ ok: false, error: 'لو حطيت سعر رابطة، لازم تكتب عدد ورقها.' }, 400);
    const elec = num(b.elec == null || b.elec === '' ? 0 : b.elec, 0, 10000000, 'كهرباء شهرية');
    if (elec.err) return json({ ok: false, error: 'اكتب مبلغ الكهرباء الشهرية صح.' }, 400);
    const maint = num(b.maint == null || b.maint === '' ? 0 : b.maint, 0, 10000000, 'صيانة شهرية');
    if (maint.err) return json({ ok: false, error: 'اكتب مبلغ الصيانة الشهرية صح.' }, 400);
    const monthSheets = num(b.monthSheets == null || b.monthSheets === '' ? 0 : b.monthSheets, 0, 10000000, 'ورق الشهر');
    if (monthSheets.err) return json({ ok: false, error: 'اكتب عدد الورق اللي بيتطبع في الشهر صح.' }, 400);
    if ((elec.n > 0 || maint.n > 0) && monthSheets.n < 1) return json({ ok: false, error: 'لو حطيت كهرباء أو صيانة، لازم تكتب عدد الورق اللي بيتطبع في الشهر عشان تتحسب للورقة.' }, 400);
    const out = { ink: ink.n, inkSheets: inkSheets.n, ream: ream.n, reamSheets: reamSheets.n, elec: elec.n, maint: maint.n, monthSheets: monthSheets.n };
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('svc_costs', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(out)).run();
    return json({ ok: true, costs: out });
}
async function handleSvcCat(req, env, user) {
    if (!user || user.role !== 'owner') return json({ ok: false, error: 'تعديل أسعار الكتالوج لصاحب المحل بس.' }, 403);
    const b = await req.json().catch(() => ({}));
    const items = Array.isArray(b.items) ? b.items : null;
    if (!items || !items.length) return json({ ok: false, error: 'الكتالوج فاضي.' }, 400);
    if (items.length > 40) return json({ ok: false, error: 'الحد الأقصى ٤٠ صنف في الكتالوج.' }, 400);
    const out = [];
    for (const it of items) {
        const id = String((it && it.id) || '').replace(/[^a-z0-9_]/gi, '').slice(0, 16);
        const name = String((it && it.name) || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        if (!id || !name) return json({ ok: false, error: 'كل صنف في الكتالوج محتاج اسم.' }, 400);
        // سعر واحد للوحدة (إسلام، ديسمبر): من غير شرائح ولا باقات. الشكل القديم (فئات) لسه مقبول لو موجود.
        const extra = Math.max(0, Math.min(1000000, parseInt(it && it.extra, 10) || 0));
        const unit = String((it && it.unit) || 'ورقة').slice(0, 12);
        const flat = parseInt(it && it.price, 10) || 0;
        if (flat > 0) { out.push({ id, name, unit, price: flat, extra }); continue; }
        const tiers = Array.isArray(it.tiers) ? it.tiers : [];
        if (tiers.length > 8) return json({ ok: false, error: 'أقصى ٨ فئات للصنف الواحد.' }, 400);
        const tierOut = [];
        for (const t of tiers) {
            const to = Math.max(0, parseInt(t && t.to, 10) || 0);
            const price = parseInt(t && t.price, 10) || 0;
            if (!(price > 0)) return json({ ok: false, error: `سعر الفئة في «${name}» لازم يكون أكبر من صفر.` }, 400);
            tierOut.push({ to, price });
        }
        if (!tierOut.length) return json({ ok: false, error: `«${name}» محتاج فئة سعر واحدة على الأقل.` }, 400);
        const bundles = Array.isArray(it.bundles) ? it.bundles : [];
        if (bundles.length > 8) return json({ ok: false, error: 'أقصى ٨ باقات للصنف الواحد.' }, 400);
        const bunOut = [];
        for (const x of bundles) {
            const qty = parseInt(x && x.qty, 10) || 0, price = parseInt(x && x.price, 10) || 0;
            if (!(qty > 0) || !(price > 0)) return json({ ok: false, error: `باقة في «${name}» محتاجة كمية وسعر أكبر من صفر.` }, 400);
            bunOut.push({ qty, price });
        }
        out.push({ id, name, unit, tiers: tierOut, bundles: bunOut, extra });
    }
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('svc_cat', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(out)).run();
    return json({ ok: true, items: out });
}
async function handlePayMethods(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const list = Array.isArray(b.list) ? b.list : null;
    if (!list || !list.length) return json({ ok: false, error: 'لازم طريقة دفع واحدة على الأقل.' }, 400);
    if (list.length > 12) return json({ ok: false, error: 'الحد الأقصى ١٢ طريقة دفع.' }, 400);
    const out = [], seen = new Set();
    for (const m of list) {
        const label = String((m && m.label) || '').replace(/\s+/g, ' ').trim();
        if (!label) return json({ ok: false, error: 'كل طريقة دفع لازم يكون لها اسم.' }, 400);
        if (label.length > 24) return json({ ok: false, error: 'اسم طريقة الدفع أطول من ٢٤ حرف.' }, 400);
        const target = String((m && m.target) || '');
        if (!PAY_TARGETS.includes(target)) return json({ ok: false, error: 'هدف طريقة الدفع غلط.' }, 400);
        let id = String((m && m.id) || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
        if (id.length < 2 || id.length > 16) id = 'pm_' + Math.random().toString(36).slice(2, 8);
        while (seen.has(id)) id = 'pm_' + Math.random().toString(36).slice(2, 8);
        seen.add(id);
        out.push({ id, label, target, on: m.on !== false });
    }
    if (!out.some(m => m.on)) return json({ ok: false, error: 'لازم طريقة دفع واحدة ظاهرة على الأقل.' }, 400);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('pay_methods', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(out)).run();
    return json({ ok: true, list: out });
}

async function handleSettings(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const batch = [];
    if (b.currency != null) batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'currency\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(String(b.currency)));
    const lowAtS = b.lowAt == null ? null : parseQty(b.lowAt);
    if (b.lowAt != null && lowAtS == null) return json({ ok: false, error: 'حد التنبيه لازم يكون رقم صحيح من غير حروف أو كسور.' }, 400);
    if (b.lowAt != null) batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'low_at\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(String(Math.max(1, lowAtS))));
    for (const [bk, sk, mx] of [['shopName', 'shop_name', 80], ['shopAddress', 'shop_address', 160], ['shopPhone', 'shop_phone', 40]]) {
        if (b[bk] != null) { const v = String(b[bk]).replace(/\s+/g, ' ').trim(); if (v.length > mx) return json({ ok: false, error: 'النص أطول من المسموح.' }, 400); batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(sk, v)); }
    }
    if (b.footer != null) batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'footer\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(String(b.footer)));
    // رقم واتساب الشركة (اللي بيكلمه صاحب المحل لو مش معاه كلمة سر المسح). بيتخزن أرقام بس.
    if (b.companyWa != null) { const cw = String(b.companyWa).replace(/[^0-9]/g, ''); if (cw && (cw.length < 8 || cw.length > 15)) return json({ ok: false, error: 'رقم واتساب الشركة مش صح.' }, 400); batch.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('company_wa', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(cw)); }
    if (b.svcCoFee != null) { const cf = toPiastres(b.svcCoFee === '' ? '0' : b.svcCoFee); if (cf == null || cf < 0) return json({ ok: false, error: 'اكتب رسوم الشركة صح.' }, 400); batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'svc_co_fee\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(String(cf))); }
    if (b.discMax != null) {
        const dm = Number(String(b.discMax).replace(/[^0-9.]/g, ''));
        if (!Number.isFinite(dm) || dm < 0 || dm > 100) return json({ ok: false, error: 'أقصى خصم للكاشير لازم يكون نسبة من 0 لـ 100.' }, 400);
        batch.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('discMax', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(Math.round(dm * 100) / 100)));
    }
    if (b.svcCoSrc != null) { const sc = String(b.svcCoSrc); if (!['', 'cash', 'wallet'].includes(sc)) return json({ ok: false, error: 'اختيار غلط.' }, 400); batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'svc_co_src\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(sc)); }
    const oc = toPiastres(b.openCash), ov = toPiastres(b.openVodafone);
    // Opening balances are written ONCE for the life of the program, for everyone including the owner. One conditional insert is the lock: of two concurrent or repeated requests only one gets changes === 1.
    for (const [val, lk, ok] of [[oc, 'opening_locked_cash', b.openCash != null], [ov, 'opening_locked_vod', b.openVodafone != null]]) {
        if (!ok || val == null || val < 0) continue;
        // Migration: a value already stored before the lock existed counts as recorded (locked at its current value).
        if (await env.DB.prepare('SELECT 1 x FROM settings WHERE key = ?').bind(lk === 'opening_locked_cash' ? 'open_cash' : 'open_vodafone').first()) return json({ ok: false, error: 'الرصيد الافتتاحي اتسجل قبل كده ومينفعش يتعدل.' }, 409);
        const r = await env.DB.prepare("INSERT INTO settings (key, value) SELECT ?, '1' WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = ?)").bind(lk, lk).run();
        if (!r.meta || r.meta.changes !== 1) return json({ ok: false, error: 'الرصيد الافتتاحي اتسجل قبل كده ومينفعش يتعدل.' }, 409);
    }
    if (b.openCash != null && oc != null && oc >= 0) batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'open_cash\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(String(oc)));
    if (b.openVodafone != null && ov != null && ov >= 0) batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'open_vodafone\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(String(ov)));
    if (b.deviceLock !== undefined) {
        if (user.role !== 'owner') return json({ ok: false, error: 'قفل الأجهزة يتحكم فيه صاحب المحل بس.' }, 403);
        batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'device_lock\', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(b.deviceLock ? '1' : '0'));
    }
    if (batch.length) await env.DB.batch(batch);
    return json({ ok: true });
}

// ---------- employees / presence / devices (runtime-migrated, idempotent) ----------
// Rules baked in: attendance is presence records only — never shifts, and it never touches
// salaries by itself. Adjustments (deduction/penalty/advance/bonus/salary_payment) are
// records the owner enters; the app never initiates a payment. Write-offs reduce stock
// and are never counted as sales. Device binding proves credential possession on a
// known device — it is not location or identity proof, and the UI says so.
// Supplier credit (additive). A purchase with a row in supplier_credit was bought on credit: it adds stock but
// moves no money until a supplier payment is recorded. Purchases without a row stay paid-at-registration.
let supMigrated = false;
async function ensureSupplierSchema(env) {
    if (supMigrated) return;
    await env.DB.batch([
        env.DB.prepare('CREATE TABLE IF NOT EXISTS supplier_credit (purchase_id TEXT PRIMARY KEY, ts INTEGER, due TEXT)'),
        env.DB.prepare("CREATE TABLE IF NOT EXISTS supplier_payments (id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL, supplier TEXT, amount INTEGER NOT NULL CHECK (amount > 0), wallet TEXT NOT NULL DEFAULT 'cash', ts INTEGER NOT NULL, by_user TEXT)"),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS supplier_old_debts (id TEXT PRIMARY KEY, supplier TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, ts INTEGER NOT NULL, by_user TEXT)'),
    ]);
    try { await env.DB.prepare('ALTER TABLE supplier_credit ADD COLUMN due TEXT').run(); } catch (e) { }
    supMigrated = true;
}
let empMigrated = false;
// ---------- per-employee permissions (server-enforced) ----------
// No row in user_perms = the account behaves exactly as its role always did. The owner is never restricted.
// A saved set only ever CLOSES sections: a section marked false is refused by the route gate and its data is not sent in bootstrap.
const PERM_SECTIONS = ['sales', 'maintenance', 'products', 'purchases', 'cash', 'fin', 'employees', 'reports', 'settings', 'updates'];
const PERM_ROUTES = [
    ['sales', /^\/api\/(sales|invoices|debts|payments|customers)(\/|$)/], ['maintenance', /^\/api\/(repairs|repair-image|services|maint-[a-z-]+)(\/|$)/],
    ['products', /^\/api\/(products|categories|writeoffs|product-image|imei-devices)(\/|$)/], ['purchases', /^\/api\/(purchases|suppliers|supplier-[a-z]+)(\/|$)/],
    ['cash', /^\/api\/(cash|expenses|boxmove)(\/|$)/], ['fin', /^\/api\/svc(\/|$)/],
    ['employees', /^\/api\/(employees|adjustments|advances|emp-stop|devices|security-events)(\/|$)/],
    ['settings', /^\/api\/(settings|backup|import|reset|wa)(\/|$)/],
];
// What the existing role guards allow at most, per section: 'full' (all the section's actions), 'partial' (some actions only), 'none' (the role guards deny the section).
// Measured by probing every route as each role (see perms.test.mjs). The per-employee set can only narrow this; it never grants beyond it.
const ROLE_CEILING = {
    cashier: { sales: 'partial', maintenance: 'partial', products: 'none', purchases: 'none', cash: 'none', fin: 'partial', employees: 'none', reports: 'none', settings: 'none', updates: 'none' },
    manager: { sales: 'full', maintenance: 'full', products: 'full', purchases: 'full', cash: 'full', fin: 'full', employees: 'none', reports: 'full', settings: 'partial', updates: 'none' },
};
const ceilingOf = (role) => ROLE_CEILING[role] || Object.fromEntries(PERM_SECTIONS.map(k => [k, 'none']));
let permsReady = false;
async function ensurePermsTable(env) {
    if (permsReady) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS user_perms (user_id TEXT PRIMARY KEY, perms TEXT NOT NULL, updated_at INTEGER, by_user TEXT)').run();
    permsReady = true;
}
async function getPerms(env, user) {
    if (!user || user.role === 'owner') return null;
    await ensurePermsTable(env);
    const row = await env.DB.prepare('SELECT perms FROM user_perms WHERE user_id = ?').bind(user.id).first();
    let p = null;
    if (row) { try { const q = JSON.parse(row.perms); p = q && typeof q === 'object' ? q : null; } catch (e) { p = null; } }
    return user.role === 'cashier' ? forceCashierPerms(p) : p;
}
// Owner decision (voice 2026-12-01 02:27): the cashier gets sales, maintenance and the services section (Vodafone Cash, InstaPay, Fawry sell/send operations) ONLY. Everything else is closed on the server for the cashier role whatever a saved set says.
const CASHIER_CLOSED_SECS = ['products', 'purchases', 'cash', 'employees', 'reports', 'settings', 'updates'];
function forceCashierPerms(p) {
    const out = p ? JSON.parse(JSON.stringify(p)) : { sections: {}, summary: {}, notify: {}, quick: {}, data: {}, full: {}, view: {} };
    out.sections = out.sections || {}; out.full = out.full || {}; out.view = out.view || {};
    for (const k of CASHIER_CLOSED_SECS) { out.sections[k] = false; delete out.full[k]; delete out.view[k]; }
    for (const k of Object.keys(out.full)) delete out.full[k];
    return out;
}
function sectionOfPath(path) { for (const [k, re] of PERM_ROUTES) if (re.test(path)) return k; return null; }
const GRANTABLE = ['sales', 'maintenance', 'products', 'purchases', 'cash', 'fin', 'reports'];
const closed = (p, k) => !!(p && p.sections && p.sections[k] === false);
// Remove the data of closed sections from the bootstrap state. Products and maintenance parts stay while selling/repairs are open (the sale form needs them).
function applyPermsToState(state, p, role) {
    if (!p || !p.sections) return;
    const clear = (...ks) => ks.forEach(k => { if (Array.isArray(state[k])) state[k] = []; });
    if (closed(p, 'sales')) { clear('sales', 'saleReturns', 'returnLog'); if (closed(p, 'maintenance')) clear('debts', 'payments', 'customers'); }
    if (closed(p, 'maintenance')) { clear('services', 'maintSales', 'repairs', 'maintCategories', 'maintFunds', 'maintProducts'); if (closed(p, 'sales')) clear('debts', 'payments', 'customers'); }
    if (closed(p, 'products')) { if (closed(p, 'sales')) { clear('products', 'categories'); clear('imeiDevices'); } clear('writeoffs'); state.writeoffTotal = 0; state.writeoffMaintTotal = 0; state.writeoffOrdTotal = 0; }
    if (closed(p, 'purchases')) { clear('purchases', 'suppliers', 'supplierOldDebts', 'supplierCredits', 'supplierPayments'); }
    if (closed(p, 'cash')) { clear('cashIns', 'expenses', 'boxMoves'); }
    if (closed(p, 'fin')) { clear('svc'); }
    if (closed(p, 'employees')) { clear('employees', 'attendance', 'adjustments', 'empAudit', 'advances', 'devices', 'securityEvents', 'presence'); }
    state.perms = { ...p, ceiling: ceilingOf(role) };
}
function cleanPerms(b) {
    const out = { sections: {}, summary: {}, notify: {}, quick: {}, data: {}, full: {}, view: {} };
    for (const k of PERM_SECTIONS) if (b && b.sections && typeof b.sections[k] === 'boolean') out.sections[k] = b.sections[k];
    for (const g of ['summary', 'notify', 'quick', 'data', 'full', 'view']) {
        const src = b && b[g] && typeof b[g] === 'object' ? b[g] : {};
        const ks = Object.keys(src); if (ks.length > 40) return null;
        for (const k of ks) { if (!/^[a-zA-Z][A-Za-z0-9]{0,24}$/.test(k) || typeof src[k] !== 'boolean') return null; out[g][k] = src[k]; }
    }
    // 'full' = manager-level actions inside that one section. Never for employees/settings/updates: those hold owner-only security (accounts, devices, deductions, backup, restore, reset).
    for (const k of Object.keys(out.full)) if (!GRANTABLE.includes(k)) return null;
    // 'view' = the section's data is sent but every write route in it is refused. Possible for every section except settings/updates. A section can't be both full and view.
    for (const k of Object.keys(out.view)) if (!PERM_SECTIONS.includes(k) || k === 'settings' || k === 'updates' || out.full[k] === true) return null;
    return out;
}
// GET /api/perms (owner): every non-owner account with its saved set (null = role defaults).  POST: save or clear one account's set.
async function handlePerms(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensurePermsTable(env);
    if (req.method === 'GET') {
        const rows = (await env.DB.prepare("SELECT u.id, u.display_name, u.role, p.perms FROM users u LEFT JOIN user_perms p ON p.user_id = u.id WHERE u.role <> 'owner' ORDER BY u.created_at").all()).results;
        return json({ ok: true, sections: PERM_SECTIONS, accounts: rows.map(r => { let p = null; try { p = r.perms ? JSON.parse(r.perms) : null; } catch (e) { } return { userId: r.id, name: r.display_name, role: r.role, perms: p, ceiling: ceilingOf(r.role) }; }) });
    }
    const b = await req.json().catch(() => ({}));
    const target = await env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(String(b.userId || '')).first();
    if (!target) return json({ ok: false, error: 'الحساب مش موجود.' }, 404);
    if (target.role === 'owner') return json({ ok: false, error: 'مينفعش تقفل على صاحب المحل.' }, 400);
    if (b.clear === true) { await env.DB.prepare('DELETE FROM user_perms WHERE user_id = ?').bind(target.id).run(); return json({ ok: true, perms: null }); }
    const p = cleanPerms(b.perms); if (!p) return json({ ok: false, error: 'الاختيارات مش صحيحة.' }, 400);
    await env.DB.prepare('INSERT INTO user_perms (user_id, perms, updated_at, by_user) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET perms=excluded.perms, updated_at=excluded.updated_at, by_user=excluded.by_user').bind(target.id, JSON.stringify(p), now(), user.id).run();
    return json({ ok: true, perms: p });
}



// ---- Personal lock (screen lock for stepping away, e.g. to pray) ---------------------------------------------------------------
// The employee chooses a dot pattern or a password. Only a salted PBKDF2 hash is stored: nobody (owner, assistant, database reader) can read it back.
// "Locked" is held on the SERVER per session, so a locked screen cannot be bypassed by calling the API: every request except unlock/logout/heartbeat answers 423.
// A new login is always unlocked. This is not biometric and does not replace the account password; it only guards an already signed-in session.
const LOCK_MAX_FAILS = 5;
let lockReady = false;
async function ensureLockSchema(env) {
    if (lockReady) return;
    await env.DB.batch([
        env.DB.prepare('CREATE TABLE IF NOT EXISTS user_lock (user_id TEXT PRIMARY KEY, kind TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, fails INTEGER NOT NULL DEFAULT 0, blocked_until INTEGER NOT NULL DEFAULT 0, idle_min INTEGER NOT NULL DEFAULT 0, updated_at INTEGER)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS session_locks (sid TEXT PRIMARY KEY, ts INTEGER NOT NULL)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS lock_reset_requests (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS lock_notice (user_id TEXT PRIMARY KEY, ts INTEGER NOT NULL)'),
    ]);
    // v30.13 one-time migration (Eslam approved 18:50): idle auto-lock saved as 15 minutes becomes 30. Owner/manager rows only (a cashier's mandatory lock is not widened). Runs once, flagged in settings.
    try {
        const done = await env.DB.prepare("SELECT value FROM settings WHERE key = 'idle_mig_15_30'").first('value');
        if (!done) await env.DB.batch([
            env.DB.prepare("UPDATE user_lock SET idle_min = 30 WHERE idle_min = 15 AND user_id IN (SELECT id FROM users WHERE role <> 'cashier')"),
            env.DB.prepare("INSERT INTO settings (key, value) VALUES ('idle_mig_15_30', '1') ON CONFLICT(key) DO NOTHING"),
        ]);
    } catch (e) { /* settings/users not ready yet: retried on the next request */ }
    lockReady = true;
}
const lockHash = (uid, secret, salt) => pbkdf2('lock:' + uid + ':' + secret, salt);
const okSecret = (kind, secret) => typeof secret === 'string' && (kind === 'pattern' ? /^[0-8](-[0-8]){3,8}$/.test(secret) && new Set(secret.split('-')).size === secret.split('-').length : kind === 'pin' ? /^[0-9]{4,6}$/.test(secret) : secret.length >= 4 && secret.length <= 64);   // PIN stays a string, so leading zeros are kept
async function lockCheck(env, userId, secret) {
    const row = await env.DB.prepare('SELECT * FROM user_lock WHERE user_id = ?').bind(userId).first();
    if (!row) return { err: 'مفيش قفل متسجل.', status: 409 };
    if (row.blocked_until > now()) return { err: 'محاولات كتير غلط. استنى ' + Math.ceil((row.blocked_until - now()) / 1000) + ' ثانية.', status: 429, wait: Math.ceil((row.blocked_until - now()) / 1000) };
    const ok = typeof secret === 'string' && (await lockHash(userId, secret, row.salt)) === row.hash;
    if (ok) { if (row.fails) await env.DB.prepare('UPDATE user_lock SET fails = 0, blocked_until = 0 WHERE user_id = ?').bind(userId).run(); return { row }; }
    const f = row.fails + 1, wait = f >= LOCK_MAX_FAILS ? Math.min(900, 30 * 2 ** (f - LOCK_MAX_FAILS)) * 1000 : 0;
    await env.DB.prepare('UPDATE user_lock SET fails = ?, blocked_until = ? WHERE user_id = ?').bind(f, wait ? now() + wait : 0, userId).run();
    if (f === LOCK_MAX_FAILS) { try { const n = await env.DB.prepare('SELECT display_name FROM users WHERE id = ?').bind(userId).first('display_name'); await notifyOwner(env, 'Sho — قفل شخصي', `${n || 'موظف'}: محاولات غلط متكررة على القفل الشخصي`); } catch (e) { } }
    return { err: 'القفل غلط.', status: 401, left: Math.max(0, LOCK_MAX_FAILS - f) };
}
// 'ok' | 'locked' (a secret exists and this session is locked) | 'setup' (no secret yet: protected data waits until the employee creates one).
// env.LOCK_OPTIONAL === '1' exists only so older test suites that predate the lock can run; it is not set in wrangler.toml.
async function gateState(env, user) {
    if (!user || user.role === 'owner' || !user.sid) return 'ok';
    await ensureLockSchema(env);
    const r = await env.DB.prepare('SELECT (SELECT 1 FROM user_lock WHERE user_id = ?) a, (SELECT 1 FROM session_locks WHERE sid = ?) b').bind(user.id, user.sid).first();
    if (!r.a) return env.LOCK_OPTIONAL === '1' ? 'ok' : 'setup';
    return r.b ? 'locked' : 'ok';
}
// ---- Optional passkey (WebAuthn) unlock for employees. It only ever unlocks the employee's OWN existing personal lock on a browser that already passed the device binding.
// The pattern / PIN / password stays and is the fallback. The site never receives a face or fingerprint: the phone's own verification gesture unlocks a private key that signs a server challenge.
// Verified here: single-use server challenge, exact origin, RP ID hash, user-presence + user-verification flags, credential owned by this user, ES256 signature, signature counter.
// Attestation statements are accepted as "none" and not verified (we do not need to know the authenticator make).
const b64u = (buf) => { let s = ''; for (const c of new Uint8Array(buf)) s += String.fromCharCode(c); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (s) => { const t = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(t + '='.repeat((4 - t.length % 4) % 4)); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
function cborDec(u, o = 0) {
    const ib = u[o++], mt = ib >> 5; let ai = ib & 31, n;
    if (ai < 24) n = ai; else if (ai === 24) n = u[o++]; else if (ai === 25) { n = (u[o] << 8) | u[o + 1]; o += 2; } else if (ai === 26) { n = ((u[o] * 2 ** 24) + (u[o + 1] << 16) + (u[o + 2] << 8) + u[o + 3]); o += 4; } else throw new Error('cbor');
    if (mt === 0) return [n, o]; if (mt === 1) return [-1 - n, o];
    if (mt === 2) return [u.slice(o, o + n), o + n];
    if (mt === 3) return [new TextDecoder().decode(u.slice(o, o + n)), o + n];
    if (mt === 4) { const a = []; for (let i = 0; i < n; i++) { const [v, p] = cborDec(u, o); a.push(v); o = p; } return [a, o]; }
    if (mt === 5) { const m = new Map(); for (let i = 0; i < n; i++) { const [k, p] = cborDec(u, o); const [v, q] = cborDec(u, p); m.set(k, v); o = q; } return [m, o]; }
    throw new Error('cbor');
}
const pkSha = async (d) => new Uint8Array(await crypto.subtle.digest('SHA-256', d));
const eqBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
function derToRaw(sig) {
    let o = 2; if (sig[0] !== 0x30) throw new Error('sig'); if (sig[1] & 0x80) o += (sig[1] & 0x7f);
    const rd = () => { if (sig[o++] !== 2) throw new Error('sig'); let l = sig[o++], v = sig.slice(o, o + l); o += l; while (v.length > 32 && v[0] === 0) v = v.slice(1); if (v.length > 32) throw new Error('sig'); const r = new Uint8Array(32); r.set(v, 32 - v.length); return r; };
    const r = rd(), s = rd(); const out = new Uint8Array(64); out.set(r, 0); out.set(s, 32); return out;
}
let pkReady = false;
async function ensurePasskeySchema(env) {
    if (pkReady) return;
    await env.DB.batch([
        env.DB.prepare('CREATE TABLE IF NOT EXISTS passkey (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, jwk TEXT NOT NULL, counter INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_used INTEGER)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS face_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, created_at INTEGER NOT NULL, exp INTEGER NOT NULL, last_used INTEGER)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS passkey_chal (user_id TEXT NOT NULL, kind TEXT NOT NULL, challenge TEXT NOT NULL, exp INTEGER NOT NULL, PRIMARY KEY (user_id, kind))'),
    ]);
    pkReady = true;
}
async function pkChallenge(env, userId, kind) {
    const ch = b64u(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare('INSERT OR REPLACE INTO passkey_chal (user_id, kind, challenge, exp) VALUES (?,?,?,?)').bind(userId, kind, ch, now() + 120000).run();
    return ch;
}
// Single use: the stored challenge is deleted the moment it is read, whether or not the answer is valid (so a captured answer can never be replayed).
async function pkTake(env, userId, kind) {
    const r = await env.DB.prepare('SELECT challenge, exp FROM passkey_chal WHERE user_id = ? AND kind = ?').bind(userId, kind).first();
    await env.DB.prepare('DELETE FROM passkey_chal WHERE user_id = ? AND kind = ?').bind(userId, kind).run();
    return r && r.exp > now() ? r.challenge : null;
}
function pkClient(b, type, challenge, origin) {
    let cd; try { cd = JSON.parse(new TextDecoder().decode(unb64u(b.clientDataJSON))); } catch { return null; }
    if (cd.type !== type || cd.challenge !== challenge || cd.origin !== origin || cd.crossOrigin === true) return null;
    return cd;
}
async function handlePasskey(req, env, user, act, b, locked) {
    await ensurePasskeySchema(env);
    const u = new URL(req.url), rpId = u.hostname, origin = u.origin, bad = (m, s = 400) => json({ ok: false, error: m }, s);
    const cnt = (await env.DB.prepare('SELECT COUNT(*) c FROM passkey WHERE user_id = ?').bind(user.id).first('c')) || 0;
    if (act === 'passkey-register-options') {
        if (locked) return bad('افتح القفل الأول.', 423);
        if (!(await env.DB.prepare('SELECT 1 x FROM user_lock WHERE user_id = ?').bind(user.id).first())) return bad('اعمل قفل شخصي الأول.', 409);
        if (cnt >= 3) return bad('وصلت لأقصى عدد (3). امسح واحد الأول.', 409);
        const existing = (await env.DB.prepare('SELECT id FROM passkey WHERE user_id = ?').bind(user.id).all()).results.map(r => ({ type: 'public-key', id: r.id }));
        return json({ ok: true, publicKey: { challenge: await pkChallenge(env, user.id, 'reg'), rp: { id: rpId, name: 'Sho' }, user: { id: b64u(new TextEncoder().encode(user.id)), name: user.display_name || 'موظف', displayName: user.display_name || 'موظف' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], authenticatorSelection: { userVerification: 'required', residentKey: 'discouraged' }, attestation: 'none', timeout: 60000, excludeCredentials: existing } });
    }
    if (act === 'passkey-register') {
        if (locked) return bad('افتح القفل الأول.', 423);
        const ch = await pkTake(env, user.id, 'reg'); if (!ch) return bad('انتهت المحاولة. جرّب تاني.');
        if (!pkClient(b, 'webauthn.create', ch, origin)) return bad('التحقق فشل (المصدر أو التحدي غلط).');
        try {
            const att = cborDec(unb64u(b.attestationObject))[0], ad = att.get('authData');
            if (!(ad instanceof Uint8Array) || ad.length < 55) return bad('بيانات ناقصة.');
            if (!eqBytes(ad.slice(0, 32), await pkSha(new TextEncoder().encode(rpId)))) return bad('النطاق غلط.');
            const fl = ad[32]; if (!(fl & 1) || !(fl & 4) || !(fl & 64)) return bad('لازم تأكيد الجهاز (بصمة أو رمز الجهاز).');
            const idLen = (ad[53] << 8) | ad[54], credId = ad.slice(55, 55 + idLen);
            if (b64u(credId) !== b.id || idLen < 16 || idLen > 1023) return bad('رقم الاعتماد مش متطابق.');
            const key = cborDec(ad, 55 + idLen)[0];
            let jwk;
            if (key.get(1) === 2 && key.get(3) === -7 && key.get(-1) === 1) {
                jwk = { kty: 'EC', crv: 'P-256', x: b64u(key.get(-2)), y: b64u(key.get(-3)) };
                await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
            } else if (key.get(1) === 3 && key.get(3) === -257 && key.get(-1) instanceof Uint8Array && key.get(-2) instanceof Uint8Array && key.get(-1).length >= 256) {
                // RS256 is what older Windows Hello (TPM) keys use; same checks, RSASSA-PKCS1-v1_5 + SHA-256 (WebAuthn COSE -257).
                jwk = { kty: 'RSA', alg: 'RS256', n: b64u(key.get(-1)), e: b64u(key.get(-2)) };
                await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
            } else return bad('نوع المفتاح مش مدعوم.');
            if (await env.DB.prepare('SELECT 1 x FROM passkey WHERE id = ?').bind(b.id).first()) return bad('الاعتماد ده متسجل قبل كده.', 409);
            await env.DB.prepare('INSERT INTO passkey (id, user_id, jwk, counter, created_at) VALUES (?,?,?,?,?)').bind(b.id, user.id, JSON.stringify(jwk), ((ad[33] << 24) >>> 0) + (ad[34] << 16) + (ad[35] << 8) + ad[36], now()).run();
            await env.DB.prepare('INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)').bind(newId(), 'passkey_added', (user.display_name || 'موظف') + ' فعّل فتح القفل بتأكيد الجهاز', now()).run();
            return json({ ok: true });
        } catch (e) { return bad('بيانات التسجيل غير صالحة.'); }
    }
    if (act === 'passkey-remove') {
        if (locked) return bad('افتح القفل الأول.', 423);
        await env.DB.prepare('DELETE FROM passkey WHERE user_id = ?').bind(user.id).run();
        return json({ ok: true });
    }
    if (act === 'passkey-options') {
        const ids = (await env.DB.prepare('SELECT id FROM passkey WHERE user_id = ?').bind(user.id).all()).results;
        if (!ids.length) return bad('مفيش تأكيد جهاز متفعّل.', 409);
        return json({ ok: true, publicKey: { challenge: await pkChallenge(env, user.id, 'auth'), rpId, allowCredentials: ids.map(r => ({ type: 'public-key', id: r.id })), userVerification: 'required', timeout: 60000 } });
    }
    if (act === 'passkey-login') {
        const ch = await pkTake(env, user.id, 'auth'); if (!ch) return bad('انتهت المحاولة. جرّب تاني.');
        if (!pkClient(b, 'webauthn.get', ch, origin)) return bad('التحقق فشل.', 401);
        const row = await env.DB.prepare('SELECT * FROM passkey WHERE id = ? AND user_id = ?').bind(String(b.id || ''), user.id).first();   // credential must belong to this very account
        if (!row) return bad('الاعتماد مش بتاعك.', 401);
        try {
            const ad = unb64u(b.authenticatorData), sig = unb64u(b.signature);
            if (ad.length < 37 || !eqBytes(ad.slice(0, 32), await pkSha(new TextEncoder().encode(rpId)))) return bad('النطاق غلط.', 401);
            if (!(ad[32] & 1) || !(ad[32] & 4)) return bad('لازم تأكيد الجهاز.', 401);
            const cdh = await pkSha(unb64u(b.clientDataJSON)), msg = new Uint8Array(ad.length + 32); msg.set(ad, 0); msg.set(cdh, ad.length);
            const jk = JSON.parse(row.jwk);
            if (jk.kty === 'RSA') {
                const key = await crypto.subtle.importKey('jwk', jk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
                if (!(await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, sig, msg))) return bad('التوقيع غلط.', 401);
            } else {
                const key = await crypto.subtle.importKey('jwk', jk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
                if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(sig), msg))) return bad('التوقيع غلط.', 401);
            }
            const c = ((ad[33] << 24) >>> 0) + (ad[34] << 16) + (ad[35] << 8) + ad[36];
            if ((c !== 0 || row.counter !== 0) && c <= row.counter) return bad('عدّاد غير صالح (احتمال نسخة).', 401);   // replay / cloned authenticator
            await env.DB.prepare('UPDATE passkey SET counter = ?, last_used = ? WHERE id = ?').bind(c, now(), row.id).run();
        } catch (e) { return bad('بيانات غير صالحة.', 401); }
        let fri = false; try { fri = await fridayAutoIn(env, user, req, { kind: 'passkey' }); } catch (e) { fri = null; }
        if (fri === null) return json({ ok: false, error: 'مقدرناش نسجل الحضور، فالحساب فضل مقفول. جرّب تاني.' }, 500);
        await env.DB.prepare('DELETE FROM session_locks WHERE sid = ?').bind(user.sid).run();
        return json({ ok: true, ...(fri ? { fridayCheckIn: true, autoCheckIn: true } : {}) });
    }
    return null;
}
// Owner instruction (voice 02:22:09, 2026-11-30, main-confirmed): on a FRIDAY, when a Friday-off employee (cashier-role, or Friday set on his row by the owner) correctly draws his
// personal PATTERN, one attendance 'in' is recorded automatically with the real time. Only after lockCheck passed (a wrong pattern, a PIN, a password or a passkey never records),
// once per Cairo day, only if no 'in' exists today and no shift is left open, only on Fridays, only for an employee card linked to this login. No other day is automatic.
async function fridayAutoIn(env, user, req, lockRow) {
    // Owner instruction (voice 03:01 2026-11-30): attendance = the first correct personal PATTERN unlock of each Cairo day, recorded with the real time. Only after lockCheck passed (a wrong pattern, PIN, password or passkey never records),
    // once per Cairo day, only for an active employee card linked to this login. No checkout is created. Absence is settled only after the Cairo day ends (settleAbsences).
    if (!lockRow) return false;   // every successful unlock method (pattern, PIN, password, fingerprint, face) counts; failed attempts never reach here
    const t = (env.TEST_CLOCK === '1' && req && req.headers.get('x-test-now')) ? Number(req.headers.get('x-test-now')) : Date.now();
    const { day } = cairoParts(t);
    await ensureEmpSchema(env);
    const emp = await env.DB.prepare('SELECT id FROM employees WHERE user_id = ? AND active = 1').bind(user.id).first();
    if (!emp) return false;
    const rows = (await env.DB.prepare('SELECT action, ts FROM attendance WHERE employee_id = ? AND ts > ? ORDER BY ts').bind(emp.id, t - 36 * 3600000).all()).results;
    if (rows.some(r => r.action === 'in' && cairoParts(r.ts).day === day)) return false;
    await env.DB.prepare('INSERT INTO attendance (id, employee_id, action, ts, by_user, note) VALUES (?,?,?,?,?,?)').bind(newId(), emp.id, 'in', t, user.id, 'تلقائي: فتح القفل').run();
    return true;
}

// ---------- two-device games (domino, snakes and ladders): invite, accept, move. Isolated: own table, no accounting data. State and the dice live on the server, each player gets only his own hand. ----------
let gamesReady = false;
async function ensureGames(env) { if (gamesReady) return; await env.DB.prepare('CREATE TABLE IF NOT EXISTS game_rooms (id TEXT PRIMARY KEY, game TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, status TEXT NOT NULL, state TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)').run(); gamesReady = true; }
const GAME_INVITE_MS = 5 * 60000;
function gameInit(game) {
    if (game === 'dominoes') return { g: globalThis.Dominoes.logic.newRound(null, null), score: [0, 0], scored: false, matchOver: false };
    return { pos: [0, 0], turn: 0, die: 0, over: -1, last: null };
}
function gameSettle(st) {
    const D = globalThis.Dominoes.logic, g = st.g;
    while (!g.over && D.stuck(g) && !g.pile.length) D.pass(g);
    if (g.over && !st.scored) { st.scored = true; if (g.winner >= 0) st.score[g.winner] += g.gain; st.matchOver = st.score[0] >= 100 || st.score[1] >= 100; }
}
function gameView(room, me, names) {
    const seat = room.a === me ? 0 : 1, o = 1 - seat, base = { id: room.id, game: room.game, status: room.status, seat, names: [names[seat], names[o]], me: names[seat], opp: names[o] };
    if (room.status !== 'playing' || !room.state) return base;
    const st = JSON.parse(room.state);
    if (room.game === 'dominoes') {
        const g = st.g, rel = (s) => s < 0 ? -1 : (s === seat ? 0 : 1);
        gameSettle(st);
        return { ...base, score: [st.score[seat], st.score[o]], turn: g.turn === seat ? 0 : 1, over: g.over, winner: rel(g.winner), gain: g.gain, kind: g.kind, matchOver: st.matchOver, board: g.board, l: g.l, r: g.r, hand: g.hands[seat], oppN: g.hands[o].length, pile: g.pile.length };
    }
    return { ...base, pos: [st.pos[seat], st.pos[o]], turn: st.turn === seat ? 0 : 1, die: st.die, over: st.over < 0 ? -1 : (st.over === seat ? 0 : 1), last: st.last ? { who: st.last.who === seat ? 0 : 1, die: st.last.die, from: st.last.from, to: st.last.to, kind: st.last.kind } : null };
}

// Shosho review list: every question it could not answer is logged here for the owner. The owner types an approved answer
// ("teach"), which is then used for that question. Only text is stored; no shop data leaves the app.
let shoReady = false;
async function ensureSho(env) { if (shoReady) return; await env.DB.prepare('CREATE TABLE IF NOT EXISTS shosho_unknown (id TEXT PRIMARY KEY, norm TEXT NOT NULL UNIQUE, q TEXT NOT NULL, scope TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 1, first_by TEXT, ts INTEGER NOT NULL, status TEXT NOT NULL DEFAULT \'new\')').run(); await env.DB.prepare('CREATE TABLE IF NOT EXISTS shosho_taught (norm TEXT PRIMARY KEY, q TEXT NOT NULL, answer TEXT NOT NULL, ts INTEGER NOT NULL)').run(); for (const c of ['answer TEXT', 'src TEXT']) { try { await env.DB.prepare('ALTER TABLE shosho_unknown ADD COLUMN ' + c).run(); } catch (e) { } } try { await env.DB.prepare('CREATE TABLE IF NOT EXISTS shosho_ai_day (day TEXT NOT NULL, who TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, who))').run(); } catch (e) { } shoReady = true; }
// Out-of-domain fallback: look the question up on the free web (Arabic Wikipedia first, then DuckDuckGo instant
// answers, both keyless) and let the free Workers AI tier phrase a short answer from that text only. In-domain
// questions never reach this. The answer + source are stored on the silent unknown log so the owner can review.

// Shosho answer cleanup. The model sometimes slips Latin or Cyrillic letters into an Arabic word ("TOMاس", "панادول").
// Any word that mixes Arabic with Latin/Cyrillic, or is written in Cyrillic, is written back in Arabic letters.
// A word in Latin letters alone (USB, iPhone) is left exactly as it is.
const SHO_MAP = { a:'ا', b:'ب', c:'ك', d:'د', e:'ي', f:'ف', g:'ج', h:'ه', i:'ي', j:'ج', k:'ك', l:'ل', m:'م', n:'ن', o:'و', p:'ب', q:'ق', r:'ر', s:'س', t:'ت', u:'و', v:'ف', w:'و', x:'كس', y:'ي', z:'ز',
    'á':'ا', 'à':'ا', 'â':'ا', 'ä':'ا', 'é':'ي', 'è':'ي', 'ê':'ي', 'í':'ي', 'ó':'و', 'ô':'و', 'ö':'و', 'ú':'و', 'ü':'و', 'ç':'س', 'ñ':'ن', 'ğ':'ج', 'ş':'ش', 'ı':'ي',
    'а':'ا', 'б':'ب', 'в':'ف', 'г':'ج', 'д':'د', 'е':'ي', 'ё':'يو', 'ж':'ج', 'з':'ز', 'и':'ي', 'й':'ي', 'к':'ك', 'л':'ل', 'м':'م', 'н':'ن', 'о':'و', 'п':'ب', 'р':'ر', 'с':'س', 'т':'ت', 'у':'و', 'ф':'ف', 'х':'خ', 'ц':'تس', 'ч':'تش', 'ш':'ش', 'щ':'ش', 'ъ':'', 'ы':'ي', 'ь':'', 'э':'ا', 'ю':'يو', 'я':'يا' };
function shoFix(s) {
    const t = String(s || '').replace(/[\u0370-\u03FF\u0590-\u05FF\u0900-\u0DFF\u0E00-\u0EFF\u1100-\u11FF\u2E80-\u9FFF\uA000-\uD7FF\uF900-\uFAFF\uFF00-\uFFEF]/g, '');
    if (!t) return '';
    return t.split(/(\s+)/).map((w) => {
        if (!w.trim()) return w;
        const ar = /[\u0600-\u06FF]/.test(w), cy = /[\u0400-\u04FF]/.test(w), la = /[A-Za-z\u00C0-\u024F]/.test(w);
        if (ar && !cy && !la) return w;
        if (!ar && !cy) return w;
        return w.replace(/[A-Za-z\u00C0-\u024F\u0400-\u04FF]/g, (ch) => { const k = SHO_MAP[ch] || SHO_MAP[ch.toLowerCase()]; return k === undefined ? '' : k; });
    }).join('');
}
const SHO_DEV = /(موبايل|تليفون|هاتف|جهاز|فون|لابتوب|شاحن|ايفون|آيفون|سامسونج)/;
const SHO_SYM = /(سخن|سخونة|سخونه|بيفصل|مش بيفتح|مش بيشتغل|مش شغال|بيهنج|بتهنج|هنج|بيشحن|عطل|بايظ|بوظ|بيطفي)/;
const SHO_HEALTH = /(صداع|مغص|برد|سخونية|حساسية|حساسيه|دوا|دواء|علاج|وجع|ألم(?!ان)|كحة|كحه|اسهال|إسهال|رشح|زكام|مرض|قيء|ترجيع|حمى|حرارة جسم|مسكن)/;
const SHO_FAULT_MSG = 'ممكن يكون في أكتر من سبب. من امتى بيحصل؟ وبيحصل مع شاحن معين ولا في كل الأوقات؟ والأحسن تجيب الجهاز المحل نفحصه.';
const SHO_HEALTH_MSG = 'ممكن يكون في أكتر من سبب. من امتى بدأت الحالة؟ وفي أعراض تانية معاها؟ الأفضل تسأل صيدلي أو دكتور، ولو الحالة مستمرة روح عيادة.';
function shoSafe(q) { q = String(q || ''); if (SHO_HEALTH.test(q) && !SHO_DEV.test(q)) return SHO_HEALTH_MSG; if (SHO_DEV.test(q) && SHO_SYM.test(q)) return SHO_FAULT_MSG; if (/(هنج|بيهنج|بتهنج)/.test(q)) return SHO_FAULT_MSG; if (/(بيسخن|سخن)/.test(q) && /(بيشحن|شاحن)/.test(q)) return SHO_FAULT_MSG; return null; }
async function shoshoWeb(env, q) {
    { const sf = shoSafe(q); if (sf) return { answer: sf, src: '' }; }
    if (!env.AI) {
        // Packaged copy: no model here. Ask the shop owner's licence server (the host process adds this copy's licence and device and forwards it).
        if (!env.SHO_RELAY) return { answer: null, src: '' };
        try {
            const r = await env.SHO_RELAY.fetch('http://relay/ai', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q }) });
            const j = await r.json().catch(() => null);
            if (!j) return { answer: null, src: '', offline: true };
            if (j.offline) return { answer: null, src: '', offline: true };
            if (j.limited) return { answer: null, src: '', limited: true };
            return { answer: j.ok && j.answer ? String(j.answer).slice(0, 600) : null, src: '' };
        } catch (e) { return { answer: null, src: '', offline: true }; }
    }
    let text = '', src = '';
    try {
        const u = 'https://ar.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=' + encodeURIComponent(q) + '&gsrlimit=2&prop=extracts&exintro&explaintext&exchars=800&format=json&utf8=1&origin=*';
        const r = await fetch(u, { headers: { 'user-agent': 'ShoShopApp/1.0 (contact: shop-owner)' } });
        const j = await r.json().catch(() => null);
        const pages = j && j.query && j.query.pages ? Object.values(j.query.pages) : [];
        if (pages.length) { const p = pages.sort((a, b) => (a.index || 0) - (b.index || 0))[0]; text = String(p.extract || '').trim().slice(0, 800); src = String(p.title || ''); }
    } catch (e) { }
    if (!text) {
        try {
            const r = await fetch('https://api.duckduckgo.com/?q=' + encodeURIComponent(q) + '&format=json&no_html=1&skip_disambig=1&kl=eg-ar', { headers: { 'user-agent': 'ShoShopApp/1.0' } });
            const j = await r.json().catch(() => null);
            if (j) { text = String(j.AbstractText || '').trim().slice(0, 800); src = String(j.Heading || ''); if (!text && Array.isArray(j.RelatedTopics)) { const t0 = j.RelatedTopics.find(x => x && x.Text); if (t0) { text = String(t0.Text).slice(0, 800); src = String(t0.Text).split(' ').slice(0, 4).join(' '); } } }
        } catch (e) { }
    }
    if (!env.AI) return { answer: null, src: src };
    try {
        // Free Workers AI (Llama 3.3 70B). Answers a general question directly; the Wikipedia/DuckDuckGo text, when found, is only a reference.
        const sys = 'انت Shosho، مساعدة محل موبايلات. جاوب بالعامية المصرية في جملة أو اتنين بس. ' + 'خاطب اللي بيسألك بصيغة المذكر (انت، تقدر، تعمل، خد) وممنوع صيغة المؤنث (انتي، تقدري، تعملي، خدي). ' + 'اكتب الكلام كله بحروف عربية بس، وممنوع أي حرف لاتيني أو روسي جوه كلمة عربية، واكتب أسماء الأجهزة والأدوية بالحروف العربية زي ما بتتكتب في مصر. ' + 'السؤال عام (مش عن المحل). لو في معلومات مرجعية تحت استخدمها، ولو مفيش جاوب من معرفتك لو متأكد. المعلومات المرجعية ممكن تكون مش مرتبطة بالسؤال، لو كده تجاهلها وجاوب من معرفتك للحقائق المشهورة (زي مين اخترع إيه وعواصم الدول). لو السؤال عن عطل أو سخونة أو مشكلة في موبايل أو جهاز: الرد المسموح بس واحد من اتنين، يا سؤال تشخيص قصير واحد (زي: من امتى بيحصل؟ بيحصل مع شاحن معين؟)، يا تقول «الأحسن تجيب الجهاز المحل نفحصه». ممنوع أي خطوة تانية: مفيش فك ولا تفكيك بطارية ولا مية ولا ضبط مصنع ولا فتح الجهاز ولا تغيير شاحن ولا نصايح عامة. ماتقولش حاجة خطرة على الصحة. لو مش متأكد قول "مش متأكد". متألفش أرقام ولا أسماء. متتكلمش عن بيانات المحل أو فلوس أو موظفين.';
        const askAI = async (ref) => {
            const r = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
                messages: [
                    { role: 'system', content: sys },
                    { role: 'user', content: 'السؤال: ' + q + (ref ? '\n\nمعلومات مرجعية:\n' + ref : '') }
                ], max_tokens: 220
            });
            return shoFix(String((r && r.response) || '')).slice(0, 600);
        };
        let a = await askAI(text);
        // A wrong reference article can make the model say "not sure" about a well-known fact: retry once without it.
        if (text && (!a || /مش متأكد/.test(a))) { a = await askAI(''); src = ''; }
        if (!a || /مش متأكد/.test(a)) return { answer: null, src: src };
        return { answer: a, src: src };
    } catch (e) { return { answer: null, src: src }; }
}
// Free-tier guard: Workers AI gives 10,000 neurons a day. One answer costs about 9 at most (220 output tokens), so the default global cap of 800 stays well under it, and each account gets 60. Counted before the model is called.
async function shoAiSlot(env, userId) {
    const day = cairoParts(Date.now()).day, G = Number(env.SHO_AI_DAILY || 600), U = Number(env.SHO_AI_USER || 60);
    await env.DB.prepare('DELETE FROM shosho_ai_day WHERE day < ?').bind(day).run().catch(() => { });
    const g = Number(await env.DB.prepare('SELECT n FROM shosho_ai_day WHERE day = ? AND who = ?').bind(day, '*').first('n')) || 0;
    const u = Number(await env.DB.prepare('SELECT n FROM shosho_ai_day WHERE day = ? AND who = ?').bind(day, userId).first('n')) || 0;
    if (g >= G || u >= U) return false;
    for (const who of ['*', userId]) await env.DB.prepare('INSERT INTO shosho_ai_day (day, who, n) VALUES (?,?,1) ON CONFLICT(day, who) DO UPDATE SET n = n + 1').bind(day, who).run();
    return true;
}
async function handleShosho(req, env, user, path) {
    await ensureSho(env); const act = path.slice('/api/shosho/'.length), owner = user.role === 'owner';
    const b = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
    const nrm = (x) => String(x || '').replace(/[\u064B-\u065F\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 200);
    if (act === 'unknown' && req.method === 'POST') {
        const q = String(b.q || '').trim().slice(0, 200), norm = nrm(q); if (norm.length < 2) return json({ ok: false, error: 'سؤال فاضي.' }, 400);
        const scope = b.scope === 'out' ? 'out' : 'in';
        const ex = await env.DB.prepare('SELECT id FROM shosho_unknown WHERE norm = ?').bind(norm).first();
        if (ex) { await env.DB.prepare('UPDATE shosho_unknown SET n = n + 1 WHERE norm = ?').bind(norm).run(); return json({ ok: true }); }
        const c = await env.DB.prepare('SELECT COUNT(*) c FROM shosho_unknown').first('c'); if (c >= 500) return json({ ok: true, full: true });
        await env.DB.prepare('INSERT INTO shosho_unknown (id, norm, q, scope, first_by, ts) VALUES (?,?,?,?,?,?)').bind(uid(), norm, q, scope, user.id, now()).run(); return json({ ok: true });
    }
    if (act === 'web' && req.method === 'POST') {
        const q = String(b.q || '').trim().slice(0, 200), norm = nrm(q); if (norm.length < 2) return json({ ok: false, error: 'سؤال فاضي.' }, 400);
        const scope = b.scope === 'in' ? 'in' : 'out';
        const ex = await env.DB.prepare('SELECT id FROM shosho_unknown WHERE norm = ?').bind(norm).first();
        if (ex) await env.DB.prepare('UPDATE shosho_unknown SET n = n + 1 WHERE norm = ?').bind(norm).run();
        else { const c = await env.DB.prepare('SELECT COUNT(*) c FROM shosho_unknown').first('c'); if (c < 500) await env.DB.prepare('INSERT INTO shosho_unknown (id, norm, q, scope, first_by, ts) VALUES (?,?,?,?,?,?)').bind(uid(), norm, q, scope, user.id, now()).run(); }
        // Shop/people/money questions are never sent to the web or the model: only the app's own data may answer them.
        if (scope === 'in' || /(موظف|عامل|عمال|غايب|غياب|غائب|حضور|حاضر|مرتب|راتب|فلوس|خزن|دين|ديون|مورد|مخزن|مخزون|عميل|زبون|بيع|بعت|مبيع|ربح|مصروف|فاتور|اسمي|شغالين|الشغل|الدرج|درج)/.test(norm)) return json({ ok: true, answer: null, src: '', refused: true });
        if (!(await shoAiSlot(env, user.id))) return json({ ok: true, answer: null, src: '', limited: true });
        const w = await shoshoWeb(env, q);
        if (w.answer) await env.DB.prepare('UPDATE shosho_unknown SET answer = ?, src = ? WHERE norm = ?').bind(w.answer, w.src || '', norm).run().catch(() => { });
        return json({ ok: true, answer: w.answer, src: w.src || '', ...(w.limited ? { limited: true } : {}), ...(w.offline ? { offline: true } : {}) });
    }
    if (act === 'taught' && req.method === 'GET') { const r = await env.DB.prepare('SELECT norm, q, answer FROM shosho_taught').all(); return json({ ok: true, taught: r.results }); }
    if (!owner) return json({ ok: false, error: 'للمالك بس.' }, 403);
    if (act === 'review' && req.method === 'GET') { const u = await env.DB.prepare('SELECT id, q, scope, n, ts FROM shosho_unknown WHERE status = \'new\' ORDER BY n DESC, ts DESC LIMIT 100').all(); const t = await env.DB.prepare('SELECT norm, q, answer FROM shosho_taught ORDER BY ts DESC LIMIT 100').all(); return json({ ok: true, unknown: u.results, taught: t.results }); }
    if (act === 'teach' && req.method === 'POST') {
        const row = await env.DB.prepare('SELECT norm, q FROM shosho_unknown WHERE id = ?').bind(String(b.id || '')).first(); if (!row) return json({ ok: false, error: 'السؤال مش موجود.' }, 404);
        const ans = String(b.answer || '').trim().slice(0, 600); if (!ans) return json({ ok: false, error: 'اكتب الإجابة.' }, 400);
        await env.DB.batch([env.DB.prepare('INSERT INTO shosho_taught (norm, q, answer, ts) VALUES (?,?,?,?) ON CONFLICT(norm) DO UPDATE SET answer = excluded.answer, ts = excluded.ts').bind(row.norm, row.q, ans, now()), env.DB.prepare('UPDATE shosho_unknown SET status = \'taught\' WHERE id = ?').bind(String(b.id))]); return json({ ok: true });
    }
    if (act === 'dismiss' && req.method === 'POST') { await env.DB.prepare('UPDATE shosho_unknown SET status = \'dismissed\' WHERE id = ?').bind(String(b.id || '')).run(); return json({ ok: true }); }
    if (act === 'forget' && req.method === 'POST') { await env.DB.prepare('DELETE FROM shosho_taught WHERE norm = ?').bind(String(b.norm || '')).run(); return json({ ok: true }); }
    return json({ ok: false, error: 'غير معروف.' }, 404);
}
async function handleGames(req, env, user, path) {
    await ensureGames(env);
    const act = path.slice('/api/games/'.length), t = now();
    const nameOf = async (id) => (await env.DB.prepare('SELECT display_name FROM users WHERE id = ?').bind(id).first('display_name')) || '';
    const roomOf = async (id) => id ? await env.DB.prepare('SELECT * FROM game_rooms WHERE id = ?').bind(String(id)).first() : null;
    const mineIn = (r) => r && (r.a === user.id || r.b === user.id);
    const save = (r, st, status) => env.DB.prepare('UPDATE game_rooms SET state = ?, status = ?, updated_at = ? WHERE id = ?').bind(st === undefined ? r.state : JSON.stringify(st), status || r.status, t, r.id).run();
    const viewOf = async (r) => gameView(r, user.id, r.a === user.id ? [await nameOf(r.a), await nameOf(r.b)] : [await nameOf(r.a), await nameOf(r.b)]);
    if (act === 'people' && req.method === 'GET') {
        const rows = await env.DB.prepare('SELECT id, display_name, role FROM users WHERE id != ? ORDER BY display_name').bind(user.id).all();
        return json({ ok: true, people: rows.results.map(u => ({ id: u.id, name: u.display_name, role: u.role })) });
    }
    if (act === 'poll' && req.method === 'GET') {
        const q = new URL(req.url).searchParams.get('id'); let room = null, invite = null;
        if (q) { const r = await roomOf(q); if (mineIn(r)) { room = await viewOf(r); if (r.status === 'invited' && t - r.created_at > GAME_INVITE_MS) { room.status = 'expired'; } } }
        else { const r = await env.DB.prepare("SELECT * FROM game_rooms WHERE b = ? AND status = 'invited' AND created_at > ? ORDER BY created_at DESC LIMIT 1").bind(user.id, t - GAME_INVITE_MS).first(); if (r) invite = { id: r.id, game: r.game, from: await nameOf(r.a) }; }
        return json({ ok: true, room, invite });
    }
    if (req.method !== 'POST') return json({ ok: false, error: 'مش موجود.' }, 404);
    const b = await req.json().catch(() => ({}));
    if (act === 'invite') {
        if (!['dominoes', 'snakes'].includes(b.game)) return json({ ok: false, error: 'لعبة مش معروفة.' }, 400);
        const to = String(b.to || ''); if (!to || to === user.id || !(await env.DB.prepare('SELECT 1 x FROM users WHERE id = ?').bind(to).first())) return json({ ok: false, error: 'اللاعب مش موجود.' }, 404);
        const busy = await env.DB.prepare("SELECT 1 x FROM game_rooms WHERE status = 'playing' AND updated_at > ? AND (a IN (?,?) OR b IN (?,?)) LIMIT 1").bind(t - 2 * 3600000, user.id, to, user.id, to).first();
        if (busy) return json({ ok: false, error: 'واحد منكم في لعبة شغالة دلوقتي.' }, 409);
        await env.DB.prepare("UPDATE game_rooms SET status = 'left' WHERE a = ? AND status = 'invited'").bind(user.id).run();
        const id = newId(); await env.DB.prepare('INSERT INTO game_rooms (id, game, a, b, status, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').bind(id, b.game, user.id, to, 'invited', null, t, t).run();
        return json({ ok: true, id });
    }
    const r = await roomOf(b.id); if (!mineIn(r)) return json({ ok: false, error: 'الغرفة مش موجودة.' }, 404);
    if (act === 'accept') {
        if (r.b !== user.id || r.status !== 'invited' || t - r.created_at > GAME_INVITE_MS) return json({ ok: false, error: 'الدعوة خلصت.' }, 409);
        await save(r, gameInit(r.game), 'playing'); return json({ ok: true, id: r.id });
    }
    if (act === 'decline' || act === 'leave') { if (r.status === 'invited' || r.status === 'playing') await save(r, undefined, act === 'decline' ? 'declined' : 'left'); return json({ ok: true }); }
    if (act === 'move') {
        if (r.status !== 'playing') return json({ ok: false, error: 'اللعبة مش شغالة.' }, 409);
        const seat = r.a === user.id ? 0 : 1, st = JSON.parse(r.state);
        if (r.game === 'dominoes') {
            const D = globalThis.Dominoes.logic, g = st.g; gameSettle(st); const a = String(b.action || '');
            if (a === 'play') { const i = Number(b.i), side = String(b.side || ''); if (g.over || g.turn !== seat || !D.legalMoves(g, seat).some(m => m.i === i && m.side === side)) return json({ ok: false, error: 'حركة مش مسموحة.' }, 409); D.play(g, { i, side }); }
            else if (a === 'draw') { if (g.over || g.turn !== seat || !D.stuck(g) || !g.pile.length) return json({ ok: false, error: 'مينفعش تسحب.' }, 409); D.draw(g); }
            else if (a === 'next') { if (!g.over) return json({ ok: false, error: 'الجولة لسه شغالة.' }, 409); if (st.matchOver) { st.score = [0, 0]; st.matchOver = false; } st.g = D.newRound(null, null); st.scored = false; }
            else return json({ ok: false, error: 'حركة مش معروفة.' }, 400);
            gameSettle(st);
        } else {
            const S = globalThis.Snakes.logic; if (String(b.action) !== 'roll') return json({ ok: false, error: 'حركة مش معروفة.' }, 400);
            if (st.over >= 0) { if (b.again === true) { Object.assign(st, { pos: [0, 0], turn: 0, die: 0, over: -1, last: null }); await save(r, st); return json({ ok: true }); } return json({ ok: false, error: 'اللعبة خلصت.' }, 409); }
            if (st.turn !== seat) return json({ ok: false, error: 'مش دورك.' }, 409);
            const die = 1 + Math.floor(Math.random() * 6), m = S.move(st.pos[seat], die); st.pos[seat] = m.pos; st.die = die; st.last = { who: seat, die, from: m.from, to: m.pos, kind: m.kind };
            if (m.pos === 100) st.over = seat; else st.turn = 1 - seat;
        }
        await save(r, st); return json({ ok: true });
    }
    return json({ ok: false, error: 'مش موجود.' }, 404);
}
async function handleLock(req, env, user, path) {
    await ensureLockSchema(env); await ensurePasskeySchema(env);
    const act = path.slice('/api/lock/'.length);
    // No arbitrary reset: the owner can only approve a request that the employee made himself, and only while it is pending (24 hours).
    if (act === 'reset' || act === 'forgot') return json({ ok: false, error: 'مفيش مسح مباشر للقفل. الموظف هو اللي بيطلب والمالك بيوافق.' }, 410);
    if (act === 'decide') {
        const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
        const b = await req.json().catch(() => ({}));
        const rq = await env.DB.prepare('SELECT * FROM lock_reset_requests WHERE id = ?').bind(String(b.requestId || '')).first();
        if (!rq) return json({ ok: false, error: 'الطلب مش موجود.' }, 404);
        const want = b.approve === true ? 'approved' : 'denied';
        if (rq.status === want) return json({ ok: true, status: rq.status, repeat: true });   // same decision again: no second effect
        if (rq.status !== 'pending') return json({ ok: false, error: 'الطلب ده اتقفل قبل كده (' + rq.status + ').' }, 409);
        if (now() - rq.created_at > 24 * 3600 * 1000) { await env.DB.prepare("UPDATE lock_reset_requests SET status = 'expired' WHERE id = ? AND status = 'pending'").bind(rq.id).run(); return json({ ok: false, error: 'الطلب انتهت مدته. الموظف يبعت طلب جديد.' }, 410); }
        const nm = (await env.DB.prepare('SELECT display_name FROM users WHERE id = ?').bind(rq.user_id).first('display_name')) || '';
        const mark = env.DB.prepare("UPDATE lock_reset_requests SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").bind(want, now(), user.id, rq.id);
        if (want === 'approved') await env.DB.batch([mark, env.DB.prepare('DELETE FROM user_lock WHERE user_id = ?').bind(rq.user_id), env.DB.prepare('DELETE FROM passkey WHERE user_id = ?').bind(rq.user_id), env.DB.prepare('DELETE FROM face_grant WHERE user_id = ?').bind(rq.user_id), env.DB.prepare('DELETE FROM session_locks WHERE sid IN (SELECT id FROM sessions WHERE user_id = ?)').bind(rq.user_id),
            env.DB.prepare('INSERT OR REPLACE INTO lock_notice (user_id, ts) VALUES (?,?)').bind(rq.user_id, now()), env.DB.prepare('INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)').bind(newId(), 'lock_reset_approved', 'المالك وافق على طلب ' + nm + ' ينشئ قفل شخصي جديد', now())]);
        else await env.DB.batch([mark, env.DB.prepare('INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)').bind(newId(), 'lock_reset_denied', 'المالك رفض طلب ' + nm + ' للقفل الشخصي', now())]);
        return json({ ok: true, status: want });
    }
    if (user.role === 'owner') return json({ ok: false, error: 'القفل الشخصي للموظفين.' }, 409);
    const row = await env.DB.prepare('SELECT kind, idle_min, blocked_until FROM user_lock WHERE user_id = ?').bind(user.id).first();
    const locked = !!(await env.DB.prepare('SELECT 1 x FROM session_locks WHERE sid = ?').bind(user.sid).first());
    if (act === 'status') return json({ ok: true, requestStatus: (await env.DB.prepare("SELECT status FROM lock_reset_requests WHERE user_id = ? AND created_at > ? AND status IN ('pending','approved','denied') ORDER BY created_at DESC LIMIT 1").bind(user.id, now() - 24 * 3600 * 1000).first('status')) || null, resetNotice: !row && !!(await env.DB.prepare('SELECT 1 x FROM lock_notice WHERE user_id = ?').bind(user.id).first()), configured: !!row, role: user.role, kind: row ? row.kind : null, hasPasskey: !!(await (async () => { await ensurePasskeySchema(env); return env.DB.prepare('SELECT 1 x FROM passkey WHERE user_id = ?').bind(user.id).first(); })()), locked, idleMin: row ? row.idle_min : 0, wait: row && row.blocked_until > now() ? Math.ceil((row.blocked_until - now()) / 1000) : 0 });
    const b = await req.json().catch(() => ({}));
    if (act.startsWith('passkey-')) { const pr = await handlePasskey(req, env, user, act, b, locked); if (pr) return pr; }
    if (act === 'face-grant') {
        // Per-device face grant. Only created from a browser that is UNLOCKED right now (so the personal lock was just passed). Random token, stored hashed, expires, revocable.
        if (!row) return json({ ok: false, error: 'اعمل قفل شخصي الأول.' }, 409);
        if (locked) return json({ ok: false, error: 'افتح القفل الأول.' }, 403);
        const tok = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
        const olds = (await env.DB.prepare('SELECT id FROM face_grant WHERE user_id = ? ORDER BY created_at DESC').bind(user.id).all()).results;
        const stmts = [env.DB.prepare('INSERT INTO face_grant (id, user_id, token_hash, created_at, exp) VALUES (?,?,?,?,?)').bind(newId(), user.id, await sha256(tok), now(), now() + 30 * 86400000), env.DB.prepare('INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)').bind(newId(), 'face_grant', 'تفعيل فتح بالوش على جهاز', now())];
        for (const o of olds.slice(4)) stmts.push(env.DB.prepare('DELETE FROM face_grant WHERE id = ?').bind(o.id));
        await env.DB.batch(stmts);
        return json({ ok: true, token: tok, days: 30 });
    }
    if (act === 'face-revoke') {
        await env.DB.prepare('DELETE FROM face_grant WHERE user_id = ?').bind(user.id).run();
        return json({ ok: true });
    }
    if (act === 'face-unlock') {
        // Called only after the browser passed the face match AND the head-movement check. The token is the only thing that opens it; the server checks it.
        if (!row) return json({ ok: false, error: 'مفيش قفل متسجل.' }, 409);
        const tok = String(b.token || ''); if (!/^[0-9a-f]{64}$/.test(tok)) return json({ ok: false, error: 'الوش مش متفعّل هنا. افتح بالقفل العادي.' }, 401);
        const g = await env.DB.prepare('SELECT id, exp FROM face_grant WHERE user_id = ? AND token_hash = ?').bind(user.id, await sha256(tok)).first();
        if (!g || g.exp < now()) { if (g) await env.DB.prepare('DELETE FROM face_grant WHERE id = ?').bind(g.id).run(); return json({ ok: false, error: 'تفعيل الوش خلص أو اتلغى. افتح بالقفل العادي.' }, 401); }
        let fri = false; try { fri = await fridayAutoIn(env, user, req, { kind: 'face' }); } catch (e) { fri = null; }
        if (fri === null) return json({ ok: false, error: 'مقدرناش نسجل الحضور، فالحساب فضل مقفول. جرّب تاني.' }, 500);
        await env.DB.batch([env.DB.prepare('UPDATE face_grant SET last_used = ? WHERE id = ?').bind(now(), g.id), env.DB.prepare('DELETE FROM session_locks WHERE sid = ?').bind(user.sid), env.DB.prepare('INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)').bind(newId(), 'face_unlock', 'فتح القفل بالوش', now())]);
        return json({ ok: true, ...(fri ? { fridayCheckIn: true, autoCheckIn: true } : {}) });
    }
    if (act === 'request-reset') {
        if (!row) return json({ ok: false, error: 'مفيش قفل متسجل. اعمل واحد.' }, 409);
        const day = now() - 24 * 3600 * 1000;
        const pend = await env.DB.prepare("SELECT id FROM lock_reset_requests WHERE user_id = ? AND status = 'pending' AND created_at > ?").bind(user.id, day).first();
        if (pend) return json({ ok: true, status: 'pending', repeat: true });   // idempotent: one open request per employee
        const used = (await env.DB.prepare('SELECT COUNT(*) c FROM lock_reset_requests WHERE user_id = ? AND created_at > ?').bind(user.id, day).first('c')) || 0;
        if (used >= 3) return json({ ok: false, error: 'طلبات كتير النهارده. كلم صاحب المحل.' }, 429);
        await env.DB.prepare("INSERT INTO lock_reset_requests (id, user_id, status, created_at) VALUES (?,?,'pending',?)").bind(newId(), user.id, now()).run();
        await env.DB.prepare('INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)').bind(newId(), 'lock_reset_requested', (user.display_name || 'موظف') + ' طلب إعادة إنشاء قفله الشخصي', now()).run();
        try { await notifyOwner(env, 'Sho — طلب قفل', (user.display_name || 'موظف') + ' نسي قفله الشخصي ويطلب موافقتك'); } catch (e) { }
        return json({ ok: true, status: 'pending' });
    }
    if (act === 'lock') {
        if (!row) return json({ ok: false, error: 'اعمل قفل شخصي الأول.' }, 409);
        await env.DB.prepare('INSERT OR REPLACE INTO session_locks (sid, ts) VALUES (?,?)').bind(user.sid, now()).run();
        return json({ ok: true });
    }
    if (act === 'unlock') {
        const c = await lockCheck(env, user.id, b.secret);
        if (c.err) return json({ ok: false, error: c.err, wait: c.wait || 0, left: c.left }, c.status);
        let fri = false; try { fri = await fridayAutoIn(env, user, req, row); } catch (e) { fri = null; }
        if (fri === null) return json({ ok: false, error: 'مقدرناش نسجل الحضور، فالحساب فضل مقفول. جرّب تاني.' }, 500);
        await env.DB.prepare('DELETE FROM session_locks WHERE sid = ?').bind(user.sid).run();
        return json({ ok: true, ...(fri ? { fridayCheckIn: true, autoCheckIn: true } : {}) });
    }
    if (act === 'set') {
        const kind = b.kind === 'pattern' ? 'pattern' : b.kind === 'pin' ? 'pin' : 'password';
        if (!okSecret(kind, b.secret)) return json({ ok: false, error: kind === 'pattern' ? 'الرسمة لازم تمر على 4 نقط على الأقل من غير تكرار.' : kind === 'pin' ? 'الرمز من 4 لـ 6 أرقام بس.' : 'كلمة القفل من 4 لـ 64 حرف.' }, 400);
        let idle = b.idleMin == null ? (row ? row.idle_min : (user.role === 'cashier' ? 10 : 30)) : Number(b.idleMin);   // Eslam 2 Dec 14:31: a new cashier's default auto-lock is 10 minutes (answer «١٠ دقايق»)   // v30.13: default idle auto-lock 30 min (was 0 = none) for non-cashier
        if (user.role === 'cashier' && b.idleMin == null && !(idle >= 1)) idle = 10;   // mandatory auto-lock: unset means the default, an explicit 0 is refused below
        if (user.role === 'cashier' && idle < 1) return json({ ok: false, error: 'القفل التلقائي إجباري ومينفعش يتقفل.' }, 400);
        if (!Number.isInteger(idle) || idle < 0 || idle > 240) return json({ ok: false, error: 'مدة الخمول من 0 لـ 240 دقيقة (0 = من غير قفل تلقائي).' }, 400);
        if (row) { const c = await lockCheck(env, user.id, b.current); if (c.err) return json({ ok: false, error: c.status === 401 ? 'القفل الحالي غلط.' : c.err, wait: c.wait || 0 }, c.status); }
        const salt = randomSalt();
        await env.DB.prepare('DELETE FROM face_grant WHERE user_id = ?').bind(user.id).run();   // changing the lock cancels every face grant
        await env.DB.prepare('DELETE FROM lock_notice WHERE user_id = ?').bind(user.id).run();
        await env.DB.prepare("UPDATE lock_reset_requests SET status = 'done' WHERE user_id = ? AND status = 'approved'").bind(user.id).run();
        await env.DB.prepare('INSERT INTO user_lock (user_id, kind, salt, hash, fails, blocked_until, idle_min, updated_at) VALUES (?,?,?,?,0,0,?,?) ON CONFLICT(user_id) DO UPDATE SET kind=excluded.kind, salt=excluded.salt, hash=excluded.hash, fails=0, blocked_until=0, idle_min=excluded.idle_min, updated_at=excluded.updated_at').bind(user.id, kind, salt, await lockHash(user.id, b.secret, salt), idle, now()).run();
        return json({ ok: true });
    }
    return json({ ok: false, error: 'طلب غير معروف.' }, 404);
}

// Prayer lock settings (Eslam, Dec 4): ON by default, switch + duration + when it starts + the shop's own coordinates,
// changeable from the owner's settings only. `forced` means this copy may not be switched off at all (his own shop).
const PRAYER_DEF = { on: true, minutes: 15, warnMin: 1, offsetMin: 0 };
function prayerNormalize(o, forcedEnv) {
    o = o || {};
    const i = (v, d, lo, hi) => (typeof v === 'number' && isFinite(v) && v >= lo && v <= hi) ? Math.round(v) : d;
    const cfg = Model.prayerCfgOf(o.cfg);
    return { on: o.on !== false, minutes: i(o.minutes, PRAYER_DEF.minutes, 1, 120), warnMin: i(o.warnMin, PRAYER_DEF.warnMin, 0, 30), offsetMin: i(o.offsetMin, PRAYER_DEF.offsetMin, -30, 120), forced: o.forced === true || forcedEnv === true, lat: cfg.lat, lon: cfg.lon, tz: cfg.tz };
}
// forcedEnv: this COPY has the lock locked on (Eslam's own shop). Sold copies leave it false, so their owner keeps the switch.
const prayerForcedEnv = (env) => !!(env && env.PRAYER_FORCED === '1');
function prayerCfgFromMap(s, env) { let o = {}; try { o = JSON.parse((s && s.prayer) || '{}'); } catch (e) { o = {}; } return prayerNormalize(o, prayerForcedEnv(env)); }
async function prayerSettingsOf(env) {
    const raw = await env.DB.prepare("SELECT value FROM settings WHERE key = 'prayer'").first('value').catch(() => null);
    let o = {}; try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
    return prayerNormalize(o, prayerForcedEnv(env));
}
// POST /api/prayer-cfg (owner): switch, duration, start offset and the shop's coordinates. Stored in settings 'prayer'.
async function handlePrayerCfg(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    const cur = await prayerSettingsOf(env);
    const b = await req.json().catch(() => ({}));
    if (b.on != null) { if (cur.forced && b.on === false) return json({ ok: false, error: 'قفل الصلاة مقفول على النسخة دي ومينفعش يتوقف.' }, 403); }
    const num = (v, d, lo, hi, msg) => { if (v == null || v === '') return d; const n = Math.round(+v); return (isFinite(n) && n >= lo && n <= hi) ? n : msg; };
    const minutes = num(b.minutes, cur.minutes, 1, 120, 'مدة القفل من 1 لـ 120 دقيقة.');
    if (typeof minutes === 'string') return json({ ok: false, error: minutes }, 400);
    const warnMin = num(b.warnMin, cur.warnMin, 0, 30, 'التحذير من 0 لـ 30 دقيقة.');
    if (typeof warnMin === 'string') return json({ ok: false, error: warnMin }, 400);
    const offsetMin = num(b.offsetMin, cur.offsetMin, -30, 120, 'بداية القفل من 30 دقيقة قبل الأذان لـ 120 بعده.');
    if (typeof offsetMin === 'string') return json({ ok: false, error: offsetMin }, 400);
    const lat = b.lat == null || b.lat === '' ? cur.lat : +b.lat, lon = b.lon == null || b.lon === '' ? cur.lon : +b.lon;
    if (!(isFinite(lat) && lat >= -90 && lat <= 90) || !(isFinite(lon) && lon >= -180 && lon <= 180)) return json({ ok: false, error: 'الإحداثيات غلط: خط العرض من -90 لـ 90، وخط الطول من -180 لـ 180.' }, 400);
    const tz = b.tz == null || b.tz === '' ? cur.tz : String(b.tz);
    try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch (e) { return json({ ok: false, error: 'المنطقة الزمنية مش معروفة.' }, 400); }
    const on = b.on == null ? cur.on : !!b.on;
    const out = { on, minutes, warnMin, offsetMin, forced: cur.forced, cfg: { lat, lon, tz } };
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('prayer', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(out)).run();
    return json({ ok: true, prayer: prayerNormalize(out, prayerForcedEnv(env)) });
}
// Returns {kind:'prayer'|'lunch', name?, end, endLabel} while an employee time lock is active, else null.
const PRAYER_AR = { fajr: 'الفجر', dhuhr: 'الظهر', asr: 'العصر', maghrib: 'المغرب', isha: 'العشاء' };
async function timeLockFor(env, user, req) {
    const t = (env.TEST_CLOCK === '1' && req && req.headers.get('x-test-now')) ? Number(req.headers.get('x-test-now')) : Date.now();   // test clock: only when the TEST_CLOCK binding exists (tests), never in production
    const lbl = (ms) => new Intl.DateTimeFormat('ar-EG', { timeZone: SHOP_TZ, hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(ms));
    const ps = await prayerSettingsOf(env);
    if (ps.on) {
        const p = Model.prayerLockAt(t, ps.minutes, Model.prayerCfgOf({ lat: ps.lat, lon: ps.lon, tz: ps.tz }), ps.offsetMin);
        if (p) return { kind: 'prayer', name: PRAYER_AR[p.name] || p.name, end: p.end, endLabel: lbl(p.end) };
    }
    // Lunch: only when the owner typed both times for this employee. Nothing is invented; no row means no lunch lock.
    const raw = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('welcome:' + user.id).first('value');
    if (!raw) return null;
    let w; try { w = JSON.parse(raw); } catch { return null; }
    const m = (x) => { const r = /^(\d{2}):(\d{2})$/.exec(String(x || '')); return r ? (+r[1]) * 60 + (+r[2]) : null; };
    const a = m(w.lunchStart), b = m(w.lunchEnd); if (a == null || b == null || a === b) return null;
    const cur = cairoParts(t).min, inWin = a < b ? (cur >= a && cur < b) : (cur >= a || cur < b);
    if (!inWin) return null;
    const left = ((b - cur) + 1440) % 1440;
    return { kind: 'lunch', end: t + left * 60000, endLabel: lbl(t + left * 60000) };
}
// ---- Owner's own attendance. Same ledgers as the team: 'in'/'out' rows go in the existing `attendance` table with employee_id = 'owner' (no employee card, no salary link,
// hidden from the team lists), the first account open of the day goes in the existing `login_events` row. So backup, restore and reset already cover it, and there is no second ledger.
// Check-in is NEVER automatic; it proves a tap on this account, not physical arrival. No fixed owner hours.
const OWNER_EMP = 'owner';
async function ensureOwnAtt(env) { await ensureEmpSchema(env); await ensureWorkSchema(env); }
const ownClock = (env, req) => (env.TEST_CLOCK === '1' && req && req.headers.get('x-test-owner-now')) ? Number(req.headers.get('x-test-owner-now')) : now();   // test clock only with the TEST_CLOCK binding (tests), never in production
async function ownerToday(env, user, req) {
    await ensureOwnAtt(env);
    const ds = await getDayStart(env), t = ownClock(env, req), { day } = cairoParts(t, ds);
        // The latest in/out row of the owner decides, whatever its age: an open shift stays open until an explicit check-out (no cutoff, nothing is closed or abandoned automatically).
    const rows = (await env.DB.prepare('SELECT action, ts FROM attendance WHERE employee_id = ? AND ts > ? AND ts <= ? ORDER BY ts').bind(OWNER_EMP, t - 36 * 3600000, t).all()).results.filter(r => cairoParts(r.ts, ds).day === day);
    const last = (await env.DB.prepare("SELECT action, ts FROM attendance WHERE employee_id = ? AND action IN ('in','out') AND ts <= ? ORDER BY ts DESC LIMIT 1").bind(OWNER_EMP, t).first()) || null;
    const carry = !!(last && last.action === 'in' && cairoParts(last.ts, ds).day !== day);   // checked in on an earlier business day and not checked out yet: still working, not a new check-in
    const open = await env.DB.prepare('SELECT ts FROM login_events WHERE user_id = ? AND day = ?').bind(user.id, day).first();
    return { ds, t, day, rows, open: open ? open.ts : null, carry, hasIn: rows.some(r => r.action === 'in') || carry, last };
}
async function recordOwnerOpen(env, user, req) {
    const o = await ownerToday(env, user, req);
    if (o.open == null) await env.DB.prepare('INSERT OR IGNORE INTO login_events (user_id, day, ts) VALUES (?,?,?)').bind(user.id, o.day, o.t).run();
    return o;
}
// POST /api/owner-attendance {action:'in'|'out'}; GET returns today and the last 14 days (open time, check-in, check-out, hours between each in and its out).
async function handleOwnerAttendance(req, env, user, method) {
    if (user.role !== 'owner') return json({ ok: false, error: 'للمالك بس.' }, 403);
    const o = await ownerToday(env, user, req);
    if (method === 'POST') {
        const b = await req.json().catch(() => ({}));
        if (!['in', 'out'].includes(b.action)) return json({ ok: false, error: 'الحركة لازم تكون حضور أو انصراف.' }, 400);
        if (b.action === 'in' && o.last && o.last.action === 'in') return json({ ok: false, error: 'سجلت حضورك.' }, 409);
        if (b.action === 'out' && !(o.last && o.last.action === 'in')) return json({ ok: false, error: 'سجّل الحضور الأول.' }, 409);
        await env.DB.prepare('INSERT INTO attendance (id, employee_id, action, ts, by_user, note) VALUES (?,?,?,?,?,?)').bind(newId(), OWNER_EMP, b.action, o.t, user.id, null).run();
        await recordSecurity(env, 'owner_attendance_' + b.action, b.action === 'in' ? 'سجّل المالك حضوره' : 'سجّل المالك انصرافه');
    }
    return json({ ok: true, ...(await ownerAttState(env, user, req)) });
}
async function ownerAttState(env, user, req) {
    const o = await ownerToday(env, user, req), since = o.t - 15 * 86400000;
    const rows = (await env.DB.prepare('SELECT action, ts FROM attendance WHERE employee_id = ? AND ts > ? AND ts <= ? ORDER BY ts').bind(OWNER_EMP, since, o.t).all()).results;
    const opens = (await env.DB.prepare('SELECT day, ts FROM login_events WHERE user_id = ? AND ts > ?').bind(user.id, since).all()).results;
    const days = {}; const D = (day) => days[day] = days[day] || { day, openTs: null, inTs: null, outTs: null, ms: 0 };
    for (const r of opens) D(r.day).openTs = r.ts;
    // Pair each check-out with the check-in that is actually open, even across the business-day boundary: the whole elapsed time stays on the START day (nothing is cut at midnight).
    let cur = null;
    for (const r of rows) {
        const dy = cairoParts(r.ts, o.ds).day;
        if (r.action === 'in') { const d = D(dy); if (d.inTs == null) d.inTs = r.ts; cur = { ts: r.ts, day: dy }; }
        else if (cur) { const d = D(cur.day); d.outTs = r.ts; d.ms += r.ts - cur.ts; cur = null; }
        else D(dy).outTs = r.ts;
    }
    return { today: o.day, checkedIn: o.hasIn, working: !!(o.last && o.last.action === 'in'), days: Object.values(days).sort((a, b) => b.day.localeCompare(a.day)).slice(0, 14) };
}
// ---- Work hours, first-open record and self-attendance --------------------------------------------------------------------
// Day = calendar day in the shop's timezone (Africa/Cairo), the same "today" the app already uses (midnight to midnight). No other day-close time exists in the app.
// Work hours are per employee and unset by default: nothing is "late" until the owner enters a start time. "Opened the app" (login_events) and "tapped attendance"
// (attendance) are separate records and each gets its own lateness figure.
const SHOP_TZ = 'Africa/Cairo';
// The business day starts at day_start (default 00:00 = calendar midnight, the app's existing "today"). The owner can move it, e.g. to 04:00 for a shop that
// works past midnight. Only the open/attendance/late records use it for now; sales "today" figures still use calendar midnight until the owner decides to align them.
let dsCache = { v: 0, t: 0 };
async function getDayStart(env) {
    if (Date.now() - dsCache.t < 30000) return dsCache.v;
    const v = await env.DB.prepare("SELECT value FROM settings WHERE key = 'day_start'").first('value');
    dsCache = { v: Number.isInteger(+v) && v !== null ? +v : 0, t: Date.now() }; return dsCache.v;
}
const lateMin = (min, w, ds) => { const rel = (x) => (x - ds + 1440) % 1440; return Math.max(0, rel(min) - rel(w.start_min) - w.grace_min); };
function cairoParts(ts, ds = 0) {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: SHOP_TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    const o = {}; for (const p of f.formatToParts(new Date(ts))) o[p.type] = p.value;
    const wall = { day: `${o.year}-${o.month}-${o.day}`, min: (+o.hour) * 60 + (+o.minute) };
    if (!ds) return wall;
    const o2 = {}; for (const p of f.formatToParts(new Date(ts - ds * 60000))) o2[p.type] = p.value;
    return { day: `${o2.year}-${o2.month}-${o2.day}`, min: wall.min };
}
let wkReady = false; const openSeen = new Set();
async function ensureWorkSchema(env) {
    if (wkReady) return;
    await env.DB.batch([
        env.DB.prepare('CREATE TABLE IF NOT EXISTS work_hours (user_id TEXT PRIMARY KEY, start_min INTEGER NOT NULL, grace_min INTEGER NOT NULL DEFAULT 0, updated_at INTEGER)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS login_events (user_id TEXT NOT NULL, day TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (user_id, day))'),
    ]);
    wkReady = true;
}
async function lateAlert(env, userId, what, mins) {
    try { const n = await env.DB.prepare('SELECT display_name FROM users WHERE id = ?').bind(userId).first('display_name'); await notifyOwner(env, 'Sho — تأخير', `${n || 'موظف'}: ${what} متأخر ${mins} دقيقة`); } catch (e) { /* best effort; the in-app list is the record */ }
}
// First authenticated open of the day for a non-owner account. One row per account per day; later opens change nothing.
async function recordOpen(env, user) {
    if (!user || user.role === 'owner') return;
    const ds = await getDayStart(env), t = now(), { day, min } = cairoParts(t, ds), k = user.id + ':' + day;
    if (openSeen.has(k)) return;
    await ensureWorkSchema(env);
    const r = await env.DB.prepare('INSERT OR IGNORE INTO login_events (user_id, day, ts) VALUES (?,?,?)').bind(user.id, day, t).run();
    openSeen.add(k); if (openSeen.size > 500) openSeen.clear();
    if (r.meta && r.meta.changes) {
        const w = await env.DB.prepare('SELECT start_min, grace_min FROM work_hours WHERE user_id = ?').bind(user.id).first();
        // Every employee's first account open of the business day notifies the owner (not only late ones). Best effort push; login_events is the durable record shown in the app.
        const late = (w && lateMin(min, w, ds) > 0) ? lateMin(min, w, ds) : 0;
        const hh = String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
        try { await notifyOwner(env, 'Sho — فتح حساب', `${user.display_name || 'موظف'} فتح حسابه أول مرة النهاردة الساعة ${hh}${late ? ` (متأخر ${late} دقيقة عن ميعاده)` : ''}. ده فتح حساب مش إثبات دخول المحل.`); } catch { }
    }
}
// POST /api/work-hours (owner) {userId, start:'HH:MM'|null, graceMin?}. null clears (no lateness is computed).
async function handleWorkHours(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureWorkSchema(env);
    const b = await req.json().catch(() => ({}));
    const u = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND role <> 'owner'").bind(String(b.userId || '')).first();
    if (!u) return json({ ok: false, error: 'الحساب مش موجود.' }, 404);
    if (b.start == null || b.start === '') { await env.DB.prepare('DELETE FROM work_hours WHERE user_id = ?').bind(u.id).run(); return json({ ok: true }); }
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(b.start)); if (!m) return json({ ok: false, error: 'اكتب الميعاد بالشكل ده 09:00.' }, 400);
    const g = b.graceMin == null || b.graceMin === '' ? 0 : Number(b.graceMin);
    if (!Number.isInteger(g) || g < 0 || g > 600) return json({ ok: false, error: 'فترة السماح بالدقايق من 0 لـ 600.' }, 400);
    await env.DB.prepare('INSERT INTO work_hours (user_id, start_min, grace_min, updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET start_min=excluded.start_min, grace_min=excluded.grace_min, updated_at=excluded.updated_at').bind(u.id, (+m[1]) * 60 + (+m[2]), g, now()).run();
    return json({ ok: true });
}
// POST /api/day-start (owner) {start:'HH:MM'}: when the business day begins for attendance records. 00:00 = calendar midnight.
async function handleDayStart(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(b.start || '')); if (!m) return json({ ok: false, error: 'اكتب الميعاد بالشكل ده 04:00.' }, 400);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('day_start', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String((+m[1]) * 60 + (+m[2]))).run();
    dsCache = { v: 0, t: 0 }; return json({ ok: true });
}
// POST /api/work-schedule (owner) {start:'HH:MM', end:'HH:MM'}: the ONE shop-wide work schedule (default 09:00 to 23:00 Cairo). Informational: no lateness, no deduction, no attendance rule reads it.
async function handleWorkSchedule(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const p = (x) => { const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(x || '')); return m ? (+m[1]) * 60 + (+m[2]) : null; };
    const st = p(b.start), en = p(b.end);
    if (st === null || en === null) return json({ ok: false, error: 'اكتب الساعة بالشكل ده 09:00.' }, 400);
    if (st === en) return json({ ok: false, error: 'البداية والنهاية مينفعش يبقوا نفس الساعة.' }, 400);
    await env.DB.batch([env.DB.prepare("INSERT INTO settings (key, value) VALUES ('work_start', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(st)), env.DB.prepare("INSERT INTO settings (key, value) VALUES ('work_end', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(en))]);
    return json({ ok: true });
}
// POST /api/welcome (owner) {userId, lunchStart, lunchEnd, prayerNote, text}: what the employee reads on first login. Every time is typed by the owner; nothing is guessed.
async function handleWelcomeSave(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const u = await env.DB.prepare("SELECT id, role FROM users WHERE id = ?").bind(String(b.userId || '')).first(); if (!u || u.role === 'owner') return json({ ok: false, error: 'الحساب مش موجود.' }, 400);
    const hm = (x) => { x = String(x || ''); return /^([01]\d|2[0-3]):[0-5]\d$/.test(x) ? x : ''; };
    const cfg = { lunchStart: hm(b.lunchStart), lunchEnd: hm(b.lunchEnd), prayerNote: String(b.prayerNote || '').slice(0, 300), text: String(b.text || '').slice(0, 600) };
    if ((cfg.lunchStart && !cfg.lunchEnd) || (!cfg.lunchStart && cfg.lunchEnd)) return json({ ok: false, error: 'اكتب بداية الغدا ونهايته مع بعض أو سيبهم فاضيين.' }, 400);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind('welcome:' + u.id, JSON.stringify(cfg)).run();
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind('welcome_seen:' + u.id).run();   // a changed welcome is shown again once
    return json({ ok: true });
}
// POST /api/welcome/seen: the signed-in account marks its own welcome as read.
async function handleWelcomeSeen(req, env, user) {
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'").bind('welcome_seen:' + user.id).run();
    return json({ ok: true });
}
// POST /api/attendance/self {action:'in'|'out'}: the signed-in account's own team card only; no employee id is accepted from the client.
async function handleAttendanceSelf(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env); await ensureWorkSchema(env);
    const b = await req.json().catch(() => ({}));
    if (!['in', 'out'].includes(b.action)) return json({ ok: false, error: 'الحركة لازم تكون حضور أو انصراف.' }, 400);
    // Owner decision 03:01 2026-11-30: attendance is recorded ONLY by the correct personal pattern unlock. No manual check-in or check-out for employees.
    return json({ ok: false, error: 'الحضور بيتسجل لوحده بفتح القفل الصحيح. مفيش تسجيل يدوي.' }, 410);
    const emp = await env.DB.prepare('SELECT id FROM employees WHERE user_id = ?').bind(user.id).first();
    if (!emp) return json({ ok: false, error: 'حسابك مش مربوط ببطاقة موظف. كلم صاحب المحل.' }, 409);
    const ds = await getDayStart(env), t = now(), { day, min } = cairoParts(t, ds);
    const rows = (await env.DB.prepare('SELECT action, ts FROM attendance WHERE employee_id = ? AND ts > ? ORDER BY ts').bind(emp.id, t - 36 * 3600000).all()).results.filter(r => cairoParts(r.ts, ds).day === day);   // today's rows: only for the first-check-in lateness below
    // The latest row of this employee decides, whatever its age: one shift stays open until his explicit check-out, also across midnight. No cutoff, nothing closed or abandoned automatically.
    const lastRow = await env.DB.prepare("SELECT action FROM attendance WHERE employee_id = ? AND action IN ('in','out') ORDER BY ts DESC LIMIT 1").bind(emp.id).first();
    const last = lastRow ? lastRow.action : null;
    if (b.action === 'in' && last === 'in') return json({ ok: false, error: 'حضورك لسه مفتوح. سجّل الانصراف الأول.' }, 409);
    if (b.action === 'out' && last !== 'in') return json({ ok: false, error: 'سجّل الحضور الأول.' }, 409);
    await env.DB.prepare('INSERT INTO attendance (id, employee_id, action, ts, by_user, note) VALUES (?,?,?,?,?,?)').bind(newId(), emp.id, b.action, t, user.id, null).run();
    if (b.action === 'in' && !rows.some(r => r.action === 'in')) {
        const w = await env.DB.prepare('SELECT start_min, grace_min FROM work_hours WHERE user_id = ?').bind(user.id).first();
        if (w && lateMin(min, w, ds) > 0) await lateAlert(env, user.id, 'تسجيل الحضور', lateMin(min, w, ds));
    }
    return json({ ok: true });
}
// Today and the last 7 days, per employee: when the app was first opened, when attendance was first tapped, and each lateness against the owner's start time.
async function workDayState(env, user) {
    await ensureWorkSchema(env);
    const since = now() - 8 * 86400000, ds = await getDayStart(env);
    const wsr = (await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('work_start','work_end')").all().catch(() => ({ results: [] }))).results, wsv = (k, d) => { const r = wsr.find(x => x.key === k); const n = r ? +r.value : NaN; return Number.isInteger(n) && n >= 0 && n < 1440 ? n : d; };
    const wsch = { s: wsv('work_start', 540), e: wsv('work_end', 1380) };
    const [wh, le, att, emps] = await Promise.all([
        env.DB.prepare('SELECT user_id, start_min, grace_min FROM work_hours').all(),
        env.DB.prepare('SELECT user_id, day, ts FROM login_events WHERE ts > ?').bind(since).all(),
        env.DB.prepare("SELECT employee_id, ts FROM attendance WHERE action = 'in' AND ts > ? ORDER BY ts").bind(since).all(),
        env.DB.prepare('SELECT id, user_id FROM employees WHERE user_id IS NOT NULL').all(),
    ]);
    const empOf = new Map(emps.results.map(e => [e.id, e.user_id])), whOf = new Map(wh.results.map(w => [w.user_id, w]));
    const rows = new Map(); const row = (u, day) => { const k = u + '|' + day; if (!rows.has(k)) rows.set(k, { userId: u, day, openTs: null, inTs: null }); return rows.get(k); };
    for (const e of le.results) { const r = row(e.user_id, cairoParts(e.ts, ds).day); if (r.openTs == null || e.ts < r.openTs) r.openTs = e.ts; }   // day is derived at read time so moving the day start relabels old rows consistently
    for (const a of att.results) { const u = empOf.get(a.employee_id); if (!u) continue; const r = row(u, cairoParts(a.ts, ds).day); if (r.inTs == null) r.inTs = a.ts; }
    const out = [...rows.values()].map(r => { const w = whOf.get(r.userId); const late = (ts) => (w && ts != null) ? lateMin(cairoParts(ts).min, w, ds) : null;
        return { ...r, startMin: w ? w.start_min : null, graceMin: w ? w.grace_min : null, openLateMin: late(r.openTs), inLateMin: late(r.inTs) }; });
    const mine = user.role === 'owner' ? out : out.filter(r => r.userId === user.id);
    const wl = await env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'welcome:%' OR key LIKE 'welcome_seen:%'").all();
    const welcome = {}; for (const r of wl.results) { const seen = r.key.startsWith('welcome_seen:'), uid = r.key.slice(seen ? 13 : 8); if (user.role !== 'owner' && uid !== user.id) continue; welcome[uid] = welcome[uid] || {}; if (seen) welcome[uid].seen = true; else { try { Object.assign(welcome[uid], JSON.parse(r.value)); } catch { } } }
    let lockRequests; if (user.role === 'owner') { await ensureLockSchema(env); lockRequests = (await env.DB.prepare("SELECT r.id, r.user_id, r.created_at, u.display_name FROM lock_reset_requests r JOIN users u ON u.id = r.user_id WHERE r.status = 'pending' AND r.created_at > ? ORDER BY r.created_at").bind(now() - 24 * 3600 * 1000).all()).results.map(r => ({ id: r.id, userId: r.user_id, name: r.display_name, ts: r.created_at })); }
    return { ...(lockRequests ? { lockRequests } : {}), welcome, welcomeSeen: user.role === 'owner' ? true : !!(welcome[user.id] && welcome[user.id].seen), workHours: user.role === 'owner' ? wh.results.map(w => ({ userId: w.user_id, startMin: w.start_min, graceMin: w.grace_min })) : wh.results.filter(w => w.user_id === user.id).map(w => ({ userId: w.user_id, startMin: w.start_min, graceMin: w.grace_min })), workDays: mine, shopDay: cairoParts(now(), ds).day, dayStartMin: ds, workStartMin: wsch.s, workEndMin: wsch.e };
}

// Every non-owner login account has exactly one team card. Link by EXACT phone only (never by name); create the card when none matches.
// Idempotent; run after schema setup, after a user is created and after a restore.
async function linkEmployees(env) {
    await env.DB.batch([
        env.DB.prepare("UPDATE employees SET user_id = (SELECT u.id FROM users u WHERE u.phone = employees.phone AND u.role <> 'owner' AND NOT EXISTS (SELECT 1 FROM employees e2 WHERE e2.user_id = u.id)) WHERE user_id IS NULL AND phone IS NOT NULL AND phone <> '' AND id = (SELECT MIN(e3.id) FROM employees e3 WHERE e3.phone = employees.phone AND e3.user_id IS NULL)"),
        env.DB.prepare("INSERT INTO employees (id, name, phone, active, user_id, created_at) SELECT 'emp-' || u.id, COALESCE(NULLIF(u.display_name, ''), u.phone), u.phone, 1, u.id, ? FROM users u WHERE u.role <> 'owner' AND NOT EXISTS (SELECT 1 FROM employees e WHERE e.user_id = u.id)").bind(now()),
    ]);
}
async function ensureEmpSchema(env) {
    if (empMigrated) return;
    const ddl = [
        `CREATE TABLE IF NOT EXISTS absence_rest (employee_id TEXT PRIMARY KEY, rest TEXT NOT NULL, ts INTEGER, by_user TEXT)`,
        `CREATE TABLE IF NOT EXISTS absence_marks (employee_id TEXT NOT NULL, day TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL, amount INTEGER, adj_id TEXT, PRIMARY KEY (employee_id, day))`,
        `CREATE TABLE IF NOT EXISTS absence_exceptions (employee_id TEXT NOT NULL, day TEXT NOT NULL, reason TEXT, ts INTEGER NOT NULL, by_user TEXT, PRIMARY KEY (employee_id, day))`,
        `CREATE TABLE IF NOT EXISTS employees (id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT, monthly_salary INTEGER, active INTEGER DEFAULT 1, notes TEXT, user_id TEXT, created_at INTEGER)`,
        `CREATE TABLE IF NOT EXISTS attendance (id TEXT PRIMARY KEY, employee_id TEXT NOT NULL, action TEXT NOT NULL, ts INTEGER NOT NULL, by_user TEXT, note TEXT)`,
        `CREATE TABLE IF NOT EXISTS adjustments (id TEXT PRIMARY KEY, employee_id TEXT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL, reason TEXT, ts INTEGER NOT NULL, by_user TEXT)`,
        `CREATE TABLE IF NOT EXISTS writeoffs (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, name TEXT, qty INTEGER NOT NULL, unit_cost INTEGER, total INTEGER, reason TEXT, ts INTEGER NOT NULL, by_user TEXT)`,
        `CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, label TEXT, user_id TEXT, approved INTEGER DEFAULT 0, created_at INTEGER, last_seen INTEGER)`,
        `CREATE TABLE IF NOT EXISTS security_events (id TEXT PRIMARY KEY, kind TEXT NOT NULL, detail TEXT, ts INTEGER NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS emp_audit (id TEXT PRIMARY KEY, employee_id TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, ts INTEGER NOT NULL, by_user TEXT)`,
        `CREATE TABLE IF NOT EXISTS cash_moves (id TEXT PRIMARY KEY, wallet TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, ts INTEGER NOT NULL, by_user TEXT)`,
        `CREATE TABLE IF NOT EXISTS wallet_transfers (id TEXT PRIMARY KEY, account TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, invoice_id TEXT, ts INTEGER NOT NULL, by_user TEXT)`,
        `CREATE TABLE IF NOT EXISTS box_moves (id TEXT PRIMARY KEY, box TEXT NOT NULL CHECK (box IN ('main','wallets')), kind TEXT NOT NULL CHECK (kind IN ('deposit','withdraw')), amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, ts INTEGER NOT NULL, by_user TEXT)`,
        `CREATE TABLE IF NOT EXISTS advances (id TEXT PRIMARY KEY, kind TEXT NOT NULL, person TEXT NOT NULL, employee_id TEXT, amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, ts INTEGER NOT NULL, by_user TEXT, adj_id TEXT)`,
        `CREATE TABLE IF NOT EXISTS advance_repayments (id TEXT PRIMARY KEY, advance_id TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0), ts INTEGER NOT NULL, by_user TEXT)`,
        `CREATE TABLE IF NOT EXISTS svc_ops (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, amount INTEGER NOT NULL DEFAULT 0, cost INTEGER NOT NULL DEFAULT 0, fee INTEGER NOT NULL DEFAULT 0, note TEXT, ts INTEGER NOT NULL, by_user TEXT, extra TEXT)`,
        `CREATE TABLE IF NOT EXISTS maint_lock (id INTEGER PRIMARY KEY, token TEXT NOT NULL, chk INTEGER NOT NULL DEFAULT 1, chk2 INTEGER NOT NULL DEFAULT 1)`,
        `CREATE TABLE IF NOT EXISTS maint_funds (id TEXT PRIMARY KEY, amount INTEGER NOT NULL CHECK (amount > 0), note TEXT, ts INTEGER NOT NULL, by_user TEXT)`,
        `CREATE TABLE IF NOT EXISTS dept_links (ref_kind TEXT NOT NULL, ref_id TEXT NOT NULL, account TEXT NOT NULL, ts INTEGER, PRIMARY KEY (ref_kind, ref_id))`,
        `CREATE TABLE IF NOT EXISTS push_subscriptions (id TEXT PRIMARY KEY, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER)`,
        `CREATE TABLE IF NOT EXISTS emp_stops (user_id TEXT PRIMARY KEY, reason TEXT NOT NULL, until_ts INTEGER NOT NULL, set_at INTEGER NOT NULL, by_user TEXT)`,
    ];
    const cols = await env.DB.prepare('PRAGMA table_info(sessions)').all();
    if (!cols.results.some(c => c.name === 'last_seen')) ddl.push('ALTER TABLE sessions ADD COLUMN last_seen INTEGER');
    if (!cols.results.some(c => c.name === 'device_id')) ddl.push('ALTER TABLE sessions ADD COLUMN device_id TEXT');
    { const wc = await env.DB.prepare('PRAGMA table_info(writeoffs)').all(); if (!wc.results.some(c => c.name === 'maint')) ddl.push('ALTER TABLE writeoffs ADD COLUMN maint INTEGER DEFAULT 0'); }
    { const so = await env.DB.prepare('PRAGMA table_info(svc_ops)').all(); if (so.results.length && !so.results.some(c => c.name === 'extra')) ddl.push('ALTER TABLE svc_ops ADD COLUMN extra TEXT'); }
    await env.DB.batch(ddl.map(s => env.DB.prepare(s)));
    await linkEmployees(env);
    empMigrated = true;
}
const ADJ_KINDS = ['deduction', 'penalty', 'advance', 'bonus', 'salary_payment'];
const devCookie = (token, maxAge, secure = true) => `bel_dev=${token}; Path=/; HttpOnly${secure ? '; Secure' : ''}; SameSite=Lax; Max-Age=${maxAge}`;
const DEV_COOKIE_TTL = 365 * 86400; // 1 year: a device identity should outlive sessions
// ---------- one device per employee (mandatory, server-enforced) ----------
// Identity = the bel_dev cookie of one browser profile (not a hardware ID). A new employee has no approved device: the owner approves the exact
// pending browser (UNIQUE device_id: one device serves only one employee).
// Replacement is owner-driven: "replace" unbinds and kills sessions (status awaiting); the next login attempt from any device is
// only recorded as a pending device. The owner then approves that exact pending device, which binds it. No auto-rebind.
let devBindMigrated = false;
async function ensureDevBind(env) {
    if (devBindMigrated) return;
    await env.DB.batch([
        env.DB.prepare('CREATE TABLE IF NOT EXISTS emp_device (user_id TEXT PRIMARY KEY, device_id TEXT UNIQUE, status TEXT NOT NULL, ts INTEGER NOT NULL, by_user TEXT)'),
        // Additional approved browsers of the same employee ("إضافة هذا الجهاز"). The primary row above is untouched, so old data and old code paths keep working. Additive only: it never ends another device's session.
        env.DB.prepare('CREATE TABLE IF NOT EXISTS emp_device_extra (user_id TEXT NOT NULL, device_id TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL, by_user TEXT, PRIMARY KEY (user_id, device_id))'),
    ]);
    devBindMigrated = true;
}
// Returns null when the device may be used by this employee, otherwise a reason ('other' | 'awaiting').
async function empDeviceVerdict(env, userId, devId) {
    if (env.EMP_DEVICE_BIND === 'off') return null;   // test/dev config only; production has no such binding
    await ensureDevBind(env);
    let row = await env.DB.prepare('SELECT device_id, status FROM emp_device WHERE user_id = ?').bind(userId).first();
    // أول جهاز للمستخدم: يدخل بالباسورد على طول من غير موافقة، والجهاز بيتربط بنفسه.
    // أي جهاز تاني بعد كده محتاج موافقة صاحب المحل.
    if (!row) {
        await env.DB.prepare("INSERT INTO emp_device (user_id, device_id, status, ts) VALUES (?,?, 'bound', ?) ON CONFLICT(user_id) DO NOTHING").bind(userId, devId, now()).run();
        row = await env.DB.prepare('SELECT device_id, status FROM emp_device WHERE user_id = ?').bind(userId).first();
        if (!row) return 'awaiting';
        if (row.status === 'bound' && row.device_id === devId) return null;
    }
    if (row.status === 'awaiting') return 'awaiting';
    if (row.device_id === devId) return null;
    return (await env.DB.prepare('SELECT 1 x FROM emp_device_extra WHERE user_id = ? AND device_id = ?').bind(userId, devId).first()) ? null : 'other';
}

// ---- Account block (owner only). Stops that employee on every request and every device, ends all his sessions, deletes NOTHING (sales, attendance, history stay). Temporary = the owner picks the hours each time (no default); indefinite = no end date until the owner unblocks. ----
let blkReady = false;
async function ensureBlockSchema(env) { if (blkReady) return; await env.DB.prepare('CREATE TABLE IF NOT EXISTS user_block (user_id TEXT PRIMARY KEY, until INTEGER, ts INTEGER NOT NULL, by_user TEXT, kind TEXT)').run(); try { await env.DB.prepare('ALTER TABLE user_block ADD COLUMN kind TEXT').run(); } catch { } blkReady = true; }
async function accountBlockOf(env, userId) {
    await ensureBlockSchema(env);
    const r = await env.DB.prepare('SELECT until FROM user_block WHERE user_id = ?').bind(userId).first();
    if (!r) return null;
    if (r.until != null && r.until <= now()) { await env.DB.prepare('DELETE FROM user_block WHERE user_id = ? AND until IS NOT NULL AND until <= ?').bind(userId, now()).run(); return null; }
    return r;
}
// POST /api/users/block {userId, mode:'temporary'|'indefinite', minutes?:1..5256000 (or hours), confirm:true}
async function handleBlockUser(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureBlockSchema(env); await ensureLockSchema(env);
    const b = await req.json().catch(() => ({}));
    if (b.confirm !== true) return json({ ok: false, error: 'لازم تأكيد صريح.' }, 400);
    const u = b.userId ? await env.DB.prepare("SELECT id, display_name FROM users WHERE id = ? AND role != 'owner'").bind(String(b.userId)).first() : null;
    if (!u) return json({ ok: false, error: 'الحساب ده مش موجود أو مش ينفع يتوقف.' }, 404);
    let until = null;
    // The only ban is the manual temporary one: it stays until the owner unblocks it (no timer, no duration, no permanent variant). It is reversible and deletes nothing.
    if (b.mode !== 'temporary' || b.minutes != null || b.hours != null || b.extend != null) return json({ ok: false, error: 'الحظر المؤقت بس، ويفضل لحد ما تفكّه.' }, 400);
    const kind = 'temp';
    await env.DB.batch([
        env.DB.prepare('INSERT INTO user_block (user_id, until, ts, by_user, kind) VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET until = excluded.until, ts = excluded.ts, by_user = excluded.by_user, kind = excluded.kind').bind(u.id, until, now(), user.id, kind),
        env.DB.prepare('DELETE FROM session_locks WHERE sid IN (SELECT id FROM sessions WHERE user_id = ?)').bind(u.id),
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
    ]);
    await recordSecurity(env, 'account_blocked', `المالك عمل حظر مؤقت لحساب ${u.display_name}${until ? ' لحد ' + new Date(until).toISOString() : ''}. مفيش بيانات اتمسحت.`);
    return json({ ok: true, userId: u.id, until, kind });
}
async function handleUnblockUser(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureBlockSchema(env);
    const b = await req.json().catch(() => ({}));
    const r = await env.DB.prepare('DELETE FROM user_block WHERE user_id = ?').bind(String(b.userId || '')).run();
    if (r.meta && r.meta.changes) await recordSecurity(env, 'account_unblocked', 'المالك فك إيقاف حساب');
    return json({ ok: true });
}
// POST /api/devices/approve-alert {alertId, replace?:true}: approve exactly the device that raised this alert. The server reads the user and device from the alert itself (nothing from the page),
// only the newest alert of that employee within 30 minutes, only while that device is still pending. An employee already bound to another device needs replace:true (his old device and sessions are ended).
async function handleApproveAlert(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env); await ensureDevBind(env); await ensureLockSchema(env);
    const b = await req.json().catch(() => ({}));
    const a = await env.DB.prepare("SELECT id, detail, ts FROM security_events WHERE id = ? AND kind = 'device_alert'").bind(String(b.alertId || '')).first();
    if (!a || now() - a.ts > 30 * 60000) return json({ ok: false, error: 'التنبيه ده قديم. استنى محاولة جديدة من الموظف.', stale: true }, 410);
    const parts = String(a.detail).split('|'), uid = parts[0].slice(4), devId = (parts[1] || '').slice(4);
    const devPrefix = 'uid:' + uid + '|dev:' + devId + '|';
    const newer = await env.DB.prepare("SELECT 1 x FROM security_events WHERE kind = 'device_alert' AND substr(detail, 1, length(?)) = ? AND ts > ? AND id != ?").bind(devPrefix, devPrefix, a.ts, a.id).first();
    if (newer) return json({ ok: false, error: 'فيه محاولة أحدث من نفس الموظف. اعتمد من التنبيه الأحدث.', stale: true }, 410);
    const u = await env.DB.prepare("SELECT id, display_name FROM users WHERE id = ? AND role != 'owner'").bind(uid).first();
    if (!u) return json({ ok: false, error: 'الحساب ده مش موجود.' }, 404);
    if (await accountBlockOf(env, u.id)) return json({ ok: false, error: 'الحساب موقوف. فك الإيقاف الأول.' }, 409);
    const dev = devId ? await env.DB.prepare('SELECT id, approved FROM devices WHERE id = ?').bind(devId).first() : null;
    if (!dev || dev.approved) return json({ ok: false, error: 'الجهاز ده مش مستني اعتماد (اتعالج أو اتمسح).', stale: true }, 409);
    const cur = await env.DB.prepare('SELECT status, device_id FROM emp_device WHERE user_id = ?').bind(u.id).first();
    const taken = await env.DB.prepare('SELECT user_id FROM emp_device WHERE device_id = ? AND user_id != ?').bind(dev.id, u.id).first();
    if (taken) return json({ ok: false, error: 'الجهاز ده مربوط بموظف تاني.' }, 409);
    if (cur && cur.status === 'bound' && cur.device_id !== dev.id) {
        const already = await env.DB.prepare('SELECT 1 x FROM emp_device_extra WHERE user_id = ? AND device_id = ?').bind(u.id, dev.id).first();
        if (b.add === true) {
            // ADD: keep the old device working, approve this exact one in addition. No session is touched.
            if (already) return json({ ok: false, error: 'الجهاز ده معتمد قبل كده.', stale: true }, 409);
            await env.DB.batch([
                env.DB.prepare('INSERT INTO emp_device_extra (user_id, device_id, ts, by_user) VALUES (?,?,?,?)').bind(u.id, dev.id, now(), user.id),
                env.DB.prepare('UPDATE devices SET approved = 1, user_id = ? WHERE id = ?').bind(u.id, dev.id),
            ]);
            await setDevStatus(env, u.id, dev.id, 'approved');
            await recordSecurity(env, 'device_added_from_alert', `المالك أضاف جهاز تاني لـ ${u.display_name} (الجهاز القديم لسه شغال)`);
            return json({ ok: true, added: true, replaced: false });
        }
        if (b.replace !== true) return json({ ok: false, needsReplace: true, canAdd: true, error: 'الموظف مربوط بجهاز تاني. تقدر تضيف الجهاز ده والقديم يفضل شغال، أو تستبدل القديم.' }, 409);
        await env.DB.batch([env.DB.prepare('DELETE FROM emp_device_extra WHERE user_id = ?').bind(u.id)]);
        await env.DB.batch([env.DB.prepare('DELETE FROM session_locks WHERE sid IN (SELECT id FROM sessions WHERE user_id = ?)').bind(u.id), env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id)]);
    }
    await env.DB.batch([
        env.DB.prepare("INSERT INTO emp_device (user_id, device_id, status, ts, by_user) VALUES (?,?, 'bound', ?, ?) ON CONFLICT(user_id) DO UPDATE SET device_id = excluded.device_id, status = 'bound', ts = excluded.ts, by_user = excluded.by_user").bind(u.id, dev.id, now(), user.id),
        env.DB.prepare('UPDATE devices SET approved = 1, user_id = ? WHERE id = ?').bind(u.id, dev.id),
    ]);
    if (cur && cur.status === 'bound' && cur.device_id && cur.device_id !== dev.id) await setDevStatus(env, u.id, cur.device_id, 'replaced');
    await setDevStatus(env, u.id, dev.id, 'approved');
    await recordSecurity(env, 'device_bound_from_alert', `المالك اعتمد الجهاز اللي حاول يدخل منه ${u.display_name}${cur && cur.status === 'bound' ? ' (واستبدل جهازه القديم)' : ''}`);
    return json({ ok: true, replaced: !!(cur && cur.status === 'bound' && cur.device_id !== dev.id) });
}

// ---- Absence settlement (OFF by default) ----
// Rule from the owner (chat 01:09-01:43): a day with no attendance 'in' at all, once that Cairo day has ended (midnight), is an absence; the deduction is monthly_salary / 30 (his "تمام" to that exact formula).
// Nothing runs until the owner switches it on with a start date (prospective only: no day before the start date is ever touched) and the weekly rest days are stated.
// Owner exceptions (absence_exceptions) always win. An employee with no monthly salary gets a mark with status 'no_salary' and NO amount (never a guessed one).
// It writes through the normal adjustments ledger (kind 'deduction'), linked by adj_id, so the owner sees and can audit it like any other deduction.
// Owner instruction 01:55 (2026-11-30): Friday is the weekly rest for cashier-role staff (no absence, no deduction). An explicit per-employee setting overrides it.
const CASHIER_REST = new Set([5]);
async function settleAbsences(env) {
    await ensureEmpSchema(env);
    const g = async (k) => await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(k).first('value');
    if ((await g('absence_auto')) !== '1') return { ran: false };
    const from = await g('absence_from'), restRaw = await g('absence_rest');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '')) return { ran: false };
    // Shop-default rest days are OPTIONAL. Unset (null) means an employee with no own setting and no role rule is NOT settled at all (blocked until the owner decides), never treated as all-days-work.
    const rest = restRaw == null ? null : new Set(String(restRaw).split(',').filter(x => x !== '').map(Number));
    const nowTs = now(), cp = cairoParts(nowTs);
    const days = [];
    for (let d = new Date(from + 'T00:00:00Z'), i = 0; i < 400; d = new Date(d.getTime() + 86400000), i++) {
        const k = d.toISOString().slice(0, 10);
        if (k >= cp.day) break;   // a day counts as absent only after it has fully ended (Cairo midnight)
        days.push(k);
    }
    if (!days.length) return { ran: true, marked: 0 };
    const emps = (await env.DB.prepare('SELECT e.id, e.monthly_salary, e.created_at, u.role AS urole FROM employees e LEFT JOIN users u ON u.id = e.user_id WHERE e.active = 1').all()).results;
    const marks = new Set((await env.DB.prepare('SELECT employee_id, day FROM absence_marks WHERE day >= ?').bind(days[0]).all()).results.map(x => x.employee_id + '|' + x.day));
    const exc = new Set((await env.DB.prepare('SELECT employee_id, day FROM absence_exceptions WHERE day >= ?').bind(days[0]).all()).results.map(x => x.employee_id + '|' + x.day));
    const early = new Set();
    for (const a of (await env.DB.prepare("SELECT employee_id, ts FROM attendance WHERE action = 'in' AND ts >= ?").bind(Date.parse(days[0] + 'T00:00:00Z') - 86400000).all()).results) { const p = cairoParts(a.ts); early.add(a.employee_id + '|' + p.day); }
    const ov = new Map((await env.DB.prepare('SELECT employee_id, rest FROM absence_rest').all()).results.map(x => [x.employee_id, new Set(String(x.rest).split(',').filter(y => y !== '').map(Number))]));
    const batch = []; let n = 0;
    for (const e of emps) for (const day of days) {
        const key = e.id + '|' + day;
        const rs = ov.get(e.id) || rest || CASHIER_REST;
        if (!rs || rs.has(new Date(day + 'T00:00:00Z').getUTCDay())) continue;
        if (marks.has(key) || early.has(key)) continue;
        if (e.created_at && cairoParts(e.created_at).day > day) continue;
        if (exc.has(key)) { batch.push(env.DB.prepare("INSERT OR IGNORE INTO absence_marks (employee_id, day, ts, status, amount, adj_id) VALUES (?,?,?,'excepted',NULL,NULL)").bind(e.id, day, nowTs)); continue; }
        const sal = Number(e.monthly_salary);
        if (!(sal > 0)) { batch.push(env.DB.prepare("INSERT OR IGNORE INTO absence_marks (employee_id, day, ts, status, amount, adj_id) VALUES (?,?,?,'no_salary',NULL,NULL)").bind(e.id, day, nowTs)); n++; continue; }
        const amount = Math.round(sal / 30), adj = newId();
        batch.push(env.DB.prepare('INSERT INTO adjustments (id, employee_id, kind, amount, reason, ts, by_user) VALUES (?,?,?,?,?,?,?)').bind(adj, e.id, 'deduction', amount, 'غياب ' + day + ' (المرتب الشهري ÷ ٣٠)', Date.parse(day + 'T12:00:00Z'), 'system'));
        batch.push(env.DB.prepare("INSERT INTO absence_marks (employee_id, day, ts, status, amount, adj_id) VALUES (?,?,?,'deducted',?,?)").bind(e.id, day, nowTs, amount, adj)); n++;
    }
    for (let i = 0; i < batch.length; i += 40) await env.DB.batch(batch.slice(i, i + 40));
    return { ran: true, marked: n };
}
// POST /api/attendance/absence-policy (owner) {enabled, from:'YYYY-MM-DD' (today or later), rest:[0..6]} — rest days are weekdays (0 = Sunday). Turning it on is the only thing that makes anything count.
async function handleAbsencePolicy(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const put = (k, v) => env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, v);
    if (b.enabled !== true) { await put('absence_auto', '0').run(); return json({ ok: true, enabled: false }); }
    const from = String(b.from || ''), today = cairoParts(now()).day;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || isNaN(Date.parse(from + 'T00:00:00Z')) || from < today) return json({ ok: false, error: 'تاريخ البداية لازم يكون النهارده أو بعده.' }, 400);
    if (b.rest != null && (!Array.isArray(b.rest) || b.rest.some(x => !Number.isInteger(x) || x < 0 || x > 6))) return json({ ok: false, error: 'أيام الراحة مش صحيحة.' }, 400);
    await env.DB.batch([put('absence_from', from), ...(b.rest != null ? [put('absence_rest', [...new Set(b.rest)].sort().join(','))] : b.clearRest === true ? [env.DB.prepare("DELETE FROM settings WHERE key = 'absence_rest'")] : []), put('absence_auto', '1')]);
    await env.DB.prepare('INSERT INTO emp_audit (id, employee_id, kind, detail, ts, by_user) VALUES (?,?,?,?,?,?)').bind(newId(), 'shop', 'absence_policy_on', ('من ' + from + ' | راحة: ' + (b.rest == null ? 'غير محدد' : [...new Set(b.rest)].join(','))).slice(0, 200), now(), user.id).run();
    return json({ ok: true, enabled: true, from });
}
// POST /api/attendance/absence-rest (owner) {employeeId, rest: null | [0..6]} — per-employee weekly rest days (e.g. [5] = Friday). null = use the shop default.
// Applies to days from now on only: marks already written are never touched.
async function handleAbsenceRest(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const emp = await env.DB.prepare('SELECT id, name FROM employees WHERE id = ?').bind(String(b.employeeId || '')).first();
    if (!emp) return json({ ok: false, error: 'الموظف ده مش موجود.' }, 404);
    if (b.rest === null) await env.DB.prepare('DELETE FROM absence_rest WHERE employee_id = ?').bind(emp.id).run();
    else {
        if (!Array.isArray(b.rest) || b.rest.some(x => !Number.isInteger(x) || x < 0 || x > 6)) return json({ ok: false, error: 'أيام الراحة مش صحيحة.' }, 400);
        await env.DB.prepare('INSERT INTO absence_rest (employee_id, rest, ts, by_user) VALUES (?,?,?,?) ON CONFLICT(employee_id) DO UPDATE SET rest = excluded.rest, ts = excluded.ts, by_user = excluded.by_user').bind(emp.id, [...new Set(b.rest)].sort().join(','), now(), user.id).run();
    }
    await env.DB.prepare('INSERT INTO emp_audit (id, employee_id, kind, detail, ts, by_user) VALUES (?,?,?,?,?,?)').bind(newId(), emp.id, 'absence_rest', b.rest === null ? 'default' : [...new Set(b.rest)].join(','), now(), user.id).run();
    return json({ ok: true });
}
// POST /api/attendance/exception (owner only) {employeeId, day:'YYYY-MM-DD', reason?, remove?:true}
// An owner-chosen exception for one employee and one day (e.g. a day that must not count as absence). It only RECORDS the owner's decision:
// real attendance rows are never changed or hidden, and nothing is written to payroll (no deduction formula exists yet).
async function handleAbsenceException(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const day = String(b.day || '');
    const dt = /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(day + 'T00:00:00Z') : null;
    if (!dt || isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== day || Math.abs(dt.getTime() - now()) > 400 * 86400000) return json({ ok: false, error: 'التاريخ مش صحيح.' }, 400);
    const emp = await env.DB.prepare('SELECT id, name FROM employees WHERE id = ?').bind(String(b.employeeId || '')).first();
    if (!emp) return json({ ok: false, error: 'الموظف ده مش موجود.' }, 404);
    if (b.remove === true) {
        const r = await env.DB.prepare('DELETE FROM absence_exceptions WHERE employee_id = ? AND day = ?').bind(emp.id, day).run();
        if (!(r.meta && r.meta.changes)) return json({ ok: false, error: 'مفيش استثناء في اليوم ده.' }, 404);
        await env.DB.prepare("DELETE FROM absence_marks WHERE employee_id = ? AND day = ? AND status = 'excepted'").bind(emp.id, day).run();
        await env.DB.prepare('INSERT INTO emp_audit (id, employee_id, kind, detail, ts, by_user) VALUES (?,?,?,?,?,?)').bind(newId(), emp.id, 'absence_exception_removed', day, now(), user.id).run();
        return json({ ok: true, removed: true });
    }
    const reason = String(b.reason || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    { const m = await env.DB.prepare('SELECT status, adj_id, amount FROM absence_marks WHERE employee_id = ? AND day = ?').bind(emp.id, day).first();
      if (m && m.status !== 'excepted') await env.DB.batch([
          ...(m.adj_id ? [env.DB.prepare('DELETE FROM adjustments WHERE id = ?').bind(m.adj_id), env.DB.prepare('INSERT INTO emp_audit (id, employee_id, kind, detail, ts, by_user) VALUES (?,?,?,?,?,?)').bind(newId(), emp.id, 'absence_deduction_reversed', (day + ' | ' + m.amount).slice(0, 200), now(), user.id)] : []),
          env.DB.prepare("UPDATE absence_marks SET status = 'excepted', amount = NULL, adj_id = NULL WHERE employee_id = ? AND day = ?").bind(emp.id, day)]); }
    await env.DB.prepare('INSERT INTO absence_exceptions (employee_id, day, reason, ts, by_user) VALUES (?,?,?,?,?) ON CONFLICT(employee_id, day) DO UPDATE SET reason = excluded.reason, ts = excluded.ts, by_user = excluded.by_user').bind(emp.id, day, reason, now(), user.id).run();
    await env.DB.prepare('INSERT INTO emp_audit (id, employee_id, kind, detail, ts, by_user) VALUES (?,?,?,?,?,?)').bind(newId(), emp.id, 'absence_exception', (day + (reason ? ' | ' + reason : '')).slice(0, 200), now(), user.id).run();
    return json({ ok: true });
}
// POST /api/devices/reject (owner) {userId, deviceId}: marks a pending attempt as rejected. It was already refused; this only records the owner's answer and keeps it from showing as waiting.
async function handleRejectDevice(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    await ensureDevLogin(env);
    const r = await env.DB.prepare("UPDATE dev_login SET status = 'rejected' WHERE user_id = ? AND device_id = ? AND status = 'pending'").bind(String(b.userId || ''), String(b.deviceId || '')).run();
    if (!(r.meta && r.meta.changes)) return json({ ok: false, error: 'مفيش محاولة مستنية للجهاز ده.' }, 404);
    await recordSecurity(env, 'device_rejected', 'المالك رفض جهاز محاولة دخول');
    return json({ ok: true });
}
// POST /api/devices/replace (owner) {userId}: unbind the employee's device and end every session of theirs.
async function handleReplaceDevice(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env); await ensureDevBind(env); await ensureLockSchema(env);
    const b = await req.json().catch(() => ({}));
    const u = b.userId ? await env.DB.prepare("SELECT id, display_name FROM users WHERE id = ? AND role != 'owner'").bind(String(b.userId)).first() : null;
    if (!u) return json({ ok: false, error: 'الحساب ده مش موجود.' }, 404);
    { const od = await env.DB.prepare('SELECT device_id FROM emp_device WHERE user_id = ?').bind(u.id).first(); if (od && od.device_id) await setDevStatus(env, u.id, od.device_id, 'replaced'); }
    await env.DB.batch([
        env.DB.prepare("INSERT INTO emp_device (user_id, device_id, status, ts, by_user) VALUES (?, NULL, 'awaiting', ?, ?) ON CONFLICT(user_id) DO UPDATE SET device_id = NULL, status = 'awaiting', ts = excluded.ts, by_user = excluded.by_user").bind(u.id, now(), user.id),
        env.DB.prepare('DELETE FROM session_locks WHERE sid IN (SELECT id FROM sessions WHERE user_id = ?)').bind(u.id),
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
        env.DB.prepare('DELETE FROM emp_device_extra WHERE user_id = ?').bind(u.id),
    ]);
    await recordSecurity(env, 'device_replace_started', `استبدال جهاز ${u.display_name}: لازم تعتمد الجهاز الجديد بنفسك بعد محاولته`);
    return json({ ok: true });
}
async function recordSecurity(env, kind, detail) {
    await env.DB.prepare('INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)')
        .bind(newId(), kind, String(detail || '').slice(0, 200), now()).run();
}

// GET /api/employees (manager+) — employees with their attendance log and adjustment records.
async function handleListEmployees(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const [emps, att, adj] = await env.DB.batch([
        env.DB.prepare('SELECT * FROM employees ORDER BY created_at'),
        env.DB.prepare("SELECT * FROM attendance WHERE employee_id <> 'owner' ORDER BY ts DESC LIMIT 500"),
        env.DB.prepare('SELECT * FROM adjustments ORDER BY ts DESC LIMIT 500'),
    ]);
    return json({
        ok: true,
        employees: emps.results.map(e => ({ id: e.id, name: e.name, phone: e.phone, monthlySalary: e.monthly_salary, active: !!e.active, notes: e.notes, userId: e.user_id, createdAt: e.created_at })),
        attendance: att.results.map(a => ({ id: a.id, employeeId: a.employee_id, action: a.action, ts: a.ts, note: a.note })),
        adjustments: adj.results.map(a => ({ id: a.id, employeeId: a.employee_id, kind: a.kind, amount: a.amount, reason: a.reason, ts: a.ts })),
    });
}

// POST /api/employees (owner) {name, phone?, monthlySalary?, notes?}
async function handleAddEmployee(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    if (!b.name || !String(b.name).trim()) return json({ ok: false, error: 'اكتب اسم الموظف.' }, 400);
    let salary = null;
    if (b.monthlySalary != null && b.monthlySalary !== '') {
        salary = toPiastres(b.monthlySalary);
        if (salary == null || salary < 0) return json({ ok: false, error: 'المرتب لازم يكون رقم صحيح (حد أقصى كسورين).' }, 400);
    }
    await env.DB.prepare('INSERT INTO employees (id, name, phone, monthly_salary, active, notes, created_at) VALUES (?,?,?,?,1,?,?)')
        .bind(newId(), String(b.name).trim(), String(b.phone || '').trim() || null, salary, String(b.notes || '').trim() || null, now()).run();
    return json({ ok: true });
}

// POST /api/employees/update (owner) {id, name?, phone?, monthlySalary?, active?, notes?}
async function handleUpdateEmployee(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const emp = b.id ? await env.DB.prepare('SELECT * FROM employees WHERE id = ?').bind(String(b.id)).first() : null;
    if (!emp) return json({ ok: false, error: 'الموظف ده مش موجود.' }, 404);
    let salary = emp.monthly_salary;
    if (b.monthlySalary !== undefined) {
        salary = (b.monthlySalary == null || b.monthlySalary === '') ? null : toPiastres(b.monthlySalary);
        if (salary == null && b.monthlySalary != null && b.monthlySalary !== '') return json({ ok: false, error: 'المرتب لازم يكون رقم صحيح (حد أقصى كسورين).' }, 400);
    }
    const updates = [];
    if (salary !== emp.monthly_salary) {
        updates.push(env.DB.prepare('INSERT INTO emp_audit (id, employee_id, kind, detail, ts, by_user) VALUES (?,?,?,?,?,?)')
            .bind(newId(), emp.id, 'salary_change', `المرتب: ${emp.monthly_salary == null ? 'بدون' : emp.monthly_salary / 100} → ${salary == null ? 'بدون' : salary / 100}`, now(), user.id));
    }
    if (b.active !== undefined && (b.active ? 1 : 0) !== emp.active) {
        updates.push(env.DB.prepare('INSERT INTO emp_audit (id, employee_id, kind, detail, ts, by_user) VALUES (?,?,?,?,?,?)')
            .bind(newId(), emp.id, b.active ? 'activated' : 'deactivated', b.active ? 'تفعيل الموظف' : 'إيقاف الموظف', now(), user.id));
    }
    updates.push(env.DB.prepare('UPDATE employees SET name = ?, phone = ?, monthly_salary = ?, active = ?, notes = ? WHERE id = ?')
        .bind(b.name ? String(b.name).trim() : emp.name,
            b.phone !== undefined ? (String(b.phone).trim() || null) : emp.phone,
            salary,
            b.active === undefined ? emp.active : (b.active ? 1 : 0),
            b.notes !== undefined ? (String(b.notes).trim() || null) : emp.notes,
            emp.id));
    await env.DB.batch(updates);
    return json({ ok: true });
}

// POST /api/attendance {employeeId, action:'in'|'out', note?} — owner/manager record for anyone;
// a linked employee account records only for itself. Records only: never computes pay.
async function handleAttendance(req, env, user) {
    const err = requireRole(user, CASHIER_OK); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const emp = b.employeeId ? await env.DB.prepare('SELECT * FROM employees WHERE id = ?').bind(String(b.employeeId)).first() : null;
    if (!emp) return json({ ok: false, error: 'اختار الموظف.' }, 400);
    if (!['in', 'out'].includes(b.action)) return json({ ok: false, error: 'الحركة لازم تكون حضور أو انصراف.' }, 400);
    const privileged = MANAGER_UP.includes(user.role);
    if (!privileged && emp.user_id !== user.id) return json({ ok: false, error: 'تقدر تسجل حضورك أنت بس.' }, 403);
    // Same rule as self attendance: the latest in/out row of this employee decides (no cutoff). The row time is always "now", so rows stay in chronological order.
    { const lr = await env.DB.prepare("SELECT action FROM attendance WHERE employee_id = ? AND action IN ('in','out') ORDER BY ts DESC LIMIT 1").bind(emp.id).first(); const la = lr ? lr.action : null;
      if (b.action === 'in' && la === 'in') return json({ ok: false, error: 'الموظف حضوره لسه مفتوح. سجّل الانصراف الأول.' }, 409);
      if (b.action === 'out' && la !== 'in') return json({ ok: false, error: 'مفيش حضور مفتوح. سجّل الحضور الأول.' }, 409); }
    await env.DB.prepare('INSERT INTO attendance (id, employee_id, action, ts, by_user, note) VALUES (?,?,?,?,?,?)')
        .bind(newId(), emp.id, b.action, now(), user.id, String(b.note || '').trim() || null).run();
    return json({ ok: true });
}


// POST /api/adjustments (owner) {employeeId, kind, amount, reason?} — a record, never a payment.
async function handleAddAdjustment(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const emp = b.employeeId ? await env.DB.prepare('SELECT id FROM employees WHERE id = ?').bind(String(b.employeeId)).first() : null;
    if (!emp) return json({ ok: false, error: 'اختار الموظف.' }, 400);
    if (!ADJ_KINDS.includes(b.kind)) return json({ ok: false, error: 'نوع الحركة غير معروف.' }, 400);
    const amount = toPiastres(b.amount);
    if (amount == null || amount <= 0) return json({ ok: false, error: 'اكتب مبلغ صحيح أكبر من صفر.' }, 400);
    await env.DB.prepare('INSERT INTO adjustments (id, employee_id, kind, amount, reason, ts, by_user) VALUES (?,?,?,?,?,?,?)')
        .bind(newId(), emp.id, b.kind, amount, String(b.reason || '').trim() || null, now(), user.id).run();
    return json({ ok: true });
}

// POST /api/writeoffs (manager+) {productId, qty, reason} — reduces stock in one transaction.
// Never a sale: no sales row, no treasury movement, never appears in income totals.
async function handleWriteoff(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const p = b.productId ? await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(String(b.productId)).first() : null;
    if (!p) return json({ ok: false, error: 'اختار المنتج.' }, 400);
    // maintenance-stock parts are allowed (user 01:01): same mechanics, stock only, loss logged by cost, no cash movement.
    const qty = parseQtyFor(p.unit, b.qty);
    if (qty == null || !(qty > 0)) return json({ ok: false, error: `اكتب كمية صحيحة: ${DEC_UNITS.includes(prodUnit(p.unit)) ? 'ينفع كسور لحد 3 خانات' : 'أرقام صحيحة من غير كسور'}.` }, 400);
    if (qty > p.qty) return json({ ok: false, error: 'الكمية دي أكتر من الموجود في المخزون.' }, 400);
    const unitCost = p.cost || 0;
    await env.DB.batch([
        env.DB.prepare('UPDATE products SET qty = ROUND(qty - ?, 3) WHERE id = ? AND qty >= ?').bind(qty, p.id, qty),
        env.DB.prepare('INSERT INTO writeoffs (id, product_id, name, qty, unit_cost, total, reason, ts, by_user, maint) VALUES (?,?,?,?,?,?,?,?,?,?)')
            .bind(newId(), p.id, p.name, qty, unitCost, unitCost * qty, String(b.reason || '').trim() || null, now(), user.id, p.maint ? 1 : 0),
    ]);
    await stockSyncProduct(env, p.id, 'loss', 'تالف/فقد', null, user.id);
    return json({ ok: true });
}

// GET /api/writeoffs (manager+)
async function handleListWriteoffs(req, env, user) {
    const err = requireRole(user, MANAGER_UP); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const rows = await env.DB.prepare('SELECT * FROM writeoffs ORDER BY ts DESC LIMIT 300').all();
    return json({ ok: true, writeoffs: rows.results.map(w => ({ id: w.id, productId: w.product_id, name: w.name, qty: w.qty, unitCost: w.unit_cost, total: w.total, reason: w.reason, ts: w.ts, maint: !!w.maint })) });
}

const EMP_STOP_MS = 3600000; // default when the caller sends no duration
async function handleEmpStop(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const reason = String(b.reason || '').trim().slice(0, 300);
    if (!reason) return json({ ok: false, error: 'اكتب سبب الإيقاف.' }, 400);
    const target = await env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(String(b.userId || '')).first();
    if (!target) return json({ ok: false, error: 'الموظف مش موجود.' }, 404);
    if (target.role === 'owner') return json({ ok: false, error: 'مينفعش توقف صاحب المحل.' }, 400);
    let ms = EMP_STOP_MS;
    if (b.minutes != null && b.minutes !== '') { const mn = Number(b.minutes); if (typeof b.minutes === 'boolean' || !Number.isInteger(mn) || mn < 1 || now() + mn * 60000 > 8.64e15) return json({ ok: false, error: 'اكتب مدة الإيقاف بالدقايق، رقم صحيح 1 أو أكتر.' }, 400); ms = mn * 60000; }
    const t = now();
    await env.DB.prepare('INSERT INTO emp_stops (user_id, reason, until_ts, set_at, by_user) VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET reason=excluded.reason, until_ts=excluded.until_ts, set_at=excluded.set_at, by_user=excluded.by_user').bind(target.id, reason, t + ms, t, user.id).run();
    return json({ ok: true, until: t + ms });
}
async function handleEmpStopClear(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    await env.DB.prepare('DELETE FROM emp_stops WHERE user_id = ?').bind(String(b.userId || '')).run();
    return json({ ok: true });
}

// POST /api/heartbeat — any signed-in user. Truthful: it says when the app was last
// active on a session, never that a person is physically present.
async function handleHeartbeat(req, env, user) {
    await ensureEmpSchema(env);
    if (user.role === 'owner' || (await gateState(env, user)) === 'ok') await recordOpen(env, user);
    const batch = [env.DB.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').bind(now(), user.sid)];
    const dm = (req.headers.get('cookie') || '').match(/bel_dev=([A-Za-z0-9_-]+)/);
    if (dm) batch.push(env.DB.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').bind(now(), await sha256(dm[1])));
    await env.DB.batch(batch);
    return json({ ok: true });
}

// GET /api/presence (owner) — last app activity per user account (not physical presence).
async function handlePresence(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const rows = await env.DB.prepare(
        'SELECT u.id, u.display_name, u.role, MAX(s.last_seen) AS last_seen FROM users u LEFT JOIN sessions s ON s.user_id = u.id AND s.expires_at > ? GROUP BY u.id ORDER BY u.created_at'
    ).bind(now()).all();
    return json({ ok: true, presence: rows.results.map(r => ({ userId: r.id, name: r.display_name, role: r.role, lastSeen: r.last_seen || null })) });
}

// GET /api/devices (owner) — known devices; approval means "this device held valid
// credentials before", not where it is or who holds it.
async function handleListDevices(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const rows = await env.DB.prepare('SELECT d.*, u.display_name FROM devices d LEFT JOIN users u ON u.id = d.user_id ORDER BY d.created_at DESC').all();
    // A device that is still waiting for approval has no user_id on the device row: the employee who
    // tried to sign in from it lives in dev_login. Without this the owner saw a nameless pending
    // device and could not tell whose phone was asking.
    let pending = [];
    try { await ensureDevLogin(env); pending = (await env.DB.prepare('SELECT dl.device_id, dl.user_id, u.display_name FROM dev_login dl JOIN users u ON u.id = dl.user_id').all()).results || []; } catch (e) { }
    const byDev = new Map(pending.map(r => [r.device_id, r]));
    return json({ ok: true, devices: rows.results.map(d => {
        const p = byDev.get(d.id) || null;
        return { id: d.id, label: d.label, userName: d.display_name || (p ? p.display_name : null), userId: d.user_id || (p ? p.user_id : null), approved: !!d.approved, createdAt: d.created_at, lastSeen: d.last_seen };
    }) });
}

// POST /api/devices/approve (owner) {id, userId?} — marks a pending device approved, optionally
// binding it to the account that may use it.
async function handleApproveDevice(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const d = b.id ? await env.DB.prepare('SELECT id FROM devices WHERE id = ?').bind(String(b.id)).first() : null;
    if (!d) return json({ ok: false, error: 'الجهاز ده مش موجود.' }, 404);
    let userId = null;
    if (b.userId) {
        const u = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(String(b.userId)).first();
        if (!u) return json({ ok: false, error: 'الحساب ده مش موجود.' }, 400);
        userId = u.id;
    }
    if (userId) {
        await ensureDevBind(env);
        const eu = await env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(userId).first();
        if (eu && eu.role !== 'owner') {
            const cur = await env.DB.prepare('SELECT status, device_id FROM emp_device WHERE user_id = ?').bind(userId).first();
            if (cur && cur.status === 'bound' && cur.device_id !== d.id) {
                // approving the device the owner is looking at must actually work: with replace it
                // takes the employee's old device out and ends its sessions, exactly like the alert path.
                if (b.replace !== true) return json({ ok: false, needsReplace: true, error: 'الموظف ده مربوط بجهاز تاني. تقدر تستبدل جهازه بالجهاز ده.' }, 409);
                await env.DB.batch([env.DB.prepare('DELETE FROM emp_device_extra WHERE user_id = ?').bind(userId)]);
                await env.DB.batch([env.DB.prepare('DELETE FROM session_locks WHERE sid IN (SELECT id FROM sessions WHERE user_id = ?)').bind(userId), env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId)]);
                await setDevStatus(env, userId, cur.device_id, 'replaced');
            }
            if (!(await env.DB.prepare('SELECT approved FROM devices WHERE id = ? AND approved = 0').bind(d.id).first())) return json({ ok: false, error: 'اعتمد جهاز مستني بس (الموظف لازم يكون جرب يدخل منه).' }, 409);
            const taken = await env.DB.prepare('SELECT user_id FROM emp_device WHERE device_id = ? AND user_id != ?').bind(d.id, userId).first();
            if (taken) return json({ ok: false, error: 'الجهاز ده مربوط بموظف تاني.' }, 409);
            await env.DB.batch([
                env.DB.prepare("INSERT INTO emp_device (user_id, device_id, status, ts, by_user) VALUES (?,?, 'bound', ?, ?) ON CONFLICT(user_id) DO UPDATE SET device_id = excluded.device_id, status = 'bound', ts = excluded.ts, by_user = excluded.by_user").bind(userId, d.id, now(), user.id),
                env.DB.prepare('UPDATE devices SET approved = 1, user_id = ? WHERE id = ?').bind(userId, d.id),
            ]);
            await setDevStatus(env, userId, d.id, 'approved');
            await recordSecurity(env, 'device_bound', 'صاحب المحل اعتمد جهاز موظف');
            return json({ ok: true });
        }
    }
    await env.DB.prepare('UPDATE devices SET approved = 1, user_id = COALESCE(?, user_id) WHERE id = ?').bind(userId, d.id).run();
    return json({ ok: true });
}

// POST /api/devices/delete (owner) {id} — the one delete route for a linked device in every
// edition. The device leaves the list completely and its sessions die with it, so the browser
// that was signed in on it is cut off on its very next request.
async function handleDeleteKnownDevice(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    const d = b.id ? await env.DB.prepare('SELECT id, label FROM devices WHERE id = ?').bind(String(b.id)).first() : null;
    if (!d) return json({ ok: false, error: '\u0627\u0644\u062c\u0647\u0627\u0632 \u062f\u0647 \u0645\u0634 \u0645\u0648\u062c\u0648\u062f.' }, 404);
    await ensureDevBind(env);
    const ex = await env.DB.prepare('SELECT user_id FROM emp_device_extra WHERE device_id = ?').bind(d.id).first();
    const bd = ex ? null : await env.DB.prepare('SELECT user_id FROM emp_device WHERE device_id = ?').bind(d.id).first();
    const stmts = [
        env.DB.prepare('DELETE FROM emp_device_extra WHERE device_id = ?').bind(d.id),
        env.DB.prepare('DELETE FROM session_locks WHERE sid IN (SELECT id FROM sessions WHERE device_id = ?)').bind(d.id),
        env.DB.prepare('DELETE FROM sessions WHERE device_id = ?').bind(d.id),
    ];
    if (bd) {
        stmts.push(env.DB.prepare('DELETE FROM emp_device_extra WHERE user_id = ?').bind(bd.user_id));
        stmts.push(env.DB.prepare("UPDATE emp_device SET device_id = NULL, status = 'awaiting', ts = ?, by_user = ? WHERE user_id = ?").bind(now(), user.id, bd.user_id));
        stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(bd.user_id));
    }
    stmts.push(env.DB.prepare('DELETE FROM devices WHERE id = ?').bind(d.id));
    await env.DB.batch(stmts);
    await recordSecurity(env, 'device_deleted', ('\u0635\u0627\u062d\u0628 \u0627\u0644\u0645\u062d\u0644 \u0645\u0633\u062d \u062c\u0647\u0627\u0632 \u0645\u0646 \u0627\u0644\u0642\u0627\u0626\u0645\u0629: ' + String(d.label || d.id)).slice(0, 200));
    return json({ ok: true, removed: true, removedExtra: !!ex });
}

// GET /api/security-events (owner) — e.g. blocked logins from unapproved devices.
async function handleSecurityEvents(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const rows = await env.DB.prepare('SELECT * FROM security_events ORDER BY ts DESC LIMIT 100').all();
    return json({ ok: true, events: rows.results.map(e => ({ id: e.id, kind: e.kind, detail: e.detail, ts: e.ts })) });
}

// ---------- Web Push (owner security alerts; free, browser-vendor push service) ----------
// Honest limits shown in the UI: delivery goes through the browser vendor's push service
// and is not guaranteed if the browser was force-stopped or battery-restricted; the
// in-app security events list remains the reliable record. Nothing is sent until the
// owner explicitly enables notifications from the security tab.
async function vapidKeys(env) {
    let pub = await env.DB.prepare('SELECT value FROM settings WHERE key = \'vapid_pub\'').first('value');
    let priv = await env.DB.prepare('SELECT value FROM settings WHERE key = \'vapid_priv\'').first('value');
    if (pub && priv) return { pub, priv: JSON.parse(priv) };
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    const privJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    pub = b64url(raw);
    priv = JSON.stringify(privJwk);
    await env.DB.batch([
        env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'vapid_pub\', ?)').bind(pub),
        env.DB.prepare('INSERT INTO settings (key, value) VALUES (\'vapid_priv\', ?)').bind(priv),
    ]);
    return { pub, priv: privJwk };
}
// RFC 8291 (aes128gcm) + VAPID (RFC 8292) push send. Best effort: errors are swallowed
// by callers; a dead subscription (404/410) is removed.
async function sendPush(env, sub, payloadObj) {
    const { pub: vapidPub, priv: vapidPriv } = await vapidKeys(env);
    const url = new URL(sub.endpoint);
    const aud = url.origin;
    const enc = new TextEncoder();
    // VAPID JWT (ES256)
    const header = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = b64url(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:owner@bel.app' })));
    const signingKey = await crypto.subtle.importKey('jwk', vapidPriv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, enc.encode(`${header}.${claims}`));
    const jwt = `${header}.${claims}.${b64url(sig)}`;
    // payload encryption (RFC 8291 aes128gcm; vector-tested in push-vector.test.mjs)
    const body = await encryptPushPayload(sub.p256dh, sub.auth, payloadObj);
    const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
            'content-type': 'application/octet-stream',
            'content-encoding': 'aes128gcm',
            'ttl': '86400',
            'authorization': `vapid t=${jwt}, k=${vapidPub}`,
        },
        body,
    });
    if (res.status === 404 || res.status === 410)
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(sub.id).run();
    return res.status;
}
async function notifyOwner(env, title, bodyText) {
    try {
        const subs = await env.DB.prepare('SELECT * FROM push_subscriptions').all();
        for (const s of subs.results) await sendPush(env, s, { title, body: bodyText });
    } catch { /* best effort: the in-app security events list is the record of truth */ }
}

// GET /api/push/vapid-key (owner) — public key the client subscribes with.
async function handlePushKey(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const { pub } = await vapidKeys(env);
    return json({ ok: true, key: pub });
}
// POST /api/push/subscribe (owner) {endpoint, keys:{p256dh, auth}}
async function handlePushSubscribe(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    if (!b.endpoint || typeof b.endpoint !== 'string' || !b.endpoint.startsWith('https://') || !b.keys || !b.keys.p256dh || !b.keys.auth)
        return json({ ok: false, error: 'بيانات الاشتراك ناقصة.' }, 400);
    await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(b.endpoint.slice(0, 500)).run();
    await env.DB.prepare('INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES (?,?,?,?,?)')
        .bind(newId(), b.endpoint.slice(0, 500), String(b.keys.p256dh).slice(0, 200), String(b.keys.auth).slice(0, 100), now()).run();
    return json({ ok: true });
}
// POST /api/push/unsubscribe (owner) {endpoint}
async function handlePushUnsubscribe(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureEmpSchema(env);
    const b = await req.json().catch(() => ({}));
    if (b.endpoint) await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(String(b.endpoint).slice(0, 500)).run();
    return json({ ok: true });
}

// POST /api/reset (owner only): wipe all business data, keep users/sessions.
async function resetPwCheck(env, pw) {
    const hash = await env.DB.prepare("SELECT value FROM settings WHERE key = 'reset_hash'").first('value');
    const salt = await env.DB.prepare("SELECT value FROM settings WHERE key = 'reset_salt'").first('value');
    if (!hash || !salt) return 'unset';
    return (await pbkdf2(String(pw || ''), salt)) === hash ? 'ok' : 'wrong';
}
// POST /api/reset-password (owner only): set or change the separate password that guards factory reset.
// Stored as a salted PBKDF2 hash. Changing an existing one needs the current one.
async function handleSetResetPassword(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const np = String(b.newPassword || '');
    if (np.length < 6) return json({ ok: false, error: 'باسورد الحذف 6 أحرف أو أكتر.' }, 400);
    const st = await resetPwCheck(env, b.current);
    if (st === 'wrong') return json({ ok: false, error: 'باسورد الحذف الحالي غلط.' }, 403);
    const salt = randomSalt();
    const hash = await pbkdf2(np, salt);
    await env.DB.batch([
        env.DB.prepare("INSERT INTO settings (key, value) VALUES ('reset_salt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(salt),
        env.DB.prepare("INSERT INTO settings (key, value) VALUES ('reset_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(hash),
    ]);
    return json({ ok: true });
}
// POST /api/wipe-data {word}: «مسح البيانات» — ضبط مصنع لصاحب المحل بس.
// بيمسح بيانات الشغل كلها ويسيب حساب المالك والإعدادات والتفعيل وقفل الحساب وسجل الأمان.
const WIPE_WORD = 'eslam';
const WIPE_KEEP = new Set(['users', 'sessions', 'settings', 'totp', 'totp_backup', 'totp_fails', 'bel_guard', 'login_attempts', 'login_events', 'counters', 'devices', 'passkey', 'passkey_chal', 'face_grant', 'user_lock', 'session_locks', 'security_events', 'lock_notice', 'lock_reset_requests', 'push_subscriptions', 'maint_lock']);
async function handleWipeData(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'مسح البيانات لصاحب المحل بس.' }, 403);
    const b = await req.json().catch(() => ({}));
    if (String(b.word || '').trim() !== WIPE_WORD) return json({ ok: false, error: 'كلمة التأكيد غلط. مفيش حاجة اتمسحت.' }, 400);
    const rows = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results.map(r => r.name);
    const targets = rows.filter(n => !WIPE_KEEP.has(n) && !n.startsWith('_cf_') && !n.startsWith('sqlite_'));
    const cleared = {};
    for (const t of targets) {
        try { const c = await env.DB.prepare('SELECT COUNT(*) c FROM "' + t + '"').first('c'); if (c) cleared[t] = c; } catch (e) { }
    }
    const stmts = [env.DB.prepare('PRAGMA defer_foreign_keys = ON')];
    for (const t of targets) stmts.push(env.DB.prepare('DELETE FROM "' + t + '"'));
    stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id <> ?').bind(user.id));
    stmts.push(env.DB.prepare("DELETE FROM users WHERE role <> 'owner'"));
    stmts.push(env.DB.prepare("INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)").bind(newId(), 'wipe_data', 'صاحب المحل مسح كل بيانات الشغل (ضبط مصنع)', now()));
    await env.DB.batch(stmts);
    // المحل الجديد بيبدأ بمخزن رئيسي واحد، زي أول تفعيل.
    try { await env.DB.prepare("INSERT OR IGNORE INTO warehouses (id, name, is_default, active, created_at) VALUES ('wh-main', 'المخزن الرئيسي', 1, 1, ?)").bind(now()).run(); } catch (e) { }
    const left = {};
    for (const t of WIPE_KEEP) { try { const c = await env.DB.prepare('SELECT COUNT(*) c FROM "' + t + '"').first('c'); if (c) left[t] = c; } catch (e) { } }
    return json({ ok: true, cleared, kept: Array.from(WIPE_KEEP), usersLeft: left.users || 0 });
}
// POST /api/wipe-movements {word}: «تصفير كل الحركات» — يمسح الحركات بس.
// بيسيب المنتجات والعملاء والموردين وطرق الدفع والإعدادات والمستخدمين زي ما هما.
// كلمة سر «مسح جميع البيانات» متخزنة كـSHA-256 بس — مفيش نص صريح في الكود، ومفيش لوج.
const WIPE_PASS_SHA = '5326690eab3b566417f229ddb0e8fde34e5763ab8511454e451cba30eb0fab37';
async function sha256Hex(t) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(t || '')));
    return Array.from(new Uint8Array(d)).map(x => x.toString(16).padStart(2, '0')).join('');
}
const WIPE_MOVE_TABLES = ['maint_sale_returns', 'maint_sales', 'repair_adj', 'repair_return_parts', 'repair_returns', 'repair_work', 'repair_parts', 'repairs', 'repair_images',
    'payments', 'debts', 'sale_refunds', 'sale_returns', 'sales', 'purchase_lines', 'purchases', 'services', 'expenses',
    'cash_moves', 'box_moves', 'wallet_transfers', 'maint_funds', 'advance_repayments', 'advances', 'svc_ops', 'dept_links', 'return_log',
    'supplier_payments', 'supplier_old_debts', 'supplier_credit', 'inst_plans', 'inst_fees', 'inst_payments'];
async function handleWipeMovements(req, env, user) {
    if (user.role !== 'owner') return json({ ok: false, error: 'التصفير لصاحب المحل بس.' }, 403);
    const b = await req.json().catch(() => ({}));
    if (!b.pass || (await sha256Hex(b.pass)) !== WIPE_PASS_SHA) return json({ ok: false, error: 'كلمة السر غلط. مفيش حاجة اتمسحت.' }, 400);
    const have = new Set((await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results.map(r => r.name));
    const targets = WIPE_MOVE_TABLES.filter(t => have.has(t));
    const cleared = {};
    for (const t of targets) { try { const c = await env.DB.prepare('SELECT COUNT(*) c FROM "' + t + '"').first('c'); if (c) cleared[t] = c; } catch (e) { } }
    const stmts = [env.DB.prepare('PRAGMA defer_foreign_keys = ON')];
    for (const t of targets) stmts.push(env.DB.prepare('DELETE FROM "' + t + '"'));
    // الأرصدة الافتتاحية بتتصفّر كمان عشان الخزنة والمحافظ تبدأ من صفر
    for (const k of ['open_cash', 'open_vodafone']) stmts.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, '0') ON CONFLICT(key) DO UPDATE SET value = '0'").bind(k));
    stmts.push(env.DB.prepare('INSERT INTO security_events (id, kind, detail, ts) VALUES (?,?,?,?)').bind(newId(), 'wipe_movements', 'صاحب المحل صفّر كل الحركات (المنتجات والعملاء والإعدادات زي ما هي)', now()));
    await env.DB.batch(stmts);
    return json({ ok: true, cleared, tables: targets.length });
}
async function handleReset(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    await ensureSaleNos(env); await ensureEmpSchema(env); await ensureSupplierSchema(env); await ensureTasksSchema(env); await ensureRepairs(env);
    const rb = await req.json().catch(() => ({}));
    const st = await resetPwCheck(env, rb.resetPassword);
    if (st === 'unset') return json({ ok: false, error: 'حدد باسورد الحذف الأول من الإعدادات المتقدمة.' }, 403);
    if (st === 'wrong') { await recordSecurity(env, 'reset_denied', 'wrong reset password'); return json({ ok: false, error: 'باسورد الحذف غلط.' }, 403); }
    await env.DB.batch([
        env.DB.prepare('DELETE FROM repair_parts'),
        env.DB.prepare('DELETE FROM repair_work'),
        env.DB.prepare('DELETE FROM repair_return_parts'),
        env.DB.prepare('DELETE FROM repair_returns'),
        env.DB.prepare('DELETE FROM maint_sale_returns'),
        env.DB.prepare('DELETE FROM maint_sales'),
        env.DB.prepare('DELETE FROM repairs'),
        env.DB.prepare('DELETE FROM payments'),
        env.DB.prepare('DELETE FROM debts'),
        env.DB.prepare('DELETE FROM sale_refunds'),
        env.DB.prepare('DELETE FROM sales'),
        env.DB.prepare("DELETE FROM counters WHERE name = 'es'"),
        env.DB.prepare('DELETE FROM purchase_lines'),
        env.DB.prepare('DELETE FROM purchases'),
        env.DB.prepare('DELETE FROM services'),
        env.DB.prepare('DELETE FROM expenses'),
        env.DB.prepare('DELETE FROM products'),
        env.DB.prepare('DELETE FROM parties'),
        env.DB.prepare('DELETE FROM categories'),
        env.DB.prepare('DELETE FROM attendance'),
        env.DB.prepare('DELETE FROM adjustments'),
        env.DB.prepare('DELETE FROM writeoffs'),
        env.DB.prepare('DELETE FROM employees'),
        env.DB.prepare('DELETE FROM cash_moves'),
        env.DB.prepare('DELETE FROM box_moves'),
        env.DB.prepare('DELETE FROM maint_funds'),
        env.DB.prepare('DELETE FROM advance_repayments'),
        env.DB.prepare('DELETE FROM advances'),
        env.DB.prepare('DELETE FROM emp_audit'),
        env.DB.prepare('DELETE FROM svc_ops'),
        env.DB.prepare('DELETE FROM dept_links'),
        env.DB.prepare('DELETE FROM supplier_payments'),
        env.DB.prepare('DELETE FROM supplier_old_debts'),
        env.DB.prepare('DELETE FROM supplier_credit'),
        env.DB.prepare('DELETE FROM task_done'),
        env.DB.prepare('DELETE FROM tasks'),
        env.DB.prepare("DELETE FROM settings WHERE key IN ('open_cash','open_vodafone','opening_locked_cash','opening_locked_vod')"),
    ]);
    // Optional (explicit flag): also remove every non-owner staff account with its sessions and
    // devices. The owner account, owner sessions, security log and reset password always stay.
    if (rb.removeStaff === true) {
        await env.DB.batch([
            env.DB.prepare("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role != 'owner')"),
            env.DB.prepare("DELETE FROM devices WHERE user_id IN (SELECT id FROM users WHERE role != 'owner')"),
            env.DB.prepare("DELETE FROM users WHERE role != 'owner'"),
        ]);
    }
    return json({ ok: true });
}


// ---------- complete backup (v2) ----------
// Raw table dump of every business table, so nothing is dropped when new columns are added.
// Deliberate exclusions (documented in the file under "excluded"): accounts and passwords
// (users, sessions, devices, security_events), push subscriptions, and settings that are
// secrets or security switches (reset_*, wa_*, device_lock). Restore re-points every
// "created by" reference to the account that runs the import.
const BK_TABLES = ['products', 'product_images', 'repair_images', 'categories', 'parties', 'repairs', 'repair_parts', 'repair_work', 'repair_returns', 'repair_return_parts', 'repair_adj', 'maint_sales', 'maint_sale_returns', 'purchases', 'purchase_lines', 'sales', 'sale_refunds', 'sale_returns', 'debts', 'payments',
    'services', 'expenses', 'cash_moves', 'box_moves', 'wallet_transfers', 'maint_funds', 'advances', 'advance_repayments', 'svc_ops', 'dept_links', 'return_log', 'employees', 'attendance', 'adjustments', 'writeoffs', 'emp_audit', 'supplier_credit', 'supplier_payments', 'supplier_old_debts', 'tasks', 'task_done', 'login_events', 'absence_exceptions', 'absence_marks', 'absence_rest'];
const BK_DELETE_ORDER = ['maint_sale_returns', 'maint_sales', 'repair_adj', 'repair_return_parts', 'repair_returns', 'repair_work', 'repair_parts', 'repairs', 'payments', 'debts', 'sale_refunds', 'sale_returns', 'sales', 'purchase_lines', 'purchases', 'services', 'expenses', 'products', 'parties', 'categories', 'cash_moves', 'box_moves', 'wallet_transfers', 'maint_funds',
    'advance_repayments', 'advances', 'svc_ops', 'dept_links', 'product_images', 'repair_images', 'return_log', 'employees', 'attendance', 'adjustments', 'writeoffs', 'emp_audit', 'supplier_payments', 'supplier_old_debts', 'supplier_credit', 'task_done', 'tasks', 'login_events', 'absence_exceptions', 'absence_marks'];
const BK_USER_COLS = new Set(['created_by', 'by_user']);
const bkSettingOk = (k) => !(/^(reset_|wa_)/.test(k) || k === 'device_lock' || /token|secret|vapid|push/i.test(k));
async function bkEnsure(env) {
    await ensureEmpSchema(env); await ensureWorkSchema(env); await ensureSupplierSchema(env); await ensureTasksSchema(env); await ensureProdCols(env); await ensureImgTable(env); await ensureReturnLog(env); await ensureSalesSchema(env); await ensureRepairs(env);
}
// GET /api/backup (owner or manager): the full backup file.
async function handleBackup(req, env, user) {
    const err = requireRole(user, ['owner', 'manager']); if (err) return json({ ok: false, error: err }, 403);
    await bkEnsure(env); await ensureSaleNos(env);
    const tables = {};
    for (const t of BK_TABLES) tables[t] = (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results;
    const st = (await env.DB.prepare('SELECT key, value FROM settings').all()).results.filter(r => bkSettingOk(r.key));
    return json({ ok: true, format: 'bel-backup', version: 2, exportedAt: now(), tables, settings: st,
        excluded: ['users', 'sessions', 'devices', 'security_events', 'push_subscriptions', 'settings: reset_*, wa_*, device_lock'] });
}
// Imported invoice numbers must stay unambiguous: every line of one invoice carries the same positive integer (or none), and two different invoices never share a number.
// Returns an error text for the first conflict (the whole import is then refused before anything is written), or null.
const SALE_NO_ERR = 'الملف فيه أرقام فواتير متعارضة (فاتورتين بنفس الرقم، أو أصناف فاتورة واحدة بأرقام مختلفة أو رقم مش صحيح). النسخة ما رجعتش ولم يتغير شيء.';
function saleNosConflict(items) {
    const byKey = new Map(), owner = new Map();
    for (const { key, no } of items) {
        if (no !== null && no !== undefined && !(Number.isInteger(no) && no > 0)) return SALE_NO_ERR;
        const v = no === undefined ? null : no;
        if (byKey.has(key)) { if (byKey.get(key) !== v) return SALE_NO_ERR; } else byKey.set(key, v);
    }
    for (const [key, v] of byKey) { if (v === null) continue; if (owner.has(v) && owner.get(v) !== key) return SALE_NO_ERR; owner.set(v, key); }
    return null;
}
async function bkImport(env, user, s) {
    const T = s.tables;
    if (!T || typeof T !== 'object' || !Array.isArray(T.products) || !Array.isArray(T.sales) || !Array.isArray(T.purchases) || !Array.isArray(s.settings)) {
        return json({ ok: false, error: 'الملف ده مش نسخة احتياطية صحيحة.' }, 400);
    }
    { const bad = saleNosConflict(T.sales.map(x => ({ key: String((x && (x.invoice_id || x.id)) || ''), no: x && x.inv_no == null ? null : (typeof x.inv_no === 'number' ? x.inv_no : NaN) }))); if (bad) return json({ ok: false, error: bad }, 400); }
    await bkEnsure(env); await ensureSaleNos(env);
    if (!Array.isArray(T.repairs) && !(await repairPartsKeptOk(env, new Set(T.products.map(p => String(p.id)))))) return json({ ok: false, error: REPAIR_PARTS_BLOCK }, 400);
    // An older backup has no repairs: keep the current repair requests instead of silently wiping them.
    const batch = BK_DELETE_ORDER.filter(t => (t !== 'login_events' || Array.isArray(T.login_events)) && ((t !== 'repairs' && t !== 'repair_parts' && t !== 'repair_work' && t !== 'repair_returns' && t !== 'repair_return_parts' && t !== 'repair_adj') || Array.isArray(T.repairs))).map(t => env.DB.prepare(`DELETE FROM ${t}`));
    try {
        const bkUids = new Set((await env.DB.prepare('SELECT id FROM users').all()).results.map(u => u.id));
        for (const t of BK_TABLES) {
            const rows = T[t]; if (rows === undefined) continue;
            if (!Array.isArray(rows)) throw new Error('rows');
            const info = (await env.DB.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS dv FROM pragma_table_info('${t}')`).all()).results;
            const byName = new Map(info.map(c => [c.name, c]));
            for (const row of rows) {
                if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('row');
                if ((t === 'task_done' || t === 'login_events') && !bkUids.has(row.user_id)) continue;
                const cols = [], vals = [];
                for (const [k, v] of Object.entries(row)) {
                    const c = byName.get(k); if (!c) continue;
                    let x = v;
                    if (BK_USER_COLS.has(k)) x = user.id;
                    else if (t === 'tasks' && k === 'assignee') x = (x === '*' || bkUids.has(x)) ? x : '*';
                    else if (t === 'tasks' && k === 'done_by') x = bkUids.has(x) ? x : null;
                    else if (t === 'employees' && k === 'user_id') x = null;
                    else if (t === 'return_log' && k === 'user_id') x = user.id;
                    else if (x === undefined) continue;
                    else if (x !== null && /INT/i.test(c.type)) { const n = Number(x); if (!Number.isFinite(n) || (typeof x !== 'number' && typeof x !== 'string')) throw new Error('int ' + t + '.' + k); x = Math.round(n); }
                    else if (x !== null) { if (typeof x === 'object') throw new Error('text'); x = String(x); }
                    if (x === null && c.nn && c.dv == null) throw new Error('null ' + t + '.' + k);
                    cols.push(k); vals.push(x);
                }
                if (!cols.length) throw new Error('empty');
                if (t === 'repair_images' && !(typeof row.data === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(row.data) && row.data.length <= 90000)) throw new Error('image');
                if (t === 'product_images' && !(typeof row.data === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(row.data) && row.data.length <= 80000)) throw new Error('image');
                batch.push(env.DB.prepare(`INSERT INTO ${t} (${cols.map(c => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...vals));
            }
        }
        for (const r of s.settings) {
            if (!r || typeof r.key !== 'string' || !bkSettingOk(r.key)) continue;
            batch.push(env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(r.key, String(r.value)));
        }
    } catch (e) {
        return json({ ok: false, error: 'في خانة في الملف مش مظبوطة، النسخة ما رجعتش.' }, 400);
    }
    try { await env.DB.batch(batch); } catch (e) { return json({ ok: false, error: 'النسخة ما رجعتش (فيها بيانات متعارضة)، ولم يتغير شيء.' }, 400); }
    return json({ ok: true });
}

// POST /api/import (owner only): restore a full backup produced by the app's export.
// Validates the exported snapshot shape, then wipes and re-inserts everything in one
// D1 batch transaction (all-or-nothing: a failed statement rolls the whole restore back).
// Restoring an older file replaces products but keeps current repairs; their used-part lines must still point at products in the file.
async function repairPartsKeptOk(env, incomingIds) {
    await ensureRepairs(env);
    const rows = (await env.DB.prepare('SELECT DISTINCT product_id FROM repair_parts').all()).results;
    return rows.every(r => incomingIds.has(String(r.product_id)));
}
const REPAIR_PARTS_BLOCK = 'فيه قطع صيانة مستخدمة في طلبات صيانة، والملف ده مفيهوش القطع دي. النسخة ما رجعتش ولم يتغير شيء.';
async function handleImport(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    const s = await req.json().catch(() => null);
    if (s && s.format === 'bel-backup' && s.version === 2) return await bkImport(env, user, s);
    if (!s || !Array.isArray(s.products) || !Array.isArray(s.sales) || !Array.isArray(s.purchases) || !s.settings) {
        return json({ ok: false, error: 'الملف ده مش نسخة احتياطية صحيحة.' }, 400);
    }
    if (!(await repairPartsKeptOk(env, new Set([...s.products, ...(Array.isArray(s.maintProducts) ? s.maintProducts : [])].map(p => String(p.id)))))) return json({ ok: false, error: REPAIR_PARTS_BLOCK }, 400);
    {   // Reject clearly (before touching anything) a file whose purchase lines point at a missing product or the wrong kind of product.
        const saleIds = new Set(s.products.map(p => String(p.id))), partIds = new Set((Array.isArray(s.maintProducts) ? s.maintProducts : []).map(p => String(p.id)));
        for (const pu of s.purchases) for (const l of (Array.isArray(pu && pu.lines) ? pu.lines : [])) {
            const id = String(l.productId);
            const ok = pu.maint ? partIds.has(id) : saleIds.has(id);
            if (!ok) return json({ ok: false, error: 'الملف فيه فاتورة مشتريات بتشير لصنف مش موجود أو من نوع تاني (صيانة/عادي)، النسخة ما رجعتش ولم يتغير شيء.' }, 400);
        }
    }
    { const bad = saleNosConflict(s.sales.map(x => ({ key: String((x && (x.invoiceId || x.id)) || ''), no: x && x.invNo == null ? null : (typeof x.invNo === 'number' ? x.invNo : NaN) }))); if (bad) return json({ ok: false, error: bad }, 400); }
    await ensureEmpSchema(env); await ensureSaleNos(env); await ensurePurchaseNos(env); await ensureReturnNos(env); await ensureProdCols(env); await ensureRepairs(env); try { await env.DB.prepare('ALTER TABLE wallet_transfers ADD COLUMN invoice_id TEXT').run(); } catch (e) {}
    const batch = ['maint_sales', 'payments', 'debts', 'sale_refunds', 'sale_returns', 'sales', 'purchase_lines', 'purchases', 'services', 'expenses', 'products', 'parties', 'categories', 'cash_moves', 'box_moves', 'wallet_transfers', 'maint_funds', 'advance_repayments', 'advances', 'svc_ops', 'dept_links']
        .map(t => env.DB.prepare(`DELETE FROM ${t}`));
    const int = (v) => Math.round(Number(v) || 0);
    const pz = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : null; };
    try {
        // A v1 file made from app state carries maintenance parts in maintProducts (state.products holds sale products only).
        const v1Parts = Array.isArray(s.maintProducts) ? s.maintProducts : [];
        for (const [p, isMaint] of [...s.products.map(x => [x, 0]), ...v1Parts.map(x => [x, 1])]) {
            batch.push(env.DB.prepare('INSERT INTO products (id, name, category, barcode, qty, cost, price, low_at, created_at, maint) VALUES (?,?,?,?,?,?,?,?,?,?)')
                .bind(String(p.id), String(p.name || ''), String(p.category || 'عام'), p.barcode ? String(p.barcode) : '', int(p.qty), pz(p.cost) ?? 0, pz(p.price) ?? 0,
                    p.lowAt == null ? null : int(p.lowAt), int(p.createdAt) || now(), isMaint));
        }
        for (const x of s.sales) {
            batch.push(env.DB.prepare('INSERT INTO sales (id, product_id, name, qty, price, cost, cost_unknown, total, customer, method, returned_qty, created_by, ts, inv_no, invoice_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
                .bind(String(x.id), x.productId ? String(x.productId) : null, String(x.name || ''), int(x.qty), pz(x.price) ?? 0, pz(x.cost) ?? 0, x.costUnknown ? 1 : 0,
                    pz(x.total) ?? 0, String(x.customer || ''), ['cash', 'vodafone', 'credit'].includes(x.method) ? x.method : 'cash', int(x.returnedQty), String(user.id), int(x.ts) || now(), Number.isInteger(x.invNo) && x.invNo > 0 ? x.invNo : null, x.invoiceId ? String(x.invoiceId) : null));
            for (const r of (x.refunds || [])) {
                batch.push(env.DB.prepare('INSERT INTO sale_refunds (id, sale_id, qty, amount, wallet, ts) VALUES (?,?,?,?,?,?)')
                    .bind(newId(), String(x.id), int(r.qty), pz(r.amount) ?? 0, ['cash', 'vodafone', 'credit'].includes(r.wallet) ? r.wallet : 'cash', int(r.ts) || now()));
            }
        }
        for (const p of s.purchases) {
            batch.push(env.DB.prepare('INSERT INTO purchases (id, supplier, ts, inv_no) VALUES (?,?,?,?)').bind(String(p.id), String(p.supplier || 'مورد'), int(p.ts) || now(), p.inv_no == null ? null : int(p.inv_no)));
            (p.lines || []).forEach((l, i) => batch.push(env.DB.prepare('INSERT INTO purchase_lines (purchase_id, line_index, product_id, name, qty, cost, total, returned) VALUES (?,?,?,?,?,?,?,?)')
                .bind(String(p.id), i, l.productId ? String(l.productId) : null, String(l.name || ''), int(l.qty), pz(l.cost) ?? 0, pz(l.total) ?? 0, l.returned ? 1 : 0)));
        }
        for (const x of (s.services || [])) {
            batch.push(env.DB.prepare('INSERT INTO services (id, descr, customer, price, done, ts, cost) VALUES (?,?,?,?,?,?,?)')
                .bind(String(x.id), String(x.desc || ''), String(x.customer || ''), pz(x.price) ?? 0, x.done ? 1 : 0, int(x.ts) || now(), Math.max(0, pz(x.cost) ?? 0)));
        }
        for (const x of (s.expenses || [])) {
            batch.push(env.DB.prepare('INSERT INTO expenses (id, label, amount, ts) VALUES (?,?,?,?)')
                .bind(String(x.id), String(x.label || ''), pz(x.amount) ?? 0, int(x.ts) || now()));
        }
        for (const x of (s.advances || [])) {
            if (!['employee', 'manager', 'other'].includes(x.kind)) continue;
            batch.push(env.DB.prepare('INSERT INTO advances (id, kind, person, employee_id, amount, note, ts, by_user, adj_id) VALUES (?,?,?,?,?,?,?,?,NULL)')
                .bind(String(x.id), x.kind, String(x.person || '').slice(0, 60), x.employeeId ? String(x.employeeId) : null, Math.max(1, pz(x.amount) ?? 1), String(x.note || '').slice(0, 120), int(x.ts) || now(), user.id));
            for (const r of (x.repayments || [])) batch.push(env.DB.prepare('INSERT INTO advance_repayments (id, advance_id, amount, ts, by_user) VALUES (?,?,?,?,?)')
                .bind(String(r.id), String(x.id), Math.max(1, pz(r.amount) ?? 1), int(r.ts) || now(), user.id));
        }
        for (const x of (s.svc || [])) {
            if (!['fawry_open', 'fawry_cash_open', 'fawry_settle_out', 'cash_open', 'wallet_open', 'card_sale', 'rep_fund', 'rep_repay', 'vf_to_fawry', 'vf_withdraw', 'vf_deposit', 'vf_buy', 'vf_settle', 'tr_send', 'ip_send', 'ip_recv', 'ip_buy', 'ip_settle', 'ip_pays_shop', 'ip_to_vf', 'own_fund', 'own_take', 'rep_offer', 'machine_fund', 'settle_main_pays', 'settle_dept_pays'].includes(x.kind)) continue;
            batch.push(env.DB.prepare('INSERT INTO svc_ops (id, kind, name, amount, cost, fee, note, ts, by_user, extra) VALUES (?,?,?,?,?,?,?,?,?,?)')
                .bind(String(x.id), x.kind, String(x.name || '').slice(0, 80), Math.max(1, pz(x.amount) ?? 1), Math.max(0, pz(x.cost) ?? 0), Math.max(0, pz(x.fee) ?? 0), String(x.note || '').slice(0, 120), int(x.ts) || now(), user.id, x.extra ? String(x.extra).slice(0, 200) : null));
        }
        for (const x of (s.deptLinks || [])) if (['sale', 'purchase', 'payment'].includes(x.kind) && ['drawer', 'wallet', 'ip', 'ipname'].includes(x.account)) batch.push(env.DB.prepare('INSERT OR IGNORE INTO dept_links (ref_kind, ref_id, account, ts) VALUES (?,?,?,?)').bind(x.kind, String(x.id), x.account, now()));
        for (const x of (s.walletTransfers || [])) if (WALLET_ACCOUNTS.includes(x.account)) batch.push(env.DB.prepare('INSERT INTO wallet_transfers (id, account, amount, note, invoice_id, ts, by_user) VALUES (?,?,?,?,?,?,?)').bind(String(x.id), x.account, Math.max(1, pz(x.amount) ?? 1), String(x.note || '').slice(0, 120), String(x.invoiceId || '').slice(0, 60) || null, int(x.ts) || now(), user.id));
        for (const x of (s.maintFunds || [])) batch.push(env.DB.prepare('INSERT INTO maint_funds (id, amount, note, ts, by_user) VALUES (?,?,?,?,?)').bind(String(x.id), Math.max(1, pz(x.amount) ?? 1), String(x.note || '').slice(0, 120), int(x.ts) || now(), user.id));
        for (const x of (s.cashIns || [])) {
            batch.push(env.DB.prepare('INSERT INTO cash_moves (id, wallet, amount, note, ts, by_user) VALUES (?,?,?,?,?,?)')
                .bind(String(x.id), x.wallet === 'vodafone' ? 'vodafone' : 'cash', Math.max(1, pz(x.amount) ?? 1), String(x.note || '').slice(0, 120), int(x.ts) || now(), user.id));
        }
        for (const x of (s.boxMoves || [])) {
            if (!['main', 'wallets'].includes(x.box) || !['deposit', 'withdraw'].includes(x.kind)) continue;
            batch.push(env.DB.prepare('INSERT INTO box_moves (id, box, kind, amount, note, ts, by_user) VALUES (?,?,?,?,?,?,?)')
                .bind(String(x.id), x.box, x.kind, Math.max(1, pz(x.amount) ?? 1), String(x.note || '').slice(0, 300), int(x.ts) || now(), user.id));
        }
        for (const d of (s.debts || [])) {
            batch.push(env.DB.prepare('INSERT INTO debts (id, customer, total, paid, sale_id, ts) VALUES (?,?,?,?,?,?)')
                .bind(String(d.id), String(d.customer || ''), pz(d.total) ?? 0, pz(d.paid) ?? 0, d.saleId ? String(d.saleId) : null, int(d.ts) || now()));
        }
        for (const p of (s.payments || [])) {
            batch.push(env.DB.prepare("INSERT INTO payments (id, debt_id, customer, amount, kind, ts, wallet, sale_id) VALUES (?,?,?,?,?,?,?,?)")
                .bind(String(p.id), p.debtId ? String(p.debtId) : null, String(p.customer || ''), pz(p.amount) ?? 0, (pz(p.amount) ?? 0) < 0 ? 'refund' : 'payment', int(p.ts) || now(), p.wallet === 'vodafone' ? 'vodafone' : null, p.saleId ? String(p.saleId) : null));
        }
        await ensureSalesSchema(env);
        batch.push(env.DB.prepare('UPDATE payments SET sale_id = (SELECT d.sale_id FROM debts d WHERE d.id = payments.debt_id) WHERE sale_id IS NULL AND debt_id IS NOT NULL'));
        for (const r of (Array.isArray(s.saleReturns) ? s.saleReturns : [])) {
            batch.push(env.DB.prepare('INSERT INTO sale_returns (id, sale_id, qty, amount, ts, credit) VALUES (?,?,?,?,?,?)').bind(newId(), String(r.saleId), int(r.qty), pz(r.amount) ?? 0, int(r.ts) || now(), r.credit ? 1 : 0));
        }
        if (s.settings.currency != null) batch.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('currency', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(s.settings.currency)));
        if (s.settings.lowAt != null) batch.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('low_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(Math.max(1, int(s.settings.lowAt) || 3))));
        if (s.settings.footer != null) batch.push(env.DB.prepare("INSERT INTO settings (key, value) VALUES ('footer', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(s.settings.footer)));
        for (const c of (s.customers || [])) batch.push(env.DB.prepare('INSERT OR IGNORE INTO parties (id, kind, name, created_at) VALUES (?,?,?,?)').bind(String(c.id || newId()), 'customer', String(c.name || ''), int(c.createdAt) || now()));
        for (const c of (s.suppliers || [])) batch.push(env.DB.prepare('INSERT OR IGNORE INTO parties (id, kind, name, created_at) VALUES (?,?,?,?)').bind(String(c.id || newId()), 'supplier', String(c.name || ''), int(c.createdAt) || now()));
    } catch (e) {
        return json({ ok: false, error: 'في خانة في الملف مش مظبوطة، النسخة ما رجعتش.' }, 400);
    }
    await env.DB.batch(batch);
    return json({ ok: true });
}

// GET /api/users (owner only): list accounts. POST /api/users (owner only): create one.
async function handleListUsers(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    const rows = await env.DB.prepare('SELECT id, phone, role, display_name, created_at FROM users ORDER BY created_at').all();
    return json({ ok: true, users: rows.results.map(u => ({ id: u.id, phone: u.phone, role: u.role, name: u.display_name, createdAt: u.created_at })) });
}
async function handleCreateUser(req, env, user) {
    const err = requireRole(user, ['owner']); if (err) return json({ ok: false, error: err }, 403);
    const b = await req.json().catch(() => ({}));
    const role = ['manager', 'cashier', 'custom'].includes(b.role) ? b.role : null;
    if (!role) return json({ ok: false, error: 'اختار صلاحية: مدير أو كاشير أو مخصص.' }, 400);
    if (!b.name || !String(b.name).trim() || !b.phone || !String(b.phone).trim() || !b.password || String(b.password).length < 6)
        return json({ ok: false, error: 'اكتب الاسم ورقم الهاتف وكلمة مرور 6 أحرف أو أكتر.' }, 400);
    const exists = await env.DB.prepare('SELECT id FROM users WHERE phone = ?').bind(String(b.phone).trim()).first();
    if (exists) return json({ ok: false, error: 'رقم الهاتف ده متسجل قبل كده.' }, 409);
    const salt = randomSalt();
    await env.DB.prepare('INSERT INTO users (id, phone, pass_hash, salt, role, display_name, created_at) VALUES (?,?,?,?,?,?,?)')
        .bind(newId(), String(b.phone).trim(), await pbkdf2(String(b.password), salt), salt, role, String(b.name).trim(), now()).run();
    await ensureEmpSchema(env); await linkEmployees(env);
    return json({ ok: true });
}

// POST /api/password — change your own password; verifies the current one, kills other sessions.
async function handleChangePassword(req, env, user) {
    if (!user.pass_hash) return json({ ok: false, error: 'باسورد صاحب المحل بيتظبط من لوحة الترخيص، ومش بيتغير من هنا.' }, 403);
    const b = await req.json().catch(() => ({}));
    if (!b.current || !b.next) return json({ ok: false, error: 'اكتب كلمة المرور الحالية والجديدة.' }, 400);
    if (String(b.next).length < 6) return json({ ok: false, error: 'كلمة المرور الجديدة 6 أحرف أو أكتر.' }, 400);
    const hash = await pbkdf2(String(b.current), user.salt);
    if (hash !== user.pass_hash) return json({ ok: false, error: 'كلمة المرور الحالية غلط.' }, 401);
    const salt = randomSalt();
    await env.DB.batch([
        env.DB.prepare('UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?').bind(await pbkdf2(String(b.next), salt), salt, user.id),
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').bind(user.id, user.sid),
    ]);
    return json({ ok: true });
}

// ---------- router ----------
const SEC_HEADERS = {
    'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
    'strict-transport-security': 'max-age=15552000', 'content-security-policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
    'permissions-policy': 'camera=(self), microphone=(), geolocation=()',
};
function withSec(res) {
    const r = new Response(res.body, res);
    for (const [k, v] of Object.entries(SEC_HEADERS)) r.headers.set(k, v);
    return r;
}
// Public invoice page: shows one sales/purchase invoice by its printed ref (ES../MA../#......).
// Exact match only - no search, no listing, no links into the system.
async function publicInvoice(env, path) {
    const H = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const money = (n) => { const e = n / 100; return (Number.isInteger(e) ? String(e) : e.toFixed(2)) + ' \u062c.\u0645'; };
    const dtf = new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const tmf = new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit' });
    const ref = decodeURIComponent(path.slice(3)).trim().toUpperCase().replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 1632));
    const st = {};
    for (const k of ['shop_name', 'shop_phone', 'shop_address']) {
        const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(k).first();
        st[k] = r ? r.value : '';
    }
    let kind = '', rows = [], head = null, refShown = ref;
    const sm = ref.match(/^ES0*(\d+)$/), mm = ref.match(/^MA0*(\d+)$/), hm = ref.match(/^#([0-9A-F]{6})$/);
    if (sm) {
        rows = (await env.DB.prepare('SELECT * FROM sales WHERE inv_no = ? ORDER BY ts, id').bind(parseInt(sm[1], 10)).all()).results;
        if (rows.length) kind = 'sale';
    } else if (mm) {
        head = await env.DB.prepare('SELECT * FROM purchases WHERE inv_no = ?').bind(parseInt(mm[1], 10)).first();
        if (head) { kind = 'purchase'; rows = (await env.DB.prepare('SELECT * FROM purchase_lines WHERE purchase_id = ? ORDER BY line_index').bind(head.id).all()).results; }
    } else if (hm) {
        rows = (await env.DB.prepare('SELECT * FROM sales WHERE inv_no IS NULL AND UPPER(SUBSTR(COALESCE(invoice_id, id), -6)) = ?').bind(hm[1]).all()).results;
        if (rows.length) kind = 'sale';
        else {
            head = await env.DB.prepare('SELECT * FROM purchases WHERE inv_no IS NULL AND UPPER(SUBSTR(id, -6)) = ?').bind(hm[1]).first();
            if (head) { kind = 'purchase'; rows = (await env.DB.prepare('SELECT * FROM purchase_lines WHERE purchase_id = ? ORDER BY line_index').bind(head.id).all()).results; }
        }
    }
    const notFound = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sho</title></head><body style="font-family:sans-serif;text-align:center;padding:60px 20px"><p>الفاتورة دي مش موجودة.</p></body></html>';
    if (!kind) return new Response(notFound, { status: 404, headers: H });
    let title = '', dateLine = '', partyLabel = '', party = '', total = 0, method = '', rem = 0, trows = '';
    if (kind === 'sale') {
        head = rows[0];
        title = 'فاتورة بيع';
        dateLine = dtf.format(head.ts) + '، ' + tmf.format(head.ts);
        partyLabel = 'العميل';
        party = head.customer && head.customer !== 'زبون نقدي' ? head.customer : '';
        method = head.method === 'credit' ? 'آجل' : head.method === 'vodafone' ? 'فودافون كاش' : 'نقدي';
        for (const s of rows) {
            const netQty = s.qty - s.returned_qty;
            total += netQty * s.price;
            trows += '<tr><td>' + esc(s.name) + (s.returned_qty > 0 ? ' <small>(مرتجع ' + s.returned_qty + ')</small>' : '') + '</td><td>' + s.qty + '</td><td>' + money(s.price) + '</td><td>' + money(s.qty * s.price) + '</td></tr>';
        }
        const ids = rows.map((s) => s.id);
        if (head.method === 'credit') {
            const ph = ids.map(() => '?').join(',');
            const r = await env.DB.prepare('SELECT COALESCE(SUM(total - paid), 0) AS v FROM debts WHERE sale_id IN (' + ph + ')').bind(...ids).first();
            rem = r ? r.v : 0;
        }
    } else {
        title = 'فاتورة مشتريات';
        dateLine = dtf.format(head.ts) + '، ' + tmf.format(head.ts);
        partyLabel = 'المورد';
        party = head.supplier || '';
        for (const l of rows) {
            total += l.total - (l.returned || 0) * l.cost;
            trows += '<tr><td>' + esc(l.name) + (l.returned > 0 ? ' <small>(مرتجع ' + l.returned + ')</small>' : '') + '</td><td>' + l.qty + '</td><td>' + money(l.cost) + '</td><td>' + money(l.total) + '</td></tr>';
        }
    }
    const html = '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<title>' + esc(title) + ' ' + esc(refShown) + ' - ' + esc(st.shop_name || 'Sho') + '</title>'
        + '<style>body{font-family:sans-serif;background:#f1f5f9;margin:0;padding:16px;color:#0f172a}.card{max-width:480px;margin:0 auto;background:#fff;border-radius:14px;padding:20px;box-shadow:0 1px 4px rgba(15,23,42,.12)}h1{font-size:22px;margin:0 0 2px;text-align:center}.sub{text-align:center;color:#475569;font-size:13px;margin:2px 0}.ref{text-align:center;font-size:18px;font-weight:700;margin:10px 0 2px}.date{text-align:center;color:#475569;font-size:13px;margin-bottom:10px}table{width:100%;border-collapse:collapse;margin-top:10px;font-size:14px}th,td{padding:7px 6px;border-bottom:1px solid #e2e8f0;text-align:right}th{background:#f8fafc}td:nth-child(2),td:nth-child(3),td:nth-child(4),th:nth-child(2),th:nth-child(3),th:nth-child(4){text-align:center;white-space:nowrap}.tot{display:flex;justify-content:space-between;font-size:18px;font-weight:800;margin-top:12px}.meta{margin-top:6px;color:#334155;font-size:14px}.foot{text-align:center;color:#94a3b8;font-size:12px;margin-top:16px}</style></head><body><div class="card">'
        + '<h1>' + esc(st.shop_name || 'Sho') + '</h1>'
        + (st.shop_address ? '<div class="sub">' + esc(st.shop_address) + '</div>' : '')
        + (st.shop_phone ? '<div class="sub">' + esc(st.shop_phone) + '</div>' : '')
        + '<div class="ref">' + esc(title) + ' ' + esc(refShown) + '</div>'
        + '<div class="date">' + esc(dateLine) + '</div>'
        + (party ? '<div class="meta">' + partyLabel + ': ' + esc(party) + '</div>' : '')
        + '<table><tr><th>الصنف</th><th>الكمية</th><th>السعر</th><th>القيمة</th></tr>' + trows + '</table>'
        + '<div class="tot"><span>الإجمالي</span><span>' + money(total) + '</span></div>'
        + (method ? '<div class="meta">الدفع: ' + method + '</div>' : '')
        + (rem > 0 ? '<div class="meta">المتبقي على العميل: ' + money(rem) + '</div>' : '')
        + '<div class="foot">Powered by Sho</div></div></body></html>';
    return new Response(html, { status: 200, headers: H });
}

// ── Licence gate ─────────────────────────────────────────────────────────────
// The copy only runs on a device the licence server has activated. Every /api call must carry
// a server-signed token (x-sho-lic). The signature is checked here, in the worker, so editing
// or hiding the UI cannot open the app. Token lifetime is short; the app refreshes it at boot.
const LIC_PUB_DEFAULT = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEhR7YDqAfMydTIPyO5nA1cjMs1J9yGvEs2DwXh7+ecYHWcRR9f2KzMDORxQi8I6m813sUOy35gtwM1S1kS5G1JA==';
function licB64d(v) {
    let s = String(v).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
}
let __licKey = null, __licKeySrc = '';
async function licPublicKey(env) {
    const src = (env && env.LIC_PUBKEY) || LIC_PUB_DEFAULT;
    if (__licKey && __licKeySrc === src) return __licKey;
    __licKey = await crypto.subtle.importKey('spki', licB64d(src), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    __licKeySrc = src;
    return __licKey;
}
async function verifyLicToken(req, env) {
    const tok = req.headers.get('x-sho-lic') || '';
    const parts = String(tok).split('.');
    if (parts.length !== 3 || parts[0] !== 'v3') return { ok: false, why: 'missing' };
    let payload = null, good = false;
    try {
        const data = licB64d(parts[1]), sig = licB64d(parts[2]);
        good = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await licPublicKey(env), sig, data);
        payload = JSON.parse(new TextDecoder().decode(data));
    } catch (e) { return { ok: false, why: 'malformed' }; }
    if (!good) return { ok: false, why: 'bad_signature' };
    if (!payload || payload.t !== 'sho-online') return { ok: false, why: 'wrong_type' };
    const now = Date.now();
    const exp = Date.parse(payload.exp || 0), iat = Date.parse(payload.iat || 0);
    if (!exp || exp < now) return { ok: false, why: 'expired' };
    if (!iat || iat > now + 3e5) return { ok: false, why: 'bad_iat' };
    if (exp - iat > 3 * 864e5) return { ok: false, why: 'bad_window' };
    return { ok: true, payload };
}
const LIC_BLOCK_MSG = '\u0627\u0644\u062c\u0647\u0627\u0632 \u062f\u0647 \u0645\u0634 \u0645\u0641\u0639\u0651\u0644\u060c \u0627\u0628\u0639\u062a \u0627\u0644\u0643\u0648\u062f \u062f\u0647 \u0644\u0644\u0645\u0627\u0644\u0643.';
const handlerCore = {
    async fetch(req, env) {
        __testNow = (env.TEST_CLOCK === '1' && req.headers.get('x-test-now')) ? Number(req.headers.get('x-test-now')) : 0;
        const url = new URL(req.url);
        const path = url.pathname;
        // Offline edition (Dec 10, final25): the licence is enforced by the local host
        // gate that sits in front of this app. The app must therefore not run a second
        // licence screen of its own (that screen showed a second device code and asked
        // the customer to activate twice). These two endpoints answer the app's own
        // licence handshake from the host's signed activation marker.
        if (path === '/api/license/challenge' || path === '/api/license/verify') {
            if (!env.SHO_LIC) return json({ ok: false, error: 'not_offline' }, 404);
            if (path === '/api/license/challenge') return json({ ok: true, nonce: crypto.randomUUID() });
            let lb = {};
            try { lb = await req.json(); } catch (e) { lb = {}; }
            let lic = {};
            try {
                const svc = env.SHO_LIC;
                let r = null;
                if (typeof svc === 'function') r = await svc();
                else if (svc && typeof svc.fetch === 'function') r = await svc.fetch('http://sho.local/__lic');
                if (r) lic = await r.json();
            } catch (e) { lic = {}; }
            if (!lic || !lic.blob) return json({ ok: false, error: 'none' }, 403);
            const mfp = lb && lb.machine && lb.machine.fp ? String(lb.machine.fp) : '';
            if (mfp && lic.device && mfp !== lic.device) return json({ ok: false, error: 'wrong_device' }, 403);
            return json({ ok: true, token: 'offline-' + String(lic.device || '').slice(0, 16), device: lic.device || null });
        }
        // (Dec 12) the host asks for the daily backup on its own timer, never inside a page load.
        if (path === '/api/__auto-backup' && req.method === 'POST') {
            try { await autoBackupTick(env); } catch (e) { }
            return json({ ok: true });
        }
            // (Dec 12) تسخين التقارير في الخلفية: بعد أي تعديل، البرنامج بيعيد حساب آخر المدىات
            // اللي اتفتحت فعلًا، فالمستخدم بيلاقي التقرير جاهز بدل ما يستنى الحساب.
            if (path === '/api/__prewarm' && req.method === 'POST') {
                try {
                    if (prewarming) return json({ ok: true, skipped: 'busy' });
                    let bootWarm = 'none';
                    const revP0 = Number((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || 0);
                    if (revP0 && Date.now() - revP0 < 3000) return json({ ok: true, skipped: 'recent-change' });
                    prewarming = true;
                    // (Dec 12) بنسخّن رد bootstrap نفسه للمالك كمان: بناء 7 ميجا JSON هو اللي
                    // بيخلي أول فتحة 4 ثواني، والبروورم بيشتغل قبل ما حد يفتح.
                    try {
                        const own = await env.DB.prepare("SELECT id, display_name, role FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1").first().catch(() => null);
                        if (own && own.id) {
                            const revB = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || '0');
                            const sigB = await reportSig(env);
                            const bk = 'boot|' + own.id + '|' + own.role + '|' + revB + '|' + sigB;
                            const hitB = await reportCacheGet(env, bk);
                            if (!hitB || !hitB.payload) { const rrB = await handleBootstrap(new Request('http://local/api/bootstrap'), env, { id: own.id, display_name: own.display_name || '', role: own.role }); bootWarm = rrB && rrB.status === 200 ? 'ok' : ('status' + (rrB && rrB.status)); } else bootWarm = 'cached';
                        }
                    } catch (e) { bootWarm = 'err:' + String((e && e.message) || e).slice(0, 120); }
                    // (Dec 12) أرقام الشاشات (الخزنة/دخل النهارده/العملاء) بتتحسب كمان في الخلفية،
                    // عشان أول ما يفتح المحل يلاقيها جاهزة بدل ما يستنى 6 ثواني.
                    try {
                        const D = 86400000; const nFrom = Model.cairoDayStart(Date.now()), nTo = nFrom + D;
                        const revN0 = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || '0');
                        const sigN0 = await reportSig(env);
                        const hitN0 = await reportCacheGet(env, 'nums|' + nFrom + '|' + nTo);
                        if (!(hitN0 && hitN0.rev === revN0 && String(hitN0.sig) === sigN0)) {
                            let stN = null;
                            // البروورم بيشتغل قبل بوابة الترخيص، فمفيش مستخدم: بنستخدم مالك وهمي
                            // عشان الحالة تتبني كاملة (نفس اللي المالك بيشوفه).
                            const pwUser = { id: 'prewarm', role: 'owner', name: 'prewarm', display_name: 'prewarm' };
                            try { handleBootstrap.full = true; const rr = await handleBootstrap(new Request('http://local/api/bootstrap'), env, pwUser); const bb = await rr.json(); stN = bb && bb.state; }
                            catch (e) { stN = null; } finally { handleBootstrap.full = false; }
                            if (stN) {
                                try { await reportCachePut(env, 'numsstate|shop', revN0, sigN0, JSON.stringify(stN)); } catch (e) { }
                                const bxN = Model.boxSummary(stN); const ledN = Model.cashLedger(stN);
                                const inDay = (t) => t >= nFrom && t < nTo;
                                const liveN = (stN.sales || []).filter(x => inDay(x.ts) && Model.saleNetQty(x) > 0);
                                const byC = new Map();
                                for (const x of (stN.sales || [])) { const k = x.customer == null ? '' : String(x.customer); if (!k) continue; let cc = byC.get(k); if (!cc) { cc = { n: 0, total: 0, inv: new Set() }; byC.set(k, cc); } if (Model.saleNetQty(x) > 0) { cc.n += 1; cc.total += Model.saleNetTotal(x); cc.inv.add(x.invoiceId || x.id); } }
                                const salesN = liveN.reduce((a, x) => a + Model.saleNetTotal(x), 0);
                                const svcN = (stN.services || []).filter(x => inDay(x.ts)).reduce((a, x) => a + (x.amount || 0), 0);
                                const payN = (stN.payments || []).filter(x => inDay(x.ts)).reduce((a, x) => a + (x.amount || 0), 0);
                                const supN = (stN.supplierPayments || []).filter(x => inDay(x.ts)).reduce((a, x) => a + (x.amount || 0), 0);
                                const bodyN = JSON.stringify({ ok: true, from: nFrom, to: nTo, rows: { loaded: (stN.sales || []).length, total: Number(stN.salesTotal || 0) },
                                    cash: { main: bxN.main, wallets: bxN.wallets, grand: bxN.grand, own: bxN.own, cashBalance: ledN.cashBalance, vodafoneBalance: ledN.vodafoneBalance, balance: ledN.balance },
                                    day: { sales: salesN, services: svcN, income: salesN + svcN, payments: payN, supplierPaid: supN,
                                           invoices: new Set(liveN.map(x => x.invoiceId || x.id)).size, rows: liveN.length },
                                    cust: Object.fromEntries(Object.entries(Object.fromEntries(byC)).map(([k, v]) => [k, { n: v.n, invoices: v.inv.size, total: v.total }])) });
                                const revN1 = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || revN0);
                                const sigN1 = await reportSig(env);
                                await reportCachePut(env, 'nums|' + nFrom + '|' + nTo, revN1, sigN1, bodyN);
                            }
                        }
                    } catch (e) { }
                    const rec = (await env.DB.prepare('SELECT key FROM report_recent ORDER BY ts DESC LIMIT 8').all().catch(() => ({ results: [] }))).results || [];
                    let warmed = 0;
                    const revP = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || '0');
                    const sigP = await reportSig(env);
                    for (const r of rec) {
                        const parts = String(r.key).split('|');
                        const f = Number(parts[0] || 0), t = Number(parts[1] || 0) || Date.now() + 1;
                        const hit = await reportCacheGet(env, r.key);
                        if (hit && hit.rev === revP && String(hit.sig) === sigP) continue;
                        const sales = await sqlSalesSection(env, f, t);
                        const rest = await sqlRestSection(env, f, t);
                        const profit = await sqlProfitSection(env, f, t);
                        rest.losses.netAfter = profit.net - rest.losses.total;
                        await reportCachePut(env, r.key, revP, sigP, JSON.stringify({ ok: true, from: f, to: t, sales, rest, profit }));
                        warmed++;
                    }
                    return json({ ok: true, warmed, boot: bootWarm });
                } catch (e) { return json({ ok: false }); }
                finally { prewarming = false; }
            }
        // Licence gate first: nothing under /api runs without a valid signed token for this device.
        if (path.indexOf('/api/') === 0 && env.LIC_GATE !== 'off') {
            const lv = await verifyLicToken(req, env);
            if (!lv.ok) return json({ ok: false, licenceBlocked: true, error: LIC_BLOCK_MSG, reason: lv.why }, 402);
        }
        // Phone-browser render test (Eslam, Dec 6): one static HTML page, no session, no data.
        if (path === '/mobi-app.apk' || path === '/mobi-app.apk/') {
            const a2 = await env.ASSETS.fetch(new Request(new URL('/ShoMobi.apk.bin', url).toString(), { method: 'GET' }));
            return new Response(a2.body, { status: a2.status, headers: { 'content-type': 'application/vnd.android.package-archive', 'content-disposition': 'attachment; filename="ShoMobi.apk"', 'cache-control': 'no-store' } });
        }
        if (path === '/mobi-app' || path === '/mobi-app/') {
            const m = await env.ASSETS.fetch(new Request(new URL('/mobi-app-src.html', url).toString(), { method: 'GET' }));
            return new Response(m.body, { status: m.status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
        }
        if (path === '/mobi-test' || path === '/mobi-test/') {
            const a = await env.ASSETS.fetch(new Request(new URL('/mobi-test-src.html', url).toString(), { method: 'GET' }));
            return new Response(a.body, { status: a.status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
        }
        // Public invoice page (QR target): read-only, exact ref match, no session, no links into the app.
        if (path.startsWith('/i/')) return await publicInvoice(env, path);
        // CSRF defense in depth: a state-changing API call must come from this same origin and be JSON.
        if (path.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') {
            const og = req.headers.get('origin');
            if (og && og !== url.origin) return json({ ok: false, error: 'طلب مرفوض.' }, 403);
            const sf = req.headers.get('sec-fetch-site');
            if (sf && sf !== 'same-origin' && sf !== 'none') return json({ ok: false, error: 'طلب مرفوض.' }, 403);
            if (!/^application\/json/i.test(req.headers.get('content-type') || '') && req.headers.get('content-length') !== '0' && req.method === 'POST' && req.body)
                return json({ ok: false, error: 'طلب مرفوض.' }, 415);
        }
        try {
            if (path.startsWith('/api/')) await ensureEmpSchema(env); // upgrade older DBs before any session lookup
            if (path === '/api/setup' && req.method === 'POST') return await handleSetup(req, env);
            if (path === '/api/login' && req.method === 'POST') return await handleLogin(req, env);
            if (path === '/api/logout' && req.method === 'POST') return await handleLogout(req, env);

            let user = await currentUser(req, env);
            if (!user) {
                if (path === '/api/bootstrap') {
                    const count = await env.DB.prepare('SELECT COUNT(*) c FROM users').first('c');
                    return json({ ok: false, error: 'سجل الدخول الأول.', setup: count === 0 }, 401);
                }
                return json({ ok: false, error: 'سجل الدخول الأول.' }, 401);
            }

            if (user.role !== 'owner') {
                const sec = sectionOfPath(path);
                if (sec) { const pm = await getPerms(env, user); if (closed(pm, sec)) return json({ ok: false, error: 'غير متاح ليك.', locked: true, section: sec }, 403); if (pm && pm.view && pm.view[sec] === true) { if (!['GET', 'HEAD'].includes(req.method)) return json({ ok: false, error: 'القسم ده للعرض فقط ليك.', viewOnly: true, section: sec }, 403); if (sec === 'employees' && user.role !== 'manager') user = { ...user, role: 'manager' }; } if (pm && pm.full && pm.full[sec] === true && GRANTABLE.includes(sec) && user.role !== 'manager') user = { ...user, role: 'manager' }; }
            }
            if (user.role !== 'owner' && !/^\/api\/(lock\/|logout$|heartbeat$)/.test(path)) {
                const gs = await gateState(env, user);
                if (gs === 'locked') return json({ ok: false, screenLocked: true, error: 'الشاشة مقفولة. افتحها بالقفل الشخصي.' }, 423);
                if (gs === 'setup') return json({ ok: false, needsLockSetup: true, error: 'اعمل قفلك الشخصي الأول.' }, 423);
            }
            // Device lock is enforced on every protected request, not just at login: a session
            // opened before the lock (or from a since-revoked device) stops working immediately.
            // The owner is never gated — they are the recovery path that approves devices.
            if (user.role !== 'owner' && path !== '/api/logout') {
                await ensureEmpSchema(env);
                { const bind = await env.DB.prepare('SELECT device_id, status FROM emp_device WHERE user_id = ?').bind(user.id).first().catch(() => null); if (env.EMP_DEVICE_BIND !== 'off' && (!bind || bind.status !== 'bound' || (bind.device_id !== user.device_id && !(user.device_id && await env.DB.prepare('SELECT 1 x FROM emp_device_extra WHERE user_id = ? AND device_id = ?').bind(user.id, user.device_id).first().catch(() => null))))) return json({ ok: false, error: 'الجهاز ده لسه مش معتمد. قول لصاحب المحل يعتمده من الإعدادات ← الأجهزة، وبعدين ادخل تاني.', deviceBlocked: true }, 403); }
    const lock = await env.DB.prepare('SELECT value FROM settings WHERE key = \'device_lock\'').first('value');
                if (lock === '1') {
                    const dev = user.device_id ? await env.DB.prepare('SELECT approved, user_id FROM devices WHERE id = ?').bind(user.device_id).first() : null;
                    if (!dev || !dev.approved || (dev.user_id && dev.user_id !== user.id))
                        return json({ ok: false, error: 'الجهاز ده لسه مش معتمد. قول لصاحب المحل يعتمده من الإعدادات ← الأجهزة، وبعدين ادخل تاني.', deviceBlocked: true }, 403);
                }
            }

            if (user.role !== 'owner' && await accountBlockOf(env, user.id)) { await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run(); return json({ ok: false, error: 'الحساب ده موقوف من صاحب المحل.', accountBlocked: true }, 403); }
            // Personal-lock endpoints (incl. passkey) run only AFTER the one-device binding, device approval and account-block checks above.
            if (path.startsWith('/api/lock/')) return await handleLock(req, env, user, path);
            // Owner check-in is an explicit button, never automatic, and no longer blocks the app (reminder bar only). Owner open time is recorded here; no fixed hours, no arrival proof.
            if (user.role === 'owner' && env.EMP_TIME_LOCKS !== 'off') {
                if (path === '/api/owner-attendance') return await handleOwnerAttendance(req, env, user, req.method);
                await recordOwnerOpen(env, user, req);   // the app opens whether or not he has tapped check-in; the page only shows a reminder bar
            }
            // Server-enforced time locks for employees (never the owner): the adhan window (15 min, same calculation as the page) and the lunch window the owner typed for that employee.
            // Checked on every request, so an already unlocked session, the personal-lock unlock, or a modified page cannot get around it. Attendance/departure, heartbeat, logout and lock status stay allowed.
            if (user.role !== 'owner' && env.EMP_TIME_LOCKS !== 'off') {
                const tl = await timeLockFor(env, user, req);
                if (tl && !['/api/logout', '/api/heartbeat', '/api/attendance/self', '/api/my-stop'].includes(path) && !path.startsWith('/api/lock/'))
                    return json({ ok: false, error: tl.kind === 'prayer' ? 'وقت صلاة ' + tl.name + ': الحساب مقفول لحد ' + tl.endLabel + '.' : 'وقت الغدا: الحساب مقفول لحد ' + tl.endLabel + '.', timeLock: tl.kind, prayerLock: tl.kind === 'prayer', until: tl.end }, 423);
            }
            if (user.role !== 'owner' && req.method !== 'GET' && path !== '/api/heartbeat' && path !== '/api/logout') {
                await ensureEmpSchema(env);
                const st = await env.DB.prepare('SELECT 1 x FROM emp_stops WHERE user_id = ? AND until_ts > ?').bind(user.id, now()).first();
                if (st) return json({ ok: false, error: 'المتجر متوقف مؤقتًا لحسابك.' }, 423);
            }
            if (path.startsWith('/api/shosho/')) return await handleShosho(req, env, user, path);
            if (path.startsWith('/api/games/')) return await handleGames(req, env, user, path);
            if (path === '/api/my-stop' && req.method === 'GET') { await ensureEmpSchema(env); const r = await env.DB.prepare('SELECT reason, until_ts FROM emp_stops WHERE user_id = ? AND until_ts > ?').bind(user.id, now()).first(); return json({ ok: true, stop: r ? { reason: r.reason, until: r.until_ts } : null }); }
            if (path === '/api/emp-stop' && req.method === 'POST') return await handleEmpStop(req, env, user);
            if (path === '/api/emp-stop/clear' && req.method === 'POST') return await handleEmpStopClear(req, env, user);
            if (path === '/api/product-image' && req.method === 'GET') return await handleProductImage(req, env);
            if (path === '/api/repair-image' && req.method === 'GET') return await handleRepairImage(req, env);
            if (path === '/api/bootstrap') { if (url.searchParams.get('r') !== '1') await recordOpen(env, user); return await handleBootstrap(req, env, user); }

            // (Dec 12) older sales, one bounded page at a time: the first screen only carries the
            // newest window, and the page fills the rest in the background so every report keeps
            // exactly the rows and totals it had when the whole table came down at once.
            // (Dec 12) عدّاد تغييرات رخيص: التطبيق بيسأل عليه كل ثانيتين بدل ما يسحب المحل كله
            // كل 25 ثانية، فالعملية اللي بتتحفظ على جهاز بتبان على التاني في ثانية أو اتنين.
            // (Dec 12) قسم المبيعات في التقرير محسوب بـSQL: تجميع في الداتابيز بدل تحميل كل الصفوف.
            // (Dec 12) تصدير CSV مبني على السيرفر: بياخد كل صفوف التقرير من الداتابيز،
            // مش الصفوف اللي على الشاشة — عشان الملف ما يطلعش ناقص لو الشاشة بتعرض صفحة واحدة.
            if (path === '/api/report-csv' && req.method === 'GET') {
                const from = Number(url.searchParams.get('from') || 0);
                const to = Number(url.searchParams.get('to') || 0) || Date.now() + 1;
                const kind = String(url.searchParams.get('kind') || 'sales-all');
                if (kind === 'sales-all') {
                    const all = [];
                    let off = 0;
                    for (; off < 2000000; off += 5000) {
                        const page = await sqlReportRows(env, kind, from, to, off, 5000);
                        for (const r of (page.rows || [])) all.push(r);
                        if (!page.rows || page.rows.length < 5000) break;
                    }
                    const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
                    const lines = [];
                    lines.push('\uFEFF' + esc('كل المبيعات'));
                    lines.push(esc('البند') + ',' + esc('التفاصيل') + ',' + esc('القيمة'));
                    for (const r of all) {
                        const det = r.qty + ' قطعة' + (r.returnedQty ? ' (اترجع ' + r.returnedQty + ')' : '') + ' · ' + (r.customer || '') + ' · ' + (r.credit ? 'آجل' : 'نقدي');
                        lines.push(esc(r.name) + ',' + esc(det) + ',' + esc((r.amount / 100).toFixed(2)));
                    }
                    const body = lines.join('\r\n');
                    return new Response(body, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="sales-all.csv"' } });
                }
                return json({ ok: false, error: 'unknown' }, 400);
            }
            // (Dec 12) مزامنة الفروق: العميل بيبعت آخر رقم شافه، والسيرفر بيرد باللي اتغير بعده بس.
            if (path === '/api/sync' && req.method === 'GET') {
                await ensureSyncLog(env);
                const tok = Number(url.searchParams.get('token') || 0) || 0;
                const lim = Math.min(Math.max(Number(url.searchParams.get('limit') || 2000), 1), 5000);
                const changed = (await env.DB.prepare('SELECT seq, tbl, rid, "key", op FROM sync_log WHERE seq > ? ORDER BY seq LIMIT ?').bind(tok, lim).all().catch(() => ({ results: [] }))).results || [];
                const top = (await env.DB.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM sync_log').first().catch(() => ({ m: 0 }))) || { m: 0 };
                const wm = Number((((await env.DB.prepare("SELECT v FROM sync_meta WHERE k = 'watermark'").first().catch(() => null)) || {}).v) || 0) || 0;
                if (tok < wm) return json({ ok: true, reset: true, token: wm, serverToken: top.m, rows: [] });
                const out = { ok: true, token: changed.length ? changed[changed.length - 1].seq : tok, serverToken: top.m, more: changed.length >= lim, rows: [] };
                pruneSyncLog(env);
                if (!changed.length) return json(out);
                // صفوف المبيعات بترجع بنفس شكل الصفحة الأولى، والباقي زي ما هو في الداتابيز
                const ids = changed.filter(c => c.tbl === 'sales' && c.op !== 'd').map(c => c.rid);
                const saleMap = new Map();
                if (ids.length) {
                    const rowsS = (await env.DB.prepare('SELECT rowid AS __rid, * FROM sales WHERE rowid IN (' + ids.map(() => '?').join(',') + ')').bind(...ids).all().catch(() => ({ results: [] }))).results || [];
                    const refunds = (await env.DB.prepare('SELECT * FROM sale_refunds').all().catch(() => ({ results: [] }))).results || [];
                    const cashierNames = new Map(((await env.DB.prepare('SELECT id, display_name FROM users').all().catch(() => ({ results: [] }))).results || []).map(u => [u.id, u.display_name || '']));
                    for (const r of rowsS) saleMap.set(r.__rid, mapSale(r, refunds, cashierNames));
                }
                for (const c of changed) {
                    if (c.op === 'd') { out.rows.push({ tbl: c.tbl, op: 'd', rid: c.rid, key: c.key || null }); continue; }
                    if (c.tbl === 'sales') { const row = saleMap.get(c.rid); if (row) out.rows.push({ tbl: 'sales', op: c.op, row }); continue; }
                    try {
                        const row = await env.DB.prepare('SELECT * FROM ' + c.tbl + ' WHERE rowid = ?').bind(c.rid).first();
                        if (!row) continue;
                        if (c.tbl === 'products') {
                            const img = await env.DB.prepare('SELECT product_id FROM product_images WHERE product_id = ?').bind(row.id).first().catch(() => null);
                            out.rows.push({ tbl: 'products', op: c.op, row: { hasImage: !!img, id: row.id, createdAt: row.created_at, name: row.name, category: row.category, barcode: row.barcode, qty: row.qty, cost: row.cost, price: row.price, lowAt: row.low_at, trackImei: row.track_imei === 1, imeiLegacy: row.imei_legacy || 0, wholesale: row.wholesale == null ? null : row.wholesale, minPrice: row.min_price == null ? null : row.min_price, notes: row.notes || '', active: row.active === 0 ? 0 : 1, unit: row.unit || 'قطعة', units: (() => { try { return row.units ? JSON.parse(row.units) : []; } catch (e) { return []; } })() } });
                        } else if (c.tbl === 'settings') {
                            out.rows.push({ tbl: 'settings', op: c.op, row: { key: row.key, value: row.value } });
                        } else out.rows.push({ tbl: c.tbl, op: c.op, row });
                    } catch (e) { }
                }
                return json(out);
            }
            // (Dec 12) خريطة العملاء العمرية لوحدها: بتتحسب مرة لكل تغيير بيانات (rev+sig) وبتتطلب
            // لما شاشة العملاء أو اختيار العميل في بيع آجل تتفتح، مش مع كل فتح للبرنامج.
            if (path === '/api/customer-map' && req.method === 'GET') return await handleCustomerMap(env);
            if (path === '/api/report-rows' && req.method === 'GET') {
                const from = Number(url.searchParams.get('from') || 0);
                const to = Number(url.searchParams.get('to') || 0) || Date.now() + 1;
                const off = Math.max(0, Number(url.searchParams.get('offset') || 0));
                const lim = Math.min(Math.max(Number(url.searchParams.get('limit') || 500), 1), 5000);
                return json({ ok: true, ...(await sqlReportRows(env, String(url.searchParams.get('kind') || 'sales-all'), from, to, off, lim)) });
            }
            if (path === '/api/report-sql' && req.method === 'GET') {
                const from = Number(url.searchParams.get('from') || 0);
                let to = Number(url.searchParams.get('to') || 0) || Date.now() + 1;
                // مفتاح الكاش لازم يبقى ثابت: أي مدى آخره «دلوقتي» بنقرّبه لآخر الساعة،
                // وأي تعديل في البيانات بيلغي الكاش بالعدّاد، فالنتيجة ما تبقاش قديمة أبدًا.
                const nowMs = Date.now();
                if (to > nowMs && to < nowMs + 40 * 86400000) to = Math.ceil(nowMs / 3600000) * 3600000;
                const revNow = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || '0');
                const ckey = from + '|' + to;
                await ensureReportCache(env);
                const hit = await reportCacheGet(env, ckey);
                const sigNow = await reportSig(env);
                try {
                    await env.DB.prepare('CREATE TABLE IF NOT EXISTS report_recent (key TEXT PRIMARY KEY, ts INTEGER)').run();
                    await env.DB.prepare('INSERT INTO report_recent(key, ts) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts').bind(ckey, Date.now()).run();
                    await env.DB.prepare('DELETE FROM report_recent WHERE key NOT IN (SELECT key FROM report_recent ORDER BY ts DESC LIMIT 8)').run();
                } catch (e) { }
                if (hit && hit.rev === revNow && String(hit.sig) === sigNow) return new Response(hit.payload, { headers: { 'content-type': 'application/json; charset=utf-8' } });
                const sales = await sqlSalesSection(env, from, to);
                const rest = await sqlRestSection(env, from, to);
                const profit = await sqlProfitSection(env, from, to);
                rest.losses.netAfter = profit.net - rest.losses.total;
                const body = JSON.stringify({ ok: true, from, to, sales, rest, profit });
                await reportCachePut(env, ckey, revNow, sigNow, body);
                return new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8' } });
            }
            // (Dec 12) التقارير بتتحسب على السيرفر بنفس كود الموديل اللي الشاشة بتستخدمه،
            // فالصفحة مش محتاجة تحمّل كل صفوف المبيعات عشان تطلع أرقام تقرير.
            // (Dec 12) أرقام الشاشات اللي بتجمع على المبيعات: بتتحسب هنا على كل الصفوف بنفس
            // كود الموديل اللي الشاشة بتستخدمه، فالرقم اللي بيتعرض هو رقم المحل كله مش نافذة.
// (Dec 12) أرقام اليوم وكل عميل وتحصيل المدفوعات: بتتحسب في SQL بدل بناء حالة المحل
// كاملة (1.1 ثانية عند 100 ألف فاتورة). نفس تعريفات الموديل بالحرف.

async function handleCustomerMap(env) {
    const revC = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || '0');
    const sigC = await reportSig(env);
    await ensureReportCache(env);
    const hitC = await reportCacheGet(env, 'custmap');
    if (hitC && hitC.rev === revC && String(hitC.sig) === sigC && hitC.payload) {
        return new Response(hitC.payload, { headers: { 'content-type': 'application/json; charset=utf-8' } });
    }
    const custRows = (await env.DB.prepare('SELECT customer, COUNT(*) AS n, COUNT(DISTINCT COALESCE(invoice_id,id)) AS inv, COALESCE(SUM(' + NUM_NET + '),0) AS total FROM sales WHERE customer IS NOT NULL AND customer <> "" AND qty > COALESCE(returned_qty,0) GROUP BY customer').all()).results || [];
    const objC = {};
    for (const r of custRows) objC[r.customer] = { n: r.n, invoices: r.inv, total: r.total };
    const bodyC = JSON.stringify({ ok: true, cust: objC });
    await reportCachePut(env, 'custmap', revC, sigC, bodyC);
    return new Response(bodyC, { headers: { 'content-type': 'application/json; charset=utf-8' } });
}
async function sqlScreenNums(env, from, to, revN, sigN) {
    const one = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).first()) || {}; } catch (e) { return {}; } };
    const rows = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results || []; } catch (e) { return []; } };
    const LIVE = "WHERE ts >= ? AND ts < ? AND qty > COALESCE(returned_qty,0)";
    const d = await one('SELECT COUNT(*) AS rows, COUNT(DISTINCT COALESCE(invoice_id,id)) AS inv, COALESCE(SUM(' + NUM_NET + '),0) AS net FROM sales ' + LIVE, from, to);
    const sv = await one('SELECT COALESCE(SUM(price),0) AS s FROM services WHERE ts >= ? AND ts < ?', from, to);
    const pay = await one("SELECT COALESCE(SUM(CASE WHEN COALESCE(wallet,'cash')='cash' THEN amount ELSE 0 END),0) AS cash, COALESCE(SUM(CASE WHEN wallet='vodafone' THEN amount ELSE 0 END),0) AS vodafone, COALESCE(SUM(CASE WHEN wallet='ip' THEN amount ELSE 0 END),0) AS ip, COALESCE(SUM(CASE WHEN COALESCE(wallet,'cash') NOT IN ('cash','vodafone','ip') THEN amount ELSE 0 END),0) AS other, COALESCE(SUM(amount),0) AS total FROM payments WHERE ts >= ? AND ts < ? AND amount > 0", from, to);
    const sup = await one('SELECT COALESCE(SUM(amount),0) AS s FROM supplier_payments WHERE ts >= ? AND ts < ?', from, to);
    // (Dec 12) خريطة العملاء اتشالت من هنا خلاص: كانت 914 كيلو في كل نداء داشبورد لشاشة
    // مش مفتوحة. بقت على /api/customer-map، والعميل بيطلبها لما يفتح شاشة العملاء بس.
    return {
        day: { sales: d.net || 0, services: sv.s || 0, income: (d.net || 0) + (sv.s || 0), payments: pay.total || 0, supplierPaid: sup.s || 0, invoices: d.inv || 0, rows: d.rows || 0 },
        pay: { cash: pay.cash || 0, vodafone: pay.vodafone || 0, ip: pay.ip || 0, other: pay.other || 0, total: pay.total || 0 },
    };
}
            if (path === '/api/screen-nums' && req.method === 'GET') {
                const from = Number(url.searchParams.get('from') || 0);
                let to = Number(url.searchParams.get('to') || 0) || Date.now() + 1;
                // مفتاح ثابت لليوم: آخر اليوم. مفيش صفوف بعد اللحظة الحالية، فالإجمالي زي ما هو،
                // والكاش بيشتغل بدل ما كل نداء يبني الحالة الكاملة من الأول.
                { const D = 86400000, nowN = Date.now(); if (Math.abs(to - nowN) < 40 * D) { const cs = Model.cairoDayStart(to); if (to !== cs) to = cs + D; } }
                const revN = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || '0');
                const sigN = await reportSig(env);
                await ensureReportCache(env);
                const ck = 'nums|' + from + '|' + to;
                const hitN = await reportCacheGet(env, ck);
                const _probe = !!url.searchParams.get('probe');
                if (!_probe && hitN && hitN.rev === revN && String(hitN.sig) === sigN) return new Response(hitN.payload, { headers: { 'content-type': 'application/json; charset=utf-8' } });
                handleBootstrap.probe = url.searchParams.get('probe') === '1';
                let st = null; const _tB = Date.now();
                // (Dec 12) لو الحالة الكاملة موجودة في كاش bootstrap (البروورم بيبنيها بعد أي تغيير)،
                // بنقراها من الكاش بدل ما نبنيها من الأول: فك JSON أسرع من 1.1 ثانية استعلامات وتحويل.
                if (!_probe) {
                    try {
                        // لازم حالة كاملة (كل المبيعات) مش نافذة bootstrap: الخزنة بتتحسب على التاريخ كله.
                        const bHit = await reportCacheGet(env, 'numsstate|shop');
                        if (bHit && bHit.payload) { const bb0 = JSON.parse(bHit.payload); if (bb0 && Array.isArray(bb0.sales)) st = bb0; }
                    } catch (e) { st = null; }
                }
                if (!st) {
                    try { handleBootstrap.full = true; const rr = await handleBootstrap(new Request('http://local/api/bootstrap'), env, user); const bb = await rr.json(); st = bb && bb.state; }
                    catch (e) { st = null; }
                    finally { handleBootstrap.full = false; }
                }
                const _msBuild = Date.now() - _tB, _tM = Date.now();
                if (!st) return json({ ok: false, error: 'تعذر حساب الأرقام.' }, 500);
                let bx, led;
                try { bx = Model.boxSummary(st); led = Model.cashLedger(st); }
                catch (e) { return json({ ok: false, error: 'حساب الخزنة فشل: ' + String((e && e.message) || e).slice(0, 200) }, 500); }
                const inDay = (t) => t >= from && t < to;
                const todayRows = (st.sales || []).filter(s => inDay(s.ts));
                const live = todayRows.filter(s => Model.saleNetQty(s) > 0);
                const salesToday = live.reduce((a, s) => a + Model.saleNetTotal(s), 0);
                const servicesToday = (st.services || []).filter(s => inDay(s.ts)).reduce((a, s) => a + (s.amount || 0), 0);
                const paymentsToday = (st.payments || []).filter(p => inDay(p.ts)).reduce((a, p) => a + (p.amount || 0), 0);
                const supplierPaidToday = (st.supplierPayments || []).filter(p => inDay(p.ts)).reduce((a, p) => a + (p.amount || 0), 0);
                const byCust = new Map();
                for (const s of (st.sales || [])) {
                    const key = s.customer == null ? '' : String(s.customer);
                    if (!key) continue;
                    let c = byCust.get(key); if (!c) { c = { n: 0, total: 0, inv: new Set() }; byCust.set(key, c); }
                    if (Model.saleNetQty(s) > 0) { c.n += 1; c.total += Model.saleNetTotal(s); c.inv.add(s.invoiceId || s.id); }
                }
                const useModel = url.searchParams.get('model') === '1';
                const sq = useModel ? null : await sqlScreenNums(env, from, to, revN, sigN);
                const body = JSON.stringify({ ok: true, from, to,
                    cash: { main: bx.main, wallets: bx.wallets, grand: bx.grand, own: bx.own,
                            cashBalance: led.cashBalance, vodafoneBalance: led.vodafoneBalance,
                            balance: led.balance },
                    day: sq ? sq.day : { sales: salesToday, services: servicesToday, income: salesToday + servicesToday,
                           payments: paymentsToday, supplierPaid: supplierPaidToday,
                           invoices: new Set(live.map(s => s.invoiceId || s.id)).size, rows: live.length },
                    cust: sq ? sq.cust : Object.fromEntries([...byCust].map(([k, v]) => [k, { n: v.n, invoices: v.inv.size, total: v.total }])),
                    // (Dec 12) تحصيل المدفوعات في اليوم لكل خزنة — بديل جاهز لجمع state.payments في المتصفح.
                    pay: sq ? sq.pay : (() => {
                        const by = { cash: 0, vodafone: 0, ip: 0, other: 0, total: 0 };
                        for (const p of (st.payments || [])) {
                            if (!(p.ts >= from && p.ts < to) || !(p.amount > 0)) continue;
                            const w = String(p.wallet || 'cash');
                            if (w === 'cash') by.cash += p.amount; else if (w === 'vodafone') by.vodafone += p.amount; else if (w === 'ip') by.ip += p.amount; else by.other += p.amount;
                            by.total += p.amount;
                        }
                        return by;
                    })() });
                const revN2 = String((await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null)) || revN);
                const sigN2 = await reportSig(env);
                const _msModel = Date.now() - _tM;
                if (!_probe) await reportCachePut(env, ck, revN2, sigN2, body);
                return new Response(body, { headers: { 'content-type': 'application/json; charset=utf-8', 'x-nums-build': String(_msBuild), 'x-nums-model': String(_msModel) } });
            }
            // (Dec 12) صفحات الأصناف والديون من السيرفر: عشان bootstrap ما يشيلش كل الجداول
            // الكبيرة، والشاشات تفضل بأرقام كاملة (بحث للأصناف، صفحة + إجمالي للديون).
            // (Dec 12) صفحات العملاء والمشتريات والمدفوعات — نفس فكرة الأصناف والديون،
            // عشان bootstrap ما يشيلش الجداول الكبيرة كاملة.
            if (path === '/api/customers-page' && req.method === 'GET') {
                const q = String(url.searchParams.get('q') || '').trim();
                const off = Math.max(Number(url.searchParams.get('offset') || 0) || 0, 0);
                const lim = Math.min(Math.max(Number(url.searchParams.get('limit') || 200) || 200, 1), 2000);
                const like = '%' + q.replace(/[%_]/g, '') + '%';
                const where = q ? 'WHERE name LIKE ? OR phone LIKE ?' : '';
                const binds = q ? [like, like] : [];
                const total = Number(((await env.DB.prepare('SELECT COUNT(*) AS n FROM parties ' + where).first().catch(() => ({ n: 0 }))) || {}).n || 0);
                const rowsC = ((await env.DB.prepare('SELECT * FROM parties ' + where + ' ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(...binds, lim, off).all().catch(() => ({ results: [] }))).results) || [];
                return json({ ok: true, q, offset: off, limit: lim, total,
                    rows: rowsC.map(p => ({ id: p.id, name: p.name, phone: p.phone || '', address: p.address || '', notes: p.notes || '', noCredit: !!p.no_credit, createdAt: p.created_at })) });
            }
            if (path === '/api/purchases-page' && req.method === 'GET') {
                const off = Math.max(Number(url.searchParams.get('offset') || 0) || 0, 0);
                const lim = Math.min(Math.max(Number(url.searchParams.get('limit') || 100) || 100, 1), 1000);
                const total = Number(((await env.DB.prepare('SELECT COUNT(*) AS n FROM purchases').first().catch(() => ({ n: 0 }))) || {}).n || 0);
                const rowsB = ((await env.DB.prepare('SELECT * FROM purchases ORDER BY ts DESC LIMIT ? OFFSET ?').bind(lim, off).all().catch(() => ({ results: [] }))).results) || [];
                const ids = rowsB.map(r => r.id);
                let lines = [];
                if (ids.length) lines = ((await env.DB.prepare('SELECT * FROM purchase_lines WHERE purchase_id IN (' + ids.map(() => '?').join(',') + ') ORDER BY purchase_id, line_index').bind(...ids).all().catch(() => ({ results: [] }))).results) || [];
                return json({ ok: true, offset: off, limit: lim, total, rows: rowsB, lines });
            }
            if (path === '/api/payments-page' && req.method === 'GET') {
                const off = Math.max(Number(url.searchParams.get('offset') || 0) || 0, 0);
                const lim = Math.min(Math.max(Number(url.searchParams.get('limit') || 200) || 200, 1), 2000);
                const total = Number(((await env.DB.prepare('SELECT COUNT(*) AS n FROM payments').first().catch(() => ({ n: 0 }))) || {}).n || 0);
                const rowsY = ((await env.DB.prepare('SELECT * FROM payments ORDER BY ts DESC LIMIT ? OFFSET ?').bind(lim, off).all().catch(() => ({ results: [] }))).results) || [];
                return json({ ok: true, offset: off, limit: lim, total, rows: rowsY });
            }
            if (path === '/api/products-page' && req.method === 'GET') {
                const q = String(url.searchParams.get('q') || '').trim();
                const off = Math.max(Number(url.searchParams.get('offset') || 0) || 0, 0);
                const lim = Math.min(Math.max(Number(url.searchParams.get('limit') || 200) || 200, 1), 2000);
                const like = '%' + q.replace(/[%_]/g, '') + '%';
                const hasMaint = !!(await env.DB.prepare("SELECT 1 AS x FROM pragma_table_info('products') WHERE name = 'maint'").first().catch(() => null));
                const where = (hasMaint ? 'WHERE COALESCE(maint,0) = 0' : 'WHERE 1 = 1') + (q ? ' AND (name LIKE ? OR barcode LIKE ?)' : '');
                const binds = q ? [like, like] : [];
                const total = Number(((await env.DB.prepare('SELECT COUNT(*) AS n FROM products ' + where).bind(...binds).first().catch(() => ({ n: 0 }))) || {}).n || 0);
                const rowsP = ((await env.DB.prepare('SELECT * FROM products ' + where + ' ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(...binds, lim, off).all().catch(() => ({ results: [] }))).results) || [];
                const ids = rowsP.map(r => r.id);
                const imgIds = new Set();
                if (ids.length) {
                    const ir = ((await env.DB.prepare('SELECT product_id FROM product_images WHERE product_id IN (' + ids.map(() => '?').join(',') + ')').bind(...ids).all().catch(() => ({ results: [] }))).results) || [];
                    for (const r of ir) imgIds.add(r.product_id);
                }
                const mapP = (p) => ({ hasImage: imgIds.has(p.id), id: p.id, createdAt: p.created_at, name: p.name, category: p.category, barcode: p.barcode, qty: p.qty, cost: p.cost, price: p.price, lowAt: p.low_at, trackImei: p.track_imei === 1, imeiLegacy: p.imei_legacy || 0, wholesale: p.wholesale == null ? null : p.wholesale, minPrice: p.min_price == null ? null : p.min_price, notes: p.notes || '', active: p.active === 0 ? 0 : 1, unit: p.unit || 'قطعة', units: (() => { try { return p.units ? JSON.parse(p.units) : []; } catch (e) { return []; } })() });
                return json({ ok: true, q, offset: off, limit: lim, total, rows: rowsP.map(mapP) });
            }
            if (path === '/api/debts-page' && req.method === 'GET') {
                const off = Math.max(Number(url.searchParams.get('offset') || 0) || 0, 0);
                const lim = Math.min(Math.max(Number(url.searchParams.get('limit') || 300) || 300, 1), 3000);
                const agg = (await env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(total - paid),0) AS rem FROM debts').first().catch(() => null)) || { n: 0, rem: 0 };
                const rowsD = ((await env.DB.prepare('SELECT * FROM debts ORDER BY ts DESC LIMIT ? OFFSET ?').bind(lim, off).all().catch(() => ({ results: [] }))).results) || [];
                return json({ ok: true, offset: off, limit: lim, total: Number(agg.n || 0), remaining: Number(agg.rem || 0),
                    rows: rowsD.map(d => ({ id: d.id, customer: d.customer, total: d.total, paid: d.paid, ts: d.ts, saleId: d.sale_id })) });
            }
            if (path === '/api/report' && req.method === 'GET') {
                const from = Number(url.searchParams.get('from') || 0);
                const to = Number(url.searchParams.get('to') || 0) || Date.now() + 1;
                const st = await periodState(env, from, to);
                const rep = Model.periodReport(st, from, to);
                return json({ ok: true, from, to, report: rep });
            }
            if (path === '/api/rev' && req.method === 'GET') {
                const rv = await env.DB.prepare("SELECT value FROM settings WHERE key = 'rev'").first('value').catch(() => null);
                return json({ ok: true, rev: rv || '0' });
            }
            if (path === '/api/sales-page' && req.method === 'GET') {
                const before = Number(url.searchParams.get('beforeTs') || 0);
                const lim = Math.min(Math.max(Number(url.searchParams.get('limit') || SALES_PAGE), 1), 20000);
                if (!before) return json({ ok: false, error: 'beforeTs مطلوب.' }, 400);
                const rows = await env.DB.prepare('SELECT * FROM sales WHERE ts < ? ORDER BY ts DESC LIMIT ?').bind(before, lim + 1).all();
                const list = (rows.results || []).slice(0, lim);
                const ids = list.map(r => r.id);
                let refs = [];
                if (ids.length) {
                    try { refs = (await env.DB.prepare('SELECT * FROM sale_refunds WHERE sale_id IN (' + ids.map(() => '?').join(',') + ')').bind(...ids).all()).results || []; } catch (e) { refs = []; }
                }
                const cashierNames = new Map(((await env.DB.prepare('SELECT id, display_name FROM users').all()).results || []).map(u => [u.id, u.display_name || '']));
                return json({ ok: true, sales: list.map(x => mapSale(x, refs, cashierNames)), hasMore: (rows.results || []).length > lim, beforeTs: list.length ? list[list.length - 1].ts : before });
            }
            if (path === '/api/products' && req.method === 'POST') return await handleAddProduct(req, env, user);
            if (path === '/api/products/delete' && req.method === 'POST') return await handleDeleteProduct(req, env, user);
            if (path === '/api/barcode/gen' && req.method === 'POST') return await handleBarcodeGen(req, env, user);
            if (path === '/api/import-data' && req.method === 'POST') return await handleImportData(req, env, user);
            if (path === '/api/theme' && req.method === 'POST') return await handleSetTheme(req, env, user);
            if (path === '/api/imei-devices' && req.method === 'POST') return await handleAddDevices(req, env, user);
            if (path === '/api/imei-devices/cost' && req.method === 'POST') return await handleDeviceCost(req, env, user);
            if (path === '/api/imei-devices/status' && req.method === 'POST') return await handleDeviceStatus(req, env, user);
            if (path === '/api/imei-devices/delete' && req.method === 'POST') return await handleDeleteDevice(req, env, user);
            if (path === '/api/imei-devices/events' && req.method === 'GET') return await handleDeviceEvents(req, env, user);
            if (path === '/api/warranty/cfg' && req.method === 'POST') return await handleWarrantyCfg(req, env, user);
            if (path === '/api/installments/cfg' && req.method === 'POST') return await handleInstCfg(req, env, user);
            if (path === '/api/2fa/start' && req.method === 'POST') return await handle2faStart(req, env, user);
            if (path === '/api/2fa/enable' && req.method === 'POST') return await handle2faEnable(req, env, user);
            if (path === '/api/2fa/disable' && req.method === 'POST') return await handle2faDisable(req, env, user);
            if (path === '/api/2fa/revoke-sessions' && req.method === 'POST') return await handle2faRevoke(req, env, user);
            if (path === '/api/backups' && req.method === 'POST') return await handleMakeBackup(req, env, user);
            if (path === '/api/backups' && req.method === 'GET') return await handleListBackups(req, env, user);
            if (path === '/api/backups/download' && req.method === 'GET') return await handleDownloadBackup(req, env, user, url);
            if (path === '/api/backups/restore' && req.method === 'POST') return await handleRestoreBackup(req, env, user);
            if (path === '/api/warehouses' && req.method === 'POST') return await handleAddWarehouse(req, env, user);
            if (path === '/api/branches' && req.method === 'POST') return await handleBranches(req, env, user);
            if (path === '/api/stock/transfer' && req.method === 'POST') return await handleStockTransfer(req, env, user);
            if (path === '/api/stock/count' && req.method === 'POST') return await handleStockCount(req, env, user);
            if (path === '/api/stock/count/approve' && req.method === 'POST') return await handleStockCountApprove(req, env, user);
            if (path === '/api/stock/reserve' && req.method === 'POST') return await handleStockReserve(req, env, user);
            if (path === '/api/stock/reserve/release' && req.method === 'POST') return await handleStockReserveRelease(req, env, user);
            if (path === '/api/stock/loss' && req.method === 'POST') return await handleStockLoss(req, env, user);
            if (path === '/api/acct/cfg' && req.method === 'POST') return await handleAccCfg(req, env, user);
            if (path === '/api/banks' && req.method === 'POST') return await handleAddBank(req, env, user);
            if (path === '/api/banks/move' && req.method === 'POST') return await handleBankMove(req, env, user);
            if (path === '/api/cash/close' && req.method === 'POST') return await handleCashClose(req, env, user);
            if (path === '/api/expense-cats' && req.method === 'POST') return await handleExpCatAdd(req, env, user);
            if (path === '/api/capital' && req.method === 'POST') return await handleCapitalAdd(req, env, user);
            if (path === '/api/installments/plan' && req.method === 'POST') return await handleInstPlan(req, env, user);
            if (path === '/api/installments/pay' && req.method === 'POST') return await handleInstPay(req, env, user);
            if (path === '/api/customers/no-credit' && req.method === 'POST') return await handleNoCredit(req, env, user);
            if (path === '/api/warranty/claim' && req.method === 'POST') return await handleWarrantyClaim(req, env, user);
            if (path === '/api/warranty/claims' && req.method === 'GET') return await handleWarrantyClaims(req, env, user);
            if (path === '/api/maint-categories' && req.method === 'POST') return await handleMaintCategories(req, env, user);
            if (path === '/api/categories' && req.method === 'POST') return await handleAddCategory(req, env, user);
            if (path === '/api/categories/rename' && req.method === 'POST') return await handleRenameCategory(req, env, user);
            if (path === '/api/categories/delete' && req.method === 'POST') return await handleDeleteCategory(req, env, user);
            if (path === '/api/sales' && req.method === 'POST') return await handleRecordSale(req, env, user);
            const mInv = path.match(/^\/api\/invoices\/([A-Za-z0-9]+)\/returns$/);
            if (mInv && req.method === 'POST') return await handleReturnInvoice(req, env, user, mInv[1]);
            let m = path.match(/^\/api\/sales\/([A-Za-z0-9]+)\/returns$/);
            if (m && req.method === 'POST') return await handleReturnSale(req, env, user, m[1]);
            const mEx = path.match(/^\/api\/sales\/([A-Za-z0-9]+)\/exchange$/);
            if (mEx && req.method === 'POST') return await handleExchangeSale(req, env, user, mEx[1]);
            const mEdit = path.match(/^\/api\/sales\/([^/]+)\/edit$/);
            if (mEdit && req.method === 'POST') return await handleEditSale(req, env, user, mEdit[1]);
            const mDel = path.match(/^\/api\/sales\/([^/]+)\/delete$/);
            if (mDel && req.method === 'POST') return await handleDeleteSale(req, env, user, mDel[1]);
            if (path === '/api/purchases' && req.method === 'POST') return await handleRecordPurchase(req, env, user);
            if (path === '/api/supplier-debts' && req.method === 'POST') return await handleAddSupplierDebt(req, env, user);
            if (path === '/api/supplier-payments' && req.method === 'POST') return await handleSupplierPayment(req, env, user);
            m = path.match(/^\/api\/purchases\/([A-Za-z0-9]+)\/edit$/);
            if (m && req.method === 'POST') return await handleEditPurchase(req, env, user, m[1]);
            m = path.match(/^\/api\/purchases\/([A-Za-z0-9]+)\/returns$/);
            if (m && req.method === 'POST') return await handleReturnPurchaseLine(req, env, user, m[1]);
            if (path === '/api/services' && req.method === 'POST') return await handleAddService(req, env, user);
            if (path === '/api/release' && req.method === 'GET') return json({ ok: true, release: RELEASE });
            if (path === '/api/repairs' && req.method === 'POST') return await handleAddRepair(req, env, user);
            if (/^\/api\/repairs\/[^/]+\/deposit-refund$/.test(path) && req.method === 'POST') return await handleRepairDepositRefund(req, env, user, path.split('/')[3]);
            if (path === '/api/repairs/notify' && req.method === 'POST') return await handleRepairNotify(req, env, user);
            if (path === '/api/repairs/images' && req.method === 'POST') return await handleRepairImagesAdd(req, env, user);
            if (path === '/api/maint-sales' && req.method === 'POST') return await handleMaintSale(req, env, user);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/work$/);
            if (m && req.method === 'POST') return await handleRepairWorkAdd(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/work\/([A-Za-z0-9]+)\/remove$/);
            if (m && req.method === 'POST') return await handleRepairWorkRemove(req, env, user, m[1], m[2]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/parts$/);
            if (m && req.method === 'POST') return await handleRepairPartAdd(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/parts\/([A-Za-z0-9]+)\/remove$/);
            if (m && req.method === 'POST') return await handleRepairPartRemove(req, env, user, m[1], m[2]);
            m = path.match(/^\/api\/maint-sales\/([A-Za-z0-9]+)\/return$/);
            if (m && req.method === 'POST') return await handleMaintSaleReturn(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/return$/);
            if (m && req.method === 'POST') return await handleRepairReturn(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/addon-(part|work)$/);
            if (m && req.method === 'POST') return m[2] === 'part' ? await handleRepairPartAdd(req, env, user, m[1], true) : await handleRepairWorkAdd(req, env, user, m[1], true);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/pay$/);
            if (m && req.method === 'POST') return await handleRepairPay(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/discount$/);
            if (m && req.method === 'POST') return await handleRepairDiscount(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/collect$/);
            if (m && req.method === 'POST') return await handleRepairCollect(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/link-customer$/);
            if (m && req.method === 'POST') return await handleRepairLinkCustomer(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/resolve-customer$/);
            if (m && req.method === 'POST') return await handleRepairResolveCustomer(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/delete$/);
            if (m && req.method === 'POST') return await handleRepairDelete(req, env, user, m[1]);
            m = path.match(/^\/api\/repairs\/([A-Za-z0-9]+)\/status$/);
            if (m && req.method === 'POST') return await handleRepairStatus(req, env, user, m[1]);
            m = path.match(/^\/api\/services\/([A-Za-z0-9]+)\/toggle$/);
            if (m && req.method === 'POST') return await handleToggleService(req, env, user, m[1]);
            if (path === '/api/advances' && req.method === 'POST') return await handleAddAdvance(req, env, user);
            if (path === '/api/advances/repay' && req.method === 'POST') return await handleRepayAdvance(req, env, user);
            if (path === '/api/wa/send' && req.method === 'POST') return await handleWaSend(req, env, user);
            if (path === '/api/svc' && req.method === 'POST') return await handleSvc(req, env, user);
            if (path === '/api/wallet-transfer' && req.method === 'POST') return await handleWalletTransfer(req, env, user);
            if (path === '/api/cash/topup' && req.method === 'POST') return await handleCashTopup(req, env, user);
            if (path === '/api/boxmove' && req.method === 'POST') return await handleBoxMove(req, env, user);
            if (path === '/api/maint-fund' && req.method === 'POST') return await handleMaintFund(req, env, user);
            if (path === '/api/suppliers' && req.method === 'POST') return await handleAddSupplier(req, env, user);
            if (path === '/api/tasks' && req.method === 'POST') return await handleAddTask(req, env, user);
            if (path === '/api/tasks/done' && req.method === 'POST') return await handleTaskDone(req, env, user);
            if (path === '/api/tasks/delete' && req.method === 'POST') return await handleDeleteTask(req, env, user);
            if (path === '/api/customers' && req.method === 'POST') return await handleAddCustomer(req, env, user);
            if (path === '/api/expenses' && req.method === 'POST') return await handleAddExpense(req, env, user);
            if (path === '/api/debts' && req.method === 'POST') return await handleAddDebt(req, env, user);
            if (path === '/api/payments' && req.method === 'POST') return await handleDebtPayment(req, env, user);
            if (path === '/api/settings' && req.method === 'POST') return await handleSettings(req, env, user);
            if (path === '/api/pay-methods' && req.method === 'POST') return await handlePayMethods(req, env, user);
            if (path === '/api/svc-cat' && req.method === 'POST') return await handleSvcCat(req, env, user);
            if (path === '/api/svc-costs' && req.method === 'POST') return await handleSvcCosts(req, env, user);
            if (path === '/api/maint-statuses' && req.method === 'POST') return await handleMaintStatuses(req, env, user);
            if (path === '/api/prayer-cfg' && req.method === 'POST') return await handlePrayerCfg(req, env, user);
            if (path === '/api/password' && req.method === 'POST') { if (user.role === 'cashier') return json({ error: 'العملية دي للمدير أو المالك بس.' }, 403); return await handleChangePassword(req, env, user); }
            if (path === '/api/users' && req.method === 'GET') return await handleListUsers(req, env, user);
            if (path === '/api/users' && req.method === 'POST') return await handleCreateUser(req, env, user);
            if (path === '/api/perms' && (req.method === 'GET' || req.method === 'POST')) return await handlePerms(req, env, user);
            if (path === '/api/employees' && req.method === 'GET') return await handleListEmployees(req, env, user);
            if (path === '/api/employees' && req.method === 'POST') return await handleAddEmployee(req, env, user);
            if (path === '/api/employees/update' && req.method === 'POST') return await handleUpdateEmployee(req, env, user);
            if (path === '/api/welcome' && req.method === 'POST') return await handleWelcomeSave(req, env, user);
            if (path === '/api/welcome/seen' && req.method === 'POST') return await handleWelcomeSeen(req, env, user);
            if (path === '/api/attendance/self' && req.method === 'POST') return await handleAttendanceSelf(req, env, user);
            if (path === '/api/day-start' && req.method === 'POST') return await handleDayStart(req, env, user);
            if (path === '/api/work-schedule' && req.method === 'POST') return await handleWorkSchedule(req, env, user);
            if (path === '/api/work-hours' && req.method === 'POST') return await handleWorkHours(req, env, user);
            if (path === '/api/attendance' && req.method === 'POST') return await handleAttendance(req, env, user);
            if (path === '/api/adjustments' && req.method === 'POST') return await handleAddAdjustment(req, env, user);
            if (path === '/api/writeoffs' && req.method === 'GET') return await handleListWriteoffs(req, env, user);
            if (path === '/api/writeoffs' && req.method === 'POST') return await handleWriteoff(req, env, user);
            if (path === '/api/heartbeat' && req.method === 'POST') return await handleHeartbeat(req, env, user);
            if (path === '/api/presence' && req.method === 'GET') return await handlePresence(req, env, user);
            if (path === '/api/devices' && req.method === 'GET') return await handleListDevices(req, env, user);
            if (path === '/api/devices/approve' && req.method === 'POST') return await handleApproveDevice(req, env, user);
            if (path === '/api/users/block' && req.method === 'POST') return await handleBlockUser(req, env, user);
            if (path === '/api/users/unblock' && req.method === 'POST') return await handleUnblockUser(req, env, user);
            if (path === '/api/attendance/absence-rest' && req.method === 'POST') return await handleAbsenceRest(req, env, user);
            if (path === '/api/attendance/absence-policy' && req.method === 'POST') return await handleAbsencePolicy(req, env, user);
            if (path === '/api/attendance/exception' && req.method === 'POST') return await handleAbsenceException(req, env, user);
            if (path === '/api/devices/reject' && req.method === 'POST') return await handleRejectDevice(req, env, user);
            if (path === '/api/devices/delete' && req.method === 'POST') return await handleDeleteKnownDevice(req, env, user);
            if (path === '/api/push/vapid-key' && req.method === 'GET') return await handlePushKey(req, env, user);
            if (path === '/api/push/subscribe' && req.method === 'POST') return await handlePushSubscribe(req, env, user);
            if (path === '/api/push/unsubscribe' && req.method === 'POST') return await handlePushUnsubscribe(req, env, user);
            // الضبط القديم اتلغى: طريق واحد بس لمسح البيانات هو /api/wipe-data.
            if (path === '/api/reset' || path === '/api/reset-password') return json({ ok: false, error: 'الضبط القديم اتلغى. امسح البيانات من الإعدادات ← «مسح البيانات».' }, 410);
            if (path === '/api/wipe-data' && req.method === 'POST') return await handleWipeData(req, env, user);
            if (path === '/api/wipe-movements' && req.method === 'POST') return await handleWipeMovements(req, env, user);
            if (path === '/api/backup' && req.method === 'GET') return await handleBackup(req, env, user);
            if (path === '/api/import' && req.method === 'POST') { const ir = await handleImport(req, env, user); if (ir.status === 200) { try { await ensureEmpSchema(env); await linkEmployees(env); } catch (e) { } } return ir; }
            if (path.startsWith('/api/')) return json({ ok: false, error: 'طلب غير معروف.' }, 404);

            return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Sho', { status: 200 });
        } catch (e) {
            // Never expose internals to the client, but leave a traceable record: an id shown to the user and logged with the path and message.
            const errId = 'E' + Math.random().toString(36).slice(2, 8).toUpperCase();
            try { console.error('BEL_500', errId, req.method, new URL(req.url).pathname, String(e && e.message || e).slice(0, 300)); } catch { }
            return json({ ok: false, error: 'مشكلة في السيرفر.', errId }, 500);
        }
    },
};
// (Dec 12) ضغط ردود JSON جوه الـworker نفسه (CompressionStream) — بيشتغل في miniflare
// وفي كلاودفلير، مش محتاج host.mjs.
async function gzipJSON(req, res) {
    try {
        if (!res || !res.body) return res;
        const ct = String(res.headers.get('content-type') || '');
        if (ct.indexOf('application/json') !== 0) return res;
        if (res.headers.get('content-encoding')) return res;
        const ae = String(req.headers.get('accept-encoding') || '');
        if (!/\bgzip\b/.test(ae)) return res;
        const buf = await res.arrayBuffer();
        if (buf.byteLength < 1024) return new Response(buf, res);
        const cs = new CompressionStream('gzip');
        const stream = new Response(buf).body.pipeThrough(cs);
        const h = new Headers(res.headers);
        h.set('content-encoding', 'gzip');
        h.set('vary', 'Accept-Encoding');
        h.delete('content-length');
        return new Response(stream, { status: res.status, statusText: res.statusText, headers: h });
    } catch (e) { return res; }
}
// (Dec 12) شيلنا ضغط JSON من هنا: miniflare وكلاودفلير بيضغطوا الرد بنفسهم،
// وضغطنا معاهم كان بيعمل طبقتين والعميل بيفك واحدة فيشوف بايتات بدل JSON.
// (Dec 12) أي كتابة ناجحة بترفع عدّاد التغييرات، والتطبيق بيسأل عليه بدل ما يسحب المحل كله.
const handlerWithRev = {
    fetch: async (req, env) => {
        const res = await handlerCore.fetch(req, env);
        try {
            const m = req.method;
            const pth = new URL(req.url).pathname;
            if (m !== 'GET' && m !== 'HEAD' && res && res.status >= 200 && res.status < 300 && pth.indexOf('/api/') === 0 && pth !== '/api/rev' && pth !== '/api/__prewarm' && pth !== '/api/__auto-backup') {
                await env.DB.prepare("INSERT INTO settings(key, value) VALUES('rev', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(Date.now())).run();
            }
        } catch (e) { }
        return res;
    },
};
const handler = handlerWithRev;
export default { fetch: async (req, env) => withSec(await handler.fetch(req, env)) };
