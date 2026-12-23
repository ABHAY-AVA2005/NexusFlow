/**
 * NexusFlow - Rule Socket.IO Events Integration Test Suite
 *
 * Verifies real-time Socket.IO broadcasts for visual rule execution and lifecycle:
 * 1. rule:status on rule creation, update, activation, deactivation, and deletion
 * 2. rule:executed on telemetry evaluation (non-alerting and alerting records)
 * 3. Accurate graphId, executionCount, alertCount, active, isLive, and alertTriggered fields
 * 4. Post-deactivation silence (no rule:executed emitted after deactivation)
 * 5. Safe no-op guards on emitRuleExecution / emitRuleStatus when invalid or uninitialized
 *
 * Execution:
 *   node tests/ruleSocketEvents.test.js
 */

const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');

const config = require('../src/config/env');
const initDb = require('../src/config/initDb');
const Alert = require('../src/models/alert.model');
const Rule = require('../src/models/rule.model');
const Telemetry = require('../src/models/telemetry.model');

const telemetryRoutes = require('../src/routes/telemetry.routes');
const ruleRoutes = require('../src/routes/rule.routes');
const { errorHandler } = require('../src/middleware/errorHandler');

const {
  initializeSocket,
  emitRuleExecution,
  emitRuleStatus,
  clearSocketState
} = require('../src/services/socketManager');
const { clearRegistry } = require('../src/services/liveRuleRegistry.service');
const { flushPendingAlerts } = require('../src/services/alert.service');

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

const TEST_GRAPH_ID = 'test-ws-rule-events-01';
const TEST_DEVICE_ID = 'test-ws-rule-dev-01';

async function cleanTestData() {
  clearRegistry();
  clearSocketState();
  await Alert.deleteMany({ graphId: { $regex: /^test-ws-rule-/ } });
  await Rule.deleteMany({ graphId: { $regex: /^test-ws-rule-/ } });
  await Telemetry.deleteMany({ 'metadata.deviceId': { $regex: /^test-ws-rule-/ } });
}

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Rule Socket.IO Events Tests');
  console.log('==================================================\n');

  await mongoose.connect(config.mongoUri);
  await initDb();
  await cleanTestData();

  const app = express();
  app.use(express.json({ limit: config.jsonBodyLimit }));
  app.use('/api/telemetry', telemetryRoutes);
  app.use('/api/rules', ruleRoutes);
  app.use(errorHandler);

  const server = http.createServer(app);
  const io = initializeSocket(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  let client;

  try {
    client = ioClient(baseUrl, { transports: ['websocket'], forceNew: true });
    await new Promise((resolve) => client.on('connect', resolve));

    const statusEvents = [];
    const executionEvents = [];
    client.on('rule:status', (payload) => statusEvents.push(payload));
    client.on('rule:executed', (payload) => executionEvents.push(payload));

    // ----------------------------------------------------
    // Test 1: rule:status on create & update
    // ----------------------------------------------------
    console.log('Test 1: rule:status on rule create and update');
    const createRes = await fetch(`${baseUrl}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        graphId: TEST_GRAPH_ID,
        name: 'WS Rule Events Test',
        description: 'Verifies rule:executed and rule:status events',
        scope: { deviceId: TEST_DEVICE_ID, deviceType: 'all', location: 'all' },
        nodes: [
          { id: 'src-1', type: 'source', config: { field: 'temperature' } },
          { id: 'act-1', type: 'action', config: { field: 'temperature', threshold: 80, severity: 'critical', message: 'Overheat WS test' } }
        ],
        edges: [{ source: 'src-1', target: 'act-1' }]
      })
    });
    assert(createRes.status === 201, 'Rule created via POST /api/rules (201)');
    await wait(50);

    assert(statusEvents.length === 1, 'Received rule:status event after create');
    assert(statusEvents[0]?.data?.graphId === TEST_GRAPH_ID, 'Create event contains matching graphId');
    assert(statusEvents[0]?.data?.event === 'created', 'Create event has event="created"');
    assert(statusEvents[0]?.data?.active === false && statusEvents[0]?.data?.isLive === false, 'Created rule status is inactive');

    const updateRes = await fetch(`${baseUrl}/api/rules/${TEST_GRAPH_ID}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'WS Rule Events Updated' })
    });
    assert(updateRes.status === 200, 'Rule updated via PUT /api/rules/:graphId (200)');
    await wait(50);

    assert(statusEvents.length === 2, 'Received rule:status event after update');
    assert(statusEvents[1]?.data?.event === 'updated', 'Update event has event="updated"');
    assert(statusEvents[1]?.data?.name === 'WS Rule Events Updated', 'Update event reflects new rule name');

    // ----------------------------------------------------
    // Test 2: rule:status on activation
    // ----------------------------------------------------
    console.log('\nTest 2: rule:status on rule activation');
    const actRes = await fetch(`${baseUrl}/api/rules/${TEST_GRAPH_ID}/activate`, {
      method: 'PATCH'
    });
    assert(actRes.status === 200, 'Rule activated via PATCH /api/rules/:graphId/activate (200)');
    await wait(50);

    assert(statusEvents.length === 3, 'Received rule:status event after activation');
    assert(statusEvents[2]?.data?.graphId === TEST_GRAPH_ID, 'Activation event contains matching graphId');
    assert(statusEvents[2]?.data?.event === 'activated', 'Activation event has event="activated"');
    assert(statusEvents[2]?.data?.active === true && statusEvents[2]?.data?.isLive === true, 'Activated rule status is live');
    assert(statusEvents[2]?.data?.runtime?.executionCount === 0, 'Activation runtime starts with executionCount=0');
    assert(statusEvents[2]?.data?.runtime?.alertCount === 0, 'Activation runtime starts with alertCount=0');

    // ----------------------------------------------------
    // Test 3: rule:executed on non-alerting & alerting telemetry
    // ----------------------------------------------------
    console.log('\nTest 3: rule:executed on telemetry evaluation');
    const telNormalRes = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: TEST_DEVICE_ID,
        deviceType: 'furnace',
        location: 'bay-1',
        temperature: 70.0,
        pressure: 100.5,
        vibration: 0.02
      })
    });
    assert(telNormalRes.status === 201, 'Normal telemetry ingested (201)');
    await wait(60);

    assert(executionEvents.length === 1, 'Received 1st rule:executed event for non-alerting telemetry');
    assert(executionEvents[0]?.data?.graphId === TEST_GRAPH_ID, '1st execution event matches graphId');
    assert(executionEvents[0]?.data?.executionCount === 1, '1st execution event reports executionCount=1');
    assert(executionEvents[0]?.data?.alertCount === 0, '1st execution event reports alertCount=0');
    assert(executionEvents[0]?.data?.alertTriggered === false, '1st execution event reports alertTriggered=false');

    const telAlertRes = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: TEST_DEVICE_ID,
        deviceType: 'furnace',
        location: 'bay-1',
        temperature: 95.5,
        pressure: 102.1,
        vibration: 0.05
      })
    });
    assert(telAlertRes.status === 201, 'Threshold-breaching telemetry ingested (201)');
    await flushPendingAlerts();
    await wait(60);

    assert(executionEvents.length === 2, 'Received 2nd rule:executed event for alerting telemetry');
    assert(executionEvents[1]?.data?.graphId === TEST_GRAPH_ID, '2nd execution event matches graphId');
    assert(executionEvents[1]?.data?.executionCount === 2, '2nd execution event reports executionCount=2');
    assert(executionEvents[1]?.data?.alertCount === 1, '2nd execution event reports alertCount=1');
    assert(executionEvents[1]?.data?.alertTriggered === true, '2nd execution event reports alertTriggered=true');
    assert(executionEvents[1]?.data?.active === true && executionEvents[1]?.data?.isLive === true, 'Execution event preserves live status');

    // ----------------------------------------------------
    // Test 4: rule:status on deactivation & post-deactivation silence
    // ----------------------------------------------------
    console.log('\nTest 4: rule:status on rule deactivation & post-deactivation silence');
    const deactRes = await fetch(`${baseUrl}/api/rules/${TEST_GRAPH_ID}/deactivate`, {
      method: 'PATCH'
    });
    assert(deactRes.status === 200, 'Rule deactivated via PATCH /api/rules/:graphId/deactivate (200)');
    await wait(50);

    assert(statusEvents.length === 4, 'Received rule:status event after deactivation');
    assert(statusEvents[3]?.data?.graphId === TEST_GRAPH_ID, 'Deactivation event matches graphId');
    assert(statusEvents[3]?.data?.event === 'deactivated', 'Deactivation event has event="deactivated"');
    assert(statusEvents[3]?.data?.active === false && statusEvents[3]?.data?.isLive === false, 'Deactivated rule status is inactive');
    assert(statusEvents[3]?.data?.runtime === null, 'Deactivation clears runtime payload');

    await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: TEST_DEVICE_ID,
        deviceType: 'furnace',
        location: 'bay-1',
        temperature: 110.0,
        pressure: 103.0,
        vibration: 0.06
      })
    });
    await wait(60);
    assert(executionEvents.length === 2, 'Deactivated rule does not emit rule:executed on new telemetry');

    // ----------------------------------------------------
    // Test 5: rule:status on deletion
    // ----------------------------------------------------
    console.log('\nTest 5: rule:status on rule deletion');
    const delRes = await fetch(`${baseUrl}/api/rules/${TEST_GRAPH_ID}`, {
      method: 'DELETE'
    });
    assert(delRes.status === 200, 'Rule deleted via DELETE /api/rules/:graphId (200)');
    await wait(50);

    assert(statusEvents.length === 5, 'Received rule:status event after deletion');
    assert(statusEvents[4]?.data?.graphId === TEST_GRAPH_ID, 'Deletion event matches graphId');
    assert(statusEvents[4]?.data?.event === 'deleted', 'Deletion event has event="deleted"');
    assert(statusEvents[4]?.data?.active === false && statusEvents[4]?.data?.isLive === false, 'Deleted rule status is inactive');

    // ----------------------------------------------------
    // Test 6: Safe helper guards
    // ----------------------------------------------------
    console.log('\nTest 6: Helper input and uninitialized IO guards');
    assert(emitRuleExecution(null) === false, 'emitRuleExecution rejects null safely');
    assert(emitRuleExecution({}) === false, 'emitRuleExecution rejects missing graphId safely');
    assert(emitRuleStatus(null) === false, 'emitRuleStatus rejects null safely');
    assert(emitRuleStatus({}) === false, 'emitRuleStatus rejects missing graphId safely');
  } finally {
    if (client) client.disconnect();
    await io.close();
    assert(emitRuleExecution({ graphId: 'noop-rule', executionCount: 1, alertCount: 0 }) === false, 'emitRuleExecution returns false when Socket.IO is closed');
    assert(emitRuleStatus({ graphId: 'noop-rule', event: 'updated' }) === false, 'emitRuleStatus returns false when Socket.IO is closed');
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
  console.error('Unhandled ruleSocketEvents test error:', err);
  try {
    await cleanTestData();
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  } catch (_) {}
  process.exit(1);
});
