@echo off
cd /d "%~dp0"
echo.
echo   Requesting administrator permission to open firewall port 4000...
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
netsh advfirewall firewall show rule name="ChanglianServer4000" >nul 2>&1
if not errorlevel 1 (
  echo   Firewall rule already exists, nothing to do.
) else (
  netsh advfirewall firewall add rule name="ChanglianServer4000" dir=in action=allow protocol=TCP localport=4000 >nul
  echo   TCP port 4000 has been allowed.
)
echo.
pause
