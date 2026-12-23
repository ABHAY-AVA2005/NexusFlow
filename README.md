# NexusFlow

**Real-Time IoT Telemetry Ingestion, Visual Rule Engine & Alerting Platform**

NexusFlow is a full-stack IoT telemetry monitoring and stream-processing application built with Node.js, Express 5, MongoDB Time-Series, RxJS, Socket.IO, React 19, and React Flow. It enables high-throughput sensor ingestion over REST and WebSockets, visual drag-and-drop rule graph authoring, live reactive rule evaluation, and real-time alert lifecycle management.

---

## 1. Problem Statement

Industrial and IoT environments generate continuous streams of sensor measurements (temperature, pressure, vibration) across multiple devices and locations. Traditional polling-based CRUD backends struggle to:
- Ingest high-frequency telemetry reliably over both HTTP and persistent WebSocket channels.
- Store time-ordered sensor readings efficiently while supporting historical filtering and pagination.
- Let operators create, modify, and toggle threshold/processing rules dynamically without writing or redeploying backend code.
- Surface rule evaluations, alerts, and delivery status updates to dashboards in real time.

## 2. Project Objectives

1. **Dual-Transport Ingestion**: Accept and validate sensor payloads identically across REST (`POST /api/telemetry`, `POST /api/telemetry/bulk`) and Socket.IO (`telemetry:send`).
2. **Time-Series Persistence & Batching**: Store telemetry in a MongoDB native Time-Series collection with optional RxJS buffered batch writes (`Telemetry.insertMany`).
3. **Visual Rule Authoring & Compilation**: Provide a React Flow drag-and-drop rule editor (`Source`, `Math`, `Filter`, `Action`) backed by DAG validation, Kahn's algorithm topological sorting, and cycle detection.
4. **Live Stream Evaluation**: Compile active rule graphs into isolated RxJS pipelines subscribed to a read-only central telemetry stream, with automatic startup hydration on server restart.
5. **Alerting & Real-Time Dashboard**: Deduplicate and persist alerts, dispatch trusted Webhook and Mock SMS notifications with delivery logging, and stream live telemetry, rule execution counts, rule statuses, and alerts to the React UI via Socket.IO.

---

## 3. Technology Stack

### Backend (`server/`)
- **Runtime & Framework**: Node.js, Express `^5.3.0`
- **Database**: MongoDB (native Time-Series collection), Mongoose `^9.12.1`
- **Reactive Stream Processing**: RxJS `^7.8.2`
- **Real-Time Messaging**: Socket.IO `^4.8.4`
- **Configuration & CORS**: `dotenv ^18.0.10`, `cors ^2.8.6`

### Frontend (`client/`)
- **UI Library & Bundler**: React `^19.1.0`, React DOM `^19.1.0`, Vite `^6.3.5`
- **Visual Graph Editor**: `@xyflow/react ^13.1.0` (lazy-loaded via `React.lazy` & `Suspense`)
- **Real-Time Client**: `socket.io-client ^4.8.4`
- **Icons & Testing**: `lucide-react ^0.511.0`, Vitest, React Testing Library (`@testing-library/react`), `jsdom`, `@testing-library/user-event`

---

## 4. System Architecture

```text
IoT Sensors / Edge Gateways
  ├── REST: POST /api/telemetry
  ├── REST: POST /api/telemetry/bulk (?buffered=true | direct chunked insertMany)
  └── WS:   telemetry:send
          │
          ▼
  Shared Validator (server/src/validators/telemetryValidator.js)
          │
          ▼
  MongoDB "telemetry" Time-Series Collection (+ RxJS telemetryBatcher)
          │
          ├──► Socket.IO: telemetry:received
          └──► Central RxJS Subject (telemetryStream.service.js)
                     │
                     ▼
               LiveRuleRegistry (scope filter + compiled RxJS DAG per active rule)
                     │
                     ├──► Socket.IO: rule:executed (executionCount, alertCount)
                     └──► AlertService (deduped Alert persistence + Webhook / Mock SMS)
                                │
                                └──► Socket.IO: alert:new
                                           │
                                           ▼
  React 19 Dashboard (Overview | Telemetry | Lazy-Loaded Rules Builder | Alerts)
```

---

## 5. Folder Structure

```text
NexusFlow/
├── README.md                              # Project documentation
├── LICENSE                                # ISC License
├── .github/
│   └── workflows/
│       └── ci.yml                         # GitHub Actions CI (tests, build, Compose/Nginx, Docker builds & smoke test)
├── scripts/
│   └── smoke-test-docker.mjs              # End-to-end Docker Compose runtime smoke test (zero external deps)
├── docker-compose.yml                     # Production stack (MongoDB, backend, frontend/Nginx)
├── docker-compose.redis.yml               # Opt-in internal Redis overlay (distributed scaling)
├── .env.docker.example                    # Docker Compose production environment template
├── shared/
│   └── graph-schema.json                  # Shared JSON schema for visual rule graphs
├── docs/
│   └── context/
│       └── 06_PROGRESS_LOG.md             # Chronological engineering progress log
├── server/
│   ├── Dockerfile                         # Multi-stage non-root Node.js 22 LTS backend image
│   ├── .dockerignore                      # Excludes .env, node_modules, tests from image context
│   ├── server.js                          # Express + Socket.IO entry point & graceful shutdown
│   ├── package.json
│   ├── .env.example
│   ├── README.md                          # Backend-specific setup & API reference
│   ├── scripts/
│   │   └── loadTest.js                    # Bulk telemetry throughput benchmark
│   ├── src/
│   │   ├── compiler/
│   │   │   ├── graphCompiler.js           # Graph validation, topological sort, RxJS stream compiler
│   │   │   └── nodeOperators.js           # source, math, filter, action RxJS operators
│   │   ├── config/
│   │   │   ├── db.js                      # Mongoose connection manager
│   │   │   ├── env.js                     # Environment variable loader
│   │   │   └── initDb.js                  # Time-Series collection & index initialization
│   │   ├── controllers/                   # health, auth, user, deviceKey, telemetry, rule, alert controllers
│   │   ├── middleware/                    # errorHandler, security (JWT/RBAC/deviceKey), validateTelemetry
│   │   ├── models/                        # Telemetry, Rule, Alert, NotificationLog, User, DeviceKey schemas
│   │   ├── routes/                        # /health, /api/auth, /api/users, /api/device-keys, /api/telemetry, /api/rules, /api/alerts
│   │   ├── services/                      # auth, telemetryStream, telemetryBatcher, liveRuleRegistry,
│   │   │                                  # ruleHydration, alert, webhookNotifier, smsNotifier,
│   │   │                                  # notificationLog, socketManager
│   │   └── validators/
│   │       └── telemetryValidator.js      # Pure telemetry & batch payload validators
│   └── tests/                             # 19 automated backend test suites
└── client/
    ├── Dockerfile                         # Multi-stage Vite build + unprivileged Nginx image
    ├── .dockerignore                      # Excludes .env, node_modules, dist, tests from image context
    ├── nginx.conf                         # Reverse proxy (/api/, /health, /socket.io/) & SPA config
    ├── index.html
    ├── package.json
    ├── vite.config.js
    ├── .env.example
    └── src/
        ├── App.jsx                        # AuthProvider shell, protected views, Socket.IO integration, ErrorBoundary
        ├── App.dom.test.jsx               # Interactive RTL DOM tests (auth, RBAC, 401/logout cleanup, Socket.IO)
        ├── main.jsx
        ├── index.css
        ├── config/
        │   ├── env.js                     # VITE_API_BASE_URL & VITE_SOCKET_URL (supports `/` proxy paths)
        │   └── env.test.js                # Vitest unit tests for local & reverse-proxy URL resolution
        ├── context/
        │   ├── AuthContext.jsx            # Centralized session restoration, login/logout & RBAC context
        │   └── AuthContext.test.jsx       # Vitest tests for AuthContext race conditions & defaults
        ├── hooks/
        │   ├── useSocket.js               # Cookie-authenticated Socket.IO hook (telemetry, alerts, rules)
        │   └── useSocket.test.js          # Vitest tests for Socket.IO Unauthorized & reconnect bounds
        ├── services/
        │   ├── api.js                     # Fetch API wrapper (credentials: 'include', 401/403 handling)
        │   └── api.test.js                # Vitest unit tests for API client
        ├── utils/
        │   ├── dashboardSession.js        # Session-scoped dashboard cleanup & auth transition helpers
        │   ├── dashboardSession.test.js   # Vitest unit tests for dashboard session cleanup
        │   ├── formatters.js              # Date and numeric formatting helpers
        │   ├── formatters.test.js         # Vitest unit tests for formatters
        │   ├── permissions.js             # Role-based UI permission & route access helpers
        │   ├── permissions.test.js        # Vitest unit tests for RBAC permissions
        │   ├── ruleGraph.js               # Visual graph validator & React Flow <-> backend mapper
        │   └── ruleGraph.test.js          # Vitest unit tests for ruleGraph utilities
        ├── components/
        │   ├── components.test.jsx        # Vitest component & RBAC rendering tests
        │   ├── ErrorBoundary.jsx          # React error & lazy-chunk fallback boundary
        │   ├── Layout.jsx                 # Role-aware navigation, topbar user controls & live status indicators
        │   ├── Pagination.jsx
        │   ├── StatCard.jsx
        │   ├── StateNotice.jsx            # LoadingState, EmptyState, ErrorBanner
        │   ├── StatusBadge.jsx
        │   └── rules/                     # RuleFlowCanvas, RuleFlowNode, NodePalette, NodeConfigPanel
        └── pages/
            ├── LoginPage.jsx              # Email/username + password sign-in form
            ├── DashboardPage.jsx          # Overview KPIs, recent telemetry, recent alerts, rules table
            ├── TelemetryPage.jsx          # Filterable historical & live telemetry explorer
            ├── RulesPage.jsx              # Lazy-loaded React Flow Visual Rule Builder (RBAC-aware)
            ├── AlertsPage.jsx             # Alert history, details modal, delivery logs, ack/resolve (RBAC-aware)
            ├── UsersPage.jsx              # Admin-only user creation, role/status controls & password reset modal
            ├── DeviceKeysPage.jsx         # Admin-only device-scoped keys with one-time reveal & clipboard fallback
            └── adminPages.dom.test.jsx    # Interactive RTL DOM tests for UsersPage password reset & DeviceKeysPage
```

---

## 6. Installation & Setup

### Prerequisites
- **Node.js** (v18+ recommended; uses native `fetch`)
- **MongoDB** (v7+ recommended for native Time-Series support, running on `localhost:27017` or configured via `MONGODB_URI`)

### Backend Setup
```powershell
cd d:\NexusFlow\server
npm.cmd install
Copy-Item .env.example .env
npm.cmd start
```
For development with auto-reload (`nodemon`):
```powershell
cd d:\NexusFlow\server
npm.cmd run dev
```

### Frontend Setup
```powershell
cd d:\NexusFlow\client
npm.cmd install
Copy-Item .env.example .env
npm.cmd run dev
```
By default:
- Backend API & Socket.IO run on `http://localhost:5000`
- Frontend Vite dev server runs on `http://localhost:3000`

### MongoDB Configuration
On startup, `server/src/config/initDb.js` automatically:
1. Creates the `telemetry` native Time-Series collection (`timeField: 'timestamp'`, `metaField: 'metadata'`, `granularity: 'seconds'`) if absent.
2. Ensures secondary indexes on `telemetry` (`{ 'metadata.deviceId': 1, timestamp: -1 }`, `{ 'metadata.location': 1, timestamp: -1 }`).
3. Initializes indexes for `rules` (`graphId` unique, `active`), `alerts` (`dedupeKey` unique, `createdAt`, `graphId+createdAt`, `deviceId+createdAt`, `status+severity+createdAt`, `telemetryId`), and `notification_logs`.

---

## 7. Environment Variables

### Backend (`server/.env`)
| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `5000` | HTTP and Socket.IO port |
| `NODE_ENV` | `development` | `development`, `production`, or `test` |
| `TRUST_PROXY` | `false` | Reverse proxy trust (`false`, hop count e.g. `1`, preset `loopback`/`linklocal`/`uniquelocal`, or proxy IP/CIDR list; `true`/`*` rejected) |
| `CLIENT_URL` | `http://localhost:3000` | Allowed CORS origin(s) for Express & Socket.IO (comma-separated; required without `*` in `production`) |
| `API_KEY` | *(empty)* | Optional legacy shared API key (`X-API-Key` / `Bearer` + Socket.IO auth) |
| `JWT_SECRET` | *(empty in dev; required >=32 chars in prod)* | HS256 JWT signing secret for user cookie/Bearer sessions |
| `JWT_EXPIRES_IN_SECONDS` | `28800` | Session JWT lifetime in seconds (8 hours) |
| `AUTH_COOKIE_NAME` | `nf_auth` | Name of the `HttpOnly` session cookie |
| `COOKIE_SECURE` | `false` (`true` in `production`) | Sets `Secure` attribute on auth cookie |
| `AUTH_REQUIRED` | `false` in dev unless `JWT_SECRET`/`API_KEY` set; forced `true` in `production` | Enforces user/device authentication on REST & Socket.IO |
| `ADMIN_EMAIL` | *(empty)* | Optional initial admin email bootstrapped on startup if no active admin exists |
| `ADMIN_USERNAME` | `admin` | Optional initial admin username for startup bootstrap |
| `ADMIN_PASSWORD` | *(empty)* | Optional initial admin password (min 8 chars) for startup bootstrap |
| `RATE_LIMIT_ENABLED` | `true` (`false` in `test`) | Enables bounded in-memory API rate limiting |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limiter window duration in ms |
| `RATE_LIMIT_MAX_REQUESTS` | `300` | Max requests per IP per window for `/api/rules` & `/api/alerts` |
| `RATE_LIMIT_TELEMETRY_MAX` | `1000` | Max requests per IP per window for `/api/telemetry` |
| `RATE_LIMIT_AUTH_MAX` | `20` | Max login attempts per IP per window for `POST /api/auth/login` |
| `SOCKET_RATE_LIMIT_ENABLED` | `true` (`false` in `test`) | Enables bounded per-socket and per-client Socket.IO event rate limiting |
| `SOCKET_RATE_LIMIT_WINDOW_MS` | `60000` | Socket.IO event rate limiter window duration in ms |
| `SOCKET_RATE_LIMIT_MAX_EVENTS` | `600` | Max inbound events per Socket.IO connection per window |
| `SOCKET_RATE_LIMIT_CLIENT_MAX_EVENTS` | `1200` | Max inbound events per client user/deviceKey/IP across reconnects per window |
| `MONGODB_URI` | `mongodb://localhost:27017/nexusflow` | MongoDB connection URI (required in `production`) |
| `JSON_BODY_LIMIT` | `10mb` | Express JSON payload size limit |
| `TELEMETRY_BULK_MAX_ITEMS` | `5000` | Max records accepted per `/api/telemetry/bulk` call |
| `TELEMETRY_BATCH_SIZE` | `500` | Batch size for RxJS `telemetryBatcher` and chunked inserts |
| `TELEMETRY_BATCH_INTERVAL_MS` | `100` | Flush interval (ms) for buffered telemetry mode |
| `TELEMETRY_BATCH_MAX_PENDING` | `25000` | Max combined pending + queued + in-flight records before atomic `503` overload rejection |
| `TELEMETRY_BATCH_MAX_RETRIES` | `2` | Max retry attempts for transient/reconciled batch write failures |
| `TELEMETRY_BATCH_RETRY_BACKOFF_MS` | `100` | Base exponential backoff delay (ms) between batch retries |
| `ALERT_COOLDOWN_MS` | `0` (`60000` in `production`) | Default duplicate-alert cooldown per `(graphId, deviceId, field)` in ms (`0` disables; escalations bypass cooldown) |
| `ALERT_WEBHOOK_URLS` | *(empty)* | Comma-separated trusted `http(s)` webhook URLs (private/metadata IPs blocked by default) |
| `ALERT_WEBHOOK_ALLOW_PRIVATE` | `false` | Set `true` only to permit localhost/private-network webhooks in controlled environments |
| `ALERT_WEBHOOK_TIMEOUT_MS` | `3000` | HTTP request timeout per webhook attempt |
| `ALERT_NOTIFICATION_MAX_RETRIES` | `3` | Retry count with exponential backoff |
| `ALERT_NOTIFICATION_BACKOFF_MS` | `250` | Base retry backoff delay (ms) |
| `ALERT_SMS_ENABLED` | `false` | Enables `MockSmsProvider` dispatch when `true` |
| `ALERT_SMS_RECIPIENTS` | *(empty)* | Comma-separated recipient phone numbers for mock SMS |

### Frontend (`client/.env`)
| Variable | Default | Description |
| :--- | :--- | :--- |
| `VITE_API_BASE_URL` | `http://localhost:5000` | Backend REST base URL (set to `/` for same-origin Nginx reverse-proxy builds) |
| `VITE_SOCKET_URL` | `http://localhost:5000` | Backend Socket.IO server URL (set to `/` for same-origin Nginx reverse-proxy builds) |

---

## 7b. Docker & Production Deployment

NexusFlow includes multi-stage Dockerfiles, an unprivileged Nginx reverse proxy, and a production-hardened Docker Compose stack (`docker-compose.yml`).

### Topology
```text
Client (HTTPS/HTTP)
  └──► frontend (nginxinc/nginx-unprivileged:1.27-alpine, :8080)
         ├── /           → static React/Vite SPA build (gzip, immutable /assets/)
         ├── /api/       → http://backend:5000/api/   (REST + forwarded headers)
         ├── /health     → http://backend:5000/health (200 OK / 503 degraded)
         └── /socket.io/ → http://backend:5000/socket.io/ (WebSocket Upgrade + polling)
                             └──► mongo (mongo:7, :27017, persistent volume mongo_data)
```
Only the Nginx frontend port (`${APP_PORT:-8080}`) is published to the host. `mongo` and `backend` communicate exclusively over the internal `nexusflow-internal` Docker bridge network and are **not exposed publicly**.

### Prerequisites
- **Docker Engine** 24+ (or Docker Desktop) with **Docker Compose** v2 (`docker compose`)
- At least 2 GB RAM available for MongoDB + build stages

### Environment Configuration
1. Copy the Docker environment template to an untracked `.env` file:
   ```powershell
   Copy-Item .env.docker.example .env
   ```
2. Fill in **all required secrets** (Compose fails fast if any required variable is blank; no credentials are hardcoded):
   - `MONGO_INITDB_ROOT_USERNAME` & `MONGO_INITDB_ROOT_PASSWORD`
   - `MONGODB_URI` (e.g., `mongodb://nexusflow_admin:<URL_ENCODED_PASSWORD>@mongo:27017/nexusflow?authSource=admin`)
   - `JWT_SECRET` (minimum 32 random chars; generate with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`)
   - `CLIENT_URL` (exact origin without wildcard, e.g., `https://nexusflow.example.com`)
   - `TRUST_PROXY=1` (matches the single Nginx hop in front of Express; set to `2` **only** if an external TLS terminator/load balancer sits in front of Nginx)
   - `COOKIE_SECURE=true` (mandatory when `CLIENT_URL` uses HTTPS; override to `false` **only** for isolated local plain-HTTP testing at `http://localhost:8080`)
   - Optional initial admin bootstrap: `ADMIN_EMAIL`, `ADMIN_USERNAME`, `ADMIN_PASSWORD` (min 8 chars, non-default)

### Build & Startup Commands
```powershell
# Validate interpolated Compose configuration
docker compose config --quiet

# Build images and start all services in the background
docker compose up -d --build

# Check container status and health checks
docker compose ps

# Follow service logs
docker compose logs -f
```

### Health-Check Verification
- **Nginx liveness** (used by `frontend` container health check): `GET http://localhost:8080/nginx-health` → `200 healthy`
- **Backend + MongoDB readiness** (proxied through Nginx):
  ```powershell
  curl http://localhost:8080/health
  ```
  Returns HTTP `200` (`status: "OK"`, `database.status: "connected"`) when ready, or HTTP `503` when MongoDB is unavailable.
- Internal container health checks also verify MongoDB (`mongosh` `adminCommand('ping')`) and backend (`node` HTTP GET `127.0.0.1:5000/health`).

### Shutdown & Persistent Database Behavior
```powershell
# Stop and remove containers & network — MongoDB data volume (mongo_data) is PRESERVED
docker compose down

# Stop and DELETE all persisted MongoDB data (destructive!)
docker compose down -v
```
When restarting with `docker compose up -d`, `mongo_data` retains the `telemetry` Time-Series collection, users, device keys, rules, and alerts, and the backend automatically re-hydrates all persisted active rules on boot.

### Security Measures & Production Deployment Limitations
- **Container Hardening**: Both `backend` (`node:22-alpine`, `USER node`) and `frontend` (`nginxinc/nginx-unprivileged:1.27-alpine`, `USER nginx`) run as non-root users with `read_only: true`, `/tmp` `tmpfs`, `cap_drop: [ALL]`, `no-new-privileges:true`, and JSON log rotation.
- **No Baked Secrets**: `.dockerignore` excludes `.env*`, `node_modules`, and test files from image build contexts; `backend` only installs production dependencies (`npm ci --omit=dev`).
- **TLS Termination Required**: The provided `client/nginx.conf` listens on plain HTTP `:8080`. For internet-facing production deployments, terminate TLS in front of NexusFlow (e.g., load balancer, Cloudflare, Traefik, or host Nginx with Let's Encrypt), set `CLIENT_URL=https://...`, `COOKIE_SECURE=true`, and set `TRUST_PROXY=2` (and configure the outer proxy to overwrite `X-Forwarded-Proto`).
- **Outbound Network Access**: `nexusflow-internal` uses `driver: bridge` (not `internal: true`) so the backend can dispatch configured public `ALERT_WEBHOOK_URLS`. Private/metadata webhook targets remain blocked by `ALERT_WEBHOOK_ALLOW_PRIVATE=false`.
- **Single-Instance State**: Rate limiting (`server/src/middleware/security.js`), Socket.IO rate limiting, and Socket.IO broadcasts remain in-memory per process. Horizontal multi-replica scaling requires a shared Redis store and Socket.IO Redis adapter.
- **Socket.IO Client IP Fallback**: Behind Nginx, authenticated Socket.IO rate limiting keys per `user:<id>` or `deviceKey:<id>`; the IP fallback (`socket.handshake.address`) sees the Nginx container IP, though anonymous sockets are blocked in production (`AUTH_REQUIRED=true`).

---

## 8. REST API Documentation

### Health
- `GET /` — Service metadata JSON.
- `GET /health` — Returns HTTP `200` (`status: "OK"`) when MongoDB is connected, or HTTP `503` (`status: "ERROR"`) when disconnected.

### Authentication, Users & Device-Scoped API Keys
- `POST /api/auth/login` — Authenticates email/username + password, sets `HttpOnly` JWT cookie (`nf_auth`), and returns `{ user, token }` (rate-limited).
- `POST /api/auth/logout` — Clears the `HttpOnly` auth cookie.
- `GET /api/auth/me` — Restores current authentication status (`authenticated`, `authRequired`, `user`).
- `GET /api/users` / `POST /api/users` / `PATCH /api/users/:id` — Admin-only user account and RBAC role (`admin`, `operator`, `viewer`) management.
- `GET /api/device-keys` / `POST /api/device-keys` / `PATCH /api/device-keys/:keyId/revoke` / `DELETE /api/device-keys/:keyId` — Admin-only device-scoped ingestion API key management (`nf_dev_...` secret returned once at creation, SHA-256 hash stored).

### Telemetry
- `POST /api/telemetry` — Validates (`deviceId`, `deviceType`, `location`, numeric `temperature`, `pressure`, `vibration`, optional `timestamp`), persists to MongoDB, and publishes to the central RxJS stream. Returns `201`.
- `POST /api/telemetry/bulk` — Accepts an array or `{ records: [...] }` (up to `TELEMETRY_BULK_MAX_ITEMS`). Supports `?partial=true` (or `{ allowPartial: true }`), `?skipStream=true`, and `?buffered=true` (`202 Accepted` queued via `telemetryBatcher`, or `503 Service Unavailable` with `Retry-After: 1` and `code: "BATCHER_OVERLOADED"` when `TELEMETRY_BATCH_MAX_PENDING` capacity is exceeded).
- `GET /api/telemetry` — Historical query with `deviceId`, `deviceType`, `location`, `from`/`startTime`, `to`/`endTime`, `minTemperature`, `maxTemperature`, `minPressure`, `maxPressure`, `minVibration`, `maxVibration`, `page`, `limit` (1–1000), `sort` (`asc` | `desc`).

### Visual Rules
- `POST /api/rules` — Creates a rule (`graphId`, `name`, optional `description`, `scope`, `nodes`, `edges`), validated for graph integrity & cycles, defaulting to `active: false`. Returns `201` (`409` on duplicate `graphId`).
- `GET /api/rules` — Lists rules (supports `?active=`, `?deviceId=`, `?location=`), enriched with `isLive` and `runtime` stats.
- `GET /api/rules/:graphId` — Retrieves one rule with `isLive` and `runtime`.
- `PUT /api/rules/:graphId` — Updates an inactive rule (`409` if active; `graphId` is immutable).
- `PATCH /api/rules/:graphId/activate` — Compiles the DAG, subscribes to the scoped telemetry stream, and sets `active: true`.
- `PATCH /api/rules/:graphId/deactivate` — Unsubscribes from the live stream and sets `active: false`.
- `DELETE /api/rules/:graphId` — Cleans up any live subscription and deletes the rule document.

### Alerts
- `GET /api/alerts` — Lists alerts with filters `graphId`, `deviceId`, `severity` (`info` | `warning` | `critical`), `status` (`open` | `acknowledged` | `resolved`), `from`/`startTime`, `to`/`endTime`, `page`, `limit` (1–200), `sort` (`newest` | `oldest` | `desc` | `asc`).
- `GET /api/alerts/:id` — Returns alert details along with sanitized `deliveryLogs`.
- `PATCH /api/alerts/:id/acknowledge` — Transitions `open` → `acknowledged` (`409` if already acknowledged/resolved).
- `PATCH /api/alerts/:id/resolve` — Transitions `open`/`acknowledged` → `resolved` while preserving `acknowledgedAt`.

---

## 9. Socket.IO Event Documentation

| Event | Direction | Payload Summary |
| :--- | :--- | :--- |
| `telemetry:send` | Client → Server | Telemetry payload (with optional ack callback) validated, persisted, and published to RxJS stream |
| `telemetry:received` | Server → All Clients | `{ status, message, data: { id, timestamp, metadata, temperature, pressure, vibration } }` |
| `telemetry:error` | Server → Sender | `{ status: "error", message, errors / detail }` when validation or DB persistence fails |
| `alert:new` | Server → All Clients | `{ status: "success", data: { id, graphId, ruleName, deviceId, severity, message, status, triggeredValue, threshold, timestamp } }` |
| `rule:executed` | Server → All Clients | `{ status: "success", data: { graphId, name, active, isLive, executionCount, alertCount, lastAlertAt, activatedAt, alertTriggered, timestamp } }` |
| `rule:status` | Server → All Clients | `{ status: "success", data: { graphId, name, event, active, isLive, runtime, timestamp } }` (`created`, `updated`, `activated`, `deactivated`, `deleted`) |

---

## 10. Visual Rule Builder

The **Rules** page (`client/src/pages/RulesPage.jsx`) is lazy-loaded on demand via `React.lazy()` and uses `@xyflow/react` to author reactive rule DAGs:
- **Supported Node Types** (matching `server/src/compiler/nodeOperators.js` and `shared/graph-schema.json`):
  - **Source (`source`)**: Stream entry point (optional telemetry field focus; cannot accept incoming connections).
  - **Math (`math`)**: Multiplies a required `field` by a finite `factor` (rounded to 2 decimals).
  - **Filter (`filter`)**: Passes records where `minimum <= field <= maximum` (either bound optional).
  - **Action (`action`)**: Evaluates `field >= threshold` (or always triggers if `threshold` is omitted) and emits an alert with `severity` (`info`, `warning`, `critical`) and `message`.
- **Graph Validation & Lifecycle**: Client-side `validateRuleGraph()` checks required metadata, node configurations, missing connections, incoming edges on `source`, and cycles (Kahn's algorithm) before submitting to `/api/rules`, where backend validation remains authoritative. Active rules lock canvas editing until deactivated.

---

## 11. Testing Instructions

### Backend Tests (19 suites, requires MongoDB running)
```powershell
cd d:\NexusFlow\server
npm.cmd test
```
Additional targeted backend scripts:
- `npm.cmd run test:p0` — Phase 1 P0 hardening regression suite (prod env validation, `trust proxy`, Socket.IO rate limiting, alert cooldowns, fan-out dedup, rule parity, runtime error DB sync).
- `npm.cmd run test:auth` — Authentication, RBAC (`admin`, `operator`, `viewer`, `device`), device-scoped API keys, and production JWT enforcement tests.
- `npm.cmd run test:rules` — Rule CRUD, startup hydration, and Socket.IO rule event tests.
- `npm.cmd run test:redis` — Redis distributed scaling, fail-closed/OOM handling, dashboard quarantine, MongoDB reconciliation, and (when `REDIS_TEST_URL` is set) live multi-instance tests.
- `npm.cmd run test:security` — Security headers, rate limiting, API key auth, SSRF blocking, and input validation tests.
- `npm.cmd run test:e2e` — Real `server.js` child-process E2E lifecycle and restart hydration test.
- `npm.cmd run test:phase1` / `test:phase2` / `test:phase3` / `test:rest` / `test:hydration`
- `npm.cmd run benchmark` — Runs `scripts/loadTest.js` bulk telemetry throughput benchmark (direct and `--mode=buffered`).

### Frontend Tests & Production Build (11 test files, 70 tests)
```powershell
cd d:\NexusFlow\client
npm.cmd test
npm.cmd run build
```

### GitHub Actions CI/CD (`.github/workflows/ci.yml`)
Automated CI runs on every push to `kajal-backend` and every pull request targeting `main` (with `concurrency` cancellation, minimal read-only `permissions: contents: read`, and no automatic production deployment):

| Job | Timeout | Automated Checks |
| :--- | :---: | :--- |
| **Backend Tests (Node 22 + MongoDB 7)** | 15 min | `mongo:7` and `redis:7-alpine` service containers with health checks, `npm ci` (lockfile-enforced with npm cache), and full `server` test suite (20 suites incl. live Redis Tests 6 & 8) |
| **Frontend Tests & Production Build** | 10 min | `npm ci` (lockfile-enforced with npm cache), Vitest + RTL suite (`npm test`), and Vite production build using reverse-proxy paths (`VITE_API_BASE_URL=/`, `VITE_SOCKET_URL=/`) |
| **Docker Compose & Nginx Validation** | 5 min | Verifies `docker-compose.yml` fails fast when required secrets are missing, passes `config --quiet` for base + `docker-compose.redis.yml` overlay using ephemeral `openssl rand` values (masked, never hardcoded), and checks `client/nginx.conf` syntax via `nginx -t` inside `nginxinc/nginx-unprivileged:1.27-alpine` |
| **Docker Image Build (`backend`, `frontend`)** | 15 min | Matrix Buildx build (`push: false`, `fail-fast: false`, BuildKit GHA caching) for `server/Dockerfile` and `client/Dockerfile` |
| **Docker Compose Runtime Smoke Test** | 15 min | Runs `node scripts/smoke-test-docker.mjs` (`needs: docker-compose`) with ephemeral synthetic credentials (temp env file using mode `0600` on POSIX/Linux — Windows mode bits alone do not guarantee restrictive ACLs — masked in logs): builds & starts the full stack, waits for all 3 health checks, verifies non-root/`read_only`/`cap_drop: [ALL]`/`no-new-privileges`/unexposed internal ports, tests Nginx SPA + headers + dotfile blocking, `/health` + MongoDB connectivity, REST API auth/`HttpOnly` cookie/telemetry/rule activation, Socket.IO HTTP polling + WebSocket `Upgrade` (anonymous rejection & authenticated `CONNECT`), container restarts & full container recreation (`mongo_data` persistence + active rule hydration), scans logs for leaked secrets, and performs best-effort cleanup (`finally` block + `if: always()` label-based fallback) |
| **Docker Compose Redis Overlay Runtime Smoke Test** | 15 min | Runs `node scripts/smoke-test-docker-redis.mjs` (`needs: docker-compose`) against `docker-compose.yml` + `docker-compose.redis.yml`: verifies all 4 health checks, internal-only isolation, Redis non-root/`read_only`/mode-`0600` `/tmp/redis.conf`/no-password-in-argv/AUTH enforcement, `REDIS_ENABLED=true` & `RULE_SYNC_RECONCILE_INTERVAL_MS` forwarding, `GET /health` Redis readiness + both control-channel subscriptions, live REST rule lifecycle publish over Redis, clean `SIGTERM` shutdown, secret-free logs, and `if: always()` cleanup |

- **Required GitHub Actions Configuration**: No repository secrets are required to run CI. All validation and smoke-test credentials are generated ephemerally per run and masked in logs. Optionally configure branch protection rules on `main` to require all six CI jobs to pass before merging.
- **Run Smoke Tests Locally (requires running Docker Engine + Node 22)**:
  ```powershell
  node scripts/smoke-test-docker.mjs
  node scripts/smoke-test-docker-redis.mjs
  ```
- **Verification Status (Local vs. GitHub Actions)**:
  - **Locally verified**: Backend suite (20 suites, 1,160 assertions; live Redis tests skipped locally without `REDIS_TEST_URL`), frontend suite (11 files, 70 tests), Vite reverse-proxy production build (1,706 modules transformed), `scripts/smoke-test-docker.test.mjs`, and `docker compose config --quiet` (base + opt-in Redis overlay, valid + missing-secret fail-fast, plus `RULE_SYNC_RECONCILE_INTERVAL_MS` default/custom forwarding).
  - **Verified in GitHub Actions (run `51397962087` on `9e46792` and run `51400808587` on `4783960` — all 7/7 jobs passed)**: Backend suite (20 suites, **1,174 assertions**, including live `redis:7-alpine` tests — `redisScaling.test.js` Test 6: `64/64` and `ruleSync.test.js` Test 8: `125/125`), frontend suite (11 files, 70 tests), Vite reverse-proxy production build (`1,706` modules transformed), `nginx -t` inside `nginxinc/nginx-unprivileged:1.27-alpine`, Buildx image builds (`backend` and `frontend`), Docker Compose config validation (base + Redis overlay), base `docker-smoke-test` (**9/9 stages passed**), and `docker-redis-smoke-test` (**passed** in run `51400808587`).
- **Additional Repository Resources (merged from `main`)**: Standalone `simulator/` benchmarks and audit scripts (`loadTest.js`, `ruleStressTest.js`, `simulator.js`, `webhookDispatcher.js`, `runAllAudits.js`), `docs/` (`architecture.md`, `FINAL_PRESENTATION_GUIDE.md`, `final-audit-report.md`, `test-report.md`, `daily-log/`, `reference/`), `CONTRIBUTING.md`, `.github/pull_request_template.md`, and `run-nexusflow.bat`.

---

## 12. Rule Execution & Alert Workflows

1. **Rule Execution Workflow**:
   - Rules are authored in `RulesPage` (`Source`, `Math`, `Filter`, `Action`), validated client-side (`validateRuleGraph`) and server-side (`rule.model.js` `pre('validate')` + `graphCompiler.js` Kahn's algorithm), and stored in MongoDB with `active: false`.
   - `PATCH /api/rules/:graphId/activate` (or startup `hydrateRules()`) compiles the DAG via `compileGraphToStream`, applies pre-graph `scope` filtering (`deviceId`, `deviceType`, `location`), and subscribes the pipeline to the read-only central RxJS stream (`telemetryStream.service.js`).
   - Incoming REST (`POST /api/telemetry`, `POST /api/telemetry/bulk`) and Socket.IO (`telemetry:send`) readings are validated, persisted to MongoDB Time-Series, and published to the stream. Each evaluation emits `rule:executed` with updated `executionCount` and `alertCount`.
2. **Alert Workflow**:
   - When an `action` node triggers `alert: true`, `alert.service.js` computes a deterministic `dedupeKey` (`${graphId}:${telemetryId}`), persists the `Alert` (`status: 'open'`), broadcasts `alert:new` (deduplicated per alert ID), and dispatches trusted Webhook and `MockSmsProvider` notifications with exponential backoff retries and sanitized `NotificationLog` entries.
   - Operators inspect, acknowledge (`PATCH /api/alerts/:id/acknowledge`), and resolve (`PATCH /api/alerts/:id/resolve`, preserving `acknowledgedAt`) alerts in `AlertsPage`.

---

## 13. Known Limitations & Future Enhancements

- **Known Limitations**:
  - When `REDIS_ENABLED=false` (default single-instance mode), rate limiting (`server/src/middleware/security.js`), Socket.IO broadcasts, and live rule subscriptions operate per-process. Enabling the opt-in Redis overlay (`REDIS_ENABLED=true`, `docker-compose.redis.yml`) enables distributed rate limiting, Socket.IO Redis adapter broadcasting, cross-instance revocation signaling, and multi-instance rule lifecycle synchronization.
  - Alert cooldown tracking (`_alertCooldowns` in `server/src/services/alert.service.js`) remains per-process (MongoDB's unique `Alert.dedupeKey` still prevents duplicate alert documents for the same `(graphId, telemetryId)`).
  - `MockSmsProvider` records formatted/masked SMS entries in memory and `NotificationLog` rather than connecting to an external carrier gateway.
  - `nodemon` (backend dev-only dependency) carries two moderate transitive `minimatch` advisories (`npm audit --omit=dev` has 0 production vulnerabilities on both `server` and `client`).
- **Future Enhancements**:
  - Redis-backed distributed alert cooldowns across backend replicas (planned candidate for Checkpoint 11).
  - Temporal/windowed RxJS operators (`bufferTime`, `windowTime`, rolling averages) in `nodeOperators.js`.
  - Production SMS provider adapter (e.g., Twilio) alongside `MockSmsProvider`.
  - TLS termination/certificate automation and automated Playwright E2E regression suite.
