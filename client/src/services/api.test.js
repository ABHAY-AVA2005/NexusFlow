import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../config/env';
import {
  ApiError,
  acknowledgeAlert,
  activateRule,
  createDeviceKey,
  createRule,
  createUser,
  deactivateRule,
  deleteDeviceKey,
  deleteRule,
  fetchAlertById,
  fetchAlerts,
  fetchCurrentUser,
  fetchDeviceKeys,
  fetchHealth,
  fetchRuleByGraphId,
  fetchRules,
  fetchTelemetry,
  fetchUsers,
  loginUser,
  logoutUser,
  resolveAlert,
  revokeDeviceKey,
  setAuthHandlers,
  updateRule,
  updateUser
} from './api';

describe('API service client (cookie credentials, auth, users & device keys)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setAuthHandlers({});
    vi.restoreAllMocks();
  });

  it('does not expose VITE_API_KEY in frontend config', () => {
    expect('apiKey' in config).toBe(false);
    expect(config.apiBaseUrl).toBeTruthy();
    expect(config.socketUrl).toBeTruthy();
  });

  it('sends credentials: include without X-API-Key across auth, users, device-keys, telemetry, rules, and alerts endpoints', async () => {
    const calls = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({ status: 'success', data: [] })
      };
    });

    await fetchCurrentUser();
    expect(calls[0].url).toContain('/api/auth/me');
    expect(calls[0].init.credentials).toBe('include');
    expect(calls[0].init.headers['X-API-Key']).toBeUndefined();

    await loginUser({ email: 'admin@nexusflow.local', password: 'password123' });
    expect(calls[1].url).toContain('/api/auth/login');
    expect(calls[1].init.method).toBe('POST');
    expect(calls[1].init.credentials).toBe('include');

    await logoutUser();
    expect(calls[2].url).toContain('/api/auth/logout');
    expect(calls[2].init.method).toBe('POST');

    await fetchUsers();
    expect(calls[3].url).toContain('/api/users');

    await createUser({ username: 'op1', email: 'op1@nexusflow.local', password: 'Password123', role: 'operator' });
    expect(calls[4].url).toContain('/api/users');
    expect(calls[4].init.method).toBe('POST');

    await updateUser('u1', { role: 'admin', active: true });
    expect(calls[5].url).toContain('/api/users/u1');
    expect(calls[5].init.method).toBe('PATCH');

    await fetchDeviceKeys();
    expect(calls[6].url).toContain('/api/device-keys');

    await createDeviceKey({ name: 'sensor-key', scope: { deviceId: 'd1' } });
    expect(calls[7].url).toContain('/api/device-keys');
    expect(calls[7].init.method).toBe('POST');

    await revokeDeviceKey('dk_123');
    expect(calls[8].url).toContain('/api/device-keys/dk_123/revoke');
    expect(calls[8].init.method).toBe('PATCH');

    await deleteDeviceKey('dk_123');
    expect(calls[9].url).toContain('/api/device-keys/dk_123');
    expect(calls[9].init.method).toBe('DELETE');

    await fetchTelemetry({ deviceId: 'sensor-1', limit: 25, empty: '' });
    expect(calls[10].url).toContain('/api/telemetry?deviceId=sensor-1&limit=25');
    expect(calls[10].init.credentials).toBe('include');

    await fetchRules({ active: 'true' });
    expect(calls[11].url).toContain('/api/rules?active=true');

    await fetchRuleByGraphId('rule/with space');
    expect(calls[12].url).toContain('/api/rules/rule%2Fwith%20space');

    await createRule({ graphId: 'r1', name: 'Rule 1', nodes: [], edges: [] });
    expect(calls[13].init.method).toBe('POST');

    await updateRule('r1', { name: 'Rule 1B' });
    expect(calls[14].init.method).toBe('PUT');

    await activateRule('r1');
    expect(calls[15].url).toContain('/api/rules/r1/activate');
    expect(calls[15].init.method).toBe('PATCH');

    await deactivateRule('r1');
    expect(calls[16].url).toContain('/api/rules/r1/deactivate');
    expect(calls[16].init.method).toBe('PATCH');

    await deleteRule('r1');
    expect(calls[17].init.method).toBe('DELETE');

    await fetchAlerts({ severity: 'critical', status: 'open' });
    expect(calls[18].url).toContain('/api/alerts?severity=critical&status=open');

    await fetchAlertById('alert-123');
    expect(calls[19].url).toContain('/api/alerts/alert-123');

    await acknowledgeAlert('alert-123');
    expect(calls[20].url).toContain('/api/alerts/alert-123/acknowledge');

    await resolveAlert('alert-123');
    expect(calls[21].url).toContain('/api/alerts/alert-123/resolve');

    for (const c of calls) {
      expect(c.init.credentials).toBe('include');
      expect(c.init.headers['X-API-Key']).toBeUndefined();
    }
  });

  it('triggers onUnauthorized for 401 and onForbidden for 403 responses', async () => {
    const onUnauthorized = vi.fn();
    const onForbidden = vi.fn();
    setAuthHandlers({ onUnauthorized, onForbidden });

    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 401,
      headers: { get: () => 'application/json' },
      json: async () => ({ message: 'Unauthorized: authentication required.' })
    }));

    await expect(fetchRules()).rejects.toMatchObject({ name: 'ApiError', status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(onForbidden).not.toHaveBeenCalled();

    // Login 401 skips global session-expiry handler
    await expect(loginUser({ email: 'a@b.com', password: 'bad' })).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 403,
      headers: { get: () => 'application/json' },
      json: async () => ({ message: 'Forbidden: insufficient permissions for this operation.' })
    }));

    await expect(deleteRule('r1')).rejects.toMatchObject({ name: 'ApiError', status: 403 });
    expect(onForbidden).toHaveBeenCalledTimes(1);
  });

  it('throws ApiError with status and backend error details on HTTP 400 failures', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 400,
      headers: { get: () => 'application/json' },
      json: async () => ({
        message: 'Validation failed',
        errors: ['graphId is required']
      })
    }));

    await expect(createRule({})).rejects.toMatchObject({
      name: 'ApiError',
      status: 400,
      message: 'Validation failed',
      errors: ['graphId is required']
    });
  });

  it('handles network errors and fetchHealth degraded/offline responses safely', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ status: 'ERROR', database: { status: 'disconnected', readyState: 0 } })
    }));

    const degraded = await fetchHealth();
    expect(degraded.reachable).toBe(true);
    expect(degraded.httpStatus).toBe(503);
    expect(degraded.status).toBe('ERROR');

    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });

    const offline = await fetchHealth();
    expect(offline.reachable).toBe(false);
    expect(offline.status).toBe('OFFLINE');

    await expect(fetchRules()).rejects.toBeInstanceOf(ApiError);
  });

  it('propagates caller AbortSignal and marks aborted ApiError cleanly', async () => {
    const abortController = new AbortController();
    globalThis.fetch = vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));

    const pending = fetchCurrentUser({ signal: abortController.signal });
    abortController.abort();

    await expect(pending).rejects.toMatchObject({
      name: 'ApiError',
      aborted: true,
      status: 0
    });
  });
});
