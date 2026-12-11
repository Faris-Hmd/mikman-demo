#!/usr/bin/env bash
# Configures passwordless libvirt & MIKMAN Control Center actions (no repeated password prompts).
set -euo pipefail

REAL_USER="${SUDO_USER:-$USER}"
if [ "$(id -u)" -ne 0 ]; then
  exec sudo bash "$0" "$@"
fi

# 1. Polkit rule so user & libvirt group can manage VMs without password immediately (even before re-login)
mkdir -p /etc/polkit-1/rules.d
cat <<EOF > /etc/polkit-1/rules.d/50-mikman-libvirt.rules
polkit.addRule(function(action, subject) {
    if (action.id == "org.libvirt.unix.manage" && (subject.isInGroup("libvirt") || subject.user == "$REAL_USER")) {
        return polkit.Result.YES;
    }
});
EOF

# 1b. Keep Ubuntu's default auth_unix_rw = "none" (never trigger hanging polkit TTY prompts in virsh)
if [ -f /etc/libvirt/libvirtd.conf ]; then
  sed -i '/^unix_sock_rw_perms/d; /^auth_unix_rw/d' /etc/libvirt/libvirtd.conf
  printf '\nauth_unix_rw = "none"\n' >> /etc/libvirt/libvirtd.conf
  systemctl restart libvirtd.socket libvirtd 2>/dev/null || true
fi

# 1c. Grant immediate socket access for the current pre-logout desktop session
for sock in /run/libvirt/libvirt-sock /var/run/libvirt/libvirt-sock; do
  if [ -S "$sock" ]; then
    chmod 666 "$sock" 2>/dev/null || true
  fi
done

# 2. Dedicated helper wrapper for Control Center tasks
cat <<'EOF' > /usr/local/bin/mikman-priv-run
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = "--check" ]; then
  exit 0
fi
SCRIPT="${1:-}"
case "$SCRIPT" in
  /tmp/mikman-priv/task-*.sh|/tmp/mikman-priv-[0-9]*/task-*.sh)
    exec /usr/bin/bash "$SCRIPT"
    ;;
  *)
    echo "Refused: invalid task path" >&2
    exit 1
    ;;
esac
EOF
chmod 755 /usr/local/bin/mikman-priv-run

# 3. Scoped sudoers rule for this helper only
cat <<EOF > /etc/sudoers.d/mikman-control-center
%libvirt ALL=(root) NOPASSWD: /usr/local/bin/mikman-priv-run
$REAL_USER ALL=(root) NOPASSWD: /usr/local/bin/mikman-priv-run
EOF
chmod 440 /etc/sudoers.d/mikman-control-center
visudo -cf /etc/sudoers.d/mikman-control-center

# 4. Prevent libvirt-guests from hanging Ubuntu shutdown for 120s on CHR VMs
if [ -f /etc/default/libvirt-guests ]; then
  sed -i '/^ON_BOOT=/d; /^SHUTDOWN_TIMEOUT=/d' /etc/default/libvirt-guests
  printf '\nON_BOOT=ignore\nSHUTDOWN_TIMEOUT=3\n' >> /etc/default/libvirt-guests
fi

# 5. Cleanly stop hostapd, br0, and MIKMAN CHRs on system shutdown/reboot
cat <<'EOF' > /etc/systemd/system/mikman-shutdown-cleanup.service
[Unit]
Description=MIKMAN Al Neelain fast shutdown cleanup (hostapd, br0, CHRs)
DefaultDependencies=no
Before=shutdown.target reboot.target halt.target libvirt-guests.service

[Service]
Type=oneshot
ExecStart=/usr/bin/bash -c 'pkill -f "[d]ist/server.js" 2>/dev/null || true; pkill -x hostapd 2>/dev/null || true; ip link set br0 down 2>/dev/null || true; ip link delete br0 type bridge 2>/dev/null || true; for vm in $(virsh list --name 2>/dev/null | grep -E "^(Neelain-CHR|CHR-)"); do virsh destroy "$vm" 2>/dev/null || true; done'

[Install]
WantedBy=halt.target reboot.target shutdown.target
EOF
systemctl daemon-reload 2>/dev/null || true
systemctl enable mikman-shutdown-cleanup.service 2>/dev/null || true

echo "✅ Passwordless MIKMAN Control Center actions enabled for $REAL_USER!"
