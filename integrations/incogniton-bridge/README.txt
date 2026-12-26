INCOGNITON BRIDGE 2 - Setup Guide
=================================
This program lets the CRM (jellybean-crm.lovable.app) open, run, check and
close Incogniton profiles by itself.

SETUP (once per PC)
-------------------
You need Windows 10 or 11 and Incogniton, logged in.
1. Unzip the whole download, then double-click "install.bat".
   It installs Node.js if needed and finds the JellyJar folder by itself. Only
   if it is not sure does it ask: use the folder shown at
   chrome://extensions > JellyJar > Details > "Loaded from".
2. In the CRM on this PC, open Browser Profiles > Auto Run, type a name for the
   PC and press "Connect". An admin does this.
You can delete the download afterwards.

FROM THEN ON THE BRIDGE
-----------------------
- starts with Windows, without a window, and restarts itself after a crash
- starts Incogniton when it is needed
- keeps itself and JellyJar up to date, while no profile of a run is open
- keeps the PC awake during a run, and during the working hours of its plan
JellyJar must be loaded once in every profile. The Bridge can't do that part.

TO REMOVE
---------
Double-click "uninstall.bat". An admin can also switch a PC off in the CRM:
Auto Run > the settings button of the PC > Disconnect.

TROUBLESHOOTING
---------------
- The PC shows "Offline" in the CRM: is it on and online? Then run install.bat
  again.
- If Windows shows a firewall question, press "Allow".
- The Bridge uses port 27842. Nothing else may use it.

SECURITY
--------
Only https://jellybean-crm.lovable.app can connect this PC or send it files, and
files must match the CRM's fingerprint. The PC has its own key, kept in
%APPDATA%\incogniton-bridge. Replaced JellyJar files are kept in its "backup"
folder. Launching also works from the CRM's other lovable.app addresses.
