// Regression and scenario checks for the advisory CI performance report.
// No wall-clock timing assertions and no subprocesses: every fixture is a
// synthetic, redacted run/log with fixed timestamps. Run: node --test scripts/
import assert from "node:assert/strict";
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  BASELINE_SCHEMA,
  buildBaseline,
  buildReport,
  DEFAULT_CONFIG,
  loadInput,
  normalizeSnapshot,
  parseJobLog,
  REPORT_SCHEMA,
  renderMarkdown,
  runCli,
  safeTestPath,
  SNAPSHOT_SCHEMA,
} from "./ci-performance-report.mjs";

const T0 = Date.parse("2026-12-30T00:00:00Z");
const REQUIRED = ["Lint", "API shard"];
const JOB_SPECS = [
  { name: "Lint", step: "Lint", queue: 5, setup: 10, test: 1, required: true },
  { name: "API shard", step: "Run API shard", queue: 5, setup: 20, test: 60, required: true },
  { name: "workspace-part (installer)", step: "Run leg tests", queue: 5, setup: 15, test: 50 },
];
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const fileLine = (at, symbol, file, tests, ms, suffix = "") =>
  `${iso(at)} ${symbol} ${file} (${tests} tests${suffix}) ${ms}ms`;
const suiteLog = (at, { durationS, files, tests, skipped = 0, failed = 0, extra = "" }) => {
  const passed = tests - skipped - failed;
  const lines = [
    `${iso(at)} RUN  v5.1.2 /checkout`,
    ...files.map((file) => fileLine(at + 1000, "✓", file.file, file.tests, file.ms, file.skipped ? ` | ${file.skipped} skipped` : "")),
    `${iso(at + 2000)} Test Files  ${files.length} passed (${files.length})`,
    `${iso(at + 2100)} Tests  ${passed} passed${skipped ? ` | ${skipped} skipped` : ""}${failed ? ` | ${failed} failed` : ""} (${tests})`,
    `${iso(at + 2200)} Duration  ${durationS}s (tests 95%, import 3%, transform 2%)`,
  ];
  return `${lines.join("\n")}${extra ? `\n${extra}` : ""}\n`;
};

const makeJob = (spec, baseMs, runId, index, overrides = {}) => {
  const queue = overrides.queue ?? spec.queue;
  const setup = overrides.setup ?? spec.setup;
  const test = overrides.test ?? spec.test;
  const conclusion = overrides.conclusion ?? "success";
  const created = baseMs;
  const started = created + queue * 1000;
  const completed = started + (setup + test) * 1000;
  return {
    id: `${runId}${String(index + 1).padStart(2, "0")}`,
    name: spec.name,
    status: overrides.status ?? (conclusion === null ? "in_progress" : "completed"),
    conclusion,
    created_at: iso(created),
    started_at: overrides.started_at ?? (conclusion === "skipped" ? null : iso(started)),
    completed_at: overrides.completed_at ?? (conclusion === null || conclusion === "skipped" ? null : iso(completed)),
    steps: overrides.steps ?? [
      {
        name: spec.step,
        conclusion: conclusion === "cancelled" ? "cancelled" : conclusion,
        started_at: iso(started + setup * 1000),
        completed_at: iso(completed),
      },
    ],
  };
};

const defaultLogs = (baseMs, jobIds, options = {}) => ({
  [jobIds["API shard"]]: suiteLog(baseMs + 30_000, {
    durationS: options.apiDurationS ?? 60,
    tests: options.apiTests ?? 100,
    skipped: options.apiSkipped ?? 0,
    files: options.apiFiles ?? [
      { file: "src/test/a.test.ts", tests: 60, ms: 1000 },
      { file: "src/test/b.test.ts", tests: 40, ms: 500 },
    ],
  }),
  [jobIds["workspace-part (installer)"]]: suiteLog(baseMs + 30_000, {
    durationS: options.installerDurationS ?? 50,
    tests: options.installerTests ?? 538,
    skipped: 1,
    files: options.installerFiles ?? [
      { file: "test/endpoint-cancellation.test.ts", tests: 14, ms: 900 },
      { file: "test/installer.test.ts", tests: 524, ms: 400 },
    ],
  }),
});

const makeRun = ({
  id,
  event = "push",
  attempt = 1,
  workflow = "lint-and-tests",
  conclusion = "success",
  status = "completed",
  baseMs = T0,
  specs = JOB_SPECS,
  jobOverrides = {},
  logs = null,
  logsOptions = {},
  extraJobs = [],
}) => {
  const jobs = specs.map((spec, index) => makeJob(spec, baseMs, id, index, jobOverrides[spec.name] ?? {}));
  const jobIds = Object.fromEntries(jobs.map((job) => [job.name, job.id]));
  for (const extra of extraJobs) {
    jobs.push({
      id: `${id}${String(jobs.length + 1).padStart(2, "0")}`,
      name: extra.name,
      status: "completed",
      conclusion: "success",
      created_at: iso(baseMs),
      started_at: iso(baseMs + 5000),
      completed_at: iso(baseMs + 15_000),
      steps: [],
    });
  }
  if (conclusion === "failure" && jobOverrides["API shard"]?.conclusion === "failure") {
    const job = jobs.find((entry) => entry.name === "API shard");
    job.conclusion = "failure";
    job.steps[0].conclusion = "failure";
  }
  if (conclusion === "cancelled") {
    const job = jobs.find((entry) => entry.name === "API shard");
    job.conclusion = "cancelled";
    job.status = "completed";
    job.completed_at = iso(baseMs + 40_000);
    if (job.steps[0]) job.steps[0].conclusion = "cancelled";
  }
  const resolvedLogs = logs === null ? defaultLogs(baseMs, jobIds, logsOptions) : logs(baseMs, jobIds);
  const keyed = {};
  for (const [key, text] of Object.entries(resolvedLogs)) {
    if (typeof text !== "string") continue;
    if (jobIds[key]) keyed[jobIds[key]] = text;
    else if (jobs.some((job) => job.id === key)) keyed[key] = text;
  }
  return {
    run: {
      id,
      name: workflow,
      event,
      head_sha: `a${String(id).padStart(39, "0")}`.slice(0, 40),
      run_attempt: attempt,
      status,
      conclusion,
      created_at: iso(baseMs),
    },
    jobs,
    logs: keyed,
  };
};

const snapshotOf = (runs) => ({ schema: SNAPSHOT_SCHEMA, required_contexts: REQUIRED, runs });

const baselineSnapshot = ({ event = "push", count = 5, baseMs = T0, logsOptions = {}, logs } = {}) =>
  snapshotOf(
    Array.from({ length: count }, (_, index) =>
      makeRun({ id: 100 + index, event, baseMs: baseMs + index * 3_600_000, logs, logsOptions }),
    ),
  );

const getWorkflow = (report, cohort = "main", workflow = "lint-and-tests") => report.cohorts[cohort].workflows[workflow];

const findingsMatching = (report, predicate) => getWorkflow(report).findings.filter(predicate);

test("parseJobLog handles gh prefixes, ANSI, multiple suites and failure markers", () => {
  const text = [
    `workspace-part (installer)\tRun leg tests\t${iso(T0 + 1000)}\u001b[32m✓\u001b[39m test/a.test.ts\u001b[2m (\u001b[22m16 tests\u001b[2m)\u001b[22m 390ms`,
    `workspace-part (ui)\tRun leg tests\t${iso(T0 + 1500)} ^[[32m✓^[[39m test/gh-logged.test.ts ^[[2m(^[[22m2 tests^[[2m)^[[22m 10ms`,
    `${iso(T0 + 2000)} Test Files  1 passed (1)`,
    `${iso(T0 + 2100)} Tests  16 passed (16)`,
    `${iso(T0 + 2200)} Duration  12.5s (tests 90%, import 8%, transform 2%)`,
    `${iso(T0 + 3000)} RUN  v5.1.2 /second`,
    `${iso(T0 + 3100)} ❯ test/fail.test.ts (2 tests | 1 failed) 50ms`,
    `${iso(T0 + 4000)} FAIL test/fail.test.ts > bad`,
    `${iso(T0 + 5000)} Tests  1 failed | 1 passed (2)`,
    `${iso(T0 + 5100)} Duration  2.0s (tests 99%, import 1%)`,
  ].join("\n");
  const parsed = parseJobLog(text);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.suites.length, 2);
  assert.equal(parsed.suites[0].duration_s, 12.5);
  assert.equal(parsed.suites[0].cases_total, 16);
  assert.deepEqual(parsed.suites[0].files, [
    { file: "test/a.test.ts", tests: 16, skipped: 0, failed: 0, ms: 390 },
    { file: "test/gh-logged.test.ts", tests: 2, skipped: 0, failed: 0, ms: 10 },
  ]);
  assert.equal(parsed.suites[1].cases_passed, 1);
  assert.equal(parsed.suites[1].cases_failed, 1);
  assert.ok(parsed.markers.some((marker) => marker.kind === "file-failure" && marker.file === "test/fail.test.ts"));
  assert.ok(parsed.markers.some((marker) => marker.kind === "fail-summary"));
});

test("clean current sample within noise produces no findings and never mutates baseline", () => {
  const baseline = buildBaseline(baselineSnapshot());
  const before = JSON.stringify(baseline);
  const current = snapshotOf([
    makeRun({ id: 900, baseMs: T0 + 10 * 86_400_000, logsOptions: { apiDurationS: 62, installerDurationS: 51 } }),
  ]);
  const report = buildReport({ snapshots: [current], baseline });
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.equal(JSON.stringify(baseline), before);
  const wf = getWorkflow(report);
  assert.equal(wf.status, "ok");
  assert.equal(wf.findings.length, 0);
  assert.equal(findingsMatching(report, (finding) => finding.kind === "timing_regression").length, 0);
});

test("critical path uses required contexts present in the workflow", () => {
  const snap = baselineSnapshot();
  snap.required_contexts = [...REQUIRED, "Production migration gate (Node 24)"];
  const baseline = buildBaseline(snap);
  const current = snapshotOf([makeRun({ id: 9025, baseMs: T0 + 10 * 86_400_000 })]);
  current.required_contexts = snap.required_contexts;
  const report = buildReport({ snapshots: [current], baseline });
  const wf = getWorkflow(report);
  assert.deepEqual(wf.critical_path.current_jobs, { "API shard": 1 });
  assert.deepEqual(wf.critical_path.baseline_jobs, { "API shard": 5 });
  assert.equal(wf.run_metrics.elapsed_required_s.status, "ok");
  assert.equal(wf.run_metrics.elapsed_required_s.baseline_median, 85);
  assert.equal(wf.run_metrics.elapsed_required_s.current_median, 85);
});

test("known slowdown is attributed to service work, not queue", () => {
  const baseline = buildBaseline(baselineSnapshot());
  const current = snapshotOf([
    makeRun({
      id: 901,
      baseMs: T0 + 10 * 86_400_000,
      jobOverrides: { "API shard": { test: 110, setup: 20, queue: 5 } },
      logs: (base, ids) =>
        defaultLogs(base, ids, {
          apiDurationS: 110,
          apiFiles: [
            { file: "src/test/a.test.ts", tests: 60, ms: 60_000 },
            { file: "src/test/b.test.ts", tests: 40, ms: 500 },
          ],
        }),
    }),
  ]);
  const report = buildReport({ snapshots: [current], baseline });
  const wf = getWorkflow(report);
  assert.equal(wf.status, "timing_regressions");
  const service = wf.findings.filter((finding) => finding.kind === "timing_regression" && finding.attribution === "service");
  assert.ok(service.length >= 2);
  assert.ok(service.some((finding) => finding.scope === "job" && finding.target === "API shard" && finding.metric === "exec_s"));
  assert.ok(service.some((finding) => finding.scope === "suite" && finding.metric === "duration_s"));
  assert.ok(service.some((finding) => finding.scope === "file" && finding.target === "src/test/a.test.ts" && finding.metric === "ms"));
  assert.ok(wf.findings.every((finding) => !(finding.kind === "timing_regression" && finding.attribution === "queue")));
  assert.ok(service.every((finding) => finding.owner_response.includes("Advisory only")));
});

test("queue-only spike is attributed to queue with no service regression", () => {
  const baseline = buildBaseline(baselineSnapshot());
  const current = snapshotOf([
    makeRun({
      id: 902,
      baseMs: T0 + 10 * 86_400_000,
      jobOverrides: { "API shard": { queue: 70, setup: 20, test: 60 } },
    }),
  ]);
  const report = buildReport({ snapshots: [current], baseline });
  const wf = getWorkflow(report);
  const findings = wf.findings.filter((finding) => finding.kind === "timing_regression");
  assert.ok(findings.length >= 1);
  assert.ok(findings.every((finding) => finding.attribution === "queue"));
  assert.ok(findings.some((finding) => finding.scope === "job" && finding.target === "API shard" && finding.metric === "queue_s"));
  assert.ok(findings.some((finding) => finding.scope === "run" && finding.metric === "elapsed_required_s"));
  const apiJob = wf.jobs.find((job) => job.name === "API shard");
  assert.equal(apiJob.metrics.exec_s.status, "ok");
  assert.equal(apiJob.metrics.test_s.status, "ok");
  assert.equal(wf.suites.find((suite) => suite.key === "API shard#1").status, "ok");
});

test("test-count increase is coverage, not service slowdown, and exposes the delta", () => {
  const baseline = buildBaseline(baselineSnapshot());
  const current = snapshotOf([
    makeRun({
      id: 903,
      baseMs: T0 + 10 * 86_400_000,
      jobOverrides: { "workspace-part (installer)": { test: 62, setup: 15, queue: 5 } },
      logs: (base, ids) =>
        defaultLogs(base, ids, {
          installerDurationS: 62,
          installerTests: 540,
          installerFiles: [
            { file: "test/endpoint-cancellation.test.ts", tests: 16, ms: 900 },
            { file: "test/installer.test.ts", tests: 524, ms: 400 },
          ],
        }),
    }),
  ]);
  const report = buildReport({ snapshots: [current], baseline });
  const wf = getWorkflow(report);
  const coverage = wf.findings.filter((finding) => finding.kind === "coverage_change");
  assert.equal(coverage.length, 1);
  assert.equal(coverage[0].attribution, "coverage");
  assert.equal(coverage[0].scope, "suite");
  assert.equal(coverage[0].target, "workspace-part (installer)#1");
  assert.equal(coverage[0].delta, 2);
  assert.equal(coverage[0].related_timing.exceeds_threshold, true);
  assert.equal(wf.findings.filter((finding) => finding.kind === "timing_regression").length, 0);
  const installer = wf.jobs.find((job) => job.name === "workspace-part (installer)");
  assert.equal(installer.metrics.test_s.status, "coverage_change");
  assert.equal(installer.metrics.exec_s.status, "coverage_change");
  assert.equal(wf.status, "coverage_changes");
});

test("run-level elapsed and runner regressions explained by coverage stay coverage changes", () => {
  const baseline = buildBaseline(baselineSnapshot());
  const current = snapshotOf([
    makeRun({
      id: 9031,
      baseMs: T0 + 10 * 86_400_000,
      jobOverrides: { "API shard": { test: 90, setup: 20, queue: 5 } },
      logs: (base, ids) =>
        defaultLogs(base, ids, {
          apiDurationS: 90,
          apiTests: 102,
          apiFiles: [
            { file: "src/test/a.test.ts", tests: 62, ms: 1000 },
            { file: "src/test/b.test.ts", tests: 40, ms: 500 },
          ],
        }),
    }),
  ]);
  const report = buildReport({ snapshots: [current], baseline });
  const wf = getWorkflow(report);
  assert.equal(wf.run_metrics.elapsed_required_s.status, "coverage_change");
  assert.equal(wf.run_metrics.elapsed_required_s.current_median, 115);
  assert.equal(wf.run_metrics.runner_seconds.status, "coverage_change");
  assert.equal(wf.findings.filter((finding) => finding.kind === "timing_regression").length, 0);
  assert.ok(wf.findings.some((finding) => finding.scope === "run" && finding.kind === "coverage_change" && finding.attribution === "coverage"));
  assert.equal(wf.status, "coverage_changes");
});

test("missing job, missing log and insufficient suite baseline are exposed, not treated as speedup", () => {
  const baseline = buildBaseline(baselineSnapshot());
  const missingJob = snapshotOf([
    makeRun({ id: 904, baseMs: T0 + 10 * 86_400_000, specs: JOB_SPECS.filter((spec) => spec.name !== "workspace-part (installer)") }),
  ]);
  const reportMissingJob = buildReport({ snapshots: [missingJob], baseline });
  const wfMissingJob = getWorkflow(reportMissingJob);
  assert.equal(wfMissingJob.status, "topology_mismatch");
  assert.equal(reportMissingJob.excluded.incomplete.length, 1);
  assert.deepEqual(reportMissingJob.excluded.incomplete[0].missing_jobs, ["workspace-part (installer)"]);
  assert.equal(wfMissingJob.findings.length, 0);

  const missingLog = snapshotOf([
    makeRun({
      id: 905,
      baseMs: T0 + 10 * 86_400_000,
      logs: (base, ids) => ({
        [ids["workspace-part (installer)"]]: defaultLogs(base, ids)[ids["workspace-part (installer)"]],
      }),
    }),
  ]);
  const reportMissingLog = buildReport({ snapshots: [missingLog], baseline });
  const wfMissingLog = getWorkflow(reportMissingLog);
  assert.equal(wfMissingLog.suites.find((suite) => suite.key === "API shard#1").status, "current_telemetry_missing");
  assert.ok(reportMissingLog.missing_telemetry.entries.some((entry) => entry.job === "API shard" && entry.reason === "log_missing"));
  assert.ok(wfMissingLog.telemetry.missing_current_suites.some((entry) => entry.key === "API shard#1"));
  assert.equal(wfMissingLog.findings.filter((finding) => finding.scope === "suite" && finding.target === "API shard#1").length, 0);
  assert.equal(wfMissingLog.jobs.find((job) => job.name === "API shard").metrics.exec_s.status, "ok");

  const sparseLogs = (base, ids) => ({
    [ids["API shard"]]: defaultLogs(base, ids)[ids["API shard"]],
    [ids["workspace-part (installer)"]]: defaultLogs(base, ids)[ids["workspace-part (installer)"]],
  });
  const baselineSparse = baselineSnapshot({
    logs: (base, ids) => ({
      [ids["workspace-part (installer)"]]: defaultLogs(base, ids)[ids["workspace-part (installer)"]],
      ...(base === T0 ? { [ids["API shard"]]: defaultLogs(base, ids)[ids["API shard"]] } : {}),
    }),
  });
  const sparseBaseline = buildBaseline(baselineSparse);
  const currentWithLog = snapshotOf([makeRun({ id: 906, baseMs: T0 + 10 * 86_400_000, logs: sparseLogs })]);
  const reportSparse = buildReport({ snapshots: [currentWithLog], baseline: sparseBaseline });
  const wfSparse = getWorkflow(reportSparse);
  assert.ok(wfSparse.telemetry.insufficient_baseline_suites.some((entry) => entry.key === "API shard#1"));
  assert.equal(wfSparse.findings.filter((finding) => finding.scope === "suite" && finding.target === "API shard#1").length, 0);
  assert.equal(wfSparse.suites.find((suite) => suite.key === "API shard#1").status, "insufficient_baseline_samples");

  const truncatedReport = buildReport({
    snapshots: [snapshotOf([makeRun({ id: 907, baseMs: T0 + 10 * 86_400_000 })])],
    baseline,
    options: { maxLogBytes: 80 },
  });
  assert.ok(truncatedReport.missing_telemetry.entries.some((entry) => entry.reason === "log_truncated"));
  assert.equal(truncatedReport.missing_telemetry.entries.filter((entry) => entry.reason === "log_truncated").length, 2);
  assert.equal(getWorkflow(truncatedReport).findings.filter((finding) => finding.kind === "timing_regression").length, 0);

  const baseMs = T0 + 10 * 86_400_000;
  const renamedStep = snapshotOf([
    makeRun({
      id: 908,
      baseMs,
      jobOverrides: {
        "API shard": {
          steps: [
            {
              name: "Renamed step",
              conclusion: "success",
              started_at: iso(baseMs + 25_000),
              completed_at: iso(baseMs + 85_000),
            },
          ],
        },
      },
    }),
  ]);
  const renamedReport = buildReport({ snapshots: [renamedStep], baseline });
  const renamedJob = getWorkflow(renamedReport).jobs.find((job) => job.name === "API shard");
  assert.equal(renamedJob.metrics.test_s.status, "missing");
  assert.equal(renamedJob.metrics.setup_s.status, "missing");
  assert.equal(renamedJob.metrics.exec_s.status, "ok");
  assert.equal(renamedReport.excluded.incomplete.length, 0);
});

test("failed, cancelled and rerun runs stay separate and first failure distinguishes actionable vs required", () => {
  const baseline = buildBaseline(baselineSnapshot());
  const failedLog = (base, ids) => ({
    ...defaultLogs(base, ids),
    [ids["API shard"]]: [
      `${iso(base + 45_000)} ❯ src/test/a.test.ts (1 test) 10ms`,
      `${iso(base + 180_000)} FAIL src/test/a.test.ts > fails`,
      `${iso(base + 181_000)} Tests  1 failed (1)`,
      `${iso(base + 182_000)} Duration  30.0s (tests 98%, import 2%)`,
    ].join("\n"),
  });
  const failed = makeRun({
    id: 910,
    baseMs: T0 + 10 * 86_400_000,
    conclusion: "failure",
    jobOverrides: { "API shard": { conclusion: "failure", test: 175 } },
    logs: failedLog,
  });
  const cancelled = makeRun({ id: 911, event: "pull_request", baseMs: T0 + 11 * 86_400_000, conclusion: "cancelled" });
  const rerun = makeRun({ id: 912, baseMs: T0 + 12 * 86_400_000, attempt: 2 });
  const clean = makeRun({ id: 913, baseMs: T0 + 13 * 86_400_000 });
  const report = buildReport({ snapshots: [snapshotOf([failed, cancelled, rerun, clean])], baseline });
  assert.deepEqual(report.excluded.reruns.map((entry) => entry.run_id), ["912"]);
  assert.deepEqual(report.excluded.cancelled.map((entry) => entry.run_id), ["911"]);
  assert.equal(report.excluded.failed.length, 1);
  const failure = report.excluded.failed[0];
  assert.equal(failure.run_id, "910");
  assert.equal(failure.first_failure.first_actionable_failure.kind, "file-failure");
  assert.equal(failure.first_failure.first_actionable_failure.file, "src/test/a.test.ts");
  assert.equal(failure.first_failure.first_actionable_failure.at_s, 45);
  assert.equal(failure.first_failure.first_failure_summary.kind, "fail-summary");
  assert.equal(failure.first_failure.first_failure_summary.at_s, 180);
  assert.equal(failure.first_failure.marker_to_summary_lag_s, 135);
  assert.equal(failure.first_failure.first_required_failure.job, "API shard");
  assert.equal(failure.first_failure.first_required_failure.at_s, 200);
  const wf = getWorkflow(report);
  assert.deepEqual(wf.current_run_ids, ["913"]);
  assert.equal(report.excluded.incomplete.some((entry) => entry.run_id === "910"), false);

  const crossLogs = (base, ids) => ({
    ...failedLog(base, ids),
    [ids.Lint]: `${iso(base + 10_000)} ✖ unit failure`,
  });
  const cross = makeRun({
    id: 914,
    baseMs: T0 + 14 * 86_400_000,
    conclusion: "failure",
    jobOverrides: { Lint: { conclusion: "failure" }, "API shard": { conclusion: "failure", test: 175 } },
    logs: crossLogs,
  });
  const crossReport = buildReport({ snapshots: [snapshotOf([cross, clean])], baseline });
  const crossFailure = crossReport.excluded.failed.find((entry) => entry.run_id === "914");
  assert.equal(crossFailure.first_failure.first_actionable_failure.job, "Lint");
  assert.equal(crossFailure.first_failure.first_failure_summary.job, "API shard");
  assert.equal(crossFailure.first_failure.marker_to_summary_lag_s, null);
});

test("main and pull_request cohorts compare separately and baseline topology mismatch is explicit", () => {
  const mainBaseline = baselineSnapshot({ event: "push" });
  const prBaseline = baselineSnapshot({
    event: "pull_request",
    baseMs: T0 + 5 * 3_600_000,
    logsOptions: { apiDurationS: 40, installerDurationS: 40 },
  });
  const combined = snapshotOf([...mainBaseline.runs, ...prBaseline.runs]);
  const baseline = buildBaseline(combined);
  assert.equal(baseline.schema, BASELINE_SCHEMA);
  assert.deepEqual(Object.keys(baseline.cohorts).sort(), ["main", "pull_request"]);
  const current = snapshotOf([
    makeRun({ id: 920, event: "push", baseMs: T0 + 10 * 86_400_000 }),
    makeRun({ id: 921, event: "pull_request", baseMs: T0 + 10 * 86_400_000, logsOptions: { apiDurationS: 40, installerDurationS: 40 } }),
  ]);
  const report = buildReport({ snapshots: [current], baseline });
  assert.equal(getWorkflow(report, "main").status, "ok");
  assert.equal(getWorkflow(report, "pull_request").status, "ok");
  const mainOnly = buildBaseline(mainBaseline);
  const prOnlyCurrent = snapshotOf([makeRun({ id: 922, event: "pull_request", baseMs: T0 + 10 * 86_400_000 })]);
  const prReport = buildReport({ snapshots: [prOnlyCurrent], baseline: mainOnly });
  assert.equal(getWorkflow(prReport, "pull_request").status, "no_baseline");

  const drifted = snapshotOf([
    makeRun({ id: 923, baseMs: T0 + 10 * 86_400_000, extraJobs: [{ name: "New required job" }] }),
  ]);
  const driftReport = buildReport({ snapshots: [drifted], baseline });
  assert.equal(getWorkflow(driftReport, "main").status, "topology_mismatch");
  assert.deepEqual(driftReport.excluded.incomplete[0].extra_jobs, ["New required job"]);
});

test("baseline build enforces minimum samples, is deterministic, and CLI refreshes only explicitly", () => {
  const small = baselineSnapshot({ count: 4 });
  assert.throws(() => buildBaseline(small), /insufficient clean baseline samples/);
  const full = baselineSnapshot();
  assert.deepEqual(buildBaseline(full), buildBaseline(full));

  const dir = mkdtempSync(join(tmpdir(), "orcy-ci-perf-report-"));
  try {
    const snapshotPath = join(dir, "snapshot.json");
    const baselinePath = join(dir, "baseline.json");
    writeFileSync(snapshotPath, JSON.stringify(full));
    const baselineBefore = JSON.stringify(buildBaseline(full));
    const io = { out: "", err: "" };
    const stdout = { write: (text) => { io.out += text; return true; } };
    const stderr = { write: (text) => { io.err += text; return true; } };
    assert.equal(runCli(["--help"], { stdout, stderr }), 0);
    assert.equal(runCli([], { stdout, stderr }), 1);
    assert.match(io.err, /Error: at least one --input is required/);
    assert.match(io.err, /Usage: node scripts\/ci-performance-report\.mjs/);
    assert.equal(runCli(["--input", snapshotPath, "--write-baseline", baselinePath, "--format", "json"], { stdout, stderr }), 0);
    assert.equal(readFileSync(baselinePath, "utf8").trim(), `${JSON.stringify(JSON.parse(baselineBefore), null, 2)}`);
    const currentPath = join(dir, "current.json");
    writeFileSync(
      currentPath,
      JSON.stringify(snapshotOf([makeRun({ id: 930, baseMs: T0 + 20 * 86_400_000 })])),
    );
    io.out = "";
    assert.equal(runCli(["--input", currentPath, "--baseline", baselinePath, "--format", "md"], { stdout, stderr }), 0);
    assert.match(io.out, /CI performance report \(advisory\)/);
    assert.match(io.out, /Baseline refresh: explicit only/);
    assert.equal(readFileSync(baselinePath, "utf8").trim(), `${JSON.stringify(JSON.parse(baselineBefore), null, 2)}`);
    const sparsePath = join(dir, "huge-baseline.json");
    const fd = openSync(sparsePath, "w");
    try {
      ftruncateSync(fd, DEFAULT_CONFIG.maxInputBytes + 1);
    } finally {
      closeSync(fd);
    }
    io.err = "";
    assert.equal(runCli(["--input", snapshotPath, "--baseline", sparsePath], { stdout, stderr }), 1);
    assert.match(io.err, /baseline exceeds/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("directory input, redaction and report bounds keep sensitive log text out and output small", () => {
  const dir = mkdtempSync(join(tmpdir(), "orcy-ci-perf-dir-"));
  try {
    const run = makeRun({
      id: 940,
      baseMs: T0 + 10 * 86_400_000,
      logs: (base, ids) => ({
        [ids["API shard"]]:
          suiteLog(base + 30_000, {
            durationS: 60,
            tests: 100,
            files: [
              { file: "src/test/ok.test.ts", tests: 100, ms: 500 },
              ...Array.from({ length: 14 }, (_, index) => ({ file: `src/test/z${index}.test.ts`, tests: 1, ms: 100 + index })),
            ],
          }) +
          `${iso(base + 30_000)} stderr | secret ghp_SUPERSECRET email alice@example.com /home/alice/private.test.ts\n`,
        [ids["workspace-part (installer)"]]:
          suiteLog(base + 30_000, {
            durationS: 50,
            tests: 538,
            files: [{ file: "test/endpoint-cancellation.test.ts", tests: 14, ms: 900 }],
          }) + fileLine(base + 30_000, "✓", "/home/alice/abs.test.ts", 1, 10),
      }),
    });
    mkdirSync(join(dir, "logs"), { recursive: true });
    writeFileSync(join(dir, `run-${run.run.id}.json`), JSON.stringify(run.run));
    writeFileSync(join(dir, `jobs-${run.run.id}.json`), JSON.stringify({ total_count: run.jobs.length, jobs: run.jobs }));
    for (const job of run.jobs) {
      if (run.logs[job.id]) writeFileSync(join(dir, "logs", `job-${job.id}.log`), run.logs[job.id]);
    }
    const loaded = loadInput(dir);
    assert.equal(loaded.runs.length, 1);
    const baseline = buildBaseline(baselineSnapshot());
    const report = buildReport({
      snapshots: [loaded],
      baseline,
      options: { topFiles: 3 },
    });
    const wf = getWorkflow(report);
    assert.equal(wf.findings.filter((finding) => finding.kind === "timing_regression").length, 0);
    const apiFiles = wf.suites.find((suite) => suite.key === "API shard#1").slowest_files;
    assert.equal(apiFiles.length, 3);
    assert.ok(report.slow_files.length <= 3);
    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes("ghp_SUPERSECRET"));
    assert.ok(!serialized.includes("alice@example.com"));
    assert.ok(!serialized.includes("/home/alice"));
    assert.equal(safeTestPath("/home/alice/abs.test.ts"), null);
    assert.equal(safeTestPath("../escape.test.ts"), null);
    assert.equal(safeTestPath("src/test/ok.test.ts"), "src/test/ok.test.ts");
    assert.match(renderMarkdown(report), /Advisory comparison/);
    assert.equal(parseJobLog("x".repeat(200), { maxBytes: 100 }).truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("label-keyed dictionaries keep __proto__ and redact workflow/job label secrets", () => {
  const evilWorkflow = "__proto__";
  const evilJob = "API shard ghp_SECRET https://evil.example user@example.com";
  const evilRun = (id) =>
    makeRun({
      id,
      workflow: evilWorkflow,
      baseMs: T0 + id * 1000,
      specs: [{ name: evilJob, step: "Run API shard", queue: 5, setup: 20, test: 60 }],
      logs: () => ({}),
    });
  const baseline = buildBaseline(snapshotOf(Array.from({ length: 5 }, (_, index) => evilRun(800 + index))));
  const report = buildReport({ snapshots: [snapshotOf([evilRun(805)])], baseline });
  assert.equal(Object.hasOwn(baseline.cohorts.main.workflows, evilWorkflow), true);
  assert.equal(Object.hasOwn(report.cohorts.main.workflows, evilWorkflow), true);
  const wf = report.cohorts.main.workflows[evilWorkflow];
  const jobName = wf.jobs[0].name;
  assert.ok(jobName.includes("[redacted]"));
  assert.equal(Object.hasOwn(baseline.cohorts.main.workflows[evilWorkflow].metrics.jobs, jobName), true);
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes("ghp_SECRET"));
  assert.ok(!serialized.includes("https://evil.example"));
  assert.ok(!serialized.includes("user@example.com"));
});

test("report defaults stay bounded and advisory without timing assertions", () => {
  assert.equal(DEFAULT_CONFIG.maxLogBytes, 5 * 1024 * 1024);
  assert.equal(DEFAULT_CONFIG.maxInputBytes, 32 * 1024 * 1024);
  assert.equal(DEFAULT_CONFIG.maxRuns, 200);
  assert.equal(DEFAULT_CONFIG.maxJobsPerRun, 100);
  assert.throws(
    () =>
      normalizeSnapshot({
        schema: SNAPSHOT_SCHEMA,
        runs: [{ run: { id: 1, name: "lint-and-tests", event: "push" }, jobs: Array.from({ length: 101 }, () => ({ name: "job" })), logs: {} }],
      }),
    /limit 100/,
  );
  assert.throws(() => buildReport({ snapshots: [baselineSnapshot()], options: { maxRuns: 2 } }), /limit 2/);
  assert.equal(DEFAULT_CONFIG.maxReportEntries, 500);
  assert.equal(DEFAULT_CONFIG.maxFileFindings, 20);
  assert.equal(DEFAULT_CONFIG.maxBaselineFiles, 2000);
  assert.equal(DEFAULT_CONFIG.topFiles, 10);
  assert.equal(DEFAULT_CONFIG.currentWindow, 5);
  assert.equal(DEFAULT_CONFIG.minBaselineSamples, 5);
  assert.equal(DEFAULT_CONFIG.minSuiteBaselineSamples, 3);
  assert.equal(DEFAULT_CONFIG.minCurrentSamples, 1);
  assert.equal(DEFAULT_CONFIG.noise.relative, 0.15);
  assert.equal(DEFAULT_CONFIG.noise.multiplier, 1.5);
  assert.equal(DEFAULT_CONFIG.noise.absFloor.ms, 1000);
  assert.equal(DEFAULT_CONFIG.noise.absFloor.queue_s, 15);
});
