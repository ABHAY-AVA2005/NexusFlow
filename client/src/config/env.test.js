import { describe, expect, it } from 'vitest';
import { resolveApiBaseUrl, resolveSocketUrl } from './env';

describe('frontend env URL resolution (local dev & reverse-proxy)', () => {
  it('defaults to local backend URLs when unset or blank', () => {
    expect(resolveApiBaseUrl(undefined)).toBe('http://localhost:5000');
    expect(resolveApiBaseUrl('')).toBe('http://localhost:5000');
    expect(resolveApiBaseUrl('   ')).toBe('http://localhost:5000');
    expect(resolveSocketUrl(undefined, undefined)).toBe('http://localhost:5000');
    expect(resolveSocketUrl('', '')).toBe('http://localhost:5000');
  });

  it('supports same-origin reverse-proxy paths without breaking Socket.IO URL parsing', () => {
    expect(resolveApiBaseUrl('/')).toBe('');
    expect(resolveApiBaseUrl('///')).toBe('');
    expect(resolveSocketUrl('/', '/')).toBe('/');
    expect(resolveSocketUrl(undefined, '/')).toBe('/');
    expect(resolveSocketUrl('', '/')).toBe('/');
  });

  it('strips trailing slashes from explicit origin URLs', () => {
    expect(resolveApiBaseUrl('https://api.nexusflow.example.com/')).toBe('https://api.nexusflow.example.com');
    expect(resolveSocketUrl('https://ws.nexusflow.example.com///', 'https://api.nexusflow.example.com')).toBe(
      'https://ws.nexusflow.example.com'
    );
    expect(resolveSocketUrl(undefined, 'https://api.nexusflow.example.com/')).toBe(
      'https://api.nexusflow.example.com'
    );
  });
});
