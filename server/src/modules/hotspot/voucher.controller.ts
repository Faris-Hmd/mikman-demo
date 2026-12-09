/**
 * Controller for managing MikroTik Hotspot vouchers in batches.
 */
import { Response } from 'express';
import { internalRouterFetch } from './mikrotik.api';
import * as cache from '../../shared/cache';
import { logRecord, getAuditRecordsByRouter } from '../../shared/supabase';
import {
    parseRouterDateTime,
    extractMetadataFromComment,
    parseVoucherComment,
    chunkArray,
    generateRandomString,
    resolvePrintLabelFromProfile,
    resolveLimitBytes,
    isVoucherInUse,
    normalizeProfile,
    formatBytes,
    formatTimeRemaining,
    parseRouterTimeToSeconds,
    formatPriceBadge
} from './hotspot.utils';
import { AuthenticatedRequest } from '../../shared/types';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface Job {
    id: string;
    status: 'pending' | 'completed' | 'failed';
    progress: number;
    total: number;
    error: string | null;
    pins?: string[];
    batchId?: string;
}

const activeJobs: Record<string, Job> = {};

// ── Helpers ──────────────────────────────────────────────────────────────────

function validateCreateInput(body: any) {
    const count = parseInt(body.count, 10);
    const length = parseInt(body.length, 10);
    const profile = (body.profile || '').trim();
    let limitBytesTotal: number | undefined = undefined;
    if (body.limitBytesTotal !== undefined && body.limitBytesTotal !== null && body.limitBytesTotal !== '') {
        limitBytesTotal = parseInt(body.limitBytesTotal, 10);
    } else if (body.limitMB !== undefined && body.limitMB !== null && body.limitMB !== '') {
        const mb = parseInt(body.limitMB, 10);
        if (Number.isInteger(mb) && mb > 0) {
            limitBytesTotal = mb * 1024 * 1024;
        }
    }
    const comment = body.comment !== undefined && body.comment !== null ? String(body.comment).trim() : '';

    if (!Number.isInteger(count) || count <= 0) {
        throw { status: 400, message: 'count must be a positive integer' };
    }
    if (!Number.isInteger(length) || length < 4) {
        throw { status: 400, message: 'length must be at least 4' };
    }
    if (length > 32) {
        throw { status: 400, message: 'length must not exceed 32' };
    }
    if (!profile) {
        throw { status: 400, message: 'profile is required' };
    }
    if (limitBytesTotal !== undefined && (!Number.isInteger(limitBytesTotal) || limitBytesTotal < 0)) {
        throw { status: 400, message: 'limitBytesTotal must be a non-negative integer' };
    }

    return { count, length, profile, limitBytesTotal, comment };
}

function runBackgroundJob(req: AuthenticatedRequest, res: Response, options: { items: any[]; chunkSize: number; executeChunkFn: (req: AuthenticatedRequest, chunk: any[], index: number) => Promise<void>; actionType: string; logDetails: any }) {
    const { items, chunkSize, executeChunkFn, actionType, logDetails } = options;
    const jobId = `job_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    activeJobs[jobId] = {
        id: jobId,
        status: 'pending',
        progress: 0,
        total: items.length,
        error: null
    };

    res.json({ success: true, jobId, status: 'pending' });

    (async () => {
        try {
            const chunks = chunkArray(items, chunkSize);
            let processedCount = 0;
            for (let i = 0; i < chunks.length; i++) {
                if (i > 0) await delay(500);
                await executeChunkFn(req, chunks[i], i);
                processedCount += chunks[i].length;
                activeJobs[jobId].progress = Math.round((processedCount / items.length) * 100);
            }
            cache.clearRouterCache(req.params.id as string);
            await logRecord(req.params.id as string, actionType, req.user?.email, logDetails);

            activeJobs[jobId].status = 'completed';
            activeJobs[jobId].progress = 100;
        } catch (err: any) {
            console.error(`[Background ${actionType} Error] Job: ${jobId}`, err);
            activeJobs[jobId].status = 'failed';
            activeJobs[jobId].error = err.message || 'Unknown execution error';
        } finally {
            setTimeout(() => {
                delete activeJobs[jobId];
            }, 10 * 60 * 1000);
        }
    })();
}

function resolveLoginDate(item: any): string | null {
    const u = item.user || {};
    let raw: string | null = item.meta?.loginDate || null;
    if (!raw && u.comment) {
        const m = u.comment.match(/(?:^|[|\s])LOGIN:\s*([^\r\n|]+)/i) || u.comment.match(/login:\s*([^\s,;|]+(?:\s+[^\s,;|]+)?)/i);
        if (m && m[1]) raw = m[1].trim();
    }
    if (!raw && item.sched && item.sched['start-date'] && item.sched['start-time']) {
        raw = `${item.sched['start-date']} ${item.sched['start-time']}`;
    }
    if (!raw && u['first-login']) {
        raw = u['first-login'];
    }
    if (!raw) return null;
    return formatNormalizedLoginDate(raw);
}

function formatNormalizedLoginDate(raw: string | null | undefined): string | null {
    if (!raw) return null;
    const str = raw.trim();
    if (!str) return null;

    const parts = str.split(/\s+/);
    if (parts.length >= 2) {
        const dt = parseRouterDateTime(parts[0], parts[1]);
        if (dt && !isNaN(dt.getTime())) {
            const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
            const y = dt.getUTCFullYear();
            const m = pad(dt.getUTCMonth() + 1);
            const d = pad(dt.getUTCDate());
            const hh = pad(dt.getUTCHours());
            const mm = pad(dt.getUTCMinutes());
            return `${y}-${m}-${d} ${hh}:${mm}`;
        }
    }
    const directDate = new Date(str);
    if (!isNaN(directDate.getTime())) {
        const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
        const y = directDate.getFullYear();
        const m = pad(directDate.getMonth() + 1);
        const d = pad(directDate.getDate());
        const hh = pad(directDate.getHours());
        const mm = pad(directDate.getMinutes());
        return `${y}-${m}-${d} ${hh}:${mm}`;
    }
    return str;
}

function buildUserStatuses(batchUsers: any[], options: { schedulers: any[]; activeSessions: any[]; nowDateObj: Date | null; profileObj: any; leasesRaw?: any[]; hostsRaw?: any[] }) {
    const { schedulers, activeSessions, nowDateObj, profileObj, leasesRaw, hostsRaw } = options;

    const profNorm = profileObj ? normalizeProfile(profileObj) : null;
    const validity = profNorm?.validity || 'unlimited';
    const isUnlTime = !validity || validity.toLowerCase() === 'unlimited' || validity.toLowerCase() === '0d' || validity === '0' || validity.toLowerCase() === '0h' || validity.toLowerCase() === '0m';
    const batchHasTimeCap = !isUnlTime;
    const profileLimitBytes = resolveLimitBytes({ 'limit-bytes-total': 0 }, profileObj);
    const batchHasDataCap = profileLimitBytes > 0 || (profNorm?.limitMB != null && profNorm.limitMB > 0);

    const schedulersMap = new Map<string, any>();
    for (const s of schedulers || []) {
        if (s.name) schedulersMap.set(s.name, s);
    }
    const activeSessionsMap = new Map<string, any>();
    for (const s of activeSessions || []) {
        if (s.user) activeSessionsMap.set(s.user, s);
    }

    const hasLeasesOrHosts = (leasesRaw && leasesRaw.length > 0) || (hostsRaw && hostsRaw.length > 0);
    const leaseHostNameMap = new Map<string, string>();
    if (hasLeasesOrHosts) {
        for (const l of leasesRaw || []) {
            const mac = (l['mac-address'] || '').toLowerCase();
            const ip = l.address || '';
            const name = l['host-name'] || l.comment || '';
            if (name) {
                if (mac) leaseHostNameMap.set(mac, name);
                if (ip) leaseHostNameMap.set(ip, name);
            }
        }
        for (const h of hostsRaw || []) {
            const mac = (h['mac-address'] || '').toLowerCase();
            const ip = h.address || '';
            const name = h['host-name'] || h.comment || '';
            if (name) {
                if (mac && !leaseHostNameMap.has(mac)) leaseHostNameMap.set(mac, name);
                if (ip && !leaseHostNameMap.has(ip)) leaseHostNameMap.set(ip, name);
            }
        }
    }

    return batchUsers.map(u => {
        const sched = schedulersMap.get(`kill_${u.name}`);
        const session = activeSessionsMap.get(u.name);
        const meta = extractMetadataFromComment(u.comment);

        let remainingSeconds: number | null = null;
        let expDateStr = meta.expDate;
        if (!expDateStr && sched && sched['start-date'] && sched['start-time']) {
            expDateStr = `${sched['start-date']} ${sched['start-time']}`;
        }

        if (expDateStr && nowDateObj) {
            const expParts = expDateStr.trim().split(/\s+/);
            if (expParts.length >= 2) {
                const expDateObj = parseRouterDateTime(expParts[0], expParts[1]);
                if (expDateObj) {
                    const diffMs = expDateObj.getTime() - nowDateObj.getTime();
                    remainingSeconds = Math.max(0, Math.floor(diffMs / 1000));
                }
            }
        }

        // Fallback: If no expDate found, check active session time left
        if (remainingSeconds === null && session && session['session-time-left']) {
            remainingSeconds = parseRouterTimeToSeconds(session['session-time-left']);
        }

        // Fallback: Check user limit-uptime vs uptime
        if (remainingSeconds === null && u['limit-uptime']) {
            const limitSec = parseRouterTimeToSeconds(u['limit-uptime']) || 0;
            const upSec = parseRouterTimeToSeconds(u['uptime'] || session?.uptime) || 0;
            if (limitSec > 0) {
                remainingSeconds = Math.max(0, limitSec - upSec);
            }
        }

        const limitBytes = resolveLimitBytes(u, profileObj);
        const hasDataCap = limitBytes > 0 || batchHasDataCap;
        const hasTimeCap = batchHasTimeCap || !!u['limit-uptime'] || !!meta.expDate;

        let remainingBytes: number | null = null;
        if (hasDataCap && limitBytes > 0) {
            const userBytesIn = parseInt(u['bytes-in'], 10) || 0;
            const userBytesOut = parseInt(u['bytes-out'], 10) || 0;
            const sessionBytesIn = session ? (parseInt(session['bytes-in'], 10) || 0) : 0;
            const sessionBytesOut = session ? (parseInt(session['bytes-out'], 10) || 0) : 0;
            const usedBytes = userBytesIn + userBytesOut + sessionBytesIn + sessionBytesOut;
            remainingBytes = Math.max(0, limitBytes - usedBytes);
        }

        const isDataExhausted = hasDataCap && remainingBytes !== null && remainingBytes <= 0;
        const isTimeExhausted = hasTimeCap && remainingSeconds !== null && remainingSeconds <= 0;
        const isRouterDisabled = u.disabled === true || u.disabled === 'true';

        // A voucher is expired if router disabled it, data is exhausted, or time is exhausted (unless currently online in an active session).
        const isExpired = isRouterDisabled || isDataExhausted || (isTimeExhausted && !session);

        let timeLeftText = '';
        if (!isExpired && remainingSeconds !== null && remainingSeconds > 0) {
            timeLeftText = formatTimeRemaining(remainingSeconds);
        }

        let deviceName = '';
        if (session) {
            const mac = (session['mac-address'] || '').toLowerCase();
            const ip = session.address || '';
            if (hasLeasesOrHosts) {
                deviceName = leaseHostNameMap.get(mac) || leaseHostNameMap.get(ip) || '';
            }
            if (!deviceName) {
                deviceName = ip || 'Active Client';
            }
        }

        const inUse = isVoucherInUse(u, { sched, session });

        return {
            user: u, sched, session, meta,
            remainingSeconds, remainingBytes, limitBytesTotal: limitBytes,
            hasTimeCap, hasDataCap,
            isExpired, inUse, timeLeftText, deviceName
        };
    });
}

function toVoucherSummary(item: any) {
    const u = item.user;
    const cleanComment = parseVoucherComment(u.comment).coreComment || '';
    const dataLeft = (item.hasDataCap && item.limitBytesTotal > 0)
        ? formatBytes(item.limitBytesTotal)
        : null;

    return {
        ".id": u['.id'],
        id: u['.id'],
        name: u.name,
        profile: u.profile,
        comment: u.comment,
        cleanComment,
        limitBytesTotal: item.limitBytesTotal,
        remainingBytes: item.remainingBytes,
        remainingSeconds: item.remainingSeconds,
        timeLeftText: '',
        dataLeft,
        remainingData: dataLeft,
        dataPercent: null,
        timeLeft: null,
        remainingTime: null,
        timePercent: null,
        deviceName: null,
        loginDate: null,
        status: 'unused',
        inUse: false,
        isExpired: false,
        disabled: u.disabled === true || u.disabled === 'true'
    };
}

function toActiveVoucher(item: any) {
    const u = item.user;
    const cleanComment = parseVoucherComment(u.comment).coreComment || '';
    const loginDate = resolveLoginDate(item);

    let dataLeft: string | null = null;
    let dataPercent: number | null = null;
    if (item.hasDataCap && item.remainingBytes != null) {
        dataLeft = formatBytes(item.remainingBytes);
        if (item.limitBytesTotal > 0) {
            dataPercent = Math.min(100, Math.max(0, Math.round((item.remainingBytes / item.limitBytesTotal) * 100)));
        }
    }

    let timeLeft: string | null = null;
    if (item.hasTimeCap && item.remainingSeconds != null && item.remainingSeconds > 0) {
        timeLeft = formatTimeRemaining(item.remainingSeconds);
    }

    return {
        ".id": u['.id'],
        id: u['.id'],
        name: u.name,
        profile: u.profile,
        comment: u.comment,
        cleanComment,
        status: 'active',
        inUse: true,
        isExpired: false,
        disabled: u.disabled === true || u.disabled === 'true',
        loginDate,
        expDate: item.meta?.expDate,
        remainingSeconds: item.remainingSeconds,
        remainingBytes: item.remainingBytes,
        limitBytesTotal: item.limitBytesTotal,
        dataLeft,
        remainingData: dataLeft,
        dataPercent,
        timeLeft,
        remainingTime: timeLeft,
        timePercent: null,
        timeLeftText: timeLeft || '',
        deviceName: item.deviceName || null,
        bytesIn: item.session?.['bytes-in'] || u['bytes-in'] || 0,
        bytesOut: item.session?.['bytes-out'] || u['bytes-out'] || 0
    };
}

function toExpiredVoucher(item: any) {
    const u = item.user;
    const cleanComment = parseVoucherComment(u.comment).coreComment || '';
    const loginDate = resolveLoginDate(item);

    const hasTimeCap = Boolean(item.hasTimeCap);
    const hasDataCap = Boolean(item.hasDataCap);

    let dataLeft: string | null = null;
    let timeLeft: string | null = null;

    if (hasTimeCap && hasDataCap) {
        // Dual cap: both time and data cap
        const isDataFinished = item.remainingBytes !== null && item.remainingBytes <= 0;
        const isTimeFinished = item.remainingSeconds !== null && item.remainingSeconds <= 0;

        if (isDataFinished && !isTimeFinished) {
            // Data finished first! Show remaining time
            if (item.remainingSeconds != null && item.remainingSeconds > 0) {
                timeLeft = formatTimeRemaining(item.remainingSeconds);
            }
        } else if (isTimeFinished && !isDataFinished) {
            // Time finished first! Show remaining data
            if (item.remainingBytes != null && item.remainingBytes > 0) {
                dataLeft = formatBytes(item.remainingBytes);
            }
        } else {
            // Both finished or router disabled:
            if (item.remainingBytes != null && item.remainingBytes > 0) {
                dataLeft = formatBytes(item.remainingBytes);
            }
            if (item.remainingSeconds != null && item.remainingSeconds > 0) {
                timeLeft = formatTimeRemaining(item.remainingSeconds);
            }
        }
    } else if (hasTimeCap && !hasDataCap) {
        // Only time based: just show login date, no remaining data or time
        timeLeft = null;
        dataLeft = null;
    } else if (!hasTimeCap && hasDataCap) {
        // Only data based: show remaining data if there
        if (item.remainingBytes != null && item.remainingBytes > 0) {
            dataLeft = formatBytes(item.remainingBytes);
        } else {
            dataLeft = null;
        }
        timeLeft = null;
    } else {
        // Fallback / undefined cap: show whatever is positive
        if (item.remainingBytes != null && item.remainingBytes > 0) {
            dataLeft = formatBytes(item.remainingBytes);
        }
        if (item.remainingSeconds != null && item.remainingSeconds > 0) {
            timeLeft = formatTimeRemaining(item.remainingSeconds);
        }
    }

    return {
        ".id": u['.id'],
        id: u['.id'],
        name: u.name,
        profile: u.profile,
        comment: u.comment,
        cleanComment,
        status: 'expired',
        inUse: false,
        isExpired: true,
        disabled: u.disabled === true || u.disabled === 'true',
        loginDate,
        expDate: item.meta?.expDate,
        remainingBytes: item.remainingBytes,
        remainingSeconds: item.remainingSeconds,
        limitBytesTotal: item.limitBytesTotal,
        dataLeft,
        remainingData: dataLeft,
        dataPercent: 0,
        timeLeft,
        remainingTime: timeLeft,
        timePercent: 0,
        timeLeftText: timeLeft || '',
        deviceName: item.deviceName || null,
        bytesIn: u['bytes-in'] || 0,
        bytesOut: u['bytes-out'] || 0
    };
}

function filterBatchUsers(usersRaw: any[], options: { profile: string; comment?: string; batchId?: string; isProfileGroup?: boolean; queryPrintLabel?: string; profilePrintLabel?: string }) {
    const { profile, comment, batchId, isProfileGroup, queryPrintLabel, profilePrintLabel } = options;
    const cleanBatchId = (batchId && batchId !== 'undefined' && batchId !== 'null') ? String(batchId).trim() : undefined;
    const cleanComment = (comment && comment !== 'undefined' && comment !== 'null') ? String(comment).trim() : undefined;
    const cleanQueryPrintLabel = (queryPrintLabel && queryPrintLabel !== 'undefined' && queryPrintLabel !== 'null') ? String(queryPrintLabel).trim() : undefined;

    return usersRaw.filter(u => {
        if (u.name === 'admin' || u.name === 'default' || u.name === 'default-trial') return false;
        if (u.profile !== profile) return false;

        const parsed = parseVoucherComment(u.comment);

        if (cleanBatchId) {
            return parsed.batchId === cleanBatchId;
        }

        if (parsed.batchId) {
            return false;
        }

        if (cleanQueryPrintLabel) {
            const userPrintLabel = parsed.printLabel || profilePrintLabel || profile;
            if (userPrintLabel !== cleanQueryPrintLabel) return false;
        }

        if (isProfileGroup) {
            return !parsed.coreComment;
        }

        const targetComment = cleanComment || '';
        return parsed.coreComment === targetComment;
    });
}

// ── Chunk Executors ──────────────────────────────────────────────────────────

async function executeCreateChunk(req: AuthenticatedRequest, chunk: string[], profile: string, limitBytesTotal: number | undefined, comment: string, index: number) {
    if (!chunk || !chunk.length) return;

    const safeProfile = profile.replace(/"/g, '\\"');
    const safeComment = comment ? ` comment="${comment.replace(/"/g, '\\"')}"` : '';
    const limitPart = (limitBytesTotal && limitBytesTotal > 0) ? ` limit-bytes-total=${limitBytesTotal}` : '';

    const scriptLines = chunk.map(pin => {
        return `:do { /ip hotspot user add name="${pin}" password="${pin}" profile="${safeProfile}" server="all"${limitPart}${safeComment} } on-error={};`;
    });
    const scriptSource = scriptLines.join("\r\n");
    const scriptName = `tmp_vxs_${Date.now()}_${index}`;

    let scriptId: string | null = null;
    let addResult: any = null;
    try {
        addResult = await internalRouterFetch(req, '/system/script/add', 'POST', { name: scriptName, source: scriptSource }, null, 30000);
        scriptId = (addResult && addResult[0] && addResult[0]['.id']) || scriptName;
    } catch (addErr: any) {
        // If adding script failed (e.g. payload size limit or session error), split into smaller sub-chunks
        if (chunk.length > 10) {
            console.warn(`[executeCreateChunk] /system/script/add failed for chunk of ${chunk.length} (${addErr.message}), bisecting into smaller sub-chunks...`);
            const mid = Math.ceil(chunk.length / 2);
            await executeCreateChunk(req, chunk.slice(0, mid), profile, limitBytesTotal, comment, index * 10 + 1);
            await delay(50);
            await executeCreateChunk(req, chunk.slice(mid), profile, limitBytesTotal, comment, index * 10 + 2);
            return;
        }
        throw addErr;
    }

    try {
        await internalRouterFetch(req, '/system/script/run', 'POST', { number: scriptName }, null, 60000);
    } catch (runErr: any) {
        console.warn(`Script execution warning or timeout for chunk ${index}: ${runErr.message}. Verifying user creation on router...`);
        let allCreated = false;
        let createdCount = 0;
        for (let attempt = 1; attempt <= 3; attempt++) {
            await delay(2000);
            const existingUsers = await internalRouterFetch(req, '/ip/hotspot/user/print', 'POST', {
                ".proplist": ["name"]
            }, null, 15000).catch(async () => {
                return internalRouterFetch(req, '/ip/hotspot/user', 'GET', null, null, 15000).catch(() => []);
            });
            const existingNames = new Set((existingUsers || []).map((u: any) => u.name));
            createdCount = chunk.filter(pin => existingNames.has(pin)).length;
            if (createdCount === chunk.length) {
                allCreated = true;
                break;
            }
            console.log(`Verification attempt ${attempt} for chunk ${index}: ${createdCount}/${chunk.length} created. Retrying...`);
        }
        if (allCreated) {
            console.log(`Verification success: All ${chunk.length} vouchers in chunk ${index} were successfully created despite script error/timeout.`);
        } else {
            console.error(`Verification failure: Only ${createdCount}/${chunk.length} vouchers were created in chunk ${index}.`);
            throw new Error(`Voucher generation failed: only ${createdCount}/${chunk.length} users created. Original error: ${runErr.message}`);
        }
    } finally {
        if (scriptId) {
            await internalRouterFetch(req, '/system/script/remove', 'POST', { ".id": scriptId }, null, 15000).catch(() => {
                return internalRouterFetch(req, '/system/script/remove', 'POST', { numbers: scriptName }, null, 10000).catch(() => { });
            });
        }
    }
}

const USER_PROPLIST = [".id", "name", "profile", "comment", "disabled", "bytes-in", "bytes-out", "limit-bytes-total"];

/**
 * Fetch hotspot users via RouterOS REST API with .proplist and optional profile filter.
 * Throws on failure so callers never cache empty arrays on transient timeouts.
 */
async function fetchHotspotUsers(
    req: AuthenticatedRequest,
    options: { proplist?: string[]; profile?: string; timeoutMs?: number } = {}
): Promise<any[]> {
    const proplist = options.proplist || USER_PROPLIST;
    const timeoutMs = options.timeoutMs ?? 60000;

    if (options.profile) {
        const queryVal = `profile=${options.profile}`;
        try {
            const filtered = await internalRouterFetch(
                req,
                '/ip/hotspot/user/print',
                'POST',
                { ".proplist": proplist, ".query": [queryVal] },
                null,
                timeoutMs,
                0
            );
            if (Array.isArray(filtered) && filtered.length > 0) {
                return filtered;
            }
        } catch (queryErr: any) {
            console.warn(`[fetchHotspotUsers] Profile query failed (${queryErr.message}), falling back to full user print`);
        }
    }

    return internalRouterFetch(
        req,
        '/ip/hotspot/user/print',
        'POST',
        { ".proplist": proplist },
        null,
        timeoutMs,
        0
    );
}

/**
 * Fetch hotspot kill_ schedulers with minimal .proplist and generous timeout.
 */
async function fetchSchedulers(req: AuthenticatedRequest, timeoutMs: number = 15000): Promise<any[]> {
    try {
        return await internalRouterFetch(
            req,
            '/system/scheduler/print',
            'POST',
            { ".proplist": [".id", "name", "start-date", "start-time"] },
            null,
            timeoutMs,
            0
        );
    } catch {
        return internalRouterFetch(req, '/system/scheduler', 'GET', null, null, timeoutMs, 0).catch(() => []);
    }
}

interface DeleteChunkResult {
    deleted: number;
    notFound: number;
    failedIds: string[];
}

/**
 * Resolve mixed .id (*hex) and voucher name/PIN inputs into RouterOS .id values once per delete request.
 */
async function resolveDeleteTargets(
    req: AuthenticatedRequest,
    routerId: string,
    ids: any[]
): Promise<{ resolvedIds: string[]; unresolvedNames: string[] }> {
    const hexIdsSet = new Set<string>();
    const namesToResolve = new Set<string>();

    for (const id of ids) {
        const idStr = String(id).trim();
        if (!idStr) continue;
        if (idStr.startsWith('*')) {
            hexIdsSet.add(idStr);
        } else {
            namesToResolve.add(idStr);
        }
    }

    if (namesToResolve.size > 0) {
        let usersList: any[] | null = cache.get(`users:${routerId}`);
        if (!Array.isArray(usersList) || usersList.length === 0) {
            usersList = await fetchHotspotUsers(req, {
                proplist: [".id", "name"],
                timeoutMs: 60000
            });
        }

        const nameToId = new Map<string, string>();
        for (const u of usersList || []) {
            if (u.name && u['.id']) {
                nameToId.set(String(u.name), String(u['.id']));
            }
        }

        for (const name of Array.from(namesToResolve)) {
            const hexId = nameToId.get(name);
            if (hexId) {
                hexIdsSet.add(hexId);
                namesToResolve.delete(name);
            }
        }
    }

    return {
        resolvedIds: Array.from(hexIdsSet),
        unresolvedNames: Array.from(namesToResolve)
    };
}

/**
 * Remove a batch of RouterOS hotspot users by .id or name, bisecting on failure so one
 * missing/stale ID or timeout does not silently drop the entire chunk.
 */
async function removeIdsResilient(
    req: AuthenticatedRequest,
    targets: string[],
    timeoutMs: number = 30000
): Promise<DeleteChunkResult> {
    if (!targets.length) {
        return { deleted: 0, notFound: 0, failedIds: [] };
    }

    try {
        await internalRouterFetch(
            req,
            '/ip/hotspot/user/remove',
            'POST',
            { ".id": targets.join(',') },
            null,
            timeoutMs,
            0
        );
        return { deleted: targets.length, notFound: 0, failedIds: [] };
    } catch (err: any) {
        if (targets.length > 1) {
            const mid = Math.ceil(targets.length / 2);
            const left = await removeIdsResilient(req, targets.slice(0, mid), timeoutMs);
            await delay(30);
            const right = await removeIdsResilient(req, targets.slice(mid), timeoutMs);
            return {
                deleted: left.deleted + right.deleted,
                notFound: left.notFound + right.notFound,
                failedIds: [...left.failedIds, ...right.failedIds]
            };
        }

        const msg = String(err?.message || '');
        if (/400|no such item|does not exist/i.test(msg)) {
            return { deleted: 0, notFound: 1, failedIds: [] };
        }

        console.error(`[executeDeleteChunk] Failed to remove target ${targets[0]}:`, msg);
        return { deleted: 0, notFound: 0, failedIds: [targets[0]] };
    }
}

async function executeDeleteChunk(req: AuthenticatedRequest, chunk: string[], index: number): Promise<DeleteChunkResult> {
    if (!chunk || !chunk.length) return { deleted: 0, notFound: 0, failedIds: [] };
    const result = await removeIdsResilient(req, chunk, 30000);
    if (result.failedIds.length > 0) {
        console.error(`[executeDeleteChunk] Chunk ${index}: deleted=${result.deleted}, notFound=${result.notFound}, failed=${result.failedIds.length}`);
    } else {
        console.log(`[executeDeleteChunk] Chunk ${index}: deleted=${result.deleted}, notFound=${result.notFound}`);
    }
    return result;
}

// ── Route Handlers ───────────────────────────────────────────────────────────

/**
 * POST /api/routers/:id/vouchers/create
 * Batch create vouchers.
 */
export const createVouchers = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        let { count, length, profile, limitBytesTotal, comment } = validateCreateInput(req.body);
        if (limitBytesTotal === undefined) {
            try {
                const profilesRaw = await internalRouterFetch(req, '/ip/hotspot/user/profile').catch(() => []);
                const profileObj = profilesRaw.find((p: any) => p.name === profile);
                if (profileObj) {
                    const resolvedBytes = resolveLimitBytes({ 'limit-bytes-total': 0 }, profileObj);
                    if (resolvedBytes > 0) {
                        limitBytesTotal = resolvedBytes;
                    }
                }
            } catch (err: any) {
                console.warn('Failed to resolve profile limit for vouchers:', err.message);
            }
        }
        const batchId = req.body.batchId || `b_${Date.now()}_${generateRandomString(4)}`;
        const createdAt = new Date().toISOString();
        const batchComment = comment ? `${comment} | BATCH:${batchId} | DATE:${createdAt}` : `BATCH:${batchId} | DATE:${createdAt}`;

        const id = req.params.id as string;
        const CREATE_CHUNK_SIZE = 100;
        const ASYNC_THRESHOLD = 80;
        const isAsync = count > ASYNC_THRESHOLD || req.query.async === 'true' || req.headers['prefer'] === 'respond-async';

        const cachedUsers = cache.get(`users:${id}`) || cache.get(`users:${id}:${profile}`);
        let existingPins = new Set<string>();

        if (Array.isArray(cachedUsers) && cachedUsers.length > 0) {
            cachedUsers.forEach((u: any) => { if (u?.name) existingPins.add(String(u.name)); });
        } else {
            const existingUsers = await internalRouterFetch(req, '/ip/hotspot/user/print', 'POST', {
                ".proplist": ["name"]
            }, null, 15000).catch(async () => {
                return internalRouterFetch(req, '/ip/hotspot/user', 'GET', null, null, 15000).catch(err => {
                    console.warn('Failed to fetch existing users for duplicate check:', err.message);
                    return [];
                });
            });
            (existingUsers || []).forEach((u: any) => { if (u?.name) existingPins.add(String(u.name)); });
        }

        const generatedPins: string[] = [];
        const generatedSet = new Set<string>();
        let attempts = 0;
        const maxAttempts = count * 10;

        while (generatedPins.length < count && attempts < maxAttempts) {
            const pin = generateRandomString(length);
            if (!generatedSet.has(pin) && !existingPins.has(pin)) {
                generatedPins.push(pin);
                generatedSet.add(pin);
            }
            attempts++;
        }

        if (generatedPins.length < count) {
            throw { status: 409, message: `Could not generate ${count} unique vouchers of length ${length} after ${maxAttempts} attempts. Try increasing length or checking for duplicates.` };
        }

        if (isAsync) {
            const jobId = `job_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
            activeJobs[jobId] = {
                id: jobId, status: 'pending', progress: 0, total: count, error: null
            };
            res.json({ success: true, jobId, status: 'pending', pins: generatedPins, batchId });

            (async () => {
                try {
                    const chunks = chunkArray(generatedPins, CREATE_CHUNK_SIZE);
                    let processedCount = 0;
                    for (let i = 0; i < chunks.length; i++) {
                        if (i > 0) await delay(80);
                        await executeCreateChunk(req, chunks[i], profile, limitBytesTotal, batchComment, i);
                        processedCount += chunks[i].length;
                        activeJobs[jobId].progress = Math.round((processedCount / count) * 100);
                    }
                    cache.clearRouterCache(id);
                    cache.del(`users:${id}:${profile}`);
                    await logRecord(id, 'CREATE_BATCH', req.user?.email, { count, length, profile, limitBytesTotal, comment, batchId });
                    activeJobs[jobId].status = 'completed';
                    activeJobs[jobId].progress = 100;
                } catch (err: any) {
                    console.error(`[Background Creation Error] Job: ${jobId}`, err);
                    activeJobs[jobId].status = 'failed';
                    activeJobs[jobId].error = err.message || 'Unknown execution error';
                } finally {
                    setTimeout(() => { delete activeJobs[jobId]; }, 10 * 60 * 1000);
                }
            })();
        } else {
            const chunks = chunkArray(generatedPins, CREATE_CHUNK_SIZE);
            for (let i = 0; i < chunks.length; i++) {
                if (i > 0) await delay(80);
                await executeCreateChunk(req, chunks[i], profile, limitBytesTotal, batchComment, i);
            }
            cache.clearRouterCache(id);
            cache.del(`users:${id}:${profile}`);

            const details: Record<string, any> = { batchId };
            if (count !== undefined) details.count = count;
            if (length !== undefined) details.length = length;
            if (profile !== undefined) details.profile = profile;
            if (limitBytesTotal !== undefined) details.limitBytesTotal = limitBytesTotal;
            if (comment !== undefined) details.comment = comment;
            await logRecord(id, 'CREATE_BATCH', req.user?.email, details);

            res.json({ success: true, pins: generatedPins, batchId });
        }
    } catch (err: any) {
        console.error('[createVouchers]', err);
        const status = err.status || 500;
        res.status(status).json({ error: err.message });
    }
};

/**
 * GET /api/routers/:id/vouchers/jobs/:jobId
 * Get status of background deletion or creation jobs.
 */
export const getJobStatus = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const jobId = req.params.jobId as string;
    const job = activeJobs[jobId];
    if (!job) {
        return res.status(404).json({ error: 'Job not found' });
    }
    res.json(job);
};

/**
 * POST /api/routers/:id/vouchers/delete
 * Batch delete vouchers.
 */
export const deleteVouchers = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const { ids } = req.body;
    if (!Array.isArray(ids) || !ids.length) {
        return res.status(400).json({ error: 'ids must be a non-empty array' });
    }

    const routerId = req.params.id as string;
    const DELETE_CHUNK_SIZE = 100;
    const ASYNC_THRESHOLD = 2500;
    const isAsync = (ids.length > ASYNC_THRESHOLD || req.query.async === 'true' || req.headers['prefer'] === 'respond-async') && req.query.sync !== 'true';

    if (isAsync) {
        const jobId = `job_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        activeJobs[jobId] = {
            id: jobId,
            status: 'pending',
            progress: 0,
            total: ids.length,
            error: null
        };

        res.json({ success: true, jobId, status: 'pending', message: 'Deletion started in background' });

        (async () => {
            try {
                const { resolvedIds, unresolvedNames } = await resolveDeleteTargets(req, routerId, ids);
                const allTargets = [...resolvedIds, ...unresolvedNames];
                const chunks = chunkArray(allTargets, DELETE_CHUNK_SIZE);

                let deletedTotal = 0;
                let notFoundTotal = 0;
                const failedAll: string[] = [];
                let processed = 0;

                for (let i = 0; i < chunks.length; i++) {
                    if (i > 0) await delay(20);
                    const r = await executeDeleteChunk(req, chunks[i], i);
                    deletedTotal += r.deleted;
                    notFoundTotal += r.notFound;
                    if (r.failedIds.length > 0) failedAll.push(...r.failedIds);
                    processed += chunks[i].length;
                    activeJobs[jobId].progress = allTargets.length > 0 ? Math.round((processed / allTargets.length) * 100) : 100;
                }

                cache.clearRouterCache(routerId);
                await logRecord(routerId, 'DELETE_BATCH', req.user?.email, {
                    count: ids.length,
                    deletedCount: deletedTotal,
                    notFoundCount: notFoundTotal,
                    failedCount: failedAll.length,
                    pins: ids
                });

                if (failedAll.length > 0) {
                    activeJobs[jobId].status = 'failed';
                    activeJobs[jobId].error = `Failed to delete ${failedAll.length} of ${allTargets.length} vouchers`;
                } else {
                    activeJobs[jobId].status = 'completed';
                    activeJobs[jobId].progress = 100;
                }
            } catch (err: any) {
                console.error('[deleteVouchers background error]', err.message);
                activeJobs[jobId].status = 'failed';
                activeJobs[jobId].error = err.message || 'Background deletion failed';
            } finally {
                setTimeout(() => {
                    delete activeJobs[jobId];
                }, 10 * 60 * 1000);
            }
        })();
    } else {
        try {
            const { resolvedIds, unresolvedNames } = await resolveDeleteTargets(req, routerId, ids);
            const allTargets = [...resolvedIds, ...unresolvedNames];
            const chunks = chunkArray(allTargets, DELETE_CHUNK_SIZE);

            let deletedTotal = 0;
            let notFoundTotal = 0;
            const failedAll: string[] = [];

            for (let i = 0; i < chunks.length; i++) {
                if (i > 0) await delay(20);
                const r = await executeDeleteChunk(req, chunks[i], i);
                deletedTotal += r.deleted;
                notFoundTotal += r.notFound;
                if (r.failedIds.length > 0) failedAll.push(...r.failedIds);
            }

            cache.clearRouterCache(routerId);

            if (failedAll.length > 0) {
                await logRecord(routerId, 'DELETE_BATCH_PARTIAL', req.user?.email, {
                    count: ids.length,
                    deletedCount: deletedTotal,
                    notFoundCount: notFoundTotal,
                    failedCount: failedAll.length,
                    failedIds: failedAll
                });
                return res.status(500).json({
                    error: `Failed to delete ${failedAll.length} voucher(s) on router`,
                    deletedCount: deletedTotal,
                    notFoundCount: notFoundTotal,
                    failedCount: failedAll.length,
                    failedIds: failedAll
                });
            }

            await logRecord(routerId, 'DELETE_BATCH', req.user?.email, {
                count: ids.length,
                deletedCount: deletedTotal,
                notFoundCount: notFoundTotal,
                pins: ids
            });
            res.json({ success: true, deletedCount: deletedTotal, notFoundCount: notFoundTotal });
        } catch (err: any) {
            console.error('[deleteVouchers]', err);
            res.status(500).json({ error: err.message });
        }
    }
};

/**
 * POST /api/routers/:id/vouchers/batches/cleanup
 * Delete only expired vouchers from a specific batch, keeping in-use (active) and unused vouchers.
 */
export const cleanupExpiredBatchVouchers = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const routerId = req.params.id as string;
    const profile = (req.body?.profile ?? req.query.profile) as string | undefined;
    const comment = (req.body?.comment ?? req.query.comment) as string | undefined;
    const batchId = (req.body?.batchId ?? req.query.batchId) as string | undefined;
    const printLabel = (req.body?.printLabel ?? req.query.printLabel) as string | undefined;
    const dryRun = req.body?.dryRun === true || req.query.dryRun === 'true';

    if (!profile) {
        return res.status(400).json({ error: 'Missing profile parameter' });
    }
    if (profile === 'default') {
        return res.status(400).json({ error: 'Default profile batches are not allowed' });
    }

    try {
        const [usersRaw, profilesRaw, schedsRaw, activeRaw, clockRaw] = await Promise.all([
            fetchHotspotUsers(req, { profile, timeoutMs: 60000 }),
            internalRouterFetch(req, '/ip/hotspot/user/profile', 'GET', null, null, 15000).catch(() => []),
            fetchSchedulers(req, 15000),
            internalRouterFetch(req, '/ip/hotspot/active', 'GET', null, null, 10000).catch(() => []),
            internalRouterFetch(req, '/system/clock', 'GET', null, null, 5000).catch(() => null)
        ]);

        const isProfileGroup = !batchId && (!comment || comment.startsWith('profile:'));
        const profileObj = (profilesRaw || []).find((pr: any) => pr.name === profile);
        const profilePrintLabel = resolvePrintLabelFromProfile(profileObj);

        const batchUsers = filterBatchUsers(usersRaw || [], {
            profile,
            comment,
            batchId,
            isProfileGroup,
            queryPrintLabel: printLabel,
            profilePrintLabel
        });

        if (batchUsers.length === 0) {
            return res.status(404).json({ error: 'Batch not found or has no vouchers' });
        }

        const clock = Array.isArray(clockRaw) ? clockRaw[0] : clockRaw;
        let clockDate = clock?.date || '';
        let clockTime = clock?.time || '';
        if (!clockDate || !clockTime) {
            const now = new Date();
            const pad = (n: number) => String(n).padStart(2, '0');
            clockDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
            clockTime = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        }
        const nowDateObj = parseRouterDateTime(clockDate, clockTime);

        const userStatuses = buildUserStatuses(batchUsers, {
            schedulers: schedsRaw || [],
            activeSessions: activeRaw || [],
            nowDateObj,
            profileObj
        });

        const expiredItems = userStatuses.filter(item => item.isExpired);
        const keptCount = userStatuses.length - expiredItems.length;

        if (expiredItems.length === 0) {
            return res.json({
                success: true,
                deletedCount: 0,
                expiredCount: 0,
                keptCount,
                message: 'No expired vouchers found in this batch'
            });
        }

        if (dryRun) {
            return res.json({
                success: true,
                dryRun: true,
                expiredCount: expiredItems.length,
                keptCount
            });
        }

        const expiredTargets = expiredItems
            .map(item => String(item.user['.id'] || item.user.name || '').trim())
            .filter(Boolean);
        const expiredNames = expiredItems
            .map(item => String(item.user.name || '').trim())
            .filter(Boolean);

        const removeLeftoverSchedulers = async () => {
            try {
                const nameSet = new Set(expiredNames.map(n => `kill_${n}`));
                const schedIds = (schedsRaw || [])
                    .filter((s: any) => s.name && nameSet.has(s.name) && s['.id'])
                    .map((s: any) => String(s['.id']));
                for (const schedChunk of chunkArray(schedIds, 100)) {
                    await internalRouterFetch(req, '/system/scheduler/remove', 'POST', {
                        ".id": schedChunk.join(',')
                    }, null, 15000, 0).catch(() => { });
                }
            } catch { }
        };

        const DELETE_CHUNK_SIZE = 100;
        const ASYNC_THRESHOLD = 2500;
        const isAsync = (expiredTargets.length > ASYNC_THRESHOLD || req.query.async === 'true' || req.headers['prefer'] === 'respond-async') && req.query.sync !== 'true';

        if (isAsync) {
            const jobId = `job_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
            activeJobs[jobId] = {
                id: jobId,
                status: 'pending',
                progress: 0,
                total: expiredTargets.length,
                error: null
            };

            res.json({
                success: true,
                jobId,
                status: 'pending',
                expiredCount: expiredTargets.length,
                keptCount,
                message: 'Expired voucher cleanup started in background'
            });

            (async () => {
                try {
                    const chunks = chunkArray(expiredTargets, DELETE_CHUNK_SIZE);
                    let deletedTotal = 0;
                    let notFoundTotal = 0;
                    const failedAll: string[] = [];
                    let processed = 0;

                    for (let i = 0; i < chunks.length; i++) {
                        if (i > 0) await delay(20);
                        const r = await executeDeleteChunk(req, chunks[i], i);
                        deletedTotal += r.deleted;
                        notFoundTotal += r.notFound;
                        if (r.failedIds.length > 0) failedAll.push(...r.failedIds);
                        processed += chunks[i].length;
                        activeJobs[jobId].progress = Math.round((processed / expiredTargets.length) * 100);
                    }

                    await removeLeftoverSchedulers();
                    cache.clearRouterCache(routerId);

                    await logRecord(routerId, 'CLEANUP_EXPIRED_BATCH', req.user?.email, {
                        profile,
                        batchId: batchId || null,
                        comment: comment || null,
                        expiredCount: expiredTargets.length,
                        deletedCount: deletedTotal,
                        notFoundCount: notFoundTotal,
                        failedCount: failedAll.length,
                        keptCount
                    });

                    if (failedAll.length > 0) {
                        activeJobs[jobId].status = 'failed';
                        activeJobs[jobId].error = `Failed to delete ${failedAll.length} of ${expiredTargets.length} expired vouchers`;
                    } else {
                        activeJobs[jobId].status = 'completed';
                        activeJobs[jobId].progress = 100;
                    }
                } catch (err: any) {
                    console.error('[cleanupExpiredBatchVouchers background error]', err.message);
                    activeJobs[jobId].status = 'failed';
                    activeJobs[jobId].error = err.message || 'Background cleanup failed';
                } finally {
                    setTimeout(() => {
                        delete activeJobs[jobId];
                    }, 10 * 60 * 1000);
                }
            })();
            return;
        }

        const chunks = chunkArray(expiredTargets, DELETE_CHUNK_SIZE);
        let deletedTotal = 0;
        let notFoundTotal = 0;
        const failedAll: string[] = [];

        for (let i = 0; i < chunks.length; i++) {
            if (i > 0) await delay(20);
            const r = await executeDeleteChunk(req, chunks[i], i);
            deletedTotal += r.deleted;
            notFoundTotal += r.notFound;
            if (r.failedIds.length > 0) failedAll.push(...r.failedIds);
        }

        await removeLeftoverSchedulers();
        cache.clearRouterCache(routerId);

        if (failedAll.length > 0) {
            await logRecord(routerId, 'CLEANUP_EXPIRED_BATCH_PARTIAL', req.user?.email, {
                profile,
                batchId: batchId || null,
                comment: comment || null,
                expiredCount: expiredTargets.length,
                deletedCount: deletedTotal,
                notFoundCount: notFoundTotal,
                failedCount: failedAll.length,
                keptCount
            });
            return res.status(500).json({
                error: `Failed to delete ${failedAll.length} expired voucher(s) on router`,
                deletedCount: deletedTotal,
                notFoundCount: notFoundTotal,
                failedCount: failedAll.length,
                failedIds: failedAll,
                keptCount
            });
        }

        await logRecord(routerId, 'CLEANUP_EXPIRED_BATCH', req.user?.email, {
            profile,
            batchId: batchId || null,
            comment: comment || null,
            expiredCount: expiredTargets.length,
            deletedCount: deletedTotal,
            notFoundCount: notFoundTotal,
            keptCount,
            pins: expiredNames
        });

        res.json({
            success: true,
            deletedCount: deletedTotal,
            notFoundCount: notFoundTotal,
            expiredCount: expiredTargets.length,
            keptCount
        });
    } catch (err: any) {
        console.error('[cleanupExpiredBatchVouchers]', err);
        res.status(502).json({ error: err.message || 'Failed to clean up expired vouchers' });
    }
};

export const enableVouchers = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const { ids, names } = req.body;
    const targetList: string[] = Array.isArray(names) && names.length ? names : (Array.isArray(ids) && ids.length ? ids : []);
    if (!targetList.length) {
        return res.status(400).json({ error: 'names or ids must be a non-empty array' });
    }

    const routerId = req.params.id as string;

    try {
        let allUsers: any[] | null = cache.get(`users:${routerId}`);
        if (!Array.isArray(allUsers) || allUsers.length === 0) {
            allUsers = await fetchHotspotUsers(req, { proplist: [".id", "name"], timeoutMs: 60000 }).catch(() => []);
        }
        const userByKey = new Map<string, string>();
        for (const u of allUsers || []) {
            if (u['.id']) {
                userByKey.set(String(u['.id']), String(u['.id']));
                if (u.name) userByKey.set(String(u.name), String(u['.id']));
            }
        }
        const toEnableIds: string[] = [];
        for (const target of targetList) {
            const resolved = userByKey.get(String(target));
            if (resolved) toEnableIds.push(resolved);
        }

        if (toEnableIds.length > 0) {
            const chunks = chunkArray(toEnableIds, 100);
            for (const chunk of chunks) {
                await internalRouterFetch(req, '/ip/hotspot/user/set', 'POST', {
                    ".id": chunk.join(','),
                    "disabled": "false"
                }, null, 15000);
            }
        }

        // Remove any kill_ schedulers for these users
        try {
            const schedulers = await internalRouterFetch(req, '/system/scheduler', 'GET', null, null, 10000).catch(() => []);
            const schedsToRemove: string[] = [];
            for (const target of targetList) {
                const s = (schedulers || []).find((sch: any) => sch.name === `kill_${target}`);
                if (s && s['.id']) schedsToRemove.push(s['.id']);
            }
            if (schedsToRemove.length > 0) {
                await internalRouterFetch(req, '/system/scheduler/remove', 'POST', {
                    ".id": schedsToRemove.join(',')
                }, null, 10000).catch(() => { });
            }
        } catch (e) { }

        cache.clearRouterCache(routerId);
        await logRecord(routerId, 'ENABLE_VOUCHERS', req.user?.email, { count: targetList.length, pins: targetList });
        res.json({ success: true, enabledCount: toEnableIds.length });
    } catch (err: any) {
        console.error('[enableVouchers]', err);
        res.status(500).json({ error: err.message || 'Failed to enable vouchers' });
    }
};

/**
 * GET /api/routers/:id/vouchers/batches
 */
export const getVoucherBatches = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const cached = cache.get(`batches:${id}`);
        if (cached) {
            return res.json(cached);
        }

        let clockRaw = cache.get(`clock:${id}`);
        let usersFetchError: Error | null = null;
        const [usersRaw, profilesRaw, fetchedClock] = await Promise.all([
            fetchHotspotUsers(req, { timeoutMs: 60000 }).catch(err => {
                console.error(`Error fetching user list for batches:`, err.message);
                usersFetchError = err;
                return null;
            }),
            internalRouterFetch(req, '/ip/hotspot/user/profile', 'GET', null, null, 15000).catch(() => []),
            clockRaw ? Promise.resolve(clockRaw) : internalRouterFetch(req, '/system/clock', 'GET', null, null, 5000).then(clockRes => {
                cache.set(`clock:${id}`, clockRes, 60000);
                return clockRes;
            }).catch(() => null)
        ]);

        if (usersFetchError || !Array.isArray(usersRaw)) {
            return res.status(502).json({
                error: (usersFetchError as any)?.message || 'Failed to fetch hotspot users from router'
            });
        }
        clockRaw = fetchedClock;

        const clock = Array.isArray(clockRaw) ? clockRaw[0] : clockRaw;
        let clockDate = clock?.date || '';
        let clockTime = clock?.time || '';
        if (!clockDate || !clockTime) {
            const now = new Date();
            const pad = (n: number) => String(n).padStart(2, '0');
            clockDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
            clockTime = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        }
        const nowDateObj = parseRouterDateTime(clockDate, clockTime);

        const profileLimits: Record<string, number> = {};
        const profileMap: Record<string, ReturnType<typeof normalizeProfile>> = {};
        for (const p of profilesRaw) {
            if (p.name) {
                profileLimits[p.name] = resolveLimitBytes({ 'limit-bytes-total': 0 }, p);
                profileMap[p.name] = normalizeProfile(p);
            }
        }

        const batchesMap: Record<string, any> = {};

        for (const u of usersRaw) {
            const uProf = u.profile || 'default';
            if (uProf === 'default') continue;

            const parsed = parseVoucherComment(u.comment);
            const batchId = parsed.batchId || '';
            const groupKey = batchId ? `${uProf}__${batchId}` : `${uProf}__${parsed.coreComment}__${parsed.printLabel}`;

            const meta = extractMetadataFromComment(u.comment);
            let remainingSeconds: number | null = null;
            if (meta.expDate && nowDateObj) {
                const expParts = meta.expDate.split(' ');
                if (expParts.length === 2) {
                    const expDateObj = parseRouterDateTime(expParts[0], expParts[1]);
                    if (expDateObj) {
                        const diffMs = expDateObj.getTime() - nowDateObj.getTime();
                        remainingSeconds = Math.max(0, Math.floor(diffMs / 1000));
                    }
                }
            }

            const bytesIn = parseInt(u['bytes-in'], 10) || 0;
            const bytesOut = parseInt(u['bytes-out'], 10) || 0;
            const usedBytes = bytesIn + bytesOut;
            const uDisabled = u.disabled === 'true' || u.disabled === true;
            const uLim = parseInt(u['limit-bytes-total'], 10) || 0;
            const pLim = profileLimits[uProf] || 0;
            const limitBytes = uLim > 0 ? uLim : pLim;
            const remainingBytes = limitBytes > 0 ? Math.max(0, limitBytes - usedBytes) : null;
            const isDataExhausted = remainingBytes !== null && remainingBytes <= 0;
            const isTimeExhausted = remainingSeconds !== null && remainingSeconds <= 0;

            const isExpired = isTimeExhausted || isDataExhausted || uDisabled;
            let isActive = false;
            if (!isExpired) {
                const hasLoginStamp = u.comment && u.comment.includes('LOGIN:');
                if (hasLoginStamp || usedBytes > 0) isActive = true;
            }

            if (!batchesMap[groupKey]) {
                batchesMap[groupKey] = {
                    batchId: batchId || undefined,
                    profile: uProf,
                    comment: parsed.coreComment,
                    printLabel: parsed.printLabel,
                    createdAt: parsed.createdAt,
                    originalCount: parsed.originalCount,
                    hasSuffix: parsed.hasSuffix,
                    unusedCount: 0, activeCount: 0, expiredCount: 0
                };
            } else {
                if (!batchesMap[groupKey].createdAt && parsed.createdAt) {
                    batchesMap[groupKey].createdAt = parsed.createdAt;
                }
                if (parsed.hasSuffix) {
                    batchesMap[groupKey].hasSuffix = true;
                    if (parsed.originalCount > batchesMap[groupKey].originalCount) {
                        batchesMap[groupKey].originalCount = parsed.originalCount;
                    }
                }
            }

            if (isExpired) batchesMap[groupKey].expiredCount++;
            else if (isActive) batchesMap[groupKey].activeCount++;
            else batchesMap[groupKey].unusedCount++;
        }

        const batches: any[] = [];
        for (const key of Object.keys(batchesMap)) {
            const b = batchesMap[key];
            b.originalCount = b.unusedCount + b.activeCount + b.expiredCount;

            const profNorm = profileMap[b.profile];
            let printLabel = b.printLabel || profNorm?.printLabel || b.profile;

            const pLim = profileLimits[b.profile] || 0;
            const limitMB = (profNorm?.limitMB && profNorm.limitMB > 0)
                ? profNorm.limitMB
                : (pLim > 0 ? Math.round(pLim / (1024 * 1024)) : 0);

            const validity = profNorm?.validity || 'unlimited';
            const price = profNorm?.price != null ? profNorm.price : undefined;
            const rateLimit = profNorm?.rateLimit || undefined;

            let createdAt = b.createdAt;
            if (!createdAt && b.batchId) {
                const match = b.batchId.match(/(?:b|batch)_(\d{10,13})/i);
                if (match) {
                    const rawTs = parseInt(match[1], 10);
                    const ts = rawTs < 10000000000 ? rawTs * 1000 : rawTs;
                    createdAt = new Date(ts).toISOString();
                }
            }

            const isUnlTime = !validity || validity.toLowerCase() === 'unlimited' || validity.toLowerCase() === '0d' || validity === '0' || validity.toLowerCase() === '0h';
            const validityBadge = isUnlTime ? '∞' : validity.toUpperCase();
            const dataBadge = (!limitMB || limitMB <= 0) ? '∞' : (limitMB >= 1024 ? `${(limitMB / 1024).toFixed(1).replace(/\.0$/, '')} GB` : `${limitMB} MB`);
            const formattedPrice = formatPriceBadge(price);

            batches.push({
                batchId: b.batchId,
                profile: b.profile,
                printLabel: printLabel || b.profile,
                comment: b.comment || '',
                cleanComment: b.comment || '',
                createdAt,
                originalCount: b.originalCount,
                unusedCount: b.unusedCount,
                activeCount: b.activeCount,
                expiredCount: b.expiredCount,
                price,
                revenue: price,
                formattedPrice: formattedPrice || undefined,
                validity,
                validityBadge,
                dataBadge,
                dataLimitMB: limitMB > 0 ? limitMB : undefined,
                limitMB: limitMB > 0 ? limitMB : undefined,
                limitBytesTotal: pLim > 0 ? pLim : undefined,
                rateLimit,
                isUnlimited: profNorm?.isUnlimited ?? (validity.toLowerCase() === 'unlimited' && !limitMB)
            });
        }

        cache.set(`users:${id}`, usersRaw, 600000); // 10 minutes
        cache.set(`profiles:${id}`, profilesRaw, 600000); // 10 minutes
        cache.set(`batches:${id}`, batches, 600000); // 10 minutes
        res.json(batches);
    } catch (err: any) {
        console.error('Error fetching voucher batches:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * GET /api/routers/:id/vouchers/batches/detail
 */
export const getVoucherBatchDetail = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const profile = req.query.profile as string;
        const comment = req.query.comment as string | undefined;
        const batchId = req.query.batchId as string | undefined;

        if (!profile) return res.status(400).json({ error: 'Missing profile parameter' });
        if (profile === 'default') return res.status(400).json({ error: 'Default profile batches are not allowed' });

        const detailCacheKey = `batchDetail:${id}:${profile}:${batchId || comment || 'all'}:${req.query.printLabel || 'none'}`;
        const forceRefresh = req.query.refresh === 'true' || req.query.force === 'true';
        if (forceRefresh) {
            cache.del(`users:${id}`);
            cache.del(`users:${id}:${profile}`);
            cache.del(detailCacheKey);
        } else {
            const cachedDetail = cache.get(detailCacheKey);
            if (cachedDetail) {
                return res.json(cachedDetail);
            }
        }

        const isProfileGroup = !batchId && (!comment || comment.startsWith('profile:'));

        let usersRaw = cache.get(`users:${id}`) || cache.get(`users:${id}:${profile}`);
        let profilesRaw = cache.get(`profiles:${id}`);
        let schedsRaw = cache.get(`scheds:${id}`);
        let activeRaw = cache.get(`active:${id}`);
        let clockRaw = cache.get(`clock:${id}`);
        let usersFetchError: Error | null = null;

        await Promise.all([
            usersRaw ? Promise.resolve(usersRaw) : fetchHotspotUsers(req, { profile, timeoutMs: 60000 }).then(fetched => {
                usersRaw = fetched;
                cache.set(`users:${id}:${profile}`, fetched, 600000);
                return fetched;
            }).catch(err => {
                console.error(`Error fetching users for batch detail:`, err.message);
                usersFetchError = err;
                usersRaw = null;
            }),

            profilesRaw ? Promise.resolve(profilesRaw) : internalRouterFetch(req, '/ip/hotspot/user/profile', 'GET', null, null, 15000).then(fetched => {
                profilesRaw = fetched; cache.set(`profiles:${id}`, fetched, 600000); return fetched;
            }).catch(() => { profilesRaw = []; }),

            schedsRaw ? Promise.resolve(schedsRaw) : fetchSchedulers(req, 15000).then(fetched => {
                schedsRaw = fetched; cache.set(`scheds:${id}`, fetched, 15000); return fetched;
            }).catch(() => { schedsRaw = []; }),

            activeRaw ? Promise.resolve(activeRaw) : internalRouterFetch(req, '/ip/hotspot/active', 'GET', null, null, 10000).then(fetched => {
                activeRaw = fetched; cache.set(`active:${id}`, fetched, 15000); return fetched;
            }).catch(() => { activeRaw = []; }),

            clockRaw ? Promise.resolve(clockRaw) : internalRouterFetch(req, '/system/clock', 'GET', null, null, 5000).then(fetched => {
                clockRaw = fetched; cache.set(`clock:${id}`, fetched, 60000); return fetched;
            }).catch(() => { clockRaw = null; })
        ]);

        if (usersFetchError && !Array.isArray(usersRaw)) {
            return res.status(502).json({
                error: (usersFetchError as any)?.message || 'Failed to fetch hotspot users from router'
            });
        }

        const profileObj = (profilesRaw || []).find((pr: any) => pr.name === profile);
        const profilePrintLabel = resolvePrintLabelFromProfile(profileObj);
        const queryPrintLabel = req.query.printLabel as string | undefined;

        let batchUsers = filterBatchUsers(usersRaw || [], { profile, comment, batchId, isProfileGroup, queryPrintLabel, profilePrintLabel });

        if (batchUsers.length === 0) {
            // Force bypass cache and retry once from MikroTik router directly (to catch newly created vouchers)
            cache.del(`users:${id}:${profile}`);
            cache.del(`users:${id}`);
            await delay(600);
            try {
                const freshUsers = await fetchHotspotUsers(req, { profile, timeoutMs: 60000 });
                if (Array.isArray(freshUsers) && freshUsers.length > 0) {
                    usersRaw = freshUsers;
                    cache.set(`users:${id}:${profile}`, freshUsers, 60000);
                    batchUsers = filterBatchUsers(freshUsers, { profile, comment, batchId, isProfileGroup, queryPrintLabel, profilePrintLabel });
                }
            } catch (err: any) {
                console.warn('Retry fetch users for batch detail failed:', err.message);
            }
        }

        if (batchUsers.length === 0) {
            return res.status(404).json({ error: 'Batch not found or has no vouchers' });
        }

        const clock = Array.isArray(clockRaw) ? clockRaw[0] : clockRaw;
        let clockDate = clock?.date || '';
        let clockTime = clock?.time || '';
        if (!clockDate || !clockTime) {
            const now = new Date();
            const pad = (n: number) => String(n).padStart(2, '0');
            clockDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
            clockTime = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        }
        const nowDateObj = parseRouterDateTime(clockDate, clockTime);

        let printLabel = '';
        let resolvedBatchId = batchId || '';
        let resolvedCreatedAt = '';
        for (const u of batchUsers) {
            const parsed = parseVoucherComment(u.comment);
            if (!printLabel && parsed.printLabel) printLabel = parsed.printLabel;
            if (!resolvedBatchId && parsed.batchId) resolvedBatchId = parsed.batchId;
            if (!resolvedCreatedAt && parsed.createdAt) resolvedCreatedAt = parsed.createdAt;
        }
        if (!resolvedCreatedAt && resolvedBatchId) {
            const match = resolvedBatchId.match(/(?:b|batch)_(\d{10,13})/i);
            if (match) {
                const rawTs = parseInt(match[1], 10);
                const ts = rawTs < 10000000000 ? rawTs * 1000 : rawTs;
                resolvedCreatedAt = new Date(ts).toISOString();
            }
        }
        const resolvedComment = isProfileGroup ? `profile:${profile}` : comment;

        const userStatuses = buildUserStatuses(batchUsers, {
            schedulers: schedsRaw || [], activeSessions: activeRaw || [],
            nowDateObj, profileObj
        });

        const getLoginTimeMs = (item: any): number => {
            const loginStr = resolveLoginDate(item);
            if (!loginStr) return 0;
            const ts = Date.parse(loginStr);
            return isNaN(ts) ? 0 : ts;
        };

        const expiredList = userStatuses.filter(item => item.isExpired).sort((a, b) => getLoginTimeMs(b) - getLoginTimeMs(a));
        const inUseList = userStatuses.filter(item => !item.isExpired && item.inUse).sort((a, b) => getLoginTimeMs(b) - getLoginTimeMs(a));
        const unusedList = userStatuses.filter(item => !item.isExpired && !item.inUse);

        const totalVouchers = unusedList.length + inUseList.length + expiredList.length;

        const profNorm = profileObj ? normalizeProfile(profileObj) : null;
        const profileLimitBytes = resolveLimitBytes({ 'limit-bytes-total': 0 }, profileObj);
        const profileLimitMB = (profNorm?.limitMB && profNorm.limitMB > 0)
            ? profNorm.limitMB
            : (profileLimitBytes > 0 ? Math.round(profileLimitBytes / (1024 * 1024)) : 0);

        const limitParam = req.query.limit ? parseInt(String(req.query.limit), 10) : 0;
        const previewLimit = Number.isInteger(limitParam) && limitParam > 0 ? limitParam : 0;

        const unusedVouchers = (previewLimit ? unusedList.slice(0, previewLimit) : unusedList).map(toVoucherSummary);
        const activeVouchers = (previewLimit ? inUseList.slice(0, previewLimit) : inUseList).map(toActiveVoucher);
        const expiredVouchers = (previewLimit ? expiredList.slice(0, previewLimit) : expiredList).map(toExpiredVoucher);

        const parsedDetailComment = parseVoucherComment(resolvedComment);

        const validity = profNorm?.validity || 'unlimited';
        const isUnlTime = !validity || validity.toLowerCase() === 'unlimited' || validity.toLowerCase() === '0d' || validity === '0' || validity.toLowerCase() === '0h';
        const validityBadge = isUnlTime ? '∞' : validity.toUpperCase();
        const dataBadge = (!profileLimitMB || profileLimitMB <= 0) ? '∞' : (profileLimitMB >= 1024 ? `${(profileLimitMB / 1024).toFixed(1).replace(/\.0$/, '')} GB` : `${profileLimitMB} MB`);
        const formattedPrice = formatPriceBadge(profNorm?.price);

        const responseData = {
            batchId: resolvedBatchId || undefined,
            profile,
            printLabel: printLabel || profNorm?.printLabel || profile,
            comment: resolvedComment,
            cleanComment: parsedDetailComment.coreComment || (isProfileGroup ? '' : resolvedComment),
            createdAt: resolvedCreatedAt || undefined,
            price: profNorm?.price,
            revenue: profNorm?.revenue,
            formattedPrice: formattedPrice || undefined,
            validity,
            validityBadge,
            dataBadge,
            originalCount: totalVouchers,
            totalCount: totalVouchers,
            total: totalVouchers,
            unusedCount: unusedList.length,
            activeCount: inUseList.length,
            expiredCount: expiredList.length,
            limitMB: profileLimitMB > 0 ? profileLimitMB : undefined,
            dataLimitMB: profileLimitMB > 0 ? profileLimitMB : undefined,
            limitBytesTotal: profileLimitBytes > 0 ? profileLimitBytes : undefined,
            rateLimit: profNorm?.rateLimit || undefined,
            isUnlimited: profNorm?.isUnlimited ?? (profNorm?.validity?.toLowerCase() === 'unlimited' && !profileLimitMB),
            isProfileGroup,
            unusedVouchers: unusedVouchers,
            activeVouchers: activeVouchers,
            expiredVouchers: expiredVouchers
        };

        cache.set(detailCacheKey, responseData, 60000);
        res.json(responseData);
    } catch (err: any) {
        console.error('Error fetching voucher batch detail:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * GET /api/routers/:id/vouchers/search
 */
export const searchVouchers = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const q = req.query.q as string | undefined;
        const profile = req.query.profile as string | undefined;
        const comment = req.query.comment as string | undefined;
        const batchId = req.query.batchId as string | undefined;
        const printLabel = req.query.printLabel as string | undefined;

        if (!q || q.trim().length === 0) return res.status(400).json({ error: 'Missing search query (q)' });
        const searchTerm = q.trim();

        let usersRaw = cache.get(`users:${id}`) || (profile ? cache.get(`users:${id}:${profile}`) : null);
        let profilesRaw = cache.get(`profiles:${id}`);
        let usersFetchError: Error | null = null;
        const fetchPromises: Promise<any>[] = [];

        if (!usersRaw) {
            fetchPromises.push(
                fetchHotspotUsers(req, { profile: profile || undefined, timeoutMs: 60000 }).then(fetched => {
                    usersRaw = fetched;
                    if (profile) cache.set(`users:${id}:${profile}`, fetched, 600000);
                    else cache.set(`users:${id}`, fetched, 600000);
                }).catch(err => {
                    console.error(`Error fetching users for search:`, err.message);
                    usersFetchError = err;
                    usersRaw = null;
                })
            );
        }
        if (!profilesRaw) {
            fetchPromises.push(
                internalRouterFetch(req, '/ip/hotspot/user/profile', 'GET', null, null, 15000).then(fetched => {
                    profilesRaw = fetched;
                    cache.set(`profiles:${id}`, fetched, 600000);
                }).catch(() => { profilesRaw = []; })
            );
        }

        await Promise.all(fetchPromises);

        if (usersFetchError && !Array.isArray(usersRaw)) {
            return res.status(502).json({ error: (usersFetchError as any)?.message || 'Failed to fetch hotspot users from router' });
        }

        if (profile || batchId) {
            const isProfileGroup = !batchId && (!comment || comment.startsWith('profile:'));
            const profileObj = profilesRaw.find((pr: any) => pr.name === profile) || null;
            const profilePrintLabel = profileObj ? resolvePrintLabelFromProfile(profileObj) : undefined;

            usersRaw = filterBatchUsers(usersRaw, {
                profile: profile || '', comment, batchId, isProfileGroup,
                queryPrintLabel: printLabel, profilePrintLabel
            });
        } else {
            usersRaw = usersRaw.filter((u: any) => {
                const name = u.name;
                if (!name || name === 'admin' || name === 'default' || name === 'default-trial') return false;
                if ((u.profile || 'default') === 'default') return false;
                return true;
            });
        }

        const matchedUsers = usersRaw.filter((u: any) => {
            if (!u.name) return false;
            return u.name.includes(searchTerm);
        });

        if (matchedUsers.length === 0) {
            return res.json({ results: [], total: 0 });
        }

        let schedsRaw: any[] = [], activeRaw: any[] = [], clockRaw: any = null;
        await Promise.all([
            fetchSchedulers(req, 15000).then(res => { schedsRaw = res; }).catch(() => { }),
            internalRouterFetch(req, '/ip/hotspot/active', 'GET', null, null, 10000).then(res => { activeRaw = res; }).catch(() => { }),
            internalRouterFetch(req, '/system/clock', 'GET', null, null, 5000).then(res => { clockRaw = res; }).catch(() => { })
        ]);

        const clock = Array.isArray(clockRaw) ? clockRaw[0] : clockRaw;
        let clockDate = clock?.date || '';
        let clockTime = clock?.time || '';
        if (!clockDate || !clockTime) {
            const now = new Date();
            const pad = (n: number) => String(n).padStart(2, '0');
            clockDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
            clockTime = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        }
        const nowDateObj = parseRouterDateTime(clockDate, clockTime);

        const profilesByName: Record<string, any> = {};
        for (const p of profilesRaw) profilesByName[p.name] = p;

        const userStatuses = matchedUsers.map((u: any) => {
            const profileObj = profilesByName[u.profile] || null;
            const statuses = buildUserStatuses([u], {
                schedulers: schedsRaw, activeSessions: activeRaw,
                nowDateObj, profileObj
            });
            return statuses[0];
        });

        const results = userStatuses.map(item => {
            if (item.isExpired) return toExpiredVoucher(item);
            if (item.inUse) return toActiveVoucher(item);
            return toVoucherSummary(item);
        });

        res.json({ results, vouchers: results, allVouchers: results, total: results.length });
    } catch (err: any) {
        console.error('Error searching vouchers:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * GET /api/routers/:id/vouchers/batches/detail/codes
 */
export const getVoucherCodes = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const profile = req.query.profile as string;
        const comment = req.query.comment as string | undefined;
        const batchId = req.query.batchId as string | undefined;
        const printLabel = req.query.printLabel as string | undefined;
        const status = req.query.status as string | undefined;

        if (!profile) return res.status(400).json({ error: 'Missing profile parameter' });
        if (profile === 'default') return res.status(400).json({ error: 'Default profile batches are not allowed' });

        const isProfileGroup = !batchId && (!comment || comment.startsWith('profile:'));
        const statusFilter = status || 'all';

        const codesCacheKey = `codes:${id}:${profile}:${batchId || comment || 'all'}:${statusFilter}`;
        const cachedCodes = cache.get(codesCacheKey);
        if (cachedCodes) {
            return res.json(cachedCodes);
        }

        const cachedUsers = cache.get(`users:${id}`) || cache.get(`users:${id}:${profile}`);
        const cachedProfiles = cache.get(`profiles:${id}`);

        let usersRaw = cachedUsers || null;
        let profilesRaw = cachedProfiles || null;
        let usersFetchError: Error | null = null;
        const fetchPromises: Promise<any>[] = [];

        if (!usersRaw) {
            fetchPromises.push(
                fetchHotspotUsers(req, { profile, timeoutMs: 60000 }).then(fetched => {
                    usersRaw = fetched;
                    cache.set(`users:${id}:${profile}`, fetched, 600000);
                }).catch(err => {
                    console.error(`Error fetching users for codes export:`, err.message);
                    usersFetchError = err;
                    usersRaw = null;
                })
            );
        }
        if (!profilesRaw) {
            fetchPromises.push(
                internalRouterFetch(req, '/ip/hotspot/user/profile', 'GET', null, null, 15000).then(fetched => {
                    profilesRaw = fetched;
                    cache.set(`profiles:${id}`, fetched, 600000);
                }).catch(() => { profilesRaw = []; })
            );
        }

        await Promise.all(fetchPromises);

        if (usersFetchError && !Array.isArray(usersRaw)) {
            return res.status(502).json({ error: (usersFetchError as any)?.message || 'Failed to fetch hotspot users from router' });
        }

        const profileObj = profilesRaw.find((pr: any) => pr.name === profile);
        const profilePrintLabel = resolvePrintLabelFromProfile(profileObj);

        const batchUsers = filterBatchUsers(usersRaw, {
            profile, comment, batchId, isProfileGroup,
            queryPrintLabel: printLabel, profilePrintLabel
        });

        if (batchUsers.length === 0) {
            return res.json({ codes: [], total: 0 });
        }

        if (statusFilter !== 'all') {
            let schedsRaw: any[] = [], activeSessions: any[] = [];
            await Promise.all([
                fetchSchedulers(req, 15000).then(res => { schedsRaw = res; }).catch(() => { }),
                internalRouterFetch(req, '/ip/hotspot/active', 'GET', null, null, 10000).then(res => { activeSessions = res; }).catch(() => { }),
                internalRouterFetch(req, '/system/clock', 'GET', null, null, 5000).then(res => {
                    const clock = Array.isArray(res) ? res[0] : res;
                    const clockDate = clock?.date || '';
                    const clockTime = clock?.time || '';
                    let nowDateObj = null;
                    if (clockDate && clockTime) {
                        nowDateObj = parseRouterDateTime(clockDate, clockTime);
                    }
                    if (!nowDateObj) nowDateObj = new Date();
                    return { nowDateObj };
                }).then(({ nowDateObj }) => {
                    const schedsMap = new Map<string, any>();
                    for (const s of schedsRaw) if (s.name) schedsMap.set(s.name, s);
                    const sessionsMap = new Map<string, any>();
                    for (const s of activeSessions) if (s.user) sessionsMap.set(s.user, s);

                    const userStatuses = batchUsers.map(u => {
                        const sched = schedsMap.get(`kill_${u.name}`);
                        const session = sessionsMap.get(u.name);
                        const meta = extractMetadataFromComment(u.comment);
                        let remainingSeconds: number | null = null;
                        if (meta.expDate && nowDateObj) {
                            const expParts = meta.expDate.split(' ');
                            if (expParts.length === 2) {
                                const expDateObj = parseRouterDateTime(expParts[0], expParts[1]);
                                if (expDateObj) {
                                    const diffMs = expDateObj.getTime() - nowDateObj.getTime();
                                    remainingSeconds = Math.max(0, Math.floor(diffMs / 1000));
                                }
                            }
                        }

                        const limitBytes = resolveLimitBytes(u, profileObj);
                        let remainingBytes: number | null = null;
                        if (limitBytes > 0) {
                            const uIn = parseInt(u['bytes-in'], 10) || 0;
                            const uOut = parseInt(u['bytes-out'], 10) || 0;
                            const sIn = session ? (parseInt(session['bytes-in'], 10) || 0) : 0;
                            const sOut = session ? (parseInt(session['bytes-out'], 10) || 0) : 0;
                            remainingBytes = Math.max(0, limitBytes - (uIn + uOut + sIn + sOut));
                        }
                        const isDataExhausted = remainingBytes !== null && remainingBytes <= 0;
                        const isTimeExhausted = remainingSeconds !== null && remainingSeconds <= 0;
                        const isRouterDisabled = u.disabled === true || u.disabled === 'true';

                        const isExpired = isRouterDisabled || isDataExhausted || (isTimeExhausted && !session);
                        const inUse = isVoucherInUse(u, { sched, session });
                        return { name: u.name, isExpired, inUse };
                    });

                    let filtered: any[];
                    switch (statusFilter) {
                        case 'unused': filtered = userStatuses.filter(s => !s.isExpired && !s.inUse); break;
                        case 'active': filtered = userStatuses.filter(s => !s.isExpired && s.inUse); break;
                        case 'expired': filtered = userStatuses.filter(s => s.isExpired); break;
                        default: filtered = userStatuses;
                    }
                    const responseData = { codes: filtered.map(s => s.name), total: filtered.length };
                    cache.set(codesCacheKey, responseData, 60000);
                    return res.json(responseData);
                }).catch(() => {
                    const responseData = { codes: batchUsers.map(u => u.name), total: batchUsers.length };
                    cache.set(codesCacheKey, responseData, 60000);
                    return res.json(responseData);
                })
            ]);
            return;
        }

        const responseData = { codes: batchUsers.map(u => u.name), total: batchUsers.length };
        cache.set(codesCacheKey, responseData, 60000);
        res.json(responseData);
    } catch (err: any) {
        console.error('Error fetching voucher codes:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * GET /api/routers/:id/vouchers/batches/detail/all
 */
export const getAllVouchersByStatus = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const id = req.params.id as string;
        const profile = req.query.profile as string;
        const comment = req.query.comment as string | undefined;
        const batchId = req.query.batchId as string | undefined;
        const printLabel = req.query.printLabel as string | undefined;
        const status = req.query.status as string | undefined;

        if (!profile) return res.status(400).json({ error: 'Missing profile parameter' });
        if (status && !['unused', 'active', 'expired', 'all'].includes(status)) {
            return res.status(400).json({ error: 'status must be one of: unused, active, expired, all' });
        }
        const effectiveStatus = status || 'all';

        const isProfileGroup = !batchId && (!comment || comment.startsWith('profile:'));

        const cachedUsers = cache.get(`users:${id}`) || cache.get(`users:${id}:${profile}`);
        const cachedProfiles = cache.get(`profiles:${id}`);

        let usersRaw = cachedUsers || null;
        let profilesRaw = cachedProfiles || null;
        let usersFetchError: Error | null = null;
        const fetchPromises: Promise<any>[] = [];

        if (!usersRaw) {
            fetchPromises.push(
                fetchHotspotUsers(req, { profile, timeoutMs: 60000 }).then(fetched => {
                    usersRaw = fetched;
                    cache.set(`users:${id}:${profile}`, fetched, 600000);
                }).catch(err => {
                    console.error(`Error fetching users:`, err.message);
                    usersFetchError = err;
                    usersRaw = null;
                })
            );
        }
        if (!profilesRaw) {
            fetchPromises.push(
                internalRouterFetch(req, '/ip/hotspot/user/profile', 'GET', null, null, 15000).then(fetched => {
                    profilesRaw = fetched;
                    cache.set(`profiles:${id}`, fetched, 600000);
                }).catch(() => { profilesRaw = []; })
            );
        }

        await Promise.all(fetchPromises);

        if (usersFetchError && !Array.isArray(usersRaw)) {
            return res.status(502).json({ error: (usersFetchError as any)?.message || 'Failed to fetch hotspot users from router' });
        }

        const profileObj = profilesRaw.find((pr: any) => pr.name === profile);
        const profilePrintLabel = resolvePrintLabelFromProfile(profileObj);

        const batchUsers = filterBatchUsers(usersRaw, {
            profile, comment, batchId, isProfileGroup,
            queryPrintLabel: printLabel, profilePrintLabel
        });

        if (batchUsers.length === 0) {
            return res.json({ vouchers: [], allVouchers: [], total: 0 });
        }

        let schedsRaw: any[] = [], activeRaw: any[] = [], clockRaw: any = null;
        await Promise.all([
            fetchSchedulers(req, 15000).then(res => { schedsRaw = res; }).catch(() => { }),
            internalRouterFetch(req, '/ip/hotspot/active', 'GET', null, null, 10000).then(res => { activeRaw = res; }).catch(() => { }),
            internalRouterFetch(req, '/system/clock', 'GET', null, null, 5000).then(res => { clockRaw = res; }).catch(() => { })
        ]);

        const clock = Array.isArray(clockRaw) ? clockRaw[0] : clockRaw;
        let clockDate = clock?.date || '';
        let clockTime = clock?.time || '';
        if (!clockDate || !clockTime) {
            const now = new Date();
            const pad = (n: number) => String(n).padStart(2, '0');
            clockDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
            clockTime = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        }
        const nowDateObj = parseRouterDateTime(clockDate, clockTime);

        const userStatuses = buildUserStatuses(batchUsers, {
            schedulers: schedsRaw, activeSessions: activeRaw,
            nowDateObj, profileObj
        });

        let filtered: any[];
        let mapper: (item: any) => any;
        switch (effectiveStatus) {
            case 'unused':
                filtered = userStatuses.filter(item => !item.isExpired && !item.inUse);
                mapper = toVoucherSummary;
                break;
            case 'active':
                filtered = userStatuses.filter(item => !item.isExpired && item.inUse);
                mapper = toActiveVoucher;
                break;
            case 'expired':
                filtered = userStatuses.filter(item => item.isExpired);
                mapper = toExpiredVoucher;
                break;
            case 'all':
            default:
                filtered = userStatuses;
                mapper = (item: any) => {
                    if (item.isExpired) return toExpiredVoucher(item);
                    if (item.inUse) return toActiveVoucher(item);
                    return toVoucherSummary(item);
                };
                break;
        }

        const mapped = filtered.map(mapper);
        res.json({
            vouchers: mapped,
            allVouchers: mapped,
            total: mapped.length,
            status: effectiveStatus
        });
    } catch (err: any) {
        console.error('Error fetching all vouchers by status:', err);
        res.status(500).json({ error: err.message });
    }
};

/**
 * GET /api/routers/:id/vouchers/records
 */
export const getRecords = async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    const id = req.params.id as string;
    try {
        const recordsData = await getAuditRecordsByRouter(id);
        const records = (recordsData || []).map((row: any) => ({
            id: row.id,
            routerId: row.router_id,
            action: row.action,
            operator: row.operator,
            details: row.details,
            timestamp: row.timestamp ? new Date(row.timestamp).toISOString() : null
        }));
        records.sort((a, b) => {
            const timeA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
            const timeB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
            return timeB - timeA;
        });
        res.json(records);
    } catch (err: any) {
        console.error('Error fetching records:', err);
        res.status(500).json({ error: err.message });
    }
};
