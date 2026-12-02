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

router.get('/', getAlerts);
router.get('/:id', getAlertById);
router.patch('/:id/acknowledge', acknowledgeAlert);
router.patch('/:id/resolve', resolveAlert);

module.exports = router;
