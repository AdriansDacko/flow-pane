# Installs Flow Pane for SOLIDWORKS. Needs administrator rights because add-ins are registered for the whole PC.
$ErrorActionPreference = 'Stop'
if (-not $env:WINDIR -or -not (Test-Path $env:WINDIR)) { $env:WINDIR = [Environment]::GetFolderPath('Windows') }
if (-not $env:ProgramFiles) { $env:ProgramFiles = [Environment]::GetFolderPath('ProgramFiles') }
$env:PSModulePath = "$PSHOME\Modules;$env:PSModulePath"
$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $env:ProgramFiles 'FlowPane'
$net  = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'

$log = Join-Path $root 'install-log.txt'
try { Start-Transcript -Path $log -Force | Out-Null } catch { Write-Host 'No log file could be written.' }

function Finish($text, $code) { Write-Host ''; Write-Host $text; try { Stop-Transcript | Out-Null } catch { }; exit $code }
function Run($exe, $list) { # shows a program's output and keeps it in the log; returns its exit code
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    & $exe $list 2>&1 | ForEach-Object { Write-Host "  $_" }
    $ErrorActionPreference = $old; return $LASTEXITCODE
}

# Puts a file in place even while SOLIDWORKS uses the old one: Windows lets a file in use be renamed, not replaced.
function Aside($file) { if (Test-Path $file) { Move-Item $file ($file + '.' + [Guid]::NewGuid().ToString('N').Substring(0, 6) + '.old') -Force } }
function Put($from, $folder) {
    $to = Join-Path $folder (Split-Path -Leaf $from)
    if ((Test-Path $to) -and ((Get-FileHash $from).Hash -eq (Get-FileHash $to).Hash)) { return }
    Aside $to; Copy-Item $from $to -Force
}

try {
    foreach ($need in 'addin\FlowPane.cs', 'web\index.html', 'lib\Microsoft.Web.WebView2.Core.dll') {
        if (-not (Test-Path (Join-Path $root $need))) { Finish 'Some files are missing. Extract the whole zip to a folder first, then run install.cmd from there.' 1 }
    }
    # Find the newest SOLIDWORKS on this PC.
    $found = @()
    $keys = Get-ChildItem 'HKLM:\SOFTWARE\SolidWorks' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^SOLIDWORKS 20\d\d' }
    foreach ($k in ($keys | Sort-Object PSChildName -Descending)) {
        $p = (Get-ItemProperty (Join-Path $k.PSPath 'Setup') -ErrorAction SilentlyContinue).'SolidWorks Folder'
        if ($p) { $found += $p }
    }
    $found += Join-Path $env:ProgramFiles 'SOLIDWORKS Corp\SOLIDWORKS'
    $dlls = 'SolidWorks.Interop.sldworks.dll', 'SolidWorks.Interop.swconst.dll', 'SolidWorks.Interop.swpublished.dll'
    function Redist($folder) {
        foreach ($sub in 'api\redist', '') { $d = Join-Path $folder $sub; if (Test-Path (Join-Path $d $dlls[0])) { return $d } }
    }
    $redist = $null
    foreach ($p in $found) { $redist = Redist $p; if ($redist) { break } }
    while (-not $redist) {
        $p = Read-Host 'SOLIDWORKS was not found. Paste the folder that holds SLDWORKS.exe'
        if (-not $p) { Finish 'Nothing was installed.' 1 }
        $redist = Redist $p.Trim('"')
    }
    Write-Host "Using SOLIDWORKS files from $redist"

    if (Test-Path (Join-Path $dest 'FlowPane.dll')) { Run "$net\RegAsm.exe" @('/nologo', '/silent', '/unregister', (Join-Path $dest 'FlowPane.dll')) | Out-Null }
    Write-Host 'Copying files'
    New-Item -ItemType Directory -Force $dest | Out-Null
    Get-ChildItem $dest -Filter '*.old' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue # left by an earlier update
    Copy-Item (Join-Path $root 'web') $dest -Recurse -Force
    Copy-Item (Join-Path $root 'addin\icons') $dest -Recurse -Force
    foreach ($f in Get-ChildItem (Join-Path $root 'lib') -File) { Put $f.FullName $dest }
    foreach ($d in $dlls) { Put (Join-Path $redist $d) $dest }
    Aside (Join-Path $dest 'FlowPane.dll')
    Get-ChildItem $dest -Recurse -File | Unblock-File

    # Build the add-in here, from the source in this folder, against your own SOLIDWORKS version.
    $refs = ($dlls + 'Microsoft.Web.WebView2.Core.dll' + 'Microsoft.Web.WebView2.WinForms.dll') | ForEach-Object { '/reference:' + (Join-Path $dest $_) }
    Write-Host 'Compiling the add-in'
    $code = Run "$net\csc.exe" (@('/nologo', '/target:library', '/platform:x64', '/optimize+', '/codepage:65001', "/out:$dest\FlowPane.dll") + $refs + @('/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', (Join-Path $root 'addin\FlowPane.cs')))
    if ($code -ne 0) { throw 'The add-in did not compile.' }
    Write-Host 'Registering it with SOLIDWORKS (a warning about an unsigned assembly is normal)'
    $code = Run "$net\RegAsm.exe" @('/nologo', '/codebase', (Join-Path $dest 'FlowPane.dll'))
    if ($code -ne 0) { throw 'Windows did not register the add-in.' }
    if (-not (Test-Path 'HKLM:\SOFTWARE\SolidWorks\Addins\{6E1B7A52-3C0D-4F3E-9A41-7D2C58F0B9E6}')) { throw 'Windows did not register the add-in.' }
    Write-Host 'Checking that it loads'
    if (-not (New-Object -ComObject FlowPane.Addin)) { throw 'The add-in does not load.' }
}
catch {
    Write-Host ''; Write-Host $_ -ForegroundColor Red; Write-Host $_.InvocationInfo.PositionMessage
    Finish "The installation did not finish. Details: $log" 1
}
if (Get-Process SLDWORKS -ErrorAction SilentlyContinue) { Finish 'INSTALLED. SOLIDWORKS is open with the old version. Save your work and restart SOLIDWORKS to get the new one.' 0 }
Finish 'INSTALLED. Start SOLIDWORKS and open a part: Flow Pane opens on the right.' 0
