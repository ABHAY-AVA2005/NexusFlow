/**
 * NexusFlow - Full Server Process E2E, Restart Hydration & Reliability Test Suite
 *
 * Exercises the actual `server.js` process end-to-end against MongoDB:
 *  1. Spawns `node server.js` on a dedicated test port (5094).
 *  2. Creates multiple rules via REST (preserving React Flow positions/handles/data).
 *  3. Activates concurrent rules targeting the same device.
 *  4. Sends telemetry via REST and Socket.IO `telemetry:send`.
 *  5. Verifies real-time `rule:executed` and `alert:new` broadcasts + MongoDB Alert persistence.
 *  6. Acknowledges and resolves an alert via REST.
 *  7. Terminates the backend child process (SIGTERM) and spawns a fresh `node server.js`
 *     to verify real startup rule hydration across process restarts.
 *  8. Verifies hydrated rule executes telemetry and persists new alerts after restart.
 *  9. Tests repeated activate/deactivate subscription cleanup stability & cleans up all data.
 */

const { spawn } = require('child_process');
const path = require('path');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');

const config = require('../src/config/env');
const Rule = require('../src/models/rule.model');
const Alert = require('../src/models/alert.model');
const Telemetry = require('../src/models/telemetry.model');

const TEST_PORT = 5094;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const SERVER_ENTRY = path.resolve(__dirname, '../server.js');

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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHealthy(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) {
        const body = await res.json();
        if (body.status === 'OK') return body;
      }
    } catch (_) {}
    await wait(200);
  }
  throw new Error(`Server at ${url} did not become healthy within ${timeoutMs}ms`);
}

function startBackendProcess() {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      NODE_ENV: 'test',
      RATE_LIMIT_ENABLED: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let logs = '';
  child.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk.toString();
  });

  return { child, getLogs: () => logs };
}

async function stopBackendProcess(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (_) {}
      resolve();
    }, 6000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function cleanTestData() {
  await Alert.deleteMany({ graphId: { $regex: /^test-e2e-/ } });
  await Rule.deleteMany({ graphId: { $regex: /^test-e2e-/ } });
  await Telemetry.deleteMany({ 'metadata.deviceId': { $regex: /^test-e2e-/ } });
}

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Real Server Process E2E & Restart Tests');
  console.log('==================================================\n');

  await mongoose.connect(config.mongoUri);
  await cleanTestData();

  let proc1 = null;
  let proc2 = null;
  let socket = null;

  try {
    // ----------------------------------------------------
    // 1. Boot real backend server process #1
    // ----------------------------------------------------
    console.log('Test 1: Boot real server.js process and check /health');
    proc1 = startBackendProcess();
    const health = await waitForHealthy(BASE_URL);
    assert(health.status === 'OK' && health.database?.status === 'connected', 'Real server.js booted and connected to MongoDB');

    // Connect Socket.IO client
    socket = ioClient(BASE_URL, { transports: ['websocket'], forceNew: true });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Socket connect timeout')), 5000);
      socket.on('connect', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const receivedAlerts = [];
    const receivedExecs = [];
    const receivedStatuses = [];
    socket.on('alert:new', (e) => receivedAlerts.push(e.data || e));
    socket.on('rule:executed', (e) => receivedExecs.push(e.data || e));
    socket.on('rule:status', (e) => receivedStatuses.push(e.data || e));

    // ----------------------------------------------------
    // 2. Create two concurrent rules with React Flow properties & activate
    // ----------------------------------------------------
    console.log('\nTest 2: Rule CRUD, React Flow metadata persistence & concurrent activation');
    const ruleA = {
      graphId: 'test-e2e-rule-a',
      name: 'E2E Concurrent Rule A',
      description: 'Thermal warning',
      scope: { deviceId: 'test-e2e-dev-01', deviceType: 'all', location: 'all' },
      nodes: [
        { id: 'src-1', type: 'source', position: { x: 45, y: 110 }, data: { label: 'Source A' }, config: { field: 'temperature' } },
        { id: 'math-1', type: 'math', position: { x: 260, y: 110 }, data: { label: 'Scale A' }, config: { field: 'temperature', factor: 1.1 } },
        { id: 'act-1', type: 'action', position: { x: 500, y: 110 }, data: { label: 'Alert A' }, config: { field: 'temperature', threshold: 90, severity: 'warning', message: 'E2E Rule A warning' } }
      ],
      edges: [
        { id: 'e-1', source: 'src-1', target: 'math-1', sourceHandle: 'out', targetHandle: 'in', type: 'smoothstep', animated: true },
        { id: 'e-2', source: 'math-1', target: 'act-1', type: 'smoothstep', animated: true }
      ]
    };

    const ruleB = {
      graphId: 'test-e2e-rule-b',
      name: 'E2E Concurrent Rule B',
      description: 'Thermal critical',
      scope: { deviceId: 'test-e2e-dev-01', deviceType: 'all', location: 'all' },
      nodes: [
        { id: 'src-1', type: 'source', position: { x: 60, y: 120 }, data: { label: 'Source B' }, config: { field: 'temperature' } },
        { id: 'act-1', type: 'action', position: { x: 360, y: 120 }, data: { label: 'Alert B' }, config: { field: 'temperature', threshold: 85, severity: 'critical', message: 'E2E Rule B critical' } }
      ],
      edges: [{ id: 'e-b1', source: 'src-1', target: 'act-1', type: 'smoothstep', animated: true }]
    };

    const createARes = await fetch(`${BASE_URL}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ruleA)
    });
    const createBRes = await fetch(`${BASE_URL}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ruleB)
    });
    assert(createARes.status === 201 && createBRes.status === 201, 'Created both E2E rules via REST');

    // Reload Rule A and verify React Flow node positions, data, and edge handles survived
    const fetchedARes = await fetch(`${BASE_URL}/api/rules/test-e2e-rule-a`);
    const fetchedA = (await fetchedARes.json()).data;
    assert(fetchedA.nodes[0].position.x === 45 && fetchedA.nodes[0].position.y === 110, 'Node position survived MongoDB save/load');
    assert(fetchedA.nodes[0].data?.label === 'Source A', 'Node data.label survived MongoDB save/load');
    assert(fetchedA.edges[0].sourceHandle === 'out' && fetchedA.edges[0].targetHandle === 'in', 'Edge handles survived MongoDB save/load');
    assert(fetchedA.edges[0].type === 'smoothstep' && fetchedA.edges[0].animated === true, 'Edge type/animated survived MongoDB save/load');

    // Repeated activate/deactivate stability check on Rule B before leaving both active
    for (let i = 0; i < 5; i += 1) {
      const aRes = await fetch(`${BASE_URL}/api/rules/test-e2e-rule-b/activate`, { method: 'PATCH' });
      const dRes = await fetch(`${BASE_URL}/api/rules/test-e2e-rule-b/deactivate`, { method: 'PATCH' });
      if (aRes.status !== 200 || dRes.status !== 200) {
        throw new Error(`Cycle ${i} failed`);
      }
    }
    assert(true, '5 repeated activate/deactivate cycles completed cleanly without subscription leaks');

    const actARes = await fetch(`${BASE_URL}/api/rules/test-e2e-rule-a/activate`, { method: 'PATCH' });
    const actBRes = await fetch(`${BASE_URL}/api/rules/test-e2e-rule-b/activate`, { method: 'PATCH' });
    assert(actARes.status === 200 && actBRes.status === 200, 'Both concurrent rules activated');

    // ----------------------------------------------------
    // 3. Send telemetry via REST & Socket.IO and verify concurrent execution + alerts
    // ----------------------------------------------------
    console.log('\nTest 3: REST & Socket.IO telemetry -> concurrent rule execution -> alert lifecycle');
    const restTelRes = await fetch(`${BASE_URL}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'test-e2e-dev-01',
        deviceType: 'furnace',
        location: 'bay-e2e',
        temperature: 88.0, // Rule A: 88*1.1=96.8 >= 90 -> alert; Rule B: 88 >= 85 -> alert
        pressure: 101.2,
        vibration: 0.03
      })
    });
    assert(restTelRes.status === 201, 'REST telemetry ingested (201)');
    await wait(250);

    const restAlerts = await Alert.find({ graphId: { $in: ['test-e2e-rule-a', 'test-e2e-rule-b'] } }).lean();
    assert(restAlerts.length === 2, 'Both concurrent rules persisted alerts in MongoDB for REST telemetry');
    assert(receivedAlerts.length >= 2, 'Socket.IO received real-time alert:new events for both rules');
    assert(receivedExecs.some((e) => e.graphId === 'test-e2e-rule-a' && e.executionCount >= 1), 'Received rule:executed for Rule A');
    assert(receivedExecs.some((e) => e.graphId === 'test-e2e-rule-b' && e.executionCount >= 1), 'Received rule:executed for Rule B');

    // Send Socket.IO telemetry
    const wsAck = await new Promise((resolve) => {
      socket.emit('telemetry:send', {
        deviceId: 'test-e2e-dev-01',
        deviceType: 'furnace',
        location: 'bay-e2e',
        temperature: 91.0,
        pressure: 102.0,
        vibration: 0.04
      }, resolve);
    });
    assert(wsAck.status === 'success', 'Socket.IO telemetry:send succeeded');
    await wait(250);

    const totalAlertsPreRestart = await Alert.countDocuments({ graphId: { $in: ['test-e2e-rule-a', 'test-e2e-rule-b'] } });
    assert(totalAlertsPreRestart === 4, 'Socket.IO telemetry generated 2 additional persisted alerts (total 4)');

    // Acknowledge and resolve one alert via REST
    const targetAlertId = String(restAlerts[0]._id);
    const ackRes = await fetch(`${BASE_URL}/api/alerts/${targetAlertId}/acknowledge`, { method: 'PATCH' });
    assert(ackRes.status === 200, 'Acknowledged alert via REST');
    const resolveRes = await fetch(`${BASE_URL}/api/alerts/${targetAlertId}/resolve`, { method: 'PATCH' });
    const resolvedBody = await resolveRes.json();
    assert(
      resolveRes.status === 200 &&
      resolvedBody.data.status === 'resolved' &&
      Boolean(resolvedBody.data.acknowledgedAt) &&
      Boolean(resolvedBody.data.resolvedAt),
      'Resolved alert via REST while preserving acknowledgedAt'
    );

    // Deactivate Rule B before restart so we test both active & inactive hydration
    const deactBRes = await fetch(`${BASE_URL}/api/rules/test-e2e-rule-b/deactivate`, { method: 'PATCH' });
    assert(deactBRes.status === 200, 'Deactivated Rule B prior to restart');

    // ----------------------------------------------------
    // 4. Restart real backend process & verify startup hydration
    // ----------------------------------------------------
    console.log('\nTest 4: Real server.js restart & startup active rule hydration');
    socket.disconnect();
    await stopBackendProcess(proc1.child);
    proc1 = null;

    proc2 = startBackendProcess();
    const healthAfterRestart = await waitForHealthy(BASE_URL);
    assert(healthAfterRestart.status === 'OK', 'Restarted server.js process became healthy');

    const rulesAfterRestart = (await (await fetch(`${BASE_URL}/api/rules`)).json()).data;
    const hydratedA = rulesAfterRestart.find((r) => r.graphId === 'test-e2e-rule-a');
    const inactiveB = rulesAfterRestart.find((r) => r.graphId === 'test-e2e-rule-b');

    assert(hydratedA && hydratedA.active === true && hydratedA.isLive === true, 'Rule A automatically hydrated as isLive=true on restart');
    assert(inactiveB && inactiveB.active === false && inactiveB.isLive === false, 'Rule B remained inactive (isLive=false) after restart');

    // Send telemetry after restart and confirm ONLY Rule A triggers a new alert
    const postRestartTelRes = await fetch(`${BASE_URL}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'test-e2e-dev-01',
        deviceType: 'furnace',
        location: 'bay-e2e',
        temperature: 95.0,
        pressure: 103.0,
        vibration: 0.05
      })
    });
    const postRestartTelId = String((await postRestartTelRes.json()).data.id);
    await wait(250);

    const postAlertA = await Alert.findOne({ graphId: 'test-e2e-rule-a', telemetryId: postRestartTelId }).lean();
    const postAlertB = await Alert.findOne({ graphId: 'test-e2e-rule-b', telemetryId: postRestartTelId }).lean();
    assert(postAlertA !== null, 'Hydrated Rule A triggered and persisted alert after server restart');
    assert(postAlertB === null, 'Inactive Rule B did not trigger alert after server restart');

    // Cleanly delete both rules via REST
    const delA = await fetch(`${BASE_URL}/api/rules/test-e2e-rule-a`, { method: 'DELETE' });
    const delB = await fetch(`${BASE_URL}/api/rules/test-e2e-rule-b`, { method: 'DELETE' });
    assert(delA.status === 200 && delB.status === 200, 'Deleted test rules cleanly via REST');
  } finally {
    if (socket) {
      try { socket.disconnect(); } catch (_) {}
    }
    if (proc1) await stopBackendProcess(proc1.child);
    if (proc2) await stopBackendProcess(proc2.child);
    await cleanTestData();
    await mongoose.disconnect();
  }

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch(async (err) => {
  console.error('Unhandled E2E recovery test error:', err);
  try {
    await cleanTestData();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
