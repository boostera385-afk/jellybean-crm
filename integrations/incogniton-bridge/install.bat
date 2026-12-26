@echo off
setlocal EnableDelayedExpansion
title Incogniton Bridge
echo ============================================
echo  Incogniton Bridge - Setup
echo ============================================
echo.

set "SOURCE=%~dp0"
if "%SOURCE:~-1%"=="\" set "SOURCE=%SOURCE:~0,-1%"
set "ROOT=%APPDATA%\incogniton-bridge"

if not exist "%SOURCE%\server.js" (
    echo ERROR: server.js not found in "%SOURCE%"
    echo Unzip the whole download first, then run install.bat from that folder.
    pause
    exit /b 1
)

REM - Node.js: use it, or install it
call :find_node
if not defined NODE_EXE (
    echo Node.js is not on this PC. Installing it...
    winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements
    call :find_node
)
if not defined NODE_EXE (
    echo ERROR: Node.js could not be installed. Get it from https://nodejs.org, then run this again.
    pause
    exit /b 1
)
"%NODE_EXE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 (
    echo ERROR: Node.js on this PC is too old. Install the LTS version from https://nodejs.org,
    echo then run this again.
    pause
    exit /b 1
)
echo Node.js: %NODE_EXE%

REM - Stop the Bridge that is running now, and only that
powershell -NoProfile -Command "$self = '*incogniton-bridge*supervisor.js*'; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like $self } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Get-NetTCPConnection -LocalPort 27842 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_.OwningProcess); if ($p.Name -eq 'node.exe' -and $p.CommandLine -like '*server.js*') { Stop-Process -Id $p.ProcessId -Force } }"

REM - Copy the program to its own folder. The download can be deleted afterwards
if not exist "%ROOT%\app" mkdir "%ROOT%\app"
copy /y "%SOURCE%\*.js" "%ROOT%\app\" >nul
if errorlevel 1 (
    echo ERROR: Could not copy the files to "%ROOT%".
    pause
    exit /b 1
)
copy /y "%SOURCE%\package.json" "%ROOT%\app\" >nul
copy /y "%SOURCE%\supervisor.js" "%ROOT%\supervisor.js" >nul

"%NODE_EXE%" "%ROOT%\app\setup.js" "%~1"
if errorlevel 1 echo WARNING: Some JellyJar folders could not be updated. See the setup output above.
echo.

REM - Start with Windows, without a window
set "VBS_PATH=%APPDATA%\incogniton-bridge-launcher.vbs"
(
echo Set WshShell = CreateObject("WScript.Shell"^)
echo WshShell.Run """%NODE_EXE%"" ""%ROOT%\supervisor.js""", 0, False
) > "%VBS_PATH%"
set "SHORTCUT=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\IncognitonBridge.lnk"
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut($env:SHORTCUT); $s.TargetPath = 'wscript.exe'; $s.Arguments = [char]34 + $env:VBS_PATH + [char]34; $s.Description = 'Incogniton Bridge'; $s.Save()"

echo Starting the Bridge...
wscript "%VBS_PATH%"
"%SystemRoot%\System32\timeout.exe" /t 4 /nobreak >nul
curl -s http://127.0.0.1:27842/ping >nul 2>&1
if errorlevel 1 (
    echo WARNING: The Bridge did not answer yet. If Windows asks, press Allow.
) else (
    echo The Bridge is running, and starts with Windows.
)
echo.
echo ============================================
echo  DONE. Last step, in the CRM on this PC:
echo  Browser Profiles - Auto Run - Connect this PC
echo ============================================
pause
exit /b 0

:find_node
set "NODE_EXE="
for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "C:\nvm4w\nodejs\node.exe" set "NODE_EXE=C:\nvm4w\nodejs\node.exe"
exit /b 0
