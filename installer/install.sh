#!/usr/bin/env bash
# MIKMAN Al Neelain — One-Click Ubuntu Installer
# Installs QEMU/KVM, virt-manager, WinBox 4 Linux, MIKMAN Server, Base CHR, and Control Center GUI.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="/opt/mikman-al-neelain"
REAL_USER="${SUDO_USER:-$USER}"
REAL_HOME="$(getent passwd "$REAL_USER" | cut -d: -f6)"
# Optional: set CHR_RELEASE_URL to your GitHub Release download URL when distributing without bundled qcow2
CHR_RELEASE_URL="${CHR_RELEASE_URL:-}"

if [ "$(id -u)" -ne 0 ]; then
  echo "🔐 Elevating to root..."
  if command -v pkexec >/dev/null 2>&1 && [ -n "${DISPLAY:-}" ]; then
    exec pkexec env DISPLAY="$DISPLAY" XAUTHORITY="${XAUTHORITY:-}" CHR_RELEASE_URL="$CHR_RELEASE_URL" bash "$0" "$@"
  else
    exec sudo -E bash "$0" "$@"
  fi
fi

echo "================================================================"
echo "🎓 MIKMAN Al Neelain — One-Click Ubuntu Installer"
echo "================================================================"

echo ""
echo "[1/7] Installing QEMU/KVM, virt-manager, Node.js, hostapd & GUI libs..."
apt-get update -qq
WEBKIT_PKG="gir1.2-webkit2-4.1"
apt-cache show "$WEBKIT_PKG" >/dev/null 2>&1 || WEBKIT_PKG="gir1.2-webkit2-4.0"

DEBIAN_FRONTEND=noninteractive apt-get install -y \
  qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients \
  virtinst virt-manager bridge-utils hostapd iw \
  nodejs npm python3 python3-gi "$WEBKIT_PKG" python3-paramiko python3-pexpect \
  curl unzip sqlite3

echo ""
echo "[2/7] Enabling libvirtd & adding $REAL_USER to libvirt/kvm groups..."
systemctl unmask libvirtd libvirtd.socket libvirtd-ro.socket libvirtd-admin.socket 2>/dev/null || true
systemctl enable --now libvirtd
usermod -aG libvirt,kvm "$REAL_USER" || true
[ -f "$SCRIPT_DIR/setup-nopasswd.sh" ] && bash "$SCRIPT_DIR/setup-nopasswd.sh" || true

echo ""
echo "[3/7] Configuring virtual networks (mikman-mgmt 192.168.56.1/24 & mikman-ap)..."
virsh net-autostart default 2>/dev/null || true
virsh net-start default 2>/dev/null || true

if ! virsh net-info mikman-mgmt >/dev/null 2>&1; then
  cat <<'EOF' > /tmp/mikman-mgmt.xml
<network>
  <name>mikman-mgmt</name>
  <bridge name='virbr-mikman' stp='on' delay='0'/>
  <ip address='192.168.56.1' netmask='255.255.255.0'>
    <dhcp>
      <range start='192.168.56.150' end='192.168.56.200'/>
      <host mac='52:54:00:56:00:01' name='Neelain-CHR-Main' ip='192.168.56.101'/>
      <host mac='52:54:00:56:00:02' name='CHR-1' ip='192.168.56.102'/>
      <host mac='52:54:00:56:00:03' name='CHR-2' ip='192.168.56.103'/>
      <host mac='52:54:00:56:00:04' name='CHR-3' ip='192.168.56.104'/>
      <host mac='52:54:00:56:00:05' name='CHR-4' ip='192.168.56.105'/>
      <host mac='52:54:00:56:00:06' name='CHR-5' ip='192.168.56.106'/>
      <host mac='52:54:00:56:00:07' name='CHR-6' ip='192.168.56.107'/>
      <host mac='52:54:00:56:00:08' name='CHR-7' ip='192.168.56.108'/>
      <host mac='52:54:00:56:00:09' name='CHR-8' ip='192.168.56.109'/>
      <host mac='52:54:00:56:00:0a' name='CHR-9' ip='192.168.56.110'/>
    </dhcp>
  </ip>
</network>
EOF
  virsh net-define /tmp/mikman-mgmt.xml
fi
virsh net-autostart mikman-mgmt
virsh net-start mikman-mgmt 2>/dev/null || true

if ! virsh net-info mikman-ap >/dev/null 2>&1; then
  cat <<'EOF' > /tmp/mikman-ap.xml
<network>
  <name>mikman-ap</name>
  <bridge name='virbr-ap' stp='on' delay='0'/>
</network>
EOF
  virsh net-define /tmp/mikman-ap.xml
fi
virsh net-autostart mikman-ap
virsh net-start mikman-ap 2>/dev/null || true

echo ""
echo "[4/7] Installing MIKMAN Al Neelain app & Control Center to $INSTALL_DIR..."
mkdir -p "$INSTALL_DIR/bin" "$INSTALL_DIR/server" "$INSTALL_DIR/control-center"

# Locate server files (either inside bundle or parent project dir)
SRC_SERVER=""
if [ -d "$SCRIPT_DIR/server" ]; then
  SRC_SERVER="$SCRIPT_DIR/server"
elif [ -d "$SCRIPT_DIR/../server" ]; then
  SRC_SERVER="$SCRIPT_DIR/../server"
fi

if [ -n "$SRC_SERVER" ]; then
  cp -rf "$SRC_SERVER/dist" "$INSTALL_DIR/server/"
  cp -rf "$SRC_SERVER/public" "$INSTALL_DIR/server/"
  cp -rf "$SRC_SERVER/hotspot" "$INSTALL_DIR/server/"
  cp -f "$SRC_SERVER/package.json" "$INSTALL_DIR/server/"
  [ -f "$SRC_SERVER/package-lock.json" ] && cp -f "$SRC_SERVER/package-lock.json" "$INSTALL_DIR/server/"
  [ -f "$SRC_SERVER/.env" ] && cp -f "$SRC_SERVER/.env" "$INSTALL_DIR/server/"
  [ -f "$SRC_SERVER/upload_hotspot.py" ] && cp -f "$SRC_SERVER/upload_hotspot.py" "$INSTALL_DIR/server/"
  mkdir -p "$INSTALL_DIR/server/data"
  [ -f "$SRC_SERVER/data/demo.db" ] && [ ! -f "$INSTALL_DIR/server/data/demo.db" ] && cp -f "$SRC_SERVER/data/demo.db" "$INSTALL_DIR/server/data/"
  echo "   Installing Node.js production dependencies..."
  (cd "$INSTALL_DIR/server" && npm ci --omit=dev 2>/dev/null || npm install --omit=dev)
fi

cp -rf "$SCRIPT_DIR/control-center/"* "$INSTALL_DIR/control-center/"
chmod +x "$INSTALL_DIR/control-center/app.py"
cp -f "$SCRIPT_DIR/uninstall.sh" "$INSTALL_DIR/uninstall.sh"
chmod +x "$INSTALL_DIR/uninstall.sh"

echo ""
echo "[5/7] Installing Base MikroTik CHR image..."
if [ -f "$SCRIPT_DIR/chr-base.qcow2" ]; then
  cp -f "$SCRIPT_DIR/chr-base.qcow2" "$INSTALL_DIR/chr-base.qcow2"
elif [ -n "$CHR_RELEASE_URL" ]; then
  echo "   Downloading base CHR image from GitHub Release..."
  curl -fL "$CHR_RELEASE_URL" -o "$INSTALL_DIR/chr-base.qcow2"
else
  echo "   ⚠️ chr-base.qcow2 not bundled and CHR_RELEASE_URL not set."
fi

echo ""
echo "[6/7] Checking for MikroTik WinBox 4 (Native Linux)..."
if [ -x "$INSTALL_DIR/bin/WinBox" ] || [ -x "$REAL_HOME/WinBox4/WinBox" ] || [ -x /snap/bin/winbox4.winbox ] || [ -x /snap/bin/winbox4 ] || [ -x /snap/bin/winbox ] || command -v WinBox >/dev/null 2>&1 || command -v winbox >/dev/null 2>&1; then
  echo "   ✅ WinBox is already installed on this system — skipping download."
else
  WINBOX_VER="$(curl -fsSL https://download.mikrotik.com/routeros/winbox/LATEST.4 2>/dev/null | tr -d '[:space:]' || true)"
  if [ -n "$WINBOX_VER" ]; then
    TMP_ZIP="/tmp/WinBox_${WINBOX_VER}_Linux.zip"
    if curl -fsSL "https://download.mikrotik.com/routeros/winbox/${WINBOX_VER}/WinBox_Linux.zip" -o "$TMP_ZIP"; then
      unzip -o -j "$TMP_ZIP" "*WinBox" -d "$INSTALL_DIR/bin/" 2>/dev/null || unzip -o "$TMP_ZIP" -d "$INSTALL_DIR/bin/"
      chmod +x "$INSTALL_DIR/bin/WinBox" 2>/dev/null || true
      rm -f "$TMP_ZIP"
      cat <<EOF > /usr/share/applications/mikrotik-winbox.desktop
[Desktop Entry]
Name=MikroTik WinBox
Comment=Official MikroTik RouterOS GUI
Exec=$INSTALL_DIR/bin/WinBox
Type=Application
Categories=Network;
EOF
      echo "   ✅ WinBox $WINBOX_VER installed to $INSTALL_DIR/bin/WinBox"
    fi
  else
    echo "   ⚠️ Skipped WinBox download (no internet) — you can download it later inside Control Center."
  fi
fi

echo ""
echo "[7/7] Creating Desktop & App Menu shortcuts..."
chown -R "$REAL_USER:$REAL_USER" "$INSTALL_DIR"

DESKTOP_ENTRY="[Desktop Entry]
Name=MIKMAN Al Neelain Control Center
Comment=Manage MIKMAN Server, QEMU/KVM CHRs, Wi-Fi Hotspot AP & WinBox
Exec=python3 $INSTALL_DIR/control-center/app.py
Icon=$INSTALL_DIR/control-center/neelain-crest.png
StartupWMClass=mikman-control-center
Terminal=false
Type=Application
Categories=Network;System;Education;
"

echo "$DESKTOP_ENTRY" > /usr/share/applications/mikman-control-center.desktop
if [ -d "$REAL_HOME/Desktop" ]; then
  echo "$DESKTOP_ENTRY" > "$REAL_HOME/Desktop/MIKMAN-Control-Center.desktop"
  chown "$REAL_USER:$REAL_USER" "$REAL_HOME/Desktop/MIKMAN-Control-Center.desktop"
  chmod +x "$REAL_HOME/Desktop/MIKMAN-Control-Center.desktop"
fi

echo ""
echo "================================================================"
echo "✅ Installation Complete!"
echo "   Open 'MIKMAN Al Neelain Control Center' from your Desktop"
echo "   or run: python3 $INSTALL_DIR/control-center/app.py"
echo "================================================================"

if [ -n "${DISPLAY:-}" ]; then
  echo "🚀 Launching MIKMAN Al Neelain Control Center..."
  sudo -u "$REAL_USER" DISPLAY="$DISPLAY" XAUTHORITY="${XAUTHORITY:-$REAL_HOME/.Xauthority}" \
    nohup python3 "$INSTALL_DIR/control-center/app.py" >/dev/null 2>&1 &
fi
