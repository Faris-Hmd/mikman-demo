import { Response } from 'express';
import { saveRouter, getUserMaxRouters } from '../../shared/supabase';
import { findRouter, upsertRouter, getAllRouters, fetchRouterFromSupabase } from '../routers/router.store';
import { AuthenticatedRequest, Router } from '../../shared/types';

const DEFAULT_TZ = 'Africa/Khartoum';
const DEMO_SUBNET_PREFIX = process.env.DEMO_SUBNET_PREFIX || '192.168.56.';
const DEMO_START_OCTET = parseInt(process.env.DEMO_START_OCTET || '101', 10);

function escapeRouterOS(str: string): string {
    return str
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\$/g, '\\$');
}

function buildOwners(req: AuthenticatedRequest): string[] {
    const bodyOwners = req.body?.owners;
    const arr: string[] = Array.isArray(bodyOwners)
        ? bodyOwners
        : (typeof bodyOwners === 'string' ? bodyOwners.split(',').map(e => e.trim()).filter(Boolean) : []);
    if (req.user?.email && !arr.includes(req.user.email)) {
        arr.push(req.user.email);
    }
    return arr;
}

export function countRoutersForOwner(email: string, excludeRouterId?: string | null): number {
    const targetEmail = email.toLowerCase().trim();
    const allRouters = getAllRouters();
    const excludeId = excludeRouterId ? String(excludeRouterId) : null;
    return allRouters.filter(r => {
        if (excludeId && String(r.id) === excludeId) return false;
        const rOwners = Array.isArray(r.owners)
            ? r.owners.map(o => String(o).toLowerCase().trim())
            : (r.owner ? [String(r.owner).toLowerCase().trim()] : []);
        return rOwners.includes(targetEmail);
    }).length;
}

export async function filterOwnersByQuota(ownersList: string[], excludeRouterId?: string | null): Promise<string[]> {
    const uniqueOwners = [...new Set(ownersList.map(o => o.toLowerCase().trim()))];
    const valid: string[] = [];
    for (const ownerEmail of uniqueOwners) {
        let maxRouters = 20;
        const max = await getUserMaxRouters(ownerEmail);
        if (max !== null && max !== undefined) maxRouters = parseInt(String(max), 10);
        const count = countRoutersForOwner(ownerEmail, excludeRouterId);
        if (count < maxRouters) valid.push(ownerEmail);
    }
    return valid;
}

export async function validateAllOwnersQuota(ownersList: string[], excludeRouterId?: string | null): Promise<void> {
    const filtered = await filterOwnersByQuota(ownersList, excludeRouterId);
    const skipped = [...new Set(ownersList.map(o => o.toLowerCase().trim()))].filter(o => !filtered.includes(o));
    if (skipped.length > 0) {
        throw new Error(`Router limit reached for: ${skipped.join(', ')}.`);
    }
}

function allocateNextLocalChrIp(routers: Router[]): string {
    const usedOctets = new Set<number>();
    for (const r of routers) {
        const ip = r.host || r.vpnIp || '';
        if (ip.startsWith(DEMO_SUBNET_PREFIX)) {
            const last = parseInt(ip.slice(DEMO_SUBNET_PREFIX.length), 10);
            if (!Number.isNaN(last)) usedOctets.add(last);
        }
    }
    let octet = DEMO_START_OCTET;
    while (usedOctets.has(octet) && octet < 250) {
        octet++;
    }
    return `${DEMO_SUBNET_PREFIX}${octet}`;
}

/**
 * Local CHR Provisioning (No WireGuard):
 * Auto-allocates the next free IP in 192.168.56.0/24 (or uses manual IP if provided),
 * saves the router to SQLite, and returns a clean RouterOS setup.rsc script.
 */
export const generateProvisioningScript = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const { id, name, model, wifiName, user, pass, password, timezone, ip, host } = req.body;
        const finalPassword = password !== undefined ? password : pass;
        const finalUser = user || 'admin';
        const finalTimezone = (timezone && timezone.trim()) ? timezone.trim() : DEFAULT_TZ;
        const finalWifiName = (wifiName && wifiName.trim()) ? wifiName.trim() : 'Al-Neelain Wi-Fi';
        const finalName = (name && name.trim()) ? name.trim() : 'CHR Router';

        if (!id) return res.status(400).json({ error: 'id is required' });

        const owners = buildOwners(req);
        const filteredOwners = await filterOwnersByQuota(owners);
        const existingRouter = findRouter(id) || await fetchRouterFromSupabase(id);

        const manualIp = (ip || host || '').trim();
        const routerIp = manualIp || existingRouter?.host || allocateNextLocalChrIp(getAllRouters());

        const escapedName = escapeRouterOS(finalName);
        const escapedUser = escapeRouterOS(finalUser);
        const escapedPassword = escapeRouterOS(finalPassword || '');
        const escapedTimezone = escapeRouterOS(finalTimezone);

        const script = `{
# --- MIKMAN Al Neelain Demo — Local CHR Provisioning (No WireGuard) ---
# Auto-detects Adapter 1 (vboxnet0) even on cloned CHRs where RouterOS renames ether1 -> ether3/ether4
:local eths [/interface ethernet find];
:local mgmtIf [/interface ethernet get [:pick $eths 0] name];

# 1. Assign Management IP (${routerIp}/24) on Adapter 1 ($mgmtIf)
:do { /ip dhcp-client disable [find interface=$mgmtIf] } on-error={}
:if ([:len [/ip address find comment="MIKMAN Demo Mgmt"]] = 0) do={
    :do { /ip address remove [find interface=$mgmtIf address~"${DEMO_SUBNET_PREFIX}"] } on-error={}
    /ip address add address="${routerIp}/24" interface=$mgmtIf comment="MIKMAN Demo Mgmt"
} else={
    /ip address set [find comment="MIKMAN Demo Mgmt"] address="${routerIp}/24" interface=$mgmtIf
}

# 1b. Optional AP Bridge on middle interface (Adapter 2 -> br0) if VM has 3+ NICs
:if ([:len $eths] >= 3) do={
    :local apIf [/interface ethernet get [:pick $eths 1] name];
    :if ([:len [/interface bridge find name="bridge"]] = 0) do={
        :do { /interface bridge add name="bridge" } on-error={}
    }
    :if ([:len [/interface bridge port find interface=$apIf]] = 0) do={
        :do { /interface bridge port add bridge="bridge" interface=$apIf } on-error={}
    }
}

# 1c. Optional WAN NAT on last ethernet interface if VM has 2+ NICs
:if ([:len $eths] >= 2) do={
    :local wanIf [/interface ethernet get [:pick $eths ([:len $eths] - 1)] name];
    :if ([:len [/ip dhcp-client find interface=$wanIf]] = 0) do={
        :do { /ip dhcp-client add interface=$wanIf disabled=no add-default-route=yes use-peer-dns=yes } on-error={}
    }
    :if ([:len [/ip firewall nat find comment="WAN NAT"]] = 0) do={
        :do { /ip firewall nat add chain=srcnat out-interface=$wanIf action=masquerade comment="WAN NAT" } on-error={}
    }
}

# 2. Router Identity
/system identity set name="${escapedName}"

# 3. Admin User & REST/SSH Services
:if ([:len [/user find name="${escapedUser}"]] = 0) do={
    /user add name="${escapedUser}" group=full password="${escapedPassword}"
} else={
    /user set [find name="${escapedUser}"] password="${escapedPassword}"
}
:if ([:len [/ip service find name=www]] > 0) do={
    /ip service set [find name=www] address="192.168.56.0/24,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12" disabled=no
}
:if ([:len [/ip service find name=ssh]] > 0) do={
    /ip service set [find name=ssh] address="192.168.56.0/24,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12" disabled=no
}

# 4. Firewall Allow for Local Management ($mgmtIf)
:if ([:len [/interface list find name=LAN]] = 0) do={
    :do { /interface list add name=LAN } on-error={}
}
:if ([:len [/interface list member find interface=$mgmtIf list=LAN]] = 0) do={
    :do { /interface list member add interface=$mgmtIf list=LAN } on-error={}
}
:if ([:len [/ip firewall filter find comment="Allow MIKMAN Demo Mgmt"]] = 0) do={
    :if ([:len [/ip firewall filter find]] > 0) do={
        :do { /ip firewall filter add action=accept chain=input in-interface=$mgmtIf comment="Allow MIKMAN Demo Mgmt" place-before=0 } on-error={
            /ip firewall filter add action=accept chain=input in-interface=$mgmtIf comment="Allow MIKMAN Demo Mgmt"
        }
    } else={
        /ip firewall filter add action=accept chain=input in-interface=$mgmtIf comment="Allow MIKMAN Demo Mgmt"
    }
}

# 5. Timezone
:do { /system clock set time-zone-autodetect=no time-zone-name="${escapedTimezone}" } on-error={
    :do { /system clock set time-zone-name="${escapedTimezone}" } on-error={}
}
:put ("MIKMAN Demo Mgmt ready on " . $mgmtIf . " -> ${routerIp}/24")
}`;

        const routerData: Router = {
            id,
            name: finalName,
            host: routerIp,
            ip: routerIp,
            port: 8728,
            model: model || 'chr',
            wifiName: finalWifiName,
            user: finalUser,
            password: finalPassword || '',
            vpnIp: routerIp,
            owner: req.user?.email || 'admin',
            owners: filteredOwners.length > 0 ? filteredOwners : ['admin'],
            timezone: finalTimezone,
            created_at: new Date().toISOString(),
            free_trial_used: false,
        };

        upsertRouter(routerData);
        await saveRouter(id, routerData);

        res.json({ success: true, script, router: routerData, assignedIp: routerIp });
    } catch (err: any) {
        console.error('[LOCAL-PROVISION] Failed:', err);
        res.status(500).json({ error: err.message || 'Script generation failed' });
    }
};

export const getUserVpnConfig = async (_req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    return res.json({
        success: true,
        disabled: true,
        message: 'WireGuard is disabled in local demo mode. Routers connect directly over 192.168.56.0/24.',
        peers: [],
        routers: [],
    });
};

export const getUserPeersStatus = async (_req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    return res.json({ success: true, peers: [] });
};

export const deleteUserPeer = async (_req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    return res.json({ success: true, message: 'WireGuard is disabled in local demo mode.' });
};
