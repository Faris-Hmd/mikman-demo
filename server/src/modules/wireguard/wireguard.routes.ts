/**
 * WireGuard provisioning route.
 */
import express from 'express';
import * as wireguardController from './wireguard.controller';

const router = express.Router();

/**
 * @route POST /api/routers/generate-script
 * @desc Generate a RouterOS setup script for manual WireGuard provisioning on the router
 * @access Private
 */
router.post('/routers/generate-script', wireguardController.generateProvisioningScript);


/**
 * @route GET /api/user/vpn-config
 * @desc Get user-isolated WireGuard VPN configuration and peer parameters
 * @access Private
 */
router.get("/user/vpn-config", wireguardController.getUserVpnConfig);
router.post("/user/vpn-config", wireguardController.getUserVpnConfig);
router.get("/user/vpn-peers/status", wireguardController.getUserPeersStatus);
router.post("/user/vpn-peers/delete", wireguardController.deleteUserPeer);
router.delete("/user/vpn-peers", wireguardController.deleteUserPeer);

export default router;
