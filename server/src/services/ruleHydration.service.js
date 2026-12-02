/**
 * NexusFlow - Startup Rule Hydration Service
 *
 * Automatically restores persisted active visual rules from MongoDB into the
 * LiveRuleRegistry upon backend server startup, ensuring uninterrupted rule execution
 * across application restarts and crash recoveries.
 *
 * Architecture & Guarantees:
 * 1. Database Failure Policy: If the initial MongoDB query fails, the hydration promise
 *    rejects immediately, preventing the server from accepting external traffic with an
 *    incomplete or unhydrated rule state.
 * 2. Sequential Activation: Active rules are processed sequentially in deterministic order
 *    (sorted by createdAt ascending).
 * 3. Idempotency: Rules already running in the live registry are safely skipped.
 * 4. Post-Activation State Verification: Validates that activateRule() produced an active,
 *    unclosed subscription in the registry; does not assume success from lack of exception.
 * 5. Per-Rule Fault Isolation: An individual invalid or corrupted rule cannot block
 *    subsequent valid rules from activating or crash the startup sequence.
 * 6. State Preservation: Persisted active flags in MongoDB are never mutated on failure.
 *
 * @module services/ruleHydration.service
 */

const Rule = require('../models/rule.model');
const liveRuleRegistry = require('./liveRuleRegistry.service');
const { createRuleLifecycleCallbacks } = require('./alert.service');

/**
 * Hydrates all persisted active rules from MongoDB into the live in-memory registry.
 *
 * @param {object} [options={}] - Optional execution overrides.
 * @param {object} [options.filter] - Custom MongoDB query filter (defaults to { active: true }).
 * @returns {Promise<{totalFound: number, activated: number, skipped: number, failed: number, durationMs: number}>}
 * @throws {Error} If the initial MongoDB query fails.
 */
const hydrateRules = async (options = {}) => {
  const startTime = Date.now();

  const summary = {
    totalFound: 0,
    activated: 0,
    skipped: 0,
    failed: 0,
    durationMs: 0
  };

  // Step 1: Query MongoDB for all persisted active rules.
  // CRITICAL: If the database query itself fails, reject immediately so the server
  // startup sequence halts rather than starting in an uninitialized state.
  let activeRules;
  try {
    const filter = options.filter || { active: true };
    activeRules = await Rule.find(filter).sort({ createdAt: 1 });
  } catch (queryError) {
    console.error(`[RuleHydration] CRITICAL: Failed to query active rules from database: ${queryError.message}`);
    throw queryError;
  }

  summary.totalFound = activeRules.length;

  if (summary.totalFound === 0) {
    summary.durationMs = Date.now() - startTime;
    console.log('[RuleHydration] No persisted active rules found to hydrate.');
    return summary;
  }

  console.log(`[RuleHydration] Found ${summary.totalFound} active rule(s) to hydrate. Beginning sequential activation...`);

  // Step 2: Process rules sequentially with per-rule fault isolation
  for (const rule of activeRules) {
    // Explicitly validate graphId: must be a non-empty string.
    // Do NOT fall back to _id, and do not mutate the persisted MongoDB document.
    const rawGraphId = rule && typeof rule.graphId === 'string' ? rule.graphId.trim() : '';

    if (!rawGraphId) {
      summary.failed += 1;
      console.error(
        '[RuleHydration] Encountered active rule document with missing or empty graphId. Skipping activation.'
      );
      continue;
    }

    const graphId = rawGraphId;

    try {
      // Step 2a: Idempotency check - Skip if already active in registry
      if (liveRuleRegistry.isRuleActive(graphId)) {
        summary.skipped += 1;
        console.log(`[RuleHydration] Rule "${graphId}" is already active in registry. Skipping duplicate activation.`);
        continue;
      }

      // Step 2b: Call registry activation with alert & error lifecycle callbacks
      const activationResult = liveRuleRegistry.activateRule(rule, createRuleLifecycleCallbacks(rule));

      // Step 2c: Verify actual registry state post-activation
      // Do not count activation as successful merely because activateRule() did not throw
      const isNowActive = activationResult !== false &&
                          (activationResult == null || activationResult.activated !== false) &&
                          liveRuleRegistry.isRuleActive(graphId);

      if (isNowActive) {
        summary.activated += 1;
        console.log(`[RuleHydration] Successfully hydrated rule "${graphId}".`);
      } else {
        summary.failed += 1;
        console.error(
          `[RuleHydration] Failed to activate rule "${graphId}": ` +
          `activateRule did not produce an active registry entry (result: ${JSON.stringify(activationResult)}).`
        );
      }
    } catch (ruleError) {
      // Step 2d: Fault isolation - An individual rule compile/activation failure
      // must NOT halt the hydration of subsequent rules or mutate the database document.
      summary.failed += 1;
      console.error(
        `[RuleHydration] Failed to activate rule "${graphId}": ${ruleError.message}. ` +
        `Preserving persisted state and continuing hydration.`
      );
    }
  }

  summary.durationMs = Date.now() - startTime;

  console.log(
    `[RuleHydration] Hydration sequence completed in ${summary.durationMs}ms: ` +
    `${summary.activated} activated, ${summary.skipped} skipped, ${summary.failed} failed ` +
    `(out of ${summary.totalFound} total).`
  );

  return summary;
};

module.exports = {
  hydrateRules
};
