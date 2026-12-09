#!/bin/bash
# Get the directory of this script
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "🚀 Uploading hotspot files to VPS server..."
rsync -avz --delete \
  --exclude '.git' \
  --exclude 'push_to_server.sh' \
  "$SCRIPT_DIR/" root@187.127.234.201:/opt/mk-server/hotspot/

echo "✅ Hotspot files successfully uploaded!"
