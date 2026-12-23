/**
 * Alert History & Lifecycle Controller
 *
 * Implements REST endpoints for querying and managing alerts:
 * - GET   /api/alerts                  Query alerts with filtering, sorting & pagination
 * - GET   /api/alerts/:id              Retrieve a single alert (with delivery logs)
 * - PATCH /api/alerts/:id/acknowledge  Acknowledge an open alert
 * - PATCH /api/alerts/:id/resolve      Resolve an open or acknowledged alert
 *
 * @module controllers/alert.controller
 */

const mongoose = require('mongoose');
const Alert = require('../models/alert.model');
const { ALLOWED_SEVERITIES, ALLOWED_STATUSES } = require('../models/alert.model');
const { getLogsByAlertId } = require('../services/notificationLog.service');

const parsePositiveInt = (rawVal, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER, name }) => {
  if (rawVal === undefined || rawVal === '') {
    return { valid: true, value: fallback };
  }
  const str = String(rawVal).trim();
  if (!/^\d+$/.test(str)) {
    return { valid: false, error: `${name} must be a positive integer.` };
  }
  const num = Number.parseInt(str, 10);
  if (num < min || num > max) {
    return { valid: false, error: `${name} must be between ${min} and ${max}.` };
  }
  return { valid: true, value: num };
};

const parseDateParam = (rawVal, name) => {
  if (rawVal === undefined || rawVal === '') {
    return { valid: true, value: null };
  }
  const str = String(rawVal).trim();
  const input = /^\d+$/.test(str) ? Number(str) : str;
  const parsed = new Date(input);
  if (Number.isNaN(parsed.getTime())) {
    return { valid: false, error: `${name} must be a valid ISO 8601 date or timestamp.` };
  }
  return { valid: true, value: parsed };
};

const validateObjectIdParam = (id) => {
  const cleanId = (id || '').toString().trim();
  if (!cleanId || !mongoose.Types.ObjectId.isValid(cleanId)) {
    return null;
  }
  return cleanId;
};

/**
 * Retrieve alerts with filters, sorting, and pagination.
 *
 * @route   GET /api/alerts
 */
const getAlerts = async (req, res, next) => {
  try {
    const errors = [];
    const filter = {};

    if (req.query.graphId !== undefined && req.query.graphId !== '') {
      if (typeof req.query.graphId !== 'string') {
        errors.push('graphId must be a string.');
      } else if (req.query.graphId.trim() !== '') {
        filter.graphId = req.query.graphId.trim();
      }
    }

    if (req.query.deviceId !== undefined && req.query.deviceId !== '') {
      if (typeof req.query.deviceId !== 'string') {
        errors.push('deviceId must be a string.');
      } else if (req.query.deviceId.trim() !== '') {
        filter.deviceId = req.query.deviceId.trim();
      }
    }

    if (req.query.severity !== undefined && String(req.query.severity).trim() !== '') {
      const severity = String(req.query.severity).trim().toLowerCase();
      if (!ALLOWED_SEVERITIES.includes(severity)) {
        errors.push(`severity must be one of: ${ALLOWED_SEVERITIES.join(', ')}.`);
      } else {
        filter.severity = severity;
      }
    }

    if (req.query.status !== undefined && String(req.query.status).trim() !== '') {
      const status = String(req.query.status).trim().toLowerCase();
      if (!ALLOWED_STATUSES.includes(status)) {
        errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}.`);
      } else {
        filter.status = status;
      }
    }

    const rawFrom = req.query.from !== undefined ? req.query.from : req.query.startTime;
    const rawTo = req.query.to !== undefined ? req.query.to : req.query.endTime;

    const fromResult = parseDateParam(rawFrom, 'from');
    const toResult = parseDateParam(rawTo, 'to');
    if (!fromResult.valid) errors.push(fromResult.error);
    if (!toResult.valid) errors.push(toResult.error);

    if (fromResult.valid && toResult.valid && (fromResult.value || toResult.value)) {
      if (fromResult.value && toResult.value && fromResult.value > toResult.value) {
        errors.push('"from" timestamp must be earlier than or equal to "to" timestamp.');
      } else {
        filter.createdAt = {};
        if (fromResult.value) filter.createdAt.$gte = fromResult.value;
        if (toResult.value) filter.createdAt.$lte = toResult.value;
      }
    }

    const pageResult = parsePositiveInt(req.query.page, 1, { min: 1, name: 'page' });
    const limitResult = parsePositiveInt(req.query.limit, 20, { min: 1, max: 200, name: 'limit' });
    if (!pageResult.valid) errors.push(pageResult.error);
    if (!limitResult.valid) errors.push(limitResult.error);

    const rawSort = req.query.sort !== undefined ? String(req.query.sort).trim().toLowerCase() : 'newest';
    let sortDir;
    if (rawSort === 'newest' || rawSort === 'desc') {
      sortDir = -1;
    } else if (rawSort === 'oldest' || rawSort === 'asc') {
      sortDir = 1;
    } else {
      errors.push('sort must be one of: newest, oldest, desc, asc.');
    }

    if (errors.length > 0) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid query parameters for alerts.',
        errors
      });
    }

    const page = pageResult.value;
    const limit = limitResult.value;
    const skip = (page - 1) * limit;

    const [alerts, total] = await Promise.all([
      Alert.find(filter)
        .sort({ createdAt: sortDir, _id: sortDir })
        .skip(skip)
        .limit(limit)
        .lean(),
      Alert.countDocuments(filter)
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return res.status(200).json({
      status: 'success',
      data: alerts,
      pagination: {
        total,
        page,
        limit,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1
      }
    });
  } catch (error) {
    console.error('[AlertController] getAlerts error:', error.message);
    next(error);
  }
};

/**
 * Retrieve a single alert by its MongoDB _id along with notification delivery logs.
 *
 * @route   GET /api/alerts/:id
 */
const getAlertById = async (req, res, next) => {
  try {
    const id = validateObjectIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid alert ID format.'
      });
    }

    const alert = await Alert.findById(id).lean();
    if (!alert) {
      return res.status(404).json({
        status: 'error',
        message: `Alert with id "${id}" not found.`
      });
    }

    const deliveryLogs = await getLogsByAlertId(id);

    return res.status(200).json({
      status: 'success',
      data: {
        ...alert,
        deliveryLogs
      }
    });
  } catch (error) {
    console.error('[AlertController] getAlertById error:', error.message);
    next(error);
  }
};

/**
 * Marks an open alert as acknowledged.
 *
 * @route   PATCH /api/alerts/:id/acknowledge
 */
const acknowledgeAlert = async (req, res, next) => {
  try {
    const id = validateObjectIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid alert ID format.'
      });
    }

    const alert = await Alert.findById(id);
    if (!alert) {
      return res.status(404).json({
        status: 'error',
        message: `Alert with id "${id}" not found.`
      });
    }

    if (alert.status === 'acknowledged') {
      return res.status(409).json({
        status: 'error',
        message: `Alert "${id}" is already acknowledged.`
      });
    }

    if (alert.status === 'resolved') {
      return res.status(409).json({
        status: 'error',
        message: `Cannot acknowledge alert "${id}" because it is already resolved.`
      });
    }

    alert.status = 'acknowledged';
    alert.acknowledgedAt = new Date();
    const updated = await alert.save();

    return res.status(200).json({
      status: 'success',
      message: 'Alert acknowledged successfully',
      data: updated
    });
  } catch (error) {
    console.error('[AlertController] acknowledgeAlert error:', error.message);
    next(error);
  }
};

/**
 * Marks an open or acknowledged alert as resolved while preserving acknowledgedAt.
 *
 * @route   PATCH /api/alerts/:id/resolve
 */
const resolveAlert = async (req, res, next) => {
  try {
    const id = validateObjectIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid alert ID format.'
      });
    }

    const alert = await Alert.findById(id);
    if (!alert) {
      return res.status(404).json({
        status: 'error',
        message: `Alert with id "${id}" not found.`
      });
    }

    if (alert.status === 'resolved') {
      return res.status(409).json({
        status: 'error',
        message: `Alert "${id}" is already resolved.`
      });
    }

    alert.status = 'resolved';
    alert.resolvedAt = new Date();
    // Explicitly preserve alert.acknowledgedAt if previously acknowledged
    const updated = await alert.save();

    return res.status(200).json({
      status: 'success',
      message: 'Alert resolved successfully',
      data: updated
    });
  } catch (error) {
    console.error('[AlertController] resolveAlert error:', error.message);
    next(error);
  }
};

module.exports = {
  getAlerts,
  getAlertById,
  acknowledgeAlert,
  resolveAlert
};
