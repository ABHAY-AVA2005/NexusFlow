import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, ShieldAlert, X } from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { Layout } from './components/Layout';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ErrorBanner, LoadingState } from './components/StateNotice';
import { StatusBadge } from './components/StatusBadge';
import { DashboardPage } from './pages/DashboardPage';
import { TelemetryPage } from './pages/TelemetryPage';
import { AlertsPage } from './pages/AlertsPage';
import { LoginPage } from './pages/LoginPage';
import { UsersPage } from './pages/UsersPage';
import { DeviceKeysPage } from './pages/DeviceKeysPage';
import { useSocket } from './hooks/useSocket';
import { fetchAlerts, fetchHealth, fetchRules, fetchTelemetry } from './services/api';
import {
  clearTrackedDashboardState,
  createEmptyDashboardSession,
  resolveAuthSessionCleanup
} from './utils/dashboardSession';

const RulesPage = lazy(() =>
  import('./pages/RulesPage').then((mod) => ({ default: mod.RulesPage }))
);

export function AppShell({ initialPage = 'dashboard' }) {
  const {
    authLoading,
    authenticated,
    authRequired,
    user,
    sessionError,
    authNotice,
    forbiddenMessage,
    permissions,
    canAccess,
    restoreSession,
    login,
    logout,
    handleRevoked,
    clearForbidden,
    clearAuthNotice
  } = useAuth();

  const [activePage, setActivePage] = useState(initialPage);
  const [showLoginView, setShowLoginView] = useState(false);

  const [health, setHealth] = useState(null);
  const [dashboardSession, setDashboardSession] = useState(createEmptyDashboardSession);
  const {
    rules,
    telemetryRecords,
    alerts,
    totalAlerts,
    openAlertsCount,
    liveAlertEvent,
    liveTelemetryEvent,
    liveRuleEvent,
    liveAlertToast
  } = dashboardSession;

  const [loading, setLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [revokingSession, setRevokingSession] = useState(false);
  const [revokedLock, setRevokedLock] = useState(null);

  const seenAlertIdsRef = useRef(new Set());
  const dashboardFetchSeqRef = useRef(0);
  const revocationSeqRef = useRef(0);
  const prevAuthRef = useRef({
    authenticated,
    authRequired,
    userId: user?.id ? String(user.id) : '',
    userRole: user?.role ? String(user.role) : ''
  });

  const clearSessionData = useCallback(() => {
    clearTrackedDashboardState({
      seenAlertIds: seenAlertIdsRef.current,
      fetchSeqRef: dashboardFetchSeqRef,
      setDashboardSession,
      setError,
      setLoading,
      setIsRefreshing,
      setSessionEpoch
    });
  }, []);

  const canLoadDashboard =
    !authLoading &&
    !revokingSession &&
    (!authRequired || authenticated) &&
    permissions.canViewDashboard &&
    !showLoginView;

  useEffect(() => {
    if (authLoading) return;
    const nextAuth = {
      authenticated,
      authRequired,
      userId: user?.id ? String(user.id) : '',
      userRole: user?.role ? String(user.role) : ''
    };
    const roleChangedWhileAuthenticated =
      prevAuthRef.current.authenticated &&
      nextAuth.authenticated &&
      prevAuthRef.current.userId === nextAuth.userId &&
      Boolean(prevAuthRef.current.userRole) &&
      Boolean(nextAuth.userRole) &&
      prevAuthRef.current.userRole !== nextAuth.userRole;

    const cleanupDecision = resolveAuthSessionCleanup(prevAuthRef.current, nextAuth);
    prevAuthRef.current = nextAuth;

    if (cleanupDecision.shouldClear || roleChangedWhileAuthenticated) {
      clearSessionData();
    }
    if (cleanupDecision.resetNavigation || roleChangedWhileAuthenticated) {
      setShowLoginView(false);
      setActivePage('dashboard');
    }
    if (
      cleanupDecision.shouldClear ||
      roleChangedWhileAuthenticated ||
      !nextAuth.authenticated
    ) {
      setRevokedLock(null);
    }
  }, [authLoading, authenticated, authRequired, user?.id, user?.role, clearSessionData]);

  const loadDashboardData = useCallback(async ({ silent = false } = {}) => {
    if (!canLoadDashboard) return;
    const fetchSeq = ++dashboardFetchSeqRef.current;
    if (!silent) setLoading(true);
    setIsRefreshing(true);
    setError('');

    const healthInfo = await fetchHealth();
    if (fetchSeq !== dashboardFetchSeqRef.current) return;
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

      if (fetchSeq !== dashboardFetchSeqRef.current) return;

      const nextAlerts = Array.isArray(alertsRes.data) ? alertsRes.data : [];
      for (const a of nextAlerts) {
        const id = a._id || a.id;
        if (id) seenAlertIdsRef.current.add(id);
      }

      setDashboardSession((prev) => ({
        ...prev,
        telemetryRecords: Array.isArray(telemetryRes.data) ? telemetryRes.data : [],
        rules: Array.isArray(rulesRes.data) ? rulesRes.data : [],
        alerts: nextAlerts,
        totalAlerts: alertsRes.pagination?.total ?? 0,
        openAlertsCount: openAlertsRes.pagination?.total ?? 0
      }));
    } catch (err) {
      if (fetchSeq !== dashboardFetchSeqRef.current) return;
      if (err?.status !== 401) {
        setError(err.message || 'Failed to load dashboard data from backend APIs.');
      }
    } finally {
      if (fetchSeq === dashboardFetchSeqRef.current) {
        setLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [canLoadDashboard, user?.role]);

  useEffect(() => {
    if (canLoadDashboard) {
      loadDashboardData();
    }
  }, [canLoadDashboard, loadDashboardData]);

  const socketSessionKey = authenticated
    ? `${user?.id ? String(user.id) : ''}:${user?.role ? String(user.role) : ''}`
    : 'anonymous';

  const isSameIdentitySocketLocked = Boolean(
    authenticated && revokedLock && revokedLock.key === socketSessionKey
  );

  // Periodic health check while dashboard session is active and not locked after revocation
  useEffect(() => {
    if (!canLoadDashboard || isSameIdentitySocketLocked) return undefined;
    const timer = setInterval(async () => {
      const nextHealth = await fetchHealth();
      setHealth(nextHealth);
    }, 30000);
    return () => clearInterval(timer);
  }, [canLoadDashboard, isSameIdentitySocketLocked]);

  const handleAlertNew = useCallback((incomingAlert) => {
    const normalized = {
      ...incomingAlert,
      _id: incomingAlert.id || incomingAlert._id,
      createdAt: incomingAlert.timestamp || incomingAlert.createdAt
    };

    const id = normalized._id;
    const isDuplicate = Boolean(id && seenAlertIdsRef.current.has(id));
    if (!isDuplicate && id) {
      seenAlertIdsRef.current.add(id);
      if (seenAlertIdsRef.current.size > 500) {
        const oldest = seenAlertIdsRef.current.values().next().value;
        seenAlertIdsRef.current.delete(oldest);
      }
    }

    setDashboardSession((prev) => {
      if (isDuplicate) {
        return {
          ...prev,
          liveAlertEvent: normalized,
          liveAlertToast: normalized
        };
      }
      return {
        ...prev,
        liveAlertEvent: normalized,
        liveAlertToast: normalized,
        totalAlerts: prev.totalAlerts + 1,
        openAlertsCount:
          (normalized.status || 'open') === 'open'
            ? prev.openAlertsCount + 1
            : prev.openAlertsCount,
        alerts: [normalized, ...prev.alerts].slice(0, 10)
      };
    });
  }, []);

  const handleTelemetryReceived = useCallback((incomingTelemetry) => {
    setDashboardSession((prev) => {
      const id = incomingTelemetry.id || incomingTelemetry._id;
      const alreadyPresent =
        Boolean(id) && prev.telemetryRecords.some((r) => (r._id || r.id) === id);
      return {
        ...prev,
        liveTelemetryEvent: incomingTelemetry,
        telemetryRecords: alreadyPresent
          ? prev.telemetryRecords
          : [incomingTelemetry, ...prev.telemetryRecords].slice(0, 100)
      };
    });
  }, []);

  const handleRuleExecuted = useCallback((execData) => {
    if (!execData?.graphId) return;
    const nextEvent = { kind: 'executed', ...execData, _eventSeq: Date.now() + Math.random() };
    setDashboardSession((prev) => ({
      ...prev,
      liveRuleEvent: nextEvent,
      rules: prev.rules.map((rule) =>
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
    }));
  }, []);

  const handleRuleStatus = useCallback(
    (statusData) => {
      if (!statusData?.graphId) return;
      const nextEvent = { kind: 'status', ...statusData, _eventSeq: Date.now() + Math.random() };
      const fetchSeq = dashboardFetchSeqRef.current;

      setDashboardSession((prev) => {
        if (statusData.event === 'deleted') {
          return {
            ...prev,
            liveRuleEvent: nextEvent,
            rules: prev.rules.filter((rule) => rule.graphId !== statusData.graphId)
          };
        }

        if (statusData.event === 'created' || statusData.event === 'updated') {
          return {
            ...prev,
            liveRuleEvent: nextEvent
          };
        }

        return {
          ...prev,
          liveRuleEvent: nextEvent,
          rules: prev.rules.map((rule) =>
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
        };
      });

      if (statusData.event === 'created' || statusData.event === 'updated') {
        fetchRules()
          .then((res) => {
            if (fetchSeq !== dashboardFetchSeqRef.current) return;
            if (Array.isArray(res?.data)) {
              setDashboardSession((prev) => ({ ...prev, rules: res.data }));
            }
          })
          .catch(() => {});
      }
    },
    []
  );

  const handleSocketUnauthorized = useCallback(() => {
    return restoreSession({ silent: true });
  }, [restoreSession]);

  const handleSocketRevoked = useCallback(
    async (payload) => {
      const revSeq = ++revocationSeqRef.current;
      const revokedKey = socketSessionKey;
      const revokedReason =
        typeof payload?.message === 'string' && payload.message.trim()
          ? payload.message.trim()
          : 'Unauthorized: session has been revoked.';

      clearSessionData();
      setRevokingSession(true);
      try {
        const result = await handleRevoked(payload);
        if (revSeq !== revocationSeqRef.current) return;

        const verifiedKey = result?.authenticated
          ? `${result.user?.id ? String(result.user.id) : ''}:${result.user?.role ? String(result.user.role) : ''}`
          : null;

        if (verifiedKey && verifiedKey === revokedKey) {
          setRevokedLock({ key: revokedKey, message: revokedReason });
        } else {
          setRevokedLock(null);
        }
      } finally {
        if (revSeq === revocationSeqRef.current) {
          setRevokingSession(false);
        }
      }
    },
    [clearSessionData, handleRevoked, socketSessionKey]
  );

  const { status: socketStatus, lastError: socketLastError } = useSocket({
    enabled: canLoadDashboard && !isSameIdentitySocketLocked,
    sessionKey: socketSessionKey,
    onAlertNew: handleAlertNew,
    onTelemetryReceived: handleTelemetryReceived,
    onRuleExecuted: handleRuleExecuted,
    onRuleStatus: handleRuleStatus,
    onUnauthorized: handleSocketUnauthorized,
    onRevoked: handleSocketRevoked
  });

  const effectiveSocketStatus = isSameIdentitySocketLocked ? 'error' : socketStatus;
  const effectiveSocketError = isSameIdentitySocketLocked
    ? revokedLock.message
    : socketLastError;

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

  const handleLogin = async (credentials) => {
    revocationSeqRef.current += 1;
    setRevokingSession(false);
    setRevokedLock(null);
    const nextUser = await login(credentials);
    clearSessionData();
    setShowLoginView(false);
    setActivePage('dashboard');
    return nextUser;
  };

  const handleLogout = async () => {
    revocationSeqRef.current += 1;
    setRevokingSession(false);
    setRevokedLock(null);
    await logout();
    clearSessionData();
    setShowLoginView(false);
    setActivePage('dashboard');
  };

  const handleNavigate = (pageId) => {
    clearForbidden();
    setActivePage(pageId);
  };

  if (authLoading) {
    return (
      <div className="login-shell">
        <div className="panel" style={{ minWidth: 320 }}>
          <LoadingState message="Restoring authentication session..." />
        </div>
      </div>
    );
  }

  if ((authRequired && !authenticated) || showLoginView) {
    return (
      <LoginPage
        onLogin={handleLogin}
        notice={authNotice}
        sessionError={sessionError}
        onRetrySession={restoreSession}
        onCancel={!authRequired ? () => setShowLoginView(false) : undefined}
      />
    );
  }

  if (authenticated && !permissions.canViewDashboard) {
    return (
      <div className="login-shell">
        <div className="login-card panel">
          <div className="state-box">
            <ShieldAlert size={32} style={{ color: 'var(--danger)' }} aria-hidden="true" />
            <h1 className="state-title">Dashboard Access Denied (403)</h1>
            <p className="state-text">
              Your account role (<strong>{user?.role || 'device'}</strong>) is scoped exclusively to telemetry ingestion and cannot access dashboard views.
            </p>
            <button type="button" className="btn btn-primary btn-sm" onClick={handleLogout}>
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const pageAllowed = canAccess(activePage);

  return (
    <Layout
      activePage={activePage}
      onNavigate={handleNavigate}
      health={health}
      socketStatus={effectiveSocketStatus}
      socketError={effectiveSocketError}
      openAlertCount={openAlertsCount}
      onRefresh={handleGlobalRefresh}
      isRefreshing={isRefreshing}
      user={user}
      authenticated={authenticated}
      permissions={permissions}
      onLogout={handleLogout}
      onShowLogin={!authenticated ? () => setShowLoginView(true) : undefined}
    >
      {isSameIdentitySocketLocked ? (
        <div
          className="error-banner"
          role="alert"
          style={{ marginBottom: 16, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}
        >
          <span>
            <strong>Real-time connection stopped:</strong> {revokedLock.message} Automatic reconnection is disabled for this session. Sign out and sign in again to restore live updates.
          </span>
          <button type="button" className="btn btn-secondary btn-xs" onClick={handleLogout}>
            Sign Out to Reconnect
          </button>
        </div>
      ) : authNotice && authenticated ? (
        <div className="info-banner" role="status" style={{ marginBottom: 16, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <span>{authNotice}</span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={clearAuthNotice}>
            Dismiss notice
          </button>
        </div>
      ) : null}

      {forbiddenMessage && (
        <div style={{ marginBottom: 16 }}>
          <ErrorBanner message={forbiddenMessage} />
          <div style={{ marginTop: 6, textAlign: 'right' }}>
            <button type="button" className="btn btn-ghost btn-xs" onClick={clearForbidden}>
              Dismiss permission notice
            </button>
          </div>
        </div>
      )}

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
                handleNavigate('alerts');
                setDashboardSession((prev) => ({ ...prev, liveAlertToast: null }));
              }}
            >
              View Alerts
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => setDashboardSession((prev) => ({ ...prev, liveAlertToast: null }))}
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
        onReturnHome={() => handleNavigate('dashboard')}
      >
        {revokingSession ? (
          <section className="panel" role="status">
            <LoadingState message="Verifying authentication session..." />
          </section>
        ) : !pageAllowed ? (
          <section className="panel" role="alert">
            <div className="state-box">
              <ShieldAlert size={32} style={{ color: 'var(--danger)' }} aria-hidden="true" />
              <h2 className="state-title">Access Forbidden (403)</h2>
              <p className="state-text">
                Your current role (<strong>{permissions.role}</strong>) does not have permission to view this section.
              </p>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => handleNavigate('dashboard')}
              >
                Return to Overview
              </button>
            </div>
          </section>
        ) : (
          <>
            {activePage === 'dashboard' && (
              <DashboardPage
                health={health}
                socketStatus={effectiveSocketStatus}
                loading={loading}
                error={error}
                rules={rules}
                telemetryRecords={telemetryRecords}
                totalDevices={totalDevices}
                alerts={alerts}
                totalAlerts={totalAlerts}
                openAlertsCount={openAlertsCount}
                onRetry={() => loadDashboardData()}
                onNavigate={handleNavigate}
              />
            )}

            {activePage === 'telemetry' && (
              <TelemetryPage
                key={sessionEpoch}
                liveTelemetryEvent={liveTelemetryEvent}
                refreshSignal={refreshSignal}
              />
            )}

            {activePage === 'rules' && (
              <ErrorBoundary
                fallbackTitle="Unable to load Visual Rule Builder"
                resetKey={`${sessionEpoch}-${refreshSignal}`}
                onRetry={() => setRefreshSignal((s) => s + 1)}
                onReturnHome={() => handleNavigate('dashboard')}
              >
                <Suspense fallback={<LoadingState message="Loading visual rule builder..." />}>
                  <RulesPage
                    key={sessionEpoch}
                    liveRuleEvent={liveRuleEvent}
                    refreshSignal={refreshSignal}
                    onRulesMutated={() => loadDashboardData({ silent: true })}
                    permissions={permissions}
                  />
                </Suspense>
              </ErrorBoundary>
            )}

            {activePage === 'alerts' && (
              <AlertsPage
                key={sessionEpoch}
                liveAlertEvent={liveAlertEvent}
                refreshSignal={refreshSignal}
                onAlertsMutated={() => loadDashboardData({ silent: true })}
                permissions={permissions}
              />
            )}

            {activePage === 'users' && (
              <UsersPage key={sessionEpoch} currentUser={user} refreshSignal={refreshSignal} />
            )}

            {activePage === 'device-keys' && (
              <DeviceKeysPage key={sessionEpoch} refreshSignal={refreshSignal} />
            )}
          </>
        )}
      </ErrorBoundary>
    </Layout>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <AppShell />
    </AuthProvider>
  );
}
