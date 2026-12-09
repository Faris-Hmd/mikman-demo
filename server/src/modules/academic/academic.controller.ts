import { Response } from 'express';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import util from 'util';
import dns from 'dns';
import { AuthenticatedRequest } from '../../shared/types';

const execFileAsync = util.promisify(execFile);
import { findRouter } from '../routers/router.store';
import { internalRouterFetch } from '../hotspot/mikrotik.api';
import {
    saveAttendanceSession,
    listAttendanceSessions,
    deleteAttendanceSession,
    getPortalAnnouncement,
    setPortalAnnouncement,
    AttendanceRecord,
} from './academic.db';

export async function syncPortalConfigToRouter(req: AuthenticatedRequest, router: any, announcementOverride?: string): Promise<boolean> {
    const effectivePortalName = (router.useCustomHotspotName && router.hotspotWifiName)
        ? router.hotspotWifiName
        : (router.name || router.wifiName || router.id);

    let announcement = announcementOverride;
    if (announcement === undefined) {
        const saved = await getPortalAnnouncement(router.id);
        announcement = saved.message || '';
    }

    // Build dynamic academic links from the router's live Walled Garden entries (with sensible defaults)
    let academicLinks: Array<{ label: string; url: string }> = [
        { label: 'موقع الجامعة', url: 'https://neelain.edu.sd' },
        { label: 'التعليم الإلكتروني', url: 'https://elearning.neelain.edu.sd' },
    ];
    try {
        const wgRows = await internalRouterFetch(req, '/ip/hotspot/walled-garden', 'GET', null, router, 4000, 0);
        const hostEntries = wgRows.filter((r: any) => {
            const h = String(r['dst-host'] || '').toLowerCase();
            return h && r.disabled !== 'true' && r.disabled !== true && !h.includes('wifi.lan') && !h.includes('wifi.net');
        });
        if (hostEntries.length > 0) {
            academicLinks = hostEntries.map((r: any) => {
                const cleanHost = String(r['dst-host']).replace(/^\*+\.?/, '');
                const label = (r.comment && r.comment !== 'Al-Neelain Academic') ? r.comment : cleanHost;
                return { label, url: `https://${cleanHost}` };
            });
        }
    } catch {}

    const candidateDirs = [
        path.join(__dirname, '..', '..', '..'),
        process.cwd(),
        path.join(__dirname, '..'),
    ];
    const serverRoot = candidateDirs.find(d => fs.existsSync(path.join(d, 'upload_hotspot.py')) && fs.existsSync(path.join(d, 'hotspot', 'js', 'config.js')));
    if (!serverRoot) return false;

    const tmpParent = `/tmp/hotspot_sync_${router.id}_${Date.now()}`;
    const tmpHotspot = path.join(tmpParent, 'hotspot');
    try {
        fs.mkdirSync(tmpParent, { recursive: true });
        fs.cpSync(path.join(serverRoot, 'hotspot'), tmpHotspot, { recursive: true });

        const tmpConfigPath = path.join(tmpHotspot, 'js', 'config.js');
        let configContent = fs.readFileSync(tmpConfigPath, 'utf8');
        configContent = configContent.replace(/brandName:\s*["'][^"']*["']/g, `brandName: ${JSON.stringify(effectivePortalName)}`);
        configContent = configContent.replace(/announcement:\s*["'][^"']*["']/g, `announcement: ${JSON.stringify(announcement)}`);
        configContent = configContent.replace(/academicLinks:\s*\[[\s\S]*?\]/m, `academicLinks: ${JSON.stringify(academicLinks)}`);
        fs.writeFileSync(tmpConfigPath, configContent, 'utf8');

        const uploadScript = path.join(serverRoot, 'upload_hotspot.py');
        const host = router.vpnIp || router.host;
        await execFileAsync('python3', [uploadScript, host, router.user || 'admin', router.password || '', tmpHotspot], { timeout: 60000 });
        console.log(`[PortalSync] Auto-uploaded hotspot portal (brand="${effectivePortalName}", ann=${announcement.length}ch, links=${academicLinks.length}) to ${host}`);
        return true;
    } finally {
        try { fs.rmSync(tmpParent, { recursive: true, force: true }); } catch {}
    }
}

// ── 1. Wi-Fi Attendance Tracking ─────────────────────────────────────────────

export const captureAttendance = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) return res.status(404).json({ error: 'Router not found' });

        const courseName = (req.body?.courseName || 'General Lecture').toString().trim() || 'General Lecture';

        const [activeUsers, dhcpLeases] = await Promise.all([
            internalRouterFetch(req, '/ip/hotspot/active', 'GET', null, router, 6000, 1).catch(() => []),
            internalRouterFetch(req, '/ip/dhcp-server/lease', 'GET', null, router, 6000, 0).catch(() => []),
        ]);

        const macToHost = new Map<string, string>();
        for (const l of dhcpLeases) {
            const mac = (l['mac-address'] || l['active-mac-address'] || '').toLowerCase();
            const host = l['host-name'] || '';
            if (mac && host) macToHost.set(mac, host);
        }

        const seenMacs = new Set<string>();
        const records: AttendanceRecord[] = [];
        for (const u of activeUsers) {
            const mac = (u['mac-address'] || '').toLowerCase();
            if (mac && seenMacs.has(mac)) continue;
            if (mac) seenMacs.add(mac);

            records.push({
                studentCode: u.user || 'unknown',
                deviceName: macToHost.get(mac) || u.user || 'Student Device',
                macAddress: u['mac-address'] || '',
                ipAddress: u.address || '',
                uptime: u.uptime || '0s',
            });
        }

        const session = await saveAttendanceSession({
            id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            routerId: id,
            hallName: router.name || id,
            courseName,
            capturedAt: new Date().toISOString(),
            studentCount: records.length,
            records,
        });

        return res.json({ success: true, session });
    } catch (err: any) {
        console.error('[Academic] captureAttendance error:', err.message);
        return res.status(500).json({ error: err.message || 'Failed to capture attendance' });
    }
};

export const getAttendanceHistory = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const sessions = await listAttendanceSessions(id);
        return res.json({ success: true, sessions });
    } catch (err: any) {
        return res.status(500).json({ error: err.message });
    }
};

export const removeAttendanceSession = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const sessionId = req.params.sessionId as string;
        await deleteAttendanceSession(sessionId);
        return res.json({ success: true });
    } catch (err: any) {
        return res.status(500).json({ error: err.message });
    }
};

// ── 2. Campus Portal Announcement Banner ─────────────────────────────────────

export const getAnnouncement = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const data = await getPortalAnnouncement(id);
        return res.json({ success: true, ...data });
    } catch (err: any) {
        return res.status(500).json({ error: err.message });
    }
};

export const updateAnnouncement = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) return res.status(404).json({ error: 'Router not found' });

        const message = (req.body?.message ?? '').toString().trim();
        const saved = await setPortalAnnouncement(id, message);

        let syncedToRouter = false;
        try {
            syncedToRouter = await syncPortalConfigToRouter(req, router, message);
        } catch (syncErr: any) {
            console.warn('[Academic] Announcement saved to DB, router sync skipped:', syncErr.message);
        }

        return res.json({ success: true, ...saved, syncedToRouter });
    } catch (err: any) {
        return res.status(500).json({ error: err.message });
    }
};

// ── 3. Free Academic Walled Garden (Zero-Rated University Sites) ─────────────

export const getWalledGarden = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) return res.status(404).json({ error: 'Router not found' });

        const rows = await internalRouterFetch(req, '/ip/hotspot/walled-garden', 'GET', null, router, 6000, 1);
        const entries = rows
            .filter((r: any) => r['dst-host'])
            .map((r: any) => ({
                id: r['.id'],
                host: r['dst-host'],
                action: r.action || 'allow',
                comment: r.comment || '',
                disabled: r.disabled === 'true' || r.disabled === true,
            }));

        return res.json({ success: true, entries });
    } catch (err: any) {
        return res.status(500).json({ error: err.message || 'Failed to read walled garden' });
    }
};

export const addWalledGarden = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const router = findRouter(id);
        if (!router) return res.status(404).json({ error: 'Router not found' });

        let host = (req.body?.host || '').toString().trim().toLowerCase();
        host = host.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        if (!host || !/^[a-z0-9.*-]+$/.test(host)) {
            return res.status(400).json({ error: 'Please enter a valid domain (e.g. *neelain.edu.sd).' });
        }

        const comment = (req.body?.comment || 'Al-Neelain Academic').toString().trim();

        const existing = await internalRouterFetch(req, '/ip/hotspot/walled-garden', 'GET', null, router, 6000, 0).catch(() => []);
        if (existing.some((r: any) => (r['dst-host'] || '').toLowerCase() === host)) {
            return res.json({ success: true, alreadyExists: true, host });
        }

        await internalRouterFetch(req, '/ip/hotspot/walled-garden', 'PUT', {
            'dst-host': host,
            action: 'allow',
            comment,
        }, router, 6000, 0);

        // Also add all resolved IPv4s (handles multi-IP Cloudflare/CDN domains like neelain.edu.sd) to /ip/hotspot/walled-garden/ip
        const cleanDomain = host.replace(/^\*+\.?/, '');
        if (cleanDomain) {
            const ips = new Set<string>();
            for (const candidate of [cleanDomain, `www.${cleanDomain}`]) {
                try {
                    const resolved = await dns.promises.resolve4(candidate);
                    resolved.forEach(ip => ips.add(ip));
                } catch {}
            }
            if (ips.size > 0) {
                const existingIpRules = await internalRouterFetch(req, '/ip/hotspot/walled-garden/ip', 'GET', null, router, 4000, 0).catch(() => []);
                for (const ip of ips) {
                    if (!existingIpRules.some((r: any) => r['dst-address'] === ip)) {
                        await internalRouterFetch(req, '/ip/hotspot/walled-garden/ip', 'PUT', {
                            'dst-address': ip,
                            action: 'accept',
                            comment: `Academic: ${cleanDomain}`,
                        }, router, 6000, 0).catch(() => {});
                    }
                }
            } else {
                await internalRouterFetch(req, '/ip/hotspot/walled-garden/ip', 'PUT', {
                    'dst-host': cleanDomain,
                    action: 'accept',
                    comment: `Academic: ${cleanDomain}`,
                }, router, 6000, 0).catch(() => {});
            }
        }

        await syncPortalConfigToRouter(req, router).catch(e => console.warn('[PortalSync] skipped:', e.message));
        return res.json({ success: true, host });
    } catch (err: any) {
        return res.status(500).json({ error: err.message || 'Failed to add academic domain' });
    }
};

export const removeWalledGarden = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const entryId = req.params.entryId as string;
        const router = findRouter(id);
        if (!router) return res.status(404).json({ error: 'Router not found' });

        // Find matching dst-host before deleting so we also clean /ip/hotspot/walled-garden/ip
        const wgList = await internalRouterFetch(req, '/ip/hotspot/walled-garden', 'GET', null, router, 4000, 0).catch(() => []);
        const target = wgList.find((r: any) => r['.id'] === entryId);
        const cleanDomain = target?.['dst-host'] ? String(target['dst-host']).replace(/^\*+\.?/, '') : '';

        await internalRouterFetch(req, `/ip/hotspot/walled-garden/${encodeURIComponent(entryId)}`, 'DELETE', null, router, 6000, 0);

        if (cleanDomain) {
            const wgIpList = await internalRouterFetch(req, '/ip/hotspot/walled-garden/ip', 'GET', null, router, 4000, 0).catch(() => []);
            for (const ipEntry of wgIpList) {
                const matchesHost = (ipEntry['dst-host'] || '').toLowerCase() === cleanDomain.toLowerCase();
                const matchesComment = (ipEntry.comment || '').toLowerCase() === `academic: ${cleanDomain.toLowerCase()}`;
                if (matchesHost || matchesComment) {
                    await internalRouterFetch(req, `/ip/hotspot/walled-garden/ip/${encodeURIComponent(ipEntry['.id'])}`, 'DELETE', null, router, 4000, 0).catch(() => {});
                }
            }
        }

        await syncPortalConfigToRouter(req, router).catch(e => console.warn('[PortalSync] skipped:', e.message));
        return res.json({ success: true });
    } catch (err: any) {
        return res.status(500).json({ error: err.message || 'Failed to remove domain' });
    }
};
