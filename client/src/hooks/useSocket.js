import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { config } from '../config/env';

/**
 * Manages a single Socket.IO connection to the NexusFlow backend,
 * listening to `alert:new`, `telemetry:received`, `rule:executed`, and `rule:status`.
 */
export function useSocket({
  onAlertNew,
  onTelemetryReceived,
  onRuleExecuted,
  onRuleStatus
} = {}) {
  const [status, setStatus] = useState('connecting'); // connecting | connected | disconnected | error
  const [socketId, setSocketId] = useState(null);
  const [lastError, setLastError] = useState(null);

  const onAlertRef = useRef(onAlertNew);
  const onTelemetryRef = useRef(onTelemetryReceived);
  const onRuleExecutedRef = useRef(onRuleExecuted);
  const onRuleStatusRef = useRef(onRuleStatus);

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
    const socket = io(config.socketUrl, {
      transports: ['websocket', 'polling'],
      withCredentials: true,
      ...(config.apiKey ? { auth: { apiKey: config.apiKey } } : {}),
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1500
    });

    const handleConnect = () => {
      setStatus('connected');
      setSocketId(socket.id || null);
      setLastError(null);
    };

    const handleDisconnect = () => {
      setStatus('disconnected');
      setSocketId(null);
    };

    const handleConnectError = (err) => {
      setStatus('error');
      setSocketId(null);
      setLastError(err?.message || 'Socket.IO connection error');
    };

    const handleAlertNew = (payload) => {
      const alertData = payload && payload.data ? payload.data : payload;
      if (alertData && typeof onAlertRef.current === 'function') {
        onAlertRef.current(alertData);
      }
    };

    const handleTelemetryReceived = (payload) => {
      const telemetryData = payload && payload.data ? payload.data : payload;
      if (telemetryData && typeof onTelemetryRef.current === 'function') {
        onTelemetryRef.current(telemetryData);
      }
    };

    const handleRuleExecuted = (payload) => {
      const execData = payload && payload.data ? payload.data : payload;
      if (execData && typeof onRuleExecutedRef.current === 'function') {
        onRuleExecutedRef.current(execData);
      }
    };

    const handleRuleStatus = (payload) => {
      const statusData = payload && payload.data ? payload.data : payload;
      if (statusData && typeof onRuleStatusRef.current === 'function') {
        onRuleStatusRef.current(statusData);
      }
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect_error', handleConnectError);
    socket.on('alert:new', handleAlertNew);
    socket.on('telemetry:received', handleTelemetryReceived);
    socket.on('rule:executed', handleRuleExecuted);
    socket.on('rule:status', handleRuleStatus);

    return () => {
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('connect_error', handleConnectError);
      socket.off('alert:new', handleAlertNew);
      socket.off('telemetry:received', handleTelemetryReceived);
      socket.off('rule:executed', handleRuleExecuted);
      socket.off('rule:status', handleRuleStatus);
      socket.disconnect();
    };
  }, []);

  return {
    status,
    isConnected: status === 'connected',
    socketId,
    lastError
  };
}
