@echo off
setlocal
cd /d "%~dp0"
set "PORT=%~1"
if "%PORT%"=="" set "PORT=8080"
if not exist "flowc.exe" (
  echo [FlowC] flowc.exe not found. Build it with MinGW: mingw32-make flowc.exe
  exit /b 1
)
if not exist "frontend\dist\index.html" (
  echo [FlowC] frontend\dist is missing. Build it with: cd frontend ^&^& npm ci ^&^& npm run build
  exit /b 1
)
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue) { exit 1 }"
if errorlevel 1 (
  echo [FlowC] port %PORT% is already in use. Close the running service or try: start.bat 8081
  exit /b 1
)
echo [FlowC] starting at http://127.0.0.1:%PORT%
echo [FlowC] the default browser will open automatically when the local server is ready
start "" powershell -NoProfile -WindowStyle Hidden -Command "$u='http://127.0.0.1:%PORT%'; for($i=0;$i -lt 50;$i++){ try { Invoke-WebRequest -UseBasicParsing -Uri ($u+'/api/health') -TimeoutSec 1 | Out-Null; Start-Process $u; break } catch { Start-Sleep -Milliseconds 200 } }"
flowc.exe %PORT%
