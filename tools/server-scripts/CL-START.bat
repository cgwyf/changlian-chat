@echo off
cd /d "%~dp0"
echo.
echo   Starting Changlian server in background...
"%~dp0node\node.exe" "%~dp0cl-start.js"
echo.
echo   Done. This window will close in 5 seconds.
timeout /t 5 >nul
exit /b 0
