/**
 * RxJS Telemetry Batcher Unit Test Suite
 *
 * Verifies:
 *  1. Size-based automatic flushing (batchSize).
 *  2. Time-based automatic flushing (flushIntervalMs).
 *  3. Manual flush() waiting for all queued sequential batches.
 *  4. Dynamic configure() validation & overrides.
 *  5. Error resilience (batch write errors do not break subsequent batches).
 *  6. Shutdown flush & restart lifecycle.
 *  7. Publication of persisted records into central telemetryStream.
 */

const {
  createTelemetryBatcher,
  classifyBatchError
} = require('../src/services/telemetryBatcher.service');
const { getTelemetryStream } = require('../src/services/telemetryStream.service');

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

const makeRecord = (seq) => ({
  _id: `batcher-rec-${seq}`,
  timestamp: new Date(Date.now() + seq),
  metadata: {
    deviceId: `batcher-dev-${seq}`,
    deviceType: 'temp-sensor',
    location: 'lab-1'
  },
  temperature: 25 + seq,
  pressure: 101.3,
  vibration: 0.02
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: RxJS Telemetry Batcher Unit Tests');
  console.log('==================================================\n');

  // ----------------------------------------------------
  // Test 1: Size-based automatic flushing
  // ----------------------------------------------------
  console.log('Test 1: Size-based automatic flushing');
  {
    const batches = [];
    const batcher = createTelemetryBatcher({
      batchSize: 3,
      flushIntervalMs: 5000,
      publishToStream: false,
      persistFn: async (items) => {
        batches.push(items);
        return items;
      }
    });

    batcher.enqueue(makeRecord(1));
    batcher.enqueue(makeRecord(2));
    assert(batches.length === 0, 'Does not flush before batchSize=3 is reached');

    batcher.enqueue(makeRecord(3));
    await wait(20);
    assert(batches.length === 1 && batches[0].length === 3, 'Automatically flushes batch of 3 upon reaching batchSize');
    assert(batcher.getStats().persistedCount === 3, 'persistedCount updated to 3');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 2: Time-based automatic flushing
  // ----------------------------------------------------
  console.log('\nTest 2: Time-based automatic flushing');
  {
    const batches = [];
    const batcher = createTelemetryBatcher({
      batchSize: 100,
      flushIntervalMs: 50,
      publishToStream: false,
      persistFn: async (items) => {
        batches.push(items);
        return items;
      }
    });

    batcher.enqueue(makeRecord(10));
    batcher.enqueue(makeRecord(11));
    assert(batches.length === 0, 'Items buffered immediately after enqueue');

    await wait(90);
    assert(batches.length === 1 && batches[0].length === 2, 'Automatically flushes after flushIntervalMs=50');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 3: flush() awaits all queued concatMap batches
  // ----------------------------------------------------
  console.log('\nTest 3: Multi-batch flush synchronization');
  {
    const persistedIds = [];
    const batcher = createTelemetryBatcher({
      batchSize: 2,
      flushIntervalMs: 5000,
      publishToStream: false,
      persistFn: async (items) => {
        await wait(25);
        for (const item of items) persistedIds.push(item._id);
        return items;
      }
    });

    batcher.enqueueMany([makeRecord(1), makeRecord(2), makeRecord(3), makeRecord(4), makeRecord(5)]);
    const stats = await batcher.flush();

    assert(persistedIds.length === 5, 'All 5 items across 3 batches finished persisting before flush() resolved');
    assert(stats.batchesFlushed === 3, 'Exactly 3 batches flushed (2 + 2 + 1)');
    assert(stats.pendingCount === 0, 'Pending count is 0 after flush');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 4: Dynamic configure() & validation
  // ----------------------------------------------------
  console.log('\nTest 4: Dynamic configuration & validation');
  {
    const batcher = createTelemetryBatcher({ publishToStream: false, persistFn: async (items) => items });
    const cfg = batcher.configure({ batchSize: 25, flushIntervalMs: 150, ordered: true });
    assert(cfg.batchSize === 25 && cfg.flushIntervalMs === 150 && cfg.ordered === true, 'configure() updates batch settings');

    let threwBadSize = false;
    try {
      batcher.configure({ batchSize: 0 });
    } catch (_) {
      threwBadSize = true;
    }
    assert(threwBadSize, 'Rejects non-positive batchSize');

    let threwBadInterval = false;
    try {
      batcher.configure({ flushIntervalMs: -10 });
    } catch (_) {
      threwBadInterval = true;
    }
    assert(threwBadInterval, 'Rejects negative flushIntervalMs');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 5: Error resilience & stream publication
  // ----------------------------------------------------
  console.log('\nTest 5: Error resilience & stream publication');
  {
    let attempt = 0;
    const errors = [];
    const streamSeen = [];
    const sub = getTelemetryStream().subscribe((rec) => {
      if (rec._id && String(rec._id).startsWith('batcher-rec-')) {
        streamSeen.push(rec._id);
      }
    });

    const batcher = createTelemetryBatcher({
      batchSize: 2,
      flushIntervalMs: 5000,
      publishToStream: true,
      onBatchError: (err) => errors.push(err.message),
      persistFn: async (items) => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error('Transient DB write failure');
        }
        return items;
      }
    });

    batcher.enqueueMany([makeRecord(101), makeRecord(102)]);
    await batcher.flush();
    assert(errors.length === 1, 'onBatchError captured failed batch');
    assert(batcher.getStats().failedCount === 2, 'failedCount recorded 2 failed items');

    batcher.enqueueMany([makeRecord(103), makeRecord(104)]);
    await batcher.flush();
    assert(batcher.getStats().persistedCount === 2, 'Subsequent batch succeeded after prior failure');
    assert(streamSeen.includes('batcher-rec-103') && streamSeen.includes('batcher-rec-104'), 'Persisted batch items published to telemetryStream');

    sub.unsubscribe();
    await batcher.shutdown();

    let threwAfterShutdown = false;
    try {
      batcher.enqueue(makeRecord(105));
    } catch (_) {
      threwAfterShutdown = true;
    }
    assert(threwAfterShutdown, 'enqueue() rejects after shutdown()');

    batcher.restart();
    batcher.enqueue(makeRecord(106));
    await batcher.flush();
    assert(batcher.getStats().persistedCount === 3, 'restart() allows new batches after shutdown()');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 6: Accurate pending/queued/in-flight accounting & atomic overload rejection
  // ----------------------------------------------------
  console.log('\nTest 6: Backpressure, accounting & atomic enqueueMany()');
  {
    let releaseFirstBatch;
    const firstBatchGate = new Promise((resolve) => {
      releaseFirstBatch = resolve;
    });
    const batcher = createTelemetryBatcher({
      batchSize: 2,
      flushIntervalMs: 5000,
      maxPending: 4,
      publishToStream: false,
      persistFn: async (items) => {
        await firstBatchGate;
        return items;
      }
    });

    // Enqueue 3 items -> 2 move immediately into queued/in-flight, 1 stays pending
    batcher.enqueueMany([makeRecord(201), makeRecord(202), makeRecord(203)]);
    let s = batcher.getStats();
    assert(s.pendingCount === 1, 'pendingCount is 1 after auto-flush of first 2 records');
    assert(s.queuedCount === 2, 'queuedCount is 2 while first batch is in flight');
    assert(s.inFlightRecordCount === 3, 'inFlightRecordCount equals pendingCount + queuedCount (3)');

    // Requesting 2 items when only 1 slot remains must fail atomically (zero partial enqueue)
    let overloadErr = null;
    try {
      batcher.enqueueMany([makeRecord(204), makeRecord(205)]);
    } catch (err) {
      overloadErr = err;
    }
    assert(overloadErr !== null && overloadErr.code === 'BATCHER_OVERLOADED', 'enqueueMany throws BATCHER_OVERLOADED when exceeding maxPending');
    assert(overloadErr?.statusCode === 503 && overloadErr?.retryAfterSeconds === 1, 'Overload error includes statusCode=503 and retryAfterSeconds=1');
    s = batcher.getStats();
    assert(s.enqueuedCount === 3 && s.inFlightRecordCount === 3, 'Atomic rejection did not partially enqueue any record');
    assert(s.rejectedCount === 2, 'rejectedCount tracks all 2 rejected records');

    // Invalid item in enqueueMany must also reject atomically
    let invalidBatchErr = false;
    try {
      batcher.enqueueMany([makeRecord(206), null]);
    } catch (_) {
      invalidBatchErr = true;
    }
    assert(invalidBatchErr && batcher.getStats().enqueuedCount === 3, 'enqueueMany rejects invalid element atomically');

    // Exactly 1 slot remains — single enqueue succeeds and fills capacity (4/4)
    batcher.enqueue(makeRecord(207));
    s = batcher.getStats();
    assert(s.pendingCount === 0 && s.queuedCount === 4 && s.inFlightRecordCount === 4, 'Accounting exact at full capacity (pending=0, queued=4)');

    // Capacity is NOT released prematurely while persistFn is still running
    let fullErr = null;
    try {
      batcher.enqueue(makeRecord(208));
    } catch (err) {
      fullErr = err;
    }
    assert(fullErr?.code === 'BATCHER_OVERLOADED', 'Single enqueue rejected while full capacity is still in flight');

    // Drain in-flight batches and confirm capacity recovers cleanly
    releaseFirstBatch();
    s = await batcher.flush();
    assert(s.pendingCount === 0 && s.queuedCount === 0 && s.inFlightRecordCount === 0, 'All counters return to 0 after flush drains');
    assert(s.persistedCount === 4, 'All 4 admitted records persisted');

    batcher.enqueueMany([makeRecord(209), makeRecord(210)]);
    await batcher.flush();
    assert(batcher.getStats().persistedCount === 6, 'Capacity recovers and accepts new records after drain');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 7: Error classification & non-retryable permanent errors
  // ----------------------------------------------------
  console.log('\nTest 7: Error classification & permanent failure handling');
  {
    assert(classifyBatchError(Object.assign(new Error('bad doc'), { name: 'ValidationError' })) === 'permanent', 'ValidationError classified as permanent');
    assert(classifyBatchError(Object.assign(new Error('dup'), { code: 11000 })) === 'permanent', 'Mongo 11000 classified as permanent');
    assert(classifyBatchError(Object.assign(new Error('no retry'), { retryable: false })) === 'permanent', 'retryable=false classified as permanent');
    assert(classifyBatchError(Object.assign(new Error('no primary'), { name: 'MongoServerSelectionError' })) === 'retry_direct', 'MongoServerSelectionError classified as retry_direct');
    assert(classifyBatchError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })) === 'retry_direct', 'ECONNREFUSED classified as retry_direct');
    assert(classifyBatchError(Object.assign(new Error('not primary'), { code: 10107 })) === 'retry_direct', 'Mongo 10107 classified as retry_direct');
    assert(classifyBatchError(Object.assign(new Error('drop'), { name: 'MongoNetworkError' })) === 'ambiguous', 'MongoNetworkError classified as ambiguous');
    assert(classifyBatchError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })) === 'ambiguous', 'ETIMEDOUT classified as ambiguous');
    assert(classifyBatchError(Object.assign(new Error('wc'), { writeConcernError: { code: 64 } })) === 'ambiguous', 'writeConcernError classified as ambiguous');

    let calls = 0;
    const batcher = createTelemetryBatcher({
      batchSize: 2,
      flushIntervalMs: 5000,
      maxRetries: 3,
      retryBackoffMs: 10,
      publishToStream: false,
      persistFn: async () => {
        calls += 1;
        throw Object.assign(new Error('Validation failed'), { name: 'ValidationError' });
      },
      findExistingIdsFn: async () => []
    });

    batcher.enqueueMany([makeRecord(301), makeRecord(302)]);
    const s = await batcher.flush();
    assert(calls === 1, 'Permanent ValidationError is NOT retried');
    assert(s.retriedCount === 0 && s.failedCount === 2, 'Zero retries and failedCount=2 for permanent error');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 8: Stable _id preservation & direct retry for pre-commit transient errors
  // ----------------------------------------------------
  console.log('\nTest 8: Stable _id preservation & transient pre-commit retry');
  {
    const seenAttemptIds = [];
    let calls = 0;
    const callerRecord = {
      timestamp: new Date(),
      metadata: { deviceId: 'batcher-dev-no-id', deviceType: 'temp-sensor', location: 'lab-1' },
      temperature: 42,
      pressure: 101.2,
      vibration: 0.01
    };

    const batcher = createTelemetryBatcher({
      batchSize: 1,
      flushIntervalMs: 5000,
      maxRetries: 2,
      retryBackoffMs: 10,
      publishToStream: false,
      persistFn: async (items) => {
        calls += 1;
        seenAttemptIds.push(String(items[0]._id));
        if (calls === 1) {
          throw Object.assign(new Error('NotWritablePrimary'), { code: 10107 });
        }
        return items;
      }
    });

    batcher.enqueue(callerRecord);
    const s = await batcher.flush();
    assert(callerRecord._id === undefined, 'Caller input object is not mutated');
    assert(seenAttemptIds.length === 2 && seenAttemptIds[0] && seenAttemptIds[0] === seenAttemptIds[1], 'Generated _id is identical across retry attempts');
    assert(s.retriedCount === 1 && s.persistedCount === 1 && s.failedCount === 0, 'Pre-commit transient error retried and persisted cleanly');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 9: Ambiguous write reconciliation prevents duplicate inserts
  // ----------------------------------------------------
  console.log('\nTest 9: Ambiguous write reconciliation & duplicate prevention');
  {
    // 9a: Partial commit on network drop -> already-stored doc reconciled, ONLY missing doc retried
    const persistCalls = [];
    let lookupCalls = 0;
    const recA = makeRecord(401);
    const recB = makeRecord(402);

    const batcher = createTelemetryBatcher({
      batchSize: 2,
      flushIntervalMs: 5000,
      maxRetries: 2,
      retryBackoffMs: 10,
      publishToStream: false,
      persistFn: async (items) => {
        persistCalls.push(items.map((r) => r._id));
        if (persistCalls.length === 1) {
          throw Object.assign(new Error('socket hang up'), { name: 'MongoNetworkError' });
        }
        return items;
      },
      findExistingIdsFn: async (ids) => {
        lookupCalls += 1;
        // Simulate MongoDB already having committed recA before the TCP drop
        return ids.filter((id) => id === recA._id);
      }
    });

    batcher.enqueueMany([recA, recB]);
    const s = await batcher.flush();
    assert(lookupCalls === 1, 'Reconciliation lookup ran before retrying ambiguous write');
    assert(persistCalls.length === 2, 'persistFn called twice (initial + retry for missing doc only)');
    assert(persistCalls[1].length === 1 && persistCalls[1][0] === recB._id, 'Only unpersisted recB was retried (recA NOT duplicated)');
    assert(s.reconciledCount === 1 && s.persistedCount === 2 && s.failedCount === 0, 'Both recA (reconciled) and recB (retried) counted as persisted');
    assert(s.ambiguousErrorCount === 1 && s.retriedCount === 1, 'ambiguousErrorCount=1 and retriedCount=1');
    await batcher.shutdown();

    // 9b: Failed reconciliation NEVER blindly retries persistFn
    let blindCalls = 0;
    let failedLookups = 0;
    const unsafeBatcher = createTelemetryBatcher({
      batchSize: 1,
      flushIntervalMs: 5000,
      maxRetries: 2,
      retryBackoffMs: 10,
      publishToStream: false,
      persistFn: async () => {
        blindCalls += 1;
        throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
      },
      findExistingIdsFn: async () => {
        failedLookups += 1;
        throw new Error('Lookup failed');
      }
    });
    unsafeBatcher.enqueue(makeRecord(403));
    const sFail = await unsafeBatcher.flush();
    assert(blindCalls === 1, 'Never calls persistFn blindly when reconciliation lookup fails');
    assert(failedLookups === 2, 'Retries reconciliation up to maxRetries without duplicating write');
    assert(sFail.failedCount === 1 && sFail.persistedCount === 0, 'Marks record failed when outcome remains ambiguous');
    await unsafeBatcher.shutdown();

    // 9c: All records already committed -> zero retry insert calls
    let dupGuardCalls = 0;
    const dupBatcher = createTelemetryBatcher({
      batchSize: 2,
      flushIntervalMs: 5000,
      maxRetries: 2,
      retryBackoffMs: 10,
      publishToStream: false,
      persistFn: async () => {
        dupGuardCalls += 1;
        throw Object.assign(new Error('network timeout'), { name: 'MongoNetworkTimeoutError' });
      },
      findExistingIdsFn: async (ids) => ids
    });
    dupBatcher.enqueueMany([makeRecord(404), makeRecord(405)]);
    const sDup = await dupBatcher.flush();
    assert(dupGuardCalls === 1, 'Does not re-insert when reconciliation confirms all docs exist');
    assert(sDup.reconciledCount === 2 && sDup.persistedCount === 2 && sDup.failedCount === 0, 'Reconciled all 2 existing records cleanly');
    await dupBatcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 10: Mixed BulkWriteError uses attemptBatch indices
  // ----------------------------------------------------
  console.log('\nTest 10: Mixed BulkWriteError handling');
  {
    const calls = [];
    const r1 = makeRecord(501);
    const r2 = makeRecord(502);
    const r3 = makeRecord(503);

    const batcher = createTelemetryBatcher({
      batchSize: 3,
      flushIntervalMs: 5000,
      maxRetries: 2,
      retryBackoffMs: 10,
      publishToStream: false,
      persistFn: async (items) => {
        calls.push(items.map((r) => r._id));
        if (calls.length === 1) {
          const err = new Error('Partial bulk write error');
          err.insertedDocs = [r1];
          err.writeErrors = [
            { index: 1, code: 121, errmsg: 'Document validation failed' },
            { index: 2, code: 10107, errmsg: 'NotWritablePrimary' }
          ];
          throw err;
        }
        return items;
      },
      findExistingIdsFn: async () => []
    });

    batcher.enqueueMany([r1, r2, r3]);
    const s = await batcher.flush();
    assert(calls.length === 2, 'Retries only the transient item from mixed BulkWriteError');
    assert(calls[1].length === 1 && calls[1][0] === r3._id, 'Dropped permanent doc r2 and retried only r3');
    assert(s.persistedCount === 2 && s.failedCount === 1, 'persistedCount=2 (r1, r3) and failedCount=1 (r2)');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 10b: Mixed BulkWriteError without err.insertedDocs (reconciliation required)
  // ----------------------------------------------------
  console.log('\nTest 10b: Mixed BulkWriteError without insertedDocs');
  {
    const calls = [];
    let lookupArgs = null;
    const r1 = makeRecord(511);
    const r2 = makeRecord(512);
    const r3 = makeRecord(513);

    const batcher = createTelemetryBatcher({
      batchSize: 3,
      flushIntervalMs: 5000,
      maxRetries: 2,
      retryBackoffMs: 10,
      publishToStream: false,
      persistFn: async (items) => {
        calls.push(items.map((r) => r._id));
        if (calls.length === 1) {
          const err = new Error('Mixed bulk write error without insertedDocs');
          err.writeErrors = [
            { index: 1, code: 121, errmsg: 'Document validation failed' },
            { index: 2, code: 10107, errmsg: 'NotWritablePrimary' }
          ];
          throw err;
        }
        return items;
      },
      findExistingIdsFn: async (ids) => {
        lookupArgs = ids;
        return [r1._id];
      }
    });

    batcher.enqueueMany([r1, r2, r3]);
    const s = await batcher.flush();
    assert(Array.isArray(lookupArgs) && lookupArgs.includes(r1._id) && lookupArgs.includes(r3._id) && !lookupArgs.includes(r2._id), 'Reconciliation queries r1 and r3 only (excludes permanently invalid r2)');
    assert(calls.length === 2, 'Exactly two persistence calls executed');
    assert(calls[1].length === 1 && calls[1][0] === r3._id, 'Second persistence call contains only r3');
    assert(s.persistedCount === 2, 'persistedCount is 2 (r1 reconciled + r3 retried)');
    assert(s.failedCount === 1, 'failedCount is 1 (r2 permanently invalid)');
    assert(s.reconciledCount === 1, 'reconciledCount is 1 (r1 identified as already persisted)');
    await batcher.shutdown();
  }

  // ----------------------------------------------------
  // Test 11: Shutdown cancels retry backoff immediately
  // ----------------------------------------------------
  console.log('\nTest 11: Shutdown cancels active retry backoff');
  {
    let attempts = 0;
    const batcher = createTelemetryBatcher({
      batchSize: 1,
      flushIntervalMs: 5000,
      maxRetries: 3,
      retryBackoffMs: 10000,
      publishToStream: false,
      persistFn: async () => {
        attempts += 1;
        throw Object.assign(new Error('NotWritablePrimary'), { code: 10107 });
      }
    });

    batcher.enqueue(makeRecord(601));
    await wait(25);
    const t0 = Date.now();
    await batcher.shutdown();
    const elapsed = Date.now() - t0;
    assert(elapsed < 500, `shutdown() cancelled 10s retry backoff immediately (elapsed=${elapsed}ms)`);
    assert(attempts === 1, 'Did not execute extra retry attempt after shutdown began');
    assert(batcher.getStats().inFlightRecordCount === 0, 'inFlightRecordCount is 0 after shutdown');
  }

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Unhandled batcher test error:', err);
  process.exit(1);
});
