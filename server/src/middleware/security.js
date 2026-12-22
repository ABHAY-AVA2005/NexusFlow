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
const User = require('../models/user.model');
const {
  verifyJwt,
  parseCookies,
  authenticateDeviceKey,
  isTelemetryPayloadAllowedForScope
} = require('../services/auth.service');
const { createRateLimitStore } = require('../services/rateLimitStore.service');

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

  const trustProxyEnabled = Boolean(
    req.app && typeof req.app.get === 'function' && req.app.get('trust proxy')
  );
  const isHttps = req.secure || (trustProxyEnabled && req.headers['x-forwarded-proto'] === 'https');
  if (config.nodeEnv === 'production' && isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
};

/**
 * Creates a bounded fixed-window rate limiter middleware backed by Redis (when
 * `REDIS_ENABLED=true`) or the in-memory store (default single-instance mode).
 *
 * Uses a distinct `keyPrefix` per limiter so endpoints do not collide on IP keys.
 * Under `fail-closed` (mandatory in production when Redis is enabled), store
 * failures or Redis OOM return HTTP 503 `RATE_LIMIT_UNAVAILABLE`.
 *
 * @param {object} [options={}]
 * @param {number} [options.windowMs=60000]
 * @param {number} [options.maxRequests=300]
 * @param {number} [options.maxEntries=10000]
 * @param {string} [options.keyPrefix='http:default:']
 * @param {object} [options.store] - Optional injected store for deterministic testing.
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
  const keyPrefix = typeof options.keyPrefix === 'string' && options.keyPrefix.trim()
    ? options.keyPrefix.trim()
    : 'http:default:';
  const skip = typeof options.skip === 'function' ? options.skip : null;
  const ownsStore = !options.store;
  const store = options.store || createRateLimitStore({
    maxEntries,
    sweepIntervalMs: Math.min(windowMs, 60000)
  });

  const applyResult = (res, next, result) => {
    if (result.unavailable) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds || 5));
      return res.status(503).json({
        status: 'error',
        code: result.code || 'RATE_LIMIT_UNAVAILABLE',
        message: 'Rate limit service temporarily unavailable. Please retry shortly.'
      });
    }

    res.setHeader('RateLimit-Limit', String(maxRequests));
    res.setHeader('RateLimit-Remaining', String(result.remaining));
    res.setHeader('RateLimit-Reset', String(result.resetSeconds));

    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      return res.status(429).json({
        status: 'error',
        message: 'Too many requests. Please retry later.'
      });
    }

    return next();
  };

  const middleware = (req, res, next) => {
    if (skip && skip(req)) {
      return next();
    }

    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${keyPrefix}${clientIp}`;
    const outcome = store.consume(key, windowMs, maxRequests);

    if (outcome && typeof outcome.then === 'function') {
      return outcome
        .then((result) => applyResult(res, next, result))
        .catch(() => {
          res.setHeader('Retry-After', '5');
          return res.status(503).json({
            status: 'error',
            code: 'RATE_LIMIT_UNAVAILABLE',
            message: 'Rate limit service temporarily unavailable. Please retry shortly.'
          });
        });
    }

    return applyResult(res, next, outcome);
  };

  middleware.stop = () => {
    if (ownsStore && typeof store.stop === 'function') {
      store.stop();
    }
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

const extractBearerJwt = (headers = {}) => {
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && match[1]) {
      const token = match[1].trim();
      // Device keys use the nf_dev_ prefix; JWTs contain two dots
      if (!token.startsWith('nf_dev_') && token.split('.').length === 3) {
        return token;
      }
    }
  }
  return '';
};

const extractExplicitApiKey = (headers = {}) => {
  const direct = headers['x-api-key'];
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match && match[1]) {
      const token = match[1].trim();
      if (token.startsWith('nf_dev_') || token.split('.').length !== 3) {
        return token;
      }
    }
  }
  return '';
};

const resolvePrincipalFromCredentials = async ({ jwtToken, cookieToken, apiKey, jwtSecret, expectedLegacyApiKey }) => {
  // Explicit credentials (Authorization: Bearer <jwt>, X-API-Key, or Bearer <apiKey>)
  // always take precedence over passive browser cookies.
  if (jwtToken) {
    const claims = verifyJwt(jwtToken, { secret: jwtSecret });
    if (!claims || !claims.sub) {
      return { error: 'Unauthorized: invalid or expired authentication token.' };
    }

    const user = await User.findById(claims.sub).lean();
    if (!user || !user.active) {
      return { error: 'Unauthorized: user account is inactive or no longer exists.' };
    }

    const currentTokenVersion = Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0;
    const claimTokenVersion = claims.tv === undefined
      ? 0
      : (Number.isInteger(claims.tv) ? claims.tv : -1);
    if (claimTokenVersion !== currentTokenVersion) {
      return { error: 'Unauthorized: authentication token has been revoked.' };
    }

    return {
      principal: {
        authenticated: true,
        type: 'user',
        userId: String(user._id),
        username: user.username,
        email: user.email,
        role: user.role,
        tokenVersion: currentTokenVersion,
        user: {
          id: String(user._id),
          username: user.username,
          email: user.email,
          role: user.role,
          active: user.active
        }
      }
    };
  }

  if (apiKey) {
    if (expectedLegacyApiKey && safeCompareSecret(apiKey, expectedLegacyApiKey)) {
      return {
        principal: {
          authenticated: true,
          type: 'legacyApiKey',
          role: 'admin',
          name: 'Legacy Shared API Key'
        }
      };
    }

    if (apiKey.startsWith('nf_dev_')) {
      const devicePrincipal = await authenticateDeviceKey(apiKey);
      if (!devicePrincipal) {
        return { error: 'Unauthorized: invalid, revoked, or expired device API key.' };
      }
      return { principal: devicePrincipal };
    }

    return { error: 'Unauthorized: invalid API key.' };
  }

  if (cookieToken) {
    const claims = verifyJwt(cookieToken, { secret: jwtSecret });
    if (!claims || !claims.sub) {
      return { error: 'Unauthorized: invalid or expired authentication token.' };
    }

    const user = await User.findById(claims.sub).lean();
    if (!user || !user.active) {
      return { error: 'Unauthorized: user account is inactive or no longer exists.' };
    }

    const currentTokenVersion = Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0;
    const claimTokenVersion = claims.tv === undefined
      ? 0
      : (Number.isInteger(claims.tv) ? claims.tv : -1);
    if (claimTokenVersion !== currentTokenVersion) {
      return { error: 'Unauthorized: authentication token has been revoked.' };
    }

    return {
      principal: {
        authenticated: true,
        type: 'user',
        userId: String(user._id),
        username: user.username,
        email: user.email,
        role: user.role,
        tokenVersion: currentTokenVersion,
        user: {
          id: String(user._id),
          username: user.username,
          email: user.email,
          role: user.role,
          active: user.active
        }
      }
    };
  }

  return { principal: null };
};

/**
 * Authenticates incoming HTTP requests using:
 *  1. HttpOnly JWT cookie or Authorization: Bearer <jwt>
 *  2. Device-scoped API key (X-API-Key or Bearer nf_dev_...)
 *  3. Legacy shared API_KEY (when configured)
 *
 * Rejects invalid credentials with 401 unconditionally.
 * Allows unauthenticated access only when auth is not required (dev/test open mode)
 * unless `options.required === true`.
 */
const isEffectiveAuthRequired = () => {
  return (process.env.NODE_ENV || config.nodeEnv) === 'production' || Boolean(config.authRequired);
};

const authenticateRequest = (options = {}) => {
  const isRequiredFn = typeof options.isRequired === 'function'
    ? options.isRequired
    : () => (options.required !== undefined ? Boolean(options.required) : isEffectiveAuthRequired());

  const getJwtSecretFn = typeof options.getJwtSecret === 'function' ? options.getJwtSecret : undefined;
  const getLegacyKeyFn = typeof options.getApiKey === 'function'
    ? options.getApiKey
    : () => config.apiKey;

  return async (req, res, next) => {
    if (req.method === 'OPTIONS') {
      return next();
    }

    try {
      const cookies = parseCookies(req.headers.cookie || '');
      const cookieToken = cookies[config.authCookieName] || '';
      const jwtToken = extractBearerJwt(req.headers);
      const apiKey = extractExplicitApiKey(req.headers);

      const { principal, error } = await resolvePrincipalFromCredentials({
        jwtToken,
        cookieToken,
        apiKey,
        jwtSecret: getJwtSecretFn ? getJwtSecretFn() : undefined,
        expectedLegacyApiKey: getLegacyKeyFn()
      });

      if (error) {
        if (options.allowInvalidAsAnonymous) {
          req.auth = { authenticated: false, type: 'anonymous', role: 'anonymous' };
          return next();
        }
        return res.status(401).json({
          status: 'error',
          message: error
        });
      }

      if (principal) {
        req.auth = principal;
        return next();
      }

      if (isRequiredFn(req)) {
        return res.status(401).json({
          status: 'error',
          message: 'Unauthorized: authentication required.'
        });
      }

      req.auth = {
        authenticated: false,
        type: 'anonymous',
        role: 'anonymous'
      };
      return next();
    } catch (err) {
      return next(err);
    }
  };
};

/**
 * Enforces RBAC role membership on authenticated requests.
 * When auth is disabled (anonymous in open dev/test mode), allows pass-through
 * unless `req.auth.authenticated` is true or `config.authRequired` is true.
 */
const requireRoles = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.auth || !req.auth.authenticated) {
      if (isEffectiveAuthRequired()) {
        return res.status(401).json({
          status: 'error',
          message: 'Unauthorized: authentication required.'
        });
      }
      return next();
    }

    if (!allowedRoles.includes(req.auth.role)) {
      return res.status(403).json({
        status: 'error',
        message: 'Forbidden: insufficient permissions for this operation.'
      });
    }

    return next();
  };
};

/**
 * Enforces device-key scope boundaries on single and bulk telemetry payloads.
 */
const enforceDeviceKeyScope = (req, res, next) => {
  if (!req.auth || req.auth.type !== 'deviceKey') {
    return next();
  }

  if (req.sanitizedTelemetry) {
    const check = isTelemetryPayloadAllowedForScope(req.auth.scope, req.sanitizedTelemetry);
    if (!check.allowed) {
      return res.status(403).json({
        status: 'error',
        message: check.reason
      });
    }
  }

  if (Array.isArray(req.sanitizedTelemetryBatch)) {
    for (let i = 0; i < req.sanitizedTelemetryBatch.length; i += 1) {
      const check = isTelemetryPayloadAllowedForScope(req.auth.scope, req.sanitizedTelemetryBatch[i]);
      if (!check.allowed) {
        return res.status(403).json({
          status: 'error',
          message: `Record at index ${i}: ${check.reason}`
        });
      }
    }
  }

  return next();
};

/**
 * Authenticates Socket.IO handshakes via JWT (cookie/auth.token/Bearer) or API key (auth.apiKey/X-API-Key).
 */
const authenticateSocket = async (socket, options = {}) => {
  const headers = socket?.handshake?.headers || {};
  const cookies = parseCookies(headers.cookie || '');
  const cookieToken = cookies[config.authCookieName] || '';

  const authToken = typeof socket?.handshake?.auth?.token === 'string'
    ? socket.handshake.auth.token.trim()
    : '';
  const bearerJwt = extractBearerJwt(headers);
  const jwtToken = authToken || bearerJwt;

  const authKey = typeof socket?.handshake?.auth?.apiKey === 'string'
    ? socket.handshake.auth.apiKey.trim()
    : '';
  const headerKey = extractExplicitApiKey(headers);
  const apiKey = authKey || headerKey;

  const expectedLegacyApiKey = options.expectedLegacyApiKey !== undefined
    ? options.expectedLegacyApiKey
    : config.apiKey;
  const authRequired = options.authRequired !== undefined
    ? Boolean(options.authRequired)
    : isEffectiveAuthRequired();

  const { principal, error } = await resolvePrincipalFromCredentials({
    jwtToken,
    cookieToken,
    apiKey,
    jwtSecret: options.jwtSecret,
    expectedLegacyApiKey
  });

  if (error) {
    return { ok: false, error };
  }

  if (principal) {
    return { ok: true, principal };
  }

  if (authRequired) {
    return { ok: false, error: 'Unauthorized: authentication required.' };
  }

  return {
    ok: true,
    principal: {
      authenticated: false,
      type: 'anonymous',
      role: 'anonymous'
    }
  };
};

module.exports = {
  securityHeaders,
  createRateLimiter,
  createApiKeyAuth,
  isAuthorizedSocket,
  safeCompareSecret,
  authenticateRequest,
  requireRoles,
  enforceDeviceKeyScope,
  authenticateSocket
};
