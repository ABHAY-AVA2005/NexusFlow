const http = require('http');
class WebhookDispatcher {
  constructor() {
    this.logs = [];
  }

  /**
   * Dispatches an anomaly alert to an external webhook endpoint with retries
   * @param {Object} alert - { sensorId, temperature, vibration, message, severity, timestamp }
   * @param {string} targetUrl - Webhook URL endpoint
   * @param {number} maxRetries - Maximum retry attempts on failure
   */
  async dispatchAlert(alert, targetUrl = process.env.ALERT_WEBHOOK_URL || 'http://127.0.0.1:5000/api/alerts/webhook', maxRetries = 2) {
    const payload = {
      incidentId: `INC-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      timestamp: alert.timestamp || new Date().toISOString(),
      sensorId: alert.sensorId,
      severity: alert.severity || 'CRITICAL',
      message: alert.message || `Safety threshold breached on ${alert.sensorId}`,
      metrics: {
        temperature: alert.temperature,
        vibration: alert.vibration,
      },
      channel: 'SMS_AND_WEBHOOK',
    };

    let attempt = 0;
    let delivered = false;
    let lastError = null;

    while (attempt <= maxRetries && !delivered) {
      attempt++;
      try {
        await this._sendHttpRequest(targetUrl, payload);
        delivered = true;
        this._recordLog(payload.incidentId, targetUrl, 'DELIVERED', attempt, null);
        return { success: true, incidentId: payload.incidentId, attempts: attempt };
      } catch (err) {
        lastError = err.message || err.code || (err.errors && err.errors[0]?.message) || 'Network Error';
        // Exponential backoff delay before retry
        if (attempt <= maxRetries) {
          await new Promise((res) => setTimeout(res, 50 * Math.pow(2, attempt)));
        }
      }
    }

    this._recordLog(payload.incidentId, targetUrl, 'FAILED', attempt, lastError);
    return { success: false, incidentId: payload.incidentId, attempts: attempt, error: lastError };
  }

  _sendHttpRequest(targetUrl, payload) {
    return new Promise((resolve, reject) => {
      try {
        const parsed = new URL(targetUrl);
        const data = JSON.stringify(payload);

        const req = http.request(
          {
            hostname: parsed.hostname,
            port: parsed.port || 80,
            path: parsed.pathname,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(data),
            },
            timeout: 1500,
          },
          (res) => {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              res.resume();
              resolve();
            } else {
              reject(new Error(`Server responded with status code ${res.statusCode}`));
            }
          }
        );

        req.on('error', (err) => reject(err));
        req.on('timeout', () => {
          req.destroy();
          reject(new Error('Request timed out'));
        });

        req.write(data);
        req.end();
      } catch (err) {
        reject(err);
      }
    });
  }

  _recordLog(incidentId, endpoint, status, attempts, error) {
    this.logs.unshift({
      incidentId,
      endpoint,
      status,
      attempts,
      error,
      timestamp: new Date().toISOString(),
    });
    // Keep last 30 logs in memory
    if (this.logs.length > 30) this.logs.pop();
  }

  getLogs() {
    return this.logs;
  }

  clearLogs() {
    this.logs = [];
  }
}

module.exports = new WebhookDispatcher();