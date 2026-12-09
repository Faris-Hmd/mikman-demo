/**
 * Router health checking and status caching.
 */
import * as cache from '../../shared/cache';
import { updateRouter } from '../../shared/supabase';
import { formatUptime, extractTemperature } from '../../shared/utils';
import { Router } from '../../shared/types';

const lastKnownStatusStore = new Map<string, { payload: any; timestamp: number }>();
const activeStatusFetches = new Map<string, Promise<any>>();

// Periodic cleanup of stale status entries older than 2 hours
setInterval(() => {
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    for (const [key, entry] of lastKnownStatusStore.entries()) {
        if (entry.timestamp < twoHoursAgo) {
            lastKnownStatusStore.delete(key);
        }
    }
}, 30 * 60 * 1000).unref();

function isValidIp(host: string): boolean {
    return /^[0-9a-fA-F.:]+$/.test(host) && host.length <= 45;
}

export async function checkRouterStatus(routerConfig: Router): Promise<any> {
    const host = routerConfig.host;
    if (!isValidIp(host)) {
        return {
            status: 'offline',
            online: false,
            identity: 'N/A',
            uptime: 'N/A',
            cpuLoad: null,
            totalMemory: null,
            freeMemory: null,
            activeUsers: 0,
            health: null,
            resource: null,
            timezone: 'Africa/Khartoum',
            routerTime: null,
            wifiName: routerConfig.wifiName || 'MikroTik Wi-Fi',
            wanInterface: null,
            wanRxSpeed: 0,
            wanTxSpeed: 0,
            interfaces: []
        };
    }
    const auth = 'Basic ' + Buffer.from(`${routerConfig.user}:${routerConfig.password || ''}`).toString('base64');
    const baseUrl = `http://${host}/rest`;

    const fetchOpts = {
        headers: { 'Authorization': auth, 'Content-Type': 'application/json' }
    };

    let lastHttpStatus: number | null = null;

    const fetchJson = async (path: string, timeoutMs: number = 3000): Promise<any> => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(`${baseUrl}${path}`, { ...fetchOpts, signal: controller.signal });
            clearTimeout(timeoutId);
            if (!res.ok) {
                lastHttpStatus = res.status;
                return null;
            }
            return await res.json();
        } catch (err) {
            clearTimeout(timeoutId);
            return null;
        }
    };

    try {
        // Essential status telemetry
        const [
            identityRes,
            resourceRes,
            activeRes,
            clockRes
        ] = await Promise.all([
            fetchJson('/system/identity', 3000),
            fetchJson('/system/resource', 3000),
            fetchJson('/ip/hotspot/active', 3000),
            fetchJson('/system/clock', 3000)
        ]);

        if (identityRes === null && resourceRes === null) {
            if (lastHttpStatus === 401) {
                throw new Error(`Router rejected credentials (HTTP ${lastHttpStatus}). Password may not match.`);
            }
            throw new Error('Router REST API is unreachable (connection failed or www service disabled)');
        }

        // Secondary health and wifi telemetry (non-blocking if slow)
        const [healthRes, wirelessRes, wifiRes] = await Promise.all([
            fetchJson('/system/health', 2000),
            fetchJson('/interface/wireless', 2000),
            fetchJson('/interface/wifi', 2000)
        ]);

        let activeUsersCount = 0;
        if (Array.isArray(activeRes)) {
            activeUsersCount = activeRes.length;
        } else if (activeRes) {
            activeUsersCount = 1;
        }

        const identity = Array.isArray(identityRes) && identityRes[0] ? identityRes[0].name : (identityRes?.name || 'Unknown');
        const resource = Array.isArray(resourceRes) && resourceRes[0] ? resourceRes[0] : (resourceRes || {});

        let timezone = routerConfig.timezone || 'Africa/Khartoum';
        let wifiName = routerConfig.wifiName || 'MikroTik Wi-Fi';
        let routerTime: string | null = null;

        const clock = Array.isArray(clockRes) ? clockRes[0] : clockRes;
        if (clock) {
            timezone = clock['time-zone-name'] || clock['time-zone-autodetect'] || timezone;
            const rTime = clock.time;
            const rDate = clock.date;
            if (rTime && rDate) {
                const dParts = rDate.split('/');
                if (dParts.length === 3) {
                    const monthAbbrev = dParts[0];
                    const dayStr = dParts[1];
                    const month = monthAbbrev.charAt(0).toUpperCase() + monthAbbrev.slice(1).toLowerCase();
                    const day = parseInt(dayStr, 10);
                    
                    const tParts = rTime.split(':');
                    if (tParts.length >= 2) {
                        let hh = parseInt(tParts[0], 10);
                        const mm = tParts[1];
                        const ampm = hh >= 12 ? 'PM' : 'AM';
                        hh = hh % 12;
                        hh = hh ? hh : 12;
                        routerTime = `${month} ${day}, ${hh}:${mm} ${ampm}`;
                    } else {
                        routerTime = `${month} ${day}, ${rTime}`;
                    }
                } else {
                    routerTime = `${rDate} ${rTime}`;
                }
            } else {
                routerTime = rTime || null;
            }
        }

        const wifiArr = Array.isArray(wifiRes) ? wifiRes : (wifiRes ? [wifiRes] : []);
        const wirelessArr = Array.isArray(wirelessRes) ? wirelessRes : (wirelessRes ? [wirelessRes] : []);

        let liveWifi: string | null = null;
        if (wifiArr.length > 0) {
            const item = wifiArr.find(w => w['configuration.ssid'] || w.ssid || w.configuration?.ssid);
            if (item) liveWifi = item['configuration.ssid'] || item.ssid || item.configuration?.ssid;
        }
        if (!liveWifi && wirelessArr.length > 0) {
            const item = wirelessArr.find(w => w.ssid);
            if (item) liveWifi = item.ssid;
        }
        if (liveWifi) {
            wifiName = liveWifi;
        }

        return {
            status: 'online',
            online: true,
            identity,
            uptime: resource.uptime || 'Unknown',
            cpuLoad: resource['cpu-load'] !== undefined ? parseInt(resource['cpu-load'], 10) : null,
            totalMemory: resource['total-memory'] !== undefined ? parseInt(resource['total-memory'], 10) : null,
            freeMemory: resource['free-memory'] !== undefined ? parseInt(resource['free-memory'], 10) : null,
            activeUsers: activeUsersCount,
            health: healthRes,
            timezone,
            routerTime,
            wifiName,
            wanInterface: null,
            wanRxSpeed: 0,
            wanTxSpeed: 0,
            interfaces: []
        };
    } catch (error: any) {
        console.error(`[Router Connection Warning] ID: ${routerConfig.id} (${routerConfig.host}):`, error.message || error);
        
        // If router was online within the last 5 minutes, serve last known status during temporary router load
        if (lastKnownStatusStore.has(routerConfig.id)) {
            const lastKnown = lastKnownStatusStore.get(routerConfig.id)!;
            if (Date.now() - lastKnown.timestamp < 300000) {
                console.log(`[Router Status] Serving last known online status for router ${routerConfig.id} during active action load.`);
                return lastKnown.payload;
            }
        }

        return {
            status: 'offline',
            online: false,
            identity: 'N/A',
            uptime: 'N/A',
            cpuLoad: null,
            totalMemory: null,
            freeMemory: null,
            activeUsers: 0,
            health: null,
            resource: null,
            timezone: 'Africa/Khartoum',
            routerTime: null,
            wifiName: routerConfig.wifiName || 'MikroTik Wi-Fi',
            wanInterface: null,
            wanRxSpeed: 0,
            wanTxSpeed: 0,
            interfaces: []
        };
    }
}

export async function getOrFetchRouterStatus(router: Router): Promise<any> {
    const cacheKey = `status:${router.id}`;
    const cached = cache.get(cacheKey);
    if (cached) {
        return cached;
    }

    if (activeStatusFetches.has(router.id)) {
        return activeStatusFetches.get(router.id);
    }

    const fetchPromise = (async () => {
        try {
            const details = await checkRouterStatus(router);
            let ramPercent = 0;
            let ramUsedMB = 0;
            let ramTotalMB = 0;
            if (details.totalMemory && details.freeMemory) {
                const total = Number(details.totalMemory);
                const free = Number(details.freeMemory);
                const used = total - free;
                ramPercent = Math.min(100, Math.round((used / total) * 100));
                ramUsedMB = Math.round(used / (1024 * 1024));
                ramTotalMB = Math.round(total / (1024 * 1024));
            }

            const temp = extractTemperature(details.health);

            const payload = {
                id: router.id,
                name: router.name,
                ip: router.host,
                wifiName: details.wifiName || router.wifiName || 'MikroTik Wi-Fi',
                status: details.status,
                online: details.online,
                identity: details.identity,
                uptime: details.uptime,
                uptime_display: formatUptime(details.uptime),
                cpuLoad: details.cpuLoad,
                cpuLoad_display: details.cpuLoad !== null ? `${details.cpuLoad}%` : '—',
                totalMemory: details.totalMemory,
                freeMemory: details.freeMemory,
                ramPercent,
                ramUsedMB,
                ramTotalMB,
                activeUsers: details.activeUsers,
                health: details.health,
                temperature: temp,
                temperature_display: temp !== null ? `${temp}°C` : '—',
                timezone: details.timezone || 'Africa/Khartoum',
                routerTime: details.routerTime || null,
                wanInterface: details.wanInterface || null,
                wanRxSpeed: details.wanRxSpeed || 0,
                wanTxSpeed: details.wanTxSpeed || 0,
                interfaces: details.interfaces || []
            };

            if (details.online) {
                let dbNeedsUpdate = false;
                const dbPatch: Record<string, any> = {};
                if (details.timezone && details.timezone !== router.timezone) {
                    router.timezone = details.timezone;
                    dbPatch.timezone = details.timezone;
                    dbNeedsUpdate = true;
                }
                if (details.wifiName && details.wifiName !== router.wifiName) {
                    router.wifiName = details.wifiName;
                    dbPatch.wifiName = details.wifiName;
                    dbNeedsUpdate = true;
                }
                if (dbNeedsUpdate) {
                    updateRouter(router.id, dbPatch).catch(err => {
                        console.error(`[DB Sync Error] Router ${router.id} failed to sync config:`, err.message);
                    });
                }
            }

            // Demo mode: always return live router status immediately (no stale cache)
            return payload;
        } finally {
            activeStatusFetches.delete(router.id);
        }
    })();

    activeStatusFetches.set(router.id, fetchPromise);
    return fetchPromise;
}
