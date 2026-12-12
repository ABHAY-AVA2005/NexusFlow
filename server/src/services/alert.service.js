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
const Alert = require('../models/alert.model');
const { emitAlert, emitRuleExecution } = require('./socketManager');
const { sendWebhookNotifications } = require('./webhookNotifier.service');
const { sendSmsNotifications } = require('./smsNotifier.service');

const _pendingAlerts = new Set();

const trackPending = (promise) => {
  _pendingAlerts.add(promise);
  promise.finally(() => {
    _pendingAlerts.delete(promise);
  });
  return promise;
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
    let savedAlert;

    try {
      savedAlert = await Alert.create(payload);
    } catch (err) {
      // Duplicate alert for same (graphId, telemetryId) -> skip broadcast & notifications
      if (err && (err.code === 11000 || (err.message && err.message.includes('E11000')))) {
        return { alert: null, deduplicated: true };
      }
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
 * Builds lifecycle callbacks (`onAlert`, `onError`) for `liveRuleRegistry.activateRule`.
 *
 * @param {object} rule
 * @param {object} [options={}]
 * @returns {{ onAlert: Function, onError: Function }}
 */
const createRuleLifecycleCallbacks = (rule, options = {}) => {
  const rawRule = rule && typeof rule.toObject === 'function' ? rule.toObject() : (rule || {});
  const graphId = String(rawRule.graphId || rawRule.id || 'unknown').trim();

  return {
    onResult: (result, runtimeSummary) => {
      try {
        emitRuleExecution(runtimeSummary || {
          graphId,
          name: rawRule.name,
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
      console.error(
        `[RuleEngine] Pipeline error in active rule "${graphId}": ${streamErr ? streamErr.message : 'Unknown error'}`
      );
    }
  };
};

/**
 * Awaits all currently pending background alert persistence/notification tasks.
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
  flushPendingAlerts
};
