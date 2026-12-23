/**
 * Telemetry Ingestion Validation Middleware (Express)
 *
 * Thin Express wrapper around the shared telemetryValidator.
 * Reads req.body, delegates validation to the pure function,
 * and either attaches req.sanitizedTelemetry or returns 400.
 *
 * The REST API behaviour is identical to the original implementation.
 */

const config = require('../config/env');
const { validateTelemetryData, validateTelemetryBatch } = require('../validators/telemetryValidator');

const validateTelemetry = (req, res, next) => {
  const result = validateTelemetryData(req.body);

  if (!result.valid) {
    return res.status(400).json({
      status: 'error',
      message: 'Validation failed for telemetry data.',
      errors: result.errors
    });
  }

  // Attach sanitized and structured telemetry record to request object
  req.sanitizedTelemetry = result.sanitized;

  next();
};

const validateBulkTelemetry = (req, res, next) => {
  const allowPartial =
    req.query.partial === 'true' ||
    Boolean(req.body && typeof req.body === 'object' && !Array.isArray(req.body) && req.body.allowPartial === true);

  const result = validateTelemetryBatch(req.body, {
    maxItems: config.telemetryBulkMaxItems
  });

  if (result.totalCount === 0 || result.validCount === 0 || (!allowPartial && !result.valid)) {
    return res.status(400).json({
      status: 'error',
      message: result.message || 'Validation failed for bulk telemetry payload.',
      errors: result.errors,
      totalCount: result.totalCount,
      validCount: result.validCount,
      invalidCount: result.invalidCount
    });
  }

  req.sanitizedTelemetryBatch = result.validRecords;
  req.bulkValidationSummary = result;

  next();
};

module.exports = {
  validateTelemetry,
  validateBulkTelemetry
};
