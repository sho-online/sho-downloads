# CI-only check: what does the published Sho-Windows-Setup.exe actually do on a clean Windows runner?
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$url = 'https://github.com/sho-online/sho-downloads/releases/download/v31.2/Sho-Windows-Setup.exe'
$expectMd5 = '26f33fd1e7e9f23f9b232180a91644ca'
New-Item -ItemType Directory -Force dl, ex, shots | Out-Null
Add-Type -Path (Join-Path $PWD 'ci\winlist.cs')
Add-Type -AssemblyName System.Drawing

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

"===== 1 download anonymously (no token) ====="
try {
  $r = Invoke-WebRequest -Uri $url -OutFile dl\online.exe -PassThru -MaximumRedirection 5
  $f = Get-Item dl\online.exe
  "ANON http=$($r.StatusCode) bytes=$($f.Length)"
  "ANON md5=$((Get-FileHash $f.FullName -Algorithm MD5).Hash.ToLower())"
  "ANON sha256=$((Get-FileHash $f.FullName -Algorithm SHA256).Hash.ToLower())"
  if ((Get-FileHash $f.FullName -Algorithm MD5).Hash.ToLower() -ne $expectMd5) { "GATE md5 MISMATCH" } else { "GATE md5 ok" }
} catch { "ANON failed: $($_.Exception.Message)" }

"===== 2 what is inside the installer ====="
try {
  $sz = 'C:\Program Files\7-Zip\7z.exe'
  & $sz l dl\online.exe 2>&1 | Select-String -Pattern 'Sho' | ForEach-Object { "LIST $($_.Line.Trim())" }
  & $sz x -y -oex dl\online.exe 2>&1 | Out-Null
  Get-ChildItem ex -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notmatch 'PLUGINSDIR' } | ForEach-Object { "INFILE $($_.FullName.Replace($PWD.Path,'')) $($_.Length)" }
  Get-ChildItem ex -Recurse -Filter *.vbs -ErrorAction SilentlyContinue | ForEach-Object {
    "VBSFILE $($_.FullName) bytes=$($_.Length)"
    Get-Content $_.FullName | ForEach-Object { "VBS| $_" }
  }
} catch { "INSPECT failed: $($_.Exception.Message)" }

"===== 3 browsers on this clean runner ====="
foreach ($p in @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe","${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe","$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe","$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe","${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe")) {
  if (Test-Path $p) { "BROWSER yes $p" } else { "BROWSER no  $p" }
}
$uc = 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice'
if (Test-Path $uc) { "DEFAULT http handler: " + (Get-ItemProperty $uc).ProgId }

"===== 4 silent install and what lands on the machine ====="
try {
  $p = Start-Process -FilePath dl\online.exe -ArgumentList '/S' -PassThru -Wait
  "INSTALL exit=$($p.ExitCode)"
  Start-Sleep -Seconds 8
  foreach ($r in @((Join-Path $env:LOCALAPPDATA 'Programs'), $env:LOCALAPPDATA, $env:APPDATA, $env:ProgramFiles, $env:ProgramData)) {
    if (Test-Path $r) { Get-ChildItem $r -Recurse -Depth 3 -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'Sho' } | ForEach-Object { "INST $($_.FullName)" } }
  }
  $sh = New-Object -ComObject WScript.Shell
  foreach ($d in @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs", "$env:USERPROFILE\Desktop", "$env:PUBLIC\Desktop")) {
    if (Test-Path $d) {
      Get-ChildItem $d -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'Sho' } | ForEach-Object {
        $s = $sh.CreateShortcut($_.FullName)
        "LNK $($_.FullName) target=$($s.TargetPath) args=$($s.Arguments)"
      }
    }
  }
  foreach ($k in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
    if (Test-Path $k) {
      Get-ChildItem $k -ErrorAction SilentlyContinue | ForEach-Object {
        $d = (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).DisplayName
        if ($d -match 'Sho') { "REG $($_.PSChildName) display=$d uninstall=$((Get-ItemProperty $_.PSPath).UninstallString)" }
      }
    }
  }
} catch { "INSTALL failed: $($_.Exception.Message)" }

"===== 5 run it the way a customer does ====="
$vbs = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Programs') -Recurse -Filter Sho-online.vbs -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $vbs) { $vbs = Get-ChildItem $env:LOCALAPPDATA -Recurse -Depth 5 -Filter Sho-online.vbs -ErrorAction SilentlyContinue | Select-Object -First 1 }
if ($vbs) {
  "VBS installed at $($vbs.FullName)"
  try { "LIVE version.json=" + (Invoke-WebRequest -Uri 'https://bel-app.nada3tia-1100.workers.dev/version.json' -UseBasicParsing -TimeoutSec 30).Content } catch { "LIVE version fetch failed: $($_.Exception.Message)" }
  Get-Process chrome, msedge, wscript -ErrorAction SilentlyContinue | ForEach-Object { "BEFORE $($_.ProcessName) $($_.Id)" }
  Start-Process -FilePath wscript.exe -ArgumentList ('"' + $vbs.FullName + '"')
  Start-Sleep -Seconds 25
  Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='wscript.exe'" | ForEach-Object { "PROC $($_.Name) pid=$($_.ProcessId) cmd=$($_.CommandLine)" }
  [W]::List() | ForEach-Object { "WIN $_" }
  Shot '1-desktop-after-launch.png'
  $win = [W]::List() | Where-Object { $_ -match '\|chrome\|Chrome_WidgetWin' } | Select-Object -First 1
  if ($win) {
    $hwnd = [int64]($win.Split('|')[0])
    "CAPTURE chrome window $win"
    ShotWindow $hwnd '2-chrome-window.png'
  } else { "CAPTURE no chrome window found to print" }
} else { "VBS NOT INSTALLED - cannot run it" }

"===== 6 the same launcher on a machine with no Chrome (simulation) ====="
if ($vbs) {
  $t = Join-Path $env:RUNNER_TEMP 'nochrome.vbs'
  $src = Get-Content $vbs.FullName -Raw
  $src = $src -replace '\\Google\\Chrome\\Application\\chrome\.exe', '\NoSuchBrowser\chrome.exe'
  Set-Content -Path $t -Value $src -Encoding ASCII
  "SIM launcher used:"
  Get-Content $t | ForEach-Object { "SIM| $_" }
  Get-Process chrome, msedge -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 3
  Start-Process -FilePath wscript.exe -ArgumentList ('"' + $t + '"')
  Start-Sleep -Seconds 20
  Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='firefox.exe' OR Name='wscript.exe'" | ForEach-Object { "PROC2 $($_.Name) pid=$($_.ProcessId) cmd=$($_.CommandLine)" }
  [W]::List() | ForEach-Object { "WIN2 $_" }
  Shot '3-desktop-no-chrome.png'
}

"===== 7 the live app page itself, for reference ====="
try {
  $edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
  if (-not (Test-Path $edge)) { $edge = 'C:\Program Files\Microsoft\Edge\Application\msedge.exe' }
  if (Test-Path $edge) {
    & $edge --headless=new --disable-gpu --no-sandbox --hide-scrollbars --window-size=1280,860 --virtual-time-budget=25000 "--screenshot=$PWD\shots\4-live-app-page.png" 'https://bel-app.nada3tia-1100.workers.dev' 2>&1 | Out-Null
    if (Test-Path 'shots\4-live-app-page.png') { "SHOT shots/4-live-app-page.png $((Get-Item 'shots\4-live-app-page.png').Length) bytes" } else { "REF shot produced nothing" }
  }
} catch { "REF shot failed: $($_.Exception.Message)" }
"===== done ====="
