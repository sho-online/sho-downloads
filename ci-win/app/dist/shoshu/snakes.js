/* السلم والتعبان: 10x10 classic board, you against Shosho, one die, exact roll to reach 100. No money, no network. */
(function (root) {
  'use strict';
  var LADDERS = { 1: 38, 4: 14, 9: 31, 21: 42, 28: 84, 36: 44, 51: 67, 71: 91, 80: 100 };
  var SNAKES = { 16: 6, 47: 26, 49: 11, 56: 53, 62: 19, 64: 60, 87: 24, 93: 73, 95: 75, 98: 78 };
  function move(pos, d) { var n = pos + d; if (n > 100) return { pos: pos, from: pos, kind: 'stay' }; var k = 'plain', t = n; if (LADDERS[n]) { t = LADDERS[n]; k = 'ladder'; } else if (SNAKES[n]) { t = SNAKES[n]; k = 'snake'; } return { pos: t, from: n, kind: k }; }
  function cell(n) { var r = Math.floor((n - 1) / 10), c = (n - 1) % 10; if (r % 2) c = 9 - c; return { row: 9 - r, col: c }; }
  function start(opts) {
    var mp = opts && opts.mp, ON = mp ? mp.opp : 'Shosho';
    var ov = document.createElement('div'); ov.id = 'snk-full'; ov.setAttribute('dir', 'rtl');
    ov.style.cssText = 'position:fixed;inset:0;z-index:10001;background:radial-gradient(ellipse at 50% 40%,#2b6f8a,#123447 75%);color:#fff;display:flex;flex-direction:column;font-family:inherit;touch-action:manipulation;user-select:none';
    document.body.appendChild(ov);
    var pos = [0, 0], turn = 0, die = 0, busy = false, msg = 'دورك، ارمي الزهر', over = -1, dead = false, last = null;
    function side() { return Math.max(240, Math.min(innerWidth - 16, innerHeight - 230, 640)); }
    function center(n, S) { var c = cell(n), u = S / 10; return { x: (c.col + 0.5) * u, y: (c.row + 0.5) * u }; }
    function board(S) {
      var u = S / 10, h = '<div style="position:relative;width:' + S + 'px;height:' + S + 'px;direction:ltr;margin:0 auto;border-radius:6px;overflow:hidden;border:4px solid #000;box-sizing:content-box;box-shadow:0 4px 18px rgba(0,0,0,.5)">';
      var PAL = ['#f5c400', '#ffffff', '#e0312b', '#2f7fe0', '#2fa84f'];
      for (var n = 1; n <= 100; n++) { var c = cell(n), bg = PAL[(c.col + 2 * c.row) % 5]; h += '<div style="position:absolute;left:' + c.col * u + 'px;top:' + c.row * u + 'px;width:' + u + 'px;height:' + u + 'px;background:' + bg + ';color:#111;font-weight:800;font-size:' + Math.max(9, Math.round(u * 0.3)) + 'px;box-sizing:border-box;border:1px solid #000;padding:1px 3px">' + n + '</div>'; }
      h += '<svg width="' + S + '" height="' + S + '" style="position:absolute;left:0;top:0;pointer-events:none">';
      Object.keys(LADDERS).forEach(function (a) { var p = center(+a, S), q = center(LADDERS[a], S), dx = q.y - p.y, dy = p.x - q.x, L = Math.sqrt(dx * dx + dy * dy) || 1, o = u * 0.2; dx = dx / L * o; dy = dy / L * o; h += '<g stroke="#000" stroke-width="' + Math.max(2.5, u * 0.09) + '" stroke-linecap="round"><line x1="' + (p.x + dx) + '" y1="' + (p.y + dy) + '" x2="' + (q.x + dx) + '" y2="' + (q.y + dy) + '"/><line x1="' + (p.x - dx) + '" y1="' + (p.y - dy) + '" x2="' + (q.x - dx) + '" y2="' + (q.y - dy) + '"/>'; var nr = Math.max(4, Math.round(L / (u * 0.5))); for (var i = 1; i < nr; i++) { var f = i / nr; h += '<line x1="' + (p.x + dx + (q.x - p.x) * f) + '" y1="' + (p.y + dy + (q.y - p.y) * f) + '" x2="' + (p.x - dx + (q.x - p.x) * f) + '" y2="' + (p.y - dy + (q.y - p.y) * f) + '" stroke-width="' + Math.max(2, u * 0.06) + '"/>'; } h += '</g>'; });
      var SC = [['#f5c400', '#e0312b'], ['#2fa0e8', '#ffffff'], ['#2fa84f', '#e0312b'], ['#e0312b', '#f5c400']];
      Object.keys(SNAKES).forEach(function (a, si) { var p = center(+a, S), q = center(SNAKES[a], S), dx = q.x - p.x, dy = q.y - p.y, L = Math.sqrt(dx * dx + dy * dy) || 1, nx = -dy / L, ny = dx / L, N = 28, amp = u * 0.28, pts = [];
        for (var i = 0; i <= N; i++) { var f = i / N, w = Math.sin(f * Math.PI * 4) * amp * (0.35 + 0.65 * Math.sin(f * Math.PI)); pts.push((p.x + dx * f + nx * w).toFixed(1) + ',' + (p.y + dy * f + ny * w).toFixed(1)); }
        var col = SC[si % SC.length], d = 'M' + pts.join(' L'), W = Math.max(5, u * 0.2);
        h += '<polyline points="' + pts.join(' ') + '" fill="none" stroke="#000" stroke-width="' + (W + 2) + '" stroke-linecap="round" stroke-linejoin="round" opacity=".55"/><polyline points="' + pts.join(' ') + '" fill="none" stroke="' + col[0] + '" stroke-width="' + W + '" stroke-linecap="round" stroke-linejoin="round"/><polyline points="' + pts.join(' ') + '" fill="none" stroke="' + col[1] + '" stroke-width="' + (W * 0.4) + '" stroke-dasharray="' + (W * 0.6) + ' ' + (W * 0.9) + '" stroke-linecap="butt" stroke-linejoin="round"/>';
        var hx = p.x, hy = p.y; h += '<circle cx="' + hx + '" cy="' + hy + '" r="' + u * 0.17 + '" fill="' + col[0] + '" stroke="#000" stroke-width="1"/><circle cx="' + (hx - u * 0.06) + '" cy="' + (hy - u * 0.05) + '" r="' + u * 0.04 + '" fill="#fff"/><circle cx="' + (hx + u * 0.06) + '" cy="' + (hy - u * 0.05) + '" r="' + u * 0.04 + '" fill="#fff"/><circle cx="' + (hx - u * 0.06) + '" cy="' + (hy - u * 0.05) + '" r="' + u * 0.018 + '" fill="#000"/><circle cx="' + (hx + u * 0.06) + '" cy="' + (hy - u * 0.05) + '" r="' + u * 0.018 + '" fill="#000"/>'; });
      h += '</svg>';
      [[0, '#e8650a', 'أنت'], [1, '#2f6fe0', ON]].forEach(function (pl) { var n = pos[pl[0]]; if (!n) return; var p = center(n, S); h += '<div title="' + pl[2] + '" style="position:absolute;left:' + (p.x - u * 0.27 + (pl[0] ? u * 0.12 : -u * 0.12)) + 'px;top:' + (p.y - u * 0.27) + 'px;width:' + u * 0.54 + 'px;height:' + u * 0.54 + 'px;border-radius:50%;background:' + pl[1] + ';border:2px solid #fff;box-shadow:0 2px 4px rgba(0,0,0,.5);transition:left .3s,top .3s"></div>'; });
      return h + '</div>';
    }
    function draw_() {
      if (dead) return; var S = side();
      var h = '<div style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;background:rgba(0,0,0,.35)"><b style="font-size:17px">أنت ' + (pos[0] || '·') + ' · ' + ON + ' ' + (pos[1] || '·') + '</b><button data-s="x" aria-label="إغلاق" style="min-width:44px;min-height:44px;border-radius:12px;border:1px solid #fff8;background:transparent;color:#fff;font-size:22px">✕</button></div>';
      h += '<div style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:6px">' + board(S) + '</div>';
      h += '<div style="text-align:center;padding:6px 8px 14px;background:rgba(0,0,0,.35)"><div style="min-height:28px;font-size:17px">' + msg + (die ? ' · الزهر ' + die : '') + '</div>';
      if (over >= 0) h += '<button data-s="new" style="min-height:48px;padding:0 24px;border-radius:14px;border:2px solid #ffd84d;background:#0d3b2a;color:#fff;font-size:18px">لعبة جديدة</button>';
      else if (turn === 0 && !busy) h += '<button data-s="roll" style="min-height:52px;padding:0 28px;border-radius:14px;border:2px solid #ffd84d;background:#0d3b2a;color:#fff;font-size:19px">ارمي الزهر</button>';
      ov.innerHTML = h + '</div>';
    }
    function roll(who) {
      busy = true; die = 1 + Math.floor(Math.random() * 6); var m = move(pos[who], die), nm = who ? ON : 'أنت'; pos[who] = m.from === pos[who] && m.kind === 'stay' ? pos[who] : m.from; msg = nm + (m.kind === 'stay' ? ' محتاج رقم أصغر' : ' وصل ' + m.from); draw_();
      setTimeout(function () { if (dead) return; if (m.kind === 'ladder' || m.kind === 'snake') { pos[who] = m.pos; msg = nm + (m.kind === 'ladder' ? ' طلع سلم لـ ' : ' نزل تعبان لـ ') + m.pos; }
        if (pos[who] === 100) { over = who; msg = who ? ON + ' كسب' : 'كسبت!'; busy = false; return draw_(); }
        turn = 1 - who; busy = false; draw_(); if (turn === 1) { busy = true; setTimeout(function () { if (!dead) roll(1); }, 900); } else msg += ' · دورك'; if (turn === 0) draw_(); }, 700);
    }
    ov.onclick = function (e) { var b = e.target.closest('[data-s]'); if (!b) return; var a = b.dataset.s; if (a === 'x') { dead = true; if (mp) mp.stop(true); ov.remove(); return; }
      if (mp) { if (a === 'new') return mp.send({ action: 'roll', again: true }); if (a === 'roll' && turn === 0 && over < 0) mp.send({ action: 'roll' }); return; } if (a === 'new') { pos = [0, 0]; turn = 0; die = 0; over = -1; busy = false; msg = 'دورك، ارمي الزهر'; return draw_(); } if (a === 'roll' && turn === 0 && !busy && over < 0) roll(0); };
    window.addEventListener('resize', function () { if (!dead) draw_(); });
    if (mp) {
      msg = ''; draw_();
      mp.start(function (v) {
        if (dead) return;
        if (v.status !== 'playing') { dead = true; mp.stop(false); ov.innerHTML = '<div style="margin:auto;text-align:center;font-size:20px;padding:20px">' + (v.status === 'left' ? ON + ' خرج من اللعبة.' : 'اللعبة خلصت.') + '<div><button data-s="x" style="margin-top:14px;min-height:48px;padding:0 24px;border-radius:14px;border:2px solid #ffd84d;background:#0d3b2a;color:#fff;font-size:18px">قفل</button></div></div>'; return; }
        pos = v.pos; turn = v.turn; die = v.die || 0; over = v.over; busy = false; var l = v.last;
        if (over >= 0) msg = over === 0 ? 'كسبت!' : ON + ' كسب';
        else if (l) { var nm = l.who ? ON : 'أنت'; msg = nm + (l.kind === 'stay' ? ' محتاج رقم أصغر' : l.kind === 'ladder' ? ' طلع سلم لـ ' + l.to : l.kind === 'snake' ? ' نزل تعبان لـ ' + l.to : ' وصل ' + l.to) + (turn === 0 ? ' · دورك' : ''); }
        else msg = turn === 0 ? 'دورك، ارمي الزهر' : 'دور ' + ON;
        draw_();
      });
      return;
    }
    draw_();
  }
  root.Snakes = { start: start, logic: { LADDERS: LADDERS, SNAKES: SNAKES, move: move, cell: cell } };
  if (typeof module !== 'undefined') module.exports = root.Snakes;
})(typeof window !== 'undefined' ? window : globalThis);
