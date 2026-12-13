#!/bin/sh
# Customers screen + credit-sale customer picker inside the app's own Android WebView.
set -x
PKG=com.sho.accounts
APK=${APK:?}
adb install -r "ci/measure/$APK" || { echo "FAIL install"; exit 1; }
adb shell am start -n $PKG/com.sho.app.MainActivity || true
sleep 75
socks() { adb shell cat /proc/net/unix 2>/dev/null | grep -o 'webview_devtools_remote_[0-9]*' | tr -d '\r' | sort -u; }
forward() {
  for s in $(socks); do
    adb forward --remove tcp:9222 >/dev/null 2>&1 || true
    adb forward tcp:9222 localabstract:"$s" >/dev/null 2>&1 || continue
    p=$(CDP_TIMEOUT=6000 EXPR='document.body?1:0' node /tmp/cdp/eval.mjs 2>/dev/null || true)
    case "$p" in 1) echo "socket $s ok"; return 0;; esac
  done
  return 1
}
ev() { EXPR="$1" CDP_TIMEOUT=${2:-20000} node /tmp/cdp/eval.mjs 2>/dev/null || true; }
forward || { echo "FAIL no webview socket"; exit 1; }
echo "== page title: $(ev 'document.title')"
echo "== customers screen"
ev "(() => { const t=performance.now(); const b=[...document.querySelectorAll('button,a,[data-nav],[onclick]')].find(e=>/العملاء|الزبائن/.test((e.textContent||'').trim())); if(!b) return 'NO_NAV'; b.click(); window.__t0=t; return 'clicked:'+(b.textContent||'').trim().slice(0,20); })()"
i=0
while [ "$i" -lt 60 ]; do
  sleep 2
  i=$((i+2))
  n=$(ev "(() => { const s=document.body.innerText||''; return s.length; })()")
  echo "  t=${i}s textLen=$n"
  case "$n" in ''|TIMEOUT|NO_PAGE) ;; *) [ "$n" -gt 400 ] && break ;; esac
done
echo "== customers render seconds: $i"
echo "== customer rows: $(ev "(() => document.querySelectorAll('tr,[data-cust],.cust,.party').length)()")"
echo "== sample of the screen:"
ev "(() => (document.body.innerText||'').slice(0,1200))()"
adb exec-out screencap -p > shot-customers.png || true
echo "== credit-sale customer picker"
ev "(() => { const b=[...document.querySelectorAll('button,a,[data-nav],[onclick]')].find(e=>/فاتورة جديدة|بيع/.test((e.textContent||'').trim())); if(!b) return 'NO_NEWSALE'; b.click(); return 'opened sale'; })()"
sleep 6
ev "(() => { const b=[...document.querySelectorAll('button,a,[onclick],input')].find(e=>/العميل|اختار عميل|بحث/.test((e.textContent||'')+(e.placeholder||''))); if(!b) return 'NO_PICKER'; b.click(); return 'picker opened'; })()"
sleep 6
echo "== picker rows: $(ev "(() => document.querySelectorAll('tr,[data-cust],.cust,.party,li').length)()")"
echo "== picker sample:"
ev "(() => (document.body.innerText||'').slice(0,1200))()"
adb exec-out screencap -p > shot-picker.png || true
adb logcat -d | grep -E 'SHO-T|rows-done' | sed 's/^.*SHO-T/SHO-T/' > proof-log.txt || true
