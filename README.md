# MIKMAN Al Neelain — Portable Ubuntu Lab & Demo

A completely self-contained, local graduation-project edition of **MIKMAN** branded for **Al Neelain University** (`MIKMAN Al Neelain`). It bundles the Express API, React web dashboard, SQLite local database, **Academic Campus Tools**, a **native Ubuntu Control Center GUI**, and a **single-base QEMU/KVM MikroTik CHR lab** — with zero cloud dependencies and zero reboot required on Ubuntu.

---

## One-Command Install & Update (Ubuntu)

Run on any Ubuntu Desktop (22.04 / 24.04 / 26.04) — **also re-run anytime to update to the latest version**:

```bash
curl -fsSL https://raw.githubusercontent.com/Faris-Hmd/mikman-demo/main/get.sh | bash
```

*(Prefer a manual download? Grab the latest installer directly from [GitHub Releases](https://github.com/Faris-Hmd/mikman-demo/releases/latest).)*

The installer automatically sets up:
- **QEMU/KVM + `libvirt` + `virt-manager`** (uses Ubuntu's signed kernel KVM — zero reboot even with Secure Boot enabled)
- **Virtual Networks** (`mikman-mgmt` on `192.168.56.1/24`, `mikman-ap`, and `default` NAT for internet)
- **MIKMAN Al Neelain Server & Dashboard** on `http://localhost:3001` (default login: `admin` / `admin`)
- **Official MikroTik WinBox 4 (Native Linux)** (skips download if already installed)
- **MIKMAN Al Neelain Control Center** icon in your Ubuntu Apps Drawer & Desktop

---

## Key Features

### MIKMAN Al Neelain Control Center (Native Desktop App)
- **Live State Monitoring:** Always reflects the real-time state of the MIKMAN server, every CHR VM, and the Hotspot AP bridge.
- **1-Click Multi-CHR Cloning:** Deploy `1`, `2`, `3`, or `5` MikroTik CHRs from a single compressed base image (`chr-base.qcow2`). Each clone automatically receives 3 adapters (Management, Hotspot AP, WAN NAT), a unique RouterOS Identity (`CHR-1`, `CHR-2`…), and a static management IP (`192.168.56.101+`).
- **Flexible Wi-Fi / AP Bridge:** Auto-detects AP-capable USB Wi-Fi dongles (`hostapd` + `br0`) or external Ethernet AP ports, auto-sets a clean SSID (`Neelain-<ID>`), and syncs the Hotspot portal brand automatically.
- **Light & Dark Mode + Responsive Layout:** Clean native desktop UI that adapts to narrow split-screen windows for live presentations.
- **Clean Uninstall:** One-click removal of all CHRs, virtual networks, `hostapd` config, passwordless rules, app files, and shortcuts.

### Academic Campus Tools (in MIKMAN Web UI)
- **Smart Wi-Fi Attendance:** Snapshots active Hotspot sessions & DHCP hostnames into local SQLite with history and CSV export.
- **Scrolling Campus Announcement Ticker:** Live marquee banner automatically uploaded to the RouterOS Hotspot portal via SCP.
- **Free Academic Walled Garden:** Whitelists free university/educational websites (resolving all IPv4 A records for HTTPS/CDN sites) with clickable quick-links on the login portal.

---

## Developer
Designed and developed by **Faris Hamad** (`فارس حمد`).
