@echo off
cd /d "%~dp0"
echo.
echo   ===== Changlian Server Status =====
echo.
netstat -ano | findstr /r /c:":4000 .*LISTENING"
if errorlevel 1 (
  echo   [NOT RUNNING]
) else (
  echo   [RUNNING]
  echo.
  echo   Your LAN addresses:
  "%~dp0node\node.exe" "%~dp0show-ip.js"
  echo.
  echo   Health check:
  "%~dp0node\node.exe" -e "var h=require('http');h.get('http://127.0.0.1:4000/api/health',function(r){var d='';r.on('data',function(c){d+=c});r.on('end',function(){console.log('   '+d)})});"
)
echo.
echo   Log file: logs\server.log
echo   Stop: run CL-STOP.bat
echo   ================================
echo.
pause
