const fs = require('fs');
const path = require('path');
const { createRuleEngine } = require('../server/src/engine/ruleEngine');
const { generateTelemetry, SENSORS } = require('./simulator');

const DEFAULT_RULES = [
  {
    id: 'rule-turbine-overheat',
    name: 'Turbine Thermal Guard',
    graph: {
      nodes: [
        { id: 'src-1', type: 'source', config: { field: 'temperature' } },
        { id: 'flt-1', type: 'filter', config: { field: 'temperature', minimum: 85, maximum: 150 } },
        { id: 'act-1', type: 'action', config: { field: 'temperature', threshold: 88, message: 'Turbine overheat > 88°C' } },
      ],
      edges: [
        { source: 'src-1', target: 'flt-1' },
        { source: 'flt-1', target: 'act-1' },
      ],
    },
  },
  {
    id: 'rule-boiler-pressure',
    name: 'Boiler Pressure Surge',
    graph: {
      nodes: [
        { id: 'src-2', type: 'source', config: { field: 'pressure' } },
        { id: 'flt-2', type: 'filter', config: { field: 'pressure', minimum: 42, maximum: 120 } },
        { id: 'act-2', type: 'action', config: { field: 'pressure', threshold: 48, message: 'Boiler pressure critical > 48 PSI' } },
      ],
      edges: [
        { source: 'src-2', target: 'flt-2' },
        { source: 'flt-2', target: 'act-2' },
      ],
    },
  },
  {
    id: 'rule-pump-vibration',
    name: 'Pump Vibration Anomaly',
    graph: {
      nodes: [
        { id: 'src-3', type: 'source', config: { field: 'vibration' } },
        { id: 'flt-3', type: 'filter', config: { field: 'vibration', minimum: 4.8, maximum: 25 } },
        { id: 'act-3', type: 'action', config: { field: 'vibration', threshold: 5.5, message: 'Excessive mechanical vibration > 5.5 mm/s' } },
      ],
      edges: [
        { source: 'src-3', target: 'flt-3' },
        { source: 'flt-3', target: 'act-3' },
      ],
    },
  },
  {
    id: 'rule-thermal-drift',
    name: 'Adjusted Thermal Drift',
    graph: {
      nodes: [
        { id: 'src-4', type: 'source', config: { field: 'temperature' } },
        { id: 'mth-4', type: 'math', config: { field: 'temperature', factor: 1.05 } },
        { id: 'flt-4', type: 'filter', config: { field: 'temperature', minimum: 80, maximum: 160 } },
        { id: 'act-4', type: 'action', config: { field: 'temperature', threshold: 90, message: 'Adjusted thermal drift breach' } },
      ],
      edges: [
        { source: 'src-4', target: 'mth-4' },
        { source: 'mth-4', target: 'flt-4' },
        { source: 'flt-4', target: 'act-4' },
      ],
    },
  },
];

function calculatePercentile(sortedValues, percentile) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.ceil((percentile / 100) * sortedValues.length) - 1
  );
  return Number(sortedValues[idx].toFixed(3));
}

async function runMultiRuleStressTest({
  eventCount = 2500,
  anomalyRate = 0.25,
  batchSize = 100,
  writeReport = false,
} = {}) {
  const compiledRules = DEFAULT_RULES.map((rule) => ({
    id: rule.id,
    name: rule.name,
    engine: createRuleEngine(rule.graph),
    alertsTriggered: 0,
  }));

  const telemetryBatch = Array.from({ length: eventCount }, (_, idx) =>
    generateTelemetry(SENSORS[idx % SENSORS.length], anomalyRate)
  );

  const batchLatenciesMs = [];
  const heapBefore = process.memoryUsage().heapUsed;
  const startNs = process.hrtime.bigint();

  for (let i = 0; i < telemetryBatch.length; i += batchSize) {
    const chunk = telemetryBatch.slice(i, i + batchSize);
    const chunkStartNs = process.hrtime.bigint();

    await Promise.all(
      chunk.map(async (record) => {
        const results = await Promise.all(
          compiledRules.map((rule) => rule.engine.processTelemetry(record))
        );
        results.forEach((res, rIdx) => {
          if (res && res.alert) {
            compiledRules[rIdx].alertsTriggered++;
          }
        });
      })
    );

    const chunkDurationMs = Number(process.hrtime.bigint() - chunkStartNs) / 1_000_000;
    batchLatenciesMs.push(chunkDurationMs);
  }

  const totalDurationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  const heapAfter = process.memoryUsage().heapUsed;

  const totalEvaluations = eventCount * compiledRules.length;
  const sortedLatencies = [...batchLatenciesMs].sort((a, b) => a - b);
  const avgBatchLatencyMs =
    batchLatenciesMs.reduce((sum, v) => sum + v, 0) / Math.max(1, batchLatenciesMs.length);

  const report = {
    timestamp: new Date().toISOString(),
    concurrentRules: compiledRules.length,
    eventsProcessed: eventCount,
    totalRuleEvaluations: totalEvaluations,
    batchSize,
    totalDurationMs: Number(totalDurationMs.toFixed(2)),
    evaluationsPerSec: Math.round((totalEvaluations / Math.max(totalDurationMs, 1)) * 1000),
    avgBatchLatencyMs: Number(avgBatchLatencyMs.toFixed(3)),
    p95BatchLatencyMs: calculatePercentile(sortedLatencies, 95),
    heapDeltaMB: Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2)),
    ruleBreakdown: compiledRules.map((r) => ({
      id: r.id,
      name: r.name,
      alertsTriggered: r.alertsTriggered,
    })),
  };

  if (writeReport) {
    const reportPath = path.join(__dirname, 'rule-stress-report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  }

  return report;
}

if (require.main === module) {
  runMultiRuleStressTest({ writeReport: true })
    .then((report) => {
      console.log('=== NexusFlow Multi-Rule Concurrent Stress Test ===');
      console.log(`Concurrent Rules   : ${report.concurrentRules}`);
      console.log(`Telemetry Events   : ${report.eventsProcessed}`);
      console.log(`Total Evaluations  : ${report.totalRuleEvaluations}`);
      console.log(`Total Duration     : ${report.totalDurationMs} ms`);
      console.log(`Throughput         : ${report.evaluationsPerSec.toLocaleString()} evals/sec`);
      console.log(`P95 Batch Latency  : ${report.p95BatchLatencyMs} ms (batch=${report.batchSize})`);
      console.log(`Heap Delta         : ${report.heapDeltaMB} MB`);
      console.log('Rule Alerts        :', report.ruleBreakdown);
    })
    .catch((err) => {
      console.error('Multi-rule stress test failed:', err);
      process.exitCode = 1;
    });
}

module.exports = {
  runMultiRuleStressTest,
  DEFAULT_RULES,
};