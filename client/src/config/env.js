const stripTrailingSlash = (url) => String(url || '').replace(/\/+$/, '');

export const resolveApiBaseUrl = (value) => {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) {
    return 'http://localhost:5000';
  }
  return stripTrailingSlash(trimmed);
};

export const resolveSocketUrl = (socketValue, apiValue) => {
  const trimmed = String(socketValue ?? '').trim();
  if (trimmed) {
    return stripTrailingSlash(trimmed) || '/';
  }
  const apiTrimmed = String(apiValue ?? '').trim();
  if (apiTrimmed) {
    return stripTrailingSlash(apiTrimmed) || '/';
  }
  return 'http://localhost:5000';
};

export const config = {
  apiBaseUrl: resolveApiBaseUrl(import.meta.env.VITE_API_BASE_URL),
  socketUrl: resolveSocketUrl(import.meta.env.VITE_SOCKET_URL, import.meta.env.VITE_API_BASE_URL)
};
