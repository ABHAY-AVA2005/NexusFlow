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

const config = {
  port: process.env.PORT || 5000,
  nodeEnv: process.env.NODE_ENV || 'development',
  clientUrl: rawClientUrl,
  corsOrigin,
  mongoUri: process.env.MONGODB_URI || 'mongodb://localhost:27017/nexusflow',
  jsonBodyLimit: process.env.JSON_BODY_LIMIT || '10mb',
  apiKey: process.env.API_KEY ? String(process.env.API_KEY).trim() : '',
  rateLimitEnabled: process.env.RATE_LIMIT_ENABLED !== 'false' && (process.env.NODE_ENV || 'development') !== 'test',
  rateLimitWindowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
  rateLimitMaxRequests: parsePositiveInt(process.env.RATE_LIMIT_MAX_REQUESTS, 300),
  rateLimitTelemetryMax: parsePositiveInt(process.env.RATE_LIMIT_TELEMETRY_MAX, 1000),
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

module.exports = config;
