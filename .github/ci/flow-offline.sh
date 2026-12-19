#!/usr/bin/env bash
# Offline functional smoke: activate with a real panel code, add a product, sell it,
# restart the app and prove the sale, the total and the stock survived.
set -u
FAIL=0
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; FAIL=1; }
PKG=com.sho.accounts
PANEL=https://sho-license.nada3tia-1100.workers.dev
PHONE=${PHONE:-01000000777}
SERIAL=${SERIAL:?}
JAR=/tmp/lic.jar

# after several restarts the device keeps sockets from dead WebViews around, so try every one
# until a socket actually answers with a page
socks() { adb shell cat /proc/net/unix 2>/dev/null | grep -o 'webview_devtools_remote_[0-9]*' | tr -d '\r' | sort -u; }
sock() { socks | head -1; }
forward() {
  adb forward --remove tcp:9222 >/dev/null 2>&1 || true
  local s
  for s in $(socks); do
    adb forward --remove tcp:9222 >/dev/null 2>&1 || true
    adb forward tcp:9222 localabstract:"$s" >/dev/null 2>&1 || continue
    local probe
    probe=$(CDP_TIMEOUT=6000 EXPR='document.body ? 1 : 0' node /tmp/cdp/eval.mjs 2>/dev/null || true)
    case "$probe" in ''|NO_PAGE|TIMEOUT) continue;; *) echo "using socket $s"; return 0;; esac
  done
  return 1
}

# the page's own API, called from inside the page: start the call, then poll for its result
apicall() {
  local url="$1" body="$2" js
  if [ -n "$body" ]; then
    js="window.__shoR=null;fetch('$url',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify($body)}).then(r=>r.text()).then(t=>window.__shoR=t).catch(e=>window.__shoR='ERR '+e);'started'"
  else
    js="window.__shoR=null;fetch('$url').then(r=>r.text()).then(t=>window.__shoR=t).catch(e=>window.__shoR='ERR '+e);'started'"
  fi
  EXPR="$js" node /tmp/cdp/eval.mjs >/dev/null 2>&1 || true
  local i out
  for i in $(seq 1 20); do
    sleep 2
    out=$(CDP_TIMEOUT=10000 EXPR='window.__shoR' node /tmp/cdp/eval.mjs 2>/dev/null | tr -d '"')
    case "$out" in ''|null|TIMEOUT|NO_PAGE) continue;; *) printf '%s' "$out"; return 0;; esac
  done
  printf 'TIMEOUT'
}

page_text() { EXPR='document.body.innerText' node /tmp/cdp/eval.mjs 2>/dev/null || true; }
ev() { EXPR="$1" node /tmp/cdp/eval.mjs 2>/dev/null || true; }

echo "== 0. the emulator must be really up before anything is judged"
adb wait-for-device
BOOT=""
for i in $(seq 1 90); do
  BOOT=$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')
  [ "$BOOT" = "1" ] && break
  sleep 5
done
echo "sys.boot_completed=[$BOOT] after $((i*5))s"
if [ "$BOOT" != "1" ]; then echo "FAIL: the emulator never finished booting"; exit 1; fi
echo "--- webview package ---"
adb shell pm path com.google.android.webview || echo "pm path failed"
adb shell dumpsys webviewupdate 2>/dev/null | head -12 || true
# the emulator keeps working for a while after boot_completed; let it settle before the app starts
sleep 60

echo "== 1. install and launch the offline app"
adb uninstall $PKG >/dev/null 2>&1 || true
adb install -r offline.apk || { echo "FAIL: install"; exit 1; }
adb shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
# the app builds its local server on first start; reading the page before that blocks the
# main thread and the CDP call times out, so give it a quiet minute first
sleep 60

echo "== 2a. preflight: can we talk to the WebView at all?"
node -v || true
FIRST=$(sock)
echo "first socket: [$FIRST]"
adb forward --remove tcp:9222 >/dev/null 2>&1 || true
adb forward tcp:9222 localabstract:"$FIRST" && echo "forward ok" || echo "forward failed"
echo "--- /json ---"; curl -s --max-time 10 http://127.0.0.1:9222/json | head -c 500; echo
echo "--- eval (stderr shown) ---"
EXPR='document.title' node /tmp/cdp/eval.mjs; echo "eval exit=$?"

echo "== 2. read the device code from the app's own screen"
# plan B (parent, Dec 12): the WebView also exposes its text to the accessibility tree,
# so try uiautomator first - it needs no devtools socket at all
DEV=""
for i in 1 2 3; do
  adb shell uiautomator dump /sdcard/ui-code.xml >/dev/null 2>&1 || true
  adb pull /sdcard/ui-code.xml /tmp/ui-code.xml >/dev/null 2>&1 || true
  DEV=$(grep -o 'SHO-[A-Z0-9]\{4\}-[A-Z0-9]\{4\}-[A-Z0-9]\{4\}' /tmp/ui-code.xml 2>/dev/null | head -1)
  echo "uiautomator attempt $i: device code=[$DEV] text nodes=$(grep -o 'text="[^"]*"' /tmp/ui-code.xml 2>/dev/null | wc -l)"
  [ -n "$DEV" ] && break
  sleep 15
done
if [ -z "$DEV" ]; then
for i in $(seq 1 20); do
  S=$(sock)
  echo "attempt $i: devtools socket=[$S]"
  if forward; then
    T=$(page_text)
    echo "attempt $i: page text length=${#T} first=[$(printf '%s' "$T" | head -c 120 | tr '\n' ' ')]"
    DEV=$(printf '%s' "$T" | grep -o 'SHO-[A-Z0-9]\{4\}-[A-Z0-9]\{4\}-[A-Z0-9]\{4\}' | head -1)
    [ -n "$DEV" ] && break
  else
    echo "attempt $i: no devtools socket yet - relaunching the app"
    adb shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
  fi
  sleep 15
done
fi
adb exec-out screencap -p > shot-activation.png || true
adb logcat -d > logcat-activation.txt || true
if [ -n "$DEV" ]; then pass "the app shows its device code $DEV"; else fail "the app never showed a device code"; exit 1; fi

echo "== 3. the licence panel issues a real activation code for that device"
curl -sS -c $JAR -X POST -H 'Content-Type: application/json' \
  -d "{\"user\":\"$LIC_USER\",\"passcode\":\"$LIC_PASS\"}" "$PANEL/api/admin/login" -o /tmp/login.json
if grep -q '"ok":true' /tmp/login.json; then pass "panel login"; else fail "panel login: $(head -c 200 /tmp/login.json)"; exit 1; fi
curl -sS -b $JAR -X POST -H 'Content-Type: application/json' -d '{"device":"SHO-13AF-F91D-2FD1"}' "$PANEL/api/admin/unbind" -o /tmp/unbind.json
echo "unbind stale device: $(head -c 160 /tmp/unbind.json)"
curl -sS -b $JAR -X POST -H 'Content-Type: application/json' \
  -d "{\"serial\":\"$SERIAL\",\"device\":\"$DEV\"}" "$PANEL/api/admin/code" -o /tmp/code.json
CODE=$(python3 -c "import json;d=json.load(open('/tmp/code.json'));print(d.get('code') or d.get('activation') or d.get('value') or '')" 2>/dev/null)
if [ -n "$CODE" ]; then pass "panel returned an activation code"; else fail "panel returned no code: $(head -c 200 /tmp/code.json)"; exit 1; fi

echo "== 4. activate the app with that code"
R=$(apicall /api/activate "{phone:'$PHONE',code:'$CODE'}")
echo "activate response: ${R:0:220}"
case "$R" in *'"ok":true'*) pass "the app accepted the real code";; *) fail "activation failed: ${R:0:200}";; esac
ev "location.reload(); 'reloaded'" >/dev/null
OK=""
for i in $(seq 1 24); do
  sleep 5
  if forward; then T=$(page_text); case "$T" in *'كود الجهاز'*) ;; *) OK=1; break;; esac; fi
done
if [ -n "$OK" ]; then pass "the app left the activation screen and opened the shop"; else fail "the app stayed on the activation screen after activation"; fi
adb exec-out screencap -p > shot-after-activation.png || true

echo "== 5. add a product"
P=$(apicall /api/products "{name:'منتج فحص أندرويد',qty:5,cost:10,price:15}")
echo "product response: ${P:0:220}"
case "$P" in *'"ok":true'*) pass "the product was created";; *) fail "product creation failed: ${P:0:200}";; esac
PID=$(python3 -c "import json,sys;d=json.loads('''$P''');print(d.get('id') or (d.get('product') or {}).get('id') or '')" 2>/dev/null || true)
if [ -z "$PID" ]; then
  PID=$(apicall "/api/bootstrap" "" | python3 -c "import json,sys;d=json.load(sys.stdin);print(next((str(p.get('id')) for p in (d.get('products') or []) if p.get('name')=='منتج فحص أندرويد'),''))" 2>/dev/null || true)
fi
echo "product id: $PID"
[ -n "$PID" ] && pass "the product is in the shop with id $PID" || fail "could not read the new product back"

echo "== 6. sell two of it"
S=$(apicall /api/sales "{productId:$PID,qty:2,method:'cash'}")
echo "sale response: ${S:0:220}"
case "$S" in *'"ok":true'*) pass "the sale was recorded";; *) fail "sale failed: ${S:0:200}";; esac

echo "== 7. restart the app and read the shop back"
adb shell am force-stop $PKG
sleep 3
adb shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
B=""
for i in $(seq 1 24); do
  sleep 5
  if forward; then B=$(apicall "/api/bootstrap" "" | python3 -c "import json,sys;d=json.load(sys.stdin);print(json.dumps({'sales':len(d.get('sales') or []),'total':sum(float(x.get('total') or 0) for x in (d.get('sales') or [])),'qty':next((p.get('qty') for p in (d.get('products') or []) if p.get('name')=='منتج فحص أندرويد'),None)}))" 2>/dev/null || echo '{}'); [ -n "$B" ] && break; fi
done
echo "after restart: $B"
python3 - "$B" <<'PY'
import json,sys
raw=sys.argv[1].replace('\\"','"')
try: d=json.loads(raw)
except Exception as e: print('FAIL: could not read the shop back after restart:', raw[:200]); raise SystemExit(1)
sales=int(d.get('sales') or 0); total=float(d.get('total') or 0); qty=float(d.get('qty'))
ok = sales==1 and abs(total-30.0)<0.01 and abs(qty-3.0)<0.001
print(('PASS' if ok else 'FAIL') + f": after restart sales={sales} total={total} stock={qty} (expected sales=1 total=30 stock=3)")
raise SystemExit(0 if ok else 1)
PY
[ $? -eq 0 ] || FAIL=1
adb exec-out screencap -p > shot-after-restart.png || true

echo "== 1b. three cold opens: the process must never die"
for c in 1 2 3; do
  adb shell am force-stop $PKG
  sleep 3
  adb shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
  sleep 35
  if adb shell pidof $PKG >/dev/null 2>&1; then
    echo "cold open $c: process alive"
  else
    echo "cold open $c: process gone - checking for a renderer crash"
    adb logcat -d | grep -iE 'Renderer process .* crash detected|triggering application crash' | tail -3
    fail "the app died on cold open $c"
  fi
done
adb shell am force-stop $PKG
sleep 3
adb shell monkey -p $PKG -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
sleep 60


if [ "$FAIL" -eq 0 ]; then echo "PASS: the offline functional flow worked end to end"; else echo "FAIL: one or more offline steps failed (see above)"; fi
exit $FAIL
