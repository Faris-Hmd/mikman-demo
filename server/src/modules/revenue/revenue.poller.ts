/**
 * Revenue Poller — background job running every 30 minutes (and on-demand).
 *
 * Direct RouterOS Query approach:
 *   1. Queries /ip/hotspot/user via GET REST API to retrieve hotspot users.
 *   2. Filters users with revenue metadata comments.
 *   3. Extracts revenue, login timestamp, expiration, and profile from the user comment.
 *   4. Upserts revenue records in Supabase `revenue` table.
 */

import { getAllRouters, findRouter } from '../routers/router.store';
import { saveRevenue, saveRevenueBatch } from '../../shared/supabase';
import { parseRevenueCommentMetadata } from '../hotspot/hotspot.utils';
import { Router } from '../../shared/types';
import { hasNotificationLogKey, markNotificationLogKey } from '../notifications/notifications.db';
import { notifyLowVoucherStock } from '../notifications/notifications.service';

const POLL_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const REQUEST_TIMEOUT_MS = 6_500; // 6.5s per router to give WireGuard connections enough window
const LOW_STOCK_THRESHOLD = 100; // Alert when unused vouchers <= 100 (max twice per day: AM & PM)

function getHalfDayBucket(timeZone: string): string {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(new Date());
        const year = parts.find((p) => p.type === 'year')?.value || '1970';
        const month = parts.find((p) => p.type === 'month')?.value || '01';
        const day = parts.find((p) => p.type === 'day')?.value || '01';
        const hour = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);
        return `${year}-${month}-${day}:${hour < 12 ? 'AM' : 'PM'}`;
    } catch {
        const fallback = new Date(Date.now() + 2 * 60 * 60 * 1000);
        return `${fallback.toISOString().slice(0, 10)}:${fallback.getUTCHours() < 12 ? 'AM' : 'PM'}`;
    }
}

function isUnusedVoucher(user: any): boolean {
    if (!user || !user.name) return false;
    const lowerName = String(user.name).toLowerCase();
    if (lowerName === 'default' || lowerName === 'default-trial') return false;
    if (user.disabled === true || user.disabled === 'true') return false;
    const uptime = String(user.uptime || '').trim();
    if (uptime && uptime !== '0s' && uptime !== '00:00:00') return false;
    const comment = String(user.comment || '');
    if (/(?:^|[|\s])(LOGIN|EXP):/i.test(comment) || /\brev\s*[:=]/i.test(comment)) return false;
    return true;
}

export interface RouterPollResult {
    routerId: string;
    routerName: string;
    host: string;
    totalUsers: number;
    revenueUsers: number;
    savedCount: number;
    error: string | null;
}

function makeFetchOpts(routerConfig: Router, method = 'GET', body: any = null) {
    const auth = 'Basic ' + Buffer.from(`${routerConfig.user}:${routerConfig.password || ''}`).toString('base64');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const opts: RequestInit = {
        method,
        headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
        signal: controller.signal,
    };
    if (body) opts.body = JSON.stringify(body);
    return { opts, timeoutId };
}

async function routerApiCall(routerConfig: Router, path: string, method = 'GET', body: any = null): Promise<any> {
    const baseUrl = `http://${routerConfig.host}/rest`;
    const { opts, timeoutId } = makeFetchOpts(routerConfig, method, body);
    try {
        const res = await fetch(`${baseUrl}${path}`, opts);
        clearTimeout(timeoutId);
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            throw new Error(`Router returned ${res.status}: ${txt}`);
        }
        return res.json().catch(() => ([]));
    } catch (err) {
        clearTimeout(timeoutId);
        throw err;
    }
}

export async function pollRouter(routerConfig: Router): Promise<RouterPollResult> {
    const rid = routerConfig.id;
    const rname = routerConfig.name || rid;
    const host = routerConfig.host;

    const result: RouterPollResult = {
        routerId: rid,
        routerName: rname,
        host,
        totalUsers: 0,
        revenueUsers: 0,
        savedCount: 0,
        error: null
    };

    if (!host) {
        result.error = 'No host IP configured';
        return result;
    }

    let users: any = [];
    try {
        // Request ONLY required fields (.proplist) to minimize network payload by ~80% for large user sets
        users = await routerApiCall(routerConfig, '/ip/hotspot/user?.proplist=name,comment,profile,limit-bytes-total,uptime,disabled', 'GET');
    } catch (err: any) {
        try {
            // Fallback to standard GET /ip/hotspot/user if .proplist query is rejected by router OS version
            users = await routerApiCall(routerConfig, '/ip/hotspot/user', 'GET');
        } catch (fallbackErr: any) {
            result.error = fallbackErr.message || 'Failed to fetch hotspot users';
            console.error(`[Revenue Poller] Router "${rname}" (${host}) REST API error:`, result.error);
            return result;
        }
    }

    const userEntries = Array.isArray(users) ? users : (users && typeof users === 'object' && users['.id'] ? [users] : []);
    result.totalUsers = userEntries.length;

    // ── Low Voucher Stock check (<= 100 unused vouchers, max twice per day) ──
    if (userEntries.length > 0) {
        let totalUnused = 0;
        const profileMap = new Map<string, number>();
        for (const u of userEntries) {
            if (isUnusedVoucher(u)) {
                totalUnused++;
                const prof = String(u.profile || 'default');
                profileMap.set(prof, (profileMap.get(prof) || 0) + 1);
            }
        }
        if (totalUnused <= LOW_STOCK_THRESHOLD) {
            const bucket = getHalfDayBucket(routerConfig.timezone || 'Africa/Khartoum');
            const logKey = `low_stock:${rid}:${bucket}`;
            hasNotificationLogKey(logKey)
                .then(async (alreadySent) => {
                    if (alreadySent) return;
                    await markNotificationLogKey(logKey);
                    const profileCounts = Array.from(profileMap.entries()).map(([profile, count]) => ({
                        profile,
                        count,
                    }));
                    await notifyLowVoucherStock(routerConfig, totalUnused, profileCounts);
                })
                .catch((err: any) =>
                    console.error(`[Revenue Poller] Low stock push check error for ${rid}:`, err?.message || err)
                );
        }
    }

    const validUsers: { user: any; parsed: NonNullable<ReturnType<typeof parseRevenueCommentMetadata>> }[] = [];

    for (const user of userEntries) {
        if (!user.comment || !user.name) continue;
        if (!/rev/i.test(user.comment)) continue;

        const parsed = parseRevenueCommentMetadata(user.comment);
        if (parsed) {
            validUsers.push({ user, parsed });
        }
    }

    result.revenueUsers = validUsers.length;

    if (validUsers.length === 0) {
        return result;
    }

    console.log(`[Revenue Poller] Router "${rname}" (${host}): Processing ${validUsers.length} logged user(s) with revenue comment`);

    const recordsToSave = validUsers.map(({ user, parsed }) => {
        const voucherName = user.name;
        const profile = parsed.profile || user.profile || 'unknown';
        const revenue = parsed.revenue || 0;
        const loginAt = parsed.loginAt || null;
        const expiresAt = parsed.expiresAt || null;
        const limitBytes = parseInt(user['limit-bytes-total'], 10) || 0;

        return {
            docId: `${rid}_${voucherName}`,
            data: {
                routerId: rid,
                routerName: rname,
                voucherName: voucherName,
                profile: profile,
                revenue: revenue,
                loginAt: loginAt,
                expiresAt: expiresAt,
                limitBytes: limitBytes,
                recordedAt: loginAt || new Date().toISOString()
            }
        };
    });

    try {
        result.savedCount = await saveRevenueBatch(recordsToSave);
    } catch (saveErr: any) {
        console.error(`[Revenue Poller] Error saving revenue batch for router "${rname}":`, saveErr.message);
    }

    return result;
}

let isRevenuePolling = false;

export async function triggerRevenuePoll(targetRouterId?: string): Promise<RouterPollResult[]> {
    if (targetRouterId) {
        const router = findRouter(targetRouterId);
        if (!router) {
            throw new Error(`Router with ID "${targetRouterId}" not found`);
        }
        const res = await pollRouter(router);
        return [res];
    }

    const routers = getAllRouters();
    if (!routers || routers.length === 0) {
        return [];
    }

    // Process routers sequentially with short delay to keep Node HTTP event loop smooth & non-blocking
    const results: RouterPollResult[] = [];
    for (const r of routers) {
        try {
            const res = await pollRouter(r);
            results.push(res);
        } catch (err: any) {
            results.push({
                routerId: r.id,
                routerName: r.name || r.id,
                host: r.host,
                totalUsers: 0,
                revenueUsers: 0,
                savedCount: 0,
                error: err.message || 'Poll failed'
            });
        }
    }

    return results;
}

async function runPollCycle(): Promise<void> {
    if (isRevenuePolling) {
        console.warn('[Revenue Poller] Previous poll cycle still running. Skipping iteration.');
        return;
    }
    isRevenuePolling = true;
    try {
        const results = await triggerRevenuePoll();
        const totalSaved = results.reduce((acc, curr) => acc + curr.savedCount, 0);
        console.log(`[Revenue Poller] Poll cycle completed. ${totalSaved} revenue records processed across ${results.length} router(s).`);
    } catch (err) {
        console.error('[Revenue Poller] Unhandled error during poll cycle:', err);
    } finally {
        isRevenuePolling = false;
    }
}

let timerId: NodeJS.Timeout | null = null;

export function startRevenuePoller(): void {
    console.log('[Revenue Poller] Starting revenue background poller (runs every 60m)...');
    setTimeout(() => {
        runPollCycle().catch((err: any) => console.error('[Revenue Poller] Initial poll error:', err.message));
    }, 5_000);

    timerId = setInterval(() => {
        runPollCycle().catch((err: any) => console.error('[Revenue Poller] Scheduled poll error:', err.message));
    }, POLL_INTERVAL_MS);
}

export function stopRevenuePoller(): void {
    if (timerId) {
        clearInterval(timerId);
        timerId = null;
        console.log('[Revenue Poller] Stopped background poller.');
    }
}
