/**
 * NexusFlow Unified QA & Benchmark Audit Runner
 * Developed by Abhishek (Dashboard, Simulator & QA Engineer)
 *
 * Week 4 Feature: Executes the complete final evaluation verification suite
 * (1. 5k+ Writes/Sec Load Benchmark, 2. Multi-Rule RxJS Concurrency Stress Test,
 * 3. Full Node.js Automated QA Test Suite) in a single command.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { runMultiRuleStressTest } = require('./ruleStressTest');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(ROOT_DIR, 'server');

function runCommand(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf-8',
    shell: false,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

async function main() {
  console.log('================================================================');
  console.log('⚡ NexusFlow Final Week 4 Audit & QA Verification Runner');
  console.log('================================================================\n');

  // Gate 1: High-Throughput Ingestion Benchmark (Dry-Run 2s check)
  console.log('▶ [Gate 1/3] Running Ingestion Load Benchmark (5,000+ writes/sec)...');
  const loadRes = runCommand(process.execPath, ['loadTest.js', '--dry-run', '--duration', '2'], __dirname);
  const loadReportPath = path.join(__dirname, 'load-test-report.json');
  const loadReport = fs.existsSync(loadReportPath)
    ? JSON.parse(fs.readFileSync(loadReportPath, 'utf-8'))
    : null;
  const gate1Passed = Boolean(loadRes.ok && loadReport && loadReport.auditPassed);
  console.log(
    gate1Passed
      ? `✅ Gate 1 PASSED: ${loadReport.throughputWritesPerSec.toLocaleString()} writes/sec (P95: ${loadReport.latency.p95Ms}ms)\n`
      : '❌ Gate 1 FAILED\n'
  );

  // Gate 2: Multi-Rule Concurrent RxJS Stress Test
  console.log('▶ [Gate 2/3] Running Multi-Rule Concurrent RxJS Stress Test...');
  const stressReport = await runMultiRuleStressTest({
    eventCount: 2500,
    anomalyRate: 0.25,
    batchSize: 100,
    writeReport: true,
  });
  const gate2Passed = Boolean(
    stressReport.totalRuleEvaluations === 10000 && stressReport.evaluationsPerSec > 0
  );
  console.log(
    gate2Passed
      ? `✅ Gate 2 PASSED: ${stressReport.totalRuleEvaluations.toLocaleString()} evals at ${stressReport.evaluationsPerSec.toLocaleString()} evals/sec (P95: ${stressReport.p95BatchLatencyMs}ms)\n`
      : '❌ Gate 2 FAILED\n'
  );

  // Gate 3: Automated Server & Pipeline QA Test Suite
  console.log('▶ [Gate 3/3] Running Automated QA Test Suite (server/test/*.test.js)...');
  const testFiles = fs
    .readdirSync(path.join(SERVER_DIR, 'test'))
    .filter((file) => file.endsWith('.test.js'))
    .map((file) => path.join('test', file));

  const qaRes = runCommand(process.execPath, ['--test', ...testFiles], SERVER_DIR);
  const gate3Passed = qaRes.ok;
  console.log(qaRes.stdout.trim());
  if (qaRes.stderr.trim()) {
    console.error(qaRes.stderr.trim());
  }

  console.log('\n================================================================');
  console.log('🏁 Final Audit Readiness Summary');
  console.log('================================================================');
  console.log(`1. Ingestion Throughput (>= 5k/s) : ${gate1Passed ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`2. Multi-Rule RxJS Concurrency    : ${gate2Passed ? '✅ PASS' : '❌ FAIL'}`);
  console.log(`3. Automated QA Suite             : ${gate3Passed ? '✅ PASS' : '❌ FAIL'}`);
  console.log('================================================================\n');

  if (!gate1Passed || !gate2Passed || !gate3Passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Audit runner crashed:', err);
  process.exitCode = 1;
});