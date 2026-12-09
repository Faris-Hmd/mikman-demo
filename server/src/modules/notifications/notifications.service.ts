/**
 * Expo Push Notification Sender & Domain Helpers
 * Sends notifications via Expo's Push API (https://exp.host/--/api/v2/push/send)
 * without requiring extra third-party packages.
 */
import { Router } from '../../shared/types';
import {
    deletePushToken,
    getNotificationPrefs,
    getTokensByEmail,
    getTokensByEmails,
    NotificationPrefs,
} from './notifications.db';

const EXPO_PUSH_ENDPOINT = 'https://exp.host/--/api/v2/push/send';
const CHUNK_SIZE = 100;

export interface ExpoPushMessage {
    to: string;
    title: string;
    body: string;
    data?: Record<string, any>;
    sound?: 'default' | null;
    channelId?: string;
    priority?: 'default' | 'normal' | 'high';
}

export interface ExpoPushTicket {
    status: 'ok' | 'error';
    id?: string;
    message?: string;
    details?: { error?: string };
}

export function isValidExpoPushToken(token: string): boolean {
    if (!token || typeof token !== 'string') return false;
    const trimmed = token.trim();
    return /^Expo(nent)?PushToken\[[^\]]+\]$/.test(trimmed);
}

export async function sendExpoPushMessages(messages: ExpoPushMessage[]): Promise<{
    sent: number;
    tickets: ExpoPushTicket[];
}> {
    const validMessages = messages.filter((m) => isValidExpoPushToken(m.to));
    if (validMessages.length === 0) {
        return { sent: 0, tickets: [] };
    }

    const allTickets: ExpoPushTicket[] = [];
    let sent = 0;

    for (let i = 0; i < validMessages.length; i += CHUNK_SIZE) {
        const chunk = validMessages.slice(i, i + CHUNK_SIZE);
        try {
            const headers: Record<string, string> = {
                Accept: 'application/json',
                'Accept-Encoding': 'gzip, deflate',
                'Content-Type': 'application/json',
            };
            if (process.env.EXPO_ACCESS_TOKEN) {
                headers['Authorization'] = `Bearer ${process.env.EXPO_ACCESS_TOKEN}`;
            }

            const res = await fetch(EXPO_PUSH_ENDPOINT, {
                method: 'POST',
                headers,
                body: JSON.stringify(chunk),
            });

            const json: any = await res.json().catch(() => null);
            if (!res.ok) {
                console.error(`[Push] Expo API error ${res.status}:`, JSON.stringify(json));
                continue;
            }

            const tickets: ExpoPushTicket[] = Array.isArray(json?.data) ? json.data : [];
            for (let idx = 0; idx < tickets.length; idx++) {
                const ticket = tickets[idx];
                allTickets.push(ticket);
                if (ticket.status === 'ok') {
                    sent++;
                } else if (ticket.details?.error === 'DeviceNotRegistered') {
                    const staleToken = chunk[idx]?.to;
                    if (staleToken) {
                        console.log(`[Push] Removing unregistered token: ${staleToken.slice(0, 24)}...`);
                        deletePushToken(staleToken).catch(() => {});
                    }
                } else {
                    console.warn(`[Push] Ticket error:`, ticket.message, ticket.details);
                }
            }
        } catch (err: any) {
            console.error(`[Push] Network error sending Expo push chunk:`, err.message || err);
        }
    }

    return { sent, tickets: allTickets };
}

function getRouterOwnerEmails(router: Router): string[] {
    const emails = new Set<string>();
    if (router.owner) emails.add(router.owner.toLowerCase().trim());
    if (Array.isArray(router.owners)) {
        for (const o of router.owners) {
            if (o) emails.add(o.toLowerCase().trim());
        }
    }
    return Array.from(emails).filter(Boolean);
}

async function filterEmailsByPref(
    emails: string[],
    predicate: (prefs: NotificationPrefs) => boolean
): Promise<string[]> {
    const allowed: string[] = [];
    for (const email of emails) {
        try {
            const prefs = await getNotificationPrefs(email);
            if (predicate(prefs)) {
                allowed.push(email);
            }
        } catch {
            // Default to allowing if prefs lookup fails transiently
            allowed.push(email);
        }
    }
    return allowed;
}

export async function notifyRouterOffline(router: Router): Promise<number> {
    const owners = getRouterOwnerEmails(router);
    if (owners.length === 0) return 0;

    const eligible = await filterEmailsByPref(owners, (p) => p.routerOffline);
    if (eligible.length === 0) return 0;

    const tokenRows = await getTokensByEmails(eligible);
    if (tokenRows.length === 0) return 0;

    const routerName = router.name || router.wifiName || router.id;
    const messages: ExpoPushMessage[] = tokenRows.map((row) => ({
        to: row.token,
        title: `Router Offline: ${routerName}`,
        body: `${routerName} stopped responding to health checks. Tap to inspect router status.`,
        sound: 'default',
        channelId: 'router-alerts',
        priority: 'high',
        data: {
            type: 'router_offline',
            routerId: router.id,
            routerName,
            tab: 'home',
        },
    }));

    const { sent } = await sendExpoPushMessages(messages);
    if (sent > 0) {
        console.log(`[Push] Sent router_offline alert for "${routerName}" to ${sent} device(s).`);
    }
    return sent;
}

export async function notifyRouterOnline(
    router: Router,
    offlineMinutes: number,
    didReboot?: boolean | null
): Promise<number> {
    const owners = getRouterOwnerEmails(router);
    if (owners.length === 0) return 0;

    const eligible = await filterEmailsByPref(owners, (p) => p.routerOnline);
    if (eligible.length === 0) return 0;

    const tokenRows = await getTokensByEmails(eligible);
    if (tokenRows.length === 0) return 0;

    const routerName = router.name || router.wifiName || router.id;
    const durationText =
        offlineMinutes >= 60
            ? `${Math.floor(offlineMinutes / 60)}h ${offlineMinutes % 60}m`
            : `${Math.max(1, Math.round(offlineMinutes))}m`;

    const causeText =
        didReboot === true
            ? ' (power loss / reboot)'
            : didReboot === false
            ? ' (internet/VPN drop)'
            : '';

    const messages: ExpoPushMessage[] = tokenRows.map((row) => ({
        to: row.token,
        title: `Router Back Online: ${routerName}`,
        body: `${routerName} reconnected after ~${durationText} offline${causeText}.`,
        sound: 'default',
        channelId: 'router-alerts',
        priority: 'high',
        data: {
            type: 'router_online',
            routerId: router.id,
            routerName,
            didReboot: didReboot ?? null,
            tab: 'home',
        },
    }));

    const { sent } = await sendExpoPushMessages(messages);
    if (sent > 0) {
        console.log(`[Push] Sent router_online alert for "${routerName}" to ${sent} device(s).`);
    }
    return sent;
}

export async function notifyRouterHighTemp(
    router: Router,
    temperature: number,
    cpuLoad?: number | null
): Promise<number> {
    const owners = getRouterOwnerEmails(router);
    if (owners.length === 0) return 0;

    const eligible = await filterEmailsByPref(owners, (p) => p.highTemp);
    if (eligible.length === 0) return 0;

    const tokenRows = await getTokensByEmails(eligible);
    if (tokenRows.length === 0) return 0;

    const routerName = router.name || router.wifiName || router.id;
    const cpuPart = cpuLoad != null ? ` • CPU ${Math.round(cpuLoad)}%` : '';
    const messages: ExpoPushMessage[] = tokenRows.map((row) => ({
        to: row.token,
        title: `High Temperature Alert: ${routerName}`,
        body: `Router temperature reached ${Math.round(temperature)}°C${cpuPart}. Check ventilation and cooling.`,
        sound: 'default',
        channelId: 'router-alerts',
        priority: 'high',
        data: {
            type: 'router_high_temp',
            routerId: router.id,
            routerName,
            temperature,
            tab: 'home',
        },
    }));

    const { sent } = await sendExpoPushMessages(messages);
    if (sent > 0) {
        console.log(`[Push] Sent router_high_temp alert (${temperature}°C) for "${routerName}" to ${sent} device(s).`);
    }
    return sent;
}

export async function notifyRouterReboot(
    router: Router,
    prevUptimeDisplay: string,
    currentUptimeDisplay: string
): Promise<number> {
    const owners = getRouterOwnerEmails(router);
    if (owners.length === 0) return 0;

    const eligible = await filterEmailsByPref(owners, (p) => p.routerReboot);
    if (eligible.length === 0) return 0;

    const tokenRows = await getTokensByEmails(eligible);
    if (tokenRows.length === 0) return 0;

    const routerName = router.name || router.wifiName || router.id;
    const messages: ExpoPushMessage[] = tokenRows.map((row) => ({
        to: row.token,
        title: `Router Rebooted: ${routerName}`,
        body: `${routerName} restarted unexpectedly (uptime dropped from ${prevUptimeDisplay} to ${currentUptimeDisplay}).`,
        sound: 'default',
        channelId: 'router-alerts',
        priority: 'high',
        data: {
            type: 'router_reboot',
            routerId: router.id,
            routerName,
            tab: 'home',
        },
    }));

    const { sent } = await sendExpoPushMessages(messages);
    if (sent > 0) {
        console.log(`[Push] Sent router_reboot alert for "${routerName}" (${prevUptimeDisplay} -> ${currentUptimeDisplay}) to ${sent} device(s).`);
    }
    return sent;
}

export async function notifyPeakActiveUsers(
    router: Router,
    activeUsers: number,
    threshold: number
): Promise<number> {
    const owners = getRouterOwnerEmails(router);
    if (owners.length === 0) return 0;

    const eligible = await filterEmailsByPref(owners, (p) => p.peakUsers);
    if (eligible.length === 0) return 0;

    const tokenRows = await getTokensByEmails(eligible);
    if (tokenRows.length === 0) return 0;

    const routerName = router.name || router.wifiName || router.id;
    const messages: ExpoPushMessage[] = tokenRows.map((row) => ({
        to: row.token,
        title: `High User Load: ${routerName}`,
        body: `${activeUsers} active hotspot users connected on ${routerName} (≥ ${threshold}). Tap to view active users.`,
        sound: 'default',
        channelId: 'router-alerts',
        priority: 'high',
        data: {
            type: 'peak_users',
            routerId: router.id,
            routerName,
            activeUsers,
            tab: 'users',
        },
    }));

    const { sent } = await sendExpoPushMessages(messages);
    if (sent > 0) {
        console.log(`[Push] Sent peak_users alert (${activeUsers} active) for "${routerName}" to ${sent} device(s).`);
    }
    return sent;
}

export async function notifyLowVoucherStock(
    router: Router,
    totalUnused: number,
    profileCounts: Array<{ profile: string; count: number }>
): Promise<number> {
    const owners = getRouterOwnerEmails(router);
    if (owners.length === 0) return 0;

    const eligible = await filterEmailsByPref(owners, (p) => p.lowStock);
    if (eligible.length === 0) return 0;

    const tokenRows = await getTokensByEmails(eligible);
    if (tokenRows.length === 0) return 0;

    const routerName = router.name || router.wifiName || router.id;
    const topProfiles = [...profileCounts]
        .filter((p) => p.count > 0)
        .sort((a, b) => b.count - a.count)
        .slice(0, 3)
        .map((p) => `${p.profile}: ${p.count}`)
        .join(', ');

    const breakdownPart = topProfiles ? ` (${topProfiles})` : '';
    const body =
        totalUnused === 0
            ? `No unused vouchers left on ${routerName}. Tap to generate a new batch.`
            : `Only ${totalUnused} unused voucher${totalUnused === 1 ? '' : 's'} left on ${routerName}${breakdownPart}. Tap to generate a new batch.`;

    const messages: ExpoPushMessage[] = tokenRows.map((row) => ({
        to: row.token,
        title: `Low Voucher Stock: ${routerName}`,
        body,
        sound: 'default',
        channelId: 'router-alerts',
        priority: 'high',
        data: {
            type: 'low_stock',
            routerId: router.id,
            routerName,
            totalUnused,
            tab: 'vouchers',
        },
    }));

    const { sent } = await sendExpoPushMessages(messages);
    if (sent > 0) {
        console.log(`[Push] Sent low_stock alert (${totalUnused} unused) for "${routerName}" to ${sent} device(s).`);
    }
    return sent;
}

export interface DailySalesSummaryPayload {
    dateLabel: string;
    totalRevenue: number;
    voucherCount: number;
    routerBreakdown: Array<{
        id: string;
        name: string;
        revenue: number;
        count: number;
    }>;
}

function formatMoney(amount: number): string {
    const rounded = Math.round(amount * 100) / 100;
    return rounded.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export async function notifyDailySales(
    userEmail: string,
    summary: DailySalesSummaryPayload
): Promise<number> {
    const tokenRows = await getTokensByEmail(userEmail);
    if (tokenRows.length === 0) return 0;

    const topRouter = [...summary.routerBreakdown].sort((a, b) => b.revenue - a.revenue)[0];
    let body: string;
    if (summary.voucherCount === 0) {
        body = `No voucher sales were recorded today (${summary.dateLabel}).`;
    } else if (summary.routerBreakdown.length <= 1) {
        const rName = topRouter?.name || 'Your router';
        body = `${rName}: ${summary.voucherCount} voucher${summary.voucherCount === 1 ? '' : 's'} sold • Total ${formatMoney(summary.totalRevenue)}.`;
    } else {
        const activeRouters = summary.routerBreakdown.filter((r) => r.count > 0);
        const topNote = topRouter && topRouter.count > 0 ? ` Top: ${topRouter.name} (${formatMoney(topRouter.revenue)}).` : '';
        body = `${summary.voucherCount} vouchers across ${activeRouters.length} router${activeRouters.length === 1 ? '' : 's'} • Total ${formatMoney(summary.totalRevenue)}.${topNote}`;
    }

    const messages: ExpoPushMessage[] = tokenRows.map((row) => ({
        to: row.token,
        title: `Daily Sales Summary (${summary.dateLabel})`,
        body,
        sound: 'default',
        channelId: 'daily-sales',
        priority: 'default',
        data: {
            type: 'daily_sales',
            routerId: topRouter?.id || null,
            tab: 'revenue',
            totalRevenue: summary.totalRevenue,
            voucherCount: summary.voucherCount,
        },
    }));

    const { sent } = await sendExpoPushMessages(messages);
    if (sent > 0) {
        console.log(`[Push] Sent daily_sales summary to ${userEmail} (${sent} device(s), total=${summary.totalRevenue}, count=${summary.voucherCount}).`);
    }
    return sent;
}

export async function sendTestNotification(userEmail: string): Promise<{
    sent: number;
    deviceCount: number;
    tickets: ExpoPushTicket[];
}> {
    const tokenRows = await getTokensByEmail(userEmail);
    if (tokenRows.length === 0) {
        return { sent: 0, deviceCount: 0, tickets: [] };
    }

    const messages: ExpoPushMessage[] = tokenRows.map((row) => ({
        to: row.token,
        title: 'MIKMAN Push Notifications Active',
        body: 'Test notification delivered! You will receive router alerts and daily sales summaries here.',
        sound: 'default',
        channelId: 'router-alerts',
        priority: 'high',
        data: {
            type: 'test',
            tab: 'home',
        },
    }));

    const { sent, tickets } = await sendExpoPushMessages(messages);
    return { sent, deviceCount: tokenRows.length, tickets };
}
