# NexusFlow — Week 1 Backend Development Progress Log

| Metadata | Details |
| :--- | :--- |
| **Project** | NexusFlow — Visual IoT Telemetry & Rule Engine |
| **Author / Role** | Kajal Kumari Singh — Backend & Database Engineer |
| **Branch** | `kajal-backend` |
| **Milestone** | Week 1: Backend Foundation, Time-Series Persistence & Real-Time Ingestion |
| **Date** | November 21, 2026 |
| **Status** | Completed & Verified |

---

## Executive Summary

During Week 1, the backend foundation for NexusFlow was designed, implemented, and fully verified. The core objective was to establish a resilient, high-throughput backend service capable of ingesting IoT sensor telemetry through dual interfaces (synchronous REST and asynchronous WebSockets), validating payloads via a shared domain validator, persisting readings directly into a MongoDB Time-Series collection, and broadcasting live telemetry to connected dashboard clients in real time.

All 10 target backend capabilities have been built and validated with automated integration tests. A comprehensive test suite verifies end-to-end functionality across connection lifecycles, payload rejection, database persistence, and multi-client event broadcasting with **24 passed assertions and 0 failures**.

---

## 1. Verified Completed Implementations

### Task 1: Express.js Backend Initialization
* **Relevant Files**:
  * `server/server.js`
  * `server/package.json`
  * `server/src/config/env.js`
  * `server/src/routes/health.routes.js`
  * `server/src/controllers/health.controller.js`
  * `server/src/middleware/errorHandler.js`
* **Implementation Details**: Initialized an Express 5 application with modular architecture. Configured standard middleware including `cors` (bound to client URL configuration), `express.json()`, and `express.urlencoded()`. Established a centralized configuration loader reading environment variables from `.env`. Added route handlers for root (`GET /`) and operational health checking (`GET /health`), plus 404 and global error-handling middleware. Implemented graceful shutdown hooks intercepting `SIGINT` and `SIGTERM`.
* **Functionality Delivered**: Standardized HTTP server listening on configured port (default `5000`) with structured JSON error handling and uptime diagnostics.
* **Testing Performed**: Automated server startup verification and health route checks.
* **Actual Results**: Server boots cleanly, exposes `GET /health` responding with status `OK`, system uptime, timestamp, and active environment.

### Task 2: MongoDB Connection and Configuration
* **Relevant Files**:
  * `server/src/config/db.js`
  * `server/src/config/env.js`
* **Implementation Details**: Created a dedicated database connection module utilizing Mongoose 9 (`mongoose.connect`). Loaded connection string from `MONGODB_URI` environment variable with fallback to `mongodb://localhost:27017/nexusflow`. Configured connection lifecycle logging (logs successful connection and target database name, or logs critical error and terminates process cleanly on fatal connection failures).
* **Functionality Delivered**: Reliable database connectivity lifecycle integrated into server boot sequence before HTTP listener binding.
* **Testing Performed**: Connection establishment during test suite setup and manual ping script tests.
* **Actual Results**: Successfully connects to MongoDB instance, logging `MongoDB connected successfully` and confirming database binding to `nexusflow`.

### Task 3: MongoDB Time-Series Telemetry Collection
* **Relevant Files**:
  * `server/src/models/telemetry.model.js`
* **Implementation Details**: Created the Mongoose schema `telemetrySchema` mapped directly to MongoDB's native time-series engine. Configured schema options with:
  * `timeseries.timeField`: `'timestamp'`
  * `timeseries.metaField`: `'metadata'`
  * `timeseries.granularity`: `'seconds'`
  * `autoCreate: false` and `autoIndex: false`: Explicitly disabled to preserve pre-existing native collection settings without conflicting Mongoose index generation attempts.
  * `versionKey: false`: Omitted internal `__v` fields.
* **Functionality Delivered**: Strongly typed document modeling for high-velocity IoT telemetry containing `metadata` (`deviceId`, `deviceType`, `location`), numeric measurements (`temperature`, `pressure`, `vibration`), and BSON date timestamps.
* **Testing Performed**: Direct CRUD persistence via Mongoose model against MongoDB 7+/9+ instance in integration tests.
* **Actual Results**: Telemetry readings correctly stored with optimized time-series bucket layout.

### Task 4: REST Telemetry Ingestion API
* **Relevant Files**:
  * `server/src/routes/telemetry.routes.js`
  * `server/src/controllers/telemetry.controller.js`
  * `server/src/middleware/validateTelemetry.js`
* **Implementation Details**: Mounted route `POST /api/telemetry` delegating request processing through validation middleware `validateTelemetry` into `createTelemetry` controller. Sanitized payloads are persisted via `Telemetry.create()` and returned with HTTP `201 Created` status code and formatted record metadata.
* **Functionality Delivered**: Synchronous ingestion endpoint for HTTP-enabled IoT edge gateways and external simulators.
* **Testing Performed**: Handled valid payloads, malformed JSON, and missing fields.
* **Actual Results**: Returns HTTP 201 with created record ID and normalized telemetry on valid data; returns HTTP 400 with structured validation errors on malformed payloads.

### Task 5: Shared Telemetry Validation
* **Relevant Files**:
  * `server/src/validators/telemetryValidator.js`
  * `server/src/middleware/validateTelemetry.js`
* **Implementation Details**: Implemented transport-agnostic pure validator function `validateTelemetryData()`. Supports both flat payloads (`{ deviceId, deviceType, location, temperature, ... }`) and nested payloads (`{ metadata: { deviceId, ... }, ... }`). Validates non-empty string constraints on device identifiers and locations, finite numeric checks on measurements (`temperature`, `pressure`, `vibration`), and validates/normalizes ISO 8601 timestamps (defaulting to `new Date()` if omitted).
* **Functionality Delivered**: Single source of truth for IoT data validation shared identically by Express REST middleware and Socket.IO real-time event handlers.
* **Testing Performed**: Validated invalid payload inputs (missing deviceId, string-coerced NaN values, null inputs) in integration test suite.
* **Actual Results**: Correctly rejects invalid payloads with descriptive error arrays; strips extraneous fields and outputs sanitized data structure.

### Task 6: Socket.IO Real-Time Communication
* **Relevant Files**:
  * `server/src/services/socketManager.js`
  * `server/server.js`
* **Implementation Details**: Initialized Socket.IO server on top of shared Node.js `http.Server` instance. Configured CORS for dashboard client access. Attached connection event listeners handling incoming client connections, disconnections, and inbound `telemetry:send` events with acknowledgement callback support.
* **Functionality Delivered**: Bidirectional, low-latency WebSocket communication layer sharing the same HTTP port as Express.
* **Testing Performed**: Automated connection and disconnection testing using `socket.io-client`.
* **Actual Results**: Sockets successfully connect with unique socket IDs and cleanly handle client-initiated disconnects without resource leaks.

### Task 7: MongoDB Telemetry Persistence (WebSocket Path)
* **Relevant Files**:
  * `server/src/services/socketManager.js`
  * `server/src/models/telemetry.model.js`
* **Implementation Details**: In `socketManager.js`, incoming `telemetry:send` payloads are validated using `validateTelemetryData()`. On validation pass, records are written asynchronously to MongoDB using `Telemetry.create()`. If database persistence fails, an error event is returned to the caller and broadcasting is suppressed to preserve data integrity.
* **Functionality Delivered**: High-throughput persistence of WebSocket-ingested IoT telemetry into MongoDB.
* **Testing Performed**: Emitted valid telemetry over socket client and queried MongoDB directly using Mongoose `Telemetry.findOne()`.
* **Actual Results**: Ingested socket telemetry verified to exist in MongoDB with exact temperature, pressure, vibration, and metadata values.

### Task 8: Multi-Client Telemetry Broadcasting
* **Relevant Files**:
  * `server/src/services/socketManager.js`
* **Implementation Details**: Implemented event emission via `io.emit('telemetry:received', ...)` upon confirmed database persistence. This broadcasts the recorded telemetry reading to all connected dashboard clients and edge consumers simultaneously.
* **Functionality Delivered**: Real-time pub/sub distribution of live telemetry stream across multiple connected user interfaces.
* **Testing Performed**: Automated test connecting three concurrent socket clients; Client 1 emits telemetry while Client 2 and Client 3 listen.
* **Actual Results**: Both Client 2 and Client 3 received the broadcasted telemetry payload with exact device metadata and sensor readings.

### Task 9: Automated Socket.IO Integration Testing
* **Relevant Files**:
  * `server/tests/socket.test.js`
  * `server/package.json`
* **Implementation Details**: Created a standalone end-to-end integration test runner executed via `npm test` (`node tests/socket.test.js`). The suite boots an ephemeral HTTP server on dedicated port `5099`, establishes live MongoDB connection, connects multiple `socket.io-client` instances, and validates 6 test scenarios before purging test records and disconnecting all resources.
* **Functionality Delivered**: Repeatable CI/CD-ready integration test harness for real-time telemetry flows.
* **Testing Performed**: Executed `npm.cmd test`.
* **Actual Results**:
  * **24 / 24 assertions passed**.
  * **0 failures**.
  * Automated teardown verified; MongoDB test documents (`test-sensor-ws-001`, `test-sensor-ws-002`) successfully purged.

### Task 10: Backend Architecture & API Documentation
* **Relevant Files**:
  * `server/README.md`
* **Implementation Details**: Authored a comprehensive 680-line backend documentation guide covering architectural data flow diagrams, directory structures, environment variable configuration, MongoDB time-series creation scripts (`mongosh`), REST API specifications with curl examples, Socket.IO event payload contracts, and integration test instructions.
* **Functionality Delivered**: Complete technical onboarding reference and developer guide for the backend service.
* **Testing Performed**: Markdown rendering and code example verification.
* **Actual Results**: Clear, accessible documentation available to team members in `server/README.md`.

---

## 2. Integration Test Results & Verification

### Test Suite Execution Output
* **Command**: `npm.cmd test`
* **Script**: `node tests/socket.test.js`
* **Status**: PASSED

```text
> nexusflow-backend@1.0.0 test
> node tests/socket.test.js

◇ injected env (4) from .env

--- Setup ---
  MongoDB connected.
[Socket.IO] Server initialized and awaiting connections.
  Test server listening on port 5099

Test 1: Client connection
  ✓ client1 is connected
  ✓ client1 has a socket id

Test 2: Client disconnection
  ✓ tempClient is connected before disconnect
  ✓ tempClient is disconnected after .disconnect()

Test 3: Invalid telemetry message
  ✓ telemetry:error event emitted with status "error"
  ✓ telemetry:error contains errors array
  ✓ acknowledgement callback returns error for invalid data
  ✓ acknowledgement callback includes errors array

Test 4: Valid telemetry message (acknowledgement + persistence)
  ✓ acknowledgement returns success
  ✓ acknowledgement contains saved document id
  ✓ acknowledgement echoes correct temperature
  ✓ acknowledgement echoes correct deviceId
  ✓ sender receives telemetry:received broadcast

Test 5: Broadcasting to multiple connected clients
  ✓ client2 is connected
  ✓ client3 is connected
  ✓ client2 received broadcast
  ✓ client2 broadcast has correct deviceId
  ✓ client3 received broadcast
  ✓ client3 broadcast has correct temperature

Test 6: MongoDB persistence verification
  ✓ test-sensor-ws-001 found in MongoDB
  ✓ stored temperature matches sent value
  ✓ stored location matches sent value
  ✓ test-sensor-ws-002 found in MongoDB
  ✓ stored pressure matches sent value

--- Cleanup ---
  Test documents removed from MongoDB.

==================================================
 Tests passed: 24
 Tests failed: 0
==================================================
```

### Verification Matrix

| Test Suite | Scope | Assertions | Status |
| :--- | :--- | :---: | :---: |
| **Test 1: Client Connection** | Socket.IO handshake and socket ID allocation | 2 | **PASSED** |
| **Test 2: Client Disconnection** | Orderly disconnection and cleanup | 2 | **PASSED** |
| **Test 3: Invalid Telemetry Rejection** | Schema validation failure, error event & ack error | 4 | **PASSED** |
| **Test 4: Valid Telemetry Ingestion** | Success ack, database ID return & sender broadcast | 5 | **PASSED** |
| **Test 5: Multi-Client Broadcasting** | Cross-client broadcast delivery to distinct sockets | 6 | **PASSED** |
| **Test 6: MongoDB Persistence Verification** | Direct database query verifying field fidelity | 5 | **PASSED** |
| **Database Teardown** | Cleanup of test records from MongoDB | Verified | **PASSED** |
| **Total** | | **24** | **100% Pass** |

---

## 3. Pending Work & Future Milestones

The following items are **not yet implemented** and represent upcoming milestones for Week 2 and beyond:

| Item | Feature Area | Current Status | Description / Blocker |
| :---: | :--- | :---: | :--- |
| **1** | **RxJS Stream Processing** | Not Implemented | Reactive pipeline (`Subject` / operator pipes) for windowed telemetry aggregation. |
| **2** | **Dynamic Rule Registration** | Not Implemented | API or socket interface to load and register custom user-defined rules. |
| **3** | **Graph JSON Compilation Integration** | Not Implemented | Depends on confirmation of visual rule compiler output contract from team lead Abhay. |
| **4** | **Dynamic Rule Execution** | Not Implemented | Real-time evaluation of compiled rules against incoming telemetry events. |
| **5** | **Alert Generation** | Not Implemented | Triggering structured anomaly/alert payloads when rule thresholds are breached. |
| **6** | **Alert Persistence** | Not Implemented | Storing triggered alerts in dedicated MongoDB collection (`alerts`). |
| **7** | **Socket.IO Alert Broadcasting** | Not Implemented | Real-time dispatching of alert events (`telemetry:alert`) to frontend dashboards. |

> [!NOTE]
> An architectural proposal for the RxJS stream processing pipeline and rule compiler interface has been prepared and documented in `server/README.md#15-rxjs-integration-readiness-proposal`. Implementation will proceed once the compiler interface contract is confirmed by Team Lead Abhay.

---

## 4. Source Files Reference

```text
server/
├── server.js                          # Express & Socket.IO server initialization
├── package.json                       # Service dependencies and test scripts
├── src/
│   ├── config/
│   │   ├── env.js                     # Environment variable configuration
│   │   └── db.js                      # MongoDB / Mongoose connection setup
│   ├── controllers/
│   │   ├── health.controller.js       # Health endpoint controller
│   │   └── telemetry.controller.js    # REST telemetry ingestion controller
│   ├── middleware/
│   │   ├── errorHandler.js            # Global error and 404 handler
│   │   └── validateTelemetry.js       # Express telemetry validation middleware
│   ├── models/
│   │   └── telemetry.model.js         # Mongoose schema for MongoDB Time-Series collection
│   ├── routes/
│   │   ├── health.routes.js           # Route definition for /health
│   │   └── telemetry.routes.js        # Route definition for /api/telemetry
│   ├── services/
│   │   └── socketManager.js           # Socket.IO connection handling & real-time telemetry processing
│   └── validators/
│       └── telemetryValidator.js      # Pure validation function for IoT telemetry payloads
└── tests/
    └── socket.test.js                 # Integration test suite (24 assertions)
```

---

## 22 November 2026 — Backend Audit and RxJS Architecture Planning

| Metadata | Details |
| :--- | :--- |
| **Activity** | Backend Infrastructure Audit & RxJS Telemetry Stream Architecture Design |
| **Author / Role** | Kajal Kumari Singh — Backend & Database Engineer |
| **Branch** | `kajal-backend` |
| **Status** | Completed & Verified (Architecture & Audit Only) |

### 1. Completed Activities & Audit Findings

1. **Backend Infrastructure Audit**:
   - Inspected modular Express 5 server architecture (`server/server.js`), centralized configuration (`server/src/config/env.js`), and health diagnostic endpoint (`/health`).
   - Inspected MongoDB connection lifecycle (`server/src/config/db.js`) and native time-series schema configuration (`server/src/models/telemetry.model.js`).
   - Verified that `autoCreate: false` and `autoIndex: false` protect native time-series parameters without Mongoose conflict.

2. **Telemetry Ingestion Review**:
   - Reviewed REST ingestion path (`POST /api/telemetry` via `server/src/controllers/telemetry.controller.js`).
   - Reviewed WebSocket real-time ingestion path (`telemetry:send` via `server/src/services/socketManager.js`).
   - Verified that the shared pure validator `validateTelemetryData` (`server/src/validators/telemetryValidator.js`) serves as the single source of truth across both HTTP and WebSocket transports.

3. **Integration Test Suite Verification**:
   - Launched local MongoDB instance on port 27017 and executed the integration test suite (`node tests/socket.test.js` / `npm.cmd test`).
   - Verified 6 test suites across 24 assertions: **24 passed, 0 failed**.
   - Confirmed:
     - Socket connection and disconnection lifecycles operate cleanly.
     - Invalid telemetry payloads are rejected with descriptive errors (`telemetry:error`).
     - Valid telemetry is acknowledged, persisted to MongoDB, and broadcast (`telemetry:received`).
     - Real-time broadcasts deliver identical payload fidelity across multiple concurrent clients.
     - Database persistence directly verified via Mongoose queries; test documents cleanly purged during teardown.

4. **Graph Schema Draft Inspection**:
   - Inspected `shared/graph-schema.json` and architectural draft `docs/architecture.md` established in project scaffolding.
   - Verified node types (`source`, `math`, `filter`, `action`) and edge routing specifications (`source`, `target`, `id`).

5. **Compiler Implementation Status & Contract Gap**:
   - Confirmed that Abhay's graph compiler implementation has not yet been committed to any repository branch.
   - Identified that the compiled rule format (declarative AST vs. RxJS operator pipe factory vs. bytecode) and rule registration interface remain unconfirmed.

6. **RxJS Telemetry Stream Architecture Design**:
   - Designed a reactive pipeline based on `telemetryInputStream$` (`Subject<Telemetry>`) fed by validated, persisted telemetry from both REST and Socket.IO ingestion.
   - Designed device stream partitioning using `groupBy((t) => t.metadata.deviceId)` to isolate windowed metric computations per physical device.
   - Designed `alertStream$` (`Subject<Alert>`) with throttling/cooldown to prevent alert flooding during prolonged anomaly states.
   - Designed isolated Socket.IO alert broadcasting on dedicated channel `telemetry:alert`, preserving existing `telemetry:received` contracts without frontend regression.

7. **Eight-Stage Implementation Roadmap**:
   - Formulated a staged roadmap specifying files, dependencies, expected behaviors, testing strategies, and integration risks:
     - **Stage 1**: RxJS installation and telemetry stream service (`telemetryStream.service.js`).
     - **Stage 2**: Integration with REST and Socket.IO ingestion paths.
     - **Stage 3**: Dynamic rule registration and persistence (`rule.model.js`, `ruleRegistry.service.js`, `POST /api/rules`).
     - **Stage 4**: Rule execution engine with RxJS dynamic pipelines (`ruleExecutor.service.js`).
     - **Stage 5**: Alert generation service with throttling cooldown (`alertStream.service.js`).
     - **Stage 6**: Alert persistence in MongoDB (`alert.model.js`).
     - **Stage 7**: Real-time Socket.IO alert broadcasting (`telemetry:alert`).
     - **Stage 8**: Automated end-to-end integration and regression testing.

8. **Integration Risks & Questions for Team Lead Abhay**:
   - Compiled output format (AST JSON vs. JS function vs. RxJS pipe).
   - Ingestion/compilation boundary (client-side compilation vs. server-side compiler endpoint).
   - Rule registration transport (REST API vs. Socket.IO events).
   - Node config schemas for `source`, `math`, `filter`, and `action` nodes.
   - Multi-device stream scoping and cross-sensor aggregation requirements.
   - Rule statefulness and persistence in MongoDB across server restarts.
   - Runtime error handling and fault isolation for user-defined rules.

### 2. Pending Work & Next Steps

The following tasks remain pending and will proceed once the compiler contract is confirmed:

- **Obtain Abhay's Graph Compiler Contract**: Resolve the 7 technical integration questions regarding compiler output format and rule registration interface.
- **Implement RxJS Telemetry Stream Ingress**: Install `rxjs` and create `telemetryStream.service.js` (Stage 1).
- **Integrate REST and Socket.IO Ingestion with the Stream**: Hook both ingestion controllers into `telemetryInputStream$` without modifying existing external payload contracts (Stage 2).
- **Implement Dynamic Rules and Alerts**: Implement rule registry, dynamic pipeline execution, alert persistence, and `telemetry:alert` socket broadcasting after compiler interface confirmation (Stages 3–8).

> [!NOTE]
> In strict accordance with the 22 November project guidelines, no application source code was modified, no dependencies were installed, and no mock compiler implementations were created during this audit and design session.

---

## 23 November 2026 — RxJS Stream Architecture Preparation & Conceptual Review

| Metadata | Details |
| :--- | :--- |
| **Activity** | Backend Audit, Test Suite Verification, RxJS Core Learning, and Telemetry Stream Pipeline Design |
| **Author / Role** | Kajal Kumari Singh — Backend & Database Engineer |
| **Branch** | `kajal-backend` |
| **Latest Confirmed Commit** | `fa11f37` (`fa11f37 docs(context): record 22 November backend investigation`) |
| **Implementation Status** | **Architecture Design & Learning Only — RxJS Implementation Not Started / Not Complete** |

### 1. Completed Activities & Technical Verification

1. **Git Repository Status Inspection**:
   - Verified active branch: `kajal-backend`, synchronized with `origin/kajal-backend`.
   - Confirmed working tree is clean with zero uncommitted application code changes.
   - Inspected recent Git commit history (`fa11f37`, `2303718`, `fb7e353`, `b3b53f0`, `568df0d`).

2. **Backend Test Suite Execution & Local MongoDB Verification**:
   - Verified local MongoDB 9.0 instance active and listening on port `27017` (`D:\Program Files\MongoDB\Server\9.0\data`).
   - Executed integration test suite: `npm.cmd test` (`node tests/socket.test.js`).
   - **Result**: All **24 assertions passed across 6 test suites with 0 failures** (connection lifecycle, invalid payload rejection, ack + persistence, multi-client broadcast, and direct MongoDB persistence).

3. **RxJS Core Concepts Learning & Architectural Review**:
   - **Subject**: Understood as a multicast event bus and broadcasting hub possessing both Observer (`.next()`) and Observable (`.subscribe()`) traits, distributing incoming readings simultaneously to multiple downstream rule pipelines.
   - **Observable & `asObservable()`**: Established encapsulation boundaries where the backing Subject remains private, and consumers access a read-only Observable to prevent external code or custom rules from injecting arbitrary data into the stream.
   - **Subscription & Lifecycle Management**: Examined active subscription handles, the necessity of explicit `.unsubscribe()` calls when rules are deleted or updated, and the use of an in-memory `Map<ruleId, Subscription>` registry to prevent memory leaks and zombie rule execution.
   - **Core Reactive Operators**:
     - `filter`: Gating readings based on device criteria or thresholds (e.g. `temperature > 85`).
     - `map`: Transforming telemetry structures or scaling units without mutating raw source records.
     - `tap`: Non-intrusive logging, stream auditing, and diagnostic metrics.
     - `catchError`: Intercepting operator errors and returning `EMPTY` to ensure an isolated rule failure cannot terminate the central telemetry stream.
     - `mergeMap`: Concurrently projecting incoming telemetry into asynchronous sub-tasks (such as external webhook alerts) without blocking the parent stream.
     - `defer`: Creating fresh Observable instances per subscriber for lazy evaluation.

4. **Telemetry Stream Service Design (`server/src/services/telemetryStream.service.js`)**:
   - Formulated module architecture for a dedicated singleton service:
     - Encapsulated private `Subject` instance (`_telemetrySubject$`).
     - `publishTelemetry(record)`: Public ingestion method receiving verified documents and pushing to stream via `.next(record)`.
     - `getTelemetryStream()`: Returns read-only Observable via `_telemetrySubject$.asObservable()`.
     - `getSubscriberCount()` / `getIngestedCount()`: Health diagnostics and memory leak monitoring.
     - `destroyStream()`: Graceful completion hook for server shutdown and integration test cleanup.
   - **Zero Logic Duplication**: Validation remains exclusively in `telemetryValidator.js`, and database persistence remains exclusively in Mongoose `Telemetry.create()`.

5. **Exact Integration Points with Existing Backend**:
   - **REST Controller (`server/src/controllers/telemetry.controller.js`)**:
     - Ingestion point: Immediately following `const savedRecord = await Telemetry.create(telemetryData);` in `createTelemetry`.
     - Guarantees that only valid, persisted records with database IDs enter the stream; validation errors (HTTP 400) and database write failures (catch block) never emit.
   - **Socket.IO Manager (`server/src/services/socketManager.js`)**:
     - Ingestion point: Immediately following `const savedRecord = await Telemetry.create(result.sanitized);` inside the `telemetry:send` handler.
     - Dispatches to `publishTelemetry(savedRecord)` concurrently with existing `io.emit('telemetry:received')`, preserving existing dashboard broadcasts with zero regressions.

6. **Automated Test Matrix Design**:
   - **TC-01 (Single Ingress)**: Verified record published to stream arrives at subscriber with matched fields.
   - **TC-02 (Sequential Streaming)**: 5 distinct records published in sequence arrive in exact FIFO order.
   - **TC-03 (Invalid Payload Rejection)**: Malformed or non-object payloads rejected; zero emissions to stream.
   - **TC-04 (Database Failure Barrier)**: Simulated MongoDB write failures caught; zero emissions to stream.
   - **TC-05 (Concurrent Subscribers)**: Multiple independent rule subscribers receive identical telemetry simultaneously.
   - **TC-06 (Subscriber Error Isolation)**: Broken subscriber throwing an error does not crash peer subscribers or the root stream.
   - **TC-07 (Subscription Teardown)**: Unsubscribed listeners stop receiving events; subscriber count decreases.

7. **Integration Risks & Architectural Divergence**:
   - **Transport Protocol Conflict**: Socket.IO 4 on port 5000 (Kajal) vs. native `ws` on port 8080 (Abhay).
   - **Dependency Mismatch**: Express `5.3.0` vs `4.21.2`, Mongoose `9.12.1` vs `8.7.3`, missing `rxjs` in `kajal-backend`.
   - **Rule Persistence Gap**: Abhay's in-memory `GraphModel` loses rules on restart; requires a persistent MongoDB schema.
   - **Temporal Operator Gap**: Abhay's `nodeOperators.js` lacks time-windowing (`bufferTime`, `windowTime`, moving averages).
   - **Device Partitioning**: Compiler lacks per-device stream scoping (`groupBy(t => t.metadata.deviceId)`).

### 2. Adherence to Project Constraints

- Strictly operated on `kajal-backend` branch with zero branch switching or merging.
- Application source code completely preserved without modifications.
- No new dependencies installed.
- No artificial commits or automated pushes performed.
- Clearly recorded that RxJS implementation is in design/preparation status and not yet implemented in production code.

---

## 25 November 2026 — Central Telemetry Stream Service Implementation & Reactive Ingestion Integration

| Metadata | Details |
| :--- | :--- |
| **Activity** | Implementation of RxJS Central Telemetry Stream, REST & Socket.IO Stream Integration, Automated Test Suites |
| **Author / Role** | Kajal Singh — Backend & Database Engineer |
| **Branch** | `kajal-backend` |
| **Status** | Completed & Verified |

### 1. Completed Activities & Implementation Details

1. **RxJS Dependency Integration**:
   - Added `rxjs@^7.8.2` into `server/package.json` with lockfile synchronization in `server/package-lock.json`.
   - Verified dependency tree consistency with Express 5 and Mongoose 9.

2. **Central Telemetry Stream Service (`server/src/services/telemetryStream.service.js`)**:
   - Implemented singleton reactive stream service backed by a module-scoped private `Subject` (`_telemetrySubject$`).
   - Module-level encapsulation guarantees `_telemetrySubject$` cannot be accessed or manipulated directly from outside.
   - Public API exposed:
     - `publishTelemetry(savedRecord)`: Ingestion gateway for verified, persisted telemetry documents.
     - `getTelemetryStream()`: Exposes a read-only Observable via `_telemetrySubject$.asObservable()`.
   - Read-only protection: `asObservable()` strips `.next()`, `.error()`, and `.complete()`, preventing downstream rules or consumers from pushing arbitrary data or prematurely terminating the stream.
   - Persisted Record Validation: Implemented `validatePersistedRecord(record)` matching the native Mongoose `Telemetry` schema (requires valid object, MongoDB `_id`, parseable `timestamp`, required string metadata for `deviceId`, `deviceType`, `location`, and finite numeric readings for `temperature`, `pressure`, and `vibration`).
   - Fault Isolation: Downstream subscriber errors are isolated so that unhandled observer exceptions cannot terminate the central Subject or disrupt ingestion callers.

3. **Dual Transport Ingestion Integration (Persist-Before-Publish)**:
   - **REST Controller (`server/src/controllers/telemetry.controller.js`)**:
     - Integrated `publishTelemetry(savedRecord)` strictly after successful MongoDB persistence via `await Telemetry.create(telemetryData)`.
     - Preserved all existing HTTP responses (`201 Created` with formatted record data, `400 Bad Request` validation errors) and error handling.
     - Database persistence failures prevent stream publication.
   - **Socket.IO Manager (`server/src/services/socketManager.js`)**:
     - Integrated `publishTelemetry(savedRecord)` strictly after successful MongoDB persistence via `await Telemetry.create(result.sanitized)`.
     - Preserved all existing Socket.IO events (`telemetry:send`, `telemetry:received`, `telemetry:error`), client acknowledgement callbacks, and multi-client dashboard broadcasts.
     - Database persistence failures emit errors exclusively to the sender and prevent stream publication.

4. **Automated Test Suites**:
   - **Reactive Stream Unit/Integration Suite (`server/tests/telemetryStream.test.js` - 20 Assertions)**:
     - Test 1: Read-only Observable encapsulation (confirming `.next`, `.error`, `.complete` are `undefined`).
     - Test 2: Successful publication and field reflection.
     - Test 3: Strict FIFO event ordering across 5 sequential records.
     - Test 4: Comprehensive invalid payload rejection across 13 schema and persistence guards.
     - Test 5: Multicasting delivery across multiple concurrent subscribers.
     - Test 6: Subscription teardown via `unsubscribe()`.
     - Test 7: Stream resilience against faulty subscribers throwing unhandled exceptions.
   - **Permanent REST Integration Suite (`server/tests/telemetry.test.js` - 25 Assertions)**:
     - Test 1: Valid telemetry payload returns HTTP 201 and publishes exactly once into RxJS stream.
     - Test 2: Invalid telemetry payload returns HTTP 400 and does NOT publish to stream.
     - Test 3: Simulated MongoDB failure returns HTTP 500 and does NOT publish to stream.
     - Test 4: Direct MongoDB query verifying saved document fields, followed by automated database teardown.
   - **Existing Socket.IO Integration Suite (`server/tests/socket.test.js` - 24 Assertions)**:
     - Verified all 24 existing assertions across connection lifecycle, validation, persistence, and broadcasting continue passing with zero regressions.
   - **Package Configuration Update (`server/package.json`)**:
     - Updated standard test command: `"test": "node tests/telemetryStream.test.js && node tests/socket.test.js"`.
     - Added dedicated REST test command: `"test:rest": "node tests/telemetry.test.js"`.

### 2. Comprehensive Verification Results

| Test Suite | Command | Scope | Assertions | Status |
| :--- | :--- | :--- | :---: | :---: |
| **Reactive Telemetry Stream** | `node tests/telemetryStream.test.js` | Subject encapsulation, FIFO order, guards, multicasting, teardown, resilience | 20 | **PASSED** |
| **REST Telemetry Integration** | `node tests/telemetry.test.js` | HTTP 201/400/500, stream publishing, exactly-once delivery, DB teardown | 25 | **PASSED** |
| **Socket.IO Integration** | `node tests/socket.test.js` | WebSocket lifecycle, validation, ack, multi-client broadcast, DB persistence | 24 | **PASSED** |
| **Combined Standard Test** | `npm.cmd test` | Full regression run across reactive stream and WebSocket suites | 44 | **PASSED** |
| **Total Assertions** | | | **69** | **100% Pass (0 Failures)** |
| **Code Style & Whitespace** | `git diff --check` | Working tree whitespace and formatting audit | 0 warnings | **CLEAN** |

### 3. Current Architecture & Next Milestones

- **Operational Status**: Both REST (`POST /api/telemetry`) and Socket.IO (`telemetry:send`) ingestion paths now persist readings to MongoDB Time-Series and immediately publish successfully persisted readings into the centralized, read-only RxJS telemetry stream (`getTelemetryStream()`).
- **Future Work**: Graph compiler integration, dynamic rule evaluation, alert stream generation, and persistent rule management remain future tasks pending architecture alignment with Team Lead Abhay.

---

## 26 November 2026 — Phase 1 Graph Compiler & Node Operators Integration

| Metadata | Details |
| :--- | :--- |
| **Activity** | Implementation & Isolation of Graph Compiler, Node Operators, and Automated Test Suite |
| **Author / Role** | Kajal Singh — Backend & Database Engineer |
| **Branch** | `kajal-backend` |
| **Status** | Completed & Verified |

### 1. Completed Activities & Implementation Details

1. **Graph Compiler Implementation (`server/src/compiler/graphCompiler.js`)**:
   - **Structural Graph Validation (`validateGraph`)**: Ensures payload integrity, validates `nodes` and `edges` arrays, enforces unique string node IDs, restricts node types to supported set (`source`, `math`, `filter`, `action`), requires non-null `config` objects, and verifies that all edge endpoints reference existing nodes.
   - **Topological Sorting (`topologicalSort`)**: Implements Kahn's algorithm using in-degree tracking and queue processing to derive safe execution order regardless of input array ordering.
   - **Cycle Detection**: Detects circular dependencies within directed graphs (throwing `Graph contains a cycle and cannot be compiled.`) to prevent infinite evaluation loops.
   - **Static Compilation (`compileGraph`)**: Compiles graph definitions into structured metadata (`id`, `nodeCount`, `edgeCount`, `order`, `nodes`).
   - **Stream Pipeline Generation (`compileGraphToStream`)**: Transforms visual DAG configurations into reactive RxJS stream pipelines:
     - Connects `source` nodes directly to the incoming telemetry stream (enforcing no incoming edges).
     - Detects orphaned nodes lacking upstream connections and throws descriptive errors.
     - Implements **Fan-In Support**: Merges multiple upstream branches using RxJS `merge(...parents)` before piping to downstream operators.
     - Implements **Fan-Out Support**: Aggregates terminal sink nodes using RxJS `merge(...outputStreams)`.
     - Supports native RxJS Observables (e.g. `getTelemetryStream()`) and automatically normalizes plain Array/Iterable inputs via `from()`.

2. **Reactive Node Operators (`server/src/compiler/nodeOperators.js`)**:
   - Maps visual node types to pure, reusable RxJS pipeable operators (`filter`, `map`).
   - Implements `getNumericValue(input, field)` with strict numeric finite validation (`typeof rawValue === 'number' && Number.isFinite(rawValue)`).
   - Rejects numeric strings, null, undefined, booleans, NaN, and Infinity; rejects missing properties without converting them to zero.
   - **`source` Operator**: Identity pass-through of telemetry records.
   - **`math` Operator**: Multiplies target field by scaling factor, formatting output to 2 decimal places (`Number((value * factor).toFixed(2))`).
   - **`filter` Operator**: Evaluates telemetry values against `[minimum, maximum]` range, dropping non-matching events.
   - **`action` Operator**: Evaluates alert thresholds (`value >= threshold`); always adds the `alert` boolean to emitted records, and adds `threshold` and the alert message when the threshold condition is met.

3. **Graph Contract Specification (`shared/graph-schema.json`)**:
   - Stored shared JSON Schema contract defining the data structure for visual nodes, configs, and directional edges.
   - Restricted node `type` using strict enum: `['source', 'math', 'filter', 'action']`.

4. **Automated Unit & Integration Test Suite (`server/tests/graphCompiler.test.js` - 46 Assertions)**:
   - Built standalone, isolated test suite matching the zero-dependency test runner pattern of `kajal-backend`.
   - Verified structural validation, schema enum verification, schema rejection, Kahn's topological sort, circular dependency detection, static compilation, reactive pipeline transformations (math, filter, action), fan-in merging, fan-out branching, array normalization, strict numeric validation guards (rejecting strings, null, undefined, booleans, NaN, Infinity, missing values), and error guards.

### 2. Comprehensive Verification Results

| Test Suite | Command | Scope | Assertions | Status |
| :--- | :--- | :--- | :---: | :---: |
| **Graph Compiler & Operators** | `node tests/graphCompiler.test.js` | Validation, schema enum, topological sort, cycle detection, operators, fan-in/fan-out, strict numeric guards | 46 | **PASSED** |
| **Reactive Telemetry Stream** | `node tests/telemetryStream.test.js` | Subject encapsulation, FIFO order, guards, multicasting, teardown, resilience | 20 | **PASSED** |
| **Socket.IO Integration** | `node tests/socket.test.js` | WebSocket lifecycle, validation, ack, multi-client broadcast, DB persistence | 24 | **PASSED** |
| **Total Assertions** | | | **90** | **100% Pass (0 Failures)** |
| **Code Style & Whitespace** | `git diff --check` | Working tree whitespace and formatting audit | 0 warnings | **CLEAN** |

### 3. Preserved Architecture & Stability
- **Express 5 & Mongoose 9**: Zero modifications to web framework, middleware, or database schema.
- **Socket.IO Real-Time Ingestion**: Preserved completely without port or lifecycle conflicts.
- **Central Telemetry Stream**: `telemetryStream.service.js` remains completely isolated. The compiler operates as a pure computational module ready for stream integration in Phase 2.

---

# Milestone: Phase 3 — Milestone 1: Persistent Rule Model & Database Foundation
**Date**: 27 November 2026
**Author**: Kajal Singh — Backend & Database Engineer
**Branch**: `kajal-backend`

### 1. Work Completed

1. **Persistent Rule Model (`server/src/models/rule.model.js`)**:
   - Built on Mongoose 9 using structured subdocuments (`ruleNodeSchema`, `ruleEdgeSchema`, `ruleScopeSchema`).
   - Defined core schema fields:
     - `graphId`: String, required, unique, indexed.
     - `name`: String, required, trimmed.
     - `description`: String, optional, trimmed.
     - `scope`: Subdocument with `deviceId`, `deviceType`, and `location` (defaulting to `'all'`).
     - `nodes`: Subdocument array enforcing node `type` enum (`source`, `math`, `filter`, `action`) and `id`.
     - `edges`: Subdocument array validating `source` and `target` node connections.
     - `active`: Boolean, default `false`, indexed.
     - Timestamps: Automated `createdAt` and `updatedAt`.
   - **Validation Hooks**:
     - Pre-validation hook enforces complete graph structural integrity (`validateGraph`) and cycle detection via Kahn's algorithm (`topologicalSort`).
     - Directly invalidates `nodes` or `edges` path if unresolvable endpoints, duplicate node IDs, or circular dependencies exist.
     - Configured with `minimize: false` to ensure empty `{ config: {} }` objects remain intact across Mongoose conversions.
   - **Persistence & Lifecycle Independence**:
     - Separates rule definitions from runtime execution status. Toggling `active: false` updates the status flag while preserving all nodes, edges, configs, and scopes.

2. **Automated Unit & Integration Test Suite (`server/tests/ruleModel.test.js`)**:
   - Developed comprehensive test suite with 33 assertions covering:
     - Valid rule creation and subdocument persistence.
     - Missing required fields rejection (`graphId`, `name`, `nodes`).
     - Unsupported node type rejection via enum validation.
     - Invalid edge endpoint rejection (non-existent source or target).
     - Duplicate node ID rejection.
     - Circular dependency rejection via topological sort.
     - Unique `graphId` index duplicate rejection (MongoDB E11000).
     - Default `active: false` lifecycle flag.
     - Default scope assignment (`all`) and custom device/type/location scope persistence.
     - Automatic timestamp generation (`createdAt`, `updatedAt`) and mutation tracking.
     - Preservation of all graph nodes and edges after deactivation (`active: false`).

### 2. Comprehensive Verification Results

| Test Suite | Command | Scope | Assertions | Status |
| :--- | :--- | :--- | :---: | :---: |
| **Rule Model & Persistence** | `node tests/ruleModel.test.js` | Schema validation, enums, edges, cycles, unique index, scoping, timestamps, deactivation | 33 | **PASSED** |
| **Graph Compiler & Operators** | `node tests/graphCompiler.test.js` | Validation, topological sort, cycle detection, fan-in/fan-out, numeric guards, E2E pipeline | 60 | **PASSED** |
| **Reactive Telemetry Stream** | `node tests/telemetryStream.test.js` | Subject encapsulation, FIFO order, guards, multicasting, teardown, resilience, normalization | 31 | **PASSED** |
| **REST Telemetry & RxJS** | `node tests/telemetry.test.js` | HTTP ingestion, Mongoose persistence, stream emission, plain object spread verification | 34 | **PASSED** |
| **Socket.IO Integration** | `node tests/socket.test.js` | WebSocket lifecycle, validation, ack, multi-client broadcast, DB persistence, stream check | 29 | **PASSED** |
| **Total Assertions** | | | **187** | **100% Pass (0 Failures)** |
| **Code Style & Whitespace** | `git diff --check` | Working tree whitespace and formatting audit | 0 warnings | **CLEAN** |

### 3. Preserved Architecture & Stability
- **Express 5 & Mongoose 9**: Zero modifications to web framework, middleware, or existing telemetry database schema.
- **Socket.IO Real-Time Ingestion**: Preserved completely without port or lifecycle conflicts.
- **Central Telemetry Stream**: Central RxJS multicast stream remains untouched and ready for binding with the live rule registry in Milestone 2.
- **Zero Premature Dependencies**: No new packages added to `package.json`. No premature CRUD routes, live subscriptions, or alert dispatchers introduced.

---

# Milestone: Phase 3 — Milestone 2, Task 1: Live Rule Registry
**Date**: 27 November 2026
**Author**: Kajal Singh — Backend & Database Engineer
**Branch**: `kajal-backend`

### 1. Work Completed

1. **Live Rule Registry Service (`server/src/services/liveRuleRegistry.service.js`)**:
   - Implemented in-memory registry (`_activeRules = new Map()`) storing active visual rule subscriptions keyed by `graphId`.
   - Connected active rules to the central reactive RxJS telemetry stream (`getTelemetryStream()`).
   - Integrated with existing visual graph compiler (`compileGraphToStream`, `validateGraph`, `topologicalSort`).
   - **Pre-Graph Scope Filtering**:
     - Evaluates `deviceId`, `deviceType`, and `location` using an RxJS `filter` operator before passing telemetry into the graph's source node.
     - Supports `'all'` wildcard matching across any dimension, and exact string matching for scoped machines/zones.
     - Non-matching telemetry records are dropped upstream, preventing unnecessary graph computations.
   - **Duplicate Subscription Prevention**:
     - Rejects redundant activations of already-active `graphId` instances with an explicit error before any subscription or state change occurs.
   - **Subscription Lifecycle & Teardown**:
     - `activateRule(rule, options)`: Compiles graph, binds scoped telemetry observable, registers active entry, and returns activation summary. Supports optional lifecycle hooks (`onResult`, `onAlert`, `onError`).
     - `deactivateRule(graphId)`: Unsubscribes the RxJS subscription to detach from the central stream and removes the rule entry from the map.
     - `isRuleActive(graphId)`, `getActiveRule(graphId)`, `getActiveRules()`, `getActiveRuleIds()`, `getActiveRuleCount()`, and `clearRegistry()`.
   - **Error Isolation, Identity-Safe De-Registration & Resilience**:
     - Pre-validates graph topology and cycle detection before registry mutation; invalid rules never corrupt registry state.
     - Downstream consumer callback errors are isolated via `try...catch` blocks within the `next` handler.
     - Stream errors are captured by the observer's `error` callback without bubbling to the central `_telemetrySubject$` bus.
     - An error or exception in one rule cannot terminate or stall peer rule subscriptions.
     - **Identity-Safe Error Cleanup**: When a rule subscription encounters a fatal pipeline error, its registry entry is automatically removed strictly by checking `currentEntry.subscription === subscription`. This prevents stale zombie registrations while guaranteeing that a newly registered replacement subscription under the same `graphId` is never deleted.
     - **TDZ Protection**: Declares `let subscription = null` prior to `.subscribe()` to eliminate Temporal Dead Zone reference errors during synchronous error emissions.
     - **Subscription Liveness Query Guard**: `isRuleActive`, `getActiveRuleCount`, `getActiveRuleIds`, and `getActiveRules` check both `entry.status !== 'error'` and `!entry.subscription.closed`, safely pruning any closed subscriptions on read.
   - **Mongoose Document & Prototype Safety**:
     - Normalizes incoming Mongoose `Rule` models via `.toObject()` on root documents, subdocument arrays (`nodes`, `edges`), and `scope`.

2. **Automated Unit & Integration Test Suite (`server/tests/liveRuleRegistry.test.js`)**:
   - Developed comprehensive test suite containing 87 assertions across 17 test scenarios:
     - Test 1: Activating a valid rule and verifying registry state and summary (10 assertions).
     - Test 2: Receiving telemetry through active rule, scaling temperature with math node, evaluating action threshold, triggering `onAlert` (13 assertions).
     - Test 3: DeviceId scope matching and filtering (2 assertions).
     - Test 4: DeviceType scope matching and filtering (2 assertions).
     - Test 5: Location scope matching and filtering (2 assertions).
     - Test 6: "all" scope wildcard behavior across disparate records (1 assertion).
     - Test 7: Non-matching telemetry rejection across multiple dimensions (2 assertions).
     - Test 8: Duplicate activation prevention without duplicate subscriptions (4 assertions).
     - Test 9: Deactivation stops rule execution and cleans up map (6 assertions).
     - Test 10: Reactivation after deactivation restores telemetry processing (4 assertions).
     - Test 11: Error isolation across rules and central stream survival (4 assertions).
     - Test 12: Rejection of invalid graphs (null, missing graphId, bad types, cycles, orphans) (6 assertions).
     - Test 13: Subscription cleanup and `clearRegistry` teardown (5 assertions).
     - Test 14: Compatibility with Mongoose Rule document normalization (3 assertions).
     - Test 15: Pipeline error lifecycle, identity-safe de-registration, and clean reactivation (A–H) (13 assertions).
     - Test 16: Throwing `onError` callback isolation protecting registry and peer rules (I) (3 assertions).
     - Test 17: Identity-safe cleanup prevention against newer subscription (J) (7 assertions).

### 2. Comprehensive Verification Results

| Test Suite | Command | Scope | Assertions | Status |
| :--- | :--- | :--- | :---: | :---: |
| **Live Rule Registry** | `node tests/liveRuleRegistry.test.js` | Subscription lifecycle, scoping, duplicate guards, identity-safe cleanup, reactivation | 87 | **PASSED** |
| **Rule Model & Persistence** | `node tests/ruleModel.test.js` | Schema validation, enums, edges, cycles, unique index, scoping, timestamps, deactivation | 33 | **PASSED** |
| **Graph Compiler & Operators** | `node tests/graphCompiler.test.js` | Validation, topological sort, cycle detection, fan-in/fan-out, numeric guards, E2E pipeline | 60 | **PASSED** |
| **Reactive Telemetry Stream** | `node tests/telemetryStream.test.js` | Subject encapsulation, FIFO order, guards, multicasting, teardown, resilience, normalization | 31 | **PASSED** |
| **REST Telemetry & RxJS** | `node tests/telemetry.test.js` | HTTP ingestion, Mongoose persistence, stream emission, plain object spread verification | 34 | **PASSED** |
| **Socket.IO Integration** | `node tests/socket.test.js` | WebSocket lifecycle, validation, ack, multi-client broadcast, DB persistence, stream check | 29 | **PASSED** |
| **Total Assertions** | | | **274** | **100% Pass (0 Failures)** |
| **Code Style & Whitespace** | `git diff --check` | Working tree whitespace and formatting audit | 0 warnings | **CLEAN** |

### 3. Preserved Architecture & Strict Boundaries
- **Express 5 & Mongoose 9**: Zero modifications to framework configuration, middleware, or database models.
- **Central Telemetry Stream**: `telemetryStream.service.js` remains unmodified; `liveRuleRegistry.service.js` consumes `getTelemetryStream()` cleanly as a read-only Observable.
- **No Premature Additions**: No alert dispatchers or startup hydration introduced.
- **Zero New Dependencies**: `package.json` untouched.

---

# Milestone: Phase 3 — Milestone 2, Task 2: Rule CRUD API & Lifecycle Hardening
**Date**: 28 November 2026
**Author**: Kajal Singh — Backend & Database Engineer
**Branch**: `kajal-backend`

### 1. Work Completed

1. **Rule Controller (`server/src/controllers/rule.controller.js`)**:
   - Implemented 7 production-grade controller handlers:
     - `createRule (POST /api/rules)`: Creates new visual rules defaulting strictly to `active: false`. Executes document-level `.save()`, enforcing Kahn's topological sort and cycle detection via Mongoose `pre('validate')`. Returns HTTP 201 on success, HTTP 400 on schema/topological validation errors, and HTTP 409 on duplicate `graphId` index collisions.
     - `getAllRules (GET /api/rules)`: Queries rules with optional filtering (`?active=true|false`, `?deviceId=...`, `?location=...`), enriching each record with live in-memory registry status (`isLive: boolean`) and execution metrics (`runtime`).
     - `getRuleByGraphId (GET /api/rules/:graphId)`: Retrieves single rule by business key, attaching live registry stats if running. Returns HTTP 404 if not found.
     - `updateRule (PUT /api/rules/:graphId)`: Strictly protects active rules against concurrent definition changes, rejecting edits with HTTP 409 Conflict (`Deactivate the rule before editing its definition`). Enforces immutability of `graphId` and protects internal MongoDB fields (`_id`, `createdAt`, `updatedAt`). Mutates document and calls `.save()` to guarantee cycle and topology re-validation.
     - `activateRuleHandler (PATCH /api/rules/:graphId/activate)`: Prevents duplicate subscriptions (HTTP 409). Compiles graph and attaches to central RxJS telemetry stream. Employs a compensating transaction: if MongoDB active status persistence fails, the in-memory subscription is automatically rolled back (`deactivateRule`), eliminating ghost subscriptions.
     - `deactivateRuleHandler (PATCH /api/rules/:graphId/deactivate)`: Idempotently unsubscribes rule from live stream and updates MongoDB `active = false`. Re-aligns in-memory state if database write fails.
     - `deleteRule (DELETE /api/rules/:graphId)`: Guarantees teardown of active stream subscriptions before dropping rule document from MongoDB, preventing subscription leaks.

2. **Lifecycle Hardening & Security Audit Fixes (Senior Reviewer Audit)**:
   - **API Error Information Disclosure Mitigation (CWE-209)**:
     - Sanitized `deactivateRuleHandler` and `deleteRule` HTTP responses.
     - Raw error messages (`dbError.message`, `deleteError.message`, `compensationError.message`), MongoDB replica set connection strings, cluster IPs, driver errors, and internal stack traces are strictly omitted from public HTTP responses.
     - Detailed diagnostic traces are logged exclusively to server-side stderr (`console.error`).
     - Public responses return safe, sanitized domain boolean flags (`details: { subscriptionRestored: boolean, compensationFailed?: true }`).
   - **Deactivation Response Accuracy**:
     - Corrected message ternary logic: when `wasLiveInRegistry` was `false` and database `.save()` throws, the controller accurately returns `message: 'Failed to update rule deactivation state in database.'` and `subscriptionRestored: false`. It never falsely claims that a subscription was restored.
   - **Deletion Response Accuracy**:
     - Corrected delete failure message logic: when an inactive rule fails deletion, the response returns `message: 'Failed to delete rule from database.'` without falsely reporting active subscription restoration.
   - **Ghost Subscription Risk Mitigation on Ambiguous Deletion**:
     - In `deleteRule` failure handling, if MongoDB `deleteOne()` throws (e.g. network socket timeout on write acknowledgement), the controller verifies document existence using `await Rule.exists({ graphId })` prior to attempting subscription restoration.
     - If the document was actually removed from the database despite the acknowledgement error, subscription restoration is bypassed, preventing orphaned in-memory ghost subscriptions that cannot be retrieved or deleted.
     - If `Rule.exists()` itself throws an error, blind restoration is refused to prevent ghost subscriptions, and the failure is logged at `CRITICAL` severity with `compensationFailed: true` returned.

3. **Rule Routes (`server/src/routes/rule.routes.js`)**:
   - Mounted 7 REST endpoints matching standard HTTP methods and resource conventions.
   - Wired into server entry point [`server/server.js`](file:///D:/NexusFlow/server/server.js) at `/api/rules`.

4. **Lifecycle Architecture & Separation of Concerns**:
   - **Dual-State Model**: MongoDB's `active` document property and the in-memory `LiveRuleRegistry` subscription map are decoupled and managed as distinct states.
   - **Startup Hydration Scope**: Startup hydration (re-activating stored rules upon application boot) is explicitly deferred to Task 3 / Follow-up integration to keep Milestone 2 Task 2 focused on CRUD and reactive stream lifecycle contracts.

5. **Automated Integration Test Suite (`server/tests/ruleCrud.test.js`)**:
   - Expanded end-to-end integration test suite containing 141 assertions across 26 scenarios:
     - Test 1: Successful rule creation with default `active: false` (7 assertions).
     - Test 2: Duplicate `graphId` rejection with HTTP 409 (3 assertions).
     - Test 3: Invalid graph, cyclic graph ($A \to B \to A$), bad node types, and orphaned edge rejection (4 assertions).
     - Test 4: Retrieve all rules with query filtering and `isLive` flag (6 assertions).
     - Test 5: Retrieve single rule and handle nonexistent `graphId` (4 assertions).
     - Test 6: Update inactive rule, verify `graphId` immutability and cycle rejection (6 assertions).
     - Test 7: Rule activation, live stream attachment, and DB state synchronization (7 assertions).
     - Test 8: Duplicate activation prevention with HTTP 409 (3 assertions).
     - Test 9: Active rule update rejection with HTTP 409 (3 assertions).
     - Test 10: Real-time telemetry execution through API-activated rule (3 assertions).
     - Test 11: Activation persistence failure and automatic in-memory subscription rollback (4 assertions).
     - Test 12: Idempotent rule deactivation and telemetry cutoff (6 assertions).
     - Test 13: Concurrent activation attempts race protection (2 assertions).
     - Test 14: Safe deletion of active rule with subscription cleanup (6 assertions).
     - Test 15: Deleting nonexistent rule returns HTTP 404 (1 assertion).
     - Test 16: Deactivation failure with successful subscription restoration compensation (7 assertions).
     - Test 17: Deactivation failure with failed compensation (non-swallowed error, CWE-209 safe) (7 assertions).
     - Test 18: Active-rule delete failure with subscription restoration compensation (6 assertions).
     - Test 19: Deactivation failure for an already inactive rule (5 assertions).
     - Test 20: Deletion failure for an inactive rule (5 assertions).
     - Test 21: Ghost subscription mitigation when document was actually deleted despite write timeout (4 assertions).
     - Test 22: Blind restoration refused when `Rule.exists()` throws during delete failure compensation (5 assertions).
     - Test 23: CWE-209 Information Disclosure Verification (no leaked Mongo errors, IPs, or stack traces) (8 assertions).
     - Test 24: Deactivation failure where `activateRule()` returns false during compensation (6 assertions).
     - Test 25: Active-rule delete failure where `activateRule()` throws during compensation (6 assertions).
     - Test 26: Active-rule delete failure where `activateRule()` returns false during compensation (6 assertions).

### 2. Comprehensive Verification Results

| Test Suite | Command | Scope | Assertions | Status |
| :--- | :--- | :--- | :---: | :---: |
| **Rule CRUD & Lifecycle** | `node tests/ruleCrud.test.js` | 7 endpoints, cycle rejection, active guards, rollbacks, compensation, CWE-209, ghost rule checks | 141 | **PASSED** |
| **Live Rule Registry** | `node tests/liveRuleRegistry.test.js` | Subscription lifecycle, scoping, duplicate guards, identity-safe cleanup | 87 | **PASSED** |
| **Rule Model & Persistence** | `node tests/ruleModel.test.js` | Schema validation, enums, edges, cycles, unique index, scoping, timestamps | 33 | **PASSED** |
| **Graph Compiler & Operators** | `node tests/graphCompiler.test.js` | Validation, topological sort, cycle detection, fan-in/fan-out, numeric guards | 60 | **PASSED** |
| **Reactive Telemetry Stream** | `node tests/telemetryStream.test.js` | Subject encapsulation, FIFO order, guards, multicasting, teardown, normalization | 31 | **PASSED** |
| **REST Telemetry & RxJS** | `node tests/telemetry.test.js` | HTTP ingestion, Mongoose persistence, stream emission, plain object spread | 34 | **PASSED** |
| **Socket.IO Integration** | `node tests/socket.test.js` | WebSocket lifecycle, validation, ack, multi-client broadcast, DB persistence | 29 | **PASSED** |
| **Total Project Assertions** | | | **415** | **100% Pass (0 Failures)** |
| **Code Style & Whitespace** | `git diff --check` | Working tree whitespace and formatting audit | 0 warnings | **CLEAN** |

### 3. Preserved Architecture & Strict Boundaries
- **Zero Package Changes**: `package.json` untouched.
- **Model & Registry Stability**: No modifications required in `rule.model.js` or `liveRuleRegistry.service.js`.
- **Startup Hydration Deferred**: Explicitly identified as a subsequent task.
- **Production Hardened**: Full compliance with CWE-209, ghost subscription prevention, and distributed write failure resilience.

---

## Phase 3, Milestone 2, Task 3: Startup Rule Hydration & Production Hardening

### 1. Architectural Overview & Deliverables

1. **Hydration Service (`server/src/services/ruleHydration.service.js`)**:
   - Queries all persisted active rules on startup via `Rule.find({ active: true }).sort({ createdAt: 1 })`.
   - **Database Failure Policy**: If the initial MongoDB query fails, `hydrateRules()` rejects immediately with the original database error, halting server startup and preventing the server from accepting incoming traffic with an incomplete/unhydrated rule state.
   - **Deterministic Sequential Activation**: Processes rules in deterministic ascending order based on `createdAt`.
   - **Idempotency**: Inspects `liveRuleRegistry.isRuleActive(graphId)` prior to activation and cleanly skips rules already active in memory without duplicate subscription overhead.
   - **Actual State Verification**: Validates post-activation registry state directly through `liveRuleRegistry.isRuleActive(graphId)` and return confirmation, refusing to count activations as successful merely because `activateRule()` did not throw.
   - **Fault Isolation**: Wraps individual rule activations in `try/catch`. Corrupted or topologically invalid rules log descriptive errors and increment `failed`, but do NOT crash server startup or halt subsequent valid rules.
   - **State Preservation**: Persisted MongoDB documents and their `active` flags are strictly preserved and never mutated during hydration failures.
   - **Structured Telemetry Summary**: Returns `{ totalFound, activated, skipped, failed, durationMs }` providing structured operational metrics.

2. **Server Startup & Lifecycle Integration (`server/server.js`)**:
   - **Deterministic Startup Sequence**: Sequence updated to `connectDB()` $\to$ `hydrateRules()` $\to$ `http.createServer(app)` $\to$ `initializeSocket(server)` $\to$ `server.listen()`.
   - Incoming traffic (HTTP REST requests and Socket.IO real-time streams) is only accepted after all persisted active rules have been restored to memory, eliminating startup race conditions.
   - **Graceful Shutdown Cleanup**: Enhanced `gracefulShutdown(signal)` to invoke `liveRuleRegistry.clearRegistry()` inside a resilient `try/catch` block before closing Socket.IO connections and the HTTP server, ensuring all RxJS subscriptions are cleanly torn down.

3. **Automated Integration Test Suite (`server/tests/ruleHydration.test.js`)**:
   - Comprehensive test suite containing 84 assertions across 12 operational scenarios:
     - Scenario 1: Empty database returns zero counts and clean registry (6 assertions).
     - Scenario 2: Single active rule restoration with metadata preservation (8 assertions).
     - Scenario 3: Multiple active rules sequential hydration in creation order (8 assertions).
     - Scenario 4: Inactive rules ignored (`active: false` excluded from registry) (9 assertions).
     - Scenario 5: Scope filtering preserved through live telemetry evaluation (7 assertions).
     - Scenario 6: Fault isolation — corrupted rule document inserted via raw MongoDB driver fails gracefully without blocking valid rules or mutating database state (10 assertions).
     - Scenario 7: Idempotency — back-to-back hydration calls skip already active rules without duplication (9 assertions).
     - Scenario 8: Live telemetry execution through hydrated rule with arithmetic scaling and alert triggering (7 assertions).
     - Scenario 9: Initial database query failure causes hydration rejection and preserves clean registry (3 assertions).
     - Scenario 10: Activation returning `false` / non-active result flagged as failure (5 assertions).
     - Scenario 11: Activation throwing unexpected exception isolated without interrupting remaining rules (6 assertions).
     - Scenario 12: Graceful shutdown simulation with `clearRegistry()` unregistering all subscriptions (6 assertions).
     - Scenario 13: Active rule with missing or empty graphId explicitly rejected as failure, peer rules continue, DB unmutated (13 assertions).

### 2. Comprehensive Verification Results (All 8 Test Suites)

| Test Suite | Command | Scope | Assertions | Status |
| :--- | :--- | :--- | :---: | :---: |
| **Startup Rule Hydration** | `node tests/ruleHydration.test.js` | Startup restore, idempotency, fault isolation, scope filtering, query failure, missing graphId | 97 | **PASSED** |
| **Rule CRUD & Lifecycle** | `node tests/ruleCrud.test.js` | 7 endpoints, cycle rejection, active guards, rollbacks, compensation, CWE-209 | 141 | **PASSED** |
| **Live Rule Registry** | `node tests/liveRuleRegistry.test.js` | Subscription lifecycle, scoping, duplicate guards, identity-safe cleanup | 87 | **PASSED** |
| **Rule Model & Persistence** | `node tests/ruleModel.test.js` | Schema validation, enums, edges, cycles, unique index, scoping, timestamps | 33 | **PASSED** |
| **Graph Compiler & Operators** | `node tests/graphCompiler.test.js` | Validation, topological sort, cycle detection, fan-in/fan-out, numeric guards | 60 | **PASSED** |
| **Reactive Telemetry Stream** | `node tests/telemetryStream.test.js` | Subject encapsulation, FIFO order, guards, multicasting, teardown, normalization | 31 | **PASSED** |
| **REST Telemetry & RxJS** | `node tests/telemetry.test.js` | HTTP ingestion, Mongoose persistence, stream emission, plain object spread | 34 | **PASSED** |
| **Socket.IO Integration** | `node tests/socket.test.js` | WebSocket lifecycle, validation, ack, multi-client broadcast, DB persistence | 29 | **PASSED** |
| **Total Project Assertions** | `npm test` | All 8 suites executed sequentially via unified npm script | **512** | **100% Pass (0 Failures)** |
| **Code Style & Whitespace** | `git diff --check` | Working tree whitespace and formatting audit | 0 warnings | **CLEAN** |

### 3. Preserved Architecture & Strict Boundaries
- **No External Dependencies**: Zero dependencies added to `package.json`; only standard test execution scripts updated.
- **Model Stability**: Mongoose schema and hooks in `rule.model.js` completely unchanged.
- **Controller Contracts Preserved**: All 7 CRUD endpoints retain existing contracts and error-sanitization guards.
- **Unstaged Working Tree**: No files staged or committed; ready for Senior Engineer review.

---

## Day 5 (Phase 5) — Visual Rule Builder Using React Flow

| Metadata | Details |
| :--- | :--- |
| **Activity** | React Flow Visual Rule Editor, Node Configuration, Graph Validation & Backend Rule API Integration |
| **Branch** | `kajal-backend` |
| **Commit** | Included in `c2aaa87` (`feat: complete visual rule builder and real-time updates`) |
| **Status** | Completed & Verified |

### Completed Work
- Installed `@xyflow/react` (`^13.1.0`) in `client/` and added `Rules` navigation to `client/src/components/Layout.jsx` while preserving `Overview`, `Telemetry`, and `Alerts`.
- Created [client/src/utils/ruleGraph.js](file:///d:/NexusFlow/client/src/utils/ruleGraph.js) matching backend `nodeOperators.js`, `graphCompiler.js`, `rule.model.js`, and `shared/graph-schema.json` (`source`, `math`, `filter`, `action`), including DAG/cycle validation and React Flow ↔ backend mapping.
- Created reusable visual builder components under `client/src/components/rules/` (`NodePalette.jsx`, `RuleFlowCanvas.jsx`, `RuleFlowNode.jsx`, `NodeConfigPanel.jsx`) and the `RulesPage.jsx` workspace.
- Connected `client/src/services/api.js` to all 7 `/api/rules` REST endpoints (`POST`, `GET`, `GET/:graphId`, `PUT/:graphId`, `PATCH/:graphId/activate`, `PATCH/:graphId/deactivate`, `DELETE/:graphId`).
- Verified drag-and-drop node creation, connections, configuration validation, rule CRUD, activate/deactivate lifecycle, deletion, and live telemetry alert generation through a visually authored rule.

---

## Day 6 — Stabilization, Bundle Optimization & Real-Time Rule Updates

| Metadata | Details |
| :--- | :--- |
| **Activity** | Frontend Lazy Loading, Socket.IO `rule:executed` / `rule:status` Live Sync, UI Polish & E2E Verification |
| **Branch** | `kajal-backend` |
| **Commit** | Included in `c2aaa87` (`feat: complete visual rule builder and real-time updates`) |
| **Status** | Completed & Verified |

### Completed Work
- Converted `RulesPage` in `client/src/App.jsx` to `React.lazy()` + `Suspense`, splitting React Flow into an on-demand async chunk (`RulesPage-*.js` ~299 kB, `RulesPage-*.css` ~15 kB) and reducing the initial bundle to ~315 kB with zero Vite size warnings.
- Added `emitRuleExecution` (`rule:executed`) and `emitRuleStatus` (`rule:status`) in `server/src/services/socketManager.js`, wired `onResult` in `liveRuleRegistry.service.js` / `alert.service.js`, and emitted lifecycle status events from `rule.controller.js`.
- Updated `client/src/hooks/useSocket.js`, `client/src/App.jsx`, and `client/src/pages/RulesPage.jsx` to update `executionCount`, `alertCount`, and `active`/`isLive` status in real time without polling.
- Repositioned the compact React Flow `MiniMap` (`128x84`, `position="top-right"`) and wrapped Saved Visual Rules table actions so delete `Confirm`/`Cancel` buttons remain visible without horizontal clipping.

---

## Day 7 — Testing, Bug Fixing & Documentation

| Metadata | Details |
| :--- | :--- |
| **Activity** | Fix `phase1Stabilization.test.js`, Add Socket.IO & Vitest Tests, Add `ErrorBoundary`, Write Root `README.md` & Update Docs |
| **Branch** | `kajal-backend` |
| **Status** | Completed & Verified |

### Completed Work
- **Critical Test Fix (`server/tests/phase1Stabilization.test.js`)**: Added `Alert.init` and `NotificationLog.init` stubs (restored in `try/finally`) in Test 6 (`initDb.js`) so the test no longer exits early and executes all 31 assertions with proper pass/fail reporting.
- **Socket.IO Rule Event Tests (`server/tests/ruleSocketEvents.test.js`)**: Added 47-assertion integration suite covering `rule:status` (`created`, `updated`, `activated`, `deactivated`, `deleted`), `rule:executed` (`executionCount`, `alertCount`, `alertTriggered`), post-deactivation silence, and uninitialized IO guards; added to `server/package.json` `test` and `test:rules` scripts.
- **Frontend Unit Tests (`client/src/utils/ruleGraph.test.js`)**: Installed Vitest and added 10 unit tests covering graph validation, duplicate node IDs, invalid connections, cycle detection, Source/Action constraints, config validation, and bidirectional React Flow ↔ backend mapping.
- **React ErrorBoundary (`client/src/components/ErrorBoundary.jsx`)**: Integrated error boundary around page views and the lazy-loaded `RulesPage` in `client/src/App.jsx` with retry and return-to-overview controls.
- **Documentation**: Created root [README.md](file:///d:/NexusFlow/README.md) and updated [server/README.md](file:///d:/NexusFlow/server/README.md) and [06_PROGRESS_LOG.md](file:///d:/NexusFlow/docs/context/06_PROGRESS_LOG.md) to reflect actual implementation across Phases 1–5 and Days 5–7.

---

## Final Stabilization, Security Hardening & Full-Stack Verification (14 December 2026)

| Metadata | Details |
| :--- | :--- |
| **Activity** | Repository Audit, Security Hardening, Integration Fixes, Expanded Test Coverage & Real Full-Stack Verification |
| **Branch** | `kajal-backend` |
| **Status** | Completed & Verified |

### Completed Work
1. **Security Hardening & Dependency Audit**:
   - Applied `npm audit fix` across `server/` and `client/`, eliminating all production vulnerabilities (`0` production vulnerabilities in `server/` and `client/`).
   - Added `server/src/middleware/security.js` providing OWASP HTTP security headers (`nosniff`, `DENY`, `Referrer-Policy`, `CSP`, `Permissions-Policy`, `X-Powered-By` disabled), bounded fixed-window rate limiting (`RATE_LIMIT_*`), and optional constant-time API key auth (`API_KEY` / `VITE_API_KEY`) for REST and Socket.IO handshakes.
   - Enhanced `webhookNotifier.service.js` with SSRF blocking for cloud metadata (`169.254.169.254`, `metadata.google.internal`), private/loopback IP ranges, embedded URL credentials, and HTTP redirects (`redirect: 'error'`).
   - Hardened CWE-209 error sanitization in `errorHandler.js` (5xx production messages) and `socketManager.js`, plus multi-origin `CLIENT_URL` CORS parsing and controller query/body type checks (`rule.controller.js`, `telemetry.controller.js`, `alert.controller.js`).
2. **Frontend & Integration Improvements**:
   - Fixed React 19 `StrictMode` double-increment of alert badge counts in `client/src/App.jsx` (`seenAlertIdsRef` outside `setAlerts` updater).
   - Synced `RulesPage.jsx` with external `rule:status` (`created`, `updated`, `deleted`) events, eliminated loading-spinner flicker on live `AlertsPage.jsx` updates, added Pressure/Vibration range filters in `TelemetryPage.jsx`, and added pending-edit hints in `NodeConfigPanel.jsx`.
3. **Expanded Automated Tests & Benchmarks**:
   - Added `server/tests/security.test.js` (41 assertions) and `server/tests/e2eRecovery.test.js` (24 assertions covering real `server.js` child-process boot, concurrent rule execution, REST + Socket.IO ingestion, alert lifecycle, and actual process restart rule hydration). Total backend suite: **15 suites, 753 assertions passed, 0 failed**.
   - Added `client/src/utils/formatters.test.js`, `client/src/services/api.test.js`, and `client/src/components/components.test.jsx`. Total frontend Vitest suite: **4 files, 22 tests passed, 0 failed**.
   - Verified `server/scripts/loadTest.js` throughput: **50,425 writes/sec** (direct mode) and **11,244 writes/sec** (RxJS buffered mode) with `0.00%` error rate.
4. **Live Full-Stack Browser + Backend + MongoDB Verification**:
   - Executed complete 20-step workflow against live `server.js` (`localhost:5000`), Vite frontend (`localhost:3000`), and MongoDB (`localhost:27017`): visual rule creation (`Source -> Filter -> Action`), save/reload persistence, activation, REST & Socket.IO telemetry, live execution counters, alert persistence, alert acknowledge/resolve, backend restart hydration, deactivation, and deletion.

---

## Phase 1 Checkpoints 1 & 2 — Backend Auth/RBAC & Frontend Auth Integration (16 December 2026)

| Metadata | Details |
| :--- | :--- |
| **Activity** | Checkpoint 1 (Backend Auth, RBAC & Device-Scoped Keys) + Checkpoint 2 (Frontend Auth, Protected Routes & Admin UI) |
| **Branch** | `kajal-backend` |
| **Status** | Completed & Verified |

### Completed Work
1. **Checkpoint 1 — Backend Authentication, RBAC & Device-Scoped API Keys (`1a6ad60`)**:
   - Added `User` (`admin`, `operator`, `viewer`, salted `scrypt` hashes) and `DeviceKey` (SHA-256 `keyHash`, `deviceId`/`deviceType`/`location` scope) models in `server/src/models/`.
   - Implemented `auth.service.js`, `auth.controller.js`, `user.controller.js`, `deviceKey.controller.js`, and routes `/api/auth`, `/api/users`, `/api/device-keys`.
   - Enforced production startup `JWT_SECRET` (`>= 32` chars) validation (`validateProductionEnv()`), mandatory `authRequired=true` in `production`, header-over-cookie credential precedence, Socket.IO `'dashboard'` room isolation from `deviceKey` sockets, and non-destructive `bootstrapAdminUser()`.
   - Verified with `server/tests/authAndRbac.test.js` (51 assertions) and full 16-suite backend regression (**804 assertions passed, 0 failed**).
2. **Checkpoint 2 — Frontend Authentication & RBAC UI Integration**:
   - Removed `VITE_API_KEY` from `client/.env.example`, `client/src/config/env.js`, `client/src/services/api.js`, and `client/src/hooks/useSocket.js`.
   - Configured `fetch` requests with `credentials: 'include'` and centralized HTTP `401` (session expiration) / `403` (permission denied) handling.
   - Added `client/src/utils/permissions.js`, `client/src/utils/dashboardSession.js`, `client/src/context/AuthContext.jsx` (restores session via `GET /api/auth/me` with `AbortController` + monotonic request sequencing and fail-closed defaults, without storing secrets in `localStorage`), `LoginPage.jsx`, `UsersPage.jsx` (admin-only), and `DeviceKeysPage.jsx` (admin-only with one-time key reveal).
   - Protected routes, cleared cached dashboard state on HTTP `401`/logout/user-switch (`clearTrackedDashboardState`), gated UI controls across `App.jsx`, `Layout.jsx`, `RulesPage.jsx`, and `AlertsPage.jsx`, and updated `useSocket` with silent session re-verification and bounded reconnect/Unauthorized handling.
   - Added/updated Vitest suites (`permissions.test.js`, `api.test.js`, `components.test.jsx`, `AuthContext.test.jsx`, `useSocket.test.js`, `dashboardSession.test.js`): **8 test files, 48 tests passed, 0 failed**; Vite production build succeeded (`0` warnings, zero `VITE_API_KEY` or `localStorage` references in `dist/`).
   - Re-verified full 16-suite backend regression (**804 assertions passed, 0 failed**).

### Remaining Phase 1 / Production Items
- Express `trust proxy` configuration, `CLIENT_URL`/`MONGODB_URI` production env validation, Socket.IO per-socket rate limiting, alert cooldown/duplicate suppression, multi-action fan-out deduplication/execution counting, frontend-backend rule validation parity, runtime rule error DB sync, and Docker/Compose/Nginx deployment configurations remain scheduled for upcoming Phase 1 checkpoints.

---

## Phase 1 Checkpoint 3 — Admin UX Improvements & Interactive Frontend Testing (17 December 2026)

| Metadata | Details |
| :--- | :--- |
| **Activity** | Checkpoint 3 (Admin Password Reset UI, Device Key Clipboard Fallback & Interactive RTL/jsdom Tests) |
| **Branch** | `kajal-backend` |
| **Base Commit** | `5a5c936` |
| **Status** | Completed & Verified |

### Completed Work
1. **Admin Password Reset UI (`client/src/pages/UsersPage.jsx`)**:
   - Reused existing backend `PATCH /api/users/:id` (`user.controller.js`) password update support (scrypt hashing, admin-only RBAC).
   - Added a **"Reset Password"** action per user row opening a **Reset User Password** modal dialog with new password + confirmation inputs (`autoComplete="new-password"`).
   - Added client-side validation requiring non-empty matching passwords (`8–128` characters), clear success/error feedback banners, and immediate clearing of transient form state on close/cancel/submit/unmount (never persisted to browser storage or logged).
   - Added in-component RBAC guard rendering `Access Forbidden (403)` without triggering `/api/users` calls if mounted without admin permissions.
2. **Device API Key Clipboard Error Handling (`client/src/pages/DeviceKeysPage.jsx`, `client/src/index.css`)**:
   - Replaced bare `copied` toggle with explicit `copyState` feedback (`status` success banner on copy, descriptive error alerts for `NotAllowedError`/permission denial vs. unavailable `navigator.clipboard`).
   - Added read-only selectable key input (`secretInputRef`), automatic text selection on copy failure, and an explicit **Select Key** manual-copy fallback while preserving one-time memory-only secret visibility and dismiss/unmount cleanup.
   - Added in-component RBAC guard rendering `Access Forbidden (403)` for non-admin sessions without invoking `/api/device-keys`.
3. **Interactive Frontend Testing (`client/package.json`, `client/src/App.dom.test.jsx`, `client/src/pages/adminPages.dom.test.jsx`)**:
   - Installed devDependencies `@testing-library/react`, `@testing-library/jest-dom`, `@testing-library/user-event`, and `jsdom`.
   - Added 11 interactive DOM tests across 2 new `jsdom` suites covering full authentication lifecycles (`GET /api/auth/me` restore, login success/error, logout, 401 expiry), RBAC views/restrictions (`admin`, `operator`, `viewer`, `device`), password reset validation/success/failure, device key creation/one-time reveal/dismiss/clipboard success & failures, stale async `/api/auth/me` race on logout, cross-user dashboard data cleanup, and transient Socket.IO `Unauthorized` handling.

### Verification Commands & Results
- **Frontend Tests (`cd client; npm.cmd test`)**: **10 test files, 59 tests passed, 0 failed**.
- **Frontend Production Build (`cd client; npm.cmd run build`)**: **Passed** (`1706` modules transformed, zero `VITE_API_KEY`, `X-API-Key`, `localStorage`, or `sessionStorage` secret leaks in `dist/` or `src/`).
- **Backend Tests (`cd server; npm.cmd test`)**: **16 suites, 804 assertions passed, 0 failed**.

### Known Limitations & Remaining Tasks
- Full real-browser Playwright E2E tests (Phase 3 P2) and ESLint/Prettier config (Phase 3 P2) are not yet added.
- Phase 1 remaining P0 infrastructure/engine hardening (`trust proxy`, full production env validation, Socket.IO event rate limiting, alert cooldown/duplicate suppression, multi-action fan-out deduplication/execution counting, rule validation parity, runtime rule error DB sync, Docker/Compose/Nginx) remains pending for upcoming checkpoints.

---

## Phase 1 Checkpoint 4 — Backend Security & Reliability Hardening (18 December 2026)

| Metadata | Details |
| :--- | :--- |
| **Activity** | Checkpoint 4 (Env Validation, Express Trust Proxy, Socket.IO Rate Limiting, Alert Cooldowns, Fan-Out Dedup, Validation Parity, Runtime Error DB Sync) |
| **Branch** | `kajal-backend` |
| **Base Commit** | `62d6610` |
| **Status** | Completed & Verified |

### Completed Work
1. **Production Environment Validation (`server/src/config/env.js`, `server/.env.example`)**:
   - Expanded `validateProductionEnv()` to enforce strong non-placeholder `JWT_SECRET` (`>= 32` chars, entropy & placeholder checks), valid `MONGODB_URI`, valid non-wildcard `CLIENT_URL`, forbidden `AUTH_REQUIRED=false`, forbidden `ALERT_WEBHOOK_ALLOW_PRIVATE=true`, forbidden `COOKIE_SECURE=false` for HTTPS origins, strong optional `API_KEY`, non-default `ADMIN_PASSWORD`, and valid `TRUST_PROXY` without exposing secret values in startup error messages.
2. **Express Trust Proxy Hardening (`server/src/config/env.js`, `server/server.js`, `server/src/middleware/security.js`)**:
   - Added `resolveTrustProxy()` rejecting blanket `true`/`*` while supporting `false`, non-negative hop counts (`1`, `2`), Express named presets (`loopback`, `linklocal`, `uniquelocal`), and valid proxy IP/CIDR lists.
   - Configured `app.set('trust proxy', config.trustProxy)` and restricted `x-forwarded-proto` HTTPS detection inside `securityHeaders` strictly to enabled proxy configs.
3. **Socket.IO Event Rate Limiting (`server/src/services/socketManager.js`)**:
   - Added `createSocketRateLimiter()` enforcing bounded fixed-window limits per socket (`SOCKET_RATE_LIMIT_MAX_EVENTS`) and per client identity/IP across reconnects (`SOCKET_RATE_LIMIT_CLIENT_MAX_EVENTS`), returning structured `RATE_LIMITED` errors on `telemetry:send` and blocking flooding on arbitrary inbound socket events.
4. **Alert Cooldown & Duplicate Suppression (`server/src/services/alert.service.js`, `server/src/models/rule.model.js`)**:
   - Added configurable cooldown suppression (`ALERT_COOLDOWN_MS`, per-rule `rule.cooldownMs`, per-action `config.cooldownMs`) keyed by `(graphId, deviceId, triggeredField)` with atomic synchronous reservation, DB error rollback, strict severity escalation bypass (`info < warning < critical`), and cleanup on deactivation/deletion.
5. **Multi-Action Fan-Out Deduplication & Accurate Execution Counting (`server/src/compiler/graphCompiler.js`, `server/src/services/liveRuleRegistry.service.js`)**:
   - Applied `share()` on multi-outgoing compiler nodes and scoped registry telemetry input, plus bounded per-evaluation deduplication (`seenExecKeys`, `seenAlertKeys`) in `liveRuleRegistry.service.js` so multi-branch fan-out rules increment `executionCount` and `alertCount` (and invoke `onAlert`) once per telemetry record.
6. **Authoritative Rule Validation Parity (`server/src/compiler/graphCompiler.js`, `server/src/compiler/nodeOperators.js`, `server/src/models/rule.model.js`, `client/src/utils/ruleGraph.js`)**:
   - Added `validateRuleDefinition()` in `graphCompiler.js` enforcing source/action requirements, no orphan nodes, no incoming edges on `source`, no self-loops/duplicate edges, strict node configs (`field`, numeric parameters, `severity`, `cooldownMs`), and `graphId` whitespace rejection in `ruleSchema`.
7. **Runtime Rule Error DB Synchronization (`server/src/services/alert.service.js`, `server/src/models/rule.model.js`, `server/src/controllers/rule.controller.js`)**:
   - Added `lastError` and `lastErrorAt` on `Rule`, synced unhandled RxJS pipeline errors in `syncRuleRuntimeError()` (`active: false`, sanitized `lastError`, `lastErrorAt`, `rule:status` `'error'` Socket.IO broadcast) without mutating startup hydration behavior or overwriting synchronous replacements, and cleared error fields on clean update/activation/deactivation.

### Verification Commands & Results
- **Backend P0 Hardening Suite (`cd server; npm.cmd run test:p0`)**: **52 assertions passed, 0 failed**.
- **Full Backend Regression (`cd server; npm.cmd test`)**: **17 suites, 856 assertions passed, 0 failed**.
- **Frontend Tests (`cd client; npm.cmd test`)**: **10 test files, 60 tests passed, 0 failed**.
- **Frontend Production Build (`cd client; npm.cmd run build`)**: **Passed**.

### Remaining Phase 1 / Production Items
- Production Dockerfiles (`server/Dockerfile`, `client/Dockerfile`), Docker Compose (`docker-compose.yml`), and Nginx reverse-proxy configuration (`nginx.conf`, with `TRUST_PROXY=1` documentation) remain for Checkpoint 5 before moving to Phase 2 (P1 Reliability).

---

## Checkpoint 5 — Production Deployment & Docker Infrastructure (19 December 2026)

| Metadata | Details |
| :--- | :--- |
| **Activity** | Checkpoint 5 (Backend/Frontend Dockerfiles, Unprivileged Nginx Reverse Proxy, Docker Compose, Env Template, Proxy-Safe Client Config & Docs) |
| **Branch** | `kajal-backend` |
| **Base Commit** | `1be1816` |
| **Status** | Completed & Verified (Docker Engine build / `nginx -t` pending Docker Desktop startup) |

### Completed Work
1. **Backend Containerization (`server/Dockerfile`, `server/.dockerignore`)**:
   - Multi-stage build using supported Node.js 22 LTS (`node:22-alpine`).
   - Stage 1 (`deps`) runs `npm ci --omit=dev --no-audit --no-fund` and clears npm cache; Stage 2 (`runtime`) copies only production `node_modules`, `package.json`, `package-lock.json`, `server.js`, and `src/` owned by non-root `node` (`USER node`).
   - Added Node.js `HEALTHCHECK` calling `GET http://127.0.0.1:${PORT}/health` (requires HTTP `200`, confirming MongoDB connectivity).
   - `.dockerignore` excludes `.env*`, `node_modules`, `tests`, `scripts`, logs, and VCS metadata.
2. **Frontend Containerization & Unprivileged Nginx Reverse Proxy (`client/Dockerfile`, `client/.dockerignore`, `client/nginx.conf`, `client/src/config/env.js`, `client/src/config/env.test.js`)**:
   - Multi-stage build compiling the React/Vite app with Node.js 22 LTS (`VITE_API_BASE_URL=/`, `VITE_SOCKET_URL=/`) and serving static files from `nginxinc/nginx-unprivileged:1.27-alpine` as non-root `USER nginx` on port `8080`.
   - Updated `client/src/config/env.js` so `VITE_API_BASE_URL=/` resolves to `''` (producing `/api/...` and `/health`) while `VITE_SOCKET_URL=/` resolves to `'/'` (preventing broken `https://` parsing in `socket.io-client` v4) and preserving local dev `http://localhost:5000` defaults. Added `client/src/config/env.test.js` (3 unit tests).
   - Configured `client/nginx.conf` with `server_tokens off`, `client_max_body_size 10m`, gzip compression, immutable `/assets/` caching, `no-cache` SPA `/index.html` fallback, static-response security headers (CSP, `nosniff`, `DENY`, `Referrer-Policy`, `Permissions-Policy`), dotfile blocking, `/nginx-health` liveness endpoint, `/health` proxy, `/api/` reverse proxy, and `/socket.io/` WebSocket + long-polling proxy using `map $http_upgrade $connection_upgrade` and 3600s timeouts.
3. **Docker Compose & Secret-Free Configuration (`docker-compose.yml`, `.env.docker.example`, `.gitignore`)**:
   - Defined `mongo` (`mongo:7`, persistent `mongo_data` volume, `mongosh` ping health check), `backend` (healthy Mongo dependency, `init: true`, `stop_grace_period: 15s`, `TRUST_PROXY=${TRUST_PROXY:-1}`, `AUTH_REQUIRED=true`, `ALERT_WEBHOOK_ALLOW_PRIVATE=false`, Node `/health` health check), and `frontend` (healthy backend dependency, only service publishing `${APP_PORT:-8080}:8080`).
   - Kept `mongo` and `backend` strictly unexposed on the internal `nexusflow-internal` bridge network (outbound egress preserved for configured public webhooks).
   - Hardened containers with `read_only: true`, `/tmp` `tmpfs`, `cap_drop: [ALL]`, `no-new-privileges:true`, and JSON log rotation.
   - Required all secrets/environment values (`MONGO_INITDB_ROOT_USERNAME`, `MONGO_INITDB_ROOT_PASSWORD`, `MONGODB_URI`, `CLIENT_URL`, `JWT_SECRET`) via Compose `:?` interpolation with zero hardcoded credentials. Updated `.gitignore` to track `.env.docker.example` while ignoring real `.env*` files.
4. **Documentation (`README.md`, `server/README.md`, `docs/context/06_PROGRESS_LOG.md`)**:
   - Documented Docker prerequisites, `.env.docker.example` setup, build/start/shutdown commands, persistent `mongo_data` volume behavior, health-check verification, `TRUST_PROXY=1` vs `2` topology, TLS termination requirements, and single-instance limitations.

### Verification Commands & Results
- **Backend Tests (`cd server; npm.cmd test` against isolated temporary `mongod` v9.0 instance)**: **17 suites, 856 assertions passed, 0 failed**.
- **Frontend Tests (`cd client; npm.cmd test`)**: **11 test files, 63 tests passed, 0 failed**.
- **Frontend Production Build (`cd client; npm.cmd run build`)**: **Passed** (default build & `VITE_API_BASE_URL=/ VITE_SOCKET_URL=/` reverse-proxy build; bundle secret scan found zero `VITE_API_KEY`, `X-API-Key`, `localStorage`, or `sessionStorage` leaks).
- **Docker Compose Validation (`docker compose -f docker-compose.yml config --quiet`)**: **Passed (`exit 0`)** with valid synthetic env vars; verified fail-fast rejection (`exit 1`) when required secrets are missing.
- **Nginx & Socket.IO Proxy Static Audit**: Verified balanced braces (`11/11`) and all required WebSocket/forwarding/timeout/security directives in `client/nginx.conf`.
- **Docker Image Build & Live `nginx -t`**: **Not executed** because Docker Desktop's Linux engine daemon (`dockerDesktopLinuxEngine`) was not running and `nginx` is not installed natively on this Windows host.

### Known Limitations & Remaining Items
- TLS termination is not bundled inside `client/nginx.conf`; place a TLS-terminating proxy/load balancer in front of Nginx for internet-facing HTTPS deployments and set `TRUST_PROXY=2`, `CLIENT_URL=https://...`, and `COOKIE_SECURE=true`.
- Run `docker compose up -d --build` and `docker compose exec frontend nginx -t` once Docker Desktop / Docker Engine is started to verify live image builds and end-to-end container startup.

---

## Checkpoint 6 — Docker Deployment Validation & GitHub Actions CI/CD (20 December 2026)

| Metadata | Details |
| :--- | :--- |
| **Activity** | Checkpoint 6 (Docker Config Validation, GitHub Actions CI Workflow, CI Security & Caching, Documentation, Full Verification) |
| **Branch** | `kajal-backend` |
| **Base Commit** | `b388dcb` |
| **Status** | Completed & Verified (live local Docker Engine daemon unavailable) |

### Completed Work
1. **Docker Deployment Configuration Audit & Validation**:
   - Inspected `server/Dockerfile`, `client/Dockerfile`, `docker-compose.yml`, `client/nginx.conf`, `.env.docker.example`, `server/.dockerignore`, and `client/.dockerignore`.
   - Verified `server/src` and `client/src` do not reference `shared/` or files outside their respective Docker build contexts, multi-stage non-root runtime images (`USER node`, `USER nginx`), `read_only: true` + `/tmp` `tmpfs` + `cap_drop: [ALL]` + `no-new-privileges:true`, internal network isolation (`mongo` and `backend` unexposed publicly), persistent `mongo_data` volume, `SIGTERM` graceful shutdown alignment (`stop_grace_period: 15s`, `init: true`), and `client/nginx.conf` WebSocket/REST/health proxy rules (balanced braces `11/11`).
   - Verified `docker compose -f docker-compose.yml config --quiet` passes (`exit 0`) with valid synthetic env vars and fails fast (`exit 1`) reporting all 5 required variables when unset.
   - Confirmed Docker CLI `29.9.2` and Docker Compose `v5.6.1` are installed, while Docker Desktop's Linux engine daemon (`//./pipe/dockerDesktopLinuxEngine`) is not running and `nginx` is not installed natively on this host; live local image builds, container startup, live health checks, live Nginx/Socket.IO proxying, persistent volume tests, and restart tests were therefore not executed locally.
2. **GitHub Actions CI Workflow (`.github/workflows/ci.yml`)**:
   - Configured triggers on pushes to `kajal-backend` and pull requests targeting `main`, with `concurrency` cancellation and minimal read-only permissions (`permissions: contents: read`). No automatic production deployment is configured.
   - Added 4 non-duplicated jobs with explicit timeouts:
     - **Backend Tests (Node 22 + MongoDB 7)** (`timeout-minutes: 15`): `mongo:7` service container with `mongosh` ping health check, npm cache keyed on `server/package-lock.json`, `npm ci --no-audit --no-fund`, and full `npm test` (17 suites).
     - **Frontend Tests & Production Build** (`timeout-minutes: 10`): npm cache keyed on `client/package-lock.json`, `npm ci --no-audit --no-fund`, `npm test`, and reverse-proxy production build (`VITE_API_BASE_URL=/`, `VITE_SOCKET_URL=/`).
     - **Docker Compose & Nginx Validation** (`timeout-minutes: 5`): verifies fail-fast rejection of missing Compose variables, validates `docker-compose.yml` using ephemeral `openssl rand` values (masked via `::add-mask::`, zero hardcoded secrets), and runs `nginx -t` inside `nginxinc/nginx-unprivileged:1.27-alpine` with `--add-host backend:127.0.0.1`.
     - **Docker Image Build (`backend`, `frontend`)** (`timeout-minutes: 15`): matrix Buildx builds (`fail-fast: false`, `push: false`, `load: false`, BuildKit GHA caching) for `server/Dockerfile` and `client/Dockerfile` (with reverse-proxy `build-args`).
3. **CI Security & Quality Controls**:
   - Zero production secrets, zero hardcoded passwords or JWT secrets, minimal `contents: read` permissions, lockfile-enforced `npm ci` installs, and unchanged application auth/RBAC behavior.
   - No repository secrets are required to run `.github/workflows/ci.yml`.
4. **Documentation (`README.md`, `server/README.md`, `docs/context/06_PROGRESS_LOG.md`)**:
   - Documented the GitHub Actions CI workflow, automated coverage, required configuration (none required; optional branch protection checks), Docker validation status, and updated stale `server/README.md` backend suite count (`15` → `17`).

### Verification Commands & Results
- **Backend Tests (`npm.cmd test` against isolated temporary `mongod` v9.0 instance)**: **17 suites, 856 assertions passed, 0 failed** (`exit 0`).
- **Frontend Tests (`cd client; npm.cmd test`)**: **11 test files, 63 tests passed, 0 failed** (`exit 0`).
- **Frontend Production Build (`cd client; VITE_API_BASE_URL=/ VITE_SOCKET_URL=/ npm.cmd run build`)**: **Passed** (`1706` modules transformed, `exit 0`; bundle secret scan found zero `VITE_API_KEY`, `X-API-Key`, `localStorage`, or `sessionStorage` references).
- **CI Workflow YAML Validation (PyYAML)**: **Valid** (`jobs: backend, frontend, docker-compose, docker-build`).
- **Docker Compose Config Validation**: **Passed (`exit 0`)** with synthetic env vars; **fail-fast verified (`exit 1`)** when required env vars are missing.
- **Docker Image Builds & Live Container Checks**: **Not executed locally** because Docker Desktop Linux Engine is not running on this host (automated in GitHub Actions CI on `ubuntu-latest`).

### Known Limitations & Remaining Items
- Start Docker Desktop Linux Engine to execute live local `docker compose up -d --build`, container health checks, live `/api/` and `/socket.io/` proxy checks, `mongo_data` persistence across `down`/`up`, and `docker compose exec frontend nginx -t` (or verify CI execution on GitHub after pushing).
- TLS termination is still external to `client/nginx.conf` (use a TLS-terminating proxy/LB with `TRUST_PROXY=2`, `CLIENT_URL=https://...`, and `COOKIE_SECURE=true`).
- In `docker-compose.yml`, the `mongo` healthcheck uses `db.adminCommand('ping').ok` (exits non-zero when unreachable); wrapping it in `quit(db.adminCommand('ping').ok ? 0 : 1)` would additionally guard against a hypothetical `{ ok: 0 }` response.
- Rate limits and Socket.IO broadcasts remain in-memory per process; multi-replica scaling requires Redis + Socket.IO Redis adapter.

---

## Checkpoint 7 — Docker Compose End-to-End Runtime & Deployment Smoke Testing (22 December 2026)

| Metadata | Details |
| :--- | :--- |
| **Activity** | Checkpoint 7 (Zero-Dependency Docker Compose Runtime Smoke Test Script, GitHub Actions Smoke-Test Job, Security Verification, Documentation & Full Regression) |
| **Branch** | `kajal-backend` |
| **Base Commit** | `d37f24a` |
| **Status** | Implemented; local checks passed; live Docker runtime verification pending GitHub Actions |

### Completed Work
1. **Docker Compose Runtime Smoke Test Script (`scripts/smoke-test-docker.mjs`)**:
   - Implemented a zero-dependency Node.js 22 ESM script runnable both in GitHub Actions and locally (`node scripts/smoke-test-docker.mjs`).
   - Generates ephemeral synthetic credentials at runtime (`crypto.randomBytes`, masked via `::add-mask::` in GitHub Actions), writes them to a temporary `.env` file outside the repo (`os.tmpdir()`, mode `0600` on POSIX/Linux; Windows mode bits alone do not guarantee restrictive ACLs), and passes `--env-file` to every `docker compose` call with an isolated `COMPOSE_PROJECT_NAME`.
   - Verifies with bounded health-check, build, and HTTP/WebSocket timeouts:
     - `docker compose config --quiet` succeeds with ephemeral test values.
     - `docker compose up -d --build` builds and starts `mongo`, `backend`, and `frontend`, and all three reach `running`/`healthy`.
     - Container security posture and isolation: `mongo` (`:27017`) and `backend` (`:5000`) have no published host ports (`docker compose port` empty + `docker inspect` `HostConfig.PortBindings` empty); `backend` (`USER node`) and `frontend` (`USER nginx`) run with non-zero UID, `ReadonlyRootfs=true` (confirmed root write fails), `CapDrop` includes `ALL`, and `no-new-privileges:true`; `mongo` has `no-new-privileges:true`.
     - Frontend via Nginx: `GET /nginx-health` → `200 healthy`, `GET /` → `200` SPA HTML with `nosniff`, `DENY`, `CSP`, and `no-store`, immutable `/assets/*.js` returns `200` with `Cache-Control: immutable`, and `GET /.env` → `403`.
     - Backend health & MongoDB connectivity via Nginx: `GET /health` → `200` (`status: "OK"`, `database.status: "connected"`, `environment: "production"`, `nosniff`, no `X-Powered-By`).
     - REST API proxy, auth & session security: anonymous `GET /api/auth/me` → `authenticated: false, authRequired: true`; anonymous `GET /api/telemetry` → `401`; `POST /api/auth/login` → `200` with `HttpOnly; SameSite=Lax` `nf_auth` cookie; authenticated `GET /api/auth/me`, `POST /api/telemetry` (`201`), `POST /api/rules` (`201`), `PATCH /api/rules/:graphId/activate` (`200`), and `GET /api/rules/:graphId` (`active: true, isLive: true`).
     - Socket.IO proxy through Nginx: Engine.IO HTTP long-polling (`GET /socket.io/?EIO=4&transport=polling` → `200` with `sid`), anonymous WebSocket `Upgrade` (`101` upgraded, Engine.IO `0{...}`, Socket.IO `40` rejected with `44` `Unauthorized`), and authenticated WebSocket `Upgrade` with `nf_auth` cookie (`101` upgraded, Socket.IO `40` accepted with `sid`).
     - Container restarts & MongoDB persistence: verifies `docker compose restart backend frontend` AND full container recreation (`docker compose down --remove-orphans` without `-v`, followed by `docker compose up -d`) recover all services healthy with persisted telemetry reading intact and active rule re-hydrated (`isLive: true`).
     - Log secret scan: verifies none of the generated synthetic credentials, `MONGODB_URI`, or login token appear in `docker compose logs --no-color`, and redacts any sensitive values in failure diagnostics.
     - Best-effort cleanup: the finally block attempts docker compose down -v --remove-orphans --timeout 15 and removes the temporary environment directory. GitHub Actions also provides a label-based fallback cleanup step.
2. **GitHub Actions CI Extension (`.github/workflows/ci.yml`)**:
   - Added `docker-smoke-test` job (`name: Docker Compose Runtime Smoke Test`, `timeout-minutes: 15`, `needs: [docker-compose]`) with isolated `COMPOSE_PROJECT_NAME: nexusflow-smoke-${{ github.run_id }}-${{ github.run_attempt }}` and `SMOKE_APP_PORT: '18080'`.
   - Added an `if: always()` label-based fallback cleanup step (`docker ps/volume/network` filtered by `label=com.docker.compose.project=${COMPOSE_PROJECT_NAME}`) so resources are cleaned up even if a job is cancelled or times out without requiring `:?` Compose env vars.
   - No automatic production deployment was added; `docker-compose.yml`, Dockerfiles, `client/nginx.conf`, auth/RBAC, and container security hardening remain untouched.
3. **Documentation (`README.md`, `server/README.md`, `docs/context/06_PROGRESS_LOG.md`)**:
   - Updated test suite counts (`17` → `18` backend suites, `63` → `70` frontend tests) to match current branch state, documented `scripts/smoke-test-docker.mjs` and the `docker-smoke-test` CI job, and explicitly separated locally verified checks from GitHub Actions checks.

### Verification Commands & Results
- **Locally Verified**:
  - **Backend Tests (`npm.cmd test` against isolated temporary `mongod` v9.0)**: **18 suites, 930 assertions passed, 0 failed** (`exit 0`).
  - **Frontend Tests (`cd client; npm.cmd test`)**: **11 test files, 70 tests passed, 0 failed** (`exit 0`).
  - **Frontend Production Build (`cd client; VITE_API_BASE_URL=/ VITE_SOCKET_URL=/ npm.cmd run build`)**: **Passed** (`1706` modules transformed, `exit 0`; `dist/` secret scan found `0` hits for `VITE_API_KEY`, `X-API-Key`, `localStorage`, or `sessionStorage`).
  - **Smoke Script Syntax (`node --check scripts/smoke-test-docker.mjs`)**: **Passed (`exit 0`)**.
  - **CI Workflow YAML Validation (PyYAML)**: **Valid** (`jobs: backend, frontend, docker-compose, docker-build, docker-smoke-test`, `exit 0`).
  - **Docker Compose Config Validation**: **Passed (`exit 0`)** with synthetic env vars; **fail-fast verified (`exit 1`)** when required env vars are missing.
  - **Whitespace / Formatting (`git diff --check`)**: **Clean (`exit 0`)**.
- **Not Executed Locally (GitHub Actions Checks)**:
  - **Docker Image Builds (`backend`, `frontend`)**, **`nginx -t` inside `nginxinc/nginx-unprivileged:1.27-alpine`**, and **live `docker-smoke-test` execution**: Not executed locally because Docker Desktop Linux Engine (`//./pipe/dockerDesktopLinuxEngine`) is not running on this Windows host (Docker CLI `29.9.2` and Docker Compose `v5.6.1` are installed). These run automatically on `ubuntu-latest` in GitHub Actions upon push to `kajal-backend` or PR to `main`.

### Known Limitations & Remaining Items
- Live execution of `scripts/smoke-test-docker.mjs` has not yet been observed against a running Docker daemon on this host; confirm the first GitHub Actions run of `docker-smoke-test` after pushing (or start Docker Desktop and run `node scripts/smoke-test-docker.mjs` locally).
- Smoke test uses `COOKIE_SECURE=false` against isolated plain-HTTP `http://127.0.0.1:18080` (matching `.env.docker.example` guidance); HTTPS TLS termination and `Secure` cookie transmission over TLS remain external to the Compose stack.
- Socket.IO smoke probe verifies polling handshake, WebSocket `Upgrade`, anonymous auth rejection, and authenticated `CONNECT` ack; it does not send live `telemetry:send` frames over WebSocket inside the Compose test (already covered by `server/tests/socket.test.js` and `e2eRecovery.test.js`).
- Single-instance in-memory rate limiting and Socket.IO broadcasts remain unchanged.

---

## Checkpoint 8 — Bounded Telemetry Backpressure, Atomic Overload Rejection & Safe Transient Retry (22 December 2026)

| Metadata | Details |
| :--- | :--- |
| **Activity** | Checkpoint 8 (Bounded RxJS Batcher Capacity, Atomic `enqueueMany()`, `_id`-Preserving Safe Retry & Reconciliation, Cancellable Shutdown Backoff, HTTP `503` Overload Contract & Regression Tests) |
| **Branch** | `kajal-backend` |
| **Base Commit** | `268fc70` |
| **Status** | Implemented & Verified Locally |

### Completed Work
1. **Configuration (`server/src/config/env.js`, `server/.env.example`, `.env.docker.example`, `docker-compose.yml`)**:
   - Added `TELEMETRY_BATCH_MAX_PENDING` (default `25000`), `TELEMETRY_BATCH_MAX_RETRIES` (default `2`), and `TELEMETRY_BATCH_RETRY_BACKOFF_MS` (default `100`).
2. **Bounded Backpressure, Accounting & Safe Retry (`server/src/services/telemetryBatcher.service.js`)**:
   - Added exact `pendingCount`, `queuedCount`, and `inFlightRecordCount` (`pendingCount + queuedCount`) tracking: records move atomically from `pendingCount` → `queuedCount` in `tap()` when emitted by `buffer(windowClose$)`, and `queuedCount` is released only in `finally` after persistence, retries, reconciliation, and stream publishing complete.
   - Added atomic validation and `maxPending` admission control in `enqueue()` and `enqueueMany()` (throws `code: 'BATCHER_OVERLOADED'`, `statusCode: 503`, `retryAfterSeconds: 1` with zero partial enqueues and increments `rejectedCount`).
   - Preserved caller objects untouched while assigning stable `mongoose.Types.ObjectId()` `_id` values to records without one, keeping identical `_id` across retries.
   - Added `classifyBatchError()` distinguishing `permanent` (never retried), `retry_direct` (pre-commit transient errors), and `ambiguous` (network drops/timeouts/`writeConcernError`/unknown outcomes).
   - Prevented silent duplicates on MongoDB Time-Series collections by reconciling ambiguous write outcomes via `findExistingIdsFn` (default `Telemetry.find({ _id: { $in: ids } }, { _id: 1 }).lean()`) before retrying: already-present `_id`s are marked persisted (`reconciledCount`), only confirmed-absent `_id`s are retried, failed reconciliation never blindly calls `persistFn`, and custom `persistFn` without `findExistingIdsFn` never retries ambiguous errors.
   - Fixed mixed `BulkWriteError` `writeErrors[i].index` handling to index against the current `attemptBatch` snapshot rather than the original `batch`.
   - Implemented shutdown-cancellable `abortableSleep()` (kept ref'd while active so `await flush()` does not exit Node early when no other handles exist, and explicitly cancelled in `shutdown()` to respect `stop_grace_period: 15s` / `forceExitTimer: 10s`).
   - Kept all existing public method signatures and stats fields backward-compatible while adding `queuedCount`, `inFlightRecordCount`, `rejectedCount`, `retriedCount`, `reconciledCount`, and `ambiguousErrorCount`.
3. **HTTP Overload Contract (`server/src/controllers/telemetry.controller.js`)**:
   - Mapped `BATCHER_OVERLOADED` in `POST /api/telemetry/bulk?buffered=true` to HTTP `503 Service Unavailable` with `Retry-After: 1` and structured JSON capacity metadata (`requestedCount`, `availableCapacity`, `maxPending`). Direct bulk, single ingestion, auth, RBAC, and Socket.IO remain unchanged.
4. **Tests (`server/tests/telemetryBatcher.test.js`, `server/tests/telemetryBulkAndHistory.test.js`)**:
   - Expanded `telemetryBatcher.test.js` (`17` → `66` assertions) covering exact accounting, atomic `enqueueMany()` rejection, error classification, permanent error non-retry, stable `_id` preservation, ambiguous-write reconciliation (partial commit, lookup failure safety, full commit), mixed `BulkWriteError` `attemptBatch` indexing (with and without `err.insertedDocs`), and immediate backoff cancellation on `shutdown()`.
   - Expanded `telemetryBulkAndHistory.test.js` (`26` → `32` assertions) verifying Time-Series `_id` reconciliation lookup against real MongoDB and HTTP `503` + `Retry-After: 1` overload rejection with zero persistence of rejected records.
5. **Documentation (`README.md`, `server/README.md`, `docs/context/06_PROGRESS_LOG.md`)**:
   - Documented the three new optional batcher environment variables and the `503` overload response contract.

### Verification Commands & Results
- **Backend Tests (`cd server; npm.cmd test` against isolated temporary `mongod` v9.0)**: **18 suites, 985 assertions passed, 0 failed** (`exit 0`; `telemetryBatcher`: `66/66`, `telemetryBulkAndHistory`: `32/32`).
- **Frontend Tests (`cd client; npm.cmd test`)**: **11 test files, 70 tests passed, 0 failed** (`exit 0`).
- **Frontend Production Build (`cd client; VITE_API_BASE_URL=/ VITE_SOCKET_URL=/ npm.cmd run build`)**: **Passed** (`1706` modules transformed, `exit 0`).
- **Docker Compose Config Validation**: **Passed (`exit 0`)** with synthetic env vars; **fail-fast verified (`exit 1`)** when required env vars are missing.
- **Smoke-Test Unit Tests (`node --test scripts/smoke-test-docker.test.mjs`)**: **4 passed, 0 failed** (`exit 0`).
- **Formatting (`git diff --check`)**: **Clean (`exit 0`)**.
- **Note**: Live Docker Engine image builds and `docker-smoke-test` execution remain pending on GitHub Actions (Docker Desktop Linux Engine is stopped on this Windows host).

---

## Checkpoint 9 — Optional Redis Distributed Rate Limiting, Socket.IO Adapter & Quarantine-Backed Revocation (22 December 2026)

| Metadata | Details |
| :--- | :--- |
| **Activity** | Checkpoint 9 (`redis` + `@socket.io/redis-adapter`, Atomic Lua Rate-Limit Store, Fail-Closed/`noeviction` OOM Handling, Cross-Instance Revocation Pub/Sub + MongoDB Reconciliation + Dashboard Quarantine, Opt-In `docker-compose.redis.yml`, CI & Tests) |
| **Branch** | `kajal-backend` |
| **Base Commit** | `fb5545a` |
| **Status** | Implemented; local checks passed (19 suites, 1,043 assertions); live Redis Test 6 and live Docker Redis runtime verification pending GitHub Actions |

### Completed Work
1. **Dependencies & Configuration (`server/package.json`, `server/package-lock.json`, `server/src/config/env.js`, `server/.env.example`, `.env.docker.example`)**:
   - Installed `redis` (`^6.4.0`) and `@socket.io/redis-adapter` (`^8.3.0`).
   - Added `REDIS_ENABLED` (default `false`), `REDIS_URL`, `REDIS_KEY_PREFIX` (`nf:`), `REDIS_CONNECT_TIMEOUT_MS` (`3000`), `REDIS_COMMAND_TIMEOUT_MS` (`500`), `REDIS_RATE_LIMIT_FAILURE_MODE` (`fail-closed` default and mandatory in production when Redis is enabled; `fallback-memory`/`fail-open` allowed only in dev/test), `SOCKET_REVOCATION_RECONCILE_INTERVAL_MS` (`15000` target), and `SOCKET_REVOCATION_RECONCILE_DEGRADED_INTERVAL_MS` (`2000` target; explicitly not an unconditional maximum).
2. **Redis Client & Atomic Rate-Limit Store (`server/src/services/redis.service.js`, `server/src/services/rateLimitStore.service.js`)**:
   - Implemented shared command/pub/sub Redis client management with redacted error logging, bounded connect/quit timeouts (`withTimeoutNoUnhandled()` preventing late-rejection `unhandledRejection`s), single stable `_revocationMessageListener` with consolidated `'ready'` reconnect signaling (no duplicate Pub/Sub listeners across reconnects), revocation channel Pub/Sub with schema validation (`principalKey` matching `/^(user|deviceKey):.+$/`), and controlled startup cleanup (`initRedis()` closes partial clients and throws; never calls `process.exit()`).
   - Implemented atomic fixed-window Lua script (`INCR` + `PEXPIRE` on first hit + `PTTL`) with guarded `client.eval()` timeout handling, explicit `noeviction` OOM detection (`/OOM command not allowed/i`, `oomErrorCount`), `fail-closed` HTTP `503` / Socket.IO `RATE_LIMIT_UNAVAILABLE` enforcement, and distinct `keyPrefix` isolation (`http:telemetry:`, `http:api:`, `http:auth:`, `ws:client:`).
3. **Middleware, Server Lifecycle & Health (`server/src/middleware/security.js`, `server/src/routes/auth.routes.js`, `server/server.js`, `server/src/controllers/health.controller.js`)**:
   - Stored `tokenVersion` on user principals in `resolvePrincipalFromCredentials()`.
   - Refactored `createRateLimiter()` and `createSocketRateLimiter()` to use `createRateLimitStore()` while preserving existing `RateLimit-*` / `Retry-After` headers and single-instance defaults.
   - Wired `initRedis()` into `startServer()` with controlled startup teardown on error and `closeRedis()` into `gracefulShutdown()`.
   - Kept single-instance `/health` payload unchanged; when `REDIS_ENABLED=true`, reports `redis` health and returns `503` when Redis is disconnected under `production` / `fail-closed`.
4. **Socket.IO Redis Adapter, Revocation & Degraded-Mode Dashboard Quarantine (`server/src/services/socketManager.js`)**:
   - Attached `@socket.io/redis-adapter` when Redis is enabled and ready.
   - Combined immediate Redis Pub/Sub revocation notifications with bounded periodic MongoDB reconciliation (`reconcileActiveSocketPrincipals()`) verifying `User` (`active`, `role`, `tokenVersion`) and `DeviceKey` (`active`, `expiresAt`).
   - Added degraded-mode dashboard room quarantine (`quarantineDashboardRoom()` / `restoreVerifiedDashboardSockets()`): removes active and newly connected dashboard sockets from `DASHBOARD_ROOM` whenever revocation sync becomes unreliable or MongoDB reconciliation fails, keeps `_dashboardQuarantined = true` while `_quarantinedDashboardSockets.size > 0`, skips sockets joining after the query snapshot (keeping them quarantined without false disconnect), counts only genuinely restored sockets in `restoredCount`, and blocks all protected outgoing broadcasts until MongoDB authorization verification succeeds.
   - Preserved delayed-handshake `authStartedAtNs` / `wasRevokedSince()` protection in both `io.use()` and `io.on('connection')`.
   - Kept `disconnectUserSockets()` / `disconnectDeviceKeySockets()` backward-compatible while adding `revokeUserSocketsDistributed()` / `revokeDeviceKeySocketsDistributed()`.
5. **Opt-In Redis Overlay & CI (`docker-compose.redis.yml`, `.github/workflows/ci.yml`)**:
   - Added hardened internal-only `docker-compose.redis.yml` (`redis:7-alpine`, `user: redis`, no host port binding, escaped `requirepass` written to mode-`0600` tmpfs `/tmp/redis.conf` with `exec redis-server /tmp/redis.conf` as PID 1 so passwords stay off process `argv`, `REDISCLI_AUTH` healthcheck, `--save ""`, `--appendonly no`, `--maxmemory ${REDIS_MAXMEMORY:-128mb}`, `--maxmemory-policy noeviction`, `read_only: true`, `/tmp` & `/data` `tmpfs`, `cap_drop: [ALL]`, `no-new-privileges:true`, hardcoded `REDIS_RATE_LIMIT_FAILURE_MODE: fail-closed`).
   - Added `redis:7-alpine` service container (`REDIS_TEST_URL`) to the CI `backend` job and added overlay config validation to `docker-compose` job.
6. **Tests (`server/tests/redisScaling.test.js`)**:
   - Added 58 local assertions covering env validation, credential redaction, controlled `initRedis()` failure cleanup, `keyPrefix` isolation, `fail-closed` `503`, dev `fallback-memory`/`fail-open`, Redis `OOM` handling, `/health` compatibility, dashboard quarantine, mid-reconciliation new-socket quarantine preservation, MongoDB reconciliation (valid/disabled/deleted/role-changed/`tokenVersion`-bumped users and revoked/expired device keys), failed DB reconciliation keeping sockets quarantined, restoration of verified sockets, delayed-handshake protection, multiple Redis reconnect cycles without duplicate listeners, `Promise.race()` late-rejection safety (`0` `unhandledRejection`s), and Socket.IO fail-closed `RATE_LIMIT_UNAVAILABLE` blocking.
   - Added live multi-instance Redis test block (Test 6: shared HTTP quota, cross-instance Socket.IO broadcasts, shared `ws:client:` quota, cross-instance Pub/Sub revocation) executed automatically when `REDIS_TEST_URL` is set in GitHub Actions.

### Verification Commands & Results
- **Backend Tests (`cd server; npm.cmd test` vs. temporary `mongod` v9.0, `REDIS_ENABLED=false`)**: **19 suites, 1,043 assertions passed, 0 failed** (`exit 0`; `redisScaling.test.js`: `58/58` passed; Test 6 live Redis skipped locally without `REDIS_TEST_URL`).
- **Frontend Tests (`cd client; npm.cmd test`)**: **11 test files, 70 tests passed, 0 failed** (`exit 0`).
- **Frontend Production Build (`cd client; VITE_API_BASE_URL=/ VITE_SOCKET_URL=/ npm.cmd run build`)**: **Passed** (`1,706` modules transformed, `exit 0`).
- **Docker Compose Config Validation**: Base `docker-compose.yml` **passed (`exit 0`)**; overlay `-f docker-compose.yml -f docker-compose.redis.yml` **passed (`exit 0`)** with synthetic env and **failed fast (`exit 1`)** when `REDIS_PASSWORD`/`REDIS_URL` are missing.
- **Smoke-Test Unit Tests (`node --test scripts/smoke-test-docker.test.mjs`)**: **4 passed, 0 failed** (`exit 0`).
- **CI YAML Validation (PyYAML) & `git diff --check`**: **Valid / Clean (`exit 0`)**.

### Limitations / Pending Verification
- **Live Redis Test 6 is pending GitHub Actions** (`REDIS_TEST_URL` was unset locally and no Redis server is installed on this Windows host; live `redis@6.4.0` + `@socket.io/redis-adapter@8.3.0` interop will execute against `redis:7-alpine` in CI).
- **Live Docker Redis runtime verification is pending** (including live execution of the `/tmp/redis.conf` PID 1 entrypoint in `docker-compose.redis.yml`, image builds, and `docker-smoke-test`).
- **Local Docker Desktop Linux Engine was unavailable** (`//./pipe/dockerDesktopLinuxEngine` not running on this Windows host).

---

## Checkpoint 10 — Multi-Instance Rule Lifecycle Synchronization

| Field | Value |
|---|---|
| **Branch** | `kajal-backend` |
| **Base Commit** | `f985089` |
| **Status** | Implemented & Verified in CI (run `51397962087`, commit `9e46792`) |

### Completed Work
1. **Redis Rule Lifecycle Pub/Sub Channel (`server/src/services/redis.service.js`)**:
   - Added `${keyPrefix}rules:lifecycle` Pub/Sub channel alongside `${keyPrefix}socket:revocations` with a single stable `_ruleLifecycleMessageListener` and independent `_ruleLifecycleSubscribedClient` / `_ruleLifecycleChannelSubscribed` tracking so reconnects never register duplicate listeners and partial subscribe failures retry safely.
   - Added `publishRuleLifecycleEvent()` (bounded by `REDIS_COMMAND_TIMEOUT_MS`), `onRuleLifecycleEvent()`, `onRuleLifecycleResyncNeeded()`, and `getRuleLifecycleChannel()`.
   - Strictly validated `event` (`activated`, `deactivated`, `updated`, `deleted`, `error`) and non-whitespace `graphId`, ignored self-originated `originInstanceId` messages, scrubbed credentials from publish errors, and exposed `ruleLifecycleChannelSubscribed` / `ruleLifecyclePublishFailures` in `getRedisHealth()`.
   - Malformed rule lifecycle control frames trigger reconciliation via `onRuleLifecycleResyncNeeded` **without** triggering `onRedisDisconnect` (so dashboard sockets are not falsely quarantined).
   - `isRedisReady()` depends strictly on Redis `command`/`pub`/`sub` readiness and the security-critical `socket:revocations` subscription (preserving fail-closed revocation and rate-limiting behavior). `rules:lifecycle` subscription health is reported separately via `getRedisHealth()`. Lifecycle-only resubscribe failures do not falsely mark Redis unready or quarantine dashboards; instead, control-channel resubscription uses bounded exponential retries on an `.unref()`'d timer (`MAX_RESUBSCRIBE_RETRIES=10`) and triggers MongoDB reconciliation (`channel_resubscribed`) on recovery. New state and retry timers are cleaned up in `closeRedis()` and `resetRedisTestState()`.
2. **Authoritative Rule Fingerprint Snapshots (`server/src/services/liveRuleRegistry.service.js`)**:
   - Added recursively canonicalized deterministic SHA-256 `computeRuleFingerprint()` (sorted object keys and deterministically ordered `nodes`/`edges`) covering `{ name, scope, cooldownMs, nodes, edges }` and recorded `sourceUpdatedAt` / `sourceFingerprint` on registry entries.
   - Exported `getActiveRuleSnapshot()` and `getActiveRuleSnapshots()` without altering existing `getActiveRule()` / `getActiveRules()` return shapes.
3. **Rule Sync Service (`server/src/services/ruleSync.service.js`)**:
   - Implemented MongoDB-authoritative cross-instance rule lifecycle synchronization (`initRuleSync`, `stopRuleSync`, `runWithGraphLock`, `syncRuleFromDatabase`, `handleRemoteRuleLifecycleEvent`, `reconcileActiveRules`, `getRuleSyncStats`, `resetRuleSyncTestState`).
   - Enforced per-`graphId` promise-chain serialization (`_graphQueues`, shared with REST lifecycle controllers via `runWithGraphLock()`) with rejection-safe cleanup (`current.then(cleanup, cleanup)`) while letting independent rules synchronize concurrently.
   - Never activates, restarts, or deactivates solely from a Pub/Sub payload — every mutation re-reads MongoDB (`Rule.findOne({ graphId })`) so stale or out-of-order `activated` hints cannot resurrect inactive, deleted, or errored rules.
   - Implemented bounded periodic reconciliation (default `RULE_SYNC_RECONCILE_INTERVAL_MS=15000`, clamped to `MIN_RECONCILE_INTERVAL_MS=1000`, `.unref()`'d timer) with generation-scoped coalescing (`_reconcileInFlight` / `_reconcileInFlightGen` / `_reconcilePending`), steady-state fingerprint fast path, Redis reconnect recovery, throttled malformed-frame resync recovery, and per-rule fault isolation that never mutates persisted MongoDB `active` flags on compile/activation failure.
   - Added `_generation` guard in `stopRuleSync()` so in-flight async transitions started prior to shutdown cannot mutate `liveRuleRegistry` after stop (while preserving `_graphQueues` for in-flight REST handlers).
   - Strict no-op when `REDIS_ENABLED=false`. Never calls `process.exit()`.
4. **Controllers, Persistent Runtime-Error Policy & Server Lifecycle (`server/src/controllers/rule.controller.js`, `server/src/services/alert.service.js`, `server/server.js`, `server/src/config/env.js`, `server/.env.example`, `.env.docker.example`)**:
   - Coordinated `updateRule`, `activateRuleHandler`, `deactivateRuleHandler`, and `deleteRule` via `runWithGraphLock()`, used atomic `Rule.findOneAndUpdate({ graphId, active: false }, ...)` in `updateRule` after `rule.validate()`, computed `isLive`/`runtime` from actual registry state on activation, and published `updated`, `activated`, `deactivated`, and `deleted` lifecycle hints **after** MongoDB persistence succeeds (outside the lock).
   - Updated `syncRuleRuntimeError()` in `alert.service.js` to use conditional `Rule.updateOne({ graphId, active: true, ...(expectedUpdatedAt ? { updatedAt: expectedUpdatedAt } : {}) }, ...)` and to publish `error` / emit `rule:status` **only when `matchedCount > 0`**; reconciliation never restarts persisted errored rules until an operator explicitly reactivates them.
   - Started `initRuleSync()` + startup `reconcileActiveRules()` in `server.js` after `initRedis()`, and called `stopRuleSync()` in both startup-failure cleanup and `gracefulShutdown()` before `liveRuleRegistry.clearRegistry()` and `closeRedis()`.
   - Added `RULE_SYNC_RECONCILE_INTERVAL_MS` to `env.js` and env templates (including `1000ms` minimum clamping documentation).
5. **Tests & Documentation (`server/tests/ruleSync.test.js`, `server/tests/redisScaling.test.js`, `server/package.json`, `README.md`)**:
   - Added `server/tests/ruleSync.test.js` (**116** local assertions across 8 test groups, including H1–H3 and M1–M6 regression tests, + live Redis Test 8 gated on `REDIS_TEST_URL`) and added `npm run test:rule-sync` and inclusion in `npm test`.
   - Updated `server/tests/redisScaling.test.js` Test 7 to verify per-channel subscribe counts (`socket:revocations` + `rules:lifecycle`, each subscribed exactly once across 3 reconnect cycles; 59/59 passed).
   - Updated stale test-count and Redis-limitation entries in `README.md`.

### Out of Scope (Deferred to Checkpoint 11)
- Distributed Redis-backed alert cooldowns and Lua cooldown scripts remain per-process (`_alertCooldowns`).

### Deferred Low-Priority Findings (Checkpoint 10 Review)
1. **Premature cooldown clearing before confirming rule restart**: In `syncRuleFromDatabase()`, `_clearCooldownsFn(graphId)` executes before `activateRule()` finishes validating/recompiling the updated definition.
2. **`GRAPH_ID_REGEX` length mismatch**: `redis.service.js` validates `graphId` length as `1–200` characters, whereas `rule.model.js` and `rule.controller.js` do not enforce a `200`-character upper bound (longer IDs skip Pub/Sub hints and rely on reconciliation).
3. **Unused `sourceUpdatedAt` snapshot field**: `liveRuleRegistry.getActiveRuleSnapshot()` / `getActiveRuleSnapshots()` record and return `sourceUpdatedAt`, which `ruleSync.service.js` does not currently consume.
4. **Missing local `rule:status` emission after reconciliation**: When periodic or reconnect reconciliation heals a missed Pub/Sub event, `ruleSync.service.js` does not emit a local `rule:status` refresh event for connected dashboards.
5. **`MIN_RECONCILE_INTERVAL_MS` clamping documentation**: Values below `1000ms` are clamped to `1000ms` in `ruleSync.service.js` (now documented in `server/.env.example` and `.env.docker.example`).
6. **Pre-fix review artifacts requiring exclusion from Git staging**: Untracked `checkpoint10-review.diff` and `checkpoint10-review-utf8.diff` in the repository root are pre-fix review artifacts and must not be staged or committed.

### Verification Commands & Results
- **GitHub Actions CI (Run `51397962087`, commit `9e46792` — all 6/6 jobs passed)**:
  - Backend (Node 22 + `mongo:7` + `redis:7-alpine`): **20 suites, 1,174 assertions passed, 0 failed** (including `redisScaling.test.js` Test 6 live Redis: **64/64** and `ruleSync.test.js` Test 8 live Redis: **125/125**).
  - Frontend: **11 test files, 70 tests passed, 0 failed**; Vite production build: **`1,706` modules transformed (`2.42s`)**.
  - Docker Compose & Nginx: Base + Redis overlay config validation passed, missing-secret fail-fast passed, `nginx -t` passed.
  - Docker Image Builds: `backend` and `frontend` Buildx images passed.
  - Base Docker Compose Runtime Smoke Test (`docker-smoke-test`): **9/9 stages passed**.
- **Locally Verified (Windows host, without Docker Desktop Engine or local Redis server)**:
  - `ruleSync`: **116/116 passed** (`exit 0`, Test 8 live Redis skipped locally); `redisScaling`: **59/59 passed** (`exit 0`, Test 6 live Redis skipped locally).
  - Backend Full Regression (`cd server; npm.cmd test` vs. temp `mongod` v9.0, `REDIS_ENABLED=false`): **20 suites, 1,160 assertions passed, 0 failed** (`exit 0`).
  - Frontend Tests (`cd client; npm.cmd test`): **11 test files, 70 tests passed, 0 failed** (`exit 0`).
  - Frontend Production Build (`cd client; VITE_API_BASE_URL=/ VITE_SOCKET_URL=/ npm.cmd run build`): **Passed** (`1,706` modules transformed, `exit 0`).
  - Docker Compose Config Validation: Base `docker-compose.yml` **passed (`exit 0`)**; overlay `-f docker-compose.yml -f docker-compose.redis.yml` **passed (`exit 0`)** with synthetic env and **failed fast (`exit 1`)** when `REDIS_PASSWORD`/`REDIS_URL` are missing.
  - Smoke-Test Unit Tests (`node --test scripts/smoke-test-docker.test.mjs`): **4 passed, 0 failed** (`exit 0`).

### Notes on Pending Checks (Resolved / Superseded by Checkpoint 11)
- Live Redis Tests 6 & 8, Docker image builds, `nginx -t`, and the base `docker-smoke-test` are **no longer pending** — all passed in GitHub Actions run `51397962087`.

---

## Checkpoint 11 — Deployment & Release Readiness

| Field | Value |
|---|---|
| **Branch** | `kajal-backend` |
| **Base Commit** | `9e46792` |
| **Status** | Implemented & Verified Locally (new Redis overlay runtime smoke test pending GitHub Actions) |

### Completed Work
1. **Redis Compose Env Forwarding (`docker-compose.redis.yml`)**:
   - Added `RULE_SYNC_RECONCILE_INTERVAL_MS: ${RULE_SYNC_RECONCILE_INTERVAL_MS:-15000}` under `services.backend.environment` without altering security settings or base `docker-compose.yml`.
2. **Redis Overlay Runtime Smoke Test (`scripts/smoke-test-docker-redis.mjs`, `scripts/smoke-test-docker.test.mjs`)**:
   - Added a dedicated smoke test launching `docker-compose.yml` + `docker-compose.redis.yml` with ephemeral synthetic credentials.
   - Verifies internal-only isolation (`mongo`, `redis`, `backend` unpublished), Redis non-root/read-only/mode-`0600` `/tmp/redis.conf`/no-password-in-argv/AUTH enforcement, `REDIS_ENABLED=true`, forwarded `RULE_SYNC_RECONCILE_INTERVAL_MS`, `GET /health` (`redis.status === "connected"`, `revocationChannelSubscribed === true`, `ruleLifecycleChannelSubscribed === true`, zero publish/OOM failures), operational REST rule activate/deactivate over Redis, clean `SIGTERM` shutdown (exit code `0`) of `backend` and `redis`, zero leaked secrets in logs, and guaranteed teardown.
   - Added unit tests for `assertRedisOverlayHealth()` in `scripts/smoke-test-docker.test.mjs`.
3. **GitHub Actions CI (`.github/workflows/ci.yml`)**:
   - Added separate `docker-redis-smoke-test` job alongside the preserved `docker-smoke-test` job with fallback Compose cleanup.
4. **Documentation (`README.md`, `server/README.md`, `docs/context/06_PROGRESS_LOG.md`)**:
   - Recorded verified Checkpoint 10 CI run `51397962087` results, removed stale CI-pending statements, updated `server/README.md` (20 suites + Redis env vars), and clearly marked the new `docker-redis-smoke-test` job as pending CI execution.

### Pending Verification
- **GitHub Actions `docker-redis-smoke-test` job** (`scripts/smoke-test-docker-redis.mjs`) awaits its first CI execution once pushed.
