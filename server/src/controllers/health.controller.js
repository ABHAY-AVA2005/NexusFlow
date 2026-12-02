const mongoose = require('mongoose');

const READY_STATE_LABELS = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting'
};

/**
 * Health Controller
 *
 * Handles health check requests to verify that the server and MongoDB
 * connection are operational. Returns HTTP 200 when connected, or
 * HTTP 503 when MongoDB is not connected.
 */
const getHealthStatus = (req, res) => {
  const readyState = mongoose.connection ? mongoose.connection.readyState : 0;
  const dbStatus = READY_STATE_LABELS[readyState] || 'unknown';
  const isConnected = readyState === 1;

  return res.status(isConnected ? 200 : 503).json({
    status: isConnected ? 'OK' : 'ERROR',
    message: isConnected
      ? 'NexusFlow backend server is running smoothly'
      : 'NexusFlow backend server is degraded: database is not connected',
    database: {
      status: dbStatus,
      readyState
    },
    timestamp: new Date().toISOString(),
    uptime: `${process.uptime().toFixed(2)} seconds`,
    environment: process.env.NODE_ENV || 'development'
  });
};

module.exports = {
  getHealthStatus
};
