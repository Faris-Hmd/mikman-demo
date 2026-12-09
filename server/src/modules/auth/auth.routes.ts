import express, { Request, Response } from 'express';
import { authenticateLocalUser, changeLocalPassword, getUserFromToken } from '../../shared/supabase';
import { AuthenticatedRequest } from '../../shared/types';

const router = express.Router();

/**
 * POST /api/auth/login
 * Simple username/email + password login for the local demo.
 */
router.post('/login', async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const identifier = (req.body?.username || req.body?.email || '').toString().trim();
        const password = (req.body?.password || '').toString();

        if (!identifier || !password) {
            return res.status(400).json({ error: 'Please enter both username and password.' });
        }

        const result = await authenticateLocalUser(identifier, password);
        if (!result) {
            return res.status(401).json({ error: 'Invalid username or password.' });
        }

        if (result.user.approved === false) {
            return res.status(403).json({ error: 'Account is disabled.' });
        }

        return res.json({
            success: true,
            token: result.token,
            user: {
                id: result.user.uid || result.user.id,
                email: result.user.email,
                name: result.user.name,
                user_metadata: {
                    full_name: result.user.name,
                    name: result.user.name,
                },
            },
        });
    } catch (err: any) {
        console.error('[Auth] login error:', err.message);
        return res.status(500).json({ error: err.message || 'Login failed' });
    }
});

/**
 * GET /api/auth/me
 * Validate current session token and return user info.
 */
router.get('/me', async (req: Request, res: Response): Promise<Response | void> => {
    try {
        const authHeader = req.headers['authorization'];
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ error: 'Missing token' });
        }
        const token = authHeader.substring(7).trim();
        const user = await getUserFromToken(token);
        return res.json({ success: true, user });
    } catch (err: any) {
        return res.status(401).json({ error: 'Invalid or expired session' });
    }
});

/**
 * POST /api/auth/change-password
 * Update password for the currently signed-in local user.
 */
router.post('/change-password', async (req: AuthenticatedRequest, res: Response): Promise<Response | void> => {
    try {
        const authHeader = req.headers['authorization'];
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const token = authHeader.substring(7).trim();
        const tokenUser = await getUserFromToken(token);
        const newPassword = (req.body?.password || req.body?.newPassword || '').toString();
        if (!newPassword || newPassword.length < 4) {
            return res.status(400).json({ error: 'Password must be at least 4 characters.' });
        }

        await changeLocalPassword(tokenUser.email, newPassword);
        return res.json({ success: true, message: 'Password updated successfully.' });
    } catch (err: any) {
        return res.status(500).json({ error: err.message || 'Failed to update password' });
    }
});

export default router;
