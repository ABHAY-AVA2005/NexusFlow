/**
 * Security Middleware Suite
 *
 * Provides HTTP security headers, bounded in-memory rate limiting,
 * and optional constant-time API key authentication for REST & Socket.IO.
 *
 * @module middleware/security
 */

const crypto = require('crypto');
const config = require('../config/env');

/**
 * Constant-time secret comparison using SHA-256 digests so comparison time
 * never leaks secret length or prefix bytes.
 *
 * @param {string} provided
 * @param {string} expected
 * @returns {boolean}
 */
const safeCompareSecret = (provided, expected) => {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) {
    return false;
  }
  const providedDigest = crypto.createHash('sha256').update(provided).digest();
  const expectedDigest = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
};

/**
 * Applies standard HTTP security headers to API responses.
 */
const securityHeaders = (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");

  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  if (config.nodeEnv === 'production' && isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
};

/**
 * Creates a bounded fixed-window in-memory rate limiter middleware.
 *
 * @param {object} [options={}]
 * @param {number} [options.windowMs=60000]
 * @param {number} [options.maxRequests=300]
 * @param {number} [options.maxEntries=10000]
 * @param {Function} [options.skip]
 */
const createRateLimiter = (options = {}) => {
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0
    ? options.windowMs
    : config.rateLimitWindowMs;
  const maxRequests = Number.isFinite(options.maxRequests) && options.maxRequests > 0
    ? options.maxRequests
    : config.rateLimitMaxRequests;
  const maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : 10000;
  const skip = typeof options.skip === 'function' ? options.skip : null;

  const buckets = new Map();

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }, Math.min(windowMs, 60000));

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  const middleware = (req, res, next) => {
    if (skip && skip(req)) {
      return next();
    }

    const now = Date.now();
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${clientIp}`;

    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      if (!entry && buckets.size >= maxEntries) {
        // Evict oldest entry to guarantee bounded memory
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) {
          buckets.delete(oldestKey);
        }
      }
      entry = {
        count: 0,
        resetAt: now + windowMs
      };
      buckets.set(key, entry);
    }

    entry.count += 1;

    const remaining = Math.max(0, maxRequests - entry.count);
    const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    res.setHeader('RateLimit-Limit', String(maxRequests));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetSeconds));

    if (entry.count > maxRequests) {
      res.setHeader('Retry-After', String(resetSeconds));
      return res.status(429).json({
        status: 'error',
        message: 'Too many requests. Please retry later.'
      });
    }

    return next();
  };

  middleware.stop = () => {
    clearInterval(cleanupTimer);
    buckets.clear();
  };

  return middleware;
};

/**
 * Extracts an API key from `X-API-Key` or `Authorization: Bearer <token>`.
 */
const extractApiKeyFromHeaders = (headers = {}) => {
  const direct = headers['x-api-key'];
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }

  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && match[1]) {
      return match[1].trim();
    }
  }

  return '';
};

/**
 * Optional API key enforcement middleware.
 * When `API_KEY` is unset/empty, all requests pass through (backwards-compatible default).
 * When `API_KEY` is configured, requires a matching `X-API-Key` or `Bearer` token.
 */
const createApiKeyAuth = (options = {}) => {
  const getExpectedKey = typeof options.getApiKey === 'function'
    ? options.getApiKey
    : () => config.apiKey;

  return (req, res, next) => {
    const expectedKey = getExpectedKey();
    if (!expectedKey) {
      return next();
    }

    if (req.method === 'OPTIONS') {
      return next();
    }

    const providedKey = extractApiKeyFromHeaders(req.headers);
    if (!safeCompareSecret(providedKey, expectedKey)) {
      return res.status(401).json({
        status: 'error',
        message: 'Unauthorized: valid API key required.'
      });
    }

    return next();
  };
};

/**
 * Validates Socket.IO handshake credentials when `API_KEY` is configured.
 */
const isAuthorizedSocket = (socket, expectedKey = config.apiKey) => {
  if (!expectedKey) return true;
  const authKey = typeof socket?.handshake?.auth?.apiKey === 'string'
    ? socket.handshake.auth.apiKey.trim()
    : '';
  const headerKey = extractApiKeyFromHeaders(socket?.handshake?.headers || {});
  const provided = authKey || headerKey;
  return safeCompareSecret(provided, expectedKey);
};

module.exports = {
  securityHeaders,
  createRateLimiter,
  createApiKeyAuth,
  isAuthorizedSocket,
  safeCompareSecret
};
