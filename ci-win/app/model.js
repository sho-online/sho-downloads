// تقفيلة — pure ledger model (plain JS, shared by the app and the tests).
// Every mutation returns { ok: true, state } or { ok: false, error }. State is never mutated in place.
//
// Money: every amount is stored as integer piastres (1 EGP = 100). User input is parsed by
// toPiastres (max 2 fraction digits, never rounded). Qty stays in whole units.

export function toPiastres(value) {
    if (value == null || value === '') return null;
    const s = String(value).replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660)).replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x6F0)).replace(/٫/g, '.').replace(/[٬\s]/g, '').replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    if ((s.indexOf('.') === -1 ? s.length : s.indexOf('.')) > 12) return null; // cap: under 1 trillion EGP
    const dot = s.indexOf('.');
    const whole = dot === -1 ? s : s.slice(0, dot);
    const frac = dot === -1 ? '' : (s.slice(dot + 1) + '00').slice(0, 2);
    return parseInt(whole, 10) * 100 + (frac ? parseInt(frac, 10) : 0);
}

export const purchaseTotal = (p) => p.lines.filter(l => !l.returned).reduce((a, l) => a + l.total, 0);
export const lowThreshold = (p, settings) => (p.lowAt != null ? p.lowAt : settings.lowAt);
export const debtRemaining = (d) => Math.max(0, d.total - d.paid);
export const saleNetQty = (s) => s.qty - s.returnedQty;
// Tax booked on the line is part of what the customer owes only when it was added on top ('inclusive' keeps it inside the price).
export const saleNetTotal = (s) => { const q = saleNetQty(s); const f = s.qty ? q / s.qty : 0; const base = q * s.price - Math.round((s.invDisc || 0) * f); const tax = s.taxIncl ? 0 : Math.round((s.tax || 0) * f); return base + tax; };
// Tax on an amount, the same way the server does it: added on top, or already inside the price when inclusive.
export const taxOnLine = (amount, cfg) => { if (!cfg || !cfg.taxOn || !(cfg.taxRate > 0) || !(amount > 0)) return 0; return cfg.taxInclusive ? Math.round(amount * cfg.taxRate / (100 + cfg.taxRate)) : Math.round(amount * cfg.taxRate / 100); };
export const saleReturnedValue = (s) => s.returnedQty * s.price;

function adjustStock(products, productId, delta) {
    return products.map(p => p.id === productId ? { ...p, qty: p.qty + delta } : p);
}
function ensureParty(list, name, id, ts) {
    const trimmed = (name || '').trim();
    if (!trimmed) return list;
    return list.some(p => p.name === trimmed) ? list : [...list, { id, name: trimmed, createdAt: ts }];
}

export function emptyState() {
    return {
        products: [], sales: [], purchases: [], services: [],
        expenses: [], cashIns: [], advances: [], customers: [], suppliers: [], debts: [], payments: [],
        settings: { currency: 'ج.م', lowAt: 3 },
    };
}

// ---------- products ----------
export function addProduct(state, input, id, ts) {
    if (!input.name || !input.name.trim()) return { ok: false, error: 'اكتب اسم المنتج.' };
    const cost = toPiastres(input.cost), price = toPiastres(input.price);
    if (input.qty < 0 || cost == null || price == null) return { ok: false, error: 'راجع الأرقام: الكمية صفر أو أكتر والأسعار بحد أقصى خانتين بعد العلامة.' };
    const product = {
        id, createdAt: ts,
        name: input.name.trim(),
        category: (input.category || '').trim() || 'عام',
        barcode: (input.barcode || '').trim(),
        qty: Math.round(input.qty), cost, price,
        lowAt: input.lowAt != null && input.lowAt !== '' ? Math.round(input.lowAt) : null,
    };
    return { ok: true, state: { ...state, products: [...state.products, product] } };
}

// ---------- sales ----------
// method: 'cash' | 'credit' | 'vodafone'
export function recordSale(state, productId, qty, customer, method, id, ts) {
    const product = state.products.find(p => p.id === productId);
    if (!product) return { ok: false, error: 'اختار المنتج.' };
    qty = Math.round(qty);
    if (qty < 1) return { ok: false, error: 'الكمية لازم تكون قطعة على الأقل.' };
    if (product.qty < qty) return { ok: false, error: `المخزون مش كفاية، المتاح ${product.qty} قطعة.` };
    return finishSale(state, {
        productId, name: product.name, qty,
        price: product.price, cost: product.cost, costUnknown: false,
        total: product.price * qty, uncoded: false,
    }, customer, method, id, ts);
}

// Ad-hoc sale of an item that is not registered in inventory (no stock effect).
// cost may be omitted: then the sale is marked costUnknown and stays out of the asserted net profit.
export function recordUncodedSale(state, name, qty, price, cost, customer, method, id, ts) {
    if (!name || !name.trim()) return { ok: false, error: 'اكتب اسم الصنف.' };
    qty = Math.round(qty);
    const priceP = toPiastres(price);
    if (qty < 1 || priceP == null || priceP < 1) return { ok: false, error: 'اكتب كمية وسعر صحيحين.' };
    const costP = toPiastres(cost);
    const costUnknown = costP == null;
    if (!costUnknown && costP < 0) return { ok: false, error: 'التكلفة لازم تكون صفر أو أكتر.' };
    return finishSale(state, {
        productId: null, name: name.trim(), qty,
        price: priceP, cost: costUnknown ? 0 : costP, costUnknown,
        total: priceP * qty, uncoded: true,
    }, customer, method, id, ts);
}

function finishSale(state, line, customer, method, id, ts) {
    const credit = method === 'credit';
    const custName = (customer || '').trim() || (credit ? '' : 'زبون نقدي');
    if (credit && !custName) return { ok: false, error: 'البيع الآجل محتاج اسم العميل.' };
    const sale = {
        id, ...line,
        customer: custName || 'زبون نقدي',
        method: credit ? 'credit' : (method === 'vodafone' ? 'vodafone' : 'cash'),
        credit, ts, returnedQty: 0, refunds: [],
    };
    let next = {
        ...state,
        products: line.productId ? adjustStock(state.products, line.productId, -line.qty) : state.products,
        sales: [sale, ...state.sales],
        customers: ensureParty(state.customers, sale.customer, 'c' + id, ts),
    };
    if (credit) {
        next = { ...next, debts: [{ id: 'd' + id, customer: sale.customer, total: sale.total, paid: 0, ts, saleId: id }, ...next.debts] };
    }
    return { ok: true, state: next };
}

// Partial-return aware. qty omitted means everything still outstanding.
// Cash/vodafone: a wallet refund entry is recorded on the sale (original sale entry stays for audit).
// Credit: the debt shrinks by the returned value; money already paid beyond the new remaining debt is
// refunded as a negative payment entry (original payment records stay for audit).
export function returnSale(state, saleId, qty, id, ts) {
    const sale = state.sales.find(s => s.id === saleId);
    if (!sale) return { ok: false, error: 'البيعة مش موجودة.' };
    const remaining = saleNetQty(sale);
    if (remaining < 1) return { ok: false, error: 'البيعة دي اترجعت بالكامل قبل كده.' };
    qty = qty == null ? remaining : Math.round(qty);
    if (qty < 1) return { ok: false, error: 'اكتب كمية مرتجع صحيحة.' };
    if (qty > remaining) return { ok: false, error: `أكبر كمية ممكن ترجع من البيعة دي ${remaining} قطعة.` };
    const amount = sale.price * qty;

    let debts = state.debts;
    let payments = state.payments;
    let refunds = sale.refunds;
    if (sale.credit) {
        const debt = state.debts.find(d => d.saleId === saleId);
        if (debt) {
            const newTotal = Math.max(0, debt.total - amount);
            const overpaid = Math.max(0, debt.paid - newTotal);
            if (overpaid > 0) {
                const avail = { cash: 0, vodafone: 0 }, order = [];
                for (const p of [...state.payments].filter(p => p.debtId === debt.id).sort((a, b) => b.ts - a.ts)) { const k = p.wallet === 'vodafone' ? 'vodafone' : 'cash'; avail[k] += p.amount; if (p.amount > 0 && !order.includes(k)) order.push(k); }
                let left = overpaid, j = 0;
                for (const k of order.concat(['cash', 'vodafone'].filter(x => !order.includes(x)))) {
                    const take = Math.min(left, Math.max(0, avail[k])); if (take <= 0) continue; left -= take;
                    payments = [{ id: 'r' + (id || saleId + ':' + qty) + (j++ ? '.' + j : ''), customer: debt.customer, amount: -take, ts: ts || Date.now(), debtId: debt.id, saleId, wallet: k }, ...payments];
                }
                if (left > 0) payments = [{ id: 'r' + (id || saleId + ':' + qty) + '.x', customer: debt.customer, amount: -left, ts: ts || Date.now(), debtId: debt.id, saleId, wallet: 'cash' }, ...payments];
            }
            if (newTotal === 0) {
                debts = state.debts.filter(d => d.id !== debt.id);
            } else {
                debts = state.debts.map(d => d.id === debt.id ? { ...d, total: newTotal, paid: d.paid - overpaid } : d);
            }
        }
    } else {
        refunds = [...sale.refunds, { qty, amount, ts: ts || Date.now(), wallet: sale.method }];
    }

    return {
        ok: true,
        state: {
            ...state, debts, payments,
            saleReturns: [...(state.saleReturns || []), { saleId, qty, amount, ts: ts || Date.now(), credit: !!sale.credit }],
            products: sale.productId ? adjustStock(state.products, sale.productId, qty) : state.products,
            sales: state.sales.map(s => s.id === saleId ? { ...s, returnedQty: s.returnedQty + qty, refunds } : s),
        },
    };
}

// ---------- services ----------
export function addService(state, desc, customer, price, id, ts) {
    if (!desc || !desc.trim()) return { ok: false, error: 'اكتب وصف الخدمة.' };
    const priceP = toPiastres(price);
    if (priceP == null || priceP <= 0) return { ok: false, error: 'اكتب سعر صحيح.' };
    const cust = (customer || '').trim() || 'زبون';
    const job = { id, desc: desc.trim(), customer: cust, price: priceP, done: false, ts };
    return {
        ok: true,
        state: {
            ...state,
            services: [job, ...state.services],
            customers: ensureParty(state.customers, cust, 'c' + id, ts),
        },
    };
}
export function toggleService(state, id) {
    return { ok: true, state: { ...state, services: state.services.map(s => s.id === id ? { ...s, done: !s.done } : s) } };
}

// ---------- purchases ----------
// Lines carry cost as decimal-pounds input (parsed by toPiastres) or as costPiastres (already integer piastres).
function lineCostPiastres(line) {
    if (line.costPiastres != null) return Number.isInteger(line.costPiastres) && line.costPiastres >= 0 ? line.costPiastres : null;
    return toPiastres(line.cost);
}
export function recordPurchase(state, supplier, lines, id, ts) {
    const sup = (supplier || '').trim() || 'مورد';
    if (!lines.length) return { ok: false, error: 'الفاتورة محتاجة صنف واحد على الأقل.' };
    const parsed = [];
    for (const line of lines) {
        const product = state.products.find(p => p.id === line.productId);
        if (!product) return { ok: false, error: 'في صنف مش موجود في المخزون.' };
        const qty = Math.round(line.qty), cost = lineCostPiastres(line);
        if (qty < 1 || cost == null) return { ok: false, error: 'راجع الكميات وأسعار الشراء.' };
        parsed.push({ productId: line.productId, name: product.name, qty, cost, total: qty * cost, returned: false });
    }
    let products = state.products;
    for (const line of parsed) products = adjustStock(products, line.productId, line.qty);
    for (const line of parsed) products = products.map(p => p.id === line.productId ? { ...p, cost: line.cost } : p);
    const purchase = { id, supplier: sup, ts, lines: parsed };
    return {
        ok: true,
        state: {
            ...state, products,
            purchases: [purchase, ...state.purchases],
            suppliers: ensureParty(state.suppliers, sup, 's' + id, ts),
        },
    };
}

export function editPurchase(state, purchaseId, supplier, lines) {
    const purchase = state.purchases.find(p => p.id === purchaseId);
    if (!purchase) return { ok: false, error: 'الفاتورة مش موجودة.' };
    if (!lines.length) return { ok: false, error: 'الفاتورة محتاجة صنف واحد على الأقل، ولو عايز تلغيها ارجع الأصناف مرتجع.' };
    const parsed = [];
    for (const line of lines) {
        const product = state.products.find(p => p.id === line.productId);
        if (!product) return { ok: false, error: 'في صنف مش موجود في المخزون.' };
        const qty = Math.round(line.qty), cost = lineCostPiastres(line);
        if (qty < 1 || cost == null) return { ok: false, error: 'راجع الكميات وأسعار الشراء.' };
        parsed.push({ productId: line.productId, name: product.name, qty, cost, total: qty * cost, returned: false });
    }
    const deltas = new Map();
    for (const l of purchase.lines) if (!l.returned) deltas.set(l.productId, (deltas.get(l.productId) || 0) - l.qty);
    for (const l of parsed) deltas.set(l.productId, (deltas.get(l.productId) || 0) + l.qty);
    let products = state.products;
    for (const [pid, delta] of deltas) {
        const product = products.find(p => p.id === pid);
        if (product.qty + delta < 0) return { ok: false, error: `التعديل هيخلي مخزون «${product.name}» بالسالب، راجع الكميات.` };
    }
    for (const [pid, delta] of deltas) products = adjustStock(products, pid, delta);
    for (const l of parsed) products = products.map(p => p.id === l.productId ? { ...p, cost: l.cost } : p);
    const edited = { ...purchase, supplier: (supplier || '').trim() || purchase.supplier, lines: parsed };
    return {
        ok: true,
        state: {
            ...state, products,
            purchases: state.purchases.map(p => p.id === purchaseId ? edited : p),
            suppliers: ensureParty(state.suppliers, edited.supplier, 'se' + purchaseId, purchase.ts),
        },
    };
}

export function returnPurchaseLine(state, purchaseId, lineIndex) {
    const purchase = state.purchases.find(p => p.id === purchaseId);
    if (!purchase) return { ok: false, error: 'الفاتورة مش موجودة.' };
    const line = purchase.lines[lineIndex];
    if (!line || line.returned) return { ok: false, error: 'السطر ده اترجع قبل كده.' };
    const product = state.products.find(p => p.id === line.productId);
    if (!product) return { ok: false, error: 'الصنف مش موجود في المخزون.' };
    if (product.qty < line.qty) return { ok: false, error: `مش هينفع المرتجع، المتاح من «${product.name}» دلوقتي ${product.qty} قطعة بس.` };
    return {
        ok: true,
        state: {
            ...state,
            products: adjustStock(state.products, line.productId, -line.qty),
            purchases: state.purchases.map(p => p.id === purchaseId
                ? { ...p, lines: p.lines.map((l, i) => i === lineIndex ? { ...l, returned: true } : l) }
                : p),
        },
    };
}

// ---------- expenses ----------
export function addExpense(state, label, amount, id, ts) {
    if (!label || !label.trim()) return { ok: false, error: 'اكتب بيان المصروف.' };
    const amountP = toPiastres(amount);
    if (amountP == null || amountP <= 0) return { ok: false, error: 'اكتب مبلغ صحيح.' };
    return { ok: true, state: { ...state, expenses: [{ id, label: label.trim(), amount: amountP, ts }, ...state.expenses] } };
}

// ---------- debts ----------
export function addManualDebt(state, customer, amount, id, ts) {
    const cust = (customer || '').trim();
    if (!cust) return { ok: false, error: 'اكتب اسم العميل.' };
    const amountP = toPiastres(amount);
    if (amountP == null || amountP <= 0) return { ok: false, error: 'اكتب مبلغ صحيح.' };
    return {
        ok: true,
        state: {
            ...state,
            debts: [{ id, customer: cust, total: amountP, paid: 0, ts, saleId: null }, ...state.debts],
            customers: ensureParty(state.customers, cust, 'c' + id, ts),
        },
    };
}

export function recordDebtPayment(state, debtId, amount, id, ts) {
    const debt = state.debts.find(d => d.id === debtId);
    if (!debt) return { ok: false, error: 'الدين مش موجود.' };
    const amountP = toPiastres(amount);
    if (amountP == null || amountP <= 0) return { ok: false, error: 'اكتب مبلغ صحيح.' };
    const applied = Math.min(amountP, debtRemaining(debt));
    if (applied <= 0) return { ok: false, error: 'الدين ده اتسدد كامل.' };
    return {
        ok: true,
        state: {
            ...state,
            debts: state.debts.map(d => d.id === debtId ? { ...d, paid: d.paid + applied } : d),
            payments: [{ id, customer: debt.customer, amount: applied, ts, debtId, saleId: debt.saleId || null }, ...state.payments],
        },
    };
}

// ---------- supplier credit ----------
// A credit purchase (id in state.supplierCredits) adds stock but moves no cash; payments reduce what is owed. Owed never goes below 0 per purchase.
export function purchaseOwed(state, p) {
    if (!(state.supplierCredits || []).includes(p.id)) return 0;
    const paid = (state.supplierPayments || []).filter(x => x.purchaseId === p.id).reduce((a, x) => a + x.amount, 0);
    return Math.max(0, purchaseTotal(p) - paid);
}
// Paid more than a credit purchase now totals (a line was returned after payment): the supplier owes it back. Reported, never auto-applied.
export function supplierOverpaid(state) {
    const m = new Map(), credit = new Set(state.supplierCredits || []);
    for (const p of state.purchases || []) {
        if (!credit.has(p.id)) continue;
        const paid = (state.supplierPayments || []).filter(x => x.purchaseId === p.id).reduce((a, x) => a + x.amount, 0);
        const ex = paid - purchaseTotal(p); if (ex > 0) m.set(p.supplier, (m.get(p.supplier) || 0) + ex);
    }
    return m;
}
export function oldDebtOwed(state, d) {
    const paid = (state.supplierPayments || []).filter(x => x.purchaseId === 'od:' + d.id).reduce((a, x) => a + x.amount, 0);
    return Math.max(0, d.amount - paid);
}
export function supplierOwed(state, scope) {
    // scope: undefined = everything (unchanged); 'shop' = shop purchases + old debts only; 'maint' = maintenance purchases only.
    const m = new Map();
    if (scope !== 'maint') for (const d of state.supplierOldDebts || []) { const o = oldDebtOwed(state, d); if (o > 0) m.set(d.supplier, (m.get(d.supplier) || 0) + o); }
    for (const p of state.purchases || []) { const isM = !!(p.fromMaint || p.maint); if (scope === 'shop' && isM) continue; if (scope === 'maint' && !isM) continue; const o = purchaseOwed(state, p); if (o > 0) m.set(p.supplier, (m.get(p.supplier) || 0) + o); }
    return m;
}

// ---------- reports ----------
// Wallets: 'cash' is the drawer, 'vodafone' is the Vodafone Cash wallet. Ledger entries carry their wallet.
// Sales keep their original entry for audit; returns add separate negative refund entries.
export const WALLET_LABEL = { vodafone: 'محفظة فودافون كاش', ip: 'محفظة إنستا باي', svc_wallet: 'محفظة الخدمات', fawry_cash: 'خزنة فوري (كاش)', fawry: 'خزنة ماكينة فوري' };
export const VF_MAIN_FROM = 1796148000000; // same value as in worker.js: VF-paid sales from here on are booked in the main safe
export const VF_WALLET_FROM = 1796680800000; // ٨ ديسمبر ٢٠٢٦ ٠٠:٠٠ (القاهرة): قاعدة ١ ديسمبر اتلغت — بيع فودافون كاش بيرجع لمحفظة فودافون كاش، والأرقام اللي قبل النهارده زي ما هي
export function cashLedger(state) {
    const entries = [];
    const dl = new Map((state.deptLinks || []).filter(l => l.account !== 'ipname').map(l => [l.kind + ':' + l.id, l.account]));
    // من ٨ ديسمبر: بيع إنستا باي بيروح محفظة إنستا باي مش خزنة الكاش (قاعدة الربط الثابتة)
    const ipSet = new Set((state.deptLinks || []).filter(l => l.kind === 'sale' && (l.account === 'ip' || l.account === 'ipname')).map(l => l.id));
    // تقسيم الدفع (بند 1): الفاتورة المقسّمة بتتحسب من سطور الدفع بتاعتها (كل مبلغ على خزنتها)، مش من طريقة واحدة.
    const paysByInv = new Map();
    for (const p of (state.salePays || [])) { const k = p.invoiceId; if (!k) continue; if (!paysByInv.has(k)) paysByInv.set(k, []); paysByInv.get(k).push(p); }
    const paysDone = new Set();
    for (const s of state.sales) {
        const ipNew = s.ts >= VF_WALLET_FROM && (s.method === 'instapay' || s.method === 'ip' || ipSet.has(s.id));
        const sp = s.invoiceId ? paysByInv.get(s.invoiceId) : null;
        if (sp && sp.length) {
            if (!paysDone.has(s.invoiceId)) {
                paysDone.add(s.invoiceId);
                for (const q of sp) entries.push({ ts: q.ts, label: 'بيع مقسّم — ' + (q.method === 'vodafone' ? 'فودافون كاش' : 'نقدي'), amount: q.amount, kind: 'sale', wallet: q.method === 'vodafone' ? 'vodafone' : 'cash' });
            }
        } else if (!s.credit && !dl.has('sale:' + s.id) && !ipNew) entries.push({ ts: s.ts, label: `بيع ${s.method === 'vodafone' ? 'فودافون كاش' : 'نقدي'}: ${s.name} × ${s.qty}${(!s.taxIncl && s.tax > 0) ? ' + ضريبة' : ''}`, amount: s.total + (s.taxIncl ? 0 : (s.tax || 0)), kind: 'sale', wallet: (s.method === 'vodafone' && (s.ts < VF_MAIN_FROM || s.ts >= VF_WALLET_FROM)) ? 'vodafone' : 'cash' });
        for (const r of dl.get('sale:' + s.id) === 'wallet' ? [] : dl.has('sale:' + s.id) ? [] : (s.refunds || [])) entries.push({ ts: r.ts, label: `مرتجع بيع: ${s.name} × ${r.qty}`, amount: -r.amount, kind: 'sale-refund', wallet: r.wallet });
    }
    // Customer returns of a sale paid into the Vodafone Cash department wallet are refunded from the shop treasury (user 20:33); the department wallet keeps the money until it is settled to the shop.
    for (const s of state.sales) if (dl.get('sale:' + s.id) === 'wallet') for (const r of s.refunds || []) entries.push({ ts: r.ts, label: `مرتجع بيع (فودافون كاش، من الخزنة): ${s.name} × ${r.qty}`, amount: -r.amount, kind: 'sale-refund', wallet: 'cash' });
    // Maintenance money: method 'maint' goes to the maintenance safe (its own ledger below), a dept link sends it to the wallet department's account, otherwise the shop ledger as before.
    // عربون الصيانة: دخل الخزنة/المحفظة وقت الاستلام، وبينخصم من مبلغ الخدمة وقت التحصيل عشان مايتحسبش مرتين.
    for (const r of (state.repairs || [])) {
        const d = r.deposit || 0; if (!(d > 0)) continue;
        const w = r.depositMethod === 'vodafone' ? 'vodafone' : 'cash';
        const who = (r.device || 'جهاز') + (r.customer ? ' · ' + r.customer : '');
        entries.push({ ts: r.depositTs || r.ts, label: 'عربون صيانة: ' + who, amount: d, kind: 'repair-deposit', wallet: w });
        if (r.depositRefunded) entries.push({ ts: r.depositRefundTs || r.ts, label: 'رد عربون صيانة: ' + who, amount: -d, kind: 'repair-deposit-refund', wallet: w });
    }
    for (const s of state.services) { if (dl.has('service:' + s.id)) continue; entries.push({ ts: s.ts, label: `خدمة: ${s.desc}`, amount: s.price, kind: 'service', wallet: s.method === 'maint' ? 'maint' : s.method === 'vodafone' ? 'vodafone' : 'cash' }); }
    // v31.18: تحصيل بمحفظة إنستا باي بيتسجل في حساب إنستا باي (dept_links) ومش بيتحسب كاش في خزنة المحل.
    const ipPay = (p) => p.wallet === 'ip' && dl.get('payment:' + p.id) === 'ip';
    for (const p of state.payments) if (!(p.amount >= 0 && (dl.get('payment:' + p.id) === 'wallet' || ipPay(p)))) entries.push(p.amount >= 0
        ? { ts: p.ts, label: `سداد دين من ${p.customer}`, amount: p.amount, kind: 'payment', wallet: p.wallet === 'vodafone' ? 'vodafone' : 'cash' }
        : { ts: p.ts, label: `رد مبلغ مسدد لـ ${p.customer}`, amount: p.amount, kind: 'refund', wallet: p.wallet === 'vodafone' ? 'vodafone' : 'cash' });
    const credit = new Set(state.supplierCredits || []);
    // A supplier payment is recorded per purchase (oldest first), so it leaves the same safe the purchase belongs to: a maintenance purchase is repaid from the maintenance safe, a shop purchase or an old debt from the shop. A payment spanning both is split by invoice.
    const mP = new Set((state.purchases || []).filter(p => p.fromMaint || p.maint).map(p => p.id));
    for (const sp of state.supplierPayments || []) entries.push({ ts: sp.ts, label: `سداد مورد: ${sp.supplier}${mP.has(sp.purchaseId) ? ' (فاتورة صيانة)' : ''}`, amount: -sp.amount, kind: 'supplier-payment', wallet: mP.has(sp.purchaseId) ? 'maint' : (sp.wallet === 'vodafone' ? 'vodafone' : 'cash') });
    for (const p of state.purchases) if (!dl.has('purchase:' + p.id) && !credit.has(p.id)) for (const l of p.lines) if (!l.returned) entries.push({ ts: p.ts, label: `شراء: ${l.name} × ${l.qty} من ${p.supplier}`, amount: -l.total, kind: 'purchase', wallet: p.fromMaint ? 'maint' : 'cash' });
    for (const e of state.expenses) entries.push({ ts: e.ts, label: `مصروف: ${e.label}`, amount: -e.amount, kind: 'expense', wallet: 'cash' });
    // Late fees on installments (group 3): money that comes into the safe on collection, never part of a sale or a debt.
    for (const f of (state.instFees || [])) entries.push({ ts: f.ts, label: `غرامة تأخير قسط: ${f.customer || 'عميل'}`, amount: f.amount, kind: 'late-fee', wallet: 'cash' });
    for (const c of state.cashIns || []) entries.push({ ts: c.ts, label: `إضافة فلوس${c.note ? ': ' + c.note : ''}${c.wallet === 'vodafone' ? ' (فودافون كاش)' : ''}`, amount: c.amount, kind: 'topup', wallet: c.wallet === 'vodafone' ? 'vodafone' : 'cash' });
    for (const f of state.maintFunds || []) entries.push({ ts: f.ts, label: `دعم من الإدارة${f.note ? ': ' + f.note : ''}`, amount: f.amount, kind: 'maint-fund', wallet: 'maint' });
    // «نقل فلوس المحافظ للخزنة الرئيسية»: حركة داخلية واحدة — المحفظة بتنقص والخزنة بتزيد بنفس المبلغ، مش دخل ولا مصروف.
    for (const w of (state.walletTransfers || [])) {
        const lb = 'نقل من ' + (WALLET_LABEL[w.account] || w.account) + ' للخزنة الرئيسية' + (w.note ? ': ' + w.note : '');
        entries.push({ ts: w.ts, label: lb, amount: w.amount, kind: 'wallet-transfer', wallet: 'cash' });
        if (w.account === 'vodafone') entries.push({ ts: w.ts, label: lb, amount: -w.amount, kind: 'wallet-transfer', wallet: 'vodafone' });
    }
    for (const a of state.advances || []) {
        const who = a.kind === 'employee' ? 'موظف' : a.kind === 'manager' ? 'مدير' : 'شخص';
        entries.push({ ts: a.ts, label: `سلفة ${who}: ${a.person}`, amount: -a.amount, kind: 'advance', wallet: 'cash' });
        for (const r of a.repayments || []) entries.push({ ts: r.ts, label: `سداد سلفة ${who}: ${a.person}`, amount: r.amount, kind: 'advance-repay', wallet: 'cash' });
    }
    for (const x of state.svc || []) {
        if (x.kind === 'ip_settle') entries.push({ ts: x.ts, label: 'تسوية: المحل سدد لمحفظة إنستا باي', amount: -x.amount, kind: 'interdept', wallet: 'cash' });
        if (x.kind === 'vf_settle') entries.push({ ts: x.ts, label: 'تسوية: المحل سدد لمحفظة فودافون كاش', amount: -x.amount, kind: 'interdept', wallet: 'cash' });
        else if (x.kind === 'settle_main_pays') entries.push({ ts: x.ts, label: 'تسوية: المحل سدد لدرج الكاش', amount: -x.amount, kind: 'interdept', wallet: 'cash' });
        else if (x.kind === 'own_fund' && x.name === 'cash') entries.push({ ts: x.ts, label: 'دعم من فلوس صاحب المحل', amount: x.amount, kind: 'owner', wallet: 'cash' });
        else if (x.kind === 'own_take' && x.name === 'cash') entries.push({ ts: x.ts, label: 'سحب شخصي من الخزنة', amount: -x.amount, kind: 'owner', wallet: 'cash' });
        else if (x.kind === 'settle_dept_pays') entries.push({ ts: x.ts, label: 'تسوية: درج الكاش سدد للمحل', amount: x.amount, kind: 'interdept', wallet: 'cash' });
        else if (x.kind === 'ip_pays_shop') entries.push({ ts: x.ts, label: 'تسوية: محفظة إنستا باي سددت للمحل', amount: x.amount, kind: 'interdept', wallet: 'cash' });
        else if (x.kind === 'fawry_settle_out') entries.push({ ts: x.ts, label: 'تسوية: خزنة ماكينة فوري سددت للمحل', amount: x.amount, kind: 'interdept', wallet: 'cash' });
    }
    const oc = (state.settings && state.settings.openCash) || 0, ov = (state.settings && state.settings.openVodafone) || 0;
    if (oc) entries.push({ ts: 0, label: 'رصيد افتتاحي', amount: oc, kind: 'opening', wallet: 'cash' });
    if (ov) entries.push({ ts: 0, label: 'رصيد افتتاحي', amount: ov, kind: 'opening', wallet: 'vodafone' });
    // The maintenance safe is its own ledger: opening balance 0 (nothing moved from the shop), never part of the shop total.
    const maintEntries = entries.filter(e => e.wallet === 'maint').sort((a, b) => b.ts - a.ts);
    for (let i = entries.length - 1; i >= 0; i--) if (entries[i].wallet === 'maint') entries.splice(i, 1);
    entries.sort((a, b) => b.ts - a.ts);
    const sum = (w) => entries.filter(e => (w ? e.wallet === w : true)).reduce((a, e) => a + e.amount, 0);
    const balance = sum(null);
    const totalIn = entries.filter(e => e.amount > 0 && e.kind !== 'interdept' && e.kind !== 'wallet-transfer').reduce((a, e) => a + e.amount, 0);
    const totalOut = entries.filter(e => e.amount < 0 && e.kind !== 'interdept' && e.kind !== 'wallet-transfer').reduce((a, e) => a - e.amount, 0);
    return { entries, balance, cashBalance: sum('cash'), vodafoneBalance: sum('vodafone'), totalIn, totalOut, maintEntries, maintBalance: maintEntries.reduce((a, e) => a + e.amount, 0) };
}

// Services ledger summary (independent business: own drawer svcCash = openings + card sales - rep repayments; own wallet svcWallet = opening - transfers - commission). Fawry terminal balance = opening + rep funding + wallet transfers (principal only) - cost of cards sold.
// Transfer commission is a funding cost (reduces services profit), never a sale.
// Rep owed = funded on credit - repaid. Profit = card price - card cost only (never principal).
export function svcSummary(state) {
    let cashOpen = 0, walletOpen = 0, open = 0, fund = 0, repaid = 0, cost = 0, sales = 0, tr = 0, fcost = 0, wIn = 0, wOut = 0, cIn = 0, cOut = 0, coFee = 0, opFee = 0, opCost = 0, trNet = 0, trFees = 0, trCo = 0, ipW = 0, ipC = 0, ipNet = 0, ipFees = 0, ipCo = 0, ipOwed = 0, vfBuy = 0, vfSettle = 0, vfOwed = 0, repFee = 0, ownBal = 0, ownMachine = 0, fawryCashOpen = 0, fawrySettled = 0, fawryRepOut = 0;
    const dl = new Map((state.deptLinks || []).filter(l => l.account !== 'ipname').map(l => [l.kind + ':' + l.id, l.account]));
    let owedToMain = 0, owedToCash = 0, fundW = 0, fundD = 0, setW = 0, setD = 0, dmW = 0, dmD = 0, dsW = 0, dsD = 0, dsUnscoped = 0;   // dm*: department owes the shop per account; ds*: settled by that account
    let ipSaleHeld = 0;
    const dlIp = new Map((state.deptLinks || []).filter(l => l.kind === 'sale' && (l.account === 'ip' || l.account === 'ipname')).map(l => [l.id, 'ip']));
    for (const s of state.sales || []) {
        const acct = dl.get('sale:' + s.id) || (s.ts >= VF_WALLET_FROM ? (dlIp.get(s.id) || (['instapay', 'ip'].includes(s.method) ? 'ip' : '')) : ''); if (!acct) continue;
        if (acct === 'ip') { const nn = s.total - (s.refunds || []).reduce((a, r) => a + r.amount, 0); ipW += nn; ipSaleHeld += nn; continue; }
        const net = acct === 'wallet' ? s.total : s.total - (s.refunds || []).reduce((a, r) => a + r.amount, 0);
        owedToMain += net; if (acct === 'wallet') { wIn += net; dmW += net; } else { cIn += net; dmD += net; }
    }
    for (const p of state.payments || []) { const ac = dl.get('payment:' + p.id); if (p.amount >= 0 && p.wallet === 'ip' && ac === 'ip') { ipW += p.amount; ipSaleHeld += p.amount; } if (p.amount >= 0 && ac === 'wallet') { owedToMain += p.amount; wIn += p.amount; dmW += p.amount; } }
    for (const s of state.services || []) { const acct = dl.get('service:' + s.id); if (!acct) continue; owedToMain += s.price; if (acct === 'wallet') { wIn += s.price; dmW += s.price; } else { cIn += s.price; dmD += s.price; } }
    for (const p of state.purchases || []) {
        const acct = dl.get('purchase:' + p.id); if (!acct) continue;
        const net = p.lines.filter(l => !l.returned).reduce((a, l) => a + l.total, 0);
        if (acct === 'ip') { ipW -= net; ipOwed += net; continue; }
        owedToCash += net; if (acct === 'wallet') { wOut += net; fundW += net; } else { cOut += net; fundD += net; }
    }
    for (const x of state.svc || []) {
        if (x.kind === 'settle_main_pays') { owedToCash -= x.amount; if (x.name === 'wallet') { wIn += x.amount; setW += x.amount; } else { cIn += x.amount; setD += x.amount; } }
        else if (x.kind === 'settle_dept_pays') { owedToMain -= x.amount; if (x.name === 'wallet') { wOut += x.amount; dsW += x.amount; } else { cOut += x.amount; if (x.name === 'drawer') dsD += x.amount; else dsUnscoped += x.amount; } }
        else if (x.kind === 'fawry_open') open += x.amount;
        else if (x.kind === 'fawry_cash_open') fawryCashOpen += x.amount;
        else if (x.kind === 'fawry_settle_out') fawrySettled += x.amount;
        else if (x.kind === 'cash_open') cashOpen += x.amount;
        else if (x.kind === 'wallet_open') walletOpen += x.amount;
        else if (x.kind === 'rep_offer') { ownMachine += x.amount; wOut += x.amount + (x.cost || 0); repFee += x.cost || 0; }
        else if (x.kind === 'rep_fund') fund += x.amount;
        else if (x.kind === 'rep_repay') { repaid += x.amount; if (x.name === 'vf') { wOut += x.amount + (x.cost || 0); } else { fawryRepOut += x.amount + (x.cost || 0); } repFee += x.cost || 0; }
        else if (x.kind === 'machine_fund') { ownMachine += x.amount; const t = x.amount + (x.cost || 0); if (x.name === 'wallet') wOut += t; else cOut += t; repFee += x.cost || 0; }
        else if (x.kind === 'vf_withdraw') { const f = x.fee || 0; if (x.name === 'on_wallet') { wIn += x.amount + f; cOut += x.amount; } else { wIn += x.amount; cOut += x.amount - f; } opFee += f; }
        else if (x.kind === 'vf_deposit') { const f = x.fee || 0; const c = x.cost || 0; wOut += x.amount; cIn += x.amount + f; opFee += f; coFee += c; if (x.name === 'cash_on_top:wallet') wOut += c; else if (x.name === 'cash_on_top:cash') cOut += c; }
        else if (x.kind === 'tr_send') { const ex = svcExtra(x); wOut += x.amount; cIn += (ex.collected || 0); trFees += x.fee || 0; trCo += x.cost || 0; trNet += (ex.collected || 0) - x.amount - (x.cost || 0); }
        else if (x.kind === 'ip_send') { const ex = svcExtra(x); ipW -= x.amount; ipC += (ex.collected || 0); ipFees += x.fee || 0; ipCo += x.cost || 0; ipNet += (x.fee || 0) - (x.cost || 0); }
        else if (x.kind === 'own_fund' || x.kind === 'own_take') { const sg = x.kind === 'own_fund' ? 1 : -1, d = sg * x.amount; ownBal += d; if (x.name === 'machine') ownMachine += d; else if (x.name === 'svc_drawer') cIn += d; else if (x.name === 'svc_wallet') wIn += d; else if (x.name === 'ip_wallet') ipW += d; else if (x.name === 'ip_drawer') ipC += d; }
        else if (x.kind === 'ip_to_vf') { const c = x.cost || 0; ipW -= x.amount + c; wIn += x.amount; ipCo += c; ipNet -= c; }
        else if (x.kind === 'ip_buy') { ipW -= x.amount; ipOwed += x.amount; }
        else if (x.kind === 'ip_settle') { ipW += x.amount; ipOwed -= x.amount; }
        else if (x.kind === 'vf_buy') { if (svcExtra(x).src === 'drawer') { cOut += x.amount; owedToCash += x.amount; fundD += x.amount; } else { vfBuy += x.amount; vfOwed += x.amount; } }
        else if (x.kind === 'vf_settle') { vfSettle += x.amount; vfOwed -= x.amount; }
        else if (x.kind === 'ip_pays_shop') { ipW -= x.amount; ipSaleHeld -= x.amount; }
        else if (x.kind === 'ip_recv') { ipW += x.amount; ipC -= x.amount - (x.fee || 0); ipFees += x.fee || 0; ipNet += x.fee || 0; }
        else if (x.kind === 'vf_to_fawry') { tr += x.amount; fcost += x.cost; }
        else if (x.kind === 'card_sale') { cost += x.cost; sales += x.amount; }
    }
    let wtIp = 0, wtSvc = 0, wtFawry = 0, wtFawryCash = 0;
    for (const w of (state.walletTransfers || [])) {
        if (w.account === 'ip') wtIp += w.amount;
        else if (w.account === 'svc_wallet') wtSvc += w.amount;
        else if (w.account === 'fawry') wtFawry += w.amount;
        else if (w.account === 'fawry_cash') wtFawryCash += w.amount;
    }
    return { ipOwesShop: ipSaleHeld, vfOwed: vfOwed, deptOwesWallet: dmW - dsW, deptOwesDrawer: dmD - dsD, deptSettledWallet: dsW, deptSettledDrawer: dsD, deptSettledUnscoped: dsUnscoped, deptOwedWalletGross: dmW, deptOwedDrawerGross: dmD, cashOwesMain: owedToMain, mainOwesCash: owedToCash, owedToWallet: fundW - setW, owedToDrawer: fundD - setD, fundedFromWallet: fundW, fundedFromDrawer: fundD, settledToWallet: setW, settledToDrawer: setD, svcCash: cashOpen - cOut + cIn, fawryCash: fawryCashOpen + sales - fawryRepOut - fawrySettled - wtFawryCash, fawrySettled: fawrySettled, svcWallet: walletOpen - tr - fcost + wIn - wOut - vfBuy + vfSettle - wtSvc, opFee: opFee, opProfit: opFee - coFee, companyFee: coFee, fawryBalance: open + fund + tr - cost + ownMachine - wtFawry, ownBalance: ownBal, fundingCost: fcost, netProfit: sales - cost - fcost + opFee - coFee + trNet - repFee, repFee: repFee, trNet: trNet, ipWallet: ipW - wtIp, ipOwed: ipOwed, ipCash: ipC, ipNet: ipNet, ipFees: ipFees, ipCoFee: ipCo, trFees: trFees, trCoFee: trCo, repOwed: fund - repaid, cardSales: sales, cardCost: cost, cardProfit: sales - cost };
}

function aggregate(rows) {
    const map = new Map();
    for (const r of rows) {
        const a = map.get(r.key) || { key: r.key, qty: 0, total: 0 };
        a.qty += r.qty; a.total += r.total; map.set(r.key, a);
    }
    return [...map.values()].sort((a, b) => b.total - a.total);
}
const netSales = (state) => state.sales.map(s => ({ ...s, netQty: saleNetQty(s), netTotal: saleNetTotal(s) })).filter(s => s.netQty > 0);
export const salesByProduct = (state) => aggregate(netSales(state).map(s => ({ key: s.name, qty: s.netQty, total: s.netTotal })));
export const salesByCustomer = (state) => aggregate(netSales(state).map(s => ({ key: s.customer, qty: s.netQty, total: s.netTotal })));
export const purchasesByProduct = (state) => aggregate(state.purchases.flatMap(p => p.lines.filter(l => !l.returned).map(l => ({ key: l.name, qty: l.qty, total: l.total }))));
export const purchasesBySupplier = (state) => aggregate(state.purchases.flatMap(p => p.lines.filter(l => !l.returned).map(l => ({ key: p.supplier, qty: l.qty, total: l.total }))));

export function profitLoss(state) {
    const active = netSales(state);
    const known = active.filter(s => !s.costUnknown);
    const unknown = active.filter(s => s.costUnknown);
    // Credit sales (cost known): cost-recovery-first. Nothing is profit until cumulative receipts on the
    // invoice exceed its cost; each receipt beyond cost is profit on the receipt date. In this
    // whole-history view that means: recognized revenue = money actually received (capped at the net sale),
    // recognized cost = min(received, net cost), profit = max(0, received - net cost).
    const debtBySale = new Map((state.debts || []).filter(d => d.saleId).map(d => [d.saleId, d]));
    let revenue = 0, cogs = 0, deferredProfit = 0;
    for (const s of known) {
        const netCost = s.netQty * s.cost;
        if (s.credit) {
            const d = debtBySale.get(s.id);
            const received = d ? Math.max(0, Math.min(d.paid, s.netTotal)) : 0;
            revenue += received; cogs += Math.min(received, netCost);
            deferredProfit += Math.max(0, (s.netTotal - netCost)) - Math.max(0, received - netCost);
        } else { revenue += s.netTotal; cogs += netCost; }
    }
    const unknownCostRevenue = unknown.reduce((a, s) => a + s.netTotal, 0);
    const servicesRevenue = state.services.reduce((a, s) => a + s.price, 0);
    const expensesTotal = state.expenses.reduce((a, e) => a + e.amount, 0);
    const returnsValue = state.sales.reduce((a, s) => a + saleReturnedValue(s), 0);
    const servicesCost = state.services.reduce((a, s) => a + (s.cost || 0), 0);
    const svcOpsProfit = (state.svc || []).reduce((a, x) => a + svcOpProfit(x), 0);
    const gross = revenue + servicesRevenue - cogs - servicesCost + svcOpsProfit;
    // Net profit asserts only sales whose cost is known; unknown-cost revenue is reported separately.
    return { revenue, servicesRevenue, servicesCost, svcOpsProfit, cogs, gross, expensesTotal, net: gross - expensesTotal, returnsValue, unknownCostRevenue, deferredProfit };
}

export function inventoryReport(state, now) {
    const monthStart = new Date(now); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
    const lowStock = state.products.filter(p => p.qty > 0 && p.qty <= lowThreshold(p, state.settings));
    const outOfStock = state.products.filter(p => p.qty === 0);
    return {
        totalProducts: state.products.length,
        addedThisMonth: state.products.filter(p => p.createdAt >= monthStart.getTime()).length,
        lowStock, outOfStock,
        customersCount: state.customers.length,
        suppliersCount: state.suppliers.length,
        stockValueCost: state.products.reduce((a, p) => a + p.qty * p.cost, 0),
        stockValueSale: state.products.reduce((a, p) => a + p.qty * p.price, 0),
        totalSales: netSales(state).reduce((a, s) => a + s.netTotal, 0),
        totalPurchases: state.purchases.reduce((a, p) => a + purchaseTotal(p), 0),
        debtsOpen: state.debts.reduce((a, d) => a + debtRemaining(d), 0),
    };
}

export const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };

export function dailySales(state, days, now) {
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
        const from = startOfDay(now) - i * 86400000;
        const to = from + 86400000;
        const sales = state.sales.filter(s => s.ts >= from && s.ts < to).reduce((a, s) => a + saleNetTotal(s), 0);
        const services = state.services.filter(s => s.ts >= from && s.ts < to).reduce((a, s) => a + s.price, 0);
        out.push({ label: new Date(from).toLocaleDateString('ar-EG', { weekday: 'short' }), value: sales + services, from });
    }
    return out;
}

// Outstanding on a manager / other-person advance. Employee advances are settled through salary, so 0 here.
export function advanceRemaining(a) {
    if (a.kind === 'employee') return 0;
    return a.amount - (a.repayments || []).reduce((s, r) => s + r.amount, 0);
}

// ---------- dated profit ledger (collection-date recognition, cost recovery first) ----------
// Cash and non-credit sales: profit on the sale date, refunds as negative entries on the refund date.
// Credit sales with a known cost: nothing is profit until cumulative receipts on the invoice exceed its cost; each
// receipt (payment row, with its own date) books f(after) - f(before) where f(c) = max(0, min(c, saleTotal) - cost).
// Refund rows (negative payments) reduce c on their own date. Every entry keeps the original invoice and sale date.
// Anything that cannot be dated from stored rows (a credit return that left no dated row) goes into ONE explicit
// "unknown date" adjustment so the ledger always reconciles to the all-time figure. Dates are never guessed.
// Profit of the services department (Vodafone Cash fees, card sales, funding cost), dated by each operation. Same arithmetic as the services drawer's
// netProfit (sales - cost - funding cost + fees - company fee), split per operation so it can enter the dated ledger. Ordinary sales paid into the
// department wallet are NOT here: they stay in the ordinary sales group (no double count).
const svcExtra = (x) => { try { const e = JSON.parse(x.extra || '{}'); return e && typeof e === 'object' ? e : {}; } catch (e) { return {}; } };
// The one net formula for a cash send: collected from the customer minus what actually moved (machine) minus the company fee.
// The typed customer fee never enters it; a gap between them is shown, never corrected.
export function svcOpProfit(x) {
    if (x.kind === 'card_sale') return (x.amount || 0) - (x.cost || 0);
    if (x.kind === 'vf_withdraw') return x.fee || 0;
    if (x.kind === 'vf_deposit') return (x.fee || 0) - (x.cost || 0);
    if (x.kind === 'rep_offer' || x.kind === 'machine_fund' || x.kind === 'rep_repay') return -(x.cost || 0);
    if (x.kind === 'ip_to_vf') return -(x.cost || 0);
    if (x.kind === 'ip_send') return (x.fee || 0) - (x.cost || 0);
    if (x.kind === 'ip_recv') return x.fee || 0;
    if (x.kind === 'tr_send') { const ex = svcExtra(x); return (ex.collected || 0) - (x.amount || 0) - (x.cost || 0); }
    if (x.kind === 'vf_to_fawry') return -(x.cost || 0);
    return 0;
}
// تقرير «مبيعات المحافظ الإلكترونية» بفلتر من/إلى: لكل محفظة — مبيعات الأجهزة اللي اتدفعت بيها (المبلغ وعدد
// الفواتير)، وأصل المبلغ اللي اتحرك في عمليات الخدمات (من غير رسوم ولا مكسب) وعدد العمليات، والرصيد الحالي.
// المحفظة بتتحدد من ربط الفاتورة (dept_links: ip/ipname = إنستا باي، wallet = فودافون) وبعدها من هدف طريقة الدفع.
const SALE_WALLET = (s, dl, pm) => {
    const acct = dl.get(s.id);
    if (acct === 'ip' || acct === 'ipname') return 'ip';
    if (acct === 'wallet') return 'vodafone';
    if (acct) return null;   // drawer = كاش المحل، مش محفظة
    const m = pm.get(s.method);
    const t = m && m.target ? m.target : (s.method === 'vodafone' ? 'vodafone' : (s.method === 'instapay' ? 'ip' : 'cash'));
    return t === 'vodafone' ? 'vodafone' : (t === 'ip' ? 'ip' : null);
};
export function svcWalletReport(state, fromTs, toTs) {
    const inR = (ts) => ts >= fromTs && ts < toTs;
    const pm = new Map((((state.settings || {}).payMethods) || []).map(m => [m.id, m]));
    const dl = new Map((state.deptLinks || []).filter(l => l.kind === 'sale').map(l => [l.id, l.account]));
    const R = { vodafone: { dev: 0, devN: 0, ops: 0, opsN: 0, vol: 0, volN: 0, col: 0, colN: 0 }, ip: { dev: 0, devN: 0, ops: 0, opsN: 0, vol: 0, volN: 0, col: 0, colN: 0 } };
    for (const s of (state.sales || [])) {
        if (!inR(s.ts) || s.credit) continue;
        const k = SALE_WALLET(s, dl, pm);
        if (!k || !R[k]) continue;
        R[k].dev += saleNetTotal(s); R[k].devN += 1;
    }
    const WHERE = { vf_withdraw: 'vodafone', vf_deposit: 'vodafone', tr_send: 'vodafone', vf_to_fawry: 'vodafone', ip_send: 'ip', ip_recv: 'ip' };
    for (const x of (state.svc || [])) {
        if (!inR(x.ts)) continue;
        const k = WHERE[x.kind]; if (!k || !R[k]) continue;
        R[k].ops += svcOpProfit(x); R[k].opsN += 1; R[k].vol += (x.amount || 0); R[k].volN += 1;   // vol = أصل المبلغ، من غير رسوم
    }
    // تحصيلات الديون اللي اتسددت بمحفظة (سداد دين) — بنفس معاملة بيع المحفظة.
    for (const p of (state.payments || [])) {
        if (!inR(p.ts) || !(p.amount > 0)) continue;
        const k = p.wallet === 'vodafone' ? 'vodafone' : p.wallet === 'ip' ? 'ip' : null;
        if (!k || !R[k]) continue;
        R[k].col += p.amount; R[k].colN += 1;
    }
    const l = cashLedger(state), sv = svcSummary(state);
    return { wallets: R, bal: { vodafone: l.vodafoneBalance, ip: sv.ipWallet }, from: fromTs, to: toTs };
}
// تحصيلات الديون اللي اتسددت بمحفظة معيّنة (سداد دين) في الفترة، وكل واحدة اتردت للخزنة ولا لسه.
export function svcDebtCollections(state, account, fromTs, toTs) {
    const retd = new Map((state.walletTransfers || []).filter(x => x.paymentId).map(x => [x.paymentId, x.ts]));
    return (state.payments || []).filter(p => p.amount > 0 && p.ts >= fromTs && p.ts < toTs && p.wallet === account)
        .map(p => ({ id: p.id, account, customer: p.customer || 'زبون نقدي', amount: p.amount, ts: p.ts, debtId: p.debtId || null, returned: retd.has(p.id), returnTs: retd.get(p.id) || null }))
        .sort((a, b) => b.ts - a.ts);
}
// تحصيلات الديون بالمحفظتين مع بعض.
export function svcWalletCollections(state, fromTs, toTs) {
    return ['vodafone', 'ip'].flatMap(k => svcDebtCollections(state, k, fromTs, toTs)).sort((a, b) => b.ts - a.ts);
}
// فواتير الفترة اللي اتدفعت بمحفظة معيّنة، مجمّعة بالفاتورة.
export function svcWalletInvoices(state, account, fromTs, toTs) {
    const pm = new Map((((state.settings || {}).payMethods) || []).map(m => [m.id, m]));
    const dl = new Map((state.deptLinks || []).filter(l => l.kind === 'sale').map(l => [l.id, l.account]));
    const map = new Map();
    // الفواتير اللي اترد مبلغها للخزنة الرئيسية بتخرج من القايمة (الفلوس مش في المحفظة خلاص)
    const retd = new Set((state.walletTransfers || []).filter(x => x.invoiceId).map(x => x.invoiceId));
    for (const s of (state.sales || [])) {
        if (s.credit || s.ts < fromTs || s.ts >= toTs) continue;
        if (SALE_WALLET(s, dl, pm) !== account) continue;
        const k = s.invoiceId || s.id;
        if (retd.has(k)) continue;
        const e = map.get(k) || { invoiceId: k, invNo: s.invNo == null ? null : s.invNo, customer: s.customer || '', ts: s.ts, total: 0, items: 0 };
        e.total += saleNetTotal(s); e.items += 1; if (s.ts < e.ts) e.ts = s.ts;
        map.set(k, e);
    }
    return [...map.values()].sort((a, b) => b.ts - a.ts);
}
export function profitLedger(state) {
    const entries = []; const unknownDate = [];
    const debtBySale = new Map((state.debts || []).filter(d => d.saleId).map(d => [d.saleId, d]));
    const pays = state.payments || [];
    for (const s of state.sales) {
        if (s.costUnknown) continue;
        const inv = s.invoiceId || s.id;
        const total0 = s.price * s.qty, cost0 = s.cost * s.qty;
        const netQty = saleNetQty(s), netTotal = saleNetTotal(s), netCost = netQty * s.cost;
        if (!s.credit) {
            const target = netTotal - netCost;
            let sum = total0 - cost0;
            entries.push({ ts: s.ts, kind: 'sale', saleId: s.id, invoice: inv, saleTs: s.ts, name: s.name, collected: total0, profit: total0 - cost0 });
            for (const r of s.refunds || []) { const pr = -(r.amount - r.qty * s.cost); sum += pr; entries.push({ ts: r.ts, kind: 'refund', saleId: s.id, invoice: inv, saleTs: s.ts, name: s.name, collected: -r.amount, profit: pr }); }
            if (sum !== target) unknownDate.push({ ts: null, kind: 'unknown_date', saleId: s.id, invoice: inv, saleTs: s.ts, name: s.name, collected: 0, profit: target - sum });
            continue;
        }
        const d = debtBySale.get(s.id);
        const evs = [];
        pays.forEach((p, i) => { if (p.saleId === s.id || (d && p.debtId === d.id)) evs.push({ ts: p.ts, rank: p.amount < 0 ? 2 : 1, id: String(p.id), p }); });
        (state.saleReturns || []).forEach((r, i) => { if (r.saleId === s.id) evs.push({ ts: r.ts, rank: 0, id: String(i), r }); });
        evs.sort((a, b) => (a.ts - b.ts) || (a.rank - b.rank) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        let c = 0, q = s.qty, prev = 0;
        const f = (cc, qq) => Math.max(0, Math.min(cc, s.price * qq) - s.cost * qq);
        for (const ev of evs) {
            let amt;
            if (ev.p) { c += ev.p.amount; amt = ev.p.amount; } else { q -= ev.r.qty; amt = 0; }
            const cur = f(c, q); const delta = cur - prev; prev = cur;
            entries.push({ ts: ev.ts, kind: ev.p ? (ev.p.amount < 0 ? 'refund' : 'collection') : 'return', saleId: s.id, invoice: inv, saleTs: s.ts, name: s.name, collected: amt, profit: delta });
        }
        const target = d ? Math.max(0, Math.min(d.paid, netTotal) - netCost) : (netQty > 0 ? null : 0);
        if (target != null && target !== prev) unknownDate.push({ ts: null, kind: 'unknown_date', saleId: s.id, invoice: inv, saleTs: s.ts, name: s.name, collected: 0, profit: target - prev });
    }
    entries.sort((a, b) => a.ts - b.ts);
    // Service / repair income: the row's own stored date is the date the money was recorded. Profit = price minus the snapshotted parts/work
    // cost. Cost-only rows (price 0) are real too: after-collection add-ons book their cost on their own row, and a full-credit collection books
    // cost before any money arrives - skipping them overstates profit forever, so they enter as negative profit. Derived report entry only; no transaction is changed.
    for (const sv of (state.services || [])) { if (sv.price || sv.cost) entries.push({ ts: sv.ts, kind: 'service', saleId: null, invoice: null, saleTs: sv.ts, name: sv.desc, collected: sv.price || 0, profit: (sv.price || 0) - (sv.cost || 0) }); }
    for (const x of (state.svc || [])) { const p = svcOpProfit(x); if (p) entries.push({ ts: x.ts, kind: 'svcop', saleId: null, invoice: null, saleTs: x.ts, name: ({ card_sale: 'بيع كروت', vf_withdraw: 'سحب فودافون كاش (رسوم)', vf_deposit: 'إيداع فودافون كاش (رسوم)', tr_send: 'إرسال أموال (تحويل)', ip_send: 'إنستا باي إرسال', ip_recv: 'إنستا باي استلام', vf_to_fawry: 'تمويل رصيد فوري' })[x.kind] || x.kind, collected: 0, profit: p }); }
    entries.sort((a, b) => a.ts - b.ts);
    for (const e of entries) e.cat = e.kind === 'return' ? 'adjust' : 'cash';
    // Profit group (report tabs): maintenance (service rows), uncoded-product sales, ordinary coded sales. Uncoded sales with no cost typed
    // (costUnknown) never enter this ledger at all (existing rule), so they are in no group here.
    const uncodedIds = new Set(state.sales.filter(s => s.uncoded).map(s => s.id));
    for (const e of entries) e.group = e.kind === 'service' ? 'maint' : e.kind === 'svcop' ? 'svc' : uncodedIds.has(e.saleId) ? 'uncoded' : 'ordinary';
    for (const e of unknownDate) e.group = uncodedIds.has(e.saleId) ? 'uncoded' : 'ordinary';
    const sum = (arr) => arr.reduce((a, e) => a + e.profit, 0);
    const cash = entries.filter(e => e.cat === 'cash'), adj = entries.filter(e => e.cat === 'adjust');
    const cashTotal = sum(cash), adjustTotal = sum(adj), unknown = sum(unknownDate);
    // cashTotal: profit realized from money actually entering (and reversals when money goes back out).
    // adjustTotal: dated NON-CASH return/inventory adjustments (a returned unit changes which cost the received money must cover).
    // unknownTotal: legacy rows whose date was never stored. total = theoretical retained margin = all three.
    return { entries, unknownDate, cashTotal, adjustTotal, datedTotal: cashTotal + adjustTotal, unknownTotal: unknown, total: cashTotal + adjustTotal + unknown,
        netCash: cash.reduce((a, e) => a + e.collected, 0) };
}
export const PROFIT_GROUPS = ['ordinary', 'uncoded', 'maint', 'svc'];
// Per-group totals over [fromTs, toTs). 'all' is the sum of the groups (never computed separately), so the tabs reconcile by construction.
export function profitByGroup(ledger, fromTs, toTs) {
    const inR = (e) => (fromTs == null || e.ts >= fromTs) && (toTs == null || e.ts < toTs);
    const out = {}; for (const g of PROFIT_GROUPS) { const r = ledger.entries.filter(e => e.group === g && inR(e)); const cash = r.filter(e => e.cat === 'cash'); out[g] = { profit: cash.reduce((a, e) => a + e.profit, 0), netCash: cash.reduce((a, e) => a + e.collected, 0), adjustment: r.filter(e => e.cat === 'adjust').reduce((a, e) => a + e.profit, 0), n: r.length }; }
    out.all = PROFIT_GROUPS.reduce((o, g) => ({ profit: o.profit + out[g].profit, netCash: o.netCash + out[g].netCash, adjustment: o.adjustment + out[g].adjustment, n: o.n + out[g].n }), { profit: 0, netCash: 0, adjustment: 0, n: 0 });
    return out;
}
export function profitByDay(ledger, fromTs, toTs) {
    const inR = (e) => (fromTs == null || e.ts >= fromTs) && (toTs == null || e.ts < toTs);
    const rows = ledger.entries.filter(inR);
    const cashRows = rows.filter(e => e.cat === 'cash'), adjRows = rows.filter(e => e.cat === 'adjust');
    return { rows, profit: cashRows.reduce((a, e) => a + e.profit, 0), adjustment: adjRows.reduce((a, e) => a + e.profit, 0), netCash: cashRows.reduce((a, e) => a + e.collected, 0) };
}

// ---------- prayer times (astronomical, offline) ----------
// Standard PrayTimes-style computation (declination + equation of time). Egyptian General Authority of Survey angles:
// Fajr 19.5 deg, Isha 17.5 deg, Asr shadow factor 1 (standard). Returns minutes-from-local-midnight of the given local calendar day.
// Shop: Kafr El-Wekala, Sherbin, Dakahlia (coordinates 31.34824 N, 31.51652 E from GeoNames-based places data; a second source, 31.3421 N 31.5319 E, gives identical minutes).
export const PRAYER_CFG = { lat: 31.34824, lon: 31.51652, tz: 'Africa/Cairo', fajr: 19.5, isha: 17.5, asr: 1 };
export function tzOffsetMinutes(utcMs, tz) {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
    return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(utcMs / 1000) * 1000) / 60000);
}
export function prayerTimesUtc(y, mo, d, cfg = PRAYER_CFG) {
    const R = Math.PI / 180, sin = (x) => Math.sin(x * R), cos = (x) => Math.cos(x * R), tan = (x) => Math.tan(x * R);
    const asin = (x) => Math.asin(x) / R, acos = (x) => Math.acos(x) / R, atan = (x) => Math.atan(x) / R, fix = (a, n) => ((a % n) + n) % n;
    const noonUtc = Date.UTC(y, mo - 1, d, 12);
    const jd = noonUtc / 86400000 + 2440587.5 - cfg.lon / 360;
    const D = jd - 2451545.0;
    const g = fix(357.529 + 0.98560028 * D, 360), q = fix(280.459 + 0.98564736 * D, 360);
    const L = fix(q + 1.915 * sin(g) + 0.020 * sin(2 * g), 360);
    const e = 23.439 - 0.00000036 * D;
    const raQ = fix(Math.atan2(cos(e) * sin(L), cos(L)) / R, 360) / 15;
    const dec = asin(sin(e) * sin(L));
    const eqt = q / 15 - raQ; const EqT = eqt > 12 ? eqt - 24 : eqt < -12 ? eqt + 24 : eqt;
    const noon = 12 - cfg.lon / 15 - EqT; // hours UTC
    const hourAngle = (a) => acos((-sin(a) - sin(dec) * sin(cfg.lat)) / (cos(dec) * cos(cfg.lat))) / 15;
    const asrAngle = -atan(1 / (cfg.asr + tan(Math.abs(cfg.lat - dec))));
    const asrHa = acos((-sin(asrAngle) - sin(dec) * sin(cfg.lat)) / (cos(dec) * cos(cfg.lat))) / 15;
    const base = Date.UTC(y, mo - 1, d);
    const at = (h) => base + Math.round(h * 3600000);
    const up = (u) => Math.ceil(u / 60000) * 60000; // never earlier than the printed minute
    return { fajr: up(at(noon - hourAngle(cfg.fajr))), sunrise: up(at(noon - hourAngle(0.833))), dhuhr: up(at(noon)), asr: up(at(noon + asrHa)), maghrib: up(at(noon + hourAngle(0.833))), isha: up(at(noon + hourAngle(cfg.isha))) };
}

// Which prayer window (adhan .. adhan + lockMin) contains `nowMs`, or null. Checks yesterday/today/tomorrow so midnight and DST edges are covered.
// Shop coordinates and angles: a stored shop object overrides the defaults, field by field, so a shop that only sets
// lat/lon keeps the approved Egyptian angles and the Cairo timezone.
export function prayerCfgOf(o) {
    const d = PRAYER_CFG, v = o || {}, num = (x, f) => (typeof x === 'number' && isFinite(x) ? x : f);
    const lat = num(v.lat, d.lat), lon = num(v.lon, d.lon);
    return { lat: (lat >= -90 && lat <= 90) ? lat : d.lat, lon: (lon >= -180 && lon <= 180) ? lon : d.lon, tz: (typeof v.tz === 'string' && v.tz) ? v.tz : d.tz, fajr: num(v.fajr, d.fajr), isha: num(v.isha, d.isha), asr: num(v.asr, d.asr) };
}
export function prayerLockAt(nowMs, lockMin = 15, cfg = PRAYER_CFG, startOffsetMin = 0) {
    const names = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];
    for (let k = -1; k <= 1; k++) {
        const base = new Date(nowMs + k * 86400000);
        const off0 = tzOffsetMinutes(base.getTime(), cfg.tz);
        const loc = new Date(base.getTime() + off0 * 60000);
        const y = loc.getUTCFullYear(), mo = loc.getUTCMonth() + 1, d = loc.getUTCDate();
        const t = prayerTimesUtc(y, mo, d, cfg);
        for (const n of names) { const start = t[n] + startOffsetMin * 60000; if (nowMs >= start && nowMs < start + lockMin * 60000) return { name: n, start, end: start + lockMin * 60000, remainingMs: start + lockMin * 60000 - nowMs }; }
    }
    return null;
}

// Warning window: the last `warnMin` minutes before an adhan. Returns {name,start,remainingMs} (ms until the adhan) or null.
export function prayerWarnAt(nowMs, warnMin = 1, cfg = PRAYER_CFG, startOffsetMin = 0) {
    const names = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];
    for (let k = -1; k <= 1; k++) {
        const base = new Date(nowMs + k * 86400000);
        const off0 = tzOffsetMinutes(base.getTime(), cfg.tz);
        const loc = new Date(base.getTime() + off0 * 60000);
        const t = prayerTimesUtc(loc.getUTCFullYear(), loc.getUTCMonth() + 1, loc.getUTCDate(), cfg);
        for (const n of names) { const s = t[n] + startOffsetMin * 60000; if (nowMs >= s - warnMin * 60000 && nowMs < s) return { name: n, start: s, remainingMs: s - nowMs }; }
    }
    return null;
}

// Start of the Cairo calendar day containing `ms` (UTC ms). Independent of the device timezone; DST-safe (day may be 23 or 25 hours).
export function cairoDayStart(ms, tz = 'Africa/Cairo') {
    const off = tzOffsetMinutes(ms, tz);
    const localDay = Math.floor((ms + off * 60000) / 86400000) * 86400000;
    let start = localDay - off * 60000;
    const off2 = tzOffsetMinutes(start, tz);
    if (off2 !== off) start = localDay - off2 * 60000;
    // if the adjusted start fell on the previous/next day, re-anchor
    if (start > ms) start = localDay - 86400000 - tzOffsetMinutes(localDay - 86400000, tz) * 60000;
    return start;
}
// Start of the Nth Cairo day back (0 = today). Walks by calendar day so DST days are not mis-sized.
export function cairoDayStartBack(ms, n, tz = 'Africa/Cairo') {
    let s = cairoDayStart(ms, tz); for (let i = 0; i < n; i++) s = cairoDayStart(s - 1, tz); return s;
}
export function cairoDayLabel(ms, tz = 'Africa/Cairo') { return new Date(ms).toLocaleDateString('ar-EG', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); }

// ---------- v30.17: الصندوق (owner cashboxes) + تفقيط ----------
// Owner deposits/withdrawals live only in state.boxMoves: they never enter cashLedger/svcSummary, so they stay outside every money report.
export function boxMovesSum(state, box) {
    let s = 0;
    for (const m of state.boxMoves || []) if (!box || m.box === box) s += m.kind === 'withdraw' ? -m.amount : m.amount;
    return s;
}
// «صندوق المحل» = shop cash + maintenance safe + services drawer/wallet + owner moves (main box).
// «صندوق المحافظ وفوري» = Vodafone Cash + InstaPay wallet/drawer + Fawry cash/terminal + owner moves (wallets box).
export function boxSummary(state) {
    const l = cashLedger(state), sv = svcSummary(state);
    const main = l.cashBalance + l.maintBalance + sv.svcCash + sv.svcWallet + boxMovesSum(state, 'main');
    const wallets = l.vodafoneBalance + sv.ipWallet + sv.ipCash + sv.fawryCash + sv.fawryBalance + boxMovesSum(state, 'wallets');
    return { main, wallets, grand: main + wallets, own: sv.ownBalance + boxMovesSum(state, null) };
}
// Amount-in-words (تفقيط), integer جنيه, piastres rounded to the nearest pound. Word style as in the approved mock: «فقط واحد وخمسون ألف وثلاثمائة جنيه».
const TQ_A = ['', 'واحد', 'اثنان', 'تلاتة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'تمانية', 'تسعة', 'عشرة', 'أحد عشر', 'اثنا عشر', 'تلاتة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'تمانية عشر', 'تسعة عشر'];
const TQ_T = ['', '', 'عشرون', 'تلاتون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'تمانون', 'تسعون'];
const TQ_H = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'تمانمائة', 'تسعمائة'];
function tq3(n) {
    const h = Math.floor(n / 100), r = n % 100, parts = [];
    if (h) parts.push(TQ_H[h]);
    if (r) { if (r < 20) parts.push(TQ_A[r]); else { const o = r % 10, t = Math.floor(r / 10); parts.push(o ? TQ_A[o] + ' و' + TQ_T[t] : TQ_T[t]); } }
    return parts.join(' و');
}
function tqScale(n, one, two, few) {
    if (n === 1) return one;
    if (n === 2) return two;
    if (n >= 3 && n <= 10) return TQ_A[n] + ' ' + few;
    return tq3(n) + ' ' + one;
}
export function tafqeet(piastres) {
    let n = Math.round((piastres || 0) / 100);
    const neg = n < 0; n = Math.abs(n);
    if (n === 0) return 'فقط صفر جنيه';
    const parts = [];
    const mm = Math.floor(n / 1000000), th = Math.floor((n % 1000000) / 1000), r = n % 1000;
    if (mm) parts.push(tqScale(mm, 'مليون', 'مليونان', 'ملايين'));
    if (th) parts.push(tqScale(th, 'ألف', 'ألفان', 'آلاف'));
    if (r) parts.push(tq3(r));
    return (neg ? 'سالب ' : '') + 'فقط ' + parts.join(' و') + ' جنيه';
}

// ---------- period reports (v31.1): one pure function, every number derived from the same state + the same rules as the existing screens ----------
// Cairo calendar helpers: a 'YYYY-MM-DD' string -> [start, end) in epoch ms of that Cairo day(s).
export function cairoDayRange(fromStr, toStr, tz = 'Africa/Cairo') {
    const m = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s.split('-').map(Number) : null;
    const a = m(fromStr), b = m(toStr || fromStr); if (!a || !b) return null;
    const s0 = cairoDayStart(Date.UTC(a[0], a[1] - 1, a[2], 12), tz), s1 = cairoDayStart(Date.UTC(b[0], b[1] - 1, b[2] + 1, 12), tz);
    if (!(s1 > s0)) return null; return { from: s0, to: s1 };
}
export function periodReport(state, fromTs, toTs) {
    const inR = (ts) => ts != null && ts >= fromTs && ts < toTs;
    const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0);
    const S = state.sales || [];
    // ---- sales (invoice level) ----
    const sIn = S.filter(s => inR(s.ts));
    const inv = new Map(); for (const s of sIn) { const k = s.invoiceId || s.id; const g = inv.get(k) || { key: k, ts: s.ts, customer: s.customer, total: 0, credit: false }; g.total += s.total; if (s.credit) g.credit = true; inv.set(k, g); }
    const refundsCash = sum(S, s => sum((s.refunds || []).filter(r => inR(r.ts)), r => r.amount));
    const saleRetCredit = sum((state.saleReturns || []).filter(r => r.credit && inR(r.ts)), r => r.amount);
    const salesGross = sum(sIn, s => s.total), salesReturns = refundsCash + saleRetCredit;
    const salesCreditTotal = sum(sIn.filter(s => s.credit), s => s.total), salesCashTotal = salesGross - salesCreditTotal;
    const byProd = new Map(); for (const s of sIn) { const a = byProd.get(s.name) || { name: s.name, qty: 0, total: 0, cost: 0 }; a.qty += s.qty; a.total += s.total; a.cost += s.costUnknown ? 0 : s.cost * s.qty; byProd.set(s.name, a); }
    const salesProducts = [...byProd.values()].sort((a, b) => b.total - a.total);
    const methods = {}; for (const s of sIn) { const k = s.credit ? 'آجل' : s.method === 'vodafone' ? 'فودافون كاش' : s.method === 'instapay' ? 'إنستا باي' : 'نقدي'; methods[k] = (methods[k] || 0) + s.total; }
    const sales = { invoices: inv.size, lines: sIn.length, qty: sum(sIn, s => s.qty), gross: salesGross, returns: salesReturns, net: salesGross - salesReturns, cashTotal: salesCashTotal, creditTotal: salesCreditTotal, methods, products: salesProducts, invoiceList: [...inv.values()].sort((a, b) => b.ts - a.ts) };
    // ---- purchases + quantities added to stock ----
    const P = (state.purchases || []).filter(p => inR(p.ts));
    const pl = P.flatMap(p => p.lines.filter(l => !l.returned).map(l => ({ name: l.name, qty: l.qty, total: l.total, supplier: p.supplier, maint: !!(p.maint || p.fromMaint) })));
    const addMap = new Map(); for (const l of pl) { const a = addMap.get(l.name) || { name: l.name, qty: 0, total: 0 }; a.qty += l.qty; a.total += l.total; addMap.set(l.name, a); }
    const purchases = { invoices: P.length, total: sum(pl, l => l.total), qtyAdded: sum(pl, l => l.qty), maintTotal: sum(pl.filter(l => l.maint), l => l.total), products: [...addMap.values()].sort((a, b) => b.total - a.total), newProducts: (state.products || []).filter(p => inR(p.createdAt)).length };
    // ---- expenses ----
    const E = (state.expenses || []).filter(e => inR(e.ts));
    const expenses = { count: E.length, total: sum(E, e => e.amount), list: E.slice().sort((a, b) => b.ts - a.ts) };
    // ---- profit: same ledger as «الربح بالتاريخ» (money-collected basis) ----
    const lg = profitLedger(state), pg = profitByGroup(lg, fromTs, toTs), pd = profitByDay(lg, fromTs, toTs);
    const profit = { gross: pg.all.profit, adjustment: pg.all.adjustment, collected: pg.all.netCash, groups: { ordinary: pg.ordinary.profit, uncoded: pg.uncoded.profit, maint: pg.maint.profit, svc: pg.svc.profit }, net: pg.all.profit - expenses.total, rows: pd.rows.length };
    // Deferred-profit notes (per Cairo day): profit booked today from a credit sale made on an earlier day, and profit held back today from credit sales made today.
    const dkey = (ts) => new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
    const dBefore = new Map(), dToday = new Map();
    for (const e of pd.rows) { if (e.kind !== 'collection' || !e.profit || dkey(e.saleTs) === dkey(e.ts)) continue; const k = dkey(e.ts); const a = dBefore.get(k) || { day: k, profit: 0, count: 0 }; a.profit += e.profit; a.count++; dBefore.set(k, a); }
    for (const sl of S) { if (!sl.credit || sl.costUnknown || !inR(sl.ts)) continue; const k = dkey(sl.ts); const exp = (sl.price - sl.cost) * sl.qty; const booked = lg.entries.filter(e => e.saleId === sl.id && e.cat === 'cash' && dkey(e.ts) === k).reduce((a, e) => a + e.profit, 0); const held = exp - booked; if (held === 0) continue; const a = dToday.get(k) || { day: k, held: 0, count: 0 }; a.held += held; a.count++; dToday.set(k, a); }
    profit.deferredBefore = [...dBefore.values()].sort((a, b) => a.day < b.day ? -1 : 1); profit.deferredToday = [...dToday.values()].sort((a, b) => a.day < b.day ? -1 : 1);
    // ---- products: added in the period + current shortages (same thresholds as the dashboard: out = qty 0, low = qty <= lowThreshold) ----
    const PR = state.products || [];
    const products = { total: PR.length, newList: PR.filter(p => inR(p.createdAt)).sort((x, y) => y.createdAt - x.createdAt), outList: PR.filter(p => p.qty === 0), lowList: PR.filter(p => p.qty > 0 && p.qty <= lowThreshold(p, state.settings)) };
    // ---- losses and damaged goods (cost value, same as «التوالف» / الأرباح والخسارة: not inside net profit) ----
    const W = (state.writeoffs || []).filter(w => inR(w.ts));
    const losses = { count: W.length, qty: sum(W, w => w.qty), total: sum(W, w => w.total), maintTotal: sum(W.filter(w => w.maint), w => w.total), list: W.slice().sort((a, b) => b.ts - a.ts), returnsValue: salesReturns, truncated: (state.writeoffs || []).length >= 300 };
    losses.netAfter = profit.net - losses.total;
    // ---- cash box / drawers: same entries as the daily report (interdept settlements excluded from in/out) ----
    const L = cashLedger(state), ce = L.entries.filter(e => inR(e.ts)), me = L.maintEntries.filter(e => inR(e.ts));
    const cash = { in: sum(ce.filter(e => e.amount > 0 && e.kind !== 'interdept'), e => e.amount), out: sum(ce.filter(e => e.amount < 0 && e.kind !== 'interdept'), e => -e.amount), moves: ce.length, maintIn: sum(me.filter(e => e.amount > 0), e => e.amount), maintOut: sum(me.filter(e => e.amount < 0), e => -e.amount), balanceNow: L.cashBalance, vodafoneNow: L.vodafoneBalance, maintNow: L.maintBalance, entries: ce };
    const bm = (state.boxMoves || []).filter(m => inR(m.ts)); cash.boxDeposit = sum(bm.filter(m => m.kind !== 'withdraw'), m => m.amount); cash.boxWithdraw = sum(bm.filter(m => m.kind === 'withdraw'), m => m.amount);
    // ---- debts ----
    const D = (state.debts || []), Pm = (state.payments || []);
    const newDebts = D.filter(d => inR(d.ts)), payIn = Pm.filter(p => p.amount > 0 && inR(p.ts)), payBack = Pm.filter(p => p.amount < 0 && inR(p.ts));
    const sp = (state.supplierPayments || []).filter(x => inR(x.ts));
    const debts = { newCount: newDebts.length, newTotal: sum(newDebts, d => d.total), collected: sum(payIn, p => p.amount), refunded: sum(payBack, p => -p.amount), outstandingNow: sum(D, debtRemaining), supplierPaid: sum(sp, x => x.amount) };
    // ---- maintenance ----
    const SV = (state.services || []).filter(x => inR(x.ts)), R = (state.repairs || []);
    const maintenance = { income: sum(SV, x => x.price || 0), cost: sum(SV, x => x.cost || 0), profit: sum(SV, x => (x.price || 0) - (x.cost || 0)), ops: SV.length, ticketsNew: R.filter(r => inR(r.ts)).length, ticketsDone: R.filter(r => /done|delivered|fixed|تم/.test(String(r.status)) && inR(r.upd)).length, partsSold: sum((state.maintSales || []).filter(x => inR(x.ts)), x => x.price * x.qty) };
    // ---- employees (advance rows are mirrored in adjustments: counted once, from advances) ----
    const A = (state.advances || []).filter(a => inR(a.ts)), adj = (state.adjustments || []).filter(a => a.kind !== 'advance' && inR(a.ts));
    const att = (state.attendance || []).filter(a => inR(a.ts));
    const employees = { checkins: att.filter(a => a.action === 'in').length, advances: sum(A, a => a.amount), advancesCount: A.length, deductions: sum(adj.filter(a => a.kind === 'deduction' || a.kind === 'penalty'), a => a.amount), bonuses: sum(adj.filter(a => a.kind === 'bonus'), a => a.amount), salaryPaid: sum(adj.filter(a => a.kind === 'salary_payment'), a => a.amount), repaid: sum(A.flatMap(a => (a.repayments || [])), r => r.amount) };
    // ---- customers ----
    const named = (n) => n && n !== 'زبون نقدي';
    const cm = new Map(); const cg = (n) => { let r = cm.get(n); if (!r) { r = { name: n, invoices: new Set(), total: 0, paid: 0 }; cm.set(n, r); } return r; };
    for (const s of sIn) if (named((s.customer || '').trim())) { const r = cg(s.customer.trim()); r.invoices.add(s.invoiceId || s.id); r.total += s.total; if (!s.credit) r.paid += s.total; }
    for (const p of payIn) if (named((p.customer || '').trim())) cg(p.customer.trim()).paid += p.amount;
    const custRows = [...cm.values()].map(r => ({ name: r.name, invoices: r.invoices.size, total: r.total, paid: r.paid })).sort((a, b) => b.total - a.total);
    const customers = { newCount: (state.customers || []).filter(c => inR(c.createdAt)).length, buyers: custRows.filter(r => r.invoices > 0).length, paid: sum(custRows, r => r.paid), rows: custRows };
    return { from: fromTs, to: toTs, sales, purchases, products, expenses, profit, losses, cash, debts, maintenance, employees, customers };
}

// ---------- IMEI device registry (group 1) ----------
// One physical phone = one device row tied to its product. The product keeps carrying stock and reports;
// for a tracked product (trackImei) the stock number is the count of its devices that are not sold.
export const DEV_STATUSES = ['available', 'reserved', 'sold', 'returned', 'maint'];
export const DEV_CONDS = ['new', 'used', 'refurb'];
// A device is in the shop until it is sold: reserved and under-repair units are here but not sellable.
export const devInShop = (st) => st !== 'sold';
export const devSellable = (st) => st === 'available' || st === 'returned';
export function deviceStock(devices, productId) {
    const out = { total: 0, available: 0, reserved: 0, sold: 0, returned: 0, maint: 0, inShop: 0, sellable: 0 };
    for (const d of devices || []) {
        if (productId != null && d.productId !== productId) continue;
        out.total += 1;
        if (out[d.status] != null) out[d.status] += 1;
        if (devInShop(d.status)) out.inShop += 1;
        if (devSellable(d.status)) out.sellable += 1;
    }
    return out;
}
export const imeiNorm = (v) => String(v == null ? '' : v).replace(/[^0-9]/g, '').slice(0, 20);
export const imeiOk = (v) => /^\d{14,16}$/.test(imeiNorm(v));
// IMEI's last digit is a Luhn check digit. A wrong one is almost always a typo, so the form warns (never blocks:
// some shops copy the number without the check digit and the row must still be saveable).
export function imeiLuhn(v) {
    const s = imeiNorm(v);
    if (!/^\d{14,16}$/.test(s)) return false;
    let sum = 0;
    for (let i = 0; i < s.length; i++) {
        let d = s.charCodeAt(s.length - 1 - i) - 48;
        if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
        sum += d;
    }
    return sum % 10 === 0;
}

// ---------- group 8: reports built from the data already stored ----------
// Profit per product / per category, by SALE date (not collection date), the same net-qty rule as the rest of the app.
// A sale whose cost was never typed (costUnknown) is counted in sales but kept out of profit, and flagged.
export function profitByProduct(state, fromTs, toTs) {
    const inR = (ts) => ts != null && ts >= fromTs && ts < toTs;
    const m = new Map();
    for (const s of (state.sales || [])) {
        if (!inR(s.ts)) continue;
        const nq = saleNetQty(s); if (nq === 0 && saleNetTotal(s) === 0) continue;
        const k = s.name || 'بدون اسم';
        const r = m.get(k) || { key: k, qty: 0, sales: 0, cost: 0, profit: 0, unknown: false };
        r.qty += nq; r.sales += saleNetTotal(s);
        if (s.costUnknown) r.unknown = true; else { r.cost += nq * s.cost; r.profit += saleNetTotal(s) - nq * s.cost; }
        m.set(k, r);
    }
    const catOf = new Map((state.products || []).map(p => [p.name, p.category || 'عام']));
    const rows = [...m.values()].map(r => ({ ...r, category: catOf.get(r.key) || 'غير مسجل', margin: r.sales ? Math.round(r.profit / r.sales * 1000) / 10 : 0 }));
    rows.sort((a, b) => b.profit - a.profit);
    return rows;
}
export function profitByCategory(state, fromTs, toTs) {
    const m = new Map();
    for (const r of profitByProduct(state, fromTs, toTs)) {
        const a = m.get(r.category) || { key: r.category, qty: 0, sales: 0, cost: 0, profit: 0, products: 0, unknown: false };
        a.qty += r.qty; a.sales += r.sales; a.cost += r.cost; a.profit += r.profit; a.products++; if (r.unknown) a.unknown = true;
        m.set(r.category, a);
    }
    return [...m.values()].map(a => ({ ...a, margin: a.sales ? Math.round(a.profit / a.sales * 1000) / 10 : 0 })).sort((x, y) => y.profit - x.profit);
}
// Sales per employee (the cashier who rang the invoice up), by sale date.
export function salesByEmployee(state, fromTs, toTs) {
    const inR = (ts) => ts != null && ts >= fromTs && ts < toTs;
    const m = new Map();
    for (const s of (state.sales || [])) {
        if (!inR(s.ts)) continue;
        const nq = saleNetQty(s); if (nq === 0 && saleNetTotal(s) === 0) continue;
        const k = s.cashier || s.createdBy || 'من غير تسجيل';
        const r = m.get(k) || { key: k, invoices: new Set(), qty: 0, sales: 0, profit: 0 };
        r.invoices.add(s.invoiceId || s.id); r.qty += nq; r.sales += saleNetTotal(s);
        if (!s.costUnknown) r.profit += saleNetTotal(s) - nq * s.cost;
        m.set(k, r);
    }
    const total = [...m.values()].reduce((n, r) => n + r.sales, 0);
    return [...m.values()].map(r => ({ ...r, invoices: r.invoices.size, share: total ? Math.round(r.sales / total * 1000) / 10 : 0 })).sort((a, b) => b.sales - a.sales);
}
// Every stock move in the period (the log group 5 already writes): sale, purchase, return, transfer, count, damage...
export function stockMovement(state, fromTs, toTs, productId) {
    const inR = (ts) => ts != null && ts >= fromTs && ts < toTs;
    const nameOf = new Map((state.products || []).map(p => [p.id, p.name]));
    const whOf = new Map((state.warehouses || []).map(w => [w.id, w.name]));
    return (state.stockMoves || [])
        .filter(m => inR(m.ts) && (!productId || m.productId === productId))
        .map(m => ({ ...m, product: nameOf.get(m.productId) || 'منتج متمسوح', wh: whOf.get(m.warehouseId) || '' }))
        .sort((a, b) => b.ts - a.ts);
}
// Two periods side by side: the same numbers, the difference and the percentage.
export function comparePeriods(state, A, B) {
    const pick = (r) => ({ net: r.sales.net, invoices: r.sales.invoices, qty: r.sales.qty, profit: r.profit.net, gross: r.profit.gross, expenses: r.expenses.total, purchases: r.purchases.total, qtyIn: r.purchases.qtyAdded, losses: r.losses.total });
    const a = pick(periodReport(state, A.from, A.to)), b = pick(periodReport(state, B.from, B.to));
    const rows = ['net', 'invoices', 'qty', 'profit', 'expenses', 'purchases', 'qtyIn', 'losses'].map(k => {
        const d = a[k] - b[k];
        return { key: k, a: a[k], b: b[k], diff: d, pct: b[k] ? Math.round(d / Math.abs(b[k]) * 1000) / 10 : null };
    });
    return { a, b, rows };
}

/* ---------- Smart assistant (Eslam, Dec 7 2026) ----------
   Four plain-language observations, computed from what the shop already recorded. Nothing is guessed:
   when the history is too short to say anything true, the tip says «محتاج بيانات أكتر» and names what
   it is waiting for. Pure function of the state so it can be tested on its own. */
const DAY_MS = 86400000;
const fmt0 = (p) => (Math.round((p || 0) / 100)).toLocaleString('en-US') + ' ج.م';
const saSum = (rows, from, to, val) => rows.reduce((a, r) => (r.ts >= from && r.ts < to ? a + val(r) : a), 0);
const saOldest = (rows) => rows.reduce((m, r) => (r.ts && r.ts < m ? r.ts : m), Infinity);
export const smartTips = (state, now = Date.now()) => {
    const out = [];
    if (!state) return out;
    const sales = (state.sales || []).filter(s => s && s.ts && saleNetQty(s) > 0);
    const exps = (state.expenses || []).filter(e => e && e.ts);
    const prods = (state.products || []).filter(p => p && !p.maint);
    const debts = (state.debts || []).filter(d => d && debtRemaining(d) > 0);
    const w = (n) => [now - n * DAY_MS, now];
    const [s1, s0] = w(7), [s2] = w(14);
    // 1) المبيعات نزلت؟
    if (saOldest(sales) > s2) out.push({ id: 'sa-need-sales', sec: 'sales', kind: 'info', txt: 'محتاج بيانات أكتر: لازم مبيعات أسبوعين على الأقل عشان أقولك المبيعات نزلت ولا لأ.' });
    else {
        const cur = saSum(sales, s1, now, saleNetTotal), prev = saSum(sales, s2, s1, saleNetTotal);
        if (prev >= 50000 && cur < prev * 0.7) out.push({ id: 'sa-sales-drop-' + cur, sec: 'sales', kind: 'danger', txt: `المبيعات نزلت ${Math.round((1 - cur / prev) * 100)}% عن الأسبوع اللي فات (${fmt0(cur)} بدل ${fmt0(prev)}).` });
    }
    // 2) مصروفات غريبة؟
    if (saOldest(exps) > s2) out.push({ id: 'sa-need-exp', sec: 'fin', kind: 'info', txt: 'محتاج بيانات أكتر: لازم مصروفات أسبوعين على الأقل عشان أقارن وأقولك فيه شذوذ ولا لأ.' });
    else {
        const cur = saSum(exps, s1, now, e => e.amount || 0), prev = saSum(exps, s2, s1, e => e.amount || 0);
        if (prev >= 50000 && cur > prev * 2 && cur - prev >= 100000) {
            const big = exps.filter(e => e.ts >= s1).sort((a, b) => (b.amount || 0) - (a.amount || 0))[0];
            out.push({ id: 'sa-exp-' + cur, sec: 'fin', kind: 'warn', txt: `مصروفات الأسبوع ${fmt0(cur)}، أكتر من ضعف اللي قبله (${fmt0(prev)}).${big ? ' أكبر بند: ' + big.label + ' بـ' + fmt0(big.amount || 0) + '.' : ''}` });
        }
    }
    // 3) اطلب تاني؟
    const sold30 = new Map();
    for (const s of sales) if (s.ts >= now - 30 * DAY_MS && s.productId) sold30.set(s.productId, (sold30.get(s.productId) || 0) + saleNetQty(s));
    const th = (p) => (p.lowAt != null ? p.lowAt : (state.settings && state.settings.lowAt) || 0);
    const reorder = prods.filter(p => !p.trackImei && (p.qty || 0) <= th(p) && (sold30.get(p.id) || 0) > 0)
        .map(p => ({ p, sold: sold30.get(p.id) || 0 }))
        .sort((a, b) => b.sold - a.sold).slice(0, 3);
    if (!sales.some(s => s.ts >= now - 7 * DAY_MS)) out.push({ id: 'sa-need-order', sec: 'products', kind: 'info', txt: 'محتاج بيانات أكتر: لازم مبيعات آخر أسبوع عشان أقترح كميات إعادة الطلب.' });
    else for (const { p, sold } of reorder) {
        const qty = Math.max(Math.ceil(sold * 1.5) - (p.qty || 0), th(p) * 2 - (p.qty || 0), 1);
        out.push({ id: `sa-order-${p.id}-${qty}`, sec: 'products', kind: 'warn', txt: `«${p.name}» فاضل ${p.qty || 0} وبعته ${sold} في آخر شهر — اطلب حوالي ${qty}.` });
    }
    // 4) فواتير آجلة قديمة؟
    const late = debts.filter(d => d.ts && now - d.ts > 7 * DAY_MS).sort((a, b) => a.ts - b.ts);
    if (late.length) {
        const d = late[0], days = Math.floor((now - d.ts) / DAY_MS);
        out.push({ id: `sa-inv-${d.id}-${days}`, sec: 'debts', kind: 'warn', txt: `فاتورة آجلة للعميل «${d.customer}» بقالها ${days} يوم، الباقي ${fmt0(debtRemaining(d))}.${late.length > 1 ? ' وفيه ' + (late.length - 1) + ' غيرها.' : ''}` });
    }
    return out;
};

// مواعيد استحقاق السداد للموردين: أقرب فاتورة آجل لسه عليها باقي ومتسجل لها تاريخ استحقاق.
export function supplierDueInfo(state, supplier, now) {
    const credit = new Set(state.supplierCredits || []), due = state.supplierDue || {};
    let best = null;
    for (const p of state.purchases || []) {
        if (!credit.has(p.id) || p.supplier !== supplier) continue;
        const d = due[p.id]; if (!d) continue;
        const owed = purchaseOwed(state, p); if (owed <= 0) continue;
        const end = Date.parse(d + 'T23:59:59'); if (isNaN(end)) continue;
        if (!best || end < best.end) best = { due: d, end, owed, purchaseId: p.id };
    }
    if (!best) return null;
    const days = Math.ceil((best.end - (now || Date.now())) / 86400000);
    return { due: best.due, end: best.end, days, overdue: days < 0, owed: best.owed, purchaseId: best.purchaseId };
}
