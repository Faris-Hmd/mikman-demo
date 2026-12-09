import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';

import { authMiddleware } from './modules/auth/auth.middleware';
import authRoutes from './modules/auth/auth.routes';
import path from 'path';
import fs from 'fs';
import routerRoutes from './modules/routers/routers.routes';
import hotspotRoutes from './modules/hotspot/hotspot.routes';
import mikrotikRoutes from './modules/hotspot/mikrotik.routes';
import wireguardRoutes from './modules/wireguard/wireguard.routes';
import usersRoutes from './modules/users/users.routes';
import adminRoutes from './modules/admin/admin.routes';
import notificationsRoutes from './modules/notifications/notifications.routes';

const app = express();

app.use(express.json({ limit: '5mb' }));
const DEFAULT_ALLOWED_ORIGINS = [
    'http://localhost:3001',
    'http://127.0.0.1:3001',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
];

const allowedOrigins = Array.from(
    new Set([
        ...DEFAULT_ALLOWED_ORIGINS,
        ...(process.env.ALLOWED_ORIGINS
            ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
            : []),
    ])
);

app.use(cors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept-Language', 'X-Requested-With', 'x-admin-key', 'x-admin-password', 'x-admin-email', 'x-admin-user', 'idempotency-key', 'x-idempotency-key', 'Idempotency-Key'],
}));

// Request logger disabled in production for max performance
if (process.env.NODE_ENV !== 'production' && process.env.ENABLE_LOGS === 'true') {
    app.use((req: Request, res: Response, next: NextFunction) => {
        console.log(`[${new Date().toLocaleTimeString()}] ${req.method} ${req.url}`);
        next();
    });
}

// Disable HTTP caching for all API responses in demo mode
app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
});

// ── Local Auth API (Username/Password Login) ────────────────────────────────
app.use('/api/auth', authRoutes);

// ── Admin API (Password-Protected, Separate from User Auth) ──────────────────
app.use('/api/admin', adminRoutes);

// ── Authentication Middleware ────────────────────────────────────────────────
app.use('/api', authMiddleware);

// ── Mount feature routes ─────────────────────────────────────────────────────
app.use('/api/routers', routerRoutes);     // GET /api/routers, /api/routers/profiles
app.use('/api',         hotspotRoutes);    // GET /api/routers/:id/hotspot/users
app.use('/api/routers', mikrotikRoutes);   // GET /api/routers/:id/hotspot/profiles, etc
app.use('/api',         wireguardRoutes);  // GET /api/server/public-key, POST /api/routers/:id/wireguard/setup
app.use('/api/users',   usersRoutes);      // POST /api/users/register, /api/users/set-password-flag
app.use('/api/notifications', notificationsRoutes); // Push token registration, prefs & test push

// ── Serve Built React UI from ./public ───────────────────────────────────────
const publicDir = path.join(process.cwd(), 'public');
if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
    app.get(/^(?!\/api).*/, (_req: Request, res: Response) => {
        res.sendFile(path.join(publicDir, 'index.html'));
    });
}

export default app;
