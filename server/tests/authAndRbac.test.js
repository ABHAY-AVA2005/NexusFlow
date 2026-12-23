/**
 * NexusFlow - Authentication, RBAC & Device-Scoped API Keys Test Suite
 *
 * Verifies:
 *  1. Scrypt password hashing & verification
 *  2. HS256 JWT signing, expiration, signature & alg=none tampering rejection
 *  3. Auth endpoints (/api/auth/login, /logout, /me) with HttpOnly cookie & Bearer JWT
 *  4. RBAC enforcement across admin, operator, and viewer roles (REST & Socket.IO)
 *  5. Admin user management (/api/users) + self-deactivation/demotion guards
 *  6. Device-scoped API key lifecycle (/api/device-keys), REST/WS ingestion scoping,
 *     cross-device spoofing rejection (403), route isolation (403), and revocation (401)
 *
 * Execution:
 *   node tests/authAndRbac.test.js
 */

const http = require('http');
const { spawnSync } = require('child_process');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');

const config = require('../src/config/env');
const initDb = require('../src/config/initDb');
const User = require('../src/models/user.model');
const DeviceKey = require('../src/models/deviceKey.model');
const Rule = require('../src/models/rule.model');
const Alert = require('../src/models/alert.model');
const Telemetry = require('../src/models/telemetry.model');

const authRoutes = require('../src/routes/auth.routes');
const userRoutes = require('../src/routes/user.routes');
const deviceKeyRoutes = require('../src/routes/deviceKey.routes');
const telemetryRoutes = require('../src/routes/telemetry.routes');
const ruleRoutes = require('../src/routes/rule.routes');
const alertRoutes = require('../src/routes/alert.routes');
const { errorHandler } = require('../src/middleware/errorHandler');
const { authenticateRequest, authenticateSocket } = require('../src/middleware/security');
const {
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  bootstrapAdminUser,
  getJwtSecret
} = require('../src/services/auth.service');
const { Server } = require('socket.io');
const {
  initializeSocket,
  emitAlert,
  emitRuleExecution,
  emitRuleStatus,
  clearSocketState
} = require('../src/services/socketManager');
const { clearRegistry } = require('../src/services/liveRuleRegistry.service');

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

async function cleanTestData() {
  clearRegistry();
  clearSocketState();
  await User.deleteMany({ email: { $regex: /^test-auth-.*@nexusflow\.local$/ } });
  await DeviceKey.deleteMany({ name: { $regex: /^test-auth-/ } });
  await Rule.deleteMany({ graphId: { $regex: /^test-auth-/ } });
  await Alert.deleteMany({ graphId: { $regex: /^test-auth-/ } });
  await Telemetry.deleteMany({ 'metadata.deviceId': { $regex: /^test-auth-/ } });
}

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Auth, RBAC & Device-Scoped Key Tests');
  console.log('==================================================\n');

  await mongoose.connect(config.mongoUri);
  await initDb();
  await cleanTestData();

  const prevAuthRequired = config.authRequired;
  const prevJwtSecret = config.jwtSecret;
  config.jwtSecret = 'test-super-secret-jwt-key-minimum-32-chars!!';
  config.authRequired = true;

  let server;
  let io;

  try {
    // ----------------------------------------------------
    // Test 1: Password Hashing & JWT Primitives
    // ----------------------------------------------------
    console.log('Test 1: Password hashing (scrypt) & JWT primitives');
    {
      const hash = await hashPassword('StrongPass!123');
      assert(hash.startsWith('scrypt$'), 'Password stored with scrypt prefix and salt');
      assert(await verifyPassword('StrongPass!123', hash) === true, 'Verifies matching password');
      assert(await verifyPassword('WrongPass!123', hash) === false, 'Rejects incorrect password');

      let shortRejected = false;
      try {
        await hashPassword('short');
      } catch (_) {
        shortRejected = true;
      }
      assert(shortRejected, 'Rejects passwords shorter than 8 characters');

      const token = signJwt({ sub: 'u1', role: 'admin' }, { secret: config.jwtSecret, expiresInSeconds: 60 });
      const claims = verifyJwt(token, { secret: config.jwtSecret });
      assert(claims && claims.sub === 'u1' && claims.role === 'admin', 'Signs and verifies valid HS256 JWT');

      const parts = token.split('.');
      const tampered = `${parts[0]}.${parts[1]}.tamperedSig`;
      assert(verifyJwt(tampered, { secret: config.jwtSecret }) === null, 'Rejects tampered JWT signature');

      const algNoneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      assert(verifyJwt(`${algNoneHeader}.${parts[1]}.`, { secret: config.jwtSecret }) === null, 'Rejects alg=none JWT');

      const expired = signJwt({ sub: 'u1' }, { secret: config.jwtSecret, expiresInSeconds: -5 });
      assert(verifyJwt(expired, { secret: config.jwtSecret }) === null, 'Rejects expired JWT');
    }

    // ----------------------------------------------------
    // Test 2: Setup Server with Full Auth/RBAC & Seed Users
    // ----------------------------------------------------
    console.log('\nTest 2: Login, Cookie/Bearer Auth & Bootstrap');
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    app.use('/api', authenticateRequest({ required: true }));
    app.use('/api/telemetry', telemetryRoutes);
    app.use('/api/rules', ruleRoutes);
    app.use('/api/alerts', alertRoutes);
    app.use('/api/users', userRoutes);
    app.use('/api/device-keys', deviceKeyRoutes);
    app.use(errorHandler);

    server = http.createServer(app);
    io = initializeSocket(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // Bootstrap initial admin via env simulation
    const adminPass = 'AdminPass!2026';
    const adminUser = await User.create({
      username: 'test-auth-admin',
      email: 'test-auth-admin@nexusflow.local',
      passwordHash: await hashPassword(adminPass),
      role: 'admin',
      active: true
    });

    // Rejects unauthenticated access when authRequired=true
    const unauthRes = await fetch(`${baseUrl}/api/rules`);
    assert(unauthRes.status === 401, 'Rejects unauthenticated GET /api/rules with HTTP 401');

    // Invalid login returns 401
    const badLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test-auth-admin@nexusflow.local', password: 'WrongPassword' })
    });
    assert(badLoginRes.status === 401, 'Rejects bad password login with HTTP 401');

    // Valid login sets HttpOnly cookie & returns token
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test-auth-admin@nexusflow.local', password: adminPass })
    });
    const loginBody = await loginRes.json();
    const setCookieHeader = loginRes.headers.get('set-cookie') || '';
    const adminCookie = setCookieHeader.split(';')[0];
    assert(loginRes.status === 200 && loginBody.data?.user?.role === 'admin', 'Admin login returns HTTP 200 and user role');
    assert(setCookieHeader.includes('HttpOnly') && adminCookie.startsWith(`${config.authCookieName}=`), 'Sets HttpOnly JWT cookie on login');

    // Cookie works for /api/auth/me
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: adminCookie }
    });
    const meBody = await meRes.json();
    assert(meRes.status === 200 && meBody.data?.authenticated === true && meBody.data?.user?.email === adminUser.email, 'GET /api/auth/me authenticates via HttpOnly cookie');

    // Logout clears cookie
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST' });
    const logoutCookie = logoutRes.headers.get('set-cookie') || '';
    assert(
      logoutRes.status === 200 &&
      logoutCookie.includes(`${config.authCookieName}=;`) &&
      (logoutCookie.includes('Max-Age=0') || logoutCookie.includes('1970')),
      'POST /api/auth/logout clears auth cookie'
    );

    // ----------------------------------------------------
    // Test 3: Admin User Management & Operator/Viewer RBAC
    // ----------------------------------------------------
    console.log('\nTest 3: User management & RBAC (admin, operator, viewer)');
    const createOpRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'test-auth-operator',
        email: 'test-auth-operator@nexusflow.local',
        password: 'OperatorPass!123',
        role: 'operator'
      })
    });
    const createViewerRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'test-auth-viewer',
        email: 'test-auth-viewer@nexusflow.local',
        password: 'ViewerPass!123',
        role: 'viewer'
      })
    });
    const opBody = await createOpRes.json();
    const viewerBody = await createViewerRes.json();
    assert(createOpRes.status === 201 && createViewerRes.status === 201, 'Admin created operator and viewer accounts (201)');
    assert(!('passwordHash' in opBody.data), 'User API response never leaks passwordHash');

    // Admin self-demotion guard
    const selfDemoteRes = await fetch(`${baseUrl}/api/users/${adminUser._id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ role: 'viewer' })
    });
    assert(selfDemoteRes.status === 400, 'Prevents admin from demoting their own role');

    // Login operator & viewer
    const opLogin = await (await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'test-auth-operator', password: 'OperatorPass!123' })
    })).json();
    const viewerLogin = await (await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test-auth-viewer@nexusflow.local', password: 'ViewerPass!123' })
    })).json();
    const opToken = opLogin.data.token;
    const viewerToken = viewerLogin.data.token;

    // Viewer permissions: read allowed, mutations forbidden (403)
    const viewerReadRules = await fetch(`${baseUrl}/api/rules`, {
      headers: { Authorization: `Bearer ${viewerToken}` }
    });
    const viewerCreateRule = await fetch(`${baseUrl}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({
        graphId: 'test-auth-viewer-rule',
        name: 'Viewer Rule',
        nodes: [
          { id: 's1', type: 'source', config: {} },
          { id: 'a1', type: 'action', config: { field: 'temperature', threshold: 80 } }
        ],
        edges: [{ source: 's1', target: 'a1' }]
      })
    });
    const viewerIngestTel = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({
        deviceId: 'test-auth-dev-1',
        deviceType: 'temp',
        location: 'bay-1',
        temperature: 50,
        pressure: 100,
        vibration: 0.01
      })
    });
    assert(viewerReadRules.status === 200, 'Viewer can read GET /api/rules (200)');
    assert(viewerCreateRule.status === 403, 'Viewer blocked from POST /api/rules (403)');
    assert(viewerIngestTel.status === 403, 'Viewer blocked from POST /api/telemetry (403)');

    // Operator permissions: can create/activate rule & ack alert, blocked from DELETE rule & /api/users
    const opCreateRule = await fetch(`${baseUrl}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        graphId: 'test-auth-op-rule',
        name: 'Operator Rule',
        nodes: [
          { id: 's1', type: 'source', config: {} },
          { id: 'a1', type: 'action', config: { field: 'temperature', threshold: 80 } }
        ],
        edges: [{ source: 's1', target: 'a1' }]
      })
    });
    const opDeleteRule = await fetch(`${baseUrl}/api/rules/test-auth-op-rule`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${opToken}` }
    });
    const opListUsers = await fetch(`${baseUrl}/api/users`, {
      headers: { Authorization: `Bearer ${opToken}` }
    });
    assert(opCreateRule.status === 201, 'Operator can create rule (201)');
    assert(opDeleteRule.status === 403, 'Operator blocked from DELETE /api/rules/:graphId (403)');
    assert(opListUsers.status === 403, 'Operator blocked from GET /api/users (403)');

    // Admin can delete rule
    const adminDeleteRule = await fetch(`${baseUrl}/api/rules/test-auth-op-rule`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });
    assert(adminDeleteRule.status === 200, 'Admin can DELETE /api/rules/:graphId (200)');

    // ----------------------------------------------------
    // Test 4: Device-Scoped API Keys (REST & Socket.IO)
    // ----------------------------------------------------
    console.log('\nTest 4: Device-scoped API keys & spoofing protection');
    const createKeyRes = await fetch(`${baseUrl}/api/device-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'test-auth-furnace-01-key',
        scope: {
          deviceId: 'test-auth-furnace-01',
          deviceType: 'furnace',
          location: 'zone-a'
        }
      })
    });
    const createKeyBody = await createKeyRes.json();
    const rawDeviceKey = createKeyBody.data?.apiKey;
    const deviceKeyId = createKeyBody.data?.keyId;
    assert(createKeyRes.status === 201 && rawDeviceKey && rawDeviceKey.startsWith('nf_dev_'), 'Admin creates device-scoped API key (201)');

    const listKeysRes = await fetch(`${baseUrl}/api/device-keys`, {
      headers: { Cookie: adminCookie }
    });
    const listKeysBody = await listKeysRes.json();
    const listedKey = listKeysBody.data?.find((k) => k.keyId === deviceKeyId);
    assert(listedKey && !('keyHash' in listedKey) && !('apiKey' in listedKey), 'GET /api/device-keys omits keyHash and plaintext key');

    // Matching scope telemetry succeeds
    const okIngestRes = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': rawDeviceKey },
      body: JSON.stringify({
        deviceId: 'test-auth-furnace-01',
        deviceType: 'furnace',
        location: 'zone-a',
        temperature: 77.5,
        pressure: 101.2,
        vibration: 0.02
      })
    });
    assert(okIngestRes.status === 201, 'Device key ingests matching-scope telemetry (201)');

    // Spoofed deviceId rejected (403)
    const spoofIngestRes = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': rawDeviceKey },
      body: JSON.stringify({
        deviceId: 'test-auth-other-device',
        deviceType: 'furnace',
        location: 'zone-a',
        temperature: 77.5,
        pressure: 101.2,
        vibration: 0.02
      })
    });
    assert(spoofIngestRes.status === 403, 'Device key blocked from spoofing another deviceId (403)');

    // Bulk telemetry rejects batch containing out-of-scope record (403)
    const bulkMixedRes = await fetch(`${baseUrl}/api/telemetry/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': rawDeviceKey },
      body: JSON.stringify([
        {
          deviceId: 'test-auth-furnace-01',
          deviceType: 'furnace',
          location: 'zone-a',
          temperature: 70,
          pressure: 100,
          vibration: 0.01
        },
        {
          deviceId: 'test-auth-intruder',
          deviceType: 'furnace',
          location: 'zone-a',
          temperature: 70,
          pressure: 100,
          vibration: 0.01
        }
      ])
    });
    assert(bulkMixedRes.status === 403, 'Device key blocked on bulk batch with out-of-scope record (403)');

    // Device key isolated from rules, alerts, and GET /api/telemetry (403)
    const devReadRules = await fetch(`${baseUrl}/api/rules`, { headers: { 'X-API-Key': rawDeviceKey } });
    const devReadTel = await fetch(`${baseUrl}/api/telemetry`, { headers: { 'X-API-Key': rawDeviceKey } });
    const devReadAlerts = await fetch(`${baseUrl}/api/alerts`, { headers: { 'X-API-Key': rawDeviceKey } });
    assert(devReadRules.status === 403 && devReadTel.status === 403 && devReadAlerts.status === 403, 'Device key blocked from rules, alerts, and historical telemetry (403)');

    // Credential precedence: explicit headers override passive cookies
    const cookiePlusDeviceKeyRes = await fetch(`${baseUrl}/api/rules`, {
      headers: {
        Cookie: adminCookie,
        'X-API-Key': rawDeviceKey
      }
    });
    assert(
      cookiePlusDeviceKeyRes.status === 403,
      'Explicit X-API-Key takes precedence over passive admin cookie (device key forbidden on /api/rules)'
    );

    const viewerCookieHeader = `${config.authCookieName}=${viewerToken}`;
    const cookiePlusBearerOpRes = await fetch(`${baseUrl}/api/rules`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: viewerCookieHeader,
        Authorization: `Bearer ${opToken}`
      },
      body: JSON.stringify({
        graphId: 'test-auth-precedence-rule',
        name: 'Precedence Rule',
        nodes: [
          { id: 's1', type: 'source', config: {} },
          { id: 'a1', type: 'action', config: { field: 'temperature', threshold: 80 } }
        ],
        edges: [{ source: 's1', target: 'a1' }]
      })
    });
    assert(
      cookiePlusBearerOpRes.status === 201,
      'Explicit Authorization Bearer header takes precedence over passive viewer cookie'
    );
    await fetch(`${baseUrl}/api/rules/test-auth-precedence-rule`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie }
    });

    const cookiePlusBadKeyRes = await fetch(`${baseUrl}/api/rules`, {
      headers: {
        Cookie: adminCookie,
        'X-API-Key': 'nf_dev_invalid_override_key'
      }
    });
    assert(
      cookiePlusBadKeyRes.status === 401,
      'Invalid explicit X-API-Key returns 401 instead of falling back to admin cookie'
    );

    // ----------------------------------------------------
    // Test 5: Socket.IO RBAC, Room Isolation & Device Key Scope Enforcement
    // ----------------------------------------------------
    console.log('\nTest 5: Socket.IO authentication, RBAC, dashboard isolation & device-key scoping');
    const unauthWsErr = await new Promise((resolve) => {
      const s = ioClient(baseUrl, { transports: ['websocket'], forceNew: true });
      s.on('connect_error', (err) => {
        s.disconnect();
        resolve(err.message);
      });
    });
    assert(/Unauthorized/.test(unauthWsErr), 'Socket.IO rejects unauthenticated handshake when authRequired=true');

    // Connect dashboard viewer socket and deviceKey socket concurrently
    const viewerSocket = ioClient(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
      auth: { token: viewerToken }
    });
    const deviceSocket = ioClient(baseUrl, {
      transports: ['websocket'],
      forceNew: true,
      auth: { apiKey: rawDeviceKey }
    });
    await Promise.all([
      new Promise((resolve) => viewerSocket.on('connect', resolve)),
      new Promise((resolve) => deviceSocket.on('connect', resolve))
    ]);

    const viewerEvents = { telemetry: [], alert: [], ruleExec: [], ruleStatus: [] };
    const deviceEvents = { telemetry: [], alert: [], ruleExec: [], ruleStatus: [] };
    viewerSocket.on('telemetry:received', (e) => viewerEvents.telemetry.push(e));
    viewerSocket.on('alert:new', (e) => viewerEvents.alert.push(e));
    viewerSocket.on('rule:executed', (e) => viewerEvents.ruleExec.push(e));
    viewerSocket.on('rule:status', (e) => viewerEvents.ruleStatus.push(e));

    deviceSocket.on('telemetry:received', (e) => deviceEvents.telemetry.push(e));
    deviceSocket.on('alert:new', (e) => deviceEvents.alert.push(e));
    deviceSocket.on('rule:executed', (e) => deviceEvents.ruleExec.push(e));
    deviceSocket.on('rule:status', (e) => deviceEvents.ruleStatus.push(e));

    const viewerWsAck = await new Promise((resolve) => {
      viewerSocket.emit('telemetry:send', {
        deviceId: 'test-auth-furnace-01',
        deviceType: 'furnace',
        location: 'zone-a',
        temperature: 60,
        pressure: 100,
        vibration: 0.01
      }, resolve);
    });
    assert(viewerWsAck.status === 'error' && /Forbidden/.test(viewerWsAck.message), 'Socket.IO blocks viewer role from telemetry:send');

    const devWsOk = await new Promise((resolve) => {
      deviceSocket.emit('telemetry:send', {
        deviceId: 'test-auth-furnace-01',
        deviceType: 'furnace',
        location: 'zone-a',
        temperature: 79.0,
        pressure: 101.0,
        vibration: 0.02
      }, resolve);
    });
    const devWsSpoof = await new Promise((resolve) => {
      deviceSocket.emit('telemetry:send', {
        deviceId: 'test-auth-wrong-device',
        deviceType: 'furnace',
        location: 'zone-a',
        temperature: 79.0,
        pressure: 101.0,
        vibration: 0.02
      }, resolve);
    });

    emitAlert({
      _id: new mongoose.Types.ObjectId(),
      graphId: 'test-auth-iso-rule',
      ruleName: 'Isolation Test',
      deviceId: 'other-device-99',
      severity: 'critical',
      message: 'Confidential alert',
      status: 'open',
      triggeredValue: 100,
      threshold: 90
    });
    emitRuleExecution({ graphId: 'test-auth-iso-rule', executionCount: 1, alertCount: 1, alertTriggered: true });
    emitRuleStatus({ graphId: 'test-auth-iso-rule', event: 'activated', active: true, isLive: true });

    await new Promise((resolve) => setTimeout(resolve, 100));

    viewerSocket.disconnect();
    deviceSocket.disconnect();
    assert(devWsOk.status === 'success', 'Device-key Socket.IO allows in-scope telemetry:send');
    assert(devWsSpoof.status === 'error' && /scoped/i.test(devWsSpoof.message), 'Device-key Socket.IO blocks out-of-scope deviceId');
    assert(
      viewerEvents.telemetry.length >= 1 &&
      viewerEvents.alert.length >= 1 &&
      viewerEvents.ruleExec.length >= 1 &&
      viewerEvents.ruleStatus.length >= 1,
      'Dashboard viewer socket receives telemetry:received, alert:new, rule:executed, and rule:status'
    );
    assert(
      deviceEvents.telemetry.length === 0 &&
      deviceEvents.alert.length === 0 &&
      deviceEvents.ruleExec.length === 0 &&
      deviceEvents.ruleStatus.length === 0,
      'Device-key socket is isolated from dashboard room and receives zero dashboard broadcasts'
    );

    // Revoking device key rejects subsequent requests (401)
    const revokeRes = await fetch(`${baseUrl}/api/device-keys/${deviceKeyId}/revoke`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie }
    });
    const afterRevokeRes = await fetch(`${baseUrl}/api/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': rawDeviceKey },
      body: JSON.stringify({
        deviceId: 'test-auth-furnace-01',
        deviceType: 'furnace',
        location: 'zone-a',
        temperature: 70,
        pressure: 100,
        vibration: 0.01
      })
    });
    assert(revokeRes.status === 200 && afterRevokeRes.status === 401, 'Revoked device key is rejected with HTTP 401');

    // Disabled user token is rejected on next request (401)
    await fetch(`${baseUrl}/api/users/${viewerBody.data._id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ active: false })
    });
    const disabledViewerRes = await fetch(`${baseUrl}/api/rules`, {
      headers: { Authorization: `Bearer ${viewerToken}` }
    });
    assert(disabledViewerRes.status === 401, 'Deactivated user JWT is immediately rejected (401)');

    // ----------------------------------------------------
    // Test 6: Production Env Validation, Auth Enforcement & Bootstrap Collision
    // ----------------------------------------------------
    console.log('\nTest 6: Production JWT/auth enforcement & admin username collision');

    // 6A: validateProductionEnv & resolveAuthRequired
    let missingSecretThrew = false;
    try {
      config.validateProductionEnv({ NODE_ENV: 'production', JWT_SECRET: '' });
    } catch (_) {
      missingSecretThrew = true;
    }
    assert(missingSecretThrew, 'validateProductionEnv rejects missing JWT_SECRET in production');

    let shortSecretThrew = false;
    try {
      config.validateProductionEnv({ NODE_ENV: 'production', JWT_SECRET: 'short-secret-under-32-chars' });
    } catch (_) {
      shortSecretThrew = true;
    }
    assert(shortSecretThrew, 'validateProductionEnv rejects JWT_SECRET shorter than 32 characters in production');

    const validProdRes = config.validateProductionEnv({
      NODE_ENV: 'production',
      JWT_SECRET: 'a-strong-production-secret-at-least-32-bytes',
      MONGODB_URI: 'mongodb://mongo.internal:27017/nexusflow',
      CLIENT_URL: 'https://nexusflow.example.com'
    });
    assert(validProdRes.valid === true, 'validateProductionEnv accepts valid production configuration');

    assert(
      config.resolveAuthRequired({ NODE_ENV: 'production', AUTH_REQUIRED: 'false' }) === true,
      'AUTH_REQUIRED=false cannot disable authentication in production'
    );
    assert(
      config.resolveAuthRequired({ NODE_ENV: 'development', AUTH_REQUIRED: 'false' }) === false,
      'AUTH_REQUIRED=false continues working in development'
    );

    // 6B: getJwtSecret enforces >= 32 chars in production
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    let prodShortSecretRejected = false;
    try {
      getJwtSecret('short-key');
    } catch (_) {
      prodShortSecretRejected = true;
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
    assert(prodShortSecretRejected, 'getJwtSecret rejects secret shorter than 32 chars in production');

    // 6C: Real server.js refuses to boot in production with missing/short JWT_SECRET
    const serverEntry = path.resolve(__dirname, '../server.js');
    const spawnMissing = spawnSync(process.execPath, [serverEntry], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, NODE_ENV: 'production', JWT_SECRET: 'too-short' },
      encoding: 'utf8',
      timeout: 8000
    });
    assert(
      spawnMissing.status !== 0 && /JWT_SECRET/.test(spawnMissing.stderr || ''),
      'server.js refuses to start in production with short/missing JWT_SECRET'
    );

    // 6D: Bootstrap idempotency & username collision without overwriting existing user
    const bootRes = await bootstrapAdminUser();
    assert(bootRes && typeof bootRes.created === 'boolean', 'bootstrapAdminUser executes cleanly and idempotently');

    const existingViewerDoc = await User.create({
      username: 'test-auth-collide-name',
      email: 'test-auth-collide-original@nexusflow.local',
      passwordHash: await hashPassword('ViewerStaySafe!1'),
      role: 'viewer',
      active: true
    });
    const origExists = User.exists.bind(User);
    const prevAdminEmail = config.adminEmail;
    const prevAdminUsername = config.adminUsername;
    const prevAdminPassword = config.adminPassword;
    User.exists = async () => null;
    config.adminEmail = 'test-auth-new-admin@nexusflow.local';
    config.adminUsername = 'test-auth-collide-name';
    config.adminPassword = 'AdminBootstrap!123';
    try {
      const collideRes = await bootstrapAdminUser();
      const reloadedViewer = await User.findById(existingViewerDoc._id).select('+passwordHash').lean();
      assert(
        collideRes.created === false && collideRes.skippedReason === 'username_exists',
        'bootstrapAdminUser skips gracefully on existing username collision'
      );
      assert(
        reloadedViewer.role === 'viewer' &&
        reloadedViewer.email === 'test-auth-collide-original@nexusflow.local' &&
        (await verifyPassword('ViewerStaySafe!1', reloadedViewer.passwordHash)),
        'bootstrapAdminUser never overwrites or modifies existing colliding user'
      );
    } finally {
      User.exists = origExists;
      config.adminEmail = prevAdminEmail;
      config.adminUsername = prevAdminUsername;
      config.adminPassword = prevAdminPassword;
    }
  } finally {
    config.authRequired = prevAuthRequired;
    config.jwtSecret = prevJwtSecret;
    if (typeof authRoutes.stopRateLimiter === 'function') {
      authRoutes.stopRateLimiter();
    }
    if (io) await io.close();
    if (server && server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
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
  console.error('Unhandled authAndRbac test error:', err);
  try {
    await cleanTestData();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
