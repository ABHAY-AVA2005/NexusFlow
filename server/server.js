/**
 * @module server
 * @description Small executable entry point for starting the backend. When imported by
 * tests, it exports the app without opening a network port; when run directly, it starts
 * MongoDB-backed Express and WebSocket services.
 */
const app = require('./src/index');

const express = require('express');
const cors = require('cors');
const http = require('http');
const mongoose = require('mongoose');
const config = require('./src/config/env');
const connectDB = require('./src/config/db');
const initDb = require('./src/config/initDb');
const healthRoutes = require('./src/routes/health.routes');
const telemetryRoutes = require('./src/routes/telemetry.routes');
const ruleRoutes = require('./src/routes/rule.routes');
const alertRoutes = require('./src/routes/alert.routes');
const { notFoundHandler, errorHandler } = require('./src/middleware/errorHandler');
const { initializeSocket } = require('./src/services/socketManager');
const { hydrateRules } = require('./src/services/ruleHydration.service');
const liveRuleRegistry = require('./src/services/liveRuleRegistry.service');
const { telemetryBatcher } = require('./src/services/telemetryBatcher.service');
const { flushPendingAlerts } = require('./src/services/alert.service');

// Initialize Express application
const app = express();

// ==========================================
// Middleware Configuration
// ==========================================

// Enable Cross-Origin Resource Sharing (CORS)
app.use(cors({
  origin: config.clientUrl,
  credentials: true
}));

// Parse incoming JSON payloads
app.use(express.json({ limit: config.jsonBodyLimit }));

// Parse incoming URL-encoded bodies
app.use(express.urlencoded({ extended: true, limit: config.jsonBodyLimit }));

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
    // Connect to MongoDB before starting the HTTP server
    await connectDB();

    // Ensure required Time-Series collections and indexes exist
    await initDb();

    // Hydrate persisted active rules into memory before accepting incoming traffic
    await hydrateRules();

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
