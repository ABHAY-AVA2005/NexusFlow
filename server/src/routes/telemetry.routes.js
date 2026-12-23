/**
 * @module server/routes/telemetry
 * @description Maps HTTP URLs to telemetry controllers. This file explains what happens
 * at the single-reading and batch-reading endpoints without performing database work itself.
 */
const express = require('express');
const router = express.Router();
const {
  createTelemetry,
  createBulkTelemetry,
  getTelemetryHistory
} = require('../controllers/telemetry.controller');
const {
  validateTelemetry,
  validateBulkTelemetry
} = require('../middleware/validateTelemetry');
const { requireRoles, enforceDeviceKeyScope } = require('../middleware/security');

/**
 * @route   GET /api/telemetry
 * @desc    Query historical telemetry readings with filters and pagination
 * @access  Admin, Operator, Viewer
 */
router.get('/', requireRoles('admin', 'operator', 'viewer'), getTelemetryHistory);

/**
 * @route   POST /api/telemetry
 * @desc    Ingest single IoT device telemetry reading into Time-Series collection
 * @access  Admin, Operator, DeviceKey
 */
router.post('/', requireRoles('admin', 'operator', 'device'), validateTelemetry, enforceDeviceKeyScope, createTelemetry);

/**
 * @route   POST /api/telemetry/bulk
 * @desc    Ingest bulk IoT device telemetry readings using batch insertion or RxJS buffering
 * @access  Admin, Operator, DeviceKey
 */
router.post('/bulk', requireRoles('admin', 'operator', 'device'), validateBulkTelemetry, enforceDeviceKeyScope, createBulkTelemetry);

module.exports = router;
