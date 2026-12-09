import { Response } from 'express';
import { getAllRouters, findRouter, deleteRouterCompletely } from './router.store';
import { getOrFetchRouterStatus } from './router.status';
import { internalRouterFetch } from '../hotspot/mikrotik.api';
import { getUserProfile, fetchRouterRowById, updateRouter, deleteRouter, insertUser, logSubscriptionHistory } from '../../shared/supabase';
import * as cache from '../../shared/cache';
import { parseRouterDateTime, formatBytes, formatTimeRemaining, parseRouterTimeToSeconds } from '../hotspot/hotspot.utils';
import { getRouterStatusHistory } from './history.db';
import { AuthenticatedRequest, Router } from '../../shared/types';
import { filterOwnersByQuota } from '../wireguard/wireguard.controller';
import { syncPortalConfigToRouter } from '../academic/academic.controller';
import { execFile } from 'child_process';
import util from 'util';
import fs from 'fs';
import path from 'path';

const execFileAsync = util.promisify(execFile);

/**
 * Escape a string for safe embedding in RouterOS script double-quoted strings.
 * RouterOS uses backslash escaping similar to many languages:
 *   \" -> literal quote, \\ -> literal backslash, \$ -> literal dollar
 */
function escapeRouterOS(str: string): string {
    return str
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\$/g, '\\$');
}

// In-memory job tracker for async portal file uploads
interface UploadJob {
    id: string;
    routerId: string;
    status: 'pending' | 'processing' | 'completed' | 'failed';
    progress: number;
    message: string;
    error: string | null;
}

const uploadJobs: Record<string, UploadJob> = {};

/**
 * Get status and telemetry of a single router.
 */
export const getSingleRouterStatus = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) {
            return res.status(404).json({ error: 'Router not found' });
        }
        const payload = await getOrFetchRouterStatus(router);
        res.json(payload);
    } catch (err: any) {
        console.error(`Error fetching router status for ${req.params.id}:`, err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * Get dashboard status and telemetry of all routers.
 */
export const getAllRoutersStatus = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const routerDatabase = getAllRouters();
        const userEmail = req.user?.email ? req.user.email.toLowerCase().trim() : '';
        const isAdmin = req.isAdmin || req.user?.isAdmin;
        const filteredDatabase = (userEmail && !isAdmin)
            ? routerDatabase.filter(r => {
                const owner = r.owner ? r.owner.toLowerCase().trim() : '';
                const owners = Array.isArray(r.owners) ? r.owners.map(o => String(o).toLowerCase().trim()) : [];
                return owner === userEmail || owners.includes(userEmail);
            })
            : routerDatabase;

        const results = await Promise.allSettled(
            filteredDatabase.map(r => getOrFetchRouterStatus(r))
        );

        const dashboardPayload = results.map((result, idx) => {
            if (result.status === 'fulfilled') {
                return result.value;
            }
            const r = filteredDatabase[idx];
            return {
                id: r.id,
                name: r.name,
                ip: r.host,
                wifiName: r.wifiName || 'MikroTik Wi-Fi',
                status: 'offline',
                online: false,
                identity: r.name || 'N/A',
                uptime: 'N/A',
                uptime_display: 'Offline',
                cpuLoad: null,
                cpuLoad_display: '—',
                totalMemory: null,
                freeMemory: null,
                ramPercent: 0,
                ramUsedMB: 0,
                ramTotalMB: 0,
                activeUsers: 0,
                health: null,
                temperature: null,
                temperature_display: '—',
                timezone: r.timezone || 'Africa/Khartoum',
                routerTime: null,
                wanInterface: null,
                wanRxSpeed: 0,
                wanTxSpeed: 0,
                interfaces: []
            };
        });

        res.json(dashboardPayload);
    } catch (err: any) {
        console.error('Critical architecture exception intercepted:', err);
        res.status(500).json({ error: 'Internal Telemetry Broker Error' });
    }
};

/**
 * Get historical status logs for a specific router (for graphing).
 */
export const getRouterHistory = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const hours = typeof req.query.hours === 'string' ? req.query.hours : '24';
        const limit = typeof req.query.limit === 'string' ? req.query.limit : '500';
        
        const router = findRouter(id);
        if (!router) {
            return res.status(404).json({ error: 'Router not found' });
        }

        const history = await getRouterStatusHistory(id, parseInt(hours, 10), parseInt(limit, 10));
        
        const tz = router.timezone || 'Africa/Khartoum';
        const normalizedHistory = history.map((d: any) => {
            const totalMem = Number(d.total_memory || 0);
            const freeMem = Number(d.free_memory || 0);
            const dateObj = new Date(d.recorded_at);
            
            let time_display = '—';
            let date_display = '—';
            try {
                time_display = dateObj.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: tz });
                date_display = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: tz });
            } catch (tzErr) {
                try {
                    time_display = dateObj.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
                    date_display = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
                } catch (err) {}
            }

            return {
                recorded_at: d.recorded_at,
                time_display,
                date_display,
                cpu_load: Number(d.cpu_load || 0),
                total_memory: totalMem,
                free_memory: freeMem,
                ram_used_mb: Math.round((totalMem - freeMem) / (1024 * 1024)),
                active_users: Number(d.active_users || 0),
                temperature: Number(d.temperature || 0),
                online: !!d.online
            };
        });

        res.json(normalizedHistory);
    } catch (err: any) {
        console.error(`Error fetching history for router ${req.params.id}:`, err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * Get cloud-managed profiles for app auto-sync.
 */
export const getCloudManagedProfiles = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const routerDatabase = getAllRouters();
        const email = req.user?.email ? req.user.email.toLowerCase().trim() : '';
        const isAdmin = req.isAdmin || req.user?.isAdmin;

        const filteredDatabase = (email && !isAdmin)
            ? routerDatabase.filter(r => {
                const owner = r.owner ? r.owner.toLowerCase().trim() : '';
                const owners = Array.isArray(r.owners) ? r.owners.map(o => String(o).toLowerCase().trim()) : [];
                return owner === email || owners.includes(email);
            })
            : routerDatabase;

        const profiles = filteredDatabase
            .filter(r => r.id !== 'ROUTER_01')
            .map(r => {
                return {
                    id: r.id,
                    name: r.name,
                    wifiName: r.wifiName || 'MikroTik Wi-Fi',
                    model: r.model,
                    user: r.user,
                    isCloudManaged: true,
                    vpnIp: r.vpnIp,
                    wgServerPublicKey: r.wgServerPublicKey,
                    wgServerListenPort: r.wgServerListenPort,
                    wgEndpointHost: r.wgEndpointHost,
                    wgEndpointPort: r.wgEndpointPort,
                    wgClientIp: r.wgClientIp,
                    wgClientPrivateKey: r.wgClientPrivateKey,
                    owner: r.owner,
                    owners: r.owners || (r.owner ? [r.owner] : []),
                    timezone: r.timezone || 'Africa/Khartoum',
                    useCustomHotspotName: (r as any).useCustomHotspotName ?? (r as any).use_custom_hotspot_name ?? false,
                    hotspotWifiName: (r as any).hotspotWifiName || (r as any).hotspot_wifi_name || '',
                    useCustomPrintLabel: (r as any).useCustomPrintLabel ?? (r as any).use_custom_print_label ?? false,
                    cardPrintLabel: (r as any).cardPrintLabel || (r as any).card_print_label || '',
                    created_at: r.created_at || null
                };
            });

        let userData = null;
        const uid = req.user?.id || req.user?.uid;
        if (email || uid) {
            let data = await getUserProfile(email || '', uid);
            if (!data && (email || uid)) {
                // Auto-register missing user if signin auto-registration hasn't finished yet
                const emailKey = email ? email.toLowerCase().trim() : '';
                const default7DaysExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
                const name = req.user?.user_metadata?.full_name || req.user?.user_metadata?.name || emailKey.split('@')[0] || 'Unknown';
                try {
                    await insertUser({
                        email: emailKey,
                        uid: uid,
                        name: name,
                        expires_at: default7DaysExpiry
                    });
                    if (emailKey) {
                        await logSubscriptionHistory(emailKey, 'Free Trial Account Created', {
                            plan: 'free',
                            max_routers: 1,
                            days_added: 7,
                            expires_at: default7DaysExpiry,
                            operator: 'System (Auto-Registration)'
                        });
                    }
                    data = await getUserProfile(emailKey, uid);
                } catch (regErr: any) {
                    console.error('[getCloudManagedProfiles] Auto-registration failed:', regErr.message);
                }
            }
            if (data) {
                let remainingDays: number | null = null;
                let isExpired = false;
                if (data.expires_at) {
                    try {
                        const expDate = new Date(data.expires_at);
                        if (!isNaN(expDate.getTime())) {
                            const diff = expDate.getTime() - Date.now();
                            remainingDays = Math.max(0, Math.ceil(diff / (1000 * 60 * 60 * 24)));
                            isExpired = diff <= 0;
                        }
                    } catch {}
                }
                userData = {
                    email:         data.email,
                    approved:      data.approved,
                    expiresAt:     data.expires_at,
                    remainingDays: remainingDays,
                    isExpired:     isExpired,
                    maxRouters:    data.max_routers,
                    quota:         data.quota,
                    hasPassword:   data.has_password,
                    name:          data.name,
                };
            }
        }

        res.json({ profiles, userData });
    } catch (err: any) {
        console.error('getCloudManagedProfiles error:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * Get aggregated network clients list.
 */
export const getNetworkClients = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const cached = cache.get(`clients:${id}`);
        if (cached) {
            return res.json(cached);
        }

        const [activeRaw, hostsRaw, usersRaw, leasesRaw, schedsRaw, clockRaw, profilesRaw] = await Promise.all([
            internalRouterFetch(req, '/ip/hotspot/active').catch(() => []),
            internalRouterFetch(req, '/ip/hotspot/host').catch(() => []),
            internalRouterFetch(req, '/ip/hotspot/user').catch(() => []),
            internalRouterFetch(req, '/ip/dhcp-server/lease').catch(() => []),
            internalRouterFetch(req, '/system/scheduler').catch(() => []),
            internalRouterFetch(req, '/system/clock').catch(() => null),
            internalRouterFetch(req, '/ip/hotspot/user/profile').catch(() => [])
        ]);

        const active = Array.isArray(activeRaw) ? activeRaw : [];
        const hosts = Array.isArray(hostsRaw) ? hostsRaw : [];
        const users = Array.isArray(usersRaw) ? usersRaw : [];
        const leases = Array.isArray(leasesRaw) ? leasesRaw : [];
        const schedulers = Array.isArray(schedsRaw) ? schedsRaw : [];
        const profiles = Array.isArray(profilesRaw) ? profilesRaw : [];

        const clock = Array.isArray(clockRaw) ? clockRaw[0] : clockRaw;
        let clockDate = clock?.date || '';
        let clockTime = clock?.time || '';

        if (!clockDate || !clockTime) {
            const now = new Date();
            const pad = (n: number) => String(n).padStart(2, '0');
            clockDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
            clockTime = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        }

        const seenMacs = new Set<string>();
        const clients: any[] = [];

        for (const h of hosts) {
            const hostMac = (h['mac-address'] || '').toLowerCase();
            if (hostMac) {
                seenMacs.add(hostMac);
            }

            const session = active.find((s: any) => (s['mac-address'] || '').toLowerCase() === hostMac || s.address === h.address);
            const isOnline = true;
            const userName = session?.user || h.comment || '';
            const userObj = userName ? users.find((u: any) => u.name === userName) : null;
            const lease = leases.find((l: any) => (l['mac-address'] || '').toLowerCase() === hostMac);

            let deviceName = lease?.['host-name'] || h['host-name'] || '';
            if (!deviceName) deviceName = isOnline ? (session?.user || 'Active Client') : 'Offline Client';

            let expDate: string | null = null;
            let expTime: string | null = null;
            const sched = userName ? schedulers.find((s: any) => s.name === `kill_${userName}`) : null;

            if (sched) {
                expDate = sched['start-date'];
                expTime = sched['start-time'];
            } else if (userObj && userObj.comment && userObj.comment.includes('EXP:')) {
                const expMatch = userObj.comment.match(/(?:^|[|\s])EXP:\s*([^\r\n|]+)/i);
                if (expMatch) {
                    const parts = expMatch[1].trim().split(/\s+/);
                    if (parts.length >= 2) {
                        expDate = parts[0];
                        expTime = parts[1];
                    }
                }
            }

            let timeLeftText = '';
            let remainingSeconds: number | null = null;
            if (expDate && expTime) {
                const expDateObj = parseRouterDateTime(expDate, expTime);
                const nowDateObj = parseRouterDateTime(clockDate, clockTime);
                if (expDateObj && nowDateObj) {
                    const diffMs = expDateObj.getTime() - nowDateObj.getTime();
                    if (diffMs <= 0) {
                        remainingSeconds = 0;
                        timeLeftText = 'Expired';
                    } else {
                        remainingSeconds = Math.floor(diffMs / 1000);
                        timeLeftText = formatTimeRemaining(remainingSeconds) || '';
                    }
                }
            }

            if (!timeLeftText && session && session['session-time-left']) {
                const sec = parseRouterTimeToSeconds(session['session-time-left']);
                if (sec !== null) {
                    remainingSeconds = sec;
                    timeLeftText = formatTimeRemaining(sec) || '';
                }
            }

            if (!timeLeftText && userObj && userObj['limit-uptime']) {
                const limitSec = parseRouterTimeToSeconds(userObj['limit-uptime']) || 0;
                const upSec = parseRouterTimeToSeconds(userObj['uptime'] || session?.uptime) || 0;
                if (limitSec > 0) {
                    remainingSeconds = Math.max(0, limitSec - upSec);
                    timeLeftText = formatTimeRemaining(remainingSeconds) || '';
                }
            }

            let limitBytes = 0;
            let remainingBytes: number | null = null;
            if (userObj) {
                const profileObj = profiles.find((p: any) => p.name === userObj.profile);
                const userLimit = parseInt(userObj['limit-bytes-total'], 10) || 0;
                let profileLimit = 0;
                if (profileObj) {
                    profileLimit = parseInt(profileObj['limit-bytes-total'], 10) || 0;
                    if (!profileLimit && profileObj.comment && profileObj.comment.includes('LIMIT:')) {
                        const limitMatch = profileObj.comment.match(/LIMIT:(\d+)/);
                        if (limitMatch) {
                            profileLimit = parseInt(limitMatch[1], 10) * 1024 * 1024;
                        }
                    }
                }
                limitBytes = userLimit || profileLimit;
                if (limitBytes > 0) {
                    const userBytesIn = parseInt(userObj['bytes-in'], 10) || 0;
                    const userBytesOut = parseInt(userObj['bytes-out'], 10) || 0;
                    const sessionBytesIn = session ? (parseInt(session['bytes-in'], 10) || 0) : 0;
                    const sessionBytesOut = session ? (parseInt(session['bytes-out'], 10) || 0) : 0;
                    const usedBytes = userBytesIn + userBytesOut + sessionBytesIn + sessionBytesOut;
                    remainingBytes = Math.max(0, limitBytes - usedBytes);
                }
            }

            const numBytesIn = parseInt(session?.['bytes-in'] || h['bytes-in'] || '0', 10);
            const numBytesOut = parseInt(session?.['bytes-out'] || h['bytes-out'] || '0', 10);
            const isSignedIn = !!(session && (session.user || session['.id'])) || !!(userObj && userObj.profile);

            clients.push({
                id: h['.id'] ? `host-${h['.id']}` : `mac-${hostMac}`,
                sessionId: session?.['.id'] || null,
                name: deviceName,
                user: userName,
                voucherCode: userName,
                macAddress: hostMac,
                mac: hostMac,
                ipAddress: h.address,
                ip: h.address,
                isOnline,
                isSignedIn,
                uptime: session?.uptime || '',
                rxBytes: numBytesIn,
                txBytes: numBytesOut,
                bytesIn: numBytesIn,
                bytesOut: numBytesOut,
                formattedRxBytes: formatBytes(numBytesIn),
                formattedTxBytes: formatBytes(numBytesOut),
                profile: userObj?.profile || '',
                limitUptime: userObj?.['limit-uptime'] || '',
                timeLeft: timeLeftText,
                remainingTime: timeLeftText,
                remainingBytes: remainingBytes,
                remainingSeconds: remainingSeconds,
                limitBytesTotal: limitBytes > 0 ? limitBytes : undefined,
                dataLeft: (remainingBytes !== null && limitBytes > 0) ? formatBytes(remainingBytes) : null,
                remainingData: (remainingBytes !== null && limitBytes > 0) ? formatBytes(remainingBytes) : null,
                dhcpHostName: lease?.['host-name'] || h['host-name'] || '',
                dhcpServer: lease?.server || '',
                agentCircuitId: lease?.['agent-circuit-id'] || '',
                comment: h.comment || lease?.comment || '',
                interface: h.interface || '',
                lastSeen: lease?.['last-seen'] || ''
            });
        }

        for (const l of leases) {
            const leaseMac = (l['mac-address'] || l['active-mac-address'] || '').toLowerCase();
            if (!leaseMac || seenMacs.has(leaseMac)) {
                continue;
            }
            seenMacs.add(leaseMac);

            const isOnline = !!l['active-address'] || !!l['active-mac-address'];
            const ipAddress = l.address || l['active-address'] || '';
            const deviceName = l['host-name'] || l.comment || 'DHCP Client';

            clients.push({
                id: l['.id'] ? `lease-${l['.id']}` : `mac-${leaseMac}`,
                sessionId: null,
                name: deviceName,
                user: '',
                voucherCode: '',
                macAddress: leaseMac,
                mac: leaseMac,
                ipAddress: ipAddress,
                ip: ipAddress,
                isOnline,
                isSignedIn: false,
                uptime: '',
                rxBytes: 0,
                txBytes: 0,
                bytesIn: 0,
                bytesOut: 0,
                formattedRxBytes: '0 B',
                formattedTxBytes: '0 B',
                profile: '',
                limitUptime: '',
                timeLeft: '',
                remainingTime: '',
                dhcpHostName: l['host-name'] || '',
                dhcpServer: l.server || '',
                agentCircuitId: l['agent-circuit-id'] || '',
                comment: l.comment || '',
                interface: l.interface || '',
                lastSeen: l['last-seen'] || ''
            });
        }

        cache.set(`clients:${id}`, clients, 5000);
        res.json(clients);
    } catch (err: any) {
        console.error('Error fetching network clients:', err);
        res.status(500).json({ error: err.message });
    }
};

async function executeRouterScript(req: AuthenticatedRequest, scriptName: string, scriptSource: string): Promise<void> {
    try {
        await internalRouterFetch(req, '/system/script/remove', 'POST', { numbers: scriptName });
    } catch (e) {}

    await internalRouterFetch(req, '/system/script', 'PUT', {
        name: scriptName,
        source: scriptSource
    });

    await internalRouterFetch(req, '/system/script/run', 'POST', { number: scriptName });
}

async function applyTimezoneAndNTP(router: Router, timezone: string, req: AuthenticatedRequest): Promise<void> {
    const targetTz = escapeRouterOS(timezone || router?.timezone || 'Africa/Khartoum');
    const scriptSource = `{
:do { /system clock set time-zone-autodetect=no time-zone-name="${targetTz}" } on-error={
    :do { /system clock set time-zone-name="${targetTz}" } on-error={}
}
:do {
    /system ntp client set enabled=yes
    :do {
        /system ntp client set servers=pool.ntp.org,time.google.com,time.cloudflare.com
    } on-error={
        :do {
            /system ntp client servers remove [find]
            /system ntp client servers add address=pool.ntp.org
            /system ntp client servers add address=time.google.com
        } on-error={}
    }
} on-error={
    :do {
        /ip sntp client set enabled=yes primary-ntp=162.159.200.1 secondary-ntp=1.1.1.1
    } on-error={}
}
}`;
    await executeRouterScript(req, "provision-timezone", scriptSource);
}

async function applyHotspotServer(router: Router, req: AuthenticatedRequest): Promise<void> {
    const scriptSource = `{
:local brName "bridge"
:local activeBridge [/interface bridge find name=bridge]
:if ($activeBridge = "") do={
    :local allBridges [/interface bridge find]
    :if ([:len $allBridges] > 0) do={
        :set brName [/interface bridge get [:pick $allBridges 0] name]
    } else={
        :do { /interface bridge add name=bridge } on-error={}
    }
}
# --- Cleanup Existing Conflicting Configurations ---
:do { /ip hotspot remove [find interface=$brName] } on-error={}
:do { /ip hotspot remove [find name=hotspot1] } on-error={}
:do { /ip hotspot profile remove [find name=hsprof1] } on-error={}
:do { /ip dhcp-server remove [find interface=$brName] } on-error={}
:do { /ip dhcp-server remove [find name=dhcp-hs] } on-error={}
:do { /ip dhcp-server network remove [find address="10.55.55.0/24"] } on-error={}
:do { /ip dhcp-server network remove [find gateway="10.55.55.1"] } on-error={}
:do { /ip pool remove [find name=hs-pool-1] } on-error={}
:do { /ip address remove [find interface=$brName] } on-error={}

# --- LAN IP Configuration ---
:do { /ip address add address=10.55.55.1/24 interface=$brName } on-error={}

# --- IP Pool & DHCP Server Setup ---
:do { /ip pool add name=hs-pool-1 ranges=10.55.55.10-10.55.55.254 } on-error={}
:do { /ip dhcp-server add name=dhcp-hs interface=$brName address-pool=hs-pool-1 disabled=no lease-time=1h } on-error={}
:do { /ip dhcp-server network add address=10.55.55.0/24 gateway=10.55.55.1 dns-server=10.55.55.1 } on-error={}

# --- DNS Configuration ---
:do {
    /ip dns set allow-remote-requests=yes servers=8.8.8.8,1.1.1.1
    :if ([:len [/ip dns static find name="wifi.lan"]] = 0) do={
        /ip dns static add name="wifi.lan" address=10.55.55.1 comment="Hotspot Portal DNS"
    }
    :if ([:len [/ip dns static find name="wifi.net"]] = 0) do={
        /ip dns static add name="wifi.net" address=10.55.55.1 comment="Hotspot Portal DNS"
    }
} on-error={}

# --- Timezone & NTP Configuration ---
:do { /system clock set time-zone-autodetect=no } on-error={}
:do {
    /system ntp client set enabled=yes
    :do {
        /system ntp client set servers=pool.ntp.org,time.google.com,time.cloudflare.com
    } on-error={
        :do {
            /system ntp client servers remove [find]
            /system ntp client servers add address=pool.ntp.org
            /system ntp client servers add address=time.google.com
        } on-error={}
    }
} on-error={
    :do {
        /ip sntp client set enabled=yes primary-ntp=162.159.200.1 secondary-ntp=1.1.1.1
    } on-error={}
}

# --- NAT Masquerade & DNS Hijacking Configuration ---
:do {
    :if ([:len [/ip firewall nat find comment="NAT Masquerade Hotspot LAN"]] = 0) do={
        /ip firewall nat add action=masquerade chain=srcnat src-address=10.55.55.0/24 comment="NAT Masquerade Hotspot LAN"
    }
    :if ([:len [/ip firewall nat find comment="Redirect DNS UDP"]] = 0) do={
        /ip firewall nat add action=redirect chain=dstnat dst-port=53 protocol=udp comment="Redirect DNS UDP"
    }
    :if ([:len [/ip firewall nat find comment="Redirect DNS TCP"]] = 0) do={
        /ip firewall nat add action=redirect chain=dstnat dst-port=53 protocol=tcp comment="Redirect DNS TCP"
    }
} on-error={}

# --- Hotspot Profile & Server Setup ---
:do { /ip hotspot profile add name=hsprof1 hotspot-address=10.55.55.1 dns-name=wifi.lan login-by=mac,cookie,mac-cookie,http-chap,http-pap split-user-domain=no http-cookie-lifetime=30d } on-error={}
:do { /ip hotspot profile set [find] hotspot-address=10.55.55.1 dns-name=wifi.lan http-cookie-lifetime=30d } on-error={}
:do { /ip hotspot add name=hotspot1 interface=$brName address-pool=hs-pool-1 profile=hsprof1 disabled=no } on-error={}
:do { /ip hotspot walled-garden add dst-host=wifi.lan } on-error={}
:do { /ip hotspot walled-garden add dst-host=*.wifi.lan } on-error={}
:do { /ip hotspot walled-garden add dst-host=wifi.net } on-error={}
:do { /ip hotspot walled-garden add dst-host=*.wifi.net } on-error={}
:do { /ip hotspot walled-garden ip add action=accept dst-port=53 protocol=udp } on-error={}
:do { /ip hotspot walled-garden ip add action=accept dst-port=53 protocol=tcp } on-error={}
:do { /ip hotspot walled-garden ip add action=accept dst-address=10.55.55.1 } on-error={}

# --- Ensure Hotspot User Profiles have script execution permissions ---
:do {
    /ip hotspot user profile set [find name=default] shared-users=1
    /ip hotspot user profile set [find] shared-users=1
} on-error={}

# --- Custom Logging Action and Rule for Revenue Polling ---
:do {
    :if ([:len [/system logging action find name=revPollingAction]] = 0) do={
        /system logging action add name=revPollingAction target=memory memory-lines=1000 memory-stop-on-full=no
    }
    :if ([:len [/system logging find action=revPollingAction]] = 0) do={
        /system logging add topics=script,info prefix=REV: action=revPollingAction
    }
} on-error={}

# --- Expired Schedulers Cleanup System ---
:do {
    :do { /system script remove [find name="expired_schedulers_cleanup"] } on-error={}
    :do { /system scheduler remove [find name="expired_schedulers_cleanup_trigger"] } on-error={}
    :do { /system scheduler remove [find name="expired_schedulers_cleanup_startup"] } on-error={}
    :do { /system scheduler remove [find name="expired_schedulers_cleanup_hourly"] } on-error={}
    :do { /system scheduler remove [find name="voucher_cleanup"] } on-error={}
    :do { /system scheduler remove [find name="expired_schedulers_cleanup"] } on-error={}

    /system scheduler add name="expired_schedulers_cleanup" start-time=startup interval=1h policy=read,write,policy,test,api,password on-event={
        :local DateToNum do={
            :local dateStr $1;
            :local year 0;
            :local month 0;
            :local day 0;
            :if ([:pick $dateStr 4] = "-") do={
                :set year [:tonum [:pick $dateStr 0 4]];
                :set month [:tonum [:pick $dateStr 5 7]];
                :set day [:tonum [:pick $dateStr 8 10]];
            } else={
                :local mStr [:pick $dateStr 0 3];
                :set day [:tonum [:pick $dateStr 4 6]];
                :set year [:tonum [:pick $dateStr 7 11]];
                :local months {"jan"=1;"Jan"=1;"feb"=2;"Feb"=2;"mar"=3;"Mar"=3;"apr"=4;"Apr"=4;"may"=5;"May"=5;"jun"=6;"Jun"=6;"jul"=7;"Jul"=7;"aug"=8;"Aug"=8;"sep"=9;"Sep"=9;"oct"=10;"Oct"=10;"nov"=11;"Nov"=11;"dec"=12;"Dec"=12};
                :set month ($months->$mStr);
            }
            :return (($year * 10000) + ($month * 100) + $day);
        };

        :local curDateStr [/system clock get date];
        :local curTime [/system clock get time];
        :local curDateNum [$DateToNum $curDateStr];

        :foreach s in=[/system scheduler find] do={
            :local sName [/system scheduler get $s name];
            :if ([:len $sName] > 5 && [:pick $sName 0 5] = "kill_") do={
                :local sDateStr [/system scheduler get $s start-date];
                :local sTime [/system scheduler get $s start-time];
                :local sDateNum [$DateToNum $sDateStr];
                
                :local hasPassed false;
                :if ($sDateNum < $curDateNum) do={
                    :set hasPassed true;
                } else={
                    :if ($sDateNum = $curDateNum) do={
                        :if ($sTime <= $curTime) do={
                            :set hasPassed true;
                        }
                    }
                }
                
                :if ($hasPassed) do={
                    :do {
                        :local onEvent [/system scheduler get $s on-event];
                        ([:parse $onEvent]);
                    } on-error={
                        /system scheduler remove $s;
                    }
                }
            }
        }
    };
} on-error={}

# --- Prevent Tethering via TTL and Firewall Modifications ---
:do {
    /ip firewall filter disable [find action="fasttrack-connection"]
    /ip firewall connection remove [find]
    /ip firewall mangle remove [find comment~"TTL"]
    /ip firewall mangle remove [find comment~"incoming"]
    /ip firewall mangle remove [find comment~"Strict Hotspot Block"]
    /ip firewall filter remove [find comment~"Strict Hotspot Block"]
    /ip firewall mangle add chain=postrouting out-interface=$brName dst-address-list=!ttl-bypass action=change-ttl new-ttl=set:1 passthrough=no comment="Strict Hotspot Block - Downstream"
    /ip firewall filter add chain=forward in-interface=$brName src-address-list=!ttl-bypass ttl=equal:62 action=drop comment="Strict Hotspot Block - Upstream Android" place-before=0
    /ip firewall filter add chain=forward in-interface=$brName src-address-list=!ttl-bypass ttl=equal:126 action=drop comment="Strict Hotspot Block - Upstream Windows/iOS" place-before=0
} on-error={}
}`;
    await executeRouterScript(req, "provision-hotspot-server", scriptSource);
}

async function applyWifiSSID(router: Router, wifiName: string, req: AuthenticatedRequest): Promise<void> {
    const escapedWifiName = escapeRouterOS(wifiName);
    const scriptSource = `{
:local brName "bridge"
:local activeBridge [/interface bridge find name=bridge]
:if ($activeBridge = "") do={
    :local allBridges [/interface bridge find]
    :if ([:len $allBridges] > 0) do={
        :set brName [/interface bridge get [:pick $allBridges 0] name]
    }
}
# --- Wireless SSID & Bridging Configuration ---
:local finalWifiName "${escapedWifiName}"
:if ($finalWifiName != "") do={
    :do {
        /interface wifi set [find] configuration.ssid=$finalWifiName configuration.mode=ap disabled=no
        /interface wifi set [find] security.authentication-types=""
        
        :foreach wInt in=[/interface wifi find] do={ 
            :local wName [/interface wifi get $wInt name]
            :if ([:len [/interface bridge port find interface=$wName bridge=$brName]] = 0) do={ 
                /interface bridge port add bridge=$brName interface=$wName 
            } 
        }
    } on-error={}

    :do {
        /interface wireless set [find] ssid=$finalWifiName mode=ap-bridge disabled=no
        /interface wireless set [find] security-profile=default
        
        :foreach wInt in=[/interface wireless find] do={ 
            :local wName [/interface wireless get $wInt name]
            :if ([:len [/interface bridge port find interface=$wName bridge=$brName]] = 0) do={ 
                /interface bridge port add bridge=$brName interface=$wName 
            } 
        }
    } on-error={}
}
}`;
    await executeRouterScript(req, "provision-wifi-ssid", scriptSource);
}

async function applyHotspotFiles(router: Router, wifiName: string, req: AuthenticatedRequest): Promise<void> {
    const vpnIp = router.vpnIp || router.host;
    if (!vpnIp) {
        throw new Error("Router VPN IP is not configured or offline");
    }

    const id = router.id;
    const rUser = router.user || 'admin';
    const rPass = router.password || '';
    const tmpHotspotParent = `/tmp/hotspot_provision_demo_${id}`;
    const tmpHotspotPath = path.join(tmpHotspotParent, 'hotspot');

    const candidateDirs = [
        path.join(__dirname, '..'),
        process.cwd(),
        path.resolve(__dirname, '../../..')
    ];
    let serverRootDir = path.join(__dirname, '..');
    for (const dir of candidateDirs) {
        if (fs.existsSync(path.join(dir, 'upload_hotspot.py'))) {
            serverRootDir = dir;
            break;
        }
    }

    const cleanupScriptPath = path.join(serverRootDir, 'cleanup_router.py');
    const uploadScriptPath = path.join(serverRootDir, 'upload_hotspot.py');
    const hotspotDir = path.join(serverRootDir, 'hotspot');

    try {
        fs.rmSync(tmpHotspotParent, { recursive: true, force: true });
        fs.mkdirSync(tmpHotspotPath, { recursive: true });

        const essentialItems = [
            'index.html',
            'login.html',
            'status.html',
            'logout.html',
            'alogin.html',
            'error.html',
            'radvert.html',
            'redirect.html',
            'rlogin.html',
            'errors.txt',
            'favicon.ico',
            'md5.js',
            'js',
            'css',
            'img',
            'xml'
        ];

        for (const item of essentialItems) {
            const srcPath = path.join(hotspotDir, item);
            if (fs.existsSync(srcPath)) {
                const destPath = path.join(tmpHotspotPath, item);
                fs.cpSync(srcPath, destPath, { recursive: true });
            }
        }

        const configJsPath = path.join(tmpHotspotPath, 'js', 'config.js');
        if (fs.existsSync(configJsPath)) {
            let configContent = fs.readFileSync(configJsPath, 'utf8');
            configContent = configContent.replace(/brandName:\s*["'][^"']*["']/g, `brandName: ${JSON.stringify(wifiName)}`);

            fs.writeFileSync(configJsPath, configContent, 'utf8');
            console.log(`[Provision] Updated brandName to "${wifiName}" in ${configJsPath}`);
        }
    } catch (prepErr: any) {
        console.error(`[Provision] Failed to prepare dynamic hotspot config folder:`, prepErr.message);
        throw new Error(`Failed to prepare hotspot assets: ${prepErr.message}`);
    }

    try {
        await execFileAsync('python3', [cleanupScriptPath, vpnIp, rUser, rPass], { timeout: 30000, maxBuffer: 50 * 1024 * 1024 });
    } catch (err: any) {
        console.warn(`[Provision] Warning during hotspot cleanup phase: ${err.message}`);
    }

    try {
        await execFileAsync('python3', [uploadScriptPath, vpnIp, rUser, rPass, tmpHotspotPath], { timeout: 180000, maxBuffer: 50 * 1024 * 1024 });
        console.log(`[Provision] Successfully deployed essential hotspot files to router ${vpnIp}`);
    } catch (err: any) {
        console.error(`[Provision] Failed to upload hotspot files to the router:`, err.message);
        throw new Error(`Failed to upload hotspot files to the router: ${err.message}`);
    } finally {
        try {
            fs.rmSync(tmpHotspotParent, { recursive: true, force: true });
        } catch (cleanErr) { }
    }
}

// Modular Router Provisioning Endpoints
export const provisionTimezone = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) return res.status(404).json({ error: 'Router not found' });
        const { timezone } = req.body;
        const targetTimezone = timezone || router.timezone || 'Africa/Khartoum';

        await applyTimezoneAndNTP(router, targetTimezone, req);

        router.timezone = targetTimezone;
        await updateRouter(id, { timezone: targetTimezone }).catch(err => {
            console.error(`[DB Sync Error] Failed to update timezone for ${id}:`, err.message);
        });

        cache.clearRouterCache(id);
        res.json({ success: true, message: 'Timezone and NTP settings provisioned successfully.' });
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
};

export const provisionHotspotServer = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) return res.status(404).json({ error: 'Router not found' });

        await applyHotspotServer(router, req);

        cache.clearRouterCache(id);
        res.json({ success: true, message: 'Hotspot server setup provisioned successfully.' });
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
};

export const provisionWifiSSID = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) return res.status(404).json({ error: 'Router not found' });
        const { wifiName } = req.body;
        const targetWifiName = wifiName || router.wifiName || 'MikroTik Wi-Fi';

        await applyWifiSSID(router, targetWifiName, req);

        router.wifiName = targetWifiName;
        await updateRouter(id, { wifiName: targetWifiName }).catch(err => {
            console.error(`[DB Sync Error] Failed to update wifiName for ${id}:`, err.message);
        });

        cache.clearRouterCache(id);
        res.json({ success: true, message: 'Wireless SSID provisioned successfully.' });
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
};

export const provisionHotspotFiles = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) return res.status(404).json({ error: 'Router not found' });
        const { wifiName } = req.body;

        const effectiveCustomName = router.useCustomHotspotName ? router.hotspotWifiName : '';
        const finalWifiName = wifiName || effectiveCustomName || router.name || router.wifiName || router.id;

        const jobId = `upload_${id}_${Date.now()}`;
        uploadJobs[jobId] = {
            id: jobId,
            routerId: id,
            status: 'pending',
            progress: 10,
            message: 'Hotspot portal files upload started.',
            error: null
        };

        res.json({ success: true, jobId, status: 'pending', message: 'Hotspot portal files upload started.' });

        (async () => {
            try {
                uploadJobs[jobId].status = 'processing';
                uploadJobs[jobId].progress = 30;
                uploadJobs[jobId].message = 'Uploading portal files to router...';

                await applyHotspotFiles(router, finalWifiName, req);

                cache.clearRouterCache(id);
                uploadJobs[jobId].status = 'completed';
                uploadJobs[jobId].progress = 100;
                uploadJobs[jobId].message = 'Hotspot portal files uploaded successfully.';
            } catch (err: any) {
                console.error(`[Background Hotspot Upload Error] Router: ${id}, Job: ${jobId}`, err);
                uploadJobs[jobId].status = 'failed';
                uploadJobs[jobId].error = err.message || 'Failed to upload hotspot files.';
            } finally {
                setTimeout(() => {
                    delete uploadJobs[jobId];
                }, 10 * 60 * 1000);
            }
        })();
    } catch (err: any) {
        console.error('[provisionHotspotFiles]', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * GET /api/routers/:id/provision/hotspot-files/status/:jobId
 * Get status of background hotspot file upload job.
 */
export const getHotspotUploadJobStatus = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const jobId = req.params.jobId as string;
    const job = uploadJobs[jobId];
    if (!job) {
        return res.status(404).json({ error: 'Upload job not found' });
    }
    res.json(job);
};

/**
 * Update configuration fields of an existing router profile in Supabase.
 */
export const updateRouterProfile = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const {
            name, user, pass, password, model, owners, wifiName, timezone,
            useCustomHotspotName, hotspotWifiName, useCustomPrintLabel, cardPrintLabel
        } = req.body;
        const finalPassword = password !== undefined ? password : pass;

        if (!id) {
            return res.status(400).json({ error: 'Router ID is required' });
        }

        const existing = await fetchRouterRowById(id);
        if (!existing) return res.status(404).json({ error: 'Router not found in cloud' });

        const dbData: Record<string, any> = {};
        if (name                 !== undefined) dbData.name                 = name;
        if (user                 !== undefined) dbData.user                 = user;
        if (finalPassword        !== undefined) dbData.password             = finalPassword;
        if (model                !== undefined) dbData.model                = model;
        if (wifiName             !== undefined) dbData.wifiName             = wifiName;
        if (timezone             !== undefined) dbData.timezone             = timezone;
        if (useCustomHotspotName !== undefined) dbData.useCustomHotspotName  = useCustomHotspotName;
        if (hotspotWifiName      !== undefined) dbData.hotspotWifiName       = hotspotWifiName;
        if (useCustomPrintLabel  !== undefined) dbData.useCustomPrintLabel   = useCustomPrintLabel;
        if (cardPrintLabel       !== undefined) dbData.cardPrintLabel        = cardPrintLabel;
        if (owners !== undefined) {
            const proposedOwners = Array.isArray(owners) ? owners : (typeof owners === 'string' ? owners.split(',').map(e => e.trim()).filter(Boolean) : []);
            // Filter co-owners to only those with quota capacity — silently drop ones at their limit.
            // Exclude this router from each owner's count since we're updating it (it's already theirs).
            dbData.owners = await filterOwnersByQuota(proposedOwners, id);
            if (dbData.owners.length === 0) {
                return res.status(403).json({ error: 'No owners have available router slots. All proposed owners are at their plan limits.' });
            }
        }

        const router = findRouter(id);
        if (router) {
            if (name       !== undefined) router.name        = name;
            if (user       !== undefined) router.user        = user;
            if (finalPassword !== undefined) {
                router.password    = finalPassword;
            }
            if (model                !== undefined) router.model                = model;
            if (wifiName             !== undefined) router.wifiName             = wifiName;
            if (timezone             !== undefined) router.timezone             = timezone;
            if (useCustomHotspotName !== undefined) router.useCustomHotspotName  = useCustomHotspotName;
            if (hotspotWifiName      !== undefined) router.hotspotWifiName       = hotspotWifiName;
            if (useCustomPrintLabel  !== undefined) router.useCustomPrintLabel   = useCustomPrintLabel;
            if (cardPrintLabel       !== undefined) router.cardPrintLabel        = cardPrintLabel;
            if (owners !== undefined)  router.owners = dbData.owners;
        }

        await updateRouter(id, dbData);
        cache.clearRouterCache(id);

        if (timezone !== undefined && router) {
            try {
                await applyTimezoneAndNTP(router, timezone, req);
            } catch (tzErr: any) {
                console.error(`[Timezone Provisioning Warning] Could not apply timezone to router ${id}:`, tzErr.message);
            }
        }

        if (wifiName !== undefined && router) {
            try {
                await applyWifiSSID(router, wifiName, req);
            } catch (wifiErr: any) {
                console.error(`[Wi-Fi Provisioning Warning] Could not apply Wi-Fi SSID to router ${id}:`, wifiErr.message);
            }
        }

        // Immediately sync updated portal brandName, announcement, and academic links into hotspot/js/config.js on the router
        if ((useCustomHotspotName !== undefined || hotspotWifiName !== undefined || wifiName !== undefined || name !== undefined) && router) {
            try {
                await syncPortalConfigToRouter(req, router);
            } catch (portalErr: any) {
                console.warn(`[Settings] Could not live-update hotspot/js/config.js on ${router.host}:`, portalErr.message);
            }
        }

        if (name !== undefined && router && name.trim() !== '') {
            try {
                const escapedName = escapeRouterOS(name.trim());
                const scriptSource = `:do { /system identity set name="${escapedName}" } on-error={}`;
                await executeRouterScript(req, "update-router-identity", scriptSource);
            } catch (nameErr: any) {
                console.error(`[Identity Provisioning Warning] Could not apply router identity to router ${id}:`, nameErr.message);
            }
        }

        res.json({ success: true, message: `Router ${id} updated successfully.` });
    } catch (err: any) {
        console.error(`Error updating router profile for ${req.params.id}:`, err);
        res.status(500).json({ error: err.message });
    }
};

export const deleteRouterProfile = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        if (!id) {
            return res.status(400).json({ error: 'Router ID is required' });
        }

        const existing = await fetchRouterRowById(id);
        if (!existing) return res.status(404).json({ error: 'Router not found in cloud' });

        const userEmail = req.user?.email ? req.user.email.toLowerCase().trim() : '';
        const primaryOwner = existing.owner ? existing.owner.toLowerCase().trim() : '';
        const rawOwners: string[] = Array.isArray(existing.owners)
            ? existing.owners
            : (existing.owner ? [existing.owner] : []);

        const isPrimaryOwner = !!primaryOwner && !!userEmail && userEmail === primaryOwner;

        if (!isPrimaryOwner) {
            // Shared user (co-owner) -> Only remove themselves from owners list
            const updatedOwners = rawOwners.filter((o: any) => String(o).toLowerCase().trim() !== userEmail);
            
            await updateRouter(id, { owners: updatedOwners });

            const cached = findRouter(id);
            if (cached) {
                cached.owners = updatedOwners;
            }

            cache.clearRouterCache(id);
            console.log(`✂️ [Router] Shared user ${userEmail} removed themselves from router ${id}`);
            return res.json({
                success: true,
                message: `Removed yourself from router ${id} shared owners list.`,
                unshared: true
            });
        }

        // Primary owner -> Delete router configuration completely from DB & purge all caches
        await deleteRouterCompletely(id);
        console.log(`🗑️ [Router] Primary owner ${userEmail} deleted router ${id} completely.`);
        res.json({ success: true, message: `Router ${id} deleted successfully.` });
    } catch (err: any) {
        console.error(`Error deleting router profile for ${req.params.id}:`, err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * Fetch physical & wireless interfaces and AP port mapping for a specific router.
 */
export const getRouterInterfaces = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) {
            return res.status(404).json({ error: 'Router not found' });
        }

        const ifacesRaw = await internalRouterFetch(req, '/interface').catch(() => []);

        const interfaces = (Array.isArray(ifacesRaw) ? ifacesRaw : []).map((item: any) => {
            const name = item.name || '';
            return {
                id: item['.id'] || name,
                name: name,
                type: item.type || 'ether',
                running: item.running === 'true' || item.running === true,
                disabled: item.disabled === 'true' || item.disabled === true,
                comment: item.comment || '',
                macAddress: item['mac-address'] || '',
            };
        });

        res.json({
            interfaces
        });
    } catch (err: any) {
        console.error(`[getRouterInterfaces] Error for router ${req.params.id}:`, err.message);
        res.status(500).json({ error: 'Failed to fetch router interfaces', interfaces: [] });
    }
};

/**
 * Fetch active NAT port-forwarding (dstnat) rules for a specific router.
 */
export const getPortForwards = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) {
            return res.status(404).json({ error: 'Router not found' });
        }

        const natRules = await internalRouterFetch(req, '/ip/firewall/nat').catch(() => []);

        const portForwards = (Array.isArray(natRules) ? natRules : [])
            .filter((rule: any) => {
                const chain = rule.chain || '';
                const action = rule.action || '';
                const toAddress = rule['to-addresses'] || '';
                return chain === 'dstnat' && (action === 'dst-nat' || Boolean(toAddress));
            })
            .map((rule: any) => ({
                id: rule['.id'],
                dstPort: rule['dst-port'] || '',
                toAddress: rule['to-addresses'] || '',
                toPort: rule['to-ports'] || rule['dst-port'] || '',
                protocol: rule.protocol || 'tcp',
                comment: rule.comment || '',
                disabled: rule.disabled === 'true' || rule.disabled === true
            }));

        const routerVpnIp = router.wireguard_ip || router.vpnIp || router.ip || router.host || '';

        res.json({
            portForwards,
            routerVpnIp
        });
    } catch (err: any) {
        console.error(`[getPortForwards] Error for router ${req.params.id}:`, err.message);
        res.status(500).json({ error: 'Failed to fetch port forwarding rules', portForwards: [], routerVpnIp: '' });
    }
};

/**
 * Add a NAT port-forwarding (dstnat) rule to the router.
 */
export const addPortForward = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) {
            return res.status(404).json({ error: 'Router not found' });
        }

        const { toAddress, toPort, dstPort, protocol = 'tcp', comment } = req.body;
        if (!toAddress || !dstPort) {
            return res.status(400).json({ error: 'toAddress and dstPort are required' });
        }

        const natPayload: Record<string, any> = {
            chain: 'dstnat',
            action: 'dst-nat',
            'to-addresses': String(toAddress),
            'to-ports': String(toPort || dstPort),
            'dst-port': String(dstPort),
            protocol: String(protocol).toLowerCase(),
            comment: comment || `AP Web: ${toAddress}`
        };

        await internalRouterFetch(req, '/ip/firewall/nat/add', 'POST', natPayload);

        const routerVpnIp = router.wireguard_ip || router.vpnIp || router.ip || router.host || '';

        res.json({
            success: true,
            routerVpnIp
        });
    } catch (err: any) {
        console.error(`[addPortForward] Error for router ${req.params.id}:`, err.message);
        res.status(500).json({ error: err.message || 'Failed to add port forwarding rule' });
    }
};

/**
 * Remove a NAT port-forwarding rule from the router.
 */
export const removePortForward = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) {
            return res.status(404).json({ error: 'Router not found' });
        }

        const { id: ruleId, toAddress } = req.body;

        if (ruleId) {
            await internalRouterFetch(req, '/ip/firewall/nat/remove', 'POST', { '.id': ruleId });
            return res.json({ success: true });
        }

        if (toAddress) {
            const natRules = await internalRouterFetch(req, '/ip/firewall/nat').catch(() => []);
            const matches = (Array.isArray(natRules) ? natRules : []).filter(
                (r: any) => r.chain === 'dstnat' && r['to-addresses'] === toAddress
            );

            for (const m of matches) {
                if (m['.id']) {
                    await internalRouterFetch(req, '/ip/firewall/nat/remove', 'POST', { '.id': m['.id'] }).catch(() => {});
                }
            }
            return res.json({ success: true });
        }

        return res.status(400).json({ error: 'id or toAddress is required' });
    } catch (err: any) {
        console.error(`[removePortForward] Error for router ${req.params.id}:`, err.message);
        res.status(500).json({ error: err.message || 'Failed to remove port forwarding rule' });
    }
};
