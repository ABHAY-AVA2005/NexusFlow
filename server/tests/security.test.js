/**
 * NexusFlow - Security & Input Hardening Test Suite
 *
 * Verifies:
 *  1. HTTP security headers & X-Powered-By suppression
 *  2. Bounded rate limiting (429 Too Many Requests + RateLimit headers)
 *  3. Optional API key auth for REST (X-API-Key / Bearer) and Socket.IO handshake
 *  4. Webhook URL SSRF & embedded-credential blocking
 *  5. Production 500 error sanitization (CWE-209)
 *  6. Controller input validation (whitespace graphId, non-array nodes, bad query types)
 */

const http = require('http');
const express = require('express');
const { io: ioClient } = require('socket.io-client');

const {
  securityHeaders,
  createRateLimiter,
  createApiKeyAuth,
  isAuthorizedSocket,
  safeCompareSecret
} = require('../src/middleware/security');
const { errorHandler } = require('../src/middleware/errorHandler');
const { parseTrustedWebhookUrl } = require('../src/services/webhookNotifier.service');
const ruleRoutes = require('../src/routes/rule.routes');
const telemetryRoutes = require('../src/routes/telemetry.routes');
const alertRoutes = require('../src/routes/alert.routes');
const { Server } = require('socket.io');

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

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Security & Input Hardening Tests');
  console.log('==================================================\n');

  // ----------------------------------------------------
  // Test 1: HTTP Security Headers & Rate Limiting
  // ----------------------------------------------------
  console.log('Test 1: HTTP Security Headers & Rate Limiting');
  {
    const limiter = createRateLimiter({ windowMs: 10000, maxRequests: 2 });
    const app = express();
    app.disable('x-powered-by');
    app.use(securityHeaders);
    app.use('/api', limiter);
    app.get('/api/ping', (req, res) => res.json({ ok: true }));

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const r1 = await fetch(`${baseUrl}/api/ping`);
      assert(r1.status === 200, 'First request succeeds (200)');
      assert(r1.headers.get('x-powered-by') === null, 'X-Powered-By header suppressed');
      assert(r1.headers.get('x-content-type-options') === 'nosniff', 'X-Content-Type-Options=nosniff set');
      assert(r1.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options=DENY set');
      assert(r1.headers.get('referrer-policy') === 'strict-origin-when-cross-origin', 'Referrer-Policy set');
      assert(r1.headers.get('ratelimit-limit') === '2', 'RateLimit-Limit header set');
      assert(r1.headers.get('ratelimit-remaining') === '1', 'RateLimit-Remaining decrements');

      const r2 = await fetch(`${baseUrl}/api/ping`);
      assert(r2.status === 200, 'Second request within limit succeeds (200)');

      const r3 = await fetch(`${baseUrl}/api/ping`);
      assert(r3.status === 429, 'Third request exceeding limit returns HTTP 429');
      assert(Boolean(r3.headers.get('retry-after')), 'Retry-After header set on 429');
    } finally {
      limiter.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  // ----------------------------------------------------
  // Test 2: Optional API Key Auth (REST & Socket.IO)
  // ----------------------------------------------------
  console.log('\nTest 2: Optional API Key Auth (REST & Socket.IO)');
  {
    assert(safeCompareSecret('abc-123', 'abc-123') === true, 'Constant-time secret comparison matches equal keys');
    assert(safeCompareSecret('abc-124', 'abc-123') === false, 'Constant-time secret comparison rejects wrong key');
    assert(safeCompareSecret('short', 'longer-key') === false, 'Constant-time secret comparison rejects mismatched lengths');

    let activeKey = 'super-secret-nexus-key';
    const app = express();
    app.use('/api', createApiKeyAuth({ getApiKey: () => activeKey }));
    app.get('/api/protected', (req, res) => res.json({ status: 'ok' }));

    const server = http.createServer(app);
    const io = new Server(server);
    io.use((socket, next) => {
      if (!isAuthorizedSocket(socket, activeKey)) {
        return next(new Error('Unauthorized: valid API key required.'));
      }
      return next();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const noKeyRes = await fetch(`${baseUrl}/api/protected`);
      assert(noKeyRes.status === 401, 'Rejects REST request missing API key (401)');

      const badKeyRes = await fetch(`${baseUrl}/api/protected`, {
        headers: { 'X-API-Key': 'wrong-key' }
      });
      assert(badKeyRes.status === 401, 'Rejects REST request with invalid X-API-Key (401)');

      const goodHeaderRes = await fetch(`${baseUrl}/api/protected`, {
        headers: { 'X-API-Key': activeKey }
      });
      assert(goodHeaderRes.status === 200, 'Accepts REST request with valid X-API-Key (200)');

      const goodBearerRes = await fetch(`${baseUrl}/api/protected`, {
        headers: { Authorization: `Bearer ${activeKey}` }
      });
      assert(goodBearerRes.status === 200, 'Accepts REST request with valid Bearer token (200)');

      // Open access when API key is unset
      activeKey = '';
      const openRes = await fetch(`${baseUrl}/api/protected`);
      assert(openRes.status === 200, 'Allows open access when API_KEY is unset');
      activeKey = 'super-secret-nexus-key';

      // Socket.IO auth check
      const badSocketErr = await new Promise((resolve) => {
        const s = ioClient(baseUrl, { transports: ['websocket'], forceNew: true });
        s.on('connect_error', (err) => {
          s.disconnect();
          resolve(err.message);
        });
      });
      assert(/Unauthorized/.test(badSocketErr), 'Rejects Socket.IO client missing API key');

      const goodSocketConnected = await new Promise((resolve) => {
        const s = ioClient(baseUrl, {
          transports: ['websocket'],
          forceNew: true,
          auth: { apiKey: activeKey }
        });
        s.on('connect', () => {
          s.disconnect();
          resolve(true);
        });
        s.on('connect_error', () => {
          s.disconnect();
          resolve(false);
        });
      });
      assert(goodSocketConnected === true, 'Accepts Socket.IO client with valid auth.apiKey');
    } finally {
      await io.close();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  // ----------------------------------------------------
  // Test 3: Webhook SSRF & Credential URL Blocking
  // ----------------------------------------------------
  console.log('\nTest 3: Webhook SSRF & Credential URL Validation');
  {
    assert(parseTrustedWebhookUrl('https://hooks.example.com/nexusflow') !== null, 'Allows trusted public HTTPS webhook');
    assert(parseTrustedWebhookUrl('ftp://hooks.example.com/file') === null, 'Rejects non-HTTP(S) protocol');
    assert(parseTrustedWebhookUrl('https://user:pass@hooks.example.com/hook') === null, 'Rejects embedded URL credentials');
    assert(parseTrustedWebhookUrl('http://169.254.169.254/latest/meta-data/') === null, 'Blocks cloud metadata IP 169.254.169.254');
    assert(parseTrustedWebhookUrl('http://metadata.google.internal/computeMetadata/v1/') === null, 'Blocks metadata.google.internal');
    assert(parseTrustedWebhookUrl('http://localhost:5000/hook') === null, 'Blocks localhost by default');
    assert(parseTrustedWebhookUrl('http://127.0.0.1:8080/hook') === null, 'Blocks 127.0.0.1 by default');
    assert(parseTrustedWebhookUrl('http://10.0.0.5/hook') === null, 'Blocks 10.0.0.0/8 private range');
    assert(parseTrustedWebhookUrl('http://172.16.10.2/hook') === null, 'Blocks 172.16.0.0/12 private range');
    assert(parseTrustedWebhookUrl('http://192.168.1.50/hook') === null, 'Blocks 192.168.0.0/16 private range');
    assert(parseTrustedWebhookUrl('http://[::1]:5000/hook') === null, 'Blocks IPv6 loopback [::1]');
    assert(parseTrustedWebhookUrl('http://127.0.0.1:8080/hook', { allowPrivate: true }) !== null, 'Allows private webhook only when explicitly permitted');
  }

  // ----------------------------------------------------
  // Test 4: Production 500 Error Sanitization (CWE-209)
  // ----------------------------------------------------
  console.log('\nTest 4: Production 500 Error Sanitization');
  {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';

    const app = express();
    app.get('/boom', (req, res, next) => next(new Error('mongodb://internal-host:27017 auth failed')));
    app.get('/client-err', (req, res, next) => {
      const err = new Error('Invalid query parameter');
      err.statusCode = 400;
      next(err);
    });
    app.use(errorHandler);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const r500 = await fetch(`${baseUrl}/boom`);
      const b500 = await r500.json();
      assert(r500.status === 500, 'Returns HTTP 500 for unhandled error');
      assert(b500.message === 'Internal Server Error', 'Sanitizes 500 error message in production');
      assert(!('stack' in b500), 'Omits stack trace in production');

      const r400 = await fetch(`${baseUrl}/client-err`);
      const b400 = await r400.json();
      assert(r400.status === 400 && b400.message === 'Invalid query parameter', 'Preserves explicit 400 client error message');
    } finally {
      process.env.NODE_ENV = prevEnv;
      await new Promise((resolve) => server.close(resolve));
    }
  }

  // ----------------------------------------------------
  // Test 5: Controller Input Validation Hardening
  // ----------------------------------------------------
  console.log('\nTest 5: Controller Input Validation Hardening');
  {
    const app = express();
    app.use(express.json());
    app.use('/api/rules', ruleRoutes);
    app.use('/api/telemetry', telemetryRoutes);
    app.use('/api/alerts', alertRoutes);
    app.use(errorHandler);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const spaceGraphRes = await fetch(`${baseUrl}/api/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          graphId: 'bad graph id',
          name: 'Bad Rule',
          nodes: [{ id: 's1', type: 'source', config: {} }],
          edges: []
        })
      });
      assert(spaceGraphRes.status === 400, 'Rejects graphId containing whitespace (400)');

      const badNodesRes = await fetch(`${baseUrl}/api/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          graphId: 'valid-id-1',
          name: 'Bad Nodes',
          nodes: 'not-an-array',
          edges: []
        })
      });
      assert(badNodesRes.status === 400, 'Rejects non-array nodes payload (400)');

      const badActiveQuery = await fetch(`${baseUrl}/api/rules?active=maybe`);
      assert(badActiveQuery.status === 400, 'Rejects invalid ?active query value (400)');

      const badTelQuery = await fetch(`${baseUrl}/api/telemetry?deviceId=a&deviceId=b`);
      assert(badTelQuery.status === 400, 'Rejects array/HPP query param on GET /api/telemetry (400)');

      const badAlertQuery = await fetch(`${baseUrl}/api/alerts?graphId=a&graphId=b`);
      assert(badAlertQuery.status === 400, 'Rejects array/HPP query param on GET /api/alerts (400)');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Unhandled security test error:', err);
  process.exit(1);
});
