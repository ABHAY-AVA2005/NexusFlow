import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  acknowledgeAlert,
  activateRule,
  createRule,
  deactivateRule,
  deleteRule,
  fetchAlertById,
  fetchAlerts,
  fetchHealth,
  fetchRuleByGraphId,
  fetchRules,
  fetchTelemetry,
  resolveAlert,
  updateRule
} from './api';

describe('API service client', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('builds query strings and calls telemetry/rules/alerts endpoints accurately', async () => {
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

    await fetchTelemetry({ deviceId: 'sensor-1', limit: 25, empty: '' });
    expect(calls[0].url).toContain('/api/telemetry?deviceId=sensor-1&limit=25');

    await fetchRules({ active: 'true' });
    expect(calls[1].url).toContain('/api/rules?active=true');

    await fetchRuleByGraphId('rule/with space');
    expect(calls[2].url).toContain('/api/rules/rule%2Fwith%20space');

    await createRule({ graphId: 'r1', name: 'Rule 1', nodes: [], edges: [] });
    expect(calls[3].init.method).toBe('POST');

    await updateRule('r1', { name: 'Rule 1B' });
    expect(calls[4].init.method).toBe('PUT');

    await activateRule('r1');
    expect(calls[5].url).toContain('/api/rules/r1/activate');
    expect(calls[5].init.method).toBe('PATCH');

    await deactivateRule('r1');
    expect(calls[6].url).toContain('/api/rules/r1/deactivate');
    expect(calls[6].init.method).toBe('PATCH');

    await deleteRule('r1');
    expect(calls[7].init.method).toBe('DELETE');

    await fetchAlerts({ severity: 'critical', status: 'open' });
    expect(calls[8].url).toContain('/api/alerts?severity=critical&status=open');

    await fetchAlertById('alert-123');
    expect(calls[9].url).toContain('/api/alerts/alert-123');

    await acknowledgeAlert('alert-123');
    expect(calls[10].url).toContain('/api/alerts/alert-123/acknowledge');

    await resolveAlert('alert-123');
    expect(calls[11].url).toContain('/api/alerts/alert-123/resolve');
  });

  it('throws ApiError with status and backend error details on HTTP failures', async () => {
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
});
