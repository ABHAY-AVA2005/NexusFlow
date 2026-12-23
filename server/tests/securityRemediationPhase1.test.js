/**
 * NexusFlow - Day 2 Security Remediation (Phase 1) Test Suite
 *
 * Verifies:
 *  1. H-1: Webhook SSRF protection (IPv4-mapped IPv6, DNS validation, address pinning,
 *          private/loopback/link-local/metadata blocking, redirect blocking, normal delivery)
 *  2. H-2: Socket.IO session revocation (user disable, role change/demotion, password reset,
 *          device key revoke, device key delete, blocked post-revocation events & reconnects)
 *  3. M-2: Device API key authorization (blocks skipStream=true including case/HPP variants,
 *          allows normal device bulk ingestion, preserves admin skipStream=true)
 *
 * Execution:
 *   node tests/securityRemediationPhase1.test.js
 */

const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');

const config = require('../src/config/env');
const initDb = require('../src/config/initDb');
const User = require('../src/models/user.model');
const DeviceKey = require('../src/models/deviceKey.model');
const Alert = require('../src/models/alert.model');
const NotificationLog = require('../src/models/notificationLog.model');
const Telemetry = require('../src/models/telemetry.model');

const authRoutes = require('../src/routes/auth.routes');
const userRoutes = require('../src/routes/user.routes');
const deviceKeyRoutes = require('../src/routes/deviceKey.routes');
const telemetryRoutes = require('../src/routes/telemetry.routes');
const { errorHandler } = require('../src/middleware/errorHandler');
const { authenticateRequest } = require('../src/middleware/security');
const { hashPassword, signJwt } = require('../src/services/auth.service');
const {
  initializeSocket,
  emitAlert,
  emitRuleExecution,
  emitRuleStatus,
  disconnectUserSockets,
  disconnectDeviceKeySockets,
  getRecentRevocationCount,
  pruneExpiredRevocations,
  clearSocketState
} = require('../src/services/socketManager');
const {
  parseTrustedWebhookUrl,
  resolveAndValidateWebhookUrl,
  deliverToSingleWebhook
} = require('../src/services/webhookNotifier.service');
const { getTelemetryStream } = require('../src/services/telemetryStream.service');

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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const connectSocket = (baseUrl, options = {}) => new Promise((resolve, reject) => {
  const socket = ioClient(baseUrl, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    ...options
  });
  const timer = setTimeout(() => {
    socket.disconnect();
    reject(new Error('Timed out waiting for Socket.IO connection'));
  }, 5000);
  socket.once('connect', () => {
    clearTimeout(timer);
    resolve(socket);
  });
  socket.once('connect_error', (err) => {
    clearTimeout(timer);
    socket.disconnect();
    reject(err);
  });
});

const waitForDisconnectAndRevoke = (socket, timeoutMs = 4000) => new Promise((resolve) => {
  let revokedPayload = null;
  let disconnected = false;
  const finish = () => {
    clearTimeout(timer);
    resolve({ disconnected, revokedPayload });
  };
  const timer = setTimeout(finish, timeoutMs);
  socket.once('auth:revoked', (payload) => {
    revokedPayload = payload;
  });
  socket.once('disconnect', () => {
    disconnected = true;
    // Allow auth:revoked emitted immediately prior to disconnect to arrive
    setTimeout(finish, 30);
  });
});

const expectConnectRejected = async (baseUrl, options = {}) => {
  try {
    const s = await connectSocket(baseUrl, options);
    s.disconnect();
    return null;
  } catch (err) {
    return err;
  }
};

async function cleanTestData() {
  clearSocketState();
  await User.deleteMany({ email: { $regex: /^test-sec-p1-.*@nexusflow\.local$/ } });
  await DeviceKey.deleteMany({ name: { $regex: /^test-sec-p1-/ } });
  await Alert.deleteMany({ graphId: { $regex: /^test-sec-p1-/ } });
  await NotificationLog.deleteMany({ destination: { $regex: /test-sec-p1|127\.0\.0\.1|hooks\.rebinding/ } });
  await Telemetry.deleteMany({ 'metadata.deviceId': { $regex: /^test-sec-p1-/ } });
}

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Security Remediation Phase 1 Tests');
  console.log(' (H-1 SSRF, H-2 WS Revocation, M-2 skipStream)');
  console.log('==================================================\n');

  await mongoose.connect(config.mongoUri);
  await initDb();
  await cleanTestData();

  const prevAuthRequired = config.authRequired;
  const prevJwtSecret = config.jwtSecret;
  config.jwtSecret = 'test-sec-phase1-jwt-secret-minimum-32-chars!!';
  config.authRequired = true;

  let server;
  let io;
  let localWebhookServer;
  let redirectServer;

  try {
    // ----------------------------------------------------
    // 1. H-1: Webhook SSRF Protection
    // ----------------------------------------------------
    console.log('Test 1 (H-1): Webhook SSRF IPv4-mapped IPv6, DNS validation, pinning & redirect blocking');
    {
      const blockedUrls = [
        ['http://[::ffff:169.254.169.254]/latest/meta-data/', 'Blocks IPv4-mapped IPv6 cloud metadata'],
        ['http://[::ffff:127.0.0.1]:8080/hook', 'Blocks IPv4-mapped IPv6 loopback'],
        ['http://[::ffff:10.0.0.5]/hook', 'Blocks IPv4-mapped IPv6 RFC1918 10/8'],
        ['http://[::ffff:172.16.0.10]/hook', 'Blocks IPv4-mapped IPv6 RFC1918 172.16/12'],
        ['http://[::ffff:192.168.1.2]/hook', 'Blocks IPv4-mapped IPv6 RFC1918 192.168/16'],
        ['http://[::ffff:100.64.1.1]/hook', 'Blocks IPv4-mapped IPv6 CGNAT 100.64/10'],
        ['http://[0:0:0:0:0:ffff:7f00:0001]/hook', 'Blocks expanded IPv4-mapped IPv6 loopback'],
        ['http://[::127.0.0.1]/hook', 'Blocks IPv4-compatible IPv6 loopback'],
        ['http://[64:ff9b::169.254.169.254]/hook', 'Blocks NAT64 cloud metadata IPv6'],
        ['http://[2002:7f00:0001::]/hook', 'Blocks 6to4 IPv6 embedding loopback'],
        ['http://[fc00::1]/hook', 'Blocks IPv6 ULA fc00::/7'],
        ['http://[fd12:3456::1]/hook', 'Blocks IPv6 ULA fd00::/8'],
        ['http://[fe80::1]/hook', 'Blocks IPv6 link-local fe80::/10'],
        ['http://[ff02::1]/hook', 'Blocks IPv6 multicast ff00::/8'],
        ['http://[::]/hook', 'Blocks IPv6 unspecified [::]'],
        ['http://localhost./hook', 'Blocks trailing-dot localhost.'],
        ['http://metadata.google.internal./computeMetadata/v1/', 'Blocks trailing-dot metadata.google.internal.'],
        ['http://0.0.0.0/hook', 'Blocks 0.0.0.0'],
        ['http://100.64.0.1/hook', 'Blocks CGNAT 100.64.0.1'],
        ['http://224.0.0.1/hook', 'Blocks IPv4 multicast 224.0.0.1'],
        ['http://240.0.0.1/hook', 'Blocks IPv4 reserved 240.0.0.1']
      ];

      for (const [url, label] of blockedUrls) {
        assert(parseTrustedWebhookUrl(url, { allowPrivate: false }) === null, label);
      }

      assert(parseTrustedWebhookUrl('https://93.184.216.34/hook', { allowPrivate: false }) !== null, 'Allows public IPv4 literal');
      assert(parseTrustedWebhookUrl('https://[2606:2800:220:1:248:1893:25c8:1946]/hook', { allowPrivate: false }) !== null, 'Allows public IPv6 literal');
      assert(parseTrustedWebhookUrl('https://[::ffff:93.184.216.34]/hook', { allowPrivate: false }) !== null, 'Allows IPv4-mapped public IPv6 literal');

      // DNS resolution validation
      const dnsBlockedCases = [
        { addrs: [{ address: '127.0.0.1', family: 4 }], label: 'Blocks domain resolving to 127.0.0.1' },
        { addrs: [{ address: '169.254.169.254', family: 4 }], label: 'Blocks domain resolving to metadata 169.254.169.254' },
        { addrs: [{ address: '10.20.30.40', family: 4 }], label: 'Blocks domain resolving to private 10.x' },
        { addrs: [{ address: '::1', family: 6 }], label: 'Blocks domain resolving to IPv6 loopback ::1' },
        { addrs: [{ address: '::ffff:a9fe:a9fe', family: 6 }], label: 'Blocks domain resolving to IPv4-mapped metadata IPv6' },
        { addrs: [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }], label: 'Blocks dual-record domain if ANY IP is private' },
        { addrs: [], label: 'Blocks domain resolving to empty record list' }
      ];

      for (const tc of dnsBlockedCases) {
        const res = await resolveAndValidateWebhookUrl('https://hooks.rebinding.example/alert', {
          allowPrivate: false,
          dnsLookup: async () => tc.addrs
        });
        assert(res.ok === false, tc.label);
      }

      const dnsErrRes = await resolveAndValidateWebhookUrl('https://hooks.fail.example/alert', {
        allowPrivate: false,
        dnsLookup: async () => { throw new Error('ENOTFOUND'); }
      });
      assert(dnsErrRes.ok === false, 'Blocks domain when DNS lookup fails');

      const dnsOkRes = await resolveAndValidateWebhookUrl('https://hooks.public.example/alert', {
        allowPrivate: false,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }]
      });
      assert(
        dnsOkRes.ok === true &&
        dnsOkRes.pinnedAddress?.address === '93.184.216.34' &&
        dnsOkRes.pinnedAddress?.family === 4,
        'Allows public DNS resolution and returns pinned IP address'
      );

      // Delivery blocks rebinding domain before invoking transport and does not retry
      const alertDoc = await Alert.create({
        graphId: 'test-sec-p1-ssrf-alert',
        ruleName: 'SSRF Alert',
        deviceId: 'test-sec-p1-dev-ssrf',
        deviceType: 'temp',
        location: 'lab',
        severity: 'critical',
        message: 'SSRF test',
        triggeredValue: 99,
        threshold: 80,
        telemetryId: `tel-sec-p1-${Date.now()}`
      });

      let transportCalled = false;
      const blockedDelivery = await deliverToSingleWebhook(alertDoc, 'https://hooks.rebinding.example/alert', {
        allowPrivate: false,
        maxRetries: 2,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
        httpClient: async () => {
          transportCalled = true;
          return { ok: true, status: 200 };
        }
      });
      assert(
        blockedDelivery.delivered === false &&
        blockedDelivery.attempts === 1 &&
        transportCalled === false,
        'deliverToSingleWebhook blocks DNS-to-metadata before calling HTTP transport (no retries)'
      );

      // DNS pinning passes validated IP directly to transport even if DNS later flips
      let lookupCalls = 0;
      let capturedPinned = null;
      const pinnedDelivery = await deliverToSingleWebhook(alertDoc, 'https://hooks.rebinding.example/alert', {
        allowPrivate: false,
        dnsLookup: async () => {
          lookupCalls += 1;
          return lookupCalls === 1
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '127.0.0.1', family: 4 }];
        },
        httpClient: async (_url, opts) => {
          capturedPinned = opts.pinnedAddress;
          return { ok: true, status: 200 };
        }
      });
      assert(
        pinnedDelivery.delivered === true &&
        lookupCalls === 1 &&
        capturedPinned?.address === '93.184.216.34',
        'deliverToSingleWebhook pins resolved IP address and avoids re-lookup on transport'
      );

      // Real defaultHttpClient delivery + redirect rejection using local test servers
      let receivedWebhookPayload = null;
      localWebhookServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
          receivedWebhookPayload = JSON.parse(raw);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise((resolve) => localWebhookServer.listen(0, '127.0.0.1', resolve));
      const hookPort = localWebhookServer.address().port;

      const realOk = await deliverToSingleWebhook(alertDoc, `http://127.0.0.1:${hookPort}/test-sec-p1`, {
        allowPrivate: true,
        maxRetries: 0
      });
      assert(
        realOk.delivered === true &&
        realOk.httpStatus === 200 &&
        receivedWebhookPayload?.alertId === String(alertDoc._id),
        'defaultHttpClient preserves normal JSON webhook delivery'
      );

      let redirectTargetHit = false;
      redirectServer = http.createServer((req, res) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: `http://127.0.0.1:${hookPort}/redirected-target` });
          res.end();
          return;
        }
        redirectTargetHit = true;
        res.writeHead(200);
        res.end();
      });
      await new Promise((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
      const redirPort = redirectServer.address().port;

      const redirRes = await deliverToSingleWebhook(alertDoc, `http://127.0.0.1:${redirPort}/redirect`, {
        allowPrivate: true,
        maxRetries: 0
      });
      assert(
        redirRes.delivered === false && redirectTargetHit === false,
        'defaultHttpClient rejects 3xx redirects without following them'
      );
    }

    // ----------------------------------------------------
    // Setup Express + Socket.IO Server for H-2 & M-2
    // ----------------------------------------------------
    const app = express();
    app.use(express.json({ limit: config.jsonBodyLimit }));
    app.use('/api/auth', authRoutes);
    app.use('/api', authenticateRequest());
    app.use('/api/users', userRoutes);
    app.use('/api/device-keys', deviceKeyRoutes);
    app.use('/api/telemetry', telemetryRoutes);
    app.use(errorHandler);

    server = http.createServer(app);
    io = initializeSocket(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // Provision admin
    await User.create({
      username: 'test-sec-p1-admin',
      email: 'test-sec-p1-admin@nexusflow.local',
      passwordHash: await hashPassword('AdminStrong!123'),
      role: 'admin',
      active: true
    });
    const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test-sec-p1-admin@nexusflow.local', password: 'AdminStrong!123' })
    });
    const adminLoginBody = await adminLoginRes.json();
    const adminToken = adminLoginBody.data.token;

    const createUserAndToken = async (suffix, role) => {
      const email = `test-sec-p1-${suffix}@nexusflow.local`;
      const createRes = await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ username: `test-sec-p1-${suffix}`, email, password: 'UserStrong!123', role })
      });
      const createBody = await createRes.json();
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'UserStrong!123' })
      });
      const loginBody = await loginRes.json();
      return { id: createBody.data._id, token: loginBody.data.token, email };
    };

    const createDeviceKeyViaApi = async (name, deviceId) => {
      const res = await fetch(`${baseUrl}/api/device-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ name, scope: { deviceId, deviceType: 'furnace', location: 'zone-p1' } })
      });
      const body = await res.json();
      return { keyId: body.data.keyId, rawKey: body.data.apiKey };
    };

    // ----------------------------------------------------
    // 2. H-2: Socket.IO Revocation Integration Tests
    // ----------------------------------------------------
    console.log('\nTest 2 (H-2): Socket.IO revocation on user disable, demotion, password reset & key revoke/delete');
    {
      // 2A: User disabled while connected
      const disabledUser = await createUserAndToken('disable', 'operator');
      const disabledSock = await connectSocket(baseUrl, { auth: { token: disabledUser.token } });
      let disabledGotPostRevokeEvent = false;
      disabledSock.on('alert:new', () => { disabledGotPostRevokeEvent = true; });
      disabledSock.on('rule:status', () => { disabledGotPostRevokeEvent = true; });
      disabledSock.on('rule:executed', () => { disabledGotPostRevokeEvent = true; });

      const disabledWait = waitForDisconnectAndRevoke(disabledSock);
      const disableRes = await fetch(`${baseUrl}/api/users/${disabledUser.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ active: false })
      });
      // Immediately broadcast protected events after HTTP revocation returns
      emitAlert({
        _id: new mongoose.Types.ObjectId(),
        graphId: 'test-sec-p1-post-disable',
        ruleName: 'Post Disable',
        deviceId: 'test-sec-p1-d',
        severity: 'critical',
        message: 'Should not reach disabled user',
        status: 'open',
        triggeredValue: 95,
        threshold: 80
      });
      emitRuleExecution({ graphId: 'test-sec-p1-post-disable', executionCount: 1, alertCount: 1, alertTriggered: true });
      emitRuleStatus({ graphId: 'test-sec-p1-post-disable', event: 'activated', active: true, isLive: true });

      const disableOutcome = await disabledWait;
      const disabledReconnectErr = await expectConnectRejected(baseUrl, { auth: { token: disabledUser.token } });
      assert(
        disableRes.status === 200 &&
        disableOutcome.disconnected === true &&
        disableOutcome.revokedPayload?.code === 'SESSION_REVOKED',
        'Disabling user immediately emits auth:revoked and disconnects active Socket.IO socket'
      );
      assert(disabledGotPostRevokeEvent === false, 'Disabled user socket receives zero protected dashboard events after revocation');
      assert(disabledReconnectErr && /Unauthorized/.test(disabledReconnectErr.message), 'Disabled user cannot reconnect to Socket.IO');

      // 2B: User demoted (operator -> viewer) while connected
      const demotedUser = await createUserAndToken('demote', 'operator');
      const demotedSock = await connectSocket(baseUrl, { auth: { token: demotedUser.token } });
      const demoteWait = waitForDisconnectAndRevoke(demotedSock);
      const demoteRes = await fetch(`${baseUrl}/api/users/${demotedUser.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ role: 'viewer' })
      });
      const demoteOutcome = await demoteWait;
      const demotedReconnectSock = await connectSocket(baseUrl, { auth: { token: demotedUser.token } });
      const demotedIngestAck = await new Promise((resolve) => {
        demotedReconnectSock.emit('telemetry:send', {
          deviceId: 'test-sec-p1-demote-dev',
          deviceType: 'furnace',
          location: 'zone-p1',
          temperature: 70,
          pressure: 100,
          vibration: 0.01
        }, resolve);
      });
      demotedReconnectSock.disconnect();
      assert(
        demoteRes.status === 200 &&
        demoteOutcome.disconnected === true &&
        demoteOutcome.revokedPayload?.code === 'SESSION_REVOKED',
        'Demoting user immediately disconnects active Socket.IO socket'
      );
      assert(
        demotedIngestAck.status === 'error' && /Forbidden/.test(demotedIngestAck.message),
        'Demoted user reconnecting as viewer is blocked from telemetry:send'
      );

      // 2C: User password reset while connected (plus tokenVersion check)
      const resetUser = await createUserAndToken('pwreset', 'operator');
      const resetSock = await connectSocket(baseUrl, { auth: { token: resetUser.token } });
      const resetWait = waitForDisconnectAndRevoke(resetSock);
      const resetRes = await fetch(`${baseUrl}/api/users/${resetUser.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ password: 'NewResetPassword!456' })
      });
      const resetOutcome = await resetWait;
      const resetOldWsErr = await expectConnectRejected(baseUrl, { auth: { token: resetUser.token } });
      assert(
        resetRes.status === 200 &&
        resetOutcome.disconnected === true &&
        resetOutcome.revokedPayload?.code === 'SESSION_REVOKED',
        'Password reset immediately emits auth:revoked and disconnects active Socket.IO socket'
      );
      assert(
        resetOldWsErr && /Unauthorized/.test(resetOldWsErr.message),
        'Pre-reset JWT is rejected on Socket.IO reconnect after password reset (tokenVersion)'
      );

      // 2D: Device key revoked while connected
      const revKey = await createDeviceKeyViaApi('test-sec-p1-key-revoke', 'test-sec-p1-dev-rev');
      const revSock = await connectSocket(baseUrl, { auth: { apiKey: revKey.rawKey } });
      const revWait = waitForDisconnectAndRevoke(revSock);
      const revRes = await fetch(`${baseUrl}/api/device-keys/${revKey.keyId}/revoke`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      const revOutcome = await revWait;
      const revReconnectErr = await expectConnectRejected(baseUrl, { auth: { apiKey: revKey.rawKey } });
      assert(
        revRes.status === 200 &&
        revOutcome.disconnected === true &&
        revOutcome.revokedPayload?.code === 'SESSION_REVOKED',
        'Revoking device key immediately emits auth:revoked and disconnects active device socket'
      );
      assert(revReconnectErr && /Unauthorized/.test(revReconnectErr.message), 'Revoked device key cannot reconnect to Socket.IO');

      // 2E: Device key deleted while connected
      const delKey = await createDeviceKeyViaApi('test-sec-p1-key-delete', 'test-sec-p1-dev-del');
      const delSock = await connectSocket(baseUrl, { auth: { apiKey: delKey.rawKey } });
      const delWait = waitForDisconnectAndRevoke(delSock);
      const delRes = await fetch(`${baseUrl}/api/device-keys/${delKey.keyId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      const delOutcome = await delWait;
      const delReconnectErr = await expectConnectRejected(baseUrl, { auth: { apiKey: delKey.rawKey } });
      assert(
        delRes.status === 200 &&
        delOutcome.disconnected === true &&
        delOutcome.revokedPayload?.code === 'SESSION_REVOKED',
        'Deleting device key immediately emits auth:revoked and disconnects active device socket'
      );
      assert(delReconnectErr && /Unauthorized/.test(delReconnectErr.message), 'Deleted device key cannot reconnect to Socket.IO');
    }

    // ----------------------------------------------------
    // 3. M-2: Device API Key Authorization (skipStream=true)
    // ----------------------------------------------------
    console.log('\nTest 3 (M-2): Device principal blocked from skipStream=true; admin preserved');
    {
      const bulkKey = await createDeviceKeyViaApi('test-sec-p1-key-bulk', 'test-sec-p1-dev-bulk');
      const streamEvents = [];
      const streamSub = getTelemetryStream().subscribe((rec) => {
        if (rec?.metadata?.deviceId === 'test-sec-p1-dev-bulk') {
          streamEvents.push(rec);
        }
      });

      const sampleBulk = [{
        deviceId: 'test-sec-p1-dev-bulk',
        deviceType: 'furnace',
        location: 'zone-p1',
        temperature: 120,
        pressure: 102,
        vibration: 0.08
      }];

      try {
        // Blocked for device key (?skipStream=true, mixed case, array HPP)
        const devSkipRes = await fetch(`${baseUrl}/api/telemetry/bulk?skipStream=true`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': bulkKey.rawKey },
          body: JSON.stringify(sampleBulk)
        });
        const devSkipCaseRes = await fetch(`${baseUrl}/api/telemetry/bulk?skipStream=TRUE`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': bulkKey.rawKey },
          body: JSON.stringify(sampleBulk)
        });
        const devSkipArrayRes = await fetch(`${baseUrl}/api/telemetry/bulk?skipStream=false&skipStream=true`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': bulkKey.rawKey },
          body: JSON.stringify(sampleBulk)
        });
        const persistedAfterBlocked = await Telemetry.countDocuments({ 'metadata.deviceId': 'test-sec-p1-dev-bulk' });

        assert(devSkipRes.status === 403, 'Device key POST /api/telemetry/bulk?skipStream=true returns HTTP 403');
        assert(devSkipCaseRes.status === 403, 'Device key POST /api/telemetry/bulk?skipStream=TRUE returns HTTP 403');
        assert(devSkipArrayRes.status === 403, 'Device key array ?skipStream=false&skipStream=true returns HTTP 403');
        assert(persistedAfterBlocked === 0 && streamEvents.length === 0, 'Blocked skipStream=true persists 0 records and emits 0 stream events');

        // Normal device key bulk ingestion still works and publishes to stream
        const devNormalRes = await fetch(`${baseUrl}/api/telemetry/bulk`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': bulkKey.rawKey },
          body: JSON.stringify(sampleBulk)
        });
        await wait(30);
        assert(
          devNormalRes.status === 201 && streamEvents.length === 1,
          'Device key bulk ingestion without skipStream succeeds (201) and publishes to RxJS stream'
        );

        // Admin skipStream=true remains preserved
        const adminSkipRes = await fetch(`${baseUrl}/api/telemetry/bulk?skipStream=true`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify([{
            ...sampleBulk[0],
            temperature: 135
          }])
        });
        await wait(30);
        const totalPersisted = await Telemetry.countDocuments({ 'metadata.deviceId': 'test-sec-p1-dev-bulk' });
        assert(
          adminSkipRes.status === 201 && totalPersisted === 2 && streamEvents.length === 1,
          'Admin skipStream=true persists record (201) and skips RxJS stream publication'
        );
      } finally {
        streamSub.unsubscribe();
      }
    }

    // ----------------------------------------------------
    // 4. Socket.IO Revocation Hardening (Races, Multi-Socket, Middleware, In-Flight DB, Isolation, TTL)
    // ----------------------------------------------------
    console.log('\nTest 4: Socket.IO revocation races, multi-socket, middleware, in-flight DB, isolation & TTL');
    {
      // 4A: Multiple simultaneous sockets per user + unrelated user isolation
      const multiUser = await createUserAndToken('multiuser', 'operator');
      const bystanderUser = await createUserAndToken('bystander', 'viewer');
      const uSock1 = await connectSocket(baseUrl, { auth: { token: multiUser.token } });
      const uSock2 = await connectSocket(baseUrl, { auth: { token: multiUser.token } });
      const bystanderSock = await connectSocket(baseUrl, { auth: { token: bystanderUser.token } });

      let bystanderAlertCount = 0;
      let bystanderDisconnected = false;
      bystanderSock.on('alert:new', () => { bystanderAlertCount += 1; });
      bystanderSock.on('disconnect', () => { bystanderDisconnected = true; });

      const w1 = waitForDisconnectAndRevoke(uSock1);
      const w2 = waitForDisconnectAndRevoke(uSock2);
      const multiDisableRes = await fetch(`${baseUrl}/api/users/${multiUser.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ active: false })
      });
      emitAlert({
        _id: new mongoose.Types.ObjectId(),
        graphId: 'test-sec-p1-bystander-alert',
        ruleName: 'Bystander Check',
        deviceId: 'test-sec-p1-d',
        severity: 'warning',
        message: 'Still connected',
        status: 'open',
        triggeredValue: 81,
        threshold: 80
      });
      const [out1, out2] = await Promise.all([w1, w2]);
      await wait(60);
      assert(
        multiDisableRes.status === 200 &&
        out1.disconnected && out1.revokedPayload?.code === 'SESSION_REVOKED' &&
        out2.disconnected && out2.revokedPayload?.code === 'SESSION_REVOKED',
        'Disabling user disconnects all simultaneous sockets for that user'
      );
      assert(
        bystanderDisconnected === false && bystanderAlertCount === 1,
        'Unrelated user socket remains connected and continues receiving alert:new'
      );
      bystanderSock.disconnect();

      // 4B: Multiple simultaneous sockets per device key + unrelated device key isolation
      const multiKey = await createDeviceKeyViaApi('test-sec-p1-key-multi', 'test-sec-p1-dev-multi');
      const otherKey = await createDeviceKeyViaApi('test-sec-p1-key-other', 'test-sec-p1-dev-other');
      const dkSock1 = await connectSocket(baseUrl, { auth: { apiKey: multiKey.rawKey } });
      const dkSock2 = await connectSocket(baseUrl, { auth: { apiKey: multiKey.rawKey } });
      const otherDkSock = await connectSocket(baseUrl, { auth: { apiKey: otherKey.rawKey } });
      let otherDkDisconnected = false;
      otherDkSock.on('disconnect', () => { otherDkDisconnected = true; });

      const dw1 = waitForDisconnectAndRevoke(dkSock1);
      const dw2 = waitForDisconnectAndRevoke(dkSock2);
      const multiRevRes = await fetch(`${baseUrl}/api/device-keys/${multiKey.keyId}/revoke`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      const [dout1, dout2] = await Promise.all([dw1, dw2]);
      const otherDkAck = await new Promise((resolve) => {
        otherDkSock.emit('telemetry:send', {
          deviceId: 'test-sec-p1-dev-other',
          deviceType: 'furnace',
          location: 'zone-p1',
          temperature: 68,
          pressure: 100,
          vibration: 0.02
        }, resolve);
      });
      await wait(40);
      assert(
        multiRevRes.status === 200 &&
        dout1.disconnected && dout1.revokedPayload?.code === 'SESSION_REVOKED' &&
        dout2.disconnected && dout2.revokedPayload?.code === 'SESSION_REVOKED',
        'Revoking device key disconnects all simultaneous sockets for that key'
      );
      assert(
        otherDkDisconnected === false && otherDkAck?.status === 'success',
        'Unrelated device-key socket remains connected and can still send telemetry'
      );
      otherDkSock.disconnect();

      // 4C: Revocation during Telemetry.create() (persisted record still enters stream, revoked sender gets error & no broadcast)
      const inFlightKey = await createDeviceKeyViaApi('test-sec-p1-key-inflight', 'test-sec-p1-dev-inflight');
      const dashObserverUser = await createUserAndToken('observer', 'viewer');
      const dashObserverSock = await connectSocket(baseUrl, { auth: { token: dashObserverUser.token } });
      const inFlightSock = await connectSocket(baseUrl, { auth: { apiKey: inFlightKey.rawKey } });

      let dashGotInFlightBroadcast = false;
      dashObserverSock.on('telemetry:received', (evt) => {
        if (evt?.data?.metadata?.deviceId === 'test-sec-p1-dev-inflight') {
          dashGotInFlightBroadcast = true;
        }
      });

      const inFlightStreamEvents = [];
      const inFlightSub = getTelemetryStream().subscribe((rec) => {
        if (rec?.metadata?.deviceId === 'test-sec-p1-dev-inflight') {
          inFlightStreamEvents.push(rec);
        }
      });

      const origTelemetryCreate = Telemetry.create.bind(Telemetry);
      let revokeTriggeredDuringCreate = false;
      Telemetry.create = async (...args) => {
        const doc = await origTelemetryCreate(...args);
        if (doc?.metadata?.deviceId === 'test-sec-p1-dev-inflight' && !revokeTriggeredDuringCreate) {
          revokeTriggeredDuringCreate = true;
          disconnectDeviceKeySockets(inFlightKey.keyId, 'Revoked during Telemetry.create');
        }
        return doc;
      };

      try {
        const inFlightOutcome = await new Promise((resolve) => {
          let ackResult = null;
          let disconnected = false;
          const finish = () => resolve({ ackResult, disconnected });
          const timer = setTimeout(finish, 1500);
          inFlightSock.once('disconnect', () => {
            disconnected = true;
            setTimeout(() => { clearTimeout(timer); finish(); }, 80);
          });
          inFlightSock.emit('telemetry:send', {
            deviceId: 'test-sec-p1-dev-inflight',
            deviceType: 'furnace',
            location: 'zone-p1',
            temperature: 91,
            pressure: 103,
            vibration: 0.05
          }, (ack) => {
            ackResult = ack;
          });
        });

        await wait(60);
        const persistedInFlightCount = await Telemetry.countDocuments({ 'metadata.deviceId': 'test-sec-p1-dev-inflight' });
        assert(
          revokeTriggeredDuringCreate === true &&
          persistedInFlightCount === 1 &&
          inFlightStreamEvents.length === 1,
          'Telemetry persisted before mid-flight revocation still enters DB and RxJS stream'
        );
        assert(
          inFlightOutcome.disconnected === true &&
          inFlightOutcome.ackResult?.status !== 'success' &&
          dashGotInFlightBroadcast === false,
          'Mid-flight revoked socket does not receive success ack or broadcast telemetry:received'
        );
      } finally {
        Telemetry.create = origTelemetryCreate;
        inFlightSub.unsubscribe();
        dashObserverSock.disconnect();
      }

      // 4D: Revocation inside socket.use() blocks inbound events before handler runs
      const mwKey = await createDeviceKeyViaApi('test-sec-p1-key-mw', 'test-sec-p1-dev-mw');
      const mwSock = await connectSocket(baseUrl, { auth: { apiKey: mwKey.rawKey } });
      const serverIo = io;
      const serverSock = Array.from(serverIo.sockets.sockets.values()).find(
        (s) => s.data?.auth?.keyId === mwKey.keyId
      );
      let protectedHandlerRan = false;
      serverSock.on('protected:custom', () => { protectedHandlerRan = true; });
      serverSock.data.auth = { authenticated: true, type: 'revoked', role: 'revoked', revoked: true };
      const mwWait = waitForDisconnectAndRevoke(mwSock);
      mwSock.emit('protected:custom', { attempt: true });
      const mwOutcome = await mwWait;
      assert(
        protectedHandlerRan === false && mwOutcome.disconnected === true,
        'socket.use() rejects protected inbound events from revoked sockets and disconnects them'
      );

      // 4E: Mid-handshake revocation race (delayed authenticateSocket)
      const raceServer = http.createServer(express());
      const raceIo = initializeSocket(raceServer, {
        revocationTtlMs: 80,
        authenticateSocket: async (sock) => {
          const mode = sock.handshake?.auth?.mode;
          await wait(80);
          if (mode === 'device') {
            return {
              ok: true,
              principal: { authenticated: true, type: 'deviceKey', role: 'device', keyId: 'dk-race-001', scope: { deviceId: 'all', deviceType: 'all', location: 'all' } }
            };
          }
          return {
            ok: true,
            principal: { authenticated: true, type: 'user', role: 'admin', userId: 'u-race-001', username: 'racer' }
          };
        }
      });
      await new Promise((resolve) => raceServer.listen(0, '127.0.0.1', resolve));
      const raceUrl = `http://127.0.0.1:${raceServer.address().port}`;
      try {
        const raceUserPromise = expectConnectRejected(raceUrl, { auth: { mode: 'user' } });
        await wait(20);
        disconnectUserSockets('u-race-001', 'Revoked mid-handshake');
        const raceUserErr = await raceUserPromise;
        const userRoomSize = raceIo.sockets.adapter.rooms.get('user:u-race-001')?.size || 0;
        const dashRoomSize = raceIo.sockets.adapter.rooms.get('dashboard')?.size || 0;
        assert(
          raceUserErr && /revoked|Unauthorized/i.test(raceUserErr.message) &&
          userRoomSize === 0 && dashRoomSize === 0,
          'User socket revoked during delayed handshake is rejected and never joins dashboard/user rooms'
        );

        const raceDevPromise = expectConnectRejected(raceUrl, { auth: { mode: 'device' } });
        await wait(20);
        disconnectDeviceKeySockets('dk-race-001', 'Revoked mid-handshake');
        const raceDevErr = await raceDevPromise;
        const devRoomSize = raceIo.sockets.adapter.rooms.get('deviceKey:dk-race-001')?.size || 0;
        assert(
          raceDevErr && /revoked|Unauthorized/i.test(raceDevErr.message) &&
          devRoomSize === 0,
          'Device-key socket revoked during delayed handshake is rejected and never joins deviceKey room'
        );

        // 4F: Recent-revocation tracking TTL and cleanup (isolated delta so prior 60s entries do not mask expiry)
        const countBeforeTtlTest = getRecentRevocationCount();
        disconnectUserSockets('u-ttl-expiry-001', 'TTL test user', { ttlMs: 80 });
        disconnectDeviceKeySockets('dk-ttl-expiry-001', 'TTL test device', { ttlMs: 80 });
        assert(
          getRecentRevocationCount() === countBeforeTtlTest + 2,
          'Recent revocations are tracked for active TTL window'
        );
        await wait(140);
        pruneExpiredRevocations();
        assert(
          getRecentRevocationCount() === countBeforeTtlTest,
          'Expired recent-revocation entries are pruned cleanly after TTL (by background timer or pruneExpiredRevocations)'
        );
      } finally {
        await raceIo.close();
        await new Promise((resolve) => raceServer.close(resolve));
      }
    }

    // ----------------------------------------------------
    // 5. Password Reset tokenVersion JWT Revocation
    // ----------------------------------------------------
    console.log('\nTest 5: tokenVersion JWT invalidation across REST and Socket.IO after password reset');
    {
      const tvUser = await createUserAndToken('tvcheck', 'operator');
      const tvLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: tvUser.email, password: 'UserStrong!123' })
      });
      const tvCookie = (tvLoginRes.headers.get('set-cookie') || '').split(';')[0];
      const tvOldBearer = (await tvLoginRes.json()).data.token;

      // Legacy token without tv claim works while tokenVersion === 0
      const legacyNoTvToken = signJwt({
        sub: tvUser.id,
        username: 'test-sec-p1-tvcheck',
        email: tvUser.email,
        role: 'operator'
      }, { secret: config.jwtSecret, expiresInSeconds: 300 });
      const preResetLegacyMe = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${legacyNoTvToken}` }
      });
      const preResetLegacyBody = await preResetLegacyMe.json();
      assert(
        preResetLegacyMe.status === 200 && preResetLegacyBody.data?.authenticated === true,
        'Legacy JWT without tv claim remains accepted while user tokenVersion is 0'
      );

      // Tampered non-integer tv claim is rejected
      const tamperedTvToken = signJwt({
        sub: tvUser.id,
        username: 'test-sec-p1-tvcheck',
        email: tvUser.email,
        role: 'operator',
        tv: '0'
      }, { secret: config.jwtSecret, expiresInSeconds: 300 });
      const tamperedTvRes = await fetch(`${baseUrl}/api/telemetry`, {
        headers: { Authorization: `Bearer ${tamperedTvToken}` }
      });
      assert(tamperedTvRes.status === 401, 'JWT with non-integer tampered tv claim is rejected (401)');

      // Reset password -> increments tokenVersion to 1
      const tvResetRes = await fetch(`${baseUrl}/api/users/${tvUser.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ password: 'RotatedPassword!789' })
      });
      assert(tvResetRes.status === 200, 'Admin password reset succeeds (200)');

      const oldBearerRest = await fetch(`${baseUrl}/api/telemetry`, {
        headers: { Authorization: `Bearer ${tvOldBearer}` }
      });
      const oldCookieRest = await fetch(`${baseUrl}/api/telemetry`, {
        headers: { Cookie: tvCookie }
      });
      const oldLegacyRest = await fetch(`${baseUrl}/api/telemetry`, {
        headers: { Authorization: `Bearer ${legacyNoTvToken}` }
      });
      const oldMeRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: tvCookie }
      });
      const oldMeBody = await oldMeRes.json();
      const oldWsErr = await expectConnectRejected(baseUrl, { auth: { token: tvOldBearer } });

      assert(oldBearerRest.status === 401, 'Old Bearer JWT rejected on REST after password reset (401)');
      assert(oldCookieRest.status === 401, 'Old HttpOnly cookie JWT rejected on REST after password reset (401)');
      assert(oldLegacyRest.status === 401, 'Pre-rollout JWT without tv claim rejected after password reset (401)');
      assert(oldMeBody.data?.authenticated === false, 'GET /api/auth/me treats revoked cookie JWT as unauthenticated');
      assert(oldWsErr && /Unauthorized/.test(oldWsErr.message), 'Old JWT rejected on Socket.IO handshake after password reset');

      // Re-login with new password issues fresh token with incremented tv
      const newLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: tvUser.email, password: 'RotatedPassword!789' })
      });
      const newLoginBody = await newLoginRes.json();
      const newToken = newLoginBody.data?.token;
      const newRestRes = await fetch(`${baseUrl}/api/telemetry`, {
        headers: { Authorization: `Bearer ${newToken}` }
      });
      const newWsSock = await connectSocket(baseUrl, { auth: { token: newToken } });
      newWsSock.disconnect();
      assert(
        newLoginRes.status === 200 && newRestRes.status === 200,
        'Fresh JWT obtained after password reset works for REST and Socket.IO'
      );
    }
  } finally {
    config.authRequired = prevAuthRequired;
    config.jwtSecret = prevJwtSecret;
    if (typeof authRoutes.stopRateLimiter === 'function') {
      authRoutes.stopRateLimiter();
    }
    if (io) await io.close();
    if (server && server.listening) await new Promise((resolve) => server.close(resolve));
    if (localWebhookServer && localWebhookServer.listening) await new Promise((resolve) => localWebhookServer.close(resolve));
    if (redirectServer && redirectServer.listening) await new Promise((resolve) => redirectServer.close(resolve));
    await cleanTestData();
    await mongoose.disconnect();
  }

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch(async (err) => {
  console.error('Unhandled securityRemediationPhase1 test error:', err);
  try {
    await cleanTestData();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
