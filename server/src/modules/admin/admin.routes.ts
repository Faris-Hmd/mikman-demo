/**
 * Admin API Routes — Password-protected Management Endpoints
 *
 * Dedicated administrative API for managing user approvals, plan assignments (quota),
 * max_routers limits, subscription expiration dates, and monitoring system-wide router counts.
 *
 * Security: Protected by ADMIN_SECRET_KEY header/token (independent of user Google Auth / JWT).
 */

import express, { Request, Response, NextFunction } from 'express';
import os from 'os';
import fs from 'fs';
import path from 'path';
import {
    supabase,
    getAllUsers,
    updateUserAdmin,
    deleteUserAdmin,
    getRouterRows,
    getUserByEmail,
    logSubscriptionHistory,
    getSubscriptionHistoryForUser,
    getAllSubscriptionHistory
} from '../../shared/supabase';
import { getAllRouters } from '../routers/router.store';
import { getOrFetchRouterStatus } from '../routers/router.status';
import { getAllPlans, getPlanConfig, updatePlanConfig } from '../users/plans.service';

const router = express.Router();

// ── Admin Security Middleware ──────────────────────────────────────────────────
const adminAuthMiddleware = (req: Request, res: Response, next: NextFunction): Response | void => {
    if (req.method === 'OPTIONS') {
        return next();
    }

    if (req.path === '/login' && req.method === 'POST') {
        return next();
    }

    const expectedEmail = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
    const expectedKey = process.env.ADMIN_SECRET_KEY || '';

    if (!expectedEmail || !expectedKey) {
        console.error('🚫 Server Misconfiguration: ADMIN_EMAIL or ADMIN_SECRET_KEY environment variable is not configured');
        return res.status(500).json({
            error: 'Server Misconfiguration: Admin credentials are not set on server'
        });
    }

    const providedEmailHeader = req.headers['x-admin-email'] || req.headers['x-admin-user'] || '';
    const providedEmail = (Array.isArray(providedEmailHeader) ? providedEmailHeader[0] : providedEmailHeader).toLowerCase().trim();

    const customHeader = req.headers['x-admin-key'] || req.headers['x-admin-password'];
    const customHeaderStr = Array.isArray(customHeader) ? customHeader[0] : customHeader;

    const authHeader = req.headers['authorization'];

    let providedKey = customHeaderStr;
    if (!providedKey && authHeader && authHeader.startsWith('Bearer ')) {
        providedKey = authHeader.substring(7).trim();
    }

    if (providedEmail && providedEmail !== expectedEmail) {
        return res.status(401).json({
            error: 'Unauthorized: Invalid Admin Email address'
        });
    }

    if (!providedKey || providedKey !== expectedKey) {
        return res.status(401).json({
            error: 'Unauthorized: Invalid or missing Admin Secret Password (x-admin-key)'
        });
    }

    next();
};

router.use(adminAuthMiddleware);

// ── Idempotency Protection for Mutating Requests ──────────────────────────────
interface IdempotencyCacheEntry {
    status: number;
    body: any;
    timestamp: number;
}

const idempotencyCache = new Map<string, IdempotencyCacheEntry>();
const IDEMPOTENCY_TTL_MS = 30 * 1000; // 30-second window to prevent accidental double submission / network retry duplicate actions

setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of idempotencyCache.entries()) {
        if (now - entry.timestamp > IDEMPOTENCY_TTL_MS) {
            idempotencyCache.delete(key);
        }
    }
}, 60000);

const checkIdempotency = (req: Request, res: Response, next: NextFunction): Response | void => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        return next();
    }

    const providedKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'];
    const keyStr = Array.isArray(providedKey) ? providedKey[0] : providedKey;

    const cacheKey = keyStr
        ? `key:${keyStr}`
        : `req:${req.method}:${req.path}:${JSON.stringify(req.body)}`;

    if (idempotencyCache.has(cacheKey)) {
        const cached = idempotencyCache.get(cacheKey)!;
        if (Date.now() - cached.timestamp < IDEMPOTENCY_TTL_MS) {
            console.log(`⚡ [Idempotency] Prevented double execution for key: ${cacheKey}`);
            return res.status(cached.status).json(cached.body);
        }
    }

    const originalJson = res.json.bind(res);
    res.json = (body: any): Response => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
            idempotencyCache.set(cacheKey, {
                status: res.statusCode,
                body,
                timestamp: Date.now()
            });
        }
        return originalJson(body);
    };

    next();
};

router.use(checkIdempotency);

// ── 0. POST /admin-api/login ───────────────────────────────────────────────────
router.post('/login', (req: Request, res: Response): Response | void => {
    const { email, password, key } = req.body || {};
    const providedEmail = (email || '').toLowerCase().trim();
    const providedKey = password || key || '';

    const expectedEmail = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
    const expectedKey = process.env.ADMIN_SECRET_KEY || '';

    if (!expectedEmail || !expectedKey) {
        return res.status(500).json({
            error: 'Server Misconfiguration: Admin credentials are not set on server'
        });
    }

    if (providedEmail === expectedEmail && providedKey === expectedKey) {
        return res.json({
            success: true,
            message: 'Admin login successful',
            email: expectedEmail
        });
    }

    return res.status(401).json({
        error: 'Unauthorized: Invalid Admin Email or Secret Password'
    });
});

/**
 * Helper function to match routers to user emails
 */
function findRoutersForUser(email: string | undefined, allRouters: any[]) {
    const targetEmail = email ? email.toLowerCase().trim() : '';
    return allRouters.filter(r => {
        const primaryOwner = r.owner ? r.owner.toLowerCase().trim() : '';
        const ownerList = Array.isArray(r.owners) ? r.owners.map(o => o.toLowerCase().trim()) : [];
        return primaryOwner === targetEmail || ownerList.includes(targetEmail);
    });
}

/**
 * Helper function to retrieve deployment & git commit metadata
 */
function getDeploymentInfo(): any {
    const possiblePaths = [
        path.join(__dirname, 'deployment-info.json'),
        path.join(__dirname, '../deployment-info.json'),
        path.join(process.cwd(), 'deployment-info.json'),
        path.join(process.cwd(), 'dist/deployment-info.json')
    ];

    for (const p of possiblePaths) {
        if (fs.existsSync(p)) {
            try {
                const data = JSON.parse(fs.readFileSync(p, 'utf8'));
                if (data && data.commitShort) return data;
            } catch { }
        }
    }

    try {
        const { execSync } = require('child_process');
        const commitHash = execSync('git rev-parse HEAD', { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
        const commitShort = execSync('git rev-parse --short HEAD', { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
        const commitMessage = execSync('git log -1 --pretty=%s', { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
        const commitAuthor = execSync('git log -1 --pretty=%an', { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
        const commitDate = execSync('git log -1 --pretty=%cd --date=iso', { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
        const rawCommits = execSync('git log -n 5 --pretty=format:"%h|%an|%ad|%s" --date=short', { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
        const recentCommits = rawCommits.split('\n').filter(Boolean).map((line: string) => {
            const parts = line.split('|');
            return {
                hash: parts[0],
                author: parts[1],
                date: parts[2],
                message: parts.slice(3).join('|')
            };
        });

        return {
            deployedAt: new Date().toISOString(),
            commitHash,
            commitShort,
            commitMessage,
            commitAuthor,
            commitDate,
            recentCommits
        };
    } catch {
        return null;
    }
}

// ── 1. GET /admin-api/stats ────────────────────────────────────────────────────
router.get('/stats', async (_req: Request, res: Response): Promise<Response | void> => {
    try {
        const users = await getAllUsers();
        const dbRouters = await getRouterRows();
        const activeRouters = getAllRouters();

        const now = new Date();
        let approvedUsersCount = 0;
        let pendingUsersCount = 0;
        let expiredUsersCount = 0;
        let usersWithRouters = 0;

        users.forEach((u: any) => {
            if (u.approved) {
                const expDate = u.expires_at ? new Date(u.expires_at) : null;
                const isExp = expDate && !isNaN(expDate.getTime()) ? expDate <= now : false;
                if (isExp) {
                    expiredUsersCount++;
                } else {
                    approvedUsersCount++;
                }
            } else {
                pendingUsersCount++;
            }

            const userRouters = findRoutersForUser(u.email, dbRouters);
            if (userRouters.length > 0) {
                usersWithRouters++;
            }
        });

        // Collect VPS Host System Telemetry
        const cpus = os.cpus();
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;

        let diskTotal = 0;
        let diskFree = 0;
        try {
            const stat = fs.statfsSync('/');
            diskTotal = stat.bsize * stat.blocks;
            diskFree = stat.bsize * stat.bavail;
        } catch {
            // fallback if statfs is unavailable on older kernels
        }
        const diskUsed = diskTotal > diskFree ? diskTotal - diskFree : 0;

        res.json({
            success: true,
            stats: {
                totalUsers: users.length,
                approvedUsers: approvedUsersCount,
                pendingUsers: pendingUsersCount,
                expiredUsers: expiredUsersCount,
                totalRouters: dbRouters.length,
                activeConnectedRouters: activeRouters.length,
                usersWithRouters: usersWithRouters,
                usersWithoutRouters: users.length - usersWithRouters,
                vps: {
                    uptime: Math.floor(os.uptime()),
                    platform: os.platform(),
                    cpuCount: cpus.length,
                    cpuModel: cpus[0]?.model || 'Unknown',
                    loadAvg: os.loadavg().map(v => Math.round(v * 100) / 100),
                    memory: {
                        total: totalMem,
                        free: freeMem,
                        used: usedMem,
                        percent: totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0
                    },
                    disk: {
                        total: diskTotal,
                        free: diskFree,
                        used: diskUsed,
                        percent: diskTotal > 0 ? Math.round((diskUsed / diskTotal) * 100) : 0
                    },
                    deployment: getDeploymentInfo()
                }
            }
        });
    } catch (err: any) {
        console.error('❌ [Admin API] /stats error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 2. GET /admin-api/users ────────────────────────────────────────────────────
router.get('/users', async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const search = req.query.search as string | undefined;
        const status = req.query.status as string | undefined;

        let users = await getAllUsers();
        const dbRouters = await getRouterRows();

        let authUsersMap = new Map<string, any>();
        try {
            const { data: authData } = await supabase.auth.admin.listUsers({ perPage: 1000 });
            if (authData?.users) {
                authData.users.forEach((au: any) => {
                    if (au.email) authUsersMap.set(au.email.toLowerCase().trim(), au);
                    if (au.id) authUsersMap.set(au.id, au);
                });
            }
        } catch (err: any) {
            console.warn('⚠️ [Admin API] Could not fetch auth users map:', err.message);
        }

        const now = new Date();

        let enrichedUsers = users.map((u: any) => {
            const userRouters = findRoutersForUser(u.email, dbRouters);
            const expDate = u.expires_at ? new Date(u.expires_at) : null;
            const isExpired = u.approved && expDate && !isNaN(expDate.getTime()) ? expDate <= now : false;
            const au = (u.email && authUsersMap.get(u.email.toLowerCase().trim())) || (u.uid && authUsersMap.get(u.uid));

            return {
                id: u.id || u.email,
                email: u.email,
                name: u.name || 'Unknown',
                uid: u.uid || null,
                approved: u.approved === true,
                isExpired: isExpired,
                statusLabel: !u.approved ? 'pending' : (isExpired ? 'expired' : 'approved'),
                quota: u.quota || 'free',
                max_routers: u.max_routers ?? 1,
                expires_at: u.expires_at || null,
                created_at: u.created_at || au?.created_at || null,
                last_sign_in_at: u.last_sign_in_at || au?.last_sign_in_at || au?.updated_at || null,
                has_password: u.has_password === true,
                router_count: userRouters.length,
                routers: userRouters.map((r: any) => ({
                    id: r.id,
                    name: r.name || r.id,
                    ip: r.ip || r.wireguard_ip || 'N/A',
                    lastSeen: r.last_seen || null,
                    isConnected: r.is_connected ?? false
                }))
            };
        });

        if (search) {
            const term = search.toLowerCase().trim();
            enrichedUsers = enrichedUsers.filter(u =>
                u.email.toLowerCase().includes(term) ||
                u.name.toLowerCase().includes(term) ||
                (u.uid && u.uid.toLowerCase().includes(term))
            );
        }

        if (status) {
            const s = status.toLowerCase().trim();
            if (s === 'approved') enrichedUsers = enrichedUsers.filter(u => u.approved && !u.isExpired);
            if (s === 'pending') enrichedUsers = enrichedUsers.filter(u => !u.approved);
            if (s === 'expired') enrichedUsers = enrichedUsers.filter(u => u.approved && u.isExpired);
        }

        res.json({
            success: true,
            count: enrichedUsers.length,
            users: enrichedUsers
        });
    } catch (err: any) {
        console.error('❌ [Admin API] /users error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 3. GET /admin-api/users/:email ──────────────────────────────────────────────
router.get('/users/:email', async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const email = req.params.email as string;
        const user = await getUserByEmail(email);
        if (!user) {
            return res.status(404).json({ error: `User ${email} not found` });
        }

        const dbRouters = await getRouterRows();
        const userRouters = findRoutersForUser(email, dbRouters);
        const history = await getSubscriptionHistoryForUser(email);

        let lastSignInAt = (user as any).last_sign_in_at || null;
        let createdAt = user.created_at || null;

        try {
            if (user.uid) {
                const { data: authUser } = await supabase.auth.admin.getUserById(user.uid);
                if (authUser?.user) {
                    if (!createdAt) createdAt = authUser.user.created_at;
                    if (!lastSignInAt) lastSignInAt = authUser.user.last_sign_in_at || authUser.user.updated_at;
                }
            } else {
                const { data: authData } = await supabase.auth.admin.listUsers({ perPage: 1000 });
                const au = authData?.users?.find((u: any) =>
                    (u.email && u.email.toLowerCase().trim() === email.toLowerCase().trim())
                );
                if (au) {
                    if (!createdAt) createdAt = au.created_at;
                    if (!lastSignInAt) lastSignInAt = au.last_sign_in_at || au.updated_at;
                }
            }
        } catch (err: any) {
            console.warn('⚠️ [Admin API] Error fetching single auth user details:', err.message);
        }

        res.json({
            success: true,
            user: {
                ...user,
                created_at: createdAt,
                last_sign_in_at: lastSignInAt,
                router_count: userRouters.length,
                routers: userRouters,
                subscription_history: history
            }
        });
    } catch (err: any) {
        console.error(`❌ [Admin API] GET /users/${req.params.email} error:`, err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 4. PATCH /admin-api/users/:email ────────────────────────────────────────────
router.patch('/users/:email', async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const email = req.params.email as string;
        const existing = await getUserByEmail(email);
        if (!existing) {
            return res.status(404).json({ error: `User ${email} not found` });
        }

        const updates = req.body || {};
        const targetMaxRouters = updates.max_routers !== undefined ? Number(updates.max_routers) : (updates.plan || updates.quota ? getPlanConfig(updates.plan || updates.quota)?.maxRouters : undefined);

        if (targetMaxRouters !== undefined && !isNaN(targetMaxRouters)) {
            const dbRouters = await getRouterRows();
            const userRouters = findRoutersForUser(email, dbRouters);
            if (userRouters.length > targetMaxRouters) {
                return res.status(400).json({
                    error: `Cannot reduce router limit to ${targetMaxRouters}. User currently has ${userRouters.length} registered router(s). Please remove excess router(s) first.`
                });
            }
        }

        const updatedUser = await updateUserAdmin(email, updates);

        if (updatedUser) {
            await logSubscriptionHistory(email, 'User Subscription Updated', {
                plan: updatedUser.quota || 'free',
                max_routers: updatedUser.max_routers,
                expires_at: updatedUser.expires_at
            });
        }

        const history = await getSubscriptionHistoryForUser(email);

        console.log(`✅ [Admin API] User ${email} updated by Admin:`, updates);

        res.json({
            success: true,
            message: `User ${email} updated successfully`,
            user: updatedUser ? { ...updatedUser, subscription_history: history } : null
        });
    } catch (err: any) {
        console.error(`❌ [Admin API] PATCH /users/${req.params.email} error:`, err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 5. POST /admin-api/users/:email/approve ─────────────────────────────────────
router.post('/users/:email/approve', async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const email = req.params.email as string;
        const approved = req.body.approved !== undefined ? Boolean(req.body.approved) : true;

        const updates = {
            approved,
            ...req.body
        };

        const updatedUser = await updateUserAdmin(email, updates);
        await logSubscriptionHistory(email, approved ? 'Account Unbanned (Approved)' : 'Account Banned (Access Restricted)', {
            plan: updatedUser?.quota || 'free',
            max_routers: updatedUser?.max_routers,
            expires_at: updatedUser?.expires_at
        });

        const history = await getSubscriptionHistoryForUser(email);

        console.log(`✅ [Admin API] User ${email} approval set to ${approved}`);

        res.json({
            success: true,
            message: `User ${email} ${approved ? 'approved' : 'unapproved'} successfully`,
            user: updatedUser ? { ...updatedUser, subscription_history: history } : null
        });
    } catch (err: any) {
        console.error(`❌ [Admin API] POST /users/${req.params.email}/approve error:`, err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 5b. POST /admin-api/users/:email/topup ──────────────────────────────────────
router.post('/users/:email/topup', async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const email = req.params.email as string;
        const days = parseInt(req.body.days || req.body.add_days || req.body.topup_days, 10);
        if (isNaN(days) || days <= 0) {
            return res.status(400).json({ error: 'Field "days" must be a positive integer (e.g. 30)' });
        }

        const updates = {
            add_days: days,
            ...req.body
        };

        const updatedUser = await updateUserAdmin(email, updates);

        console.log(`🔋 [Admin API] User ${email} topped up by ${days} days.`);

        res.json({
            success: true,
            message: `User ${email} successfully topped up by ${days} days`,
            user: updatedUser
        });
    } catch (err: any) {
        console.error(`❌ [Admin API] POST /users/${req.params.email}/topup error:`, err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 6. DELETE /admin-api/users/:email ───────────────────────────────────────────
router.delete('/users/:email', async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const email = req.params.email as string;
        await deleteUserAdmin(email);
        console.log(`🗑️ [Admin API] User ${email} deleted by Admin`);
        res.json({ success: true, message: `User ${email} deleted successfully` });
    } catch (err: any) {
        console.error(`❌ [Admin API] DELETE /users/${req.params.email} error:`, err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 7. GET /admin-api/routers ────────────────────────────────────────────────---
router.get('/routers', async (_req: Request, res: Response): Promise<Response | void> => {
    try {
        const dbRouters = await getRouterRows();
        const activeRoutersMap = new Map(getAllRouters().map((r: any) => [r.id, r]));

        const enrichedRouters = await Promise.all(
            dbRouters.map(async (r: any) => {
                const active = activeRoutersMap.get(r.id);
                let status = 'offline';
                let isConnected = false;
                let uptime: string | null = null;
                let cpuLoad: number | null = null;
                let activeUsers: number | null = null;

                if (active) {
                    try {
                        const s = await getOrFetchRouterStatus(active);
                        if (s && (s.online || s.status === 'online')) {
                            status = 'online';
                            isConnected = true;
                            uptime = (s.uptime && s.uptime !== 'N/A' && s.uptime !== 'Unknown') ? s.uptime : null;
                            cpuLoad = s.cpuLoad !== undefined ? s.cpuLoad : null;
                            activeUsers = s.activeUsers !== undefined ? s.activeUsers : null;
                        }
                    } catch {
                        // offline
                    }
                }

                return {
                    id: r.id,
                    name: r.name || r.id,
                    owner: r.owner || null,
                    owners: r.owners || [],
                    wireguard_ip: r.wireguard_ip || r.ip || null,
                    is_connected: isConnected,
                    status,
                    uptime,
                    cpuLoad,
                    activeUsers,
                    last_seen: r.last_seen || null,
                    model: r.model || active?.model || null,
                    created_at: r.created_at || null
                };
            })
        );

        res.json({
            success: true,
            count: enrichedRouters.length,
            routers: enrichedRouters
        });
    } catch (err: any) {
        console.error('❌ [Admin API] GET /routers error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 8. GET /admin-api/plans ────────────────────────────────────────────────────
router.get('/plans', (_req: Request, res: Response) => {
    res.json({
        success: true,
        plans: getAllPlans()
    });
});

// ── 8b. PUT /admin-api/plans/:planKey ──────────────────────────────────────────
router.put('/plans/:planKey', (req: Request, res: Response): Response | void => {
    const planKey = req.params.planKey as string;
    const existing = getPlanConfig(planKey);
    if (!existing) {
        return res.status(404).json({ error: `Plan '${planKey}' not found` });
    }

    const updatedPlan = updatePlanConfig(planKey, req.body);
    console.log(`🏷️ [Admin API] Plan '${planKey}' updated by Admin:`, updatedPlan);

    res.json({
        success: true,
        message: `Plan '${planKey}' updated successfully`,
        plan: updatedPlan
    });
});

// ── 9. POST /admin-api/users/:email/apply-plan ─────────────────────────────────
router.post('/users/:email/apply-plan', async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const email = req.params.email as string;
        const planKey = req.body.plan || req.body.quota;
        const planCfg = getPlanConfig(planKey);

        if (!planCfg) {
            return res.status(400).json({
                error: `Invalid plan '${planKey}'. Valid plans are: free, basic, pro, max`
            });
        }

        const dbRouters = await getRouterRows();
        const userRouters = findRoutersForUser(email, dbRouters);

        if (userRouters.length > planCfg.maxRouters) {
            return res.status(400).json({
                error: `Cannot apply '${planCfg.name}' plan. User currently has ${userRouters.length} registered router(s), which exceeds the target plan limit of ${planCfg.maxRouters}. Please remove ${userRouters.length - planCfg.maxRouters} router(s) before switching to this plan.`
            });
        }

        const updates: any = {
            plan: planCfg.id,
            quota: planCfg.id,
            max_routers: planCfg.maxRouters,
            add_days: planCfg.days,
            approved: req.body.approved !== undefined ? Boolean(req.body.approved) : true
        };

        const updatedUser = await updateUserAdmin(email, updates);
        await logSubscriptionHistory(email, `Applied ${planCfg.name} Plan`, {
            plan: planCfg.id,
            max_routers: planCfg.maxRouters,
            days_added: planCfg.days,
            expires_at: updatedUser?.expires_at
        });

        const history = await getSubscriptionHistoryForUser(email);

        console.log(`📦 [Admin API] Applied ${planCfg.name} to user ${email}`);

        res.json({
            success: true,
            message: `Successfully applied ${planCfg.name} (${planCfg.maxRouters} Routers, ${planCfg.days} Days) to ${email}`,
            plan: planCfg,
            user: updatedUser ? { ...updatedUser, subscription_history: history } : null
        });
    } catch (err: any) {
        console.error(`❌ [Admin API] POST /users/${req.params.email}/apply-plan error:`, err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 10. GET /admin-api/subscription-history ─────────────────────────────────────
router.get('/subscription-history', async (_req: Request, res: Response): Promise<Response | void> => {
    try {
        const history = await getAllSubscriptionHistory();
        res.json({
            success: true,
            count: history.length,
            history
        });
    } catch (err: any) {
        console.error('❌ [Admin API] GET /subscription-history error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 11. GET /admin-api/diagnostics ────────────────────────────────────────────────
router.get('/diagnostics', async (_req: Request, res: Response): Promise<Response | void> => {
    try {
        const routers = await getAllRouters();

        const { exec, execFile } = require('child_process');
        const util = require('util');
        const execAsync = util.promisify(exec);
        const execFileAsync = util.promisify(execFile);

        let wgShow = '';
        try {
            const { stdout } = await execAsync('wg show 2>&1 || sudo wg show 2>&1');
            wgShow = stdout;
        } catch (e: any) {
            wgShow = e.message;
        }

        let ipRoute = '';
        try {
            const { stdout } = await execAsync('ip route 2>&1');
            ipRoute = stdout;
        } catch (e: any) {
            ipRoute = e.message;
        }

        // Validate IP address to prevent command injection
        function isValidIp(str: string): boolean {
            return /^[0-9a-fA-F.:]+$/.test(str) && str.length <= 45;
        }

        const { checkRouterStatus } = require('../routers/router.status');
        const pingResults: Record<string, string> = {};
        const routerStatusResults: Record<string, any> = {};

        await Promise.allSettled((routers || []).map(async (r: any) => {
            const ip = r.host || r.vpnIp;
            if (!ip || !isValidIp(ip)) return;

            try {
                const { stdout } = await execFileAsync('ping', ['-c', '1', '-W', '1', ip]);
                pingResults[r.name || ip] = stdout.trim();
            } catch (e: any) {
                pingResults[r.name || ip] = 'Ping failed: ' + (e.stdout || e.message).split('\n')[0];
            }

            try {
                const status = await checkRouterStatus(r);
                routerStatusResults[r.name || ip] = { online: status.online, status: status.status, identity: status.identity, uptime: status.uptime };
            } catch (e: any) {
                routerStatusResults[r.name || ip] = { error: e.message };
            }
        }));

        const { getServerKeys } = require('../wireguard/wireguard.service');
        const serverKeys = getServerKeys();
        // Only expose the public key — NEVER return the private key over the network
        const serverPublicKey = serverKeys?.publicKey || null;

        const dbKeys = (routers || []).map((r: any) => ({
            name: r.name,
            host: r.host,
            vpnIp: r.vpnIp,
            wgServerPublicKeyInDb: r.wgServerPublicKey,
            wgPublicKeyInDb: r.wgPublicKey
        }));

        res.json({
            success: true,
            serverPublicKey,
            dbKeys,
            ipRoute,
            wgShow,
            pingResults,
            routerStatusResults,
            count: routers?.length || 0
        });
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/revenue/poll', adminAuthMiddleware, async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const { triggerRevenuePoll } = require('../revenue/revenue.poller');
        const routerId = req.body?.routerId as string | undefined;
        if (routerId) {
            const results = await triggerRevenuePoll(routerId);
            return res.json({ success: true, results });
        } else {
            // Run background poll for all routers to avoid Nginx 504 Gateway Time-out
            triggerRevenuePoll().then((results: any) => {
                console.log(`[Admin] Background revenue poll completed for ${results.length} router(s)`);
            }).catch((err: any) => {
                console.error('[Admin] Background revenue poll error:', err.message);
            });
            return res.json({ success: true, message: 'Revenue polling triggered in background for all routers' });
        }
    } catch (err: any) {
        return res.status(500).json({ error: err.message });
    }
});

export default router;

