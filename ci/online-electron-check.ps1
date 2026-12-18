# CI-only check: does the existing Sho ONLINE Electron app open the shop in its own window (no browser)?
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$url = 'https://github.com/sho-online/sho-downloads/releases/download/v31.41-2.4/Sho-Online-Setup-v31.41-final28.exe'
$expectMd5 = '1ad9d1c50fe9259d5649992e341bb87b'
New-Item -ItemType Directory -Force dl, shots | Out-Null
Add-Type -Path (Join-Path $PWD 'ci\winlist.cs')

function ShotWindow([int64]$hwnd, $name) {
  try {
    Add-Type -AssemblyName System.Drawing
    $h = [IntPtr]$hwnd
    [void][W]::ShowWindow($h, 9)
    [void][W]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 1500
    $r = New-Object W+RECT
    [void][W]::GetWindowRect($h, [ref]$r)
    $w = $r.R - $r.L; $ht = $r.B - $r.T
    if ($w -le 0 -or $ht -le 0) { "CAPTURE bad rect"; return }
    $bmp = New-Object System.Drawing.Bitmap $w, $ht
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    $ok = [W]::PrintWindow($h, $hdc, 2)
    $g.ReleaseHdc($hdc)
    $bmp.Save((Join-Path $PWD "shots\$name"), [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    "CAPTURE shots/$name ok=$ok ${w}x${ht}"
  } catch { "CAPTURE failed: $($_.Exception.Message)" }
}

function Shot($name) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = New-Object System.Drawing.Bitmap $vs.Width, $vs.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
    $bmp.Save((Join-Path $PWD "shots\$name"), [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    "SHOT shots/$name $((Get-Item "shots\$name").Length) bytes"
  } catch { "SHOT failed: $($_.Exception.Message)" }
}

"===== 1 download anonymously and hash ====="
try {
  $r = Invoke-WebRequest -Uri $url -OutFile dl\online-app.exe -PassThru -MaximumRedirection 5 -TimeoutSec 900
  $f = Get-Item dl\online-app.exe
  "ANON http=$($r.StatusCode) bytes=$($f.Length)"
  "ANON md5=$((Get-FileHash $f.FullName -Algorithm MD5).Hash.ToLower())"
  "ANON sha256=$((Get-FileHash $f.FullName -Algorithm SHA256).Hash.ToLower())"
  if ((Get-FileHash $f.FullName -Algorithm MD5).Hash.ToLower() -ne $expectMd5) { "GATE md5 MISMATCH" } else { "GATE md5 ok" }
} catch { "ANON failed: $($_.Exception.Message)" }

"===== 2 unpack the app and see what it is ====="
try {
  & 'C:\Program Files\7-Zip\7z.exe' x -y -oapp dl\online-app.exe 2>&1 | Select-Object -Last 3
  Get-ChildItem app -Recurse -Filter '*.exe' -ErrorAction SilentlyContinue | ForEach-Object { "EXE $($_.FullName) $($_.Length)" }
  $mj = Get-ChildItem app -Recurse -Filter 'main.js' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($mj) { "MAINJS $($mj.FullName)"; (Get-Content $mj.FullName | Select-String 'APP_URL|APP_VERSION =').Line | ForEach-Object { "MAIN| $_" } }
} catch { "UNPACK failed: $($_.Exception.Message)" }

"===== 3 silent install (does it register itself) ====="
try {
  $p = Start-Process -FilePath dl\online-app.exe -ArgumentList '/S' -PassThru
  if (-not $p.WaitForExit(600000)) { "INSTALL still running after 10 min"; Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } else { "INSTALL exit=$($p.ExitCode)" }
  Start-Sleep -Seconds 8
  foreach ($k in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
    if (Test-Path $k) { Get-ChildItem $k -ErrorAction SilentlyContinue | ForEach-Object { $pp = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue; if ($pp.DisplayName -match 'Sho') { "REG $($pp.DisplayName) loc=$($pp.InstallLocation) uninstall=$($pp.UninstallString)" } } }
  }
  foreach ($r in @((Join-Path $env:LOCALAPPDATA 'Programs'), $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if ($r -and (Test-Path $r)) { Get-ChildItem $r -Recurse -Depth 3 -Filter 'Sho Online.exe' -ErrorAction SilentlyContinue | ForEach-Object { "INST exe=$($_.FullName) bytes=$($_.Length)" } }
  }
} catch { "INSTALL failed: $($_.Exception.Message)" }

"===== 4 run the app and see what opens ====="
$exe = Get-ChildItem app -Recurse -Filter 'Sho Online.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $exe) { $exe = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Programs') -Recurse -Depth 3 -Filter 'Sho Online.exe' -ErrorAction SilentlyContinue | Select-Object -First 1 }
if ($exe) {
  "APP exe=$($exe.FullName)"
  try { "LIVE version.json=" + (Invoke-WebRequest -Uri 'https://bel-app.nada3tia-1100.workers.dev/version.json' -UseBasicParsing -TimeoutSec 30).Content } catch { "LIVE version fetch failed: $($_.Exception.Message)" }
  Start-Process -FilePath $exe.FullName
  Start-Sleep -Seconds 35
  Get-CimInstance Win32_Process -Filter "Name='Sho Online.exe' OR Name='chrome.exe' OR Name='msedge.exe'" | ForEach-Object { "PROC $($_.Name) pid=$($_.ProcessId)" }
  [W]::List() | ForEach-Object { "WIN $_" }
  Shot '1-desktop-app.png'
  $win = [W]::List() | Where-Object { $_ -match '\|Sho Online\|' -and $_ -match 'Chrome_WidgetWin' } | Select-Object -First 1
  if (-not $win) { $win = [W]::List() | Where-Object { $_ -match '\|Sho Online\|' } | Select-Object -First 1 }
  if ($win) { $hwnd = [int64]($win.Split('|')[0]); "APPWINDOW $win"; ShotWindow $hwnd '2-app-window.png' } else { "APPWINDOW none found" }
  "--- the app's own log"
  $log = Join-Path $env:APPDATA 'Sho Online\sho-log.txt'
  if (Test-Path $log) { Get-Content $log -Tail 40 | ForEach-Object { "LOG| $_" } } else { "LOG missing at $log" }
} else { "APP not found - nothing to launch" }
"===== done ====="
