/**
 * Notification Delivery Log Service
 *
 * Records sanitized notification attempts for alerts across channels
 * without ever persisting credentials, tokens, or secret headers.
 *
 * @module services/notificationLog.service
 */

const NotificationLog = require('../models/notificationLog.model');

/**
 * Strips sensitive tokens, credentials, and query parameters from destination strings.
 *
 * @param {string} rawDestination
 * @returns {string}
 */
const sanitizeDestination = (rawDestination) => {
  if (!rawDestination || typeof rawDestination !== 'string') return '';
  const trimmed = rawDestination.trim();

  // Redact URL credentials and query strings (which may hold webhook tokens)
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return `${parsed.origin}${parsed.pathname}`;
    } catch (_) {
      return '[invalid-url]';
    }
  }

  // Mask phone numbers, keeping only the last 4 digits
  if (/^\+?[\d\s\-()]{6,}$/.test(trimmed)) {
    const digits = trimmed.replace(/\D/g, '');
    const last4 = digits.slice(-4);
    return `***-***-${last4}`;
  }

  return trimmed;
};

/**
 * Sanitizes error messages so secrets or bearer tokens are never logged.
 *
 * @param {*} error
 * @returns {string|null}
 */
const sanitizeErrorMessage = (error) => {
  if (!error) return null;
  const raw = typeof error === 'string' ? error : (error.message || 'Unknown notification error');
  return raw
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/(token|secret|key|password|auth)=([^&\s]+)/gi, '$1=[REDACTED]')
    .slice(0, 500);
};

/**
 * Persists a single notification attempt record. Fails safely if DB is unavailable.
 *
 * @param {object} entry
 * @returns {Promise<object|null>}
 */
const recordDeliveryAttempt = async (entry) => {
  try {
    if (!entry || !entry.alertId) return null;

    const doc = await NotificationLog.create({
      alertId: entry.alertId,
      channel: entry.channel,
      attempt: entry.attempt,
      status: entry.status,
      httpStatus: entry.httpStatus ?? null,
      destination: sanitizeDestination(entry.destination || ''),
      errorMessage: sanitizeErrorMessage(entry.errorMessage),
      timestamp: entry.timestamp || new Date()
    });

    return doc;
  } catch (err) {
    console.error('[NotificationLog] Failed to record delivery attempt:', sanitizeErrorMessage(err));
    return null;
  }
};

const getLogsByAlertId = async (alertId) => {
  return NotificationLog.find({ alertId }).sort({ timestamp: 1, attempt: 1 }).lean();
};

module.exports = {
  recordDeliveryAttempt,
  getLogsByAlertId,
  sanitizeDestination,
  sanitizeErrorMessage
};
