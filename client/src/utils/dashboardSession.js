/**
 * Helpers for managing dashboard session-scoped state across authentication transitions
 * so expired or logged-out sessions cannot leak prior user data into subsequent logins.
 */

export function createEmptyDashboardSession() {
  return {
    rules: [],
    telemetryRecords: [],
    alerts: [],
    totalAlerts: 0,
    openAlertsCount: 0,
    liveAlertEvent: null,
    liveTelemetryEvent: null,
    liveRuleEvent: null,
    liveAlertToast: null
  };
}

/**
 * Centralized session cleanup helper invoked on logout, HTTP 401 session expiry, or user switch.
 * Clears tracked alert IDs, invalidates in-flight dashboard fetches, bumps session epoch, and resets
 * all cached rules, telemetry, alerts, counters, and live notification banners.
 */
export function clearTrackedDashboardState({
  seenAlertIds,
  fetchSeqRef,
  setDashboardSession,
  setError,
  setLoading,
  setIsRefreshing,
  setSessionEpoch
}) {
  if (fetchSeqRef) {
    fetchSeqRef.current += 1;
  }
  if (seenAlertIds && typeof seenAlertIds.clear === 'function') {
    seenAlertIds.clear();
  }
  setDashboardSession(createEmptyDashboardSession());
  setError('');
  setLoading(false);
  setIsRefreshing(false);
  setSessionEpoch((e) => e + 1);
}

export function resolveAuthSessionCleanup(prevAuth = {}, nextAuth = {}) {
  const prevAuthenticated = Boolean(prevAuth.authenticated);
  const nextAuthenticated = Boolean(nextAuth.authenticated);
  const nextAuthRequired = nextAuth.authRequired !== undefined ? Boolean(nextAuth.authRequired) : true;
  const prevUserId = prevAuth.userId ? String(prevAuth.userId) : '';
  const nextUserId = nextAuth.userId ? String(nextAuth.userId) : '';

  if (nextAuthRequired && !nextAuthenticated) {
    return {
      shouldClear: true,
      resetNavigation: prevAuthenticated
    };
  }

  if (prevAuthenticated && !nextAuthenticated) {
    return {
      shouldClear: true,
      resetNavigation: true
    };
  }

  if (
    prevAuthenticated &&
    nextAuthenticated &&
    prevUserId &&
    nextUserId &&
    prevUserId !== nextUserId
  ) {
    return {
      shouldClear: true,
      resetNavigation: true
    };
  }

  return {
    shouldClear: false,
    resetNavigation: false
  };
}
