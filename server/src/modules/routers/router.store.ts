/**
 * Router configuration cache — wraps Supabase with in-memory caching.
 */
import { getRouterRows, fetchRouterRowById, deleteRouter } from '../../shared/supabase';
import { ensureRemoteTunnels, getTunnelName, teardownTunnel, pruneStaleTunnels } from '../wireguard/wireguard.service';
import * as cache from '../../shared/cache';
import { Router, SupabaseRouterRow } from '../../shared/types';

const ROUTERS_CACHE_KEY = 'routers:all';
const ROUTERS_REFRESH_INTERVAL_MS = 2 * 60 * 1000; // 2 min background refresh

// ── Row → internal router object mapping ──────────────────────────────────────

export function supabaseRowToRouter(row: SupabaseRouterRow): Router {
    const router: Router = {
        id:                  row.id,
        name:                row.name || row.ip || row.id,
        host:                row.vpn_ip || row.ip || '',
        port:                8728,
        user:                row.router_user || 'admin',
        password:            row.router_pass || '',
        vpnIp:               row.vpn_ip,
        model:               row.model,
        wgClientPrivateKey:  row.wg_client_private_key,
        wgServerPublicKey:   row.wg_server_public_key,
        wgEndpointHost:      row.wg_endpoint_host,
        wgEndpointPort:      row.wg_endpoint_port,
        wgClientIp:          row.wg_client_ip,
        wgServerListenPort:  row.wg_server_listen_port,
        owner:               row.owner || '',
        owners:              Array.isArray(row.owners) ? row.owners : (row.owner ? [row.owner] : []),
        wifiName:            row.wifi_name,
        useCustomHotspotName: row.useCustomHotspotName ?? row.use_custom_hotspot_name ?? false,
        hotspotWifiName:      row.hotspotWifiName || row.hotspot_wifi_name || '',
        useCustomPrintLabel:  row.useCustomPrintLabel ?? row.use_custom_print_label ?? false,
        cardPrintLabel:       row.cardPrintLabel || row.card_print_label || '',
        timezone:            row.timezone,
        created_at:          row.created_at || row.created_time || null,
        _rawIp:              row.ip,
    };
    return router;
}

// ── Cached access ─────────────────────────────────────────────────────────────

let memoryRouterStore: Router[] = [];

/** Get all routers from cache or in-memory fallback. */
export function getAllRouters(): Router[] {
    const cached = cache.get<Router[]>(ROUTERS_CACHE_KEY);
    if (cached && Array.isArray(cached)) {
        memoryRouterStore = cached;
        return cached;
    }
    return memoryRouterStore;
}

/** Find a single router by ID. */
export function findRouter(id: string): Router | undefined {
    return getAllRouters().find(r => r.id === id);
}

// ── Initial load from Supabase ─────────────────────────────────────────────────

/** Load all routers from Supabase into cache and establish WG tunnels. */
export async function loadRoutersFromSupabase(): Promise<void> {
    try {
        const rows = await getRouterRows();
        const mapped = rows.map(supabaseRowToRouter);
        memoryRouterStore = mapped;
        cache.set(ROUTERS_CACHE_KEY, mapped, 0);

        for (const r of mapped) {
            console.log(`[Supabase] Loaded router: "${r.name}" (${r.host})`);
        }
        console.log(`[Supabase] ${mapped.length} router(s) loaded from Supabase.`);

        Promise.resolve().then(() => {
            try {
                pruneStaleTunnels(mapped);
                ensureRemoteTunnels(mapped);
            } catch (err: any) {
                console.error('[WG] Background tunnel sync error:', err.message);
            }
        });
    } catch (e: any) {
        console.error('[Supabase] Failed to load routers:', e.message);
    }
}

// ── Periodic background refresh ────────────────────────────────────────────────

/** Reload routers from Supabase and update cache silently. */
export async function refreshRoutersFromSupabase(): Promise<void> {
    try {
        const rows = await getRouterRows();
        const mapped = rows.map(supabaseRowToRouter);
        cache.set(ROUTERS_CACHE_KEY, mapped, 0);
        Promise.resolve().then(() => {
            try {
                pruneStaleTunnels(mapped);
                ensureRemoteTunnels(mapped);
            } catch (err: any) {
                console.error('[WG] Background tunnel refresh error:', err.message);
            }
        });
    } catch (e: any) {
        console.error('[Supabase] Background router refresh failed:', e.message);
    }
}

/** Start periodic background refresh of routers cache. */
export function startRouterRefreshPoller(): void {
    setInterval(refreshRoutersFromSupabase, ROUTERS_REFRESH_INTERVAL_MS);
    console.log(`\u{1F7E2} [RouterDB] Background router cache refresh every ${ROUTERS_REFRESH_INTERVAL_MS / 1000}s.`);
}

// ── Real-time Supabase Realtime subscription ───────────────────────────────────

/** Listen for real-time changes (no-op in local SQLite demo mode). */
export function watchSupabaseRouters(): any {
    return null;
}

/** Upsert a router object directly into the in-memory cache (no Supabase write). */
export function upsertRouter(routerData: Partial<Router> & { id: string }): void {
    const routers = [...getAllRouters()];
    const idx = routers.findIndex(r => r.id === routerData.id);
    if (idx >= 0) {
        routers[idx] = { ...routers[idx], ...routerData };
    } else {
        routers.push(routerData as Router);
    }
    memoryRouterStore = routers;
    cache.clearRouterCache(routerData.id);
    cache.set(ROUTERS_CACHE_KEY, routers, 0);
}

/** Fetch a router directly from Supabase by ID and update cache. */
export async function fetchRouterFromSupabase(id: string): Promise<Router | null> {
    try {
        const row = await fetchRouterRowById(id);
        if (row) {
            const mapped = supabaseRowToRouter(row);
            const routers = getAllRouters();
            const idx = routers.findIndex(r => r.id === mapped.id);
            if (idx >= 0) routers[idx] = mapped;
            else routers.push(mapped);
            cache.set(ROUTERS_CACHE_KEY, routers, 0);
            console.log(`[Supabase-Race] Loaded router "${mapped.name}" from Supabase.`);
            return mapped;
        }
    } catch (err: any) {
        console.error(`[Supabase-Race] Failed to load router:`, err.message);
    }
    return null;
}

/**
 * Delete a router profile directly from Supabase DB and immediately purge all in-memory caches & WireGuard tunnels.
 */
export async function deleteRouterCompletely(id: string): Promise<void> {
    const existing = findRouter(id);

    // 1. Delete from SQLite DB directly
    await deleteRouter(id);

    // 2. Remove router from in-memory store & cache list
    const updatedList = getAllRouters().filter(r => r.id !== id);
    memoryRouterStore = updatedList;

    // 3. Invalidate all router & user cache entries, then restore updated router list
    cache.clearRouterCache(id);
    cache.set(ROUTERS_CACHE_KEY, updatedList, 0);

    // 4. Teardown WireGuard tunnel asynchronously in background (non-blocking)
    if (existing) {
        Promise.resolve().then(() => {
            try {
                teardownTunnel(existing);
                console.log(`🌐 [RouterDB] WireGuard tunnel torn down for deleted router: ${id}`);
            } catch (err: any) {
                console.warn(`⚠️ [RouterDB] WireGuard tunnel teardown error for ${id}:`, err.message);
            }
        });
    }

    console.log(`🗑️ [RouterDB] Router "${id}" deleted directly from DB & all caches purged.`);
}
