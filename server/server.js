/**
 * NexusFlow - Backend Server Entry Point
 *
 * This file initializes the Express application, sets up middleware,
 * mounts API routes, attaches the Socket.IO real-time server,
 * and starts the HTTP server.
 */

const express = require('express');
const cors = require('cors');
const http = require('http');
const mongoose = require('mongoose');
const config = require('./src/config/env');
const connectDB = require('./src/config/db');
const initDb = require('./src/config/initDb');
const healthRoutes = require('./src/routes/health.routes');
const authRoutes = require('./src/routes/auth.routes');
const userRoutes = require('./src/routes/user.routes');
const deviceKeyRoutes = require('./src/routes/deviceKey.routes');
const telemetryRoutes = require('./src/routes/telemetry.routes');
const ruleRoutes = require('./src/routes/rule.routes');
const alertRoutes = require('./src/routes/alert.routes');
const { notFoundHandler, errorHandler } = require('./src/middleware/errorHandler');
const { securityHeaders, createRateLimiter, authenticateRequest } = require('./src/middleware/security');
const { bootstrapAdminUser } = require('./src/services/auth.service');
const { initRedis, closeRedis } = require('./src/services/redis.service');
const { initializeSocket } = require('./src/services/socketManager');
const { hydrateRules } = require('./src/services/ruleHydration.service');
const { initRuleSync, stopRuleSync, reconcileActiveRules } = require('./src/services/ruleSync.service');
const liveRuleRegistry = require('./src/services/liveRuleRegistry.service');
const { telemetryBatcher } = require('./src/services/telemetryBatcher.service');
const { flushPendingAlerts } = require('./src/services/alert.service');

// Initialize Express application
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);

// ==========================================
// Middleware Configuration
// ==========================================

// Security headers for API responses
app.use(securityHeaders);

// Enable Cross-Origin Resource Sharing (CORS)
app.use(cors({
  origin: config.corsOrigin,
  credentials: true
}));

// Parse incoming JSON payloads
app.use(express.json({ limit: config.jsonBodyLimit }));

// Parse incoming URL-encoded bodies
app.use(express.urlencoded({ extended: true, limit: config.jsonBodyLimit }));

// Rate limiting (higher ceiling for high-throughput telemetry ingestion)
const telemetryRateLimiter = createRateLimiter({
  windowMs: config.rateLimitWindowMs,
  maxRequests: config.rateLimitTelemetryMax,
  keyPrefix: 'http:telemetry:',
  skip: () => !config.rateLimitEnabled
});

const apiRateLimiter = createRateLimiter({
  windowMs: config.rateLimitWindowMs,
  maxRequests: config.rateLimitMaxRequests,
  keyPrefix: 'http:api:',
  skip: (req) => !config.rateLimitEnabled || req.path.startsWith('/telemetry')
});

const authenticateApi = authenticateRequest();

app.use('/api/auth', authRoutes);
app.use('/api/telemetry', telemetryRateLimiter);
app.use('/api', apiRateLimiter, authenticateApi);

// ==========================================
// Routes Configuration
// ==========================================

// Root endpoint: friendly welcome message
app.get('/', (req, res) => {
  res.status(200).json({
    project: 'NexusFlow',
    description: 'High-speed IoT Telemetry and Analytics Engine',
    status: 'online',
    healthCheckUrl: '/health'
  });
});

// Health check endpoint (GET /health)
app.use('/health', healthRoutes);

// Telemetry API endpoint (POST /api/telemetry)
app.use('/api/telemetry', telemetryRoutes);

// Visual Rule CRUD and Lifecycle API endpoint (/api/rules)
app.use('/api/rules', ruleRoutes);

// Alert History and Lifecycle API endpoint (/api/alerts)
app.use('/api/alerts', alertRoutes);

// Admin User & Device Key Management APIs
app.use('/api/users', userRoutes);
app.use('/api/device-keys', deviceKeyRoutes);

// ==========================================
// Error Handling Middleware
// ==========================================

// Catch 404 errors for unrecognized endpoints
app.use(notFoundHandler);

// Centralized error handling
app.use(errorHandler);

// ==========================================
// Start Server
// ==========================================

let server;
let io;
let isShuttingDown = false;

const startServer = async () => {
  try {
    // Enforce mandatory production security configuration before any I/O or DB connections
    config.validateProductionEnv();

    // Monitor runtime MongoDB connection state transitions
    mongoose.connection.on('disconnected', () => {
      if (!isShuttingDown) {
        console.warn('[MongoDB] Connection lost. Waiting for automatic reconnection...');
      }
    });
    mongoose.connection.on('reconnected', () => {
      console.log('[MongoDB] Connection re-established.');
    });
    mongoose.connection.on('error', (err) => {
      console.error(`[MongoDB] Connection error: ${err.message}`);
    });

    // Connect to MongoDB before starting the HTTP server
    await connectDB();

    // Ensure required Time-Series collections and indexes exist
    await initDb();

    // Bootstrap initial admin user from environment if configured
    await bootstrapAdminUser();

    // Hydrate persisted active rules into memory before accepting incoming traffic
    await hydrateRules();

    // Initialize optional Redis distributed backing service before binding HTTP/Socket.IO.
    // Throws on failure (after cleaning up partial clients) so startServer controls teardown.
    if (config.redisEnabled) {
      await initRedis();
      initRuleSync();
      // Close any startup window between hydrateRules() and Redis Pub/Sub subscription
      await reconcileActiveRules();
    }

    // Create an explicit HTTP server so both Express and Socket.IO
    // can share the same port and server instance.
    server = http.createServer(app);

    // Attach Socket.IO to the HTTP server
    io = initializeSocket(server);

    server.listen(config.port, () => {
      console.log('==================================================');
      console.log(` NexusFlow Backend Server Started Successfully`);
      console.log(` Environment:  ${config.nodeEnv}`);
      console.log(` Port:         ${config.port}`);
      console.log(` Health URL:   http://localhost:${config.port}/health`);
      console.log(` Socket.IO:    http://localhost:${config.port}`);
      console.log('==================================================');
    });
  } catch (error) {
    console.error(`Failed to start server: ${error.message}`);
    // Controlled startup cleanup before exiting (services never call process.exit directly)
    try {
      if (io) await io.close();
      else if (server && server.listening) await new Promise((resolve) => server.close(resolve));
    } catch (_) {}
    try { stopRuleSync(); } catch (_) {}
    try { liveRuleRegistry.clearRegistry(); } catch (_) {}
    try { await telemetryBatcher.shutdown(); } catch (_) {}
    try { telemetryRateLimiter.stop(); } catch (_) {}
    try { apiRateLimiter.stop(); } catch (_) {}
    try {
      if (typeof authRoutes.stopRateLimiter === 'function') {
        authRoutes.stopRateLimiter();
      }
    } catch (_) {}
    try { await closeRedis(); } catch (_) {}
    try {
      if (mongoose.connection && mongoose.connection.readyState !== 0) {
        await mongoose.connection.close();
      }
    } catch (_) {}
    process.exit(1);
  }
};

startServer();

// ==========================================
// Graceful Shutdown
// ==========================================

/**
 * Performs an orderly, asynchronous shutdown:
 *   1. Prevents duplicate or concurrent shutdown execution via the isShuttingDown flag.
 *   2. Sets an unref'd safety timer to guarantee the process never hangs indefinitely.
 *   3. Stops accepting incoming traffic and cleanly drains Socket.IO and HTTP connections.
 *   4. Cleans up live rule registry subscriptions synchronously.
 *   5. Gracefully closes the MongoDB connection.
 *   6. Exits the process with code 0 once all teardown steps complete.
 */
const gracefulShutdown = async (signal) => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\nGracefully shutting down server (${signal})...`);

  // Guard timer: guarantees process does not hang indefinitely if cleanup stalls
  const forceExitTimer = setTimeout(() => {
    console.error('Graceful shutdown timed out after 10s. Forcefully terminating process.');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  try {
    // Step 1: Stop accepting new HTTP & Socket.IO connections and await server closure.
    // In Socket.IO v4, io.close() terminates all connected sockets, closes Engine.IO,
    // and awaits the underlying HTTP server closure when attached to an explicit httpServer.
    if (io) {
      await io.close();
      console.log('Socket.IO and HTTP server closed.');
    } else if (server && server.listening) {
      await new Promise((resolve) => server.close(resolve));
      console.log('HTTP server closed.');
    }

    // Step 2: Flush and shut down RxJS telemetry batcher before closing MongoDB
    try {
      await telemetryBatcher.shutdown();
      console.log('Telemetry batcher flushed and closed.');
    } catch (batchErr) {
      console.error(`Error shutting down telemetry batcher: ${batchErr.message}`);
    }

    // Step 2b: Stop multi-instance rule sync before tearing down registry/Redis
    try {
      stopRuleSync();
      console.log('Rule lifecycle sync stopped.');
    } catch (syncErr) {
      console.error(`Error stopping rule sync during shutdown: ${syncErr.message}`);
    }

    // Step 3: Clean up live rule registry subscriptions synchronously
    try {
      liveRuleRegistry.clearRegistry();
      console.log('Live rule registry subscriptions cleaned up.');
    } catch (registryErr) {
      console.error(`Error clearing live rule registry during shutdown: ${registryErr.message}`);
    }

    // Step 3b: Wait for any in-flight alert persistence/notifications
    try {
      await flushPendingAlerts();
    } catch (alertErr) {
      console.error(`Error flushing pending alerts during shutdown: ${alertErr.message}`);
    }

    telemetryRateLimiter.stop();
    apiRateLimiter.stop();
    if (typeof authRoutes.stopRateLimiter === 'function') {
      authRoutes.stopRateLimiter();
    }

    // Step 3c: Close Redis clients after stopping Socket.IO & rate limiters
    try {
      await closeRedis();
      console.log('Redis connections closed.');
    } catch (redisErr) {
      console.error(`Error closing Redis connections during shutdown: ${redisErr.message}`);
    }

    // Step 4: Close MongoDB connection gracefully
    try {
      if (mongoose.connection && mongoose.connection.readyState !== 0) {
        await mongoose.connection.close();
        console.log('MongoDB connection closed.');
      }
    } catch (dbErr) {
      console.error(`Error closing MongoDB connection during shutdown: ${dbErr.message}`);
    }

    clearTimeout(forceExitTimer);
    console.log('Graceful shutdown completed successfully.');
    process.exit(0);
  } catch (shutdownErr) {
    console.error(`Error during graceful shutdown: ${shutdownErr.message}`);
    clearTimeout(forceExitTimer);
    process.exit(1);
  }
};

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

module.exports = app;
