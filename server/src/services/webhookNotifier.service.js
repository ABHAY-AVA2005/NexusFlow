/**
 * Trusted Webhook Notification Service
 *
 * Dispatches alert notifications as JSON exclusively to trusted URLs
 * configured via environment variables (`ALERT_WEBHOOK_URLS`).
 * Implements request timeouts, exponential backoff retries, sanitized
 * logging, and injectable HTTP transport for deterministic testing.
 *
 * @module services/webhookNotifier.service
 */

const net = require('net');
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

const isPrivateOrMetadataHost = (hostname) => {
  const cleanHost = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!cleanHost) return true;

  if (
    cleanHost === 'localhost' ||
    cleanHost.endsWith('.localhost') ||
    cleanHost === 'metadata.google.internal' ||
    cleanHost === 'metadata'
  ) {
    return true;
  }

  const ipVersion = net.isIP(cleanHost);
  if (ipVersion === 4) {
    const parts = cleanHost.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  } else if (ipVersion === 6) {
    if (cleanHost === '::' || cleanHost === '::1') return true;
    if (cleanHost.startsWith('fe80:') || cleanHost.startsWith('fc') || cleanHost.startsWith('fd')) {
      return true;
    }
    if (cleanHost.startsWith('::ffff:')) {
      return isPrivateOrMetadataHost(cleanHost.slice(7));
    }
  }

  return false;
};

/**
 * Validates that a configured webhook destination uses http/https,
 * carries no embedded URL credentials, and does not target private/metadata hosts
 * unless explicitly permitted.
 *
 * @param {string} rawUrl
 * @param {object} [options={}]
 * @returns {URL|null}
 */
const parseTrustedWebhookUrl = (rawUrl, options = {}) => {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const allowPrivate = options.allowPrivate !== undefined
      ? Boolean(options.allowPrivate)
      : config.alertWebhookAllowPrivate;
    if (!allowPrivate && isPrivateOrMetadataHost(parsed.hostname)) {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
};

const isRetryableStatus = (status) => {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
};

const buildWebhookPayload = (alert) => ({
  event: 'alert.triggered',
  alertId: String(alert._id || alert.id),
  graphId: alert.graphId,
  ruleName: alert.ruleName,
  deviceId: alert.deviceId,
  deviceType: alert.deviceType,
  location: alert.location,
  severity: alert.severity,
  message: alert.message,
  triggeredField: alert.triggeredField,
  triggeredValue: alert.triggeredValue,
  threshold: alert.threshold,
  status: alert.status,
  telemetryId: alert.telemetryId,
  timestamp: alert.createdAt ? new Date(alert.createdAt).toISOString() : new Date().toISOString()
});

const defaultHttpClient = async (url, { body, timeoutMs }) => {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'NexusFlow-Alert-Webhook/1.0'
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal
    });
    return { ok: response.ok, status: response.status };
  } finally {
    clearTimeout(timeoutHandle);
  }
};

/**
 * Sends a single webhook notification with exponential backoff retries.
 */
const deliverToSingleWebhook = async (alert, targetUrl, options = {}) => {
  const parsedUrl = parseTrustedWebhookUrl(targetUrl, options);
  const safeDest = sanitizeDestination(targetUrl);

  if (!parsedUrl) {
    await recordDeliveryAttempt({
      alertId: alert._id || alert.id,
      channel: 'webhook',
      attempt: 1,
      status: 'failed',
      destination: safeDest || '[invalid-url]',
      errorMessage: 'Invalid or untrusted webhook URL configuration.'
    });
    return { destination: safeDest, delivered: false, attempts: 1, httpStatus: null };
  }

  const maxRetries = Number.isInteger(options.maxRetries)
    ? options.maxRetries
    : config.alertNotificationMaxRetries;
  const baseBackoffMs = Number.isFinite(options.baseBackoffMs) && options.baseBackoffMs > 0
    ? options.baseBackoffMs
    : config.alertNotificationBackoffMs;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : config.alertWebhookTimeoutMs;
  const httpClient = typeof options.httpClient === 'function' ? options.httpClient : defaultHttpClient;
  const sleep = typeof options.sleepFn === 'function' ? options.sleepFn : defaultSleep;

  const payload = buildWebhookPayload(alert);
  const maxAttempts = maxRetries + 1;
  let lastHttpStatus = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let httpStatus = null;
    let errorMsg = null;
    let retryable = false;

    try {
      const res = await httpClient(parsedUrl.toString(), { body: payload, timeoutMs });
      httpStatus = res && typeof res.status === 'number' ? res.status : null;
      lastHttpStatus = httpStatus;

      if (res && (res.ok || (httpStatus >= 200 && httpStatus < 300))) {
        await recordDeliveryAttempt({
          alertId: alert._id || alert.id,
          channel: 'webhook',
          attempt,
          status: 'success',
          httpStatus,
          destination: safeDest
        });
        return { destination: safeDest, delivered: true, attempts: attempt, httpStatus };
      }

      retryable = httpStatus !== null && isRetryableStatus(httpStatus);
      errorMsg = `Webhook responded with HTTP ${httpStatus ?? 'unknown'}`;
    } catch (err) {
      retryable = true;
      errorMsg = err && err.name === 'AbortError'
        ? `Webhook request timed out after ${timeoutMs}ms`
        : sanitizeErrorMessage(err);
    }

    const willRetry = retryable && attempt < maxAttempts;

    await recordDeliveryAttempt({
      alertId: alert._id || alert.id,
      channel: 'webhook',
      attempt,
      status: willRetry ? 'retrying' : 'failed',
      httpStatus,
      destination: safeDest,
      errorMessage: errorMsg
    });

    if (!willRetry) {
      return { destination: safeDest, delivered: false, attempts: attempt, httpStatus: lastHttpStatus };
    }

    const delayMs = baseBackoffMs * (2 ** (attempt - 1));
    await sleep(delayMs);
  }

  return { destination: safeDest, delivered: false, attempts: maxAttempts, httpStatus: lastHttpStatus };
};

/**
 * Dispatches an alert to all configured trusted webhook URLs.
 *
 * @param {object} alert - Persisted alert document.
 * @param {object} [options={}] - Injectable overrides for testing.
 * @returns {Promise<{ configured: number, succeeded: number, failed: number, results: object[] }>}
 */
const sendWebhookNotifications = async (alert, options = {}) => {
  const urls = Array.isArray(options.webhookUrls)
    ? options.webhookUrls
    : config.alertWebhookUrls;

  if (!urls || urls.length === 0) {
    return { configured: 0, succeeded: 0, failed: 0, results: [] };
  }

  const results = await Promise.all(
    urls.map((url) => deliverToSingleWebhook(alert, url, options))
  );

  const succeeded = results.filter((r) => r.delivered).length;
  const failed = results.length - succeeded;

  return {
    configured: results.length,
    succeeded,
    failed,
    results
  };
};

module.exports = {
  sendWebhookNotifications,
  deliverToSingleWebhook,
  parseTrustedWebhookUrl,
  buildWebhookPayload
};
