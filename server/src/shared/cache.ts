/**
 * In-Memory Caching Utility for Mk-server
 */

interface CacheEntry<T = any> {
    value: T;
    expiry: number;
}

const cacheStore = new Map<string, CacheEntry>();
const MAX_CACHE_ENTRIES = 10000;

// Periodic cleanup of expired cache entries every 5 minutes
setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of cacheStore.entries()) {
        if (now > entry.expiry) {
            cacheStore.delete(key);
        }
    }
}, 5 * 60 * 1000).unref();

/**
 * Retrieve a value from the cache if not expired.
 */
export function get<T = any>(key: string): T | null {
    // Demo mode: bypass all data/status caching except the router registry list
    if (key !== 'routers:all') return null;
    const entry = cacheStore.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiry) {
        cacheStore.delete(key);
        return null;
    }
    return entry.value as T;
}

export function set<T = any>(key: string, value: T, ttlMs: number = 5000): void {
    // Demo mode: only keep the router registry list in memory; all live MikroTik reads go direct
    if (key !== 'routers:all') return;
    if (cacheStore.size >= MAX_CACHE_ENTRIES && !cacheStore.has(key)) {
        const oldestKey = cacheStore.keys().next().value;
        if (oldestKey) cacheStore.delete(oldestKey);
    }
    const expiry = ttlMs <= 0 ? Infinity : Date.now() + ttlMs;
    cacheStore.set(key, {
        value,
        expiry
    });
}

/**
 * Delete a specific key from cache.
 */
export function del(key: string): void {
    cacheStore.delete(key);
}

/**
 * Invalidate all cached business data related to a specific router.
 * Preserves status telemetry cache to prevent router offline flickers/freezes during CRUD actions.
 */
export function clearRouterCache(routerId: string): void {
    cacheStore.delete('routers:all');
    const dataPrefixes = [
        `clients:${routerId}`,
        `batches:${routerId}`,
        `users:${routerId}`,
        `profiles:${routerId}`,
        `batchDetail:${routerId}`,
        `vouchers:${routerId}`,
        `codes:${routerId}`
    ];
    for (const key of cacheStore.keys()) {
        if (dataPrefixes.some(p => key.startsWith(p))) {
            cacheStore.delete(key);
        }
    }
}

/**
 * Explicitly invalidate status telemetry cache for a router or all routers.
 * Should only be called when a router configuration is added, removed, or explicitly re-tested.
 */
export function clearRouterStatusCache(routerId?: string): void {
    if (routerId) {
        cacheStore.delete(`status:${routerId}`);
    }
    for (const key of cacheStore.keys()) {
        if (key.startsWith('status:') || key.startsWith('routers:') || key.startsWith('user_routers:')) {
            cacheStore.delete(key);
        }
    }
}

/**
 * Clear the entire cache store.
 */
export function clearAll(): void {
    cacheStore.clear();
}
