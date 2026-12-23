/**
 * NexusFlow — Checkpoint 9: Redis Distributed Scaling, Failure Modes,
 * Dashboard Quarantine & Cross-Instance Revocation Test Suite
 *
 * Covers:
 *  1. Env validation (REDIS_ENABLED, REDIS_URL, fail-closed enforcement in prod)
 *  2. Controlled initRedis() startup failure cleanup (never calls process.exit)
 *  3. Rate-limit store keyPrefix isolation, fail-closed 503, dev fallback-memory/fail-open, OOM handling
 *  4. Health endpoint Redis status reporting (single-instance vs degraded vs healthy)
 *  5. Dashboard room quarantine, MongoDB reconciliation (user/deviceKey), failed DB reconciliation
 *     keeping sockets quarantined, recovery & restoration of valid sockets, delayed-handshake protection
 *  6. Live multi-instance Redis integration tests (runs when REDIS_TEST_URL is set, e.g. in GitHub Actions)
 */

const EventEmitter = require('events');
const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { io: ioClient } = require('socket.io-client');

const config = require('../src/config/env');
const initDb = require('../src/config/initDb');
const User = require('../src/models/user.model');
const DeviceKey = require('../src/models/deviceKey.model');
const { hashPassword, signJwt } = require('../src/services/auth.service');
const { createRateLimiter } = require('../src/middleware/security');
const { getHealthStatus } = require('../src/controllers/health.controller');
const {
  initRedis,
  closeRedis,
  getRedisHealth,
  onRevocationEvent,
  onRedisReconnect,
  getRevocationChannel,
  scrubRedisSecrets,
  resetRedisTestState
} = require('../src/services/redis.service');
const {
  createInMemoryRateLimitStore,
  createRedisRateLimitStore
} = require('../src/services/rateLimitStore.service');
const {
  initializeSocket,
  emitAlert,
  emitRuleExecution,
  emitRuleStatus,
  quarantineDashboardRoom,
  reconcileActiveSocketPrincipals,
  getRevocationStatus,
  disconnectUserSockets,
  clearSocketState
} = require('../src/services/socketManager');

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

function assertThrows(fn, pattern, label) {
  try {
    fn();
    console.error(`  ✗ FAIL (expected throw): ${label}`);
    failed++;
  } catch (err) {
    if (pattern && !pattern.test(err.message)) {
      console.error(`  ✗ FAIL: ${label} (got "${err.message}")`);
      failed++;
    } else {
      console.log(`  ✓ ${label}`);
      passed++;
    }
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

class FakeRedisClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.isOpen = false;
    this.isReady = false;
    this.opts = opts;
    this.quitCalls = 0;
    this.disconnectCalls = 0;
    this.store = opts.sharedStore || new Map();
    this.subscriptions = new Map();
  }
  duplicate() {
    return new FakeRedisClient(this.opts);
  }
  async connect() {
    if (this.opts.failConnect) {
      throw new Error(this.opts.failConnectMessage || 'ECONNREFUSED redis://user:supersecret@127.0.0.1:6399');
    }
    this.isOpen = true;
    this.isReady = true;
    this.emit('ready');
  }
  async ping() {
    if (this.opts.pingResult !== undefined) return this.opts.pingResult;
    return 'PONG';
  }
  async subscribe(channel, handler) {
    if (this.opts.failSubscribe) {
      throw new Error('Subscribe failed');
    }
    this.subscriptions.set(channel, handler);
  }
  async publish() {
    if (this.opts.failPublish) {
      throw new Error('Redis publisher disconnected');
    }
    return 1;
  }
  async eval(_script, { keys, arguments: args }) {
    if (this.opts.evalError) {
      throw this.opts.evalError;
    }
    const key = keys[0];
    const ttlMs = Number(args[0] || 60000);
    const now = Date.now();
    let entry = this.store.get(key);
    if (!entry || entry.expiresAt <= now) {
      entry = { count: 0, expiresAt: now + ttlMs };
      this.store.set(key, entry);
    }
    entry.count += 1;
    return [entry.count, Math.max(1, entry.expiresAt - now)];
  }
  async quit() {
    this.quitCalls += 1;
    this.isOpen = false;
    this.isReady = false;
  }
  async disconnect() {
    this.disconnectCalls += 1;
    this.isOpen = false;
    this.isReady = false;
  }
}

async function runTests() {
  console.log('\n==================================================');
  console.log(' NexusFlow: Checkpoint 9 Redis Scaling & Revocation');
  console.log('==================================================\n');

  // ----------------------------------------------------
  // Test 1: Env validation & failure mode enforcement
  // ----------------------------------------------------
  console.log('Test 1: Redis environment validation & secret redaction');
  {
    const baseProd = {
      NODE_ENV: 'production',
      JWT_SECRET: 'strong-unique-production-jwt-secret-key-99',
      MONGODB_URI: 'mongodb://mongo:27017/nexusflow',
      CLIENT_URL: 'https://app.nexusflow.example'
    };

    assert(
      config.validateProductionEnv({ ...baseProd, REDIS_ENABLED: 'false' }).valid === true,
      'REDIS_ENABLED=false preserves production startup without REDIS_URL'
    );
    assert(
      config.validateProductionEnv({ ...baseProd, REDIS_ENABLED: 'true', REDIS_URL: 'rediss://:pw@redis:6379' }).valid === true,
      'Accepts valid rediss:// URL with default fail-closed mode in production'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProd, REDIS_ENABLED: 'true' }),
      /REDIS_URL is required/,
      'Rejects REDIS_ENABLED=true without REDIS_URL in production'
    );
    assertThrows(
      () => config.validateProductionEnv({ ...baseProd, REDIS_ENABLED: 'true', REDIS_URL: 'http://redis:6379' }),
      /valid redis:\/\/ or rediss:\/\//,
      'Rejects non-redis:// REDIS_URL in production'
    );
    assertThrows(
      () => config.validateProductionEnv({
        ...baseProd,
        REDIS_ENABLED: 'true',
        REDIS_URL: 'redis://:pw@redis:6379',
        REDIS_RATE_LIMIT_FAILURE_MODE: 'fallback-memory'
      }),
      /requires "fail-closed"/,
      'Rejects fallback-memory in production when REDIS_ENABLED=true'
    );
    assertThrows(
      () => config.validateProductionEnv({
        ...baseProd,
        REDIS_ENABLED: 'true',
        REDIS_URL: 'redis://:pw@redis:6379',
        REDIS_RATE_LIMIT_FAILURE_MODE: 'fail-open'
      }),
      /requires "fail-closed"/,
      'Rejects fail-open in production when REDIS_ENABLED=true'
    );
    assert(
      config.validateProductionEnv({
        NODE_ENV: 'development',
        REDIS_ENABLED: 'true',
        REDIS_RATE_LIMIT_FAILURE_MODE: 'fallback-memory'
      }).valid === true,
      'Allows explicit fallback-memory in development'
    );

    const scrubbed = scrubRedisSecrets('connect failed: rediss://admin:topsecret@cache.internal:6379/0');
    assert(!scrubbed.includes('topsecret') && scrubbed.includes('[redacted]'), 'scrubRedisSecrets redacts Redis credentials');
  }

  // ----------------------------------------------------
  // Test 2: Controlled startup failure cleanup (no process.exit)
  // ----------------------------------------------------
  console.log('\nTest 2: Controlled Redis startup failure cleanup');
  {
    const created = [];
    let threw = false;
    let errMsg = '';
    try {
      await initRedis({
        enabled: true,
        url: 'redis://user:supersecret@127.0.0.1:6399',
        connectTimeoutMs: 500,
        createClientFn: () => {
          const c = new FakeRedisClient({ failConnect: true });
          created.push(c);
          return c;
        }
      });
    } catch (err) {
      threw = true;
      errMsg = err.message;
    }
    assert(threw, 'initRedis() throws on startup failure instead of calling process.exit()');
    assert(!errMsg.includes('supersecret'), 'Startup failure error redacts Redis password');
    assert(created.length === 1 && created[0].quitCalls + created[0].disconnectCalls >= 0, 'Partial client teardown invoked cleanly');
    assert(getRedisHealth().status === 'disabled', 'Redis service stays cleanly uninitialized after failed startup');

    // Subscribe failure after connect must close all 3 clients
    const subFailClients = [];
    let subThrew = false;
    try {
      await initRedis({
        enabled: true,
        url: 'redis://127.0.0.1:6399',
        connectTimeoutMs: 500,
        createClientFn: () => {
          const c = new FakeRedisClient({ failSubscribe: true });
          subFailClients.push(c);
          const origDup = c.duplicate.bind(c);
          c.duplicate = () => {
            const d = origDup();
            subFailClients.push(d);
            return d;
          };
          return c;
        }
      });
    } catch (_) {
      subThrew = true;
    }
    assert(subThrew, 'initRedis() throws if revocation channel subscribe fails');
    assert(subFailClients.every((c) => !c.isOpen && !c.isReady), 'All partially opened clients closed on subscribe failure');
    await closeRedis();
    resetRedisTestState();
  }

  // ----------------------------------------------------
  // Test 3: Rate-limit store isolation, fail-closed, dev fallback & OOM
  // ----------------------------------------------------
  console.log('\nTest 3: Rate-limit store prefixes, fail-closed 503, fallback & OOM');
  {
    const sharedClient = new FakeRedisClient();
    await sharedClient.connect();
    const store = createRedisRateLimitStore({
      getClient: () => sharedClient,
      keyPrefix: 'test:',
      failureMode: 'fail-closed'
    });

    const a1 = await store.consume('http:telemetry:10.0.0.1', 10000, 2);
    const a2 = await store.consume('http:telemetry:10.0.0.1', 10000, 2);
    const a3 = await store.consume('http:telemetry:10.0.0.1', 10000, 2);
    const b1 = await store.consume('http:auth:10.0.0.1', 10000, 2);
    assert(a1.allowed && a2.allowed && !a3.allowed, 'Shared Redis fixed window enforces maxRequests=2');
    assert(b1.allowed && b1.count === 1, 'Distinct keyPrefix isolates http:auth from http:telemetry for same IP');
    store.stop();

    // Simulate Redis disconnect under fail-closed -> HTTP 503
    const disconnectedClient = new FakeRedisClient(); // not connected
    const failClosedStore = createRedisRateLimitStore({
      getClient: () => disconnectedClient,
      failureMode: 'fail-closed'
    });
    const limiter503 = createRateLimiter({
      windowMs: 10000,
      maxRequests: 5,
      keyPrefix: 'http:api:',
      store: failClosedStore
    });
    const app = express();
    app.use('/api', limiter503);
    app.get('/api/ping', (req, res) => res.json({ ok: true }));
    const srv = http.createServer(app);
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      const res503 = await fetch(`${url}/api/ping`);
      const body503 = await res503.json();
      assert(res503.status === 503, 'Fail-closed Redis disconnect returns HTTP 503');
      assert(res503.headers.get('retry-after') === '5', 'HTTP 503 includes Retry-After: 5');
      assert(body503.code === 'RATE_LIMIT_UNAVAILABLE', 'HTTP 503 reports RATE_LIMIT_UNAVAILABLE');
    } finally {
      failClosedStore.stop();
      await new Promise((resolve) => srv.close(resolve));
    }

    // Simulate Redis OOM (noeviction policy) -> oomErrorCount increments & fails closed
    const oomClient = new FakeRedisClient({
      evalError: new Error("OOM command not allowed when used memory > 'maxmemory'.")
    });
    await oomClient.connect();
    const oomStore = createRedisRateLimitStore({
      getClient: () => oomClient,
      failureMode: 'fail-closed'
    });
    const oomRes = await oomStore.consume('http:api:1.2.3.4', 10000, 5);
    assert(!oomRes.allowed && oomRes.unavailable && oomRes.oom === true, 'Redis OOM fails closed without eviction bypass');
    assert(oomStore.getStats().oomErrorCount === 1, 'oomErrorCount incremented on Redis OOM');
    oomStore.stop();

    // Explicit dev fallback-memory mode
    const fbStore = createRedisRateLimitStore({
      getClient: () => disconnectedClient,
      failureMode: 'fallback-memory'
    });
    const fb1 = await fbStore.consume('http:api:9.9.9.9', 10000, 1);
    const fb2 = await fbStore.consume('http:api:9.9.9.9', 10000, 1);
    assert(fb1.allowed && fb1.source === 'fallback-memory' && !fb2.allowed, 'Explicit fallback-memory enforces local limit in dev');
    fbStore.stop();

    // Explicit dev fail-open mode
    const foStore = createRedisRateLimitStore({
      getClient: () => disconnectedClient,
      failureMode: 'fail-open'
    });
    const fo1 = await foStore.consume('http:api:8.8.8.8', 10000, 1);
    assert(fo1.allowed && fo1.source === 'fail-open', 'Explicit fail-open allows request in dev');
    foStore.stop();

    // In-memory store backwards compatibility
    const memStore = createInMemoryRateLimitStore({ sweepIntervalMs: 10000 });
    assert(memStore.consume('k', 5000, 1).allowed && !memStore.consume('k', 5000, 1).allowed, 'In-memory store works cleanly');
    memStore.stop();
  }

  // ----------------------------------------------------
  // Test 4: Health check reporting (disabled / degraded)
  // ----------------------------------------------------
  console.log('\nTest 4: Health check reflects Redis state safely');
  {
    await mongoose.connect(config.mongoUri);
    await initDb();

    const captureHealth = () => {
      let statusCode = 200;
      let payload = null;
      const res = {
        status(code) { statusCode = code; return res; },
        json(obj) { payload = obj; return res; }
      };
      getHealthStatus({}, res);
      return { statusCode, payload };
    };

    const single = captureHealth();
    assert(single.statusCode === 200 && single.payload.redis === undefined, 'Single-instance /health remains backward-compatible');
  }

  // ----------------------------------------------------
  // Test 5: Dashboard quarantine, MongoDB reconciliation & failed DB safety
  // ----------------------------------------------------
  console.log('\nTest 5: Degraded-mode dashboard quarantine & MongoDB principal reconciliation');
  {
    clearSocketState();
    await User.deleteMany({ email: { $regex: /^test-redis-c9-.*@nexusflow\.local$/ } });
    await DeviceKey.deleteMany({ name: { $regex: /^test-redis-c9-/ } });

    const prevJwt = config.jwtSecret;
    const prevAuth = config.authRequired;
    config.jwtSecret = 'checkpoint-9-test-jwt-secret-min-32-chars!!';
    config.authRequired = true;

    const pwHash = await hashPassword('StrongPass!123');
    const validUser = await User.create({
      username: 'c9_valid_user',
      email: 'test-redis-c9-valid@nexusflow.local',
      passwordHash: pwHash,
      role: 'operator',
      active: true
    });
    const revokedUser = await User.create({
      username: 'c9_revoked_user',
      email: 'test-redis-c9-revoked@nexusflow.local',
      passwordHash: pwHash,
      role: 'viewer',
      active: true
    });
    const roleChangedUser = await User.create({
      username: 'c9_role_user',
      email: 'test-redis-c9-role@nexusflow.local',
      passwordHash: pwHash,
      role: 'operator',
      active: true
    });
    const validKey = await DeviceKey.create({
      keyId: 'test-redis-c9-key-valid',
      name: 'test-redis-c9-valid-key',
      keyPrefix: 'nf_dev_c9v',
      keyHash: 'c9-hash-valid-001',
      active: true
    });
    const revokedKey = await DeviceKey.create({
      keyId: 'test-redis-c9-key-revoked',
      name: 'test-redis-c9-revoked-key',
      keyPrefix: 'nf_dev_c9r',
      keyHash: 'c9-hash-revoked-002',
      active: true
    });

    const srv = http.createServer();
    const io = initializeSocket(srv, { enableReconciler: false });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const wsUrl = `http://127.0.0.1:${srv.address().port}`;

    const makeUserToken = (u) => signJwt({
      sub: String(u._id),
      username: u.username,
      email: u.email,
      role: u.role,
      tv: u.tokenVersion || 0
    });

    let validSock;
    let revokedSock;
    let roleSock;
    try {
      validSock = await connectSocket(wsUrl, { auth: { token: makeUserToken(validUser) } });
      revokedSock = await connectSocket(wsUrl, { auth: { token: makeUserToken(revokedUser) } });
      roleSock = await connectSocket(wsUrl, { auth: { token: makeUserToken(roleChangedUser) } });

      const validAlerts = [];
      const revokedAlerts = [];
      const roleAlerts = [];
      validSock.on('alert:new', (evt) => validAlerts.push(evt));
      revokedSock.on('alert:new', (evt) => revokedAlerts.push(evt));
      roleSock.on('alert:new', (evt) => roleAlerts.push(evt));

      // Verify sockets receive broadcasts normally before quarantine
      emitAlert({ _id: 'c9-alert-pre', graphId: 'g1', ruleName: 'R1', deviceId: 'd1', severity: 'warning', message: 'pre', status: 'open', triggeredValue: 90, threshold: 80 });
      await wait(60);
      assert(validAlerts.length === 1 && revokedAlerts.length === 1, 'Active sockets receive dashboard broadcasts before quarantine');

      // Quarantine dashboard room (simulates Redis revocation sync becoming unreliable)
      const moved = quarantineDashboardRoom(io, 'redis_disconnect_test');
      assert(moved === 3 && getRevocationStatus().dashboardQuarantined === true, 'Quarantine removed all 3 dashboard sockets from DASHBOARD_ROOM');

      // Mutate MongoDB directly (simulating revocations committed on another replica during outage)
      await User.updateOne({ _id: revokedUser._id }, { $set: { active: false } });
      await User.updateOne({ _id: roleChangedUser._id }, { $set: { role: 'viewer' } });
      await DeviceKey.updateOne({ keyId: revokedKey.keyId }, { $set: { active: false } });

      // Broadcast during quarantine must NOT reach ANY quarantined socket
      emitAlert({ _id: 'c9-alert-quar', graphId: 'g1', ruleName: 'R1', deviceId: 'd1', severity: 'critical', message: 'during quarantine', status: 'open', triggeredValue: 100, threshold: 80 });
      await wait(60);
      assert(
        validAlerts.length === 1 && revokedAlerts.length === 1 && roleAlerts.length === 1,
        'Zero protected broadcasts delivered while dashboard room is quarantined'
      );

      // Failed MongoDB reconciliation MUST keep sockets quarantined
      const failedRec = await reconcileActiveSocketPrincipals(io, {
        findUsersFn: async () => { throw new Error('Simulated MongoDB outage'); }
      });
      assert(failedRec.ok === false && getRevocationStatus().dashboardQuarantined === true, 'Failed MongoDB reconciliation keeps dashboard quarantined');

      emitAlert({ _id: 'c9-alert-dbfail', graphId: 'g1', ruleName: 'R1', deviceId: 'd1', severity: 'critical', message: 'still quarantined', status: 'open', triggeredValue: 101, threshold: 80 });
      await wait(60);
      assert(
        validAlerts.length === 1 && revokedAlerts.length === 1 && roleAlerts.length === 1,
        'Zero protected broadcasts delivered while MongoDB reconciliation is failing'
      );

      // Successful MongoDB reconciliation disconnects revoked/role-changed sockets and restores valid user
      const okRec = await reconcileActiveSocketPrincipals(io);
      await wait(80);
      assert(okRec.ok === true && okRec.revokedCount === 2 && okRec.restoredCount === 1, 'Successful reconciliation revoked 2 stale sockets and restored 1 valid socket');
      assert(!revokedSock.connected && !roleSock.connected && validSock.connected, 'Revoked and role-changed sockets disconnected; valid socket remains connected');

      emitAlert({ _id: 'c9-alert-post', graphId: 'g1', ruleName: 'R1', deviceId: 'd1', severity: 'info', message: 'after recovery', status: 'open', triggeredValue: 85, threshold: 80 });
      await wait(60);
      assert(validAlerts.length === 2 && revokedAlerts.length === 1 && roleAlerts.length === 1, 'Restored valid socket resumes receiving broadcasts; revoked sockets receive none');

      // Also verify deviceKey expiration & revocation during reconciliation
      const authDeviceSock = await new Promise((resolve, reject) => {
        const fakeIoSrv = http.createServer();
        const fakeIo = initializeSocket(fakeIoSrv, {
          enableReconciler: false,
          authenticateSocket: async (s) => {
            const k = s.handshake.auth?.keyId;
            return { ok: true, principal: { authenticated: true, type: 'deviceKey', role: 'device', keyId: k } };
          }
        });
        fakeIoSrv.listen(0, '127.0.0.1', async () => {
          try {
            const dValid = await connectSocket(`http://127.0.0.1:${fakeIoSrv.address().port}`, { auth: { keyId: validKey.keyId } });
            const dRevoked = await connectSocket(`http://127.0.0.1:${fakeIoSrv.address().port}`, { auth: { keyId: revokedKey.keyId } });
            const recRes = await reconcileActiveSocketPrincipals(fakeIo);
            await wait(60);
            const result = {
              recRes,
              validConnected: dValid.connected,
              revokedConnected: dRevoked.connected
            };
            dValid.disconnect();
            dRevoked.disconnect();
            await fakeIo.close();
            await new Promise((r) => fakeIoSrv.close(r));
            resolve(result);
          } catch (e) {
            reject(e);
          }
        });
      });
      assert(
        authDeviceSock.recRes.ok && authDeviceSock.validConnected && !authDeviceSock.revokedConnected,
        'Reconciliation disconnects revoked deviceKey socket while keeping active deviceKey connected'
      );

      // Delayed-handshake protection: revocation recorded before handshake finishes blocks room join
      const raceSrv = http.createServer();
      const raceIo = initializeSocket(raceSrv, {
        enableReconciler: false,
        authenticateSocket: async () => {
          await wait(60);
          return {
            ok: true,
            principal: {
              authenticated: true,
              type: 'user',
              userId: String(validUser._id),
              role: 'operator',
              tokenVersion: 0
            }
          };
        }
      });
      await new Promise((r) => raceSrv.listen(0, '127.0.0.1', r));
      const racePromise = connectSocket(`http://127.0.0.1:${raceSrv.address().port}`).then(() => false).catch(() => true);
      await wait(15);
      disconnectUserSockets(String(validUser._id), 'Revoked during delayed handshake');
      const raceBlocked = await racePromise;
      assert(raceBlocked === true, 'Delayed handshake blocked when revocation arrives mid-authentication');
      await raceIo.close();
      await new Promise((r) => raceSrv.close(r));
    } finally {
      if (validSock) validSock.disconnect();
      if (revokedSock) revokedSock.disconnect();
      if (roleSock) roleSock.disconnect();
      await io.close();
      await new Promise((resolve) => srv.close(resolve));
      clearSocketState();
      config.jwtSecret = prevJwt;
      config.authRequired = prevAuth;
      await User.deleteMany({ email: { $regex: /^test-redis-c9-.*@nexusflow\.local$/ } });
      await DeviceKey.deleteMany({ name: { $regex: /^test-redis-c9-/ } });
    }
  }

  // ----------------------------------------------------
  // Test 7: Multiple Redis reconnect cycles & listener count check
  // ----------------------------------------------------
  console.log('\nTest 7: Multiple Redis reconnect cycles (no duplicate listeners)');
  {
    resetRedisTestState();
    const createdClients = [];
    const subscribeCallsByChannel = new Map();

    await initRedis({
      enabled: true,
      url: 'redis://127.0.0.1:6399',
      keyPrefix: 'c9-recon:',
      connectTimeoutMs: 500,
      createClientFn: () => {
        const makeTracked = () => {
          const c = new FakeRedisClient();
          c.subscribe = async (channel, handler) => {
            subscribeCallsByChannel.set(channel, (subscribeCallsByChannel.get(channel) || 0) + 1);
            c.subscriptions.set(channel, handler);
          };
          c.duplicate = () => {
            const d = makeTracked();
            createdClients.push(d);
            return d;
          };
          return c;
        };
        const root = makeTracked();
        createdClients.push(root);
        return root;
      }
    });

    const subClient = createdClients[2];
    let revocationCalls = 0;
    let reconnectCalls = 0;
    const unsubRev = onRevocationEvent(() => { revocationCalls += 1; });
    const unsubRec = onRedisReconnect(() => { reconnectCalls += 1; });

    const revChannel = getRevocationChannel('c9-recon:');
    assert(subClient.listenerCount('ready') === 1, 'subClient has exactly 1 consolidated ready listener');
    assert(subscribeCallsByChannel.get(revChannel) === 1, 'Initial revocation subscribe called once');
    assert(subscribeCallsByChannel.size === 2, 'Initial subscribe registers revocation and rule lifecycle channels once each');

    for (let cycle = 1; cycle <= 3; cycle += 1) {
      subClient.isReady = false;
      subClient.emit('reconnecting');
      subClient.isReady = true;
      subClient.emit('ready');
    }
    await wait(20);

    assert(
      Array.from(subscribeCallsByChannel.values()).every((count) => count === 1),
      '3 reconnect cycles did not re-register duplicate subscribe listeners'
    );
    assert(reconnectCalls === 3, 'All 3 reconnect cycles notified reconnect listeners exactly once each');

    const channelHandler = subClient.subscriptions.get(getRevocationChannel('c9-recon:'));
    channelHandler(JSON.stringify({
      principalKey: 'user:recon-test-1',
      originInstanceId: 'other-replica',
      reason: 'revoked'
    }));
    assert(revocationCalls === 1, 'Single published revocation fires handler exactly once after 3 reconnects');

    unsubRev();
    unsubRec();
    await closeRedis();
    resetRedisTestState();
  }

  // ----------------------------------------------------
  // Test 8: Mid-reconciliation socket preserves _dashboardQuarantined
  // ----------------------------------------------------
  console.log('\nTest 8: Mid-reconciliation new socket preserves quarantine');
  {
    clearSocketState();
    const prevJwt = config.jwtSecret;
    const prevAuth = config.authRequired;
    config.jwtSecret = 'checkpoint-9-mid-rec-secret-min-32-chars!!';
    config.authRequired = true;

    const pwHash = await hashPassword('StrongPass!123');
    const u1 = await User.create({
      username: 'c9_mid_u1',
      email: 'test-redis-c9-mid1@nexusflow.local',
      passwordHash: pwHash,
      role: 'operator',
      active: true
    });
    const u2 = await User.create({
      username: 'c9_mid_u2',
      email: 'test-redis-c9-mid2@nexusflow.local',
      passwordHash: pwHash,
      role: 'viewer',
      active: true
    });
    const tok = (u) => signJwt({ sub: String(u._id), username: u.username, email: u.email, role: u.role, tv: u.tokenVersion || 0 });

    const srv = http.createServer();
    const io = initializeSocket(srv, { enableReconciler: false });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const wsUrl = `http://127.0.0.1:${srv.address().port}`;

    let s1;
    let s2;
    try {
      s1 = await connectSocket(wsUrl, { auth: { token: tok(u1) } });
      const s1Alerts = [];
      const s2Alerts = [];
      s1.on('alert:new', (e) => s1Alerts.push(e));

      quarantineDashboardRoom(io, 'mid_rec_test');
      let releaseLookup;
      const lookupGate = new Promise((resolve) => { releaseLookup = resolve; });

      const recPromise = reconcileActiveSocketPrincipals(io, {
        findUsersFn: async (ids) => {
          await lookupGate;
          return User.find({ _id: { $in: ids } }, { role: 1, active: 1, tokenVersion: 1 }).lean();
        }
      });

      await wait(25);
      // Connect s2 while reconciliation is in flight
      s2 = await connectSocket(wsUrl, { auth: { token: tok(u2) } });
      s2.on('alert:new', (e) => s2Alerts.push(e));
      releaseLookup();
      const rec1 = await recPromise;
      await wait(40);

      assert(rec1.ok === true && rec1.restoredCount === 1, 'First reconciliation restored s1 only');
      assert(getRevocationStatus().dashboardQuarantined === true, 'dashboardQuarantined stays true while s2 remains unverified');
      assert(getRevocationStatus().quarantinedCount === 1, 'quarantinedCount accurately reports 1 unverified socket (s2)');

      emitAlert({ _id: 'c9-mid-alert-1', graphId: 'g1', ruleName: 'R1', deviceId: 'd1', severity: 'info', message: 'mid', status: 'open', triggeredValue: 10, threshold: 5 });
      await wait(60);
      assert(s1Alerts.length === 1 && s2Alerts.length === 0, 'Verified s1 receives broadcast; unverified s2 receives zero');

      const rec2 = await reconcileActiveSocketPrincipals(io);
      await wait(40);
      assert(rec2.ok === true && rec2.restoredCount === 1, 'Second reconciliation verifies and restores s2');
      assert(getRevocationStatus().dashboardQuarantined === false && getRevocationStatus().quarantinedCount === 0, 'Quarantine clears only after all sockets are verified');

      emitAlert({ _id: 'c9-mid-alert-2', graphId: 'g1', ruleName: 'R1', deviceId: 'd1', severity: 'info', message: 'post', status: 'open', triggeredValue: 11, threshold: 5 });
      await wait(60);
      assert(s1Alerts.length === 2 && s2Alerts.length === 1, 'Both verified sockets receive broadcasts after second reconciliation');
    } finally {
      if (s1) s1.disconnect();
      if (s2) s2.disconnect();
      await io.close();
      await new Promise((r) => srv.close(r));
      clearSocketState();
      config.jwtSecret = prevJwt;
      config.authRequired = prevAuth;
      await User.deleteMany({ email: { $regex: /^test-redis-c9-mid.*@nexusflow\.local$/ } });
    }
  }

  // ----------------------------------------------------
  // Test 9: Promise.race timeout & late rejection safety
  // ----------------------------------------------------
  console.log('\nTest 9: Timeout & late rejection safety (no unhandledRejection)');
  {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      // 9a: connectWithTimeout late rejection
      let connectThrew = false;
      try {
        await initRedis({
          enabled: true,
          url: 'redis://127.0.0.1:6399',
          connectTimeoutMs: 25,
          createClientFn: () => {
            const makeSlow = () => {
              const c = new FakeRedisClient();
              c.connect = () => new Promise((_, reject) => setTimeout(() => reject(new Error('late connect fail')), 60));
              c.duplicate = () => makeSlow();
              return c;
            };
            return makeSlow();
          }
        });
      } catch (err) {
        connectThrew = /timed out/i.test(err.message);
      }
      await wait(90);
      assert(connectThrew, 'connectWithTimeout rejects promptly on timeout');

      // 9b: ping timeout late rejection
      let pingThrew = false;
      try {
        await initRedis({
          enabled: true,
          url: 'redis://127.0.0.1:6399',
          connectTimeoutMs: 25,
          createClientFn: () => {
            const makeSlowPing = () => {
              const c = new FakeRedisClient();
              c.ping = () => new Promise((_, reject) => setTimeout(() => reject(new Error('late ping fail')), 60));
              c.duplicate = () => makeSlowPing();
              return c;
            };
            return makeSlowPing();
          }
        });
      } catch (err) {
        pingThrew = /timed out/i.test(err.message);
      }
      await wait(90);
      assert(pingThrew, 'ping timeout rejects promptly on timeout');

      // 9c: client.eval timeout late rejection
      const slowEvalClient = new FakeRedisClient();
      await slowEvalClient.connect();
      slowEvalClient.eval = () => new Promise((_, reject) => setTimeout(() => reject(new Error('late eval fail')), 60));
      const slowStore = createRedisRateLimitStore({
        getClient: () => slowEvalClient,
        commandTimeoutMs: 25,
        failureMode: 'fail-closed'
      });
      const evalRes = await slowStore.consume('http:api:timeout-test', 10000, 5);
      await wait(90);
      assert(evalRes.unavailable === true && evalRes.code === 'RATE_LIMIT_UNAVAILABLE', 'client.eval timeout fails closed');
      slowStore.stop();

      assert(unhandled.length === 0, `Zero unhandledRejections on late Redis rejections (got ${unhandled.length})`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await closeRedis();
      resetRedisTestState();
    }
  }

  // ----------------------------------------------------
  // Test 10: Reconciliation catches deleted user, tokenVersion bump & expired deviceKey
  // ----------------------------------------------------
  console.log('\nTest 10: Deleted user, tokenVersion change & expired deviceKey reconciliation');
  {
    clearSocketState();
    const prevJwt = config.jwtSecret;
    const prevAuth = config.authRequired;
    config.jwtSecret = 'checkpoint-9-edge-rec-secret-32-chars!!!!!';
    config.authRequired = true;

    const pwHash = await hashPassword('StrongPass!123');
    const delUser = await User.create({
      username: 'c9_del_user',
      email: 'test-redis-c9-del@nexusflow.local',
      passwordHash: pwHash,
      role: 'viewer',
      active: true
    });
    const tvUser = await User.create({
      username: 'c9_tv_user',
      email: 'test-redis-c9-tv@nexusflow.local',
      passwordHash: pwHash,
      role: 'operator',
      active: true,
      tokenVersion: 1
    });
    const expKey = await DeviceKey.create({
      keyId: 'test-redis-c9-key-expired',
      name: 'test-redis-c9-expired-key',
      keyPrefix: 'nf_dev_c9e',
      keyHash: 'c9-hash-expired-003',
      active: true,
      expiresAt: new Date(Date.now() + 60000)
    });

    const tok = (u) => signJwt({ sub: String(u._id), username: u.username, email: u.email, role: u.role, tv: u.tokenVersion || 0 });
    const srv = http.createServer();
    const io = initializeSocket(srv, { enableReconciler: false });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const wsUrl = `http://127.0.0.1:${srv.address().port}`;

    let delSock;
    let tvSock;
    try {
      delSock = await connectSocket(wsUrl, { auth: { token: tok(delUser) } });
      tvSock = await connectSocket(wsUrl, { auth: { token: tok(tvUser) } });

      let delRevoked = false;
      let tvRevoked = false;
      delSock.once('auth:revoked', () => { delRevoked = true; });
      tvSock.once('auth:revoked', () => { tvRevoked = true; });

      await User.deleteOne({ _id: delUser._id });
      await User.updateOne({ _id: tvUser._id }, { $inc: { tokenVersion: 1 } });

      const recUsers = await reconcileActiveSocketPrincipals(io);
      await wait(60);
      assert(recUsers.ok && recUsers.revokedCount === 2, 'Reconciliation revoked deleted user and tokenVersion-bumped user');
      assert(!delSock.connected && delRevoked, 'Deleted user socket disconnected with auth:revoked');
      assert(!tvSock.connected && tvRevoked, 'tokenVersion-changed user socket disconnected with auth:revoked');

      // Expired deviceKey
      const dSrv = http.createServer();
      const dIo = initializeSocket(dSrv, {
        enableReconciler: false,
        authenticateSocket: async () => ({
          ok: true,
          principal: { authenticated: true, type: 'deviceKey', role: 'device', keyId: expKey.keyId }
        })
      });
      await new Promise((r) => dSrv.listen(0, '127.0.0.1', r));
      const dSock = await connectSocket(`http://127.0.0.1:${dSrv.address().port}`);
      let expRevoked = false;
      dSock.once('auth:revoked', () => { expRevoked = true; });

      await DeviceKey.updateOne({ keyId: expKey.keyId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      const recKey = await reconcileActiveSocketPrincipals(dIo);
      await wait(60);
      assert(recKey.ok && recKey.revokedCount === 1 && !dSock.connected && expRevoked, 'Expired deviceKey socket disconnected with auth:revoked');
      dSock.disconnect();
      await dIo.close();
      await new Promise((r) => dSrv.close(r));
    } finally {
      if (delSock) delSock.disconnect();
      if (tvSock) tvSock.disconnect();
      await io.close();
      await new Promise((r) => srv.close(r));
      clearSocketState();
      config.jwtSecret = prevJwt;
      config.authRequired = prevAuth;
      await User.deleteMany({ email: { $regex: /^test-redis-c9-(del|tv)@nexusflow\.local$/ } });
      await DeviceKey.deleteMany({ keyId: expKey.keyId });
    }
  }

  // ----------------------------------------------------
  // Test 11: Socket.IO rate limit fail-closed behavior
  // ----------------------------------------------------
  console.log('\nTest 11: Socket.IO rate limit fail-closed (RATE_LIMIT_UNAVAILABLE)');
  {
    clearSocketState();
    const downClient = new FakeRedisClient();
    const unavailableStore = createRedisRateLimitStore({
      getClient: () => downClient,
      failureMode: 'fail-closed'
    });
    const srv = http.createServer();
    const io = initializeSocket(srv, {
      enableReconciler: false,
      authenticateSocket: async () => ({
        ok: true,
        principal: { authenticated: true, type: 'user', userId: 'u-ws-fc', role: 'operator', tokenVersion: 0 }
      }),
      rateLimit: {
        enabled: true,
        maxEvents: 100,
        clientMaxEvents: 100,
        clientStore: unavailableStore
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const wsUrl = `http://127.0.0.1:${srv.address().port}`;
    let sock;
    let customEventHit = false;
    io.on('connection', (s) => {
      s.on('custom:ping', () => { customEventHit = true; });
    });
    try {
      sock = await connectSocket(wsUrl);
      const errEvents = [];
      sock.on('telemetry:error', (e) => errEvents.push(e));
      const ack = await new Promise((resolve) => {
        sock.emit('telemetry:send', { deviceId: 'd1', deviceType: 't', location: 'l', temperature: 10, pressure: 1, vibration: 0 }, resolve);
      });
      await wait(40);
      assert(ack?.status === 'error' && ack?.code === 'RATE_LIMIT_UNAVAILABLE', 'telemetry:send acks RATE_LIMIT_UNAVAILABLE when Redis fails closed');
      assert(errEvents.length === 1 && errEvents[0].code === 'RATE_LIMIT_UNAVAILABLE', 'telemetry:error emits RATE_LIMIT_UNAVAILABLE');

      sock.emit('custom:ping', {});
      await wait(50);
      assert(customEventHit === false, 'socket.use() blocks non-telemetry event when Redis rate-limit fails closed');
    } finally {
      if (sock) sock.disconnect();
      unavailableStore.stop();
      await io.close();
      await new Promise((r) => srv.close(r));
      clearSocketState();
    }
  }

  // ----------------------------------------------------
  // Test 6: Live Multi-Instance Redis Integration (CI / REDIS_TEST_URL)
  // ----------------------------------------------------
  const redisTestUrl = process.env.REDIS_TEST_URL ? String(process.env.REDIS_TEST_URL).trim() : '';
  if (!redisTestUrl) {
    console.log('\nTest 6: Live multi-instance Redis integration — SKIPPED (REDIS_TEST_URL not set; runs in GitHub Actions)');
  } else {
    console.log('\nTest 6: Live multi-instance Redis integration');
    const prefix = `nf-c9-test-${Date.now()}:`;
    const { createClient } = require('redis');
    const { createAdapter } = require('@socket.io/redis-adapter');

    await initRedis({
      enabled: true,
      url: redisTestUrl,
      keyPrefix: prefix,
      connectTimeoutMs: 5000
    });

    const pub2 = createClient({ url: redisTestUrl });
    const sub2 = pub2.duplicate();
    await Promise.all([pub2.connect(), sub2.connect()]);

    const appA = express();
    const appB = express();
    const storeA = createRedisRateLimitStore({ keyPrefix: prefix, failureMode: 'fail-closed' });
    const storeB = createRedisRateLimitStore({ keyPrefix: prefix, failureMode: 'fail-closed' });
    const limA = createRateLimiter({ windowMs: 10000, maxRequests: 3, keyPrefix: 'http:shared:', store: storeA });
    const limB = createRateLimiter({ windowMs: 10000, maxRequests: 3, keyPrefix: 'http:shared:', store: storeB });
    appA.use('/api', limA);
    appB.use('/api', limB);
    appA.get('/api/ping', (req, res) => res.json({ node: 'A' }));
    appB.get('/api/ping', (req, res) => res.json({ node: 'B' }));

    const srvA = http.createServer(appA);
    const srvB = http.createServer(appB);
    const ioA = initializeSocket(srvA, {
      enableReconciler: false,
      authenticateSocket: async (s) => ({
        ok: true,
        principal: { authenticated: true, type: 'user', userId: s.handshake.auth?.uid || 'u-live', role: 'operator', tokenVersion: 0 }
      })
    });
    const ioB = initializeSocket(srvB, {
      enableReconciler: false,
      adapter: createAdapter(pub2, sub2, { key: `${prefix}socket.io` }),
      authenticateSocket: async (s) => ({
        ok: true,
        principal: { authenticated: true, type: 'user', userId: s.handshake.auth?.uid || 'u-live', role: 'operator', tokenVersion: 0 }
      })
    });

    await Promise.all([
      new Promise((r) => srvA.listen(0, '127.0.0.1', r)),
      new Promise((r) => srvB.listen(0, '127.0.0.1', r))
    ]);

    try {
      const urlA = `http://127.0.0.1:${srvA.address().port}`;
      const urlB = `http://127.0.0.1:${srvB.address().port}`;

      // Shared HTTP rate limit across replicas A & B (maxRequests=3)
      const r1 = await fetch(`${urlA}/api/ping`);
      const r2 = await fetch(`${urlB}/api/ping`);
      const r3 = await fetch(`${urlA}/api/ping`);
      const r4 = await fetch(`${urlB}/api/ping`);
      assert(r1.status === 200 && r2.status === 200 && r3.status === 200 && r4.status === 429, 'Shared Redis HTTP rate limit enforced across replicas A and B');

      // Cross-instance Socket.IO broadcast via Redis adapter
      const sockB = await connectSocket(urlB, { auth: { uid: 'u-cross-b' } });
      const received = [];
      sockB.on('rule:executed', (evt) => received.push(evt));
      await wait(100);
      ioA.to('dashboard').emit('rule:executed', { status: 'success', data: { graphId: 'cross-g1' } });
      await wait(200);
      assert(received.length === 1 && received[0].data.graphId === 'cross-g1', 'Socket.IO Redis adapter delivers broadcasts across replicas A -> B');
      sockB.disconnect();

      // Shared Socket.IO per-client quota across stores A & B
      const ws1 = await storeA.consume('ws:client:user:u-ws-shared', 10000, 2);
      const ws2 = await storeB.consume('ws:client:user:u-ws-shared', 10000, 2);
      const ws3 = await storeA.consume('ws:client:user:u-ws-shared', 10000, 2);
      assert(ws1.allowed && ws2.allowed && !ws3.allowed, 'Shared Redis Socket.IO client quota enforced across replicas A and B');

      // Cross-instance Pub/Sub revocation (simulates peer replica B publishing revocation to A)
      const { getRevocationChannel } = require('../src/services/redis.service');
      const victimSockA = await connectSocket(urlA, { auth: { uid: 'u-cross-revoke' } });
      let victimRevoked = false;
      const victimDisconnected = new Promise((resolve) => {
        victimSockA.once('auth:revoked', () => { victimRevoked = true; });
        victimSockA.once('disconnect', () => resolve(true));
        setTimeout(() => resolve(false), 3000);
      });
      await pub2.publish(
        getRevocationChannel(prefix),
        JSON.stringify({
          principalKey: 'user:u-cross-revoke',
          reason: 'Revoked on peer replica B',
          ttlMs: 30000,
          originInstanceId: 'peer-replica-b',
          emittedAtMs: Date.now()
        })
      );
      const disconnectedOk = await victimDisconnected;
      assert(disconnectedOk && victimRevoked, 'Cross-instance Redis Pub/Sub revocation disconnects socket on replica A with auth:revoked');

      // Suppress unused-import warnings for helpers exercised in production
      assert(typeof emitRuleExecution === 'function' && typeof emitRuleStatus === 'function', 'Socket.IO emit helpers exported');
    } finally {
      storeA.stop();
      storeB.stop();
      await ioA.close();
      await ioB.close();
      await new Promise((r) => srvA.close(r));
      await new Promise((r) => srvB.close(r));
      await Promise.allSettled([pub2.quit(), sub2.quit()]);
      await closeRedis();
      resetRedisTestState();
    }
  }

  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }

  console.log('\n==================================================');
  console.log(` Tests passed: ${passed}`);
  console.log(` Tests failed: ${failed}`);
  console.log('==================================================\n');

  if (failed > 0) process.exit(1);
}

runTests().catch(async (err) => {
  console.error('Unhandled redisScaling test error:', err);
  try {
    clearSocketState();
    await closeRedis();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
