const express = require('express');

const router = express.Router();

const MAX_DELIVERIES = 50;
let deliveries = [];

/**
 * POST /api/alerts/webhook
 * Accepts an anomaly alert payload and records a webhook + mock SMS delivery receipt.
 */
router.post('/webhook', (req, res) => {
  const {
    incidentId,
    sensorId,
    severity = 'CRITICAL',
    message,
    metrics = {},
    channel = 'WEBHOOK_AND_MOCK_SMS',
    timestamp,
  } = req.body || {};

  if (!sensorId || typeof sensorId !== 'string' || !sensorId.trim()) {
    return res.status(400).json({
      ok: false,
      message: 'Valid sensorId is required for webhook alert dispatch.',
    });
  }

  const deliveryId = incidentId || `INC-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const receivedAt = new Date().toISOString();

  const deliveryRecord = {
    deliveryId,
    sensorId: sensorId.trim(),
    severity,
    message: message || `Safety threshold breached on ${sensorId.trim()}`,
    metrics,
    channel,
    alertTimestamp: timestamp || receivedAt,
    receivedAt,
    mockSmsStatus: 'SENT_TO_PLANT_MANAGER',
  };

  deliveries.unshift(deliveryRecord);
  if (deliveries.length > MAX_DELIVERIES) {
    deliveries.pop();
  }

  return res.status(201).json({
    ok: true,
    deliveryId,
    channel,
    receivedAt,
    delivery: deliveryRecord,
  });
});

/**
 * GET /api/alerts/webhook
 * Returns the recent in-memory webhook & mock SMS delivery audit log.
 */
router.get('/webhook', (req, res) => {
  res.json({
    ok: true,
    count: deliveries.length,
    deliveries,
  });
});

/**
 * DELETE /api/alerts/webhook
 * Clears in-memory webhook delivery logs (useful for QA resets).
 */
router.delete('/webhook', (req, res) => {
  deliveries = [];
  res.json({ ok: true, count: 0 });
});

router.getDeliveries = () => deliveries;
router.clearDeliveries = () => {
  deliveries = [];
};

module.exports = router;