/**
 * Controller for managing MikroTik Hotspot user profiles.
 */
import { Response } from 'express';
import { internalRouterFetch } from './mikrotik.api';
import { getAllRouters } from '../routers/router.store';
import * as cache from '../../shared/cache';
import { logRecord } from '../../shared/supabase';
import { generateProfileScript, normalizeProfile, formatPriceBadge } from './hotspot.utils';
import { AuthenticatedRequest } from '../../shared/types';

/**
 * Get hotspot user profiles.
 */
export const getProfiles = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const cached = cache.get(`profiles:${routerId}`);
    if (cached) {
        return res.json(cached);
    }

    try {
        let usersRaw = cache.get(`users:${routerId}`);
        const [data, users] = await Promise.all([
            internalRouterFetch(req, '/ip/hotspot/user/profile'),
            usersRaw ? Promise.resolve(usersRaw) : internalRouterFetch(req, '/ip/hotspot/user/print', 'POST', {
                ".proplist": ["profile"]
            }, null, 10000).catch(() => [])
        ]);

        const userCountMap: Record<string, number> = {};
        if (Array.isArray(users)) {
            for (const u of users) {
                if (u.profile) {
                    userCountMap[u.profile] = (userCountMap[u.profile] || 0) + 1;
                }
            }
        }

        const parsedData = data.map((p: any) => {
            const norm = normalizeProfile(p);
            const validity = norm.validity || 'unlimited';
            const isUnlTime = !validity || validity.toLowerCase() === 'unlimited' || validity.toLowerCase() === '0d' || validity === '0' || validity.toLowerCase() === '0h';
            const validityBadge = isUnlTime ? '∞' : validity.toUpperCase();
            const dataBadge = (!norm.limitMB || norm.limitMB <= 0) ? '∞' : (norm.limitMB >= 1024 ? `${(norm.limitMB / 1024).toFixed(1).replace(/\.0$/, '')} GB` : `${norm.limitMB} MB`);
            const formattedPrice = formatPriceBadge(norm.price);

            return {
                ...p,
                comment: norm.comment,
                validity: norm.validity,
                validityBadge,
                limitMB: norm.limitMB,
                dataBadge,
                printLabel: norm.printLabel,
                revenue: norm.revenue != null ? String(norm.revenue) : '',
                price: norm.price,
                formattedPrice: formattedPrice || undefined,
                rateLimit: norm.rateLimit,
                isUnlimited: norm.isUnlimited,
                vouchersCount: userCountMap[p.name] || 0
            };
        });

        const filtered = parsedData.filter((p: any) => p.name !== 'default');
        cache.set(`profiles:${routerId}`, filtered, 5000);
        res.json(filtered);
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: 'Failed to retrieve profiles' });
    }
};

/**
 * Delete a hotspot user profile.
 */
export const removeProfile = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const { id } = req.body;

    try {
        let profileName = '';
        try {
            const profiles = await internalRouterFetch(req, '/ip/hotspot/user/profile');
            const profile = profiles.find((p: any) => p['.id'] === id || p.name === id);
            if (profile) {
                profileName = profile.name;
            }
        } catch (err: any) {
            console.error('Failed to pre-fetch profile name:', err);
        }

        if (profileName) {
            try {
                const users = await internalRouterFetch(req, '/ip/hotspot/user');
                if (Array.isArray(users)) {
                    const assignedUsers = users.filter((u: any) => u.profile === profileName);
                    if (assignedUsers.length > 0) {
                        return res.status(400).json({
                            error: `Cannot delete profile "${profileName}". It is assigned to ${assignedUsers.length} user(s) on the router.`,
                            code: 'PROFILE_IN_USE',
                            profileName,
                            userCount: assignedUsers.length
                        });
                    }
                }
            } catch (err: any) {
                console.error('Failed to fetch users to check profile dependency:', err);
            }
        }

        await internalRouterFetch(req, '/ip/hotspot/user/profile/remove', 'POST', { ".id": id });
        cache.clearRouterCache(routerId);

        const details: Record<string, any> = {};
        if (id !== undefined) details.id = id;
        if (profileName) details.name = profileName;

        await logRecord(routerId, 'DELETE_PROFILE', req.user?.email, details);

        res.json({ success: true });
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: err.message || 'Failed to delete profile' });
    }
};

/**
 * Rename/Modify a hotspot user profile.
 */
export const renameProfile = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const { id, name, printLabel, revenue, validity, limitMB } = req.body;

    try {
        const profiles = await internalRouterFetch(req, '/ip/hotspot/user/profile');
        const profile = profiles.find((p: any) => p['.id'] === id);
        if (!profile) throw new Error(`Profile ${id} not found on router`);

        let commentStr = profile.comment || '';
        const onLogin = profile['on-login'] || '';
        if (onLogin.includes('#METADATA:')) {
            const match = onLogin.match(/#METADATA:([^\r\n]+)/);
            if (match) {
                commentStr = match[1];
            }
        }

        const parts = commentStr.split('|').filter(Boolean);
        const oldPrintLabelPart = parts.find((pt: string) => pt.startsWith('PRINT_LABEL:'));
        const oldPrintLabel = oldPrintLabelPart ? oldPrintLabelPart.split(':')[1] || '' : '';
        const oldRevenuePart = parts.find((pt: string) => pt.startsWith('REVENUE:'));
        const oldRevenue = oldRevenuePart ? oldRevenuePart.split(':')[1] || '' : '';
        const oldValidityPart = parts.find((pt: string) => pt.startsWith('VALIDITY:'));
        const oldValidity = oldValidityPart ? oldValidityPart.split(':')[1] || '' : '';
        const oldLimitPart = parts.find((pt: string) => pt.startsWith('LIMIT:'));
        const oldLimitMB = oldLimitPart ? parseInt(oldLimitPart.split(':')[1], 10) || 0 : 0;

        const changes: Record<string, any> = {};
        if (name && name !== profile.name) {
            changes.name = { from: profile.name, to: name };
        }
        const cleanPrintLabel = printLabel !== undefined && printLabel !== null ? printLabel.trim() : '';
        if (printLabel !== undefined && cleanPrintLabel !== oldPrintLabel) {
            changes.printLabel = { from: oldPrintLabel, to: cleanPrintLabel };
        }
        const cleanRevenue = revenue !== undefined && revenue !== null ? String(revenue).trim() : '';
        if (revenue !== undefined && cleanRevenue !== oldRevenue) {
            changes.revenue = {
                from: oldRevenue ? parseFloat(oldRevenue) : 0,
                to: cleanRevenue ? parseFloat(cleanRevenue) : 0
            };
        }
        const cleanValidity = validity !== undefined && validity !== null ? String(validity).trim() : '';
        if (validity !== undefined && cleanValidity !== oldValidity) {
            changes.validity = { from: oldValidity, to: cleanValidity };
        }
        const cleanLimitMB = limitMB !== undefined && limitMB !== null ? parseInt(String(limitMB), 10) : undefined;
        if (cleanLimitMB !== undefined && cleanLimitMB !== oldLimitMB) {
            changes.limitMB = { from: oldLimitMB, to: cleanLimitMB };
        }

        const effectiveLimitMB = cleanLimitMB !== undefined ? cleanLimitMB : oldLimitMB;

        let newParts = parts.filter((pt: string) => !pt.startsWith('PRINT_LABEL:') && !pt.startsWith('REVENUE:') && !pt.startsWith('VALIDITY:') && !pt.startsWith('LIMIT:'));
        if (printLabel !== undefined && printLabel.trim() !== '') {
            newParts.push(`PRINT_LABEL:${printLabel.trim()}`);
        }
        if (revenue !== undefined && revenue !== null && String(revenue).trim() !== '') {
            newParts.push(`REVENUE:${String(revenue).trim()}`);
        }
        if (effectiveLimitMB > 0) {
            newParts.push(`LIMIT:${effectiveLimitMB}`);
        }

        const body: Record<string, any> = { ".id": id };
        if (name) body.name = name;

        let storedValidity: string | null = null;
        if (validity !== undefined && validity !== null && String(validity).trim() !== '') {
            const rawV = String(validity).trim();
            if (rawV === '0d' || rawV === '0h' || rawV === '0m' || rawV === '0' || rawV === 'unlimited') {
                storedValidity = 'unlimited';
            } else {
                storedValidity = rawV;
            }
        } else {
            if (oldValidity) {
                storedValidity = oldValidity;
            } else if (onLogin) {
                const addDaysMatch = onLogin.match(/:local addDays (\d+);/);
                const addHoursMatch = onLogin.match(/:local addHours (\d{2}):(\d{2}):(\d{2});/);
                if (addDaysMatch && addHoursMatch) {
                    const days = parseInt(addDaysMatch[1], 10);
                    const hours = parseInt(addHoursMatch[1], 10);
                    const mins = parseInt(addHoursMatch[2], 10);
                    if (days > 0) {
                        storedValidity = `${days}d`;
                    } else if (hours > 0) {
                        storedValidity = `${hours}h`;
                    } else if (mins > 0) {
                        storedValidity = `${mins}m`;
                    } else {
                        storedValidity = 'unlimited';
                    }
                } else if (onLogin.includes('kill_')) {
                    const profileNameLower = (name || profile.name || '').toLowerCase();
                    const dayMatch = profileNameLower.match(/(\d+)\s*(d|day)/);
                    const hrMatch = profileNameLower.match(/(\d+)\s*(h|hr|hour)/);
                    const minMatch = profileNameLower.match(/(\d+)\s*(m|min)/);
                    if (dayMatch) {
                        storedValidity = `${dayMatch[1]}d`;
                    } else if (hrMatch) {
                        storedValidity = `${hrMatch[1]}h`;
                    } else if (minMatch) {
                        storedValidity = `${minMatch[1]}m`;
                    } else {
                        storedValidity = 'unlimited';
                    }
                } else {
                    storedValidity = 'unlimited';
                }
            } else {
                storedValidity = 'unlimited';
            }
        }

        const effectiveRevenue = revenue !== undefined ? revenue
            : (oldRevenue ? parseFloat(oldRevenue) : 0);
        const effectiveName = name || profile.name || 'profile';

        newParts.push(`VALIDITY:${storedValidity}`);
        const finalMetadataStr = newParts.join('|');
        const newScript = `#METADATA:${finalMetadataStr}\r\n` + generateProfileScript(storedValidity, effectiveRevenue, effectiveName);
        body['on-login'] = newScript;
        body['on-logout'] = `:local userNow $user;\r\n` +
            `:local limitBytes 0;\r\n` +
            `:do { :set limitBytes [/ip hotspot user get [find name=$userNow] limit-bytes-total] } on-error={};\r\n` +
            `:local isExhausted false;\r\n` +
            `:if ($cause = "traffic-limit") do={ :set isExhausted true };\r\n` +
            `:if ($limitBytes > 0) do={\r\n` +
            `    :local bytesIn [/ip hotspot user get [find name=$userNow] bytes-in];\r\n` +
            `    :local bytesOut [/ip hotspot user get [find name=$userNow] bytes-out];\r\n` +
            `    :if (($bytesIn + $bytesOut) >= $limitBytes) do={ :set isExhausted true };\r\n` +
            `};\r\n` +
            `:if ($isExhausted = true) do={\r\n` +
            `    :local dateNow [/system clock get date];\r\n` +
            `    :local timeNow [/system clock get time];\r\n` +
            `    :local existingComment [/ip hotspot user get [find name=$userNow] comment];\r\n` +
            `    :if ([:len [:find $existingComment "EXP:"]] = 0) do={\r\n` +
            `        /ip hotspot user set [find name=$userNow] comment=($existingComment . " | EXP:" . $dateNow . " " . $timeNow);\r\n` +
            `    };\r\n` +
            `    /ip hotspot cookie remove [find user=$userNow];\r\n` +
            `};`;

        await internalRouterFetch(req, '/ip/hotspot/user/profile/set', 'POST', body);

        const targetProfileName = name || profile.name;

        // Synchronize limit-bytes-total across all existing users assigned to this profile
        if (limitMB !== undefined && limitMB !== null) {
            const newBytesLimit = effectiveLimitMB > 0 ? (effectiveLimitMB * 1024 * 1024).toString() : "0";
            try {
                const profileUsers = await internalRouterFetch(req, '/ip/hotspot/user', 'GET', null, null, 15000).catch(() => []);
                const matchingUserIds = (profileUsers || [])
                    .filter((u: any) => u.profile === targetProfileName)
                    .map((u: any) => u['.id']);
                if (matchingUserIds.length > 0) {
                    await internalRouterFetch(req, '/ip/hotspot/user/set', 'POST', {
                        ".id": matchingUserIds.join(','),
                        "limit-bytes-total": newBytesLimit
                    }).catch(err => console.warn('Bulk user limit update warning:', err.message));
                }
            } catch (userSyncErr: any) {
                console.warn('Failed to bulk sync users limit-bytes-total:', userSyncErr.message);
            }
        }

        cache.clearRouterCache(routerId);

        if (Object.keys(changes).length > 0) {
            await logRecord(routerId, 'EDIT_PROFILE', req.user?.email, {
                id,
                name: profile.name,
                changes
            });
        }

        res.json({ success: true });
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: err.message || 'Failed to rename profile' });
    }
};

/**
 * Create a hotspot user profile with validity-expiration scripts.
 */
export const addProfile = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const { name, validity, limitMB, isUnlimited, printLabel, revenue } = req.body;

    try {
        const parts = [];
        const limitMBNum = (limitMB !== undefined && limitMB !== null) ? parseInt(String(limitMB), 10) : 0;
        if (limitMBNum > 0) parts.push(`LIMIT:${limitMBNum}`);
        if (isUnlimited) parts.push(`END_BY_USAGE:true`);
        if (printLabel && printLabel.trim()) parts.push(`PRINT_LABEL:${printLabel.trim()}`);
        if (revenue !== undefined && revenue !== null && String(revenue).trim() !== '') {
            parts.push(`REVENUE:${String(revenue).trim()}`);
        }
        parts.push(`VALIDITY:${isUnlimited ? 'unlimited' : (validity || 'unlimited')}`);

        const metadataComment = parts.length > 0 ? `#METADATA:${parts.join('|')}\r\n` : '';
        const script = metadataComment + generateProfileScript(isUnlimited ? 'unlimited' : validity, revenue, name);

        const body: Record<string, any> = {
            name,
            "shared-users": "1"
        };
        if (script) body["on-login"] = script;
        body["on-logout"] = `:local userNow $user;\r\n` +
            `:local limitBytes 0;\r\n` +
            `:do { :set limitBytes [/ip hotspot user get [find name=$userNow] limit-bytes-total] } on-error={};\r\n` +
            `:local isExhausted false;\r\n` +
            `:if ($cause = "traffic-limit") do={ :set isExhausted true };\r\n` +
            `:if ($limitBytes > 0) do={\r\n` +
            `    :local bytesIn [/ip hotspot user get [find name=$userNow] bytes-in];\r\n` +
            `    :local bytesOut [/ip hotspot user get [find name=$userNow] bytes-out];\r\n` +
            `    :if (($bytesIn + $bytesOut) >= $limitBytes) do={ :set isExhausted true };\r\n` +
            `};\r\n` +
            `:if ($isExhausted = true) do={\r\n` +
            `    :local dateNow [/system clock get date];\r\n` +
            `    :local timeNow [/system clock get time];\r\n` +
            `    :local existingComment [/ip hotspot user get [find name=$userNow] comment];\r\n` +
            `    :if ([:len [:find $existingComment "EXP:"]] = 0) do={\r\n` +
            `        /ip hotspot user set [find name=$userNow] comment=($existingComment . " | EXP:" . $dateNow . " " . $timeNow);\r\n` +
            `    };\r\n` +
            `    /ip hotspot cookie remove [find user=$userNow];\r\n` +
            `};`;

        const result = await internalRouterFetch(req, '/ip/hotspot/user/profile/add', 'POST', body);
        cache.clearRouterCache(routerId);

        const details: Record<string, any> = {};
        if (name !== undefined) details.name = name;
        if (validity !== undefined) details.validity = validity;
        if (limitMB !== undefined) details.limitMB = limitMB;
        if (isUnlimited !== undefined) details.isUnlimited = isUnlimited;
        if (printLabel !== undefined) details.printLabel = printLabel;
        details.revenue = revenue ? parseFloat(revenue) : 0;

        await logRecord(routerId, 'CREATE_PROFILE', req.user?.email, details);

        res.json(result[0] || {});
    } catch (err: any) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * Bulk sync / update on-login scripts across all hotspot user profiles on a single router.
 */
export const syncAllProfilesScripts = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    try {
        const profiles = await internalRouterFetch(req, '/ip/hotspot/user/profile');
        if (!Array.isArray(profiles)) {
            return res.status(500).json({ error: 'Failed to fetch profiles from router' });
        }

        let updatedCount = 0;
        for (const p of profiles) {
            if (p.name === 'default') continue;

            const id = p['.id'];
            let commentStr = p.comment || '';
            const onLogin = p['on-login'] || '';

            if (onLogin.includes('#METADATA:')) {
                const match = onLogin.match(/#METADATA:([^\r\n]+)/);
                if (match) {
                    commentStr = match[1];
                }
            }

            const parts = commentStr.split('|').filter(Boolean);
            const valPart = parts.find((pt: string) => pt.startsWith('VALIDITY:'));
            const revPart = parts.find((pt: string) => pt.startsWith('REVENUE:'));

            let validity = valPart ? valPart.split(':')[1] || '' : '';
            const revenue = revPart ? revPart.split(':')[1] || '0' : '0';

            if (!validity && onLogin) {
                const addDaysMatch = onLogin.match(/:local addDays (\d+);/);
                const addHoursMatch = onLogin.match(/:local addHours (\d{2}):(\d{2}):(\d{2});/);
                if (addDaysMatch && addHoursMatch) {
                    const days = parseInt(addDaysMatch[1], 10);
                    const hours = parseInt(addHoursMatch[1], 10);
                    if (days > 0) validity = `${days}d`;
                    else if (hours > 0) validity = `${hours}h`;
                }
            }

            if (!validity) {
                const nameLower = p.name.toLowerCase();
                if (nameLower.includes('unlimited')) validity = 'unlimited';
                else {
                    const dayMatch = nameLower.match(/(\d+)\s*(d|day)/);
                    const hrMatch = nameLower.match(/(\d+)\s*(h|hr|hour)/);
                    if (dayMatch) validity = `${dayMatch[1]}d`;
                    else if (hrMatch) validity = `${hrMatch[1]}h`;
                    else validity = 'unlimited';
                }
            }

            let newParts = parts.filter((pt: string) => !pt.startsWith('VALIDITY:'));
            newParts.push(`VALIDITY:${validity}`);
            const finalMetadataStr = newParts.join('|');

            const newScript = `#METADATA:${finalMetadataStr}\r\n` + generateProfileScript(validity, revenue, p.name);

            await internalRouterFetch(req, '/ip/hotspot/user/profile/set', 'POST', {
                ".id": id,
                "on-login": newScript
            });
            updatedCount++;
        }

        cache.clearRouterCache(routerId);
        res.json({ success: true, count: updatedCount });
    } catch (err: any) {
        console.error('syncAllProfilesScripts error:', err);
        res.status(500).json({ error: err.message || 'Failed to sync profiles' });
    }
};

/**
 * Bulk sync on-login scripts across ALL routers.
 */
export const syncAllRoutersProfiles = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    if (!req.isAdmin && !req.user?.isAdmin) {
        return res.status(403).json({ error: 'Forbidden: Admin access required to sync profiles across all routers' });
    }
    try {
        const routers = getAllRouters();
        let totalUpdated = 0;
        const results: Record<string, number> = {};

        for (const router of routers) {
            if (router.id === 'ROUTER_01') continue;
            try {
                const fakeReq = { ...req, params: { ...req.params, id: router.id } } as any;
                const profiles = await internalRouterFetch(fakeReq, '/ip/hotspot/user/profile');
                if (Array.isArray(profiles)) {
                    let rCount = 0;
                    for (const p of profiles) {
                        if (p.name === 'default') continue;

                        const id = p['.id'];
                        let commentStr = p.comment || '';
                        const onLogin = p['on-login'] || '';

                        if (onLogin.includes('#METADATA:')) {
                            const match = onLogin.match(/#METADATA:([^\r\n]+)/);
                            if (match) commentStr = match[1];
                        }

                        const parts = commentStr.split('|').filter(Boolean);
                        const valPart = parts.find((pt: string) => pt.startsWith('VALIDITY:'));
                        const revPart = parts.find((pt: string) => pt.startsWith('REVENUE:'));

                        let validity = valPart ? valPart.split(':')[1] || '' : '';
                        const revenue = revPart ? revPart.split(':')[1] || '0' : '0';

                        if (!validity && onLogin) {
                            const addDaysMatch = onLogin.match(/:local addDays (\d+);/);
                            const addHoursMatch = onLogin.match(/:local addHours (\d{2}):(\d{2}):(\d{2});/);
                            if (addDaysMatch && addHoursMatch) {
                                const days = parseInt(addDaysMatch[1], 10);
                                const hours = parseInt(addHoursMatch[1], 10);
                                if (days > 0) validity = `${days}d`;
                                else if (hours > 0) validity = `${hours}h`;
                            }
                        }

                        if (!validity) {
                            const nameLower = p.name.toLowerCase();
                            if (nameLower.includes('unlimited')) validity = 'unlimited';
                            else {
                                const dayMatch = nameLower.match(/(\d+)\s*(d|day)/);
                                const hrMatch = nameLower.match(/(\d+)\s*(h|hr|hour)/);
                                if (dayMatch) validity = `${dayMatch[1]}d`;
                                else if (hrMatch) validity = `${hrMatch[1]}h`;
                                else validity = 'unlimited';
                            }
                        }

                        let newParts = parts.filter((pt: string) => !pt.startsWith('VALIDITY:'));
                        newParts.push(`VALIDITY:${validity}`);
                        const finalMetadataStr = newParts.join('|');

                        const newScript = `#METADATA:${finalMetadataStr}\r\n` + generateProfileScript(validity, revenue, p.name);

                        await internalRouterFetch(fakeReq, '/ip/hotspot/user/profile/set', 'POST', {
                            ".id": id,
                            "on-login": newScript
                        });
                        rCount++;
                        totalUpdated++;
                    }
                    results[router.name || router.id] = rCount;
                    cache.clearRouterCache(router.id);
                }
            } catch (err: any) {
                console.warn(`[SyncAllRouters] Warning for router ${router.id}:`, err.message);
            }
        }

        res.json({ success: true, totalUpdated, results });
    } catch (err: any) {
        console.error('syncAllRoutersProfiles error:', err);
        res.status(500).json({ error: err.message || 'Failed to sync profiles across routers' });
    }
};
