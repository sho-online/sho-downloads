// Sho print-device API: read-only endpoints for the small receipt printer app («الطبعة»).
// Nothing here touches users/employees/sessions. It has its own tables and its own bearer token.
// Figures come from the same shared Model and the same bootstrap state the app uses.

const TOKEN_TTL = 30 * 86400000;
const ATT_WINDOW = 15 * 60 * 1000, ATT_MAX_IP = 10;
const PAGE = 40;
const PSEUDO = { id: 'print-device', role: 'owner', display_name: 'الطبعة', sid: '' };
const DAY = new Intl.DateTimeFormat('ar-EG', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Africa/Cairo' });
const TIME = new Intl.DateTimeFormat('ar-EG', { hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Cairo' });
const NF0 = new Intl.NumberFormat('en-US'), NF2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function makePrintApi(h) {
    const { json, now, sha256, pbkdf2, newId, randomSalt, bootstrap, Model } = h;
    const dayLabel = (ts) => DAY.format(new Date(ts));
    const timeLabel = (ts) => TIME.format(new Date(ts));
    let schemaDone = false;
    async function ensure(env) {
        if (schemaDone) return;
        await env.DB.batch([
            env.DB.prepare('CREATE TABLE IF NOT EXISTS print_devices (id TEXT PRIMARY KEY, label TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER, last_seen INTEGER)'),
            env.DB.prepare('CREATE TABLE IF NOT EXISTS print_sessions (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)'),
            env.DB.prepare('CREATE TABLE IF NOT EXISTS print_attempts (k TEXT NOT NULL, ts INTEGER NOT NULL)'),
        ]);
        schemaDone = true;
    }
    const normSerial = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const bad = (msg, status) => json({ ok: false, error: msg }, status);

    async function login(req, env) {
        await ensure(env);
        const b = await req.json().catch(() => ({}));
        const ip = req.headers.get('cf-connecting-ip') || 'noip';
        const since = now() - ATT_WINDOW;
        await env.DB.prepare('DELETE FROM print_attempts WHERE ts < ?').bind(since).run();
        const n = (await env.DB.prepare('SELECT COUNT(*) c FROM print_attempts WHERE k = ? AND ts > ?').bind('i:' + ip, since).first('c')) || 0;
        if (n >= ATT_MAX_IP) return bad('محاولات كتير غلط. استنى ١٥ دقيقة.', 429);
        const serial = normSerial(b.serial);
        let dev = null;
        if (serial.length >= 20) {
            const rows = (await env.DB.prepare('SELECT * FROM print_devices WHERE revoked_at IS NULL').all()).results || [];
            for (const d of rows) { if ((await pbkdf2(serial, d.salt)) === d.hash) { dev = d; break; } }
        }
        if (!dev) { await env.DB.prepare('INSERT INTO print_attempts (k, ts) VALUES (?,?)').bind('i:' + ip, now()).run(); return bad('السيريال غلط.', 401); }
        const token = newId() + newId();
        const exp = now() + TOKEN_TTL;
        await env.DB.batch([
            env.DB.prepare('INSERT INTO print_sessions (id, device_id, created_at, expires_at) VALUES (?,?,?,?)').bind(await sha256(token), dev.id, now(), exp),
            env.DB.prepare('UPDATE print_devices SET last_seen = ? WHERE id = ?').bind(now(), dev.id),
            env.DB.prepare('DELETE FROM print_sessions WHERE expires_at < ?').bind(now()),
        ]);
        return json({ ok: true, token, expiresAt: exp });
    }

    async function auth(req, env) {
        await ensure(env);
        const m = (req.headers.get('authorization') || '').match(/^Bearer ([A-Za-z0-9]{40,100})$/);
        if (!m) return null;
        const r = await env.DB.prepare('SELECT s.device_id FROM print_sessions s JOIN print_devices d ON d.id = s.device_id WHERE s.id = ? AND s.expires_at > ? AND d.revoked_at IS NULL').bind(await sha256(m[1]), now()).first();
        return r || null;
    }

    async function loadState(req, env) {
        const res = await bootstrap(req, env, PSEUDO);
        const j = await res.json();
        return j.state;
    }

    const fmtFor = (st) => (n) => { const egp = n / 100; return `${Number.isInteger(egp) ? NF0.format(egp) : NF2.format(egp)} ${st.settings.currency}`; };
    const esRef = (st, key) => { const x = st.sales.find(s => (s.invoiceId || s.id) === key && s.invNo); return x ? 'ES' + String(x.invNo).padStart(2, '0') : '#' + String(key).slice(-6).toUpperCase(); };
    const methodLabel = (st, s) => (!s.credit && (st.deptLinks || []).some(l => l.kind === 'sale' && l.id === s.id && (l.account === 'ip' || l.account === 'ipname'))) ? 'إنستا باي' : (s.credit ? 'آجل' : (s.method === 'vodafone' ? 'فودافون كاش' : 'نقدي'));
    const invLines = (st, sale) => { const l = st.sales.filter(s => s.invoiceId === sale.invoiceId); return l.length ? l : [sale]; };

    function invoiceDoc(st, sale) {
        const fmt = fmtFor(st); const lines = invLines(st, sale);
        const net = lines.reduce((t, s) => t + Model.saleNetTotal(s), 0);
        const ref = esRef(st, sale.invoiceId || sale.id);
        const ids = new Set(lines.map(s => s.id));
        const rem = sale.credit ? (st.debts || []).filter(d => ids.has(d.saleId)).reduce((t, d) => t + Math.max(0, d.total - d.paid), 0) : 0;
        return {
            ok: true, kind: 'invoice',
            shop: { name: st.settings.shopName || 'Sho', address: st.settings.shopAddress || '', phone: st.settings.shopPhone || '', footer: st.settings.footer || '' },
            title: 'فاتورة بيع', ref, barcode: ref.startsWith('ES') ? ref : String(sale.invoiceId || sale.id).slice(-6).toUpperCase(),
            day: dayLabel(sale.ts), time: timeLabel(sale.ts),
            customer: sale.customer && sale.customer !== 'زبون نقدي' ? sale.customer : '',
            lines: lines.map(s => ({ name: s.name, qty: s.qty, price: fmt(s.price), total: fmt(s.total), returned: s.returnedQty || 0, returnedValue: s.returnedQty ? fmt(s.price * s.returnedQty) : '' })),
            total: fmt(net), method: methodLabel(st, sale), remaining: rem > 0 ? fmt(rem) : '',
        };
    }

    function findInvoice(st, no) {
        const q = String(no || '').trim().toUpperCase().replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632));
        if (!q) return null;
        const m = q.match(/^(?:ES)?\s*0*(\d+)$/);
        if (m) { const n = parseInt(m[1], 10); const s = st.sales.find(x => x.invNo === n); if (s) return s; }
        if (q.startsWith('#')) { const t = q.slice(1); return st.sales.find(x => !x.invNo && String(x.invoiceId || x.id).slice(-6).toUpperCase() === t) || null; }
        return null;
    }

    function recentInvoices(st) {
        const fmt = fmtFor(st); const seen = new Set(); const out = [];
        const sorted = st.sales.slice().sort((a, b) => b.ts - a.ts);
        for (const s of sorted) {
            const k = s.invoiceId || s.id; if (seen.has(k)) continue; seen.add(k);
            const lines = invLines(st, s); const net = lines.reduce((t, x) => t + Model.saleNetTotal(x), 0);
            if (!lines.some(x => Model.saleNetQty(x) > 0)) continue;
            out.push({ ref: esRef(st, k), day: dayLabel(s.ts), time: timeLabel(s.ts), customer: s.customer && s.customer !== 'زبون نقدي' ? s.customer : '', total: fmt(net) });
            if (out.length >= 10) break;
        }
        return out;
    }

    function paged(blocks, page) {
        const head = blocks.filter(b => b.t !== 'row' && b.t !== 'h2'), rows = blocks.filter(b => b.t === 'row' || b.t === 'h2');
        const pages = Math.max(1, Math.ceil(rows.length / PAGE));
        const p = Math.min(Math.max(1, page | 0 || 1), pages);
        return { blocks: (p === 1 ? head : []).concat(rows.slice((p - 1) * PAGE, p * PAGE)), page: p, pages, count: rows.length };
    }

    const SH = (n) => 'SH' + String(n).padStart(2, '0');
    const MA = (n) => 'MA' + String(n).padStart(2, '0');
    const rpOrderTotal = (r) => (r.parts || []).reduce((n, q) => n + q.qty * (q.price || 0), 0) + (r.work || []).reduce((n, q) => n + q.price, 0);
    const purTotal = (p) => (p.lines || []).filter(l => !l.returned).reduce((a, l) => a + l.total, 0);

    function findRepair(st, no) {
        const q = String(no || '').trim().toUpperCase().replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632));
        if (!q) return null;
        const m = q.match(/^(?:SH)?\s*0*(\d+)$/);
        if (m) { const n = parseInt(m[1], 10); const r = (st.repairs || []).find(x => x.no === n); if (r) return r; }
        if (q.startsWith('#')) { const t = q.slice(1); return (st.repairs || []).find(x => String(x.id).slice(-6).toUpperCase() === t) || null; }
        return null;
    }

    function findPurchase(st, no) {
        const q = String(no || '').trim().toUpperCase().replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 1632));
        if (!q) return null;
        const m = q.match(/^(?:MA)?\s*0*(\d+)$/);
        if (m) { const n = parseInt(m[1], 10); const p = st.purchases.find(x => x.invNo === n); if (p) return p; }
        if (q.startsWith('#')) { const t = q.slice(1); return st.purchases.find(x => x.invNo == null && String(x.id).slice(-6).toUpperCase() === t) || null; }
        return null;
    }

    function repairDoc(st, r) {
        const fmt = fmtFor(st);
        const ref = r.no != null ? SH(r.no) : '#' + String(r.id).slice(-6).toUpperCase();
        const hasParts = (r.parts || []).length > 0;
        const tot = hasParts ? (rpOrderTotal(r) || r.price) : r.price;
        return {
            ok: true, kind: 'repair',
            shop: { name: st.settings.shopName || 'Sho', address: st.settings.shopAddress || '', phone: st.settings.shopPhone || '', footer: st.settings.footer || '' },
            title: 'وصل استلام جهاز', ref, barcode: ref.startsWith('SH') ? ref : String(r.id).slice(-6).toUpperCase(),
            day: dayLabel(r.ts), time: timeLabel(r.ts),
            customer: r.customer || '', phone: r.phone || '', device: r.device || '',
            specs: r.specs || '', serial: r.serial || '', fault: r.fault || '', notes: r.notes || '',
            accessories: r.accHas ? (r.accText || 'بدون تفاصيل') : 'بدون ملحقات',
            priceLabel: hasParts ? 'سعر القطع' : 'السعر', price: tot != null ? fmt(tot) : '', due: r.due || '',
        };
    }

    function purchaseDoc(st, p) {
        const fmt = fmtFor(st);
        const ref = p.invNo != null ? MA(p.invNo) : '#' + String(p.id).slice(-6).toUpperCase();
        return {
            ok: true, kind: 'purchase',
            shop: { name: st.settings.shopName || 'Sho', address: st.settings.shopAddress || '', phone: st.settings.shopPhone || '', footer: st.settings.footer || '' },
            title: 'فاتورة مشتريات', ref, barcode: ref.startsWith('MA') ? ref : String(p.id).slice(-6).toUpperCase(),
            day: dayLabel(p.ts), time: timeLabel(p.ts), supplier: p.supplier || '',
            lines: (p.lines || []).map(l => ({ name: l.name, qty: l.qty, price: fmt(l.cost), total: fmt(l.total), returned: l.returned ? 1 : 0, returnedValue: '' })),
            total: fmt(purTotal(p)),
        };
    }

    function recentRepairs(st) {
        const fmt = fmtFor(st); const out = [];
        const sorted = (st.repairs || []).slice().sort((a, b) => b.ts - a.ts);
        for (const r of sorted) {
            const tot = (r.parts || []).length ? (rpOrderTotal(r) || r.price) : r.price;
            out.push({ ref: r.no != null ? SH(r.no) : '#' + String(r.id).slice(-6).toUpperCase(), day: dayLabel(r.ts), time: timeLabel(r.ts), customer: r.customer || '', sub: r.device || '', total: tot != null ? fmt(tot) : '' });
            if (out.length >= 10) break;
        }
        return out;
    }

    function recentPurchases(st) {
        const fmt = fmtFor(st); const out = [];
        const sorted = st.purchases.slice().sort((a, b) => b.ts - a.ts);
        for (const p of sorted) {
            out.push({ ref: p.invNo != null ? MA(p.invNo) : '#' + String(p.id).slice(-6).toUpperCase(), day: dayLabel(p.ts), time: timeLabel(p.ts), customer: p.supplier || '', sub: '', total: fmt(purTotal(p)) });
            if (out.length >= 10) break;
        }
        return out;
    }

    const STK = { all: 'كل المنتجات', low: 'المنتجات اللي كميتها قليلة', out: 'المنتجات اللي خلصت' };
    function stockDoc(st, mode, page) {
        const m = STK[mode] ? mode : 'all';
        const ps = st.products.slice().sort((x, y) => x.category.localeCompare(y.category, 'ar') || x.name.localeCompare(y.name, 'ar'));
        const list = m === 'low' ? ps.filter(p => p.qty > 0 && p.qty <= Model.lowThreshold(p, st.settings)) : m === 'out' ? ps.filter(p => p.qty <= 0) : ps;
        const blocks = [{ t: 'meta', a: `${dayLabel(now())} - ${timeLabel(now())} - ${list.length} منتج` }];
        list.forEach((p, i) => blocks.push({ t: 'row', a: `${i + 1}. ${p.name}`, b: p.category, c: `${p.qty} ${p.unit || 'قطعة'}` }));
        if (!list.length) blocks.push({ t: 'note', a: 'مفيش منتجات في القايمة دي.' });
        return { ok: true, kind: 'report', title: STK[m], ...paged(blocks, page) };
    }

    function reportDoc(st, kind, q, page) {
        const fmt = fmtFor(st); const active = st.sales.filter(s => Model.saleNetQty(s) > 0);
        const blocks = []; let title = '';
        const agg = (list, unit) => list.forEach(a => blocks.push({ t: 'row', a: a.key, b: `${a.qty} ${unit}`, c: fmt(a.total) }));
        if (kind === 'sales-all') {
            title = 'كل المبيعات';
            blocks.push({ t: 'total', a: `إجمالي: ${fmt(active.reduce((a, s) => a + Model.saleNetTotal(s), 0))} (${active.length} عملية)` });
            active.slice().sort((a, b) => b.ts - a.ts).forEach(s => blocks.push({ t: 'row', a: s.name, b: `${s.qty} قطعة${s.returnedQty ? ` (اترجع ${s.returnedQty})` : ''} - ${s.customer} - ${s.credit ? 'آجل' : 'نقدي'} - ${dayLabel(s.ts)}`, c: fmt(Model.saleNetTotal(s)) }));
            if (!active.length) blocks.push({ t: 'note', a: 'مفيش مبيعات.' });
        } else if (kind === 'sales-product') { title = 'مبيعات منتج'; agg(Model.salesByProduct(st), 'قطعة'); if (!blocks.length) blocks.push({ t: 'note', a: 'مفيش بيانات.' }); }
        else if (kind === 'sales-customer') { title = 'مبيعات عميل'; agg(Model.salesByCustomer(st), 'عملية'); if (!blocks.length) blocks.push({ t: 'note', a: 'مفيش بيانات.' }); }
        else if (kind === 'expenses') {
            title = 'المصروفات';
            blocks.push({ t: 'total', a: `إجمالي المصروفات: ${fmt(st.expenses.reduce((a, e) => a + e.amount, 0))}` });
            st.expenses.forEach(e => blocks.push({ t: 'row', a: e.label, b: dayLabel(e.ts), c: fmt(e.amount) }));
            if (!st.expenses.length) blocks.push({ t: 'note', a: 'مفيش مصروفات.' });
        } else if (kind === 'stock') {
            title = 'إجمالي المخزن';
            const r = Model.inventoryReport(st, now());
            [['إجمالي المنتجات', r.totalProducts], ['اتضافت هذا الشهر', r.addedThisMonth], ['قلّت كميتها', r.lowStock.length], ['خارج المخزن', r.outOfStock.length],
                ['عدد العملاء', r.customersCount], ['عدد الموردين', r.suppliersCount], ['قيمة المخزون بالشراء', fmt(r.stockValueCost)], ['قيمة المخزون بالبيع', fmt(r.stockValueSale)],
                ['كل المبيعات', fmt(r.totalSales)], ['كل المشتريات', fmt(r.totalPurchases)]].forEach(([k, v]) => blocks.push({ t: 'kv', a: k, c: String(v) }));
            if (r.lowStock.length) { blocks.push({ t: 'h2', a: 'قلّت كميتها' }); r.lowStock.forEach(p => blocks.push({ t: 'row', a: p.name, b: p.category, c: `${p.qty} قطعة` })); }
            if (r.outOfStock.length) { blocks.push({ t: 'h2', a: 'خارج المخزن' }); r.outOfStock.forEach(p => blocks.push({ t: 'row', a: p.name, b: p.category, c: 'صفر' })); }
        } else if (kind === 'daily') {
            title = 'تقرير يومي';
            const dStr = /^\d{4}-\d{2}-\d{2}$/.test(q || '') ? q : new Date(now() + 2 * 3600000).toISOString().slice(0, 10);
            const s0 = Model.cairoDayStart(new Date(dStr + 'T12:00:00Z').getTime()), s1 = s0 + 86400000;
            const inDay = (ts) => ts >= s0 && ts < s1;
            const de = Model.cashLedger(st).entries.filter(e => inDay(e.ts));
            const dayIn = de.filter(e => e.amount > 0 && e.kind !== 'interdept').reduce((a, e) => a + e.amount, 0);
            const dayOut = de.filter(e => e.amount < 0 && e.kind !== 'interdept').reduce((a, e) => a - e.amount, 0);
            const daySales = st.sales.filter(x => inDay(x.ts));
            const dayExp = st.expenses.filter(x => inDay(x.ts)).reduce((a, x) => a + x.amount, 0);
            const dayPur = st.purchases.filter(x => inDay(x.ts)).reduce((a, x) => a + Model.purchaseTotal(x), 0);
            blocks.push({ t: 'meta', a: dStr });
            [['مبيعات اليوم', fmt(daySales.reduce((a, x) => a + Model.saleNetTotal(x), 0))], ['عدد الفواتير', String(daySales.length)], ['مشتريات اليوم', fmt(dayPur)], ['مصروفات اليوم', fmt(dayExp)],
                ['الداخل في الخزنة والمحافظ', fmt(dayIn)], ['الخارج من الخزنة والمحافظ', fmt(dayOut)]].forEach(([k, v]) => blocks.push({ t: 'kv', a: k, c: v }));
            blocks.push({ t: 'h2', a: `حركة اليوم (${de.length})` });
            de.forEach(e => blocks.push({ t: 'row', a: e.label, b: `${e.wallet === 'vodafone' ? 'فودافون' : 'خزنة'} - ${timeLabel(e.ts)}`, c: `${e.amount >= 0 ? '+' : '-'}${fmt(Math.abs(e.amount))}` }));
        } else return null;
        return { ok: true, kind: 'report', title, ...paged(blocks, page) };
    }

    async function handle(req, env, path, url) {
        if (path === '/api/print/login' && req.method === 'POST') return await login(req, env);
        if (req.method !== 'GET') return bad('طلب مرفوض.', 405);
        const dev = await auth(req, env);
        if (!dev) return bad('سجل الدخول الأول.', 401);
        const st = await loadState(req, env);
        if (!st) return bad('تعذر تحميل البيانات.', 500);
        env.DB.prepare('UPDATE print_devices SET last_seen = ? WHERE id = ?').bind(now(), dev.device_id).run().catch(() => {});
        if (path === '/api/print/invoices') return json({ ok: true, invoices: recentInvoices(st) });
        if (path === '/api/print/repairs') return json({ ok: true, invoices: recentRepairs(st) });
        if (path === '/api/print/repair') {
            const r = findRepair(st, url.searchParams.get('no'));
            return r ? json(repairDoc(st, r)) : bad('الفاتورة مش موجودة.', 404);
        }
        if (path === '/api/print/purchases') return json({ ok: true, invoices: recentPurchases(st) });
        if (path === '/api/print/purchase') {
            const p = findPurchase(st, url.searchParams.get('no'));
            return p ? json(purchaseDoc(st, p)) : bad('الفاتورة مش موجودة.', 404);
        }
        if (path === '/api/print/invoice') {
            const s = findInvoice(st, url.searchParams.get('no'));
            return s ? json(invoiceDoc(st, s)) : bad('الفاتورة مش موجودة.', 404);
        }
        if (path === '/api/print/stock') return json(stockDoc(st, url.searchParams.get('mode'), parseInt(url.searchParams.get('page') || '1', 10)));
        if (path === '/api/print/report') {
            const d = reportDoc(st, url.searchParams.get('kind'), url.searchParams.get('date'), parseInt(url.searchParams.get('page') || '1', 10));
            return d ? json(d) : bad('التقرير ده مش موجود.', 404);
        }
        return bad('مش موجود.', 404);
    }
    return { handle, ensure, normSerial };
}
