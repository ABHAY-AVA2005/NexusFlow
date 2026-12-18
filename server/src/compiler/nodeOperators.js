/**
 * @module server/compiler/nodeOperators
 * @description Connects visual rule node types to small RxJS operations. These helpers
 * read one telemetry field, perform a math or filter operation, and optionally report
 * an alert result to the next node.
 */
const { filter, map } = require('rxjs/operators');

const ALLOWED_SEVERITIES = new Set(['info', 'warning', 'critical']);

function requireField(node, config) {
  if (typeof config.field !== 'string' || !config.field.trim()) {
    throw new Error(`Node ${node.id} (${node.type}) requires a non-empty string config.field.`);
  }
  return config.field.trim();
}

function parseFiniteConfigNumber(rawValue, errorMessage) {
  if (
    rawValue === null ||
    rawValue === '' ||
    typeof rawValue === 'boolean' ||
    Array.isArray(rawValue) ||
    typeof rawValue === 'object'
  ) {
    throw new Error(errorMessage);
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num)) {
    throw new Error(errorMessage);
  }
  return num;
}

function getNumericValue(input, field) {
  const rawValue = input && typeof input === 'object' && !Array.isArray(input) ? input[field] : input;

  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    throw new Error(`Telemetry field "${field}" must be a finite number.`);
  }

  return rawValue;
}

function getNodeOperator(node) {
  const config = node.config || {};

  if (node.type === 'source') {
    return map((record) => record);
  }

  if (node.type === 'math') {
    const field = requireField(node, config);
    const factor = config.factor === undefined
      ? 1
      : parseFiniteConfigNumber(config.factor, `Node ${node.id} requires a finite math factor.`);

    return map((input) => {
      const value = getNumericValue(input, field);
      return {
        ...input,
        [field]: Number((value * factor).toFixed(2)),
      };
    });
  }

  if (node.type === 'filter') {
    const field = requireField(node, config);
    const minimum = config.minimum === undefined
      ? Number.NEGATIVE_INFINITY
      : parseFiniteConfigNumber(config.minimum, `Node ${node.id} requires a valid filter range.`);
    const maximum = config.maximum === undefined
      ? Number.POSITIVE_INFINITY
      : parseFiniteConfigNumber(config.maximum, `Node ${node.id} requires a valid filter range.`);

    if (minimum > maximum) {
      throw new Error(`Node ${node.id} requires a valid filter range.`);
    }

    return filter((input) => {
      const value = getNumericValue(input, field);
      return value >= minimum && value <= maximum;
    });
  }

  if (node.type === 'action') {
    const field = requireField(node, config);
    const threshold = config.threshold === undefined
      ? undefined
      : parseFiniteConfigNumber(config.threshold, `Node ${node.id} requires a finite action threshold.`);

    const severity = config.severity === undefined || config.severity === ''
      ? 'warning'
      : String(config.severity).trim();
    if (!ALLOWED_SEVERITIES.has(severity)) {
      throw new Error(`Node ${node.id} action severity must be one of: info, warning, critical.`);
    }

    const cooldownMs = config.cooldownMs === undefined
      ? undefined
      : parseFiniteConfigNumber(config.cooldownMs, `Node ${node.id} requires a non-negative finite cooldownMs.`);
    if (cooldownMs !== undefined && cooldownMs < 0) {
      throw new Error(`Node ${node.id} requires a non-negative finite cooldownMs.`);
    }

    return map((input) => {
      const value = getNumericValue(input, field);
      const alert = threshold === undefined || value >= threshold;

      return {
        ...input,
        alert,
        ...(alert && threshold !== undefined ? { threshold } : {}),
        ...(alert && cooldownMs !== undefined ? { cooldownMs } : {}),
        ...(alert ? {
          message: config.message || (threshold === undefined ? 'Action triggered' : 'Threshold exceeded'),
          severity,
          triggeredField: field,
          triggeredValue: value
        } : {}),
      };
    });
  }

  throw new Error(`Node ${node.id} has unsupported type: ${node.type}`);
}

module.exports = {
  getNodeOperator,
};
