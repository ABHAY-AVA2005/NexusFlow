const dotenv = require('dotenv');
const path = require('path');

// Load environment variables from .env located in the server root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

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

const validateProductionEnv = (targetEnv = process.env) => {
  const envName = targetEnv.NODE_ENV || 'development';
  if (envName !== 'production') {
    return { valid: true };
  }

  const secret = targetEnv.JWT_SECRET ? String(targetEnv.JWT_SECRET).trim() : '';
  if (!secret || secret.length < 32) {
    throw new Error(
      'Production startup blocked: JWT_SECRET is required and must be at least 32 characters.'
    );
  }

  return { valid: true };
};

const nodeEnv = process.env.NODE_ENV || 'development';
const apiKey = process.env.API_KEY ? String(process.env.API_KEY).trim() : '';
const jwtSecret = process.env.JWT_SECRET ? String(process.env.JWT_SECRET).trim() : '';
const authRequired = resolveAuthRequired(process.env);

const config = {
  port: process.env.PORT || 5000,
  nodeEnv,
  clientUrl: rawClientUrl,
  corsOrigin,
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
  telemetryBulkMaxItems: parsePositiveInt(process.env.TELEMETRY_BULK_MAX_ITEMS, 5000),
  telemetryBatchSize: parsePositiveInt(process.env.TELEMETRY_BATCH_SIZE, 500),
  telemetryBatchIntervalMs: parsePositiveInt(process.env.TELEMETRY_BATCH_INTERVAL_MS, 100),
  alertWebhookUrls: parseList(process.env.ALERT_WEBHOOK_URLS),
  alertWebhookAllowPrivate: process.env.ALERT_WEBHOOK_ALLOW_PRIVATE === 'true',
  alertWebhookTimeoutMs: parsePositiveInt(process.env.ALERT_WEBHOOK_TIMEOUT_MS, 3000),
  alertNotificationMaxRetries: parseNonNegativeInt(process.env.ALERT_NOTIFICATION_MAX_RETRIES, 3),
  alertNotificationBackoffMs: parsePositiveInt(process.env.ALERT_NOTIFICATION_BACKOFF_MS, 250),
  alertSmsEnabled: process.env.ALERT_SMS_ENABLED === 'true',
  alertSmsRecipients: parseList(process.env.ALERT_SMS_RECIPIENTS)
};

Object.defineProperty(config, 'validateProductionEnv', {
  value: validateProductionEnv,
  enumerable: false
});

Object.defineProperty(config, 'resolveAuthRequired', {
  value: resolveAuthRequired,
  enumerable: false
});

module.exports = config;
