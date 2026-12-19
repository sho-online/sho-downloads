# Drives the installed Sho Online window over its DevTools port: read the device code,
# get a real activation code from the licence panel, type it in, click, screenshot.
$ErrorActionPreference = 'Stop'
$serial = "$env:LIC_SERIAL"
$phone  = "$env:LIC_PHONE"
$user   = $env:LIC_USER
$pass   = $env:LIC_PASS
$panel  = 'https://sho-license.nada3tia-1100.workers.dev'
$out    = $env:RUNNER_TEMP

function Cdp($wsUrl, $method, $params) {
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ws.ConnectAsync([Uri]$wsUrl, [Threading.CancellationToken]::None).Wait()
  $id = Get-Random -Maximum 99999
  $msg = @{ id = $id; method = $method; params = $params } | ConvertTo-Json -Compress -Depth 12
  $bytes = [Text.Encoding]::UTF8.GetBytes($msg)
  $ws.SendAsync([ArraySegment[byte]]::new($bytes), [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
  $buf = New-Object byte[] 4000000
  $sb = New-Object System.Text.StringBuilder
  do {
    $seg = [ArraySegment[byte]]::new($buf)
    $res = $ws.ReceiveAsync($seg, [Threading.CancellationToken]::None).Result
    $sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $res.Count)) | Out-Null
  } while (-not $res.EndOfMessage)
  $ws.Dispose()
  return $sb.ToString()
}

$targets = Invoke-RestMethod -Uri 'http://127.0.0.1:9333/json/list' -TimeoutSec 10
$page = $targets | Where-Object { $_.type -eq 'page' -and $_.url -like 'https://bel-app*' } | Select-Object -First 1
if (-not $page) { $page = $targets | Where-Object { $_.type -eq 'page' -and $_.url -like 'http*' } | Select-Object -First 1 }
if (-not $page) { throw 'no page target' }
"page url: $($page.url)"

function Eval($expr) {
  $r = Cdp $page.webSocketDebuggerUrl 'Runtime.evaluate' @{ expression = $expr; returnByValue = $true; awaitPromise = $true }
  $j = $r | ConvertFrom-Json
  if ($j.result.exceptionDetails) { return @{ error = $j.result.exceptionDetails.text } }
  return $j.result.result.value
}

$dump = Eval @'
(function(){
  var ins = [].map.call(document.querySelectorAll('input'), function(i,ix){return {ix:ix, ph:i.placeholder||'', type:i.type, val:(i.value||'').slice(0,40), ro:i.readOnly};});
  var bs = [].map.call(document.querySelectorAll('button'), function(b){return (b.innerText||'').trim().slice(0,40);});
  return JSON.stringify({inputs:ins, buttons:bs, text:(document.body.innerText||'').slice(0,600)});
})()
'@
"DOM: $dump"
$dom = $dump | ConvertFrom-Json
$device = ($dom.inputs | Where-Object { $_.val -match '^SHO-' } | Select-Object -First 1).val
"device code: $device"
if (-not $device) { throw 'the app did not show a device code' }

$s = New-Object Microsoft.PowerShell.Commands.WebRequestSession
Invoke-WebRequest -Uri "$panel/api/admin/login" -Method POST -WebSession $s -UseBasicParsing -TimeoutSec 30 `
  -Headers @{ 'User-Agent' = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Sho-CI' } `
  -ContentType 'application/json' -Body (@{ user = $user; passcode = $pass } | ConvertTo-Json -Compress) | Out-Null
$codeResp = Invoke-WebRequest -Uri "$panel/api/admin/code" -Method POST -WebSession $s -UseBasicParsing -TimeoutSec 30 `
  -Headers @{ 'User-Agent' = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Sho-CI' } `
  -ContentType 'application/json' -Body (@{ serial = $serial; device = $device } | ConvertTo-Json -Compress)
$codeJson = $codeResp.Content | ConvertFrom-Json
"panel code: $($codeJson.code) for $($codeJson.customer)"
if (-not $codeJson.code) { throw "no code: $($codeResp.Content)" }
$act = $codeJson.code

$fill = @"
(function(){
  var ins = document.querySelectorAll('input');
  function set(el, v){ var d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value'); d.set.call(el, v); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); }
  var phoneEl = null, codeEl = null;
  for (var i=0;i<ins.length;i++){ var p=(ins[i].placeholder||''); if (/01x|موبايل|phone/i.test(p) && !phoneEl) phoneEl = ins[i]; }
  for (var i=0;i<ins.length;i++){ var p=(ins[i].placeholder||''); if (/XXXXX|كود التفعيل/i.test(p) && !codeEl) codeEl = ins[i]; }
  if (!phoneEl || !codeEl) return 'missing fields phone=' + !!phoneEl + ' code=' + !!codeEl;
  set(phoneEl, '$phone'); set(codeEl, '$act');
  var btn = null, bs = document.querySelectorAll('button');
  for (var i=0;i<bs.length;i++){ if (/تفعيل/.test(bs[i].innerText||'')) { btn = bs[i]; } }
  if (!btn) return 'no activate button';
  btn.click();
  return 'clicked:' + (btn.innerText||'').trim();
})()
"@
"fill result: $(Eval $fill)"
Start-Sleep -Seconds 3
"err text: $(Eval '(function(){var e=document.getElementById("lic-err");return e?e.innerText:"(no err el)"})()')"
"storage: $(Eval '(function(){var o={};for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);o[k]=String(localStorage.getItem(k)).slice(0,60);}return JSON.stringify(o)})()')"
Start-Sleep -Seconds 14
"state: $(Eval '(function(){return JSON.stringify({url:location.href, title:document.title, text:(document.body.innerText||"").slice(0,300)})})()')"
$shot = Cdp $page.webSocketDebuggerUrl 'Page.captureScreenshot' @{ format = 'png' }
$b64 = ($shot | ConvertFrom-Json).result.data
[IO.File]::WriteAllBytes("$out\after-activation.png", [Convert]::FromBase64String($b64))
"after screenshot: $((Get-Item "$out\after-activation.png").Length) bytes"
$probe = Eval '(function(){return fetch("/api/me",{credentials:"include"}).then(r=>r.status+" "+r.text().then?r.status:r.status).catch(e=>"err "+e.message)})()'
"api/me: $probe"
