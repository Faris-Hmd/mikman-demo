import { Response } from 'express';
import { findRouter } from '../routers/router.store';
import { internalRouterFetch } from './mikrotik.api';
import * as cache from '../../shared/cache';
import { AuthenticatedRequest } from '../../shared/types';

/**
 * Remove an active hotspot session.
 */
export const removeActiveSession = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const { id } = req.body;
    const routerConfig = findRouter(routerId);
    if (!routerConfig) return res.status(404).json({ error: 'Router not found' });

    try {
        await internalRouterFetch(req, '/ip/hotspot/active/remove', 'POST', { ".id": id });
        cache.clearRouterCache(routerId);
        res.json({ success: true });
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: 'Failed to remove active session' });
    }
};

/**
 * Get IP bindings from the router.
 */
export const getIpBindings = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const routerConfig = findRouter(routerId);
    if (!routerConfig) return res.status(404).json({ error: 'Router not found' });

    try {
        const rawBindings = await internalRouterFetch(req, '/ip/hotspot/ip-binding');
        const list = Array.isArray(rawBindings) ? rawBindings : [];
        const normalized = list.map((b: any) => {
            const rawComment = (b.comment || '').trim();
            let category = 'other';
            let cleanComment = rawComment;

            const tagMatch = rawComment.match(/^\[(Mobile|Laptop|AP|Printer|TV|Other)\]\s*(.*)$/i);
            if (tagMatch) {
                category = tagMatch[1].toLowerCase();
                cleanComment = tagMatch[2] || '';
            } else {
                const lower = rawComment.toLowerCase();
                if (lower.includes('phone') || lower.includes('iphone') || lower.includes('android') || lower.includes('galaxy') || lower.includes('mobile')) {
                    category = 'mobile';
                } else if (lower.includes('laptop') || lower.includes('pc') || lower.includes('macbook') || lower.includes('desktop')) {
                    category = 'laptop';
                } else if (lower.includes('ap') || lower.includes('router') || lower.includes('tp-link') || lower.includes('access point') || lower.includes('wifi')) {
                    category = 'ap';
                } else if (lower.includes('printer') || lower.includes('hp') || lower.includes('epson') || lower.includes('canon')) {
                    category = 'printer';
                } else if (lower.includes('tv') || lower.includes('smarttv') || lower.includes('roku') || lower.includes('firestick')) {
                    category = 'tv';
                }
            }

            return {
                id: b['.id'],
                '.id': b['.id'],
                macAddress: b['mac-address'] || '',
                address: b.address || '',
                toAddress: b['to-address'] || '',
                type: b.type || 'regular',
                isBypassed: b.type === 'bypassed',
                comment: cleanComment,
                rawComment: rawComment,
                category,
                disabled: b.disabled === 'true'
            };
        });
        res.json(normalized);
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch IP bindings' });
    }
};

/**
 * Find the best matching DHCP lease for a given MAC address or IP address.
 * Prefers existing static leases, then active/bound leases.
 */
function findBestLease(leases: any[], mac: string, ip: string): any | null {
    const pickBest = (candidates: any[]) => {
        if (candidates.length === 0) return null;
        return (
            candidates.find((l: any) => l.dynamic !== 'true' && l.dynamic !== true) ||
            candidates.find((l: any) => l.status === 'bound' || !!l['active-address']) ||
            candidates[0]
        );
    };

    if (mac) {
        const byMac = leases.filter((l: any) => {
            const leaseMac = (l['mac-address'] || l['active-mac-address'] || '').toUpperCase();
            return leaseMac === mac;
        });
        const bestByMac = pickBest(byMac);
        if (bestByMac) return bestByMac;
    }

    if (ip) {
        const byIp = leases.filter((l: any) => l.address === ip || l['active-address'] === ip);
        const bestByIp = pickBest(byIp);
        if (bestByIp) return bestByIp;
    }

    return null;
}

/**
 * Convert a dynamic DHCP lease to a static lease on MikroTik RouterOS REST API.
 */
async function makeDhcpLeaseStatic(req: AuthenticatedRequest, leaseId: string): Promise<void> {
    try {
        await internalRouterFetch(req, '/ip/dhcp-server/lease/make-static', 'POST', { numbers: leaseId });
    } catch {
        await internalRouterFetch(req, '/ip/dhcp-server/lease/make-static', 'POST', { '.id': leaseId });
    }
}

const TETHER_BYPASS_LIST = 'ttl-bypass';

/**
 * Resolve missing MAC/IP from DHCP leases, hotspot hosts, or ARP table and ensure a static DHCP lease.
 */
async function ensureStaticDhcpLease(
    req: AuthenticatedRequest,
    cleanMac: string,
    cleanIp: string,
    leaseComment: string
): Promise<{ resolvedMac: string; resolvedIp: string; staticLeaseApplied: boolean }> {
    let resolvedMac = cleanMac;
    let resolvedIp = cleanIp;
    let staticLeaseApplied = false;

    const [leasesRaw, hostsRaw, arpsRaw] = await Promise.all([
        internalRouterFetch(req, '/ip/dhcp-server/lease').catch(() => []),
        internalRouterFetch(req, '/ip/hotspot/host').catch(() => []),
        internalRouterFetch(req, '/ip/arp').catch(() => [])
    ]);

    const leases = Array.isArray(leasesRaw) ? leasesRaw : [];
    const hosts = Array.isArray(hostsRaw) ? hostsRaw : [];
    const arps = Array.isArray(arpsRaw) ? arpsRaw : [];

    const matchedLease = findBestLease(leases, resolvedMac, resolvedIp);

    // Resolve missing IP from lease, hotspot host, or ARP table
    if (!resolvedIp && resolvedMac) {
        if (matchedLease) {
            resolvedIp = matchedLease.address || matchedLease['active-address'] || '';
        }
        if (!resolvedIp) {
            const host = hosts.find((h: any) => (h['mac-address'] || '').toUpperCase() === resolvedMac);
            if (host) resolvedIp = host.address || host['to-address'] || '';
        }
        if (!resolvedIp) {
            const arp = arps.find((a: any) => (a['mac-address'] || '').toUpperCase() === resolvedMac);
            if (arp) resolvedIp = arp.address || '';
        }
    }

    // Resolve missing MAC from lease, hotspot host, or ARP table
    if (!resolvedMac && resolvedIp) {
        if (matchedLease) {
            resolvedMac = (matchedLease['mac-address'] || matchedLease['active-mac-address'] || '').toUpperCase();
        }
        if (!resolvedMac) {
            const host = hosts.find((h: any) => h.address === resolvedIp || h['to-address'] === resolvedIp);
            if (host) resolvedMac = (host['mac-address'] || '').toUpperCase();
        }
        if (!resolvedMac) {
            const arp = arps.find((a: any) => a.address === resolvedIp);
            if (arp) resolvedMac = (arp['mac-address'] || '').toUpperCase();
        }
    }

    // Re-check leases in case MAC/IP was resolved from hosts or ARP
    const targetLease = matchedLease || findBestLease(leases, resolvedMac, resolvedIp);

    try {
        if (targetLease && targetLease['.id']) {
            const isDynamic = targetLease.dynamic === 'true' || targetLease.dynamic === true;
            if (isDynamic) {
                await makeDhcpLeaseStatic(req, targetLease['.id']);
            }

            const updatePayload: Record<string, any> = {};
            let needsUpdate = false;

            if (cleanIp && targetLease.address !== cleanIp) {
                updatePayload.address = cleanIp;
                needsUpdate = true;
            }
            if (!targetLease.comment && leaseComment) {
                updatePayload.comment = leaseComment;
                needsUpdate = true;
            }

            if (needsUpdate) {
                let leaseIdToUpdate = targetLease['.id'];
                if (isDynamic) {
                    const refreshedLeases = await internalRouterFetch(req, '/ip/dhcp-server/lease').catch(() => []);
                    const refreshed = findBestLease(Array.isArray(refreshedLeases) ? refreshedLeases : [], resolvedMac, resolvedIp);
                    if (refreshed?.['.id']) {
                        leaseIdToUpdate = refreshed['.id'];
                    }
                }
                await internalRouterFetch(req, '/ip/dhcp-server/lease/set', 'POST', {
                    '.id': leaseIdToUpdate,
                    ...updatePayload
                });
            }
            staticLeaseApplied = true;
        } else if (resolvedMac && resolvedIp) {
            await internalRouterFetch(req, '/ip/dhcp-server/lease/add', 'POST', {
                address: resolvedIp,
                'mac-address': resolvedMac,
                comment: leaseComment
            });
            staticLeaseApplied = true;
        }
    } catch (leaseErr: any) {
        console.warn(`[Hotspot] Failed to make DHCP lease static for ${resolvedMac || resolvedIp}:`, leaseErr?.message || leaseErr);
    }

    return { resolvedMac, resolvedIp, staticLeaseApplied };
}

/**
 * Ensure the Strict Hotspot Block mangle and filter rules exclude the unified ttl-bypass address list.
 */
async function ensureStrictHotspotBlockBypassList(req: AuthenticatedRequest): Promise<void> {
    const negatedList = `!${TETHER_BYPASS_LIST}`;
    const [mangleRaw, filterRaw] = await Promise.all([
        internalRouterFetch(req, '/ip/firewall/mangle').catch(() => []),
        internalRouterFetch(req, '/ip/firewall/filter').catch(() => [])
    ]);

    const mangleRules = Array.isArray(mangleRaw) ? mangleRaw : [];
    const filterRules = Array.isArray(filterRaw) ? filterRaw : [];

    for (const rule of mangleRules) {
        const comment = String(rule.comment || '');
        if (comment.includes('Strict Hotspot Block') && rule['.id'] && rule['dst-address-list'] !== negatedList) {
            await internalRouterFetch(req, '/ip/firewall/mangle/set', 'POST', {
                '.id': rule['.id'],
                'dst-address-list': negatedList
            }).catch((err: any) => {
                console.warn(`[Hotspot] Failed to update mangle rule ${rule['.id']}:`, err?.message || err);
            });
        }
    }

    for (const rule of filterRules) {
        const comment = String(rule.comment || '');
        if (comment.includes('Strict Hotspot Block') && rule['.id'] && rule['src-address-list'] !== negatedList) {
            await internalRouterFetch(req, '/ip/firewall/filter/set', 'POST', {
                '.id': rule['.id'],
                'src-address-list': negatedList
            }).catch((err: any) => {
                console.warn(`[Hotspot] Failed to update filter rule ${rule['.id']}:`, err?.message || err);
            });
        }
    }
}

/**
 * Add a hotspot IP binding.
 * When bypassing a device or IP, also ensures a static DHCP lease so its IP never changes.
 */
export const addIpBinding = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const { macAddress, ipAddress, comment, type = 'bypassed' } = req.body;
    const routerConfig = findRouter(routerId);
    if (!routerConfig) return res.status(404).json({ error: 'Router not found' });

    const cleanMac = typeof macAddress === 'string' ? macAddress.trim().toUpperCase() : '';
    const cleanIp = typeof ipAddress === 'string' ? ipAddress.trim() : '';

    if (!cleanMac && !cleanIp) {
        return res.status(400).json({ error: 'Either macAddress or ipAddress is required' });
    }

    const bindingComment = comment || 'AP Bypassed';
    let resolvedMac = cleanMac;
    let resolvedIp = cleanIp;
    let staticLeaseApplied = false;

    try {
        if (type === 'bypassed') {
            const leaseResult = await ensureStaticDhcpLease(req, resolvedMac, resolvedIp, bindingComment);
            resolvedMac = leaseResult.resolvedMac;
            resolvedIp = leaseResult.resolvedIp;
            staticLeaseApplied = leaseResult.staticLeaseApplied;
        }

        const body: Record<string, any> = {
            type,
            comment: bindingComment
        };
        if (resolvedMac) {
            body['mac-address'] = resolvedMac;
        }
        if (resolvedIp) {
            body.address = resolvedIp;
            body['to-address'] = resolvedIp;
        }

        await internalRouterFetch(req, '/ip/hotspot/ip-binding/add', 'POST', body);
        cache.clearRouterCache(routerId);
        res.json({
            success: true,
            macAddress: resolvedMac || undefined,
            ipAddress: resolvedIp || undefined,
            staticLease: staticLeaseApplied
        });
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: err.message || 'Failed to add IP binding' });
    }
};

/**
 * Remove a hotspot IP binding.
 */
export const removeIpBinding = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const { id } = req.body;
    const routerConfig = findRouter(routerId);
    if (!routerConfig) return res.status(404).json({ error: 'Router not found' });

    try {
        await internalRouterFetch(req, '/ip/hotspot/ip-binding/remove', 'POST', { ".id": id });
        cache.clearRouterCache(routerId);
        res.json({ success: true });
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: 'Failed to remove IP binding' });
    }
};

/**
 * Get firewall address-list entries in the ttl-bypass list (devices allowed to tether).
 */
export const getTetherBypassList = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const routerConfig = findRouter(routerId);
    if (!routerConfig) return res.status(404).json({ error: 'Router not found' });

    try {
        const rawList = await internalRouterFetch(req, '/ip/firewall/address-list');
        const list = Array.isArray(rawList) ? rawList : [];
        const normalized = list
            .filter((item: any) => item.list === TETHER_BYPASS_LIST && item.disabled !== 'true' && item.disabled !== true)
            .map((item: any) => ({
                id: item['.id'],
                '.id': item['.id'],
                address: item.address || '',
                list: item.list || TETHER_BYPASS_LIST,
                comment: item.comment || '',
                disabled: item.disabled === 'true' || item.disabled === true
            }));
        res.json(normalized);
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch tether bypass list' });
    }
};

/**
 * Allow a device to tether by making its DHCP lease static, ensuring the Strict Hotspot Block
 * firewall & mangle rules skip !ttl-bypass, and adding the device's IP to the ttl-bypass list.
 */
export const addTetherBypass = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const { macAddress, ipAddress, comment } = req.body;
    const routerConfig = findRouter(routerId);
    if (!routerConfig) return res.status(404).json({ error: 'Router not found' });

    const cleanMac = typeof macAddress === 'string' ? macAddress.trim().toUpperCase() : '';
    const cleanIp = typeof ipAddress === 'string' ? ipAddress.trim() : '';

    if (!cleanMac && !cleanIp) {
        return res.status(400).json({ error: 'Either macAddress or ipAddress is required' });
    }

    const entryComment = (typeof comment === 'string' && comment.trim()) ? comment.trim() : 'Tether Allowed';

    try {
        const { resolvedMac, resolvedIp, staticLeaseApplied } = await ensureStaticDhcpLease(
            req,
            cleanMac,
            cleanIp,
            entryComment
        );

        if (!resolvedIp) {
            return res.status(400).json({ error: 'Could not resolve IP address for this device' });
        }

        // Ensure Strict Hotspot Block rules exclude !ttl-bypass
        await ensureStrictHotspotBlockBypassList(req);

        // Avoid duplicates in /ip/firewall/address-list
        const rawList = await internalRouterFetch(req, '/ip/firewall/address-list').catch(() => []);
        const list = Array.isArray(rawList) ? rawList : [];
        const existing = list.find((item: any) => item.list === TETHER_BYPASS_LIST && item.address === resolvedIp);

        if (existing && existing['.id']) {
            if (existing.disabled === 'true' || existing.disabled === true) {
                await internalRouterFetch(req, '/ip/firewall/address-list/set', 'POST', {
                    '.id': existing['.id'],
                    disabled: 'false',
                    comment: entryComment
                });
            }
        } else {
            await internalRouterFetch(req, '/ip/firewall/address-list/add', 'POST', {
                list: TETHER_BYPASS_LIST,
                address: resolvedIp,
                comment: entryComment
            });
        }

        cache.clearRouterCache(routerId);
        res.json({
            success: true,
            address: resolvedIp,
            macAddress: resolvedMac || undefined,
            list: TETHER_BYPASS_LIST,
            staticLease: staticLeaseApplied
        });
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: err.message || 'Failed to allow tethering for device' });
    }
};

/**
 * Remove a device from the ttl-bypass address list.
 */
export const removeTetherBypass = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const { id, ipAddress } = req.body;
    const routerConfig = findRouter(routerId);
    if (!routerConfig) return res.status(404).json({ error: 'Router not found' });

    const cleanId = typeof id === 'string' ? id.trim() : '';
    const cleanIp = typeof ipAddress === 'string' ? ipAddress.trim() : '';

    if (!cleanId && !cleanIp) {
        return res.status(400).json({ error: 'Either id or ipAddress is required' });
    }

    try {
        if (cleanId) {
            await internalRouterFetch(req, '/ip/firewall/address-list/remove', 'POST', { '.id': cleanId });
        }

        if (cleanIp) {
            const rawList = await internalRouterFetch(req, '/ip/firewall/address-list').catch(() => []);
            const list = Array.isArray(rawList) ? rawList : [];
            const matches = list.filter(
                (item: any) => item.list === TETHER_BYPASS_LIST && item.address === cleanIp && item['.id'] && item['.id'] !== cleanId
            );
            for (const item of matches) {
                await internalRouterFetch(req, '/ip/firewall/address-list/remove', 'POST', { '.id': item['.id'] });
            }
        }

        cache.clearRouterCache(routerId);
        res.json({ success: true });
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: err.message || 'Failed to remove tether bypass' });
    }
};

/**
 * Get client's MAC and IP by looking up their source IP in the router
 */
export const getMyClientInfo = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const routerConfig = findRouter(routerId);
    if (!routerConfig) return res.status(404).json({ error: 'Router not found' });

    let clientIpStr: string = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || req.ip || '';
    if (clientIpStr.includes(',')) {
        clientIpStr = clientIpStr.split(',')[0].trim();
    }
    if (clientIpStr.startsWith('::ffff:')) {
        clientIpStr = clientIpStr.substring(7);
    }

    try {
        const [leases, hosts] = await Promise.all([
            internalRouterFetch(req, '/ip/dhcp-server/lease').catch(() => []),
            internalRouterFetch(req, '/ip/hotspot/host').catch(() => [])
        ]);

        let foundMac: string | null = null;
        let foundHost: string | null = null;

        const matchedHost = hosts.find((h: any) => h.address === clientIpStr);
        if (matchedHost) {
            foundMac = matchedHost['mac-address'];
            foundHost = matchedHost['host-name'] || matchedHost.comment || '';
        }

        if (!foundMac) {
            const matchedLease = leases.find((l: any) => l.address === clientIpStr || l['active-address'] === clientIpStr);
            if (matchedLease) {
                foundMac = matchedLease['mac-address'];
                foundHost = matchedLease['host-name'] || matchedLease.comment || '';
            }
        }

        if (!foundMac) {
            return res.status(404).json({ 
                error: 'Could not resolve MAC address for your IP address', 
                ip: clientIpStr 
            });
        }

        res.json({
            mac: foundMac,
            ip: clientIpStr,
            hostName: foundHost
        });
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: 'Failed to resolve client info', ip: clientIpStr });
    }
};
