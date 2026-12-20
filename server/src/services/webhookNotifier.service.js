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

const dns = require('dns');
const http = require('http');
const https = require('https');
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

const parseIpv4Octets = (addr) => {
  const parts = String(addr || '').split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return octets;
};

const isPrivateIpv4 = (a, b) => {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a >= 224) return true; // Multicast & reserved
  return false;
};

const expandIpv6Hextets = (addr) => {
  let clean = String(addr || '').toLowerCase();
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }

  // Handle trailing dotted-quad IPv4 syntax (e.g. ::ffff:169.254.169.254)
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(clean.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment) => {
    if (!segment) return [];
    const groups = segment.split(':');
    const values = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      values.push(parseInt(g, 16));
    }
    return values;
  };

  let hextets;
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]);
    const right = parseGroups(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    hextets = parseGroups(clean);
    if (!hextets || hextets.length !== 8) return null;
  }

  return hextets;
};

const isPrivateIpv6 = (addr) => {
  const h = expandIpv6Hextets(addr);
  if (!h) return true;

  // Unspecified (::) and loopback (::1)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0) {
    if (h[7] === 0 || h[7] === 1) return true;
  }

  // IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::/96)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0xffff || h[5] === 0)) {
    return isPrivateIpv4(h[6] >> 8, h[6] & 0xff);
  }

  // NAT64 well-known prefix (64:ff9b::/96)
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isPrivateIpv4(h[6] >> 8, h[6] & 0xff);
  }

  // 6to4 (2002::/16) embedding IPv4 address
  if (h[0] === 0x2002) {
    return isPrivateIpv4(h[1] >> 8, h[1] & 0xff);
  }

  // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
};

const isPrivateOrMetadataHost = (hostname) => {
  const withoutBrackets = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zoneIdx = withoutBrackets.indexOf('%');
  const withoutZone = zoneIdx === -1 ? withoutBrackets : withoutBrackets.slice(0, zoneIdx);
  const cleanHost = withoutZone.replace(/\.+$/, '');
  if (!cleanHost) return true;

  if (
    cleanHost === 'localhost' ||
    cleanHost.endsWith('.localhost') ||
    cleanHost === 'metadata.google.internal' ||
    cleanHost === 'metadata' ||
    cleanHost === 'metadata.internal'
  ) {
    return true;
  }

  const ipVersion = net.isIP(cleanHost);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(cleanHost);
    return !octets || isPrivateIpv4(octets[0], octets[1]);
  }
  if (ipVersion === 6) {
    return isPrivateIpv6(cleanHost);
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

/**
 * Validates a webhook URL including DNS resolution so domain names resolving
 * to loopback, private, link-local, or cloud metadata addresses are blocked.
 * Returns a pinned IP address to prevent DNS rebinding (TOCTOU) during connect.
 *
 * @param {string} rawUrl
 * @param {object} [options={}]
 * @returns {Promise<{ ok: boolean, url?: URL, pinnedAddress?: { address: string, family: number }|null, reason?: string }>}
 */
const resolveAndValidateWebhookUrl = async (rawUrl, options = {}) => {
  const parsed = parseTrustedWebhookUrl(rawUrl, options);
  if (!parsed) {
    return { ok: false, reason: 'Invalid or untrusted webhook URL configuration.' };
  }

  const allowPrivate = options.allowPrivate !== undefined
    ? Boolean(options.allowPrivate)
    : config.alertWebhookAllowPrivate;

  if (allowPrivate) {
    return { ok: true, url: parsed, pinnedAddress: null };
  }

  const rawHostname = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const literalFamily = net.isIP(rawHostname);
  if (literalFamily !== 0) {
    if (isPrivateOrMetadataHost(rawHostname)) {
      return { ok: false, reason: 'Webhook target resolves to a blocked private or metadata IP address.' };
    }
    return {
      ok: true,
      url: parsed,
      pinnedAddress: { address: rawHostname, family: literalFamily }
    };
  }

  const lookupFn = typeof options.dnsLookup === 'function'
    ? options.dnsLookup
    : (host, opts) => dns.promises.lookup(host, opts);

  let records;
  try {
    records = await lookupFn(rawHostname, { all: true, verbatim: true });
  } catch (_) {
    return { ok: false, reason: 'Unable to resolve webhook hostname.' };
  }

  const list = Array.isArray(records) ? records : (records ? [records] : []);
  if (list.length === 0) {
    return { ok: false, reason: 'Webhook hostname resolved to no IP addresses.' };
  }

  for (const record of list) {
    const addr = record && typeof record.address === 'string' ? record.address : '';
    if (!addr || net.isIP(addr) === 0 || isPrivateOrMetadataHost(addr)) {
      return {
        ok: false,
        reason: 'Webhook hostname resolved to a blocked private, loopback, link-local, or metadata address.'
      };
    }
  }

  const chosen = list[0];
  return {
    ok: true,
    url: parsed,
    pinnedAddress: {
      address: chosen.address,
      family: chosen.family || net.isIP(chosen.address)
    }
  };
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

const defaultHttpClient = async (url, { body, timeoutMs, pinnedAddress = null }) => {
  const parsed = new URL(url);
  const transport = parsed.protocol === 'https:' ? https : http;
  const serialized = JSON.stringify(body);
  const rawHostname = parsed.hostname.replace(/^\[|\]$/g, '');

  const reqOptions = {
    protocol: parsed.protocol,
    hostname: rawHostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: `${parsed.pathname}${parsed.search}`,
    method: 'POST',
    headers: {
      Host: parsed.host,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(serialized),
      'User-Agent': 'NexusFlow-Alert-Webhook/1.0'
    }
  };

  if (parsed.protocol === 'https:' && net.isIP(rawHostname) === 0) {
    reqOptions.servername = rawHostname;
  }

  if (pinnedAddress && pinnedAddress.address) {
    const pinnedFamily = pinnedAddress.family || net.isIP(pinnedAddress.address);
    reqOptions.lookup = (_hostname, lookupOpts, callback) => {
      if (lookupOpts && lookupOpts.all) {
        callback(null, [{ address: pinnedAddress.address, family: pinnedFamily }]);
        return;
      }
      callback(null, pinnedAddress.address, pinnedFamily);
    };
  }

  return new Promise((resolve, reject) => {
    const req = transport.request(reqOptions, (response) => {
      const status = response.statusCode || 0;
      response.resume();

      // Reject redirects to prevent open-redirect SSRF bypass (matches fetch redirect: 'error')
      if (status >= 300 && status < 400) {
        reject(new Error(`Webhook redirect blocked (HTTP ${status})`));
        return;
      }

      resolve({
        ok: status >= 200 && status < 300,
        status
      });
    });

    req.setTimeout(timeoutMs, () => {
      const abortErr = new Error(`Webhook request timed out after ${timeoutMs}ms`);
      abortErr.name = 'AbortError';
      req.destroy(abortErr);
    });

    req.on('error', reject);
    req.write(serialized);
    req.end();
  });
};

/**
 * Sends a single webhook notification with exponential backoff retries.
 */
const deliverToSingleWebhook = async (alert, targetUrl, options = {}) => {
  const safeDest = sanitizeDestination(targetUrl);
  const usingCustomHttpClient = typeof options.httpClient === 'function';
  const hasCustomDnsLookup = typeof options.dnsLookup === 'function';

  let parsedUrl;
  let pinnedAddress = null;

  if (!usingCustomHttpClient || hasCustomDnsLookup) {
    const validation = await resolveAndValidateWebhookUrl(targetUrl, options);
    if (!validation.ok) {
      await recordDeliveryAttempt({
        alertId: alert._id || alert.id,
        channel: 'webhook',
        attempt: 1,
        status: 'failed',
        destination: safeDest || '[invalid-url]',
        errorMessage: validation.reason
      });
      return { destination: safeDest, delivered: false, attempts: 1, httpStatus: null };
    }
    parsedUrl = validation.url;
    pinnedAddress = validation.pinnedAddress;
  } else {
    parsedUrl = parseTrustedWebhookUrl(targetUrl, options);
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
  const httpClient = usingCustomHttpClient ? options.httpClient : defaultHttpClient;
  const sleep = typeof options.sleepFn === 'function' ? options.sleepFn : defaultSleep;

  const payload = buildWebhookPayload(alert);
  const maxAttempts = maxRetries + 1;
  let lastHttpStatus = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let httpStatus = null;
    let errorMsg = null;
    let retryable = false;

    try {
      const res = await httpClient(parsedUrl.toString(), { body: payload, timeoutMs, pinnedAddress });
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
  resolveAndValidateWebhookUrl,
  isPrivateOrMetadataHost,
  buildWebhookPayload
};
