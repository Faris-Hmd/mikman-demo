/**
 * Router listing and profile routes.
 */
import express from 'express';
import * as routerController from './routers.controller';
import * as revenueController from '../revenue/revenue.controller';
import * as academicController from '../academic/academic.controller';
import routerOwnershipMiddleware from './router.middleware';

const router = express.Router({ mergeParams: true });

// Apply ownership middleware on any routes with router :id
router.use('/:id', routerOwnershipMiddleware);

/**
 * @route GET /api/routers
 * @desc Get dashboard telemetry status of all configured routers (CPU, memory, uptime, etc.)
 * @access Private
 */
router.get('/', routerController.getAllRoutersStatus);

/**
 * @route GET /api/routers/profiles
 * @desc Get cloud-managed profiles/configurations of all routers for app auto-sync
 * @access Private
 */
router.get('/profiles', routerController.getCloudManagedProfiles);

/**
 * @route GET /api/routers/:id/status
 * @desc Get telemetry status of a single router
 * @access Private
 */
router.get('/:id/status', routerController.getSingleRouterStatus);

/**
 * @route GET /api/routers/:id/history
 * @desc Get historical status logs for a specific router (for graphing)
 * @access Private
 */
router.get('/:id/history', routerController.getRouterHistory);

/**
 * @route POST /api/routers/:id/provision/hotspot-server
 * @desc Provision Hotspot Server
 * @access Private
 */
router.post('/:id/provision/hotspot-server', routerController.provisionHotspotServer);

/**
 * @route POST /api/routers/:id/provision/wifi-ssid
 * @desc Provision Wireless SSID config
 * @access Private
 */
router.post('/:id/provision/wifi-ssid', routerController.provisionWifiSSID);

/**
 * @route POST /api/routers/:id/provision/hotspot-files
 * @desc Upload hotspot portal templates
 * @access Private
 */
router.post('/:id/provision/hotspot-files', routerController.provisionHotspotFiles);

/**
 * @route GET /api/routers/:id/provision/hotspot-files/status/:jobId
 * @desc Get status of background hotspot portal files upload job
 * @access Private
 */
router.get('/:id/provision/hotspot-files/status/:jobId', routerController.getHotspotUploadJobStatus);

/**
 * @route POST /api/routers/:id/provision/timezone
 * @desc Provision Timezone and NTP
 * @access Private
 */
router.post('/:id/provision/timezone', routerController.provisionTimezone);

// ── Academic Features (Attendance, Campus Announcement, Walled Garden) ───────
router.post('/:id/academic/attendance/capture', academicController.captureAttendance);
router.get('/:id/academic/attendance', academicController.getAttendanceHistory);
router.delete('/:id/academic/attendance/:sessionId', academicController.removeAttendanceSession);

router.get('/:id/academic/announcement', academicController.getAnnouncement);
router.post('/:id/academic/announcement', academicController.updateAnnouncement);

router.get('/:id/academic/walled-garden', academicController.getWalledGarden);
router.post('/:id/academic/walled-garden', academicController.addWalledGarden);
router.delete('/:id/academic/walled-garden/:entryId', academicController.removeWalledGarden);

/**
 * @route PUT /api/routers/:id
 * @desc Update config fields of a router profile in Supabase
 * @access Private
 */
router.put('/:id', routerController.updateRouterProfile);

/**
 * @route DELETE /api/routers/:id
 * @desc Delete a router profile from Supabase
 * @access Private
 */
router.delete('/:id', routerController.deleteRouterProfile);

/**
 * @route GET /api/routers/:id/revenue
 * @desc Get revenue records for a specific router (supports ?from= and ?profile= query params)
 * @access Private
 */
router.get('/:id/revenue', revenueController.getRevenue);
router.get('/:id/revenue-stats', revenueController.getRevenueStats);


/**
 * @route GET /api/routers/:id/interfaces
 * @desc Fetch physical/wireless interfaces and client counts
 * @access Private
 */
router.get('/:id/interfaces', routerController.getRouterInterfaces);

/**
 * @route GET /api/routers/:id/port-forwards
 * @desc Get active NAT port forwarding rules
 * @access Private
 */
router.get('/:id/port-forwards', routerController.getPortForwards);

/**
 * @route POST /api/routers/:id/port-forwards/add
 * @desc Add a NAT port forwarding rule
 * @access Private
 */
router.post('/:id/port-forwards/add', routerController.addPortForward);

/**
 * @route POST /api/routers/:id/port-forwards/remove
 * @desc Remove a NAT port forwarding rule
 * @access Private
 */
router.post('/:id/port-forwards/remove', routerController.removePortForward);

export default router;
