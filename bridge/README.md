ShareRoom Phone Bridge
======================

Share your iPhone screen in ShareRoom.

1. Unzip this folder anywhere (for example Documents) and double-click PhoneBridge.exe once.
   It runs quietly in the background. If Windows asks about the firewall, click Allow
   (your iPhone needs to reach this PC over Wi-Fi).
2. In ShareRoom, press Share > iPhone.
3. On your iPhone: Control Center > Screen Mirroring > "ShareRoom (your PC name)".

Your iPhone and the PC must be on the same Wi-Fi. After the first run, ShareRoom's
"Open Phone Bridge" button starts it for you.

Only the ShareRoom website can read the phone picture; other websites are refused.
To quit it, stop sharing your iPhone and end "PhoneBridge.exe" in Task Manager,
or just restart the PC.

How it works: PhoneBridge.exe runs UxPlay (an open-source AirPlay receiver, GPL-3.0,
https://github.com/FDH2/UxPlay, in the uxplay folder, with the small changes in
uxplay/uxplay-shareroom.patch). UxPlay re-encodes the phone's picture on your graphics card
and passes it and the sound to PhoneBridge on this PC only. PhoneBridge hands them to the
ShareRoom page, which shares them with your friends. Source: https://github.com/lennonhiew/shareroom
(bridge folder). The GStreamer and FFmpeg libraries in the uxplay folder are open source
(GPL/LGPL); their source is at https://github.com/msys2/MINGW-packages.
