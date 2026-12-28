INCOGNITON BRIDGE 2 - Setup Guide
=================================
This program lets the CRM (jellybean-crm.lovable.app) open, run, check and
close Incogniton profiles by itself.

SETUP (once per PC)
-------------------
You need Windows 10 or 11 and Incogniton (4.9 or newer), logged in with the
team's account. Enable the local API and
Allow browser remote control in Incogniton Settings > Automation.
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
- finds the JellyJar folders used by Incogniton and brings older copies up to
  the newest version available from those folders or the CRM
- keeps the PC awake during a run, and during the working hours of its plan
- brings JellyJar into every profile it opens, from its own copy in
  C:\ProgramData\JellyBean\JellyJar. Do not move or delete that folder. An
  older copy in a profile sends its waiting posts and does not search
- opens the next profile while the last one is still connecting (two at a time)
- starts the next group when the last one has no waiting profile left
- tries again by itself after a pause: after 15 minutes, or at least an hour when
  Nextdoor limited profiles, up to 3 times. Then it asks a person
- opens as many profiles as there is memory for, by what a profile really uses
- leaves out a profile that is open on another PC. One that is open on this PC is
  tried once more at the end of its group
A profile you launch in the CRM gets the same JellyJar copy and its name. It does
not start a search. If you see two JellyJar icons there, use only the newer one.

TO REMOVE
---------
Double-click "uninstall.bat". An admin can also switch a PC off in the CRM:
Auto Run > the settings button of the PC > Disconnect.

TROUBLESHOOTING
---------------
- The PC shows "Offline" in the CRM: is it on and online? Then run install.bat
  again.
- The CRM says the Bridge does not start with Windows: open Task Manager >
  Startup apps and enable IncognitonBridge.
- "The proxy does not work": Incogniton could not connect to that profile's
  proxy. Check or replace the proxy in Incogniton, then press Try again.
- If Windows shows a firewall question, press "Allow".
- The Bridge uses port 27842. Nothing else may use it.
- Open Run log in the CRM for each profile's launch, JellyJar connection and
  scraping events. On the PC, the Bridge also writes bridge.log under
  %APPDATA%\incogniton-bridge.
- If you use the Auto Run PC Update download, stop the current Auto Run and
  close its browsers. Unzip the entire download and run Update Auto Run.bat.
  The setup updates the extension files in place and keeps each profile's
  settings, saved posts, and queued posts.

SECURITY
--------
Only https://jellybean-crm.lovable.app can connect this PC or send it files, and
files must match the CRM's fingerprint. The PC has its own key, kept in
%APPDATA%\incogniton-bridge. Replaced JellyJar files are kept in its "backup"
folder. Launching also works from the CRM's other lovable.app addresses.
