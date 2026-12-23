const assert = require('assert');
const { describe, it } = require('node:test');
const http = require('http');
const webhookDispatcher = require('../../simulator/webhookDispatcher');

describe('Outbound Webhook & Alert Dispatcher QA Tests', () => {
  it('should successfully deliver an alert payload to a webhook endpoint', async () => {
    let receivedPayload = null;

    // Spin up local mock webhook server
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        receivedPayload = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const testUrl = `http://127.0.0.1:${port}/webhook`;

    const alert = {
      sensorId: 'turbine-01',
      temperature: 94.2,
      vibration: 6.1,
      message: 'Critical Overheat Breach',
      severity: 'CRITICAL',
    };

    const result = await webhookDispatcher.dispatchAlert(alert, testUrl, 1);

    server.close();

    assert.strictEqual(result.success, true, 'Webhook must deliver successfully');
    assert.strictEqual(result.attempts, 1, 'Should succeed on first attempt');
    assert.ok(receivedPayload, 'Server must receive payload');
    assert.strictEqual(receivedPayload.sensorId, 'turbine-01');
    assert.strictEqual(receivedPayload.metrics.temperature, 94.2);
  });

  it('should retry delivery upon transient HTTP failures and record attempt logs', async () => {
    let callCount = 0;

    // Mock server that fails on call 1 and succeeds on call 2
    const server = http.createServer((req, res) => {
      callCount++;
      if (callCount === 1) {
        res.writeHead(500);
        res.end('Internal Server Error');
      } else {
        res.writeHead(200);
        res.end('OK');
      }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const testUrl = `http://127.0.0.1:${port}/webhook`;

    const alert = {
      sensorId: 'boiler-04',
      temperature: 98.0,
      vibration: 3.2,
      severity: 'CRITICAL',
    };

    const result = await webhookDispatcher.dispatchAlert(alert, testUrl, 2);

    server.close();

    assert.strictEqual(result.success, true, 'Should succeed on retry attempt');
    assert.strictEqual(result.attempts, 2, 'Must have attempted twice');
    assert.strictEqual(callCount, 2, 'Mock server must have received 2 requests');

    const logs = webhookDispatcher.getLogs();
    assert.ok(logs.length > 0, 'Dispatch logs must be recorded');
    assert.strictEqual(logs[0].status, 'DELIVERED');
  });

  it('should gracefully handle unreachable endpoints and log failure', async () => {
    const unreachableUrl = 'http://127.0.0.1:59999/invalid-endpoint';

    const alert = {
      sensorId: 'pump-12',
      temperature: 88.5,
      vibration: 7.2,
      severity: 'CRITICAL',
    };

    const result = await webhookDispatcher.dispatchAlert(alert, unreachableUrl, 1);

    assert.strictEqual(result.success, false, 'Result must be false for unreachable endpoint');
    assert.strictEqual(result.attempts, 2, 'Must exhaust retries before declaring failure');

    const logs = webhookDispatcher.getLogs();
    assert.strictEqual(logs[0].status, 'FAILED');
    assert.ok(logs[0].error, 'Error message must be recorded in log');
  });
});