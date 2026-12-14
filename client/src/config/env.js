const stripTrailingSlash = (url) => String(url || '').replace(/\/+$/, '');

export const config = {
  apiBaseUrl: stripTrailingSlash(import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000'),
  socketUrl: stripTrailingSlash(import.meta.env.VITE_SOCKET_URL || import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000'),
  apiKey: String(import.meta.env.VITE_API_KEY || '').trim()
};
