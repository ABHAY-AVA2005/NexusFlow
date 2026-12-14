import { config } from '../config/env';

class ApiError extends Error {
  constructor(message, { status = 0, errors = [], details = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.errors = errors;
    this.details = details;
  }
}

const buildQueryString = (params = {}) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      search.set(key, String(value).trim());
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
};

async function request(path, options = {}) {
  const url = `${config.apiBaseUrl}${path}`;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs || 10000;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { 'X-API-Key': config.apiKey } : {}),
        ...(options.headers || {})
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal || controller.signal
    });

    let payload = null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      payload = await response.json();
    } else {
      const text = await response.text();
      payload = text ? { message: text } : null;
    }

    if (!response.ok) {
      const msg = payload?.message || `Request failed with HTTP ${response.status}`;
      throw new ApiError(msg, {
        status: response.status,
        errors: Array.isArray(payload?.errors) ? payload.errors : [],
        details: payload?.details || null
      });
    }

    return payload;
  } catch (err) {
    if (err instanceof ApiError) {
      throw err;
    }
    if (err.name === 'AbortError') {
      throw new ApiError('Request timed out while contacting the backend server.', { status: 0 });
    }
    throw new ApiError(
      'Unable to reach the NexusFlow backend server. Verify the server is running.',
      { status: 0 }
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

export const fetchHealth = async () => {
  // /health can return 503 with valid JSON payload when DB is disconnected
  const url = `${config.apiBaseUrl}/health`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch(url, { signal: controller.signal });
    const data = await response.json();
    return {
      reachable: true,
      httpStatus: response.status,
      ...data
    };
  } catch (_) {
    return {
      reachable: false,
      httpStatus: 0,
      status: 'OFFLINE',
      message: 'Backend server unreachable',
      database: { status: 'unknown', readyState: 0 }
    };
  } finally {
    clearTimeout(timeoutId);
  }
};

export const fetchTelemetry = (params = {}) => {
  const qs = buildQueryString(params);
  return request(`/api/telemetry${qs}`);
};

export const fetchRules = (params = {}) => {
  const qs = buildQueryString(params);
  return request(`/api/rules${qs}`);
};

export const fetchRuleByGraphId = (graphId) => {
  return request(`/api/rules/${encodeURIComponent(graphId)}`);
};

export const createRule = (payload) => {
  return request('/api/rules', {
    method: 'POST',
    body: payload
  });
};

export const updateRule = (graphId, payload) => {
  return request(`/api/rules/${encodeURIComponent(graphId)}`, {
    method: 'PUT',
    body: payload
  });
};

export const deleteRule = (graphId) => {
  return request(`/api/rules/${encodeURIComponent(graphId)}`, {
    method: 'DELETE'
  });
};

export const activateRule = (graphId) => {
  return request(`/api/rules/${encodeURIComponent(graphId)}/activate`, {
    method: 'PATCH'
  });
};

export const deactivateRule = (graphId) => {
  return request(`/api/rules/${encodeURIComponent(graphId)}/deactivate`, {
    method: 'PATCH'
  });
};

export const fetchAlerts = (params = {}) => {
  const qs = buildQueryString(params);
  return request(`/api/alerts${qs}`);
};

export const fetchAlertById = (id) => {
  return request(`/api/alerts/${encodeURIComponent(id)}`);
};

export const acknowledgeAlert = (id) => {
  return request(`/api/alerts/${encodeURIComponent(id)}/acknowledge`, {
    method: 'PATCH'
  });
};

export const resolveAlert = (id) => {
  return request(`/api/alerts/${encodeURIComponent(id)}/resolve`, {
    method: 'PATCH'
  });
};

export { ApiError };
