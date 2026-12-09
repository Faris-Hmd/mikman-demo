/**
 * SQLite Local Data & Auth Store (replaces Supabase for offline/local university demo).
 * Keeps the exact same exported API so all feature modules work unchanged.
 */
import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';
import { getPlanConfig } from '../modules/users/plans.service';
import { SupabaseRouterRow, User } from './types';
import { saveRevenueSqlite, saveRevenueBatchSqlite, getRevenueRecordsSqlite, getRevenueStatsRawSqlite } from '../modules/revenue/revenue.db';
import { hashPassword, verifyPassword, verifyLocalToken, signLocalToken } from './localAuth';

const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'demo.db');
const db = new sqlite3.Database(dbPath);

function dbRun(sql: string, params: any[] = []): Promise<void> {
    return new Promise((resolve, reject) => {
        db.run(sql, params, (err) => {
            if (err) return reject(err);
            resolve();
        });
    });
}

function dbGet<T = any>(sql: string, params: any[] = []): Promise<T | null> {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) return reject(err);
            resolve((row as T) || null);
        });
    });
}

function dbAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) return reject(err);
            resolve((rows as T[]) || []);
        });
    });
}

const initPromise: Promise<void> = new Promise((resolve, reject) => {
    db.serialize(() => {
        db.run('PRAGMA journal_mode = WAL;');
        db.run(`
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                email TEXT UNIQUE,
                username TEXT UNIQUE,
                uid TEXT,
                name TEXT,
                password_hash TEXT,
                approved INTEGER DEFAULT 1,
                has_password INTEGER DEFAULT 1,
                max_routers INTEGER DEFAULT 20,
                quota TEXT DEFAULT 'quota2',
                expires_at TEXT,
                created_at TEXT
            )
        `);
        db.run(`
            CREATE TABLE IF NOT EXISTS routers (
                id TEXT PRIMARY KEY,
                name TEXT,
                ip TEXT,
                vpn_ip TEXT,
                router_user TEXT,
                router_pass TEXT,
                model TEXT,
                wg_client_private_key TEXT,
                wg_server_public_key TEXT,
                wg_endpoint_host TEXT,
                wg_endpoint_port INTEGER,
                wg_client_ip TEXT,
                wg_server_listen_port INTEGER,
                wg_config_name TEXT,
                owner TEXT,
                owners TEXT,
                wifi_name TEXT,
                use_custom_hotspot_name INTEGER DEFAULT 0,
                hotspot_wifi_name TEXT,
                use_custom_print_label INTEGER DEFAULT 0,
                card_print_label TEXT,
                timezone TEXT,
                created_at TEXT,
                last_seen TEXT,
                is_connected INTEGER DEFAULT 0,
                free_trial_used INTEGER DEFAULT 0
            )
        `);
        db.run(`
            CREATE TABLE IF NOT EXISTS records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                router_id TEXT NOT NULL,
                action TEXT NOT NULL,
                operator TEXT,
                details TEXT,
                created_at TEXT
            )
        `);
        db.run(`
            CREATE TABLE IF NOT EXISTS subscription_history (
                id TEXT PRIMARY KEY,
                user_email TEXT NOT NULL,
                action TEXT NOT NULL,
                plan TEXT,
                max_routers INTEGER,
                days_added INTEGER,
                expires_at TEXT,
                created_at TEXT,
                operator TEXT,
                details TEXT
            )
        `, (err) => {
            if (err) return reject(err);

            // Seed default demo user: admin / admin
            const defaultUser = (process.env.DEMO_USERNAME || 'admin').toLowerCase().trim();
            const defaultPass = process.env.DEMO_PASSWORD || 'admin';
            db.get('SELECT id FROM users WHERE email = ? OR username = ?', [defaultUser, defaultUser], (getErr, row) => {
                if (getErr) return reject(getErr);
                if (!row) {
                    const pwHash = hashPassword(defaultPass);
                    const now = new Date().toISOString();
                    db.run(
                        `INSERT INTO users (id, email, username, uid, name, password_hash, approved, has_password, max_routers, quota, expires_at, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, 1, 1, 20, 'quota2', NULL, ?)`,
                        [defaultUser, defaultUser, defaultUser, 'demo-admin-uid', 'Al Neelain Admin', pwHash, now],
                        (insErr) => {
                            if (insErr) return reject(insErr);
                            console.log(`🟢 [SQLite] Demo database initialized (${dbPath}) — seeded user '${defaultUser}'.`);
                            resolve();
                        }
                    );
                } else {
                    console.log(`🟢 [SQLite] Demo database ready (${dbPath}).`);
                    resolve();
                }
            });
        });
    });
});

// Compatibility stub for any direct supabase.* calls in admin.routes.ts
export const supabase: any = {
    auth: {
        admin: {
            listUsers: async () => ({ data: { users: [] }, error: null }),
            getUserById: async () => ({ data: { user: null }, error: null }),
            deleteUser: async () => ({ data: {}, error: null }),
        },
    },
    from: (table: string) => ({
        delete: () => ({
            eq: async (col: string, val: any) => {
                await initPromise;
                if (table === 'routers' && col === 'id') {
                    await deleteRouter(String(val));
                }
                return { error: null };
            },
        }),
    }),
};

// ── Row Mapping Helpers ──────────────────────────────────────────────────────

function mapUserRow(row: any): User | null {
    if (!row) return null;
    return {
        id: row.id,
        email: row.email || row.username,
        name: row.name || 'Al Neelain Admin',
        uid: row.uid || row.id,
        approved: row.approved === 0 ? false : true,
        quota: row.quota || 'quota2',
        max_routers: row.max_routers ?? 20,
        expires_at: row.expires_at ?? null,
        has_password: row.has_password === 0 ? false : true,
        created_at: row.created_at,
    };
}

function mapRouterRow(row: any): SupabaseRouterRow {
    let parsedOwners: string[] = [];
    try {
        parsedOwners = row.owners ? JSON.parse(row.owners) : (row.owner ? [row.owner] : []);
    } catch {
        parsedOwners = row.owner ? [row.owner] : [];
    }
    return {
        id: row.id,
        name: row.name,
        ip: row.ip,
        vpn_ip: row.vpn_ip,
        router_user: row.router_user,
        router_pass: row.router_pass,
        model: row.model,
        wg_client_private_key: row.wg_client_private_key,
        wg_server_public_key: row.wg_server_public_key,
        wg_endpoint_host: row.wg_endpoint_host,
        wg_endpoint_port: row.wg_endpoint_port,
        wg_client_ip: row.wg_client_ip,
        wg_server_listen_port: row.wg_server_listen_port,
        owner: row.owner,
        owners: parsedOwners,
        wifi_name: row.wifi_name,
        use_custom_hotspot_name: Boolean(row.use_custom_hotspot_name),
        hotspot_wifi_name: row.hotspot_wifi_name,
        use_custom_print_label: Boolean(row.use_custom_print_label),
        card_print_label: row.card_print_label,
        timezone: row.timezone,
        created_at: row.created_at,
        last_seen: row.last_seen,
        is_connected: Boolean(row.is_connected),
        free_trial_used: Boolean(row.free_trial_used),
    };
}

// ── Local Authentication Helpers ─────────────────────────────────────────────

export async function authenticateLocalUser(identifier: string, password: string): Promise<{ token: string; user: User } | null> {
    await initPromise;
    const cleanId = (identifier || '').toLowerCase().trim();
    if (!cleanId || !password) return null;

    const row = await dbGet<any>(
        'SELECT * FROM users WHERE lower(email) = ? OR lower(username) = ?',
        [cleanId, cleanId]
    );
    if (!row || !row.password_hash) return null;
    if (!verifyPassword(password, row.password_hash)) return null;

    const user = mapUserRow(row)!;
    const token = signLocalToken({
        uid: user.uid || user.id || cleanId,
        email: user.email,
        name: user.name,
    });
    return { token, user };
}

export async function changeLocalPassword(email: string, newPassword: string): Promise<void> {
    await initPromise;
    const cleanEmail = email.toLowerCase().trim();
    const pwHash = hashPassword(newPassword);
    await dbRun('UPDATE users SET password_hash = ?, has_password = 1 WHERE lower(email) = ? OR lower(username) = ?', [pwHash, cleanEmail, cleanEmail]);
}

export async function getUserFromToken(token: string): Promise<any> {
    await initPromise;
    const payload = verifyLocalToken(token);
    if (!payload) throw new Error('Invalid or expired session token');
    return {
        id: payload.uid,
        email: payload.email,
        user_metadata: {
            full_name: payload.name || payload.email,
            name: payload.name || payload.email,
        },
    };
}

// ── User Approval Cache ──────────────────────────────────────────────────────

const userCache = new Map<string, { isApproved: boolean; isExpired: boolean; cachedAt: number }>();
const CACHE_TTL_MS = 2 * 60 * 1000;

export function clearUserCache(email?: string | null, uid?: string | null): void {
    if (email) userCache.delete(email.toLowerCase().trim());
    if (uid) userCache.delete(uid.toString().trim());
}

export async function checkUserApprovalWithCache(email?: string | null, uid?: string | null): Promise<{ isApproved: boolean; isExpired: boolean }> {
    await initPromise;
    const emailKey = email ? email.toLowerCase().trim() : null;
    const uidKey = uid ? uid.toString().trim() : null;
    if (!emailKey && !uidKey) return { isApproved: false, isExpired: false };

    const hit = (emailKey && userCache.get(emailKey)) || (uidKey && userCache.get(uidKey));
    if (hit && Date.now() - hit.cachedAt < CACHE_TTL_MS) {
        return { isApproved: hit.isApproved, isExpired: hit.isExpired };
    }

    const row = await dbGet<any>(
        'SELECT approved, expires_at FROM users WHERE lower(email) = ? OR uid = ? OR id = ?',
        [emailKey || '', uidKey || '', uidKey || '']
    );

    const isApproved = row ? row.approved !== 0 : true;
    const isExpired = Boolean(row?.expires_at && new Date(row.expires_at) <= new Date());
    const result = { isApproved, isExpired };
    const entry = { ...result, cachedAt: Date.now() };
    if (emailKey) userCache.set(emailKey, entry);
    if (uidKey) userCache.set(uidKey, entry);
    return result;
}

// ── Router CRUD Helpers ──────────────────────────────────────────────────────

export function routerToRow(id: string, data: Record<string, any>): Record<string, any> {
    const row: Record<string, any> = { id };
    if (data.name !== undefined) row.name = data.name;
    if (data.ip !== undefined) row.ip = data.ip;
    if (data.vpnIp !== undefined) row.vpn_ip = data.vpnIp;
    if (data.user !== undefined) row.router_user = data.user;
    const passwordVal = data.password !== undefined ? data.password : data.pass;
    if (passwordVal !== undefined) row.router_pass = passwordVal;
    if (data.model !== undefined) row.model = data.model;
    if (data.wgClientPrivateKey !== undefined) row.wg_client_private_key = data.wgClientPrivateKey;
    if (data.wgServerPublicKey !== undefined) row.wg_server_public_key = data.wgServerPublicKey;
    if (data.wgEndpointHost !== undefined) row.wg_endpoint_host = data.wgEndpointHost;
    if (data.wgEndpointPort !== undefined) row.wg_endpoint_port = data.wgEndpointPort ? parseInt(data.wgEndpointPort, 10) : null;
    if (data.wgClientIp !== undefined) row.wg_client_ip = data.wgClientIp;
    if (data.wgServerListenPort !== undefined) row.wg_server_listen_port = data.wgServerListenPort ? parseInt(data.wgServerListenPort, 10) : null;
    if (data.wgConfigName !== undefined) row.wg_config_name = data.wgConfigName;
    if (data.owner !== undefined) row.owner = data.owner;
    if (data.owners !== undefined) row.owners = JSON.stringify(Array.isArray(data.owners) ? data.owners : []);
    if (data.wifiName !== undefined) row.wifi_name = data.wifiName;
    if (data.timezone !== undefined) row.timezone = data.timezone;
    if (data.useCustomHotspotName !== undefined) row.use_custom_hotspot_name = data.useCustomHotspotName ? 1 : 0;
    if (data.hotspotWifiName !== undefined) row.hotspot_wifi_name = data.hotspotWifiName;
    if (data.useCustomPrintLabel !== undefined) row.use_custom_print_label = data.useCustomPrintLabel ? 1 : 0;
    if (data.cardPrintLabel !== undefined) row.card_print_label = data.cardPrintLabel;
    if (data.created_at !== undefined) row.created_at = data.created_at;
    if (data.last_seen !== undefined) row.last_seen = data.last_seen;
    if (data.is_connected !== undefined) row.is_connected = data.is_connected ? 1 : 0;
    if (data.free_trial_used !== undefined) row.free_trial_used = data.free_trial_used ? 1 : 0;
    return row;
}

export async function saveRouter(id: string, data: Record<string, any>): Promise<void> {
    await initPromise;
    const row = routerToRow(id, data);
    if (!row.created_at) row.created_at = new Date().toISOString();
    const cols = Object.keys(row);
    const placeholders = cols.map(() => '?').join(', ');
    const updates = cols.filter(c => c !== 'id').map(c => `${c} = excluded.${c}`).join(', ');
    const sql = `INSERT INTO routers (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updates}`;
    await dbRun(sql, cols.map(c => row[c]));
}

export async function updateRouter(id: string, data: Record<string, any>): Promise<void> {
    await initPromise;
    const updates = routerToRow(id, data);
    delete updates.id;
    const cols = Object.keys(updates);
    if (cols.length === 0) return;
    const setClause = cols.map(c => `${c} = ?`).join(', ');
    await dbRun(`UPDATE routers SET ${setClause} WHERE id = ?`, [...cols.map(c => updates[c]), id]);
}

export async function deleteRouter(id: string): Promise<void> {
    await initPromise;
    await dbRun('DELETE FROM routers WHERE id = ?', [id]);
    try {
        const cache = await import('./cache');
        cache.clearRouterCache(id);
    } catch {}
}

export async function getRouterRows(): Promise<SupabaseRouterRow[]> {
    await initPromise;
    const rows = await dbAll<any>('SELECT * FROM routers ORDER BY created_at ASC');
    return rows.map(mapRouterRow);
}

export async function fetchRouterRowById(id: string): Promise<SupabaseRouterRow | null> {
    await initPromise;
    const row = await dbGet<any>('SELECT * FROM routers WHERE id = ?', [id]);
    return row ? mapRouterRow(row) : null;
}

// ── Revenue Delegates (already SQLite) ───────────────────────────────────────

export async function saveRevenue(docId: string, data: Record<string, any>): Promise<void> {
    await saveRevenueSqlite(docId, data);
}

export async function saveRevenueBatch(records: { docId: string; data: Record<string, any> }[]): Promise<number> {
    if (!records || records.length === 0) return 0;
    return await saveRevenueBatchSqlite(records);
}

export async function getRevenueRecords(routerId: string, filters: { from?: string; profile?: string } = {}): Promise<any[]> {
    return await getRevenueRecordsSqlite(routerId, filters);
}

export async function getRevenueStatsRaw(routerId: string, startLimit?: Date | string, endLimit?: Date | string): Promise<any[]> {
    return await getRevenueStatsRawSqlite(routerId, startLimit, endLimit);
}

// ── Audit Records ────────────────────────────────────────────────────────────

export async function logRecord(routerId: string, action: string, operator?: string, details: Record<string, any> = {}): Promise<void> {
    Promise.resolve().then(async () => {
        try {
            await initPromise;
            await dbRun(
                'INSERT INTO records (router_id, action, operator, details, created_at) VALUES (?, ?, ?, ?, ?)',
                [routerId, action, operator || 'admin', JSON.stringify(details || {}), new Date().toISOString()]
            );
        } catch (err: any) {
            console.error(`Error logging record (${action}):`, err.message);
        }
    });
}

export async function getAuditRecordsByRouter(routerId: string): Promise<any[]> {
    await initPromise;
    const rows = await dbAll<any>('SELECT * FROM records WHERE router_id = ? ORDER BY created_at DESC', [routerId]);
    return rows.map(r => ({
        ...r,
        details: (() => { try { return JSON.parse(r.details || '{}'); } catch { return {}; } })(),
    }));
}

// ── Subscription History ─────────────────────────────────────────────────────

export interface SubscriptionLogEntry {
    id: string;
    user_email: string;
    action: string;
    plan?: string;
    max_routers?: number;
    days_added?: number;
    expires_at?: string;
    created_at: string;
    operator?: string;
    details?: Record<string, any>;
}

export async function logSubscriptionHistory(
    email: string,
    action: string,
    details: { plan?: string; max_routers?: number; days_added?: number; expires_at?: string; operator?: string; [key: string]: any } = {}
): Promise<SubscriptionLogEntry> {
    await initPromise;
    const targetEmail = email.toLowerCase().trim();
    const entry: SubscriptionLogEntry = {
        id: `sub_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        user_email: targetEmail,
        action,
        plan: details.plan,
        max_routers: details.max_routers,
        days_added: details.days_added,
        expires_at: details.expires_at,
        created_at: new Date().toISOString(),
        operator: details.operator || 'Demo System',
        details,
    };
    await dbRun(
        `INSERT INTO subscription_history (id, user_email, action, plan, max_routers, days_added, expires_at, created_at, operator, details)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [entry.id, targetEmail, action, details.plan || null, details.max_routers || null, details.days_added || null, details.expires_at || null, entry.created_at, entry.operator, JSON.stringify(details)]
    );
    return entry;
}

export async function getSubscriptionHistoryForUser(email: string): Promise<SubscriptionLogEntry[]> {
    await initPromise;
    const rows = await dbAll<any>('SELECT * FROM subscription_history WHERE lower(user_email) = ? ORDER BY created_at DESC', [email.toLowerCase().trim()]);
    return rows.map(r => ({
        ...r,
        details: (() => { try { return JSON.parse(r.details || '{}'); } catch { return {}; } })(),
    }));
}

export async function getAllSubscriptionHistory(): Promise<SubscriptionLogEntry[]> {
    await initPromise;
    const rows = await dbAll<any>('SELECT * FROM subscription_history ORDER BY created_at DESC');
    return rows.map(r => ({
        ...r,
        details: (() => { try { return JSON.parse(r.details || '{}'); } catch { return {}; } })(),
    }));
}

// ── User CRUD ────────────────────────────────────────────────────────────────

export async function getUserProfile(email: string, uid?: string): Promise<User | null> {
    await initPromise;
    const emailKey = email ? email.toLowerCase().trim() : '';
    const uidKey = uid ? uid.toString().trim() : '';
    const row = await dbGet<any>(
        'SELECT * FROM users WHERE lower(email) = ? OR lower(username) = ? OR uid = ?',
        [emailKey, emailKey, uidKey]
    );
    return mapUserRow(row);
}

export async function updateUserPasswordFlag(identifier: string, isEmail = true): Promise<void> {
    await initPromise;
    if (isEmail) {
        await dbRun('UPDATE users SET has_password = 1 WHERE lower(email) = ? OR lower(username) = ?', [identifier.toLowerCase().trim(), identifier.toLowerCase().trim()]);
    } else {
        await dbRun('UPDATE users SET has_password = 1 WHERE uid = ?', [identifier]);
    }
}

export async function getUserByEmail(email: string): Promise<User | null> {
    return getUserProfile(email);
}

export async function getUserByEmailOrUid(email?: string | null, uid?: string | null): Promise<User | null> {
    return getUserProfile(email || '', uid || undefined);
}

export async function insertUser(userData: { email: string; uid?: string; name?: string; approved?: boolean; has_password?: boolean; max_routers?: number; quota?: string; expires_at?: string; password?: string }): Promise<void> {
    await initPromise;
    const emailKey = userData.email ? userData.email.toLowerCase().trim() : '';
    const uidKey = userData.uid ? userData.uid.toString().trim() : null;
    const existing = await getUserByEmailOrUid(emailKey, uidKey);
    if (existing) return;

    const pwHash = userData.password ? hashPassword(userData.password) : null;
    await dbRun(
        `INSERT INTO users (id, email, username, uid, name, password_hash, approved, has_password, max_routers, quota, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            emailKey || uidKey,
            emailKey || null,
            emailKey || null,
            uidKey || emailKey,
            userData.name || 'User',
            pwHash,
            userData.approved === false ? 0 : 1,
            userData.has_password ? 1 : 0,
            userData.max_routers ?? 20,
            userData.quota ?? 'quota2',
            userData.expires_at ?? null,
            new Date().toISOString(),
        ]
    );
}

export async function updateUserUid(email: string, uid: string): Promise<void> {
    await initPromise;
    await dbRun('UPDATE users SET uid = ? WHERE lower(email) = ?', [uid, email.toLowerCase().trim()]);
}

export async function updateUserCredentials(identifier: string, credentials: { uid?: string; email?: string }): Promise<void> {
    await initPromise;
    if (credentials.uid) {
        await dbRun('UPDATE users SET uid = ? WHERE lower(email) = ? OR id = ?', [credentials.uid, identifier.toLowerCase(), identifier]);
    }
    if (credentials.email) {
        await dbRun('UPDATE users SET email = ? WHERE id = ? OR uid = ?', [credentials.email.toLowerCase().trim(), identifier, identifier]);
    }
}

export async function getUserMaxRouters(email: string): Promise<number | null> {
    await initPromise;
    const row = await dbGet<any>('SELECT max_routers FROM users WHERE lower(email) = ? OR lower(username) = ?', [email.toLowerCase().trim(), email.toLowerCase().trim()]);
    return row ? row.max_routers : 20;
}

export async function getAllUsers(): Promise<User[]> {
    await initPromise;
    const rows = await dbAll<any>('SELECT * FROM users ORDER BY created_at ASC');
    return rows.map(r => mapUserRow(r)!);
}

export async function updateUserAdmin(email: string, updates: Record<string, any>): Promise<User | null> {
    await initPromise;
    const emailKey = email.toLowerCase().trim();
    const existing = await getUserByEmailOrUid(emailKey);
    if (!existing) return null;

    if (updates.plan) {
        const planCfg = getPlanConfig(updates.plan);
        if (planCfg) {
            if (updates.quota === undefined) updates.quota = planCfg.id;
            if (updates.max_routers === undefined) updates.max_routers = planCfg.maxRouters;
        }
    }

    const fields: string[] = [];
    const params: any[] = [];
    if (typeof updates.approved === 'boolean') { fields.push('approved = ?'); params.push(updates.approved ? 1 : 0); }
    if (updates.quota !== undefined) { fields.push('quota = ?'); params.push(updates.quota); }
    if (updates.max_routers !== undefined) { fields.push('max_routers = ?'); params.push(parseInt(updates.max_routers, 10)); }
    if (updates.name !== undefined) { fields.push('name = ?'); params.push(updates.name); }
    if (updates.expires_at !== undefined) { fields.push('expires_at = ?'); params.push(updates.expires_at); }

    if (fields.length > 0) {
        params.push(emailKey);
        await dbRun(`UPDATE users SET ${fields.join(', ')} WHERE lower(email) = ?`, params);
    }
    clearUserCache(emailKey, existing.uid);
    return getUserProfile(emailKey);
}

export async function deleteUserAdmin(email: string): Promise<void> {
    await initPromise;
    const emailKey = email.toLowerCase().trim();
    await dbRun('DELETE FROM users WHERE lower(email) = ?', [emailKey]);
    await dbRun('DELETE FROM subscription_history WHERE lower(user_email) = ?', [emailKey]);
    clearUserCache(emailKey, null);
}
