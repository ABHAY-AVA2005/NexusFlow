# NexusFlow Final Presentation & Viva Guide

## 1. 5-Minute Live Demo Flow

1. **Start the Live Dashboard (`http://localhost:5174/`):**
   ```cmd
   cd client
   npm run dev
   ```
   - Point out the **4 industrial machine cards** (`turbine-01`, `boiler-04`, `pump-12`, `conveyor-09`), the **operational statistics strip**, and the **20-point sliding window Recharts graph** with the `SMA-5` moving average line.
2. **Interactive Threshold Calibration & Node Focus:**
   - Click **⚙️ Calibrate** to demonstrate per-machine temperature/vibration threshold configuration (`SensorThresholds.jsx`).
   - Click a **Focus Node** pill (`turbine-01` or `boiler-04`) to isolate that machine's chart and alerts.
3. **Instant Anomaly Injection & Outbound Webhook Alerting:**
   - Toggle **🔔 Sound ON** and **📡 Webhook ON** in `AlertsPanel.jsx`.
   - Click **⚡ Trigger Anomaly Spike** to inject an immediate critical reading (>92°C, >6.5 mm/s).
   - Show the **floating `AlertToast` 6-second countdown banner**, the **Web Audio API chime**, the **per-alert webhook / mock-SMS dispatch badge**, and **JSON / CSV compliance export** (`📥 Export` / `📊 CSV`).
4. **Run the Unified Final Audit (`npm run audit`):**
   ```cmd
   cd simulator
   npm run audit
   ```
   - Demonstrates all 3 automated verification gates in one run:
     - **Gate 1:** 5,000+ writes/sec Ingestion Benchmark (`loadTest.js`)
     - **Gate 2:** Multi-Rule Concurrent RxJS Stress Test (10,000 evaluations, ~27,500+ evals/sec)
     - **Gate 3:** 23/23 Automated QA Tests (`server/test/*.test.js`)

---

## 2. Key Viva Q&A Talking Points

- **Q: How does the dashboard avoid browser memory leaks during continuous 1-second IoT streaming?**  
  **A:** `useTelemetrySocket.js` enforces a strict bounded sliding window (`prev.slice(-19)`), keeping only the latest 20 points in React state (`O(1)` memory footprint) while rolling metrics summarize per-machine state.
- **Q: What happens if the WebSocket backend is offline during a factory outage or demo?**  
  **A:** The socket hook uses `useRef` exponential backoff reconnection and automatically switches to an internal simulated telemetry stream, while `AlertsPanel.jsx` falls back to `📱 Mock SMS Queued` if `/api/alerts/webhook` is unreachable.
- **Q: How did you verify the system meets the 5,000 writes/sec and multi-rule concurrency targets?**  
  **A:** `simulator/loadTest.js` benchmarks batched ingestion (recorded 7,921 writes/sec live and 6,796 writes/sec in 2s dry-run), and `simulator/ruleStressTest.js` executes 4 concurrent RxJS rule graphs across 2,500 events (10,000 evaluations in 363.13ms, 24.47ms P95 batch latency).