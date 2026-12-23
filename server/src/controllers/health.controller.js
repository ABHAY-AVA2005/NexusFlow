const mongoose = require('mongoose');
const config = require('../config/env');
const { getRedisHealth, isRedisEnabled } = require('../services/redis.service');

const READY_STATE_LABELS = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting'
};

/**
 * Health Controller
 *
 * Handles health check requests to verify that the server, MongoDB connection,
 * and (when enabled) Redis distributed backing service are operational.
 * Returns HTTP 200 when healthy, or HTTP 503 when degraded.
 */
const getHealthStatus = (req, res) => {
  const readyState = mongoose.connection ? mongoose.connection.readyState : 0;
  const dbStatus = READY_STATE_LABELS[readyState] || 'unknown';
  const dbConnected = readyState === 1;

  const redisEnabled = isRedisEnabled();
  const redisHealth = redisEnabled ? getRedisHealth() : null;
  const redisRequiredHealthy =
    redisEnabled &&
    (config.nodeEnv === 'production' || config.redisRateLimitFailureMode === 'fail-closed');
  const redisOk = !redisRequiredHealthy || redisHealth.status === 'connected';
  const isHealthy = dbConnected && redisOk;

  let message = 'NexusFlow backend server is running smoothly';
  if (!dbConnected) {
    message = 'NexusFlow backend server is degraded: database is not connected';
  } else if (!redisOk) {
    message = 'NexusFlow backend server is degraded: Redis is not connected';
  }

  return res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? 'OK' : 'ERROR',
    message,
    database: {
      status: dbStatus,
      readyState
    },
    ...(redisEnabled && { redis: redisHealth }),
    timestamp: new Date().toISOString(),
    uptime: `${process.uptime().toFixed(2)} seconds`,
    environment: process.env.NODE_ENV || 'development'
  });
};

module.exports = {
  getHealthStatus
};
