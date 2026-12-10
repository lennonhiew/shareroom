#!/usr/bin/env bash
# Builds ShareRoom Phone Bridge into bridge/dist/ShareRoom-PhoneBridge.zip:
#   PhoneBridge.exe  (this folder's bridge.js packed into Node as a single exe)
#   uxplay/          (UxPlay AirPlay receiver + the GStreamer pieces it needs, from the portable MSYS2 in build/)
# Before running it, build UxPlay (https://github.com/FDH2/UxPlay, master) in build/UxPlay-master with
# uxplay-shareroom.patch applied, using MSYS2 UCRT64 in build/msys64 with these packages:
#   gcc cmake ninja pkgconf libplist openssl gstreamer gst-plugins-base gst-plugins-good gst-plugins-bad gst-libav
#   (cd build/UxPlay-master && patch -p1 < ../../uxplay-shareroom.patch && mkdir build && cd build && cmake .. -G Ninja && ninja)
# Then run this from Git Bash.
set -euo pipefail
cd "$(dirname "$0")"
OUT=dist/ShareRoom-PhoneBridge
MS=build/msys64/ucrt64
rm -rf dist && mkdir -p "$OUT/uxplay/gstreamer-1.0"

# 1. bridge.js -> PhoneBridge.exe (Node single executable application)
cat > build/sea-config.json <<'JSON'
{ "main": "bridge.js", "output": "build/sea-prep.blob", "disableExperimentalSEAWarning": true }
JSON
node --experimental-sea-config build/sea-config.json
cp "$(command -v node)" "$OUT/PhoneBridge.exe"
npx --yes postject@1.0.0-alpha.6 "$OUT/PhoneBridge.exe" NODE_SEA_BLOB build/sea-prep.blob \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 >/dev/null

# 2. uxplay.exe and only the GStreamer plugins its RTP-forwarding pipelines use
cp build/UxPlay-master/build/uxplay.exe "$OUT/uxplay/"
PLUGINS="coreelements app rtp udp libav audioconvert audioresample volume videoparsersbad d3d11 nvcodec mediafoundation"
for p in $PLUGINS; do
  f="$MS/lib/gstreamer-1.0/libgst$p.dll"; [ -f "$f" ] && cp "$f" "$OUT/uxplay/gstreamer-1.0/"
done
# 3. every DLL those need, found by walking their imports
need() { "$MS/bin/objdump.exe" -p "$1" 2>/dev/null | sed -n 's/^\s*DLL Name: //p'; }
declare -A seen
queue=("$OUT/uxplay/uxplay.exe" "$OUT"/uxplay/gstreamer-1.0/*.dll)
while [ ${#queue[@]} -gt 0 ]; do
  f="${queue[0]}"; queue=("${queue[@]:1}")
  for d in $(need "$f"); do
    [ -n "${seen[$d]:-}" ] && continue; seen[$d]=1
    if [ -f "$MS/bin/$d" ]; then cp "$MS/bin/$d" "$OUT/uxplay/"; queue+=("$MS/bin/$d"); fi
  done
done
cp build/UxPlay-master/LICENSE "$OUT/uxplay/LICENSE-UxPlay-GPL3.txt"
cp uxplay-shareroom.patch "$OUT/uxplay/"   # our changes to UxPlay's source (GPL-3.0)
cp README.md "$OUT/README.txt"
(cd dist && powershell.exe -NoProfile -Command "Compress-Archive -Path 'ShareRoom-PhoneBridge' -DestinationPath 'ShareRoom-PhoneBridge.zip' -Force")
du -sh "$OUT" dist/ShareRoom-PhoneBridge.zip
