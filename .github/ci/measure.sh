#!/bin/sh
set -x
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
  adb uninstall com.sho.accounts >/dev/null 2>&1 || true
done
