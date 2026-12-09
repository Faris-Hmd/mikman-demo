/**
 * MikroTik RouterOS proxy and aggregated statistics routes.
 */
import express from 'express';
import * as routerController from '../routers/routers.controller';
import * as voucherController from './voucher.controller';
import routerOwnershipMiddleware from '../routers/router.middleware';

const router = express.Router({ mergeParams: true });

// Apply ownership middleware on any routes with router :id
router.use('/:id', routerOwnershipMiddleware);

// ── Aggregated Endpoints ─────────────────────────────────────────────────────

/**
 * @route GET /api/routers/:id/network-clients
 * @desc Get aggregated list of all network clients (leases, hosts, active users)
 * @access Private
 */
router.get('/:id/network-clients', routerController.getNetworkClients);

// ── Voucher Management ───────────────────────────────────────────────────────

/**
 * @route POST /api/routers/:id/vouchers/create
 * @desc Batch create hotspot vouchers
 * @access Private
 */
router.post('/:id/vouchers/create', voucherController.createVouchers);

/**
 * @route POST /api/routers/:id/vouchers/delete
 * @desc Batch delete hotspot vouchers
 * @access Private
 */
router.post('/:id/vouchers/delete', voucherController.deleteVouchers);

/**
 * @route POST /api/routers/:id/vouchers/batches/cleanup
 * @desc Delete only expired vouchers from a batch, keeping active and unused ones
 * @access Private
 */
router.post('/:id/vouchers/batches/cleanup', voucherController.cleanupExpiredBatchVouchers);

/**
 * @route POST /api/routers/:id/vouchers/enable
 * @desc Re-enable disabled/expired hotspot vouchers on the router
 * @access Private
 */
router.post('/:id/vouchers/enable', voucherController.enableVouchers);

/**
 * @route GET /api/routers/:id/vouchers/jobs/:jobId
 * @desc Get status of a background voucher creation/deletion job
 * @access Private
 */
router.get('/:id/vouchers/jobs/:jobId', voucherController.getJobStatus);

/**
 * @route GET /api/routers/:id/vouchers/records
 * @desc Get audit records for a router
 * @access Private
 */
router.get('/:id/vouchers/records', voucherController.getRecords);

// ── Voucher Batch Views ──────────────────────────────────────────────────────

/**
 * @route GET /api/routers/:id/vouchers/batches
 * @desc Get aggregated summary of voucher generation batches (counts only)
 * @access Private
 */
router.get('/:id/vouchers/batches', voucherController.getVoucherBatches);

/**
 * @route GET /api/routers/:id/vouchers/batches/detail
 * @desc Get batch detail with counts + small preview subsets (max 20 per category)
 * @query profile - required
 * @query comment - optional
 * @query printLabel - optional
 * @access Private
 */
router.get('/:id/vouchers/batches/detail', voucherController.getVoucherBatchDetail);

/**
 * @route GET /api/routers/:id/vouchers/batches/detail/codes
 * @desc Get ALL voucher codes for a batch (lightweight — names only, for print/export)
 * @query profile - required
 * @query comment - optional
 * @query printLabel - optional
 * @query status - optional: unused|active|expired|all (default: all)
 * @access Private
 */
router.get('/:id/vouchers/batches/detail/codes', voucherController.getVoucherCodes);

/**
 * @route GET /api/routers/:id/vouchers/batches/detail/all
 * @desc Get ALL vouchers for a specific status category (for "show all" button)
 * @query profile - required
 * @query comment - optional
 * @query printLabel - optional
 * @query status - required: unused|active|expired
 * @access Private
 */
router.get('/:id/vouchers/batches/detail/all', voucherController.getAllVouchersByStatus);

/**
 * @route GET /api/routers/:id/vouchers/search
 * @desc Search for voucher codes within a batch by name (partial match)
 * @query q - required, search string
 * @query profile - required
 * @query comment - optional
 * @query printLabel - optional
 * @access Private
 */
router.get('/:id/vouchers/search', voucherController.searchVouchers);

export default router;
