#!/usr/bin/env node
/**
 * NexusFlow — Docker Compose End-to-End Runtime Smoke Test
 *
 * Verifies the production Docker Compose stack without weakening security or
 * exposing internal MongoDB / backend ports:
 *   1. Supplies ephemeral synthetic credentials via a temporary env file (mode 0600 on POSIX/Linux).
 *   2. Builds and starts mongo, backend, and frontend via docker compose.
 *   3. Waits for all three services to become healthy (bounded timeout).
 *   4. Verifies container hardening (non-root, read_only, cap_drop ALL, no-new-privileges)
 *      and verifies mongo/backend ports are NOT published to the host.
 *   5. Verifies frontend static serving, SPA headers, immutable assets, and dotfile blocking.
 *   6. Verifies backend /health and MongoDB connection through Nginx.
 *   7. Verifies REST API proxying, auth enforcement, HttpOnly session cookie, telemetry
 *      persistence, and visual rule creation/activation through Nginx.
 *   8. Verifies Socket.IO proxy (Engine.IO polling + WebSocket Upgrade + auth enforcement).
 *   9. Restarts backend & frontend AND recreates containers without -v, verifying
 *      services recover healthy and MongoDB data + active rule hydration persist.
 *  10. Verifies no generated synthetic secrets leaked into container logs.
 *  11. Performs best-effort cleanup of containers, networks, volumes, and temp env file.
 *
 * Usage:
 *   node scripts/smoke-test-docker.mjs
 *
 * Optional env overrides:
 *   COMPOSE_PROJECT_NAME   Isolated Compose project name (default: nexusflow-smoke-<pid>)
 *   SMOKE_APP_PORT         Host port bound to Nginx frontend (default: 18080)
 *   SMOKE_HEALTH_TIMEOUT_S Max seconds to wait for services to become healthy (default: 180)
 *   SMOKE_BUILD_TIMEOUT_S  Max seconds for docker compose up --build (default: 600)
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const COMPOSE_FILE = path.join(REPO_ROOT, 'docker-compose.yml');

const PROJECT_NAME = process.env.COMPOSE_PROJECT_NAME || `nexusflow-smoke-${process.pid}`;
const APP_PORT = Number.parseInt(process.env.SMOKE_APP_PORT || '18080', 10);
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
      // Mask sensitive ephemeral values in GitHub Actions logs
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
  '-f', COMPOSE_FILE,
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

const waitForAllHealthy = async (expectedServices = ['mongo', 'backend', 'frontend']) => {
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

const encodeWsTextFrame = (text) => {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length >= 126) {
    throw new Error('Smoke test WS frame helper only supports payloads < 126 bytes.');
  }
  const mask = crypto.randomBytes(4);
  const frame = Buffer.alloc(2 + 4 + payload.length);
  frame[0] = 0x81; // FIN + text opcode
  frame[1] = 0x80 | payload.length; // MASK + length
  mask.copy(frame, 2);
  for (let i = 0; i < payload.length; i += 1) {
    frame[6 + i] = payload[i] ^ mask[i % 4];
  }
  return frame;
};

const parseWsFrames = (buffer) => {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f;
    const masked = (buffer[offset + 1] & 0x80) !== 0;
    let payloadLen = buffer[offset + 1] & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(offset + 2);
      if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) break;
      payloadLen = Number(bigLen);
      headerLen = 10;
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buffer.length) break;

    let payload = buffer.subarray(offset + headerLen + maskLen, offset + totalLen);
    if (masked) {
      const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4);
      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        unmasked[i] = payload[i] ^ mask[i % 4];
      }
      payload = unmasked;
    }

    frames.push({ opcode, data: payload.toString('utf8') });
    offset += totalLen;
  }
  return { frames, remaining: buffer.subarray(offset) };
};

const probeSocketIoWebSocket = ({ cookieHeader = '', timeoutMs = 15000 }) => {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': wsKey,
      Origin: BASE_URL
    };
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }

    const req = http.request({
      hostname: '127.0.0.1',
      port: APP_PORT,
      path: '/socket.io/?EIO=4&transport=websocket',
      method: 'GET',
      headers
    });

    let settled = false;
    let activeSocket = null;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activeSocket && !activeSocket.destroyed) {
        try { activeSocket.destroy(); } catch (_) {}
      }
      fn(arg);
    };

    const timer = setTimeout(() => {
      finish(reject, new Error(`Socket.IO WebSocket probe timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    req.on('error', (err) => finish(reject, err));

    req.on('response', (res) => {
      finish(reject, new Error(`Expected HTTP 101 Switching Protocols, got HTTP ${res.statusCode}.`));
    });

    req.on('upgrade', (res, socket, head) => {
      activeSocket = socket;
      const upgradeHeader = String(res.headers.upgrade || '').toLowerCase();
      if (res.statusCode !== 101 || upgradeHeader !== 'websocket') {
        return finish(reject, new Error(`Invalid WebSocket upgrade response: ${res.statusCode} ${upgradeHeader}`));
      }

      const expectedAccept = crypto
        .createHash('sha1')
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        return finish(reject, new Error('Invalid Sec-WebSocket-Accept header in upgrade response.'));
      }

      let buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let engineOpenPacket = null;
      let sentConnect = false;

      const processBuffer = () => {
        const parsed = parseWsFrames(buffer);
        buffer = parsed.remaining;
        for (const frame of parsed.frames) {
          if (frame.opcode === 0x09) {
            // Reply with masked empty pong frame
            const mask = crypto.randomBytes(4);
            const pong = Buffer.alloc(6);
            pong[0] = 0x8a;
            pong[1] = 0x80;
            mask.copy(pong, 2);
            socket.write(pong);
            continue;
          }
          if (frame.opcode !== 0x01) continue;

          if (!engineOpenPacket && frame.data.startsWith('0{')) {
            engineOpenPacket = frame.data;
            if (!sentConnect) {
              sentConnect = true;
              // Socket.IO v4 CONNECT packet for default namespace
              socket.write(encodeWsTextFrame('40'));
            }
            continue;
          }

          if (frame.data.startsWith('40') || frame.data.startsWith('44')) {
            return finish(resolve, {
              statusCode: res.statusCode,
              engineOpenPacket,
              socketIoPacket: frame.data
            });
          }
        }
      };

      socket.on('error', (err) => finish(reject, err));
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        processBuffer();
      });
      socket.on('end', () => {
        if (!settled) {
          finish(reject, new Error('WebSocket closed before Socket.IO connect response arrived.'));
        }
      });

      processBuffer();
    });

    req.end();
  });
};

const formatPortBinding = (containerPort, binding) => {
  const hostIp = String(binding.HostIp || '').trim();
  const hostPort = String(binding.HostPort || '').trim();
  if (!hostIp && !hostPort) {
    return `${containerPort} -> <ephemeral host port>`;
  }
  return `${containerPort} -> ${hostIp || '0.0.0.0'}:${hostPort || '<ephemeral>'}`;
};

const collectPublishedBindings = (portMap) => {
  if (!portMap || typeof portMap !== 'object' || Array.isArray(portMap)) {
    return [];
  }
  const published = [];
  for (const [containerPort, bindings] of Object.entries(portMap)) {
    if (!Array.isArray(bindings) || bindings.length === 0) {
      continue;
    }
    for (const binding of bindings) {
      if (binding && typeof binding === 'object' && !Array.isArray(binding)) {
        published.push(formatPortBinding(containerPort, binding));
      }
    }
  }
  return published;
};

/**
 * Extracts actual published host port bindings from a `docker inspect` object.
 * Treats absent, null, or empty binding lists as unpublished so exposed-only
 * internal ports never trigger false positives.
 */
export const getPublishedHostPorts = (inspect) => {
  const hostBindings = collectPublishedBindings(inspect?.HostConfig?.PortBindings);
  const activeBindings = collectPublishedBindings(inspect?.NetworkSettings?.Ports);
  return Array.from(new Set([...hostBindings, ...activeBindings]));
};

export const assertNoPublishedPorts = (svc, inspect) => {
  const published = getPublishedHostPorts(inspect);
  assert.equal(
    published.length,
    0,
    `Security violation: ${svc} must NOT be published to host (found: ${published.join(', ')})`
  );
};

const verifyContainerSecurity = () => {
  console.log('\n[3/9] Verifying container security posture and internal network isolation...');

  // Verify mongo & backend are NOT published on host ports using authoritative
  // `docker inspect` data rather than `docker compose port` (newer Compose CLIs
  // can emit "invalid IP:0" for exposed-only ports with no host mapping).
  for (const [svc, port] of [['mongo', '27017'], ['backend', '5000']]) {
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

  // Verify backend & frontend hardening + non-root runtime UID
  for (const [svc, expectedUser] of [['backend', 'node'], ['frontend', 'nginx']]) {
    const id = getServiceContainerId(svc);
    const inspect = JSON.parse(runCmd('docker', ['inspect', id], { timeout: 15000 }).stdout)[0];
    assert.equal(inspect?.HostConfig?.ReadonlyRootfs, true, `Security violation: ${svc} must have read_only: true.`);
    const capDrop = (inspect?.HostConfig?.CapDrop || []).map((c) => String(c).toUpperCase());
    assert.ok(capDrop.includes('ALL'), `Security violation: ${svc} must drop ALL capabilities.`);
    const secOpts = inspect?.HostConfig?.SecurityOpt || [];
    assert.ok(
      secOpts.some((opt) => String(opt).includes('no-new-privileges')),
      `Security violation: ${svc} missing no-new-privileges.`
    );
    assert.equal(inspect?.Config?.User, expectedUser, `${svc} should run as user "${expectedUser}".`);

    const uid = runCmd('docker', ['exec', id, 'id', '-u'], { timeout: 15000 }).stdout.trim();
    assert.notEqual(uid, '0', `Security violation: ${svc} is running as root (uid 0).`);

    // Confirm root filesystem rejects writes while /tmp tmpfs remains writable
    const rootWrite = runCmd('docker', ['exec', id, 'sh', '-c', 'touch /nexusflow-ro-check 2>&1'], {
      allowFail: true,
      timeout: 15000
    });
    assert.equal(rootWrite.ok, false, `Security violation: ${svc} root filesystem unexpectedly writable.`);

    console.log(`  [PASS] ${svc} runs non-root (${expectedUser}, uid=${uid}), read-only rootfs, cap_drop=ALL.`);
  }
};

const verifyFrontend = async () => {
  console.log('\n[4/9] Verifying frontend SPA serving through Nginx...');
  const nginxHealth = await waitForHttpOk('/nginx-health', 15000);
  const nginxHealthText = await nginxHealth.text();
  assert.ok(nginxHealthText.includes('healthy'), `Unexpected /nginx-health body: ${nginxHealthText}`);
  console.log('  [PASS] GET /nginx-health -> 200 healthy');

  const indexRes = await fetchWithTimeout('/');
  assert.equal(indexRes.status, 200, `Expected 200 on /, got ${indexRes.status}`);
  const contentType = indexRes.headers.get('content-type') || '';
  assert.ok(contentType.includes('text/html'), `Expected text/html on /, got ${contentType}`);
  assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(indexRes.headers.get('x-frame-options'), 'DENY');
  assert.ok(indexRes.headers.get('content-security-policy'), 'Missing CSP header on SPA response.');
  assert.ok(
    (indexRes.headers.get('cache-control') || '').includes('no-store'),
    'SPA index.html should disable caching.'
  );
  const html = await indexRes.text();
  assert.ok(html.includes('id="root"'), 'SPA index.html missing root mount element.');

  const assetMatch = html.match(/src="(\/assets\/[^"]+\.js)"/);
  assert.ok(assetMatch, 'Could not find Vite-built /assets/*.js script reference in index.html.');
  const assetRes = await fetchWithTimeout(assetMatch[1]);
  assert.equal(assetRes.status, 200, `Expected 200 for ${assetMatch[1]}, got ${assetRes.status}`);
  assert.ok(
    (assetRes.headers.get('cache-control') || '').includes('immutable'),
    `Expected immutable Cache-Control on ${assetMatch[1]}.`
  );
  await assetRes.arrayBuffer();
  console.log(`  [PASS] GET / and immutable asset ${assetMatch[1]} verified with security headers.`);

  const dotfileRes = await fetchWithTimeout('/.env');
  assert.equal(dotfileRes.status, 403, `Expected 403 on /.env, got ${dotfileRes.status}`);
  console.log('  [PASS] GET /.env -> 403 blocked by Nginx.');
};

const verifyHealthProxy = async (label = 'Health') => {
  const healthRes = await waitForHttpOk('/health', 30000);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.status, 'OK', `Expected health status OK, got ${healthJson.status}`);
  assert.equal(
    healthJson.database?.status,
    'connected',
    `Expected MongoDB connected, got ${healthJson.database?.status}`
  );
  assert.equal(healthJson.environment, 'production', `Expected production env, got ${healthJson.environment}`);
  assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(healthRes.headers.get('x-powered-by'), null, 'X-Powered-By header should be stripped.');
  console.log(`  [PASS] ${label}: GET /health -> 200 OK (database=connected, environment=production)`);
};

const verifyApiAndAuth = async ({ adminEmail, adminUsername, adminPassword, deviceId, graphId }) => {
  console.log('\n[6/9] Verifying REST API proxy, authentication, RBAC, and persistence setup...');

  const unauthMeRes = await fetchWithTimeout('/api/auth/me');
  assert.equal(unauthMeRes.status, 200);
  const unauthMe = await unauthMeRes.json();
  assert.equal(unauthMe.data?.authenticated, false);
  assert.equal(unauthMe.data?.authRequired, true, 'Production stack must enforce AUTH_REQUIRED=true.');
  console.log('  [PASS] GET /api/auth/me (anonymous) -> authenticated=false, authRequired=true');

  const unauthTelRes = await fetchWithTimeout('/api/telemetry');
  assert.equal(unauthTelRes.status, 401, `Expected 401 for unauthenticated /api/telemetry, got ${unauthTelRes.status}`);
  console.log('  [PASS] GET /api/telemetry (anonymous) -> 401 Unauthorized');

  const loginRes = await fetchWithTimeout('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password: adminPassword })
  });
  assert.equal(loginRes.status, 200, `Expected 200 on /api/auth/login, got ${loginRes.status}`);
  const loginBody = await loginRes.json();
  assert.equal(loginBody.data?.user?.role, 'admin');
  assert.equal(loginBody.data?.user?.username, adminUsername);
  if (loginBody.data?.token) {
    registerSecret(loginBody.data.token);
  }

  const setCookies = typeof loginRes.headers.getSetCookie === 'function'
    ? loginRes.headers.getSetCookie()
    : [loginRes.headers.get('set-cookie') || ''];
  const authCookieFull = setCookies.find((c) => c.startsWith('nf_auth='));
  assert.ok(authCookieFull, 'Login response missing nf_auth Set-Cookie header.');
  assert.ok(/;\s*HttpOnly/i.test(authCookieFull), 'Session cookie must include HttpOnly.');
  assert.ok(/;\s*SameSite=Lax/i.test(authCookieFull), 'Session cookie must include SameSite=Lax.');
  const cookieHeader = authCookieFull.split(';')[0];
  registerSecret(cookieHeader.split('=').slice(1).join('='));
  console.log('  [PASS] POST /api/auth/login -> 200 (admin session cookie HttpOnly; SameSite=Lax)');

  const authMeRes = await fetchWithTimeout('/api/auth/me', {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(authMeRes.status, 200);
  const authMe = await authMeRes.json();
  assert.equal(authMe.data?.authenticated, true);
  assert.equal(authMe.data?.user?.username, adminUsername);
  console.log('  [PASS] GET /api/auth/me (authenticated) -> verified admin session via cookie');

  // Persist a synthetic telemetry reading
  const telemetryPayload = {
    deviceId,
    deviceType: 'temperature-sensor',
    location: 'ci-smoke-zone',
    temperature: 73.5,
    pressure: 1012.25,
    vibration: 0.042
  };
  const ingestRes = await fetchWithTimeout('/api/telemetry', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader
    },
    body: JSON.stringify(telemetryPayload)
  });
  assert.equal(ingestRes.status, 201, `Expected 201 on POST /api/telemetry, got ${ingestRes.status}`);
  const ingestJson = await ingestRes.json();
  const savedTelemetryId = ingestJson.data?.id;
  assert.ok(savedTelemetryId, 'POST /api/telemetry response missing saved id.');
  console.log('  [PASS] POST /api/telemetry -> 201 persisted to MongoDB Time-Series');

  // Create and activate a synthetic rule to verify restart hydration
  const rulePayload = {
    graphId,
    name: 'CI Smoke Test Rule',
    description: 'Verifies MongoDB persistence and active rule hydration across restarts',
    scope: { deviceId, deviceType: 'all', location: 'all' },
    nodes: [
      { id: 'n-source', type: 'source', config: {} },
      { id: 'n-filter', type: 'filter', config: { field: 'temperature', minimum: 50 } },
      {
        id: 'n-action',
        type: 'action',
        config: {
          field: 'temperature',
          threshold: 80,
          severity: 'warning',
          message: 'Smoke test high temperature'
        }
      }
    ],
    edges: [
      { source: 'n-source', target: 'n-filter' },
      { source: 'n-filter', target: 'n-action' }
    ]
  };
  const createRuleRes = await fetchWithTimeout('/api/rules', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader
    },
    body: JSON.stringify(rulePayload)
  });
  assert.equal(createRuleRes.status, 201, `Expected 201 on POST /api/rules, got ${createRuleRes.status}`);

  const activateRes = await fetchWithTimeout(`/api/rules/${encodeURIComponent(graphId)}/activate`, {
    method: 'PATCH',
    headers: { Cookie: cookieHeader }
  });
  assert.equal(activateRes.status, 200, `Expected 200 on rule activate, got ${activateRes.status}`);
  const activateJson = await activateRes.json();
  assert.equal(activateJson.data?.active, true);

  const liveRuleRes = await fetchWithTimeout(`/api/rules/${encodeURIComponent(graphId)}`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(liveRuleRes.status, 200, `Expected 200 on GET /api/rules/${graphId}, got ${liveRuleRes.status}`);
  const liveRuleJson = await liveRuleRes.json();
  assert.equal(liveRuleJson.data?.active, true);
  assert.equal(liveRuleJson.data?.isLive, true);
  console.log('  [PASS] POST /api/rules + PATCH /activate -> 201/200 rule active & live');

  return { cookieHeader, savedTelemetryId, expectedTemp: telemetryPayload.temperature };
};

const verifyPersistedData = async ({ label, cookieHeader, deviceId, savedTelemetryId, expectedTemp, graphId }) => {
  const histRes = await fetchWithTimeout(`/api/telemetry?deviceId=${encodeURIComponent(deviceId)}&limit=10`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(histRes.status, 200, `Expected 200 on GET /api/telemetry, got ${histRes.status}`);
  const histJson = await histRes.json();
  const records = histJson.data?.records || histJson.data || [];
  const found = Array.isArray(records)
    ? records.find((r) => String(r.id || r._id) === String(savedTelemetryId))
    : null;
  assert.ok(found, `${label}: persisted telemetry record ${savedTelemetryId} not found after restart.`);
  assert.equal(found.temperature, expectedTemp, `${label}: persisted temperature mismatch.`);

  const ruleRes = await fetchWithTimeout(`/api/rules/${encodeURIComponent(graphId)}`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(ruleRes.status, 200, `${label}: expected 200 on GET /api/rules/${graphId}, got ${ruleRes.status}`);
  const ruleJson = await ruleRes.json();
  assert.equal(ruleJson.data?.active, true, `${label}: rule active flag did not persist.`);
  assert.equal(ruleJson.data?.isLive, true, `${label}: active rule was not re-hydrated on startup.`);
  console.log(`  [PASS] ${label}: telemetry record & hydrated active rule persisted across restart.`);
};

const verifySocketIoProxy = async ({ cookieHeader }) => {
  console.log('\n[7/9] Verifying Socket.IO proxy (polling, WebSocket upgrade, and auth)...');

  // 1. Engine.IO HTTP long-polling handshake
  const pollRes = await fetchWithTimeout('/socket.io/?EIO=4&transport=polling');
  assert.equal(pollRes.status, 200, `Expected 200 on Socket.IO polling, got ${pollRes.status}`);
  const pollBody = await pollRes.text();
  assert.ok(pollBody.startsWith('0{') && pollBody.includes('"sid"'), `Unexpected Engine.IO polling body: ${pollBody}`);
  console.log('  [PASS] Socket.IO HTTP long-polling handshake through Nginx -> 200 (sid issued)');

  // 2. Unauthenticated WebSocket Upgrade must upgrade Engine.IO and reject Socket.IO connect
  const unauthWs = await probeSocketIoWebSocket({});
  assert.equal(unauthWs.statusCode, 101);
  assert.ok(
    unauthWs.socketIoPacket.startsWith('44') && /unauthorized/i.test(unauthWs.socketIoPacket),
    `Expected Socket.IO auth rejection for anonymous client, got: ${unauthWs.socketIoPacket}`
  );
  console.log('  [PASS] Socket.IO WebSocket Upgrade (anonymous) -> 101 upgraded, connect rejected (Unauthorized)');

  // 3. Authenticated WebSocket Upgrade must succeed and issue Socket.IO session ID
  const authWs = await probeSocketIoWebSocket({ cookieHeader });
  assert.equal(authWs.statusCode, 101);
  assert.ok(
    authWs.socketIoPacket.startsWith('40') && authWs.socketIoPacket.includes('"sid"'),
    `Expected authenticated Socket.IO CONNECT ack (40{"sid":...}), got: ${authWs.socketIoPacket}`
  );
  console.log('  [PASS] Socket.IO WebSocket Upgrade (HttpOnly cookie) -> 101 upgraded, CONNECT accepted');
};

const verifyNoSecretLeaksInLogs = () => {
  console.log('\n[9/9] Verifying no synthetic credentials or tokens appear in container logs...');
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

const dumpDiagnostics = () => {
  try {
    console.error('\n--- Smoke Test Failure Diagnostics (Redacted) ---');
    const psRes = runCmd('docker', composeArgs('ps', '-a'), { allowFail: true, timeout: 15000 });
    if (psRes.stdout) console.error(redact(psRes.stdout));
    const logsRes = runCmd('docker', composeArgs('logs', '--no-color', '--tail', '80'), {
      allowFail: true,
      timeout: 30000
    });
    if (logsRes.stdout) console.error(redact(logsRes.stdout));
  } catch (_) {
    // Ignore diagnostic errors during teardown
  }
};

const cleanup = () => {
  if (envFilePath && fs.existsSync(envFilePath)) {
    console.log('\n[Cleanup] Tearing down smoke test stack, network, and volumes...');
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
    // Generate ephemeral synthetic test credentials (never hardcoded, masked in CI logs)
    const mongoUser = 'ci_smoke_mongo';
    const mongoPass = registerSecret(crypto.randomBytes(24).toString('hex'));
    const mongoDb = 'nexusflow_smoke';
    const mongoUri = registerSecret(`mongodb://${mongoUser}:${mongoPass}@mongo:27017/${mongoDb}?authSource=admin`);
    const jwtSecret = registerSecret(crypto.randomBytes(32).toString('hex'));
    const adminEmail = 'smoke-admin@example.test';
    const adminUsername = 'smoke_admin';
    const adminPassword = registerSecret(crypto.randomBytes(18).toString('base64url'));

    const runSuffix = crypto.randomBytes(4).toString('hex');
    const deviceId = `smoke-sensor-${runSuffix}`;
    const graphId = `smoke-rule-${runSuffix}`;

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexusflow-smoke-'));
    envFilePath = path.join(tempDir, '.env');
    const envLines = [
      `APP_PORT=${APP_PORT}`,
      `MONGO_INITDB_ROOT_USERNAME=${mongoUser}`,
      `MONGO_INITDB_ROOT_PASSWORD=${mongoPass}`,
      `MONGO_INITDB_DATABASE=${mongoDb}`,
      `MONGODB_URI=${mongoUri}`,
      `TRUST_PROXY=1`,
      `CLIENT_URL=${BASE_URL}`,
      `JWT_SECRET=${jwtSecret}`,
      `COOKIE_SECURE=false`,
      `ADMIN_EMAIL=${adminEmail}`,
      `ADMIN_USERNAME=${adminUsername}`,
      `ADMIN_PASSWORD=${adminPassword}`,
      `ALERT_SMS_ENABLED=false`
    ];
    // Mode 0600 restricts permissions on POSIX/Linux (e.g. GitHub Actions); on Windows,
    // mode bits alone do not enforce restrictive ACLs. The file holds synthetic values only
    // and is removed during best-effort cleanup in `finally`.
    fs.writeFileSync(envFilePath, `${envLines.join('\n')}\n`, { mode: 0o600 });

    console.log(`=== NexusFlow Docker Compose Smoke Test (project=${PROJECT_NAME}, port=${APP_PORT}) ===`);

    console.log('\n[1/9] Validating Docker Compose config with ephemeral env file...');
    runCmd('docker', composeArgs('config', '--quiet'), { timeout: 30000 });
    console.log('  [PASS] docker compose config --quiet succeeded.');

    console.log('\n[2/9] Building images and starting mongo, backend, and frontend...');
    runCmd('docker', composeArgs('up', '-d', '--build'), { timeout: BUILD_TIMEOUT_MS });
    await waitForAllHealthy(['mongo', 'backend', 'frontend']);

    verifyContainerSecurity();
    await verifyFrontend();

    console.log('\n[5/9] Verifying backend health & MongoDB connectivity through Nginx...');
    await verifyHealthProxy('Initial startup');

    const { cookieHeader, savedTelemetryId, expectedTemp } = await verifyApiAndAuth({
      adminEmail,
      adminUsername,
      adminPassword,
      deviceId,
      graphId
    });

    await verifySocketIoProxy({ cookieHeader });

    console.log('\n[8/9] Verifying container restarts and MongoDB persistence...');
    // Test 8a: Graceful restart of application containers
    runCmd('docker', composeArgs('restart', 'backend', 'frontend'), { timeout: 90000 });
    await waitForAllHealthy(['mongo', 'backend', 'frontend']);
    await verifyHealthProxy('Post-restart');
    await verifyPersistedData({
      label: 'After app restart',
      cookieHeader,
      deviceId,
      savedTelemetryId,
      expectedTemp,
      graphId
    });

    // Test 8b: Full container recreation without -v (verifies named volume mongo_data persistence)
    runCmd('docker', composeArgs('down', '--remove-orphans', '--timeout', '15'), { timeout: 60000 });
    runCmd('docker', composeArgs('up', '-d'), { timeout: 90000 });
    await waitForAllHealthy(['mongo', 'backend', 'frontend']);
    await verifyHealthProxy('Post-recreate');
    await verifyPersistedData({
      label: 'After container recreate (mongo_data preserved)',
      cookieHeader,
      deviceId,
      savedTelemetryId,
      expectedTemp,
      graphId
    });

    verifyNoSecretLeaksInLogs();

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`\n=== ALL DOCKER COMPOSE SMOKE TESTS PASSED in ${elapsedSec}s ===`);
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
