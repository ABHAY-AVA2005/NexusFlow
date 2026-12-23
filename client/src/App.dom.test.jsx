// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mockSocketState = vi.hoisted(() => ({
  instances: [],
  listeners: new Map(),
  ioOpts: null,
  disconnect: vi.fn(),
  connect: vi.fn(),
  reset() {
    this.instances = [];
    this.listeners.clear();
    this.ioOpts = null;
    this.disconnect.mockClear();
    this.connect.mockClear();
  },
  emitServer(event, ...args) {
    for (const fn of Array.from(this.listeners.get(event) || [])) {
      fn(...args);
    }
  }
}));

vi.mock('socket.io-client', () => ({
  io: vi.fn((_url, opts) => {
    const instanceListeners = new Map();
    const instance = {
      id: `mock-sock-${mockSocketState.instances.length + 1}`,
      listeners: instanceListeners,
      on: (event, fn) => {
        if (!instanceListeners.has(event)) {
          instanceListeners.set(event, new Set());
        }
        instanceListeners.get(event).add(fn);
        if (!mockSocketState.listeners.has(event)) {
          mockSocketState.listeners.set(event, new Set());
        }
        mockSocketState.listeners.get(event).add(fn);
      },
      off: (event, fn) => {
        instanceListeners.get(event)?.delete(fn);
        mockSocketState.listeners.get(event)?.delete(fn);
      },
      io: {
        on: vi.fn(),
        off: vi.fn()
      },
      disconnect: vi.fn((...args) => {
        mockSocketState.disconnect(...args);
      }),
      connect: vi.fn((...args) => {
        mockSocketState.connect(...args);
      }),
      emitServer(event, ...args) {
        for (const fn of Array.from(instanceListeners.get(event) || [])) {
          fn(...args);
        }
      }
    };
    mockSocketState.instances.push(instance);
    mockSocketState.ioOpts = opts;
    return instance;
  })
}));

import { AuthProvider } from './context/AuthContext';
import { AppShell } from './App';

function jsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Interactive Auth, RBAC & Session Security Flows (RTL + jsdom)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    mockSocketState.reset();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('handles session restoration, failed login error, successful login, logout, and stale auth race safely', async () => {
    const user = userEvent.setup();
    const slowInitialMe = createDeferred();
    let loggedInUser = null;
    let meCallCount = 0;

    globalThis.fetch = vi.fn(async (url, init) => {
      const target = String(url);
      if (target.endsWith('/api/auth/me')) {
        meCallCount += 1;
        if (meCallCount === 1) {
          return slowInitialMe.promise;
        }
        return jsonRes(200, {
          status: 'success',
          data: {
            authenticated: Boolean(loggedInUser),
            authRequired: true,
            user: loggedInUser
          }
        });
      }
      if (target.endsWith('/api/auth/login')) {
        const body = JSON.parse(init.body);
        if (body.password !== 'CorrectPass123') {
          return jsonRes(401, { status: 'error', message: 'Invalid credentials.' });
        }
        loggedInUser = {
          id: 'u-admin',
          username: 'alice',
          email: 'alice@nexusflow.local',
          role: 'admin'
        };
        return jsonRes(200, { status: 'success', data: { user: loggedInUser } });
      }
      if (target.endsWith('/api/auth/logout')) {
        loggedInUser = null;
        return jsonRes(200, { status: 'success' });
      }
      if (target.endsWith('/health')) {
        return jsonRes(200, { status: 'OK', database: { status: 'connected' } });
      }
      if (target.includes('/api/rules')) {
        return jsonRes(200, { status: 'success', data: [] });
      }
      if (target.includes('/api/telemetry')) {
        return jsonRes(200, { status: 'success', data: [] });
      }
      if (target.includes('/api/alerts')) {
        return jsonRes(200, { status: 'success', data: [], pagination: { total: 0 } });
      }
      return jsonRes(404, { message: 'Not found' });
    });

    render(
      <AuthProvider>
        <AppShell />
      </AuthProvider>
    );

    // 1. Initial restoring loading state before /api/auth/me finishes
    expect(screen.getByText('Restoring authentication session...')).toBeInTheDocument();

    // Resolve initial /api/auth/me as unauthenticated -> shows LoginPage
    await act(async () => {
      slowInitialMe.resolve(
        jsonRes(200, { status: 'success', data: { authenticated: false, authRequired: true, user: null } })
      );
    });
    expect(await screen.findByRole('button', { name: /Sign In/i })).toBeInTheDocument();

    // 2. Failed login displays server error and keeps user on LoginPage
    await user.type(screen.getByLabelText('Email or Username'), 'alice@nexusflow.local');
    await user.type(screen.getByLabelText('Password'), 'WrongPassword');
    await user.click(screen.getByRole('button', { name: /Sign In/i }));
    expect(await screen.findByText('Invalid credentials.')).toBeInTheDocument();

    // 3. Retry with valid credentials logs in cleanly and loads admin nav
    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), 'CorrectPass123');
    await user.click(screen.getByRole('button', { name: /Sign In/i }));

    expect(await screen.findByRole('button', { name: /Users/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Device Keys/i })).toBeInTheDocument();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    // 4. Logout clears auth and returns to LoginPage
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('You have been signed out.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sign In/i })).toBeInTheDocument();
  });

  it('enforces RBAC UI views for admin, operator, viewer, and device roles and blocks unauthorized route access', async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn(async (url) => {
      const target = String(url);
      if (target.endsWith('/health')) return jsonRes(200, { status: 'OK', database: { status: 'connected' } });
      if (target.includes('/api/rules')) return jsonRes(200, { status: 'success', data: [] });
      if (target.includes('/api/telemetry')) return jsonRes(200, { status: 'success', data: [] });
      if (target.includes('/api/alerts')) {
        return jsonRes(200, {
          status: 'success',
          data: [
            {
              _id: 'al-1',
              graphId: 'rule-1',
              ruleName: 'Temp High',
              deviceId: 'd1',
              location: 'bay-1',
              severity: 'critical',
              status: 'open',
              message: 'Exceeded',
              triggeredValue: 92
            }
          ],
          pagination: { total: 1 }
        });
      }
      return jsonRes(200, { status: 'success', data: [] });
    });

    // 1. Viewer sees Overview/Rules/Alerts in read-only mode and lacks Admin nav
    const viewerView = render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'u-view', username: 'viewer1', role: 'viewer' }
        }}
      >
        <AppShell />
      </AuthProvider>
    );

    expect(await screen.findByText('Observed Devices')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Users$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Device Keys$/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Alerts/i }));
    await screen.findByText('Temp High');
    expect(screen.queryByRole('button', { name: /Acknowledge/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Resolve/i })).not.toBeInTheDocument();
    viewerView.unmount();

    // 2. Operator navigating directly to admin-only route sees 403 Forbidden
    const opView = render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'u-op', username: 'op1', role: 'operator' }
        }}
      >
        <AppShell initialPage="users" />
      </AuthProvider>
    );
    expect(await screen.findByText('Access Forbidden (403)')).toBeInTheDocument();
    opView.unmount();

    // 3. Device role is denied entire dashboard with 403 and Sign Out control
    render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'u-dev', username: 'edge-01', role: 'device' }
        }}
      >
        <AppShell />
      </AuthProvider>
    );
    expect(screen.getByText('Dashboard Access Denied (403)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign Out' })).toBeInTheDocument();
  });

  it('clears previous user dashboard data after HTTP 401 expiry before next user logs in', async () => {
    const user = userEvent.setup();
    let currentSessionUser = {
      id: 'user-a',
      username: 'userA',
      email: 'a@nexusflow.local',
      role: 'admin'
    };
    let force401OnRules = false;

    globalThis.fetch = vi.fn(async (url, init) => {
      const target = String(url);
      if (target.endsWith('/health')) {
        return jsonRes(200, { status: 'OK', database: { status: 'connected' } });
      }
      if (target.endsWith('/api/auth/login')) {
        const body = JSON.parse(init.body);
        if (body.username === 'userB' || body.email === 'b@nexusflow.local') {
          currentSessionUser = {
            id: 'user-b',
            username: 'userB',
            email: 'b@nexusflow.local',
            role: 'viewer'
          };
          force401OnRules = false;
          return jsonRes(200, { status: 'success', data: { user: currentSessionUser } });
        }
      }
      if (force401OnRules && target.includes('/api/rules')) {
        return jsonRes(401, { status: 'error', message: 'Token expired.' });
      }
      if (target.includes('/api/rules')) {
        if (currentSessionUser.id === 'user-a') {
          return jsonRes(200, {
            status: 'success',
            data: [{ graphId: 'secret-rule-a', name: 'Secret Rule A', active: true, isLive: true }]
          });
        }
        return jsonRes(200, { status: 'success', data: [] });
      }
      if (target.includes('/api/telemetry')) {
        if (currentSessionUser.id === 'user-a') {
          return jsonRes(200, {
            status: 'success',
            data: [
              {
                _id: 'tel-a',
                timestamp: '2026-12-17T10:00:00.000Z',
                metadata: { deviceId: 'furnace-secret-A', deviceType: 'thermal', location: 'bay-A' },
                temperature: 99.9,
                pressure: 101.2,
                vibration: 0.01
              }
            ]
          });
        }
        return jsonRes(200, { status: 'success', data: [] });
      }
      if (target.includes('/api/alerts')) {
        if (currentSessionUser.id === 'user-a') {
          return jsonRes(200, {
            status: 'success',
            data: [
              {
                _id: 'alert-a',
                graphId: 'secret-rule-a',
                ruleName: 'Secret Rule A',
                deviceId: 'furnace-secret-A',
                severity: 'critical',
                status: 'open',
                message: 'User A Confidential Alert',
                triggeredValue: 99.9,
                createdAt: '2026-12-17T10:00:05.000Z'
              }
            ],
            pagination: { total: 1 }
          });
        }
        return jsonRes(200, { status: 'success', data: [], pagination: { total: 0 } });
      }
      return jsonRes(200, { status: 'success', data: [] });
    });

    render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: currentSessionUser
        }}
      >
        <AppShell />
      </AuthProvider>
    );

    // Confirm User A data is rendered
    expect((await screen.findAllByText('Secret Rule A')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('furnace-secret-A').length).toBeGreaterThan(0);
    expect(screen.getByText('User A Confidential Alert')).toBeInTheDocument();

    // Trigger 401 expiry during refresh
    force401OnRules = true;
    await user.click(screen.getByRole('button', { name: /Refresh/i }));

    expect(await screen.findByText('Token expired.')).toBeInTheDocument();
    expect(screen.queryByText('Secret Rule A')).not.toBeInTheDocument();

    // User B logs in — User A's rules, telemetry, and alerts must not leak into User B's session
    await user.type(screen.getByLabelText('Email or Username'), 'b@nexusflow.local');
    await user.type(screen.getByLabelText('Password'), 'UserBPass123');
    await user.click(screen.getByRole('button', { name: /Sign In/i }));

    expect(await screen.findByText('Observed Devices')).toBeInTheDocument();
    expect(screen.queryByText('Secret Rule A')).not.toBeInTheDocument();
    expect(screen.queryByText('furnace-secret-A')).not.toBeInTheDocument();
    expect(screen.queryByText('User A Confidential Alert')).not.toBeInTheDocument();
  });

  it('preserves mounted workspace on transient Socket.IO Unauthorized and logs out on actual expiry', async () => {
    let serverAuthenticated = true;
    const silentMeDeferred = createDeferred();

    globalThis.fetch = vi.fn(async (url) => {
      const target = String(url);
      if (target.endsWith('/api/auth/me')) {
        return silentMeDeferred.promise;
      }
      if (target.endsWith('/health')) {
        return jsonRes(200, { status: 'OK', database: { status: 'connected' } });
      }
      if (target.includes('/api/alerts')) {
        return jsonRes(200, { status: 'success', data: [], pagination: { total: 0 } });
      }
      return jsonRes(200, { status: 'success', data: [] });
    });

    render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'u-op', username: 'operator', role: 'operator' }
        }}
      >
        <AppShell initialPage="telemetry" />
      </AuthProvider>
    );

    expect(await screen.findByText('Telemetry Filters')).toBeInTheDocument();

    // Emit transient Socket.IO Unauthorized -> workspace stays mounted while /api/auth/me checks
    await act(async () => {
      mockSocketState.emitServer('connect_error', new Error('Unauthorized: transient'));
    });
    expect(mockSocketState.disconnect).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Restoring authentication session...')).not.toBeInTheDocument();
    expect(screen.getByText('Telemetry Filters')).toBeInTheDocument();

    // Resolve silent check as still authenticated -> bounded reconnect runs, dashboard untouched
    await act(async () => {
      silentMeDeferred.resolve(
        jsonRes(200, {
          status: 'success',
          data: {
            authenticated: serverAuthenticated,
            authRequired: true,
            user: { id: 'u-op', username: 'operator', role: 'operator' }
          }
        })
      );
    });
    await waitFor(() => {
      expect(mockSocketState.connect).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('Telemetry Filters')).toBeInTheDocument();

    // Simulate actual expired session on next Unauthorized event
    await act(async () => {
      mockSocketState.emitServer('connect');
    });
    serverAuthenticated = false;
    globalThis.fetch = vi.fn(async () =>
      jsonRes(200, { status: 'success', data: { authenticated: false, authRequired: true, user: null } })
    );

    await act(async () => {
      mockSocketState.emitServer('connect_error', new Error('Unauthorized: session expired'));
    });

    expect(await screen.findByText('Session expired. Please sign in to continue.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sign In/i })).toBeInTheDocument();
  });

  it('ignores stale silent /api/auth/me response if user clicks Sign out while check is in flight', async () => {
    const user = userEvent.setup();
    const slowMeDeferred = createDeferred();

    globalThis.fetch = vi.fn(async (url) => {
      const target = String(url);
      if (target.endsWith('/api/auth/me')) {
        return slowMeDeferred.promise;
      }
      if (target.endsWith('/api/auth/logout')) {
        return jsonRes(200, { status: 'success' });
      }
      if (target.endsWith('/health')) {
        return jsonRes(200, { status: 'OK', database: { status: 'connected' } });
      }
      if (target.includes('/api/alerts')) {
        return jsonRes(200, { status: 'success', data: [], pagination: { total: 0 } });
      }
      return jsonRes(200, { status: 'success', data: [] });
    });

    render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'u-op', username: 'operator', role: 'operator' }
        }}
      >
        <AppShell />
      </AuthProvider>
    );

    expect(await screen.findByText('Observed Devices')).toBeInTheDocument();

    // Trigger in-flight silent session check via Socket.IO Unauthorized
    await act(async () => {
      mockSocketState.emitServer('connect_error', new Error('Unauthorized: transient'));
    });

    // User clicks Sign out before /api/auth/me resolves
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('button', { name: /Sign In/i })).toBeInTheDocument();

    // Stale /api/auth/me resolves late claiming old session is still authenticated
    await act(async () => {
      slowMeDeferred.resolve(
        jsonRes(200, {
          status: 'success',
          data: {
            authenticated: true,
            authRequired: true,
            user: { id: 'u-op', username: 'operator', role: 'operator' }
          }
        })
      );
    });

    // Remains logged out cleanly
    expect(screen.getByRole('button', { name: /Sign In/i })).toBeInTheDocument();
    expect(screen.queryByText('Observed Devices')).not.toBeInTheDocument();
  });

  it('clears stale dashboard data, disconnects socket, and shows revocation notice on auth:revoked', async () => {
    globalThis.fetch = vi.fn(async (url) => {
      const target = String(url);
      if (target.endsWith('/api/auth/me')) {
        return jsonRes(200, {
          status: 'success',
          data: { authenticated: false, authRequired: true, user: null }
        });
      }
      if (target.endsWith('/health')) {
        return jsonRes(200, { status: 'OK', database: { status: 'connected' } });
      }
      if (target.includes('/api/rules')) {
        return jsonRes(200, {
          status: 'success',
          data: [{ graphId: 'revoked-rule', name: 'Sensitive Rule', active: true, isLive: true }]
        });
      }
      if (target.includes('/api/telemetry')) {
        return jsonRes(200, {
          status: 'success',
          data: [
            {
              _id: 'tel-rev',
              timestamp: '2026-12-22T00:00:00.000Z',
              metadata: { deviceId: 'reactor-99', deviceType: 'thermal', location: 'core' },
              temperature: 88.5,
              pressure: 101.1,
              vibration: 0.02
            }
          ]
        });
      }
      if (target.includes('/api/alerts')) {
        return jsonRes(200, {
          status: 'success',
          data: [
            {
              _id: 'alert-rev',
              graphId: 'revoked-rule',
              ruleName: 'Sensitive Rule',
              deviceId: 'reactor-99',
              severity: 'critical',
              status: 'open',
              message: 'Confidential Alert Before Revoke',
              triggeredValue: 88.5,
              createdAt: '2026-12-22T00:00:01.000Z'
            }
          ],
          pagination: { total: 1 }
        });
      }
      return jsonRes(200, { status: 'success', data: [] });
    });

    render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'u-rev', username: 'alice', role: 'admin' }
        }}
      >
        <AppShell />
      </AuthProvider>
    );

    expect((await screen.findAllByText('Sensitive Rule')).length).toBeGreaterThan(0);
    expect(screen.getByText('Confidential Alert Before Revoke')).toBeInTheDocument();
    expect(mockSocketState.instances).toHaveLength(1);

    const activeSocket = mockSocketState.instances[0];
    await act(async () => {
      activeSocket.emitServer('connect');
      activeSocket.emitServer('auth:revoked', {
        status: 'error',
        code: 'SESSION_REVOKED',
        message: 'Unauthorized: user account has been disabled.'
      });
    });

    expect(await screen.findByText('Unauthorized: user account has been disabled.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sign In/i })).toBeInTheDocument();
    expect(screen.queryByText('Sensitive Rule')).not.toBeInTheDocument();
    expect(screen.queryByText('reactor-99')).not.toBeInTheDocument();
    expect(screen.queryByText('Confidential Alert Before Revoke')).not.toBeInTheDocument();
    expect(activeSocket.disconnect).toHaveBeenCalled();
    expect(activeSocket.connect).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('recreates socket on role change after auth:revoked, updates RBAC navigation, and displays socket errors', async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn(async (url) => {
      const target = String(url);
      if (target.endsWith('/api/auth/me')) {
        return jsonRes(200, {
          status: 'success',
          data: {
            authenticated: true,
            authRequired: true,
            user: { id: 'u-role', username: 'alice', email: 'alice@nexusflow.local', role: 'viewer' }
          }
        });
      }
      if (target.endsWith('/health')) {
        return jsonRes(200, { status: 'OK', database: { status: 'connected' } });
      }
      if (target.includes('/api/alerts')) {
        return jsonRes(200, { status: 'success', data: [], pagination: { total: 0 } });
      }
      return jsonRes(200, { status: 'success', data: [] });
    });

    const view = render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'u-role', username: 'alice', email: 'alice@nexusflow.local', role: 'admin' }
        }}
      >
        <AppShell />
      </AuthProvider>
    );

    expect(await screen.findByRole('button', { name: /^Users$/i })).toBeInTheDocument();
    expect(mockSocketState.instances).toHaveLength(1);
    const firstSocket = mockSocketState.instances[0];

    // Non-auth socket error is surfaced in WebSocket status indicator tooltip & sidebar alert
    await act(async () => {
      firstSocket.emitServer('connect_error', new Error('Network transport timeout'));
    });
    expect(screen.getAllByTitle('Socket.IO error: Network transport timeout')).toHaveLength(2);
    expect(screen.getByText('Network transport timeout')).toBeInTheDocument();

    // Server revokes socket due to role change (admin -> viewer)
    await act(async () => {
      firstSocket.emitServer('auth:revoked', {
        status: 'error',
        code: 'SESSION_REVOKED',
        message: 'Unauthorized: user role changed; please reconnect.'
      });
    });

    // Role updated to viewer, admin nav removed, notice shown, and a new socket created
    expect(await screen.findByText('Unauthorized: user role changed; please reconnect.')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /^Users$/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Device Keys$/i })).not.toBeInTheDocument();
      expect(mockSocketState.instances.length).toBeGreaterThanOrEqual(2);
    });

    const secondSocket = mockSocketState.instances[mockSocketState.instances.length - 1];
    expect(secondSocket).not.toBe(firstSocket);
    expect(firstSocket.disconnect).toHaveBeenCalled();

    // Dismiss notice works cleanly
    await user.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(screen.queryByText('Unauthorized: user role changed; please reconnect.')).not.toBeInTheDocument();

    // Existing live telemetry event still updates dashboard on the recreated socket
    await act(async () => {
      secondSocket.emitServer('connect');
      secondSocket.emitServer('telemetry:received', {
        data: {
          id: 'tel-live-after-role',
          timestamp: '2026-12-22T01:00:00.000Z',
          metadata: { deviceId: 'pump-role-01', deviceType: 'pump', location: 'bay-2' },
          temperature: 45.2,
          pressure: 100.8,
          vibration: 0.01
        }
      });
    });
    expect(await screen.findByText('pump-role-01')).toBeInTheDocument();

    // Unmount cleans up auth:revoked listener and disconnects active socket
    view.unmount();
    expect(secondSocket.disconnect).toHaveBeenCalled();
    expect(secondSocket.listeners.get('auth:revoked')?.size || 0).toBe(0);
  });

  it('recreates socket cleanly when user identity changes between logins', async () => {
    const user = userEvent.setup();
    globalThis.fetch = vi.fn(async (url, init) => {
      const target = String(url);
      if (target.endsWith('/api/auth/logout')) {
        return jsonRes(200, { status: 'success' });
      }
      if (target.endsWith('/api/auth/login')) {
        const body = JSON.parse(init.body);
        return jsonRes(200, {
          status: 'success',
          data: {
            user: { id: 'user-2', username: body.username || 'bob', role: 'operator' }
          }
        });
      }
      if (target.endsWith('/health')) {
        return jsonRes(200, { status: 'OK', database: { status: 'connected' } });
      }
      if (target.includes('/api/alerts')) {
        return jsonRes(200, { status: 'success', data: [], pagination: { total: 0 } });
      }
      return jsonRes(200, { status: 'success', data: [] });
    });

    render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: { id: 'user-1', username: 'alice', role: 'operator' }
        }}
      >
        <AppShell />
      </AuthProvider>
    );

    expect(await screen.findByText('Observed Devices')).toBeInTheDocument();
    expect(mockSocketState.instances).toHaveLength(1);
    const sockUser1 = mockSocketState.instances[0];

    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('button', { name: /Sign In/i })).toBeInTheDocument();
    expect(sockUser1.disconnect).toHaveBeenCalled();

    await user.type(screen.getByLabelText('Email or Username'), 'bob');
    await user.type(screen.getByLabelText('Password'), 'test-only-password');
    await user.click(screen.getByRole('button', { name: /Sign In/i }));

    expect(await screen.findByText('Observed Devices')).toBeInTheDocument();
    await waitFor(() => {
      expect(mockSocketState.instances).toHaveLength(2);
    });
    expect(mockSocketState.instances[1]).not.toBe(sockUser1);
  });

  it('prevents reconnect loop on same-identity auth:revoked, shows safe error state, and restores cleanly after logout/login', async () => {
    const user = userEvent.setup();
    const sameUser = {
      id: 'user-same',
      username: 'operator1',
      email: 'op1@nexusflow.local',
      role: 'operator'
    };

    globalThis.fetch = vi.fn(async (url) => {
      const target = String(url);
      if (target.endsWith('/api/auth/me')) {
        return jsonRes(200, {
          status: 'success',
          data: {
            authenticated: true,
            authRequired: true,
            user: sameUser
          }
        });
      }
      if (target.endsWith('/api/auth/logout')) {
        return jsonRes(200, { status: 'success' });
      }
      if (target.endsWith('/api/auth/login')) {
        return jsonRes(200, {
          status: 'success',
          data: { user: sameUser }
        });
      }
      if (target.endsWith('/health')) {
        return jsonRes(200, { status: 'OK', database: { status: 'connected' } });
      }
      if (target.includes('/api/rules')) {
        return jsonRes(200, {
          status: 'success',
          data: [{ graphId: 'op-rule-1', name: 'Operator Rule Before Revoke', active: true, isLive: true }]
        });
      }
      if (target.includes('/api/alerts')) {
        return jsonRes(200, { status: 'success', data: [], pagination: { total: 0 } });
      }
      return jsonRes(200, { status: 'success', data: [] });
    });

    render(
      <AuthProvider
        initialState={{
          authenticated: true,
          authRequired: true,
          user: sameUser
        }}
      >
        <AppShell />
      </AuthProvider>
    );

    expect((await screen.findAllByText('Operator Rule Before Revoke')).length).toBeGreaterThan(0);
    expect(mockSocketState.instances).toHaveLength(1);
    const firstSocket = mockSocketState.instances[0];

    // Server emits auth:revoked, but /api/auth/me still reports the exact same user.id & user.role
    await act(async () => {
      firstSocket.emitServer('connect');
      firstSocket.emitServer('auth:revoked', {
        status: 'error',
        code: 'SESSION_REVOKED',
        message: 'Unauthorized: session was revoked by administrator.'
      });
    });

    // Must NOT recreate the socket or call connect() again (zero reconnect loop)
    expect(await screen.findByText(/Automatic reconnection is disabled for this session/i)).toBeInTheDocument();
    expect(screen.getAllByText('Unauthorized: session was revoked by administrator.').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('WS: error')).toBeInTheDocument();
    expect(screen.getAllByTitle('Socket.IO error: Unauthorized: session was revoked by administrator.')).toHaveLength(2);
    expect(mockSocketState.instances).toHaveLength(1);
    expect(firstSocket.disconnect).toHaveBeenCalled();
    expect(firstSocket.connect).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    // Subsequent events on the detached socket cannot re-trigger revocation or reconnect
    await act(async () => {
      firstSocket.emitServer('auth:revoked', {
        status: 'error',
        code: 'SESSION_REVOKED',
        message: 'Unauthorized: repeated revocation.'
      });
      firstSocket.emitServer('connect_error', new Error('Unauthorized: still revoked'));
    });
    expect(mockSocketState.instances).toHaveLength(1);
    expect(firstSocket.connect).not.toHaveBeenCalled();

    // Explicit sign out -> sign back in (even as the same user) clears the lock and opens a fresh socket
    await user.click(screen.getByRole('button', { name: 'Sign Out to Reconnect' }));
    expect(await screen.findByRole('button', { name: /Sign In/i })).toBeInTheDocument();

    await user.type(screen.getByLabelText('Email or Username'), 'op1@nexusflow.local');
    await user.type(screen.getByLabelText('Password'), 'OperatorPass123');
    await user.click(screen.getByRole('button', { name: /Sign In/i }));

    expect(await screen.findByText('Observed Devices')).toBeInTheDocument();
    await waitFor(() => {
      expect(mockSocketState.instances).toHaveLength(2);
    });
    expect(mockSocketState.instances[1]).not.toBe(firstSocket);
    expect(screen.queryByText(/Automatic reconnection is disabled/i)).not.toBeInTheDocument();
  });
});
