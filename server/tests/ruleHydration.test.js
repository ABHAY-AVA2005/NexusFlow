/**
 * NexusFlow - Startup Rule Hydration Test Suite
 *
 * Verifies automatic restoration of persisted active rules upon server startup:
 * 1. Empty Database: returns zero counts, registry remains empty.
 * 2. Single Active Rule: restores rule into registry, active count is 1.
 * 3. Multiple Active Rules: restores all active rules in deterministic order.
 * 4. Inactive Rules Ignored: inactive rules remain unregistered.
 * 5. Scope Filtering Preserved: hydrated rules enforce scoped telemetry evaluation.
 * 6. Fault Isolation: invalid/corrupted rule document fails gracefully without blocking subsequent rules or mutating DB.
 * 7. Idempotency: calling hydration twice skips already active rules.
 * 8. Live Telemetry Execution: hydrated rule processes live telemetry and dispatches alert.
 * 9. Database Query Failure: startup hydration rejects if MongoDB query fails.
 * 10. Activation Returning False: unconfirmed activation is counted as failure.
 * 11. Activation Throwing Exception: isolated exception does not halt hydration loop.
 * 12. Registry Cleanup: clearRegistry() cleanly unregisters all hydrated subscriptions.
 * 13. Active Rule with Missing or Empty graphId: counted as failed, subsequent rules hydrate, DB unmutated.
 *
 * Execution:
 *   node tests/ruleHydration.test.js
 */

const mongoose = require('mongoose');
const config = require('../src/config/env');
const Rule = require('../src/models/rule.model');
const liveRuleRegistry = require('../src/services/liveRuleRegistry.service');
const {
  isRuleActive,
  getActiveRule,
  getActiveRuleCount,
  clearRegistry
} = liveRuleRegistry;
const { hydrateRules } = require('../src/services/ruleHydration.service');
const { publishTelemetry } = require('../src/services/telemetryStream.service');

// ==========================================
// Test Runner Harness
// ==========================================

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

// Helper to create a valid visual graph document payload
const makeValidRule = (graphId, overrides = {}) => ({
  graphId,
  name: `Hydration Test Rule ${graphId}`,
  description: 'Rule for startup hydration test suite',
  active: true,
  scope: {
    deviceId: 'all',
    deviceType: 'all',
    location: 'all'
  },
  nodes: [
    { id: 'src-1', type: 'source', config: { field: 'temperature' } },
    { id: 'filter-1', type: 'filter', config: { field: 'temperature', minimum: 10, maximum: 150 } },
    { id: 'math-1', type: 'math', config: { field: 'temperature', factor: 1.0 } },
    { id: 'action-1', type: 'action', config: { field: 'temperature', threshold: 50, message: 'High temperature alert' } }
  ],
  edges: [
    { source: 'src-1', target: 'filter-1' },
    { source: 'filter-1', target: 'math-1' },
    { source: 'math-1', target: 'action-1' }
  ],
  ...overrides
});

// Helper to publish a standard telemetry payload
const sendTelemetry = (overrides = {}) => {
  return publishTelemetry({
    _id: `tel-hydr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    metadata: {
      deviceId: 'sensor-furnace-01',
      deviceType: 'temperature-probe',
      location: 'Foundry-Zone-A'
    },
    temperature: 75.0,
    pressure: 101.3,
    vibration: 0.04,
    ...overrides
  });
};

async function cleanTestData() {
  await Rule.deleteMany({ graphId: { $regex: /^test-hydr-/ } });
  clearRegistry();
}

// ==========================================
// Test Execution Suite
// ==========================================

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Startup Rule Hydration Integration Tests');
  console.log('==================================================\n');

  console.log('--- Setup ---');
  await mongoose.connect(config.mongoUri);
  console.log('  MongoDB connected.');
  await cleanTestData();

  try {
    // ----------------------------------------------------
    // Scenario 1: Empty Database
    // ----------------------------------------------------
    console.log('\nScenario 1: Empty Database');
    {
      await cleanTestData();
      const result = await hydrateRules();

      assert(result.totalFound === 0, 'Returns totalFound: 0 when no active rules exist');
      assert(result.activated === 0, 'Returns activated: 0');
      assert(result.skipped === 0, 'Returns skipped: 0');
      assert(result.failed === 0, 'Returns failed: 0');
      assert(typeof result.durationMs === 'number', 'Reports execution duration in ms');
      assert(getActiveRuleCount() === 0, 'LiveRuleRegistry remains empty');
    }

    // ----------------------------------------------------
    // Scenario 2: Single Active Rule
    // ----------------------------------------------------
    console.log('\nScenario 2: Single Active Rule');
    {
      await cleanTestData();
      const rule = await Rule.create(makeValidRule('test-hydr-single-1', { active: true }));

      const result = await hydrateRules();

      assert(result.totalFound === 1, 'Found 1 active rule');
      assert(result.activated === 1, 'Activated 1 rule successfully');
      assert(result.skipped === 0, 'No rules were skipped');
      assert(result.failed === 0, 'No rules failed');
      assert(isRuleActive('test-hydr-single-1') === true, 'Rule is live in registry');
      assert(getActiveRuleCount() === 1, 'Registry active rule count is 1');
      const activeEntry = getActiveRule('test-hydr-single-1');
      assert(activeEntry !== null, 'Active rule entry exists in registry');
      assert(activeEntry.name === rule.name, 'Registry entry preserves rule metadata name');
    }

    // ----------------------------------------------------
    // Scenario 3: Multiple Active Rules
    // ----------------------------------------------------
    console.log('\nScenario 3: Multiple Active Rules');
    {
      await cleanTestData();
      await Rule.create(makeValidRule('test-hydr-multi-1', { active: true, createdAt: new Date(Date.now() - 3000) }));
      await Rule.create(makeValidRule('test-hydr-multi-2', { active: true, createdAt: new Date(Date.now() - 2000) }));
      await Rule.create(makeValidRule('test-hydr-multi-3', { active: true, createdAt: new Date(Date.now() - 1000) }));

      const result = await hydrateRules();

      assert(result.totalFound === 3, 'Found 3 active rules');
      assert(result.activated === 3, 'All 3 active rules hydrated successfully');
      assert(result.skipped === 0, 'Zero rules skipped');
      assert(result.failed === 0, 'Zero rules failed');
      assert(isRuleActive('test-hydr-multi-1') === true, 'Rule 1 is active');
      assert(isRuleActive('test-hydr-multi-2') === true, 'Rule 2 is active');
      assert(isRuleActive('test-hydr-multi-3') === true, 'Rule 3 is active');
      assert(getActiveRuleCount() === 3, 'Registry active count is 3');
    }

    // ----------------------------------------------------
    // Scenario 4: Inactive Rules Ignored
    // ----------------------------------------------------
    console.log('\nScenario 4: Inactive Rules Ignored');
    {
      await cleanTestData();
      await Rule.create(makeValidRule('test-hydr-ign-act-1', { active: true }));
      await Rule.create(makeValidRule('test-hydr-ign-act-2', { active: true }));
      await Rule.create(makeValidRule('test-hydr-ign-inact-1', { active: false }));
      await Rule.create(makeValidRule('test-hydr-ign-inact-2', { active: false }));

      const result = await hydrateRules();

      assert(result.totalFound === 2, 'Query queried only active: true rules (totalFound: 2)');
      assert(result.activated === 2, 'Activated only the 2 active rules');
      assert(result.skipped === 0, 'No rules were skipped');
      assert(result.failed === 0, 'No rules failed');
      assert(isRuleActive('test-hydr-ign-act-1') === true, 'Active rule 1 is live');
      assert(isRuleActive('test-hydr-ign-act-2') === true, 'Active rule 2 is live');
      assert(isRuleActive('test-hydr-ign-inact-1') === false, 'Inactive rule 1 is NOT in registry');
      assert(isRuleActive('test-hydr-ign-inact-2') === false, 'Inactive rule 2 is NOT in registry');
      assert(getActiveRuleCount() === 2, 'Registry holds exactly 2 active rules');
    }

    // ----------------------------------------------------
    // Scenario 5: Scope Filtering Preserved
    // ----------------------------------------------------
    console.log('\nScenario 5: Scope Filtering Preserved');
    {
      await cleanTestData();
      await Rule.create(makeValidRule('test-hydr-scope-1', {
        active: true,
        scope: {
          deviceId: 'HYDRATED_DEV_1',
          deviceType: 'all',
          location: 'all'
        }
      }));

      const result = await hydrateRules();
      assert(result.activated === 1, 'Hydrated scoped rule successfully');
      assert(isRuleActive('test-hydr-scope-1') === true, 'Rule is active in registry');

      // Publish telemetry from a different device
      sendTelemetry({
        metadata: {
          deviceId: 'OTHER_DEV_99',
          deviceType: 'temperature-probe',
          location: 'Foundry-Zone-A'
        },
        temperature: 90.0
      });

      const entryAfterNonMatching = getActiveRule('test-hydr-scope-1');
      assert(entryAfterNonMatching.executionCount === 0, 'Telemetry for non-matching deviceId is ignored');
      assert(entryAfterNonMatching.alertCount === 0, 'No alert triggered for non-matching telemetry');

      // Publish telemetry matching the rule's deviceId
      sendTelemetry({
        metadata: {
          deviceId: 'HYDRATED_DEV_1',
          deviceType: 'temperature-probe',
          location: 'Foundry-Zone-A'
        },
        temperature: 90.0
      });

      const entryAfterMatching = getActiveRule('test-hydr-scope-1');
      assert(entryAfterMatching.executionCount === 1, 'Matching telemetry executed through hydrated rule');
      assert(entryAfterMatching.alertCount === 1, 'Alert incremented for matching telemetry');
      assert(entryAfterMatching.lastResult.alert === true, 'Alert condition triggered correctly');
    }

    // ----------------------------------------------------
    // Scenario 6: Fault Isolation — Corrupted/Invalid Active Rule
    // ----------------------------------------------------
    console.log('\nScenario 6: Fault Isolation — Corrupted/Invalid Active Rule');
    {
      await cleanTestData();
      // Valid rule 1
      await Rule.create(makeValidRule('test-hydr-fault-valid-1', {
        active: true,
        createdAt: new Date(Date.now() - 3000)
      }));

      // Corrupted rule inserted directly via raw MongoDB driver to bypass Mongoose schema validation
      await Rule.collection.insertOne({
        graphId: 'test-hydr-fault-corrupt-1',
        name: 'Corrupted Rule with Unsupported Node Type',
        description: 'Corrupted document test',
        active: true,
        scope: { deviceId: 'all', deviceType: 'all', location: 'all' },
        nodes: [
          { id: 'src-1', type: 'corrupted-invalid-type', config: {} }
        ],
        edges: [],
        createdAt: new Date(Date.now() - 2000),
        updatedAt: new Date(Date.now() - 2000)
      });

      // Valid rule 2
      await Rule.create(makeValidRule('test-hydr-fault-valid-2', {
        active: true,
        createdAt: new Date(Date.now() - 1000)
      }));

      const result = await hydrateRules();

      assert(result.totalFound === 3, 'Found 3 total active documents');
      assert(result.activated === 2, 'Activated 2 valid rules');
      assert(result.failed === 1, 'Reported 1 failed rule');
      assert(result.skipped === 0, 'Zero rules skipped');
      assert(isRuleActive('test-hydr-fault-valid-1') === true, 'Valid rule 1 is live');
      assert(isRuleActive('test-hydr-fault-valid-2') === true, 'Valid rule 2 is live');
      assert(isRuleActive('test-hydr-fault-corrupt-1') === false, 'Corrupted rule was not activated in registry');
      assert(getActiveRuleCount() === 2, 'Registry has exactly 2 active rules');

      // Verify corrupted rule document in MongoDB was NOT mutated
      const corruptDoc = await Rule.findOne({ graphId: 'test-hydr-fault-corrupt-1' });
      assert(corruptDoc !== null, 'Corrupted document still exists in MongoDB');
      assert(corruptDoc.active === true, 'Corrupted document active flag remains unmutated (active: true)');
    }

    // ----------------------------------------------------
    // Scenario 7: Idempotency
    // ----------------------------------------------------
    console.log('\nScenario 7: Idempotency');
    {
      await cleanTestData();
      await Rule.create(makeValidRule('test-hydr-idemp-1', { active: true }));
      await Rule.create(makeValidRule('test-hydr-idemp-2', { active: true }));

      // First hydration
      const result1 = await hydrateRules();
      assert(result1.totalFound === 2, 'First run found 2 rules');
      assert(result1.activated === 2, 'First run activated 2 rules');
      assert(result1.skipped === 0, 'First run skipped 0 rules');
      assert(getActiveRuleCount() === 2, 'Registry contains 2 active rules after first run');

      // Second hydration immediately without clearing registry
      const result2 = await hydrateRules();
      assert(result2.totalFound === 2, 'Second run found 2 rules');
      assert(result2.activated === 0, 'Second run activated 0 rules (none re-activated)');
      assert(result2.skipped === 2, 'Second run skipped 2 already active rules');
      assert(result2.failed === 0, 'Second run had 0 failures');
      assert(getActiveRuleCount() === 2, 'Registry active rule count remains exactly 2');
    }

    // ----------------------------------------------------
    // Scenario 8: Live Telemetry Execution Through Hydrated Rule
    // ----------------------------------------------------
    console.log('\nScenario 8: Live Telemetry Execution Through Hydrated Rule');
    {
      await cleanTestData();
      await Rule.create(makeValidRule('test-hydr-live-exec-1', {
        active: true,
        nodes: [
          { id: 'src-1', type: 'source', config: { field: 'temperature' } },
          { id: 'filter-1', type: 'filter', config: { field: 'temperature', minimum: 20, maximum: 100 } },
          { id: 'math-1', type: 'math', config: { field: 'temperature', factor: 1.5 } },
          { id: 'action-1', type: 'action', config: { field: 'temperature', threshold: 100, message: 'Critical Overheat' } }
        ],
        edges: [
          { source: 'src-1', target: 'filter-1' },
          { source: 'filter-1', target: 'math-1' },
          { source: 'math-1', target: 'action-1' }
        ]
      }));

      const result = await hydrateRules();
      assert(result.activated === 1, 'Hydrated execution rule successfully');

      // Publish telemetry: temperature = 70 -> math (70 * 1.5 = 105) -> threshold 100 => alert: true
      sendTelemetry({
        temperature: 70.0
      });

      const entry = getActiveRule('test-hydr-live-exec-1');
      assert(entry.executionCount === 1, 'Hydrated rule executed telemetry record');
      assert(entry.alertCount === 1, 'Hydrated rule raised alert');
      assert(entry.lastResult !== null, 'Rule recorded lastResult');
      assert(entry.lastResult.temperature === 105.0, 'Math node calculated scaled temperature (70 * 1.5 = 105.0)');
      assert(entry.lastResult.alert === true, 'Action node flagged alert true');
      assert(entry.lastResult.message === 'Critical Overheat', 'Action node attached custom message');
    }

    // ----------------------------------------------------
    // Scenario 9: Database Query Failure
    // ----------------------------------------------------
    console.log('\nScenario 9: Database Query Failure');
    {
      await cleanTestData();
      const originalFind = Rule.find;
      Rule.find = function () {
        return {
          sort: function () {
            return Promise.reject(new Error('Simulated fatal MongoDB connection failure'));
          }
        };
      };

      let queryError = null;
      try {
        await hydrateRules();
      } catch (err) {
        queryError = err;
      } finally {
        Rule.find = originalFind;
      }

      assert(queryError !== null, 'hydrateRules rejected on initial MongoDB query error');
      assert(
        queryError && queryError.message.includes('Simulated fatal MongoDB connection failure'),
        'Rejection matches database query error'
      );
      assert(getActiveRuleCount() === 0, 'Registry remains clean after database query rejection');
    }

    // ----------------------------------------------------
    // Scenario 10: Activation Returning False
    // ----------------------------------------------------
    console.log('\nScenario 10: Activation Returning False');
    {
      await cleanTestData();
      await Rule.create(makeValidRule('test-hydr-ret-false-1', { active: true }));

      const originalActivate = liveRuleRegistry.activateRule;
      liveRuleRegistry.activateRule = () => false;

      let result;
      try {
        result = await hydrateRules();
      } finally {
        liveRuleRegistry.activateRule = originalActivate;
      }

      assert(result.totalFound === 1, 'Found 1 active rule document');
      assert(result.activated === 0, 'Zero rules activated when activateRule returns false');
      assert(result.failed === 1, 'Rule counted as failed');
      assert(isRuleActive('test-hydr-ret-false-1') === false, 'Rule is not active in registry');
      assert(getActiveRuleCount() === 0, 'Registry has 0 active rules');
    }

    // ----------------------------------------------------
    // Scenario 11: Activation Throwing Exception
    // ----------------------------------------------------
    console.log('\nScenario 11: Activation Throwing Exception');
    {
      await cleanTestData();
      await Rule.create(makeValidRule('test-hydr-throw-1', {
        active: true,
        createdAt: new Date(Date.now() - 2000)
      }));
      await Rule.create(makeValidRule('test-hydr-throw-2', {
        active: true,
        createdAt: new Date(Date.now() - 1000)
      }));

      const originalActivate = liveRuleRegistry.activateRule;
      liveRuleRegistry.activateRule = function (rule) {
        if (rule.graphId === 'test-hydr-throw-1') {
          throw new Error('Simulated unexpected compilation crash');
        }
        return originalActivate.call(liveRuleRegistry, rule);
      };

      let result;
      try {
        result = await hydrateRules();
      } finally {
        liveRuleRegistry.activateRule = originalActivate;
      }

      assert(result.totalFound === 2, 'Found 2 active rule documents');
      assert(result.activated === 1, 'Activated 1 rule despite peer throwing exception');
      assert(result.failed === 1, 'Captured 1 failure for the throwing rule');
      assert(isRuleActive('test-hydr-throw-1') === false, 'Throwing rule is not active');
      assert(isRuleActive('test-hydr-throw-2') === true, 'Healthy rule activated successfully');
      assert(getActiveRuleCount() === 1, 'Registry contains 1 active rule');
    }

    // ----------------------------------------------------
    // Scenario 12: Registry Cleanup (Shutdown Simulation)
    // ----------------------------------------------------
    console.log('\nScenario 12: Registry Cleanup (Shutdown Simulation)');
    {
      await cleanTestData();
      await Rule.create(makeValidRule('test-hydr-shut-1', { active: true }));
      await Rule.create(makeValidRule('test-hydr-shut-2', { active: true }));

      const result = await hydrateRules();
      assert(result.activated === 2, 'Hydrated 2 active rules prior to shutdown simulation');
      assert(getActiveRuleCount() === 2, 'Registry has 2 active rules');

      // Simulate graceful shutdown cleanup
      liveRuleRegistry.clearRegistry();

      assert(getActiveRuleCount() === 0, 'clearRegistry() cleanly emptied registry active count to 0');
      assert(isRuleActive('test-hydr-shut-1') === false, 'Rule 1 is no longer active');
      assert(isRuleActive('test-hydr-shut-2') === false, 'Rule 2 is no longer active');

      // Publish telemetry and verify no lingering execution
      sendTelemetry({ temperature: 80.0 });
      assert(getActiveRuleCount() === 0, 'No subscriptions lingered after cleanup');
    }

    // ----------------------------------------------------
    // Scenario 13: Active Rule with Missing or Empty graphId
    // ----------------------------------------------------
    console.log('\nScenario 13: Active Rule with Missing or Empty graphId');
    {
      await cleanTestData();

      // Valid rule 1
      await Rule.create(makeValidRule('test-hydr-mgraph-valid-1', {
        active: true,
        createdAt: new Date(Date.now() - 3000)
      }));

      // Active document with missing graphId (inserted via raw collection to bypass Mongoose schema validation)
      const missingGraphDoc = {
        name: 'Active Rule Missing graphId',
        description: 'Corrupted document missing graphId field',
        active: true,
        scope: { deviceId: 'all', deviceType: 'all', location: 'all' },
        nodes: [
          { id: 'src-1', type: 'source', config: { field: 'temperature' } },
          { id: 'action-1', type: 'action', config: { field: 'temperature', threshold: 50, message: 'Alert' } }
        ],
        edges: [
          { source: 'src-1', target: 'action-1' }
        ],
        createdAt: new Date(Date.now() - 2500),
        updatedAt: new Date(Date.now() - 2500)
      };
      const missingInsertRes = await Rule.collection.insertOne(missingGraphDoc);

      // Active document with empty string graphId
      const emptyGraphDoc = {
        graphId: '',
        name: 'Active Rule Empty graphId',
        description: 'Corrupted document with empty string graphId',
        active: true,
        scope: { deviceId: 'all', deviceType: 'all', location: 'all' },
        nodes: [
          { id: 'src-1', type: 'source', config: { field: 'temperature' } },
          { id: 'action-1', type: 'action', config: { field: 'temperature', threshold: 50, message: 'Alert' } }
        ],
        edges: [
          { source: 'src-1', target: 'action-1' }
        ],
        createdAt: new Date(Date.now() - 2000),
        updatedAt: new Date(Date.now() - 2000)
      };
      const emptyInsertRes = await Rule.collection.insertOne(emptyGraphDoc);

      // Valid rule 2
      await Rule.create(makeValidRule('test-hydr-mgraph-valid-2', {
        active: true,
        createdAt: new Date(Date.now() - 1000)
      }));

      const result = await hydrateRules();

      assert(result.totalFound === 4, 'Found 4 total active rule documents');
      assert(result.activated === 2, 'Activated 2 valid rules');
      assert(result.failed === 2, 'Both missing and empty graphId documents counted as failed');
      assert(result.skipped === 0, 'Zero rules skipped');
      assert(isRuleActive('test-hydr-mgraph-valid-1') === true, 'Valid rule 1 is live in registry');
      assert(isRuleActive('test-hydr-mgraph-valid-2') === true, 'Valid rule 2 is live in registry');
      assert(getActiveRuleCount() === 2, 'Registry holds exactly 2 active rules');

      // Verify MongoDB documents remain unchanged (active: true preserved, not mutated)
      const persistedMissing = await Rule.collection.findOne({ _id: missingInsertRes.insertedId });
      assert(persistedMissing !== null, 'Document with missing graphId still exists in MongoDB');
      assert(persistedMissing.active === true, 'Document with missing graphId active flag remains true (unmutated)');
      assert(persistedMissing.graphId === undefined, 'Document graphId remains undefined (not mutated)');

      const persistedEmpty = await Rule.collection.findOne({ _id: emptyInsertRes.insertedId });
      assert(persistedEmpty !== null, 'Document with empty graphId still exists in MongoDB');
      assert(persistedEmpty.active === true, 'Document with empty graphId active flag remains true (unmutated)');
      assert(persistedEmpty.graphId === '', 'Document graphId remains empty string (not mutated)');

      // Clean up the raw-inserted documents that don't match the test-hydr- graphId regex
      await Rule.collection.deleteOne({ _id: missingInsertRes.insertedId });
      await Rule.collection.deleteOne({ _id: emptyInsertRes.insertedId });
    }

  } finally {
    console.log('\n--- Teardown ---');
    await cleanTestData();
    await mongoose.disconnect();
    console.log('  Cleaned up test data and closed MongoDB connection.');
  }

  console.log('\n==================================================');
  console.log(` Results: ${passed} passed, ${failed} failed`);
  console.log('==================================================\n');

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test suite error:', err);
  process.exit(1);
});
