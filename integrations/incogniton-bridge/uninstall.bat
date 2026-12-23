@echo off
echo Removing Incogniton Bridge auto-start...

REM Stop the bridge, and no other Node program
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 27842 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_.OwningProcess); if ($p.Name -eq 'node.exe' -and $p.CommandLine -like '*server.js*') { Stop-Process -Id $p.ProcessId -Force } }"

REM Remove startup shortcut
set STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup
del "%STARTUP%\IncognitonBridge.lnk" >nul 2>&1

REM Remove VBS launcher
del "%APPDATA%\incogniton-bridge-launcher.vbs" >nul 2>&1

echo Done. Incogniton Bridge has been removed.
pause
