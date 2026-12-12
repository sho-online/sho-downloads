// Sho — the "link a phone" card inside the app's devices & security screen.
// Loaded by the local host into the app page. Loopback only: a phone that opens the
// app over the shop Wi-Fi must never see the pairing UI (the server refuses those
// routes from the network anyway; this keeps it out of sight too).
(function () {
  'use strict';
  var here = location.hostname;
  if (!(here === '127.0.0.1' || here === 'localhost' || here === '::1' || here === '[::1]')) return;

  var SEC_ID = 'sho-pair-sec';
  var open = true;           // the card shows straight away, like the approved screen
  var height = 560;

  function anchor() {
    // the app's own heading in the security screen; the card goes right above it
    var heads = document.querySelectorAll('h2');
    for (var i = 0; i < heads.length; i++) {
      if ((heads[i].textContent || '').trim() === 'ربط الجهاز') return heads[i].closest('section') || heads[i].parentNode;
    }
    return null;
  }

  function build() {
    var sec = document.createElement('section');
    sec.id = SEC_ID;
    sec.innerHTML =
      '<h2>ربط الموبايل</h2>' +
      '<p class="hint">الموبايل لازم يكون على نفس الواي فاي بتاع المحل. الأجهزة اللي تحت هي اللي مسموح لها تفتح البرنامج دلوقتي — امسح أي جهاز مش عايزه وهيقطع فورًا.</p>' +
      '<div id="sho-pair-slot"></div>';
    return sec;
  }

  function render(sec) {
    var slot = sec.querySelector('#sho-pair-slot');
    if (!slot) return;
    if (!open) {
      slot.innerHTML = '<button class="primary sm" id="sho-pair-open">افتح شاشة الربط</button>';
      var b = slot.querySelector('#sho-pair-open');
      if (b) b.addEventListener('click', function () { open = true; render(sec); });
      return;
    }
    if (slot.querySelector('iframe')) return;
    var f = document.createElement('iframe');
    f.src = '/__gate/pair?embed=1';
    f.setAttribute('scrolling', 'no');
    f.style.cssText = 'width:100%;max-width:820px;height:' + height + 'px;border:0;display:block;background:transparent;border-radius:14px';
    slot.appendChild(f);
  }

  // --- reachability (Dec 11): the employees tab strip overflows and hides its last
  // tabs, and the pairing tab is #16 of 19, so nobody finds it. Give the mouse wheel
  // the horizontal job and put a visible door to the pairing screen under the strip.
  function bindTab() { return document.querySelector('[data-ttab="employees:bind"]'); }

  function styleOnce() {
    if (document.getElementById('sho-pair-style')) return;
    var st = document.createElement('style');
    st.id = 'sho-pair-style';
    st.textContent = 'nav.sstrip.sho-wrap{flex-wrap:wrap;overflow-x:visible;justify-content:flex-start;row-gap:4px}' +
      'nav.sstrip.sho-wrap>button{flex:0 0 auto}';
    document.head.appendChild(st);
  }

  // 19 tabs do not fit one row; let this strip wrap so every tab is on screen
  function wrapStrip() {
    var s = document.querySelector('nav.sstrip');
    if (!s || !bindTab() || s.classList.contains('sho-wrap')) return;
    styleOnce();
    s.classList.add('sho-wrap');
  }

  function hookWheel() {
    var s = document.querySelector('nav.sstrip');
    if (!s || s.getAttribute('data-sho-wheel')) return;
    s.setAttribute('data-sho-wheel', '1');
    s.addEventListener('wheel', function (ev) {
      if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
      s.scrollLeft -= (ev.deltaY > 0 ? 1 : -1) * Math.abs(ev.deltaY);
      ev.preventDefault();
    }, { passive: false });
  }

  function openBind() {
    var t = bindTab();
    if (!t) return;
    try { t.scrollIntoView({ inline: 'center', block: 'nearest' }); } catch (e) { }
    t.click();
    setTimeout(function () { try { window.scrollTo(0, 0); } catch (e) { } }, 60);
  }

  function door() {
    if (document.getElementById('sho-pair-door')) return;
    var s = document.querySelector('nav.sstrip'), t = bindTab();
    if (!s || !t || !s.parentNode) return;
    var bar = document.createElement('div');
    bar.id = 'sho-pair-door';
    bar.style.cssText = 'display:flex;justify-content:flex-start;margin:0 0 8px';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primary sm';
    btn.style.cssText = 'width:auto;flex:0 0 auto;padding:7px 18px;border-radius:12px;font-size:13px';
    btn.textContent = 'ربط الموبايل';
    btn.addEventListener('click', openBind);
    bar.appendChild(btn);
    s.parentNode.insertBefore(bar, s);
  }

  function place() {
    try { wrapStrip(); hookWheel(); door(); } catch (e) { }
    var a = anchor();
    if (!a) return;
    var existing = document.getElementById(SEC_ID);
    if (existing && existing.nextSibling === a) { render(existing); return; }
    if (existing) existing.parentNode.removeChild(existing);
    var sec = build();
    a.parentNode.insertBefore(sec, a);
    render(sec);
  }

  window.addEventListener('message', function (ev) {
    var d = ev && ev.data;
    if (!d || typeof d !== 'object') return;
    var sec = document.getElementById(SEC_ID);
    if (!sec) return;
    if (d.sho === 'pair-height' && d.h > 100) {
      height = Math.min(1100, Math.round(d.h) + 8);
      var f = sec.querySelector('iframe');
      if (f) f.style.height = height + 'px';
    }
    if (d.sho === 'pair-close') { open = false; render(sec); }
  });

  var pending = null;
  var mo = new MutationObserver(function () {
    if (pending) return;
    pending = setTimeout(function () { pending = null; try { place(); } catch (e) { } }, 60);
  });
  function start() {
    try { place(); } catch (e) { }
    try { wrapStrip(); hookWheel(); door(); } catch (e) { }
    mo.observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
