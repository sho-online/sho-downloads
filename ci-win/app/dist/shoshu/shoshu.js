/* Shosho: loads only when the bear is tapped. Read-only: it never writes to the shop data. No text field anywhere. */
(function () {
  var BEAR = '<span style="display:inline-flex;padding:8px;border-radius:26px;background:linear-gradient(135deg,#5eead4,#a3e635)"><svg viewBox="0 0 64 64" width="72" height="72" aria-hidden="true"><line x1="32" y1="4" x2="32" y2="13" stroke="#0b1f1a" stroke-width="3" stroke-linecap="round"/><circle cx="32" cy="5" r="3.5" fill="#0b1f1a"/><rect x="10" y="13" width="44" height="34" rx="11" fill="#d9fbe9" stroke="#0b1f1a" stroke-width="2.5"/><circle cx="23" cy="29" r="5.5" fill="#0b1f1a"/><circle cx="41" cy="29" r="5.5" fill="#0b1f1a"/><rect x="22" y="39" width="20" height="3.5" rx="1.7" fill="#0b1f1a"/><rect x="2" y="24" width="6" height="14" rx="3" fill="#0b1f1a"/><rect x="56" y="24" width="6" height="14" rx="3" fill="#0b1f1a"/><rect x="20" y="50" width="24" height="9" rx="4" fill="#d9fbe9" stroke="#0b1f1a" stroke-width="2"/></svg></span>';
  var CSS = '#shoshu .sh-ask{display:flex;gap:8px;margin:0 0 12px}#shoshu .sh-ask input{flex:1;min-width:0;min-height:48px;padding:0 12px;border-radius:14px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.07);box-shadow:inset 0 1px 3px rgba(0,0,0,.35);color:#f1f3f8;font-size:17px;font-family:inherit}#shoshu .sh-ask button{min-height:48px;padding:0 18px;border-radius:14px;border:1px solid rgba(95,224,189,.55);background:linear-gradient(145deg,#17b58b,#0d7a5e);box-shadow:inset 0 1px 0 rgba(255,255,255,.25),0 4px 14px rgba(0,0,0,.35);color:#fff;font-size:17px;font-weight:700;font-family:inherit}#shoshu .sh-rv{background:linear-gradient(145deg,rgba(56,72,76,.55),rgba(22,30,33,.42));border:1px solid rgba(255,255,255,.16);box-shadow:inset 0 1px 0 rgba(255,255,255,.2),0 8px 22px rgba(0,0,0,.3);border-radius:14px;padding:10px;margin:0 0 8px}#shoshu .sh-rv input{width:100%;min-height:44px;margin:6px 0;padding:0 10px;border-radius:10px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.07);color:#f1f3f8;font-size:16px;box-sizing:border-box;font-family:inherit}#shoshu .sh-rv button{min-height:40px;padding:0 14px;margin-inline-end:6px;border-radius:10px;border:1px solid rgba(255,255,255,.22);background:linear-gradient(145deg,rgba(255,255,255,.16),rgba(255,255,255,.05));color:#fff;font-family:inherit}#shoshu{position:fixed;inset:0;z-index:10000;background:radial-gradient(40rem 30rem at 90% -8%, rgba(20,184,150,.28), transparent 62%),radial-gradient(36rem 28rem at -8% 30%, rgba(60,110,230,.22), transparent 60%),radial-gradient(40rem 30rem at 55% 112%, rgba(212,169,44,.16), transparent 62%),linear-gradient(165deg,#050a0c 0%,#081114 55%,#0a0f0d 100%);color:#f1f3f8;overflow:auto;-webkit-overflow-scrolling:touch;direction:rtl;font-family:inherit}#shoshu .sh-w{max-width:560px;margin:0 auto;padding:14px 14px 40px}#shoshu .sh-top{display:flex;align-items:flex-start;gap:8px}#shoshu .sh-x{margin-inline-start:auto;min-width:44px;min-height:44px;border-radius:12px;border:1px solid rgba(255,255,255,.22);background:linear-gradient(145deg,rgba(255,255,255,.16),rgba(255,255,255,.05));box-shadow:inset 0 1px 0 rgba(255,255,255,.25);color:#f1f3f8;font-size:22px}#shoshu .sh-hello{background:linear-gradient(145deg,rgba(56,72,76,.55),rgba(22,30,33,.42));border:1px solid rgba(255,255,255,.17);box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 10px 26px rgba(0,0,0,.34);border-radius:16px;padding:12px 14px;margin:4px 0 12px;font-size:19px;font-weight:700;line-height:1.7}#shoshu h3{margin:16px 0 8px;font-size:16px;color:#9fd8c4}#shoshu .sh-q{display:block;width:100%;text-align:right;min-height:48px;margin:0 0 8px;padding:10px 14px;border-radius:14px;border:1px solid rgba(255,255,255,.16);background:linear-gradient(145deg,rgba(56,72,76,.5),rgba(22,30,33,.38));box-shadow:inset 0 1px 0 rgba(255,255,255,.18);color:#f1f3f8;font-size:17px;font-family:inherit}#shoshu .sh-q:active,#shoshu .sh-q.on{background:linear-gradient(145deg,rgba(32,190,150,.5),rgba(16,120,92,.38));border-color:rgba(95,224,189,.55)}#shoshu .sh-a{background:linear-gradient(150deg,rgba(20,72,52,.62),rgba(12,34,26,.5));border:1px solid rgba(60,220,150,.45);box-shadow:inset 0 1px 0 rgba(255,255,255,.18),0 10px 26px rgba(0,0,0,.34);border-radius:16px;padding:12px 14px;margin:0 0 12px;font-size:18px;line-height:1.9}#shoshu .sh-a b{color:#7be0a9}#shoshu .sh-a ul{margin:6px 0 0;padding:0 18px}#shoshu .sh-g{display:flex;gap:8px;flex-wrap:wrap}#shoshu .sh-g .sh-q{width:calc(50% - 4px)}#shoshu .sh-th{display:none;align-items:center;gap:10px;margin-top:6px;font-size:18px;color:#7be0a9;font-weight:700}#shoshu .sh-th.on{display:flex}#shoshu .sh-sp{width:22px;height:22px;border-radius:50%;border:3px solid rgba(123,224,169,.25);border-top-color:#7be0a9;animation:shspin .9s linear infinite;flex:none}#shoshu .sh-th b{min-width:1.4em;color:#f1f3f8;font-variant-numeric:tabular-nums;direction:ltr;display:inline-block;text-align:center}@keyframes shspin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){#shoshu .sh-sp{animation-duration:2.4s}}#shoshu .sh-bd{font-size:28px;line-height:1;direction:ltr}#shoshu .sh-mini{display:flex;flex-wrap:wrap;gap:3px;justify-content:center;direction:ltr;max-width:340px;margin:10px auto}';
  var ctx = null, root = null;
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function S() { return ctx.state(); }
  function M() { return ctx.Model; }
  function F(n) { return ctx.fmt(n); }
  function dayStart() { return M().cairoDayStart(Date.now()); }
  function dayEnd(d) { return M().cairoDayStart(d + 30 * 3600000); }
  function dayTotal(st, a, b) { var t = 0; st.sales.forEach(function (s) { if (s.ts >= a && s.ts < b) t += M().saleNetTotal(s); }); (st.services || []).forEach(function (s) { if (s.ts >= a && s.ts < b) t += s.price; }); return t; }
  function salesToday(st) { var d = dayStart(); return st.sales.filter(function (s) { return s.ts >= d && s.ts < dayEnd(d); }); }
  function list(items) { return items.length ? '<ul>' + items.map(function (x) { return '<li>' + x + '</li>'; }).join('') + '</ul>' : ''; }
  function top(rows, n, unit) { return list(rows.slice(0, n).map(function (r) { return esc(r.key) + ': <b>' + r.qty + '</b> ' + unit + ' (' + F(r.total) + ')'; })); }
  function debtsByPerson(st) { var m = {}; st.debts.forEach(function (d) { var r = M().debtRemaining(d); if (r > 0) m[d.customer] = (m[d.customer] || 0) + r; }); return Object.keys(m).map(function (k) { return { name: k, v: m[k] }; }).sort(function (a, b) { return b.v - a.v; }); }
  function repairs(st) { return (st.repairs || []).filter(function (r) { return r.status !== 'rejected'; }); }
  var NAMES = { queue: 'تم الاستلام', await_pay: 'انتظار الدفع', doing: 'جاري العمل', done: 'تم الإصلاح' };

  var GROUPS = [
    { t: 'النهارده', sec: ['sales','products'], q: [
      ['مبيعات النهارده كام؟', function (st) { var d = dayStart(); return 'مبيعات النهارده: <b>' + F(dayTotal(st, d, dayEnd(d))) + '</b> (من ' + salesToday(st).length + ' فاتورة بيع)'; }],
      ['إيه أكتر حاجة اتباعت النهارده؟', function (st) { var m = {}; salesToday(st).forEach(function (s) { var q = s.qty - (s.returnedQty || 0); if (q > 0) m[s.name] = (m[s.name] || 0) + q; }); var k = Object.keys(m).sort(function (a, b) { return m[b] - m[a]; }); return k.length ? 'أكتر حاجة اتباعت النهارده: <b>' + esc(k[0]) + '</b> (' + m[k[0]] + ' قطعة)' + list(k.slice(1, 4).map(function (n) { return esc(n) + ': ' + m[n]; })) : 'لسه مفيش بيع النهارده.'; }],
      ['مين عليه فلوس؟', function (st) { var r = debtsByPerson(st); return r.length ? 'عدد العملاء اللي عليهم فلوس: <b>' + r.length + '</b>' + list(r.slice(0, 8).map(function (x) { return esc(x.name) + ': <b>' + F(x.v) + '</b>'; })) : 'مفيش حد عليه فلوس.'; }],
      ['إيه اللي قرب يخلص؟', function (st) { var r = M().inventoryReport(st, Date.now()); return (r.lowStock.length || r.outOfStock.length) ? (r.outOfStock.length ? 'خلص خالص: ' + r.outOfStock.map(function (p) { return esc(p.name); }).join('، ') + '<br>' : '') + (r.lowStock.length ? 'قرب يخلص:' + list(r.lowStock.map(function (p) { return esc(p.name) + ': ' + p.qty; })) : '') : 'مفيش حاجة قربت تخلص.'; }]
    ] },
    { t: 'المبيعات', sec: ['sales'], q: [
      ['مبيعات آخر ٧ أيام؟', function (st) { var a = [], d0 = dayStart(); for (var i = 0; i < 7; i++) { var a0 = M().cairoDayStartBack(Date.now(), i); a.push({ label: new Date(a0 + 3600000 * 3).toLocaleDateString('ar-EG', { weekday: 'long', timeZone: 'Africa/Cairo' }), value: dayTotal(st, a0, dayEnd(a0)) }); } return 'الإجمالي: <b>' + F(a.reduce(function (n, x) { return n + x.value; }, 0)) + '</b>' + list(a.map(function (x) { return esc(x.label) + ': ' + F(x.value); })); }],
      ['أكتر ٥ أصناف مبيعاً؟', function (st) { var r = M().salesByProduct(st); return r.length ? top(r, 5, 'قطعة') : 'لسه مفيش مبيعات.'; }],
      ['كام فاتورة بيع النهارده؟', function (st) { return 'عدد فواتير البيع النهارده: <b>' + salesToday(st).length + '</b>'; }]
    ] },
    { t: 'المخزن', sec: ['products','sales'], q: [
      ['عندي كام صنف؟', function (st) { return 'عدد الأصناف: <b>' + st.products.length + '</b>'; }],
      ['إيه اللي خلص خالص؟', function (st) { var r = M().inventoryReport(st, Date.now()).outOfStock; return r.length ? list(r.map(function (p) { return esc(p.name); })) : 'مفيش صنف خلص.'; }],
      ['المخزن بكام؟', function (st) { var r = M().inventoryReport(st, Date.now()); return 'بسعر الشراء: <b>' + F(r.stockValueCost) + '</b><br>بسعر البيع: <b>' + F(r.stockValueSale) + '</b>'; }]
    ] },
    { t: 'الديون', sec: ['sales','purchases'], q: [
      ['إجمالي فلوس الناس عندنا؟', function (st) { var r = debtsByPerson(st); return 'الإجمالي: <b>' + F(r.reduce(function (n, x) { return n + x.v; }, 0)) + '</b>'; }],
      ['أكبر ٥ مديونين؟', function (st) { var r = debtsByPerson(st); return r.length ? list(r.slice(0, 5).map(function (x) { return esc(x.name) + ': <b>' + F(x.v) + '</b>'; })) : 'مفيش ديون.'; }],
      ['إحنا عاليهم كام للموردين؟', function (st) { var m = M().supplierOwed(st), t = 0, rows = []; m.forEach(function (v, k) { t += v; rows.push([k, v]); }); rows.sort(function (a, b) { return b[1] - a[1]; }); return rows.length ? 'الإجمالي: <b>' + F(t) + '</b>' + list(rows.slice(0, 6).map(function (r) { return esc(r[0]) + ': ' + F(r[1]); })) : 'مفيش علينا فلوس للموردين.'; }]
    ] },
    { t: 'الخزنة', sec: ['cash'], q: [
      ['رصيد صفحة الخزنة كام؟', function (st) { var l = M().cashLedger(st); return 'رصيد صفحة الخزنة (المبيعات والمشتريات والمصاريف) بس: <b>' + F(l.cashBalance !== undefined ? l.cashBalance : l.balance) + '</b>'; }],
      ['درج الكاش فيه كام؟', function (st) { return 'درج الكاش (خدمات فودافون وإنستا باي) بس: <b>' + F(M().svcSummary(st).svcCash) + '</b>'; }]
    ] },
    { t: 'المشتريات', sec: ['purchases'], q: [
      ['اشتريت النهارده بكام؟', function (st) { var d = dayStart(), n = 0, c = 0; (st.purchases || []).forEach(function (p) { if (p.ts >= d && p.ts < dayEnd(d)) { n += M().purchaseTotal(p); c++; } }); return c ? 'مشتريات النهارده: <b>' + F(n) + '</b> (' + c + ' فاتورة)' : 'مفيش مشتريات النهارده.'; }],
      ['إجمالي المشتريات كام؟', function (st) { var n = 0; (st.purchases || []).forEach(function (p) { n += M().purchaseTotal(p); }); return 'عدد الفواتير: <b>' + (st.purchases || []).length + '</b><br>الإجمالي: <b>' + F(n) + '</b>'; }],
      ['آخر فواتير شراء؟', function (st) { var a = (st.purchases || []).slice().sort(function (x, y) { return y.ts - x.ts; }).slice(0, 5); return a.length ? list(a.map(function (p) { return esc(p.supplier || 'مورد') + ': ' + F(M().purchaseTotal(p)); })) : 'مفيش فواتير شراء.'; }],
      ['كام مورد عندي؟', function (st) { return 'عدد الموردين: <b>' + (st.suppliers || []).length + '</b>'; }]
    ] },
    { t: 'المصاريف', sec: ['cash', 'reports'], q: [
      ['صرفت النهارده كام؟', function (st) { var d = dayStart(), n = 0; (st.expenses || []).forEach(function (e) { if (e.ts >= d && e.ts < dayEnd(d)) n += e.amount; }); return 'مصاريف النهارده: <b>' + F(n) + '</b>'; }],
      ['مصاريف الشهر؟', function (st) { var d = new Date(Date.now()), a = new Date(d.getFullYear(), d.getMonth(), 1).getTime(), n = 0; (st.expenses || []).forEach(function (e) { if (e.ts >= a) n += e.amount; }); return 'مصاريف الشهر: <b>' + F(n) + '</b>'; }],
      ['آخر المصاريف؟', function (st) { var a = (st.expenses || []).slice().sort(function (x, y) { return y.ts - x.ts; }).slice(0, 5); return a.length ? list(a.map(function (e) { return esc(e.label) + ': ' + F(e.amount); })) : 'مفيش مصاريف.'; }]
    ] },
    { t: 'العملاء', sec: ['sales'], q: [
      ['عندي كام عميل؟', function (st) { return 'عدد العملاء: <b>' + (st.customers || []).length + '</b>'; }],
      ['أكتر العملاء شراء؟', function (st) { var r = M().salesByCustomer ? M().salesByCustomer(st) : []; return r.length ? list(r.slice(0, 5).map(function (x) { return esc(x.key) + ': ' + F(x.total); })) : 'لسه مفيش مبيعات لعملاء.'; }]
    ] },
    { t: 'الموظفون', sec: ['employees'], q: [
      ['كام موظف شغال؟', function (st) { var e = st.employees || []; return 'الموظفين الشغالين: <b>' + e.filter(function (x) { return x.active !== false; }).length + '</b> من ' + e.length; }],
      ['مجموع المرتبات الشهرية؟', function (st) { var n = 0; (st.employees || []).forEach(function (x) { if (x.active !== false) n += x.monthlySalary || 0; }); return 'مجموع المرتبات الشهرية: <b>' + F(n) + '</b>'; }]
    ] },
    { t: 'التقارير', sec: ['reports'], q: [
      ['الإيرادات كام؟', function (st) { return 'إجمالي الإيرادات: <b>' + F(M().profitLoss(st).revenue) + '</b>'; }],
      ['الربح الإجمالي كام؟', function (st) { return 'الربح الإجمالي: <b>' + F(M().profitLoss(st).gross) + '</b>'; }],
      ['صافي الربح كام؟', function (st) { return 'صافي الربح (بعد المصاريف): <b>' + F(M().profitLoss(st).net) + '</b>'; }],
      ['كام مرتجعات؟', function (st) { return 'قيمة المرتجعات: <b>' + F(M().profitLoss(st).returnsValue) + '</b>'; }]
    ] },
    { t: 'الصيانة', sec: ['maintenance'], q: [
      ['كام جهاز في الصيانة؟', function (st) { var r = repairs(st), c = {}; r.forEach(function (x) { c[x.status] = (c[x.status] || 0) + 1; }); var k = Object.keys(NAMES).filter(function (s) { return c[s]; }); return r.length ? 'عدد الطلبات: <b>' + r.length + '</b>' + list(k.map(function (s) { return NAMES[s] + ': ' + c[s]; })) : 'مفيش طلبات صيانة.'; }],
      ['فلوس الصيانة اللي لسه ما اتدفعتش؟', function (st) { var t = 0; repairs(st).forEach(function (r) { var b = ctx.repairBal(r); if (b > 0) t += b; }); return 'المتبقي على العملاء: <b>' + F(t) + '</b>'; }]
    ] },
    { t: 'فودافون كاش', sec: ['fin'], q: [
      ['في محفظة فودافون كام؟', function (st) { return 'المحفظة: <b>' + F(M().svcSummary(st).svcWallet) + '</b>'; }],
      ['رصيد الماكينة كام؟', function (st) { return 'رصيد الماكينة: <b>' + F(M().svcSummary(st).fawryBalance) + '</b>'; }],
      ['فلوس المندوب كام؟', function (st) { return 'فلوس المندوب (لسه ما اتسددتش): <b>' + F(M().svcSummary(st).repOwed) + '</b>'; }]
    ] },
    { t: 'إنستا باي', sec: ['fin'], q: [
      ['محفظة إنستا باي فيها كام؟', function (st) { return 'محفظة إنستا باي: <b>' + F(M().svcSummary(st).ipWallet) + '</b>'; }],
      ['إنستا باي كاش فيه كام؟', function (st) { return 'كاش إنستا باي: <b>' + F(M().svcSummary(st).ipCash) + '</b>'; }]
    ] }
  ];
  var GAMES = [['لعبة الدومينو', 'dominoes.js', 'Dominoes', 'dominoes'], ['لعبة السلم والتعبان', 'snakes.js', 'Snakes', 'snakes']];
  function post(path, body) { return fetch('/api/games/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(function (r) { return r.json(); }); }
  function mpHelper(id, opp) {
    var timer = null, last = '', stopped = false, cb = null;
    function poll() { fetch('/api/games/poll?id=' + id).then(function (r) { return r.json(); }).then(function (j) { if (stopped || !j.room) return; var s = JSON.stringify(j.room); if (s !== last) { last = s; cb(j.room); } }).catch(function () { }); }
    return { opp: opp, start: function (f) { cb = f; poll(); timer = setInterval(poll, 1200); }, stop: function (leave) { stopped = true; clearInterval(timer); if (leave) post('leave', { id: id }); }, send: function (body) { body.id = id; return post('move', body).then(poll, poll); } };
  }
  var base = '';
  function loadGame(file, name, box, opts) {
    if (window[name]) return window[name].start(opts);
    var s = document.createElement('script'); s.src = base + file + '?v=1'; s.onload = function () { window[name].start(opts); }; s.onerror = function () { if (box) box.innerHTML = '<div class="sh-a">اللعبة ما فتحتش. جرب تاني.</div>'; }; document.head.appendChild(s);
  }
  function open(g) { if (!g.sec || !ctx.open) return true; return g.sec.some(function (x) { return ctx.open(x); }); }
  // ---------- free-form questions: rule-based, runs on the device, nothing leaves the shop except the text of a question it could not answer ----------
  var STOP = {}; 'ايه اي انا انت هو هي ده دي دول في فى من علي على عن لو ولا او و يا بتاع بتاعي عندي عندنا لي ليا لينا هل ممكن لو سمحت طيب بس كده كدا ان ده'.split(' ').forEach(function (w) { STOP[w] = 1; });
  var SYN = {}; (function () {
    var g = {
      'بيع': 'بعت باعت بعنا بيع مبيعات مبيع اتباع اتباعت اتباعو بيعت بنبيع بنبيعو بيعنا بيعه بايع اتباعوا',
      'فلوس': 'فلوس مبلغ مصاري قروش جنيه رصيد كاش مال',
      'موظف': 'موظف موظفين عمال عامل عماله شغاله شغالين فريق صبيان صبي موظفه',
      'كام': 'كام كم عدد قد',
      'اليوم': 'النهارده انهارده اليوم نهارده الليله دلوقتي دلوقت',
      'خزنه': 'خزنه خزنة درج جارور الدرج',
      'دين': 'دين ديون مديون مديونين مدين عليهم عليه باقي اجل آجل اجله بالاجل',
      'مورد': 'مورد موردين تاجر تجار',
      'مخزن': 'مخزن مخزون صنف اصناف بضاعه بضاعة استوك منتج منتجات',
      'خلص': 'خلص خلصان خلصت ناقص نقص نفد نفذ قرب قربت',
      'ربح': 'ربح مكسب كسبت ارباح صافي مكسبي',
      'مصروف': 'مصروف مصاريف صرفت دفعت صرف مصروفات',
      'حضور': 'حضور حاضر وصل جه جيه جاي حضر',
      'غياب': 'غايب غياب مجاش غائب',
      'شهر': 'شهر الشهر شهري الشهري',
      'اسبوع': 'اسبوع الاسبوع اسبوعي اخر',
      'مشتريات': 'مشتريات اشتريت شراء اشتري شريت شرا',
      'عميل': 'عميل عملاء زبون زبائن زباين كستمر',
      'صيانه': 'صيانه صيانة تصليح اصلاح تصلح جهاز اجهزه',
      'اكتر': 'اكتر اعلي اكبر اشهر',
      'مرتب': 'مرتب مرتبات راتب رواتب مرتبات ماهيه'
    };
    Object.keys(g).forEach(function (k) { g[k].split(' ').forEach(function (w) { SYN[nrm(w)] = k; }); });
  })();
  function nrm(s) { return String(s || '').replace(/[\u064B-\u065F\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 200); }
  function toks(s) { var out = []; nrm(s).split(' ').forEach(function (w) { if (!w) return; if (w.length > 4 && w.indexOf('ال') === 0) w = w.slice(2); w = SYN[w] || SYN['ال' + w] || w; if (STOP[w]) return; if (out.indexOf(w) < 0) out.push(w); }); return out; }
  function dice(a, b) { if (!a.length || !b.length) return 0; var n = 0; a.forEach(function (x) { if (b.indexOf(x) >= 0) n++; }); return 2 * n / (a.length + b.length); }
  var DOMAIN = ['بيع', 'مبيعات', 'مبيع', 'فلوس', 'موظف', 'موظفين', 'خزنه', 'درج', 'دين', 'ديون', 'مورد', 'مخزن', 'مخزون', 'بضاعه', 'ربح', 'ارباح', 'مصروف', 'مصاريف', 'حضور', 'غياب', 'غايب', 'مشتريات', 'عميل', 'زبون', 'مرتب', 'مرتبات', 'راتب', 'رواتب', 'فاتوره', 'فواتير', 'سعر', 'اسعار', 'فودافون', 'انستا', 'انستاباي', 'فوري', 'ماكينه', 'مندوب', 'تقرير', 'تقارير', 'اعدادات', 'بصمه', 'كاشير', 'شحن', 'جرد', 'ضريبه', 'خصم', 'اجازه', 'محل', 'رصيد', 'مرتجع', 'مرتجعات', 'خساره', 'ورديه', 'دوام', 'اضيف', 'اغير', 'امسح', 'اعدل', 'اطبع', 'قفل', 'برنامج', 'تطبيق'];
  var SMALL = [
    [/^(ازيك|اخبارك|عامل ايه|عامله ايه|عامل اي|اي الاخبار|ايه الاخبار|ايه الاحوال|اي الاحوال|شلونك|كيفك|كيف الحال|how are you|عاملين ايه|ازيك يا|عامل ايه يا|اخبارك ايه)( |$)/, ['الحمد لله، تمام. أخدمك في إيه؟', 'تمام الحمد لله. اسأل عن شغل المحل وأنا معاك.', 'كله تمام. عايز تعرف إيه عن المحل؟']],
    [/^(صباح الخير|صباح النور|صباحو|صباح الفل|مساء الخير|مساء النور|مساك|السلام عليكم|سلام عليكم|اهلا|اهلين|مرحبا|هاي|هلو|هلا|يا هلا|نورت|hello|hi|hey|ياشوشو|يا shosho|shosho)( |$)/, ['أهلاً بيك. اسأل عن شغل المحل.', 'أهلاً وسهلاً. أخدمك في إيه؟', 'مرحباً بيك. اتفضل اسأل.']],
    [/^(شكرا|تسلم|تسلم ايدك|متشكر|شكرا ليك|الله يخليك|ميرسي|thanks|thank you)( |$)/, ['العفو.', 'في الخدمة.']],
    [/^(مع السلامه|سلام|باي|الي اللقاء|تصبح علي خير|bye)( |$)/, ['مع السلامة.', 'في أمان الله.']]
  ];
  function pick(arr, s) { var h = 0; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return arr[h % arr.length]; }
  function tmFmt(ts) { return new Date(ts).toLocaleTimeString('ar-EG', { timeZone: 'Africa/Cairo', hour: 'numeric', minute: '2-digit', hour12: true }); }
  function findEmp(st, ts) { var out = []; (st.employees || []).forEach(function (e) { if (e.active === false) return; var nt = nrm(e.name).split(' ').filter(Boolean); if (nt.some(function (p) { return p.length >= 3 && ts.raw.indexOf(p) >= 0; })) out.push(e); }); return out; }
  var TAUGHT = [];
  function loadTaught() { fetch('/api/shosho/taught').then(function (r) { return r.json(); }).then(function (j) { if (j && j.ok) TAUGHT = j.taught || []; }).catch(function () { }); }
  function allowed(sec) { return !ctx.open || ctx.open(sec); }
  var NA = 'مش متاح ليك';
  // returns {html} | {pick:[...]} | {unknown:'in'|'out'}
  function brain(q) {
    var n = nrm(q), T = toks(q), raw = n.split(' ');
    if (!n) return null;
    var key = n;
    // 1) answers the owner approved
    for (var i = 0; i < TAUGHT.length; i++) { if (TAUGHT[i].norm === key || dice(T, toks(TAUGHT[i].q)) >= 0.85) return { html: esc(TAUGHT[i].answer).replace(/\n/g, '<br>') }; }
    var has = function (w) { return T.indexOf(w) >= 0; };
    var st = S();
    // 1b) who is Shosho: fixed answer, never from a model
    if (/(^| )(اسمك|اسمك ايه|انتي مين|انت مين|مين انتي|مين انت|انتي اسمك|انت اسمك|اسمك اي|اسمك ايش|عرفيني بنفسك|عرفني بنفسك|مين شوشو|شوشو مين)( |$)/.test(n) || /^(اسمك|انتي مين|انت مين)/.test(n)) return { html: 'أنا شوشو.' };
    // 1c) who is present / absent today: straight from the attendance records
    if (/(مين|مين اللي|كام واحد|كام موظف|فيه حد|في حد|حد)/.test(n) && /(غايب|غياب|غائب|مجاش|ماجاش|مش موجود|مش جه|حاضر|حضر|وصل|جه|جيه|سجل حضور|فاتح|فتح)/.test(n)) {
      if (!allowed('employees')) return { html: NA };
      var emps = (st.employees || []).filter(function (e) { return e.active !== false; }), wdays = (st.workDays || []).filter(function (w) { return w.day === st.shopDay; });
      var inIds = {}; wdays.forEach(function (w) { if (w.inTs) inIds[w.userId] = w.inTs; });
      var pres = emps.filter(function (e) { return inIds[e.userId]; }), abs = emps.filter(function (e) { return !inIds[e.userId]; });
      var wantAbs = /(غايب|غياب|غائب|مجاش|ماجاش|مش موجود|مش جه)/.test(n);
      if (!emps.length) return { html: 'مفيش موظفين متسجلين في البرنامج.' };
      var pick1 = wantAbs ? abs : pres;
      if (!pick1.length) return { html: wantAbs ? 'كل الموظفين سجلوا حضور النهارده.' : 'لسه محدش سجل حضور النهارده.' };
      return { html: (wantAbs ? 'لسه ما سجلوش حضور النهارده: ' : 'سجلوا حضور النهارده: ') + pick1.map(function (e) { return '<b>' + esc(e.name) + '</b>' + (inIds[e.userId] ? ' (' + tmFmt(inIds[e.userId]) + ')' : ''); }).join('، ') };
    }
    // 2) small talk, greetings
    var newsQ = /(ايه|اي|ايش) (الجديد|الاخبار) (النهارده|انهارده|اليوم)|(الجديد|الاخبار) (النهارده|انهارده|اليوم)|^(في ايه جديد|فيه ايه جديد|اي جديد|ايه جديد)/.test(n);
    if (!newsQ) for (var j = 0; j < SMALL.length; j++) if (SMALL[j][0].test(n)) return { html: pick(SMALL[j][1], n) };
    // 3) the day's real summary
    if (newsQ) {
      if (!allowed('sales')) return { html: NA };
      var rows = [], d = dayStart(), sl = salesToday(st);
      rows.push('مبيعات النهارده: <b>' + F(dayTotal(st, d, dayEnd(d))) + '</b> (' + sl.length + ' فاتورة بيع)');
      try { var inv = M().inventoryReport(st, Date.now()); if (allowed('products') && (inv.lowStock.length || inv.outOfStock.length)) rows.push('قرب يخلص أو خلص: <b>' + (inv.lowStock.length + inv.outOfStock.length) + '</b> صنف'); } catch (e) { }
      if (allowed('employees')) { var wd = (st.workDays || []).filter(function (w) { return w.day === st.shopDay && w.inTs; }).length; rows.push('الموظفين اللي سجلوا حضور النهارده: <b>' + wd + '</b>'); }
      return { html: list(rows) };
    }
    // 4) employee questions
    var empWord = has('موظف') || has('حضور') || has('غياب') || /(فتح|فتحت|سجل|دخل|دخول|وصل|جه|جيه|مجاش|حاضر|غايب)/.test(n);
    var whenQ = /(امتي|امتى|ايمتي|الساعه كام|الساعة كام|وقت ايه|اي وقت|ايه وقت|الساعه كم)/.test(n);
    if ((whenQ || has('حضور') || has('غياب') || /(حاضر|غايب)/.test(n)) && empWord) {
      var who = findEmp(st, { raw: n });
      if (who.length) {
        if (!allowed('employees')) return { html: NA };
        if (who.length > 1) return { html: 'قصدك مين فيهم؟ ' + who.map(function (e) { return '<b>' + esc(e.name) + '</b>'; }).join('، ') };
        var e = who[0], wdy = (st.workDays || []).filter(function (w) { return w.userId === e.userId && w.day === st.shopDay; })[0] || {};
        if (/(فتح|فتحت|فتح التطبيق|فتح البرنامج)/.test(n) && whenQ) return { html: wdy.openTs ? esc(e.name) + ' فتح التطبيق النهارده الساعة <b>' + tmFmt(wdy.openTs) + '</b>' : esc(e.name) + ' لسه ما فتحش التطبيق النهارده.' };
        if (whenQ) return { html: wdy.inTs ? esc(e.name) + ' سجل حضور النهارده الساعة <b>' + tmFmt(wdy.inTs) + '</b>' : esc(e.name) + ' لسه ما سجلش حضور النهارده.' };
        return { html: wdy.inTs ? esc(e.name) + ' <b>حاضر</b>، سجل الساعة ' + tmFmt(wdy.inTs) : esc(e.name) + ' لسه ما سجلش حضور النهارده.' };
      }
      if (/(محمود|احمد|محمد|علي|كاشير)/.test(n) || has('موظف')) { if (!allowed('employees')) return { html: NA }; if (!has('موظف') || whenQ) return { unknown: 'in' }; }
    }
    // 5) work schedule today
    if (/(نظام|ميعاد|مواعيد|دوام|ساعات)/.test(n) && (has('شغل') || /الشغل/.test(n) || has('اليوم')) ) {
      if (!allowed('employees') && !allowed('sales')) return { html: NA };
      var sm = st.workStartMin == null ? 540 : st.workStartMin, em = st.workEndMin == null ? 1380 : st.workEndMin, hh = function (m) { var h = Math.floor(m / 60), mm = m % 60, ap = h >= 12 ? 'م' : 'ص'; h = h % 12 || 12; return h + (mm ? ':' + (mm < 10 ? '0' : '') + mm : '') + ' ' + ap; };
      var fri = new Date(Date.now() + 2 * 3600000).getUTCDay() === 5;
      return { html: fri ? 'النهارده الجمعة إجازة.' : 'الشغل بيبدأ <b>' + hh(sm) + '</b> وبينتهي <b>' + hh(em) + '</b>. الجمعة إجازة.' };
    }
    // 6) what did I sell today (a list, not only the total)
    if (has('بيع') && has('اليوم') && !has('كام')) { if (!allowed('sales')) return { html: NA }; var d2 = dayStart(), m = {}, sl2 = salesToday(st); sl2.forEach(function (s) { var q2 = s.qty - (s.returnedQty || 0); if (q2 > 0) m[s.name] = (m[s.name] || 0) + q2; }); var ks = Object.keys(m).sort(function (a, b) { return m[b] - m[a]; }); return { html: 'مبيعات النهارده: <b>' + F(dayTotal(st, d2, dayEnd(d2))) + '</b>' + (ks.length ? list(ks.slice(0, 10).map(function (k) { return esc(k) + ': <b>' + m[k] + '</b>'; })) : '<br>لسه مفيش مبيعات.') }; }
    // 7) closest ready-made questions
    var scored = [];
    GROUPS.forEach(function (g, gi) { g.q.forEach(function (qq, qi) { var sc = dice(T, toks(qq[0])); if (sc >= 0.5) scored.push({ sc: sc, gi: gi, qi: qi }); }); });
    scored.sort(function (a, b) { return b.sc - a.sc; });
    if (scored.length) {
      var top1 = scored[0], close = scored.filter(function (x) { return x.sc >= top1.sc - 0.001; });
      if (top1.sc >= 0.6 && close.length === 1) { var g1 = GROUPS[top1.gi]; if (!open(g1)) return { html: NA }; var qq1 = g1.q[top1.qi], out; try { out = qq1[1](st); } catch (er) { out = 'ما قدرتش أحسب الإجابة دي.'; } return { html: '<div style="font-size:15px;color:#9fb0d0">' + esc(qq1[0]) + '</div>' + out }; }
      var opts = scored.filter(function (x) { return open(GROUPS[x.gi]); }).slice(0, 3); if (opts.length) return { pick: opts };
      return { html: NA };
    }
    // 8) not understood: inside the shop's domain or outside it
    var inDom = T.some(function (t) { return DOMAIN.indexOf(t) >= 0; }) || raw.some(function (w) { return DOMAIN.indexOf(w) >= 0; });
    return { unknown: inDom ? 'in' : 'out' };
  }
  function build() {
    if (!document.getElementById('shoshu-css')) { var st = document.createElement('style'); st.id = 'shoshu-css'; st.textContent = CSS; document.head.appendChild(st); }
    root = document.createElement('div'); root.id = 'shoshu'; root.setAttribute('role', 'dialog'); root.setAttribute('aria-label', 'Shosho');
    var h = '<div class="sh-w"><div class="sh-top">' + BEAR + '<button class="sh-x" data-sh="x" aria-label="إغلاق">✕</button></div><div class="sh-hello">مرحباً بك في أداة الذكاء الاصطناعي Shosho</div><div class="sh-ask"><input id="sh-in" type="text" maxlength="200" autocomplete="off" placeholder="اكتب سؤالك"><button data-sh="ask">اسأل</button></div><div id="sh-ans"></div>'+'<div id="sh-body">';
    GROUPS.forEach(function (g, gi) { if (!open(g)) return; h += '<h3>' + g.t + '</h3>'; g.q.forEach(function (q, qi) { h += '<button class="sh-q" data-sh="q" data-g="' + gi + '" data-i="' + qi + '">' + q[0] + '</button>'; }); });
    h += '<h3>ألعاب</h3>'; GAMES.forEach(function (g, i) { h += '<button class="sh-q" data-sh="game" data-i="' + i + '">' + g[0] + '</button>'; });
    root.innerHTML = h + '</div></div>';
    root.addEventListener('click', function (e) {
      var b = e.target.closest('[data-sh]'); if (!b) return; var a = b.dataset.sh;
      if (a === 'x') return close();
      var ans = root.querySelector('#sh-ans');
      if (a === 'q') { var q = GROUPS[+b.dataset.g].q[+b.dataset.i]; root.querySelectorAll('.sh-q.on').forEach(function (x) { x.classList.remove('on'); }); b.classList.add('on'); var out; try { out = q[1](S()); } catch (er) { out = 'ما قدرتش أحسب الإجابة دي.'; } ans.innerHTML = '<div class="sh-a"><div style="font-size:15px;color:#9fb0d0">' + esc(q[0]) + '</div>' + out + '</div>'; root.scrollTo(0, 0); }
      if (a === 'ask') { doAsk(); return; }
      if (a === 'pq') { var q3 = GROUPS[+b.dataset.g].q[+b.dataset.i], o3; try { o3 = q3[1](S()); } catch (er) { o3 = 'ما قدرتش أحسب الإجابة دي.'; } ans.innerHTML = '<div class="sh-a"><div style="font-size:15px;color:#9fb0d0">' + esc(q3[0]) + '</div>' + o3 + '</div>'; root.scrollTo(0, 0); return; }
      if (a === 'game') { var g0 = GAMES[+b.dataset.i]; ans.innerHTML = '<div class="sh-a"><b>تلعب ضد مين؟</b><div><button class="sh-q" data-sh="vsbot" data-i="' + b.dataset.i + '">ضد Shosho</button><button class="sh-q" data-sh="vsman" data-i="' + b.dataset.i + '">ضد موظف</button></div></div>'; }
      if (a === 'vsbot') { var g = GAMES[+b.dataset.i]; ans.innerHTML = ''; loadGame(g[1], g[2], ans); }
      if (a === 'vsman') { var gi = +b.dataset.i; fetch('/api/games/people').then(function (r) { return r.json(); }).then(function (j) { if (!j.ok) throw 0; ans.innerHTML = '<div class="sh-a"><b>اختار مين تلعب معاه</b><div>' + (j.people.length ? j.people.map(function (p) { return '<button class="sh-q" data-sh="inv" data-i="' + gi + '" data-to="' + p.id + '" data-nm="' + p.name.replace(/"/g, '') + '">' + p.name.replace(/</g, '') + '</button>'; }).join('') : 'مفيش حد تدعوه.') + '</div></div>'; }).catch(function () { ans.innerHTML = '<div class="sh-a">ما قدرتش أجيب القائمة. جرب تاني.</div>'; }); }
      if (a === 'inv') { var gj = GAMES[+b.dataset.i], nm = b.dataset.nm; post('invite', { game: gj[3], to: b.dataset.to }).then(function (j) { if (!j.ok) { ans.innerHTML = '<div class="sh-a">' + (j.error || 'مشكلة.') + '</div>'; return; } var rid = j.id, tries = 0; ans.innerHTML = '<div class="sh-a">مستني ' + nm.replace(/</g, '') + ' يقبل الدعوة...<div><button class="sh-q" data-sh="cancel" data-id="' + rid + '">إلغاء</button></div></div>'; var iv = setInterval(function () { if (!document.getElementById('sh-ans') || !document.querySelector('[data-sh="cancel"]')) { clearInterval(iv); return; } tries++; fetch('/api/games/poll?id=' + rid).then(function (r) { return r.json(); }).then(function (k) { var rm = k.room; if (!rm) return; if (rm.status === 'playing') { clearInterval(iv); ans.innerHTML = ''; loadGame(gj[1], gj[2], ans, { mp: mpHelper(rid, nm) }); } else if (rm.status !== 'invited') { clearInterval(iv); ans.innerHTML = '<div class="sh-a">' + (rm.status === 'declined' ? nm.replace(/</g, '') + ' رفض الدعوة.' : 'الدعوة خلصت من غير رد.') + '</div>'; } }).catch(function () { }); }, 1500); }).catch(function () { ans.innerHTML = '<div class="sh-a">مشكلة في الاتصال. جرب تاني.</div>'; }); }
      if (a === 'cancel') { post('leave', { id: b.dataset.id }); ans.innerHTML = ''; }
    });
    root.addEventListener('keydown', function (e) { if (e.key === 'Enter' && e.target && e.target.id === 'sh-in') { e.preventDefault(); doAsk(); } });
    loadTaught();
    document.body.appendChild(root);
  }
  var thinkSeq = 0, thinkShow = null, thinkTick = null;
  function stopThink() { if (thinkShow) { clearTimeout(thinkShow); thinkShow = null; } if (thinkTick) { clearInterval(thinkTick); thinkTick = null; } }
  function doAsk() {
    var inp = root.querySelector('#sh-in'), q = (inp.value || '').trim(), ans = root.querySelector('#sh-ans'); if (!q) return;
    var r = brain(q), h = '<div style="font-size:15px;color:#9fb0d0">' + esc(q) + '</div>';
    if (!r) return;
    stopThink(); thinkSeq++;
    if (r.html) ans.innerHTML = '<div class="sh-a">' + (r.html.indexOf('<div style="font-size:15px') === 0 ? r.html : h + r.html) + '</div>';
    else if (r.pick) ans.innerHTML = '<div class="sh-a">' + h + '<b>قصدك أنهي واحد؟</b><div>' + r.pick.map(function (x) { return '<button class="sh-q" data-sh="pq" data-g="' + x.gi + '" data-i="' + x.qi + '">' + GROUPS[x.gi].q[x.qi][0] + '</button>'; }).join('') + '</div></div>';
    else {
      var NA2 = 'معرفش الإجابة دي.';
      var OFFMSG = 'الرد ده محتاج إنترنت. وصّل النت وجرّب تاني. باقي البرنامج شغال عادي.';
      if (typeof navigator !== 'undefined' && navigator.onLine === false) { ans.innerHTML = '<div class="sh-a">' + h + OFFMSG + '</div>'; inp.value = ''; root.scrollTo(0, 0); return; }
      stopThink(); var tk = ++thinkSeq; ans.innerHTML = '<div class="sh-a">' + h + '<div class="sh-th" id="sh-th" role="status" aria-live="polite"><span class="sh-sp"></span><span>بفكر...</span><b id="sh-sec">1</b></div></div>';
      var t0 = Date.now(); thinkShow = setTimeout(function () { var th = document.getElementById('sh-th'); if (th) th.classList.add('on'); }, 1000);
      thinkTick = setInterval(function () { var e = document.getElementById('sh-sec'); if (!e) { stopThink(); return; } e.textContent = Math.max(1, Math.floor((Date.now() - t0) / 1000)); }, 250);
      fetch('/api/shosho/web', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: q, scope: r.unknown }) }).then(function (rr) { return rr.json(); }).then(function (j) {
        if (tk !== thinkSeq) return; stopThink();
        if (j && j.offline) { ans.innerHTML = '<div class="sh-a">' + h + OFFMSG + '</div>'; return; }
        var body = j && j.ok && j.answer ? esc(j.answer).replace(/\n/g, '<br>') : (j && j.limited ? 'وصلنا للحد اليومي للأسئلة العامة. جرّب بكرة.' : NA2);
        ans.innerHTML = '<div class="sh-a">' + h + body + '</div>';
      }).catch(function () { if (tk !== thinkSeq) return; stopThink(); ans.innerHTML = '<div class="sh-a">' + h + ((typeof navigator !== 'undefined' && navigator.onLine === false) ? OFFMSG : NA2) + '</div>'; });
    }
    inp.value = ''; root.scrollTo(0, 0);
  }
  function close() { stopThink(); thinkSeq++; if (root) { root.remove(); root = null; } }
  window.ShoShu = { play: function (game, id, opp) { base = base || 'shoshu/'; var g = GAMES.filter(function (x) { return x[3] === game; })[0]; if (g) loadGame(g[1], g[2], null, { mp: mpHelper(id, opp) }); }, open: function (c, b) { ctx = c; base = b || ''; if (root) close(); build(); }, close: close, groups: GROUPS.map(function (g) { return g.t; }), _answer: function (c, gi, qi) { ctx = c; return GROUPS[gi].q[qi][1](c.state()); }, _visible: function (c) { ctx = c; return GROUPS.filter(open).map(function (g) { return g.t; }); } };
})();
