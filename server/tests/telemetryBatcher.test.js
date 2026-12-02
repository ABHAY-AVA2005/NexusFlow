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

const { createTelemetryBatcher } = require('../src/services/telemetryBatcher.service');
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
