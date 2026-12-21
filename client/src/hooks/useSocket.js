import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { config } from '../config/env';

export const DEFAULT_SOCKET_RECONNECTION_ATTEMPTS = 10;
export const MAX_TRANSIENT_UNAUTHORIZED_RETRIES = 1;
const DEFAULT_REVOCATION_MESSAGE = 'Unauthorized: session has been revoked.';

/**
 * Creates a managed Socket.IO lifecycle that stops unbounded reconnects on Unauthorized
 * handshakes or explicit `auth:revoked` events, verifies session state once without looping,
 * and permits at most one bounded recovery connect only for transient Unauthorized errors.
 */
export function createSocketConnectionManager({
  ioFn = io,
  socketUrl = config.socketUrl,
  reconnectionAttempts = DEFAULT_SOCKET_RECONNECTION_ATTEMPTS,
  maxUnauthorizedRetries = MAX_TRANSIENT_UNAUTHORIZED_RETRIES,
  onStatusChange,
  onSocketIdChange,
  onLastErrorChange,
  onAlertNew,
  onTelemetryReceived,
  onRuleExecuted,
  onRuleStatus,
  onUnauthorized,
  onRevoked
} = {}) {
  let disposed = false;
  let revoked = false;
  let unauthorizedRetries = 0;
  let unauthorizedCheckInFlight = false;
  let unauthorizedLockout = false;

  const socket = ioFn(socketUrl, {
    transports: ['websocket', 'polling'],
    withCredentials: true,
    reconnection: true,
    reconnectionAttempts,
    reconnectionDelay: 1500,
    reconnectionDelayMax: 10000
  });

  const handleConnect = () => {
    if (disposed || revoked) return;
    unauthorizedRetries = 0;
    unauthorizedCheckInFlight = false;
    unauthorizedLockout = false;
    onStatusChange?.('connected');
    onSocketIdChange?.(socket.id || null);
    onLastErrorChange?.(null);
  };

  const handleDisconnect = () => {
    if (disposed || revoked) return;
    onStatusChange?.('disconnected');
    onSocketIdChange?.(null);
  };

  const handleReconnectFailed = () => {
    if (disposed || revoked) return;
    onStatusChange?.('error');
    onSocketIdChange?.(null);
  };

  const handleAuthRevoked = (payload) => {
    if (disposed || revoked) return;
    revoked = true;
    unauthorizedLockout = true;
    unauthorizedCheckInFlight = false;
    const message =
      typeof payload?.message === 'string' && payload.message.trim()
        ? payload.message.trim()
        : DEFAULT_REVOCATION_MESSAGE;
    const normalizedPayload =
      payload && typeof payload === 'object'
        ? { ...payload, message }
        : { status: 'error', code: 'SESSION_REVOKED', message };

    socket.disconnect();
    onStatusChange?.('error');
    onSocketIdChange?.(null);
    onLastErrorChange?.(message);
    onRevoked?.(normalizedPayload);
  };

  const handleConnectError = (err) => {
    if (disposed || revoked) return;
    const msg = err?.message || 'Socket.IO connection error';

    if (/Unauthorized/i.test(msg)) {
      // Stop Socket.IO's auto-reconnect timer immediately to prevent auth/reconnect storms.
      socket.disconnect();
      onStatusChange?.('error');
      onSocketIdChange?.(null);
      onLastErrorChange?.(msg);

      if (unauthorizedCheckInFlight || unauthorizedLockout) {
        return;
      }

      if (typeof onUnauthorized !== 'function') {
        unauthorizedLockout = true;
        return;
      }

      unauthorizedCheckInFlight = true;
      Promise.resolve()
        .then(() => onUnauthorized(msg))
        .then((sessionResult) => {
          unauthorizedCheckInFlight = false;
          if (disposed || revoked) return;
          const sessionStillValid = Boolean(
            sessionResult &&
              sessionResult.authenticated === true &&
              (!sessionResult.user?.role || sessionResult.user.role !== 'device')
          );

          if (sessionStillValid && unauthorizedRetries < maxUnauthorizedRetries) {
            unauthorizedRetries += 1;
            onStatusChange?.('connecting');
            socket.connect();
          } else {
            unauthorizedLockout = true;
          }
        })
        .catch(() => {
          unauthorizedCheckInFlight = false;
          if (!disposed && !revoked) {
            unauthorizedLockout = true;
          }
        });
      return;
    }

    onStatusChange?.('error');
    onSocketIdChange?.(null);
    onLastErrorChange?.(msg);
  };

  const handleAlertNew = (payload) => {
    const alertData = payload && payload.data ? payload.data : payload;
    if (alertData) {
      onAlertNew?.(alertData);
    }
  };

  const handleTelemetryReceived = (payload) => {
    const telemetryData = payload && payload.data ? payload.data : payload;
    if (telemetryData) {
      onTelemetryReceived?.(telemetryData);
    }
  };

  const handleRuleExecuted = (payload) => {
    const execData = payload && payload.data ? payload.data : payload;
    if (execData) {
      onRuleExecuted?.(execData);
    }
  };

  const handleRuleStatus = (payload) => {
    const statusData = payload && payload.data ? payload.data : payload;
    if (statusData) {
      onRuleStatus?.(statusData);
    }
  };

  socket.on('connect', handleConnect);
  socket.on('disconnect', handleDisconnect);
  socket.on('connect_error', handleConnectError);
  socket.on('auth:revoked', handleAuthRevoked);
  socket.on('alert:new', handleAlertNew);
  socket.on('telemetry:received', handleTelemetryReceived);
  socket.on('rule:executed', handleRuleExecuted);
  socket.on('rule:status', handleRuleStatus);
  socket.io?.on?.('reconnect_failed', handleReconnectFailed);

  const cleanup = () => {
    disposed = true;
    socket.off('connect', handleConnect);
    socket.off('disconnect', handleDisconnect);
    socket.off('connect_error', handleConnectError);
    socket.off('auth:revoked', handleAuthRevoked);
    socket.off('alert:new', handleAlertNew);
    socket.off('telemetry:received', handleTelemetryReceived);
    socket.off('rule:executed', handleRuleExecuted);
    socket.off('rule:status', handleRuleStatus);
    socket.io?.off?.('reconnect_failed', handleReconnectFailed);
    socket.disconnect();
  };

  return {
    socket,
    cleanup
  };
}

/**
 * Manages a single Socket.IO connection to the NexusFlow backend using cookie credentials,
 * listening to `auth:revoked`, `alert:new`, `telemetry:received`, `rule:executed`, and `rule:status`.
 * Only connects when `enabled` is true and recreates the connection whenever `sessionKey` changes.
 */
export function useSocket({
  enabled = true,
  sessionKey = '',
  onAlertNew,
  onTelemetryReceived,
  onRuleExecuted,
  onRuleStatus,
  onUnauthorized,
  onRevoked
} = {}) {
  const [status, setStatus] = useState(enabled ? 'connecting' : 'disconnected');
  const [socketId, setSocketId] = useState(null);
  const [lastError, setLastError] = useState(null);

  const onAlertRef = useRef(onAlertNew);
  const onTelemetryRef = useRef(onTelemetryReceived);
  const onRuleExecutedRef = useRef(onRuleExecuted);
  const onRuleStatusRef = useRef(onRuleStatus);
  const onUnauthorizedRef = useRef(onUnauthorized);
  const onRevokedRef = useRef(onRevoked);

  useEffect(() => {
    onAlertRef.current = onAlertNew;
  }, [onAlertNew]);

  useEffect(() => {
    onTelemetryRef.current = onTelemetryReceived;
  }, [onTelemetryReceived]);

  useEffect(() => {
    onRuleExecutedRef.current = onRuleExecuted;
  }, [onRuleExecuted]);

  useEffect(() => {
    onRuleStatusRef.current = onRuleStatus;
  }, [onRuleStatus]);

  useEffect(() => {
    onUnauthorizedRef.current = onUnauthorized;
  }, [onUnauthorized]);

  useEffect(() => {
    onRevokedRef.current = onRevoked;
  }, [onRevoked]);

  useEffect(() => {
    if (!enabled) {
      setStatus('disconnected');
      setSocketId(null);
      setLastError(null);
      return undefined;
    }

    setStatus('connecting');
    setSocketId(null);
    setLastError(null);

    const manager = createSocketConnectionManager({
      onStatusChange: setStatus,
      onSocketIdChange: setSocketId,
      onLastErrorChange: setLastError,
      onAlertNew: (data) => onAlertRef.current?.(data),
      onTelemetryReceived: (data) => onTelemetryRef.current?.(data),
      onRuleExecuted: (data) => onRuleExecutedRef.current?.(data),
      onRuleStatus: (data) => onRuleStatusRef.current?.(data),
      onUnauthorized: (msg) => onUnauthorizedRef.current?.(msg),
      onRevoked: (payload) => onRevokedRef.current?.(payload)
    });

    return () => {
      manager.cleanup();
    };
  }, [enabled, sessionKey]);

  return {
    status,
    isConnected: status === 'connected',
    socketId,
    lastError
  };
}
