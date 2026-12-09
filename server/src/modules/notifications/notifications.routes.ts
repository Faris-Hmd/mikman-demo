/**
 * Push Notifications API Routes
 * Mounted at /api/notifications (protected by authMiddleware).
 */
import express, { Response } from 'express';
import { AuthenticatedRequest } from '../../shared/types';
import {
    deletePushToken,
    getNotificationPrefs,
    getTokensByEmail,
    updateNotificationPrefs,
    upsertPushToken,
} from './notifications.db';
import { isValidExpoPushToken, sendTestNotification } from './notifications.service';

const router = express.Router();

// POST /api/notifications/register
router.post('/register', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const email = req.user?.email;
        if (!email) {
            return res.status(401).json({ error: 'Authenticated user email is required' });
        }

        const { token, platform, deviceName, timezone } = req.body || {};
        if (!token || !isValidExpoPushToken(token)) {
            return res.status(400).json({ error: 'Invalid Expo push token format' });
        }

        await upsertPushToken(email, token, platform || 'android', deviceName || null);

        if (typeof timezone === 'string' && timezone.trim()) {
            await updateNotificationPrefs(email, { timezone: timezone.trim() }).catch(() => {});
        }

        const prefs = await getNotificationPrefs(email);
        const devices = await getTokensByEmail(email);

        return res.json({
            ok: true,
            registeredDevices: devices.length,
            preferences: prefs,
        });
    } catch (err: any) {
        console.error('[Notifications] Register error:', err.message || err);
        return res.status(500).json({ error: err.message || 'Failed to register push token' });
    }
});

// POST /api/notifications/unregister
router.post('/unregister', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const email = req.user?.email;
        const { token } = req.body || {};
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ error: 'Push token is required' });
        }

        await deletePushToken(token, email);
        return res.json({ ok: true });
    } catch (err: any) {
        console.error('[Notifications] Unregister error:', err.message || err);
        return res.status(500).json({ error: err.message || 'Failed to unregister push token' });
    }
});

// GET /api/notifications/preferences
router.get('/preferences', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const email = req.user?.email;
        if (!email) {
            return res.status(401).json({ error: 'Authenticated user email is required' });
        }

        const [preferences, devices] = await Promise.all([
            getNotificationPrefs(email),
            getTokensByEmail(email),
        ]);

        return res.json({
            preferences,
            registeredDevices: devices.length,
        });
    } catch (err: any) {
        console.error('[Notifications] Get preferences error:', err.message || err);
        return res.status(500).json({ error: err.message || 'Failed to load preferences' });
    }
});

// PUT /api/notifications/preferences
router.put('/preferences', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const email = req.user?.email;
        if (!email) {
            return res.status(401).json({ error: 'Authenticated user email is required' });
        }

        const { routerOffline, routerOnline, routerReboot, highTemp, peakUsers, lowStock, dailySales, dailySalesHour, timezone } = req.body || {};
        const preferences = await updateNotificationPrefs(email, {
            routerOffline,
            routerOnline,
            routerReboot,
            highTemp,
            peakUsers,
            lowStock,
            dailySales,
            dailySalesHour,
            timezone,
        });

        return res.json({ ok: true, preferences });
    } catch (err: any) {
        console.error('[Notifications] Update preferences error:', err.message || err);
        return res.status(500).json({ error: err.message || 'Failed to update preferences' });
    }
});

// POST /api/notifications/test
router.post('/test', async (req: AuthenticatedRequest, res: Response) => {
    try {
        const email = req.user?.email;
        if (!email) {
            return res.status(401).json({ error: 'Authenticated user email is required' });
        }

        const result = await sendTestNotification(email);
        if (result.deviceCount === 0) {
            return res.status(400).json({
                error: 'No registered push device found for your account. Re-open the app with notifications enabled.',
            });
        }

        return res.json({
            ok: result.sent > 0,
            sent: result.sent,
            deviceCount: result.deviceCount,
            tickets: result.tickets,
        });
    } catch (err: any) {
        console.error('[Notifications] Test push error:', err.message || err);
        return res.status(500).json({ error: err.message || 'Failed to send test notification' });
    }
});

export default router;
