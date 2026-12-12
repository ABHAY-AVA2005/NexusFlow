const assert = require('assert');
const { describe, it, beforeEach } = require('node:test');
const http = require('http');
const app = require('../src/index');
const alertsRouter = require('../src/routes/alerts.routes');
const { generateTelemetry, SENSORS } = require('../../simulator/simulator');
const { createRuleEngine } = require('../src/engine/ruleEngine');

describe('Final Edge-Case & Boundary QA Tests', () => {
  beforeEach(() => {
    alertsRouter.clearDeliveries();
  });

  it('DELETE /api/alerts/webhook should clear all stored delivery receipts', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    await fetch(`http://127.0.0.1:${port}/api/alerts/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sensorId: 'pump-12', message: 'Test alert' }),
    });

    const delRes = await fetch(`http://127.0.0.1:${port}/api/alerts/webhook`, {
      method: 'DELETE',
    });
    const delData = await delRes.json();

    const getRes = await fetch(`http://127.0.0.1:${port}/api/alerts/webhook`);
    const getData = await getRes.json();
    server.close();

    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(delData.ok, true);
    assert.strictEqual(getData.count, 0);
  });

  it('POST /api/alerts/webhook should cap rolling delivery history at 50 entries', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    for (let i = 1; i <= 55; i++) {
      await fetch(`http://127.0.0.1:${port}/api/alerts/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sensorId: 'turbine-01', message: `Burst #${i}` }),
      });
    }

    const getRes = await fetch(`http://127.0.0.1:${port}/api/alerts/webhook`);
    const getData = await getRes.json();
    server.close();

    assert.strictEqual(getData.count, 50, 'In-memory webhook history must be bounded at 50');
    assert.strictEqual(getData.deliveries[0].message, 'Burst #55');
  });

  it('simulator should force CRITICAL status and high RPM bounds when anomalyRate is 1.0', () => {
    const boiler = SENSORS.find((s) => s.id === 'boiler-04');
    assert.ok(boiler, 'boiler-04 sensor must exist');

    for (let i = 0; i < 25; i++) {
      const record = generateTelemetry(boiler, 1.0);
      assert.strictEqual(record.status, 'CRITICAL');
      assert.strictEqual(record.anomaly, true);
      assert.ok(record.temperature >= 88 && record.temperature <= 105);
      assert.ok(record.rpm >= 3200 && record.rpm <= 3800);
    }
  });

  it('ruleEngine should reject cyclic graphs during compilation', () => {
    const cyclicGraph = {
      nodes: [
        { id: 'n1', type: 'source', config: { field: 'temperature' } },
        { id: 'n2', type: 'filter', config: { field: 'temperature', minimum: 50 } },
      ],
      edges: [
        { source: 'n1', target: 'n2' },
        { source: 'n2', target: 'n1' },
      ],
    };

    assert.throws(() => createRuleEngine(cyclicGraph), /cycle/i);
  });
});