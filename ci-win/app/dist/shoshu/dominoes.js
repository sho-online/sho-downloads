/* Dominoes, double six, two players: you against Shosho. 7 tiles each, 14 in the boneyard, draw when you cannot play.
   Offline, no shop data, no storage, no external assets. */
(function (root) {
  var TARGET = 100;
  function deck() { var d = []; for (var a = 0; a <= 6; a++) for (var b = a; b <= 6; b++) d.push([a, b]); return d; }
  function shuffle(a, rnd) { a = a.slice(); rnd = rnd || Math.random; for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(rnd() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
  function pips(t) { return t[0] + t[1]; }
  function sum(h) { var n = 0; for (var i = 0; i < h.length; i++) n += pips(h[i]); return n; }
  function newRound(rnd, first) {
    var d = shuffle(deck(), rnd), g = { hands: [d.slice(0, 7), d.slice(7, 14)], pile: d.slice(14), board: [], l: -1, r: -1, turn: 0, passes: 0, voids: [[], []], over: false, winner: -1, kind: '', gain: 0, last: null };
    if (first == null) { var best = -1; for (var s = 0; s < 2; s++) g.hands[s].forEach(function (t) { var v = t[0] === t[1] ? 100 + t[0] : pips(t); if (v > best) { best = v; g.turn = s; } }); } else g.turn = first;
    return g;
  }
  function legalMoves(g, s) {
    var out = [], h = g.hands[s];
    for (var i = 0; i < h.length; i++) { var t = h[i];
      if (!g.board.length) { out.push({ i: i, side: 'R' }); continue; }
      if (t[0] === g.r || t[1] === g.r) out.push({ i: i, side: 'R' });
      if (g.l !== g.r && (t[0] === g.l || t[1] === g.l)) out.push({ i: i, side: 'L' });
    }
    return out;
  }
  function clone(g) { return { hands: g.hands.map(function (h) { return h.slice(); }), pile: g.pile.slice(), board: g.board.slice(), l: g.l, r: g.r, turn: g.turn, passes: g.passes, voids: g.voids.map(function (v) { return v.slice(); }), over: g.over, winner: g.winner, kind: g.kind, gain: g.gain, last: g.last }; }
  function finish(g, s) {
    g.over = true; var a = sum(g.hands[0]), b = sum(g.hands[1]);
    if (s >= 0) { g.kind = 'out'; g.winner = s; g.gain = s === 0 ? b : a; }
    else { g.kind = 'blocked'; if (a < b) { g.winner = 0; g.gain = b - a; } else if (b < a) { g.winner = 1; g.gain = a - b; } else { g.winner = -1; g.gain = 0; } }
  }
  function play(g, m) {
    var s = g.turn, t = g.hands[s][m.i]; if (!t) return false;
    if (!g.board.length) { g.board.push(t); g.l = t[0]; g.r = t[1]; }
    else if (m.side === 'R') { if (t[0] === g.r) { g.board.push(t); g.r = t[1]; } else if (t[1] === g.r) { g.board.push([t[1], t[0]]); g.r = t[0]; } else return false; }
    else { if (t[1] === g.l) { g.board.unshift(t); g.l = t[0]; } else if (t[0] === g.l) { g.board.unshift([t[1], t[0]]); g.l = t[1]; } else return false; }
    g.hands[s].splice(m.i, 1); g.passes = 0; g.last = { s: s, t: t };
    if (!g.hands[s].length) finish(g, s); else g.turn = 1 - s;
    return true;
  }
  // the player to move has no playable tile: note the open numbers they lack, then they draw (if the boneyard has any) or pass
  function noteVoid(g, s) { [g.l, g.r].forEach(function (x) { if (g.voids[s].indexOf(x) < 0) g.voids[s].push(x); }); }
  function draw(g) { var s = g.turn; noteVoid(g, s); if (!g.pile.length) return false; g.hands[s].push(g.pile.pop()); g.last = { s: s, drew: true }; return true; }
  function pass(g) { var s = g.turn; noteVoid(g, s); g.passes++; g.last = { s: s, pass: true }; if (g.passes >= 2) finish(g, -1); else g.turn = 1 - s; }
  function stuck(g) { return !g.over && legalMoves(g, g.turn).length === 0; }
  // settle a turn with nothing playable: draw until something fits or the boneyard is empty, then pass
  function settle(g) { var drew = 0; while (stuck(g)) { if (g.pile.length) { draw(g); drew++; } else { pass(g); return { drew: drew, passed: true }; } } return { drew: drew, passed: false }; }

  function randomMove(g, s, rnd) { var L = legalMoves(g, s); return L[Math.floor((rnd || Math.random)() * L.length)]; }
  function suitCount(h, n) { var c = 0; for (var i = 0; i < h.length; i++) if (h[i][0] === n || h[i][1] === n) c++; return c; }
  function greedyMove(g, s, rnd) {
    var L = legalMoves(g, s), best = null, bs = -1e9, o = 1 - s;
    for (var k = 0; k < L.length; k++) { var m = L[k], t = g.hands[s][m.i], sc = pips(t) + (t[0] === t[1] ? 4 : 0), out;
      if (!g.board.length) out = t[1]; else if (m.side === 'R') out = t[0] === g.r ? t[1] : t[0]; else out = t[1] === g.l ? t[0] : t[1];
      var rest = g.hands[s].filter(function (_, i) { return i !== m.i; });
      sc += suitCount(rest, out) * 2.5 + (g.voids[o].indexOf(out) >= 0 ? 4 : 0) + (rnd || Math.random)() * 0.01;
      if (sc > bs) { bs = sc; best = m; } }
    return best;
  }
  function rollout(g, pol) { var guard = 0; while (!g.over && guard++ < 120) { if (stuck(g)) { settle(g); continue; } play(g, pol(g, g.turn)); } return g; }
  // deal the unseen tiles between the opponent's hand and the boneyard, respecting the numbers the opponent could not match
  function determinize(g, me, rnd) {
    var seen = {}, mark = function (t) { seen[t[0] + '-' + t[1]] = 1; }, o = 1 - me;
    g.board.forEach(function (t) { mark([Math.min(t[0], t[1]), Math.max(t[0], t[1])]); }); g.hands[me].forEach(function (t) { mark([Math.min(t[0], t[1]), Math.max(t[0], t[1])]); });
    var hidden = deck().filter(function (t) { return !seen[t[0] + '-' + t[1]]; }), k = g.hands[o].length, c = clone(g), vd = g.voids[o];
    var okT = hidden.filter(function (t) { return vd.indexOf(t[0]) < 0 && vd.indexOf(t[1]) < 0; }), bad = hidden.filter(function (t) { return !(vd.indexOf(t[0]) < 0 && vd.indexOf(t[1]) < 0); });
    var pick = shuffle(okT, rnd), hand = pick.slice(0, Math.min(k, pick.length)), rest = pick.slice(hand.length).concat(bad);
    if (hand.length < k) { rest = shuffle(rest, rnd); hand = hand.concat(rest.slice(0, k - hand.length)); rest = rest.slice(k - hand.length + hand.length - hand.length); }
    var used = {}; hand.forEach(function (t) { used[t[0] + '-' + t[1]] = 1; });
    c.hands[o] = hand; c.pile = shuffle(hidden.filter(function (t) { return !used[t[0] + '-' + t[1]]; }), rnd);
    return c;
  }
  function strongMove(g, s, opts, rnd) {
    var L = legalMoves(g, s); if (L.length === 1) return L[0];
    var N = (opts && opts.samples) || 60, tot = L.map(function () { return 0; });
    for (var n = 0; n < N; n++) { var w = determinize(g, s, rnd);
      for (var k = 0; k < L.length; k++) { var c = clone(w); play(c, L[k]); if (!c.over) rollout(c, function (x, q) { return greedyMove(x, q, rnd); });
        tot[k] += c.winner === -1 ? 0 : (c.winner === s ? c.gain + 10 : -(c.gain + 10)); } }
    var bi = 0; for (var j = 1; j < L.length; j++) if (tot[j] > tot[bi]) bi = j; return L[bi];
  }
  function playRound(pols, rnd, first) { var g = newRound(rnd, first), guard = 0; while (!g.over && guard++ < 150) { if (stuck(g)) { settle(g); continue; } play(g, pols[g.turn](g, g.turn)); } return g; }

  // ----- look: ivory tiles, glossy pips, brass pin in the middle -----
  var PIPS = { 0: [], 1: [4], 2: [2, 6], 3: [2, 4, 6], 4: [0, 2, 6, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8] };
  function half(n, z) { var d = Math.round(z * 0.2), h = '<span style="display:grid;grid-template-columns:repeat(3,1fr);grid-template-rows:repeat(3,1fr);width:' + z + 'px;height:' + z + 'px;padding:' + Math.round(z * 0.1) + 'px;box-sizing:border-box">'; for (var i = 0; i < 9; i++) h += '<i style="width:' + d + 'px;height:' + d + 'px;border-radius:50%;margin:auto;' + (PIPS[n].indexOf(i) >= 0 ? 'background:radial-gradient(circle at 35% 30%,#666,#050505 70%);box-shadow:0 1px 1px rgba(255,255,255,.7)' : '') + '"></i>'; return h + '</span>'; }
  function vw() { return root.innerWidth || 390; } function vh() { return root.innerHeight || 700; }
  function HS() { return Math.max(34, Math.min(76, Math.round(Math.min(vh() * 0.11, vw() / 9)))); }
  function BS() { return Math.max(24, Math.min(64, Math.round(Math.min(vh() * 0.08, vw() / 12)))); }
  function tile(t, o) {
    var w = o.s, hz = !!o.h, z = Math.round(w * 0.86);
    return '<span ' + (o.attr || '') + ' style="display:inline-flex;flex-direction:' + (hz ? 'row' : 'column') + ';align-items:center;justify-content:center;width:' + (hz ? w * 2 : w) + 'px;height:' + (hz ? w : w * 2) + 'px;border-radius:' + Math.round(w * 0.2) + 'px;background:linear-gradient(145deg,#fffef8,#ece4cf 60%,#d9cfb4);border:1px solid #b9ad8f;box-shadow:' + (o.on ? '0 0 0 3px #4d8dff,0 0 12px #4d8dff,' : '') + 'inset 0 2px 2px #fff,inset 0 -3px 4px rgba(120,100,60,.35),0 3px 5px rgba(0,0,0,.45);margin:2px;flex:none;position:relative;box-sizing:border-box;' + (o.lift ? 'transform:translateY(-10px);' : '') + '">' + half(t[0], z) + '<span style="position:absolute;' + (hz ? 'left:50%;top:14%;height:72%;width:2px;' : 'top:50%;left:14%;width:72%;height:2px;') + 'background:#8d826a;box-shadow:0 1px 0 #fff"></span><span style="position:absolute;left:50%;top:50%;width:' + Math.round(w * 0.14) + 'px;height:' + Math.round(w * 0.14) + 'px;margin:-' + Math.round(w * 0.07) + 'px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#f3d98a,#9a7a22);"></span>' + half(t[1], z) + '</span>';
  }
  function backs(n) { var s = ''; for (var i = 0; i < n; i++) s += '<span style="display:inline-block;width:20px;height:38px;margin:1px;border-radius:5px;background:linear-gradient(145deg,#2d3a4f,#161d2b);border:1px solid #556;box-shadow:0 2px 3px rgba(0,0,0,.5)"></span>'; return s; }
  function bear() { return '<svg viewBox="0 0 120 120" width="38" height="38"><circle cx="24" cy="28" r="16" fill="#9a6a3c"/><circle cx="96" cy="28" r="16" fill="#9a6a3c"/><circle cx="60" cy="60" r="40" fill="#b07a47"/><ellipse cx="60" cy="72" rx="19" ry="15" fill="#e7b98a"/><circle cx="45" cy="52" r="5" fill="#2b1a0e"/><circle cx="75" cy="52" r="5" fill="#2b1a0e"/><ellipse cx="60" cy="64" rx="6" ry="4.4" fill="#2b1a0e"/></svg>'; }

  function start(opts) {
    var mp = opts && opts.mp, ON = mp ? mp.opp : 'Shosho';
    var old = document.getElementById('dom-full'); if (old) old.remove();
    var ov = document.createElement('div'); ov.id = 'dom-full'; ov.setAttribute('dir', 'rtl');
    ov.style.cssText = 'position:fixed;inset:0;z-index:10001;background:repeating-radial-gradient(circle at 20% 30%,rgba(255,255,255,.03) 0 1px,transparent 1px 3px),radial-gradient(ellipse at 50% 45%,#23805a,#0e4630 70%,#08281c);color:#fff;display:flex;flex-direction:column;font-family:inherit;touch-action:manipulation;user-select:none';
    document.body.appendChild(ov);
    var score = [0, 0], g = null, sel = -1, busy = false, msg = '', matchOver = false, dead = false, first = null;
    function draw_() {
      if (dead) return; var mine = g.turn === 0 && !g.over && !busy, L = mine ? legalMoves(g, 0) : [], li = L.map(function (m) { return m.i; });
      var h = '<div style="display:flex;align-items:center;justify-content:space-between;padding:8px 10px;background:linear-gradient(#6b4524,#3d2512);border-top:2px solid #8a5d33;border-bottom:2px solid #2a190b"><b style="font-size:17px">أنت ' + score[0] + ' · ' + ON + ' ' + score[1] + '</b><span style="font-size:13px;opacity:.8">لحد ' + TARGET + '</span><button data-d="x" aria-label="إغلاق" style="min-width:44px;min-height:44px;border-radius:12px;border:1px solid #9fd8c4;background:#0d3b2a;color:#fff;font-size:20px">✕</button></div>';
      var tb = g.turn === 1 && !g.over;
      h += '<div style="text-align:center;padding:6px;' + (tb ? 'background:rgba(255,216,77,.18)' : '') + '">' + bear() + '<div style="font-size:14px">' + ON + ' · ' + g.hands[1].length + '</div><div>' + backs(g.hands[1].length) + '</div></div>';
      var bd = g.board.map(function (t) { return tile(t, { s: BS(), h: t[0] !== t[1] }); }).join('');
      var ends = ''; if (sel >= 0) ends = L.filter(function (m) { return m.i === sel; }).map(function (m) { return '<button data-d="side" data-side="' + m.side + '" style="min-width:60px;min-height:48px;margin:4px;border-radius:12px;border:2px solid #4d8dff;background:#14305c;color:#fff;font-size:22px">' + (m.side === 'L' ? '◀' : '▶') + '</button>'; }).join('');
      h += '<div style="flex:1;min-height:0;direction:ltr;display:flex;flex-wrap:wrap;align-content:center;justify-content:center;overflow:auto;padding:6px;text-align:center">' + (bd || '<span style="font-size:15px;opacity:.8;direction:rtl">الطاولة فاضية</span>') + '</div>';
      h += '<div style="text-align:center;min-height:36px;font-size:16px;padding:2px 8px">' + (g.over ? '' : msg) + ends + '</div>';
      if (mine && !L.length && g.pile.length) h += '<div style="text-align:center"><button data-d="draw" style="min-height:48px;padding:0 22px;border-radius:14px;border:2px solid #ffd84d;background:#0d3b2a;color:#fff;font-size:18px">اسحب (' + g.pile.length + ')</button></div>';
      if (g.over) { var txt = g.winner === -1 ? 'تعادل' : (g.winner === 0 ? 'كسبت الجولة +' + g.gain : ON + ' كسب الجولة +' + g.gain) + (g.kind === 'blocked' ? ' (اتقفلت)' : ''); if (matchOver) txt = score[0] >= TARGET ? 'مبروك، كسبت اللعبة!' : ON + ' كسب اللعبة. جرب تاني.'; h += '<div style="text-align:center;font-size:19px;padding:6px"><b>' + txt + '</b><div><button data-d="' + (matchOver ? 'new' : 'next') + '" style="margin-top:8px;min-height:48px;padding:0 22px;border-radius:14px;border:2px solid #ffd84d;background:#0d3b2a;color:#fff;font-size:18px">' + (matchOver ? 'لعبة جديدة' : 'الجولة الجاية') + '</button></div></div>'; }
      h += '<div style="direction:ltr;text-align:center;padding:10px 4px 16px;background:linear-gradient(#6b4524,#3d2512);border-top:2px solid #8a5d33;border-bottom:2px solid #2a190b;overflow-x:auto;white-space:nowrap">' + g.hands[0].map(function (t, i) { var on = li.indexOf(i) >= 0; return tile(t, { s: HS(), on: on && i !== sel, lift: i === sel, attr: 'data-d="t" data-i="' + i + '"' }); }).join('') + '</div>';
      ov.innerHTML = h;
    }
    function after() {
      if (dead) return;
      if (mp) { busy = false; if (g.over) return draw_(); msg = g.turn === 0 ? (stuck(g) && g.pile.length ? 'مفيش ورقة تنفع، اسحب' : 'دورك') : 'دور ' + ON; return draw_(); }
      if (g.over) { if (g.winner >= 0) score[g.winner] += g.gain; first = null; matchOver = score[0] >= TARGET || score[1] >= TARGET; busy = false; return draw_(); }
      if (stuck(g)) {
        var s = g.turn, nm = s === 0 ? 'أنت' : 'Shosho';
        if (s === 0 && g.pile.length) { busy = false; msg = 'مفيش ورقة تنفع، اسحب'; return draw_(); }
        busy = true; msg = g.pile.length ? 'Shosho بيسحب' : (nm + ' عدّى'); draw_();
        return setTimeout(function () { if (dead) return; if (g.pile.length) draw(g); else pass(g); msg = ''; after(); }, 900);
      }
      if (g.turn === 0) { busy = false; msg = 'دورك'; return draw_(); }
      busy = true; msg = 'Shosho بيفكر...'; draw_();
      setTimeout(function () { if (dead) return; play(g, strongMove(g, 1, { samples: 80 })); msg = ''; after(); }, 800);
    }
    function round() { g = newRound(null, first); sel = -1; msg = ''; after(); }
    ov.onclick = function (e) {
      var b = e.target.closest('[data-d]'); if (!b) return; var a = b.dataset.d;
      if (a === 'x') { dead = true; if (mp) mp.stop(true); ov.remove(); return; }
      if (mp) {
        if (a === 'next' || a === 'new') return mp.send({ action: 'next' });
        if (!g || g.over || g.turn !== 0) return;
        if (a === 'draw') return mp.send({ action: 'draw' });
        var LM = legalMoves(g, 0);
        if (a === 't') { var ti = +b.dataset.i, tm = LM.filter(function (m) { return m.i === ti; }); if (!tm.length) return; if (tm.length === 1) { sel = -1; return mp.send({ action: 'play', i: tm[0].i, side: tm[0].side }); } sel = sel === ti ? -1 : ti; return draw_(); }
        if (a === 'side' && sel >= 0) { var sm = LM.filter(function (m) { return m.i === sel && m.side === b.dataset.side; })[0]; var si = sel; sel = -1; if (sm) mp.send({ action: 'play', i: si, side: sm.side }); }
        return;
      }
      if (a === 'next') return round(); if (a === 'new') { score = [0, 0]; matchOver = false; return round(); }
      if (busy || g.over || g.turn !== 0) return;
      if (a === 'draw') { if (stuck(g) && g.pile.length) { draw(g); msg = ''; return after(); } return; }
      var L = legalMoves(g, 0);
      if (a === 't') { var i = +b.dataset.i, ms = L.filter(function (m) { return m.i === i; }); if (!ms.length) return; if (ms.length === 1) { sel = -1; play(g, ms[0]); msg = ''; return after(); } sel = sel === i ? -1 : i; return draw_(); }
      if (a === 'side' && sel >= 0) { var mm = L.filter(function (m) { return m.i === sel && m.side === b.dataset.side; })[0]; sel = -1; if (mm) { play(g, mm); msg = ''; after(); } }
    };
    if (mp) {
      mp.start(function (v) {
        if (dead) return;
        if (v.status !== 'playing') { dead = true; mp.stop(false); ov.innerHTML = '<div style="margin:auto;text-align:center;font-size:20px;padding:20px">' + (v.status === 'left' ? ON + ' خرج من اللعبة.' : 'اللعبة خلصت.') + '<div><button data-d="x" style="margin-top:14px;min-height:48px;padding:0 24px;border-radius:14px;border:2px solid #ffd84d;background:#0d3b2a;color:#fff;font-size:18px">قفل</button></div></div>'; return; }
        var ob = []; for (var q = 0; q < v.oppN; q++) ob.push([0, 0]); var pl = []; for (var w = 0; w < v.pile; w++) pl.push([0, 0]);
        var was = g && g.over; g = { hands: [v.hand, ob], pile: pl, board: v.board, l: v.l, r: v.r, turn: v.turn, over: v.over, winner: v.winner, gain: v.gain, kind: v.kind }; score = v.score; matchOver = v.matchOver; if (!g.over || was) sel = -1; after();
      });
      return;
    }
    round();
  }
  root.Dominoes = { start: start, logic: { deck: deck, newRound: newRound, legalMoves: legalMoves, play: play, draw: draw, pass: pass, settle: settle, stuck: stuck, clone: clone, randomMove: randomMove, greedyMove: greedyMove, strongMove: strongMove, playRound: playRound, sum: sum } };
  if (typeof module !== 'undefined') module.exports = root.Dominoes;
})(typeof window !== 'undefined' ? window : globalThis);
