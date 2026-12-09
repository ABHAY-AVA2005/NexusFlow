/**
 * NexusFlow - Telemetry Load Testing & Benchmark Script
 *
 * Benchmarks bulk telemetry ingestion against MongoDB Time-Series storage,
 * measuring sustained throughput (writes/sec), error rate, and request latency
 * percentiles (min, avg, p50, p95, p99, max).
 *
 * Usage:
 *   node scripts/loadTest.js
 *   node scripts/loadTest.js --total=20000 --batch=1000 --concurrency=6
 *   node scripts/loadTest.js --url=http://localhost:5000 --total=10000 --batch=500
 */

const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const config = require('../src/config/env');
const initDb = require('../src/config/initDb');
const telemetryRoutes = require('../src/routes/telemetry.routes');
const { errorHandler } = require('../src/middleware/errorHandler');
const Telemetry = require('../src/models/telemetry.model');
const { telemetryBatcher } = require('../src/services/telemetryBatcher.service');

function parseArgs(argv) {
  const opts = {
    total: 15000,
    batch: 1000,
    concurrency: 6,
    mode: 'direct',
    url: null,
    keep: false
  };

  for (const arg of argv) {
    if (arg.startsWith('--total=')) opts.total = Number.parseInt(arg.split('=')[1], 10) || opts.total;
    else if (arg.startsWith('--batch=')) opts.batch = Number.parseInt(arg.split('=')[1], 10) || opts.batch;
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number.parseInt(arg.split('=')[1], 10) || opts.concurrency;
    else if (arg.startsWith('--mode=')) opts.mode = arg.split('=')[1] === 'buffered' ? 'buffered' : 'direct';
    else if (arg.startsWith('--url=')) opts.url = arg.split('=')[1];
    else if (arg === '--keep') opts.keep = true;
  }

  return opts;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

function buildPayloadBatch(runId, offset, count) {
  const devices = ['turbine-01', 'furnace-02', 'compressor-03', 'boiler-04'];
  const locations = ['zone-alpha', 'zone-beta', 'zone-gamma'];
  const baseMs = Date.now();
  const batch = new Array(count);

  for (let i = 0; i < count; i += 1) {
    const seq = offset + i;
    batch[i] = {
      timestamp: new Date(baseMs + seq).toISOString(),
      metadata: {
        deviceId: `loadtest-${runId}-${devices[seq % devices.length]}`,
        deviceType: 'industrial-sensor',
        location: locations[seq % locations.length]
      },
      temperature: Number((65 + (seq % 45) * 0.5).toFixed(2)),
      pressure: Number((100 + (seq % 20) * 0.25).toFixed(2)),
      vibration: Number((0.01 + (seq % 10) * 0.005).toFixed(4))
    };
  }
  return batch;
}

async function runLoadTest() {
  const opts = parseArgs(process.argv.slice(2));
  const runId = Date.now().toString(36);
  let httpServer = null;
  let ownsMongo = false;
  let baseUrl = opts.url;

  console.log('\n==================================================');
  console.log(' NexusFlow: Telemetry Load Test & Benchmark');
  console.log('==================================================');
  console.log(` Run ID:       ${runId}`);
  console.log(` Mode:         ${opts.mode}`);
  console.log(` Total Target: ${opts.total} records`);
  console.log(` Batch Size:   ${opts.batch} records/request`);
  console.log(` Concurrency:  ${opts.concurrency} workers`);

  await mongoose.connect(config.mongoUri);
  ownsMongo = true;
  await initDb();

  if (!baseUrl) {
    const app = express();
    app.use(express.json({ limit: config.jsonBodyLimit }));
    app.use('/api/telemetry', telemetryRoutes);
    app.use(errorHandler);

    httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
    console.log(` Target:       ${baseUrl} (ephemeral benchmark server)`);
  } else {
    console.log(` Target:       ${baseUrl}`);
  }
  console.log('--------------------------------------------------\n');

  // Pre-build serialized JSON request bodies outside the timed benchmark window
  const requestBatches = [];
  for (let offset = 0; offset < opts.total; offset += opts.batch) {
    const size = Math.min(opts.batch, opts.total - offset);
    const records = buildPayloadBatch(runId, offset, size);
    requestBatches.push({
      count: size,
      body: JSON.stringify(records)
    });
  }

  const endpointPath = opts.mode === 'buffered'
    ? '/api/telemetry/bulk?buffered=true'
    : '/api/telemetry/bulk';

  let nextIdx = 0;
  let totalInserted = 0;
  let totalFailed = 0;
  let requestsOk = 0;
  let requestsFailed = 0;
  const latenciesMs = [];

  const worker = async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= requestBatches.length) return;

      const reqItem = requestBatches[idx];
      const reqStart = process.hrtime.bigint();
      try {
        const res = await fetch(`${baseUrl}${endpointPath}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: reqItem.body
        });
        const json = await res.json();
        const elapsedMs = Number(process.hrtime.bigint() - reqStart) / 1e6;
        latenciesMs.push(elapsedMs);

        if (res.ok) {
          requestsOk += 1;
          if (opts.mode === 'buffered') {
            totalInserted += json.data?.acceptedCount || reqItem.count;
          } else {
            totalInserted += json.data?.insertedCount || 0;
          }
        } else {
          requestsFailed += 1;
          totalFailed += reqItem.count;
        }
      } catch (err) {
        const elapsedMs = Number(process.hrtime.bigint() - reqStart) / 1e6;
        latenciesMs.push(elapsedMs);
        requestsFailed += 1;
        totalFailed += reqItem.count;
      }
    }
  };

  const benchStartNs = process.hrtime.bigint();
  const workers = Array.from({ length: Math.min(opts.concurrency, requestBatches.length) }, () => worker());
  await Promise.all(workers);

  if (opts.mode === 'buffered' && httpServer) {
    await telemetryBatcher.flush();
  }

  const totalElapsedSec = Number(process.hrtime.bigint() - benchStartNs) / 1e9;
  const totalElapsedMs = totalElapsedSec * 1000;

  const persistedInDb = await Telemetry.countDocuments({
    'metadata.deviceId': { $regex: new RegExp(`^loadtest-${runId}-`) }
  });

  const sortedLat = [...latenciesMs].sort((a, b) => a - b);
  const sumLat = sortedLat.reduce((acc, v) => acc + v, 0);
  const avgLat = sortedLat.length ? sumLat / sortedLat.length : 0;
  const throughput = totalElapsedSec > 0 ? persistedInDb / totalElapsedSec : 0;
  const errorRatePct = opts.total > 0 ? (totalFailed / opts.total) * 100 : 0;

  console.log('Benchmark Results:');
  console.log(`  Requests Sent:     ${requestBatches.length} (${requestsOk} ok, ${requestsFailed} failed)`);
  console.log(`  Records Target:    ${opts.total}`);
  console.log(`  Records Reported:  ${totalInserted}`);
  console.log(`  Records in DB:     ${persistedInDb}`);
  console.log(`  Total Duration:    ${totalElapsedMs.toFixed(2)} ms (${totalElapsedSec.toFixed(3)} s)`);
  console.log(`  Throughput:        ${Math.round(throughput).toLocaleString()} writes/sec`);
  console.log(`  Error Rate:        ${errorRatePct.toFixed(2)}%`);
  console.log('  Latency (ms/req):');
  console.log(`    min: ${ (sortedLat[0] || 0).toFixed(2) } | avg: ${avgLat.toFixed(2)} | p50: ${percentile(sortedLat, 50).toFixed(2)} | p95: ${percentile(sortedLat, 95).toFixed(2)} | p99: ${percentile(sortedLat, 99).toFixed(2)} | max: ${(sortedLat[sortedLat.length - 1] || 0).toFixed(2)}`);
  console.log(`  5,000 writes/sec:  ${throughput >= 5000 ? 'TARGET MET ✓' : 'BELOW TARGET ✗'}`);
  console.log('==================================================\n');

  if (!opts.keep) {
    const cleaned = await Telemetry.deleteMany({
      'metadata.deviceId': { $regex: new RegExp(`^loadtest-${runId}-`) }
    });
    console.log(`Cleanup: removed ${cleaned.deletedCount} synthetic benchmark documents.\n`);
  }

  if (httpServer) {
    await telemetryBatcher.shutdown();
    await new Promise((resolve) => httpServer.close(resolve));
  }
  if (ownsMongo) {
    await mongoose.disconnect();
  }

  if (requestsFailed > 0 || persistedInDb !== opts.total) {
    process.exit(1);
  }
}

runLoadTest().catch(async (err) => {
  console.error('Load test failed:', err);
  try {
    await telemetryBatcher.shutdown();
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  } catch (_) {}
  process.exit(1);
});
