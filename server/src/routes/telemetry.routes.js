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

/**
 * @route   GET /api/telemetry
 * @desc    Query historical telemetry readings with filters and pagination
 * @access  Public
 */
router.get('/', getTelemetryHistory);

/**
 * @route   POST /api/telemetry
 * @desc    Ingest single IoT device telemetry reading into Time-Series collection
 * @access  Public
 */
router.post('/', validateTelemetry, createTelemetry);

/**
 * @route   POST /api/telemetry/bulk
 * @desc    Ingest bulk IoT device telemetry readings using batch insertion or RxJS buffering
 * @access  Public
 */
router.post('/bulk', validateBulkTelemetry, createBulkTelemetry);

module.exports = router;
