import { describe, expect, it } from 'vitest';
import {
  clearTrackedDashboardState,
  createEmptyDashboardSession,
  resolveAuthSessionCleanup
} from './dashboardSession';

describe('Dashboard session cleanup helpers', () => {
  it('returns empty cleared collections, zeroed alert counters, and null live notifications', () => {
    const empty = createEmptyDashboardSession();
    expect(empty).toEqual({
      rules: [],
      telemetryRecords: [],
      alerts: [],
      totalAlerts: 0,
      openAlertsCount: 0,
      liveAlertEvent: null,
      liveTelemetryEvent: null,
      liveRuleEvent: null,
      liveAlertToast: null
    });
  });

  it('wipes rules, telemetry, alerts, counters, toast, tracked alert IDs, and bumps fetchSeq/epoch', () => {
    const seenAlertIds = new Set(['a1', 'a2']);
    const fetchSeqRef = { current: 4 };
    let sessionState = {
      rules: [{ graphId: 'r1' }],
      telemetryRecords: [{ _id: 't1' }],
      alerts: [{ _id: 'a1' }],
      totalAlerts: 12,
      openAlertsCount: 3,
      liveAlertEvent: { _id: 'a2' },
      liveTelemetryEvent: { _id: 't1' },
      liveRuleEvent: { graphId: 'r1' },
      liveAlertToast: { _id: 'a2', message: 'Hot' }
    };
    let error = 'stale error';
    let loading = true;
    let refreshing = true;
    let epoch = 1;

    clearTrackedDashboardState({
      seenAlertIds,
      fetchSeqRef,
      setDashboardSession: (next) => {
        sessionState = typeof next === 'function' ? next(sessionState) : next;
      },
      setError: (val) => {
        error = val;
      },
      setLoading: (val) => {
        loading = val;
      },
      setIsRefreshing: (val) => {
        refreshing = val;
      },
      setSessionEpoch: (updater) => {
        epoch = updater(epoch);
      }
    });

    expect(seenAlertIds.size).toBe(0);
    expect(fetchSeqRef.current).toBe(5);
    expect(epoch).toBe(2);
    expect(error).toBe('');
    expect(loading).toBe(false);
    expect(refreshing).toBe(false);
    expect(sessionState).toEqual(createEmptyDashboardSession());
  });

  it('clears dashboard state and resets navigation after HTTP 401 session expiration', () => {
    const decision = resolveAuthSessionCleanup(
      { authenticated: true, authRequired: true, userId: 'user-a' },
      { authenticated: false, authRequired: true, userId: '' }
    );
    expect(decision).toEqual({ shouldClear: true, resetNavigation: true });
  });

  it('clears dashboard state after explicit logout even when authRequired is false', () => {
    const decision = resolveAuthSessionCleanup(
      { authenticated: true, authRequired: false, userId: 'user-a' },
      { authenticated: false, authRequired: false, userId: '' }
    );
    expect(decision).toEqual({ shouldClear: true, resetNavigation: true });
  });

  it('clears previous user dashboard state when authenticated user ID changes directly', () => {
    const decision = resolveAuthSessionCleanup(
      { authenticated: true, authRequired: true, userId: 'user-a' },
      { authenticated: true, authRequired: true, userId: 'user-b' }
    );
    expect(decision).toEqual({ shouldClear: true, resetNavigation: true });
  });

  it('preserves mounted dashboard state during silent session verification for the same user', () => {
    const decision = resolveAuthSessionCleanup(
      { authenticated: true, authRequired: true, userId: 'user-a' },
      { authenticated: true, authRequired: true, userId: 'user-a' }
    );
    expect(decision).toEqual({ shouldClear: false, resetNavigation: false });
  });
});
