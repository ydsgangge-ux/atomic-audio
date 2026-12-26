@echo off
setlocal
rem Atomic Audio wallpaper mode launcher (window embedded behind desktop icons)
cd /d "%~dp0"
set "ELECTRON=node_modules\electron\dist\electron.exe"
if not exist "%ELECTRON%" goto noelectron
if not exist "dist\index.html" call npm run build
start "" "%ELECTRON%" . --wallpaper
exit /b 0
:noelectron
echo [ERROR] Electron runtime not found. Run "npm install" in this folder first.
pause
exit /b 1
