import { getAllRouters } from './router.store';
import { checkRouterStatus } from './router.status';
import { saveRouterStatusHistory, pruneOldStatusHistory } from './history.db';
import { formatUptime, extractTemperature } from '../../shared/utils';
import { Router } from '../../shared/types';
import {
    notifyRouterOffline,
    notifyRouterOnline,
    notifyRouterReboot,
    notifyRouterHighTemp,
    notifyPeakActiveUsers,
} from '../notifications/notifications.service';

interface RouterAlertState {
    hasBeenSeenOnline: boolean;
    consecutiveOffline: number;
    alertedOffline: boolean;
    offlineSince: number | null;
    consecutiveHighTemp: number;
    lastHighTempAlertAt: number;
    lastUptimeSeconds: number | null;
    lastUptimeDisplay: string | null;
    lastRebootAlertAt: number;
    lastPeakUsersAlertAt: number;
}

const OFFLINE_ALERT_THRESHOLD = 2; // 2 consecutive polls (~4 min) to avoid brief WG hiccups
const HIGH_TEMP_THRESHOLD = 70;    // >= 70°C router temperature
const HIGH_TEMP_CONSECUTIVE = 2;   // sustained for 2 polls (~4 min)
const HIGH_TEMP_COOLDOWN_MS = 2 * 60 * 60 * 1000; // 2 hours between high-temp alerts
const REBOOT_PREV_MIN_SECONDS = 10 * 60;          // router was up >= 10 min before reboot
const REBOOT_NEW_MAX_SECONDS = 5 * 60;            // now up < 5 min
const REBOOT_COOLDOWN_MS = 30 * 60 * 1000;        // 30 min cooldown for boot loops
const PEAK_USERS_THRESHOLD = 80;                  // >= 80 simultaneous active users
const PEAK_USERS_COOLDOWN_MS = 3 * 60 * 60 * 1000; // 3 hours cooldown

const routerAlertStates = new Map<string, RouterAlertState>();

function parseUptimeSeconds(uptime?: string | null): number | null {
    if (!uptime || typeof uptime !== 'string') return null;
    const raw = uptime.trim();
    if (!raw || raw === 'Offline' || raw === 'N/A' || raw === '—') return null;

    let total = 0;
    let matched = false;
    const w = raw.match(/(\d+)w/);
    if (w) { total += parseInt(w[1], 10) * 7 * 86400; matched = true; }
    const d = raw.match(/(\d+)d/);
    if (d) { total += parseInt(d[1], 10) * 86400; matched = true; }
    const h = raw.match(/(\d+)h/);
    if (h) { total += parseInt(h[1], 10) * 3600; matched = true; }
    const m = raw.match(/(\d+)m/);
    if (m) { total += parseInt(m[1], 10) * 60; matched = true; }
    const s = raw.match(/(\d+)s/);
    if (s) { total += parseInt(s[1], 10); matched = true; }

    const clock = raw.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (clock) {
        if (clock[3] !== undefined) {
            total += parseInt(clock[1], 10) * 3600 + parseInt(clock[2], 10) * 60 + parseInt(clock[3], 10);
        } else {
            total += parseInt(clock[1], 10) * 60 + parseInt(clock[2], 10);
        }
        matched = true;
    }

    return matched ? total : null;
}

function getAlertState(routerId: string): RouterAlertState {
    let st = routerAlertStates.get(routerId);
    if (!st) {
        st = {
            hasBeenSeenOnline: false,
            consecutiveOffline: 0,
            alertedOffline: false,
            offlineSince: null,
            consecutiveHighTemp: 0,
            lastHighTempAlertAt: 0,
            lastUptimeSeconds: null,
            lastUptimeDisplay: null,
            lastRebootAlertAt: 0,
            lastPeakUsersAlertAt: 0,
        };
        routerAlertStates.set(routerId, st);
    }
    return st;
}

function evaluateRouterAlerts(
    router: Router,
    online: boolean,
    cpuLoad: number | null,
    temperature: number | null,
    activeUsers: number,
    rawUptime?: string | null,
    uptimeDisplay?: string | null
): void {
    const state = getAlertState(router.id);

    if (online) {
        state.hasBeenSeenOnline = true;
        state.consecutiveOffline = 0;
        const wasAlertedOffline = state.alertedOffline;
        const currentUptimeSec = parseUptimeSeconds(rawUptime);

        if (state.alertedOffline) {
            const offlineMinutes = state.offlineSince
                ? Math.max(1, Math.round((Date.now() - state.offlineSince) / 60_000))
                : 4;
            const didReboot =
                currentUptimeSec !== null && state.lastUptimeSeconds !== null
                    ? currentUptimeSec < state.lastUptimeSeconds
                    : null;
            state.alertedOffline = false;
            state.offlineSince = null;
            notifyRouterOnline(router, offlineMinutes, didReboot).catch((err: any) =>
                console.error(`[StatusPoller] Failed router_online push for ${router.id}:`, err?.message || err)
            );
        }

        // Unexpected Reboot check (uptime dropped sharply without a long offline alert)
        if (currentUptimeSec !== null) {
            const now = Date.now();
            if (
                !wasAlertedOffline &&
                state.lastUptimeSeconds !== null &&
                state.lastUptimeSeconds >= REBOOT_PREV_MIN_SECONDS &&
                currentUptimeSec < REBOOT_NEW_MAX_SECONDS &&
                now - state.lastRebootAlertAt >= REBOOT_COOLDOWN_MS
            ) {
                state.lastRebootAlertAt = now;
                const prevDisp = state.lastUptimeDisplay || `${Math.floor(state.lastUptimeSeconds / 60)}m`;
                const currDisp = uptimeDisplay || `${Math.max(1, Math.floor(currentUptimeSec / 60))}m`;
                notifyRouterReboot(router, prevDisp, currDisp).catch((err: any) =>
                    console.error(`[StatusPoller] Failed router_reboot push for ${router.id}:`, err?.message || err)
                );
            }
            state.lastUptimeSeconds = currentUptimeSec;
            state.lastUptimeDisplay = uptimeDisplay || rawUptime || null;
        }

        // High Temperature check
        if (typeof temperature === 'number' && !isNaN(temperature) && temperature >= HIGH_TEMP_THRESHOLD) {
            state.consecutiveHighTemp += 1;
            const now = Date.now();
            if (
                state.consecutiveHighTemp >= HIGH_TEMP_CONSECUTIVE &&
                now - state.lastHighTempAlertAt >= HIGH_TEMP_COOLDOWN_MS
            ) {
                state.lastHighTempAlertAt = now;
                notifyRouterHighTemp(router, temperature, cpuLoad).catch((err: any) =>
                    console.error(`[StatusPoller] Failed router_high_temp push for ${router.id}:`, err?.message || err)
                );
            }
        } else {
            state.consecutiveHighTemp = 0;
        }

        // Peak Active Users check
        if (typeof activeUsers === 'number' && !isNaN(activeUsers) && activeUsers >= PEAK_USERS_THRESHOLD) {
            const now = Date.now();
            if (now - state.lastPeakUsersAlertAt >= PEAK_USERS_COOLDOWN_MS) {
                state.lastPeakUsersAlertAt = now;
                notifyPeakActiveUsers(router, activeUsers, PEAK_USERS_THRESHOLD).catch((err: any) =>
                    console.error(`[StatusPoller] Failed peak_users push for ${router.id}:`, err?.message || err)
                );
            }
        }
    } else {
        state.consecutiveHighTemp = 0;
        if (!state.hasBeenSeenOnline) {
            // Avoid spamming offline alerts on server restart for routers that have never come online yet
            return;
        }
        state.consecutiveOffline += 1;
        if (!state.offlineSince) {
            state.offlineSince = Date.now();
        }
        if (!state.alertedOffline && state.consecutiveOffline >= OFFLINE_ALERT_THRESHOLD) {
            state.alertedOffline = true;
            notifyRouterOffline(router).catch((err: any) =>
                console.error(`[StatusPoller] Failed router_offline push for ${router.id}:`, err?.message || err)
            );
        }
    }
}

export async function pollAllRouters(): Promise<void> {
    console.log(`[StatusPoller] Starting 2-minute background status sweep...`);
    try {
        const routers = getAllRouters();
        if (!routers || routers.length === 0) {
            console.log(`[StatusPoller] No routers configured. Skipping poll.`);
            return;
        }

        await Promise.all(routers.map(async (router) => {
            try {
                const details = await checkRouterStatus(router);
                const temperature = extractTemperature(details.health);
                const uptimeDisplay = formatUptime(details.uptime);

                const telemetry = {
                    routerId: router.id,
                    cpuLoad: details.cpuLoad,
                    totalMemory: details.totalMemory,
                    freeMemory: details.freeMemory,
                    activeUsers: details.activeUsers,
                    temperature: temperature,
                    online: details.online ?? (details.status === 'online'),
                    uptimeDisplay: uptimeDisplay
                };

                await saveRouterStatusHistory(telemetry);
                evaluateRouterAlerts(
                    router,
                    telemetry.online,
                    telemetry.cpuLoad,
                    telemetry.temperature,
                    telemetry.activeUsers,
                    details.uptime,
                    uptimeDisplay
                );
                console.log(`[StatusPoller] Logged status history for router: ${router.name} (${router.id}) - Online: ${telemetry.online}, Temp: ${temperature ?? 'N/A'}`);
            } catch (err: any) {
                console.error(`[StatusPoller] Error polling router ${router.id}:`, err.message || err);
                try {
                    const fallbackTelemetry = {
                        routerId: router.id,
                        cpuLoad: null,
                        totalMemory: null,
                        freeMemory: null,
                        activeUsers: 0,
                        temperature: null,
                        online: false,
                        uptimeDisplay: 'Offline'
                    };
                    await saveRouterStatusHistory(fallbackTelemetry);
                    evaluateRouterAlerts(router, false, null, null, 0, null, 'Offline');
                    console.log(`[StatusPoller] Logged fallback OFFLINE status history for router: ${router.name} (${router.id})`);
                } catch (dbErr: any) {
                    console.error(`[StatusPoller] Failed to log fallback telemetry for router ${router.id}:`, dbErr.message || dbErr);
                }
            }
        }));

        try {
            await pruneOldStatusHistory(7);
        } catch (pruneErr: any) {
            console.error(`[StatusPoller] Error pruning status history:`, pruneErr.message || pruneErr);
        }

        console.log(`[StatusPoller] Finished background status sweep.`);
    } catch (err) {
        console.error(`[StatusPoller] Critical error during background sweep:`, err);
    }
}

const POLL_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes

export function startStatusPoller(): void {
    console.log(`🟢 [StatusPoller] Status background poller starting (every ${POLL_INTERVAL_MS / 1000}s).`);
    setInterval(() => {
        pollAllRouters().catch((err: any) => console.error('[StatusPoller] Unhandled error in poll cycle:', err.message));
    }, POLL_INTERVAL_MS);
}
