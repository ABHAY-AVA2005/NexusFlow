import { describe, expect, it, vi, afterEach } from 'vitest';
import { formatDateTime, formatMetric, formatRelativeTime } from './formatters';

describe('formatters utilities', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats valid dates and returns dash for empty or invalid inputs', () => {
    expect(formatDateTime(null)).toBe('—');
    expect(formatDateTime('')).toBe('—');
    expect(formatDateTime('not-a-date')).toBe('—');
    const formatted = formatDateTime('2026-12-01T10:30:00.000Z');
    expect(formatted).not.toBe('—');
    expect(typeof formatted).toBe('string');
  });

  it('formats relative time across seconds, minutes, hours, and days', () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-10T12:00:00.000Z').getTime();
    vi.setSystemTime(now);

    expect(formatRelativeTime(null)).toBe('—');
    expect(formatRelativeTime('invalid')).toBe('—');
    expect(formatRelativeTime(now - 2000)).toBe('just now');
    expect(formatRelativeTime(now - 25000)).toBe('25s ago');
    expect(formatRelativeTime(now - 5 * 60000)).toBe('5m ago');
    expect(formatRelativeTime(now - 3 * 3600000)).toBe('3h ago');
    expect(formatRelativeTime(now - 2 * 86400000)).toBe('2d ago');
  });

  it('formats finite numbers with configurable decimals and rejects non-finite values', () => {
    expect(formatMetric(24.5678, 2)).toBe('24.57');
    expect(formatMetric(0.01234, 4)).toBe('0.0123');
    expect(formatMetric(NaN)).toBe('—');
    expect(formatMetric(Infinity)).toBe('—');
    expect(formatMetric('42')).toBe('—');
    expect(formatMetric(null)).toBe('—');
  });
});
