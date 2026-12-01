#!/bin/sh
# Serves the app on your Wi-Fi so your phone can open it.
cd "$(dirname "$0")"
HOST="$(scutil --get LocalHostName 2>/dev/null).local"
IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1)
echo "On this computer:  http://localhost:8000"
echo "On your phone:     http://$HOST:8000   (same Wi-Fi — bookmark this one)"
echo "  fallback:        http://$IP:8000     (your collection is saved per-address, so stick to one)"
python3 -m http.server 8000
