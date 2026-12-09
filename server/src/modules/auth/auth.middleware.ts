import { Response, NextFunction } from 'express';
import { getUserFromToken, checkUserApprovalWithCache } from '../../shared/supabase';
import { AuthenticatedRequest } from '../../shared/types';

const UNAPPROVED_ALLOWED_PATHS = [
    '/api/users/register',
    '/api/users/set-password-flag',
    '/api/users/subscription-history',
    '/api/users/plans',
];

export const authMiddleware = async (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): Promise<Response | void> => {
    // 0. Always allow OPTIONS preflight requests to pass through to CORS handler
    if (req.method === 'OPTIONS') {
        return next();
    }

    // 0b. Bypass user JWT auth for admin routes (they use adminAuthMiddleware) and local auth login
    if (req.path.startsWith('/admin') || req.path.startsWith('/auth')) {
        return next();
    }

    // 0b2. Public read-only subscription plans catalog (used by mikman.net landing page & unauthenticated previews)
    if (req.method === 'GET' && (req.path === '/users/plans' || req.originalUrl.split('?')[0] === '/api/users/plans')) {
        return next();
    }

    // 0c. Allow Admin Authentication across all API routes via admin key / password
    const expectedKey = process.env.ADMIN_SECRET_KEY || '';
    const expectedEmail = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
    const adminKeyHeader = req.headers['x-admin-key'] || req.headers['x-admin-password'];
    const adminKeyStr = (Array.isArray(adminKeyHeader) ? adminKeyHeader[0] : adminKeyHeader)?.trim();
    const adminEmailHeader = req.headers['x-admin-email'] || req.headers['x-admin-user'] || '';
    const adminEmail = (Array.isArray(adminEmailHeader) ? adminEmailHeader[0] : adminEmailHeader)?.toLowerCase().trim();

    const authHeader = req.headers['authorization'];
    let bearerKey = '';
    if (authHeader && authHeader.startsWith('Bearer ')) {
        bearerKey = authHeader.substring(7).trim();
    }

    const isMatchingAdminKey = (adminKeyStr && expectedKey && adminKeyStr === expectedKey) ||
                               (bearerKey && expectedKey && bearerKey === expectedKey);

    if (isMatchingAdminKey) {
        if (!expectedEmail || !adminEmail || adminEmail === expectedEmail) {
            req.user = {
                email: adminEmail || expectedEmail || 'admin@mikman.net',
                uid: 'admin',
                id: 'admin',
                approved: true,
                isAdmin: true
            };
            req.isAdmin = true;
            return next();
        }
    }

    // 1. Check for Supabase Bearer Token first
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.substring(7);
        try {
            let user: any;
            try {
                user = await getUserFromToken(token);
            } catch (err: any) {
                console.error('Supabase Auth Error:', err.message);
                return res.status(401).json({ error: 'Unauthorized: Invalid Supabase ID token' });
            }
            if (!user) {
                return res.status(401).json({ error: 'Unauthorized: Invalid Supabase ID token' });
            }

            const email = user.email;
            const uid   = user.id;

            req.user = { email, uid, id: uid, approved: true, user_metadata: user.user_metadata };

            const isAllowedWithoutApproval = UNAPPROVED_ALLOWED_PATHS.some(p => req.path.startsWith(p.replace('/api', '')));
            if (isAllowedWithoutApproval) return next();

            const { isApproved, isExpired } = await checkUserApprovalWithCache(email, uid);

            if (!isApproved) {
                console.log(`🚫 Banned user blocked: ${email || uid}`);
                return res.status(403).json({
                    error: 'Account Banned: Your account has been suspended by an administrator.',
                    code: 'ACCOUNT_BANNED'
                });
            }

            if (isExpired) {
                console.log(`🚫 Expired user blocked: ${email || uid}`);
                return res.status(403).json({
                    error: 'Subscription Expired: Your plan access period has ended. Please renew or choose a plan.',
                    code: 'SUBSCRIPTION_EXPIRED'
                });
            }

            return next();
        } catch (error: any) {
            console.error('Auth Error:', error.message);
            return res.status(401).json({ error: 'Unauthorized: Token verification failed' });
        }
    }

    // 2. Reject if no valid token
    return res.status(401).json({ error: 'Unauthorized: Invalid or missing authentication credentials' });
};
