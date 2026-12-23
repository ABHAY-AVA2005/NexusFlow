/**
 * Rate-Limit Storage Abstraction (In-Memory & Atomic Redis Lua Store)
 *
 * Uses an atomic Lua script (`INCR` + `PEXPIRE` on first hit + `PTTL`) so
 * fixed-window counters across replicas can never leak permanent keys without TTL.
 *
 * Failure policy when Redis is enabled:
 *  - `fail-closed` (production default & mandatory): rejects with `unavailable: true`
 *    so protected endpoints return HTTP 503 / Socket.IO `RATE_LIMIT_UNAVAILABLE`.
 *  - `fallback-memory` (explicit dev/test opt-in only): falls back to bounded local Map.
 *  - `fail-open` (explicit dev/test opt-in only): allows requests with throttled warnings.
 *
 * Explicitly detects Redis `noeviction` OOM errors (`/OOM command not allowed/i`).
 *
 * @module services/rateLimitStore.service
 */

const config = require('../config/env');
const {
  getRedisClients,
  getRedisKeyPrefix,
  isRedisEnabled,
  isRedisOomError,
  recordOomError,
  scrubRedisSecrets
} = require('./redis.service');

const FIXED_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { current, ttl }
`;

const LOG_THROTTLE_MS = 5000;

/**
 * Bounded in-memory fixed-window bucket store.
 */
const createInMemoryRateLimitStore = (options = {}) => {
  const maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : 10000;
  const sweepIntervalMs = Number.isFinite(options.sweepIntervalMs) && options.sweepIntervalMs > 0
    ? Math.min(options.sweepIntervalMs, 60000)
    : 60000;

  const buckets = new Map();

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= now) {
        buckets.delete(key);
      }
    }
  }, sweepIntervalMs);

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  const consume = (key, windowMs, maxRequests) => {
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      if (!entry && buckets.size >= maxEntries) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) {
          buckets.delete(oldestKey);
        }
      }
      entry = {
        count: 0,
        resetAt: now + windowMs
      };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, maxRequests - entry.count);
    const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    return {
      allowed: entry.count <= maxRequests,
      unavailable: false,
      count: entry.count,
      remaining,
      resetSeconds,
      retryAfterSeconds: entry.count > maxRequests ? resetSeconds : 0,
      source: 'memory'
    };
  };

  const stop = () => {
    clearInterval(cleanupTimer);
    buckets.clear();
  };

  return { consume, stop, size: () => buckets.size };
};

/**
 * Creates a distributed Redis-backed rate-limit store with explicit failure handling.
 */
const createRedisRateLimitStore = (options = {}) => {
  const getClientFn = typeof options.getClient === 'function'
    ? options.getClient
    : () => getRedisClients().commandClient;
  const keyPrefix = options.keyPrefix !== undefined ? String(options.keyPrefix) : getRedisKeyPrefix();
  const commandTimeoutMs = Number.isFinite(options.commandTimeoutMs) && options.commandTimeoutMs > 0
    ? options.commandTimeoutMs
    : config.redisCommandTimeoutMs;
  const failureMode = options.failureMode || config.redisRateLimitFailureMode || 'fail-closed';
  const fallbackStore = createInMemoryRateLimitStore({
    maxEntries: options.maxEntries || 10000,
    sweepIntervalMs: options.sweepIntervalMs || 60000
  });

  let lastWarnAt = 0;
  let errorCount = 0;
  let oomErrorCount = 0;

  const warnThrottled = (msg) => {
    const now = Date.now();
    if (now - lastWarnAt >= LOG_THROTTLE_MS) {
      lastWarnAt = now;
      console.warn(msg);
    }
  };

  const handleFailure = (err, key, windowMs, maxRequests) => {
    errorCount += 1;
    const oom = isRedisOomError(err);
    if (oom) {
      oomErrorCount += 1;
      recordOomError();
    } else {
      warnThrottled(`[RateLimitStore] Redis unavailable (${failureMode}): ${scrubRedisSecrets(err)}`);
    }

    if (failureMode === 'fallback-memory') {
      const fallback = fallbackStore.consume(key, windowMs, maxRequests);
      return { ...fallback, source: 'fallback-memory', oom };
    }

    if (failureMode === 'fail-open') {
      return {
        allowed: true,
        unavailable: false,
        count: 0,
        remaining: maxRequests,
        resetSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
        retryAfterSeconds: 0,
        source: 'fail-open',
        oom
      };
    }

    // Default & mandatory in production: fail closed
    return {
      allowed: false,
      unavailable: true,
      oom,
      code: 'RATE_LIMIT_UNAVAILABLE',
      count: 0,
      remaining: 0,
      resetSeconds: 5,
      retryAfterSeconds: 5,
      source: 'redis-error'
    };
  };

  const consume = async (key, windowMs, maxRequests) => {
    const client = getClientFn();
    if (!client || !client.isOpen || !client.isReady) {
      return handleFailure(new Error('Redis client is not ready.'), key, windowMs, maxRequests);
    }

    const fullKey = `${keyPrefix}rl:${key}`;
    let timeoutHandle = null;

    try {
      // Guard the eval promise so late rejections after timeout cannot become unhandledRejections
      const evalPromise = Promise.resolve().then(() =>
        client.eval(FIXED_WINDOW_LUA, {
          keys: [fullKey],
          arguments: [String(windowMs)]
        })
      );
      evalPromise.catch(() => {});

      const rawResult = await Promise.race([
        evalPromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error(`Redis rate-limit eval timed out after ${commandTimeoutMs}ms.`)),
            commandTimeoutMs
          );
          if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();
        })
      ]);

      const count = Number(Array.isArray(rawResult) ? rawResult[0] : rawResult);
      const ttlMs = Number(Array.isArray(rawResult) ? rawResult[1] : windowMs);

      if (!Number.isFinite(count) || count < 1) {
        throw new Error('Unexpected Redis rate-limit response.');
      }

      const safeTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : windowMs;
      const resetSeconds = Math.max(1, Math.ceil(safeTtlMs / 1000));
      const remaining = Math.max(0, maxRequests - count);

      return {
        allowed: count <= maxRequests,
        unavailable: false,
        count,
        remaining,
        resetSeconds,
        retryAfterSeconds: count > maxRequests ? resetSeconds : 0,
        source: 'redis'
      };
    } catch (err) {
      return handleFailure(err, key, windowMs, maxRequests);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  };

  const stop = () => {
    fallbackStore.stop();
  };

  const getStats = () => ({
    errorCount,
    oomErrorCount,
    failureMode
  });

  return { consume, stop, getStats };
};

/**
 * Selects the appropriate store (Redis when enabled, in-memory otherwise).
 */
const createRateLimitStore = (options = {}) => {
  const useRedis = options.useRedis !== undefined ? Boolean(options.useRedis) : isRedisEnabled();
  if (useRedis) {
    return createRedisRateLimitStore(options);
  }
  return createInMemoryRateLimitStore(options);
};

module.exports = {
  FIXED_WINDOW_LUA,
  createInMemoryRateLimitStore,
  createRedisRateLimitStore,
  createRateLimitStore
};
