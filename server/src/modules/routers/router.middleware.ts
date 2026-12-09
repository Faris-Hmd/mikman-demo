import { Response, NextFunction } from 'express';
import { findRouter } from './router.store';
import { AuthenticatedRequest } from '../../shared/types';

export default function routerOwnership(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    let routerId = req.params.id as string | undefined;
    if (!routerId) {
        const match = req.originalUrl.match(/\/routers\/([^\/]+)/);
        if (match) {
            routerId = match[1];
        }
    }

    const staticEndpoints = ['profiles', 'generate-script', 'next-subnet'];
    if (!routerId || staticEndpoints.includes(routerId)) {
        return next();
    }

    const router = findRouter(routerId);
    if (!router) {
        return res.status(404).json({ error: 'Router not found' });
    }

    req.routerConfig = router;

    // If authenticated as Admin, bypass ownership check completely
    if (req.isAdmin || req.user?.isAdmin) {
        return next();
    }

    const userEmail = req.user?.email?.toLowerCase().trim();
    const isOwner = (router.owners && userEmail && router.owners.map(o => o.toLowerCase().trim()).includes(userEmail))
        || (router.owner && userEmail && router.owner.toLowerCase().trim() === userEmail);
    if (!req.user || !isOwner) {
        console.log(`🚫 Ownership check failed for user ${userEmail || 'unauthenticated'} on router ${routerId} (owner: ${router.owner}, owners: ${JSON.stringify(router.owners)})`);
        return res.status(403).json({ error: 'Forbidden: You do not own this router.' });
    }

    next();
}
