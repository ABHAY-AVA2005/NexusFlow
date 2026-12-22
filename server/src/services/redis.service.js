/**
 * Optional Redis Client Manager & Cross-Instance Pub/Sub Service
 *
 * Provides shared command, publish, and subscribe Redis clients for:
 *  1. Atomic distributed HTTP & Socket.IO rate limiting.
 *  2. Socket.IO Redis adapter cross-instance event broadcasting.
 *  3. Immediate cross-instance revocation signaling (backed by MongoDB
 *     reconciliation + dashboard quarantine in socketManager).
 *
 * Design invariants:
 *  - Redis is strictly optional when `REDIS_ENABLED=false`.
 *  - When `initRedis()` fails, partial clients are cleaned up and an error
 *    is thrown; this service NEVER calls `process.exit()`.
 *  - All logged error messages scrub `redis(s)://` credentials.
 *
 * @module services/redis.service
 */

const crypto = require('crypto');
const config = require('../config/env');

const REVOCATION_CHANNEL_SUFFIX = 'socket:revocations';
const PRINCIPAL_KEY_REGEX = /^(user|deviceKey):.+$/;
const LOG_THROTTLE_MS = 5000;

let _commandClient = null;
let _pubClient = null;
let _subClient = null;
let _initialized = false;
let _enabled = false;
let _keyPrefix = 'nf:';
let _instanceId = crypto.randomBytes(8).toString('hex');
let _revocationPublishFailures = 0;
let _oomErrorCount = 0;
let _lastWarnTimes = new Map();
let _hasDisconnectedSinceReady = false;
let _revocationChannelSubscribed = false;
let _revocationSubscribedClient = null;
let _resubscribeInFlight = false;

const _reconnectListeners = new Set();
const _disconnectListeners = new Set();
const _revocationHandlers = new Set();

// Single stable callback reference prevents duplicate listener registration in node-redis PubSub
const _revocationMessageListener = (message) => {
  handleIncomingRevocationMessage(message);
};

/**
 * Races an async operation against a bounded timeout while ensuring any late
 * rejection from the losing promise never surfaces as an unhandledRejection.
 */
const withTimeoutNoUnhandled = (promise, timeoutMs, timeoutMessage) => {
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});

  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  return Promise.race([guarded, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
};

const scrubRedisSecrets = (input) => {
  const raw = input instanceof Error ? input.message : String(input ?? 'Unknown Redis error');
  return raw
    .replace(/rediss?:\/\/[^\s"'`]+/gi, 'redis://[redacted]')
    .replace(/password\s*[:=]\s*[^\s,;]+/gi, 'password=[redacted]')
    .slice(0, 500);
};

const warnThrottled = (key, message) => {
  const now = Date.now();
  const prev = _lastWarnTimes.get(key) || 0;
  if (now - prev >= LOG_THROTTLE_MS) {
    _lastWarnTimes.set(key, now);
    console.warn(message);
  }
};

const getRevocationChannel = (prefix = _keyPrefix) => `${prefix}${REVOCATION_CHANNEL_SUFFIX}`;

const isRedisOomError = (err) => {
  const msg = err && err.message ? String(err.message) : String(err || '');
  return /OOM command not allowed/i.test(msg);
};

const recordOomError = () => {
  _oomErrorCount += 1;
  warnThrottled(
    'redis-oom',
    '[Redis] Memory exhausted (noeviction policy active): rate-limit write rejected until TTL keys expire.'
  );
};

const isClientOpenAndReady = (client) => Boolean(client && client.isOpen && client.isReady);

const isRedisReady = () => {
  if (!_enabled || !_initialized) return false;
  return (
    isClientOpenAndReady(_commandClient) &&
    isClientOpenAndReady(_pubClient) &&
    isClientOpenAndReady(_subClient) &&
    _revocationChannelSubscribed
  );
};

const isRedisEnabled = () => _enabled || Boolean(config.redisEnabled);

const getRedisKeyPrefix = () => _keyPrefix || config.redisKeyPrefix || 'nf:';

const getInstanceId = () => _instanceId;

const getRedisClients = () => ({
  commandClient: _commandClient,
  pubClient: _pubClient,
  subClient: _subClient
});

const getRedisHealth = () => {
  if (!isRedisEnabled()) {
    return {
      enabled: false,
      status: 'disabled'
    };
  }
  const ready = isRedisReady();
  return {
    enabled: true,
    status: ready ? 'connected' : 'disconnected',
    revocationChannelSubscribed: _revocationChannelSubscribed,
    revocationPublishFailures: _revocationPublishFailures,
    oomErrorCount: _oomErrorCount
  };
};

const safeQuitClient = async (client, timeoutMs = 2000) => {
  if (!client) return;
  try {
    if (!client.isOpen) {
      if (typeof client.destroy === 'function') client.destroy();
      return;
    }
    await Promise.race([
      client.quit(),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Redis quit timed out')), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      })
    ]);
  } catch (_) {
    try {
      if (typeof client.disconnect === 'function') {
        await client.disconnect();
      } else if (typeof client.destroy === 'function') {
        client.destroy();
      }
    } catch (_) {}
  }
};

const notifyDisconnectListeners = (reason) => {
  for (const listener of Array.from(_disconnectListeners)) {
    try {
      listener(reason);
    } catch (err) {
      warnThrottled('disconnect-listener', `[Redis] Disconnect listener error: ${scrubRedisSecrets(err)}`);
    }
  }
};

const notifyReconnectListeners = () => {
  for (const listener of Array.from(_reconnectListeners)) {
    try {
      listener();
    } catch (err) {
      warnThrottled('reconnect-listener', `[Redis] Reconnect listener error: ${scrubRedisSecrets(err)}`);
    }
  }
};

const handleIncomingRevocationMessage = (rawMessage) => {
  let parsed;
  try {
    parsed = JSON.parse(String(rawMessage));
  } catch (_) {
    warnThrottled('bad-revocation-msg', '[Redis] Ignored malformed revocation control message.');
    notifyDisconnectListeners('malformed_revocation_message');
    return;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnThrottled('bad-revocation-shape', '[Redis] Ignored invalid revocation message shape.');
    notifyDisconnectListeners('invalid_revocation_message');
    return;
  }

  if (parsed.originInstanceId && parsed.originInstanceId === _instanceId) {
    return;
  }

  const principalKey = typeof parsed.principalKey === 'string' ? parsed.principalKey.trim() : '';
  if (!PRINCIPAL_KEY_REGEX.test(principalKey)) {
    warnThrottled('bad-principal-key', '[Redis] Ignored revocation message with invalid principalKey.');
    notifyDisconnectListeners('invalid_revocation_principal');
    return;
  }

  const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
    ? parsed.reason.trim().slice(0, 200)
    : 'Unauthorized: session or device API key has been revoked.';
  const ttlMs = Number.isFinite(parsed.ttlMs) && parsed.ttlMs > 0
    ? parsed.ttlMs
    : undefined;

  for (const handler of Array.from(_revocationHandlers)) {
    try {
      handler({
        principalKey,
        reason,
        ttlMs,
        originInstanceId: parsed.originInstanceId || null,
        emittedAtMs: Number.isFinite(parsed.emittedAtMs) ? parsed.emittedAtMs : null
      });
    } catch (err) {
      warnThrottled('revocation-handler', `[Redis] Revocation handler error: ${scrubRedisSecrets(err)}`);
    }
  }
};

const subscribeInternalRevocationChannel = async (subClient, channel) => {
  // node-redis v4+ preserves listeners and auto-resubscribes on reconnect;
  // only call subscribe() when this client instance has not yet registered the stable listener.
  if (_revocationSubscribedClient === subClient) {
    _revocationChannelSubscribed = true;
    return;
  }
  await subClient.subscribe(channel, _revocationMessageListener);
  _revocationSubscribedClient = subClient;
  _revocationChannelSubscribed = true;
};

const maybeNotifyReconnected = () => {
  if (_initialized && _hasDisconnectedSinceReady && isRedisReady()) {
    _hasDisconnectedSinceReady = false;
    console.log('[Redis] Connection re-established.');
    notifyReconnectListeners();
  }
};

const attachLifecycleListeners = (client, label) => {
  if (!client || typeof client.on !== 'function') return;

  client.on('error', (err) => {
    if (isRedisOomError(err)) {
      recordOomError();
      return;
    }
    warnThrottled(`err-${label}`, `[Redis:${label}] Connection error: ${scrubRedisSecrets(err)}`);
    if (label === 'sub' || label === 'command') {
      _hasDisconnectedSinceReady = true;
      if (label === 'sub') {
        _revocationChannelSubscribed = false;
      }
      notifyDisconnectListeners(`${label}_error`);
    }
  });

  client.on('end', () => {
    if (_initialized) {
      _hasDisconnectedSinceReady = true;
      if (label === 'sub') {
        _revocationChannelSubscribed = false;
      }
      notifyDisconnectListeners(`${label}_end`);
    }
  });

  client.on('reconnecting', () => {
    _hasDisconnectedSinceReady = true;
    if (label === 'sub') {
      _revocationChannelSubscribed = false;
    }
    notifyDisconnectListeners(`${label}_reconnecting`);
  });

  // Single deterministic 'ready' handler handles resubscription and reconnect signaling
  client.on('ready', () => {
    if (!_initialized) return;

    if (label === 'sub' && !_revocationChannelSubscribed) {
      if (_resubscribeInFlight) return;
      if (_revocationSubscribedClient === client) {
        // node-redis auto-resubscribes existing listeners; mark ready without adding duplicates
        _revocationChannelSubscribed = true;
        maybeNotifyReconnected();
        return;
      }
      _resubscribeInFlight = true;
      subscribeInternalRevocationChannel(client, getRevocationChannel(_keyPrefix))
        .then(() => {
          maybeNotifyReconnected();
        })
        .catch((err) => {
          _revocationChannelSubscribed = false;
          warnThrottled('resub-err', `[Redis] Failed to resubscribe revocation channel: ${scrubRedisSecrets(err)}`);
          notifyDisconnectListeners('resubscribe_failed');
        })
        .finally(() => {
          _resubscribeInFlight = false;
        });
      return;
    }

    maybeNotifyReconnected();
  });
};

/**
 * Initializes shared Redis command, pub, and sub clients and subscribes to the
 * cross-instance revocation control channel.
 *
 * Throws on failure after closing any partially created clients.
 * Never calls `process.exit()`.
 */
const initRedis = async (options = {}) => {
  const enabled = options.enabled !== undefined ? Boolean(options.enabled) : Boolean(config.redisEnabled);
  if (!enabled) {
    _enabled = false;
    _initialized = false;
    return { enabled: false, ready: false };
  }

  if (_initialized && isRedisReady()) {
    return { enabled: true, ready: true, reused: true };
  }

  const redisUrl = options.url !== undefined ? String(options.url).trim() : config.redisUrl;
  if (!redisUrl || !/^rediss?:\/\//i.test(redisUrl)) {
    throw new Error('Redis initialization failed: a valid redis:// or rediss:// REDIS_URL is required.');
  }

  const connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) && options.connectTimeoutMs > 0
    ? options.connectTimeoutMs
    : config.redisConnectTimeoutMs;
  const keyPrefix = options.keyPrefix !== undefined ? String(options.keyPrefix).trim() : config.redisKeyPrefix;

  let createClientFn = options.createClientFn;
  if (!createClientFn) {
    const redisPkg = require('redis');
    createClientFn = redisPkg.createClient;
  }

  let commandClient = null;
  let pubClient = null;
  let subClient = null;

  try {
    const baseClientOptions = {
      url: redisUrl,
      socket: {
        connectTimeout: connectTimeoutMs,
        reconnectStrategy: (retries) => Math.min(retries * 200, 3000)
      }
    };

    commandClient = createClientFn(baseClientOptions);
    pubClient = commandClient.duplicate();
    subClient = commandClient.duplicate();

    attachLifecycleListeners(commandClient, 'command');
    attachLifecycleListeners(pubClient, 'pub');
    attachLifecycleListeners(subClient, 'sub');

    const connectWithTimeout = (client, label) => withTimeoutNoUnhandled(
      client.connect(),
      connectTimeoutMs,
      `Redis ${label} client connection timed out after ${connectTimeoutMs}ms.`
    );

    await Promise.all([
      connectWithTimeout(commandClient, 'command'),
      connectWithTimeout(pubClient, 'pub'),
      connectWithTimeout(subClient, 'sub')
    ]);

    const pingResult = await withTimeoutNoUnhandled(
      commandClient.ping(),
      connectTimeoutMs,
      'Redis PING timed out.'
    );

    if (String(pingResult || '').toUpperCase() !== 'PONG') {
      throw new Error('Redis PING did not return PONG.');
    }

    const channel = getRevocationChannel(keyPrefix);
    await subscribeInternalRevocationChannel(subClient, channel);

    _commandClient = commandClient;
    _pubClient = pubClient;
    _subClient = subClient;
    _keyPrefix = keyPrefix || 'nf:';
    _enabled = true;
    _initialized = true;
    _hasDisconnectedSinceReady = false;

    console.log('[Redis] Connected and revocation control channel subscribed.');
    return { enabled: true, ready: true };
  } catch (err) {
    // Clean up any partially created clients cleanly before throwing
    await Promise.allSettled([
      safeQuitClient(subClient, 1000),
      safeQuitClient(pubClient, 1000),
      safeQuitClient(commandClient, 1000)
    ]);
    _commandClient = null;
    _pubClient = null;
    _subClient = null;
    _revocationChannelSubscribed = false;
    _revocationSubscribedClient = null;
    _resubscribeInFlight = false;
    _initialized = false;
    _enabled = false;
    throw new Error(`Redis initialization failed: ${scrubRedisSecrets(err)}`);
  }
};

/**
 * Publishes a cross-instance revocation message over Redis Pub/Sub.
 * Returns `{ propagated: boolean, error?: string }` so callers can detect failures.
 */
const publishRevocationEvent = async ({ principalKey, reason, ttlMs }) => {
  if (!_enabled || !_initialized) {
    return { propagated: false, skipped: true };
  }
  if (!PRINCIPAL_KEY_REGEX.test(String(principalKey || ''))) {
    return { propagated: false, error: 'Invalid principalKey.' };
  }
  if (!isClientOpenAndReady(_pubClient)) {
    _revocationPublishFailures += 1;
    warnThrottled(
      'revocation-pub-down',
      '[Redis] CRITICAL: Unable to publish cross-instance revocation (Redis publisher unavailable).'
    );
    return { propagated: false, error: 'Redis publisher unavailable.' };
  }

  const payload = JSON.stringify({
    principalKey,
    reason: reason || 'Unauthorized: session or device API key has been revoked.',
    ttlMs: Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 60000,
    originInstanceId: _instanceId,
    emittedAtMs: Date.now()
  });

  try {
    await _pubClient.publish(getRevocationChannel(_keyPrefix), payload);
    return { propagated: true };
  } catch (err) {
    _revocationPublishFailures += 1;
    const safeMsg = scrubRedisSecrets(err);
    warnThrottled('revocation-pub-err', `[Redis] CRITICAL: Revocation publish failed: ${safeMsg}`);
    return { propagated: false, error: safeMsg };
  }
};

const onRevocationEvent = (handler) => {
  if (typeof handler !== 'function') return () => {};
  _revocationHandlers.add(handler);
  return () => _revocationHandlers.delete(handler);
};

const onRedisReconnect = (listener) => {
  if (typeof listener !== 'function') return () => {};
  _reconnectListeners.add(listener);
  return () => _reconnectListeners.delete(listener);
};

const onRedisDisconnect = (listener) => {
  if (typeof listener !== 'function') return () => {};
  _disconnectListeners.add(listener);
  return () => _disconnectListeners.delete(listener);
};

const closeRedis = async (timeoutMs = 2000) => {
  const sub = _subClient;
  const pub = _pubClient;
  const cmd = _commandClient;

  _subClient = null;
  _pubClient = null;
  _commandClient = null;
  _initialized = false;
  _enabled = false;
  _revocationChannelSubscribed = false;
  _revocationSubscribedClient = null;
  _resubscribeInFlight = false;
  _hasDisconnectedSinceReady = false;

  await Promise.allSettled([
    safeQuitClient(sub, timeoutMs),
    safeQuitClient(pub, timeoutMs),
    safeQuitClient(cmd, timeoutMs)
  ]);
};

const resetRedisTestState = () => {
  _revocationPublishFailures = 0;
  _oomErrorCount = 0;
  _lastWarnTimes.clear();
  _reconnectListeners.clear();
  _disconnectListeners.clear();
  _revocationHandlers.clear();
  _instanceId = crypto.randomBytes(8).toString('hex');
};

module.exports = {
  initRedis,
  closeRedis,
  getRedisClients,
  getRedisHealth,
  getRedisKeyPrefix,
  getInstanceId,
  isRedisEnabled,
  isRedisReady,
  isRedisOomError,
  recordOomError,
  scrubRedisSecrets,
  publishRevocationEvent,
  onRevocationEvent,
  onRedisReconnect,
  onRedisDisconnect,
  getRevocationChannel,
  resetRedisTestState
};
