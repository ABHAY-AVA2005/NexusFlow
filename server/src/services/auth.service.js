/**
 * Authentication, Password Hashing, JWT, and Device Key Service
 *
 * Uses Node.js built-in crypto primitives (scrypt, SHA-256, HMAC-SHA256,
 * timingSafeEqual) so password hashing and JWT verification carry zero
 * third-party dependency overhead.
 *
 * @module services/auth.service
 */

const crypto = require('crypto');
const config = require('../config/env');
const User = require('../models/user.model');
const DeviceKey = require('../models/deviceKey.model');

const SCRYPT_KEY_LEN = 64;
const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 128;

let _ephemeralDevSecret = null;

const getJwtSecret = (overrideSecret) => {
  const effectiveEnv = process.env.NODE_ENV || config.nodeEnv;
  const candidate = (typeof overrideSecret === 'string' && overrideSecret.trim())
    ? overrideSecret.trim()
    : config.jwtSecret;

  if (effectiveEnv === 'production') {
    if (!candidate || candidate.length < 32) {
      throw new Error('JWT_SECRET must be at least 32 characters when NODE_ENV is production.');
    }
    return candidate;
  }

  if (candidate) {
    return candidate;
  }
  if (!_ephemeralDevSecret) {
    _ephemeralDevSecret = crypto.randomBytes(32).toString('hex');
  }
  return _ephemeralDevSecret;
};

const base64UrlEncode = (input) => {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64url');
};

const base64UrlDecode = (str) => {
  return Buffer.from(String(str), 'base64url').toString('utf8');
};

/**
 * Hashes a plaintext password using scrypt and a random 16-byte salt.
 *
 * @param {string} password
 * @returns {Promise<string>}
 */
const hashPassword = async (password) => {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LEN || password.length > MAX_PASSWORD_LEN) {
    throw new Error(`Password must be between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`);
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = await new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEY_LEN, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });

  return `scrypt$${salt}$${derivedKey.toString('hex')}`;
};

/**
 * Verifies a plaintext password against a stored scrypt hash in constant time.
 *
 * @param {string} password
 * @param {string} storedHash
 * @returns {Promise<boolean>}
 */
const verifyPassword = async (password, storedHash) => {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }

  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }

  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) {
    return false;
  }

  let expectedBuf;
  try {
    expectedBuf = Buffer.from(expectedHex, 'hex');
  } catch (_) {
    return false;
  }

  if (expectedBuf.length !== SCRYPT_KEY_LEN) {
    return false;
  }

  const derivedKey = await new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEY_LEN, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });

  return crypto.timingSafeEqual(derivedKey, expectedBuf);
};

/**
 * Signs an HS256 JWT.
 *
 * @param {object} payload
 * @param {object} [options={}]
 * @returns {string}
 */
const signJwt = (payload, options = {}) => {
  const secret = getJwtSecret(options.secret);
  const expiresInSeconds = Number.isFinite(options.expiresInSeconds)
    ? Math.floor(options.expiresInSeconds)
    : config.jwtExpiresInSeconds;

  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    iat: nowSec,
    exp: nowSec + expiresInSeconds
  };

  const encodedHeader = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64url');

  return `${signingInput}.${signature}`;
};

/**
 * Verifies an HS256 JWT and returns decoded claims, or null if invalid/expired.
 *
 * @param {string} token
 * @param {object} [options={}]
 * @returns {object|null}
 */
const verifyJwt = (token, options = {}) => {
  if (typeof token !== 'string' || !token.trim()) {
    return null;
  }

  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    return null;
  }

  const [encodedHeader, encodedPayload, providedSig] = parts;
  if (!encodedHeader || !encodedPayload || !providedSig) {
    return null;
  }

  let header;
  let claims;
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader));
    claims = JSON.parse(base64UrlDecode(encodedPayload));
  } catch (_) {
    return null;
  }

  if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') {
    return null;
  }

  let secret;
  try {
    secret = getJwtSecret(options.secret);
  } catch (_) {
    return null;
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest();

  let providedSigBuf;
  try {
    providedSigBuf = Buffer.from(providedSig, 'base64url');
  } catch (_) {
    return null;
  }

  if (expectedSig.length !== providedSigBuf.length) {
    return null;
  }

  if (!crypto.timingSafeEqual(expectedSig, providedSigBuf)) {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof claims.exp === 'number' && nowSec >= claims.exp) {
    return null;
  }
  if (typeof claims.nbf === 'number' && nowSec < claims.nbf) {
    return null;
  }

  return claims;
};

/**
 * Parses an HTTP Cookie header string into a key-value map.
 *
 * @param {string} cookieHeader
 * @returns {Record<string, string>}
 */
const parseCookies = (cookieHeader) => {
  const cookies = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) {
    return cookies;
  }

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const rawVal = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch (_) {
      cookies[key] = rawVal;
    }
  }
  return cookies;
};

/**
 * Hashes a raw device API key using SHA-256.
 *
 * @param {string} rawKey
 * @returns {string}
 */
const hashDeviceApiKey = (rawKey) => {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
};

/**
 * Generates a new device-scoped API key pair (raw key returned once + SHA-256 hash stored).
 *
 * @returns {{ keyId: string, rawKey: string, keyPrefix: string, keyHash: string }}
 */
const generateDeviceApiKey = () => {
  const keyId = `dk_${crypto.randomBytes(6).toString('hex')}`;
  const rawKey = `nf_dev_${crypto.randomBytes(24).toString('base64url')}`;
  const keyPrefix = rawKey.slice(0, 15);
  const keyHash = hashDeviceApiKey(rawKey);

  return {
    keyId,
    rawKey,
    keyPrefix,
    keyHash
  };
};

/**
 * Authenticates a raw device API key against active, non-expired DeviceKey documents.
 *
 * @param {string} rawKey
 * @returns {Promise<object|null>}
 */
const authenticateDeviceKey = async (rawKey) => {
  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    return null;
  }

  const keyHash = hashDeviceApiKey(rawKey.trim());
  const doc = await DeviceKey.findOne({ keyHash, active: true }).lean();
  if (!doc) {
    return null;
  }

  if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now()) {
    return null;
  }

  // Non-blocking audit update
  DeviceKey.updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});

  return {
    authenticated: true,
    type: 'deviceKey',
    role: 'device',
    keyId: doc.keyId,
    name: doc.name,
    scope: {
      deviceId: doc.scope?.deviceId || 'all',
      deviceType: doc.scope?.deviceType || 'all',
      location: doc.scope?.location || 'all'
    },
    permissions: Array.isArray(doc.permissions) ? doc.permissions : ['telemetry:ingest']
  };
};

/**
 * Checks whether a telemetry payload matches a device key's scope restrictions.
 *
 * @param {object} scope
 * @param {object} payload - Raw or sanitized telemetry record.
 * @returns {{ allowed: boolean, reason?: string }}
 */
const isTelemetryPayloadAllowedForScope = (scope, payload) => {
  if (!scope || typeof scope !== 'object') {
    return { allowed: true };
  }

  const deviceId = payload?.metadata?.deviceId ?? payload?.deviceId;
  const deviceType = payload?.metadata?.deviceType ?? payload?.deviceType;
  const location = payload?.metadata?.location ?? payload?.location;

  if (scope.deviceId && scope.deviceId !== 'all' && deviceId !== scope.deviceId) {
    return {
      allowed: false,
      reason: `Device API key is scoped to deviceId "${scope.deviceId}" and cannot ingest for "${deviceId}".`
    };
  }

  if (scope.deviceType && scope.deviceType !== 'all' && deviceType !== scope.deviceType) {
    return {
      allowed: false,
      reason: `Device API key is scoped to deviceType "${scope.deviceType}" and cannot ingest for "${deviceType}".`
    };
  }

  if (scope.location && scope.location !== 'all' && location !== scope.location) {
    return {
      allowed: false,
      reason: `Device API key is scoped to location "${scope.location}" and cannot ingest for "${location}".`
    };
  }

  return { allowed: true };
};

/**
 * Bootstraps an initial admin account from ADMIN_EMAIL / ADMIN_PASSWORD if no active admin exists.
 *
 * @returns {Promise<{ created: boolean, skippedReason?: string, email?: string }>}
 */
const bootstrapAdminUser = async () => {
  if (!config.adminEmail || !config.adminPassword) {
    return { created: false, skippedReason: 'env_not_configured' };
  }

  const existingAdmin = await User.exists({ role: 'admin', active: true });
  if (existingAdmin) {
    return { created: false, skippedReason: 'admin_exists' };
  }

  const existingEmail = await User.findOne({ email: config.adminEmail }).lean();
  if (existingEmail) {
    return { created: false, skippedReason: 'email_exists' };
  }

  const targetUsername = config.adminUsername || 'admin';
  const existingUsername = await User.findOne({ username: targetUsername }).lean();
  if (existingUsername) {
    console.warn(`[Auth] Admin bootstrap skipped: username "${targetUsername}" is already taken.`);
    return { created: false, skippedReason: 'username_exists' };
  }

  const passwordHash = await hashPassword(config.adminPassword);
  try {
    const created = await User.create({
      username: targetUsername,
      email: config.adminEmail,
      passwordHash,
      role: 'admin',
      active: true
    });

    console.log(`[Auth] Bootstrapped initial admin user: ${created.email}`);
    return { created: true, email: created.email };
  } catch (err) {
    if (err && err.code === 11000) {
      console.warn('[Auth] Admin bootstrap skipped due to duplicate account conflict.');
      return { created: false, skippedReason: 'duplicate_conflict' };
    }
    throw err;
  }
};

module.exports = {
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  parseCookies,
  hashDeviceApiKey,
  generateDeviceApiKey,
  authenticateDeviceKey,
  isTelemetryPayloadAllowedForScope,
  bootstrapAdminUser,
  getJwtSecret
};
