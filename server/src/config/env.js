/**
 * @module server/config/env
 * @description Reads settings from environment variables and supplies safe defaults.
 * Keeping this in one file means MongoDB, ports, and URLs are not duplicated elsewhere.
 */
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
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

const config = {
  port: Number(process.env.PORT || 4000),
  wsPort: Number(process.env.WS_PORT || 8080),
  mongodbUri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/nexusflow',
  alertWebhookUrl: process.env.ALERT_WEBHOOK_URL || 'http://localhost:4001/webhook',
  nodeEnv: process.env.NODE_ENV || 'development',
  clientUrl: process.env.CLIENT_URL || ['http://localhost:5173', 'http://localhost:5174'],
  mongoUri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/nexusflow',
  jsonBodyLimit: process.env.JSON_BODY_LIMIT || '10mb',
  telemetryBulkMaxItems: parsePositiveInt(process.env.TELEMETRY_BULK_MAX_ITEMS, 5000),
  telemetryBatchSize: parsePositiveInt(process.env.TELEMETRY_BATCH_SIZE, 500),
  telemetryBatchIntervalMs: parsePositiveInt(process.env.TELEMETRY_BATCH_INTERVAL_MS, 100),
  alertWebhookUrls: parseList(process.env.ALERT_WEBHOOK_URLS),
  alertWebhookTimeoutMs: parsePositiveInt(process.env.ALERT_WEBHOOK_TIMEOUT_MS, 3000),
  alertNotificationMaxRetries: parseNonNegativeInt(process.env.ALERT_NOTIFICATION_MAX_RETRIES, 3),
  alertNotificationBackoffMs: parsePositiveInt(process.env.ALERT_NOTIFICATION_BACKOFF_MS, 250),
  alertSmsEnabled: process.env.ALERT_SMS_ENABLED === 'true',
  alertSmsRecipients: parseList(process.env.ALERT_SMS_RECIPIENTS)
};

module.exports = config;
