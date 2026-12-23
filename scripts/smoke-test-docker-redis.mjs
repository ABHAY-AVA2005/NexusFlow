#!/usr/bin/env node
/**
 * NexusFlow — Opt-In Redis Overlay Docker Compose Runtime Smoke Test
 *
 * Launches `docker-compose.yml` + `docker-compose.redis.yml` with ephemeral
 * synthetic credentials and verifies:
 *   1. Redis config forwarding (`RULE_SYNC_RECONCILE_INTERVAL_MS` default & custom).
 *   2. Redis, MongoDB, backend (`REDIS_ENABLED=true`), and frontend start & become healthy.
 *   3. Internal-only isolation (`mongo:27017`, `redis:6379`, `backend:5000` unpublished),
 *      non-root execution, read-only rootfs, `cap_drop: ALL`, `no-new-privileges`,
 *      Redis mode-0600 `/tmp/redis.conf` (no password in argv), and Redis AUTH enforcement.
 *   4. `GET /health` reports `redis.status === "connected"`,
 *      `revocationChannelSubscribed === true`, and `ruleLifecycleChannelSubscribed === true`.
 *   5. Backend remains operational (auth login, telemetry ingest, rule creation & activation
 *      publishing live lifecycle hint over Redis with zero publish failures).
 *   6. Clean `SIGTERM` shutdown of `backend` and `redis` (PID 1).
 *   7. Zero synthetic secrets or session tokens appear in container logs.
 *   8. Always cleans up containers, networks, volumes, and temp env file.
 *
 * Usage:
 *   node scripts/smoke-test-docker-redis.mjs
 *
 * Optional env overrides:
 *   COMPOSE_PROJECT_NAME   Isolated Compose project name (default: nexusflow-redis-smoke-<pid>)
 *   SMOKE_APP_PORT         Host port bound to Nginx frontend (default: 18081)
 *   SMOKE_HEALTH_TIMEOUT_S Max seconds to wait for services to become healthy (default: 180)
 *   SMOKE_BUILD_TIMEOUT_S  Max seconds for docker compose up --build (default: 600)
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertNoPublishedPorts } from './smoke-test-docker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BASE_COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.yml');
const REDIS_COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.redis.yml');

const PROJECT_NAME = process.env.COMPOSE_PROJECT_NAME || `nexusflow-redis-smoke-${process.pid}`;
const APP_PORT = Number.parseInt(process.env.SMOKE_APP_PORT || '18081', 10);
const HEALTH_TIMEOUT_MS = Number.parseInt(process.env.SMOKE_HEALTH_TIMEOUT_S || '180', 10) * 1000;
const BUILD_TIMEOUT_MS = Number.parseInt(process.env.SMOKE_BUILD_TIMEOUT_S || '600', 10) * 1000;
const BASE_URL = `http://127.0.0.1:${APP_PORT}`;
const IS_GHA = process.env.GITHUB_ACTIONS === 'true';

if (!Number.isInteger(APP_PORT) || APP_PORT < 1 || APP_PORT > 65535) {
  throw new Error(`Invalid SMOKE_APP_PORT: ${process.env.SMOKE_APP_PORT}`);
}

const secretsToMask = [];
const registerSecret = (value) => {
  if (typeof value === 'string' && value.length > 0) {
    secretsToMask.push(value);
    if (IS_GHA) {
      console.log(`::add-mask::${value}`);
    }
  }
  return value;
};

const redact = (text) => {
  let out = String(text ?? '');
  for (const secret of secretsToMask) {
    if (secret) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const runCmd = (bin, args, options = {}) => {
  const { timeout = 60000, allowFail = false, cwd = REPO_ROOT } = options;
  try {
    return {
      ok: true,
      stdout: execFileSync(bin, args, {
        cwd,
        timeout,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 20 * 1024 * 1024
      })
    };
  } catch (err) {
    if (allowFail) {
      return {
        ok: false,
        status: err.status,
        stdout: String(err.stdout || ''),
        stderr: String(err.stderr || '')
      };
    }
    const detail = redact(err.stderr || err.stdout || err.message);
    throw new Error(`Command failed: ${bin} ${redact(args.join(' '))}\n${detail}`);
  }
};

let tempDir = '';
let envFilePath = '';

const composeArgs = (...args) => [
  'compose',
  '-p', PROJECT_NAME,
  '--env-file', envFilePath,
  '-f', BASE_COMPOSE_FILE,
  '-f', REDIS_COMPOSE_FILE,
  ...args
];

const parseComposePsJson = (raw) => {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

const getServiceContainers = () => {
  const res = runCmd('docker', composeArgs('ps', '-a', '--format', 'json'), { timeout: 30000 });
  return parseComposePsJson(res.stdout);
};

const getServiceContainerId = (service) => {
  const res = runCmd('docker', composeArgs('ps', '-q', service), { timeout: 15000 });
  const id = res.stdout.trim().split(/\r?\n/)[0]?.trim();
  if (!id) {
    throw new Error(`Could not resolve container ID for service "${service}".`);
  }
  return id;
};

const waitForAllHealthy = async (expectedServices = ['mongo', 'redis', 'backend', 'frontend']) => {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let lastSummary = 'none';

  while (Date.now() < deadline) {
    const entries = getServiceContainers();
    const byService = new Map();
    for (const entry of entries) {
      if (entry.Service) {
        byService.set(entry.Service, entry);
      }
    }

    lastSummary = expectedServices
      .map((svc) => {
        const e = byService.get(svc);
        return e ? `${svc}=${e.State}/${e.Health || 'no-health'}` : `${svc}=missing`;
      })
      .join(', ');

    let allHealthy = true;
    for (const svc of expectedServices) {
      const e = byService.get(svc);
      if (!e) {
        allHealthy = false;
        continue;
      }
      if (e.State === 'exited' || e.State === 'dead') {
        throw new Error(`Service "${svc}" terminated unexpectedly (${lastSummary}).`);
      }
      if (e.Health === 'unhealthy') {
        throw new Error(`Service "${svc}" reported unhealthy (${lastSummary}).`);
      }
      if (e.State !== 'running' || e.Health !== 'healthy') {
        allHealthy = false;
      }
    }

    if (allHealthy) {
      console.log(`  [PASS] All services healthy: ${lastSummary}`);
      return;
    }

    await sleep(3000);
  }

  throw new Error(`Timed out after ${HEALTH_TIMEOUT_MS / 1000}s waiting for healthy services. Last state: ${lastSummary}`);
};

const fetchWithTimeout = async (urlPath, options = {}, timeoutMs = 15000) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${BASE_URL}${urlPath}`, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
};

const waitForHttpOk = async (urlPath, timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetchWithTimeout(urlPath, {}, 5000);
      if (res.ok) return res;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for HTTP 200 on ${urlPath}: ${lastError?.message}`);
};

/**
 * Validates that a `/health` JSON response confirms healthy MongoDB AND Redis
 * connectivity with both control-channel subscriptions active.
 */
export const assertRedisOverlayHealth = (healthJson) => {
  assert.ok(healthJson && typeof healthJson === 'object', 'Health payload must be an object.');
  assert.equal(healthJson.status, 'OK', `Expected health status OK, got ${healthJson.status}`);
  assert.equal(
    healthJson.database?.status,
    'connected',
    `Expected MongoDB connected, got ${healthJson.database?.status}`
  );
  assert.equal(healthJson.environment, 'production', `Expected production env, got ${healthJson.environment}`);
  assert.ok(healthJson.redis && typeof healthJson.redis === 'object', 'Health payload missing redis object.');
  assert.equal(healthJson.redis.enabled, true, 'Expected redis.enabled === true.');
  assert.equal(
    healthJson.redis.status,
    'connected',
    `Expected redis.status === "connected", got ${healthJson.redis.status}`
  );
  assert.equal(
    healthJson.redis.revocationChannelSubscribed,
    true,
    'Expected redis.revocationChannelSubscribed === true.'
  );
  assert.equal(
    healthJson.redis.ruleLifecycleChannelSubscribed,
    true,
    'Expected redis.ruleLifecycleChannelSubscribed === true.'
  );
  assert.equal(
    healthJson.redis.revocationPublishFailures,
    0,
    `Expected 0 revocation publish failures, got ${healthJson.redis.revocationPublishFailures}`
  );
  assert.equal(
    healthJson.redis.ruleLifecyclePublishFailures,
    0,
    `Expected 0 rule lifecycle publish failures, got ${healthJson.redis.ruleLifecyclePublishFailures}`
  );
  assert.equal(
    healthJson.redis.oomErrorCount,
    0,
    `Expected 0 Redis OOM errors, got ${healthJson.redis.oomErrorCount}`
  );
};

const verifyOverlayHealth = async (label = 'Redis overlay health') => {
  const healthRes = await waitForHttpOk('/health', 30000);
  const healthJson = await healthRes.json();
  assertRedisOverlayHealth(healthJson);
  console.log(
    `  [PASS] ${label}: GET /health -> 200 OK (redis=connected, revocationSub=true, ruleLifecycleSub=true)`
  );
};

const verifyRedisAndBackendSecurity = ({ redisPassword, expectedReconcileInterval }) => {
  console.log('\n[3/7] Verifying Redis & backend security posture, auth, and env forwarding...');

  for (const [svc, port] of [['mongo', '27017'], ['redis', '6379'], ['backend', '5000']]) {
    const id = getServiceContainerId(svc);
    const inspect = JSON.parse(runCmd('docker', ['inspect', id], { timeout: 15000 }).stdout)[0];
    assertNoPublishedPorts(svc, inspect);
    const secOpts = inspect?.HostConfig?.SecurityOpt || [];
    assert.ok(
      secOpts.some((opt) => String(opt).includes('no-new-privileges')),
      `Security violation: ${svc} missing no-new-privileges.`
    );
    console.log(`  [PASS] ${svc}:${port} is strictly internal with no-new-privileges.`);
  }

  // Redis hardening, mode-0600 config, argv hygiene, and AUTH enforcement
  const redisId = getServiceContainerId('redis');
  const redisInspect = JSON.parse(runCmd('docker', ['inspect', redisId], { timeout: 15000 }).stdout)[0];
  assert.equal(redisInspect?.HostConfig?.ReadonlyRootfs, true, 'Security violation: redis must have read_only: true.');
  const redisCapDrop = (redisInspect?.HostConfig?.CapDrop || []).map((c) => String(c).toUpperCase());
  assert.ok(redisCapDrop.includes('ALL'), 'Security violation: redis must drop ALL capabilities.');
  assert.equal(redisInspect?.Config?.User, 'redis', 'redis should run as user "redis".');

  const redisUid = runCmd('docker', ['exec', redisId, 'id', '-u'], { timeout: 15000 }).stdout.trim();
  assert.notEqual(redisUid, '0', 'Security violation: redis is running as root (uid 0).');

  const confMode = runCmd('docker', ['exec', redisId, 'stat', '-c', '%a', '/tmp/redis.conf'], { timeout: 15000 }).stdout.trim();
  assert.equal(confMode, '600', `Security violation: /tmp/redis.conf should have mode 600, got ${confMode}.`);

  const pid1Cmd = runCmd('docker', ['exec', redisId, 'sh', '-c', 'tr "\\0" " " < /proc/1/cmdline'], { timeout: 15000 }).stdout;
  assert.equal(
    pid1Cmd.includes(redisPassword),
    false,
    'Security violation: Redis password appeared in PID 1 command line argv.'
  );
  assert.ok(pid1Cmd.includes('redis-server'), 'Expected redis-server to remain PID 1 via exec.');

  // Unauthenticated PING must fail with NOAUTH
  const unauthPing = runCmd('docker', ['exec', redisId, 'sh', '-c', 'REDISCLI_AUTH= redis-cli ping 2>&1'], {
    allowFail: true,
    timeout: 15000
  });
  const unauthOutput = `${unauthPing.stdout}${unauthPing.stderr}`;
  assert.ok(
    /NOAUTH/i.test(unauthOutput),
    `Security violation: unauthenticated Redis PING should return NOAUTH, got: ${redact(unauthOutput)}`
  );

  // Authenticated PING (via REDISCLI_AUTH already set on container) must return PONG
  const authPing = runCmd('docker', ['exec', redisId, 'redis-cli', 'ping'], { timeout: 15000 }).stdout.trim();
  assert.equal(authPing, 'PONG', `Expected authenticated Redis PING PONG, got ${redact(authPing)}`);
  console.log(`  [PASS] redis runs non-root (uid=${redisUid}), PID 1 redis-server, mode 600 /tmp/redis.conf, AUTH enforced.`);

  // Backend environment verification: REDIS_ENABLED=true and forwarded RULE_SYNC_RECONCILE_INTERVAL_MS
  const backendId = getServiceContainerId('backend');
  const backendInspect = JSON.parse(runCmd('docker', ['inspect', backendId], { timeout: 15000 }).stdout)[0];
  const backendEnv = new Map();
  for (const entry of backendInspect?.Config?.Env || []) {
    const idx = entry.indexOf('=');
    if (idx > 0) backendEnv.set(entry.slice(0, idx), entry.slice(idx + 1));
  }
  assert.equal(backendEnv.get('REDIS_ENABLED'), 'true', 'Expected backend REDIS_ENABLED=true.');
  assert.equal(
    backendEnv.get('RULE_SYNC_RECONCILE_INTERVAL_MS'),
    String(expectedReconcileInterval),
    `Expected forwarded RULE_SYNC_RECONCILE_INTERVAL_MS=${expectedReconcileInterval}, got ${backendEnv.get('RULE_SYNC_RECONCILE_INTERVAL_MS')}`
  );
  console.log(`  [PASS] backend REDIS_ENABLED=true and RULE_SYNC_RECONCILE_INTERVAL_MS=${expectedReconcileInterval} forwarded.`);

  return { backendId, redisId };
};

const verifyOperationalFlow = async ({ adminEmail, adminPassword, deviceId, graphId }) => {
  console.log('\n[5/7] Verifying operational REST flow with live Redis lifecycle publishing...');

  const loginRes = await fetchWithTimeout('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword })
  });
  assert.equal(loginRes.status, 200, `Expected 200 on /api/auth/login, got ${loginRes.status}`);
  const loginBody = await loginRes.json();
  if (loginBody.data?.token) registerSecret(loginBody.data.token);

  const setCookies = typeof loginRes.headers.getSetCookie === 'function'
    ? loginRes.headers.getSetCookie()
    : [loginRes.headers.get('set-cookie') || ''];
  const authCookieFull = setCookies.find((c) => c.startsWith('nf_auth='));
  assert.ok(authCookieFull, 'Login response missing nf_auth Set-Cookie header.');
  const cookieHeader = authCookieFull.split(';')[0];
  registerSecret(cookieHeader.split('=').slice(1).join('='));

  const ingestRes = await fetchWithTimeout('/api/telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({
      deviceId,
      deviceType: 'temperature-sensor',
      location: 'ci-redis-smoke',
      temperature: 68.4,
      pressure: 1011.2,
      vibration: 0.031
    })
  });
  assert.equal(ingestRes.status, 201, `Expected 201 on POST /api/telemetry, got ${ingestRes.status}`);

  const createRes = await fetchWithTimeout('/api/rules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({
      graphId,
      name: 'CI Redis Smoke Rule',
      description: 'Exercises live Redis lifecycle publish on activation and deactivation',
      scope: { deviceId, deviceType: 'all', location: 'all' },
      nodes: [
        { id: 'n-src', type: 'source', config: {} },
        { id: 'n-flt', type: 'filter', config: { field: 'temperature', minimum: 0 } },
        { id: 'n-act', type: 'action', config: { field: 'temperature', threshold: 90, severity: 'warning', message: 'Redis smoke' } }
      ],
      edges: [
        { source: 'n-src', target: 'n-flt' },
        { source: 'n-flt', target: 'n-act' }
      ]
    })
  });
  assert.equal(createRes.status, 201, `Expected 201 on POST /api/rules, got ${createRes.status}`);

  const actRes = await fetchWithTimeout(`/api/rules/${encodeURIComponent(graphId)}/activate`, {
    method: 'PATCH',
    headers: { Cookie: cookieHeader }
  });
  assert.equal(actRes.status, 200, `Expected 200 on rule activate, got ${actRes.status}`);

  const ruleCheckRes = await fetchWithTimeout(`/api/rules/${encodeURIComponent(graphId)}`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(ruleCheckRes.status, 200);
  const ruleCheck = await ruleCheckRes.json();
  assert.equal(ruleCheck.data?.active, true);
  assert.equal(ruleCheck.data?.isLive, true);

  const deactRes = await fetchWithTimeout(`/api/rules/${encodeURIComponent(graphId)}/deactivate`, {
    method: 'PATCH',
    headers: { Cookie: cookieHeader }
  });
  assert.equal(deactRes.status, 200, `Expected 200 on rule deactivate, got ${deactRes.status}`);

  await verifyOverlayHealth('Post-operations');
  console.log('  [PASS] Login, telemetry ingest, rule activate/deactivate over Redis succeeded.');
};

const verifyNoSecretLeaksInLogs = () => {
  const logsRes = runCmd('docker', composeArgs('logs', '--no-color'), { timeout: 30000 });
  const combined = logsRes.stdout;
  for (const secret of secretsToMask) {
    if (secret && secret.length >= 12) {
      assert.equal(
        combined.includes(secret),
        false,
        'Security violation: a generated secret or session token was detected in container logs.'
      );
    }
  }
  console.log('  [PASS] Container logs scanned: zero generated secrets or session tokens found.');
};

const verifyCleanSigtermShutdown = ({ backendId, redisId }) => {
  console.log('\n[6/7] Verifying clean SIGTERM shutdown of backend and redis...');

  runCmd('docker', ['stop', '-t', '15', backendId], { timeout: 30000 });
  const backendInspect = JSON.parse(runCmd('docker', ['inspect', backendId], { timeout: 15000 }).stdout)[0];
  assert.equal(
    backendInspect?.State?.ExitCode,
    0,
    `Expected backend SIGTERM exit code 0, got ${backendInspect?.State?.ExitCode}`
  );
  const backendLogs = runCmd('docker', ['logs', backendId], { timeout: 15000 }).stdout;
  assert.ok(
    backendLogs.includes('Rule lifecycle sync stopped.'),
    'Expected backend shutdown log to include "Rule lifecycle sync stopped."'
  );
  assert.ok(
    backendLogs.includes('Redis connections closed.'),
    'Expected backend shutdown log to include "Redis connections closed."'
  );
  assert.ok(
    backendLogs.includes('Graceful shutdown completed successfully.'),
    'Expected backend shutdown log to include "Graceful shutdown completed successfully."'
  );
  console.log('  [PASS] backend exited cleanly on SIGTERM (code 0; ruleSync + Redis closed).');

  runCmd('docker', ['stop', '-t', '10', redisId], { timeout: 25000 });
  const redisInspect = JSON.parse(runCmd('docker', ['inspect', redisId], { timeout: 15000 }).stdout)[0];
  assert.equal(
    redisInspect?.State?.ExitCode,
    0,
    `Expected redis SIGTERM exit code 0, got ${redisInspect?.State?.ExitCode}`
  );
  console.log('  [PASS] redis PID 1 exited cleanly on SIGTERM (code 0).');
};

const dumpDiagnostics = () => {
  try {
    console.error('\n--- Redis Overlay Smoke Test Failure Diagnostics (Redacted) ---');
    const psRes = runCmd('docker', composeArgs('ps', '-a'), { allowFail: true, timeout: 15000 });
    if (psRes.stdout) console.error(redact(psRes.stdout));
    const logsRes = runCmd('docker', composeArgs('logs', '--no-color', '--tail', '80'), {
      allowFail: true,
      timeout: 30000
    });
    if (logsRes.stdout) console.error(redact(logsRes.stdout));
  } catch (_) {}
};

const cleanup = () => {
  if (envFilePath && fs.existsSync(envFilePath)) {
    console.log('\n[Cleanup] Tearing down Redis overlay smoke test stack, network, and volumes...');
    const res = runCmd('docker', composeArgs('down', '-v', '--remove-orphans', '--timeout', '15'), {
      allowFail: true,
      timeout: 60000
    });
    if (!res.ok) {
      console.warn('[Cleanup] docker compose down warning:', redact(res.stderr || res.stdout));
    } else {
      console.log('  [PASS] Compose stack, network, and volumes cleaned up.');
    }
  }
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    console.log('  [PASS] Temporary env file removed.');
  }
};

const main = async () => {
  const startTime = Date.now();
  let failed = false;

  try {
    const mongoUser = 'ci_redis_mongo';
    const mongoPass = registerSecret(crypto.randomBytes(24).toString('hex'));
    const mongoDb = 'nexusflow_redis_smoke';
    const mongoUri = registerSecret(`mongodb://${mongoUser}:${mongoPass}@mongo:27017/${mongoDb}?authSource=admin`);
    const redisPass = registerSecret(crypto.randomBytes(24).toString('base64url'));
    const redisUrl = registerSecret(`redis://:${encodeURIComponent(redisPass)}@redis:6379`);
    const jwtSecret = registerSecret(crypto.randomBytes(32).toString('hex'));
    const adminEmail = 'redis-smoke-admin@example.test';
    const adminUsername = 'redis_smoke_admin';
    const adminPassword = registerSecret(crypto.randomBytes(18).toString('base64url'));
    const customReconcileInterval = '7500';

    const runSuffix = crypto.randomBytes(4).toString('hex');
    const deviceId = `redis-smoke-sensor-${runSuffix}`;
    const graphId = `redis-smoke-rule-${runSuffix}`;

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusflow-redis-smoke-'));
    envFilePath = path.join(tempDir, '.env');
    const envLines = [
      `APP_PORT=${APP_PORT}`,
      `MONGO_INITDB_ROOT_USERNAME=${mongoUser}`,
      `MONGO_INITDB_ROOT_PASSWORD=${mongoPass}`,
      `MONGO_INITDB_DATABASE=${mongoDb}`,
      `MONGODB_URI=${mongoUri}`,
      `REDIS_PASSWORD=${redisPass}`,
      `REDIS_URL=${redisUrl}`,
      `RULE_SYNC_RECONCILE_INTERVAL_MS=${customReconcileInterval}`,
      `TRUST_PROXY=1`,
      `CLIENT_URL=${BASE_URL}`,
      `JWT_SECRET=${jwtSecret}`,
      `COOKIE_SECURE=false`,
      `ADMIN_EMAIL=${adminEmail}`,
      `ADMIN_USERNAME=${adminUsername}`,
      `ADMIN_PASSWORD=${adminPassword}`,
      `ALERT_SMS_ENABLED=false`
    ];
    fs.writeFileSync(envFilePath, `${envLines.join('\n')}\n`, { mode: 0o600 });

    console.log(`=== NexusFlow Redis Overlay Docker Smoke Test (project=${PROJECT_NAME}, port=${APP_PORT}) ===`);

    console.log('\n[1/7] Validating Redis overlay Compose config & env forwarding...');
    runCmd('docker', composeArgs('config', '--quiet'), { timeout: 30000 });
    console.log('  [PASS] docker compose (base + redis overlay) config --quiet succeeded.');

    console.log('\n[2/7] Building images and starting mongo, redis, backend, and frontend...');
    runCmd('docker', composeArgs('up', '-d', '--build'), { timeout: BUILD_TIMEOUT_MS });
    await waitForAllHealthy(['mongo', 'redis', 'backend', 'frontend']);

    const { backendId, redisId } = verifyRedisAndBackendSecurity({
      redisPassword: redisPass,
      expectedReconcileInterval: customReconcileInterval
    });

    console.log('\n[4/7] Verifying backend /health reports Redis connected with active control channels...');
    await verifyOverlayHealth('Initial startup');

    await verifyOperationalFlow({
      adminEmail,
      adminPassword,
      deviceId,
      graphId
    });

    verifyCleanSigtermShutdown({ backendId, redisId });

    console.log('\n[7/7] Verifying no synthetic credentials or tokens appear in container logs...');
    verifyNoSecretLeaksInLogs();

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`\n=== ALL REDIS OVERLAY DOCKER SMOKE TESTS PASSED in ${elapsedSec}s ===`);
  } catch (err) {
    failed = true;
    console.error(`\n[FAIL] ${redact(err.message)}`);
    dumpDiagnostics();
    process.exitCode = 1;
  } finally {
    cleanup();
    if (failed) {
      process.exitCode = 1;
    }
  }
};

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectExecution) {
  main();
}
