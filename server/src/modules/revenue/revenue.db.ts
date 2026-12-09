/**
 * SQLite Local Revenue Database
 * Fast local persistent storage for router revenue records.
 */
import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';

const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'revenue.db');
const db = new sqlite3.Database(dbPath);

// Initialize DB schema with WAL mode for fast parallel reads & writes
db.serialize(() => {
    db.run('PRAGMA journal_mode = WAL;');
    db.run(`
        CREATE TABLE IF NOT EXISTS revenue (
            id TEXT PRIMARY KEY,
            router_id TEXT NOT NULL,
            router_name TEXT,
            voucher_name TEXT NOT NULL,
            profile TEXT,
            revenue REAL DEFAULT 0,
            login_at TEXT,
            expires_at TEXT,
            limit_bytes INTEGER DEFAULT 0,
            recorded_at TEXT
        )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_revenue_router ON revenue (router_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_revenue_login ON revenue (login_at)');
    db.run('CREATE INDEX IF NOT EXISTS idx_revenue_recorded ON revenue (recorded_at)');
});

export interface RevenueRow {
    id: string;
    router_id: string;
    router_name: string;
    voucher_name: string;
    profile: string;
    revenue: number;
    login_at: string | null;
    expires_at: string | null;
    limit_bytes: number;
    recorded_at: string;
}

export function saveRevenueSqlite(docId: string, data: Record<string, any>): Promise<void> {
    return new Promise((resolve, reject) => {
        const loginAt = data.loginAt || null;
        const recordedAt = data.recordedAt || loginAt || new Date().toISOString();
        const sql = `
            INSERT INTO revenue (id, router_id, router_name, voucher_name, profile, revenue, login_at, expires_at, limit_bytes, recorded_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                router_name = excluded.router_name,
                profile = excluded.profile,
                revenue = excluded.revenue,
                login_at = excluded.login_at,
                expires_at = excluded.expires_at,
                limit_bytes = excluded.limit_bytes,
                recorded_at = excluded.recorded_at
        `;
        db.run(
            sql,
            [
                docId,
                data.routerId,
                data.routerName || '',
                data.voucherName || '',
                data.profile || 'unknown',
                data.revenue || 0,
                loginAt,
                data.expiresAt || null,
                data.limitBytes || 0,
                recordedAt
            ],
            (err) => {
                if (err) return reject(err);
                resolve();
            }
        );
    });
}

export function saveRevenueBatchSqlite(records: { docId: string; data: Record<string, any> }[]): Promise<number> {
    if (!records || records.length === 0) return Promise.resolve(0);

    return new Promise((resolve, reject) => {
        db.serialize(() => {
            let hasError = false;
            db.run('BEGIN TRANSACTION;', (err) => {
                if (err) {
                    hasError = true;
                    return reject(err);
                }
            });

            const sql = `
                INSERT INTO revenue (id, router_id, router_name, voucher_name, profile, revenue, login_at, expires_at, limit_bytes, recorded_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    router_name = excluded.router_name,
                    profile = excluded.profile,
                    revenue = excluded.revenue,
                    login_at = excluded.login_at,
                    expires_at = excluded.expires_at,
                    limit_bytes = excluded.limit_bytes,
                    recorded_at = excluded.recorded_at
            `;

            const stmt = db.prepare(sql);
            let count = 0;

            for (const { docId, data } of records) {
                if (hasError) break;
                const loginAt = data.loginAt || null;
                const recordedAt = data.recordedAt || loginAt || new Date().toISOString();
                stmt.run([
                    docId,
                    data.routerId,
                    data.routerName || '',
                    data.voucherName || '',
                    data.profile || 'unknown',
                    data.revenue || 0,
                    loginAt,
                    data.expiresAt || null,
                    data.limitBytes || 0,
                    recordedAt
                ], (runErr) => {
                    if (runErr && !hasError) {
                        hasError = true;
                        db.run('ROLLBACK;');
                        return reject(runErr);
                    }
                });
                count++;
            }

            stmt.finalize();

            db.run('COMMIT;', (err) => {
                if (hasError) return;
                if (err) {
                    db.run('ROLLBACK;');
                    return reject(err);
                }
                resolve(count);
            });
        });
    });
}

export function getRevenueRecordsSqlite(routerId: string, filters: { from?: string; profile?: string } = {}): Promise<RevenueRow[]> {
    return new Promise((resolve, reject) => {
        let sql = 'SELECT * FROM revenue WHERE router_id = ?';
        const params: any[] = [routerId];

        if (filters.from) {
            sql += ' AND (login_at >= ? OR recorded_at >= ?)';
            params.push(filters.from, filters.from);
        }

        if (filters.profile) {
            sql += ' AND profile = ?';
            params.push(filters.profile);
        }

        sql += ' ORDER BY COALESCE(login_at, recorded_at) DESC';

        db.all(sql, params, (err, rows: RevenueRow[]) => {
            if (err) return reject(err);
            resolve(rows || []);
        });
    });
}

export function getRevenueStatsRawSqlite(routerId: string, startLimit?: Date | string | null, endLimit?: Date | string | null): Promise<RevenueRow[]> {
    return new Promise((resolve, reject) => {
        let sql = 'SELECT * FROM revenue WHERE router_id = ?';
        const params: any[] = [routerId];

        if (startLimit) {
            const iso = startLimit instanceof Date ? startLimit.toISOString() : startLimit;
            sql += ' AND (login_at >= ? OR recorded_at >= ?)';
            params.push(iso, iso);
        }

        if (endLimit) {
            const iso = endLimit instanceof Date ? endLimit.toISOString() : endLimit;
            sql += ' AND (login_at <= ? OR recorded_at <= ?)';
            params.push(iso, iso);
        }

        db.all(sql, params, (err, rows: RevenueRow[]) => {
            if (err) return reject(err);
            resolve(rows || []);
        });
    });
}
