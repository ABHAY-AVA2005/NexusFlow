/**
 * Mock SMS Notification Service & Provider Abstraction
 *
 * Defines a provider-independent SMS interface so real providers can be
 * plugged in later without changing callers, and implements a MockSmsProvider
 * for safe development and automated testing (never sends real SMS messages).
 *
 * @module services/smsNotifier.service
 */

const config = require('../config/env');
const {
  recordDeliveryAttempt,
  sanitizeDestination,
  sanitizeErrorMessage
} = require('./notificationLog.service');

const defaultSleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  if (typeof timer.unref === 'function') timer.unref();
});

/**
 * Development/Testing Mock SMS Provider.
 * Records formatted messages in memory and logs masked recipients.
 */
class MockSmsProvider {
  constructor() {
    this.name = 'mock-sms-provider';
    this.sentMessages = [];
  }

  async send({ to, body, alertId }) {
    const masked = sanitizeDestination(to);
    const entry = {
      messageId: `mock-sms-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      provider: this.name,
      to: masked,
      alertId: String(alertId || ''),
      body,
      sentAt: new Date().toISOString()
    };
    this.sentMessages.push(entry);
    if (this.sentMessages.length > 500) {
      this.sentMessages.shift();
    }
    return entry;
  }

  clear() {
    this.sentMessages = [];
  }
}

const defaultMockProvider = new MockSmsProvider();

const formatAlertSmsBody = (alert) => {
  return `[NexusFlow ${String(alert.severity || 'warning').toUpperCase()}] ${alert.ruleName} on ${alert.deviceId}: ${alert.message} (val=${alert.triggeredValue})`;
};

/**
 * Sends an SMS notification to one recipient with retry handling.
 */
const deliverToSingleRecipient = async (alert, recipient, options = {}) => {
  const provider = options.provider || defaultMockProvider;
  const maxRetries = Number.isInteger(options.maxRetries)
    ? options.maxRetries
    : config.alertNotificationMaxRetries;
  const baseBackoffMs = Number.isFinite(options.baseBackoffMs) && options.baseBackoffMs > 0
    ? options.baseBackoffMs
    : config.alertNotificationBackoffMs;
  const sleep = typeof options.sleepFn === 'function' ? options.sleepFn : defaultSleep;

  const safeDest = sanitizeDestination(recipient);
  const body = formatAlertSmsBody(alert);
  const maxAttempts = maxRetries + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const receipt = await provider.send({
        to: recipient,
        body,
        alertId: alert._id || alert.id
      });

      await recordDeliveryAttempt({
        alertId: alert._id || alert.id,
        channel: 'sms',
        attempt,
        status: 'success',
        destination: safeDest
      });

      return { destination: safeDest, delivered: true, attempts: attempt, receipt };
    } catch (err) {
      const willRetry = attempt < maxAttempts;
      await recordDeliveryAttempt({
        alertId: alert._id || alert.id,
        channel: 'sms',
        attempt,
        status: willRetry ? 'retrying' : 'failed',
        destination: safeDest,
        errorMessage: sanitizeErrorMessage(err)
      });

      if (!willRetry) {
        return { destination: safeDest, delivered: false, attempts: attempt, receipt: null };
      }

      const delayMs = baseBackoffMs * (2 ** (attempt - 1));
      await sleep(delayMs);
    }
  }

  return { destination: safeDest, delivered: false, attempts: maxAttempts, receipt: null };
};

/**
 * Dispatches SMS alerts to configured recipients when SMS notifications are enabled.
 *
 * @param {object} alert
 * @param {object} [options={}]
 * @returns {Promise<{ enabled: boolean, configured: number, succeeded: number, failed: number, results: object[] }>}
 */
const sendSmsNotifications = async (alert, options = {}) => {
  const enabled = options.enabled !== undefined ? Boolean(options.enabled) : config.alertSmsEnabled;
  const recipients = Array.isArray(options.recipients) ? options.recipients : config.alertSmsRecipients;

  if (!enabled || !recipients || recipients.length === 0) {
    return { enabled, configured: 0, succeeded: 0, failed: 0, results: [] };
  }

  const results = await Promise.all(
    recipients.map((recipient) => deliverToSingleRecipient(alert, recipient, options))
  );

  const succeeded = results.filter((r) => r.delivered).length;
  const failed = results.length - succeeded;

  return {
    enabled,
    configured: results.length,
    succeeded,
    failed,
    results
  };
};

module.exports = {
  MockSmsProvider,
  defaultMockProvider,
  sendSmsNotifications,
  deliverToSingleRecipient,
  formatAlertSmsBody
};
