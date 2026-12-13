#!/bin/sh
set -x
mkdir -p /tmp/cdp && cp .github/ci/eval.mjs /tmp/cdp/eval.mjs 2>/dev/null || true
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
for f in $(echo "$APKS" | tr ',' ' '); do
  echo "=== $f"
  adb install -r "ci/measure/$f" || echo "INSTALL FAILED $f"
  adb logcat -c || true
  adb shell am start -n com.sho.accounts/com.sho.app.MainActivity || true
  i=0
  while [ "$i" -lt 120 ]; do
    sleep 5
    i=$((i + 5))
    adb logcat -d | grep -q 'rows-done' && break
  done
  adb logcat -d | grep -E 'SHO-T' | sed 's/^.*SHO-T/SHO-T/' > "proof-$f.txt" || true
  adb exec-out screencap -p > "shot-$f.png" || true
  echo "=== customers probe on $f"
  if forward; then
    echo "page title: $(ev 'document.title')"
    echo "customers click: $(ev "(() => { const b=[...document.querySelectorAll('button,a,[data-nav],[onclick]')].find(e=>/العملاء|الزبائن/.test((e.textContent||'').trim())); if(!b) return 'NO_NAV'; b.click(); return 'clicked:'+(b.textContent||'').trim().slice(0,24); })()")"
    j=0
    while [ "$j" -lt 60 ]; do
      sleep 2
      j=$((j+2))
      n=$(ev "(() => (document.body.innerText||'').length)()")
      echo "  t=${j}s textLen=$n"
      case "$n" in ''|TIMEOUT|NO_PAGE) ;; *) [ "$n" -gt 600 ] && break ;; esac
    done
    echo "customers render seconds: $j"
    echo "customers rows: $(ev "(() => document.querySelectorAll('tr,[data-cust],.cust,.party').length)()")"
    echo "customers text:"; ev "(() => (document.body.innerText||'').slice(0,1500))()"
    adb exec-out screencap -p > "shot-customers-$f.png" || true
    echo "sale screen: $(ev "(() => { const b=[...document.querySelectorAll('button,a,[data-nav],[onclick]')].find(e=>/فاتورة جديدة|بيع جديد/.test((e.textContent||'').trim())); if(!b) return 'NO_NEWSALE'; b.click(); return 'opened'; })()")"
    sleep 6
    echo "picker: $(ev "(() => { const b=[...document.querySelectorAll('button,a,[onclick],input')].find(e=>/العميل|اختار عميل|بحث عن عميل/.test((e.textContent||'')+(e.placeholder||''))); if(!b) return 'NO_PICKER'; b.click(); return 'opened'; })()")"
    sleep 6
    echo "picker rows: $(ev "(() => document.querySelectorAll('tr,[data-cust],.cust,.party,li').length)()")"
    echo "picker text:"; ev "(() => (document.body.innerText||'').slice(0,1500))()"
    adb exec-out screencap -p > "shot-picker-$f.png" || true
  else
    echo "FAIL no webview socket for $f"
  fi
  adb uninstall com.sho.accounts >/dev/null 2>&1 || true
done
