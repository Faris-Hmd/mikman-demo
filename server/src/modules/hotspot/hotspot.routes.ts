/**
 * Hotspot user and profile routes.
 */
import express from 'express';
import * as hotspotController from './hotspot.controller';
import * as profileController from './profile.controller';
import routerOwnershipMiddleware from '../routers/router.middleware';

const router = express.Router({ mergeParams: true });

// Apply ownership middleware on any routes with router :id
router.use('/routers/:id', routerOwnershipMiddleware);

/**
 * @route POST /api/routers/:id/sessions/active/remove
 * @desc Disconnect/remove an active hotspot session
 * @access Private
 */
router.post('/routers/:id/sessions/active/remove', hotspotController.removeActiveSession);

/**
 * @route GET /api/routers/:id/profiles
 * @desc Fetch hotspot user profiles for a specific router
 * @access Private
 */
router.get('/routers/:id/profiles', profileController.getProfiles);

/**
 * @route POST /api/routers/:id/profiles/remove
 * @desc Delete a hotspot user profile
 * @access Private
 */
router.post('/routers/:id/profiles/remove', profileController.removeProfile);

/**
 * @route POST /api/routers/:id/profiles/set
 * @desc Rename a hotspot user profile
 * @access Private
 */
router.post('/routers/:id/profiles/set', profileController.renameProfile);

/**
 * @route POST /api/routers/:id/profiles/add
 * @desc Create a hotspot user profile with validity-expiration scripts
 * @access Private
 */
router.post('/routers/:id/profiles/add', profileController.addProfile);

/**
 * @route POST /api/routers/:id/profiles/sync-all
 * @desc Bulk update on-login scripts across all profiles on a router
 * @access Private
 */
router.post('/routers/:id/profiles/sync-all', profileController.syncAllProfilesScripts);

/**
 * @route POST /api/routers/sync-all-profiles
 * @desc Bulk update on-login scripts across all profiles on ALL routers
 * @access Private
 */
router.post('/routers/sync-all-profiles', profileController.syncAllRoutersProfiles);

/**
 * @route GET /api/routers/:id/ip-bindings
 * @desc Get hotspot IP bindings
 * @access Private
 */
router.get('/routers/:id/ip-bindings', hotspotController.getIpBindings);

/**
 * @route POST /api/routers/:id/ip-bindings/add
 * @desc Add a hotspot IP binding
 * @access Private
 */
router.post('/routers/:id/ip-bindings/add', hotspotController.addIpBinding);

/**
 * @route POST /api/routers/:id/ip-bindings/remove
 * @desc Remove a hotspot IP binding
 * @access Private
 */
router.post('/routers/:id/ip-bindings/remove', hotspotController.removeIpBinding);

/**
 * @route GET /api/routers/:id/tether-bypass
 * @desc Get firewall address-list entries allowed to tether (ttl-bypass)
 * @access Private
 */
router.get('/routers/:id/tether-bypass', hotspotController.getTetherBypassList);

/**
 * @route POST /api/routers/:id/tether-bypass/add
 * @desc Allow a device to tether (make DHCP lease static + add to ttl-bypass + ensure firewall exceptions)
 * @access Private
 */
router.post('/routers/:id/tether-bypass/add', hotspotController.addTetherBypass);

/**
 * @route POST /api/routers/:id/tether-bypass/remove
 * @desc Remove a device from the tether allowlist (ttl-bypass)
 * @access Private
 */
router.post('/routers/:id/tether-bypass/remove', hotspotController.removeTetherBypass);

/**
 * @route GET /api/routers/:id/my-client-info
 * @desc Get the MAC and IP of the current client making the request
 * @access Private
 */
router.get('/routers/:id/my-client-info', hotspotController.getMyClientInfo);

export default router;
