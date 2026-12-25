@echo off
echo Removing the Incogniton Bridge...

REM Stop the Bridge, and no other Node program
powershell -NoProfile -Command "$self = '*incogniton-bridge*supervisor.js*'; Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like $self } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Get-NetTCPConnection -LocalPort 27842 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_.OwningProcess); if ($p.Name -eq 'node.exe' -and $p.CommandLine -like '*server.js*') { Stop-Process -Id $p.ProcessId -Force } }"

del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\IncognitonBridge.lnk" >nul 2>&1
del "%APPDATA%\incogniton-bridge-launcher.vbs" >nul 2>&1

REM The program, this PC's key and its run. The JellyJar backups stay.
if exist "%APPDATA%\incogniton-bridge\app" rmdir /s /q "%APPDATA%\incogniton-bridge\app"
for %%F in (supervisor.js config.json run.json) do del "%APPDATA%\incogniton-bridge\%%F" >nul 2>&1

echo Done. Also press Disconnect for this PC in the CRM (Browser Profiles - Auto Run).
pause
