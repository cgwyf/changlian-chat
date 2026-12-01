@echo off
cd /d "%~dp0"
echo.
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:":4000 .*LISTENING"') do (
  taskkill /PID %%p /F >nul 2>&1
  echo   Stopped PID=%%p
)
echo   Done.
echo.
pause
