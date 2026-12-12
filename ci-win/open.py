import json, time, urllib.request, http.cookiejar
from playwright.sync_api import sync_playwright
B = 'http://127.0.0.1:8951'
cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
def post(p, o):
    return op.open(urllib.request.Request(B+p, data=json.dumps(o).encode(), headers={'content-type':'application/json'}), timeout=300).read()
op.open(urllib.request.Request(B+'/__gate/api/activate', data=json.dumps({'phone':'01090926213','code':'GOOD-CI-1'}).encode(), headers={'content-type':'application/json'}), timeout=120).read()
post('/api/login', {'phone':'01090926213','password':'123456'})
ck = {c.name: c.value for c in cj}
with sync_playwright() as pw:
    b = pw.chromium.launch(args=['--no-sandbox'])
    c = b.new_context(timezone_id='Africa/Cairo', locale='ar-EG')
    c.add_cookies([{'name':k,'value':v,'domain':'127.0.0.1','path':'/'} for k,v in ck.items()])
    p = c.new_page()
    t0 = time.time()
    p.goto(B+'/', wait_until='domcontentloaded', timeout=180000)
    dcl = time.time()-t0
    ready = None; val = ''
    for i in range(600):
        v = p.evaluate("() => { const e=document.querySelector('.h-num'); return e ? e.innerText.trim() : ''; }")
        if v and 'بيتحضّر' not in v:
            ready = time.time()-t0; val = v; break
        p.wait_for_timeout(100)
    print('WINDOWS_RUN domContentLoaded=%.2fs firstNumber=%s value=%s' % (dcl, ('%.2fs' % ready) if ready else 'NEVER', val[:40]))
    # warm reload
    t1 = time.time()
    p.reload(wait_until='domcontentloaded', timeout=180000)
    ready2 = None
    for i in range(600):
        v = p.evaluate("() => { const e=document.querySelector('.h-num'); return e ? e.innerText.trim() : ''; }")
        if v and 'بيتحضّر' not in v:
            ready2 = time.time()-t1; break
        p.wait_for_timeout(100)
    print('WINDOWS_RUN warm firstNumber=%s' % (('%.2fs' % ready2) if ready2 else 'NEVER'))
    b.close()
