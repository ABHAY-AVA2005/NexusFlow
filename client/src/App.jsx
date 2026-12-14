import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, X } from 'lucide-react';
import { Layout } from './components/Layout';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LoadingState } from './components/StateNotice';
import { StatusBadge } from './components/StatusBadge';
import { DashboardPage } from './pages/DashboardPage';
import { TelemetryPage } from './pages/TelemetryPage';
import { AlertsPage } from './pages/AlertsPage';
import { useSocket } from './hooks/useSocket';
import { fetchAlerts, fetchHealth, fetchRules, fetchTelemetry } from './services/api';

const RulesPage = lazy(() =>
  import('./pages/RulesPage').then((mod) => ({ default: mod.RulesPage }))
);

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
  const [liveRuleEvent, setLiveRuleEvent] = useState(null);
  const [liveAlertToast, setLiveAlertToast] = useState(null);
  const seenAlertIdsRef = useRef(new Set());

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

      const nextAlerts = Array.isArray(alertsRes.data) ? alertsRes.data : [];
      for (const a of nextAlerts) {
        const id = a._id || a.id;
        if (id) seenAlertIdsRef.current.add(id);
      }
      setTelemetryRecords(Array.isArray(telemetryRes.data) ? telemetryRes.data : []);
      setRules(Array.isArray(rulesRes.data) ? rulesRes.data : []);
      setAlerts(nextAlerts);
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

    const id = normalized._id;
    if (id && seenAlertIdsRef.current.has(id)) {
      return;
    }
    if (id) {
      seenAlertIdsRef.current.add(id);
      if (seenAlertIdsRef.current.size > 500) {
        const oldest = seenAlertIdsRef.current.values().next().value;
        seenAlertIdsRef.current.delete(oldest);
      }
    }

    setTotalAlerts((c) => c + 1);
    if ((normalized.status || 'open') === 'open') {
      setOpenAlertsCount((c) => c + 1);
    }
    setAlerts((prev) => [normalized, ...prev].slice(0, 10));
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

  const handleRuleExecuted = useCallback((execData) => {
    if (!execData?.graphId) return;
    setLiveRuleEvent({ kind: 'executed', ...execData, _eventSeq: Date.now() + Math.random() });
    setRules((prev) =>
      prev.map((rule) =>
        rule.graphId === execData.graphId
          ? {
              ...rule,
              active: true,
              isLive: true,
              runtime: {
                ...(rule.runtime || {}),
                graphId: execData.graphId,
                name: execData.name || rule.name,
                executionCount: execData.executionCount,
                alertCount: execData.alertCount,
                lastAlertAt: execData.lastAlertAt ?? rule.runtime?.lastAlertAt ?? null,
                activatedAt: execData.activatedAt ?? rule.runtime?.activatedAt ?? null
              }
            }
          : rule
      )
    );
  }, []);

  const handleRuleStatus = useCallback(
    (statusData) => {
      if (!statusData?.graphId) return;
      setLiveRuleEvent({ kind: 'status', ...statusData, _eventSeq: Date.now() + Math.random() });

      if (statusData.event === 'deleted') {
        setRules((prev) => prev.filter((rule) => rule.graphId !== statusData.graphId));
        return;
      }

      if (statusData.event === 'created' || statusData.event === 'updated') {
        fetchRules()
          .then((res) => {
            if (Array.isArray(res?.data)) {
              setRules(res.data);
            }
          })
          .catch(() => {});
        return;
      }

      setRules((prev) =>
        prev.map((rule) =>
          rule.graphId === statusData.graphId
            ? {
                ...rule,
                active: Boolean(statusData.active),
                isLive: Boolean(statusData.isLive),
                runtime: statusData.isLive
                  ? { ...(rule.runtime || {}), ...(statusData.runtime || {}) }
                  : null
              }
            : rule
        )
      );
    },
    []
  );

  const { status: socketStatus } = useSocket({
    onAlertNew: handleAlertNew,
    onTelemetryReceived: handleTelemetryReceived,
    onRuleExecuted: handleRuleExecuted,
    onRuleStatus: handleRuleStatus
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

      <ErrorBoundary
        resetKey={activePage}
        onRetry={() => setRefreshSignal((s) => s + 1)}
        onReturnHome={() => setActivePage('dashboard')}
      >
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

        {activePage === 'rules' && (
          <ErrorBoundary
            fallbackTitle="Unable to load Visual Rule Builder"
            resetKey={refreshSignal}
            onRetry={() => setRefreshSignal((s) => s + 1)}
            onReturnHome={() => setActivePage('dashboard')}
          >
            <Suspense fallback={<LoadingState message="Loading visual rule builder..." />}>
              <RulesPage
                liveRuleEvent={liveRuleEvent}
                refreshSignal={refreshSignal}
                onRulesMutated={() => loadDashboardData({ silent: true })}
              />
            </Suspense>
          </ErrorBoundary>
        )}

        {activePage === 'alerts' && (
          <AlertsPage
            liveAlertEvent={liveAlertEvent}
            refreshSignal={refreshSignal}
            onAlertsMutated={() => loadDashboardData({ silent: true })}
          />
        )}
      </ErrorBoundary>
    </Layout>
  );
}
