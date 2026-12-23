@echo off
setlocal EnableDelayedExpansion
echo ============================================
echo  Incogniton Bridge - Auto-Start Installer
echo ============================================
echo.

REM Get the folder where this bat file lives
set "BRIDGE_DIR=%~dp0"
if "%BRIDGE_DIR:~-1%"=="\" set "BRIDGE_DIR=%BRIDGE_DIR:~0,-1%"

echo Bridge folder: %BRIDGE_DIR%
echo.

REM Check if server.js exists
if not exist "%BRIDGE_DIR%\server.js" (
    echo ERROR: server.js not found in "%BRIDGE_DIR%"
    echo Make sure install.bat and server.js are in the same folder.
    pause
    exit /b 1
)

for /f "delims=" %%I in ('where node 2^>nul') do (
    if not defined NODE_EXE set "NODE_EXE=%%I"
)
if not defined NODE_EXE (
    echo Node not in PATH, checking common install locations...
    if exist "C:\Program Files\nodejs\node.exe" (
        set "NODE_EXE=C:\Program Files\nodejs\node.exe"
    ) else if exist "C:\Program Files (x86)\nodejs\node.exe" (
        set "NODE_EXE=C:\Program Files (x86)\nodejs\node.exe"
    ) else if exist "C:\nvm4w\nodejs\node.exe" (
        set "NODE_EXE=C:\nvm4w\nodejs\node.exe"
    ) else (
        echo ERROR: Could not find node.exe
        echo Please install Node.js from https://nodejs.org
        pause
        exit /b 1
    )
)

echo Node.js found at: %NODE_EXE%
echo Setting up auto-start...
echo.

REM Stop the bridge that is running now, and only that
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 27842 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_.OwningProcess); if ($p.Name -eq 'node.exe' -and $p.CommandLine -like '*server.js*') { Stop-Process -Id $p.ProcessId -Force } }"

"%NODE_EXE%" "%BRIDGE_DIR%\setup.js"
echo.

REM Create a VBScript launcher (runs silently, no black window)
set "VBS_PATH=%APPDATA%\incogniton-bridge-launcher.vbs"
(
echo Set WshShell = CreateObject("WScript.Shell"^)
echo WshShell.Run """%NODE_EXE%"" """ ^& "%BRIDGE_DIR%" ^& "\server.js""", 0, False
) > "%VBS_PATH%"

REM Add to Windows startup folder so it runs on every boot
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "SHORTCUT=%STARTUP%\IncognitonBridge.lnk"

powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('%SHORTCUT%'); $s.TargetPath = 'wscript.exe'; $s.Arguments = '\"%VBS_PATH%\"'; $s.Description = 'Incogniton Bridge'; $s.Save()"

echo Auto-start configured.
echo.

REM Start bridge RIGHT NOW directly
echo Starting bridge now...
wscript "%VBS_PATH%"
timeout /t 3 /nobreak >nul

REM Test if it started
curl -s http://127.0.0.1:27842/ping >nul 2>&1
if errorlevel 1 (
    echo.
    echo WARNING: Bridge started but ping test failed.
    echo This may be a Windows Firewall issue - if a popup appears, click Allow.
    echo Try clicking Launch in your CRM now anyway.
) else (
    echo Bridge is running and responding!
)

echo.
echo ============================================
echo  DONE! Incogniton Bridge is now running.
echo  It will auto-start every time Windows boots.
echo  You can close this window.
echo ============================================
pause
