INCOGNITON BRIDGE — Setup Guide
================================
This program lets your CRM (jellybean-crm.lovable.app)
launch Incogniton profiles with one click — automatically, no manual steps.

REQUIREMENTS
------------
- Windows 10 or 11
- Node.js installed (free download from https://nodejs.org — click the LTS button)
- Incogniton desktop app installed and logged in

SETUP (do this once per PC)
-----------------------------
1. Install Node.js from https://nodejs.org if not already installed
2. Double-click "install.bat" in this folder
3. Paste the JellyJar folder your profiles use when it asks. You find it at
   chrome://extensions > JellyJar > Details > "Loaded from".
   More than one folder is fine. Press Enter on an empty line when done.

The bridge will:
- Start automatically every time Windows boots
- Run silently in the background (no window)
- Let your CRM launch profiles with one click
- Let your CRM update JellyJar in those folders ("Update all profiles")

UPDATING THE BRIDGE
-------------------
Keep this folder where it is: Windows starts the bridge from here. Replace the
files in it, then double-click "install.bat" again. Your folders are remembered.

TO REMOVE
---------
Double-click "uninstall.bat"

TROUBLESHOOTING
---------------
- If Launch still doesn't work after installing, make sure Incogniton is open
- If you see a firewall popup, click "Allow"
- The bridge runs on port 27842 — make sure nothing else uses that port

SECURITY
--------
JellyJar updates are only accepted from:
https://jellybean-crm.lovable.app
Launching also works from the CRM's other lovable.app addresses.

Updates only go into the folders you added. The files they replace are kept in
%APPDATA%\incogniton-bridge\backup
