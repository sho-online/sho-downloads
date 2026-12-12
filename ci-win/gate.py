import sys, time
from playwright.sync_api import sync_playwright
B = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8787'
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={'width': 420, 'height': 900}, locale='ar-EG', timezone_id='Africa/Cairo')
    try:
        pg.goto(B + '/', wait_until='domcontentloaded', timeout=120000)
    except Exception as e:
        print('GOTO FAILED', str(e)[:120]); b.close(); sys.exit(1)
    pg.wait_for_timeout(9000)
    t = pg.inner_text('body')
    print('BODY_HEAD:', t[:300].replace('\n', ' | '))
    print('HAS_ACTIVATION_WORDS:', any(w in t for w in ['تفعيل', 'سيريال', 'كود التفعيل', 'مفتاح']))
    print('HAS_APP_TILE:', 'دخل النهارده' in t)
    pg.screenshot(path='gate.png')
    print('SCREENSHOT gate.png written')
    b.close()
