@echo off
setlocal
title Flow Pane installer
set "FP=%~f0"
rem Full addresses, because PATH is damaged on some PCs.
set "WIN=%SystemRoot%"
if not exist "%WIN%\System32\cmd.exe" set "WIN=C:\Windows"
set "PSH=%WIN%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "PATH=%WIN%\System32;%WIN%;%WIN%\System32\Wbem;%WIN%\System32\WindowsPowerShell\v1.0;%PATH%"
if not exist "%PSH%" (
  echo Windows PowerShell is missing from this PC. Expected it at:
  echo "%PSH%"
  goto end
)
if not exist "%~dp0setup\install.ps1" (
  echo Some files are missing. Extract the whole zip first, then run install.cmd from the extracted folder.
  goto end
)
"%WIN%\System32\fltmc.exe" >nul 2>&1
if not errorlevel 1 goto run
echo.
echo  Windows will now ask for permission to install Flow Pane. Click Yes.
echo  If you see no question, look for a flashing blue and yellow shield on the taskbar.
echo.
"%PSH%" -NoProfile -ExecutionPolicy Bypass -Command "try { Start-Process -FilePath $env:FP -Verb RunAs -ErrorAction Stop } catch { Write-Host $_.Exception.Message -ForegroundColor Red; exit 1 }"
if errorlevel 1 (
  echo  Nothing was installed, because the step above failed or permission was not given.
) else (
  echo  The installation continues in the new window. You can close this one.
)
goto end
:run
"%PSH%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\install.ps1"
:end
echo.
pause
