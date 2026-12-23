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
const User = require('../models/user.model');
const DeviceKey = require('../models/deviceKey.model');
const { isTelemetryPayloadAllowedForScope } = require('./auth.service');
const { validateTelemetryData } = require('../validators/telemetryValidator');
const Telemetry = require('../models/telemetry.model');
const { publishTelemetry } = require('./telemetryStream.service');
const { createRateLimitStore } = require('./rateLimitStore.service');
const {
  getRedisClients,
  getRedisKeyPrefix,
  isRedisEnabled,
  isRedisReady,
  publishRevocationEvent,
  onRevocationEvent,
  onRedisReconnect,
  onRedisDisconnect
} = require('./redis.service');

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
const _activeCleanupCallbacks = new Set();
const _quarantinedDashboardSockets = new Set();
let _dashboardQuarantined = false;
let _lastSuccessfulReconcileAt = null;
let _reconcileInFlight = false;
let _lastReconcileWarnAt = 0;

const warnReconcileThrottled = (msg) => {
  const now = Date.now();
  if (now - _lastReconcileWarnAt >= 5000) {
    _lastReconcileWarnAt = now;
    console.warn(msg);
  }
};

const isDashboardEligibleRole = (auth) => {
  if (auth && auth.authenticated) {
    return ['admin', 'operator', 'viewer'].includes(auth.role);
  }
  return !config.authRequired && (process.env.NODE_ENV || config.nodeEnv) !== 'production';
};

const quarantineDashboardRoom = (ioInstance = _io, reason = 'revocation_sync_degraded') => {
  _dashboardQuarantined = true;
  if (!ioInstance) return 0;

  const room = ioInstance.sockets.adapter?.rooms?.get(DASHBOARD_ROOM);
  let moved = 0;
  if (room && room.size > 0) {
    for (const socketId of Array.from(room)) {
      const sock = ioInstance.sockets.sockets.get(socketId);
      if (!sock) continue;
      sock.leave(DASHBOARD_ROOM);
      if (isDashboardEligibleRole(sock.data?.auth) && !sock.data?.auth?.revoked) {
        _quarantinedDashboardSockets.add(socketId);
      }
      moved += 1;
    }
  }

  if (moved > 0) {
    warnReconcileThrottled(
      `[Socket.IO] Quarantined ${moved} dashboard socket(s) pending MongoDB authorization reconciliation (${reason}).`
    );
  }
  return moved;
};

const restoreVerifiedDashboardSockets = (ioInstance = _io, verifiedSocketIds = null) => {
  if (!ioInstance) return 0;
  const candidateIds = verifiedSocketIds
    ? Array.from(verifiedSocketIds)
    : Array.from(_quarantinedDashboardSockets);
  let restored = 0;

  for (const socketId of candidateIds) {
    const sock = ioInstance.sockets.sockets.get(socketId);
    if (!sock || !sock.connected || sock.data?.auth?.revoked) {
      _quarantinedDashboardSockets.delete(socketId);
      continue;
    }
    if (isDashboardEligibleRole(sock.data?.auth)) {
      const wasQuarantined = _quarantinedDashboardSockets.has(socketId);
      const alreadyInDashboard = sock.rooms && sock.rooms.has(DASHBOARD_ROOM);
      sock.join(DASHBOARD_ROOM);
      if (wasQuarantined || !alreadyInDashboard) {
        restored += 1;
      }
    }
    _quarantinedDashboardSockets.delete(socketId);
  }
  return restored;
};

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
 * Creates a bounded fixed-window rate limiter for Socket.IO events:
 *  - Per-socket quota (`socket.id`) stays local to the owning instance.
 *  - Per-client quota (`user:<id>` / `deviceKey:<id>` / `ip:<addr>`) uses
 *    the shared Redis store when `REDIS_ENABLED=true`, or bounded local memory
 *    in single-instance mode.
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
  const clientKeyPrefix = typeof options.clientKeyPrefix === 'string' && options.clientKeyPrefix.trim()
    ? options.clientKeyPrefix.trim()
    : 'ws:client:';

  const socketBuckets = new Map();
  const ownsClientStore = !options.clientStore;
  const clientStore = options.clientStore || createRateLimitStore({
    maxEntries,
    sweepIntervalMs: Math.min(windowMs, 60000)
  });

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of socketBuckets.entries()) {
      if (entry.resetAt <= now) socketBuckets.delete(key);
    }
  }, Math.min(windowMs, 60000));

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  const incrementLocalBucket = (map, key, limit, now) => {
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

  const evaluateResults = (sockRes, clientRes) => {
    if (clientRes && clientRes.unavailable) {
      return {
        allowed: false,
        unavailable: true,
        code: clientRes.code || 'RATE_LIMIT_UNAVAILABLE',
        retryAfterSeconds: clientRes.retryAfterSeconds || 5
      };
    }

    if (sockRes.exceeded || !clientRes.allowed) {
      return {
        allowed: false,
        unavailable: false,
        code: 'RATE_LIMITED',
        retryAfterSeconds: Math.max(
          sockRes.exceeded ? sockRes.retryAfterSeconds : 0,
          clientRes.allowed ? 0 : (clientRes.retryAfterSeconds || 1),
          1
        )
      };
    }

    return { allowed: true, unavailable: false, retryAfterSeconds: 0 };
  };

  const consume = (socket) => {
    if (!enabled) {
      return { allowed: true, unavailable: false, retryAfterSeconds: 0 };
    }
    const now = Date.now();
    const sockRes = incrementLocalBucket(socketBuckets, String(socket?.id || 'unknown'), maxEvents, now);
    const clientKey = `${clientKeyPrefix}${getSocketClientKey(socket)}`;
    const clientOutcome = clientStore.consume(clientKey, windowMs, clientMaxEvents);

    if (clientOutcome && typeof clientOutcome.then === 'function') {
      return clientOutcome
        .then((clientRes) => evaluateResults(sockRes, clientRes))
        .catch(() => ({
          allowed: false,
          unavailable: true,
          code: 'RATE_LIMIT_UNAVAILABLE',
          retryAfterSeconds: 5
        }));
    }

    return evaluateResults(sockRes, clientOutcome);
  };

  const removeSocket = (socketId) => {
    if (socketId) {
      socketBuckets.delete(String(socketId));
    }
  };

  const stop = () => {
    clearInterval(cleanupTimer);
    socketBuckets.clear();
    if (ownsClientStore && typeof clientStore.stop === 'function') {
      clientStore.stop();
    }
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

const disconnectRoomSockets = (
  roomName,
  reason = 'Unauthorized: session revoked.',
  ttlMs = DEFAULT_REVOCATION_TTL_MS,
  ioInstance = _io
) => {
  if (!roomName) return 0;
  // Record revocation even when no socket is currently in the room so mid-handshake sockets are rejected
  recordPrincipalRevocation(roomName, ttlMs);

  if (!ioInstance) return 0;
  const matchedIds = new Set();
  const room = ioInstance.sockets.adapter?.rooms?.get(roomName);
  if (room && room.size > 0) {
    for (const id of room) matchedIds.add(id);
  }
  // Also scan connected sockets in case a socket was quarantined before finishing room setup
  if (ioInstance.sockets?.sockets) {
    for (const [id, sock] of ioInstance.sockets.sockets.entries()) {
      if (getPrincipalRoomKey(sock.data?.auth) === roomName) {
        matchedIds.add(id);
      }
    }
  }
  if (matchedIds.size === 0) return 0;

  let count = 0;
  for (const socketId of matchedIds) {
    const sock = ioInstance.sockets.sockets.get(socketId);
    if (!sock) continue;
    sock.data.auth = {
      authenticated: true,
      type: 'revoked',
      role: 'revoked',
      revoked: true
    };
    sock.leave(DASHBOARD_ROOM);
    sock.leave(roomName);
    _quarantinedDashboardSockets.delete(socketId);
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

/**
 * Revalidates all currently connected user and device-key sockets against MongoDB
 * (the authoritative source of revocation state).
 *
 * - On success: disconnects invalid/inactive/deleted/role-changed/tokenVersion-mismatched/expired
 *   principals and restores verified dashboard sockets into `DASHBOARD_ROOM`.
 * - On MongoDB error: keeps dashboard sockets quarantined until a future verification succeeds
 *   so revoked sockets cannot receive sensitive outgoing broadcasts.
 */
const reconcileActiveSocketPrincipals = async (ioInstance = _io, options = {}) => {
  if (!ioInstance) {
    return { ok: true, skipped: true, reason: 'no_io', revokedCount: 0, restoredCount: 0 };
  }
  if (_reconcileInFlight) {
    return { ok: false, skipped: true, reason: 'in_flight', revokedCount: 0, restoredCount: 0 };
  }

  const sockets = ioInstance.sockets?.sockets;
  if (!sockets || sockets.size === 0) {
    _lastSuccessfulReconcileAt = Date.now();
    _quarantinedDashboardSockets.clear();
    if (!options.keepQuarantine) {
      _dashboardQuarantined = false;
    }
    return { ok: true, checkedUsers: 0, checkedDeviceKeys: 0, revokedCount: 0, restoredCount: 0 };
  }

  _reconcileInFlight = true;
  const userIds = new Set();
  const deviceKeyIds = new Set();
  const dashboardCandidateIds = new Set();

  try {
    for (const [socketId, sock] of sockets.entries()) {
      const auth = sock.data?.auth;
      if (!sock.connected) continue;
      if (auth?.revoked) {
        sock.leave(DASHBOARD_ROOM);
        _quarantinedDashboardSockets.delete(socketId);
        sock.disconnect(true);
        continue;
      }
      if (auth?.authenticated) {
        if (auth.type === 'user' && auth.userId) {
          userIds.add(String(auth.userId));
        } else if (auth.type === 'deviceKey' && auth.keyId) {
          deviceKeyIds.add(String(auth.keyId));
        }
      }
      if (_quarantinedDashboardSockets.has(socketId) || isDashboardEligibleRole(auth)) {
        dashboardCandidateIds.add(socketId);
      }
    }

    const userLookupFn = typeof options.findUsersFn === 'function'
      ? options.findUsersFn
      : async (ids) => User.find(
          { _id: { $in: ids } },
          { role: 1, active: 1, tokenVersion: 1 }
        ).lean();

    const keyLookupFn = typeof options.findDeviceKeysFn === 'function'
      ? options.findDeviceKeysFn
      : async (ids) => DeviceKey.find(
          { keyId: { $in: ids } },
          { keyId: 1, active: 1, expiresAt: 1 }
        ).lean();

    const [userDocs, keyDocs] = await Promise.all([
      userIds.size > 0 ? userLookupFn(Array.from(userIds)) : Promise.resolve([]),
      deviceKeyIds.size > 0 ? keyLookupFn(Array.from(deviceKeyIds)) : Promise.resolve([])
    ]);

    const usersById = new Map((Array.isArray(userDocs) ? userDocs : []).map((u) => [String(u._id), u]));
    const keysById = new Map((Array.isArray(keyDocs) ? keyDocs : []).map((k) => [String(k.keyId), k]));
    const nowMs = Date.now();

    let revokedCount = 0;
    const verifiedDashboardIds = new Set();

    for (const [socketId, sock] of sockets.entries()) {
      const auth = sock.data?.auth;
      if (!sock.connected || !auth || auth.revoked) continue;

      if (auth.type === 'user' && auth.userId) {
        const userId = String(auth.userId);
        // Skip sockets that connected after the query snapshot was taken;
        // they stay quarantined until the next reconciliation verifies them.
        if (!userIds.has(userId)) {
          continue;
        }
        const userDoc = usersById.get(userId);
        const dbTokenVersion = Number.isInteger(userDoc?.tokenVersion) ? userDoc.tokenVersion : 0;
        const sockTokenVersion = Number.isInteger(auth.tokenVersion) ? auth.tokenVersion : 0;

        if (!userDoc || userDoc.active !== true) {
          revokedCount += disconnectRoomSockets(
            `user:${userId}`,
            'Unauthorized: user account has been disabled.',
            undefined,
            ioInstance
          );
          continue;
        }
        if (userDoc.role !== auth.role) {
          revokedCount += disconnectRoomSockets(
            `user:${userId}`,
            'Unauthorized: user role changed; please reconnect.',
            undefined,
            ioInstance
          );
          continue;
        }
        if (dbTokenVersion !== sockTokenVersion) {
          revokedCount += disconnectRoomSockets(
            `user:${userId}`,
            'Unauthorized: session token has been revoked.',
            undefined,
            ioInstance
          );
          continue;
        }
      } else if (auth.type === 'deviceKey' && auth.keyId) {
        const keyId = String(auth.keyId);
        // Skip device keys that connected after the query snapshot was taken.
        if (!deviceKeyIds.has(keyId)) {
          continue;
        }
        const keyDoc = keysById.get(keyId);
        const isExpired = keyDoc?.expiresAt && new Date(keyDoc.expiresAt).getTime() <= nowMs;
        if (!keyDoc || keyDoc.active !== true || isExpired) {
          revokedCount += disconnectRoomSockets(
            `deviceKey:${keyId}`,
            `Unauthorized: device key "${keyId}" has been revoked or expired.`,
            undefined,
            ioInstance
          );
          continue;
        }
      }

      if (dashboardCandidateIds.has(socketId) && isDashboardEligibleRole(auth)) {
        verifiedDashboardIds.add(socketId);
      }
    }

    const restoredCount = restoreVerifiedDashboardSockets(ioInstance, verifiedDashboardIds);
    _lastSuccessfulReconcileAt = Date.now();
    // Preserve quarantine until EVERY quarantined socket has passed MongoDB verification
    if (
      !options.keepQuarantine &&
      _quarantinedDashboardSockets.size === 0 &&
      (!isRedisEnabled() || isRedisReady())
    ) {
      _dashboardQuarantined = false;
    }

    return {
      ok: true,
      checkedUsers: userIds.size,
      checkedDeviceKeys: deviceKeyIds.size,
      revokedCount,
      restoredCount
    };
  } catch (err) {
    // Keep affected dashboard sockets quarantined until MongoDB verification succeeds
    quarantineDashboardRoom(ioInstance, 'reconcile_db_error');
    warnReconcileThrottled(
      `[Socket.IO] Principal reconciliation failed (sockets remain quarantined): ${err.message}`
    );
    return { ok: false, error: err.message, revokedCount: 0, restoredCount: 0 };
  } finally {
    _reconcileInFlight = false;
  }
};

const emitRevocationWithPropagation = (principalKey, reason, options = {}) => {
  const localDisconnected = disconnectRoomSockets(principalKey, reason, options.ttlMs);
  const propagatePromise = isRedisEnabled()
    ? publishRevocationEvent({ principalKey, reason, ttlMs: options.ttlMs })
    : Promise.resolve({ propagated: false, skipped: true });

  if (typeof options.onDistributedResult === 'function') {
    propagatePromise.then(options.onDistributedResult).catch(() => {});
  }
  return { localDisconnected, propagatePromise };
};

const disconnectUserSockets = (userId, reason = 'Unauthorized: user session revoked.', options = {}) => {
  const cleanId = String(userId || '').trim();
  if (!cleanId) return 0;
  return emitRevocationWithPropagation(`user:${cleanId}`, reason, options).localDisconnected;
};

const disconnectDeviceKeySockets = (keyId, reason = 'Unauthorized: device API key revoked.', options = {}) => {
  const cleanId = String(keyId || '').trim();
  if (!cleanId) return 0;
  return emitRevocationWithPropagation(`deviceKey:${cleanId}`, reason, options).localDisconnected;
};

const revokeUserSocketsDistributed = async (userId, reason = 'Unauthorized: user session revoked.', options = {}) => {
  const cleanId = String(userId || '').trim();
  if (!cleanId) return { localDisconnected: 0, distributedPropagated: false };
  const { localDisconnected, propagatePromise } = emitRevocationWithPropagation(`user:${cleanId}`, reason, options);
  const pubRes = await propagatePromise;
  return {
    localDisconnected,
    distributedPropagated: Boolean(pubRes?.propagated),
    ...(pubRes?.skipped && { skipped: true }),
    ...(pubRes?.error && { error: pubRes.error })
  };
};

const revokeDeviceKeySocketsDistributed = async (
  keyId,
  reason = 'Unauthorized: device API key revoked.',
  options = {}
) => {
  const cleanId = String(keyId || '').trim();
  if (!cleanId) return { localDisconnected: 0, distributedPropagated: false };
  const { localDisconnected, propagatePromise } = emitRevocationWithPropagation(
    `deviceKey:${cleanId}`,
    reason,
    options
  );
  const pubRes = await propagatePromise;
  return {
    localDisconnected,
    distributedPropagated: Boolean(pubRes?.propagated),
    ...(pubRes?.skipped && { skipped: true }),
    ...(pubRes?.error && { error: pubRes.error })
  };
};

const getRevocationStatus = () => ({
  dashboardQuarantined: _dashboardQuarantined,
  quarantinedCount: _quarantinedDashboardSockets.size,
  lastSuccessfulReconcileAt: _lastSuccessfulReconcileAt
});

const clearSocketState = () => {
  _io = null;
  _emittedAlertIds.clear();
  _recentRevocations.clear();
  _quarantinedDashboardSockets.clear();
  _dashboardQuarantined = false;
  _lastSuccessfulReconcileAt = null;
  _reconcileInFlight = false;
  for (const timer of _activeRevocationTimers) {
    clearInterval(timer);
    clearTimeout(timer);
  }
  _activeRevocationTimers.clear();
  for (const unsub of _activeCleanupCallbacks) {
    try { unsub(); } catch (_) {}
  }
  _activeCleanupCallbacks.clear();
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

  // Attach Redis adapter for cross-instance broadcasting when Redis is enabled
  if (options.adapter) {
    io.adapter(options.adapter);
  } else if (isRedisEnabled()) {
    const { pubClient, subClient } = getRedisClients();
    if (pubClient && subClient && isRedisReady()) {
      const { createAdapter } = require('@socket.io/redis-adapter');
      io.adapter(createAdapter(pubClient, subClient, { key: `${getRedisKeyPrefix()}socket.io` }));
      console.log('[Socket.IO] Redis adapter attached for cross-instance broadcasting.');
    }
  }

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

  // Bounded non-overlapping principal reconciler (target intervals; subject to MongoDB & event-loop timing)
  const reconcileEnabled = options.enableReconciler !== undefined
    ? Boolean(options.enableReconciler)
    : isRedisEnabled();
  const normalReconcileMs = Number.isFinite(options.reconcileIntervalMs) && options.reconcileIntervalMs > 0
    ? options.reconcileIntervalMs
    : config.socketRevocationReconcileIntervalMs;
  const degradedReconcileMs = Number.isFinite(options.degradedReconcileIntervalMs) &&
    options.degradedReconcileIntervalMs > 0
      ? options.degradedReconcileIntervalMs
      : config.socketRevocationReconcileDegradedIntervalMs;

  let reconcileTimer = null;
  let ioClosed = false;

  const scheduleNextReconcile = () => {
    if (!reconcileEnabled || ioClosed) return;
    if (reconcileTimer) {
      clearTimeout(reconcileTimer);
      _activeRevocationTimers.delete(reconcileTimer);
    }
    const useDegraded = _dashboardQuarantined || (isRedisEnabled() && !isRedisReady());
    const delayMs = useDegraded ? degradedReconcileMs : normalReconcileMs;
    reconcileTimer = setTimeout(async () => {
      _activeRevocationTimers.delete(reconcileTimer);
      reconcileTimer = null;
      if (ioClosed) return;
      await reconcileActiveSocketPrincipals(io, options.reconcileOptions || {});
      scheduleNextReconcile();
    }, delayMs);
    if (typeof reconcileTimer.unref === 'function') {
      reconcileTimer.unref();
    }
    _activeRevocationTimers.add(reconcileTimer);
  };

  if (reconcileEnabled) {
    scheduleNextReconcile();
  }

  const unsubRevocation = onRevocationEvent((evt) => {
    if (ioClosed) return;
    disconnectRoomSockets(evt.principalKey, evt.reason, evt.ttlMs, io);
  });
  const unsubDisconnect = onRedisDisconnect((reason) => {
    if (ioClosed) return;
    quarantineDashboardRoom(io, reason);
    if (reconcileEnabled) {
      scheduleNextReconcile();
    }
  });
  const unsubReconnect = onRedisReconnect(() => {
    if (ioClosed) return;
    reconcileActiveSocketPrincipals(io, options.reconcileOptions || {})
      .finally(() => {
        if (reconcileEnabled && !ioClosed) {
          scheduleNextReconcile();
        }
      });
  });
  _activeCleanupCallbacks.add(unsubRevocation);
  _activeCleanupCallbacks.add(unsubDisconnect);
  _activeCleanupCallbacks.add(unsubReconnect);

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
    ioClosed = true;
    try {
      return await originalClose(...args);
    } finally {
      clearInterval(revocationCleanupTimer);
      _activeRevocationTimers.delete(revocationCleanupTimer);
      if (reconcileTimer) {
        clearTimeout(reconcileTimer);
        _activeRevocationTimers.delete(reconcileTimer);
        reconcileTimer = null;
      }
      unsubRevocation();
      unsubDisconnect();
      unsubReconnect();
      _activeCleanupCallbacks.delete(unsubRevocation);
      _activeCleanupCallbacks.delete(unsubDisconnect);
      _activeCleanupCallbacks.delete(unsubReconnect);
      rateLimiter.stop();
      _activeLimiters.delete(rateLimiter);
      if (_io === io) {
        _io = null;
        _quarantinedDashboardSockets.clear();
        _dashboardQuarantined = false;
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

    const isDashboardClient = isDashboardEligibleRole(connAuth);

    if (isDashboardClient) {
      if (_dashboardQuarantined || (isRedisEnabled() && !isRedisReady())) {
        // Keep new dashboard sockets quarantined until reconciliation verifies principals
        _quarantinedDashboardSockets.add(socket.id);
      } else {
        socket.join(DASHBOARD_ROOM);
      }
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
      const outcome = rateLimiter.consume(socket);
      const handleRate = (rateCheck) => {
        if (!rateCheck.allowed) {
          return next(
            new Error(
              rateCheck.unavailable
                ? 'Rate limit service unavailable. Please retry shortly.'
                : 'Rate limit exceeded for Socket.IO events.'
            )
          );
        }
        return next();
      };
      if (outcome && typeof outcome.then === 'function') {
        outcome.then(handleRate).catch(() => next(new Error('Rate limit service unavailable. Please retry shortly.')));
        return;
      }
      return handleRate(outcome);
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
      const rateCheck = await Promise.resolve(rateLimiter.consume(socket));
      if (!rateCheck.allowed) {
        const isUnavailable = Boolean(rateCheck.unavailable);
        const rateCode = isUnavailable ? 'RATE_LIMIT_UNAVAILABLE' : 'RATE_LIMITED';
        const rateMsg = isUnavailable
          ? 'Rate limit service temporarily unavailable. Please retry shortly.'
          : `Too many telemetry events. Retry after ${rateCheck.retryAfterSeconds}s.`;
        socket.emit('telemetry:error', {
          status: 'error',
          code: rateCode,
          message: rateMsg,
          retryAfterSeconds: rateCheck.retryAfterSeconds
        });
        ack({
          status: 'error',
          code: rateCode,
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
      _quarantinedDashboardSockets.delete(socket.id);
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
  revokeUserSocketsDistributed,
  revokeDeviceKeySocketsDistributed,
  quarantineDashboardRoom,
  restoreVerifiedDashboardSockets,
  reconcileActiveSocketPrincipals,
  getRevocationStatus,
  getRecentRevocationCount,
  pruneExpiredRevocations,
  getIO,
  clearSocketState
};
