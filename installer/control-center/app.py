#!/usr/bin/env python3
"""
MIKMAN Al Neelain — Desktop Control Center
Native GTK3 + WebKit2 window backed by a local HTTP control API.
Loads live state of MIKMAN server, QEMU/KVM CHRs, Wi-Fi/AP bridge, WinBox, and virt-manager.
"""

import base64
import json
import os
import re
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
INSTALL_DIR = Path("/opt/mikman-al-neelain")
DEV_ROOT = HERE.parent.parent  # /home/faris/PROJECTS/mikman-demo

def find_server_dir() -> Path:
    if (INSTALL_DIR / "server" / "dist" / "server.js").exists():
        return INSTALL_DIR / "server"
    if (DEV_ROOT / "server" / "dist" / "server.js").exists():
        return DEV_ROOT / "server"
    return INSTALL_DIR / "server"

def find_base_img() -> Path:
    for p in [
        INSTALL_DIR / "chr-base.qcow2",
        HERE.parent / "chr-base.qcow2",
        DEV_ROOT / "qemu-vms" / "neelain-chr-main.qcow2",
    ]:
        if p.exists():
            return p
    return INSTALL_DIR / "chr-base.qcow2"

def find_winbox_bin() -> Path | None:
    candidates = [
        Path.home() / "WinBox4" / "WinBox",
        INSTALL_DIR / "bin" / "WinBox",
        Path.home() / ".local" / "bin" / "WinBox",
        Path("/usr/local/bin/WinBox"),
        Path("/snap/bin/winbox4.winbox"),
        Path("/snap/bin/winbox4"),
        Path("/snap/bin/winbox"),
    ]
    for c in candidates:
        if c.exists() and os.access(c, os.X_OK):
            return c
    for name in ("winbox4.winbox", "winbox4", "WinBox", "winbox"):
        w = shutil.which(name)
        if w:
            return Path(w)
    return None

def find_uninstall_script() -> Path:
    for p in [INSTALL_DIR / "uninstall.sh", HERE.parent / "uninstall.sh"]:
        if p.exists():
            return p
    return HERE.parent / "uninstall.sh"

LOGS: list[dict] = []
LOGS_LOCK = threading.Lock()

def add_log(msg: str, level: str = "info"):
    with LOGS_LOCK:
        LOGS.append({
            "time": time.strftime("%H:%M:%S"),
            "level": level,
            "msg": msg.strip(),
        })
        if len(LOGS) > 200:
            del LOGS[:-200]

def run_cmd(cmd: list[str], timeout: int = 30) -> tuple[int, str, str]:
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout.strip(), p.stderr.strip()
    except Exception as e:
        return 1, "", str(e)

def run_privileged_script(script_body: str, title: str = "MIKMAN Control Center", timeout: int = 180) -> tuple[int, str, str]:
    """Run a bash script as root (directly if root, via passwordless sudo if configured, else pkexec)."""
    tmp_dir = Path(f"/tmp/mikman-priv-{os.getuid()}")
    tmp_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=str(tmp_dir), prefix="task-", suffix=".sh", delete=False) as f:
        f.write("#!/usr/bin/env bash\nset -euo pipefail\n")
        f.write(script_body)
        script_path = f.name
    os.chmod(script_path, 0o755)
    try:
        if os.geteuid() == 0:
            cmd = ["bash", script_path]
        elif run_cmd(["sudo", "-n", "/bin/true"], timeout=3)[0] == 0:
            cmd = ["sudo", "-n", "bash", script_path]
        elif Path("/usr/local/bin/mikman-priv-run").exists() and run_cmd(["sudo", "-n", "/usr/local/bin/mikman-priv-run", "--check"], timeout=3)[0] == 0:
            cmd = ["sudo", "-n", "/usr/local/bin/mikman-priv-run", script_path]
        elif shutil.which("pkexec"):
            cmd = ["pkexec", "bash", script_path]
        else:
            cmd = ["sudo", "bash", script_path]
        add_log(f"Running privileged task: {title}")
        rc, out, err = run_cmd(cmd, timeout=timeout)
        if out:
            for line in out.splitlines()[-12:]:
                add_log(line, "info")
        if rc != 0 and err:
            add_log(err, "error")
        return rc, out, err
    finally:
        try:
            os.unlink(script_path)
        except OSError:
            pass

def has_passwordless_helper() -> bool:
    return (
        Path("/usr/local/bin/mikman-priv-run").exists()
        and run_cmd(["sudo", "-n", "/usr/local/bin/mikman-priv-run", "--check"], timeout=2)[0] == 0
    )

def virsh_cmd(args: list[str], allow_pkexec: bool = False) -> tuple[int, str, str]:
    rc, out, err = run_cmd(["virsh", "-c", "qemu:///system"] + args, timeout=6)
    if rc != 0 and ("Permission denied" in err or "authentication" in err.lower() or "Failed to connect" in err or "timed out" in err.lower()):
        if allow_pkexec or has_passwordless_helper():
            return run_privileged_script(
                "virsh -c qemu:///system " + " ".join(subprocess.list2cmdline([a]) for a in args),
                title="virsh " + " ".join(args[:2]),
            )
    return rc, out, err

def is_port_open(host: str, port: int, timeout: float = 0.4) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False

def get_server_state() -> dict:
    server_dir = find_server_dir()
    running = is_port_open("127.0.0.1", 3001)
    rc, out, _ = run_cmd(["pgrep", "-f", "dist/server.js"])
    pids = [p for p in out.splitlines() if p.strip().isdigit()] if rc == 0 else []
    return {
        "running": running,
        "pids": pids,
        "port": 3001,
        "url": "http://localhost:3001",
        "serverDir": str(server_dir),
        "installed": (server_dir / "dist" / "server.js").exists(),
    }

def get_db_routers() -> dict:
    """Return map of router ip -> router row from demo.db if present."""
    db_path = find_server_dir() / "data" / "demo.db"
    result = {}
    if not db_path.exists():
        return result
    try:
        conn = sqlite3.connect(str(db_path))
        cur = conn.execute("SELECT id, name, ip, router_user, router_pass FROM routers")
        for rid, name, ip, ruser, rpass in cur.fetchall():
            if ip:
                result[ip] = {
                    "id": rid,
                    "name": name,
                    "ip": ip,
                    "user": ruser or "admin",
                    "pass": rpass or "8354",
                }
        conn.close()
    except Exception:
        pass
    return result

IDENTITY_CACHE: dict[str, tuple[float, str]] = {}

def fetch_router_identity(ip: str, user: str = "admin", password: str = "8354") -> str:
    now = time.time()
    cached = IDENTITY_CACHE.get(ip)
    if cached and (now - cached[0]) < 12.0:
        return cached[1]
    try:
        req = urllib.request.Request(f"http://{ip}/rest/system/identity")
        token = base64.b64encode(f"{user}:{password}".encode()).decode()
        req.add_header("Authorization", f"Basic {token}")
        with urllib.request.urlopen(req, timeout=0.6) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            ident = data.get("name", "") if isinstance(data, dict) else ""
            IDENTITY_CACHE[ip] = (now, ident)
            return ident
    except Exception:
        return ""

KNOWN_MAC_IP = {
    "08:00:27:32:63:b0": "192.168.56.101",
    "08:00:27:a9:ea:d9": "192.168.56.102",
    "08:00:27:fe:b3:23": "192.168.56.103",
}

def infer_ip_from_mac(mac: str) -> str:
    m = mac.lower()
    if m in KNOWN_MAC_IP:
        return KNOWN_MAC_IP[m]
    # Deterministic pool: 52:54:00:56:00:XX -> 192.168.56.(100 + XX)
    match = re.match(r"^52:54:00:56:00:([0-9a-f]{2})$", m)
    if match:
        idx = int(match.group(1), 16)
        return f"192.168.56.{100 + idx}"
    return ""

def get_chrs_state() -> dict:
    if not shutil.which("virsh"):
        return {"libvirtAvailable": False, "error": "virsh not installed", "vms": []}
    rc, out, err = virsh_cmd(["list", "--all"])
    if rc != 0:
        return {"libvirtAvailable": False, "error": err or "Cannot connect to libvirtd", "vms": []}

    db_routers = get_db_routers()
    ap_info = get_ap_state()
    br0_members = set(ap_info.get("bridgeMembers", []))
    vms = []
    lines = out.splitlines()[2:]
    for line in lines:
        line = line.strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) < 3:
            continue
        name = parts[1]
        state = " ".join(parts[2:])
        # Parse interfaces (NIC 1 = mgmt, NIC 2 = AP/bridge)
        ip = ""
        ap_source = ""
        ap_vnet = ""
        rc_if, if_out, _ = virsh_cmd(["domiflist", name])
        if rc_if == 0:
            if_lines = [l.strip() for l in if_out.splitlines()[2:] if l.strip()]
            for ifl in if_lines:
                cols = ifl.split()
                if len(cols) >= 5:
                    vnet, _, src, _, mac = cols[0], cols[1], cols[2], cols[3], cols[4]
                    if src == "mikman-mgmt":
                        ip = infer_ip_from_mac(mac)
                    elif src != "default":
                        ap_vnet = vnet
                        ap_source = src
        reachable = bool(ip and state == "running" and is_port_open(ip, 80, timeout=0.35))
        identity = ""
        if reachable:
            db_info = db_routers.get(ip, {})
            identity = fetch_router_identity(
                ip,
                db_info.get("user", "admin"),
                db_info.get("pass", "8354"),
            )
        is_running = (state == "running")
        if is_running and ap_vnet and ap_vnet != "-":
            is_broadcasting = ap_vnet in br0_members
        else:
            is_broadcasting = ap_source in ("br0", "wifi-hotspot-br0")
        vms.append({
            "name": name,
            "state": state,
            "running": is_running,
            "ip": ip,
            "identity": identity,
            "reachable": reachable,
            "apSource": "br0" if is_broadcasting else ap_source,
            "broadcasting": is_broadcasting,
        })
    return {"libvirtAvailable": True, "error": "", "vms": vms}

def get_ap_state() -> dict:
    rc_br, _, _ = run_cmd(["ip", "link", "show", "br0"])
    br0_up = rc_br == 0
    rc_hp, hp_out, _ = run_cmd(["pgrep", "-af", "hostapd"])
    hostapd_running = rc_hp == 0 and bool(hp_out)
    ssid = ""
    wifi_iface = ""
    conf_path = Path("/etc/hostapd/chr-hotspot.conf")
    if conf_path.exists():
        try:
            txt = conf_path.read_text(errors="ignore")
            m_ssid = re.search(r"^ssid=(.+)$", txt, re.M)
            m_if = re.search(r"^interface=(.+)$", txt, re.M)
            if m_ssid:
                ssid = m_ssid.group(1).strip()
            if m_if:
                wifi_iface = m_if.group(1).strip()
        except Exception:
            pass
    br_members = []
    if br0_up:
        rc_m, m_out, _ = run_cmd(["bridge", "link", "show"])
        if rc_m == 0:
            for l in m_out.splitlines():
                if "master br0" in l:
                    m = re.match(r"^\d+:\s+([^:@]+)", l.strip())
                    if m:
                        br_members.append(m.group(1))
    return {
        "br0Up": br0_up,
        "hostapdRunning": hostapd_running,
        "ssid": ssid or "MikroTik-Hotspot",
        "wifiInterface": wifi_iface,
        "bridgeMembers": br_members,
    }

def detect_host_interfaces() -> dict:
    wifi_list = []
    eth_list = []

    # Detect Wi-Fi adapters via iw dev
    if shutil.which("iw"):
        rc, out, _ = run_cmd(["iw", "dev"])
        if rc == 0:
            current_phy = ""
            for line in out.splitlines():
                line_s = line.strip()
                if line_s.startswith("phy#"):
                    current_phy = line_s.replace("#", "")
                elif line_s.startswith("Interface "):
                    iface = line_s.split()[1]
                    ap_supported = False
                    if current_phy:
                        rc_p, p_out, _ = run_cmd(["iw", "phy", current_phy, "info"])
                        if rc_p == 0 and "* AP" in p_out:
                            ap_supported = True
                    wifi_list.append({"name": iface, "phy": current_phy, "apSupported": ap_supported})

    # Detect Ethernet interfaces
    rc, out, _ = run_cmd(["ip", "-br", "link", "show"])
    wifi_names = {w["name"] for w in wifi_list}
    skip_prefixes = ("lo", "virbr", "vnet", "br0", "vboxnet", "docker", "veth", "proton", "ipv6", "tun", "wg")
    if rc == 0:
        for line in out.splitlines():
            parts = line.split()
            if len(parts) >= 2:
                name = parts[0].split("@")[0]
                state = parts[1]
                if name in wifi_names or name.startswith(skip_prefixes):
                    continue
                eth_list.append({"name": name, "state": state})

    return {"wifi": wifi_list, "ethernet": eth_list}

def get_tools_state() -> dict:
    wb = find_winbox_bin()
    return {
        "qemu": bool(shutil.which("qemu-system-x86_64")),
        "kvm": Path("/dev/kvm").exists(),
        "virtManager": bool(shutil.which("virt-manager")),
        "hostapd": bool(shutil.which("hostapd")),
        "winboxInstalled": wb is not None,
        "winboxPath": str(wb) if wb else "",
        "baseImageReady": find_base_img().exists(),
        "baseImagePath": str(find_base_img()),
    }

def start_mikman_server() -> dict:
    state = get_server_state()
    if state["running"]:
        return {"ok": True, "msg": "MIKMAN server is already running."}
    server_dir = find_server_dir()
    entry = server_dir / "dist" / "server.js"
    if not entry.exists():
        return {"ok": False, "msg": f"Server build not found at {entry}"}
    log_file = server_dir.parent / "demo-server.log"
    with open(log_file, "ab") as lf:
        subprocess.Popen(
            ["node", str(entry)],
            cwd=str(server_dir),
            stdout=lf,
            stderr=lf,
            start_new_session=True,
        )
    for _ in range(25):
        if is_port_open("127.0.0.1", 3001):
            add_log("MIKMAN server started on http://localhost:3001", "success")
            return {"ok": True, "msg": "MIKMAN server started on http://localhost:3001"}
        time.sleep(0.25)
    add_log("Server started, waiting for port 3001...", "warn")
    return {"ok": True, "msg": "Server launched (check logs if slow to bind)."}

def stop_mikman_server() -> dict:
    run_cmd(["pkill", "-f", "dist/server.js"])
    time.sleep(0.5)
    add_log("MIKMAN server stopped.", "info")
    return {"ok": True, "msg": "MIKMAN server stopped."}

def register_router_in_db(name: str, ip: str, password: str = "8354"):
    db_path = find_server_dir() / "data" / "demo.db"
    if not db_path.exists():
        return
    try:
        conn = sqlite3.connect(str(db_path))
        cur = conn.execute("SELECT id FROM routers WHERE ip = ?", (ip,))
        if not cur.fetchone():
            rid = f"new-{int(time.time() * 1000)}-{ip.split('.')[-1]}"
            now_iso = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
            conn.execute(
                """INSERT INTO routers
                   (id, name, ip, vpn_ip, router_user, router_pass, model, owner, owners, wifi_name, timezone, created_at)
                   VALUES (?, ?, ?, ?, 'admin', ?, 'CHR', 'admin', '["admin"]', ?, 'Africa/Khartoum', ?)""",
                (rid, name, ip, ip, password, name, now_iso),
            )
            conn.commit()
            add_log(f"Registered {name} ({ip}) in MIKMAN database.", "success")
        conn.close()
    except Exception as e:
        add_log(f"DB registration note ({ip}): {e}", "warn")

SERIAL_PROVISION_PY = r'''
import os, subprocess, sys, time, select, termios

def drain(fd, wait=0.6):
    buf = b""
    end = time.time() + wait
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], max(0.05, end - time.time()))
        if not r:
            break
        try:
            chunk = os.read(fd, 4096)
            if not chunk:
                break
            buf += chunk
        except OSError:
            break
    return buf.decode("utf-8", errors="ignore")

def provision_vm(name, ip, password="8354"):
    pty = subprocess.check_output(["virsh", "ttyconsole", name], text=True).strip()
    if not pty or not os.path.exists(pty):
        print(f"No serial PTY for {name}")
        return False
    fd = os.open(pty, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    try:
        # Put PTY in raw mode so Linux line discipline never echoes/mangles RouterOS CLI
        attrs = termios.tcgetattr(fd)
        attrs[0] = 0  # iflag
        attrs[1] = 0  # oflag
        attrs[3] = 0  # lflag (no ECHO, no ICANON)
        termios.tcsetattr(fd, termios.TCSANOW, attrs)

        def send(s, wait=0.8):
            os.write(fd, (s + "\r").encode())
            return drain(fd, wait)

        # Smart-wait up to 45s for RouterOS boot & Login/prompt
        out = ""
        for _ in range(45):
            out += send("", 1.0)
            if "Login:" in out or "] >" in out:
                break

        # Ensure we reach the RouterOS CLI prompt "] >" (retry up to 3 times)
        for attempt in range(3):
            if "] >" in out:
                break
            out = send("admin", 1.0)
            if "Password:" in out:
                pw = password if attempt < 2 else ""
                out = send(pw, 1.2)
            if "license" in out.lower() or "[Y/n]" in out:
                out += send("n", 0.8)
            if "] >" not in out:
                out += send("", 1.0)

        ros_cmds = [
            f'/system identity set name="{name}"',
            ':local ifs [/interface ethernet find]; :if ([:len $ifs] >= 1) do={ :local mgmt [/interface ethernet get [:pick $ifs 0] name]; /ip address remove [find where address~"192.168.56."]; /ip address add address=' + ip + '/24 interface=$mgmt }',
            ':local ifs [/interface ethernet find]; :if ([:len $ifs] >= 2) do={ :local ap [/interface ethernet get [:pick $ifs 1] name]; /interface bridge port remove [find]; /interface bridge port add bridge=bridge interface=$ap }',
            ':local ifs [/interface ethernet find]; :if ([:len $ifs] >= 3) do={ :local wan [/interface ethernet get [:pick $ifs 2] name]; /ip dhcp-client remove [find]; /ip dhcp-client add interface=$wan disabled=no }',
            'quit',
        ]
        for c in ros_cmds:
            send(c, 0.9)
        print(f"Provisioned {name} -> Identity='{name}', IP={ip}/24")
        return True
    finally:
        os.close(fd)

pairs = sys.argv[1:]
for item in pairs:
    name, ip = item.split("=", 1)
    provision_vm(name, ip)
'''

def sync_portal_brand(ip: str, brand_name: str, user: str = "admin", password: str = "8354"):
    """Copy hotspot/ to temp, set brandName to the CHR's identity, and upload via upload_hotspot.py."""
    server_dir = find_server_dir()
    src_hotspot = server_dir / "hotspot"
    uploader = server_dir / "upload_hotspot.py"
    if not src_hotspot.exists() or not uploader.exists() or not ip:
        return
    tmp_dir = Path(tempfile.mkdtemp(prefix="mikman-portal-"))
    try:
        dst_hotspot = tmp_dir / "hotspot"
        shutil.copytree(src_hotspot, dst_hotspot)
        cfg_path = dst_hotspot / "js" / "config.js"
        if cfg_path.exists():
            txt = cfg_path.read_text(encoding="utf-8")
            safe_brand = brand_name.replace("\\", "\\\\").replace('"', '\\"')
            txt = re.sub(r'brandName:\s*"[^"]*"', f'brandName: "{safe_brand}"', txt, count=1)
            cfg_path.write_text(txt, encoding="utf-8")
        rc, _, err = run_cmd(
            ["python3", str(uploader), ip, user, password, str(dst_hotspot)],
            timeout=45,
        )
        if rc == 0:
            add_log(f"Synced Hotspot portal brand '{brand_name}' to {ip}.", "success")
        else:
            add_log(f"Portal sync skipped for {ip}: {err or 'SCP failed'}", "warn")
    except Exception as e:
        add_log(f"Portal sync note ({ip}): {e}", "warn")
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

def provision_existing_vm(name: str, ip: str) -> dict:
    if not name or not ip:
        return {"ok": False, "msg": "Missing VM name or IP."}
    script = f"""
python3 - <<'PYEOF' {subprocess.list2cmdline([f"{name}={ip}"])}
{SERIAL_PROVISION_PY}
PYEOF
"""
    rc, _, err = run_privileged_script(script, title=f"Provision {name} ({ip})")
    if rc == 0:
        IDENTITY_CACHE.pop(ip, None)
        sync_portal_brand(ip, name)
        add_log(f"Provisioned {name} with unique identity '{name}' and IP {ip}.", "success")
        return {"ok": True, "msg": f"{name} provisioned ({ip})!"}
    return {"ok": False, "msg": err or f"Failed to provision {name}."}

def deploy_chrs(count: int, auto_register: bool = False) -> dict:
    base = find_base_img()
    if not base.exists():
        return {"ok": False, "msg": f"Base CHR image not found at {base}"}
    count = max(1, min(10, int(count)))

    existing = {vm["name"] for vm in get_chrs_state().get("vms", [])}
    existing_ips = {vm["ip"] for vm in get_chrs_state().get("vms", []) if vm["ip"]}

    # Find next available slots (1..20)
    slots = []
    for idx in range(1, 21):
        ip = f"192.168.56.{100 + idx}"
        name = "Neelain-CHR-Main" if idx == 1 else f"CHR-{idx - 1}"
        if ip in existing_ips or name in existing:
            continue
        slots.append((idx, name, ip))
        if len(slots) >= count:
            break

    if not slots:
        return {"ok": False, "msg": "All 20 CHR slots are already in use."}

    lines = [
        "systemctl unmask libvirtd libvirtd.socket libvirtd-ro.socket libvirtd-admin.socket 2>/dev/null || true",
        "systemctl enable --now libvirtd",
        "virsh net-autostart default 2>/dev/null || true",
        "virsh net-start default 2>/dev/null || true",
        # Ensure mikman-mgmt exists with deterministic DHCP static leases for 1..20
        """if ! virsh net-info mikman-mgmt >/dev/null 2>&1; then
cat <<'NETEOF' > /tmp/mikman-mgmt.xml
<network>
  <name>mikman-mgmt</name>
  <bridge name='virbr-mikman' stp='on' delay='0'/>
  <ip address='192.168.56.1' netmask='255.255.255.0'>
    <dhcp>
      <range start='192.168.56.150' end='192.168.56.200'/>
""" + "\n".join(
            f"      <host mac='52:54:00:56:00:{i:02x}' name='chr-{i}' ip='192.168.56.{100 + i}'/>"
            for i in range(1, 21)
        ) + """
    </dhcp>
  </ip>
</network>
NETEOF
  virsh net-define /tmp/mikman-mgmt.xml
fi
virsh net-autostart mikman-mgmt
virsh net-start mikman-mgmt 2>/dev/null || true""",
        """if ! virsh net-info mikman-ap >/dev/null 2>&1; then
cat <<'APEOF' > /tmp/mikman-ap.xml
<network>
  <name>mikman-ap</name>
  <bridge name='virbr-ap' stp='on' delay='0'/>
</network>
APEOF
  virsh net-define /tmp/mikman-ap.xml
fi
virsh net-autostart mikman-ap
virsh net-start mikman-ap 2>/dev/null || true""",
        "mkdir -p /var/lib/libvirt/images",
    ]

    for idx, name, ip in slots:
        mac1 = f"52:54:00:56:00:{idx:02x}"
        mac2 = f"52:54:00:56:10:{idx:02x}"
        mac3 = f"52:54:00:56:20:{idx:02x}"
        img = f"/var/lib/libvirt/images/{name.lower()}.qcow2"
        lines.append(f"echo 'Cloning {name} ({ip})...'")
        lines.append(f"cp -f {subprocess.list2cmdline([str(base)])} {img}")
        lines.append(f"chmod 664 {img}")
        # Add static DHCP host entry if mikman-mgmt already existed without it
        lines.append(
            f"virsh net-update mikman-mgmt add ip-dhcp-host \"<host mac='{mac1}' name='{name}' ip='{ip}'/>\" --live --config 2>/dev/null || true"
        )
        lines.append(
            f"virt-install --name {name} --memory 256 --vcpus 2 --os-variant generic "
            f"--disk path={img},format=qcow2,bus=sata "
            f"--network network=mikman-mgmt,model=virtio,mac={mac1} "
            f"--network network=mikman-ap,model=virtio,mac={mac2} "
            f"--network network=default,model=virtio,mac={mac3} "
            f"--graphics vnc,listen=127.0.0.1 --console pty,target_type=serial --import --noautoconsole"
        )

    pair_args = " ".join(subprocess.list2cmdline([f"{name}={ip}"]) for _, name, ip in slots)
    lines.append("echo 'Waiting for new CHR(s) to boot & setting unique identity + IP...'")
    lines.append("sleep 4")
    lines.append(f"python3 - <<'PYEOF' {pair_args}\n{SERIAL_PROVISION_PY}\nPYEOF")

    rc, _, err = run_privileged_script("\n".join(lines), title=f"Deploy {len(slots)} CHR router(s)")
    if rc != 0:
        return {"ok": False, "msg": err or "Failed to deploy CHRs."}

    for _, name, ip in slots:
        IDENTITY_CACHE.pop(ip, None)
        if auto_register:
            register_router_in_db(name, ip)
        sync_portal_brand(ip, name)

    mode_note = "and added to MIKMAN" if auto_register else "(ready for manual provisioning in MIKMAN)"
    add_log(f"Deployed {len(slots)} CHR router(s) {mode_note}: " + ", ".join(f"{n} ({ip})" for _, n, ip in slots), "success")
    return {"ok": True, "msg": f"Deployed {len(slots)} CHR router(s) {mode_note}!"}

def configure_ap(mode: str, iface: str, ssid: str, vm_name: str) -> dict:
    vm_name = (vm_name or "Neelain-CHR-Main").strip()
    # Look up the selected CHR's live identity & IP
    vms = get_chrs_state().get("vms", [])
    target_vm = next((v for v in vms if v["name"] == vm_name), None)
    chr_label = (target_vm.get("identity") or vm_name) if target_vm else vm_name
    chr_ip = target_vm.get("ip", "") if target_vm else ""

    if not ssid or not ssid.strip():
        clean_id = chr_label.replace("Neelain-CHR-", "").replace("Neelain-", "").strip()
        ssid = f"Neelain-{clean_id}" if clean_id else "Neelain-WiFi"
    else:
        ssid = ssid.strip()
    # Enforce 32-byte IEEE 802.11 SSID limit
    ssid = ssid[:32]

    if mode == "stop":
        script = f"""
pkill -x hostapd 2>/dev/null || true
sleep 0.5
WIFI_IF=""
if [ -f /etc/hostapd/chr-hotspot.conf ]; then
  WIFI_IF=$(awk -F= '/^interface=/ {{print $2; exit}}' /etc/hostapd/chr-hotspot.conf 2>/dev/null || true)
fi
for vm in $(virsh list --name | grep -v '^$'); do
  VNET_AP=$(virsh domiflist "$vm" | awk 'NR>2 && $1!="" && $3!="mikman-mgmt" && $3!="default" {{print $1; exit}}')
  MAC_AP=$(virsh domiflist "$vm" | awk 'NR>2 && $1!="" && $3!="mikman-mgmt" && $3!="default" {{print $5; exit}}')
  if [ -n "$VNET_AP" ] && [ "$VNET_AP" != "-" ]; then
    ip link set "$VNET_AP" master virbr-ap 2>/dev/null || true
  fi
  if [ -n "$MAC_AP" ]; then
    virsh detach-interface "$vm" bridge --mac "$MAC_AP" --config 2>/dev/null || true
    virsh detach-interface "$vm" network --mac "$MAC_AP" --config 2>/dev/null || true
    virsh attach-interface "$vm" network mikman-ap --model virtio --mac "$MAC_AP" --config 2>/dev/null || true
  fi
done
ip link set br0 down 2>/dev/null || true
ip link delete br0 type bridge 2>/dev/null || true
if [ -n "$WIFI_IF" ] && ip link show "$WIFI_IF" >/dev/null 2>&1; then
  ip link set "$WIFI_IF" nomaster 2>/dev/null || true
  ip link set "$WIFI_IF" down 2>/dev/null || true
  iw dev "$WIFI_IF" set type managed 2>/dev/null || true
  ip link set "$WIFI_IF" up 2>/dev/null || true
  nmcli dev set "$WIFI_IF" managed yes 2>/dev/null || true
  echo "Restored Wi-Fi adapter $WIFI_IF to NetworkManager."
fi
echo "AP bridge stopped and CHRs moved back to mikman-ap."
"""
        rc, _, err = run_privileged_script(script, title="Stop Wi-Fi / AP Bridge")
        return {"ok": rc == 0, "msg": "AP bridge stopped & Wi-Fi dongle restored." if rc == 0 else err}

    if not iface:
        return {"ok": False, "msg": "Please select a Wi-Fi or Ethernet interface."}

    # Register wifi-hotspot-br0 + configure br0 + hostapd (wifi) or bridge ethernet
    common_br = """
ip link show br0 >/dev/null 2>&1 || ip link add name br0 type bridge
ip link set br0 up
cat <<'EOF' > /tmp/wifi-hotspot-br0.xml
<network>
  <name>wifi-hotspot-br0</name>
  <forward mode='bridge'/>
  <bridge name='br0'/>
</network>
EOF
virsh net-info wifi-hotspot-br0 >/dev/null 2>&1 || virsh net-define /tmp/wifi-hotspot-br0.xml
virsh net-autostart wifi-hotspot-br0
virsh net-start wifi-hotspot-br0 2>/dev/null || true
"""
    if mode == "wifi":
        mode_script = f"""
nmcli dev disconnect {iface} 2>/dev/null || true
nmcli dev set {iface} managed no 2>/dev/null || true
pkill -x hostapd 2>/dev/null || true
sleep 1
rfkill unblock wifi 2>/dev/null || true
ip addr flush dev {iface} 2>/dev/null || true
ip link set {iface} nomaster 2>/dev/null || true
ip link set {iface} down 2>/dev/null || true
iw dev {iface} set type managed 2>/dev/null || true
sleep 0.5
sysctl -w net.bridge.bridge-nf-call-iptables=0 2>/dev/null || true
mkdir -p /etc/hostapd
cat <<'EOF' > /etc/hostapd/chr-hotspot.conf
interface={iface}
bridge=br0
driver=nl80211
ssid={ssid}
hw_mode=g
channel=6
wmm_enabled=1
auth_algs=1
ignore_broadcast_ssid=0
EOF
if ! HP_OUT=$(hostapd -B /etc/hostapd/chr-hotspot.conf 2>&1); then
  echo "$HP_OUT" >&2
  exit 1
fi
echo "Started Wi-Fi Hotspot '{ssid}' on {iface} -> br0"
"""
    else:
        mode_script = f"""
nmcli dev set {iface} managed no 2>/dev/null || true
ip addr flush dev {iface} 2>/dev/null || true
ip link set {iface} master br0
ip link set {iface} up
echo "Bridged Ethernet AP port {iface} -> br0"
"""

    attach_vm = f"""
# Move any other CHR's AP vnet off br0 back to virbr-ap (live + config) so ONLY the selected CHR broadcasts
for other in $(virsh list --all --name | grep -v '^$'); do
  if [ "$other" != "{vm_name}" ]; then
    OVNET=$(virsh domiflist "$other" | awk 'NR>2 && $1!="" && $3!="mikman-mgmt" && $3!="default" {{print $1; exit}}')
    OMAC=$(virsh domiflist "$other" | awk 'NR>2 && $1!="" && $3!="mikman-mgmt" && $3!="default" {{print $5; exit}}')
    if [ -n "$OVNET" ] && [ "$OVNET" != "-" ]; then
      ip link set "$OVNET" master virbr-ap 2>/dev/null || true
    fi
    if [ -n "$OMAC" ]; then
      virsh detach-interface "$other" bridge --mac "$OMAC" --config 2>/dev/null || true
      virsh detach-interface "$other" network --mac "$OMAC" --config 2>/dev/null || true
      virsh attach-interface "$other" network mikman-ap --model virtio --mac "$OMAC" --config 2>/dev/null || true
    fi
  fi
done
if virsh dominfo {vm_name} >/dev/null 2>&1; then
  # Ensure default WAN NIC stays on virbr0
  VNET_WAN=$(virsh domiflist {vm_name} | awk 'NR>2 && $3=="default" {{print $1; exit}}')
  [ -n "$VNET_WAN" ] && [ "$VNET_WAN" != "-" ] && ip link set "$VNET_WAN" master virbr0 2>/dev/null || true
  # Attach ONLY the AP NIC (never mikman-mgmt or default) to br0
  VNET_AP=$(virsh domiflist {vm_name} | awk 'NR>2 && $1!="" && $3!="mikman-mgmt" && $3!="default" {{print $1; exit}}')
  MAC_AP=$(virsh domiflist {vm_name} | awk 'NR>2 && $1!="" && $3!="mikman-mgmt" && $3!="default" {{print $5; exit}}')
  if [ -n "$VNET_AP" ] && [ "$VNET_AP" != "-" ]; then
    ip link set "$VNET_AP" master br0 2>/dev/null || true
  fi
  if [ -n "$MAC_AP" ]; then
    virsh detach-interface {vm_name} network --mac "$MAC_AP" --config 2>/dev/null || true
    virsh detach-interface {vm_name} bridge --mac "$MAC_AP" --config 2>/dev/null || true
    virsh attach-interface {vm_name} bridge br0 --model virtio --mac "$MAC_AP" --config 2>/dev/null || true
  fi
  echo "Attached {vm_name} AP interface ($VNET_AP) to br0."
fi
"""
    rc, out, err = run_privileged_script(common_br + mode_script + attach_vm, title=f"Configure {mode.upper()} AP on {iface}")
    if rc == 0:
        if chr_ip:
            db_info = get_db_routers().get(chr_ip, {})
            sync_portal_brand(chr_ip, chr_label, db_info.get("user", "admin"), db_info.get("pass", "8354"))
        add_log(f"Hotspot AP '{ssid}' active on {iface} -> br0 ({chr_label})", "success")
        return {"ok": True, "msg": f"Hotspot AP '{ssid}' active on {iface} ({chr_label})!"}
    detail = (err or out or "Failed to configure AP.").splitlines()[-1]
    return {"ok": False, "msg": detail}

APP_VERSION = "v1.1"
GITHUB_REPO = "Faris-Hmd/mikman-demo"

def check_for_update() -> dict:
    try:
        req = urllib.request.Request(
            f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest",
            headers={"User-Agent": "mikman-control-center"},
        )
        with urllib.request.urlopen(req, timeout=8) as r:
            data = json.loads(r.read().decode("utf-8"))
        latest = (data.get("tag_name") or "").strip()
        return {
            "ok": True,
            "current": APP_VERSION,
            "latest": latest or APP_VERSION,
            "updateAvailable": bool(latest and latest != APP_VERSION),
            "url": data.get("html_url", f"https://github.com/{GITHUB_REPO}/releases/latest"),
        }
    except Exception as e:
        return {"ok": False, "current": APP_VERSION, "latest": "", "updateAvailable": False, "msg": str(e)}

def run_self_update() -> dict:
    url = f"https://github.com/{GITHUB_REPO}/releases/latest/download/MIKMAN-Al-Neelain-Ubuntu-Setup.run"
    script = f"""
echo "Downloading latest release from {url}..."
curl -fL "{url}" -o /tmp/mikman-update.run
chmod +x /tmp/mikman-update.run
bash /tmp/mikman-update.run
rm -f /tmp/mikman-update.run
echo "Update complete! Reopen MIKMAN Control Center to use the latest version."
"""
    rc, _, err = run_privileged_script(script, title="Update MIKMAN Al Neelain", timeout=600)
    if rc == 0:
        add_log("Updated to latest release! Close and reopen Control Center.", "success")
        return {"ok": True, "msg": "Updated to latest release!"}
    return {"ok": False, "msg": err or "Update failed."}

def install_winbox() -> dict:
    try:
        add_log("Checking latest official MikroTik WinBox 4 Linux release...")
        with urllib.request.urlopen("https://download.mikrotik.com/routeros/winbox/LATEST.4", timeout=15) as r:
            ver = r.read().decode().strip()
        url = f"https://download.mikrotik.com/routeros/winbox/{ver}/WinBox_Linux.zip"
        add_log(f"Downloading WinBox {ver} from {url} ...")
        dest_dir = Path.home() / ".local" / "bin"
        dest_dir.mkdir(parents=True, exist_ok=True)
        zip_path = Path(tempfile.gettempdir()) / f"WinBox_{ver}_Linux.zip"
        urllib.request.urlretrieve(url, str(zip_path))
        with zipfile.ZipFile(zip_path, "r") as zf:
            for member in zf.namelist():
                if Path(member).name.lower() == "winbox":
                    out_bin = dest_dir / "WinBox"
                    with zf.open(member) as src, open(out_bin, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    os.chmod(out_bin, 0o755)
                    break
        zip_path.unlink(missing_ok=True)
        # Create Desktop App entry
        apps_dir = Path.home() / ".local" / "share" / "applications"
        apps_dir.mkdir(parents=True, exist_ok=True)
        (apps_dir / "mikrotik-winbox.desktop").write_text(
            f"[Desktop Entry]\nName=MikroTik WinBox\nComment=Official MikroTik RouterOS GUI\nExec={dest_dir / 'WinBox'}\nType=Application\nCategories=Network;\n"
        )
        add_log(f"WinBox {ver} installed to {dest_dir / 'WinBox'}!", "success")
        return {"ok": True, "msg": f"WinBox {ver} installed!"}
    except Exception as e:
        add_log(f"WinBox install error: {e}", "error")
        return {"ok": False, "msg": str(e)}


class ControlHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass  # Keep console clean

    def send_json(self, data: dict, status: int = 200):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self):
        if self.path == "/" or self.path.startswith("/index.html"):
            html = (HERE / "ui.html").read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
        elif self.path == "/neelain-crest.png":
            img = (HERE / "neelain-crest.png").read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(img)))
            self.end_headers()
            self.wfile.write(img)
        elif self.path == "/api/state":
            with LOGS_LOCK:
                logs_copy = list(LOGS[-60:])
            self.send_json({
                "version": APP_VERSION,
                "server": get_server_state(),
                "chrs": get_chrs_state(),
                "ap": get_ap_state(),
                "tools": get_tools_state(),
                "logs": logs_copy,
            })
        elif self.path == "/api/interfaces":
            self.send_json(detect_host_interfaces())
        elif self.path == "/api/update/check":
            self.send_json(check_for_update())
        else:
            self.send_error(404)

    def do_POST(self):
        try:
            self._handle_post()
        except Exception as e:
            add_log(f"Request error ({self.path}): {e}", "error")
            self.send_json({"ok": False, "msg": str(e)}, status=500)

    def _handle_post(self):
        body = self.read_json()

        def run_async(fn, *args, started_msg="Task started..."):
            def worker():
                try:
                    res = fn(*args)
                    if isinstance(res, dict) and not res.get("ok") and res.get("msg"):
                        add_log(res["msg"], "error")
                except Exception as exc:
                    add_log(f"Background task error: {exc}", "error")
            threading.Thread(target=worker, daemon=True).start()
            self.send_json({"ok": True, "msg": started_msg})

        if self.path == "/api/server/start":
            self.send_json(start_mikman_server())
        elif self.path == "/api/server/stop":
            self.send_json(stop_mikman_server())
        elif self.path == "/api/server/restart":
            stop_mikman_server()
            self.send_json(start_mikman_server())
        elif self.path == "/api/server/open":
            subprocess.Popen(["xdg-open", "http://localhost:3001"], start_new_session=True)
            self.send_json({"ok": True})
        elif self.path == "/api/lab/stop-all":
            def do_stop_lab():
                stop_mikman_server()
                configure_ap("stop", "", "", "")
                vms = get_chrs_state().get("vms", [])
                running = [v["name"] for v in vms if v["running"]]
                if running:
                    script = "\n".join(f"virsh destroy {n} 2>/dev/null || true" for n in running)
                    run_privileged_script(script, title="Stop all CHRs")
                add_log("Lab cleanly stopped (server, CHRs, AP bridge & Wi-Fi dongle restored).", "success")
            run_async(do_stop_lab, started_msg="Stopping server, CHRs & restoring Wi-Fi dongle...")
        elif self.path == "/api/chrs/start":
            name = body.get("name", "")
            def do_start(n):
                rc, _, err = virsh_cmd(["start", n], allow_pkexec=True)
                add_log(f"Started {n}" if rc == 0 else f"Failed to start {n}: {err}", "success" if rc == 0 else "error")
            run_async(do_start, name, started_msg=f"Starting {name}...")
        elif self.path == "/api/chrs/stop":
            name = body.get("name", "")
            def do_stop(n):
                rc, _, err = virsh_cmd(["destroy", n], allow_pkexec=True)
                add_log(f"Stopped {n}" if rc == 0 else f"Failed to stop {n}: {err}", "info" if rc == 0 else "error")
            run_async(do_stop, name, started_msg=f"Stopping {name}...")
        elif self.path == "/api/chrs/delete":
            name = body.get("name", "")
            def do_delete(n):
                script = f"""
virsh destroy {n} 2>/dev/null || true
virsh undefine {n} --remove-all-storage 2>/dev/null || virsh undefine {n} 2>/dev/null || true
echo "Deleted VM {n}"
"""
                rc, _, err = run_privileged_script(script, title=f"Delete {n}")
                add_log(f"Deleted {n}" if rc == 0 else f"Delete failed: {err}", "success" if rc == 0 else "error")
            run_async(do_delete, name, started_msg=f"Deleting {name}...")
        elif self.path == "/api/chrs/start-all":
            vms = get_chrs_state().get("vms", [])
            stopped = [v["name"] for v in vms if not v["running"]]
            if not stopped:
                self.send_json({"ok": True, "msg": "All CHRs are already running."})
                return
            script = "\n".join(f"virsh start {n} || true" for n in stopped)
            run_async(run_privileged_script, script, "Start all CHRs", started_msg=f"Starting {len(stopped)} CHR(s)...")
        elif self.path == "/api/chrs/stop-all":
            vms = get_chrs_state().get("vms", [])
            running = [v["name"] for v in vms if v["running"]]
            if not running:
                self.send_json({"ok": True, "msg": "All CHRs are already stopped."})
                return
            script = "\n".join(f"virsh destroy {n} || true" for n in running)
            run_async(run_privileged_script, script, "Stop all CHRs", started_msg=f"Stopping {len(running)} CHR(s)...")
        elif self.path == "/api/chrs/deploy":
            cnt = int(body.get("count", 1))
            auto_reg = bool(body.get("autoRegister", False))
            run_async(deploy_chrs, cnt, auto_reg, started_msg=f"Deploying {cnt} CHR router(s) — watch Output log...")
        elif self.path == "/api/chrs/provision":
            name = body.get("name", "")
            ip = body.get("ip", "")
            run_async(provision_existing_vm, name, ip, started_msg=f"Provisioning {name} ({ip})...")
        elif self.path == "/api/ap/configure":
            run_async(
                configure_ap,
                body.get("mode", "wifi"),
                body.get("iface", ""),
                body.get("ssid", ""),
                body.get("vmName", "Neelain-CHR-Main"),
                started_msg="Applying Hotspot AP settings — watch Output log...",
            )
        elif self.path == "/api/tools/install-winbox":
            run_async(install_winbox, started_msg="Downloading WinBox 4 Linux...")
        elif self.path == "/api/update/run":
            run_async(run_self_update, started_msg="Downloading & installing latest update — watch Output log...")
        elif self.path == "/api/tools/launch-winbox":
            wb = find_winbox_bin()
            if not wb:
                self.send_json({"ok": False, "msg": "WinBox is not installed yet."})
                return
            args = [str(wb)]
            if body.get("ip"):
                args.append(body["ip"])
            subprocess.Popen(args, start_new_session=True)
            add_log("Launched MikroTik WinBox.", "info")
            self.send_json({"ok": True})
        elif self.path == "/api/tools/launch-virt-manager":
            if not shutil.which("virt-manager"):
                self.send_json({"ok": False, "msg": "virt-manager is not installed."})
                return
            subprocess.Popen(["virt-manager"], start_new_session=True)
            add_log("Launched Virtual Machine Manager (virt-manager).", "info")
            self.send_json({"ok": True})
        elif self.path == "/api/uninstall":
            uninst = find_uninstall_script()
            if not uninst.exists():
                self.send_json({"ok": False, "msg": f"Uninstall script not found at {uninst}"})
                return
            flag = "--purge-packages" if body.get("removePackages") else ""
            run_async(
                run_privileged_script,
                f"bash {subprocess.list2cmdline([str(uninst)])} --yes {flag}",
                "Clean Uninstall MIKMAN",
                started_msg="Running clean uninstall — watch Output log...",
            )
        else:
            self.send_error(404)


def pick_port(preferred: int = 3099) -> int:
    for p in (preferred, 0):
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.bind(("127.0.0.1", p))
            port = s.getsockname()[1]
            s.close()
            return port
        except OSError:
            continue
    return 3099


def main():
    port = pick_port(3099)
    httpd = ThreadingHTTPServer(("127.0.0.1", port), ControlHandler)
    add_log("MIKMAN Al Neelain Control Center ready.", "success")
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()

    url = f"http://127.0.0.1:{port}"
    headless = "--headless" in sys.argv or not os.environ.get("DISPLAY")

    if headless:
        print(f"MIKMAN Control Center running at {url}")
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            httpd.shutdown()
        return

    # Try native GTK3 + WebKit2 desktop window first
    try:
        import gi
        gi.require_version("Gtk", "3.0")
        try:
            gi.require_version("WebKit2", "4.1")
        except ValueError:
            gi.require_version("WebKit2", "4.0")
        from gi.repository import Gtk, WebKit2, Gdk, GLib

        GLib.set_prgname("mikman-control-center")
        GLib.set_application_name("MIKMAN Al Neelain Control Center")

        win = Gtk.Window(title="MIKMAN Al Neelain — Control Center")
        win.set_wmclass("mikman-control-center", "mikman-control-center")
        win.set_default_size(1120, 760)
        win.set_position(Gtk.WindowPosition.CENTER)
        icon_path = HERE / "neelain-crest.png"
        if icon_path.exists():
            win.set_icon_from_file(str(icon_path))

        webview = WebKit2.WebView()
        bg = Gdk.RGBA()
        bg.parse("#0b0d11")
        webview.set_background_color(bg)
        webview.load_uri(url)
        win.add(webview)
        win.connect("destroy", lambda *_: (httpd.shutdown(), Gtk.main_quit()))
        win.show_all()
        signal.signal(signal.SIGINT, signal.SIG_DFL)
        Gtk.main()
        return
    except Exception as e:
        print(f"GTK WebKit fallback ({e}), opening app window via browser...")

    # Fallback: Chrome app mode or xdg-open
    for browser in ("google-chrome", "chromium", "chromium-browser"):
        if shutil.which(browser):
            subprocess.Popen([browser, f"--app={url}", "--window-size=1120,760"], start_new_session=True)
            break
    else:
        subprocess.Popen(["xdg-open", url], start_new_session=True)

    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        httpd.shutdown()


if __name__ == "__main__":
    main()
