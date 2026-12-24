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


def find_scroll(idx, labels, tries=4):
    """يدوّر على نص في الشاشة، ولو مش موجود يسكرول لتحت ويجرّب تاني."""
    for t in range(tries):
        path = dump(f"{idx}_{t}")
        ns = nodes(path)
        for lab in labels:
            for n in ns:
                if lab in n["text"]:
                    return n
        sh("adb shell input swipe 160 520 160 160 250")
        time.sleep(1.5)
    return None

def ensure_app():
    """يضمن إن التطبيق في المقدمة — لو خرج بنديله am start تاني."""
    f = focus()
    if "com.mushaf.reader" in f:
        return
    comp = sh("adb shell cmd package resolve-activity --brief com.mushaf.reader").strip().splitlines()[-1].strip()
    print(f"  relaunch: {comp}")
    sh(f"adb shell am start -n {comp}")
    time.sleep(8)
    print(f"  focus now: {focus()}")


def open_from_more(idx, label, shotname):
    print(f"\n=== STEP {idx}: more -> {label}")
    ensure_app()
    print(f"  focus before: {focus()}")
    before = f"_{idx}_before"
    mb, _ = shot(before)
    # ارجع لصفحة المصحف الأول (مع تأكيد الخروج لو ظهر ديالوج)، وبعدين افتح «المزيد»
    for _ in range(3):
        ex = find_scroll(idx, ["أيوة اخرج", "اخرج"], tries=1)
        if ex:
            no = find_scroll(idx, ["لأ", "لا"], tries=1)
            if no:
                print(f"  exit dialog -> cancel '{no['text'][:20]}'")
                sh(f"adb shell input tap {no['x']} {no['y']}"); time.sleep(2)
            else:
                print("  exit dialog -> BACK")
                sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(1.5)
            continue
        bar = find_scroll(idx, ["المزيد"], tries=1)
        if bar:
            break
        sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(1.5)
    bar = find_scroll(idx, ["المزيد"], tries=1)
    if bar:
        sh(f"adb shell input tap {bar['x']} {bar['y']}"); time.sleep(2)
    hit = find_scroll(idx, [label])
    if not hit:
        print(f"  ! '{label}' not found even after scrolling")
        FAIL.append(f"step{idx}:{label}:not-found")
        return None
    print(f"  tap '{hit['text'][:50]}' at {hit['x']},{hit['y']}")
    sh(f"adb shell input tap {hit['x']} {hit['y']}")
    time.sleep(3)
    ma, size = shot(shotname)
    print(f"  focus after:  {focus()}")
    print(f"  shot {shotname}.png md5={ma} size={size}")
    if ma == mb:
        print("  ! screen did not change"); FAIL.append(f"step{idx}:{label}:no-change")
    else:
        print("  OK screen changed")
    # اقفل الشاشة بزر ✕ لو موجود، وإلا BACK
    close = find_scroll(idx, ["✕"], tries=1)
    if close:
        print("  close with ✕")
        sh(f"adb shell input tap {close['x']} {close['y']}")
    else:
        sh("adb shell input keyevent KEYCODE_BACK")
    time.sleep(2)
    return ma

def asr_mode(pkg, act):
    """يفتح شاشة التسميع وبيشغّل فحص المحرك على ملف WAV — من غير مايك."""
    print("\n=== ASR MODE: open tashih")
    print(sh(f"adb shell am start -W -n {act} -e debugshot tasmi3"))
    time.sleep(18)
    print("focus:", focus())
    shot("step_asr_tashih")
    # اقفل ديالوج «التسميع تجريبي» لو ظاهر
    ok = find_scroll(90, ["تمام"], tries=2)
    if ok:
        print("  dismiss intro dialog")
        sh(f"adb shell input tap {ok['x']} {ok['y']}"); time.sleep(2)
    shot("step_asr_tashih_clean")
    print("\n=== ASR MODE: run the WAV self-test")
    # لازم إعادة تشغيل التطبيق: الـintent الجديد على activity شغّالة مابيقراش الـextra
    sh("adb shell am force-stop com.mushaf.reader"); time.sleep(2)
    print(sh(f"adb shell am start -W -n {act} -e debugshot asrtest"))
    time.sleep(160)
    print("focus:", focus())
    shot("step_asr_test")
    print("\n=== asr log")
    print(sh("adb logcat -d -v time -s mushaf:* | grep -E 'asrtest|tasmi3' | tail -40"))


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
    mode = sys.argv[1] if len(sys.argv) > 1 else "full"
    print("nav mode:", mode)
    if mode == "asr":
        asr_mode(pkg, act)
        print("\n=== crash buffer"); print(sh("adb logcat -d -b crash | tail -20") or "(empty)")
        print("\n=== RESULT"); print("ASR RUN DONE" if not FAIL else "FAILED: " + ", ".join(FAIL))
        sys.exit(0 if not FAIL else 1)
    if mode == "tasmi3":
        print("\n=== launch")
        print(sh(f"adb shell am start -W -n {act}"))
        time.sleep(18)
        for lab in ["متابعة", "فهمت كل المميزات", "ادخل المصحف"]:
            h = find_scroll(0, [lab], tries=2)
            if h:
                print(f"  welcome tap '{lab}'")
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(3)
        ensure_app()
        for i in range(6):
            if find_scroll(0, ["المزيد"], tries=1): break
            sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(1.5)
        bar = find_scroll(0, ["المزيد"], tries=2)
        if bar:
            sh(f"adb shell input tap {bar['x']} {bar['y']}"); time.sleep(3)
        sm = find_scroll(0, ["المعلم الذكي"], tries=4)
        if not sm:
            print("  ! 'المعلم الذكي' not found"); FAIL.append("tasmi3:smart:not-found")
        else:
            print(f"  tap المعلم الذكي at {sm['x']},{sm['y']}")
            sh(f"adb shell input tap {sm['x']} {sm['y']}"); time.sleep(5)
            # شاشة الاسم
            nm = find_scroll(0, ["اكتب اسمك", "اسمك"], tries=2)
            if nm:
                print("  type name")
                sh(f"adb shell input tap {nm['x']} {nm['y']}"); time.sleep(1)
                sh('adb shell input text "Test"'); time.sleep(1)
                ok = find_scroll(0, ["تمام"], tries=2)
                if ok:
                    sh(f"adb shell input tap {ok['x']} {ok['y']}"); time.sleep(4)
            # شيت تعريفي — ضغطة واحدة بس (التانية كانت بتقفل البوابة من زرار «ابدأ» بتاعها)
            st = find_scroll(0, ["ابدأ"], tries=2)
            if st:
                print("  tap ابدأ (onboard)")
                sh(f"adb shell input tap {st['x']} {st['y']}"); time.sleep(5)
            print("  gateway dumps:")
            for n in nodes(dump(0)):
                t = n["text"].strip()
                if t: print("   -", t[:50])
            mt, st2 = shot("step_gateway")
            print(f"  shot step_gateway.png md5={mt} size={st2}")
            print("  gateway texts:")
            for n in nodes(dump(0)):
                t = n["text"].strip()
                if t: print("   -", t[:50])
            ts = find_scroll(0, ["التسميع"], tries=4)
            if not ts:
                print("  ! 'التسميع' NOT inside المعلم الذكي"); FAIL.append("tasmi3:not-inside-smart")
            else:
                print(f"  tap التسميع at {ts['x']},{ts['y']}")
                sh(f"adb shell input tap {ts['x']} {ts['y']}"); time.sleep(6)
                m3, s3 = shot("step_tasmi3")
                print(f"  shot step_tasmi3.png md5={m3} size={s3}")
                ok3 = find_scroll(0, ["تمام"], tries=2)
                if ok3:
                    print("  dismiss 'التسميع تجريبي' dialog")
                    sh(f"adb shell input tap {ok3['x']} {ok3['y']}"); time.sleep(3)
                    mc, sc = shot("step_tasmi3_clean")
                    print(f"  shot step_tasmi3_clean.png md5={mc} size={sc}")
                    # دايرة المايك: بنلاقيها بالـcontent-desc
                    micn = None
                    for n in nodes(dump(0)):
                        if (n.get("text") or "").strip() == "مايك التسميع":
                            micn = n; break
                    if micn:
                        print(f"  tap mic circle at {micn['x']},{micn['y']}")
                        sh(f"adb shell input tap {micn['x']} {micn['y']}"); time.sleep(4)
                        mm, sm = shot("step_tasmi3_rec")
                        print(f"  shot step_tasmi3_rec.png md5={mm} size={sm}")
                    else:
                        print("  ! mic circle (content-desc) not found"); FAIL.append("tasmi3:no-mic-circle")
                    print("  tasmi3 log:")
                    print(sh("adb logcat -d -v time -s mushaf:* | grep -E 'tasmi3|asr' | tail -25"))
                    pk = find_scroll(0, ["اكشف الصفحة"], tries=3)
                    if pk:
                        print(f"  tap اكشف الصفحة at {pk['x']},{pk['y']}")
                        sh(f"adb shell input tap {pk['x']} {pk['y']}"); time.sleep(3)
                        mp, sp = shot("step_peek")
                        print(f"  shot step_peek.png md5={mp} size={sp}")
                        xs = [n for n in nodes(dump(0)) if (n.get("text") or "").strip() == "✕"]
                        print(f"  close buttons: {[(x['x'], x['y']) for x in xs]}")
                        if xs:
                            x = xs[-1]
                            print(f"  tap ✕ at {x['x']},{x['y']}")
                            sh(f"adb shell input tap {x['x']} {x['y']}"); time.sleep(2)
                            mx, sx = shot("step_peek_closed")
                            print(f"  shot step_peek_closed.png md5={mx} size={sx}")
                            left = [n for n in nodes(dump(0)) if (n.get("text") or "").strip() == "✕"]
                            print(f"  ✕ after close: {len(left)}")
                    else:
                        print("  ! 'اكشف الصفحة' not found"); FAIL.append("tasmi3:no-peek")
                print("  tasmi3 texts:")
                for n in nodes(dump(0)):
                    t = n["text"].strip()
                    if t: print("   -", t[:50])
        print("\n=== crash buffer")
        print(sh("adb logcat -d -b crash | tail -10") or "(empty)")
        print("\n=== RESULT")
        print("TASMI3 RUN DONE" if not FAIL else "FAILED: " + ", ".join(FAIL))
        sys.exit(0 if not FAIL else 1)
    if mode == "tafsir":
        print("\n=== tafsir cards")
        sh("adb shell am force-stop " + pkg); time.sleep(2)
        with open("/tmp/first.xml", "w") as fh:
            fh.write('<?xml version="1.0" encoding="utf-8" standalone="yes" ?>\n<map>\n    <boolean name="first_run_done" value="true" />\n</map>\n')
        sh("adb push /tmp/first.xml /data/local/tmp/first.xml")
        sh("adb shell run-as " + pkg + " mkdir -p /data/data/" + pkg + "/shared_prefs")
        sh("adb shell run-as " + pkg + " cp /data/local/tmp/first.xml /data/data/" + pkg + "/shared_prefs/mushaf_first.xml")
        print(sh(f"adb shell am start -W -n {act} -e debugshot tafsir --ei surah 1 --ei ayah 2"))
        time.sleep(22)
        for lab in ["متابعة", "فهمت كل المميزات", "ادخل المصحف"]:
            h = find_scroll(0, [lab], tries=2)
            if h:
                print(f"  welcome tap '{lab}'")
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(3)
        if not find_scroll(0, ["تفسير الآية"], tries=1):
            bar = find_scroll(0, ["التفسير"], tries=2)
            if bar:
                print(f"  bar tap التفسير at {bar['x']},{bar['y']}")
                sh(f"adb shell input tap {bar['x']} {bar['y']}"); time.sleep(6)
        if not find_scroll(0, ["تفسير الآية"], tries=1):
            print("  still no tafsir card, relaunch debugshot after force-stop")
            sh("adb shell am force-stop " + pkg); time.sleep(2)
            print(sh(f"adb shell am start -W -n {act} -e debugshot tafsir --ei surah 1 --ei ayah 2"))
            time.sleep(20)
        print(sh("adb logcat -d -s mushaf | grep 'cards duo' | tail -5") or "  (no cards duo log)")
        mt, stt = shot("step_tafsir_cards")
        print(f"  shot step_tafsir_cards.png md5={mt} size={stt}")
        print("  texts:")
        for n in nodes(dump(0)):
            t = n["text"].strip()
            if t: print("   -", t[:60])
        print(sh("adb logcat -d -v time -s mushaf:* | grep -E 'cards mufradat|cards open' | tail -5"))
        # صورة تانية: آية مفيهاش مفردات (كارت تفسير واحد بعرض كامل)
        sh("adb shell am force-stop " + pkg); time.sleep(2)
        print(sh(f"adb shell am start -W -n {act} -e debugshot tafsir --ei surah 1 --ei ayah 1"))
        time.sleep(20)
        print(sh("adb logcat -d -s mushaf | grep 'cards duo' | tail -3") or "  (no cards duo log)")
        mt2, st2 = shot("step_tafsir_solo")
        print(f"  shot step_tafsir_solo.png md5={mt2} size={st2}")
        print("\n=== RESULT")
        print("TAFSIR RUN DONE" if not FAIL else "FAILED: " + ", ".join(FAIL))
        sys.exit(0 if not FAIL else 1)
    if mode == "night":
        print("\n=== launch in night theme")
        sh("adb shell am force-stop " + pkg); time.sleep(2)
        with open("/tmp/first.xml", "w") as fh:
            fh.write('<?xml version="1.0" encoding="utf-8" standalone="yes" ?>\n<map>\n    <boolean name="first_run_done" value="true" />\n</map>\n')
        sh("adb push /tmp/first.xml /data/local/tmp/first.xml")
        sh("adb shell run-as " + pkg + " mkdir -p /data/data/" + pkg + "/shared_prefs")
        sh("adb shell run-as " + pkg + " cp /data/local/tmp/first.xml /data/data/" + pkg + "/shared_prefs/mushaf_first.xml")
        print(sh("adb shell run-as " + pkg + " cat /data/data/" + pkg + "/shared_prefs/mushaf_first.xml"))
        print(sh(f"adb shell am start -W -n {act} -e theme night -e debugshot page --ei page 50"))
        time.sleep(20)
        for lab in ["متابعة", "فهمت كل المميزات", "ادخل المصحف"]:
            h = find_scroll(0, [lab], tries=2)
            if h:
                print(f"  welcome tap '{lab}'")
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(3)
        # اقلب كام صفحة عشان نوصل لصفحة نص مش الغلاف
        # بعد شاشات الترحيب نعيد طلب الصفحة (الترحيب بيرجّع الغلاف)
        sh(f"adb shell am start -n {act} -e debugshot page --ei page 50"); time.sleep(7)
        # مفيش سوّايبات: الصفحة بتتحط من الأمر وبعدها بنصوّر على طول
        time.sleep(2)
        time.sleep(3)
        time.sleep(2)
        mn, sn = shot("step_night_page")
        print(f"  shot step_night_page.png md5={mn} size={sn}")
        print(sh("adb logcat -d -v time -s mushaf:* | grep -E 'page invert|theme=' | tail -8"))
        print("\n=== RESULT")
        print("NIGHT RUN DONE" if not FAIL else "FAILED: " + ", ".join(FAIL))
        sys.exit(0 if not FAIL else 1)
    if mode == "about":
        print("\n=== launch")
        print(sh(f"adb shell am start -W -n {act}"))
        time.sleep(18)
        for lab in ["متابعة", "فهمت كل المميزات", "ادخل المصحف"]:
            h = find_scroll(0, [lab], tries=2)
            if h:
                print(f"  welcome tap '{lab}'")
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(3)
        ensure_app()
        for i in range(6):
            if find_scroll(0, ["المزيد"], tries=1): break
            sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(1.5)
        bar = find_scroll(0, ["المزيد"], tries=2)
        if bar:
            sh(f"adb shell input tap {bar['x']} {bar['y']}"); time.sleep(3)
        ab = find_scroll(0, ["حول"], tries=6)
        if not ab:
            print("  ! 'حول' not found"); FAIL.append("about:not-found")
        else:
            print(f"  tap 'حول' at {ab['x']},{ab['y']}")
            sh(f"adb shell input tap {ab['x']} {ab['y']}"); time.sleep(4)
            ma, sa = shot("step_about")
            print(f"  shot step_about.png md5={ma} size={sa}")
            for _ in range(2):
                sh("adb shell input swipe 160 520 160 180 250"); time.sleep(1.2)
            mb, sb = shot("step_about2")
            print(f"  shot step_about2.png md5={mb} size={sb}")
            print("  about texts:")
            for n in nodes(dump(0)):
                t = n["text"].strip()
                if t: print("   -", t[:70])
        print("\n=== crash buffer")
        print(sh("adb logcat -d -b crash | tail -10") or "(empty)")
        print("\n=== RESULT")
        print("ABOUT RUN DONE" if not FAIL else "FAILED: " + ", ".join(FAIL))
        sys.exit(0 if not FAIL else 1)
    if mode == "menu":
        print("\n=== launch")
        print(sh(f"adb shell am start -W -n {act}"))
        time.sleep(18)
        print("focus:", focus())
        for lab in ["متابعة", "فهمت كل المميزات", "ادخل المصحف"]:
            h = find_scroll(0, [lab], tries=2)
            if h:
                print(f"  welcome tap '{lab}'")
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(3)
        ensure_app()
        for i in range(6):
            if find_scroll(0, ["المزيد"], tries=1):
                break
            sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(1.5)
        bar = find_scroll(0, ["المزيد"], tries=2)
        if bar:
            print(f"  tap المزيد at {bar['x']},{bar['y']}")
            sh(f"adb shell input tap {bar['x']} {bar['y']}"); time.sleep(3)
        m1, s1 = shot("step_more")
        print(f"  shot step_more.png md5={m1} size={s1}")
        # ننزل لتحت المنيو ونصوّر باقي البنود (الأسماء الجديدة)
        for k in range(4):
            sh("adb shell input swipe 160 520 160 180 250"); time.sleep(1.2)
            mk, sk = shot("step_more%d" % (k + 2))
            print(f"  shot step_more{k+2}.png md5={mk} size={sk}")
        path = dump(0)
        print("  menu texts (bottom):")
        for n in nodes(path):
            t = n["text"].strip()
            if t: print("   -", t[:60])
        sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(2)
        bar = find_scroll(0, ["المزيد"], tries=2)
        if bar:
            sh(f"adb shell input tap {bar['x']} {bar['y']}"); time.sleep(2)
        sm = find_scroll(0, ["المعلم الذكي"], tries=4)
        if sm:
            print(f"  tap المعلم الذكي at {sm['x']},{sm['y']}")
            sh(f"adb shell input tap {sm['x']} {sm['y']}"); time.sleep(6)
            m2, s2 = shot("step_smart")
            print(f"  shot step_smart.png md5={m2} size={s2}")
            # شيت «المعلم الذكي» التعريفي: دوسة «ابدأ» الأول
            for _ in range(2):
                st = find_scroll(0, ["ابدأ"], tries=1)
                if not st: break
                print(f"  tap ابدأ at {st['x']},{st['y']}")
                sh(f"adb shell input tap {st['x']} {st['y']}"); time.sleep(4)
            m2b, s2b = shot("step_smart2")
            print(f"  shot step_smart2.png md5={m2b} size={s2b}")
            hz = find_scroll(0, ["التحفيظ"], tries=4)
            if hz:
                print(f"  tap التحفيظ at {hz['x']},{hz['y']}")
                sh(f"adb shell input tap {hz['x']} {hz['y']}"); time.sleep(6)
                m3, s3 = shot("step_hifz")
                print(f"  shot step_hifz.png md5={m3} size={s3}")
            else:
                print("  ! 'التحفيظ' not found inside smart"); FAIL.append("menu:hifz:not-found")
        else:
            print("  ! 'المعلم الذكي' not found"); FAIL.append("menu:smart:not-found")
        print("\n=== crash buffer")
        print(sh("adb logcat -d -b crash | tail -12") or "(empty)")
        print("\n=== RESULT")
        print("MENU RUN DONE" if not FAIL else "FAILED: " + ", ".join(FAIL))
        sys.exit(0 if not FAIL else 1)
    if mode == "prayers":
        print("\n=== launch")
        print(sh(f"adb shell am start -W -n {act}"))
        time.sleep(18)
        print("focus:", focus())
        # اقفل أي شاشة ترحيب لو ظاهرة (من غير ما نعدّها فشل)
        for lab in ["متابعة", "فهمت كل المميزات", "ادخل المصحف"]:
            h = find_scroll(0, [lab], tries=2)
            if h:
                print(f"  welcome tap '{lab}'")
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(3)
        ensure_app()
        # ارجع لحد صفحة المصحف (شريط المزيد ظاهر)
        onp = False
        for i in range(6):
            bar = find_scroll(0, ["المزيد"], tries=1)
            if bar:
                onp = True; break
            sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(1.5)
        print("  on mushaf page:", onp)
        bar = find_scroll(0, ["المزيد"], tries=2)
        if bar:
            sh(f"adb shell input tap {bar['x']} {bar['y']}"); time.sleep(2)
        hitp = find_scroll(0, ["مواقيت"], tries=6)
        if not hitp:
            print("  ! 'مواقيت' not found"); FAIL.append("prayers:not-found")
        else:
            print(f"  tap '{hitp['text'][:40]}' at {hitp['x']},{hitp['y']}")
            sh(f"adb shell input tap {hitp['x']} {hitp['y']}"); time.sleep(5)
            mp, szp = shot("step_prayers")
            print(f"  shot step_prayers.png md5={mp} size={szp}")
        print("\n=== prayers log")
        print(sh("adb logcat -d -v time -s mushaf:* | grep -iE 'prayers core|prayers' | tail -8") or "(none)")
        print("\n=== crash buffer")
        print(sh("adb logcat -d -b crash | tail -12") or "(empty)")
        print("\n=== RESULT")
        print("PRAYERS RUN DONE" if not FAIL else "FAILED: " + ", ".join(FAIL))
        sys.exit(0 if not FAIL else 1)
    if mode == "nighthome":
        print("\n=== launch night home")
        print(sh(f"adb shell am start -W -n {act} -e theme night"))
        time.sleep(20)
        step(1, "sadaqa_next", ["متابعة"], "step1_sadaqa")
        step(2, "welcome_next", ["فهمت كل المميزات"], "step2_welcome")
        step(3, "enter_mushaf", ["ادخل المصحف"], "step3_enter")
        ensure_app()
        open_from_more(11, "الرئيسية", "step_night_home")
        print(sh("adb logcat -d -v time -s mushaf:* | grep -iE 'theme=|night' | tail -8") or "(none)")
        print("\n=== RESULT")
        print("NIGHTHOME RUN DONE" if not FAIL else "FAILED: " + ", ".join(FAIL))
        sys.exit(0 if not FAIL else 1)
    if mode == "offline_tour":
        NETPAT = "unknownhost|sockettimeout|connectexception|ioexception|unable to resolve|network|offline|http|ssl|api"
        def netlog(tag):
            out = sh("adb logcat -d -v time | grep -iE '" + NETPAT + "' | grep -iE 'mushaf|okhttp|android|okhttp3' | tail -6")
            print(f"  [{tag}] net-log: " + (out.strip().replace(chr(10), " || ")[:400] if out.strip() else "(none)"))
        print("\n=== PHASE 1: online tour")
        sh("adb shell am force-stop " + pkg); time.sleep(2)
        print(sh(f"adb shell am start -W -n {act}"))
        time.sleep(14)
        m0, s0 = shot("t00_launch")
        print(f"  shot t00_launch.png md5={m0} size={s0}")
        print("  launch texts:", [n["text"].strip()[:40] for n in nodes(dump(0)) if n["text"].strip()][:12])
        for lab, nm in [("متابعة", "t01_welcome"), ("فهمت كل المميزات", "t02_features"), ("ادخل المصحف", "t03_enter")]:
            h = find_scroll(0, [lab], tries=2)
            if h:
                print(f"  tap '{lab}'")
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(3)
                mm, ss = shot(nm); print(f"  shot {nm}.png md5={mm} size={ss}")
        time.sleep(2)
        mh, shh = shot("t04_after_welcome")
        print(f"  shot t04_after_welcome.png md5={mh} size={shh}")
        print("  after-welcome texts:", [n["text"].strip()[:40] for n in nodes(dump(0)) if n["text"].strip()][:12])
        open_from_more(11, "الرئيسية", "t05_home")
        time.sleep(3)
        mt, st = shot("t05_home_full"); print(f"  shot t05_home_full.png md5={mt} size={st}")
        print("  home texts:", [n["text"].strip()[:40] for n in nodes(dump(0)) if n["text"].strip()][:18])
        online_tabs = [("فهرس", "t06_index"), ("بحث عن آية", "t07_search"), ("التفسير", "t08_tafsir"),
                       ("الإعراب", "t09_irab"), ("المزيد", "t10_more")]
        for lab, nm in online_tabs:
            ensure_app()
            h = find_scroll(0, [lab], tries=3)
            if not h:
                print(f"  ! tab '{lab}' not found"); FAIL.append("tab:" + lab); continue
            print(f"  tap tab '{lab}'")
            sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(5)
            mm, ss = shot(nm); print(f"  shot {nm}.png md5={mm} size={ss}")
            print("   texts:", [n["text"].strip()[:36] for n in nodes(dump(0)) if n["text"].strip()][:14])
            sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(2.5)
        print("\n=== PHASE 2: airplane mode")
        print(sh("adb shell cmd connectivity airplane-mode enable"))
        time.sleep(4)
        print(sh("adb shell settings get global airplane_mode_on"))
        print(sh("adb shell ping -c 1 -W 2 8.8.8.8") or "(ping failed = offline)")
        sh("adb shell am force-stop " + pkg); time.sleep(2)
        sh("adb logcat -c")
        print(sh(f"adb shell am start -W -n {act}"))
        time.sleep(16)
        mo, so = shot("o00_launch"); print(f"  shot o00_launch.png md5={mo} size={so}")
        print("  offline launch texts:", [n["text"].strip()[:40] for n in nodes(dump(0)) if n["text"].strip()][:12])
        netlog("launch")
        off_targets = [("page", "o01_reader"), ("فهرس", "o02_index"), ("بحث عن آية", "o03_search"),
                       ("التفسير", "o04_tafsir"), ("الإعراب", "o05_irab"), ("المزيد", "o06_more")]
        for lab, nm in off_targets:
            ensure_app()
            if lab == "page":
                sh(f"adb shell am start -n {act} -e debugshot page --ei page 50"); time.sleep(6)
            else:
                h = find_scroll(0, [lab], tries=3)
                if not h:
                    print(f"  ! offline '{lab}' not found"); FAIL.append("off:" + lab); continue
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(5)
            mm, ss = shot(nm); print(f"  shot {nm}.png md5={mm} size={ss}")
            print("   texts:", [n["text"].strip()[:36] for n in nodes(dump(0)) if n["text"].strip()][:12])
            netlog(nm)
            sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(2.5)
        for lab, nm in [("الأذكار", "o07_adhkar"), ("التسميع", "o08_tasmi3"), ("الإعدادات", "o09_settings"), ("الرئيسية", "o10_home")]:
            ensure_app()
            h = find_scroll(0, ["المزيد"], tries=2)
            if h:
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(3)
            h = find_scroll(0, [lab], tries=4)
            if not h:
                print(f"  ! offline menu '{lab}' not found"); FAIL.append("offmenu:" + lab); continue
            sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(6)
            mm, ss = shot(nm); print(f"  shot {nm}.png md5={mm} size={ss}")
            print("   texts:", [n["text"].strip()[:36] for n in nodes(dump(0)) if n["text"].strip()][:12])
            netlog(nm)
            sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(2); sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(2)
        print("\n=== full net log (offline phase)")
        print(sh("adb logcat -d -v time | grep -iE '" + NETPAT + "' | tail -40")[:3000] or "(none)")
        print(sh("adb shell cmd connectivity airplane-mode disable"))
        print("\n=== RESULT")
        print("OFFLINE TOUR DONE" if not FAIL else "PARTIAL: " + ", ".join(FAIL))
        sys.exit(0)
    if mode == "athar":
        print("\n=== launch")
        sh("adb shell am force-stop " + pkg); time.sleep(2)
        print(sh(f"adb shell am start -W -n {act}"))
        time.sleep(14)
        for lab in ["متابعة", "فهمت كل المميزات", "ادخل المصحف"]:
            h = find_scroll(0, [lab], tries=2)
            if h:
                sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(3)
        open_from_more(11, "الرئيسية", "a1_home")
        time.sleep(3)
        m1, s1 = shot("a1_home"); print(f"  shot a1_home.png md5={m1} size={s1}")
        print("  home texts:", [n["text"].strip()[:30] for n in nodes(dump(0)) if n["text"].strip()][:14])
        h = find_scroll(0, ["أثر"], tries=3)
        if not h:
            print("  ! تبويب أثر مش موجود"); FAIL.append("athar-tab")
        else:
            print(f"  tap أثر at {h['x']},{h['y']}")
            sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(12)
            m2, s2 = shot("a2_athar_online"); print(f"  shot a2_athar_online.png md5={m2} size={s2}")
            print("  athar texts:", [n["text"].strip()[:40] for n in nodes(dump(0)) if n["text"].strip()][:12])
        print(sh("adb logcat -d -s mushaf | grep -i 'athar' | tail -4") or "  (no athar log)")
        sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(2)
        print("\n=== airplane mode")
        print(sh("adb shell cmd connectivity airplane-mode enable")); time.sleep(4)
        sh("adb shell am force-stop " + pkg); time.sleep(2)
        print(sh(f"adb shell am start -W -n {act}")); time.sleep(14)
        open_from_more(12, "الرئيسية", "a3_home_off")
        time.sleep(2)
        h = find_scroll(0, ["أثر"], tries=3)
        if h:
            sh(f"adb shell input tap {h['x']} {h['y']}"); time.sleep(6)
            m3, s3 = shot("a3_athar_offline"); print(f"  shot a3_athar_offline.png md5={m3} size={s3}")
            print("  offline athar texts:", [n["text"].strip()[:40] for n in nodes(dump(0)) if n["text"].strip()][:10])
        else:
            print("  ! تبويب أثر مش موجود أوفلاين"); FAIL.append("athar-off")
        print(sh("adb logcat -d -s mushaf | grep -i 'athar' | tail -4") or "  (no athar log)")
        print(sh("adb shell cmd connectivity airplane-mode disable"))
        print("\n=== RESULT")
        print("ATHAR RUN DONE" if not FAIL else "PARTIAL: " + ", ".join(FAIL))
        sys.exit(0)
    if mode == "shell":
        print("\n=== shell activity")
        sh("adb shell am force-stop " + pkg); time.sleep(2)
        print(sh(f"adb shell am start -W -n {pkg}/.ShellActivity"))
        time.sleep(16)
        m1, s1 = shot("sh1_launch"); print(f"  shot sh1_launch.png md5={m1} size={s1}")
        print("  texts:", [n["text"].strip()[:36] for n in nodes(dump(0)) if n["text"].strip()][:12])
        sh("adb shell input tap 160 545"); time.sleep(4)
        m2, s2 = shot("sh2_after"); print(f"  shot sh2_after.png md5={m2} size={s2}")
        print("  texts2:", [n["text"].strip()[:36] for n in nodes(dump(0)) if n["text"].strip()][:12])
        sh("adb shell input tap 160 545"); time.sleep(5)
        m3, s3 = shot("sh3_page"); print(f"  shot sh3_page.png md5={m3} size={s3}")
        print("  texts3:", [n["text"].strip()[:36] for n in nodes(dump(0)) if n["text"].strip()][:12])
        print(sh("adb logcat -d -s mushaf | grep -iE 'shell' | tail -6") or "  (no shell log)")
        print("\n=== RESULT")
        print("SHELL RUN DONE" if not FAIL else "PARTIAL: " + ", ".join(FAIL))
        sys.exit(0)
    if mode == "home":
        print("\n=== launch")
        print(sh(f"adb shell am start -W -n {act}"))
        time.sleep(20)
        print("focus:", focus())
        step(1, "sadaqa_next", ["متابعة"], "step1_sadaqa")
        step(2, "welcome_next", ["فهمت كل المميزات"], "step2_welcome")
        step(3, "enter_mushaf", ["ادخل المصحف"], "step3_enter")
        ensure_app()
        open_from_more(11, "الرئيسية", "step11_home")
        ensure_app()
        # شاشة المواقيت: من المنيو بنص أقصر + محاولات سكرول أكتر
        print("\n=== STEP 12: more -> مواقيت الصلاة")
        ensure_app()
        for _ in range(4):
            bar = find_scroll(12, ["المزيد"], tries=1)
            if bar:
                sh(f"adb shell input tap {bar['x']} {bar['y']}"); time.sleep(2)
                break
            sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(1.5)
        hitp = find_scroll(12, ["مواقيت"], tries=6)
        if not hitp:
            print("  ! 'مواقيت' not found in the menu"); FAIL.append("step12:prayers:not-found")
        else:
            print(f"  tap '{hitp['text'][:40]}' at {hitp['x']},{hitp['y']}")
            sh(f"adb shell input tap {hitp['x']} {hitp['y']}"); time.sleep(4)
            mp, szp = shot("step12_prayers")
            print(f"  shot step12_prayers.png md5={mp} size={szp}")
            print(sh("adb shell logcat -d -v time -s mushaf:* | grep -i 'prayers core' | tail -3") or "(core ok)")
        print("\n=== home log")
        print(sh("adb logcat -d -v time -s mushaf:* | grep -iE 'home open|home core|home coords|prayers core' | tail -10") or "(none)")
        print("\n=== crash buffer")
        print(sh("adb logcat -d -b crash | tail -20") or "(empty)")
        print("\n=== RESULT")
        print("HOME RUN DONE" if not FAIL else "FAILED: " + ", ".join(FAIL))
        sys.exit(0 if not FAIL else 1)
    print("\n=== launch")
    print(sh(f"adb shell am start -W -n {act}"))
    time.sleep(20)
    print("focus:", focus())
    if pkg not in focus():
        print("! app is not in front after launch"); FAIL.append("launch:not-focused")
    m0, s0 = shot("step0_launch")
    print(f"shot step0_launch.png md5={m0} size={s0}")

    step(1, "sadaqa_next",  ["متابعة"],                      "step1_sadaqa")
    step(2, "welcome_next", ["فهمت كل المميزات"],            "step2_welcome")
    step(3, "enter_mushaf", ["ادخل المصحف"],                 "step3_enter")
    open_from_more(4, "صدقة", "step4_sadaqa_tab")
    open_from_more(5, "الفهرس", "step5_index")
    open_from_more(6, "فهرس الأجزاء", "step6_juz")
    open_from_more(7, "أذكار الصباح والمساء", "step7_adhkar")
    open_from_more(8, "الإعدادات", "step8_settings")
    open_from_more(9, "المعلم الذكي", "step9_smart")
    open_from_more(10, "علامات الحفظ", "step10_bookmarks")
    open_from_more(11, "الرئيسية", "step11_home")

    # التسميع من جوه المعلم الذكي
    print("\n=== STEP 12: smart -> name -> tashih")
    sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(1)
    sh("adb shell input tap 32 617"); time.sleep(2)
    hit = find_scroll(12, ["المعلم الذكي"])
    if hit:
        sh(f"adb shell input tap {hit['x']} {hit['y']}"); time.sleep(3)
        mb, _ = shot("_12_before")
        # المعلم الذكي بيسأل «اسمك إيه؟» أول مرة — نكتب اسم تجربة
        nm = find_scroll(12, ["اكتب اسمك", "اسمك"], tries=2)
        if nm:
            print("  type test name")
            sh(f"adb shell input tap {nm['x']} {nm['y']}"); time.sleep(1)
            sh('adb shell input text "Test"'); time.sleep(1)
            ok = find_scroll(12, ["تمام"], tries=2)
            if ok:
                print("  tap تمام")
                sh(f"adb shell input tap {ok['x']} {ok['y']}"); time.sleep(3)
        t = find_scroll(12, ["تسميع"])
        if t:
            print(f"  tap 'تسميع' at {t['x']},{t['y']}")
            sh(f"adb shell input tap {t['x']} {t['y']}"); time.sleep(5)
            ma, sz = shot("step12_tashih")
            print(f"  shot step12_tashih.png md5={ma} size={sz} focus={focus()}")
            if ma == mb:
                print("  ! screen did not change"); FAIL.append("step12:tashih:no-change")
            else:
                print("  OK screen changed")
        else:
            print("  ! 'تسميع' not found inside smart"); FAIL.append("step12:tashih:not-found")
    else:
        print("  ! 'المعلم الذكي' not found"); FAIL.append("step12:smart:not-found")

    # التقليب: نرجع لصفحة المصحف الأول ونتأكد إننا عليها، وبعدين نسحب ونقارن
    print("\n=== STEP 13: page turn (inside the mushaf page)")
    # نقفل شيت «المعلم الذكي» الأول لو ظاهر، وبعدين نرجع لحد صفحة المصحف
    for _ in range(3):
        st = find_scroll(6, ["ابدأ"], tries=1)
        if not st: break
        print("  tap ابدأ (close smart intro)")
        sh(f"adb shell input tap {st['x']} {st['y']}"); time.sleep(2)
    on_page = False
    for i in range(5):
        sh("adb shell input keyevent KEYCODE_BACK"); time.sleep(1.5)
        path = dump(f"13_on_page_{i}")
        ns = nodes(path)
        on_page = any("المزيد" in n["text"] for n in ns) and any("فهرس" in n["text"] for n in ns)
        print(f"  back {i+1}: on mushaf page (bar visible) = {on_page}")
        if on_page: break
    print("  on mushaf page (bar visible):", on_page)
    if not on_page:
        print("  ! not on the mushaf page, skipping the turn test"); FAIL.append("step13:not-on-page")
    else:
        m1, _ = shot("step13_page_before")
        sh("adb shell input swipe 260 400 60 400 200"); time.sleep(4)
        m2, sz = shot("step13_page_after")
        print(f"  before md5={m1}")
        print(f"  after  md5={m2} size={sz}")
        if m1 == m2:
            print("  ! page did not turn"); FAIL.append("step13:turn:no-change")
        else:
            print("  OK page turned")

    print("\n=== crash buffer")
    print(sh("adb logcat -d -b crash | tail -40") or "(empty)")
    print("\n=== RESULT")
    if FAIL:
        print("FAILED STEPS:", ", ".join(FAIL))
        sys.exit(1)
    print("ALL STEPS PASSED")

main()
