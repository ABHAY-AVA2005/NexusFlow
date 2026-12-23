/**
 * Alert History & Lifecycle Routes
 *
 * - GET   /api/alerts
 * - GET   /api/alerts/:id
 * - PATCH /api/alerts/:id/acknowledge
 * - PATCH /api/alerts/:id/resolve
 *
 * @module routes/alert.routes
 */

const express = require('express');
const router = express.Router();
const {
  getAlerts,
  getAlertById,
  acknowledgeAlert,
  resolveAlert
} = require('../controllers/alert.controller');
const { requireRoles } = require('../middleware/security');

router.get('/', requireRoles('admin', 'operator', 'viewer'), getAlerts);
router.get('/:id', requireRoles('admin', 'operator', 'viewer'), getAlertById);
router.patch('/:id/acknowledge', requireRoles('admin', 'operator'), acknowledgeAlert);
router.patch('/:id/resolve', requireRoles('admin', 'operator'), resolveAlert);

module.exports = router;
