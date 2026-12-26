# ⚡ NexusFlow: Visual IoT Telemetry & Dynamic Rule Engine

> High-Velocity Industrial IoT Telemetry Streaming, Real-Time Analytics & Reactive Visual Rule Compilation

[![Test Suite](https://img.shields.io/badge/tests-15%20passed-success)](server/test)
[![Ingestion Benchmark](https://img.shields.io/badge/ingestion-3%2C040%20writes%2Fsec-blue)](simulator/loadTest.js)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

---

## 🏭 Problem Statement

In modern industrial smart factories, monitoring high-frequency sensor streams (temperature, pressure, vibration, RPM) across critical machinery presents three core challenges:

1. **Rigid, Hardcoded Alert Logic:** Thresholds and conditional rules (e.g., *"If `turbine-01` temperature exceeds 85°C and vibration exceeds 5.5 mm/s, trigger a critical alert"*) are typically hardcoded in backend services. Every business logic change requires developer intervention, code changes, and server redeployments.
2. **High-Velocity Ingestion & Evaluation Bottleneck:** Standard CRUD backends struggle to ingest thousands of telemetry readings per second into a database while simultaneously evaluating dynamic, user-defined rules in real time without dropping events or blocking the event loop.
3. **Observability & Signal Noise:** Raw industrial sensor data is noisy. Operators need real-time smoothed trend visualization (moving averages), per-machine focus filtering, immediate visual/auditory anomaly alerts, and an audit trail—without refreshing the page.

---

## 💡 Solution Approach

**NexusFlow** decouples rule authoring from backend deployments by combining a visual node-based rule builder with a reactive stream compiler:

1. **Visual DAG Authoring (`React Flow`):** Operators design monitoring pipelines on a drag-and-drop canvas using modular nodes (`Telemetry Source` → `Scale Value` / `Temperature Filter` → `SMS / Webhook Alert`) and serialize them to JSON.
2. **Dynamic RxJS Stream Compilation:** The Node.js backend validates the graph (including cycle detection and topological sorting), compiles it into live **RxJS** reactive streams, and hot-reloads rules into memory without restarting the server.
3. **Time-Series Persistence & Live Broadcast:** Incoming telemetry (from `POST /api/telemetry` or Socket.IO `telemetry:send`) is validated, persisted to **MongoDB Time-Series**, published to the central reactive stream, and broadcast in real time to all connected dashboard clients via **Socket.IO** (`telemetry:received` and `alert:new`).
4. **Resilient Real-Time Dashboard:** The React frontend renders live per-machine metric cards, a dual-axis `Recharts` stream with a 5-point Simple Moving Average (`SMA-5`) filter, anomaly spike markers, floating alert toasts, and Web Audio API acoustic chimes—with automatic fallback to a local simulation stream if the backend is offline.

---

## ✨ Features

### 📊 Live Telemetry & Analytics Dashboard
- **Per-Machine Status Cards:** Real-time temperature, pressure, vibration, RPM, session peak tracking, and `OPTIMAL` / `WARNING` / `CRITICAL` badges for `turbine-01`, `boiler-04`, `pump-12`, and `conveyor-09`.
- **Dual-Axis Live Chart (`Recharts`):** Plots Raw Temperature (°C), 5-Point Simple Moving Average (`SMA-5`), Vibration (mm/s), and Pressure (PSI) with toggleable series and a `CRITICAL 85°C` reference line.
- **Focus Node Filtering:** Switch between `All Machines` or isolate any individual machine to inspect its smooth, single-node trend and filtered alerts.
- **Anomaly & Rule Alerts Panel:** Live alert feed with `All` / `Critical` filters, one-click JSON/CSV export, webhook dispatch status, and an optional **Web Audio API** acoustic chime (`Sound ON/OFF`).
- **Critical Alert Toast:** Floating 6-second auto-dismissing banner for high-severity breaches.
- **Live Controls:** Manual **Trigger Anomaly Spike** button for instant demos, **Pause / Resume Stream**, simulation profile selector (`Normal`, `Stress`, `Boiler-04 Focus`), and **Calibrate** threshold modal.

### 🧩 Visual Rule Builder
- **Drag-and-Drop Canvas (`React Flow`):** Build custom rules visually with `Telemetry Source`, `Scale Value`, `Temperature Filter`, and `SMS / Webhook Alert` nodes.
- **Graph Serialization & Persistence:** Saves canvas state locally and syncs active rules with the backend (`/api/rules`).
- **Safe Testing & Live Activation:** Test rules against sample telemetry before activating them against the live stream.

### ⚙️ Hardware Simulator & Benchmark Suite
- **Multi-Machine Simulator (`simulator/simulator.js`):** Generates realistic telemetry for 4 industrial nodes with configurable profiles (`--profile normal`, `stress`, `boiler_focus`), intervals, and anomaly rates.
- **High-Throughput Load Tester (`simulator/loadTest.js`):** Recorded **3,040 writes/sec** (`10,000` records in `3.29s`, `0` failed records, `60.1ms` avg latency, `854ms` P95 latency) in `simulator/load-test-report.json`.

---

## 🏛️ System Architecture & Data Pipeline

```mermaid
flowchart LR
    subgraph Ingestion ["1. Data Generation & Ingestion"]
        SIM["Hardware Simulator\n(POST /api/telemetry)"] --> API["Express Ingestion API\n(Port 4000)"]
        WS_IN["IoT Devices\n(Socket.IO telemetry:send)"] --> API
    end

    subgraph Storage ["2. Persistence & Stream"]
        API --> DB[("MongoDB Time-Series\n(telemetry & alerts)")]
        API --> STREAM["Central RxJS\nTelemetry Stream"]
        API --> SIO["Socket.IO Broadcast\n(telemetry:received)"]
    end

    subgraph Rules ["3. Visual Rule Engine"]
        CANVAS["Visual Rule Builder\n(React Flow JSON)"] --> COMPILER["RxJS Graph Compiler\n(Cycle Check + Topo Sort)"]
        COMPILER --> STREAM
        STREAM -->|"Threshold Breached"| ALERTS["Alert Service\n(MongoDB + Webhooks + Socket.IO alert:new)"]
    end

    subgraph Frontend ["4. Live Dashboard (Port 5174)"]
        SIO --> HOOK["useTelemetrySocket\n(Socket.IO + Sim Fallback)"]
        ALERTS --> HOOK
        HOOK --> CARDS["MetricsCard Grid"]
        HOOK --> CHART["SensorChart\n(Recharts + SMA-5)"]
        HOOK --> PANEL["AlertsPanel & AlertToast\n(Web Audio Chime)"]
    end
```

### End-to-End Pipeline Flow
1. **Generate:** `simulator.js` emits sensor readings (`temperature`, `pressure`, `vibration`, `rpm`) to `http://localhost:4000/api/telemetry`.
2. **Validate & Persist:** Express middleware validates the payload and stores it in MongoDB.
3. **Publish & Broadcast:** `telemetry.controller.js` publishes the record to the central RxJS stream (`publishTelemetry`) and emits `telemetry:received` over Socket.IO.
4. **Evaluate Rules:** Active compiled RxJS rule pipelines evaluate the stream in real time; breaches trigger `alert:new` events and optional webhook/SMS notifications.
5. **Visualize:** `useTelemetrySocket.js` receives `telemetry:received` and `alert:new`, updating the 20-point sliding window, machine cards, `SMA-5` chart, and alert feed.

---

## 🛠️ Tech Stack

| Layer | Technologies |
|---|---|
| **Frontend** | React 18, Vite, React Flow (`reactflow`), Recharts (`recharts`), Socket.IO Client (`socket.io-client`), Web Audio API |
| **Backend** | Node.js, Express, Socket.IO (`socket.io`), CORS, dotenv |
| **Stream & Rule Engine** | RxJS (`rxjs`), custom DAG validator & topological compiler |
| **Database** | MongoDB (Time-Series collections), Mongoose |
| **Simulator & Testing** | Node.js HTTP/WebSocket simulator, automated unit & integration test suites (`server/test`) |

---

## ⚡ Quick Start & Setup

### Option 1: One-Click Start (Windows)
Ensure MongoDB is running locally, then double-click **`run-nexusflow.bat`** in the repository root to launch the Server, Client, and Simulator together.

### Option 2: Manual Start
1. **Start the Backend Server** (Port `4000`):
   ```cmd
   cd server
   npm install
   npm start
   ```
2. **Start the Frontend Client** (Port `5174`):
   ```cmd
   cd client
   npm install
   npm run dev
   ```
3. **Start the Hardware Simulator**:
   ```cmd
   cd simulator
   npm install
   npm start
   ```
4. Open **`http://localhost:5174`** in your browser.
