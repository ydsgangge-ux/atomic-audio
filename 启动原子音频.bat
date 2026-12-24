@echo off
rem ============================================================
rem  Atomic Audio - quick launcher
rem  Double-click to start the app (uses the local Electron build)
rem ============================================================
cd /d "%~dp0"

set "ELECTRON=node_modules\electron\dist\electron.exe"

if not exist "%ELECTRON%" (
  echo [ERROR] Electron runtime not found.
  echo Run "npm install" in this folder first.
  pause
  exit /b 1
)

if not exist "dist\index.html" (
  echo [WARN] dist\index.html missing - building once...
  call npm run build
)

start "" "%ELECTRON%" .
exit /b 0
