/**
 * SQLite Push Notifications Database
 * Stores Expo push tokens, per-user notification preferences, and deduplication logs.
 */
import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';

const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'notifications.db');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
    db.run('PRAGMA journal_mode = WAL;');

    db.run(`
        CREATE TABLE IF NOT EXISTS push_tokens (
            token TEXT PRIMARY KEY,
            user_email TEXT NOT NULL,
            platform TEXT DEFAULT 'android',
            device_name TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_push_tokens_email ON push_tokens (user_email)');

    db.run(`
        CREATE TABLE IF NOT EXISTS notification_prefs (
            user_email TEXT PRIMARY KEY,
            router_offline INTEGER DEFAULT 1,
            router_online INTEGER DEFAULT 1,
            router_reboot INTEGER DEFAULT 1,
            high_temp INTEGER DEFAULT 1,
            peak_users INTEGER DEFAULT 1,
            low_stock INTEGER DEFAULT 1,
            daily_sales INTEGER DEFAULT 1,
            daily_sales_hour INTEGER DEFAULT 21,
            timezone TEXT DEFAULT 'Africa/Khartoum',
            updated_at TEXT NOT NULL
        )
    `);
    // Safe migrations for existing databases
    db.run('ALTER TABLE notification_prefs ADD COLUMN high_temp INTEGER DEFAULT 1', () => {});
    db.run('ALTER TABLE notification_prefs ADD COLUMN low_stock INTEGER DEFAULT 1', () => {});
    db.run('ALTER TABLE notification_prefs ADD COLUMN router_reboot INTEGER DEFAULT 1', () => {});
    db.run('ALTER TABLE notification_prefs ADD COLUMN peak_users INTEGER DEFAULT 1', () => {});

    db.run(`
        CREATE TABLE IF NOT EXISTS notification_log (
            log_key TEXT PRIMARY KEY,
            sent_at TEXT NOT NULL
        )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_notification_log_sent ON notification_log (sent_at)');
});

export interface PushTokenRow {
    token: string;
    user_email: string;
    platform: string;
    device_name: string | null;
    created_at: string;
    updated_at: string;
}

export interface NotificationPrefs {
    routerOffline: boolean;
    routerOnline: boolean;
    routerReboot: boolean;
    highTemp: boolean;
    peakUsers: boolean;
    lowStock: boolean;
    dailySales: boolean;
    dailySalesHour: number;
    timezone: string;
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
    routerOffline: true,
    routerOnline: true,
    routerReboot: true,
    highTemp: true,
    peakUsers: true,
    lowStock: true,
    dailySales: true,
    dailySalesHour: 21,
    timezone: 'Africa/Khartoum',
};

function normalizeEmail(email: string): string {
    return (email || '').toLowerCase().trim();
}

export function upsertPushToken(
    userEmail: string,
    token: string,
    platform = 'android',
    deviceName?: string | null
): Promise<void> {
    const email = normalizeEmail(userEmail);
    const now = new Date().toISOString();
    return new Promise((resolve, reject) => {
        db.run(
            `
            INSERT INTO push_tokens (token, user_email, platform, device_name, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(token) DO UPDATE SET
                user_email = excluded.user_email,
                platform = excluded.platform,
                device_name = excluded.device_name,
                updated_at = excluded.updated_at
            `,
            [token.trim(), email, platform || 'android', deviceName || null, now, now],
            (err) => {
                if (err) return reject(err);
                resolve();
            }
        );
    });
}

export function deletePushToken(token: string, userEmail?: string): Promise<void> {
    return new Promise((resolve, reject) => {
        if (userEmail) {
            db.run(
                'DELETE FROM push_tokens WHERE token = ? AND user_email = ?',
                [token.trim(), normalizeEmail(userEmail)],
                (err) => (err ? reject(err) : resolve())
            );
        } else {
            db.run(
                'DELETE FROM push_tokens WHERE token = ?',
                [token.trim()],
                (err) => (err ? reject(err) : resolve())
            );
        }
    });
}

export function getTokensByEmail(userEmail: string): Promise<PushTokenRow[]> {
    const email = normalizeEmail(userEmail);
    return new Promise((resolve, reject) => {
        db.all(
            'SELECT * FROM push_tokens WHERE user_email = ? ORDER BY updated_at DESC',
            [email],
            (err, rows: PushTokenRow[]) => {
                if (err) return reject(err);
                resolve(rows || []);
            }
        );
    });
}

export function getTokensByEmails(emails: string[]): Promise<PushTokenRow[]> {
    const normalized = Array.from(new Set(emails.map(normalizeEmail).filter(Boolean)));
    if (normalized.length === 0) return Promise.resolve([]);
    const placeholders = normalized.map(() => '?').join(', ');
    return new Promise((resolve, reject) => {
        db.all(
            `SELECT * FROM push_tokens WHERE user_email IN (${placeholders})`,
            normalized,
            (err, rows: PushTokenRow[]) => {
                if (err) return reject(err);
                resolve(rows || []);
            }
        );
    });
}

export function getAllRegisteredEmails(): Promise<string[]> {
    return new Promise((resolve, reject) => {
        db.all(
            'SELECT DISTINCT user_email FROM push_tokens',
            [],
            (err, rows: Array<{ user_email: string }>) => {
                if (err) return reject(err);
                resolve((rows || []).map((r) => r.user_email).filter(Boolean));
            }
        );
    });
}

export function getNotificationPrefs(userEmail: string): Promise<NotificationPrefs> {
    const email = normalizeEmail(userEmail);
    return new Promise((resolve, reject) => {
        db.get(
            'SELECT * FROM notification_prefs WHERE user_email = ?',
            [email],
            (err, row: any) => {
                if (err) return reject(err);
                if (!row) return resolve({ ...DEFAULT_NOTIFICATION_PREFS });
                resolve({
                    routerOffline: row.router_offline !== 0,
                    routerOnline: row.router_online !== 0,
                    routerReboot: row.router_reboot !== 0,
                    highTemp: row.high_temp !== 0,
                    peakUsers: row.peak_users !== 0,
                    lowStock: row.low_stock !== 0,
                    dailySales: row.daily_sales !== 0,
                    dailySalesHour:
                        typeof row.daily_sales_hour === 'number' && row.daily_sales_hour >= 0 && row.daily_sales_hour <= 23
                            ? row.daily_sales_hour
                            : DEFAULT_NOTIFICATION_PREFS.dailySalesHour,
                    timezone: row.timezone || DEFAULT_NOTIFICATION_PREFS.timezone,
                });
            }
        );
    });
}

export async function updateNotificationPrefs(
    userEmail: string,
    patch: Partial<NotificationPrefs>
): Promise<NotificationPrefs> {
    const email = normalizeEmail(userEmail);
    const current = await getNotificationPrefs(email);
    const next: NotificationPrefs = {
        routerOffline: typeof patch.routerOffline === 'boolean' ? patch.routerOffline : current.routerOffline,
        routerOnline: typeof patch.routerOnline === 'boolean' ? patch.routerOnline : current.routerOnline,
        routerReboot: typeof patch.routerReboot === 'boolean' ? patch.routerReboot : current.routerReboot,
        highTemp: typeof patch.highTemp === 'boolean' ? patch.highTemp : current.highTemp,
        peakUsers: typeof patch.peakUsers === 'boolean' ? patch.peakUsers : current.peakUsers,
        lowStock: typeof patch.lowStock === 'boolean' ? patch.lowStock : current.lowStock,
        dailySales: typeof patch.dailySales === 'boolean' ? patch.dailySales : current.dailySales,
        dailySalesHour:
            typeof patch.dailySalesHour === 'number' &&
            Number.isInteger(patch.dailySalesHour) &&
            patch.dailySalesHour >= 0 &&
            patch.dailySalesHour <= 23
                ? patch.dailySalesHour
                : current.dailySalesHour,
        timezone:
            typeof patch.timezone === 'string' && patch.timezone.trim().length > 0
                ? patch.timezone.trim()
                : current.timezone,
    };

    const now = new Date().toISOString();
    await new Promise<void>((resolve, reject) => {
        db.run(
            `
            INSERT INTO notification_prefs (
                user_email, router_offline, router_online, router_reboot, high_temp, peak_users, low_stock, daily_sales, daily_sales_hour, timezone, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_email) DO UPDATE SET
                router_offline = excluded.router_offline,
                router_online = excluded.router_online,
                router_reboot = excluded.router_reboot,
                high_temp = excluded.high_temp,
                peak_users = excluded.peak_users,
                low_stock = excluded.low_stock,
                daily_sales = excluded.daily_sales,
                daily_sales_hour = excluded.daily_sales_hour,
                timezone = excluded.timezone,
                updated_at = excluded.updated_at
            `,
            [
                email,
                next.routerOffline ? 1 : 0,
                next.routerOnline ? 1 : 0,
                next.routerReboot ? 1 : 0,
                next.highTemp ? 1 : 0,
                next.peakUsers ? 1 : 0,
                next.lowStock ? 1 : 0,
                next.dailySales ? 1 : 0,
                next.dailySalesHour,
                next.timezone,
                now,
            ],
            (err) => (err ? reject(err) : resolve())
        );
    });

    return next;
}

export function hasNotificationLogKey(logKey: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
        db.get(
            'SELECT 1 as found FROM notification_log WHERE log_key = ?',
            [logKey],
            (err, row) => {
                if (err) return reject(err);
                resolve(Boolean(row));
            }
        );
    });
}

export function markNotificationLogKey(logKey: string): Promise<void> {
    const now = new Date().toISOString();
    return new Promise((resolve, reject) => {
        db.run(
            'INSERT OR REPLACE INTO notification_log (log_key, sent_at) VALUES (?, ?)',
            [logKey, now],
            (err) => (err ? reject(err) : resolve())
        );
    });
}

export function pruneOldNotificationLogs(days = 14): Promise<void> {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    return new Promise((resolve, reject) => {
        db.run('DELETE FROM notification_log WHERE sent_at < ?', [cutoff], (err) =>
            err ? reject(err) : resolve()
        );
    });
}
