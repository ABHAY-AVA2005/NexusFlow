import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SOCKET_RECONNECTION_ATTEMPTS,
  MAX_TRANSIENT_UNAUTHORIZED_RETRIES,
  createSocketConnectionManager
} from './useSocket';

function createFakeSocket() {
  const listeners = new Map();
  const managerListeners = new Map();

  const onMap = (map, event, fn) => {
    if (!map.has(event)) map.set(event, new Set());
    map.get(event).add(fn);
  };

  const offMap = (map, event, fn) => {
    map.get(event)?.delete(fn);
  };

  const emitMap = (map, event, ...args) => {
    for (const fn of map.get(event) || []) {
      fn(...args);
    }
  };

  const socket = {
    id: 'sock-1',
    disconnectCalls: 0,
    connectCalls: 0,
    on: (event, fn) => onMap(listeners, event, fn),
    off: (event, fn) => offMap(listeners, event, fn),
    emitLocal: (event, ...args) => emitMap(listeners, event, ...args),
    io: {
      on: (event, fn) => onMap(managerListeners, event, fn),
      off: (event, fn) => offMap(managerListeners, event, fn),
      emitLocal: (event, ...args) => emitMap(managerListeners, event, ...args)
    },
    disconnect: vi.fn(() => {
      socket.disconnectCalls += 1;
    }),
    connect: vi.fn(() => {
      socket.connectCalls += 1;
    })
  };

  return socket;
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('useSocket connection manager (Unauthorized & reconnect bounds)', () => {
  it('configures cookie auth with bounded reconnection attempts instead of Infinity', () => {
    const fakeSocket = createFakeSocket();
    let capturedOpts = null;
    const ioFn = vi.fn((_url, opts) => {
      capturedOpts = opts;
      return fakeSocket;
    });

    const mgr = createSocketConnectionManager({ ioFn });
    expect(capturedOpts.withCredentials).toBe(true);
    expect(capturedOpts.reconnectionAttempts).toBe(DEFAULT_SOCKET_RECONNECTION_ATTEMPTS);
    expect(Number.isFinite(capturedOpts.reconnectionAttempts)).toBe(true);
    expect(MAX_TRANSIENT_UNAUTHORIZED_RETRIES).toBe(1);
    mgr.cleanup();
  });

  it('stops reconnection immediately and verifies session once on expired Unauthorized error', async () => {
    const fakeSocket = createFakeSocket();
    const statuses = [];
    const onUnauthorized = vi.fn(async () => ({ authenticated: false, authRequired: true }));

    const mgr = createSocketConnectionManager({
      ioFn: () => fakeSocket,
      onStatusChange: (s) => statuses.push(s),
      onUnauthorized
    });

    fakeSocket.emitLocal('connect_error', new Error('Unauthorized: authentication required.'));
    // Second Unauthorized while check in-flight or locked out should not trigger extra auth checks
    fakeSocket.emitLocal('connect_error', new Error('Unauthorized: authentication required.'));

    await flushMicrotasks();

    expect(fakeSocket.disconnect).toHaveBeenCalledTimes(2);
    expect(fakeSocket.connect).not.toHaveBeenCalled();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(statuses[statuses.length - 1]).toBe('error');

    // Further Unauthorized events after lockout do not loop auth checks or reconnect
    fakeSocket.emitLocal('connect_error', new Error('Unauthorized: token expired.'));
    await flushMicrotasks();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(fakeSocket.connect).not.toHaveBeenCalled();

    mgr.cleanup();
  });

  it('allows at most one bounded recovery reconnect on transient Unauthorized when HTTP session is still valid', async () => {
    const fakeSocket = createFakeSocket();
    const onUnauthorized = vi.fn(async () => ({
      authenticated: true,
      user: { id: 'u1', role: 'operator' }
    }));

    const mgr = createSocketConnectionManager({
      ioFn: () => fakeSocket,
      onUnauthorized
    });

    // 1st transient Unauthorized -> verifies once, attempts 1 reconnect
    fakeSocket.emitLocal('connect_error', new Error('Unauthorized: transient handshake issue.'));
    await flushMicrotasks();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);

    // If recovery attempt also gets Unauthorized -> locks out without looping
    fakeSocket.emitLocal('connect_error', new Error('Unauthorized: still rejected.'));
    await flushMicrotasks();
    expect(onUnauthorized).toHaveBeenCalledTimes(2);
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);

    // Additional Unauthorized errors remain locked out
    fakeSocket.emitLocal('connect_error', new Error('Unauthorized: still rejected.'));
    await flushMicrotasks();
    expect(onUnauthorized).toHaveBeenCalledTimes(2);
    expect(fakeSocket.connect).toHaveBeenCalledTimes(1);

    // Successful connection resets transient retry budget
    fakeSocket.emitLocal('connect');
    fakeSocket.emitLocal('connect_error', new Error('Unauthorized: brief blip.'));
    await flushMicrotasks();
    expect(onUnauthorized).toHaveBeenCalledTimes(3);
    expect(fakeSocket.connect).toHaveBeenCalledTimes(2);

    mgr.cleanup();
  });
});
