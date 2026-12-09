import crypto from 'crypto';

const AUTH_SECRET = process.env.DEMO_AUTH_SECRET || 'mikman-al-neelain-demo-secret-2026';

export function hashPassword(password: string): string {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
    if (!storedHash || !storedHash.includes(':')) return false;
    const [salt, keyHex] = storedHash.split(':');
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(password, salt, 64);
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

export interface LocalTokenPayload {
    uid: string;
    email: string;
    name?: string;
    iat: number;
    exp: number;
}

export function signLocalToken(payload: Omit<LocalTokenPayload, 'iat' | 'exp'>, ttlSeconds = 30 * 24 * 60 * 60): string {
    const now = Math.floor(Date.now() / 1000);
    const fullPayload: LocalTokenPayload = {
        ...payload,
        iat: now,
        exp: now + ttlSeconds,
    };
    const body = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
    const sig = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
    return `${body}.${sig}`;
}

export function verifyLocalToken(token: string): LocalTokenPayload | null {
    if (!token || !token.includes('.')) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
        return null;
    }
    try {
        const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as LocalTokenPayload;
        if (parsed.exp && parsed.exp < Math.floor(Date.now() / 1000)) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}
