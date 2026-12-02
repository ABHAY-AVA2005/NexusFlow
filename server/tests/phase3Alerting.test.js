/**
 * Phase 3: Alerting, Notification & Real-Time Broadcast Test Suite
 *
 * Covers all 18 Phase 3 scenarios:
 *  1. Alert model validation
 *  2. Alert persistence & indexes
 *  3. Rule-triggered alert generation (REST & Socket.IO telemetry -> API-activated rule)
 *  4. Alert generation after startup hydration
 *  5. GET /api/alerts
 *  6. Alert filtering & pagination
 *  7. GET /api/alerts/:id
 *  8. Alert acknowledgment
 *  9. Alert resolution (preserving acknowledgedAt)
 * 10. Invalid alert IDs
 * 11. Duplicate alert prevention
 * 12. Webhook successful delivery using mocks
 * 13. Webhook retry behavior with exponential backoff
 * 14. Webhook failure handling & untrusted URL rejection
 * 15. Mock SMS provider & retry handling
 * 16. Notification delivery logs & secret sanitization
 * 17. Socket.IO alert:new broadcasting & deduplication
 * 18. Failure isolation between multiple rules
 */

const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');

const config = require('../src/config/env');
const initDb = require('../src/config/initDb');
const Alert = require('../src/models/alert.model');
const NotificationLog = require('../src/models/notificationLog.model');
const Rule = require('../src/models/rule.model');
const Telemetry = require('../src/models/telemetry.model');

const telemetryRoutes = require('../src/routes/telemetry.routes');
const ruleRoutes = require('../src/routes/rule.routes');
const alertRoutes = require('../src/routes/alert.routes');
const { errorHandler } = require('../src/middleware/errorHandler');

const { initializeSocket, emitAlert, clearSocketState } = require('../src/services/socketManager');
const { hydrateRules } = require('../src/services/ruleHydration.service');
const { clearRegistry, getActiveRuleCount } = require('../src/services/liveRuleRegistry.service');
const { publishTelemetry } = require('../src/services/telemetryStream.service');
const { handleRuleAlert, flushPendingAlerts } = require('../src/services/alert.service');
const { sendWebhookNotifications } = require('../src/services/webhookNotifier.service');
const { MockSmsProvider, sendSmsNotifications } = require('../src/services/smsNotifier.service');
const { getLogsByAlertId } = require('../src/services/notificationLog.service');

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

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const makeRulePayload = (graphId, overrides = {}) => ({
  graphId,
  name: `Rule ${graphId}`,
  description: 'Phase 3 test rule',
  scope: {
    deviceId: 'all',
    deviceType: 'all',
    location: 'all'
  },
  nodes: [
    { id: 'src-1', type: 'source', config: {} },
    { id: 'act-1', type: 'action', config: { field: 'temperature', threshold: 80, severity: 'critical', message: 'Overheat critical' } }
  ],
  edges: [{ source: 'src-1', target: 'act-1' }],
  ...overrides
});

async function cleanTestData() {
  clearRegistry();
  clearSocketState();
  await Alert.deleteMany({ graphId: { $regex: /^test-phase3-/ } });
  await Rule.deleteMany({ graphId: { $regex: /^test-phase3-/ } });
  await Telemetry.deleteMany({ 'metadata.deviceId': { $regex: /^test-phase3-/ } });
}

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Phase 3 Alerting & Notification Tests');
  console.log('==================================================\n');

  await mongoose.connect(config.mongoUri);
  await initDb();
  await cleanTestData();

  const app = express();
  app.use(express.json({ limit: config.jsonBodyLimit }));
  app.use('/api/telemetry', telemetryRoutes);
  app.use('/api/rules', ruleRoutes);
  app.use('/api/alerts', alertRoutes);
  app.use(errorHandler);

  const server = http.createServer(app);
  initializeSocket(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const createdAlertIds = [];

  try {
    // ----------------------------------------------------
    // 1. Alert model validation
    // ----------------------------------------------------
    console.log('Test 1: Alert model validation');
    {
      let missingRejected = false;
      try {
        await Alert.create({});
      } catch (err) {
        missingRejected = err.name === 'ValidationError' && Boolean(err.errors.graphId && err.errors.message);
      }
      assert(missingRejected, 'Rejects Alert missing required fields with ValidationError');

      let badSeverityRejected = false;
      try {
        await Alert.create({
          graphId: 'test-phase3-val',
          ruleName: 'Validation Test',
          deviceId: 'd1',
          deviceType: 'temp',
          location: 'loc',
          severity: 'extreme',
          message: 'Bad severity',
          triggeredValue: 90,
          telemetryId: 'tel-val-1'
        });
      } catch (err) {
        badSeverityRejected = err.name === 'ValidationError' && Boolean(err.errors.severity);
      }
      assert(badSeverityRejected, 'Rejects unsupported severity enum value');
    }

    // ----------------------------------------------------
    // 2. Alert persistence & indexes
    // ----------------------------------------------------
    console.log('\nTest 2: Alert persistence & indexes');
    {
      const saved = await Alert.create({
        graphId: 'test-phase3-persist-1',
        ruleName: 'Persist Rule',
        deviceId: 'test-phase3-dev-persist',
        deviceType: 'temp-sensor',
        location: 'plant-1',
        severity: 'warning',
        message: 'Temp warning',
        triggeredField: 'temperature',
        triggeredValue: 82.5,
        threshold: 80,
        telemetryId: 'tel-persist-001'
      });
      createdAlertIds.push(saved._id);

      assert(Boolean(saved._id), 'Alert saved with generated _id');
      assert(saved.status === 'open', 'Default alert status is "open"');
      assert(saved.dedupeKey === 'test-phase3-persist-1:tel-persist-001', 'Deterministic dedupeKey computed');
      assert(saved.createdAt instanceof Date, 'createdAt timestamp populated');

      const indexes = await Alert.collection.indexes();
      assert(indexes.some((idx) => idx.key.dedupeKey === 1 && idx.unique), 'Unique dedupeKey index exists');
      assert(indexes.some((idx) => idx.key.graphId === 1 && idx.key.createdAt === -1), 'Compound (graphId, createdAt) index exists');
    }

    // ----------------------------------------------------
    // 3 & 17. Rule-triggered alert (REST + WS) & Socket.IO alert:new
    // ----------------------------------------------------
    console.log('\nTest 3 & 17: Rule-triggered alert generation + Socket.IO alert:new');
    {
      const client = ioClient(baseUrl, { transports: ['websocket'], forceNew: true });
      await new Promise((resolve) => client.on('connect', resolve));

      const receivedWsAlerts = [];
      client.on('alert:new', (event) => receivedWsAlerts.push(event));

      // Create and activate rule via API
      const ruleRes = await fetch(`${baseUrl}/api/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(makeRulePayload('test-phase3-live-rule', {
          scope: { deviceId: 'test-phase3-dev-live', deviceType: 'all', location: 'all' }
        }))
      });
      assert(ruleRes.status === 201, 'Rule created via POST /api/rules');

      const actRes = await fetch(`${baseUrl}/api/rules/test-phase3-live-rule/activate`, { method: 'PATCH' });
      assert(actRes.status === 200, 'Rule activated via PATCH /api/rules/:graphId/activate');

      // Ingest breaching telemetry via REST POST /api/telemetry
      const telRes = await fetch(`${baseUrl}/api/telemetry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'test-phase3-dev-live',
          deviceType: 'temp-sensor',
          location: 'zone-a',
          temperature: 95.4,
          pressure: 101.2,
          vibration: 0.02
        })
      });
      const telBody = await telRes.json();
      assert(telRes.status === 201, 'REST telemetry ingested (201)');

      await flushPendingAlerts();
      await wait(50);

      const persistedRestAlert = await Alert.findOne({
        graphId: 'test-phase3-live-rule',
        telemetryId: String(telBody.data.id)
      }).lean();

      assert(persistedRestAlert !== null, 'Alert persisted in MongoDB from REST telemetry');
      assert(persistedRestAlert.severity === 'critical', 'Alert inherited severity "critical" from action node');
      assert(persistedRestAlert.triggeredValue === 95.4, 'Alert captured triggeredValue=95.4');
      assert(persistedRestAlert.threshold === 80, 'Alert captured threshold=80');

      assert(receivedWsAlerts.length === 1, 'Connected Socket.IO client received alert:new event');
      assert(receivedWsAlerts[0].data.id === String(persistedRestAlert._id), 'alert:new payload includes alert ID');
      assert(receivedWsAlerts[0].data.graphId === 'test-phase3-live-rule', 'alert:new payload includes graphId');
      assert(receivedWsAlerts[0].data.deviceId === 'test-phase3-dev-live', 'alert:new payload includes deviceId');
      assert(receivedWsAlerts[0].data.severity === 'critical', 'alert:new payload includes severity');
      assert(Boolean(receivedWsAlerts[0].data.timestamp), 'alert:new payload includes timestamp');

      // Duplicate emitAlert guard check
      const dupEmitResult = emitAlert(persistedRestAlert);
      await wait(30);
      assert(dupEmitResult === false && receivedWsAlerts.length === 1, 'Duplicate alert:new broadcast prevented');

      // Also ingest breaching telemetry via Socket.IO telemetry:send
      const wsAck = await new Promise((resolve) => {
        client.emit('telemetry:send', {
          deviceId: 'test-phase3-dev-live',
          deviceType: 'temp-sensor',
          location: 'zone-a',
          temperature: 99.1,
          pressure: 101.0,
          vibration: 0.03
        }, resolve);
      });
      assert(wsAck.status === 'success', 'Socket.IO telemetry:send succeeded');
      await flushPendingAlerts();
      await wait(50);

      const persistedWsAlert = await Alert.findOne({
        graphId: 'test-phase3-live-rule',
        telemetryId: String(wsAck.data.id)
      }).lean();
      assert(persistedWsAlert !== null, 'Alert persisted in MongoDB from Socket.IO telemetry:send');
      assert(receivedWsAlerts.length === 2, 'Socket.IO alert:new fired for WS-ingested telemetry as well');

      // Cleanly disconnect client & verify emitAlert does not throw when disconnected
      client.disconnect();
      await wait(30);
      const emittedAfterDisconnect = emitAlert({
        _id: new mongoose.Types.ObjectId(),
        graphId: 'test-phase3-live-rule',
        ruleName: 'Test',
        deviceId: 'd1',
        severity: 'info',
        message: 'Safe with 0 clients',
        status: 'open',
        triggeredValue: 50,
        threshold: 40
      });
      assert(emittedAfterDisconnect === true, 'emitAlert handles zero connected clients safely');
    }

    // ----------------------------------------------------
    // 4. Alert generation after startup hydration
    // ----------------------------------------------------
    console.log('\nTest 4: Alert generation after startup hydration');
    {
      clearRegistry();
      await Rule.create({
        ...makeRulePayload('test-phase3-hydrated-rule', {
          scope: { deviceId: 'test-phase3-dev-hydr', deviceType: 'all', location: 'all' }
        }),
        active: true
      });

      const hydrSummary = await hydrateRules({ filter: { graphId: 'test-phase3-hydrated-rule', active: true } });
      assert(hydrSummary.activated === 1, 'Hydrated active rule from MongoDB');

      const telId = new mongoose.Types.ObjectId();
      publishTelemetry({
        _id: telId,
        timestamp: new Date(),
        metadata: { deviceId: 'test-phase3-dev-hydr', deviceType: 'temp-sensor', location: 'zone-h' },
        temperature: 88.5,
        pressure: 100.5,
        vibration: 0.02
      });

      await flushPendingAlerts();
      const hydrAlert = await Alert.findOne({
        graphId: 'test-phase3-hydrated-rule',
        telemetryId: String(telId)
      }).lean();
      assert(hydrAlert !== null && hydrAlert.triggeredValue === 88.5, 'Hydrated rule persisted alert to MongoDB');
    }

    // ----------------------------------------------------
    // 5, 6, 7, 8, 9, 10. Alert REST APIs & State Transitions
    // ----------------------------------------------------
    console.log('\nTest 5-10: Alert REST APIs, filtering, pagination, ack, resolve & invalid IDs');
    {
      const olderTime = new Date('2026-11-01T10:00:00.000Z');
      const newerTime = new Date('2026-11-02T10:00:00.000Z');

      const a1 = await Alert.create({
        graphId: 'test-phase3-api-g1',
        ruleName: 'API Rule 1',
        deviceId: 'test-phase3-api-d1',
        deviceType: 'temp',
        location: 'loc-1',
        severity: 'info',
        message: 'Info alert',
        triggeredValue: 55,
        threshold: 50,
        telemetryId: 'tel-api-1',
        createdAt: olderTime,
        updatedAt: olderTime
      });
      const a2 = await Alert.create({
        graphId: 'test-phase3-api-g2',
        ruleName: 'API Rule 2',
        deviceId: 'test-phase3-api-d2',
        deviceType: 'temp',
        location: 'loc-2',
        severity: 'warning',
        message: 'Warning alert',
        triggeredValue: 85,
        threshold: 80,
        telemetryId: 'tel-api-2',
        createdAt: newerTime,
        updatedAt: newerTime
      });
      createdAlertIds.push(a1._id, a2._id);

      // GET /api/alerts (pagination + filter + sort)
      const resList = await fetch(`${baseUrl}/api/alerts?graphId=test-phase3-api-g1&severity=info&status=open&page=1&limit=10`);
      const bodyList = await resList.json();
      assert(resList.status === 200 && bodyList.data.length === 1 && bodyList.data[0]._id === String(a1._id), 'GET /api/alerts filters by graphId, severity & status');

      const resDate = await fetch(`${baseUrl}/api/alerts?deviceId=test-phase3-api-d2&from=2026-11-01T12:00:00Z&to=2026-11-03T00:00:00Z&sort=oldest`);
      const bodyDate = await resDate.json();
      assert(resDate.status === 200 && bodyDate.data.length === 1 && bodyDate.data[0]._id === String(a2._id), 'GET /api/alerts filters by deviceId & date range');

      const resBadFilter = await fetch(`${baseUrl}/api/alerts?severity=bogus`);
      assert(resBadFilter.status === 400, 'GET /api/alerts rejects invalid severity filter (400)');

      // GET /api/alerts/:id
      const resSingle = await fetch(`${baseUrl}/api/alerts/${a1._id}`);
      const bodySingle = await resSingle.json();
      assert(resSingle.status === 200 && bodySingle.data._id === String(a1._id), 'GET /api/alerts/:id returns single alert');

      const resNotFound = await fetch(`${baseUrl}/api/alerts/${new mongoose.Types.ObjectId()}`);
      assert(resNotFound.status === 404, 'GET /api/alerts/:id returns 404 for nonexistent alert');

      // Invalid alert IDs
      const resInvalidGet = await fetch(`${baseUrl}/api/alerts/not-an-object-id`);
      const resInvalidAck = await fetch(`${baseUrl}/api/alerts/bad-id/acknowledge`, { method: 'PATCH' });
      const resInvalidRes = await fetch(`${baseUrl}/api/alerts/bad-id/resolve`, { method: 'PATCH' });
      assert(resInvalidGet.status === 400 && resInvalidAck.status === 400 && resInvalidRes.status === 400, 'Invalid alert IDs return HTTP 400');

      // Acknowledge alert
      const resAck = await fetch(`${baseUrl}/api/alerts/${a1._id}/acknowledge`, { method: 'PATCH' });
      const bodyAck = await resAck.json();
      assert(resAck.status === 200 && bodyAck.data.status === 'acknowledged' && Boolean(bodyAck.data.acknowledgedAt), 'PATCH /acknowledge transitions open -> acknowledged with timestamp');

      // Double acknowledge rejected (409)
      const resAckDup = await fetch(`${baseUrl}/api/alerts/${a1._id}/acknowledge`, { method: 'PATCH' });
      assert(resAckDup.status === 409, 'Double acknowledge rejected with HTTP 409');

      // Resolve alert preserving acknowledgedAt
      const resResolve = await fetch(`${baseUrl}/api/alerts/${a1._id}/resolve`, { method: 'PATCH' });
      const bodyResolve = await resResolve.json();
      assert(resResolve.status === 200 && bodyResolve.data.status === 'resolved' && Boolean(bodyResolve.data.resolvedAt), 'PATCH /resolve transitions to resolved with timestamp');
      assert(bodyResolve.data.acknowledgedAt === bodyAck.data.acknowledgedAt, 'PATCH /resolve preserves acknowledgedAt history');

      // Acknowledge after resolve rejected (409) and double resolve rejected (409)
      const resAckResolved = await fetch(`${baseUrl}/api/alerts/${a1._id}/acknowledge`, { method: 'PATCH' });
      const resResolveDup = await fetch(`${baseUrl}/api/alerts/${a1._id}/resolve`, { method: 'PATCH' });
      assert(resAckResolved.status === 409 && resResolveDup.status === 409, 'Invalid transitions on resolved alert return HTTP 409');
    }

    // ----------------------------------------------------
    // 11. Duplicate alert prevention
    // ----------------------------------------------------
    console.log('\nTest 11: Duplicate alert prevention');
    {
      const ruleObj = makeRulePayload('test-phase3-dedupe');
      const telId = new mongoose.Types.ObjectId();
      const resultObj = {
        _id: telId,
        metadata: { deviceId: 'test-phase3-d-dedupe', deviceType: 't', location: 'l' },
        temperature: 92,
        alert: true,
        threshold: 80,
        severity: 'warning',
        message: 'Overheat'
      };

      const first = await handleRuleAlert(ruleObj, resultObj);
      const second = await handleRuleAlert(ruleObj, resultObj);
      const count = await Alert.countDocuments({ graphId: 'test-phase3-dedupe', telemetryId: String(telId) });

      assert(first.alert !== null && first.deduplicated === false, 'First alert persisted');
      assert(second.alert === null && second.deduplicated === true, 'Duplicate (graphId, telemetryId) alert deduplicated');
      assert(count === 1, 'Exactly 1 alert exists in MongoDB');
    }

    // ----------------------------------------------------
    // 12, 13, 14, 16. Webhook delivery, retries, failure & logs
    // ----------------------------------------------------
    console.log('\nTest 12-14 & 16: Mocked Webhook delivery, exponential backoff retries & delivery logs');
    {
      const alertDoc = await Alert.create({
        graphId: 'test-phase3-webhook-test',
        ruleName: 'Webhook Test Rule',
        deviceId: 'test-phase3-wh-dev',
        deviceType: 'temp',
        location: 'plant-wh',
        severity: 'critical',
        message: 'Webhook trigger',
        triggeredValue: 105,
        threshold: 90,
        telemetryId: `tel-wh-${Date.now()}`
      });
      createdAlertIds.push(alertDoc._id);

      // 12. Immediate success + token query stripped from logs
      let capturedBody = null;
      const okRes = await sendWebhookNotifications(alertDoc, {
        webhookUrls: ['https://hooks.trusted.local/alerts?token=supersecret123'],
        httpClient: async (url, { body }) => {
          capturedBody = body;
          return { ok: true, status: 200 };
        }
      });
      assert(okRes.succeeded === 1 && okRes.failed === 0, 'Mocked webhook delivery succeeds');
      assert(capturedBody && capturedBody.alertId === String(alertDoc._id) && capturedBody.severity === 'critical', 'Webhook sends expected JSON payload');

      // 13. Retry with exponential backoff (503 -> 503 -> 200)
      let attemptCalls = 0;
      const recordedDelays = [];
      const retryRes = await sendWebhookNotifications(alertDoc, {
        webhookUrls: ['https://hooks.retry.local/ingest'],
        maxRetries: 3,
        baseBackoffMs: 100,
        sleepFn: async (ms) => { recordedDelays.push(ms); },
        httpClient: async () => {
          attemptCalls += 1;
          if (attemptCalls < 3) return { ok: false, status: 503 };
          return { ok: true, status: 202 };
        }
      });
      assert(retryRes.succeeded === 1 && retryRes.results[0].attempts === 3, 'Webhook succeeds on 3rd attempt after two 503s');
      assert(JSON.stringify(recordedDelays) === JSON.stringify([100, 200]), 'Exponential backoff delays recorded as [100, 200]');

      // 14. Exhausted failure + untrusted URL rejection
      const failRes = await sendWebhookNotifications(alertDoc, {
        webhookUrls: ['https://hooks.down.local/ingest', 'ftp://insecure.local/bad'],
        maxRetries: 1,
        baseBackoffMs: 50,
        sleepFn: async () => {},
        httpClient: async () => {
          throw new Error('ECONNREFUSED Bearer top_secret_token_abc');
        }
      });
      assert(failRes.succeeded === 0 && failRes.failed === 2, 'Webhook failure and untrusted protocol rejected cleanly');

      // 16. Verify NotificationDeliveryLogs
      const logs = await getLogsByAlertId(alertDoc._id);
      assert(logs.length >= 6, 'All webhook attempts recorded in NotificationLog');
      assert(logs.every((l) => !String(l.destination).includes('supersecret123')), 'Webhook query tokens stripped from destination logs');
      assert(logs.every((l) => !String(l.errorMessage || '').includes('top_secret_token_abc')), 'Bearer secrets redacted from error logs');
    }

    // ----------------------------------------------------
    // 15. Mock SMS provider & retry handling
    // ----------------------------------------------------
    console.log('\nTest 15: Mock SMS provider & retry handling');
    {
      const alertSms = await Alert.create({
        graphId: 'test-phase3-sms-test',
        ruleName: 'SMS Test Rule',
        deviceId: 'test-phase3-sms-dev',
        deviceType: 'temp',
        location: 'plant-sms',
        severity: 'warning',
        message: 'SMS alert',
        triggeredValue: 86,
        threshold: 80,
        telemetryId: `tel-sms-${Date.now()}`
      });
      createdAlertIds.push(alertSms._id);

      const mockProvider = new MockSmsProvider();
      let smsAttempts = 0;
      const flakyProvider = {
        async send(payload) {
          smsAttempts += 1;
          if (smsAttempts === 1) throw new Error('Simulated SMS gateway hiccup');
          return mockProvider.send(payload);
        }
      };

      const smsRes = await sendSmsNotifications(alertSms, {
        enabled: true,
        recipients: ['+15551234567'],
        provider: flakyProvider,
        maxRetries: 2,
        baseBackoffMs: 10,
        sleepFn: async () => {}
      });

      assert(smsRes.succeeded === 1 && smsRes.results[0].attempts === 2, 'Mock SMS provider retried transient failure and delivered');
      assert(mockProvider.sentMessages.length === 1 && mockProvider.sentMessages[0].to === '***-***-4567', 'Mock SMS masked recipient phone number');

      const smsLogs = await getLogsByAlertId(alertSms._id);
      assert(smsLogs.length === 2 && smsLogs[0].status === 'retrying' && smsLogs[1].status === 'success', 'SMS retry and success logged in NotificationLog');
    }

    // ----------------------------------------------------
    // 18. Failure isolation between multiple rules
    // ----------------------------------------------------
    console.log('\nTest 18: Failure isolation between multiple rules');
    {
      clearRegistry();
      await Rule.create([
        makeRulePayload('test-phase3-iso-bad', {
          scope: { deviceId: 'test-phase3-iso-dev', deviceType: 'all', location: 'all' }
        }),
        makeRulePayload('test-phase3-iso-good', {
          scope: { deviceId: 'test-phase3-iso-dev', deviceType: 'all', location: 'all' }
        })
      ]);

      await fetch(`${baseUrl}/api/rules/test-phase3-iso-bad/activate`, { method: 'PATCH' });
      await fetch(`${baseUrl}/api/rules/test-phase3-iso-good/activate`, { method: 'PATCH' });

      // Simulate Alert.create failing ONLY for test-phase3-iso-bad
      const origCreate = Alert.create.bind(Alert);
      Alert.create = async function (doc, ...rest) {
        if (doc && doc.graphId === 'test-phase3-iso-bad') {
          throw new Error('Simulated DB write error for bad rule alert');
        }
        return origCreate(doc, ...rest);
      };

      try {
        const telId = new mongoose.Types.ObjectId();
        publishTelemetry({
          _id: telId,
          timestamp: new Date(),
          metadata: { deviceId: 'test-phase3-iso-dev', deviceType: 'temp', location: 'zone-iso' },
          temperature: 94,
          pressure: 101,
          vibration: 0.02
        });

        await flushPendingAlerts();

        const goodAlert = await Alert.findOne({ graphId: 'test-phase3-iso-good', telemetryId: String(telId) }).lean();
        const badAlert = await Alert.findOne({ graphId: 'test-phase3-iso-bad', telemetryId: String(telId) }).lean();
        assert(goodAlert !== null && badAlert === null, 'Peer healthy rule generated & saved alert despite bad rule alert DB failure');
        assert(getActiveRuleCount() === 2, 'Both rule subscriptions remained intact despite isolated alert persistence error');
      } finally {
        Alert.create = origCreate;
      }
    }
  } finally {
    console.log('\n--- Cleanup ---');
    await flushPendingAlerts();
    const alertDocs = await Alert.find({ graphId: { $regex: /^test-phase3-/ } }).select('_id').lean();
    const allAlertIds = [...new Set([...createdAlertIds.map(String), ...alertDocs.map((d) => String(d._id))])];
    if (allAlertIds.length > 0) {
      await NotificationLog.deleteMany({ alertId: { $in: allAlertIds } });
    }
    await cleanTestData();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    console.log('  Test alerts, logs, rules, and telemetry cleaned up.');
  }

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch(async (err) => {
  console.error('Unhandled Phase 3 test error:', err);
  try {
    await flushPendingAlerts();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
