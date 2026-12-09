/**
 * MikroTik Tenant Gateway Server — Entry Point
 *
 * Slim bootstrap that wires together feature modules:
 *   src/modules/ — Feature modules (admin, auth, hotspot, revenue, routers, users, wireguard)
 *   src/shared/  — Shared clients, cache, types, and utilities
 */

import dotenv from 'dotenv';
dotenv.config();

import http from 'http';
import app from './app';

// ── Global error handlers ────────────────────────────────────────────────────
process.on('uncaughtException', (err: any) => {
    console.error('🔥 [UNCAUGHT EXCEPTION] Intercepted:', err);
    if (err && (err.errno === 'UNKNOWNREPLY' || err.message?.includes('unknown reply') || err.message?.includes('!empty'))) {
        console.warn('⚠️ Safely ignored node-routeros unknown reply exception.');
        return;
    }
    // For genuine uncaught exceptions, exit so pm2 can restart cleanly
    console.error('🔥 [UNCAUGHT EXCEPTION] Non-routeros error — exiting for safe restart.');
    process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('🔥 [UNHANDLED REJECTION] Intercepted:', reason);
});

// ── Startup services ─────────────────────────────────────────────────────────
import { ensureKeys } from './modules/wireguard/wireguard.service';
import { loadRoutersFromSupabase, watchSupabaseRouters, startRouterRefreshPoller } from './modules/routers/router.store';
import { startRevenuePoller } from './modules/revenue/revenue.poller';
import { startStatusPoller } from './modules/routers/status.poller';
import { startDailySalesScheduler } from './modules/notifications/dailySales.scheduler';

const server = http.createServer(app);

// ── Startup sequence ─────────────────────────────────────────────────────────
try {
    ensureKeys();
} catch (e: any) {
    console.error('💥 [Startup] Fatal: WireGuard key initialization failed:', e.message);
    process.exit(1);
}

loadRoutersFromSupabase().then(() => {
    watchSupabaseRouters();
    startRouterRefreshPoller();
    startRevenuePoller();
    startStatusPoller();
    startDailySalesScheduler();
}).catch((err: any) => {
    console.error('💥 [Startup] Fatal: Failed to load routers from Supabase on startup:', err.message);
    process.exit(1);
});

// ── Listen ───────────────────────────────────────────────────────────────────
const API_PORT = process.env.PORT || 3001;
server.listen(API_PORT, () => {
    console.log(`================================================================`);
    console.log(`🎓 MIKMAN AL NEELAIN DEMO — LOCAL SERVER ENGAGED`);
    console.log(`🌐 Open UI & API at: http://localhost:${API_PORT}`);
    console.log(`================================================================`);
});
