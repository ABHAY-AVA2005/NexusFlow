import { config } from '../config/env';

class ApiError extends Error {
  constructor(message, { status = 0, errors = [], details = null, aborted = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.errors = errors;
    this.details = details;
    this.aborted = aborted;
  }
}

let authHandlers = {
  onUnauthorized: null,
  onForbidden: null
};

export function setAuthHandlers(handlers = {}) {
  authHandlers = {
    onUnauthorized: typeof handlers.onUnauthorized === 'function' ? handlers.onUnauthorized : null,
    onForbidden: typeof handlers.onForbidden === 'function' ? handlers.onForbidden : null
  };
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
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timeoutMs = options.timeoutMs || 10000;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: options.method || 'GET',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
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
      const apiErr = new ApiError(msg, {
        status: response.status,
        errors: Array.isArray(payload?.errors) ? payload.errors : [],
        details: payload?.details || null
      });

      if (response.status === 401 && !options.skipAuthEvents) {
        authHandlers.onUnauthorized?.(apiErr);
      } else if (response.status === 403 && !options.skipAuthEvents) {
        authHandlers.onForbidden?.(apiErr);
      }

      throw apiErr;
    }

    return payload;
  } catch (err) {
    if (err instanceof ApiError) {
      throw err;
    }
    if (err.name === 'AbortError') {
      if (externalSignal?.aborted) {
        throw new ApiError('Request aborted.', { status: 0, aborted: true });
      }
      throw new ApiError('Request timed out while contacting the backend server.', { status: 0 });
    }
    throw new ApiError(
      'Unable to reach the NexusFlow backend server. Verify the server is running.',
      { status: 0 }
    );
  } finally {
    clearTimeout(timeoutId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export const fetchHealth = async () => {
  // /health can return 503 with valid JSON payload when DB is disconnected
  const url = `${config.apiBaseUrl}/health`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch(url, {
      credentials: 'include',
      signal: controller.signal
    });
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

// Authentication
export const fetchCurrentUser = (options = {}) => {
  return request('/api/auth/me', { ...options, skipAuthEvents: true });
};

export const loginUser = (credentials) => {
  return request('/api/auth/login', {
    method: 'POST',
    body: credentials,
    skipAuthEvents: true
  });
};

export const logoutUser = () => {
  return request('/api/auth/logout', {
    method: 'POST',
    skipAuthEvents: true
  });
};

// Admin User Management
export const fetchUsers = () => {
  return request('/api/users');
};

export const createUser = (payload) => {
  return request('/api/users', {
    method: 'POST',
    body: payload
  });
};

export const updateUser = (id, payload) => {
  return request(`/api/users/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: payload
  });
};

// Admin Device API Key Management
export const fetchDeviceKeys = () => {
  return request('/api/device-keys');
};

export const createDeviceKey = (payload) => {
  return request('/api/device-keys', {
    method: 'POST',
    body: payload
  });
};

export const revokeDeviceKey = (keyId) => {
  return request(`/api/device-keys/${encodeURIComponent(keyId)}/revoke`, {
    method: 'PATCH'
  });
};

export const deleteDeviceKey = (keyId) => {
  return request(`/api/device-keys/${encodeURIComponent(keyId)}`, {
    method: 'DELETE'
  });
};

// Telemetry
export const fetchTelemetry = (params = {}) => {
  const qs = buildQueryString(params);
  return request(`/api/telemetry${qs}`);
};

// Rules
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

// Alerts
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
