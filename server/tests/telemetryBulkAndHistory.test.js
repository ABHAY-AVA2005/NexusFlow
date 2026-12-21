/**
 * Bulk Ingestion & Historical Telemetry API Integration Test Suite
 *
 * Verifies:
 *  1. POST /api/telemetry/bulk (raw array & { records } wrapper, HTTP 201, DB persistence, RxJS stream).
 *  2. POST /api/telemetry/bulk validation (empty, bad shape, invalid records -> HTTP 400).
 *  3. POST /api/telemetry/bulk?partial=true (partial write of valid records).
 *  4. POST /api/telemetry/bulk?buffered=true (HTTP 202 RxJS buffered batch persistence).
 *  5. GET /api/telemetry (pagination, sorting, deviceId/deviceType/location/time/numeric filters).
 *  6. GET /api/telemetry invalid query parameters -> HTTP 400.
 */

const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const config = require('../src/config/env');
const initDb = require('../src/config/initDb');
const telemetryRoutes = require('../src/routes/telemetry.routes');
const { errorHandler } = require('../src/middleware/errorHandler');
const Telemetry = require('../src/models/telemetry.model');
const { getTelemetryStream } = require('../src/services/telemetryStream.service');
const { telemetryBatcher } = require('../src/services/telemetryBatcher.service');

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

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Bulk & Historical Telemetry API Tests');
  console.log('==================================================\n');

  await mongoose.connect(config.mongoUri);
  await initDb();
  await Telemetry.deleteMany({ 'metadata.deviceId': { $regex: /^test-phase2-/ } });

  const app = express();
  app.use(express.json({ limit: config.jsonBodyLimit }));
  app.use('/api/telemetry', telemetryRoutes);
  app.use(errorHandler);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const streamSeen = [];
  const streamSub = getTelemetryStream().subscribe((rec) => {
    if (rec?.metadata?.deviceId?.startsWith('test-phase2-')) {
      streamSeen.push(rec);
    }
  });

  try {
    // ----------------------------------------------------
    // 1. POST /api/telemetry/bulk (raw array, HTTP 201)
    // ----------------------------------------------------
    console.log('Test 1: POST /api/telemetry/bulk (direct batch insert)');
    const baseTs = new Date('2026-12-01T10:00:00.000Z').getTime();
    const bulkPayload = [
      {
        deviceId: 'test-phase2-dev-1',
        deviceType: 'temp-sensor',
        location: 'plant-a',
        temperature: 21.5,
        pressure: 101.1,
        vibration: 0.01,
        timestamp: new Date(baseTs + 1000).toISOString()
      },
      {
        deviceId: 'test-phase2-dev-1',
        deviceType: 'temp-sensor',
        location: 'plant-a',
        temperature: 45.0,
        pressure: 102.2,
        vibration: 0.02,
        timestamp: new Date(baseTs + 2000).toISOString()
      },
      {
        metadata: { deviceId: 'test-phase2-dev-2', deviceType: 'pressure-sensor', location: 'plant-b' },
        temperature: 88.0,
        pressure: 110.5,
        vibration: 0.05,
        timestamp: new Date(baseTs + 3000).toISOString()
      }
    ];

    const resBulk1 = await fetch(`${baseUrl}/api/telemetry/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bulkPayload)
    });
    const bodyBulk1 = await resBulk1.json();

    assert(resBulk1.status === 201, 'Bulk ingestion returns HTTP 201 Created');
    assert(bodyBulk1.status === 'success', 'Bulk response status is "success"');
    assert(bodyBulk1.data.insertedCount === 3, 'insertedCount equals 3');
    assert(bodyBulk1.data.batchCount >= 1, 'Reports batchCount >= 1');
    assert(streamSeen.length === 3, 'All 3 bulk records published to central RxJS stream');

    // ----------------------------------------------------
    // 2. POST /api/telemetry/bulk ({ records } + strict 400 validation)
    // ----------------------------------------------------
    console.log('\nTest 2: Bulk validation & { records } wrapper');
    const resEmpty = await fetch(`${baseUrl}/api/telemetry/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([])
    });
    assert(resEmpty.status === 400, 'Empty array rejected with HTTP 400');

    const resMixedStrict = await fetch(`${baseUrl}/api/telemetry/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        records: [
          {
            deviceId: 'test-phase2-dev-3',
            deviceType: 'temp-sensor',
            location: 'plant-c',
            temperature: 30,
            pressure: 100,
            vibration: 0.01
          },
          {
            deviceId: '',
            temperature: 'bad'
          }
        ]
      })
    });
    const bodyMixedStrict = await resMixedStrict.json();
    assert(resMixedStrict.status === 400, 'Strict bulk rejects payload containing invalid item with HTTP 400');
    assert(bodyMixedStrict.invalidCount === 1 && bodyMixedStrict.errors[0].index === 1, 'Reports exact invalid index=1');

    // ----------------------------------------------------
    // 3. POST /api/telemetry/bulk?partial=true
    // ----------------------------------------------------
    console.log('\nTest 3: Partial bulk ingestion (?partial=true)');
    const resPartial = await fetch(`${baseUrl}/api/telemetry/bulk?partial=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        records: [
          {
            deviceId: 'test-phase2-dev-3',
            deviceType: 'vibration-sensor',
            location: 'plant-c',
            temperature: 62.5,
            pressure: 103.0,
            vibration: 0.07,
            timestamp: new Date(baseTs + 4000).toISOString()
          },
          {
            deviceId: '',
            temperature: 'invalid'
          }
        ]
      })
    });
    const bodyPartial = await resPartial.json();
    assert(resPartial.status === 201, 'Partial bulk succeeds with HTTP 201');
    assert(bodyPartial.data.insertedCount === 1 && bodyPartial.data.rejectedCount === 1, 'Inserts 1 valid and reports 1 rejected');

    // ----------------------------------------------------
    // 4. POST /api/telemetry/bulk?buffered=true (RxJS buffer -> DB)
    // ----------------------------------------------------
    console.log('\nTest 4: RxJS buffered bulk ingestion (?buffered=true)');
    const resBuffered = await fetch(`${baseUrl}/api/telemetry/bulk?buffered=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        {
          deviceId: 'test-phase2-dev-4',
          deviceType: 'temp-sensor',
          location: 'plant-d',
          temperature: 71.0,
          pressure: 99.8,
          vibration: 0.03,
          timestamp: new Date(baseTs + 5000).toISOString()
        }
      ])
    });
    const bodyBuffered = await resBuffered.json();
    assert(resBuffered.status === 202, 'Buffered mode returns HTTP 202 Accepted');
    assert(bodyBuffered.data.mode === 'buffered' && bodyBuffered.data.acceptedCount === 1, 'Reports buffered mode and acceptedCount=1');

    await telemetryBatcher.flush();
    const persistedBuffered = await Telemetry.findOne({ 'metadata.deviceId': 'test-phase2-dev-4' }).lean();
    assert(persistedBuffered !== null && persistedBuffered.temperature === 71.0, 'Buffered record persisted to MongoDB after flush');

    // Verify MongoDB Time-Series _id reconciliation lookup works cleanly
    const foundById = await Telemetry.find({ _id: { $in: [persistedBuffered._id] } }, { _id: 1 }).lean();
    assert(foundById.length === 1 && String(foundById[0]._id) === String(persistedBuffered._id), 'Time-Series collection supports _id lookup for ambiguous-write reconciliation');

    // ----------------------------------------------------
    // 4b. POST /api/telemetry/bulk?buffered=true overload (HTTP 503)
    // ----------------------------------------------------
    console.log('\nTest 4b: Buffered bulk overload rejection (HTTP 503)');
    const origConfig = telemetryBatcher.getConfig();
    let releaseHold;
    const holdGate = new Promise((resolve) => { releaseHold = resolve; });
    telemetryBatcher.configure({
      batchSize: 1,
      maxPending: 2,
      flushIntervalMs: 5000,
      persistFn: async (items) => {
        await holdGate;
        return Telemetry.insertMany(items, { ordered: false });
      }
    });

    try {
      const fillRes = await fetch(`${baseUrl}/api/telemetry/bulk?buffered=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            deviceId: 'test-phase2-overload-1',
            deviceType: 'temp-sensor',
            location: 'plant-d',
            temperature: 50,
            pressure: 100,
            vibration: 0.01
          },
          {
            deviceId: 'test-phase2-overload-2',
            deviceType: 'temp-sensor',
            location: 'plant-d',
            temperature: 51,
            pressure: 100,
            vibration: 0.01
          }
        ])
      });
      assert(fillRes.status === 202, 'Filling buffer up to maxPending=2 returns HTTP 202');

      const overflowRes = await fetch(`${baseUrl}/api/telemetry/bulk?buffered=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          {
            deviceId: 'test-phase2-overload-3',
            deviceType: 'temp-sensor',
            location: 'plant-d',
            temperature: 52,
            pressure: 100,
            vibration: 0.01
          }
        ])
      });
      const overflowBody = await overflowRes.json();
      assert(overflowRes.status === 503, 'Overloaded buffered request returns HTTP 503');
      assert(overflowRes.headers.get('retry-after') === '1', 'HTTP 503 includes Retry-After: 1');
      assert(overflowBody.code === 'BATCHER_OVERLOADED', 'HTTP 503 reports code BATCHER_OVERLOADED');

      const rejectedCount = await Telemetry.countDocuments({ 'metadata.deviceId': 'test-phase2-overload-3' });
      assert(rejectedCount === 0, 'Rejected overload record was never persisted');
    } finally {
      releaseHold();
      await telemetryBatcher.flush();
      telemetryBatcher.configure({
        batchSize: origConfig.batchSize,
        flushIntervalMs: origConfig.flushIntervalMs,
        maxPending: origConfig.maxPending,
        maxRetries: origConfig.maxRetries,
        retryBackoffMs: origConfig.retryBackoffMs,
        persistFn: async (items, opts) => Telemetry.insertMany(items, { ordered: opts?.ordered === true })
      });
    }

    // ----------------------------------------------------
    // 5. GET /api/telemetry (Filters, Sorting & Pagination)
    // ----------------------------------------------------
    console.log('\nTest 5: GET /api/telemetry filters & pagination');
    const resAll = await fetch(`${baseUrl}/api/telemetry?deviceId=test-phase2-dev-1&sort=asc`);
    const bodyAll = await resAll.json();
    assert(resAll.status === 200, 'GET /api/telemetry returns HTTP 200');
    assert(bodyAll.data.length === 2, 'deviceId filter returns 2 matching records');
    assert(bodyAll.data[0].temperature === 21.5 && bodyAll.data[1].temperature === 45.0, 'sort=asc returns chronological order');
    assert(bodyAll.pagination.total === 2 && bodyAll.pagination.page === 1, 'Pagination metadata includes total=2, page=1');

    // Time range + numeric filter + location filter
    const fromIso = encodeURIComponent(new Date(baseTs + 2500).toISOString());
    const toIso = encodeURIComponent(new Date(baseTs + 5500).toISOString());
    const resRange = await fetch(`${baseUrl}/api/telemetry?from=${fromIso}&to=${toIso}&minTemperature=70&sort=desc`);
    const bodyRange = await resRange.json();
    assert(resRange.status === 200, 'Time range + minTemperature query succeeds');
    assert(
      bodyRange.data.length === 2 &&
      bodyRange.data[0].metadata.deviceId === 'test-phase2-dev-4' &&
      bodyRange.data[1].metadata.deviceId === 'test-phase2-dev-2',
      'Time range + minTemperature + sort=desc returns expected 2 records in reverse order'
    );

    // Pagination page=2&limit=1
    const resPage2 = await fetch(`${baseUrl}/api/telemetry?deviceId=test-phase2-dev-1&page=2&limit=1&sort=asc`);
    const bodyPage2 = await resPage2.json();
    assert(bodyPage2.data.length === 1 && bodyPage2.data[0].temperature === 45.0, 'page=2&limit=1 returns 2nd record');
    assert(
      bodyPage2.pagination.totalPages === 2 &&
      bodyPage2.pagination.hasPrevPage === true &&
      bodyPage2.pagination.hasNextPage === false,
      'Pagination flags (totalPages, hasPrevPage, hasNextPage) are accurate'
    );

    // Location filter
    const resLoc = await fetch(`${baseUrl}/api/telemetry?location=plant-c`);
    const bodyLoc = await resLoc.json();
    assert(bodyLoc.data.length === 1 && bodyLoc.data[0].metadata.deviceId === 'test-phase2-dev-3', 'location filter works');

    // ----------------------------------------------------
    // 6. GET /api/telemetry invalid query validation
    // ----------------------------------------------------
    console.log('\nTest 6: GET /api/telemetry invalid query validation');
    const resBadDate = await fetch(`${baseUrl}/api/telemetry?from=not-a-date`);
    assert(resBadDate.status === 400, 'Invalid "from" date returns HTTP 400');

    const resBadRange = await fetch(`${baseUrl}/api/telemetry?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z`);
    assert(resBadRange.status === 400, 'from > to returns HTTP 400');

    const resBadLimit = await fetch(`${baseUrl}/api/telemetry?limit=5000`);
    assert(resBadLimit.status === 400, 'limit > 1000 returns HTTP 400');

    const resBadSort = await fetch(`${baseUrl}/api/telemetry?sort=random`);
    assert(resBadSort.status === 400, 'Invalid sort returns HTTP 400');
  } finally {
    streamSub.unsubscribe();
    await telemetryBatcher.shutdown();
    const cleaned = await Telemetry.deleteMany({ 'metadata.deviceId': { $regex: /^test-phase2-/ } });
    console.log(`\n--- Cleanup ---\n  Removed ${cleaned.deletedCount} test documents.`);
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  }

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch(async (err) => {
  console.error('Unhandled bulk/history test error:', err);
  try {
    await telemetryBatcher.shutdown();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
