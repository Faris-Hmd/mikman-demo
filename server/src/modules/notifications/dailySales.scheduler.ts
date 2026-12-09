/**
 * Daily Sales Push Summary Scheduler
 * Checks every 10 minutes whether any registered user has reached their
 * configured daily sales notification hour in their local timezone.
 */
import { getAllRouters } from '../routers/router.store';
import { getRevenueStatsRaw } from '../../shared/supabase';
import { parseFlexibleDateString } from '../hotspot/hotspot.utils';
import {
    getAllRegisteredEmails,
    getNotificationPrefs,
    hasNotificationLogKey,
    markNotificationLogKey,
    pruneOldNotificationLogs,
} from './notifications.db';
import { notifyDailySales } from './notifications.service';

const CHECK_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

function getLocalDateAndHour(date: Date, timeZone: string): { dateStr: string; hour: number } {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(date);

        const year = parts.find((p) => p.type === 'year')?.value || '1970';
        const month = parts.find((p) => p.type === 'month')?.value || '01';
        const day = parts.find((p) => p.type === 'day')?.value || '01';
        const hour = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);

        return { dateStr: `${year}-${month}-${day}`, hour: isNaN(hour) ? 0 : hour };
    } catch {
        // Fallback to Africa/Khartoum (+02:00) if an invalid timezone string was stored
        const fallback = new Date(date.getTime() + 2 * 60 * 60 * 1000);
        return {
            dateStr: fallback.toISOString().slice(0, 10),
            hour: fallback.getUTCHours(),
        };
    }
}

function parseRevenueDate(val: any): Date | null {
    if (!val) return null;
    const d = new Date(val);
    if (!isNaN(d.getTime())) return d;
    const iso = parseFlexibleDateString(val);
    return iso ? new Date(iso) : null;
}

export async function checkDailySalesNotifications(): Promise<void> {
    try {
        const emails = await getAllRegisteredEmails();
        if (emails.length === 0) return;

        const allRouters = getAllRouters();
        const now = new Date();
        // Query a 48h window from SQLite and filter exact local date per user's timezone
        const windowStart = new Date(now.getTime() - 36 * 60 * 60 * 1000);
        const windowEnd = new Date(now.getTime() + 12 * 60 * 60 * 1000);

        for (const email of emails) {
            try {
                const prefs = await getNotificationPrefs(email);
                if (!prefs.dailySales) continue;

                const tz = prefs.timezone || 'Africa/Khartoum';
                const { dateStr, hour } = getLocalDateAndHour(now, tz);

                if (hour < prefs.dailySalesHour) continue;

                const logKey = `daily_sales:${email}:${dateStr}`;
                const alreadySent = await hasNotificationLogKey(logKey);
                if (alreadySent) continue;

                const ownedRouters = allRouters.filter((r) => {
                    const ownerMatch = (r.owner || '').toLowerCase().trim() === email;
                    const ownersMatch =
                        Array.isArray(r.owners) &&
                        r.owners.some((o) => (o || '').toLowerCase().trim() === email);
                    return ownerMatch || ownersMatch;
                });

                if (ownedRouters.length === 0) continue;

                let totalRevenue = 0;
                let voucherCount = 0;
                const routerBreakdown: Array<{ id: string; name: string; revenue: number; count: number }> = [];

                for (const router of ownedRouters) {
                    const rows = await getRevenueStatsRaw(router.id, windowStart, windowEnd).catch(() => []);
                    let rRev = 0;
                    let rCount = 0;

                    for (const row of rows || []) {
                        const dt = parseRevenueDate(row.login_at) || parseRevenueDate(row.recorded_at);
                        if (!dt) continue;
                        const { dateStr: rowDateStr } = getLocalDateAndHour(dt, tz);
                        if (rowDateStr !== dateStr) continue;

                        const amount =
                            typeof row.revenue === 'number' ? row.revenue : parseFloat(row.revenue || '0') || 0;
                        rRev += amount;
                        rCount += 1;
                    }

                    totalRevenue += rRev;
                    voucherCount += rCount;
                    routerBreakdown.push({
                        id: router.id,
                        name: router.name || router.wifiName || router.id,
                        revenue: Math.round(rRev * 100) / 100,
                        count: rCount,
                    });
                }

                // Mark before sending so transient retries don't double-send
                await markNotificationLogKey(logKey);
                await notifyDailySales(email, {
                    dateLabel: dateStr,
                    totalRevenue: Math.round(totalRevenue * 100) / 100,
                    voucherCount,
                    routerBreakdown,
                });
            } catch (userErr: any) {
                console.error(`[DailySalesPush] Error processing ${email}:`, userErr.message || userErr);
            }
        }

        await pruneOldNotificationLogs(14).catch(() => {});
    } catch (err: any) {
        console.error('[DailySalesPush] Scheduler error:', err.message || err);
    }
}

let schedulerTimer: NodeJS.Timeout | null = null;

export function startDailySalesScheduler(): void {
    console.log('🟢 [DailySalesPush] Daily sales push scheduler starting (checking every 10m).');
    setTimeout(() => {
        checkDailySalesNotifications().catch((err: any) =>
            console.error('[DailySalesPush] Initial check error:', err.message)
        );
    }, 30_000);

    schedulerTimer = setInterval(() => {
        checkDailySalesNotifications().catch((err: any) =>
            console.error('[DailySalesPush] Scheduled check error:', err.message)
        );
    }, CHECK_INTERVAL_MS);
}

export function stopDailySalesScheduler(): void {
    if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
    }
}
