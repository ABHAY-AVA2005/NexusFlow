/**
 * Alert Orchestration & Persistence Service
 *
 * Bridges live rule evaluations to:
 *  1. Alert payload normalization & deduplicated MongoDB persistence
 *  2. Socket.IO real-time `alert:new` broadcasting
 *  3. Trusted Webhook & Mock SMS notifications with delivery logging
 *
 * Every external/DB side effect is error-isolated so one failed alert or
 * notification never interrupts rule execution or peer rules.
 *
 * @module services/alert.service
 */

const mongoose = require('mongoose');
const config = require('../config/env');
const Alert = require('../models/alert.model');
const Rule = require('../models/rule.model');
const liveRuleRegistry = require('./liveRuleRegistry.service');
const { emitAlert, emitRuleExecution, emitRuleStatus } = require('./socketManager');
const { publishRuleLifecycleEvent } = require('./redis.service');
const { sendWebhookNotifications } = require('./webhookNotifier.service');
const { sendSmsNotifications } = require('./smsNotifier.service');

const _pendingAlerts = new Set();
const _alertCooldowns = new Map();
const MAX_COOLDOWN_ENTRIES = 10000;
const SEVERITY_RANK = { info: 1, warning: 2, critical: 3 };

const trackPending = (promise) => {
  _pendingAlerts.add(promise);
  promise.finally(() => {
    _pendingAlerts.delete(promise);
  });
  return promise;
};

const resolveEffectiveCooldownMs = (rule, result, options = {}) => {
  const candidates = [
    options.cooldownMs,
    result?.cooldownMs,
    rule?.cooldownMs,
    config.alertCooldownMs
  ];
  for (const val of candidates) {
    if (val !== undefined && val !== null && Number.isFinite(Number(val)) && Number(val) >= 0) {
      return Number(val);
    }
  }
  return 0;
};

const reserveAlertCooldown = (cooldownKey, severity, cooldownMs) => {
  if (!cooldownMs || cooldownMs <= 0) {
    return { allowed: true, previousEntry: null };
  }

  const now = Date.now();
  const existing = _alertCooldowns.get(cooldownKey);
  if (existing && existing.expiresAt > now) {
    const prevRank = SEVERITY_RANK[existing.severity] || 2;
    const nextRank = SEVERITY_RANK[severity] || 2;
    // Allow immediate notification only if severity strictly escalates (e.g. warning -> critical)
    if (nextRank <= prevRank) {
      return { allowed: false, previousEntry: existing };
    }
  }

  if (!existing && _alertCooldowns.size >= MAX_COOLDOWN_ENTRIES) {
    const oldestKey = _alertCooldowns.keys().next().value;
    if (oldestKey !== undefined) {
      _alertCooldowns.delete(oldestKey);
    }
  }

  const reservation = {
    expiresAt: now + cooldownMs,
    severity
  };
  _alertCooldowns.set(cooldownKey, reservation);
  return { allowed: true, previousEntry: existing || null, reservation };
};

const rollbackAlertCooldown = (cooldownKey, reservationResult) => {
  if (!reservationResult?.reservation) return;
  if (_alertCooldowns.get(cooldownKey) === reservationResult.reservation) {
    if (reservationResult.previousEntry) {
      _alertCooldowns.set(cooldownKey, reservationResult.previousEntry);
    } else {
      _alertCooldowns.delete(cooldownKey);
    }
  }
};

const clearAlertCooldowns = (graphId) => {
  if (!graphId) {
    _alertCooldowns.clear();
    return;
  }
  const prefix = `${String(graphId).trim()}:`;
  for (const key of _alertCooldowns.keys()) {
    if (key.startsWith(prefix)) {
      _alertCooldowns.delete(key);
    }
  }
};

const clearAlertState = () => {
  _alertCooldowns.clear();
};

const sanitizeRuntimeErrorMessage = (streamErr) => {
  const raw = streamErr && streamErr.message ? String(streamErr.message) : 'Unknown pipeline execution error';
  const scrubbed = raw.replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, 'mongodb://[redacted]').trim();
  return scrubbed.length > 500 ? `${scrubbed.slice(0, 497)}...` : scrubbed;
};

/**
 * Normalizes a rule definition and triggered pipeline output into an Alert document payload.
 *
 * @param {object} rule - Rule definition or Mongoose Rule document.
 * @param {object} result - Output object emitted by compiled rule graph.
 * @returns {object} Normalized Alert creation payload.
 */
const normalizeAlertPayload = (rule, result) => {
  const rawRule = rule && typeof rule.toObject === 'function' ? rule.toObject() : (rule || {});
  const graphId = String(rawRule.graphId || rawRule.id || '').trim();
  const ruleName = String(rawRule.name || 'Untitled Rule').trim();

  const metadata = result && typeof result.metadata === 'object' && result.metadata !== null
    ? result.metadata
    : {};

  const deviceId = String(metadata.deviceId || result?.deviceId || 'unknown').trim();
  const deviceType = String(metadata.deviceType || result?.deviceType || 'unknown').trim();
  const location = String(metadata.location || result?.location || 'unknown').trim();

  // Determine triggered field & numeric value
  let triggeredField = result?.triggeredField ? String(result.triggeredField).trim() : '';
  if (!triggeredField && Array.isArray(rawRule.nodes)) {
    const actionNode = rawRule.nodes.find((n) => n && n.type === 'action' && n.config && n.config.field);
    if (actionNode) {
      triggeredField = String(actionNode.config.field).trim();
    }
  }
  if (!triggeredField) {
    triggeredField = 'temperature';
  }

  let triggeredValue = result?.triggeredValue;
  if (typeof triggeredValue !== 'number' || !Number.isFinite(triggeredValue)) {
    const fallbackVal = result ? result[triggeredField] : undefined;
    triggeredValue = typeof fallbackVal === 'number' && Number.isFinite(fallbackVal) ? fallbackVal : 0;
  }

  const threshold = result?.threshold !== undefined && result?.threshold !== null && Number.isFinite(Number(result.threshold))
    ? Number(result.threshold)
    : null;

  const severity = ['info', 'warning', 'critical'].includes(result?.severity)
    ? result.severity
    : 'warning';

  const message = String(result?.message || 'Threshold exceeded').trim();
  const telemetryId = String(result?._id || result?.id || `synthetic-${Date.now()}`).trim();

  return {
    graphId,
    ruleName,
    deviceId,
    deviceType,
    location,
    severity,
    message,
    triggeredField,
    triggeredValue,
    threshold,
    telemetryId,
    dedupeKey: `${graphId}:${telemetryId}`,
    status: 'open',
    notificationStatus: 'pending'
  };
};

/**
 * Computes aggregate notificationStatus from channel outcomes.
 */
const computeNotificationStatus = (webhookSummary, smsSummary) => {
  const webhookCount = webhookSummary?.configured || 0;
  const smsCount = smsSummary?.enabled ? (smsSummary?.configured || 0) : 0;
  const totalConfigured = webhookCount + smsCount;

  if (totalConfigured === 0) {
    return 'skipped';
  }

  const totalSucceeded = (webhookSummary?.succeeded || 0) + (smsSummary?.succeeded || 0);
  const totalFailed = (webhookSummary?.failed || 0) + (smsSummary?.failed || 0);

  if (totalFailed === 0 && totalSucceeded > 0) return 'sent';
  if (totalSucceeded > 0 && totalFailed > 0) return 'partial';
  return 'failed';
};

/**
 * Persists an alert triggered by a rule, broadcasts it via Socket.IO,
 * and dispatches configured Webhook & Mock SMS notifications safely.
 *
 * @param {object} rule
 * @param {object} result
 * @param {object} [options={}]
 * @returns {Promise<{ alert: object|null, deduplicated: boolean, error?: string }>}
 */
const handleRuleAlert = (rule, result, options = {}) => {
  const work = (async () => {
    if (!result || !result.alert) {
      return { alert: null, deduplicated: false };
    }

    if (mongoose.connection && mongoose.connection.readyState !== 1) {
      return { alert: null, deduplicated: false, error: 'Database not connected' };
    }

    const payload = normalizeAlertPayload(rule, result);
    const cooldownMs = resolveEffectiveCooldownMs(rule, result, options);
    const cooldownKey = `${payload.graphId}:${payload.deviceId}:${payload.triggeredField}`;
    const reservation = reserveAlertCooldown(cooldownKey, payload.severity, cooldownMs);

    if (!reservation.allowed) {
      return { alert: null, deduplicated: true, suppressedByCooldown: true };
    }

    let savedAlert;

    try {
      savedAlert = await Alert.create(payload);
    } catch (err) {
      // Duplicate alert for same (graphId, telemetryId) -> skip broadcast & notifications
      if (err && (err.code === 11000 || (err.message && err.message.includes('E11000')))) {
        return { alert: null, deduplicated: true };
      }
      rollbackAlertCooldown(cooldownKey, reservation);
      console.error(`[AlertService] Failed to persist alert for rule "${payload.graphId}":`, err.message);
      return { alert: null, deduplicated: false, error: err.message };
    }

    const plainAlert = typeof savedAlert.toObject === 'function' ? savedAlert.toObject() : savedAlert;

    // Broadcast to connected Socket.IO clients
    try {
      emitAlert(plainAlert);
    } catch (wsErr) {
      console.error(`[AlertService] Socket.IO broadcast error for alert ${plainAlert._id}:`, wsErr.message);
    }

    // Dispatch external notifications (Webhook + Mock SMS)
    try {
      const [webhookSummary, smsSummary] = await Promise.all([
        sendWebhookNotifications(plainAlert, options.webhookOptions || {}),
        sendSmsNotifications(plainAlert, options.smsOptions || {})
      ]);

      const notificationStatus = computeNotificationStatus(webhookSummary, smsSummary);

      if (mongoose.connection && mongoose.connection.readyState === 1) {
        await Alert.updateOne(
          { _id: plainAlert._id },
          { $set: { notificationStatus } }
        );
        plainAlert.notificationStatus = notificationStatus;
      }
    } catch (notifyErr) {
      console.error(`[AlertService] Notification dispatch error for alert ${plainAlert._id}:`, notifyErr.message);
    }

    return { alert: plainAlert, deduplicated: false };
  })();

  return trackPending(work);
};

/**
 * Synchronizes runtime rule pipeline termination to MongoDB and Socket.IO dashboard clients,
 * using a conditional MongoDB update so stale errors cannot overwrite a concurrent reactivation
 * or emit/publish error notifications for deleted/already-deactivated rules.
 */
const syncRuleRuntimeError = (graphId, ruleName, streamErr, options = {}) => {
  const safeError = sanitizeRuntimeErrorMessage(streamErr);
  const errorAt = new Date();
  const rawExpectedUpdatedAt = typeof options.getExpectedUpdatedAt === 'function'
    ? options.getExpectedUpdatedAt()
    : options.expectedUpdatedAt;
  const expectedUpdatedAt = rawExpectedUpdatedAt ? new Date(rawExpectedUpdatedAt) : null;
  const hasValidExpectedUpdatedAt = Boolean(expectedUpdatedAt && Number.isFinite(expectedUpdatedAt.getTime()));

  const work = (async () => {
    try {
      if (liveRuleRegistry.isRuleActive(graphId)) {
        return { synced: false, reason: 'reactivated' };
      }

      if (mongoose.connection && mongoose.connection.readyState === 1) {
        const filter = { graphId, active: true };
        if (hasValidExpectedUpdatedAt) {
          filter.updatedAt = expectedUpdatedAt;
        }
        const updateResult = await Rule.updateOne(
          filter,
          {
            $set: {
              active: false,
              lastError: safeError,
              lastErrorAt: errorAt
            }
          }
        );

        const matchedCount = typeof updateResult?.matchedCount === 'number'
          ? updateResult.matchedCount
          : (typeof updateResult?.n === 'number' ? updateResult.n : 0);

        if (matchedCount === 0) {
          return { synced: false, reason: 'unmatched' };
        }

        // Only publish error lifecycle hint after MongoDB actually matched and updated an active rule
        await publishRuleLifecycleEvent({ event: 'error', graphId });
      }

      emitRuleStatus({
        graphId,
        name: ruleName,
        event: 'error',
        active: false,
        isLive: false,
        runtime: {
          status: 'error',
          lastError: safeError,
          lastErrorAt: errorAt.toISOString()
        }
      });

      return { synced: true, lastError: safeError };
    } catch (syncErr) {
      console.error(`[AlertService] Failed to synchronize runtime error for rule "${graphId}":`, syncErr.message);
      return { synced: false, error: syncErr.message };
    }
  })();

  return trackPending(work);
};

/**
 * Builds lifecycle callbacks (`onResult`, `onAlert`, `onError`) for `liveRuleRegistry.activateRule`.
 *
 * @param {object} rule
 * @param {object} [options={}]
 * @returns {{ onResult: Function, onAlert: Function, onError: Function }}
 */
const createRuleLifecycleCallbacks = (rule, options = {}) => {
  const rawRule = rule && typeof rule.toObject === 'function' ? rule.toObject() : (rule || {});
  const graphId = String(rawRule.graphId || rawRule.id || 'unknown').trim();
  const ruleName = String(rawRule.name || graphId).trim();
  const defaultExpectedUpdatedAt = rawRule.updatedAt ? new Date(rawRule.updatedAt) : null;

  return {
    onResult: (result, runtimeSummary) => {
      try {
        emitRuleExecution(runtimeSummary || {
          graphId,
          name: ruleName,
          alertTriggered: Boolean(result && result.alert)
        });
        if (typeof options.onResult === 'function') {
          options.onResult(result, runtimeSummary);
        }
      } catch (emitErr) {
        console.error(`[AlertService] Isolated onResult failure for rule "${graphId}":`, emitErr.message);
      }
    },
    onAlert: (result) => {
      handleRuleAlert(rawRule, result, options).catch((err) => {
        console.error(`[AlertService] Isolated onAlert failure for rule "${graphId}":`, err.message);
      });
    },
    onError: (streamErr) => {
      const safeMsg = sanitizeRuntimeErrorMessage(streamErr);
      console.error(`[RuleEngine] Pipeline error in active rule "${graphId}": ${safeMsg}`);
      if (typeof options.onError === 'function') {
        try {
          options.onError(streamErr);
        } catch (_) {}
      }
      const syncOpts = typeof options.getExpectedUpdatedAt === 'function'
        ? { getExpectedUpdatedAt: options.getExpectedUpdatedAt }
        : options.expectedUpdatedAt !== undefined
          ? { expectedUpdatedAt: options.expectedUpdatedAt }
          : defaultExpectedUpdatedAt
            ? { expectedUpdatedAt: defaultExpectedUpdatedAt }
            : {};
      syncRuleRuntimeError(graphId, ruleName, streamErr, syncOpts);
    }
  };
};

/**
 * Awaits all currently pending background alert persistence/notification & rule error sync tasks.
 */
const flushPendingAlerts = async () => {
  if (_pendingAlerts.size === 0) return;
  await Promise.allSettled(Array.from(_pendingAlerts));
};

module.exports = {
  normalizeAlertPayload,
  computeNotificationStatus,
  handleRuleAlert,
  createRuleLifecycleCallbacks,
  flushPendingAlerts,
  clearAlertCooldowns,
  clearAlertState,
  syncRuleRuntimeError
};
