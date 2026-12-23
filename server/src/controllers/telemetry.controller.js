/**
 * @module server/controllers/telemetry
 * @description Receives validated sensor readings, saves each reading to MongoDB, asks
 * active rules to evaluate it, and sends a live copy to every connected dashboard.
 */
const config = require('../config/env');
const Telemetry = require('../models/telemetry.model');
const { publishTelemetry } = require('../services/telemetryStream.service');
const { telemetryBatcher } = require('../services/telemetryBatcher.service');
const { isValidNumber } = require('../validators/telemetryValidator');

const parsePositiveIntParam = (rawVal, defaultVal, { min = 1, max = Number.MAX_SAFE_INTEGER, name }) => {
  if (rawVal === undefined || rawVal === '') {
    return { valid: true, value: defaultVal };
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
  const dateInput = /^\d+$/.test(str) ? Number(str) : str;
  const parsed = new Date(dateInput);
  if (Number.isNaN(parsed.getTime())) {
    return { valid: false, error: `${name} must be a valid ISO 8601 date or timestamp.` };
  }
  return { valid: true, value: parsed };
};

/**
 * Ingest IoT Telemetry Reading
 *
 * @route   POST /api/telemetry
 * @desc    Accept and store device telemetry data in MongoDB Time-Series collection
 * @access  Public
 */
const createTelemetry = async (req, res, next) => {
  try {
    const telemetryData = req.sanitizedTelemetry;

    if (!telemetryData) {
      return res.status(400).json({
        status: 'error',
        message: 'No sanitized telemetry data available to store.'
      });
    }

    const savedRecord = await Telemetry.create(telemetryData);

    // Normalize to plain JavaScript object before publishing into central reactive stream
    const plainRecord = typeof savedRecord.toObject === 'function'
      ? savedRecord.toObject()
      : savedRecord;

    // Publish to the central reactive stream only after successful persistence
    try {
      publishTelemetry(plainRecord);
    } catch (streamError) {
      console.error('[TelemetryController] Failed to publish telemetry to stream:', streamError.message);
    }

    return res.status(201).json({
      status: 'success',
      message: 'Telemetry reading recorded successfully',
      data: {
        id: savedRecord._id,
        timestamp: savedRecord.timestamp,
        metadata: savedRecord.metadata,
        temperature: savedRecord.temperature,
        pressure: savedRecord.pressure,
        vibration: savedRecord.vibration
      }
    });
  } catch (error) {
    console.error('Error saving telemetry reading:', error.message);
    if (error.name === 'ValidationError') {
      res.status(400);
    }
    next(error);
  }
};

/**
 * Bulk Ingest IoT Telemetry Readings
 *
 * Supports immediate chunked MongoDB batch insertion (default) or asynchronous
 * RxJS buffered batching (`?buffered=true` or `{ buffered: true }`).
 *
 * @route   POST /api/telemetry/bulk
 * @access  Public
 */
const createBulkTelemetry = async (req, res, next) => {
  try {
    const records = req.sanitizedTelemetryBatch;
    const summary = req.bulkValidationSummary;

    if (!Array.isArray(records) || records.length === 0) {
      return res.status(400).json({
        status: 'error',
        message: 'No sanitized bulk telemetry records available to store.'
      });
    }

    const rawSkipStream = req.query.skipStream;
    const skipStream = Array.isArray(rawSkipStream)
      ? rawSkipStream.some((val) => String(val).trim().toLowerCase() === 'true')
      : String(rawSkipStream ?? '').trim().toLowerCase() === 'true';

    if (
      skipStream &&
      req.auth &&
      (req.auth.type === 'deviceKey' || req.auth.role === 'device')
    ) {
      return res.status(403).json({
        status: 'error',
        message: 'Forbidden: device principals are not permitted to use skipStream=true.'
      });
    }

    const useBuffered =
      req.query.buffered === 'true' ||
      Boolean(req.body && typeof req.body === 'object' && !Array.isArray(req.body) && req.body.buffered === true);

    if (useBuffered) {
      try {
        telemetryBatcher.enqueueMany(records);
      } catch (enqueueErr) {
        if (enqueueErr && enqueueErr.code === 'BATCHER_OVERLOADED') {
          res.setHeader('Retry-After', String(enqueueErr.retryAfterSeconds || 1));
          return res.status(503).json({
            status: 'error',
            code: 'BATCHER_OVERLOADED',
            message: 'Telemetry buffer is temporarily full. Please retry shortly.',
            data: {
              requestedCount: enqueueErr.requestedCount,
              availableCapacity: enqueueErr.availableCapacity,
              maxPending: enqueueErr.maxPending
            }
          });
        }
        throw enqueueErr;
      }
      return res.status(202).json({
        status: 'accepted',
        message: 'Bulk telemetry queued into RxJS batch processor.',
        data: {
          mode: 'buffered',
          acceptedCount: records.length,
          rejectedCount: summary ? summary.invalidCount : 0,
          batchConfig: telemetryBatcher.getConfig(),
          stats: telemetryBatcher.getStats()
        }
      });
    }

    const startNs = process.hrtime.bigint();
    const chunkSize = config.telemetryBatchSize;
    let insertedCount = 0;
    let batchCount = 0;

    for (let i = 0; i < records.length; i += chunkSize) {
      const chunk = records.slice(i, i + chunkSize);
      const inserted = await Telemetry.insertMany(chunk, {
        ordered: false,
        lean: true
      });
      batchCount += 1;

      const docs = Array.isArray(inserted) ? inserted : [];
      insertedCount += docs.length;

      if (!skipStream) {
        for (const doc of docs) {
          try {
            const plain = doc && typeof doc.toObject === 'function' ? doc.toObject() : doc;
            publishTelemetry(plain);
          } catch (streamError) {
            console.error('[TelemetryController] Failed to publish bulk record to stream:', streamError.message);
          }
        }
      }
    }

    const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));

    return res.status(201).json({
      status: 'success',
      message: 'Bulk telemetry readings recorded successfully',
      data: {
        requestedCount: summary ? summary.totalCount : records.length,
        insertedCount,
        rejectedCount: summary ? summary.invalidCount : 0,
        batchCount,
        durationMs
      }
    });
  } catch (error) {
    console.error('Error saving bulk telemetry readings:', error.message);
    if (error.name === 'ValidationError') {
      res.status(400);
    }
    next(error);
  }
};

/**
 * Retrieve Historical Telemetry Readings with Filters & Pagination
 *
 * @route   GET /api/telemetry
 * @query   deviceId, deviceType, location, from/startTime, to/endTime,
 *          minTemperature, maxTemperature, page, limit, sort
 * @access  Public
 */
const getTelemetryHistory = async (req, res, next) => {
  try {
    const errors = [];
    const filter = {};

    if (req.query.deviceId !== undefined && req.query.deviceId !== '') {
      if (typeof req.query.deviceId !== 'string') {
        errors.push('deviceId must be a string.');
      } else if (req.query.deviceId.trim() !== '') {
        filter['metadata.deviceId'] = req.query.deviceId.trim();
      }
    }

    if (req.query.deviceType !== undefined && req.query.deviceType !== '') {
      if (typeof req.query.deviceType !== 'string') {
        errors.push('deviceType must be a string.');
      } else if (req.query.deviceType.trim() !== '') {
        filter['metadata.deviceType'] = req.query.deviceType.trim();
      }
    }

    if (req.query.location !== undefined && req.query.location !== '') {
      if (typeof req.query.location !== 'string') {
        errors.push('location must be a string.');
      } else if (req.query.location.trim() !== '') {
        filter['metadata.location'] = req.query.location.trim();
      }
    }

    // Time range filters (support from/to and startTime/endTime aliases)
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
        filter.timestamp = {};
        if (fromResult.value) filter.timestamp.$gte = fromResult.value;
        if (toResult.value) filter.timestamp.$lte = toResult.value;
      }
    }

    // Optional numeric threshold filters
    const numericFilters = [
      { queryKey: 'minTemperature', field: 'temperature', op: '$gte' },
      { queryKey: 'maxTemperature', field: 'temperature', op: '$lte' },
      { queryKey: 'minPressure', field: 'pressure', op: '$gte' },
      { queryKey: 'maxPressure', field: 'pressure', op: '$lte' },
      { queryKey: 'minVibration', field: 'vibration', op: '$gte' },
      { queryKey: 'maxVibration', field: 'vibration', op: '$lte' }
    ];

    for (const item of numericFilters) {
      const raw = req.query[item.queryKey];
      if (raw !== undefined && raw !== '') {
        if (!isValidNumber(raw)) {
          errors.push(`${item.queryKey} must be a valid finite number.`);
        } else {
          if (!filter[item.field]) filter[item.field] = {};
          filter[item.field][item.op] = Number(raw);
        }
      }
    }

    // Pagination & sorting
    const pageResult = parsePositiveIntParam(req.query.page, 1, { min: 1, name: 'page' });
    const limitResult = parsePositiveIntParam(req.query.limit, 50, { min: 1, max: 1000, name: 'limit' });
    if (!pageResult.valid) errors.push(pageResult.error);
    if (!limitResult.valid) errors.push(limitResult.error);

    const rawSort = req.query.sort !== undefined ? String(req.query.sort).trim().toLowerCase() : 'desc';
    if (rawSort !== 'asc' && rawSort !== 'desc') {
      errors.push('sort must be either "asc" or "desc".');
    }

    if (errors.length > 0) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid query parameters for telemetry history.',
        errors
      });
    }

    const page = pageResult.value;
    const limit = limitResult.value;
    const skip = (page - 1) * limit;
    const sortDir = rawSort === 'asc' ? 1 : -1;

    const [records, total] = await Promise.all([
      Telemetry.find(filter)
        .sort({ timestamp: sortDir })
        .skip(skip)
        .limit(limit)
        .lean(),
      Telemetry.countDocuments(filter)
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return res.status(200).json({
      status: 'success',
      data: records,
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
    console.error('Error querying telemetry history:', error.message);
    next(error);
  }
};

module.exports = {
  createTelemetry,
  createBulkTelemetry,
  getTelemetryHistory
};
