const assert = require('assert');
const { describe, it, beforeEach } = require('node:test');
const http = require('http');
const app = require('../src/index');
const alertsRouter = require('../src/routes/alerts.routes');
const webhookDispatcher = require('../../simulator/webhookDispatcher');

describe('Alerts Webhook Route & Dispatcher Integration QA Tests', () => {
  beforeEach(() => {
    alertsRouter.clearDeliveries();
    webhookDispatcher.clearLogs();
  });

  it('POST /api/alerts/webhook should validate payload and return 201 receipt', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const response = await fetch(`http://127.0.0.1:${port}/api/alerts/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sensorId: 'turbine-01',
        severity: 'HIGH',
        message: 'Overheat threshold breached at 94.5°C',
        metrics: { temperature: 94.5, vibration: 6.2 },
      }),
    });

    const data = await response.json();
    server.close();

    assert.strictEqual(response.status, 201);
    assert.strictEqual(data.ok, true);
    assert.ok(data.deliveryId.startsWith('INC-'));
    assert.strictEqual(data.delivery.sensorId, 'turbine-01');
    assert.strictEqual(data.delivery.mockSmsStatus, 'SENT_TO_PLANT_MANAGER');
  });

  it('POST /api/alerts/webhook should reject requests missing sensorId with 400', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const response = await fetch(`http://127.0.0.1:${port}/api/alerts/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Missing sensor identifier' }),
    });

    const data = await response.json();
    server.close();

    assert.strictEqual(response.status, 400);
    assert.strictEqual(data.ok, false);
  });

  it('should deliver alert end-to-end from webhookDispatcher to GET /api/alerts/webhook', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const endpointUrl = `http://127.0.0.1:${port}/api/alerts/webhook`;

    const dispatchResult = await webhookDispatcher.dispatchAlert(
      {
        sensorId: 'boiler-04',
        temperature: 99.1,
        vibration: 4.8,
        severity: 'CRITICAL',
        message: 'Boiler core critical overheat',
      },
      endpointUrl,
      1
    );

    const historyRes = await fetch(endpointUrl);
    const historyData = await historyRes.json();
    server.close();

    assert.strictEqual(dispatchResult.success, true);
    assert.strictEqual(dispatchResult.attempts, 1);
    assert.strictEqual(historyRes.status, 200);
    assert.strictEqual(historyData.count, 1);
    assert.strictEqual(historyData.deliveries[0].sensorId, 'boiler-04');
    assert.strictEqual(historyData.deliveries[0].metrics.temperature, 99.1);
  });
});