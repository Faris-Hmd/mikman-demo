/**
 * Users route — handles Supabase user management endpoints.
 *
 * POST /api/users/set-password-flag  — Mark a user as having set a password
 * POST /api/users/register           — Auto-register a new Supabase user on first login
 */
import express, { Response } from 'express';
import { updateUserPasswordFlag, getUserByEmail, getUserByEmailOrUid, insertUser, updateUserCredentials, getSubscriptionHistoryForUser, logSubscriptionHistory } from '../../shared/supabase';
import { getAllPlans } from './plans.service';
import { AuthenticatedRequest } from '../../shared/types';

const router = express.Router();

/**
 * GET /api/users/plans
 * Returns all system subscription plans catalog configured by admin.
 */
router.get('/plans', (_req: AuthenticatedRequest, res: Response) => {
    res.json({ plans: getAllPlans() });
});

/**
 * POST /api/users/set-password-flag
 * Called by SetPasswordScreen after the user sets a Supabase password.
 * Sets has_password = true in the users table for the requesting user.
 * Auth: Bearer (Supabase JWT, verified by authMiddleware in server.ts)
 */
router.post('/set-password-flag', async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const email = req.user?.email;
        const uid = req.user?.id || req.user?.uid;
        if (!email && !uid) {
            return res.status(400).json({ error: 'Could not identify user from token.' });
        }

        if (email) {
            await updateUserPasswordFlag(email, true);
        } else if (uid) {
            await updateUserPasswordFlag(uid, false);
        }

        res.json({ success: true });
    } catch (err: any) {
        console.error('[Users] set-password-flag error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/users/register
 * Auto-register a new user on first Supabase login if they don't exist yet.
 * Creates an unapproved user row so admins can see and approve them.
 * Safe to call on every login — checks email or UID to preserve subscription expiration.
 */
router.post('/register', async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const email = req.user?.email;
        const uid = req.user?.id || req.user?.uid;
        const name = req.user?.user_metadata?.full_name || req.user?.user_metadata?.name || email?.split('@')[0] || 'Unknown';

        if (!email && !uid) {
            return res.status(400).json({ error: 'User must have an email address or UID.' });
        }

        const emailKey = email ? email.toLowerCase().trim() : '';

        // 1. Check if the user already exists in the public.users table (by email OR UID)
        const existingUser = await getUserByEmailOrUid(emailKey, uid);

        if (!existingUser) {
            // 2. User does not exist — perform initial registration with defaults
            const default7DaysExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
            await insertUser({
                email: emailKey,
                uid: uid,
                name: name,
                expires_at: default7DaysExpiry
            });

            if (emailKey) {
                await logSubscriptionHistory(emailKey, 'Free Trial Account Created', {
                    plan: 'free',
                    max_routers: 1,
                    days_added: 7,
                    expires_at: default7DaysExpiry,
                    operator: 'System (Registration)'
                });
            }

            console.log(`🆕 [Users] Registered new user: ${emailKey || uid}`);
            return res.json({ success: true, message: 'User registered successfully.' });
        } else {
            // 3. User exists — check if we need to sync their Supabase UID or email
            const needsUidSync = uid && existingUser.uid !== uid;
            const needsEmailSync = emailKey && (!existingUser.email || existingUser.email !== emailKey);

            if (needsUidSync || needsEmailSync) {
                await updateUserCredentials(existingUser.id || existingUser.email || emailKey, {
                    uid: uid || existingUser.uid,
                    email: emailKey || existingUser.email
                });

                console.log(`🔄 [Users] Synced credentials for user: ${emailKey || uid}`);
                return res.json({ success: true, message: 'User credentials synced successfully.' });
            }

            return res.json({ success: true, message: 'User already exists and is fully synced.' });
        }
    } catch (err: any) {
        console.error('[Users] register error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /api/users/subscription-history
 * Returns subscription history for the authenticated user.
 */
router.get('/subscription-history', async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const email = req.user?.email;
        if (!email) {
            return res.status(400).json({ error: 'Could not identify user from token.' });
        }

        const history = await getSubscriptionHistoryForUser(email.toLowerCase().trim());
        res.json({ success: true, history: history || [] });
    } catch (err: any) {
        console.error('[Users] subscription-history error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

export default router;
