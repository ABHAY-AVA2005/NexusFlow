import React, { useState, useEffect } from 'react';
import { useTelemetrySocket } from '../../hooks/useTelemetrySocket';
import MetricsCard from './MetricsCard';
import SensorChart from './SensorChart';
import AlertsPanel from './AlertsPanel';
import AlertToast from './AlertToast';
import SensorThresholds from './SensorThresholds';

const MACHINE_IDS = ['turbine-01', 'boiler-04', 'pump-12', 'conveyor-09'];

export default function TelemetryDashboard() {
  const {
    telemetryData,
    alerts,
    connectionStatus,
    isPaused,
    togglePause,
    triggerManualAnomaly,
    sensorSummary,
    clearAlerts,
    simProfile,
    setSimProfile,
  } = useTelemetrySocket();

  const [activeToast, setActiveToast] = useState(null);
  const [totalEvents, setTotalEvents] = useState(0);
  const [uptime, setUptime] = useState(0);
  const [isConfigOpen, setIsConfigOpen] = useState(false);
  const [selectedSensor, setSelectedSensor] = useState('ALL');

  // Default calibrated safety thresholds per machine node
  const [thresholds, setThresholds] = useState({
    'turbine-01': { maxTemp: 85, maxVib: 5.5 },
    'boiler-04': { maxTemp: 92, maxVib: 4.5 },
    'pump-12': { maxTemp: 78, maxVib: 5.0 },
    'conveyor-09': { maxTemp: 70, maxVib: 5.2 },
  });

  // Uptime session counter
  useEffect(() => {
    const timer = setInterval(() => setUptime((prev) => prev + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  // Track total event count
  useEffect(() => {
    if (telemetryData.length > 0) {
      setTotalEvents((prev) => prev + 1);
    }
  }, [telemetryData]);

  // Trigger floating toast when a new critical alert is logged
  useEffect(() => {
    if (alerts.length > 0 && alerts[0].severity === 'HIGH') {
      setActiveToast(alerts[0]);
    }
  }, [alerts.length]);

  const activeSensors = Object.keys(sensorSummary);

  const visibleTelemetry =
    selectedSensor === 'ALL'
      ? telemetryData
      : telemetryData.filter((item) => item.sensorId === selectedSensor);

  const visibleAlerts =
    selectedSensor === 'ALL'
      ? alerts
      : alerts.filter((alert) => alert.sensorId === selectedSensor);

  const formatUptime = (seconds) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}m ${secs < 10 ? '0' : ''}${secs}s`;
  };

  const getStatusBadge = () => {
    switch (connectionStatus) {
      case 'CONNECTED':
        return { label: 'WebSocket Live', color: '#10b981' };
      case 'RECONNECTING':
        return { label: 'Reconnecting...', color: '#f59e0b' };
      case 'SIMULATED':
      default:
        return { label: 'Simulated Stream', color: '#38bdf8' };
    }
  };

  const status = getStatusBadge();

  return (
    <div style={{ padding: '24px', background: '#07111f', minHeight: '100vh', color: '#e0e1dd' }}>
      {/* Calibration Modal */}
      {isConfigOpen && (
        <SensorThresholds
          thresholds={thresholds}
          onSave={(newThresholds) => setThresholds(newThresholds)}
          onClose={() => setIsConfigOpen(false)}
        />
      )}

      {/* Floating Critical Alert Toast Banner */}
      <AlertToast alert={activeToast} onDismiss={() => setActiveToast(null)} />

      {/* Top Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <h1 style={{ margin: 0, fontSize: '1.6rem', color: '#f8fafc', fontWeight: 'bold' }}>
            ⚡ NexusFlow Telemetry & Rule Monitor
          </h1>
          <p style={{ margin: '4px 0 0 0', color: '#64748b', fontSize: '0.85rem' }}>
            Industrial IoT telemetry streaming pipeline & reactive rule compilation engine
          </p>
        </div>

        {/* Controls Bar */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          {/* Calibrate Thresholds Button */}
          <button
            onClick={() => setIsConfigOpen(true)}
            style={{
              background: '#1e293b',
              color: '#38bdf8',
              border: '1px solid #38bdf866',
              borderRadius: '6px',
              padding: '6px 12px',
              fontSize: '0.8rem',
              cursor: 'pointer',
              fontWeight: '500',
            }}
          > <select
            value={simProfile}
            onChange={(e) => setSimProfile(e.target.value)}
            title="Switch live telemetry simulation operating profile"
            style={{
              background: '#0d1b2a',
              color: simProfile === 'stress' ? '#f87171' : '#e2e8f0',
              border: `1px solid ${simProfile === 'stress' ? '#ef444466' : '#334155'}`,
              borderRadius: '6px',
              padding: '6px 10px',
              fontSize: '0.8rem',
              cursor: 'pointer',
              fontWeight: '500',
            }}
          >
            <option value="normal">🟢 Profile: Normal</option>
            <option value="stress">🔥 Profile: Stress (40% Spikes)</option>
            <option value="boiler_focus">🏭 Profile: Boiler-04 Focus</option>
          </select>
            ⚙️ Calibrate
          </button>

          {/* Instant Anomaly Spike Trigger Button */}
          <button
            onClick={() => triggerManualAnomaly(selectedSensor === 'ALL' ? 'turbine-01' : selectedSensor)}
            title="Inject an immediate critical temperature spike for live demonstration"
            style={{
              background: '#ef444422',
              color: '#f87171',
              border: '1px solid #ef444488',
              borderRadius: '6px',
              padding: '6px 14px',
              fontSize: '0.8rem',
              cursor: 'pointer',
              fontWeight: '600',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <span>⚡</span> Trigger Anomaly Spike
          </button>

          {/* Pause / Resume Button */}
          <button
            onClick={togglePause}
            style={{
              background: isPaused ? '#ef444422' : '#1e293b',
              color: isPaused ? '#ef4444' : '#94a3b8',
              border: `1px solid ${isPaused ? '#ef4444' : '#334155'}`,
              borderRadius: '6px',
              padding: '6px 12px',
              fontSize: '0.8rem',
              cursor: 'pointer',
              fontWeight: '500',
            }}
          >
            {isPaused ? '▶ Resume Stream' : '⏸ Pause Stream'}
          </button>

          {/* Connection State Badge */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '0.8rem',
              background: '#0d1b2a',
              border: `1px solid ${status.color}44`,
              padding: '6px 12px',
              borderRadius: '8px',
            }}
          >
            <span
              style={{
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                background: status.color,
                boxShadow: `0 0 8px ${status.color}`,
              }}
            />
            <span style={{ color: status.color, fontWeight: '500' }}>{status.label}</span>
          </div>
        </div>
      </div>

      {/* Session Telemetry Statistics Strip */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: '12px',
          marginBottom: '20px',
        }}
      >
        <div style={{ background: '#0d1b2a', border: '1px solid #1e293b', borderRadius: '8px', padding: '12px 16px' }}>
          <span style={{ fontSize: '0.72rem', color: '#64748b' }}>Active Nodes</span>
          <div style={{ fontSize: '1.15rem', fontWeight: 'bold', color: '#38bdf8' }}>
            {activeSensors.length || 4} Machines Online
          </div>
        </div>

        <div style={{ background: '#0d1b2a', border: '1px solid #1e293b', borderRadius: '8px', padding: '12px 16px' }}>
          <span style={{ fontSize: '0.72rem', color: '#64748b' }}>Events Processed</span>
          <div style={{ fontSize: '1.15rem', fontWeight: 'bold', color: '#f8fafc' }}>
            {totalEvents.toLocaleString()} Telemetry Points
          </div>
        </div>

        <div style={{ background: '#0d1b2a', border: '1px solid #1e293b', borderRadius: '8px', padding: '12px 16px' }}>
          <span style={{ fontSize: '0.72rem', color: '#64748b' }}>Anomalies Flagged</span>
          <div style={{ fontSize: '1.15rem', fontWeight: 'bold', color: alerts.length > 0 ? '#ef4444' : '#10b981' }}>
            {alerts.length} Safety Violations
          </div>
        </div>

        <div style={{ background: '#0d1b2a', border: '1px solid #1e293b', borderRadius: '8px', padding: '12px 16px' }}>
          <span style={{ fontSize: '0.72rem', color: '#64748b' }}>Session Uptime</span>
          <div style={{ fontSize: '1.15rem', fontWeight: 'bold', color: '#94a3b8' }}>
            {formatUptime(uptime)}
          </div>
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
          gap: '12px',
          marginBottom: '20px',
        }}
      >
        <div style={{ padding: '12px', border: '1px solid #334155', borderRadius: '8px', background: '#0d1b2a' }}>
          <div style={{ color: '#38bdf8', fontSize: '0.78rem', fontWeight: 700 }}>AUTOMATIC MONITORING</div>
          <div style={{ marginTop: 5, color: '#94a3b8', fontSize: '0.75rem', lineHeight: 1.5 }}>
            Always watches temperature above 85°C and vibration above 5.5 mm/s. No setup is required.
          </div>
        </div>
        <div style={{ padding: '12px', border: '1px solid #334155', borderRadius: '8px', background: '#0d1b2a' }}>
          <div style={{ color: '#fbbf24', fontSize: '0.78rem', fontWeight: 700 }}>VISUAL RULE BUILDER</div>
          <div style={{ marginTop: 5, color: '#94a3b8', fontSize: '0.75rem', lineHeight: 1.5 }}>
            Lets operators create additional rules, choose a machine, set custom limits, test safely, and start or stop each rule independently.
          </div>
        </div>
      </div>

      {/* Metrics Grid */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '16px', marginBottom: '20px' }}>
        {activeSensors.length > 0 ? (
          activeSensors.map((id) => (
            <MetricsCard
              key={id}
              sensorId={id}
              data={sensorSummary[id]}
              threshold={thresholds[id]}
              isSelected={selectedSensor === id}
              onSelect={() => setSelectedSensor((prev) => (prev === id ? 'ALL' : id))}
            />
          ))
        ) : (
          MACHINE_IDS.map((id) => (
            <MetricsCard
              key={id}
              sensorId={id}
              threshold={thresholds[id]}
              isSelected={selectedSensor === id}
              onSelect={() => setSelectedSensor((prev) => (prev === id ? 'ALL' : id))}
              data={{
                temperature: 75.0,
                pressure: 30.0,
                vibration: 2.1,
                rpm: 2950,
                status: 'NORMAL',
                time: 'Initializing...',
              }}
            />
          ))
        )}
      </div>

      {/* Machine Focus Filter Bar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '0.78rem', color: '#94a3b8', fontWeight: '600' }}>Focus Node:</span>
        {['ALL', ...MACHINE_IDS].map((id) => {
          const isActive = selectedSensor === id;
          return (
            <button
              key={id}
              onClick={() => setSelectedSensor(id)}
              style={{
                background: isActive ? '#38bdf822' : '#0d1b2a',
                color: isActive ? '#38bdf8' : '#94a3b8',
                border: `1px solid ${isActive ? '#38bdf8' : '#1e293b'}`,
                borderRadius: '999px',
                padding: '4px 12px',
                fontSize: '0.75rem',
                cursor: 'pointer',
                fontWeight: isActive ? '600' : '400',
              }}
            >
              {id === 'ALL' ? 'All Machines' : id}
            </button>
          );
        })}
      </div>

      {/* Live Stream Chart & Alerts Layout */}
      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: '20px', flexWrap: 'wrap' }}>
        <SensorChart data={visibleTelemetry} />
        <AlertsPanel alerts={visibleAlerts} onClear={clearAlerts} />
      </div>
    </div>
  );
}