import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';

const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'academic.db');
const db = new sqlite3.Database(dbPath);

function dbRun(sql: string, params: any[] = []): Promise<void> {
    return new Promise((resolve, reject) => {
        db.run(sql, params, (err) => (err ? reject(err) : resolve()));
    });
}

function dbGet<T = any>(sql: string, params: any[] = []): Promise<T | null> {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve((row as T) || null)));
    });
}

function dbAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve((rows as T[]) || [])));
    });
}

const initPromise = new Promise<void>((resolve, reject) => {
    db.serialize(() => {
        db.run('PRAGMA journal_mode = WAL;');
        db.run(`
            CREATE TABLE IF NOT EXISTS attendance_sessions (
                id TEXT PRIMARY KEY,
                router_id TEXT NOT NULL,
                hall_name TEXT,
                course_name TEXT NOT NULL,
                captured_at TEXT NOT NULL,
                student_count INTEGER DEFAULT 0
            )
        `);
        db.run(`
            CREATE TABLE IF NOT EXISTS attendance_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                student_code TEXT NOT NULL,
                device_name TEXT,
                mac_address TEXT,
                ip_address TEXT,
                uptime TEXT
            )
        `);
        db.run(`
            CREATE TABLE IF NOT EXISTS portal_announcements (
                router_id TEXT PRIMARY KEY,
                message TEXT DEFAULT '',
                updated_at TEXT
            )
        `, (err) => (err ? reject(err) : resolve()));
    });
});

export interface AttendanceRecord {
    studentCode: string;
    deviceName: string;
    macAddress: string;
    ipAddress: string;
    uptime: string;
}

export interface AttendanceSession {
    id: string;
    routerId: string;
    hallName: string;
    courseName: string;
    capturedAt: string;
    studentCount: number;
    records: AttendanceRecord[];
}

export async function saveAttendanceSession(session: AttendanceSession): Promise<AttendanceSession> {
    await initPromise;
    await dbRun(
        `INSERT INTO attendance_sessions (id, router_id, hall_name, course_name, captured_at, student_count)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [session.id, session.routerId, session.hallName, session.courseName, session.capturedAt, session.records.length]
    );
    for (const r of session.records) {
        await dbRun(
            `INSERT INTO attendance_records (session_id, student_code, device_name, mac_address, ip_address, uptime)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [session.id, r.studentCode, r.deviceName, r.macAddress, r.ipAddress, r.uptime]
        );
    }
    return session;
}

export async function listAttendanceSessions(routerId: string): Promise<AttendanceSession[]> {
    await initPromise;
    const sessions = await dbAll<any>(
        'SELECT * FROM attendance_sessions WHERE router_id = ? ORDER BY captured_at DESC',
        [routerId]
    );
    const result: AttendanceSession[] = [];
    for (const s of sessions) {
        const recs = await dbAll<any>(
            'SELECT * FROM attendance_records WHERE session_id = ? ORDER BY id ASC',
            [s.id]
        );
        result.push({
            id: s.id,
            routerId: s.router_id,
            hallName: s.hall_name || '',
            courseName: s.course_name,
            capturedAt: s.captured_at,
            studentCount: s.student_count ?? recs.length,
            records: recs.map(r => ({
                studentCode: r.student_code,
                deviceName: r.device_name || '',
                macAddress: r.mac_address || '',
                ipAddress: r.ip_address || '',
                uptime: r.uptime || '',
            })),
        });
    }
    return result;
}

export async function deleteAttendanceSession(sessionId: string): Promise<void> {
    await initPromise;
    await dbRun('DELETE FROM attendance_records WHERE session_id = ?', [sessionId]);
    await dbRun('DELETE FROM attendance_sessions WHERE id = ?', [sessionId]);
}

export async function getPortalAnnouncement(routerId: string): Promise<{ message: string; updatedAt: string | null }> {
    await initPromise;
    const row = await dbGet<any>('SELECT message, updated_at FROM portal_announcements WHERE router_id = ?', [routerId]);
    return {
        message: row?.message || '',
        updatedAt: row?.updated_at || null,
    };
}

export async function setPortalAnnouncement(routerId: string, message: string): Promise<{ message: string; updatedAt: string }> {
    await initPromise;
    const now = new Date().toISOString();
    await dbRun(
        `INSERT INTO portal_announcements (router_id, message, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(router_id) DO UPDATE SET message = excluded.message, updated_at = excluded.updated_at`,
        [routerId, message, now]
    );
    return { message, updatedAt: now };
}
