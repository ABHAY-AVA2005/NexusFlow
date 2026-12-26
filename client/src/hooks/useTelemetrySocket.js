import { useState, useEffect, useRef } from 'react';
import { io } from 'socket.io-client';

/**
 * Resilient Socket.IO & Simulation Hook for NexusFlow Telemetry.
 * Includes manual anomaly injection trigger and live operating profiles.
 */
export function useTelemetrySocket(url = 'http://localhost:4000') {
  const [telemetryData, setTelemetryData] = useState([]);
  const [latestMetric, setLatestMetric] = useState(null);
  const [alerts, setAlerts] = useState([]);
  const [connectionStatus, setConnectionStatus] = useState('SIMULATED');
  const [isPaused, setIsPaused] = useState(false);
  const [sensorSummary, setSensorSummary] = useState({});
  const [simProfile, setSimProfile] = useState('normal'); // 'normal' | 'stress' | 'boiler_focus'

  const socketRef = useRef(null);
  const isPausedRef = useRef(isPaused);

  // Sync ref with pause state
  useEffect(() => {
    isPausedRef.current = isPaused;
  }, [isPaused]);

  // Central ingestion function for both WebSocket and Simulated stream
  const ingest = (item) => {
    if (isPausedRef.current) return;

    const formatted = {
      ...item,
      time: item.timestamp
        ? new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    };

    setLatestMetric(formatted);

    // Keep sliding window of latest 20 points for chart
    setTelemetryData((prev) => [...prev.slice(-19), formatted]);

    // Update sensor card summary
    setSensorSummary((prev) => ({
      ...prev,
      [formatted.sensorId]: formatted,
    }));

    // Trigger alert if anomaly or high threshold
    if (formatted.anomaly || formatted.temperature > 85 || formatted.vibration > 5.5) {
      setAlerts((prev) => [
        {
          id: Date.now() + Math.random(),
          timestamp: formatted.time,
          sensorId: formatted.sensorId,
          message: `Threshold breached on ${formatted.sensorId}: Temp ${formatted.temperature}°C, Vib ${formatted.vibration}mm/s`,
          severity: 'HIGH',
        },
        ...prev.slice(0, 19),
      ]);
    }
  };

  // Manual anomaly injection method (instant trigger for live evaluator demonstrations)
  const triggerManualAnomaly = (sensorId = 'turbine-01') => {
    const criticalTelemetry = {
      sensorId: sensorId,
      temperature: Number((Math.random() * 8 + 92).toFixed(1)), // 92°C - 100°C
      pressure: Number((Math.random() * 10 + 45).toFixed(1)),
      vibration: Number((Math.random() * 2.5 + 6.5).toFixed(2)), // 6.5 - 9.0 mm/s
      rpm: Math.floor(Math.random() * 400 + 3400),
      anomaly: true,
      status: 'CRITICAL',
      timestamp: new Date().toISOString(),
    };
    ingest(criticalTelemetry);
  };

  // 1. Socket.IO connection manager
  useEffect(() => {
    const socket = io(url, {
      transports: ['websocket', 'polling'],
      reconnectionDelay: 2000,
      reconnectionDelayMax: 10000,
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnectionStatus('CONNECTED');
    });

    socket.on('telemetry:received', (payload) => {
      const item = payload?.data || payload;
      const sensorId = item?.sensorId || item?.machineId || item?.metadata?.deviceId;
      if (item && sensorId) {
        ingest({
          ...item,
          sensorId,
        });
      }
    });

    socket.on('alert:new', (alertDoc) => {
      if (!alertDoc || isPausedRef.current) return;
      setAlerts((prev) => [
        {
          id: alertDoc._id || alertDoc.id || Date.now() + Math.random(),
          timestamp: alertDoc.timestamp
            ? new Date(alertDoc.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
            : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
          sensorId: alertDoc.sensorId || alertDoc.machineId || 'unknown',
          message: alertDoc.message || `Alert triggered on ${alertDoc.sensorId || 'sensor'}`,
          severity: alertDoc.severity || 'HIGH',
        },
        ...prev.slice(0, 19),
      ]);
    });

    socket.on('disconnect', () => {
      setConnectionStatus('SIMULATED');
    });

    socket.on('connect_error', () => {
      setConnectionStatus('SIMULATED');
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [url]);

  // 2. Stable simulation stream: emits based on selected simProfile whenever WebSocket is offline
  useEffect(() => {
    const PROFILE_CONFIG = {
      normal: { anomalyRate: 0.08, intervalMs: 1000 },
      stress: { anomalyRate: 0.40, intervalMs: 600 },
      boiler_focus: { anomalyRate: 0.25, intervalMs: 800, focusSensorId: 'boiler-04' },
    };

    const activeCfg = PROFILE_CONFIG[simProfile] || PROFILE_CONFIG.normal;

    const SENSORS = [
      { id: 'turbine-01', temp: 74, press: 30, vib: 2.2, rpm: 2950 },
      { id: 'boiler-04', temp: 80, press: 45, vib: 1.8, rpm: 0 },
      { id: 'pump-12', temp: 66, press: 28, vib: 3.4, rpm: 1750 },
      { id: 'conveyor-09', temp: 58, press: 15, vib: 4.1, rpm: 850 },
    ];

    const activeSensors = activeCfg.focusSensorId
      ? SENSORS.filter((s) => s.id === activeCfg.focusSensorId)
      : SENSORS;

    let index = 0;

    const interval = setInterval(() => {
      if (socketRef.current && socketRef.current.connected) {
        return;
      }

      const sensor = activeSensors[index % activeSensors.length];
      index++;

      const isAnomaly = Math.random() < activeCfg.anomalyRate;
      const temp = isAnomaly
        ? Number((Math.random() * 15 + 88).toFixed(1))
        : Number((sensor.temp + (Math.random() * 6 - 3)).toFixed(1));
      const vib = isAnomaly
        ? Number((Math.random() * 3 + 5.6).toFixed(2))
        : Number((sensor.vib + (Math.random() * 0.8 - 0.4)).toFixed(2));
      const press = Number((sensor.press + (Math.random() * 4 - 2)).toFixed(1));
      const rpm = sensor.rpm > 0 ? sensor.rpm + Math.floor(Math.random() * 60 - 30) : 0;

      ingest({
        sensorId: sensor.id,
        temperature: temp,
        pressure: press,
        vibration: vib,
        rpm: rpm,
        anomaly: isAnomaly,
        status: isAnomaly ? 'CRITICAL' : temp > 82 ? 'WARNING' : 'OPTIMAL',
        timestamp: new Date().toISOString(),
      });
    }, activeCfg.intervalMs);

    return () => clearInterval(interval);
  }, [simProfile]);

  const togglePause = () => setIsPaused((prev) => !prev);
  const clearAlerts = () => setAlerts([]);

  return {
    telemetryData,
    latestMetric,
    alerts,
    connectionStatus,
    isPaused,
    togglePause,
    triggerManualAnomaly,
    sensorSummary,
    clearAlerts,
    simProfile,
    setSimProfile,
  };
}