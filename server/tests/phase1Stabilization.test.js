/**
 * Phase 1 Backend Stabilization Unit Test Suite
 *
 * Verifies:
 *  1. errorHandler.js (malformed JSON 400, CastError 400, ValidationError 400, status preservation)
 *  2. health.controller.js (HTTP 200 when readyState=1, HTTP 503 when disconnected)
 *  3. nodeOperators.js (rejects missing/empty config.field & bad numeric configs at compile time)
 *  4. rule.model.js (preserves React Flow node position/data & edge handles/type/animated + validation)
 *  5. socketManager.js (uses centralized config.clientUrl)
 *  6. initDb.js (creates Time-Series collection, handles existing collections safely, creates indexes)
 */

const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { of } = require('rxjs');

const config = require('../src/config/env');
const { errorHandler, notFoundHandler } = require('../src/middleware/errorHandler');
const { getHealthStatus } = require('../src/controllers/health.controller');
const { compileGraphToStream } = require('../src/compiler/graphCompiler');
const Rule = require('../src/models/rule.model');
const Alert = require('../src/models/alert.model');
const NotificationLog = require('../src/models/notificationLog.model');
const { initializeSocket } = require('../src/services/socketManager');
const initDb = require('../src/config/initDb');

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

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Phase 1 Stabilization Unit Tests');
  console.log('==================================================\n');

  // ----------------------------------------------------
  // 1. errorHandler.js
  // ----------------------------------------------------
  console.log('Test 1: errorHandler.js');
  {
    const app = express();
    app.use(express.json());
    app.post('/json', (req, res) => res.json({ ok: true }));
    app.get('/cast-error', (req, res, next) => {
      const err = new Error('Cast to ObjectId failed');
      err.name = 'CastError';
      err.path = 'scope';
      next(err);
    });
    app.get('/custom-409', (req, res, next) => {
      const err = new Error('Duplicate conflict');
      err.statusCode = 409;
      next(err);
    });
    app.get('/unhandled', (req, res, next) => next(new Error('Boom')));
    app.use(notFoundHandler);
    app.use(errorHandler);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const port = server.address().port;

    try {
      // Malformed JSON -> 400
      const resJson = await fetch(`http://127.0.0.1:${port}/json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad-json'
      });
      const bodyJson = await resJson.json();
      assert(resJson.status === 400, 'Malformed JSON returns HTTP 400');
      assert(bodyJson.status === 'error', 'Malformed JSON returns status: "error"');

      // CastError -> 400
      const resCast = await fetch(`http://127.0.0.1:${port}/cast-error`);
      const bodyCast = await resCast.json();
      assert(resCast.status === 400, 'Mongoose CastError returns HTTP 400');
      assert(bodyCast.message.includes('scope'), 'CastError message references invalid field path');

      // Preserved statusCode -> 409
      const res409 = await fetch(`http://127.0.0.1:${port}/custom-409`);
      assert(res409.status === 409, 'Preserves err.statusCode (409)');

      // Unhandled -> 500
      const res500 = await fetch(`http://127.0.0.1:${port}/unhandled`);
      assert(res500.status === 500, 'Unhandled error defaults to HTTP 500');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  // ----------------------------------------------------
  // 2. health.controller.js
  // ----------------------------------------------------
  console.log('\nTest 2: health.controller.js');
  {
    const descriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');

    const mockRes = () => {
      const out = { statusCode: null, body: null };
      return {
        status(code) { out.statusCode = code; return this; },
        json(payload) { out.body = payload; return out; },
        _out: out
      };
    };

    // Disconnected (readyState = 0)
    const res0 = mockRes();
    getHealthStatus({}, res0);
    assert(res0._out.statusCode === 503, 'Returns HTTP 503 when MongoDB is disconnected');
    assert(res0._out.body.status === 'ERROR', 'Status is ERROR when disconnected');
    assert(res0._out.body.database.status === 'disconnected', 'Database status is disconnected');

    // Connected (simulate readyState = 1)
    Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
    try {
      const res1 = mockRes();
      getHealthStatus({}, res1);
      assert(res1._out.statusCode === 200, 'Returns HTTP 200 when MongoDB is connected');
      assert(res1._out.body.status === 'OK', 'Status is OK when connected');
      assert(res1._out.body.database.status === 'connected', 'Database status is connected');
    } finally {
      if (descriptor) {
        Object.defineProperty(mongoose.connection, 'readyState', descriptor);
      } else {
        delete mongoose.connection.readyState;
      }
    }
  }

  // ----------------------------------------------------
  // 3. nodeOperators.js
  // ----------------------------------------------------
  console.log('\nTest 3: nodeOperators.js');
  {
    assertThrows(
      () => compileGraphToStream({
        nodes: [
          { id: 's1', type: 'source', config: {} },
          { id: 'm1', type: 'math', config: { factor: 2 } }
        ],
        edges: [{ source: 's1', target: 'm1' }]
      }, of({ temperature: 10 })),
      /requires a non-empty string config\.field/,
      'Rejects math node missing config.field at compile time'
    );

    assertThrows(
      () => compileGraphToStream({
        nodes: [
          { id: 's1', type: 'source', config: {} },
          { id: 'f1', type: 'filter', config: { field: '   ', minimum: 10 } }
        ],
        edges: [{ source: 's1', target: 'f1' }]
      }, of({ temperature: 10 })),
      /requires a non-empty string config\.field/,
      'Rejects filter node with blank config.field at compile time'
    );

    assertThrows(
      () => compileGraphToStream({
        nodes: [
          { id: 's1', type: 'source', config: {} },
          { id: 'a1', type: 'action', config: {} }
        ],
        edges: [{ source: 's1', target: 'a1' }]
      }, of({ temperature: 10 })),
      /requires a non-empty string config\.field/,
      'Rejects action node missing config.field at compile time'
    );

    assertThrows(
      () => compileGraphToStream({
        nodes: [
          { id: 's1', type: 'source', config: {} },
          { id: 'm1', type: 'math', config: { field: 'temperature', factor: null } }
        ],
        edges: [{ source: 's1', target: 'm1' }]
      }, of({ temperature: 10 })),
      /requires a finite math factor/,
      'Rejects math node with null factor at compile time'
    );
  }

  // ----------------------------------------------------
  // 4. rule.model.js (React Flow preservation + validation)
  // ----------------------------------------------------
  console.log('\nTest 4: rule.model.js');
  {
    const rfRule = new Rule({
      graphId: 'rf-test-rule-01',
      name: 'React Flow Rule',
      nodes: [
        {
          id: 'src-1',
          type: 'source',
          config: {},
          position: { x: 120, y: 80 },
          data: { label: 'Sensor Source' }
        },
        {
          id: 'act-1',
          type: 'action',
          config: { field: 'temperature', threshold: 90 },
          position: { x: 420, y: 80 },
          data: { label: 'Overheat Action' }
        }
      ],
      edges: [
        {
          id: 'e-1',
          source: 'src-1',
          target: 'act-1',
          sourceHandle: 'out-temp',
          targetHandle: 'in-val',
          type: 'smoothstep',
          animated: true
        }
      ]
    });

    await rfRule.validate();
    const obj = rfRule.toObject();
    assert(obj.nodes[0].position.x === 120 && obj.nodes[0].position.y === 80, 'Preserves React Flow node position');
    assert(obj.nodes[0].data && obj.nodes[0].data.label === 'Sensor Source', 'Preserves React Flow node data');
    assert(obj.edges[0].sourceHandle === 'out-temp', 'Preserves React Flow edge sourceHandle');
    assert(obj.edges[0].targetHandle === 'in-val', 'Preserves React Flow edge targetHandle');
    assert(obj.edges[0].type === 'smoothstep', 'Preserves React Flow edge type');
    assert(obj.edges[0].animated === true, 'Preserves React Flow edge animated flag');

    // Verify cycle validation still throws ValidationError
    let cycleRejected = false;
    try {
      const badRule = new Rule({
        graphId: 'rf-cycle-rule',
        name: 'Cycle Rule',
        nodes: [
          { id: 'n1', type: 'math', config: { field: 'temperature' } },
          { id: 'n2', type: 'math', config: { field: 'temperature' } }
        ],
        edges: [
          { source: 'n1', target: 'n2' },
          { source: 'n2', target: 'n1' }
        ]
      });
      await badRule.validate();
    } catch (err) {
      cycleRejected = err.name === 'ValidationError' && /cycle/.test(err.message);
    }
    assert(cycleRejected, 'Maintains pre-validate cycle rejection on Rule model');
  }

  // ----------------------------------------------------
  // 5. socketManager.js
  // ----------------------------------------------------
  console.log('\nTest 5: socketManager.js');
  {
    const server = http.createServer();
    const io = initializeSocket(server);
    assert(io.opts.cors.origin === config.clientUrl, 'Socket.IO uses centralized config.clientUrl');
    await io.close();
  }

  // ----------------------------------------------------
  // 6. initDb.js
  // ----------------------------------------------------
  console.log('\nTest 6: initDb.js');
  {
    const origRuleInit = Rule.init;
    const origAlertInit = Alert.init;
    const origNotificationLogInit = NotificationLog.init;
    Rule.init = async () => {};
    Alert.init = async () => {};
    NotificationLog.init = async () => {};

    try {
      // Scenario A: Fresh DB (creates timeseries collection + indexes)
      const createdCalls = [];
      const indexCalls = [];
      const mockConnFresh = {
        db: {
          listCollections: () => ({ toArray: async () => [] }),
          createCollection: async (name, opts) => { createdCalls.push({ name, opts }); },
          collection: () => ({
            createIndex: async (idx) => { indexCalls.push(idx); }
          })
        }
      };

      const resFresh = await initDb(mockConnFresh);
      assert(resFresh.telemetryCollectionStatus === 'created_timeseries', 'Creates Time-Series collection when missing');
      assert(createdCalls.length === 1 && createdCalls[0].opts.timeseries.timeField === 'timestamp', 'Configures timeField=timestamp');
      assert(createdCalls[0].opts.timeseries.metaField === 'metadata', 'Configures metaField=metadata');
      assert(indexCalls.length === 2, 'Creates secondary indexes on telemetry collection');

      // Scenario B: Existing Time-Series collection (idempotent)
      let createCalledOnExisting = false;
      const mockConnExisting = {
        db: {
          listCollections: () => ({ toArray: async () => [{ name: 'telemetry', type: 'timeseries' }] }),
          createCollection: async () => { createCalledOnExisting = true; },
          collection: () => ({ createIndex: async () => {} })
        }
      };
      const resExisting = await initDb(mockConnExisting);
      assert(!createCalledOnExisting, 'Does not recreate existing Time-Series collection');
      assert(resExisting.telemetryCollectionStatus === 'existing_timeseries', 'Reports existing_timeseries status');

      // Scenario C: Existing regular collection (handles safely without dropping)
      const mockConnRegular = {
        db: {
          listCollections: () => ({ toArray: async () => [{ name: 'telemetry', type: 'collection' }] }),
          createCollection: async () => { throw new Error('Should not recreate'); },
          collection: () => ({ createIndex: async () => {} })
        }
      };
      const resRegular = await initDb(mockConnRegular);
      assert(resRegular.telemetryCollectionStatus === 'existing_collection', 'Safely leaves non-timeseries collection untouched');
    } finally {
      Rule.init = origRuleInit;
      Alert.init = origAlertInit;
      NotificationLog.init = origNotificationLogInit;
    }
  }

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled Phase 1 test error:', err);
  process.exit(1);
});
