import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FALLBACK_AUTH,
  createAuthSessionController,
  useAuth
} from './AuthContext';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness({ fetchCurrentUserFn, loginUserFn, logoutUserFn, initial = {} } = {}) {
  let state = {
    authLoading: true,
    authenticated: false,
    authRequired: true,
    user: null,
    principalType: null,
    sessionError: '',
    authNotice: '',
    forbiddenMessage: '',
    ...initial
  };

  const history = [];
  const applyState = (patchOrUpdater) => {
    state = typeof patchOrUpdater === 'function' ? patchOrUpdater(state) : { ...state, ...patchOrUpdater };
    history.push(state);
  };

  const controller = createAuthSessionController({
    applyState,
    fetchCurrentUserFn,
    loginUserFn,
    logoutUserFn
  });

  return {
    controller,
    getState: () => state,
    getHistory: () => history
  };
}

describe('AuthContext lifecycle & race condition hardening', () => {
  it('prevents stale restoreSession response from overwriting newer login state', async () => {
    const deferredRestore = createDeferred();
    let capturedSignal = null;

    const { controller, getState } = createHarness({
      fetchCurrentUserFn: vi.fn(({ signal } = {}) => {
        capturedSignal = signal;
        return deferredRestore.promise;
      }),
      loginUserFn: vi.fn(async () => ({
        data: { user: { id: 'u-admin', username: 'admin', role: 'admin' } }
      }))
    });

    const restorePromise = controller.restoreSession();
    expect(getState().authLoading).toBe(true);

    const loggedInUser = await controller.login({
      identifier: 'admin@nexusflow.local',
      password: 'Password123'
    });

    expect(loggedInUser).toMatchObject({ id: 'u-admin', role: 'admin' });
    expect(capturedSignal?.aborted).toBe(true);
    expect(getState().authenticated).toBe(true);
    expect(getState().authLoading).toBe(false);

    // Simulate slow /api/auth/me resolving with anonymous response even after abort
    deferredRestore.resolve({
      data: { authenticated: false, authRequired: true, user: null }
    });
    const restoreResult = await restorePromise;

    expect(restoreResult).toBeNull();
    expect(getState().authenticated).toBe(true);
    expect(getState().user).toMatchObject({ id: 'u-admin', role: 'admin' });
  });

  it('prevents stale restoreSession response from overwriting concurrent logout state', async () => {
    const deferredRestore = createDeferred();
    let capturedSignal = null;

    const { controller, getState } = createHarness({
      initial: {
        authLoading: false,
        authenticated: true,
        user: { id: 'u-op', username: 'operator', role: 'operator' }
      },
      fetchCurrentUserFn: vi.fn(({ signal } = {}) => {
        capturedSignal = signal;
        return deferredRestore.promise;
      }),
      logoutUserFn: vi.fn(async () => ({ status: 'success' }))
    });

    const restorePromise = controller.restoreSession({ silent: true });
    const logoutPromise = controller.logout();

    expect(capturedSignal?.aborted).toBe(true);
    expect(getState().authenticated).toBe(false);
    expect(getState().user).toBeNull();

    // Slow restore resolves with old active user after logout already initiated
    deferredRestore.resolve({
      data: {
        authenticated: true,
        authRequired: true,
        user: { id: 'u-op', username: 'operator', role: 'operator' }
      }
    });

    await Promise.all([restorePromise, logoutPromise]);

    expect(getState().authenticated).toBe(false);
    expect(getState().user).toBeNull();
    expect(getState().authNotice).toBe('You have been signed out.');
  });

  it('ignores stale older restoreSession and stale login responses resolved out of order', async () => {
    const firstRestore = createDeferred();
    const secondRestore = createDeferred();
    let restoreCalls = 0;

    const { controller, getState } = createHarness({
      fetchCurrentUserFn: vi.fn(() => {
        restoreCalls += 1;
        return restoreCalls === 1 ? firstRestore.promise : secondRestore.promise;
      })
    });

    const p1 = controller.restoreSession();
    const p2 = controller.restoreSession();

    // Newer check finishes unauthenticated
    secondRestore.resolve({
      data: { authenticated: false, authRequired: true, user: null }
    });
    await p2;
    expect(getState().authenticated).toBe(false);

    // Older stale check finishes later claiming authenticated
    firstRestore.resolve({
      data: { authenticated: true, authRequired: true, user: { id: 'stale-u', role: 'admin' } }
    });
    const r1 = await p1;

    expect(r1).toBeNull();
    expect(getState().authenticated).toBe(false);
    expect(getState().user).toBeNull();

    // Concurrent login superseded by logout
    const deferredLogin = createDeferred();
    const { controller: c2, getState: getState2 } = createHarness({
      loginUserFn: vi.fn(() => deferredLogin.promise),
      logoutUserFn: vi.fn(async () => ({ status: 'success' }))
    });

    const loginPromise = c2.login({ identifier: 'admin', password: 'secret' });
    const logoutPromise = c2.logout();
    deferredLogin.resolve({ data: { user: { id: 'u1', username: 'admin', role: 'admin' } } });

    await Promise.all([loginPromise, logoutPromise]);
    expect(getState2().authenticated).toBe(false);
    expect(getState2().user).toBeNull();
  });

  it('resets authRequired to true when session restoration fails and clears loading safely across silent override', async () => {
    const slowNonSilent = createDeferred();
    const silentCheck = createDeferred();
    let count = 0;

    const { controller, getState } = createHarness({
      initial: { authRequired: false, authLoading: false, authenticated: true, user: { id: 'u1', role: 'admin' } },
      fetchCurrentUserFn: vi.fn(() => {
        count += 1;
        return count === 1 ? slowNonSilent.promise : silentCheck.promise;
      })
    });

    const p1 = controller.restoreSession({ silent: false });
    expect(getState().authLoading).toBe(true);

    const p2 = controller.restoreSession({ silent: true });
    silentCheck.reject(new Error('Network down'));

    const res2 = await p2;
    slowNonSilent.resolve({ data: { authenticated: true, authRequired: false, user: { id: 'u1', role: 'admin' } } });
    await p1;

    expect(res2).toMatchObject({ authenticated: false, authRequired: true });
    expect(getState().authRequired).toBe(true);
    expect(getState().authenticated).toBe(false);
    expect(getState().user).toBeNull();
    expect(getState().authLoading).toBe(false);
    expect(getState().sessionError).toBe('Network down');
  });

  it('keeps dashboard mounted (authLoading false) during silent Socket.IO verification and expires cleanly on 401/expired session', async () => {
    const silentVerify = createDeferred();
    const { controller, getState, getHistory } = createHarness({
      initial: {
        authLoading: false,
        authenticated: true,
        authRequired: true,
        user: { id: 'u1', username: 'op', role: 'operator' }
      },
      fetchCurrentUserFn: vi.fn(() => silentVerify.promise)
    });

    const verifyPromise = controller.restoreSession({ silent: true });
    expect(getState().authLoading).toBe(false);

    silentVerify.resolve({
      data: { authenticated: false, authRequired: true, user: null }
    });
    await verifyPromise;

    expect(getHistory().every((snap) => snap.authLoading === false)).toBe(true);
    expect(getState().authenticated).toBe(false);
    expect(getState().authNotice).toContain('Session expired');
  });

  it('uses fail-closed defaults in fallback auth context outside AuthProvider', () => {
    expect(DEFAULT_FALLBACK_AUTH.authRequired).toBe(true);
    expect(DEFAULT_FALLBACK_AUTH.authenticated).toBe(false);
    expect(DEFAULT_FALLBACK_AUTH.permissions.canViewDashboard).toBe(false);
    expect(DEFAULT_FALLBACK_AUTH.permissions.canReadRules).toBe(false);
    expect(DEFAULT_FALLBACK_AUTH.canAccess('dashboard')).toBe(false);
    expect(DEFAULT_FALLBACK_AUTH.canAccess('users')).toBe(false);

    function OutsideProbe() {
      const auth = useAuth();
      return (
        <div>
          required:{String(auth.authRequired)}|view:{String(auth.permissions.canViewDashboard)}
        </div>
      );
    }

    const html = renderToStaticMarkup(<OutsideProbe />);
    expect(html).toContain('required:true|view:false');
  });

  it('handles session revocation by re-verifying silently, surfacing revocation notice, and respecting concurrent logout', async () => {
    // 1. Revoked account -> /api/auth/me returns unauthenticated
    const { controller, getState } = createHarness({
      initial: {
        authLoading: false,
        authenticated: true,
        authRequired: true,
        user: { id: 'u1', username: 'op', role: 'operator' }
      },
      fetchCurrentUserFn: vi.fn(async () => ({
        data: { authenticated: false, authRequired: true, user: null }
      }))
    });

    await controller.handleRevoked({
      code: 'SESSION_REVOKED',
      message: 'Unauthorized: password was reset; please sign in again.'
    });

    expect(getState().authenticated).toBe(false);
    expect(getState().user).toBeNull();
    expect(getState().authNotice).toBe('Unauthorized: password was reset; please sign in again.');

    // 2. Network error during revocation re-check fails closed with revocation notice preserved
    const { controller: cErr, getState: getErrState } = createHarness({
      initial: {
        authLoading: false,
        authenticated: true,
        authRequired: true,
        user: { id: 'u1', username: 'op', role: 'operator' }
      },
      fetchCurrentUserFn: vi.fn(async () => {
        throw new Error('Network unavailable');
      })
    });

    await cErr.handleRevoked({});
    expect(getErrState().authenticated).toBe(false);
    expect(getErrState().authRequired).toBe(true);
    expect(getErrState().authNotice).toBe('Your session has been revoked. Please sign in to continue.');

    // 3. Logout during pending revocation check cancels stale response
    const pendingCheck = createDeferred();
    const { controller: cRace, getState: getRaceState } = createHarness({
      initial: {
        authLoading: false,
        authenticated: true,
        authRequired: true,
        user: { id: 'u1', username: 'op', role: 'operator' }
      },
      fetchCurrentUserFn: vi.fn(() => pendingCheck.promise),
      logoutUserFn: vi.fn(async () => ({ status: 'success' }))
    });

    const revokePromise = cRace.handleRevoked({ message: 'Unauthorized: role changed.' });
    const logoutPromise = cRace.logout();
    pendingCheck.resolve({
      data: { authenticated: true, authRequired: true, user: { id: 'u1', role: 'viewer' } }
    });
    await Promise.all([revokePromise, logoutPromise]);

    expect(getRaceState().authenticated).toBe(false);
    expect(getRaceState().user).toBeNull();
    expect(getRaceState().authNotice).toBe('You have been signed out.');
  });
});
