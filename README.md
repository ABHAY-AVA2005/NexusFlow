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
- **Icons & Testing**: `lucide-react ^0.511.0`, Vitest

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
├── shared/
│   └── graph-schema.json                  # Shared JSON schema for visual rule graphs
├── docs/
│   └── context/
│       └── 06_PROGRESS_LOG.md             # Chronological engineering progress log
├── server/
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
│   │   ├── controllers/                   # health, telemetry, rule, alert controllers
│   │   ├── middleware/                    # errorHandler, validateTelemetry, validateBulkTelemetry
│   │   ├── models/                        # Telemetry, Rule, Alert, NotificationLog schemas
│   │   ├── routes/                        # /health, /api/telemetry, /api/rules, /api/alerts
│   │   ├── services/                      # telemetryStream, telemetryBatcher, liveRuleRegistry,
│   │   │                                  # ruleHydration, alert, webhookNotifier, smsNotifier,
│   │   │                                  # notificationLog, socketManager
│   │   └── validators/
│   │       └── telemetryValidator.js      # Pure telemetry & batch payload validators
│   └── tests/                             # 13 automated backend test suites
└── client/
    ├── index.html
    ├── package.json
    ├── vite.config.js
    ├── .env.example
    └── src/
        ├── App.jsx                        # Shell, Socket.IO integration, ErrorBoundary, lazy RulesPage
        ├── main.jsx
        ├── index.css
        ├── config/env.js                  # VITE_API_BASE_URL & VITE_SOCKET_URL
        ├── hooks/useSocket.js             # Socket.IO hook (telemetry, alerts, rules)
        ├── services/api.js                # Fetch API wrapper with AbortController timeouts
        ├── utils/
        │   ├── formatters.js              # Date and numeric formatting helpers
        │   ├── ruleGraph.js               # Visual graph validator & React Flow <-> backend mapper
        │   └── ruleGraph.test.js          # Vitest unit tests for ruleGraph utilities
        ├── components/
        │   ├── ErrorBoundary.jsx          # React error & lazy-chunk fallback boundary
        │   ├── Layout.jsx                 # Sidebar navigation, topbar & live status indicators
        │   ├── Pagination.jsx
        │   ├── StatCard.jsx
        │   ├── StateNotice.jsx            # LoadingState, EmptyState, ErrorBanner
        │   ├── StatusBadge.jsx
        │   └── rules/                     # RuleFlowCanvas, RuleFlowNode, NodePalette, NodeConfigPanel
        └── pages/
            ├── DashboardPage.jsx          # Overview KPIs, recent telemetry, recent alerts, rules table
            ├── TelemetryPage.jsx          # Filterable historical & live telemetry explorer
            ├── RulesPage.jsx              # Lazy-loaded React Flow Visual Rule Builder
            └── AlertsPage.jsx             # Alert history, details modal, delivery logs, ack/resolve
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
| `NODE_ENV` | `development` | `development` or `production` |
| `CLIENT_URL` | `http://localhost:3000` | Allowed CORS origin for Express & Socket.IO |
| `MONGODB_URI` | `mongodb://localhost:27017/nexusflow` | MongoDB connection URI |
| `JSON_BODY_LIMIT` | `10mb` | Express JSON payload size limit |
| `TELEMETRY_BULK_MAX_ITEMS` | `5000` | Max records accepted per `/api/telemetry/bulk` call |
| `TELEMETRY_BATCH_SIZE` | `500` | Batch size for RxJS `telemetryBatcher` and chunked inserts |
| `TELEMETRY_BATCH_INTERVAL_MS` | `100` | Flush interval (ms) for buffered telemetry mode |
| `ALERT_WEBHOOK_URLS` | *(empty)* | Comma-separated trusted `http(s)` webhook URLs |
| `ALERT_WEBHOOK_TIMEOUT_MS` | `3000` | HTTP request timeout per webhook attempt |
| `ALERT_NOTIFICATION_MAX_RETRIES` | `3` | Retry count with exponential backoff |
| `ALERT_NOTIFICATION_BACKOFF_MS` | `250` | Base retry backoff delay (ms) |
| `ALERT_SMS_ENABLED` | `false` | Enables `MockSmsProvider` dispatch when `true` |
| `ALERT_SMS_RECIPIENTS` | *(empty)* | Comma-separated recipient phone numbers for mock SMS |

### Frontend (`client/.env`)
| Variable | Default | Description |
| :--- | :--- | :--- |
| `VITE_API_BASE_URL` | `http://localhost:5000` | Backend REST base URL |
| `VITE_SOCKET_URL` | `http://localhost:5000` | Backend Socket.IO server URL |

---

## 8. REST API Documentation

### Health
- `GET /` — Service metadata JSON.
- `GET /health` — Returns HTTP `200` (`status: "OK"`) when MongoDB is connected, or HTTP `503` (`status: "ERROR"`) when disconnected.

### Telemetry
- `POST /api/telemetry` — Validates (`deviceId`, `deviceType`, `location`, numeric `temperature`, `pressure`, `vibration`, optional `timestamp`), persists to MongoDB, and publishes to the central RxJS stream. Returns `201`.
- `POST /api/telemetry/bulk` — Accepts an array or `{ records: [...] }` (up to `TELEMETRY_BULK_MAX_ITEMS`). Supports `?partial=true` (or `{ allowPartial: true }`), `?skipStream=true`, and `?buffered=true` (`202 Accepted` queued via `telemetryBatcher`).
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

### Backend Tests (requires MongoDB running)
```powershell
cd d:\NexusFlow\server
npm.cmd test
```
Additional targeted backend scripts:
- `npm.cmd run test:rules` — Rule CRUD, startup hydration, and Socket.IO rule event tests.
- `npm.cmd run test:phase1` / `test:phase2` / `test:phase3` / `test:rest` / `test:hydration`
- `npm.cmd run benchmark` — Runs `scripts/loadTest.js` bulk telemetry throughput benchmark.

### Frontend Tests & Production Build
```powershell
cd d:\NexusFlow\client
npm.cmd test
npm.cmd run build
```

---

## 12. Screenshots

No screenshot files are committed in the repository yet. To add screenshots for project submission, capture PNGs of the four views (`Overview`, `Telemetry`, `Rules`, `Alerts`) into `docs/screenshots/` and reference them here:
- `docs/screenshots/overview.png` — Live KPIs, telemetry table, alert feed, and rule engine summary
- `docs/screenshots/rules-builder.png` — React Flow visual rule editor (`Source → Filter → Action`)
- `docs/screenshots/telemetry.png` — Historical and real-time telemetry explorer
- `docs/screenshots/alerts.png` — Alert history, lifecycle actions, and notification delivery logs

---

## 13. Future Enhancements

- Authentication & role-based access control (JWT / API keys) and ingestion rate limiting (`helmet`, `express-rate-limit`).
- Temporal/windowed RxJS operators (`bufferTime`, `windowTime`, rolling averages) in `nodeOperators.js`.
- Real SMS provider adapter (e.g., Twilio) alongside `MockSmsProvider`.
- Multi-origin `CLIENT_URL` CORS parsing, `ErrorBoundary` enhancements, and Docker Compose / CI deployment pipelines.
- Automated Playwright E2E regression suite and in-UI telemetry simulator panel.
