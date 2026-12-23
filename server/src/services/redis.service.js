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
const RULE_LIFECYCLE_CHANNEL_SUFFIX = 'rules:lifecycle';
const PRINCIPAL_KEY_REGEX = /^(user|deviceKey):.+$/;
const GRAPH_ID_REGEX = /^[^\s]{1,200}$/;
const ALLOWED_RULE_LIFECYCLE_EVENTS = new Set(['activated', 'deactivated', 'updated', 'deleted', 'error']);
const LOG_THROTTLE_MS = 5000;
const RESUBSCRIBE_RETRY_BASE_MS = 500;
const RESUBSCRIBE_RETRY_MAX_MS = 5000;
const MAX_RESUBSCRIBE_RETRIES = 10;

let _commandClient = null;
let _pubClient = null;
let _subClient = null;
let _initialized = false;
let _enabled = false;
let _keyPrefix = 'nf:';
let _commandTimeoutMs = config.redisCommandTimeoutMs;
let _resubscribeRetryBaseMs = RESUBSCRIBE_RETRY_BASE_MS;
let _resubscribeRetryMaxMs = RESUBSCRIBE_RETRY_MAX_MS;
let _maxResubscribeRetries = MAX_RESUBSCRIBE_RETRIES;
let _instanceId = crypto.randomBytes(8).toString('hex');
let _revocationPublishFailures = 0;
let _ruleLifecyclePublishFailures = 0;
let _oomErrorCount = 0;
let _lastWarnTimes = new Map();
let _hasDisconnectedSinceReady = false;
let _revocationChannelSubscribed = false;
let _revocationSubscribedClient = null;
let _ruleLifecycleChannelSubscribed = false;
let _ruleLifecycleSubscribedClient = null;
let _resubscribeInFlight = false;
let _resubscribeRetryTimer = null;
let _resubscribeRetryAttempts = 0;

const _reconnectListeners = new Set();
const _disconnectListeners = new Set();
const _revocationHandlers = new Set();
const _ruleLifecycleHandlers = new Set();
const _ruleLifecycleResyncListeners = new Set();

// Single stable callback references prevent duplicate listener registration in node-redis PubSub
const _revocationMessageListener = (message) => {
  handleIncomingRevocationMessage(message);
};

const _ruleLifecycleMessageListener = (message) => {
  handleIncomingRuleLifecycleMessage(message);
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
const getRuleLifecycleChannel = (prefix = _keyPrefix) => `${prefix}${RULE_LIFECYCLE_CHANNEL_SUFFIX}`;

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
  // Rule lifecycle Pub/Sub is a low-latency hint backed by periodic MongoDB reconciliation,
  // so readiness gates on core clients + security-critical revocation subscription only.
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
    ruleLifecycleChannelSubscribed: _ruleLifecycleChannelSubscribed,
    ruleLifecyclePublishFailures: _ruleLifecyclePublishFailures,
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

const notifyRuleLifecycleResyncListeners = (reason) => {
  for (const listener of Array.from(_ruleLifecycleResyncListeners)) {
    try {
      listener(reason);
    } catch (err) {
      warnThrottled('rule-resync-listener', `[Redis] Rule resync listener error: ${scrubRedisSecrets(err)}`);
    }
  }
};

const handleIncomingRuleLifecycleMessage = (rawMessage) => {
  let parsed;
  try {
    parsed = JSON.parse(String(rawMessage));
  } catch (_) {
    warnThrottled('bad-rule-msg', '[Redis] Ignored malformed rule lifecycle message; scheduling reconcile.');
    notifyRuleLifecycleResyncListeners('malformed_rule_message');
    return;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warnThrottled('bad-rule-shape', '[Redis] Ignored invalid rule lifecycle message shape; scheduling reconcile.');
    notifyRuleLifecycleResyncListeners('invalid_rule_message');
    return;
  }

  if (parsed.originInstanceId && parsed.originInstanceId === _instanceId) {
    return;
  }

  const event = typeof parsed.event === 'string' ? parsed.event.trim().toLowerCase() : '';
  const graphId = typeof parsed.graphId === 'string' ? parsed.graphId.trim() : '';

  if (!ALLOWED_RULE_LIFECYCLE_EVENTS.has(event) || !GRAPH_ID_REGEX.test(graphId)) {
    warnThrottled('bad-rule-fields', '[Redis] Ignored rule lifecycle message with invalid event or graphId; scheduling reconcile.');
    notifyRuleLifecycleResyncListeners('invalid_rule_fields');
    return;
  }

  for (const handler of Array.from(_ruleLifecycleHandlers)) {
    try {
      handler({
        event,
        graphId,
        originInstanceId: parsed.originInstanceId || null,
        emittedAtMs: Number.isFinite(parsed.emittedAtMs) ? parsed.emittedAtMs : null
      });
    } catch (err) {
      warnThrottled('rule-lifecycle-handler', `[Redis] Rule lifecycle handler error: ${scrubRedisSecrets(err)}`);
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

const subscribeInternalRuleLifecycleChannel = async (subClient, channel) => {
  if (_ruleLifecycleSubscribedClient === subClient) {
    _ruleLifecycleChannelSubscribed = true;
    return;
  }
  await subClient.subscribe(channel, _ruleLifecycleMessageListener);
  _ruleLifecycleSubscribedClient = subClient;
  _ruleLifecycleChannelSubscribed = true;
};

const subscribeInternalChannels = async (subClient, prefix) => {
  await subscribeInternalRevocationChannel(subClient, getRevocationChannel(prefix));
  await subscribeInternalRuleLifecycleChannel(subClient, getRuleLifecycleChannel(prefix));
};

const clearResubscribeRetryTimer = () => {
  if (_resubscribeRetryTimer) {
    clearTimeout(_resubscribeRetryTimer);
    _resubscribeRetryTimer = null;
  }
};

const scheduleResubscribeRetry = (client) => {
  if (!_initialized || _subClient !== client || !isClientOpenAndReady(client)) {
    return;
  }
  if (_resubscribeRetryTimer) return;
  if (_resubscribeRetryAttempts >= _maxResubscribeRetries) {
    warnThrottled(
      'resub-exhausted',
      `[Redis] Control-channel resubscribe reached max retries (${_maxResubscribeRetries}); awaiting reconnect or periodic reconciliation.`
    );
    return;
  }

  const delayMs = Math.min(
    _resubscribeRetryBaseMs * Math.pow(2, _resubscribeRetryAttempts),
    _resubscribeRetryMaxMs
  );
  _resubscribeRetryAttempts += 1;

  _resubscribeRetryTimer = setTimeout(() => {
    _resubscribeRetryTimer = null;
    if (!_initialized || _subClient !== client || !isClientOpenAndReady(client)) return;
    if (_revocationChannelSubscribed && _ruleLifecycleChannelSubscribed) return;
    attemptControlChannelResubscribe(client);
  }, delayMs);

  if (typeof _resubscribeRetryTimer.unref === 'function') {
    _resubscribeRetryTimer.unref();
  }
};

const attemptControlChannelResubscribe = (client) => {
  if (!_initialized || _resubscribeInFlight) return;

  const revAlreadyAttached = _revocationSubscribedClient === client;
  const ruleAlreadyAttached = _ruleLifecycleSubscribedClient === client;

  if (revAlreadyAttached && ruleAlreadyAttached) {
    // node-redis auto-resubscribes existing listeners; mark ready without adding duplicates
    const ruleWasDown = !_ruleLifecycleChannelSubscribed;
    _revocationChannelSubscribed = true;
    _ruleLifecycleChannelSubscribed = true;
    _resubscribeRetryAttempts = 0;
    clearResubscribeRetryTimer();
    maybeNotifyReconnected();
    if (ruleWasDown) {
      notifyRuleLifecycleResyncListeners('channel_resubscribed');
    }
    return;
  }

  const needRevSub = !_revocationChannelSubscribed;
  const needRuleSub = !_ruleLifecycleChannelSubscribed;
  if (!needRevSub && !needRuleSub) {
    _resubscribeRetryAttempts = 0;
    clearResubscribeRetryTimer();
    return;
  }

  _resubscribeInFlight = true;
  (async () => {
    let revErr = null;
    let ruleErr = null;
    let ruleRecovered = false;

    if (needRevSub) {
      try {
        await subscribeInternalRevocationChannel(client, getRevocationChannel(_keyPrefix));
      } catch (err) {
        revErr = err;
        if (_revocationSubscribedClient !== client) _revocationChannelSubscribed = false;
      }
    }

    if (needRuleSub) {
      try {
        await subscribeInternalRuleLifecycleChannel(client, getRuleLifecycleChannel(_keyPrefix));
        ruleRecovered = true;
      } catch (err) {
        ruleErr = err;
        if (_ruleLifecycleSubscribedClient !== client) _ruleLifecycleChannelSubscribed = false;
      }
    }

    if (!revErr && !ruleErr) {
      _resubscribeRetryAttempts = 0;
      clearResubscribeRetryTimer();
      maybeNotifyReconnected();
      if (ruleRecovered) {
        notifyRuleLifecycleResyncListeners('channel_resubscribed');
      }
      return;
    }

    if (revErr) {
      warnThrottled('resub-rev-err', `[Redis] Failed to resubscribe revocation channel: ${scrubRedisSecrets(revErr)}`);
      notifyDisconnectListeners('resubscribe_failed');
    }
    if (ruleErr) {
      warnThrottled(
        'resub-rule-err',
        `[Redis] Failed to resubscribe rule lifecycle channel (reconciliation remains active): ${scrubRedisSecrets(ruleErr)}`
      );
      if (!revErr) {
        // Core Redis + revocation channel are healthy; clear disconnect flag and notify reconnect listeners
        maybeNotifyReconnected();
      }
    }

    scheduleResubscribeRetry(client);
  })().finally(() => {
    _resubscribeInFlight = false;
  });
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
        _ruleLifecycleChannelSubscribed = false;
      }
      notifyDisconnectListeners(`${label}_error`);
    }
  });

  client.on('end', () => {
    if (_initialized) {
      _hasDisconnectedSinceReady = true;
      if (label === 'sub') {
        _revocationChannelSubscribed = false;
        _ruleLifecycleChannelSubscribed = false;
        clearResubscribeRetryTimer();
      }
      notifyDisconnectListeners(`${label}_end`);
    }
  });

  client.on('reconnecting', () => {
    _hasDisconnectedSinceReady = true;
    if (label === 'sub') {
      _revocationChannelSubscribed = false;
      _ruleLifecycleChannelSubscribed = false;
      clearResubscribeRetryTimer();
    }
    notifyDisconnectListeners(`${label}_reconnecting`);
  });

  // Single deterministic 'ready' handler handles resubscription and reconnect signaling
  client.on('ready', () => {
    if (!_initialized) return;

    if (label === 'sub' && (!_revocationChannelSubscribed || !_ruleLifecycleChannelSubscribed)) {
      _resubscribeRetryAttempts = 0;
      clearResubscribeRetryTimer();
      attemptControlChannelResubscribe(client);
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
  const commandTimeoutMs = Number.isFinite(options.commandTimeoutMs) && options.commandTimeoutMs > 0
    ? options.commandTimeoutMs
    : config.redisCommandTimeoutMs;
  const resubscribeRetryBaseMs = Number.isFinite(options.resubscribeRetryBaseMs) && options.resubscribeRetryBaseMs > 0
    ? options.resubscribeRetryBaseMs
    : RESUBSCRIBE_RETRY_BASE_MS;
  const resubscribeRetryMaxMs = Number.isFinite(options.resubscribeRetryMaxMs) && options.resubscribeRetryMaxMs > 0
    ? options.resubscribeRetryMaxMs
    : RESUBSCRIBE_RETRY_MAX_MS;
  const maxResubscribeRetries = Number.isFinite(options.maxResubscribeRetries) && options.maxResubscribeRetries >= 0
    ? options.maxResubscribeRetries
    : MAX_RESUBSCRIBE_RETRIES;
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

    await subscribeInternalChannels(subClient, keyPrefix);

    _commandClient = commandClient;
    _pubClient = pubClient;
    _subClient = subClient;
    _keyPrefix = keyPrefix || 'nf:';
    _commandTimeoutMs = commandTimeoutMs;
    _resubscribeRetryBaseMs = resubscribeRetryBaseMs;
    _resubscribeRetryMaxMs = resubscribeRetryMaxMs;
    _maxResubscribeRetries = maxResubscribeRetries;
    _resubscribeRetryAttempts = 0;
    clearResubscribeRetryTimer();
    _enabled = true;
    _initialized = true;
    _hasDisconnectedSinceReady = false;

    console.log('[Redis] Connected and control channels subscribed.');
    return { enabled: true, ready: true };
  } catch (err) {
    // Clean up any partially created clients cleanly before throwing
    await Promise.allSettled([
      safeQuitClient(subClient, 1000),
      safeQuitClient(pubClient, 1000),
      safeQuitClient(commandClient, 1000)
    ]);
    clearResubscribeRetryTimer();
    _commandClient = null;
    _pubClient = null;
    _subClient = null;
    _revocationChannelSubscribed = false;
    _revocationSubscribedClient = null;
    _ruleLifecycleChannelSubscribed = false;
    _ruleLifecycleSubscribedClient = null;
    _resubscribeInFlight = false;
    _resubscribeRetryAttempts = 0;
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

/**
 * Publishes a minimal cross-instance rule lifecycle signal over Redis Pub/Sub.
 * Receivers must re-read MongoDB before mutating runtime rule state.
 * Returns `{ propagated: boolean, skipped?: boolean, error?: string }`.
 */
const publishRuleLifecycleEvent = async ({ event, graphId }) => {
  if (!_enabled || !_initialized) {
    return { propagated: false, skipped: true };
  }
  const normalizedEvent = typeof event === 'string' ? event.trim().toLowerCase() : '';
  const cleanGraphId = typeof graphId === 'string' ? graphId.trim() : '';

  if (!ALLOWED_RULE_LIFECYCLE_EVENTS.has(normalizedEvent)) {
    return { propagated: false, error: 'Invalid rule lifecycle event.' };
  }
  if (!GRAPH_ID_REGEX.test(cleanGraphId)) {
    return { propagated: false, error: 'Invalid graphId.' };
  }
  if (!isClientOpenAndReady(_pubClient)) {
    _ruleLifecyclePublishFailures += 1;
    warnThrottled(
      'rule-pub-down',
      '[Redis] Unable to publish rule lifecycle event (Redis publisher unavailable); peers will reconcile.'
    );
    return { propagated: false, error: 'Redis publisher unavailable.' };
  }

  const payload = JSON.stringify({
    event: normalizedEvent,
    graphId: cleanGraphId,
    originInstanceId: _instanceId,
    emittedAtMs: Date.now()
  });

  try {
    await withTimeoutNoUnhandled(
      _pubClient.publish(getRuleLifecycleChannel(_keyPrefix), payload),
      _commandTimeoutMs,
      `Redis rule lifecycle publish timed out after ${_commandTimeoutMs}ms.`
    );
    return { propagated: true };
  } catch (err) {
    _ruleLifecyclePublishFailures += 1;
    const safeMsg = scrubRedisSecrets(err);
    warnThrottled('rule-pub-err', `[Redis] Rule lifecycle publish failed: ${safeMsg}`);
    return { propagated: false, error: safeMsg };
  }
};

const onRuleLifecycleEvent = (handler) => {
  if (typeof handler !== 'function') return () => {};
  _ruleLifecycleHandlers.add(handler);
  return () => _ruleLifecycleHandlers.delete(handler);
};

const onRuleLifecycleResyncNeeded = (listener) => {
  if (typeof listener !== 'function') return () => {};
  _ruleLifecycleResyncListeners.add(listener);
  return () => _ruleLifecycleResyncListeners.delete(listener);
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

  clearResubscribeRetryTimer();
  _subClient = null;
  _pubClient = null;
  _commandClient = null;
  _initialized = false;
  _enabled = false;
  _revocationChannelSubscribed = false;
  _revocationSubscribedClient = null;
  _ruleLifecycleChannelSubscribed = false;
  _ruleLifecycleSubscribedClient = null;
  _resubscribeInFlight = false;
  _resubscribeRetryAttempts = 0;
  _hasDisconnectedSinceReady = false;

  await Promise.allSettled([
    safeQuitClient(sub, timeoutMs),
    safeQuitClient(pub, timeoutMs),
    safeQuitClient(cmd, timeoutMs)
  ]);
};

const resetRedisTestState = () => {
  clearResubscribeRetryTimer();
  _revocationPublishFailures = 0;
  _ruleLifecyclePublishFailures = 0;
  _oomErrorCount = 0;
  _commandTimeoutMs = config.redisCommandTimeoutMs;
  _resubscribeRetryBaseMs = RESUBSCRIBE_RETRY_BASE_MS;
  _resubscribeRetryMaxMs = RESUBSCRIBE_RETRY_MAX_MS;
  _maxResubscribeRetries = MAX_RESUBSCRIBE_RETRIES;
  _resubscribeRetryAttempts = 0;
  _lastWarnTimes.clear();
  _reconnectListeners.clear();
  _disconnectListeners.clear();
  _revocationHandlers.clear();
  _ruleLifecycleHandlers.clear();
  _ruleLifecycleResyncListeners.clear();
  _instanceId = crypto.randomBytes(8).toString('hex');
};

/**
 * Test-only helper to simulate a reconnect where one or both control channels
 * must be re-subscribed from scratch on the active subClient.
 */
const _testForceChannelResubscribe = ({ resetRevocation = false, resetRuleLifecycle = false } = {}) => {
  if (!_initialized || !_subClient) return;
  if (resetRevocation) {
    _revocationChannelSubscribed = false;
    _revocationSubscribedClient = null;
  }
  if (resetRuleLifecycle) {
    _ruleLifecycleChannelSubscribed = false;
    _ruleLifecycleSubscribedClient = null;
  }
  _resubscribeRetryAttempts = 0;
  clearResubscribeRetryTimer();
  attemptControlChannelResubscribe(_subClient);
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
  publishRuleLifecycleEvent,
  onRuleLifecycleEvent,
  onRuleLifecycleResyncNeeded,
  onRedisReconnect,
  onRedisDisconnect,
  getRevocationChannel,
  getRuleLifecycleChannel,
  resetRedisTestState,
  _testForceChannelResubscribe
};
