/**
 * NexusFlow - Phase 1 P0 Hardening & Parity Regression Suite (Checkpoint 4)
 *
 * Covers:
 *  1. Production environment validation (JWT entropy/placeholder, MONGODB_URI, CLIENT_URL, insecure flags)
 *  2. Express trust proxy configuration & rate-limit X-Forwarded-For spoofing protection
 *  3. Socket.IO per-socket & per-client event rate limiting and quota recovery
 *  4. Alert cooldown suppression, concurrent reservation, escalation bypass, and expiry recovery
 *  5. Multi-action fan-out deduplication & accurate executionCount / alertCount tracking
 *  6. Authoritative backend rule validation parity (orphan nodes, source/action requirements, node configs)
 *  7. Runtime rule stream error synchronization to MongoDB & Socket.IO dashboard room
 */

const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');

const config = require('../src/config/env');
const initDb = require('../src/config/initDb');
const Rule = require('../src/models/rule.model');
const Alert = require('../src/models/alert.model');
const Telemetry = require('../src/models/telemetry.model');
const ruleRoutes = require('../src/routes/rule.routes');
const { errorHandler } = require('../src/middleware/errorHandler');
const { createRateLimiter, securityHeaders } = require('../src/middleware/security');
const { initializeSocket, clearSocketState } = require('../src/services/socketManager');
const liveRuleRegistry = require('../src/services/liveRuleRegistry.service');
const { publishTelemetry } = require('../src/services/telemetryStream.service');
const {
  handleRuleAlert,
  createRuleLifecycleCallbacks,
  flushPendingAlerts,
  clearAlertState
} = require('../src/services/alert.service');

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${label}`);
    failed++;
  }
}

function assertThrows(fn, pattern, label) {
  try {
    fn();
    console.error(`  ✗ FAIL (Expected throw): ${label}`);
    failed++;
  } catch (err) {
    if (pattern && !pattern.test(err.message)) {
      console.error(`  ✗ FAIL: ${label} (got "${err.message}")`);
      failed++;
    } else {
      console.log(`  ✓ ${label}`);
      passed++;
    }
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function cleanTestData() {
  liveRuleRegistry.clearRegistry();
  clearSocketState();
  clearAlertState();
  await Alert.deleteMany({ graphId: { $regex: /^test-p0-/ } });
  await Rule.deleteMany({ graphId: { $regex: /^test-p0-/ } });
  await Telemetry.deleteMany({ 'metadata.deviceId': { $regex: /^test-p0-/ } });
}

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Phase 1 P0 Hardening Regression Tests');
  console.log('==================================================\n');

  await mongoose.connect(config.mongoUri);
  await initDb();
  await cleanTestData();

  try {
    // ----------------------------------------------------
    // 1. Production Environment Validation
    // ----------------------------------------------------
    console.log('Test 1: Production Environment Validation');
    const baseProdEnv = {
      NODE_ENV: 'production',
      JWT_SECRET: 'strong-unique-production-jwt-secret-key-99',
      MONGODB_URI: 'mongodb://mongo.internal:27017/nexusflow',
      CLIENT_URL: 'https://app.nexusflow.example'
    };

    assert(config.validateProductionEnv(baseProdEnv).valid === true, 'Accepts valid production env');

    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, JWT_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
      /JWT_SECRET/,
      'Rejects low-entropy repeating JWT_SECRET'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, JWT_SECRET: 'changeme-please-replace-this-secret-value' }),
      /JWT_SECRET/,
      'Rejects placeholder JWT_SECRET'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, MONGODB_URI: '' }),
      /MONGODB_URI/,
      'Rejects missing MONGODB_URI in production'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, MONGODB_URI: 'http://bad-scheme:27017/db' }),
      /MONGODB_URI/,
      'Rejects invalid MONGODB_URI scheme'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, CLIENT_URL: '' }),
      /CLIENT_URL/,
      'Rejects missing CLIENT_URL in production'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, CLIENT_URL: '*' }),
      /CLIENT_URL/,
      'Rejects wildcard * CLIENT_URL in production'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, AUTH_REQUIRED: 'false' }),
      /AUTH_REQUIRED/,
      'Rejects AUTH_REQUIRED=false in production'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, ALERT_WEBHOOK_ALLOW_PRIVATE: 'true' }),
      /ALERT_WEBHOOK_ALLOW_PRIVATE/,
      'Rejects ALERT_WEBHOOK_ALLOW_PRIVATE=true in production'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, COOKIE_SECURE: 'false' }),
      /COOKIE_SECURE/,
      'Rejects COOKIE_SECURE=false for HTTPS CLIENT_URL'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, API_KEY: 'weak-key' }),
      /API_KEY/,
      'Rejects weak optional API_KEY in production'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProdEnv, ADMIN_PASSWORD: 'password' }),
      /ADMIN_PASSWORD/,
      'Rejects weak default ADMIN_PASSWORD in production'
    );

    let leakedSecret = false;
    try {
      config.validateProductionEnv({ ...baseProdEnv, JWT_SECRET: 'changeme-secret-do-not-expose-token-123' });
    } catch (err) {
      leakedSecret = err.message.includes('do-not-expose-token');
    }
    assert(!leakedSecret, 'Startup validation error never leaks secret value');

    // ----------------------------------------------------
    // 2. Express Trust Proxy Configuration & Header Spoof Guard
    // ----------------------------------------------------
    console.log('\nTest 2: Express Trust Proxy Configuration & Rate-Limit Isolation');
    assert(config.resolveTrustProxy(undefined) === false, 'Defaults trust proxy to false');
    assert(config.resolveTrustProxy('1') === 1, 'Parses numeric hop count (1)');
    assert(config.resolveTrustProxy('loopback') === 'loopback', 'Accepts Express preset "loopback"');
    assertThrows(
      () => config.resolveTrustProxy('true'),
      /TRUST_PROXY/,
      'Rejects blanket TRUST_PROXY=true'
    );
    assertThrows(
      () => config.resolveTrustProxy('*'),
      /TRUST_PROXY/,
      'Rejects wildcard TRUST_PROXY=*'
    );
    assertThrows(
      () => config.resolveTrustProxy('not-an-ip-subnet'),
      /TRUST_PROXY/,
      'Rejects malformed TRUST_PROXY string'
    );

    {
      // With trust proxy = false, spoofed X-Forwarded-For shares a single socket IP bucket
      const limiterNoProxy = createRateLimiter({ windowMs: 10000, maxRequests: 1 });
      const appNoProxy = express();
      appNoProxy.set('trust proxy', config.resolveTrustProxy(false));
      appNoProxy.use(securityHeaders);
      appNoProxy.use(limiterNoProxy);
      appNoProxy.get('/ping', (req, res) => res.json({ ip: req.ip }));

      const srv1 = http.createServer(appNoProxy);
      await new Promise((r) => srv1.listen(0, '127.0.0.1', r));
      const url1 = `http://127.0.0.1:${srv1.address().port}`;
      try {
        const a1 = await fetch(`${url1}/ping`, { headers: { 'X-Forwarded-For': '198.51.100.1' } });
        const a2 = await fetch(`${url1}/ping`, { headers: { 'X-Forwarded-For': '198.51.100.2' } });
        assert(a1.status === 200 && a2.status === 429, 'Spoofed X-Forwarded-For cannot bypass rate limiter when trust proxy=false');
      } finally {
        limiterNoProxy.stop();
        await new Promise((r) => srv1.close(r));
      }

      // With trust proxy = 'loopback', trusted loopback proxy yields distinct client IP buckets
      const limiterProxy = createRateLimiter({ windowMs: 10000, maxRequests: 1 });
      const appProxy = express();
      appProxy.set('trust proxy', config.resolveTrustProxy('loopback'));
      appProxy.use(limiterProxy);
      appProxy.get('/ping', (req, res) => res.json({ ip: req.ip }));

      const srv2 = http.createServer(appProxy);
      await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
      const url2 = `http://127.0.0.1:${srv2.address().port}`;
      try {
        const b1 = await fetch(`${url2}/ping`, { headers: { 'X-Forwarded-For': '203.0.113.10' } });
        const b2 = await fetch(`${url2}/ping`, { headers: { 'X-Forwarded-For': '203.0.113.20' } });
        const b1Repeat = await fetch(`${url2}/ping`, { headers: { 'X-Forwarded-For': '203.0.113.10' } });
        assert(
          b1.status === 200 && b2.status === 200 && b1Repeat.status === 429,
          'Trusted loopback proxy isolates client IPs per X-Forwarded-For header'
        );
      } finally {
        limiterProxy.stop();
        await new Promise((r) => srv2.close(r));
      }
    }

    // ----------------------------------------------------
    // 3. Socket.IO Event Rate Limiting
    // ----------------------------------------------------
    console.log('\nTest 3: Socket.IO Event Rate Limiting');
    {
      const srv = http.createServer();
      const io = initializeSocket(srv, {
        rateLimit: {
          enabled: true,
          windowMs: 250,
          maxEvents: 2,
          clientMaxEvents: 5
        }
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const wsUrl = `http://127.0.0.1:${srv.address().port}`;

      const prevAuthReq = config.authRequired;
      config.authRequired = false;
      const client = ioClient(wsUrl, { transports: ['websocket'], forceNew: true });
      await new Promise((r) => client.on('connect', r));

      const wsErrors = [];
      client.on('telemetry:error', (err) => wsErrors.push(err));

      const emitTelemetry = (temp) => new Promise((resolve) => {
        client.emit('telemetry:send', {
          deviceId: 'test-p0-ws-ratelimit',
          deviceType: 'sensor',
          location: 'bay-1',
          temperature: temp,
          pressure: 100,
          vibration: 0.01
        }, resolve);
      });

      try {
        const r1 = await emitTelemetry(70);
        const r2 = await emitTelemetry(71);
        const r3 = await emitTelemetry(72);

        assert(r1.status === 'success' && r2.status === 'success', 'Permits telemetry within Socket.IO rate limit');
        assert(
          r3.status === 'error' && r3.code === 'RATE_LIMITED' && wsErrors.some((e) => e.code === 'RATE_LIMITED'),
          'Blocks excess Socket.IO telemetry:send events with RATE_LIMITED'
        );

        await wait(280);
        const r4 = await emitTelemetry(73);
        assert(r4.status === 'success', 'Restores Socket.IO quota cleanly after rate limit window resets');

        const persistedCount = await Telemetry.countDocuments({ 'metadata.deviceId': 'test-p0-ws-ratelimit' });
        assert(persistedCount === 3, 'Blocked Socket.IO event did not persist to MongoDB (3 saved)');
      } finally {
        config.authRequired = prevAuthReq;
        client.disconnect();
        await io.close();
        clearSocketState();
        if (srv.listening) await new Promise((r) => srv.close(r));
      }
    }

    // ----------------------------------------------------
    // 4. Alert Cooldown & Duplicate Suppression
    // ----------------------------------------------------
    console.log('\nTest 4: Alert Cooldown & Duplicate Suppression');
    {
      clearAlertState();
      const cooldownRule = {
        graphId: 'test-p0-cooldown-rule',
        name: 'Cooldown Rule',
        cooldownMs: 300
      };

      const makeResult = (temp, severity = 'warning', idSuffix = Math.random().toString(36).slice(2, 7)) => ({
        _id: `test-p0-tel-${idSuffix}`,
        alert: true,
        triggeredField: 'temperature',
        triggeredValue: temp,
        threshold: 85,
        severity,
        message: 'High temp',
        metadata: { deviceId: 'test-p0-cool-dev-1', deviceType: 'furnace', location: 'zone-1' }
      });

      const first = await handleRuleAlert(cooldownRule, makeResult(88, 'warning', 'c1'));
      const second = await handleRuleAlert(cooldownRule, makeResult(89, 'warning', 'c2'));
      assert(first.alert !== null && !first.deduplicated, 'First breaching alert persisted');
      assert(
        second.alert === null && second.deduplicated === true && second.suppressedByCooldown === true,
        'Repeated same-severity alert within cooldownMs is suppressed'
      );

      // Concurrent bursts reserve cooldown atomically
      const burst = await Promise.all([
        handleRuleAlert(cooldownRule, makeResult(90, 'warning', 'c3')),
        handleRuleAlert(cooldownRule, makeResult(91, 'warning', 'c4'))
      ]);
      assert(
        burst.every((res) => res.alert === null && res.suppressedByCooldown === true),
        'Concurrent alerts within cooldown remain suppressed cleanly'
      );

      // Different deviceId is independent
      const otherDevResult = makeResult(92, 'warning', 'c5');
      otherDevResult.metadata.deviceId = 'test-p0-cool-dev-2';
      const otherDev = await handleRuleAlert(cooldownRule, otherDevResult);
      assert(otherDev.alert !== null, 'Independent device alert is not suppressed by peer device cooldown');

      // Escalation warning -> critical bypasses cooldown immediately
      const escalated = await handleRuleAlert(cooldownRule, makeResult(105, 'critical', 'c6'));
      assert(escalated.alert !== null && escalated.alert.severity === 'critical', 'Severity escalation bypasses cooldown immediately');

      // After cooldown expiry, subsequent repeated alerts are allowed again
      await wait(320);
      const afterExpiry = await handleRuleAlert(cooldownRule, makeResult(108, 'critical', 'c7'));
      assert(afterExpiry.alert !== null, 'Legitimate repeated alert allowed after cooldown window expires');
    }

    // ----------------------------------------------------
    // 5. Multi-Action Fan-Out Deduplication & Execution Counting
    // ----------------------------------------------------
    console.log('\nTest 5: Multi-Action Fan-Out Deduplication');
    {
      clearAlertState();
      liveRuleRegistry.clearRegistry();

      const fanOutRule = {
        graphId: 'test-p0-fanout-rule',
        name: 'Dual Sensor Fan-Out Rule',
        cooldownMs: 0,
        scope: { deviceId: 'test-p0-fanout-dev', deviceType: 'all', location: 'all' },
        nodes: [
          { id: 'src-1', type: 'source', config: { field: 'temperature' } },
          { id: 'act-temp', type: 'action', config: { field: 'temperature', threshold: 80, severity: 'warning', message: 'Temp high' } },
          { id: 'act-press', type: 'action', config: { field: 'pressure', threshold: 120, severity: 'critical', message: 'Pressure high' } }
        ],
        edges: [
          { source: 'src-1', target: 'act-temp' },
          { source: 'src-1', target: 'act-press' }
        ]
      };

      let onAlertCalls = 0;
      const resultSummaries = [];
      liveRuleRegistry.activateRule(
        fanOutRule,
        createRuleLifecycleCallbacks(fanOutRule, {
          onResult: (_res, summary) => resultSummaries.push(summary),
          cooldownMs: 0
        })
      );

      // Wrap to also count onAlert invocation directly on registry entry
      liveRuleRegistry.deactivateRule('test-p0-fanout-rule');
      const baseCallbacks = createRuleLifecycleCallbacks(fanOutRule, { cooldownMs: 0 });
      liveRuleRegistry.activateRule(fanOutRule, {
        onResult: (_res, summary) => {
          resultSummaries.push(summary);
          baseCallbacks.onResult(_res, summary);
        },
        onAlert: (res) => {
          onAlertCalls += 1;
          baseCallbacks.onAlert(res);
        },
        onError: baseCallbacks.onError
      });

      const tel1Id = new mongoose.Types.ObjectId();
      publishTelemetry({
        _id: tel1Id,
        timestamp: new Date(),
        metadata: { deviceId: 'test-p0-fanout-dev', deviceType: 'boiler', location: 'bay-1' },
        temperature: 95,
        pressure: 150,
        vibration: 0.01
      });
      await flushPendingAlerts();

      const statsAfterOne = liveRuleRegistry.getActiveRule('test-p0-fanout-rule');
      const persistedFanOutAlerts1 = await Alert.countDocuments({ graphId: 'test-p0-fanout-rule' });
      assert(statsAfterOne.executionCount === 1, 'Multi-action fan-out counts 1 execution per telemetry record');
      assert(statsAfterOne.alertCount === 1, 'Multi-action fan-out counts 1 alert per telemetry record');
      assert(onAlertCalls === 1, 'Multi-action fan-out invokes onAlert once when both branches trigger');
      assert(persistedFanOutAlerts1 === 1, 'Persists exactly 1 alert per telemetry reading in MongoDB');

      // Second reading: branch 1 (temp=70 < 80) does not alert, branch 2 (pressure=140 >= 120) alerts
      const tel2Id = new mongoose.Types.ObjectId();
      publishTelemetry({
        _id: tel2Id,
        timestamp: new Date(),
        metadata: { deviceId: 'test-p0-fanout-dev', deviceType: 'boiler', location: 'bay-1' },
        temperature: 70,
        pressure: 140,
        vibration: 0.01
      });
      await flushPendingAlerts();

      const statsAfterTwo = liveRuleRegistry.getActiveRule('test-p0-fanout-rule');
      assert(statsAfterTwo.executionCount === 2, 'Execution count increments to 2 on 2nd reading');
      assert(statsAfterTwo.alertCount === 2, 'Second reading alerting branch increments alertCount cleanly to 2');
    }

    // ----------------------------------------------------
    // 6. Rule Validation Parity & Runtime Rule Error DB Sync
    // ----------------------------------------------------
    console.log('\nTest 6 & 7: Rule Validation Parity & Runtime Error DB Sync');
    {
      const app = express();
      app.use(express.json());
      app.use('/api/rules', ruleRoutes);
      app.use(errorHandler);

      const srv = http.createServer(app);
      const io = initializeSocket(srv);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const baseUrl = `http://127.0.0.1:${srv.address().port}`;

      const prevAuthReq = config.authRequired;
      config.authRequired = false;
      const wsClient = ioClient(baseUrl, { transports: ['websocket'], forceNew: true });
      await new Promise((r) => wsClient.on('connect', r));
      const statusEvents = [];
      wsClient.on('rule:status', (evt) => statusEvents.push(evt.data || evt));

      try {
        const invalidGraphs = [
          {
            label: 'missing action node',
            body: {
              graphId: 'test-p0-no-action',
              name: 'No Action',
              nodes: [
                { id: 's1', type: 'source', config: {} },
                { id: 'm1', type: 'math', config: { field: 'temperature', factor: 2 } }
              ],
              edges: [{ source: 's1', target: 'm1' }]
            }
          },
          {
            label: 'missing source node',
            body: {
              graphId: 'test-p0-no-source',
              name: 'No Source',
              nodes: [
                { id: 'm1', type: 'math', config: { field: 'temperature', factor: 2 } },
                { id: 'a1', type: 'action', config: { field: 'temperature', threshold: 90 } }
              ],
              edges: [{ source: 'm1', target: 'a1' }]
            }
          },
          {
            label: 'disconnected orphan action node',
            body: {
              graphId: 'test-p0-orphan',
              name: 'Orphan',
              nodes: [
                { id: 's1', type: 'source', config: {} },
                { id: 'a1', type: 'action', config: { field: 'temperature', threshold: 90 } }
              ],
              edges: []
            }
          },
          {
            label: 'duplicate edges',
            body: {
              graphId: 'test-p0-dup-edge',
              name: 'Dup Edge',
              nodes: [
                { id: 's1', type: 'source', config: {} },
                { id: 'a1', type: 'action', config: { field: 'temperature', threshold: 90 } }
              ],
              edges: [
                { source: 's1', target: 'a1' },
                { source: 's1', target: 'a1' }
              ]
            }
          },
          {
            label: 'filter minimum > maximum',
            body: {
              graphId: 'test-p0-bad-range',
              name: 'Bad Range',
              nodes: [
                { id: 's1', type: 'source', config: {} },
                { id: 'f1', type: 'filter', config: { field: 'temperature', minimum: 100, maximum: 50 } },
                { id: 'a1', type: 'action', config: { field: 'temperature', threshold: 90 } }
              ],
              edges: [{ source: 's1', target: 'f1' }, { source: 'f1', target: 'a1' }]
            }
          },
          {
            label: 'unsupported action severity',
            body: {
              graphId: 'test-p0-bad-sev',
              name: 'Bad Severity',
              nodes: [
                { id: 's1', type: 'source', config: {} },
                { id: 'a1', type: 'action', config: { field: 'temperature', threshold: 90, severity: 'urgent' } }
              ],
              edges: [{ source: 's1', target: 'a1' }]
            }
          },
          {
            label: 'math null factor',
            body: {
              graphId: 'test-p0-null-factor',
              name: 'Null Factor',
              nodes: [
                { id: 's1', type: 'source', config: {} },
                { id: 'm1', type: 'math', config: { field: 'temperature', factor: null } },
                { id: 'a1', type: 'action', config: { field: 'temperature', threshold: 90 } }
              ],
              edges: [{ source: 's1', target: 'm1' }, { source: 'm1', target: 'a1' }]
            }
          }
        ];

        for (const tc of invalidGraphs) {
          const res = await fetch(`${baseUrl}/api/rules`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(tc.body)
          });
          assert(res.status === 400, `POST /api/rules rejects ${tc.label} (400)`);
        }

        // Runtime error DB synchronization test
        const crashRuleId = 'test-p0-runtime-err-sync';
        const createCrashRes = await fetch(`${baseUrl}/api/rules`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            graphId: crashRuleId,
            name: 'Runtime Crash Sync Rule',
            scope: { deviceId: 'test-p0-crash-dev', deviceType: 'all', location: 'all' },
            nodes: [
              { id: 's1', type: 'source', config: { field: 'temperature' } },
              { id: 'a1', type: 'action', config: { field: 'missingMetricField', threshold: 50, severity: 'warning' } }
            ],
            edges: [{ source: 's1', target: 'a1' }]
          })
        });
        assert(createCrashRes.status === 201, 'Created runtime error test rule (201)');

        const actCrashRes = await fetch(`${baseUrl}/api/rules/${crashRuleId}/activate`, { method: 'PATCH' });
        assert(actCrashRes.status === 200, 'Activated runtime error test rule (200)');
        assert(liveRuleRegistry.isRuleActive(crashRuleId) === true, 'Rule is live before runtime error');

        // Emit telemetry missing "missingMetricField" -> throws inside stream pipeline
        publishTelemetry({
          _id: new mongoose.Types.ObjectId(),
          timestamp: new Date(),
          metadata: { deviceId: 'test-p0-crash-dev', deviceType: 'sensor', location: 'bay-z' },
          temperature: 80,
          pressure: 100,
          vibration: 0.01
        });

        await flushPendingAlerts();
        await wait(60);

        const syncedDoc = await Rule.findOne({ graphId: crashRuleId }).lean();
        const errEvt = statusEvents.find((e) => e.graphId === crashRuleId && e.event === 'error');
        assert(liveRuleRegistry.isRuleActive(crashRuleId) === false, 'Errored rule evicted from live registry');
        assert(syncedDoc.active === false, 'Database Rule.active synchronized to false after runtime stream error');
        assert(
          typeof syncedDoc.lastError === 'string' && syncedDoc.lastError.includes('missingMetricField') && syncedDoc.lastErrorAt instanceof Date,
          'Database Rule.lastError and Rule.lastErrorAt persisted accurately'
        );
        assert(
          Boolean(errEvt) && errEvt.active === false && errEvt.isLive === false && errEvt.runtime?.status === 'error',
          'Dashboard Socket.IO room received rule:status error update'
        );

        // Reactivating clears lastError and lastErrorAt cleanly
        const reactivateRes = await fetch(`${baseUrl}/api/rules/${crashRuleId}/activate`, { method: 'PATCH' });
        const afterReactivateDoc = await Rule.findOne({ graphId: crashRuleId }).lean();
        assert(
          reactivateRes.status === 200 && afterReactivateDoc.active === true && afterReactivateDoc.lastError === null && afterReactivateDoc.lastErrorAt === null,
          'Clean reactivation resets Rule.lastError and Rule.lastErrorAt'
        );
      } finally {
        config.authRequired = prevAuthReq;
        wsClient.disconnect();
        await io.close();
        clearSocketState();
        await new Promise((r) => srv.close(r));
      }
    }
  } finally {
    await cleanTestData();
    await mongoose.disconnect();
  }

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch(async (err) => {
  console.error('Unhandled phase1HardeningP0 test error:', err);
  try {
    await cleanTestData();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
