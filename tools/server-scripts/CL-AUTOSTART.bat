@echo off
chcp 65001 >nul
title Changlian Server - Autostart Setup
cd /d "%~dp0"

echo.
echo   ==================================================
echo     Changlian Server - Autostart Setup
echo   ==================================================
echo.

:: Request administrator permission
net session >nul 2>&1
if errorlevel 1 (
  echo   Requesting administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo   [1/3] Opening firewall port 4000...
netsh advfirewall firewall delete rule name="ChanglianServer4000" >nul 2>&1
netsh advfirewall firewall add rule name="ChanglianServer4000" dir=in action=allow protocol=TCP localport=4000 >nul 2>&1

echo   [2/3] Creating boot-time autostart task...
schtasks /query /tn "ChanglianServer" >nul 2>&1
if not errorlevel 1 schtasks /delete /tn "ChanglianServer" /f >nul 2>&1

:: /sc onstart = at Windows boot (does NOT require anyone to log in)
:: /rl HIGHEST = run with highest privileges
:: /delay = wait 30s after boot so network/services are ready
schtasks /create /tn "ChanglianServer" /tr "\"%~dp0CL-START.bat\"" /sc onstart /ru SYSTEM /rl HIGHEST /delay 0000:30 /f >nul 2>&1
if errorlevel 1 (
  echo   [WARN] Boot-level task failed, falling back to logon-level task...
  schtasks /create /tn "ChanglianServer" /tr "\"%~dp0CL-START.bat\"" /sc onlogon /rl HIGHEST /f >nul 2>&1
)

echo   [3/3] Starting server now...
call "%~dp0CL-START.bat"

echo.
echo   ==================================================
echo   Done. Autostart task "ChanglianServer" is set.
echo   The server will start automatically after every reboot.
echo.
echo   Verify anytime with CL-CHECK.bat
echo   ==================================================
echo.
pause
