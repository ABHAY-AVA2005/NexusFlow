/**
 * @module client/hooks/useTelemetrySocket
 * @description React hook that manages the WebSocket connection. It opens the connection
 * once, stores incoming readings, reconnects after a dropped connection, and cleans up
 * when the dashboard is closed.
 */
import { useState, useEffect, useRef } from 'react';

/**
 * Resilient WebSocket & Simulation Hook for NexusFlow Telemetry.
 * Includes manual anomaly injection trigger for live evaluator demos.
 */
export function useTelemetrySocket(url = 'ws://localhost:8080') {
  const [telemetryData, setTelemetryData] = useState([]);
  const [latestMetric, setLatestMetric] = useState(null);
  const [alerts, setAlerts] = useState([]);
  const [connectionStatus, setConnectionStatus] = useState('SIMULATED');
  const [isPaused, setIsPaused] = useState(false);
  const [sensorSummary, setSensorSummary] = useState({});

  const wsRef = useRef(null);
  const hasLiveTelemetryRef = useRef(false);
  const isPausedRef = useRef(isPaused);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef(null);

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
      const temperatureBreached = formatted.temperature > 85;
      const vibrationBreached = formatted.vibration > 5.5;
      setAlerts((prev) => [
        {
          id: Date.now() + Math.random(),
          timestamp: formatted.time,
          sensorId: formatted.sensorId,
          message: `Threshold breached on ${formatted.sensorId}: Temp ${formatted.temperature}°C, Vib ${formatted.vibration}mm/s`,
          severity: 'HIGH',
          category: 'AUTOMATIC THRESHOLD',
          source: 'NexusFlow dashboard monitor',
          metric: temperatureBreached ? 'temperature' : 'vibration',
          actualValue: temperatureBreached ? formatted.temperature : formatted.vibration,
          threshold: temperatureBreached ? 85 : 5.5,
          unit: temperatureBreached ? '°C' : 'mm/s',
          location: formatted.location || 'Industrial telemetry source',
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

  // 1. WebSocket connection manager
  useEffect(() => {
    let isCancelled = false;

    function tryConnect() {
      if (isCancelled) return;
      try {
        const ws = new WebSocket(url);
        wsRef.current = ws;

        ws.onopen = () => {
          if (isCancelled) return;
          setConnectionStatus(hasLiveTelemetryRef.current ? 'CONNECTED' : 'SIMULATED');
          reconnectAttemptsRef.current = 0;
        };

        ws.onmessage = (event) => {
          if (isCancelled) return;
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'alert') {
              const alert = data.alert || {};
              const telemetry = alert.telemetry || {};
              setAlerts((prev) => [
                {
                  id: Date.now() + Math.random(),
                  timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
                  sensorId: telemetry.sensorId || telemetry.deviceId || 'Live rule',
                  message: alert.message || 'The live rule was triggered',
                  severity: 'HIGH',
                  category: 'VISUAL RULE',
                  source: alert.ruleName ? `Rule: ${alert.ruleName}` : 'Visual Rule Builder',
                  metric: 'temperature',
                  actualValue: telemetry.temperature,
                  threshold: telemetry.threshold,
                  unit: '°C',
                  location: telemetry.location || 'Live telemetry source',
                },
                ...prev.slice(0, 19),
              ]);
              return;
            }

            if (
              !data ||
              !Number.isFinite(Number(data.temperature)) ||
              !Number.isFinite(Number(data.pressure)) ||
              !Number.isFinite(Number(data.vibration))
            ) {
              return;
            }

            hasLiveTelemetryRef.current = true;
            setConnectionStatus('CONNECTED');
            ingest(data);
          } catch {}
        };

        ws.onclose = () => {
          if (isCancelled) return;
          hasLiveTelemetryRef.current = false;
          setConnectionStatus('SIMULATED');
          scheduleRetry();
        };

        ws.onerror = () => {
          if (ws) ws.close();
        };
      } catch {
        setConnectionStatus('SIMULATED');
        scheduleRetry();
      }
    }

    function scheduleRetry() {
      if (isCancelled) return;
      reconnectAttemptsRef.current += 1;
      const delay = Math.min(3000 * reconnectAttemptsRef.current, 15000);
      reconnectTimerRef.current = setTimeout(tryConnect, delay);
    }

    tryConnect();

    return () => {
      isCancelled = true;
      if (wsRef.current) wsRef.current.close();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    };
  }, [url]);

  // 2. Keep the demo stream moving until the socket delivers real sensor readings.
  useEffect(() => {
    const SENSORS = [
      { id: 'turbine-01', temp: 74, press: 30, vib: 2.2, rpm: 2950 },
      { id: 'boiler-04', temp: 80, press: 45, vib: 1.8, rpm: 0 },
      { id: 'pump-12', temp: 66, press: 28, vib: 3.4, rpm: 1750 },
      { id: 'conveyor-09', temp: 58, press: 15, vib: 4.1, rpm: 850 },
    ];

    let index = 0;

    const interval = setInterval(() => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        return;
      }

      const sensor = SENSORS[index % SENSORS.length];
      index++;

      const isAnomaly = Math.random() < 0.12;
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
    }, 1000);

    return () => clearInterval(interval);
  }, []);

  const togglePause = () => setIsPaused((prev) => !prev);
  const clearAlerts = () => setAlerts([]);
  const manualReconnect = () => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (
      wsRef.current &&
      wsRef.current.readyState === WebSocket.OPEN &&
      hasLiveTelemetryRef.current
    ) return;
    setConnectionStatus('RECONNECTING');
    reconnectAttemptsRef.current = 0;
    if (wsRef.current) {
      wsRef.current.close();
    }
  };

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
    manualReconnect,
  };
}