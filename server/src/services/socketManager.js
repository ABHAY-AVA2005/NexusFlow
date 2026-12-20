/**
 * Socket.IO Server Manager
 *
 * Initializes the Socket.IO server on top of the existing HTTP server,
 * handles real-time client connections, and processes incoming IoT
 * telemetry events.
 *
 * Data flow per message:
 *   1. Client emits 'telemetry:send' with a JSON payload.
 *   2. Payload is validated via the shared telemetryValidator.
 *   3. If invalid  → 'telemetry:error' is emitted back to the sender.
 *   4. If valid    → persisted to MongoDB via the existing Telemetry model,
 *                    then broadcast to ALL clients via 'telemetry:received'.
 *   5. If DB fails → 'telemetry:error' is emitted back to the sender;
 *                    the reading is NOT broadcast (data integrity first).
 *
 * @module services/socketManager
 */

const { Server } = require('socket.io');
const config = require('../config/env');
const { authenticateSocket } = require('../middleware/security');
const { isTelemetryPayloadAllowedForScope } = require('./auth.service');
const { validateTelemetryData } = require('../validators/telemetryValidator');
const Telemetry = require('../models/telemetry.model');
const { publishTelemetry } = require('./telemetryStream.service');

// ==========================================
// Module State
// ==========================================

let _io = null;
const DASHBOARD_ROOM = 'dashboard';
const _emittedAlertIds = new Set();
const MAX_TRACKED_ALERT_IDS = 1000;
const _activeLimiters = new Set();
const DEFAULT_REVOCATION_TTL_MS = 60 * 1000;
const MAX_RECENT_REVOCATIONS = 10000;
const _recentRevocations = new Map();
const _activeRevocationTimers = new Set();

const getPrincipalRoomKey = (auth) => {
  if (!auth || !auth.authenticated || auth.revoked) {
    return null;
  }
  if (auth.type === 'user' && auth.userId) {
    return `user:${String(auth.userId).trim()}`;
  }
  if (auth.type === 'deviceKey' && auth.keyId) {
    return `deviceKey:${String(auth.keyId).trim()}`;
  }
  return null;
};

const pruneExpiredRevocations = (nowMs = Date.now()) => {
  let removed = 0;
  for (const [key, entry] of _recentRevocations.entries()) {
    if (!entry || entry.expiresAtMs <= nowMs) {
      _recentRevocations.delete(key);
      removed += 1;
    }
  }
  return removed;
};

const recordPrincipalRevocation = (principalKey, ttlMs = DEFAULT_REVOCATION_TTL_MS) => {
  if (!principalKey) return;
  const nowMs = Date.now();
  const safeTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_REVOCATION_TTL_MS;

  if (_recentRevocations.size >= MAX_RECENT_REVOCATIONS) {
    pruneExpiredRevocations(nowMs);
  }
  // Delete first so re-insertion refreshes LRU order
  _recentRevocations.delete(principalKey);
  if (_recentRevocations.size >= MAX_RECENT_REVOCATIONS) {
    const oldestKey = _recentRevocations.keys().next().value;
    if (oldestKey !== undefined) {
      _recentRevocations.delete(oldestKey);
    }
  }

  _recentRevocations.set(principalKey, {
    revokedAtNs: process.hrtime.bigint(),
    expiresAtMs: nowMs + safeTtlMs
  });
};

const wasRevokedSince = (principalKey, authStartedAtNs) => {
  if (!principalKey || typeof authStartedAtNs !== 'bigint') {
    return false;
  }
  const entry = _recentRevocations.get(principalKey);
  if (!entry) {
    return false;
  }
  if (entry.expiresAtMs <= Date.now()) {
    _recentRevocations.delete(principalKey);
    return false;
  }
  return entry.revokedAtNs >= authStartedAtNs;
};

const getRecentRevocationCount = (nowMs = Date.now()) => {
  pruneExpiredRevocations(nowMs);
  return _recentRevocations.size;
};

const getSocketClientKey = (socket) => {
  const auth = socket?.data?.auth;
  if (auth && auth.authenticated) {
    if (auth.type === 'deviceKey' && auth.keyId) {
      return `deviceKey:${auth.keyId}`;
    }
    if (auth.userId) {
      return `user:${auth.userId}`;
    }
  }
  const addr = socket?.handshake?.address || socket?.conn?.remoteAddress || 'unknown';
  return `ip:${addr}`;
};

/**
 * Creates a bounded fixed-window in-memory rate limiter for Socket.IO events,
 * enforcing limits both per socket connection and per client principal/IP across reconnects.
 */
const createSocketRateLimiter = (options = {}) => {
  const enabled = options.enabled !== undefined
    ? Boolean(options.enabled)
    : Boolean(config.socketRateLimitEnabled);
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0
    ? options.windowMs
    : config.socketRateLimitWindowMs;
  const maxEvents = Number.isFinite(options.maxEvents) && options.maxEvents > 0
    ? options.maxEvents
    : config.socketRateLimitMaxEvents;
  const clientMaxEvents = Number.isFinite(options.clientMaxEvents) && options.clientMaxEvents > 0
    ? options.clientMaxEvents
    : Math.max(maxEvents, config.socketRateLimitClientMaxEvents || maxEvents * 2);
  const maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : 10000;

  const socketBuckets = new Map();
  const clientBuckets = new Map();

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of socketBuckets.entries()) {
      if (entry.resetAt <= now) socketBuckets.delete(key);
    }
    for (const [key, entry] of clientBuckets.entries()) {
      if (entry.resetAt <= now) clientBuckets.delete(key);
    }
  }, Math.min(windowMs, 60000));

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  const incrementBucket = (map, key, limit, now) => {
    let entry = map.get(key);
    if (!entry || entry.resetAt <= now) {
      if (!entry && map.size >= maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) {
          map.delete(oldestKey);
        }
      }
      entry = { count: 0, resetAt: now + windowMs };
      map.set(key, entry);
    }
    entry.count += 1;
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return {
      exceeded: entry.count > limit,
      count: entry.count,
      retryAfterSeconds
    };
  };

  const consume = (socket) => {
    if (!enabled) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const now = Date.now();
    const sockRes = incrementBucket(socketBuckets, String(socket?.id || 'unknown'), maxEvents, now);
    const clientRes = incrementBucket(clientBuckets, getSocketClientKey(socket), clientMaxEvents, now);

    if (sockRes.exceeded || clientRes.exceeded) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(sockRes.retryAfterSeconds, clientRes.retryAfterSeconds)
      };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  };

  const removeSocket = (socketId) => {
    if (socketId) {
      socketBuckets.delete(String(socketId));
    }
  };

  const stop = () => {
    clearInterval(cleanupTimer);
    socketBuckets.clear();
    clientBuckets.clear();
  };

  return {
    enabled,
    consume,
    removeSocket,
    stop
  };
};

const trackEmittedAlertId = (alertId) => {
  if (_emittedAlertIds.has(alertId)) {
    return false;
  }
  _emittedAlertIds.add(alertId);
  if (_emittedAlertIds.size > MAX_TRACKED_ALERT_IDS) {
    const oldest = _emittedAlertIds.values().next().value;
    _emittedAlertIds.delete(oldest);
  }
  return true;
};

/**
 * Broadcasts a newly persisted alert over Socket.IO (`alert:new`).
 * Prevents duplicate emissions for the same alert ID and handles
 * uninitialized or disconnected servers safely.
 *
 * @param {object} alertDoc - Persisted Alert document or plain object.
 * @returns {boolean} True if broadcast was emitted; false if skipped or deduplicated.
 */
const emitAlert = (alertDoc) => {
  if (!alertDoc || typeof alertDoc !== 'object') return false;

  const alertId = String(alertDoc._id || alertDoc.id || '').trim();
  if (!alertId) return false;

  // Deduplicate alert:new broadcasts per alert ID
  if (!trackEmittedAlertId(alertId)) {
    return false;
  }

  if (!_io) {
    return false;
  }

  const payload = {
    status: 'success',
    data: {
      id: alertId,
      graphId: alertDoc.graphId,
      ruleName: alertDoc.ruleName,
      deviceId: alertDoc.deviceId,
      severity: alertDoc.severity,
      message: alertDoc.message,
      status: alertDoc.status,
      triggeredValue: alertDoc.triggeredValue,
      threshold: alertDoc.threshold,
      timestamp: alertDoc.createdAt
        ? new Date(alertDoc.createdAt).toISOString()
        : (alertDoc.timestamp || new Date().toISOString())
    }
  };

  try {
    _io.to(DASHBOARD_ROOM).emit('alert:new', payload);
    return true;
  } catch (err) {
    console.error('[Socket.IO] Failed to emit alert:new:', err.message);
    return false;
  }
};

const getIO = () => _io;

/**
 * Broadcasts live rule execution metrics (`rule:executed`) over Socket.IO.
 * Safe no-op when Socket.IO is uninitialized.
 *
 * @param {object} executionSummary - Runtime execution summary for an active rule.
 * @returns {boolean} True if broadcast was emitted; false otherwise.
 */
const emitRuleExecution = (executionSummary) => {
  if (!executionSummary || typeof executionSummary !== 'object') return false;

  const graphId = String(executionSummary.graphId || '').trim();
  if (!graphId || !_io) {
    return false;
  }

  const payload = {
    status: 'success',
    data: {
      graphId,
      name: executionSummary.name || graphId,
      active: true,
      isLive: true,
      executionCount: Number(executionSummary.executionCount || 0),
      alertCount: Number(executionSummary.alertCount || 0),
      lastAlertAt: executionSummary.lastAlertAt || null,
      activatedAt: executionSummary.activatedAt || null,
      alertTriggered: Boolean(executionSummary.alertTriggered),
      timestamp: new Date().toISOString()
    }
  };

  try {
    _io.to(DASHBOARD_ROOM).emit('rule:executed', payload);
    return true;
  } catch (err) {
    console.error('[Socket.IO] Failed to emit rule:executed:', err.message);
    return false;
  }
};

/**
 * Broadcasts rule lifecycle/status updates (`rule:status`) over Socket.IO.
 * Safe no-op when Socket.IO is uninitialized.
 *
 * @param {object} statusPayload - Rule lifecycle summary.
 * @returns {boolean} True if broadcast was emitted; false otherwise.
 */
const emitRuleStatus = (statusPayload) => {
  if (!statusPayload || typeof statusPayload !== 'object') return false;

  const graphId = String(statusPayload.graphId || '').trim();
  if (!graphId || !_io) {
    return false;
  }

  const payload = {
    status: 'success',
    data: {
      graphId,
      name: statusPayload.name || graphId,
      event: statusPayload.event || 'updated',
      active: Boolean(statusPayload.active),
      isLive: Boolean(statusPayload.isLive),
      runtime: statusPayload.runtime || null,
      timestamp: new Date().toISOString()
    }
  };

  try {
    _io.to(DASHBOARD_ROOM).emit('rule:status', payload);
    return true;
  } catch (err) {
    console.error('[Socket.IO] Failed to emit rule:status:', err.message);
    return false;
  }
};

const disconnectRoomSockets = (roomName, reason = 'Unauthorized: session revoked.', ttlMs = DEFAULT_REVOCATION_TTL_MS) => {
  if (!roomName) return 0;
  // Record revocation even when no socket is currently in the room so mid-handshake sockets are rejected
  recordPrincipalRevocation(roomName, ttlMs);

  if (!_io) return 0;
  const room = _io.sockets.adapter?.rooms?.get(roomName);
  if (!room || room.size === 0) return 0;

  let count = 0;
  for (const socketId of Array.from(room)) {
    const sock = _io.sockets.sockets.get(socketId);
    if (!sock) continue;
    sock.data.auth = {
      authenticated: true,
      type: 'revoked',
      role: 'revoked',
      revoked: true
    };
    sock.leave(DASHBOARD_ROOM);
    sock.leave(roomName);
    try {
      sock.emit('auth:revoked', {
        status: 'error',
        code: 'SESSION_REVOKED',
        message: reason
      });
    } catch (_) {}
    sock.disconnect(true);
    count += 1;
  }
  return count;
};

const disconnectUserSockets = (userId, reason = 'Unauthorized: user session revoked.', options = {}) => {
  const cleanId = String(userId || '').trim();
  if (!cleanId) return 0;
  return disconnectRoomSockets(`user:${cleanId}`, reason, options.ttlMs);
};

const disconnectDeviceKeySockets = (keyId, reason = 'Unauthorized: device API key revoked.', options = {}) => {
  const cleanId = String(keyId || '').trim();
  if (!cleanId) return 0;
  return disconnectRoomSockets(`deviceKey:${cleanId}`, reason, options.ttlMs);
};

const clearSocketState = () => {
  _io = null;
  _emittedAlertIds.clear();
  _recentRevocations.clear();
  for (const timer of _activeRevocationTimers) {
    clearInterval(timer);
  }
  _activeRevocationTimers.clear();
  for (const limiter of _activeLimiters) {
    limiter.stop();
  }
  _activeLimiters.clear();
};

// ==========================================
// Initialization
// ==========================================

/**
 * Creates and configures a Socket.IO server attached to the given HTTP server.
 *
 * Why we receive the httpServer as a parameter instead of creating our own:
 *   - Keeps server.js as the single owner of the listen lifecycle.
 *   - Lets both Express (REST) and Socket.IO (WS) share the same port.
 *   - Makes it easy to swap or mock the server in tests.
 *
 * @param {import('http').Server} httpServer - The Node.js HTTP server instance.
 * @returns {import('socket.io').Server} The configured Socket.IO server.
 */
const initializeSocket = (httpServer, options = {}) => {
  // Create the Socket.IO server.
  // cors: allows the same origin(s) as Express so dashboard clients can connect.
  const io = new Server(httpServer, {
    cors: {
      origin: config.corsOrigin || config.clientUrl,
      methods: ['GET', 'POST'],
      credentials: true
    }
  });

  const rateLimiter = createSocketRateLimiter(options.rateLimit || {});
  _activeLimiters.add(rateLimiter);

  const authFn = typeof options.authenticateSocket === 'function'
    ? options.authenticateSocket
    : authenticateSocket;
  const revocationTtlMs = Number.isFinite(options.revocationTtlMs) && options.revocationTtlMs > 0
    ? options.revocationTtlMs
    : DEFAULT_REVOCATION_TTL_MS;
  const revocationCleanupTimer = setInterval(() => {
    pruneExpiredRevocations(Date.now());
  }, Math.min(revocationTtlMs, 60000));
  if (typeof revocationCleanupTimer.unref === 'function') {
    revocationCleanupTimer.unref();
  }
  _activeRevocationTimers.add(revocationCleanupTimer);

  // Enforce authentication during Socket.IO handshake (JWT cookie/token, device API key, or legacy API_KEY)
  io.use(async (socket, next) => {
    const authStartedAtNs = process.hrtime.bigint();
    socket.data.authStartedAtNs = authStartedAtNs;

    try {
      const authResult = await authFn(socket);
      if (!authResult.ok) {
        return next(new Error(authResult.error || 'Unauthorized: authentication failed.'));
      }
      const principalKey = getPrincipalRoomKey(authResult.principal);
      if (wasRevokedSince(principalKey, authStartedAtNs)) {
        return next(new Error('Unauthorized: session or device API key has been revoked.'));
      }
      socket.data.auth = authResult.principal;
      return next();
    } catch (err) {
      return next(new Error('Unauthorized: authentication error.'));
    }
  });

  _io = io;

  const originalClose = io.close.bind(io);
  io.close = async (...args) => {
    try {
      return await originalClose(...args);
    } finally {
      clearInterval(revocationCleanupTimer);
      _activeRevocationTimers.delete(revocationCleanupTimer);
      rateLimiter.stop();
      _activeLimiters.delete(rateLimiter);
      if (_io === io) {
        _io = null;
      }
    }
  };

  // Register connection-level event handlers.
  io.on('connection', (socket) => {
    const connAuth = socket.data?.auth;
    const principalKey = getPrincipalRoomKey(connAuth);

    // Re-check revocation barrier before joining DASHBOARD_ROOM or principal rooms
    if (connAuth?.revoked || wasRevokedSince(principalKey, socket.data?.authStartedAtNs)) {
      socket.data.auth = {
        authenticated: true,
        type: 'revoked',
        role: 'revoked',
        revoked: true
      };
      try {
        socket.emit('auth:revoked', {
          status: 'error',
          code: 'SESSION_REVOKED',
          message: 'Unauthorized: session or device API key has been revoked.'
        });
      } catch (_) {}
      socket.disconnect(true);
      return;
    }

    const isDashboardClient = connAuth?.authenticated
      ? ['admin', 'operator', 'viewer'].includes(connAuth.role)
      : (!config.authRequired && (process.env.NODE_ENV || config.nodeEnv) !== 'production');

    if (isDashboardClient) {
      socket.join(DASHBOARD_ROOM);
    }

    if (principalKey) {
      socket.join(principalKey);
    }

    // Reject revoked sockets and rate-limit arbitrary non-telemetry inbound client events
    socket.use(([eventName], next) => {
      if (socket.data?.auth?.revoked) {
        socket.disconnect(true);
        return next(new Error('Unauthorized: session or device API key has been revoked.'));
      }
      if (eventName === 'telemetry:send') {
        return next();
      }
      const rateCheck = rateLimiter.consume(socket);
      if (!rateCheck.allowed) {
        return next(new Error('Rate limit exceeded for Socket.IO events.'));
      }
      return next();
    });

    console.log(`[Socket.IO] Client connected: ${socket.id}`);

    // ----- telemetry:send -----
    // The main inbound event from IoT devices / simulators.
    socket.on('telemetry:send', async (data, callback) => {
      // Ensure the optional acknowledgement callback is usable.
      // If the client did not pass a callback we create a no-op
      // so downstream code can call it unconditionally.
      const ack = typeof callback === 'function' ? callback : () => {};

      // --- Step 0a: Per-socket & per-client event rate limiting ---
      const rateCheck = rateLimiter.consume(socket);
      if (!rateCheck.allowed) {
        const rateMsg = `Too many telemetry events. Retry after ${rateCheck.retryAfterSeconds}s.`;
        socket.emit('telemetry:error', {
          status: 'error',
          code: 'RATE_LIMITED',
          message: rateMsg,
          retryAfterSeconds: rateCheck.retryAfterSeconds
        });
        ack({
          status: 'error',
          code: 'RATE_LIMITED',
          message: rateMsg,
          retryAfterSeconds: rateCheck.retryAfterSeconds
        });
        return;
      }

      // --- Step 0b: RBAC & Revocation Check for Authenticated Sockets ---
      const socketAuth = socket.data?.auth;
      if (socketAuth && socketAuth.revoked) {
        const revokedMsg = 'Unauthorized: session or device API key has been revoked.';
        socket.emit('telemetry:error', {
          status: 'error',
          code: 'SESSION_REVOKED',
          message: revokedMsg
        });
        ack({
          status: 'error',
          code: 'SESSION_REVOKED',
          message: revokedMsg
        });
        socket.disconnect(true);
        return;
      }
      if (socketAuth && socketAuth.authenticated && !['admin', 'operator', 'device'].includes(socketAuth.role)) {
        const forbiddenMsg = 'Forbidden: insufficient permissions to ingest telemetry.';
        socket.emit('telemetry:error', {
          status: 'error',
          message: forbiddenMsg
        });
        ack({
          status: 'error',
          message: forbiddenMsg
        });
        return;
      }

      // --- Step 1: Validate ---
      const result = validateTelemetryData(data);

      if (!result.valid) {
        // Tell the sender what was wrong.
        socket.emit('telemetry:error', {
          status: 'error',
          message: 'Validation failed for telemetry data.',
          errors: result.errors
        });

        // Also acknowledge with the error so the client's callback resolves.
        ack({
          status: 'error',
          message: 'Validation failed for telemetry data.',
          errors: result.errors
        });
        return;
      }

      if (socketAuth && socketAuth.type === 'deviceKey') {
        const scopeCheck = isTelemetryPayloadAllowedForScope(socketAuth.scope, result.sanitized);
        if (!scopeCheck.allowed) {
          socket.emit('telemetry:error', {
            status: 'error',
            message: scopeCheck.reason
          });
          ack({
            status: 'error',
            message: scopeCheck.reason
          });
          return;
        }
      }

      // --- Step 2: Persist ---
      try {
        const savedRecord = await Telemetry.create(result.sanitized);

        // Normalize to plain JavaScript object before publishing into central reactive stream
        const plainRecord = typeof savedRecord.toObject === 'function'
          ? savedRecord.toObject()
          : savedRecord;

        // Publish to central reactive stream only after successful persistence
        // (Preserves telemetry and alert processing integrity even if sender was revoked mid-flight)
        try {
          publishTelemetry(plainRecord);
        } catch (streamError) {
          console.error(`[Socket.IO] Failed to publish telemetry to stream for socket ${socket.id}:`, streamError.message);
        }

        // Re-check revocation after async DB write so a mid-flight revoked socket cannot
        // emit subsequent socket broadcasts or receive a success acknowledgement.
        if (socket.data?.auth?.revoked) {
          const revokedMsg = 'Unauthorized: session or device API key has been revoked.';
          try {
            ack({
              status: 'error',
              code: 'SESSION_REVOKED',
              message: revokedMsg
            });
          } catch (_) {}
          socket.disconnect(true);
          return;
        }

        // Build a clean response payload (matches the REST controller shape).
        const responseData = {
          id: savedRecord._id,
          timestamp: savedRecord.timestamp,
          metadata: savedRecord.metadata,
          temperature: savedRecord.temperature,
          pressure: savedRecord.pressure,
          vibration: savedRecord.vibration
        };

        // --- Step 3: Broadcast ---
        // Emit only to dashboard sockets (never to deviceKey telemetry ingestion sockets).
        io.to(DASHBOARD_ROOM).emit('telemetry:received', {
          status: 'success',
          message: 'Telemetry reading recorded and broadcast.',
          data: responseData
        });

        // Acknowledge the sender's callback with the saved data.
        ack({
          status: 'success',
          message: 'Telemetry reading recorded successfully.',
          data: responseData
        });
      } catch (error) {
        // Database write failed — do NOT broadcast partial data.
        console.error(`[Socket.IO] Database error for socket ${socket.id}:`, error.message);
        const safeDetail = config.nodeEnv === 'production'
          ? 'Database persistence error.'
          : error.message;

        socket.emit('telemetry:error', {
          status: 'error',
          message: 'Failed to persist telemetry data.',
          detail: safeDetail
        });

        ack({
          status: 'error',
          message: 'Failed to persist telemetry data.',
          detail: safeDetail
        });
      }
    });

    // ----- disconnect -----
    // Socket.IO automatically removes the socket from all rooms and from
    // the io.sockets pool, so no manual cleanup is needed.
    socket.on('disconnect', (reason) => {
      rateLimiter.removeSocket(socket.id);
      console.log(`[Socket.IO] Client disconnected: ${socket.id} (reason: ${reason})`);
    });
  });

  console.log('[Socket.IO] Server initialized and awaiting connections.');
  return io;
};

module.exports = {
  initializeSocket,
  emitAlert,
  emitRuleExecution,
  emitRuleStatus,
  disconnectUserSockets,
  disconnectDeviceKeySockets,
  getRecentRevocationCount,
  pruneExpiredRevocations,
  getIO,
  clearSocketState
};
