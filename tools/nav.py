#!/usr/bin/env python3
"""Tap through the mushaf app on the emulator, one step at a time, and prove
each step moved the screen. Every step: dump the UI tree, find a node whose
text/content-desc matches, tap its centre, screenshot, and compare md5 with the
previous screenshot. A step that does not change the screen is a FAIL."""
import re, subprocess, sys, hashlib, time, os
import xml.etree.ElementTree as ET

FAIL = []

def sh(cmd, timeout=90):
    r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
    return (r.stdout or "") + (r.stderr or "")

def md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def dump(idx):
    p = f"ui{idx}.xml"
    sh("adb shell uiautomator dump /sdcard/ui.xml")
    sh(f"adb pull /sdcard/ui.xml {p}")
    return p

def nodes(path):
    try:
        root = ET.parse(path).getroot()
    except Exception as e:
        print(f"  ! ui dump unreadable: {e}")
        return []
    out = []
    for n in root.iter("node"):
        txt = ((n.get("text") or "") + " " + (n.get("content-desc") or "")).strip()
        m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.get("bounds") or "")
        if not m:
            continue
        x1, y1, x2, y2 = map(int, m.groups())
        out.append({"text": txt, "x": (x1 + x2) // 2, "y": (y1 + y2) // 2,
                    "cls": n.get("class") or "", "clickable": n.get("clickable")})
    return out

def shot(name):
    p = f"{name}.png"
    sh(f"adb exec-out screencap -p > {p}")
    if not os.path.exists(p):
        print(f"  ! screenshot {name} missing"); return None, 0
    return md5(p), os.path.getsize(p)

def focus():
    out = sh('adb shell dumpsys window | grep -E "mCurrentFocus"')
    return out.strip().splitlines()[0] if out.strip() else "(none)"

def step(idx, name, labels, shotname, allow_same=False):
    print(f"\n=== STEP {idx}: {name}  (looking for: {', '.join(labels)})")
    print(f"  focus before: {focus()}")
    before = f"_{name}_before"
    mb, _ = shot(before)
    path = dump(idx)
    ns = nodes(path)
    print(f"  ui nodes: {len(ns)}")
    hit = None
    for lab in labels:
        for n in ns:
            if lab in n["text"]:
                hit = n; break
        if hit: break
    if not hit:
        print("  ! label not found. Visible texts:")
        seen = []
        for n in ns:
            t = n["text"].strip()
            if t and t not in seen:
                seen.append(t)
        for t in seen[:40]:
            print("    -", t)
        FAIL.append(f"step{idx}:{name}:label-not-found")
        return None
    print(f"  tap '{hit['text'][:60]}' at {hit['x']},{hit['y']} ({hit['cls']})")
    sh(f"adb shell input tap {hit['x']} {hit['y']}")
    time.sleep(4)
    ma, size = shot(shotname)
    print(f"  focus after:  {focus()}")
    print(f"  shot {shotname}.png md5={ma} size={size}")
    if ma == mb and not allow_same:
        print("  ! screen did not change after the tap")
        FAIL.append(f"step{idx}:{name}:no-change")
    else:
        print("  OK screen changed" if ma != mb else "  OK (same screen allowed)")
    return ma


def step_fill(idx, name, field_labels, text, shotname):
    print(f"\n=== STEP {idx}: {name}  (type into: {', '.join(field_labels)})")
    print(f"  focus before: {focus()}")
    before = f"_{name}_before"
    mb, _ = shot(before)
    path = dump(idx)
    ns = nodes(path)
    hit = None
    for lab in field_labels:
        for n in ns:
            if lab in n["text"]:
                hit = n; break
        if hit: break
    if not hit:
        print("  ! field not found"); FAIL.append(f"step{idx}:{name}:field-not-found"); return None
    print(f"  tap field '{hit['text'][:40]}' at {hit['x']},{hit['y']}")
    sh(f"adb shell input tap {hit['x']} {hit['y']}")
    time.sleep(2)
    sh(f'adb shell input text "{text}"')
    time.sleep(2)
    ma, size = shot(shotname)
    print(f"  focus after:  {focus()}")
    print(f"  shot {shotname}.png md5={ma} size={size}")
    if ma == mb:
        print("  ! screen did not change after typing"); FAIL.append(f"step{idx}:{name}:no-change")
    else:
        print("  OK screen changed")
    return ma

def main():
    print("device:", sh("adb shell wm size").strip())
    print("density:", sh("adb shell wm density").strip())
    print("android:", sh("adb shell getprop ro.build.version.release").strip())

    print("\n=== resolve package/activity")
    pkgs = [l.split(":")[-1].strip() for l in sh("adb shell pm list packages").splitlines() if "mushaf" in l.lower()]
    print("packages:", pkgs)
    if not pkgs:
        print("NO PACKAGE INSTALLED"); sys.exit(2)
    pkg = pkgs[0]
    act = sh(f"adb shell cmd package resolve-activity --brief {pkg}").strip().splitlines()[-1].strip()
    print("launch component:", act)
    print("\n=== launch")
    print(sh(f"adb shell am start -W -n {act}"))
    time.sleep(20)
    print("focus:", focus())
    if pkg not in focus():
        print("! app is not in front after launch"); FAIL.append("launch:not-focused")
    m0, s0 = shot("step0_launch")
    print(f"shot step0_launch.png md5={m0} size={s0}")

    step(1, "welcome_next", ["فهمت كل المميزات"],           "step1_welcome")
    step(2, "dua_next",     ["متابعة"],                      "step2_dua")
    step(3, "enter_mushaf", ["ادخل المصحف"],                 "step3_enter")
    step(4, "more_menu",    ["المزيد"],                      "step4_more")
    step(5, "smart",        ["المعلم الذكي"],                "step5_smart")
    step_fill(6, "name", ["اكتب اسمك", "اسمك"], "Test", "step6_name")
    step(7, "name_ok", ["تمام"],                             "step7_smart_home")
    step(8, "tashih",  ["تسميع"],                            "step8_tashih")

    print("\n=== crash buffer")
    print(sh("adb logcat -d -b crash | tail -40") or "(empty)")
    print("\n=== RESULT")
    if FAIL:
        print("FAILED STEPS:", ", ".join(FAIL))
        sys.exit(1)
    print("ALL STEPS PASSED")

main()
