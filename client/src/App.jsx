import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Bell, X } from 'lucide-react';
import { Layout } from './components/Layout';
import { StatusBadge } from './components/StatusBadge';
import { DashboardPage } from './pages/DashboardPage';
import { TelemetryPage } from './pages/TelemetryPage';
import { AlertsPage } from './pages/AlertsPage';
import { useSocket } from './hooks/useSocket';
import { fetchAlerts, fetchHealth, fetchRules, fetchTelemetry } from './services/api';

export default function App() {
  const [activePage, setActivePage] = useState('dashboard');
  const [health, setHealth] = useState(null);
  const [rules, setRules] = useState([]);
  const [telemetryRecords, setTelemetryRecords] = useState([]);
  const [alerts, setAlerts] = useState([]);
  const [totalAlerts, setTotalAlerts] = useState(0);
  const [openAlertsCount, setOpenAlertsCount] = useState(0);

  const [loading, setLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [refreshSignal, setRefreshSignal] = useState(0);

  const [liveAlertEvent, setLiveAlertEvent] = useState(null);
  const [liveTelemetryEvent, setLiveTelemetryEvent] = useState(null);
  const [liveAlertToast, setLiveAlertToast] = useState(null);

  const loadDashboardData = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    setIsRefreshing(true);
    setError('');

    const healthInfo = await fetchHealth();
    setHealth(healthInfo);

    if (!healthInfo.reachable) {
      setError('Backend server is unreachable. Start the Express server on port 5000 and retry.');
      setLoading(false);
      setIsRefreshing(false);
      return;
    }

    try {
      const [telemetryRes, rulesRes, alertsRes, openAlertsRes] = await Promise.all([
        fetchTelemetry({ limit: 100, sort: 'desc' }),
        fetchRules(),
        fetchAlerts({ limit: 10, sort: 'newest' }),
        fetchAlerts({ status: 'open', limit: 1 })
      ]);

      setTelemetryRecords(Array.isArray(telemetryRes.data) ? telemetryRes.data : []);
      setRules(Array.isArray(rulesRes.data) ? rulesRes.data : []);
      setAlerts(Array.isArray(alertsRes.data) ? alertsRes.data : []);
      setTotalAlerts(alertsRes.pagination?.total ?? 0);
      setOpenAlertsCount(openAlertsRes.pagination?.total ?? 0);
    } catch (err) {
      setError(err.message || 'Failed to load dashboard data from backend APIs.');
    } finally {
      setLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadDashboardData();
  }, [loadDashboardData]);

  // Periodic health check so API/MongoDB indicator updates automatically
  useEffect(() => {
    const timer = setInterval(async () => {
      const nextHealth = await fetchHealth();
      setHealth(nextHealth);
    }, 30000);
    return () => clearInterval(timer);
  }, []);

  const handleAlertNew = useCallback((incomingAlert) => {
    const normalized = {
      ...incomingAlert,
      _id: incomingAlert.id || incomingAlert._id,
      createdAt: incomingAlert.timestamp || incomingAlert.createdAt
    };

    setLiveAlertEvent(normalized);
    setLiveAlertToast(normalized);

    setAlerts((prev) => {
      const id = normalized._id;
      if (id && prev.some((a) => (a._id || a.id) === id)) {
        return prev;
      }
      setTotalAlerts((c) => c + 1);
      if ((normalized.status || 'open') === 'open') {
        setOpenAlertsCount((c) => c + 1);
      }
      return [normalized, ...prev].slice(0, 10);
    });
  }, []);

  const handleTelemetryReceived = useCallback((incomingTelemetry) => {
    setLiveTelemetryEvent(incomingTelemetry);
    setTelemetryRecords((prev) => {
      const id = incomingTelemetry.id || incomingTelemetry._id;
      if (id && prev.some((r) => (r._id || r.id) === id)) {
        return prev;
      }
      return [incomingTelemetry, ...prev].slice(0, 100);
    });
  }, []);

  const { status: socketStatus } = useSocket({
    onAlertNew: handleAlertNew,
    onTelemetryReceived: handleTelemetryReceived
  });

  const totalDevices = useMemo(() => {
    const ids = new Set();
    for (const rec of telemetryRecords) {
      const devId = rec?.metadata?.deviceId;
      if (devId) ids.add(devId);
    }
    return ids.size;
  }, [telemetryRecords]);

  const handleGlobalRefresh = () => {
    loadDashboardData({ silent: true });
    setRefreshSignal((s) => s + 1);
  };

  return (
    <Layout
      activePage={activePage}
      onNavigate={setActivePage}
      health={health}
      socketStatus={socketStatus}
      openAlertCount={openAlertsCount}
      onRefresh={handleGlobalRefresh}
      isRefreshing={isRefreshing}
    >
      {liveAlertToast && (
        <div className="live-toast" role="status">
          <div className="live-toast-content">
            <Bell size={16} />
            <StatusBadge value={liveAlertToast.severity} />
            <span>
              <strong>{liveAlertToast.ruleName || liveAlertToast.graphId}</strong> on{' '}
              <strong>{liveAlertToast.deviceId}</strong>: {liveAlertToast.message}
            </span>
          </div>
          <div className="live-toast-actions">
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => {
                setActivePage('alerts');
                setLiveAlertToast(null);
              }}
            >
              View Alerts
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => setLiveAlertToast(null)}
              aria-label="Dismiss notification"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {activePage === 'dashboard' && (
        <DashboardPage
          health={health}
          socketStatus={socketStatus}
          loading={loading}
          error={error}
          rules={rules}
          telemetryRecords={telemetryRecords}
          totalDevices={totalDevices}
          alerts={alerts}
          totalAlerts={totalAlerts}
          openAlertsCount={openAlertsCount}
          onRetry={() => loadDashboardData()}
          onNavigate={setActivePage}
        />
      )}

      {activePage === 'telemetry' && (
        <TelemetryPage
          liveTelemetryEvent={liveTelemetryEvent}
          refreshSignal={refreshSignal}
        />
      )}

      {activePage === 'alerts' && (
        <AlertsPage
          liveAlertEvent={liveAlertEvent}
          refreshSignal={refreshSignal}
          onAlertsMutated={() => loadDashboardData({ silent: true })}
        />
      )}
    </Layout>
  );
}
