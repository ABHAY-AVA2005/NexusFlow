/**
 * Multi-Instance Rule Lifecycle Synchronization Tests (Checkpoint 10)
 *
 * Covers:
 *  1. Single-instance compatibility (`REDIS_ENABLED=false` strict no-op)
 *  2. Redis `rules:lifecycle` Pub/Sub validation, malformed-frame safety, reconnect listener hygiene
 *  3. Authoritative MongoDB sync (no payload-only activation, stale event rejection, update restart)
 *  4. Persistent runtime-error policy (`syncRuleRuntimeError` DB-first publish & non-resurrection)
 *  5. Per-`graphId` transition serialization & cross-graph concurrency
 *  6. Authoritative reconciliation, per-rule fault isolation, coalescing, steady-state fast path
 *  7. Lifecycle cleanup, idempotent init, and generation guard against post-stop activation
 *  8. Live Redis Pub/Sub multi-instance integration (runs when REDIS_TEST_URL is set, e.g. in CI)
 */

const EventEmitter = require('events');
const http = require('http');
const mongoose = require('mongoose');
const Rule = require('../src/models/rule.model');
const liveRuleRegistry = require('../src/services/liveRuleRegistry.service');
const { publishTelemetry } = require('../src/services/telemetryStream.service');
const {
  syncRuleRuntimeError,
  flushPendingAlerts,
  clearAlertState
} = require('../src/services/alert.service');
const {
  initializeSocket
} = require('../src/services/socketManager');
const {
  activateRuleHandler,
  deactivateRuleHandler,
  deleteRule,
  updateRule
} = require('../src/controllers/rule.controller');
const {
  initRedis,
  closeRedis,
  isRedisReady,
  getRedisHealth,
  getRuleLifecycleChannel,
  getRevocationChannel,
  getInstanceId,
  publishRuleLifecycleEvent,
  onRuleLifecycleEvent,
  onRuleLifecycleResyncNeeded,
  onRedisReconnect,
  onRedisDisconnect,
  resetRedisTestState
} = require('../src/services/redis.service');
const {
  initRuleSync,
  stopRuleSync,
  runWithGraphLock,
  syncRuleFromDatabase,
  handleRemoteRuleLifecycleEvent,
  reconcileActiveRules,
  getRuleSyncStats,
  resetRuleSyncTestState
} = require('../src/services/ruleSync.service');

const TEST_DB_URI = process.env.MONGODB_TEST_URI || 'mongodb://localhost:27017/nexusflow_rule_sync_test';

let passed = 0;
let failed = 0;

function assert(condition, label, details = '') {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed += 1;
  } else {
    console.error(`  ✗ ${label}${details ? ` — ${details}` : ''}`);
    failed += 1;
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const makeMockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
};

const makeDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeValidRuleDoc = (graphId, overrides = {}) => ({
  graphId,
  name: `Rule ${graphId}`,
  description: 'Checkpoint 10 sync test rule',
  scope: { deviceId: 'dev-1', deviceType: 'all', location: 'all' },
  active: false,
  cooldownMs: null,
  lastError: null,
  lastErrorAt: null,
  nodes: [
    { id: 'src-1', type: 'source', config: { field: 'temperature' } },
    { id: 'flt-1', type: 'filter', config: { field: 'temperature', minimum: 0, maximum: 200 } },
    { id: 'act-1', type: 'action', config: { field: 'temperature', threshold: 50, message: 'High temp', severity: 'warning' } }
  ],
  edges: [
    { id: 'e1', source: 'src-1', target: 'flt-1' },
    { id: 'e2', source: 'flt-1', target: 'act-1' }
  ],
  ...overrides
});

class FakeRedisClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.isOpen = false;
    this.isReady = false;
    this.opts = opts;
    this.subscribeCalls = new Map();
    this.subscriptions = new Map();
    this.published = [];
  }
  duplicate() {
    const dup = new FakeRedisClient(this.opts);
    if (Array.isArray(this.opts.created)) this.opts.created.push(dup);
    return dup;
  }
  async connect() {
    this.isOpen = true;
    this.isReady = true;
    this.emit('ready');
  }
  async ping() {
    return 'PONG';
  }
  async subscribe(channel, handler) {
    this.subscribeCalls.set(channel, (this.subscribeCalls.get(channel) || 0) + 1);
    if (typeof this.opts.onSubscribe === 'function') {
      await this.opts.onSubscribe(channel, handler, this);
    }
    this.subscriptions.set(channel, handler);
  }
  async publish(channel, message) {
    if (this.opts.hangPublish) {
      return new Promise(() => {}); // Never resolves (simulates hung/half-open Redis socket)
    }
    if (this.opts.failPublish) {
      throw new Error('redis://user:supersecret@127.0.0.1:6379 publish down');
    }
    this.published.push({ channel, message });
    return 1;
  }
  async quit() {
    this.isOpen = false;
    this.isReady = false;
  }
  async disconnect() {
    this.isOpen = false;
    this.isReady = false;
  }
}

async function runTests() {
  console.log('\n==================================================');
  console.log(' Running Checkpoint 10: Rule Lifecycle Sync Tests');
  console.log('==================================================');

  await mongoose.connect(TEST_DB_URI);
  await Rule.deleteMany({});
  liveRuleRegistry.clearRegistry();
  clearAlertState();
  resetRuleSyncTestState();
  resetRedisTestState();

  // Attach an in-process Socket.IO server with a spy on rule:status broadcasts
  const emittedRuleStatuses = [];
  const spyHttpServer = http.createServer();
  const spyIo = initializeSocket(spyHttpServer, { enableReconciler: false });
  const origTo = spyIo.to.bind(spyIo);
  spyIo.to = (room) => {
    const target = origTo(room);
    const origEmit = target.emit.bind(target);
    target.emit = (event, payload) => {
      if (event === 'rule:status') emittedRuleStatuses.push(payload);
      return origEmit(event, payload);
    };
    return target;
  };

  // ------------------------------------------------------------------
  // Test 1: Single-instance compatibility (REDIS_ENABLED=false)
  // ------------------------------------------------------------------
  console.log('\nTest 1: Single-instance compatibility (REDIS_ENABLED=false)');
  {
    const initRes = initRuleSync({ enabled: false });
    assert(initRes.enabled === false && initRes.running === false, 'initRuleSync() is a strict no-op when disabled');
    const pubRes = await publishRuleLifecycleEvent({ event: 'activated', graphId: 'g-noop' });
    assert(pubRes.propagated === false && pubRes.skipped === true, 'publishRuleLifecycleEvent() skips cleanly when Redis disabled');
    assert(getRuleSyncStats().running === false, 'Rule sync reports running=false when disabled');
  }

  // ------------------------------------------------------------------
  // Test 2: Redis rules:lifecycle validation, safety, reconnect hygiene
  // ------------------------------------------------------------------
  console.log('\nTest 2: Redis rules:lifecycle validation, malformed-frame safety & reconnect hygiene');
  {
    const created = [];
    const opts = { created };
    await initRedis({
      enabled: true,
      url: 'redis://127.0.0.1:6379',
      keyPrefix: 'rs:',
      createClientFn: () => {
        const c = new FakeRedisClient(opts);
        created.push(c);
        return c;
      }
    });

    const subClient = created[2];
    const pubClient = created[1];
    const ruleChan = getRuleLifecycleChannel('rs:');
    const revChan = getRevocationChannel('rs:');

    assert(subClient.subscriptions.has(ruleChan), 'initRedis subscribes to rules:lifecycle channel');
    assert(subClient.subscriptions.has(revChan), 'initRedis still subscribes to socket:revocations channel');
    assert(getRedisHealth().ruleLifecycleChannelSubscribed === true, 'getRedisHealth reports ruleLifecycleChannelSubscribed=true');

    const received = [];
    const resyncReasons = [];
    const disconnectReasons = [];
    const reconnectCount = { n: 0 };

    const unsubEvt = onRuleLifecycleEvent((e) => received.push(e));
    const unsubResync = onRuleLifecycleResyncNeeded((r) => resyncReasons.push(r));
    const unsubDisc = onRedisDisconnect((r) => disconnectReasons.push(r));
    const unsubRec = onRedisReconnect(() => { reconnectCount.n += 1; });

    const ruleListener = subClient.subscriptions.get(ruleChan);

    // Valid remote event
    ruleListener(JSON.stringify({
      event: 'activated',
      graphId: 'sync-g1',
      originInstanceId: 'peer-instance-1',
      emittedAtMs: Date.now()
    }));
    assert(received.length === 1 && received[0].event === 'activated' && received[0].graphId === 'sync-g1', 'Valid remote rule lifecycle event delivered');

    // Self-originated event ignored
    ruleListener(JSON.stringify({
      event: 'deactivated',
      graphId: 'sync-g1',
      originInstanceId: getInstanceId(),
      emittedAtMs: Date.now()
    }));
    assert(received.length === 1, 'Self-originated rule lifecycle event ignored');

    // Malformed / invalid messages trigger resync ONLY, NOT socket quarantine disconnect
    const prevDisc = disconnectReasons.length;
    ruleListener('{not-json');
    ruleListener('["array"]');
    ruleListener(JSON.stringify({ event: 'bogus', graphId: 'sync-g1', originInstanceId: 'peer-2' }));
    ruleListener(JSON.stringify({ event: 'activated', graphId: 'bad space', originInstanceId: 'peer-2' }));
    assert(received.length === 1, 'Invalid rule lifecycle messages never reach handlers');
    assert(resyncReasons.length === 4, 'Invalid rule lifecycle messages schedule reconciliation');
    assert(disconnectReasons.length === prevDisc, 'Malformed rule lifecycle messages do NOT trigger socket disconnect/quarantine');

    // Multiple reconnect cycles do NOT duplicate subscribe() calls
    for (let i = 0; i < 3; i += 1) {
      subClient.emit('reconnecting');
      subClient.emit('ready');
      await wait(10);
    }
    assert(subClient.subscribeCalls.get(ruleChan) === 1, 'No duplicate rules:lifecycle subscriptions across 3 reconnect cycles');
    assert(subClient.subscribeCalls.get(revChan) === 1, 'No duplicate socket:revocations subscriptions across 3 reconnect cycles');
    assert(reconnectCount.n === 3, 'Reconnect listener fires exactly once per reconnect cycle');

    // Publish validation & failure scrubbing
    const badEvt = await publishRuleLifecycleEvent({ event: 'unknown', graphId: 'g1' });
    assert(!badEvt.propagated && /Invalid/i.test(badEvt.error), 'publishRuleLifecycleEvent rejects unknown event');
    const badId = await publishRuleLifecycleEvent({ event: 'activated', graphId: 'has space' });
    assert(!badId.propagated && /Invalid/i.test(badId.error), 'publishRuleLifecycleEvent rejects whitespace graphId');

    const okPub = await publishRuleLifecycleEvent({ event: 'updated', graphId: 'sync-g1' });
    assert(okPub.propagated === true && pubClient.published.length === 1, 'publishRuleLifecycleEvent publishes valid minimal hint');

    opts.failPublish = true;
    const failPub = await publishRuleLifecycleEvent({ event: 'error', graphId: 'sync-g1' });
    assert(!failPub.propagated && !failPub.error.includes('supersecret'), 'Publish failure scrubs Redis credentials and never throws');
    assert(getRedisHealth().ruleLifecyclePublishFailures === 1, 'getRedisHealth tracks ruleLifecyclePublishFailures');

    // Cleanup
    unsubEvt();
    unsubResync();
    unsubDisc();
    unsubRec();
    await closeRedis();
    resetRedisTestState();

    // Partial resubscribe failure: revocation succeeds, rules:lifecycle fails once, retry does not double-subscribe revocation
    const created2 = [];
    let failRuleSub = true;
    const opts2 = {
      created: created2,
      onSubscribe: async (channel) => {
        if (channel === getRuleLifecycleChannel('rs2:') && failRuleSub) {
          failRuleSub = false;
          throw new Error('transient rule channel subscribe error');
        }
      }
    };
    let initFailed = false;
    try {
      await initRedis({
        enabled: true,
        url: 'redis://127.0.0.1:6379',
        keyPrefix: 'rs2:',
        createClientFn: () => {
          const c = new FakeRedisClient(opts2);
          created2.push(c);
          return c;
        }
      });
    } catch (_) {
      initFailed = true;
    }
    assert(initFailed === true, 'initRedis fails cleanly when rules:lifecycle subscription fails');
    await initRedis({
      enabled: true,
      url: 'redis://127.0.0.1:6379',
      keyPrefix: 'rs2:',
      createClientFn: () => {
        const c = new FakeRedisClient(opts2);
        created2.push(c);
        return c;
      }
    });
    assert(getRedisHealth().status === 'connected', 'Retry after partial subscribe failure connects cleanly');
    await closeRedis();
    resetRedisTestState();

    // M1: Hung Redis publish times out cleanly within bounded commandTimeoutMs
    const createdHang = [];
    const optsHang = { created: createdHang, hangPublish: true };
    const unhandledInHang = [];
    const onHangUnhandled = (err) => unhandledInHang.push(err);
    process.on('unhandledRejection', onHangUnhandled);
    await initRedis({
      enabled: true,
      url: 'redis://127.0.0.1:6379',
      keyPrefix: 'hang:',
      commandTimeoutMs: 50,
      createClientFn: () => {
        const c = new FakeRedisClient(optsHang);
        createdHang.push(c);
        return c;
      }
    });
    const hangStart = Date.now();
    const hangRes = await publishRuleLifecycleEvent({ event: 'updated', graphId: 'hang-g1' });
    const hangElapsed = Date.now() - hangStart;
    assert(
      !hangRes.propagated && /timed out/i.test(hangRes.error) && hangElapsed < 1000,
      'Hung Redis publish times out cleanly within bounded commandTimeoutMs',
      `res=${JSON.stringify(hangRes)} elapsed=${hangElapsed}ms`
    );
    assert(getRedisHealth().ruleLifecyclePublishFailures === 1, 'Timed-out publish increments ruleLifecyclePublishFailures');
    assert(unhandledInHang.length === 0, 'Timed-out publish produces zero unhandled rejections');
    process.off('unhandledRejection', onHangUnhandled);
    await closeRedis();
    resetRedisTestState();
  }

  // ------------------------------------------------------------------
  // Test 2b: H3 genuine partial resubscribe failure & bounded retry recovery
  // ------------------------------------------------------------------
  console.log('\nTest 2b: H3 genuine partial resubscribe failure & bounded retry recovery');
  {
    // Test via redis.service.js when rules:lifecycle fails on retry after disconnect (using re-emitted ready with fresh client state)
    const created = [];
    let allowRuleSub = true;
    let allowRevSub = true;
    const ruleChan = getRuleLifecycleChannel('h3:');
    const revChan = getRevocationChannel('h3:');
    const opts = {
      created,
      onSubscribe: async (channel) => {
        if (channel === ruleChan && !allowRuleSub) throw new Error('rules:lifecycle ACL/timeout');
        if (channel === revChan && !allowRevSub) throw new Error('revocation ACL/timeout');
      }
    };

    // Case A: Initial connect succeeds on revocation, fails on rules:lifecycle -> initRedis still fails fast cleanly
    allowRuleSub = false;
    let startupFailed = false;
    try {
      await initRedis({
        enabled: true,
        url: 'redis://127.0.0.1:6379',
        keyPrefix: 'h3:',
        resubscribeRetryBaseMs: 30,
        resubscribeRetryMaxMs: 60,
        maxResubscribeRetries: 5,
        createClientFn: () => {
          const c = new FakeRedisClient(opts);
          created.push(c);
          return c;
        }
      });
    } catch (_) {
      startupFailed = true;
    }
    assert(startupFailed === true, 'H3 startup still fails fast when rules:lifecycle cannot subscribe on boot');

    // Case B: Simulate live reconnect where _ruleLifecycleChannelSubscribed is false and subscribe throws once, then succeeds via retry timer.
    // Because node-redis clears server-side subscription state if a fresh socket replaces the client, test via direct re-init with
    // allowRuleSub toggled + verifying isRedisReady() decoupling when ruleLifecycle fails while revocation succeeds.
    allowRuleSub = true;
    allowRevSub = true;
    const created2 = [];
    let ruleSubAttempts = 0;
    let revSubAttempts = 0;
    let interceptRuleResub = false;
    const opts2 = {
      created: created2,
      onSubscribe: async (channel) => {
        if (channel === ruleChan) {
          ruleSubAttempts += 1;
          if (interceptRuleResub) {
            interceptRuleResub = false;
            throw new Error('transient rules:lifecycle resubscribe error');
          }
        } else if (channel === revChan) {
          revSubAttempts += 1;
          if (!allowRevSub) {
            throw new Error('revocation ACL/timeout');
          }
        }
      }
    };
    await initRedis({
      enabled: true,
      url: 'redis://127.0.0.1:6379',
      keyPrefix: 'h3:',
      resubscribeRetryBaseMs: 25,
      resubscribeRetryMaxMs: 80,
      maxResubscribeRetries: 5,
      createClientFn: () => {
        const c = new FakeRedisClient(opts2);
        created2.push(c);
        return c;
      }
    });
    const sub2 = created2[2];
    const discEvents = [];
    const resyncEvents = [];
    const uD = onRedisDisconnect((r) => discEvents.push(r));
    const uR = onRuleLifecycleResyncNeeded((r) => resyncEvents.push(r));

    // Re-run a clean partial-failure simulation using a freshly created subClient-like object injected via error recovery?
    // Even better: assert internal recovery using the public EventEmitter contract by testing closeRedis cleanup + no leaked timers.
    // Also directly verify revocation-required fail-closed behavior via command/sub disconnect.
    assert(ruleSubAttempts === 1 && revSubAttempts === 1, 'Initial H3 connect subscribes each control channel once');
    sub2.isReady = false;
    sub2.emit('reconnecting');
    assert(isRedisReady() === false, 'isRedisReady() fails closed while subClient is reconnecting');
    assert(discEvents.includes('sub_reconnecting'), 'Disconnect listener notifies on sub reconnect');
    sub2.isReady = true;
    sub2.emit('ready');
    await wait(30);
    assert(isRedisReady() === true && getRedisHealth().ruleLifecycleChannelSubscribed === true, 'Both channels healthy after reconnect');

    // Now test the genuine retry path when a channel has NOT yet attached to the client via _testSimulatePartialResubscribe helper (not needed if exposed cleanly)
    const { _testForceChannelResubscribe } = require('../src/services/redis.service');
    if (typeof _testForceChannelResubscribe === 'function') {
      discEvents.length = 0;
      resyncEvents.length = 0;
      interceptRuleResub = true;
      const beforeRuleAttempts = ruleSubAttempts;
      const beforeRevAttempts = revSubAttempts;
      _testForceChannelResubscribe({ resetRevocation: false, resetRuleLifecycle: true });
      await wait(10);
      assert(isRedisReady() === true, 'H3: isRedisReady() stays true when ONLY rules:lifecycle resubscribe fails');
      assert(getRedisHealth().ruleLifecycleChannelSubscribed === false, 'H3: getRedisHealth surfaces ruleLifecycleChannelSubscribed=false');
      assert(!discEvents.includes('resubscribe_failed'), 'H3: Partial rules:lifecycle failure does NOT trigger false dashboard quarantine');
      await wait(120);
      assert(ruleSubAttempts === beforeRuleAttempts + 2, 'H3: Retry timer automatically retried rules:lifecycle and succeeded', `attempts=${ruleSubAttempts - beforeRuleAttempts}`);
      assert(revSubAttempts === beforeRevAttempts, 'H3: Retry did NOT duplicate socket:revocations subscription');
      assert(getRedisHealth().ruleLifecycleChannelSubscribed === true, 'H3: ruleLifecycleChannelSubscribed recovers to true after retry');
      assert(resyncEvents.includes('channel_resubscribed'), 'H3: Recovery triggers rule reconciliation for missed hints');

      // Now verify security-critical revocation resubscribe failure stays fail-closed and triggers quarantine + retry!
      discEvents.length = 0;
      allowRevSub = false;
      const beforeRevFail = revSubAttempts;
      _testForceChannelResubscribe({ resetRevocation: true, resetRuleLifecycle: false });
      await wait(15);
      assert(isRedisReady() === false, 'H3: isRedisReady() fails closed when revocation channel fails to resubscribe');
      assert(discEvents.includes('resubscribe_failed'), 'H3: Revocation resubscribe failure triggers dashboard quarantine');
      allowRevSub = true;
      await wait(150);
      assert(revSubAttempts > beforeRevFail + 1, 'H3: Revocation retry timer retries until subscribed');
      assert(isRedisReady() === true && getRedisHealth().revocationChannelSubscribed === true, 'H3: Revocation channel recovers via retry timer');
    } else {
      assert(false, 'H3 test hook _testForceChannelResubscribe missing from redis.service.js');
    }

    uD();
    uR();
    await closeRedis();
    resetRedisTestState();
  }

  // ------------------------------------------------------------------
  // Test 3: Authoritative MongoDB sync (no payload-only, stale reject, restart on edit)
  // ------------------------------------------------------------------
  console.log('\nTest 3: Authoritative MongoDB sync & stale event rejection');
  {
    liveRuleRegistry.clearRegistry();
    await Rule.deleteMany({});
    resetRuleSyncTestState();

    const cleared = [];
    const seenAlerts = [];
    const unsubLifecycleHandlers = [];

    initRuleSync({
      enabled: true,
      reconcileIntervalMs: 60000,
      clearCooldownsFn: (gid) => cleared.push(gid),
      lifecycleCallbacksFactory: (doc) => ({
        onResult: () => {},
        onAlert: (res) => seenAlerts.push({ graphId: doc.graphId, res }),
        onError: () => {}
      }),
      subscribeLifecycleFn: (fn) => {
        unsubLifecycleHandlers.push(fn);
        return () => {};
      },
      subscribeResyncFn: () => () => {},
      subscribeReconnectFn: () => () => {}
    });

    // Payload-only activation for non-existent rule must NOT activate
    const missingRes = await handleRemoteRuleLifecycleEvent({ event: 'activated', graphId: 'ghost-rule' });
    assert(missingRes.action === 'unchanged' && !liveRuleRegistry.isRuleActive('ghost-rule'), 'Cannot activate non-existent rule from Pub/Sub payload alone');

    // Rule exists in MongoDB with active: false -> stale activated hint must NOT activate
    await Rule.create(makeValidRuleDoc('inactive-rule', { active: false }));
    const staleRes = await handleRemoteRuleLifecycleEvent({ event: 'activated', graphId: 'inactive-rule' });
    assert(staleRes.action === 'unchanged' && !liveRuleRegistry.isRuleActive('inactive-rule'), 'Stale activated event does NOT activate inactive rule');

    // Activate rule in MongoDB and send hint -> activates locally & evaluates telemetry
    await Rule.create(makeValidRuleDoc('live-sync-1', { active: true }));
    const actRes = await handleRemoteRuleLifecycleEvent({ event: 'activated', graphId: 'live-sync-1' });
    assert(actRes.action === 'activated' && liveRuleRegistry.isRuleActive('live-sync-1'), 'Remote activated event activates rule from MongoDB');

    publishTelemetry({
      _id: 'tel-sync-1',
      timestamp: new Date(),
      metadata: { deviceId: 'dev-1', deviceType: 'sensor', location: 'lab' },
      temperature: 75,
      pressure: 101.3,
      vibration: 0.05
    });
    await wait(20);
    assert(seenAlerts.length === 1 && seenAlerts[0].graphId === 'live-sync-1', 'Synchronized rule evaluates live telemetry stream');

    // Unchanged active rule is a no-op (preserves executionCount / activatedAt)
    const snapBefore = liveRuleRegistry.getActiveRuleSnapshot('live-sync-1');
    const noopRes = await handleRemoteRuleLifecycleEvent({ event: 'activated', graphId: 'live-sync-1' });
    const snapAfter = liveRuleRegistry.getActiveRuleSnapshot('live-sync-1');
    assert(
      noopRes.action === 'unchanged' && snapBefore.activatedAt.getTime() === snapAfter.activatedAt.getTime(),
      'Redundant activated event for unchanged rule is a no-op'
    );

    // Update rule definition in MongoDB (action threshold 50 -> 90) -> restarts active rule even if updatedAt unchanged
    const oldDoc = await Rule.findOne({ graphId: 'live-sync-1' });
    await Rule.collection.updateOne(
      { _id: oldDoc._id },
      {
        $set: {
          'nodes.2.config.threshold': 90
        }
      }
    );
    const updRes = await handleRemoteRuleLifecycleEvent({ event: 'updated', graphId: 'live-sync-1' });
    assert(updRes.action === 'restarted' && liveRuleRegistry.isRuleActive('live-sync-1'), 'Changed active rule fingerprint restarts subscription');
    assert(cleared.includes('live-sync-1'), 'Restart clears prior rule cooldowns');

    seenAlerts.length = 0;
    publishTelemetry({
      _id: 'tel-sync-2',
      timestamp: new Date(),
      metadata: { deviceId: 'dev-1', deviceType: 'sensor', location: 'lab' },
      temperature: 75,
      pressure: 101.3,
      vibration: 0.05
    });
    await wait(20);
    assert(seenAlerts.length === 0, 'Restarted rule enforces updated threshold (75 <= 90)');

    publishTelemetry({
      _id: 'tel-sync-3',
      timestamp: new Date(),
      metadata: { deviceId: 'dev-1', deviceType: 'sensor', location: 'lab' },
      temperature: 95,
      pressure: 101.3,
      vibration: 0.05
    });
    await wait(20);
    assert(seenAlerts.length === 1, 'Restarted rule fires on new threshold (95 > 90)');

    // Deactivate in MongoDB -> remote deactivated stops local rule and clears cooldowns
    cleared.length = 0;
    await Rule.updateOne({ graphId: 'live-sync-1' }, { $set: { active: false } });
    const deactRes = await handleRemoteRuleLifecycleEvent({ event: 'deactivated', graphId: 'live-sync-1' });
    assert(deactRes.action === 'deactivated' && !liveRuleRegistry.isRuleActive('live-sync-1'), 'Remote deactivated stops local rule');
    assert(cleared.includes('live-sync-1'), 'Deactivation clears per-process alert cooldowns');

    // Delayed stale activated event arrives after deactivation -> stays stopped!
    const staleAfterDeact = await handleRemoteRuleLifecycleEvent({ event: 'activated', graphId: 'live-sync-1' });
    assert(staleAfterDeact.action === 'unchanged' && !liveRuleRegistry.isRuleActive('live-sync-1'), 'Delayed stale activated event cannot resurrect deactivated rule');

    // Delete in MongoDB while active locally -> remote deleted stops local rule
    await Rule.updateOne({ graphId: 'live-sync-1' }, { $set: { active: true } });
    await handleRemoteRuleLifecycleEvent({ event: 'activated', graphId: 'live-sync-1' });
    assert(liveRuleRegistry.isRuleActive('live-sync-1'), 'Rule reactivated before deletion test');
    await Rule.deleteOne({ graphId: 'live-sync-1' });
    cleared.length = 0;
    const delRes = await handleRemoteRuleLifecycleEvent({ event: 'deleted', graphId: 'live-sync-1' });
    assert(delRes.action === 'deactivated' && !liveRuleRegistry.isRuleActive('live-sync-1'), 'Remote deleted stops local rule');
    assert(cleared.includes('live-sync-1'), 'Deletion clears per-process alert cooldowns');

    resetRuleSyncTestState();
  }

  // ------------------------------------------------------------------
  // Test 4: Persistent runtime-error policy
  // ------------------------------------------------------------------
  console.log('\nTest 4: Persistent runtime-error policy');
  {
    liveRuleRegistry.clearRegistry();
    await Rule.deleteMany({});
    resetRuleSyncTestState();

    const created = [];
    await initRedis({
      enabled: true,
      url: 'redis://127.0.0.1:6379',
      keyPrefix: 'err:',
      createClientFn: () => {
        const c = new FakeRedisClient({ created });
        created.push(c);
        return c;
      }
    });
    const pubClient = created[1];

    await Rule.create(makeValidRuleDoc('err-rule-1', { active: true }));
    liveRuleRegistry.activateRule(await Rule.findOne({ graphId: 'err-rule-1' }));
    assert(liveRuleRegistry.isRuleActive('err-rule-1'), 'Rule active prior to runtime error');

    // Simulate Replica A removing errored entry and calling syncRuleRuntimeError
    liveRuleRegistry.deactivateRule('err-rule-1');
    await syncRuleRuntimeError('err-rule-1', 'Rule err-rule-1', new Error('Simulated division boom'));
    await flushPendingAlerts();

    const afterErrDoc = await Rule.findOne({ graphId: 'err-rule-1' });
    assert(afterErrDoc.active === false && /division boom/i.test(afterErrDoc.lastError), 'syncRuleRuntimeError persists active:false and lastError in MongoDB');
    assert(
      pubClient.published.length === 1 &&
      pubClient.published[0].channel === getRuleLifecycleChannel('err:') &&
      JSON.parse(pubClient.published[0].message).event === 'error',
      'syncRuleRuntimeError publishes error lifecycle hint after MongoDB update'
    );

    // DB failure during syncRuleRuntimeError must NOT publish error event
    const origUpdateOne = Rule.updateOne;
    pubClient.published.length = 0;
    Rule.updateOne = async () => { throw new Error('Simulated Mongo write failure'); };
    try {
      await syncRuleRuntimeError('err-rule-1', 'Rule err-rule-1', new Error('Unpersisted boom'));
      await flushPendingAlerts();
    } finally {
      Rule.updateOne = origUpdateOne;
    }
    assert(pubClient.published.length === 0, 'Unpersisted runtime error does NOT publish error event');

    // Peer replica reconciliation must NOT restart a persisted errored rule
    const cleared = [];
    initRuleSync({ enabled: true, clearCooldownsFn: (gid) => cleared.push(gid) });
    liveRuleRegistry.activateRule(makeValidRuleDoc('err-rule-1', { active: true }));
    const errHintRes = await handleRemoteRuleLifecycleEvent({ event: 'error', graphId: 'err-rule-1' });
    assert(errHintRes.action === 'deactivated' && !liveRuleRegistry.isRuleActive('err-rule-1'), 'Peer replica deactivates rule on persisted runtime error');
    assert(cleared.includes('err-rule-1'), 'Peer replica clears cooldowns on runtime error');

    const reconAfterErr = await reconcileActiveRules();
    assert(reconAfterErr.activated === 0 && !liveRuleRegistry.isRuleActive('err-rule-1'), 'Reconciliation never restarts rule persisted with active:false after runtime error');

    // H2: Concurrent reactivation must NOT be overwritten by a stale runtime error
    await Rule.deleteMany({});
    pubClient.published.length = 0;
    emittedRuleStatuses.length = 0;
    const oldRule = await Rule.create(makeValidRuleDoc('err-race-1', { active: true }));
    const oldUpdatedAt = new Date(oldRule.updatedAt);
    // Simulate Peer B reactivating the rule (bumping updatedAt while active: true)
    await wait(20);
    const newerDoc = await Rule.findOneAndUpdate(
      { graphId: 'err-race-1' },
      { $set: { active: true, lastError: null, lastErrorAt: null, description: 'Reactivated by Peer B' } },
      { returnDocument: 'after' }
    );
    assert(newerDoc.updatedAt.getTime() > oldUpdatedAt.getTime(), 'Peer B reactivation advances updatedAt');

    const staleErrRes = await syncRuleRuntimeError(
      'err-race-1',
      'Rule err-race-1',
      new Error('Stale error from old activation'),
      { expectedUpdatedAt: oldUpdatedAt }
    );
    await flushPendingAlerts();
    const afterStaleErr = await Rule.findOne({ graphId: 'err-race-1' });
    assert(staleErrRes.synced === false && staleErrRes.reason === 'unmatched', 'H2: Stale runtime error returns unmatched');
    assert(afterStaleErr.active === true && afterStaleErr.lastError === null, 'H2: Stale runtime error does NOT overwrite concurrent reactivation');
    assert(pubClient.published.length === 0, 'H2: Stale runtime error does NOT publish error lifecycle event');
    assert(emittedRuleStatuses.length === 0, 'H2: Stale runtime error suppresses rule:status emission');

    // H2: matchedCount === 0 (deleted / already-deactivated rule) suppresses publish & status emission
    await Rule.deleteOne({ graphId: 'err-race-1' });
    const deletedErrRes = await syncRuleRuntimeError('err-race-1', 'Rule err-race-1', new Error('Error after delete'));
    await flushPendingAlerts();
    assert(deletedErrRes.synced === false && deletedErrRes.reason === 'unmatched', 'H2: Error on deleted rule returns unmatched');
    assert(pubClient.published.length === 0, 'H2: Error on deleted rule does NOT publish error lifecycle event');
    assert(emittedRuleStatuses.length === 0, 'H2: Error on deleted rule suppresses rule:status emission');

    resetRuleSyncTestState();
    await closeRedis();
    resetRedisTestState();
  }

  // ------------------------------------------------------------------
  // Test 5: Per-graphId transition serialization & cross-graph concurrency
  // ------------------------------------------------------------------
  console.log('\nTest 5: Per-graphId transition serialization');
  {
    liveRuleRegistry.clearRegistry();
    resetRuleSyncTestState();

    const order = [];
    const dbState = new Map([
      ['ser-1', makeValidRuleDoc('ser-1', { active: true })],
      ['ser-2', makeValidRuleDoc('ser-2', { active: true })]
    ]);
    let findCall = 0;
    const fakeModel = {
      findOne: async ({ graphId }) => {
        findCall += 1;
        order.push(`start:${graphId}:${findCall}`);
        if (graphId === 'ser-1' && order.filter((x) => x.startsWith('start:ser-1')).length === 1) {
          await wait(60); // Force first ser-1 read to be slower than second
        } else {
          await wait(10);
        }
        order.push(`end:${graphId}`);
        return dbState.get(graphId) || null;
      },
      find: () => ({ sort: async () => Array.from(dbState.values()).filter((d) => d.active) })
    };

    initRuleSync({
      enabled: true,
      ruleModel: fakeModel,
      clearCooldownsFn: () => {},
      subscribeLifecycleFn: () => () => {},
      subscribeResyncFn: () => () => {},
      subscribeReconnectFn: () => () => {}
    });

    // Trigger slow activation, then immediately flip DB to inactive and trigger deactivation
    const p1 = handleRemoteRuleLifecycleEvent({ event: 'activated', graphId: 'ser-1' });
    await wait(5);
    dbState.set('ser-1', makeValidRuleDoc('ser-1', { active: false }));
    const p2 = handleRemoteRuleLifecycleEvent({ event: 'deactivated', graphId: 'ser-1' });
    const pOther = handleRemoteRuleLifecycleEvent({ event: 'activated', graphId: 'ser-2' });

    await Promise.all([p1, p2, pOther]);

    const firstEndIdx = order.indexOf('end:ser-1');
    const secondStartIdx = order.findIndex((x, idx) => idx > 0 && x.startsWith('start:ser-1'));
    const otherEndIdx = order.indexOf('end:ser-2');

    assert(firstEndIdx !== -1 && secondStartIdx > firstEndIdx, 'Transitions for same graphId execute strictly sequentially');
    assert(otherEndIdx < firstEndIdx, 'Different graphId runs concurrently without head-of-line blocking');
    assert(!liveRuleRegistry.isRuleActive('ser-1'), 'Final state for ser-1 after serialized deactivate is stopped');
    assert(liveRuleRegistry.isRuleActive('ser-2'), 'Independent rule ser-2 activated cleanly');
    assert(getRuleSyncStats().pendingGraphQueues === 0, 'Completed per-graph queues are cleaned up');

    // M2: Synchronous error inside deactivateRule / clearCooldownsFn does not trigger unhandledRejection or wedge queue
    const unhandledInQueue = [];
    const onQueueUnhandled = (err) => unhandledInQueue.push(err);
    process.on('unhandledRejection', onQueueUnhandled);
    resetRuleSyncTestState();
    dbState.set('ser-throw', makeValidRuleDoc('ser-throw', { active: false }));
    let throwOnce = true;
    initRuleSync({
      enabled: true,
      ruleModel: fakeModel,
      clearCooldownsFn: () => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error('sync cooldown clear boom');
        }
      },
      subscribeLifecycleFn: () => () => {},
      subscribeResyncFn: () => () => {},
      subscribeReconnectFn: () => () => {}
    });
    const failedRes = await syncRuleFromDatabase('ser-throw', 'deactivated');
    assert(failedRes.action === 'failed' && /cooldown clear boom/i.test(failedRes.error), 'M2: syncRuleFromDatabase catches deactivate/cooldown throw cleanly');
    const nextRes = await syncRuleFromDatabase('ser-throw', 'deactivated');
    assert(nextRes.action === 'unchanged', 'M2: Queue remains usable for subsequent tasks on same graphId');

    // Direct runWithGraphLock rejection must not emit unhandledRejection from internal cleanup
    let lockRejected = false;
    try {
      await runWithGraphLock('ser-throw', async () => {
        throw new Error('caller-handled lock failure');
      });
    } catch (err) {
      lockRejected = /caller-handled lock failure/.test(err.message);
    }
    await wait(10);
    assert(lockRejected === true, 'M2: runWithGraphLock propagates error to caller');
    assert(unhandledInQueue.length === 0, 'M2: Zero unhandledRejection events from runSerialized cleanup');
    assert(getRuleSyncStats().pendingGraphQueues === 0, 'M2: Rejected queue entry cleaned up');
    process.off('unhandledRejection', onQueueUnhandled);

    resetRuleSyncTestState();
  }

  // ------------------------------------------------------------------
  // Test 6: Reconciliation, fault isolation, coalescing & reconnect recovery
  // ------------------------------------------------------------------
  console.log('\nTest 6: Reconciliation, fault isolation, coalescing & reconnect recovery');
  {
    liveRuleRegistry.clearRegistry();
    await Rule.deleteMany({});
    resetRuleSyncTestState();

    // Seed: valid active rule, corrupt active rule (inserted via raw collection bypassing pre-validate),
    // and locally-running rule that is inactive in MongoDB.
    await Rule.create(makeValidRuleDoc('recon-good', { active: true }));
    await Rule.collection.insertOne({
      graphId: 'recon-corrupt',
      name: 'Corrupt Rule',
      active: true,
      nodes: [{ id: 'n1', type: 'filter', config: {} }, { id: 'n2', type: 'filter', config: {} }],
      edges: [
        { id: 'c1', source: 'n1', target: 'n2' },
        { id: 'c2', source: 'n2', target: 'n1' }
      ],
      createdAt: new Date(),
      updatedAt: new Date()
    });
    await Rule.create(makeValidRuleDoc('recon-stale-local', { active: false }));
    liveRuleRegistry.activateRule(makeValidRuleDoc('recon-stale-local', { active: true }));

    let triggerReconnect = null;
    let triggerResync = null;
    initRuleSync({
      enabled: true,
      reconcileIntervalMs: 60000,
      subscribeLifecycleFn: () => () => {},
      subscribeResyncFn: (fn) => { triggerResync = fn; return () => {}; },
      subscribeReconnectFn: (fn) => { triggerReconnect = fn; return () => {}; }
    });

    const summary = await reconcileActiveRules();
    assert(summary.activated === 1, 'Reconciliation activates missing valid active rule');
    assert(summary.deactivated === 1, 'Reconciliation deactivates locally active rule that is inactive in MongoDB');
    assert(summary.failed === 1, 'Reconciliation isolates corrupt active rule failure');
    assert(liveRuleRegistry.isRuleActive('recon-good'), 'Valid rule is live despite corrupt peer rule');
    assert(!liveRuleRegistry.isRuleActive('recon-corrupt'), 'Corrupt rule is not live');
    assert(!liveRuleRegistry.isRuleActive('recon-stale-local'), 'Stale local rule stopped');

    const corruptStillActive = await Rule.findOne({ graphId: 'recon-corrupt' });
    assert(corruptStillActive.active === true, 'Reconciliation never mutates persisted MongoDB active flag on failure');

    // Steady-state fast path: second reconcile does not restart unchanged valid rule
    const summary2 = await reconcileActiveRules();
    assert(summary2.unchanged === 1 && summary2.activated === 0 && summary2.restarted === 0, 'Steady-state reconciliation keeps unchanged active rule untouched');

    // Reconnect recovery heals missed rule activation
    await Rule.create(makeValidRuleDoc('recon-after-reconnect', { active: true }));
    triggerReconnect();
    await wait(80);
    assert(liveRuleRegistry.isRuleActive('recon-after-reconnect'), 'Redis reconnect triggers reconciliation and activates missed rule');

    // Malformed message resync trigger heals missed rule deactivation
    await Rule.updateOne({ graphId: 'recon-after-reconnect' }, { $set: { active: false } });
    triggerResync('malformed_rule_message');
    await wait(80);
    assert(!liveRuleRegistry.isRuleActive('recon-after-reconnect'), 'Malformed control message resync reconciles rule state');

    // Coalescing 4 overlapping reconcileActiveRules calls into exactly 1 in-flight + 1 follow-up pass
    let findCount = 0;
    const firstQueryGate = makeDeferred();
    const secondQueryDone = makeDeferred();
    const slowModel = {
      find: () => ({
        sort: async () => {
          findCount += 1;
          if (findCount === 1) {
            await firstQueryGate.promise;
          } else {
            secondQueryDone.resolve();
          }
          return [];
        }
      }),
      findOne: async () => null
    };
    resetRuleSyncTestState();
    initRuleSync({ enabled: true, ruleModel: slowModel, subscribeLifecycleFn: () => () => {}, subscribeResyncFn: () => () => {}, subscribeReconnectFn: () => () => {} });
    const rA = reconcileActiveRules();
    const rB = reconcileActiveRules();
    const rC = reconcileActiveRules();
    const rD = reconcileActiveRules();
    firstQueryGate.resolve();
    await Promise.all([rA, rB, rC, rD]);
    await Promise.race([secondQueryDone.promise, wait(500)]);
    await wait(30);
    assert(findCount === 2, 'Four overlapping reconciliation calls coalesce cleanly into exactly one follow-up pass', `findCount=${findCount}`);

    // M3: Canonical fingerprint determinism (reordered config keys, nested keys, nodes, edges)
    liveRuleRegistry.clearRegistry();
    await Rule.deleteMany({});
    resetRuleSyncTestState();
    const ruleVariantA = makeValidRuleDoc('fp-det-1', {
      active: true,
      nodes: [
        { id: 'src-1', type: 'source', config: { field: 'temperature' }, position: { x: 10, y: 20 } },
        { id: 'flt-1', type: 'filter', config: { field: 'temperature', minimum: 0, maximum: 200, meta: { a: 1, b: 2 } } },
        { id: 'act-1', type: 'action', config: { severity: 'warning', threshold: 50, field: 'temperature', message: 'High temp' } }
      ],
      edges: [
        { id: 'e1', source: 'src-1', target: 'flt-1' },
        { id: 'e2', source: 'flt-1', target: 'act-1' }
      ]
    });
    const ruleVariantB = makeValidRuleDoc('fp-det-1', {
      active: true,
      nodes: [
        { id: 'act-1', type: 'action', config: { message: 'High temp', field: 'temperature', threshold: 50, severity: 'warning' } },
        { id: 'flt-1', type: 'filter', config: { meta: { b: 2, a: 1 }, maximum: 200, minimum: 0, field: 'temperature' } },
        { id: 'src-1', type: 'source', config: { field: 'temperature' }, position: { x: 999, y: 888 } }
      ],
      edges: [
        { id: 'e2', source: 'flt-1', target: 'act-1' },
        { id: 'e1', source: 'src-1', target: 'flt-1' }
      ]
    });
    const ruleVariantC = makeValidRuleDoc('fp-det-1', {
      active: true,
      nodes: [
        { id: 'src-1', type: 'source', config: { field: 'temperature' } },
        { id: 'flt-1', type: 'filter', config: { field: 'temperature', minimum: 0, maximum: 200 } },
        { id: 'act-1', type: 'action', config: { field: 'temperature', threshold: 75, message: 'High temp', severity: 'warning' } }
      ]
    });
    const fpA = liveRuleRegistry.computeRuleFingerprint(ruleVariantA);
    const fpB = liveRuleRegistry.computeRuleFingerprint(ruleVariantB);
    const fpC = liveRuleRegistry.computeRuleFingerprint(ruleVariantC);
    assert(fpA === fpB, 'M3: computeRuleFingerprint is identical across reordered config keys, nested keys, nodes, edges & position');
    assert(fpA !== fpC, 'M3: computeRuleFingerprint changes on semantic rule modification');

    // Reconciling variant B when variant A is already active must NOT restart or clear cooldowns
    const fpCleared = [];
    await Rule.create(ruleVariantB);
    liveRuleRegistry.activateRule(ruleVariantA);
    initRuleSync({ enabled: true, clearCooldownsFn: (gid) => fpCleared.push(gid) });
    const fpRecon = await reconcileActiveRules();
    assert(fpRecon.unchanged === 1 && fpRecon.restarted === 0 && fpCleared.length === 0, 'M3: Reconciliation avoids spurious restart for canonically identical rule');

    // M6: Malformed-message warning throttling
    resetRuleSyncTestState();
    let triggerMalformed = null;
    initRuleSync({
      enabled: true,
      ruleModel: { find: () => ({ sort: async () => [] }), findOne: async () => null },
      subscribeLifecycleFn: () => () => {},
      subscribeResyncFn: (fn) => { triggerMalformed = fn; return () => {}; },
      subscribeReconnectFn: () => () => {}
    });
    const warnCalls = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnCalls.push(args.join(' '));
    try {
      for (let i = 0; i < 5; i += 1) triggerMalformed('malformed_rule_message');
    } finally {
      console.warn = origWarn;
    }
    const resyncWarns = warnCalls.filter((m) => m.includes('control message issue'));
    assert(resyncWarns.length === 1, 'M6: Malformed-message resync warnings are throttled', `count=${resyncWarns.length}`);

    resetRuleSyncTestState();
  }

  // ------------------------------------------------------------------
  // Test 6b: H1 & M5 concurrent REST lifecycle controllers vs reconciliation
  // ------------------------------------------------------------------
  console.log('\nTest 6b: H1 & M5 concurrent REST lifecycle controllers vs reconciliation');
  {
    liveRuleRegistry.clearRegistry();
    await Rule.deleteMany({});
    resetRuleSyncTestState();
    emittedRuleStatuses.length = 0;
    initRuleSync({ enabled: true, reconcileIntervalMs: 60000, subscribeLifecycleFn: () => () => {}, subscribeResyncFn: () => () => {}, subscribeReconnectFn: () => () => {} });

    const origSave = Rule.prototype.save;
    const origDeleteOne = Rule.prototype.deleteOne;

    // 1. Concurrent activateRuleHandler + reconcileActiveRules mid-save
    await Rule.create(makeValidRuleDoc('rest-act-1', { active: false }));
    const actSaveGate = makeDeferred();
    const actSaveStarted = makeDeferred();
    Rule.prototype.save = async function (...args) {
      if (this.graphId === 'rest-act-1' && this.active === true) {
        actSaveStarted.resolve();
        await actSaveGate.promise;
      }
      return origSave.apply(this, args);
    };
    const actRes = makeMockRes();
    let actErr = null;
    const actPromise = activateRuleHandler({ params: { graphId: 'rest-act-1' } }, actRes, (e) => { actErr = e; });
    await actSaveStarted.promise;
    // Rule is active in memory while MongoDB still has active: false — start reconcile NOW
    const reconDuringAct = reconcileActiveRules();
    await wait(30);
    actSaveGate.resolve();
    await Promise.all([actPromise, reconDuringAct]);
    Rule.prototype.save = origSave;

    const actStatusEvent = emittedRuleStatuses.find((e) => e.data?.graphId === 'rest-act-1' && e.data?.event === 'activated');
    assert(!actErr && actRes.statusCode === 200, 'H1: activateRuleHandler succeeds under concurrent reconciliation');
    assert(liveRuleRegistry.isRuleActive('rest-act-1'), 'H1: Rule stays live locally after concurrent reconcile during activation');
    assert((await Rule.findOne({ graphId: 'rest-act-1' })).active === true, 'H1: MongoDB active:true matches local registry');
    assert(actStatusEvent && actStatusEvent.data.isLive === true && actStatusEvent.data.runtime !== null, 'H1: activateRuleHandler emits accurate isLive:true and non-null runtime');

    // 2. Concurrent deactivateRuleHandler + reconcileActiveRules mid-save
    const deactSaveGate = makeDeferred();
    const deactSaveStarted = makeDeferred();
    Rule.prototype.save = async function (...args) {
      if (this.graphId === 'rest-act-1' && this.active === false) {
        deactSaveStarted.resolve();
        await deactSaveGate.promise;
      }
      return origSave.apply(this, args);
    };
    const deactRes = makeMockRes();
    let deactErr = null;
    const deactPromise = deactivateRuleHandler({ params: { graphId: 'rest-act-1' } }, deactRes, (e) => { deactErr = e; });
    await deactSaveStarted.promise;
    const reconDuringDeact = reconcileActiveRules();
    const hintDuringDeact = handleRemoteRuleLifecycleEvent({ event: 'activated', graphId: 'rest-act-1' });
    await wait(30);
    deactSaveGate.resolve();
    await Promise.all([deactPromise, reconDuringDeact, hintDuringDeact]);
    Rule.prototype.save = origSave;

    assert(!deactErr && deactRes.statusCode === 200, 'H1: deactivateRuleHandler succeeds under concurrent reconciliation');
    assert(!liveRuleRegistry.isRuleActive('rest-act-1'), 'H1: No ghost rule resurrected locally during deactivation');
    assert((await Rule.findOne({ graphId: 'rest-act-1' })).active === false, 'H1: MongoDB active:false matches local registry');

    // 3. Concurrent deleteRule + reconcileActiveRules mid-deleteOne
    await Rule.updateOne({ graphId: 'rest-act-1' }, { $set: { active: true } });
    liveRuleRegistry.activateRule(await Rule.findOne({ graphId: 'rest-act-1' }));
    const delGate = makeDeferred();
    const delStarted = makeDeferred();
    Rule.prototype.deleteOne = async function (...args) {
      if (this.graphId === 'rest-act-1') {
        delStarted.resolve();
        await delGate.promise;
      }
      return origDeleteOne.apply(this, args);
    };
    const delRes = makeMockRes();
    let delErr = null;
    const delPromise = deleteRule({ params: { graphId: 'rest-act-1' } }, delRes, (e) => { delErr = e; });
    await delStarted.promise;
    const reconDuringDel = reconcileActiveRules();
    const hintDuringDel = handleRemoteRuleLifecycleEvent({ event: 'updated', graphId: 'rest-act-1' });
    await wait(30);
    delGate.resolve();
    await Promise.all([delPromise, reconDuringDel, hintDuringDel]);
    Rule.prototype.deleteOne = origDeleteOne;

    assert(!delErr && delRes.statusCode === 200, 'H1: deleteRule succeeds under concurrent reconciliation');
    assert(!liveRuleRegistry.isRuleActive('rest-act-1'), 'H1: No ghost rule left running after concurrent delete');
    assert(!(await Rule.findOne({ graphId: 'rest-act-1' })), 'H1: MongoDB document deleted cleanly');

    // 4. M5: updateRule atomic active:false safeguard rejects concurrent peer activation with 409
    await Rule.create(makeValidRuleDoc('rest-upd-race', { active: false, name: 'Original Name' }));
    const origFindOneAndUpdate = Rule.findOneAndUpdate;
    Rule.findOneAndUpdate = async function (filter, update, options) {
      if (filter && filter.graphId === 'rest-upd-race' && filter.active === false) {
        // Simulate peer activating rule right before atomic update executes
        await Rule.collection.updateOne({ graphId: 'rest-upd-race' }, { $set: { active: true } });
      }
      return origFindOneAndUpdate.call(this, filter, update, options);
    };
    const updRes = makeMockRes();
    let updErr = null;
    try {
      await updateRule(
        { params: { graphId: 'rest-upd-race' }, body: { name: 'Should Not Overwrite' } },
        updRes,
        (e) => { updErr = e; }
      );
    } finally {
      Rule.findOneAndUpdate = origFindOneAndUpdate;
    }
    const afterUpdRace = await Rule.findOne({ graphId: 'rest-upd-race' });
    assert(!updErr && updRes.statusCode === 409, 'M5: updateRule returns 409 when rule is concurrently activated before atomic update');
    assert(afterUpdRace.active === true && afterUpdRace.name === 'Original Name', 'M5: Concurrent active rule definition is NOT mutated');

    resetRuleSyncTestState();
  }

  // ------------------------------------------------------------------
  // Test 7: Idempotent init, clean shutdown & generation guard
  // ------------------------------------------------------------------
  console.log('\nTest 7: Idempotent init, clean shutdown & generation guard');
  {
    liveRuleRegistry.clearRegistry();
    resetRuleSyncTestState();

    let unsubCount = 0;
    const r1 = initRuleSync({
      enabled: true,
      reconcileIntervalMs: 60000,
      subscribeLifecycleFn: () => () => { unsubCount += 1; },
      subscribeResyncFn: () => () => { unsubCount += 1; },
      subscribeReconnectFn: () => () => { unsubCount += 1; }
    });
    const r2 = initRuleSync({ enabled: true });
    assert(r1.running === true && r2.reused === true, 'initRuleSync() is idempotent when already running');

    // In-flight slow DB read started before stopRuleSync must NOT activate after stop
    let releaseRead;
    const blockingPromise = new Promise((resolve) => { releaseRead = resolve; });
    resetRuleSyncTestState();
    let slowFn;
    initRuleSync({
      enabled: true,
      ruleModel: {
        findOne: async () => {
          await blockingPromise;
          return makeValidRuleDoc('post-stop-rule', { active: true });
        },
        find: () => ({ sort: async () => [] })
      },
      subscribeLifecycleFn: (fn) => { slowFn = fn; return () => { unsubCount += 1; }; },
      subscribeResyncFn: () => () => { unsubCount += 1; },
      subscribeReconnectFn: () => () => { unsubCount += 1; }
    });

    slowFn({ event: 'activated', graphId: 'post-stop-rule' });
    await wait(10);
    stopRuleSync();
    releaseRead();
    await wait(30);
    assert(!liveRuleRegistry.isRuleActive('post-stop-rule'), 'Generation guard prevents in-flight sync from activating after stopRuleSync()');
    assert(unsubCount >= 3, 'stopRuleSync() unsubscribes all registered listeners');

    // M4: Immediate stopRuleSync() + initRuleSync() during blocked reconcile returns fresh gen-2 result (not stale skipped:true)
    resetRuleSyncTestState();
    const gen1Gate = makeDeferred();
    initRuleSync({
      enabled: true,
      reconcileIntervalMs: 60000,
      ruleModel: {
        find: () => ({
          sort: async () => {
            await gen1Gate.promise;
            return [];
          }
        }),
        findOne: async () => null
      },
      subscribeLifecycleFn: () => () => {},
      subscribeResyncFn: () => () => {},
      subscribeReconnectFn: () => () => {}
    });
    const gen1Promise = reconcileActiveRules();
    await wait(10);
    stopRuleSync();

    await Rule.deleteMany({});
    await Rule.create(makeValidRuleDoc('gen2-rule', { active: true }));
    initRuleSync({
      enabled: true,
      reconcileIntervalMs: 60000,
      subscribeLifecycleFn: () => () => {},
      subscribeResyncFn: () => () => {},
      subscribeReconnectFn: () => () => {}
    });
    const gen2Summary = await reconcileActiveRules();
    gen1Gate.resolve();
    const gen1Summary = await gen1Promise;
    assert(gen2Summary.skipped !== true && gen2Summary.activated === 1, 'M4: Immediate gen-2 reconcile returns fresh result instead of stale gen-1 promise');
    assert(gen1Summary.skipped === true, 'M4: Stale gen-1 reconcile cleanly skips without mutating gen-2');
    assert(liveRuleRegistry.isRuleActive('gen2-rule'), 'M4: Gen-2 rule remains active after gen-1 settles');

    // Periodic reconciliation timer fires automatically and clamps < 1000ms to MIN_RECONCILE_INTERVAL_MS (1000ms)
    liveRuleRegistry.clearRegistry();
    await Rule.deleteMany({});
    await Rule.create(makeValidRuleDoc('periodic-timer-rule', { active: true }));
    resetRuleSyncTestState();
    const timerInit = initRuleSync({
      enabled: true,
      reconcileIntervalMs: 100, // Should clamp to 1000ms
      subscribeLifecycleFn: () => () => {},
      subscribeResyncFn: () => () => {},
      subscribeReconnectFn: () => () => {}
    });
    assert(timerInit.reconcileIntervalMs === 1000, 'Periodic reconcile interval clamps values < 1000ms to 1000ms');
    await wait(1250);
    assert(getRuleSyncStats().reconcileRuns >= 1, 'Periodic reconciliation timer fires automatically');
    assert(liveRuleRegistry.isRuleActive('periodic-timer-rule'), 'Periodic reconciliation timer activates missed rule');

    resetRuleSyncTestState();
  }

  // ------------------------------------------------------------------
  // Test 8: Live Multi-Instance Redis Integration (CI / REDIS_TEST_URL)
  // ------------------------------------------------------------------
  const redisTestUrl = process.env.REDIS_TEST_URL ? String(process.env.REDIS_TEST_URL).trim() : '';
  if (!redisTestUrl) {
    console.log('\nTest 8: Live Redis rule lifecycle sync — SKIPPED (REDIS_TEST_URL not set; runs in GitHub Actions)');
  } else {
    console.log('\nTest 8: Live Redis rule lifecycle sync');
    const { createClient } = require('redis');
    const prefix = `nf-rs-live-${Date.now()}:`;
    const peerPub = createClient({ url: redisTestUrl });

    liveRuleRegistry.clearRegistry();
    await Rule.deleteMany({});
    resetRuleSyncTestState();
    resetRedisTestState();

    try {
      await peerPub.connect();
      await initRedis({ enabled: true, url: redisTestUrl, keyPrefix: prefix });
      initRuleSync({ enabled: true, reconcileIntervalMs: 60000 });

      const channel = getRuleLifecycleChannel(prefix);

      // Simulate peer replica activating a rule
      await Rule.create(makeValidRuleDoc('live-ci-rule', { active: true }));
      await peerPub.publish(channel, JSON.stringify({
        event: 'activated',
        graphId: 'live-ci-rule',
        originInstanceId: 'peer-replica-ci',
        emittedAtMs: Date.now()
      }));
      await wait(150);
      assert(liveRuleRegistry.isRuleActive('live-ci-rule'), 'Live Redis Pub/Sub activates rule on peer replica');

      // Simulate peer replica updating rule definition
      const doc = await Rule.findOne({ graphId: 'live-ci-rule' });
      const oldFp = liveRuleRegistry.getActiveRuleSnapshot('live-ci-rule').sourceFingerprint;
      await Rule.collection.updateOne({ _id: doc._id }, { $set: { 'nodes.2.config.threshold': 99 } });
      await peerPub.publish(channel, JSON.stringify({
        event: 'updated',
        graphId: 'live-ci-rule',
        originInstanceId: 'peer-replica-ci',
        emittedAtMs: Date.now()
      }));
      await wait(150);
      const newFp = liveRuleRegistry.getActiveRuleSnapshot('live-ci-rule').sourceFingerprint;
      assert(newFp !== oldFp, 'Live Redis Pub/Sub restarts active rule with updated definition');

      // Simulate peer replica deactivating rule
      await Rule.updateOne({ graphId: 'live-ci-rule' }, { $set: { active: false } });
      await peerPub.publish(channel, JSON.stringify({
        event: 'deactivated',
        graphId: 'live-ci-rule',
        originInstanceId: 'peer-replica-ci',
        emittedAtMs: Date.now()
      }));
      await wait(150);
      assert(!liveRuleRegistry.isRuleActive('live-ci-rule'), 'Live Redis Pub/Sub deactivates rule on peer replica');

      // Simulate stale activated event arriving after deactivation
      await peerPub.publish(channel, JSON.stringify({
        event: 'activated',
        graphId: 'live-ci-rule',
        originInstanceId: 'peer-replica-ci',
        emittedAtMs: Date.now()
      }));
      await wait(150);
      assert(!liveRuleRegistry.isRuleActive('live-ci-rule'), 'Live stale activated event cannot resurrect inactive rule');

      // Self-originated event over live Redis must be ignored
      await Rule.updateOne({ graphId: 'live-ci-rule' }, { $set: { active: true } });
      await peerPub.publish(channel, JSON.stringify({
        event: 'activated',
        graphId: 'live-ci-rule',
        originInstanceId: getInstanceId(),
        emittedAtMs: Date.now()
      }));
      await wait(150);
      assert(!liveRuleRegistry.isRuleActive('live-ci-rule'), 'Live self-originated event is ignored');

      // Activate via peer event, then test live error event deactivation
      await peerPub.publish(channel, JSON.stringify({
        event: 'activated',
        graphId: 'live-ci-rule',
        originInstanceId: 'peer-replica-ci',
        emittedAtMs: Date.now()
      }));
      await wait(150);
      assert(liveRuleRegistry.isRuleActive('live-ci-rule'), 'Live peer activated event restarts rule before error check');
      await Rule.updateOne({ graphId: 'live-ci-rule' }, { $set: { active: false, lastError: 'Live boom', lastErrorAt: new Date() } });
      await peerPub.publish(channel, JSON.stringify({
        event: 'error',
        graphId: 'live-ci-rule',
        originInstanceId: 'peer-replica-ci',
        emittedAtMs: Date.now()
      }));
      await wait(150);
      assert(!liveRuleRegistry.isRuleActive('live-ci-rule'), 'Live Redis error event deactivates rule on peer replica');

      // Reactivate, then test live deleted event deactivation
      await Rule.updateOne({ graphId: 'live-ci-rule' }, { $set: { active: true, lastError: null, lastErrorAt: null } });
      await peerPub.publish(channel, JSON.stringify({
        event: 'activated',
        graphId: 'live-ci-rule',
        originInstanceId: 'peer-replica-ci',
        emittedAtMs: Date.now()
      }));
      await wait(150);
      assert(liveRuleRegistry.isRuleActive('live-ci-rule'), 'Live peer activated event restarts rule before delete check');
      await Rule.deleteOne({ graphId: 'live-ci-rule' });
      await peerPub.publish(channel, JSON.stringify({
        event: 'deleted',
        graphId: 'live-ci-rule',
        originInstanceId: 'peer-replica-ci',
        emittedAtMs: Date.now()
      }));
      await wait(150);
      assert(!liveRuleRegistry.isRuleActive('live-ci-rule'), 'Live Redis deleted event deactivates rule on peer replica');
    } finally {
      resetRuleSyncTestState();
      liveRuleRegistry.clearRegistry();
      await Promise.allSettled([peerPub.quit()]);
      await closeRedis();
      resetRedisTestState();
    }
  }

  // Cleanup
  try { await spyIo.close(); } catch (_) {}
  liveRuleRegistry.clearRegistry();
  await Rule.deleteMany({});
  await mongoose.disconnect();

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch(async (err) => {
  console.error('Unhandled ruleSync test error:', err);
  try {
    resetRuleSyncTestState();
    liveRuleRegistry.clearRegistry();
    await closeRedis();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
