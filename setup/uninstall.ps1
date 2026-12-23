# Removes Flow Pane.
$ErrorActionPreference = 'Stop'
if (-not $env:WINDIR -or -not (Test-Path $env:WINDIR)) { $env:WINDIR = [Environment]::GetFolderPath('Windows') }
if (-not $env:ProgramFiles) { $env:ProgramFiles = [Environment]::GetFolderPath('ProgramFiles') }
while (Get-Process SLDWORKS -ErrorAction SilentlyContinue) { Read-Host 'SOLIDWORKS is running. Save your work, close it, then press Enter' | Out-Null }
$dest = Join-Path $env:ProgramFiles 'FlowPane'; $dll = Join-Path $dest 'FlowPane.dll'
if (Test-Path $dll) { & (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\RegAsm.exe') /nologo /unregister $dll }
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
$data = Join-Path $env:LOCALAPPDATA 'FlowPane'
if (Test-Path $data) { Remove-Item $data -Recurse -Force }
Write-Host 'Flow Pane is removed.'
