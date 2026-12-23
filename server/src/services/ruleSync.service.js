/**
 * Multi-Instance Visual Rule Lifecycle Synchronization Service
 *
 * Keeps in-memory `liveRuleRegistry` subscriptions synchronized across backend
 * replicas when `REDIS_ENABLED=true`:
 *
 *  1. MongoDB is the sole authoritative source of truth for rule state.
 *  2. Redis Pub/Sub carries minimal lifecycle hints (`activated`, `deactivated`,
 *     `updated`, `deleted`, `error`) so peer replicas converge immediately.
 *  3. Receivers NEVER activate, restart, or deactivate solely from a Pub/Sub
 *     payload — every mutation re-reads MongoDB inside a per-`graphId` serialized
 *     queue so stale or out-of-order messages cannot resurrect inactive/deleted rules.
 *  4. Bounded periodic reconciliation (plus Redis reconnect recovery and malformed
 *     message recovery) heals any missed Pub/Sub notifications.
 *  5. Per-rule fault isolation ensures one invalid active rule never blocks other
 *     rules from synchronizing and never mutates persisted MongoDB state.
 *
 * Persistent Runtime-Error Policy:
 *  - When an active rule hits a runtime pipeline error, `syncRuleRuntimeError()`
 *    persists `active: false, lastError, lastErrorAt` in MongoDB first, and only
 *    then publishes `{ event: 'error', graphId }`.
 *  - Peer replicas observing `doc.active !== true` deactivate locally and clear
 *    per-process alert cooldowns. Reconciliation never restarts a rule whose
 *    persisted state is `active: false` until an operator explicitly reactivates it.
 *
 * Strict Single-Instance Compatibility:
 *  - When `REDIS_ENABLED=false`, `initRuleSync()` is a strict no-op (no timers,
 *    no Redis listeners).
 *  - Never calls `process.exit()`.
 *
 * @module services/ruleSync.service
 */

const mongoose = require('mongoose');
const config = require('../config/env');
const Rule = require('../models/rule.model');
const liveRuleRegistry = require('./liveRuleRegistry.service');
const { createRuleLifecycleCallbacks, clearAlertCooldowns } = require('./alert.service');
const {
  onRuleLifecycleEvent,
  onRuleLifecycleResyncNeeded,
  onRedisReconnect,
  isRedisEnabled
} = require('./redis.service');

const ERROR_LOG_THROTTLE_MS = 30000;
const MIN_RECONCILE_INTERVAL_MS = 1000;

let _running = false;
let _generation = 0;
let _reconcileTimer = null;
let _reconcileInFlight = null;
let _reconcileInFlightGen = null;
let _reconcilePending = false;
let _reconcileIntervalMs = config.ruleSyncReconcileIntervalMs;

let _unsubLifecycle = null;
let _unsubResync = null;
let _unsubReconnect = null;

// Active dependency bindings (overridable via initRuleSync options for unit tests)
let _ruleModel = Rule;
let _usingDefaultRuleModel = true;
let _registry = liveRuleRegistry;
let _lifecycleCallbacksFactory = createRuleLifecycleCallbacks;
let _clearCooldownsFn = clearAlertCooldowns;

const _graphQueues = new Map();
const _lastErrorLogTimes = new Map();

let _stats = {
  eventsReceived: 0,
  activated: 0,
  restarted: 0,
  deactivated: 0,
  unchanged: 0,
  failed: 0,
  reconcileRuns: 0,
  lastReconcileAt: null,
  lastReconcileSummary: null
};

const logThrottled = (key, message, level = 'error') => {
  const now = Date.now();
  const prev = _lastErrorLogTimes.get(key) || 0;
  if (now - prev >= ERROR_LOG_THROTTLE_MS) {
    _lastErrorLogTimes.set(key, now);
    if (_lastErrorLogTimes.size > 1000) {
      const oldest = _lastErrorLogTimes.keys().next().value;
      if (oldest !== undefined) _lastErrorLogTimes.delete(oldest);
    }
    if (level === 'warn') console.warn(message);
    else console.error(message);
  }
};

const warnRuleThrottled = (graphId, message) => logThrottled(graphId, message, 'error');

const isDatabaseReady = () => {
  if (!_usingDefaultRuleModel) return true;
  return Boolean(mongoose.connection && mongoose.connection.readyState === 1);
};

/**
 * Serializes all async lifecycle transitions for a single `graphId` while
 * allowing independent rules to proceed concurrently.
 */
const runSerialized = (graphId, task) => {
  const previous = _graphQueues.get(graphId) || Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(() => task());

  _graphQueues.set(graphId, current);
  const cleanup = () => {
    if (_graphQueues.get(graphId) === current) {
      _graphQueues.delete(graphId);
    }
  };
  // Use two-arg .then(cleanup, cleanup) so rejections never produce an unhandled derived promise
  current.then(cleanup, cleanup);

  return current;
};

/**
 * Shared per-`graphId` lock helper used by REST lifecycle controllers and ruleSync
 * so local mutations and reconciliation cannot interleave on the same rule.
 */
const runWithGraphLock = (rawGraphId, task) => {
  const graphId = typeof rawGraphId === 'string' ? rawGraphId.trim() : '';
  if (!graphId) {
    return Promise.resolve().then(() => task());
  }
  return runSerialized(graphId, task);
};

const verifyPostActivation = (graphId, activationResult) => (
  activationResult !== false &&
  (activationResult == null || activationResult.activated !== false) &&
  _registry.isRuleActive(graphId)
);

/**
 * Re-reads a single rule from MongoDB and reconciles the local `liveRuleRegistry`
 * entry against authoritative persisted state.
 *
 * Always executed inside the per-`graphId` serialized queue.
 *
 * @param {string} rawGraphId
 * @param {string} [triggerEvent='reconcile']
 * @param {number|null} [expectedGeneration=null]
 * @returns {Promise<{ action: string, graphId: string, error?: string }>}
 */
const syncRuleFromDatabase = (rawGraphId, triggerEvent = 'reconcile', expectedGeneration = null) => {
  const graphId = typeof rawGraphId === 'string' ? rawGraphId.trim() : '';
  if (!graphId) {
    return Promise.resolve({ action: 'skipped', graphId: '', error: 'Empty graphId' });
  }

  return runSerialized(graphId, async () => {
    if (expectedGeneration !== null && expectedGeneration !== _generation) {
      return { action: 'skipped', graphId };
    }

    if (!isDatabaseReady()) {
      return { action: 'skipped', graphId, error: 'Database not connected' };
    }

    let doc;
    try {
      doc = await _ruleModel.findOne({ graphId });
    } catch (dbErr) {
      _stats.failed += 1;
      warnRuleThrottled(graphId, `[RuleSync] Failed to query rule "${graphId}" from MongoDB: ${dbErr.message}`);
      return { action: 'failed', graphId, error: dbErr.message };
    }

    if (expectedGeneration !== null && expectedGeneration !== _generation) {
      return { action: 'skipped', graphId };
    }

    // Authoritative check: deleted, deactivated, or errored rules MUST NOT run locally
    if (!doc || doc.active !== true) {
      try {
        const wasActive = _registry.deactivateRule(graphId);
        if (wasActive || triggerEvent === 'deactivated' || triggerEvent === 'deleted' || triggerEvent === 'error') {
          _clearCooldownsFn(graphId);
        }
        if (wasActive) {
          _stats.deactivated += 1;
          return { action: 'deactivated', graphId };
        }
        _stats.unchanged += 1;
        return { action: 'unchanged', graphId };
      } catch (deactErr) {
        _stats.failed += 1;
        warnRuleThrottled(graphId, `[RuleSync] Failed to deactivate rule "${graphId}": ${deactErr.message}`);
        return { action: 'failed', graphId, error: deactErr.message };
      }
    }

    // Rule is active in MongoDB: compare deterministic runtime fingerprint
    const snapshot = _registry.getActiveRuleSnapshot(graphId);
    const targetFingerprint = typeof _registry.computeRuleFingerprint === 'function'
      ? _registry.computeRuleFingerprint(doc)
      : null;

    if (snapshot && targetFingerprint && snapshot.sourceFingerprint === targetFingerprint) {
      _stats.unchanged += 1;
      return { action: 'unchanged', graphId };
    }

    const needsRestart = Boolean(snapshot);

    try {
      if (needsRestart) {
        _registry.deactivateRule(graphId);
        _clearCooldownsFn(graphId);
      }

      const activationResult = _registry.activateRule(doc, _lifecycleCallbacksFactory(doc));
      const isNowActive = verifyPostActivation(graphId, activationResult);

      if (!isNowActive) {
        _stats.failed += 1;
        warnRuleThrottled(
          graphId,
          `[RuleSync] Failed to ${needsRestart ? 'restart' : 'activate'} rule "${graphId}": registry did not report active state.`
        );
        return { action: 'failed', graphId, error: 'Activation did not produce an active registry entry.' };
      }

      if (needsRestart) {
        _stats.restarted += 1;
        return { action: 'restarted', graphId };
      }

      _stats.activated += 1;
      return { action: 'activated', graphId };
    } catch (ruleErr) {
      _stats.failed += 1;
      warnRuleThrottled(
        graphId,
        `[RuleSync] Failed to ${needsRestart ? 'restart' : 'activate'} rule "${graphId}": ${ruleErr.message}. MongoDB state preserved.`
      );
      return { action: 'failed', graphId, error: ruleErr.message };
    }
  });
};

/**
 * Handles an incoming cross-instance rule lifecycle Pub/Sub hint.
 * Never trusts the payload to activate/deactivate without checking MongoDB.
 */
const handleRemoteRuleLifecycleEvent = (evt) => {
  if (!_running) return Promise.resolve({ action: 'skipped', graphId: '' });
  if (!evt || typeof evt !== 'object') return Promise.resolve({ action: 'skipped', graphId: '' });
  const graphId = typeof evt.graphId === 'string' ? evt.graphId.trim() : '';
  const event = typeof evt.event === 'string' ? evt.event.trim().toLowerCase() : 'reconcile';
  if (!graphId) return Promise.resolve({ action: 'skipped', graphId: '' });

  _stats.eventsReceived += 1;
  return syncRuleFromDatabase(graphId, event, _generation);
};

/**
 * Performs a bounded, fault-isolated reconciliation between MongoDB active rules
 * and the local `liveRuleRegistry`. Concurrent calls coalesce into one follow-up pass.
 *
 * @param {object} [options={}]
 * @param {number|null} [options.expectedGeneration]
 * @returns {Promise<{ totalFound: number, activated: number, restarted: number, deactivated: number, unchanged: number, failed: number, durationMs: number, skipped?: boolean }>}
 */
const reconcileActiveRules = (options = {}) => {
  const expectedGeneration = options.expectedGeneration !== undefined ? options.expectedGeneration : null;
  const currentGen = _generation;

  if (_reconcileInFlight && _reconcileInFlightGen === currentGen) {
    _reconcilePending = true;
    return _reconcileInFlight;
  }

  const passGeneration = expectedGeneration !== null ? expectedGeneration : (_running ? currentGen : null);

  const runPass = async () => {
    const startTime = Date.now();
    const summary = {
      totalFound: 0,
      activated: 0,
      restarted: 0,
      deactivated: 0,
      unchanged: 0,
      failed: 0,
      durationMs: 0
    };

    if (passGeneration !== null && passGeneration !== _generation) {
      summary.skipped = true;
      return summary;
    }

    if (!isDatabaseReady()) {
      summary.skipped = true;
      return summary;
    }

    let activeDocs;
    try {
      activeDocs = await _ruleModel.find({ active: true }).sort({ createdAt: 1 });
    } catch (queryErr) {
      summary.failed += 1;
      summary.durationMs = Date.now() - startTime;
      console.error(`[RuleSync] Reconciliation query failed: ${queryErr.message}`);
      return summary;
    }

    if (passGeneration !== null && passGeneration !== _generation) {
      summary.skipped = true;
      return summary;
    }

    summary.totalFound = activeDocs.length;
    const dbActiveIds = new Set();

    // Phase A: Ensure every persisted active rule is live with matching fingerprint
    for (const doc of activeDocs) {
      if (passGeneration !== null && passGeneration !== _generation) {
        summary.skipped = true;
        return summary;
      }

      const rawGraphId = doc && typeof doc.graphId === 'string' ? doc.graphId.trim() : '';
      if (!rawGraphId) {
        summary.failed += 1;
        warnRuleThrottled('__missing_graph_id__', '[RuleSync] Encountered active rule with missing or empty graphId. Skipping.');
        continue;
      }

      dbActiveIds.add(rawGraphId);

      // Fast path for steady-state ticks: skip per-graph DB re-read if already live and identical
      const snapshot = _registry.getActiveRuleSnapshot(rawGraphId);
      const targetFingerprint = typeof _registry.computeRuleFingerprint === 'function'
        ? _registry.computeRuleFingerprint(doc)
        : null;

      if (snapshot && targetFingerprint && snapshot.sourceFingerprint === targetFingerprint) {
        summary.unchanged += 1;
        continue;
      }

      const result = await syncRuleFromDatabase(rawGraphId, 'reconcile', passGeneration);
      if (result.action === 'activated') summary.activated += 1;
      else if (result.action === 'restarted') summary.restarted += 1;
      else if (result.action === 'deactivated') summary.deactivated += 1;
      else if (result.action === 'unchanged') summary.unchanged += 1;
      else if (result.action === 'failed') summary.failed += 1;
    }

    // Phase B: Verify & stop any locally active rule no longer active in MongoDB
    const localSnapshots = _registry.getActiveRuleSnapshots();
    for (const snap of localSnapshots) {
      if (passGeneration !== null && passGeneration !== _generation) {
        summary.skipped = true;
        return summary;
      }
      if (dbActiveIds.has(snap.graphId)) continue;

      const result = await syncRuleFromDatabase(snap.graphId, 'reconcile', passGeneration);
      if (result.action === 'deactivated') summary.deactivated += 1;
      else if (result.action === 'activated') summary.activated += 1;
      else if (result.action === 'restarted') summary.restarted += 1;
      else if (result.action === 'unchanged') summary.unchanged += 1;
      else if (result.action === 'failed') summary.failed += 1;
    }

    summary.durationMs = Date.now() - startTime;
    _stats.reconcileRuns += 1;
    _stats.lastReconcileAt = new Date().toISOString();
    _stats.lastReconcileSummary = summary;
    return summary;
  };

  let passPromise;
  passPromise = runPass()
    .finally(() => {
      if (_reconcileInFlight === passPromise) {
        _reconcileInFlight = null;
        _reconcileInFlightGen = null;
        if (_reconcilePending && _running && _generation === currentGen) {
          _reconcilePending = false;
          const nextGen = _generation;
          reconcileActiveRules({ expectedGeneration: nextGen }).catch((err) => {
            console.error(`[RuleSync] Follow-up reconciliation error: ${err.message}`);
          });
        } else if (_generation === currentGen) {
          _reconcilePending = false;
        }
      }
    });

  _reconcileInFlight = passPromise;
  _reconcileInFlightGen = currentGen;

  return passPromise;
};

/**
 * Starts multi-instance rule lifecycle synchronization.
 * Strict no-op when `REDIS_ENABLED=false` (unless explicitly enabled in tests).
 */
const initRuleSync = (options = {}) => {
  const enabled = options.enabled !== undefined ? Boolean(options.enabled) : isRedisEnabled();
  if (!enabled) {
    return { enabled: false, running: false };
  }

  if (_running) {
    return { enabled: true, running: true, reused: true };
  }

  _ruleModel = options.ruleModel || Rule;
  _usingDefaultRuleModel = !options.ruleModel;
  _registry = options.registry || liveRuleRegistry;
  _lifecycleCallbacksFactory = options.lifecycleCallbacksFactory || createRuleLifecycleCallbacks;
  _clearCooldownsFn = options.clearCooldownsFn || clearAlertCooldowns;

  const rawInterval = Number.isFinite(options.reconcileIntervalMs) && options.reconcileIntervalMs > 0
    ? options.reconcileIntervalMs
    : config.ruleSyncReconcileIntervalMs;
  _reconcileIntervalMs = Math.max(MIN_RECONCILE_INTERVAL_MS, rawInterval);

  const subLifecycle = options.subscribeLifecycleFn || onRuleLifecycleEvent;
  const subResync = options.subscribeResyncFn || onRuleLifecycleResyncNeeded;
  const subReconnect = options.subscribeReconnectFn || onRedisReconnect;

  _generation += 1;
  const gen = _generation;
  _running = true;

  _unsubLifecycle = subLifecycle((evt) => {
    if (!_running || gen !== _generation) return;
    handleRemoteRuleLifecycleEvent(evt).catch((err) => {
      console.error(`[RuleSync] Unexpected lifecycle handler error: ${err.message}`);
    });
  });

  _unsubResync = subResync((reason) => {
    if (!_running || gen !== _generation) return;
    logThrottled(
      '__resync_msg__',
      `[RuleSync] Triggering reconciliation due to control message issue (${reason}).`,
      'warn'
    );
    reconcileActiveRules({ expectedGeneration: gen }).catch((err) => {
      console.error(`[RuleSync] Resync reconciliation error: ${err.message}`);
    });
  });

  _unsubReconnect = subReconnect(() => {
    if (!_running || gen !== _generation) return;
    console.log('[RuleSync] Redis reconnected; running authoritative rule reconciliation.');
    reconcileActiveRules({ expectedGeneration: gen }).catch((err) => {
      console.error(`[RuleSync] Reconnect reconciliation error: ${err.message}`);
    });
  });

  _reconcileTimer = setInterval(() => {
    if (!_running || gen !== _generation) return;
    reconcileActiveRules({ expectedGeneration: gen }).catch((err) => {
      console.error(`[RuleSync] Periodic reconciliation error: ${err.message}`);
    });
  }, _reconcileIntervalMs);
  if (typeof _reconcileTimer.unref === 'function') {
    _reconcileTimer.unref();
  }

  return {
    enabled: true,
    running: true,
    reconcileIntervalMs: _reconcileIntervalMs
  };
};

/**
 * Stops rule lifecycle synchronization cleanly, clearing timers and unsubscribing listeners.
 * Does NOT clear `liveRuleRegistry` or close Redis/MongoDB connections.
 */
const stopRuleSync = () => {
  _running = false;
  _generation += 1;
  _reconcilePending = false;
  _reconcileInFlight = null;
  _reconcileInFlightGen = null;

  if (_reconcileTimer) {
    clearInterval(_reconcileTimer);
    _reconcileTimer = null;
  }

  if (typeof _unsubLifecycle === 'function') {
    _unsubLifecycle();
    _unsubLifecycle = null;
  }
  if (typeof _unsubResync === 'function') {
    _unsubResync();
    _unsubResync = null;
  }
  if (typeof _unsubReconnect === 'function') {
    _unsubReconnect();
    _unsubReconnect = null;
  }
  // Do NOT clear _graphQueues here: in-flight REST lifecycle mutations share it for mutual exclusion,
  // and each queued task removes itself safely via cleanup().
};

const getRuleSyncStats = () => ({
  running: _running,
  reconcileIntervalMs: _reconcileIntervalMs,
  pendingGraphQueues: _graphQueues.size,
  ..._stats
});

const resetRuleSyncTestState = () => {
  stopRuleSync();
  _graphQueues.clear();
  _ruleModel = Rule;
  _usingDefaultRuleModel = true;
  _registry = liveRuleRegistry;
  _lifecycleCallbacksFactory = createRuleLifecycleCallbacks;
  _clearCooldownsFn = clearAlertCooldowns;
  _reconcileInFlight = null;
  _reconcileInFlightGen = null;
  _lastErrorLogTimes.clear();
  _stats = {
    eventsReceived: 0,
    activated: 0,
    restarted: 0,
    deactivated: 0,
    unchanged: 0,
    failed: 0,
    reconcileRuns: 0,
    lastReconcileAt: null,
    lastReconcileSummary: null
  };
};

module.exports = {
  initRuleSync,
  stopRuleSync,
  runWithGraphLock,
  syncRuleFromDatabase,
  handleRemoteRuleLifecycleEvent,
  reconcileActiveRules,
  getRuleSyncStats,
  resetRuleSyncTestState
};
