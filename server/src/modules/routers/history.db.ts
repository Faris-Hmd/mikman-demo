/**
 * SQLite Status History — Disabled per configuration.
 * All DB operations act as no-ops to maximize server performance.
 */

export async function saveRouterStatusHistory(data: any): Promise<number> {
    return Promise.resolve(0);
}

export async function getLatestAllRouterStatus(): Promise<any[]> {
    return Promise.resolve([]);
}

export async function getRouterStatusHistory(routerId: string, hours: number = 24, limit: number = 500): Promise<any[]> {
    return Promise.resolve([]);
}

export async function pruneOldStatusHistory(days: number = 7): Promise<number> {
    return Promise.resolve(0);
}

export const db = null;
