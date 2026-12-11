#!/usr/bin/env bash
# MIKMAN Al Neelain — Complete Clean Uninstaller
# Removes all MIKMAN CHRs, virtual networks, hostapd config, WinBox, app files,
# desktop icons, passwordless sudo/polkit rules, and restores NetworkManager/libvirt defaults.
set -euo pipefail

INSTALL_DIR="/opt/mikman-al-neelain"
REAL_USER="${SUDO_USER:-$USER}"
REAL_HOME="$(getent passwd "$REAL_USER" | cut -d: -f6)"
AUTO_YES=false
PURGE_PKGS=false

for arg in "$@"; do
  case "$arg" in
    --yes|-y) AUTO_YES=true ;;
    --purge-packages) PURGE_PKGS=true ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  exec sudo bash "$0" "$@"
fi

if [ "$AUTO_YES" = false ]; then
  echo "This will completely remove MIKMAN Al Neelain, all CHR VMs, virtual networks, hostapd config, passwordless rules, and $INSTALL_DIR."
  read -r -p "Continue? [y/N] " ans
  [[ "$ans" =~ ^[Yy]$ ]] || exit 0
fi

echo "[1/7] Stopping MIKMAN server, hostapd & restoring Wi-Fi adapter to NetworkManager..."
pkill -f "[d]ist/server.js" 2>/dev/null || true
pkill -x hostapd 2>/dev/null || true
if [ -f /etc/hostapd/chr-hotspot.conf ]; then
  WIFI_IF=$(awk -F= '/^interface=/ {print $2; exit}' /etc/hostapd/chr-hotspot.conf 2>/dev/null || true)
  if [ -n "$WIFI_IF" ]; then
    ip link set "$WIFI_IF" nomaster 2>/dev/null || true
    nmcli dev set "$WIFI_IF" managed yes 2>/dev/null || true
  fi
  rm -f /etc/hostapd/chr-hotspot.conf
fi

echo "[2/7] Removing MIKMAN CHR virtual machines & disk images..."
if command -v virsh >/dev/null 2>&1; then
  for vm in $(virsh list --all --name | grep -E '^(Neelain-CHR|CHR-)' || true); do
    echo "   Removing VM: $vm"
    virsh destroy "$vm" 2>/dev/null || true
    virsh undefine "$vm" --remove-all-storage 2>/dev/null || virsh undefine "$vm" 2>/dev/null || true
  done
  rm -f /var/lib/libvirt/images/neelain-chr*.qcow2 /var/lib/libvirt/images/chr-*.qcow2

  echo "[3/7] Removing MIKMAN libvirt virtual networks..."
  for net in mikman-mgmt mikman-ap wifi-hotspot-br0; do
    virsh net-destroy "$net" 2>/dev/null || true
    virsh net-undefine "$net" 2>/dev/null || true
  done
fi

echo "[4/7] Cleaning up br0 bridge & temp files..."
ip link set br0 down 2>/dev/null || true
ip link delete br0 type bridge 2>/dev/null || true
rm -rf /tmp/mikman-priv /tmp/mikman-priv-* /tmp/mikman-mgmt.xml /tmp/mikman-ap.xml /tmp/wifi-hotspot-br0.xml

echo "[5/7] Removing passwordless sudo, polkit rules & libvirt socket tweaks..."
rm -f /usr/local/bin/mikman-priv-run
rm -f /etc/sudoers.d/mikman-control-center
rm -f /etc/polkit-1/rules.d/50-mikman-libvirt.rules
systemctl disable mikman-shutdown-cleanup.service 2>/dev/null || true
rm -f /etc/systemd/system/mikman-shutdown-cleanup.service
systemctl daemon-reload 2>/dev/null || true
if [ -f /etc/libvirt/libvirtd.conf ]; then
  sed -i '/^unix_sock_rw_perms = "0777"/d' /etc/libvirt/libvirtd.conf
fi
if [ -S /run/libvirt/libvirt-sock ]; then
  chmod 660 /run/libvirt/libvirt-sock 2>/dev/null || true
fi

echo "[6/7] Removing installed files, WinBox & Desktop/App Menu shortcuts..."
rm -rf "$INSTALL_DIR"
rm -f /usr/share/applications/mikman-control-center.desktop
rm -f /usr/share/applications/mikrotik-winbox.desktop
rm -f "$REAL_HOME/Desktop/MIKMAN-Control-Center.desktop"
rm -f "$REAL_HOME/.local/share/applications/mikman-control-center.desktop"
rm -f "$REAL_HOME/.local/bin/WinBox"
rm -f "$REAL_HOME/.local/share/applications/mikrotik-winbox.desktop"
sudo -u "$REAL_USER" update-desktop-database "$REAL_HOME/.local/share/applications" 2>/dev/null || true

if [ "$PURGE_PKGS" = true ]; then
  echo "[7/7] Purging QEMU/KVM, virt-manager & hostapd packages..."
  gpasswd -d "$REAL_USER" libvirt 2>/dev/null || true
  DEBIAN_FRONTEND=noninteractive apt-get purge -y \
    virt-manager virtinst qemu-system-x86 qemu-utils \
    libvirt-daemon-system libvirt-clients hostapd || true
  DEBIAN_FRONTEND=noninteractive apt-get autoremove -y || true
else
  echo "[7/7] Keeping system QEMU/KVM packages (check 'Also remove packages' or pass --purge-packages to remove them)."
fi

echo "✅ MIKMAN Al Neelain has been completely uninstalled."
