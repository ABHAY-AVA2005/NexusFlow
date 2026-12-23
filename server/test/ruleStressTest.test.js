const assert = require('assert');
const { describe, it } = require('node:test');
const { runMultiRuleStressTest, DEFAULT_RULES } = require('../../simulator/ruleStressTest');

describe('Multi-Rule Concurrent Execution Stress QA Tests', () => {
  it('should execute all 4 concurrent RxJS rules across burst telemetry with zero drops', async () => {
    const report = await runMultiRuleStressTest({
      eventCount: 400,
      anomalyRate: 0.3,
      batchSize: 50,
      writeReport: false,
    });

    assert.strictEqual(report.concurrentRules, DEFAULT_RULES.length);
    assert.strictEqual(report.eventsProcessed, 400);
    assert.strictEqual(report.totalRuleEvaluations, 400 * DEFAULT_RULES.length);
    assert.ok(report.evaluationsPerSec > 0, 'Throughput must be positive');
    assert.ok(report.p95BatchLatencyMs < 500, `P95 batch latency (${report.p95BatchLatencyMs}ms) exceeded 500ms`);
  });

  it('should report per-rule alert counts and trigger alerts under high anomaly rate', async () => {
    const report = await runMultiRuleStressTest({
      eventCount: 200,
      anomalyRate: 1.0,
      batchSize: 50,
      writeReport: false,
    });

    assert.strictEqual(report.ruleBreakdown.length, DEFAULT_RULES.length);
    const totalAlerts = report.ruleBreakdown.reduce((sum, r) => sum + r.alertsTriggered, 0);
    assert.ok(totalAlerts > 0, 'High anomaly burst must trigger rule alerts');
  });
});