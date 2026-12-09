#!/usr/bin/env bash
# Packs MIKMAN Al Neelain + Control Center + 1 Base CHR into a single self-extracting .run file
# ready to copy to any Ubuntu PC or upload to GitHub Releases.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_FILE="$SCRIPT_DIR/MIKMAN-Al-Neelain-Ubuntu-Setup.run"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

echo "📦 Staging MIKMAN Al Neelain portable bundle..."
mkdir -p "$STAGE/server" "$STAGE/control-center"

cp -rf "$PROJECT_ROOT/server/dist" "$STAGE/server/"
cp -rf "$PROJECT_ROOT/server/public" "$STAGE/server/"
cp -rf "$PROJECT_ROOT/server/hotspot" "$STAGE/server/"
cp -f "$PROJECT_ROOT/server/package.json" "$STAGE/server/"
[ -f "$PROJECT_ROOT/server/package-lock.json" ] && cp -f "$PROJECT_ROOT/server/package-lock.json" "$STAGE/server/"
[ -f "$PROJECT_ROOT/server/.env" ] && cp -f "$PROJECT_ROOT/server/.env" "$STAGE/server/"
[ -f "$PROJECT_ROOT/server/upload_hotspot.py" ] && cp -f "$PROJECT_ROOT/server/upload_hotspot.py" "$STAGE/server/"

cp -rf "$SCRIPT_DIR/control-center/"* "$STAGE/control-center/"
rm -rf "$STAGE/control-center/__pycache__"
cp -f "$SCRIPT_DIR/install.sh" "$STAGE/"
cp -f "$SCRIPT_DIR/uninstall.sh" "$STAGE/"
cp -f "$SCRIPT_DIR/setup-nopasswd.sh" "$STAGE/"
cp -f "$SCRIPT_DIR/chr-base.qcow2" "$STAGE/"

echo "🗜️  Compressing payload..."
tar -czf "$STAGE/payload.tar.gz" -C "$STAGE" \
  server control-center install.sh uninstall.sh setup-nopasswd.sh chr-base.qcow2

echo "🔨 Building self-extracting installer: $OUT_FILE"
cat <<'HEADER' > "$OUT_FILE"
#!/usr/bin/env bash
set -euo pipefail
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT
ARCHIVE_LINE=$(awk '/^__ARCHIVE_BELOW__/ {print NR + 1; exit 0;}' "$0")
echo "📦 Extracting MIKMAN Al Neelain installer..."
tail -n +"$ARCHIVE_LINE" "$0" | tar -xz -C "$TMPDIR"
bash "$TMPDIR/install.sh" "$@"
exit 0
__ARCHIVE_BELOW__
HEADER

cat "$STAGE/payload.tar.gz" >> "$OUT_FILE"
chmod +x "$OUT_FILE"
ls -lh "$OUT_FILE"
echo "✅ Built single-file Ubuntu installer: $OUT_FILE"
