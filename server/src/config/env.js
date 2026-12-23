const dotenv = require('dotenv');
const path = require('path');
const net = require('net');

// Load environment variables from .env located in the server root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const TRUST_PROXY_PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);
const WEAK_SECRET_SUBSTRINGS = [
  'changeme',
  'change-me',
  'replace-with',
  'replace_with',
  'your-jwt-secret',
  'your_secret',
  'default-secret',
  'default_secret',
  'insecure'
];
const WEAK_PASSWORDS = new Set([
  'admin',
  'admin123',
  'admin1234',
  'password',
  'password123',
  '12345678',
  '123456789',
  'changeme'
]);

const parsePositiveInt = (val, fallback) => {
  const num = Number.parseInt(val, 10);
  return Number.isFinite(num) && num > 0 ? num : fallback;
};

const parseNonNegativeInt = (val, fallback) => {
  const num = Number.parseInt(val, 10);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
};

const parseList = (val) => {
  if (!val || typeof val !== 'string') return [];
  return val
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
};

const isValidCidrOrIp = (token) => {
  if (TRUST_PROXY_PRESETS.has(token.toLowerCase())) {
    return true;
  }
  const slashIdx = token.indexOf('/');
  if (slashIdx === -1) {
    return net.isIP(token) !== 0;
  }
  const ipPart = token.slice(0, slashIdx);
  const prefixRaw = token.slice(slashIdx + 1);
  const ipVersion = net.isIP(ipPart);
  if (!ipVersion || !/^\d+$/.test(prefixRaw)) {
    return false;
  }
  const prefix = Number.parseInt(prefixRaw, 10);
  return ipVersion === 4 ? prefix >= 0 && prefix <= 32 : prefix >= 0 && prefix <= 128;
};

/**
 * Resolves Express `trust proxy` configuration safely without allowing blanket `true`.
 * Supports `false` (default), non-negative hop counts (e.g. `1`), Express subnet presets
 * (`loopback`, `linklocal`, `uniquelocal`), or a comma-separated list of proxy IPs/CIDRs.
 */
const resolveTrustProxy = (rawValue) => {
  if (rawValue === undefined || rawValue === null) {
    return false;
  }
  if (typeof rawValue === 'boolean') {
    if (rawValue === true) {
      throw new Error(
        'Invalid TRUST_PROXY configuration: blanket true trusts all spoofable proxy headers. Use a hop count (e.g. 1) or trusted subnets (e.g. loopback).'
      );
    }
    return false;
  }

  const trimmed = String(rawValue).trim();
  if (!trimmed || trimmed.toLowerCase() === 'false' || trimmed === '0') {
    return false;
  }
  if (trimmed.toLowerCase() === 'true' || trimmed === '*') {
    throw new Error(
      'Invalid TRUST_PROXY configuration: "true" and "*" blindly trust all proxies. Specify a hop count (e.g. 1) or trusted proxy IPs/CIDRs.'
    );
  }
  if (/^-?\d+$/.test(trimmed)) {
    const hops = Number.parseInt(trimmed, 10);
    if (hops < 0) {
      throw new Error('Invalid TRUST_PROXY configuration: hop count must be a non-negative integer.');
    }
    return hops;
  }

  const entries = parseList(trimmed);
  if (entries.length === 0 || !entries.every(isValidCidrOrIp)) {
    throw new Error(
      'Invalid TRUST_PROXY configuration: expected hop count (e.g. 1), preset (loopback, linklocal, uniquelocal), or valid IP/CIDR list.'
    );
  }

  return entries.length === 1 ? entries[0] : entries;
};

const isWeakSecret = (secret) => {
  if (!secret || secret.length < 32) {
    return true;
  }
  if (new Set(secret).size < 6) {
    return true;
  }
  const lowered = secret.toLowerCase();
  return WEAK_SECRET_SUBSTRINGS.some((sub) => lowered.includes(sub));
};

const isValidHttpOrigin = (origin) => {
  if (!origin || origin === '*') {
    return false;
  }
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
};

const rawClientUrl = process.env.CLIENT_URL || 'http://localhost:3000';
const parsedCorsOrigins = parseList(rawClientUrl);
const corsOrigin = parsedCorsOrigins.length > 1 ? parsedCorsOrigins : (parsedCorsOrigins[0] || 'http://localhost:3000');

const resolveAuthRequired = (targetEnv = process.env) => {
  const envName = targetEnv.NODE_ENV || 'development';
  if (envName === 'production') {
    return true;
  }
  if (targetEnv.AUTH_REQUIRED === 'true') {
    return true;
  }
  if (targetEnv.AUTH_REQUIRED === 'false') {
    return false;
  }
  const hasJwtSecret = Boolean(targetEnv.JWT_SECRET && String(targetEnv.JWT_SECRET).trim());
  const hasApiKey = Boolean(targetEnv.API_KEY && String(targetEnv.API_KEY).trim());
  return hasJwtSecret || hasApiKey;
};

const ALLOWED_REDIS_FAILURE_MODES = new Set(['fail-closed', 'fallback-memory', 'fail-open']);

const isValidRedisUrl = (rawUrl) => {
  if (!rawUrl || !/^rediss?:\/\//i.test(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'redis:' || parsed.protocol === 'rediss:') && Boolean(parsed.hostname);
  } catch (_) {
    return false;
  }
};

const resolveRedisRateLimitFailureMode = (rawValue, envName = 'development') => {
  const trimmed = rawValue === undefined || rawValue === null ? '' : String(rawValue).trim().toLowerCase();
  if (!trimmed) {
    return 'fail-closed';
  }
  if (!ALLOWED_REDIS_FAILURE_MODES.has(trimmed)) {
    throw new Error(
      'Invalid REDIS_RATE_LIMIT_FAILURE_MODE configuration: expected fail-closed, fallback-memory, or fail-open.'
    );
  }
  if (envName === 'production' && trimmed !== 'fail-closed') {
    throw new Error(
      'Invalid REDIS_RATE_LIMIT_FAILURE_MODE in production: distributed mode requires "fail-closed".'
    );
  }
  return trimmed;
};

/**
 * Validates required production environment variables and rejects insecure configurations
 * before server startup without leaking raw secret values or credentials in errors.
 */
const validateProductionEnv = (targetEnv = process.env) => {
  const envName = targetEnv.NODE_ENV || 'development';

  // Validate TRUST_PROXY syntax in all environments so misconfigurations surface immediately
  resolveTrustProxy(targetEnv.TRUST_PROXY);

  // Validate REDIS_RATE_LIMIT_FAILURE_MODE syntax in all environments
  const redisEnabled = String(targetEnv.REDIS_ENABLED || '').trim().toLowerCase() === 'true';
  if (redisEnabled || targetEnv.REDIS_RATE_LIMIT_FAILURE_MODE !== undefined) {
    resolveRedisRateLimitFailureMode(targetEnv.REDIS_RATE_LIMIT_FAILURE_MODE, envName);
  }

  if (envName !== 'production') {
    return { valid: true };
  }

  const errors = [];
  const secret = targetEnv.JWT_SECRET ? String(targetEnv.JWT_SECRET).trim() : '';
  if (!secret || secret.length < 32) {
    errors.push('JWT_SECRET is required and must be at least 32 characters.');
  } else if (isWeakSecret(secret)) {
    errors.push('JWT_SECRET is too weak or uses a placeholder value.');
  }

  const mongoUri = targetEnv.MONGODB_URI ? String(targetEnv.MONGODB_URI).trim() : '';
  if (!mongoUri) {
    errors.push('MONGODB_URI is required in production.');
  } else if (!/^mongodb(\+srv)?:\/\//i.test(mongoUri)) {
    errors.push('MONGODB_URI must start with mongodb:// or mongodb+srv://.');
  }

  const clientUrlRaw = targetEnv.CLIENT_URL ? String(targetEnv.CLIENT_URL).trim() : '';
  const origins = parseList(clientUrlRaw);
  if (origins.length === 0) {
    errors.push('CLIENT_URL is required in production.');
  } else if (!origins.every(isValidHttpOrigin)) {
    errors.push('CLIENT_URL must contain valid http:// or https:// origins without wildcards.');
  }

  if (String(targetEnv.AUTH_REQUIRED || '').trim().toLowerCase() === 'false') {
    errors.push('AUTH_REQUIRED=false is forbidden in production.');
  }

  if (String(targetEnv.ALERT_WEBHOOK_ALLOW_PRIVATE || '').trim().toLowerCase() === 'true') {
    errors.push('ALERT_WEBHOOK_ALLOW_PRIVATE=true is forbidden in production.');
  }

  const hasHttpsOrigin = origins.some((origin) => origin.toLowerCase().startsWith('https://'));
  if (hasHttpsOrigin && String(targetEnv.COOKIE_SECURE || '').trim().toLowerCase() === 'false') {
    errors.push('COOKIE_SECURE cannot be false when CLIENT_URL uses HTTPS.');
  }

  const optionalApiKey = targetEnv.API_KEY ? String(targetEnv.API_KEY).trim() : '';
  if (optionalApiKey && isWeakSecret(optionalApiKey)) {
    errors.push('Optional API_KEY must be strong (>= 32 non-placeholder characters) in production.');
  }

  const adminPassword = targetEnv.ADMIN_PASSWORD ? String(targetEnv.ADMIN_PASSWORD) : '';
  if (adminPassword) {
    if (adminPassword.length < 8 || WEAK_PASSWORDS.has(adminPassword.trim().toLowerCase())) {
      errors.push('ADMIN_PASSWORD must be at least 8 characters and not a default password.');
    }
  }

  if (redisEnabled) {
    const redisUrl = targetEnv.REDIS_URL ? String(targetEnv.REDIS_URL).trim() : '';
    if (!redisUrl) {
      errors.push('REDIS_URL is required in production when REDIS_ENABLED=true.');
    } else if (!isValidRedisUrl(redisUrl)) {
      errors.push('REDIS_URL must be a valid redis:// or rediss:// URL.');
    }
  }

  if (errors.length > 0) {
    throw new Error(`Production startup blocked: ${errors.join(' ')}`);
  }

  return { valid: true };
};

const nodeEnv = process.env.NODE_ENV || 'development';
const apiKey = process.env.API_KEY ? String(process.env.API_KEY).trim() : '';
const jwtSecret = process.env.JWT_SECRET ? String(process.env.JWT_SECRET).trim() : '';
const authRequired = resolveAuthRequired(process.env);
let trustProxy = false;
try {
  trustProxy = resolveTrustProxy(process.env.TRUST_PROXY);
} catch (err) {
  if (nodeEnv === 'production') {
    trustProxy = false;
  } else {
    throw err;
  }
}

const redisEnabled = String(process.env.REDIS_ENABLED || '').trim().toLowerCase() === 'true';
let redisRateLimitFailureMode = 'fail-closed';
try {
  if (redisEnabled || process.env.REDIS_RATE_LIMIT_FAILURE_MODE !== undefined) {
    redisRateLimitFailureMode = resolveRedisRateLimitFailureMode(
      process.env.REDIS_RATE_LIMIT_FAILURE_MODE,
      nodeEnv
    );
  }
} catch (err) {
  if (nodeEnv === 'production') {
    redisRateLimitFailureMode = 'fail-closed';
  } else {
    throw err;
  }
}

const config = {
  port: process.env.PORT || 5000,
  nodeEnv,
  clientUrl: rawClientUrl,
  corsOrigin,
  trustProxy,
  mongoUri: process.env.MONGODB_URI || 'mongodb://localhost:27017/nexusflow',
  jsonBodyLimit: process.env.JSON_BODY_LIMIT || '10mb',
  apiKey,
  jwtSecret,
  jwtExpiresInSeconds: parsePositiveInt(process.env.JWT_EXPIRES_IN_SECONDS, 8 * 60 * 60),
  authCookieName: process.env.AUTH_COOKIE_NAME ? String(process.env.AUTH_COOKIE_NAME).trim() : 'nf_auth',
  cookieSecure: process.env.COOKIE_SECURE !== undefined
    ? process.env.COOKIE_SECURE === 'true'
    : nodeEnv === 'production',
  authRequired,
  adminEmail: process.env.ADMIN_EMAIL ? String(process.env.ADMIN_EMAIL).trim().toLowerCase() : '',
  adminUsername: process.env.ADMIN_USERNAME ? String(process.env.ADMIN_USERNAME).trim() : 'admin',
  adminPassword: process.env.ADMIN_PASSWORD ? String(process.env.ADMIN_PASSWORD) : '',
  rateLimitEnabled: process.env.RATE_LIMIT_ENABLED !== 'false' && nodeEnv !== 'test',
  rateLimitWindowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
  rateLimitMaxRequests: parsePositiveInt(process.env.RATE_LIMIT_MAX_REQUESTS, 300),
  rateLimitTelemetryMax: parsePositiveInt(process.env.RATE_LIMIT_TELEMETRY_MAX, 1000),
  rateLimitAuthMax: parsePositiveInt(process.env.RATE_LIMIT_AUTH_MAX, 20),
  socketRateLimitEnabled: process.env.SOCKET_RATE_LIMIT_ENABLED !== 'false' && nodeEnv !== 'test',
  socketRateLimitWindowMs: parsePositiveInt(process.env.SOCKET_RATE_LIMIT_WINDOW_MS, 60000),
  socketRateLimitMaxEvents: parsePositiveInt(process.env.SOCKET_RATE_LIMIT_MAX_EVENTS, 600),
  socketRateLimitClientMaxEvents: parsePositiveInt(process.env.SOCKET_RATE_LIMIT_CLIENT_MAX_EVENTS, 1200),
  telemetryBulkMaxItems: parsePositiveInt(process.env.TELEMETRY_BULK_MAX_ITEMS, 5000),
  telemetryBatchSize: parsePositiveInt(process.env.TELEMETRY_BATCH_SIZE, 500),
  telemetryBatchIntervalMs: parsePositiveInt(process.env.TELEMETRY_BATCH_INTERVAL_MS, 100),
  telemetryBatchMaxPending: parsePositiveInt(process.env.TELEMETRY_BATCH_MAX_PENDING, 25000),
  telemetryBatchMaxRetries: parseNonNegativeInt(process.env.TELEMETRY_BATCH_MAX_RETRIES, 2),
  telemetryBatchRetryBackoffMs: parsePositiveInt(process.env.TELEMETRY_BATCH_RETRY_BACKOFF_MS, 100),
  alertCooldownMs: parseNonNegativeInt(process.env.ALERT_COOLDOWN_MS, nodeEnv === 'production' ? 60000 : 0),
  alertWebhookUrls: parseList(process.env.ALERT_WEBHOOK_URLS),
  alertWebhookAllowPrivate: process.env.ALERT_WEBHOOK_ALLOW_PRIVATE === 'true',
  alertWebhookTimeoutMs: parsePositiveInt(process.env.ALERT_WEBHOOK_TIMEOUT_MS, 3000),
  alertNotificationMaxRetries: parseNonNegativeInt(process.env.ALERT_NOTIFICATION_MAX_RETRIES, 3),
  alertNotificationBackoffMs: parsePositiveInt(process.env.ALERT_NOTIFICATION_BACKOFF_MS, 250),
  alertSmsEnabled: process.env.ALERT_SMS_ENABLED === 'true',
  alertSmsRecipients: parseList(process.env.ALERT_SMS_RECIPIENTS),
  redisEnabled,
  redisUrl: process.env.REDIS_URL ? String(process.env.REDIS_URL).trim() : '',
  redisKeyPrefix: process.env.REDIS_KEY_PREFIX ? String(process.env.REDIS_KEY_PREFIX).trim() : 'nf:',
  redisConnectTimeoutMs: parsePositiveInt(process.env.REDIS_CONNECT_TIMEOUT_MS, 3000),
  redisCommandTimeoutMs: parsePositiveInt(process.env.REDIS_COMMAND_TIMEOUT_MS, 500),
  redisRateLimitFailureMode,
  socketRevocationReconcileIntervalMs: parsePositiveInt(process.env.SOCKET_REVOCATION_RECONCILE_INTERVAL_MS, 15000),
  socketRevocationReconcileDegradedIntervalMs: parsePositiveInt(
    process.env.SOCKET_REVOCATION_RECONCILE_DEGRADED_INTERVAL_MS,
    2000
  ),
  ruleSyncReconcileIntervalMs: parsePositiveInt(
    process.env.RULE_SYNC_RECONCILE_INTERVAL_MS,
    15000
  )
};

Object.defineProperty(config, 'validateProductionEnv', {
  value: validateProductionEnv,
  enumerable: false
});

Object.defineProperty(config, 'resolveAuthRequired', {
  value: resolveAuthRequired,
  enumerable: false
});

Object.defineProperty(config, 'resolveTrustProxy', {
  value: resolveTrustProxy,
  enumerable: false
});

Object.defineProperty(config, 'resolveRedisRateLimitFailureMode', {
  value: resolveRedisRateLimitFailureMode,
  enumerable: false
});

module.exports = config;
