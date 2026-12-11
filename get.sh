#!/usr/bin/env bash
# MIKMAN Al Neelain — One-Line Installer & Updater (always fetches latest GitHub Release)
set -euo pipefail

URL="https://github.com/Faris-Hmd/mikman-demo/releases/latest/download/MIKMAN-Al-Neelain-Ubuntu-Setup.run"
TMP_RUN="/tmp/MIKMAN-Al-Neelain-Ubuntu-Setup.run"

echo "Downloading latest MIKMAN Al Neelain Ubuntu Installer..."
curl -fL --progress-bar "$URL" -o "$TMP_RUN"
chmod +x "$TMP_RUN"

# Run with /dev/tty so sudo/pkexec works cleanly even when piped from curl | bash
bash "$TMP_RUN" < /dev/tty
rm -f "$TMP_RUN"
