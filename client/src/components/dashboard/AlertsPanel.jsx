import React, { useState, useEffect, useRef } from 'react';

const WEBHOOK_ENDPOINT = 'http://localhost:5000/api/alerts/webhook';

export default function AlertsPanel({ alerts, onClear }) {
  const [filter, setFilter] = useState('ALL'); // 'ALL' | 'CRITICAL'
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [webhookEnabled, setWebhookEnabled] = useState(false);
  const [dispatchStatus, setDispatchStatus] = useState({});
  const dispatchedIdsRef = useRef(new Set());

  // Web Audio API chime synthesizer (self-contained, no external audio files required)
  const playAlertChime = () => {
    if (!soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, ctx.currentTime); // A5 note
      osc.frequency.exponentialRampToValueAtTime(440, ctx.currentTime + 0.25); // ramp to A4

      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.25);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start();
      osc.stop(ctx.currentTime + 0.25);
    } catch {}
  };

  // Dispatch alert payload to backend webhook receiver (with graceful offline mock-SMS fallback)
  const dispatchWebhook = async (alert) => {
    if (!alert || dispatchStatus[alert.id]?.state === 'sending') return;

    setDispatchStatus((prev) => ({
      ...prev,
      [alert.id]: { state: 'sending', label: 'Sending...' },
    }));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);

    try {
      const response = await fetch(WEBHOOK_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          incidentId: `INC-${Math.floor(alert.id)}`,
          sensorId: alert.sensorId,
          severity: alert.severity || 'HIGH',
          message: alert.message,
          timestamp: alert.timestamp,
          channel: 'DASHBOARD_WEBHOOK',
        }),
      });

      clearTimeout(timer);

      if (response.ok) {
        const data = await response.json();
        setDispatchStatus((prev) => ({
          ...prev,
          [alert.id]: { state: 'sent', label: `✓ Webhook (${data.deliveryId.slice(-4)})` },
        }));
        return;
      }
      throw new Error(`HTTP ${response.status}`);
    } catch {
      clearTimeout(timer);
      // Graceful offline fallback when running frontend standalone demo without backend server
      setDispatchStatus((prev) => ({
        ...prev,
        [alert.id]: { state: 'simulated', label: '📱 Mock SMS Queued' },
      }));
    }
  };

  // Play chime & optionally auto-dispatch webhook on new critical alert
  useEffect(() => {
    if (alerts.length > 0 && alerts[0].severity === 'HIGH') {
      const latestAlert = alerts[0];
      playAlertChime();

      if (webhookEnabled && !dispatchedIdsRef.current.has(latestAlert.id)) {
        dispatchedIdsRef.current.add(latestAlert.id);
        dispatchWebhook(latestAlert);
      }
    }
  }, [alerts.length, webhookEnabled]);

  // Export alert log to JSON file
  const exportAlerts = () => {
    if (alerts.length === 0) return;
    const enrichedAlerts = alerts.map((a) => ({
      ...a,
      webhookDispatch: dispatchStatus[a.id]?.label || 'Not dispatched',
    }));
    const blob = new Blob([JSON.stringify(enrichedAlerts, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nexusflow-alerts-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const exportAlertsCsv = () => {
    if (alerts.length === 0) return;
    const headers = ['ID', 'Timestamp', 'Sensor', 'Severity', 'Message', 'WebhookStatus'];
    const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const rows = alerts.map((a) =>
      [
        a.id,
        a.timestamp,
        a.sensorId,
        a.severity || 'HIGH',
        a.message,
        dispatchStatus[a.id]?.label || 'Not dispatched',
      ]
        .map(escapeCsv)
        .join(',')
    );
    const csvContent = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nexusflow-alerts-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const criticalAlerts = alerts.filter((a) => a.severity === 'HIGH');
  const filteredAlerts = filter === 'CRITICAL' ? criticalAlerts : alerts;

  return (
    <div
      style={{
        background: '#0d1b2a',
        borderRadius: '12px',
        padding: '20px',
        border: '1px solid #1e293b',
        color: '#e0e1dd',
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        maxHeight: '400px',
        boxShadow: '0 4px 20px rgba(0,0,0,0.3)',
      }}
      
    >
      {/* Top Header, Webhook & Sound Toggles */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', gap: '8px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#f87171', fontWeight: '600' }}>
            🚨 Anomaly & Rule Alerts
          </h3>
          <span
            style={{
              background: '#ef444422',
              color: '#ef4444',
              borderRadius: '999px',
              padding: '2px 8px',
              fontSize: '0.75rem',
              fontWeight: 'bold',
            }}
          >
            {alerts.length}
          </span>
        </div>

        <div style={{ display: 'flex', gap: '6px' }}>
          <button
            onClick={() => setWebhookEnabled(!webhookEnabled)}
            title="Auto-dispatch critical alerts to /api/alerts/webhook"
            style={{
              background: webhookEnabled ? '#38bdf822' : '#1e293b',
              color: webhookEnabled ? '#38bdf8' : '#94a3b8',
              border: `1px solid ${webhookEnabled ? '#38bdf8' : '#334155'}`,
              borderRadius: '6px',
              padding: '4px 10px',
              fontSize: '0.73rem',
              cursor: 'pointer',
              transition: 'all 0.2s',
            }}
          >
            {webhookEnabled ? '📡 Webhook ON' : '📡 Webhook OFF'}
          </button>

          <button
            onClick={() => setSoundEnabled(!soundEnabled)}
            title="Toggle audio alert chime"
            style={{
              background: soundEnabled ? '#10b98122' : '#1e293b',
              color: soundEnabled ? '#10b981' : '#94a3b8',
              border: `1px solid ${soundEnabled ? '#10b981' : '#334155'}`,
              borderRadius: '6px',
              padding: '4px 10px',
              fontSize: '0.73rem',
              cursor: 'pointer',
              transition: 'all 0.2s',
            }}
          >
            {soundEnabled ? '🔔 Sound ON' : '🔕 Sound OFF'}
          </button>
        </div>
      </div>

      {/* Filter Tabs & Action Buttons */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', gap: '6px' }}>
        <div style={{ display: 'flex', gap: '6px' }}>
          <button
            onClick={() => setFilter('ALL')}
            style={{
              background: filter === 'ALL' ? '#38bdf822' : 'transparent',
              color: filter === 'ALL' ? '#38bdf8' : '#64748b',
              border: `1px solid ${filter === 'ALL' ? '#38bdf8' : 'transparent'}`,
              borderRadius: '6px',
              padding: '3px 8px',
              fontSize: '0.75rem',
              cursor: 'pointer',
            }}
          >
            All ({alerts.length})
          </button>
          <button
            onClick={() => setFilter('CRITICAL')}
            style={{
              background: filter === 'CRITICAL' ? '#ef444422' : 'transparent',
              color: filter === 'CRITICAL' ? '#ef4444' : '#64748b',
              border: `1px solid ${filter === 'CRITICAL' ? '#ef4444' : 'transparent'}`,
              borderRadius: '6px',
              padding: '3px 8px',
              fontSize: '0.75rem',
              cursor: 'pointer',
            }}
          >
            Critical ({criticalAlerts.length})
          </button>
        </div>

        <div style={{ display: 'flex', gap: '6px' }}>
          {alerts.length > 0 && (
            <button
              onClick={exportAlerts}
              title="Export alert history to JSON"
              style={{
                background: 'transparent',
                border: '1px solid #334155',
                color: '#38bdf8',
                borderRadius: '6px',
                padding: '3px 8px',
                fontSize: '0.72rem',
                cursor: 'pointer',
              }}
            >
              📥 Export
            </button>
          )}
          {alerts.length > 0 && (
            <button
              onClick={exportAlertsCsv}
              title="Export alert history to CSV"
              style={{
                background: 'transparent',
                border: '1px solid #334155',
                color: '#10b981',
                borderRadius: '6px',
                padding: '3px 8px',
                fontSize: '0.72rem',
                cursor: 'pointer',
              }}
            >
              📊 CSV
            </button>
          )}
          {alerts.length > 0 && (
            <button
              onClick={() => {
                setDispatchStatus({});
                dispatchedIdsRef.current.clear();
                onClear();
              }}
              style={{
                background: 'transparent',
                border: '1px solid #334155',
                color: '#94a3b8',
                borderRadius: '6px',
                padding: '3px 8px',
                fontSize: '0.72rem',
                cursor: 'pointer',
              }}
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {/* Alert Feed */}
      <div style={{ overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '8px' }}>
        {filteredAlerts.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '36px 12px', color: '#64748b', fontSize: '0.85rem' }}>
            ✅ No anomalies detected. System operating within normal thresholds.
          </div>
        ) : (
          filteredAlerts.map((alert) => {
            const status = dispatchStatus[alert.id];
            return (
              <div
                key={alert.id}
                style={{
                  background: '#1b263b',
                  borderLeft: '4px solid #ef4444',
                  padding: '10px 14px',
                  borderRadius: '6px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.75rem' }}>
                  <strong style={{ color: '#fca5a5' }}>{alert.sensorId}</strong>
                  <span style={{ color: '#94a3b8', fontSize: '0.7rem' }}>{alert.timestamp}</span>
                </div>
                <div style={{ fontSize: '0.8rem', color: '#e2e8f0' }}>{alert.message}</div>

                {/* Per-Alert Webhook / Mock SMS Dispatch Action */}
                <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center' }}>
                  {status ? (
                    <span
                      style={{
                        fontSize: '0.7rem',
                        padding: '2px 8px',
                        borderRadius: '999px',
                        background:
                          status.state === 'sent'
                            ? '#10b98122'
                            : status.state === 'simulated'
                            ? '#f59e0b22'
                            : '#38bdf822',
                        color:
                          status.state === 'sent'
                            ? '#10b981'
                            : status.state === 'simulated'
                            ? '#f59e0b'
                            : '#38bdf8',
                        border: `1px solid ${
                          status.state === 'sent'
                            ? '#10b98144'
                            : status.state === 'simulated'
                            ? '#f59e0b44'
                            : '#38bdf844'
                        }`,
                      }}
                    >
                      {status.label}
                    </span>
                  ) : (
                    <button
                      onClick={() => dispatchWebhook(alert)}
                      title="Manually dispatch this alert to Webhook / Mock SMS gateway"
                      style={{
                        background: '#0f172a',
                        color: '#38bdf8',
                        border: '1px solid #334155',
                        borderRadius: '5px',
                        padding: '2px 8px',
                        fontSize: '0.7rem',
                        cursor: 'pointer',
                      }}
                    >
                      📤 Notify Webhook
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}