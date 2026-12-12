// Sho — end-of-day mandatory backup reminder.
// Injected into the app's pages by the local host (never touches app files).
// Shows a full-screen prompt after the day's end hour until today's backup
// exists. Snoozable for 30 minutes so a real problem never blocks selling,
// but it always comes back — «النسخة الاحتياطية دي إجباري مش اختياري».
(function () {
  if (window.__shoEod) return;
  window.__shoEod = true;

  const css = `
    #sho-eod-overlay { position: fixed; inset: 0; background: rgba(5,12,10,.88); z-index: 999999;
      display: flex; align-items: center; justify-content: center; font-family: Tahoma, Arial, sans-serif; direction: rtl; }
    #sho-eod-card { background: #122a22; border: 2px solid #b45309; border-radius: 16px; padding: 28px;
      width: 92%; max-width: 520px; color: #e8f5ee; text-align: center; box-shadow: 0 20px 60px rgba(0,0,0,.6); }
    #sho-eod-card h2 { color: #fbbf24; font-size: 20px; margin: 0 0 12px; }
    #sho-eod-card p { color: #cfe5da; font-size: 15px; line-height: 1.9; margin: 0 0 16px; }
    #sho-eod-card .row { display: flex; gap: 10px; justify-content: center; align-items: center; flex-wrap: wrap; }
    #sho-eod-card button { background: #059669; color: #fff; border: 0; border-radius: 8px; padding: 12px 22px;
      font-size: 16px; font-family: inherit; cursor: pointer; }
    #sho-eod-card button:hover { background: #10b981; }
    #sho-eod-card input { background: #0d1f1a; color: #e8f5ee; border: 1px solid #1e4d3a; border-radius: 8px;
      padding: 10px; font-family: Consolas, monospace; font-size: 15px; direction: ltr; text-align: center; width: 140px; }
    #sho-eod-card button#sho-eod-snooze { background: none; border: 0; color: #9fc7b4; font-size: 13px; cursor: pointer;
      text-decoration: underline; margin-top: 14px; padding: 4px; }
    #sho-eod-msg { margin-top: 12px; font-size: 14px; line-height: 1.8; }
    #sho-eod-msg.ok { color: #6ee7b7; } #sho-eod-msg.err { color: #fca5a5; }
  `;

  let overlay = null;

  function close() { if (overlay) { overlay.remove(); overlay = null; } }

  function show(st) {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.id = 'sho-eod-overlay';
    overlay.innerHTML = `
      <style>${css}</style>
      <div id="sho-eod-card">
        <h2>النسخة الاحتياطية اليومية — إجبارية مش اختيارية</h2>
        <p>لازم تتاخد نسخة من داتا المحل آخر كل يوم. لو الجهاز اتفرمت أو الويندوز وقع، النسخة دي هي اللي هترجّع شغلك كله.</p>
        ${st.needsDrive
          ? `<p style="color:#fbbf24">مفيش مكان آمن للنسخة (مفيش بارتيشن تاني غير بتاع الويندوز). وصّل فلاشة USB واكتب حرفها هنا:</p>
             <div class="row"><input id="sho-eod-usb" placeholder="E:\\" spellcheck="false"><button id="sho-eod-save">احفظ واعمل النسخة</button></div>`
          : `<div class="row"><button id="sho-eod-go">اعمل النسخة دلوقتي</button></div>`}
        <div id="sho-eod-msg"></div>
        <button id="sho-eod-snooze">مش قادر دلوقتي؟ ذكّرني بعد نص ساعة</button>
      </div>`;
    document.body.appendChild(overlay);

    const msg = (t, cls) => { const m = document.getElementById('sho-eod-msg'); m.textContent = t; m.className = cls || ''; };

    document.getElementById('sho-eod-snooze').onclick = async () => {
      try { await fetch('/__gate/api/eod-snooze', { method: 'POST' }); } catch { }
      close();
    };

    const doBackup = async () => {
      msg('بيتحضّر النسخة...');
      try {
        const r = await (await fetch('/__gate/api/backup', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dir: '' }),
        })).json();
        if (r.ok) {
          msg('تمام ✓ النسخة اتعملت ومكانها: ' + r.path, 'ok');
          setTimeout(close, 4000);
        } else if (r.error === 'no_drive') {
          msg('مفيش مكان آمن للنسخة — وصّل فلاشة واكتب حرفها فوق.', 'err');
        } else {
          msg('النسخة متعملتش — جرب تاني. لو المشكلة مستمرة كلم مندوب التفعيل.', 'err');
        }
      } catch { msg('النسخة متعملتش — جرب تاني.', 'err'); }
    };

    const go = document.getElementById('sho-eod-go');
    if (go) go.onclick = doBackup;

    const save = document.getElementById('sho-eod-save');
    if (save) save.onclick = async () => {
      const dir = document.getElementById('sho-eod-usb').value.trim();
      if (!dir) { msg('اكتب حرف الفلاشة الأول، زي E:\\', 'err'); return; }
      msg('بيتأكد من الفلاشة...');
      try {
        const r = await (await fetch('/__gate/api/backup-location', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dir }),
        })).json();
        if (!r.ok) {
          msg(r.error === 'same_drive' ? 'المكان ده على نفس بارتيشن الويندوز — هتروح مع الفورمات. اكتب حرف الفلاشة.'
            : 'المكان ده مش قابل للكتابة — اتأكد إن الفلاشة متوصلة وحرفها صح.', 'err');
          return;
        }
        await doBackup();
      } catch { msg('حصلت مشكلة — جرب تاني.', 'err'); }
    };
  }

  async function tick() {
    try {
      const st = await (await fetch('/__gate/api/eod-status')).json();
      if (st.due && !st.snoozed) show(st);
    } catch { }
  }
  tick();
  setInterval(tick, 5 * 60 * 1000);
})();
