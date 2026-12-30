#!/usr/bin/env node
/**
 * Advisory CI performance comparison from existing run metadata and logs.
 *
 * Reads pre-collected GitHub Actions run/job JSON (and optionally job logs),
 * compares clean main and pull_request cohorts against an explicit baseline,
 * and attributes timing changes to queue, service (setup/runner/test work),
 * coverage (case/skip changes), or incomplete/missing telemetry.
 *
 * It is deliberately offline and advisory: no network calls, no workflow or
 * required-check changes, no schedules, no notifications, no suite runs, and
 * no timing assertions. Run from the repository root:
 *   node scripts/ci-performance-report.mjs --input <snapshot-dir-or-json> \
 *     [--baseline <baseline.json>] [--write-baseline <baseline.json>] \
 *     [--format md|json] [--out <report>] [--top-files N]
 *
 * Snapshot directory layout (bounded, redacted before retention):
 *   run-<runId>.json     gh api repos/<owner>/<repo>/actions/runs/<runId>
 *   jobs-<runId>.json    gh api repos/<owner>/<repo>/actions/runs/<runId>/jobs?per_page=100
 *   logs/<jobId>.log     optional: gh run view --job <jobId> --log
 * A snapshot JSON is `{ schema, required_contexts?, runs: [{ run, jobs, logs? }] }`.
 */
import { Buffer } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

export const REPORT_SCHEMA = "orcy-ci-performance-report/1";
export const BASELINE_SCHEMA = "orcy-ci-performance-baseline/1";
export const SNAPSHOT_SCHEMA = "orcy-ci-performance-snapshot/1";

export const DEFAULT_REQUIRED_CONTEXTS = [
  "Typecheck (all packages)",
  "Lint (oxlint)",
  "API shard 1/2 (Node 24)",
  "API shard 2/2 (Node 24)",
  "Workspace tests (Node 24)",
  "Native compatibility (Node 26)",
  "Production migration gate (Node 24)",
  "Production migration gate (Node 26)",
  "Production migration gate (Node 24.24.0)",
  "Production migration gate (Node 26.15.0)",
];

export const DEFAULT_CONFIG = {
  minBaselineSamples: 5,
  minSuiteBaselineSamples: 3,
  minCurrentSamples: 1,
  currentWindow: 5,
  topFiles: 10,
  maxFileFindings: 20,
  maxLogBytes: 5 * 1024 * 1024,
  maxInputBytes: 32 * 1024 * 1024,
  maxRuns: 200,
  maxBaselineFiles: 2000,
  maxReportEntries: 500,
  noise: {
    multiplier: 1.5,
    relative: 0.15,
    absFloor: {
      elapsed_required_s: 20,
      elapsed_full_s: 20,
      runner_seconds: 30,
      max_queue_s: 15,
      sum_queue_s: 20,
      max_job_exec_s: 10,
      queue_s: 15,
      exec_s: 10,
      setup_s: 5,
      test_s: 10,
      pre_test_s: 5,
      duration_s: 5,
      ms: 1000,
    },
  },
};

const RUN_METRICS = ["elapsed_required_s", "elapsed_full_s", "runner_seconds", "max_queue_s", "sum_queue_s", "max_job_exec_s"];
const JOB_METRICS = ["queue_s", "exec_s", "setup_s", "test_s"];
const SUITE_METRICS = ["duration_s", "cases_total", "cases_passed", "cases_failed", "cases_skipped", "files_count"];
const FILE_METRICS = ["ms", "tests", "skipped"];
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure", "action_required"]);
// Real Actions logs carry ESC CSI; `gh run view --log` text can carry literal `^[[` CSI.
const ANSI_RE = /(?:\u001b|\^\[)\[[0-9;?]*[ -/]*[@-~]/g;
const TEST_STEP_HINTS_LIST = [
  "Run API shard",
  "Run leg tests",
  "Lint",
  "Typecheck every",
  "Production migration gate",
  "Verify production dependencies",
];

const OWNER_RESPONSE = {
  queue: "Advisory only: check concurrent arrivals, PR competition and runner backlog/capacity (see #1290/#1248 baseline); do not treat a queue-only spike as test-code work.",
  setup: "Advisory only: inspect install/setup steps in the run log and recent workflow/setup changes; repeat a focused sample before linking an owner follow-up.",
  service: "Advisory only: compare the job log and slow files with the baseline run; confirm on a repeat sample and link a follow-up for the owning suite only if it persists.",
  coverage: "Advisory only: verify the expected case/skip delta against the PR diff; added coverage is not a service slowdown. Refresh the baseline explicitly only after accepting the coverage change.",
  incomplete: "Advisory only: missing, cancelled, failed or rerun evidence is excluded from the sample; do not count missing execution as a speedup or regression.",
};

const stripAnsi = (value) => value.replace(ANSI_RE, "");

const safeLabel = (value, max = 160) => {
  if (typeof value !== "string") return "";
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return clean.slice(0, max);
};

const safeSha = (value) => {
  if (typeof value !== "string") return null;
  return /^[0-9a-f]{6,40}$/i.test(value) ? value.toLowerCase() : null;
};

const safeId = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(value)) return value;
  return null;
};

export function safeTestPath(raw) {
  if (typeof raw !== "string") return null;
  const p = raw.trim().replace(/^\.\//, "");
  if (!p || p.startsWith("/") || p.includes("\\") || p.includes("~") || /^[A-Za-z]:/.test(p)) return null;
  if (/[\s"'`$<>|;]/.test(p)) return null;
  const segments = p.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (!/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p)) return null;
  return p.slice(0, 300);
}

const toMs = (value) => {
  if (!value || typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const round = (value, digits = 2) => {
  if (value == null || !Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
};

const seconds = (start, end) => (start == null || end == null ? null : Math.max(0, (end - start) / 1000));

const medianOf = (sorted) => {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};

const roundForMetric = (metric, value) => {
  if (value == null || !Number.isFinite(value)) return null;
  if (metric === "ms" || metric === "rounded_minutes") return Math.round(value);
  if (["cases_total", "cases_passed", "cases_failed", "cases_skipped", "files_count", "tests", "skipped"].includes(metric)) {
    return Number.isInteger(value) ? value : round(value, 2);
  }
  return round(value, 2);
};

export function statsFor(metric, values) {
  const clean = values
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .map((value) => roundForMetric(metric, value))
    .sort((a, b) => a - b);
  if (!clean.length) return null;
  const median = medianOf(clean);
  const deviations = clean.map((value) => Math.abs(value - median)).sort((a, b) => a - b);
  const mad = medianOf(deviations);
  return {
    n: clean.length,
    median: roundForMetric(metric, median),
    mad: roundForMetric(metric, mad),
    min: clean[0],
    max: clean[clean.length - 1],
  };
}

const parseCounts = (text) => {
  const counts = { passed: 0, failed: 0, skipped: 0, todo: 0 };
  for (const match of String(text).matchAll(/(\d+)\s+(passed|failed|skipped|todo)\b/g)) {
    counts[match[2]] += Number(match[1]);
  }
  return counts;
};

const FILE_LINE_RE = /^\s*([✓×❯↓])\s+(\S+)\s+\(\s*(\d+)\s+tests?\b([^)]*)\)\s*([\d.]+)\s*ms\s*$/;
const TEST_FILES_RE = /^\s*Test Files\s+(.+?)\s+\((\d+)\)\s*$/;
const TESTS_RE = /^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/;
const DURATION_RE = /\bDuration\s+([\d.]+)\s*s(?:\s*\(([^)]*)\))?/;
const TIMESTAMP_RE = /(?:^|\t)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s?(.*)$/;
const FAIL_LISTING_RE = /^\s*FAIL\s+(\S+)/;
const TS_ERROR_RE = /(?:^|\s)error TS\d+:/;
const NODE_NOT_OK_RE = /^\s*(?:not ok \d+ - |✖\s+(?!failing tests:))(.+)$/;

const emptyBlock = () => ({
  files: new Map(),
  testsSummary: null,
  testFilesSummary: null,
  duration_s: null,
  hasData: false,
});

const blockHasData = (block) => block.hasData || block.files.size > 0 || block.testsSummary !== null || block.testFilesSummary !== null || block.duration_s !== null;

/**
 * Parse one job log for Vitest suites and failure markers.
 * Handles raw Actions log timestamps and `gh run view --job --log` prefixes.
 * Never returns raw log lines; file paths are validated repo-relative paths.
 */
export function parseJobLog(text, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_CONFIG.maxLogBytes;
  let truncated = Boolean(options.truncated);
  let input = typeof text === "string" ? text : "";
  if (Buffer.byteLength(input, "utf8") > maxBytes) {
    truncated = true;
    input = Buffer.from(input, "utf8").subarray(0, maxBytes).toString("utf8");
  }
  const suites = [];
  const markers = [];
  let block = emptyBlock();
  const finishBlock = () => {
    if (!blockHasData(block)) {
      block = emptyBlock();
      return;
    }
    const files = [...block.files.values()];
    const testsSummary = block.testsSummary;
    const cases = testsSummary
      ? { ...testsSummary, source: "summary" }
      : files.length
        ? {
            total: files.reduce((sum, file) => sum + file.tests, 0),
            passed: files.reduce((sum, file) => sum + Math.max(0, file.tests - file.skipped - file.failed), 0),
            failed: files.reduce((sum, file) => sum + file.failed, 0),
            skipped: files.reduce((sum, file) => sum + file.skipped, 0),
            source: "file-lines",
          }
        : null;
    suites.push({
      duration_s: block.duration_s == null ? null : round(block.duration_s, 2),
      cases_total: cases ? cases.total : null,
      cases_passed: cases ? cases.passed : null,
      cases_failed: cases ? cases.failed : null,
      cases_skipped: cases ? cases.skipped : null,
      cases_source: cases ? cases.source : null,
      files_count: block.testFilesSummary ? block.testFilesSummary.total : files.length || null,
      files_summary: block.testFilesSummary,
      tests_summary: testsSummary,
      summary_present: Boolean(testsSummary),
      files,
      truncated,
    });
    block = emptyBlock();
  };

  const lines = input.split(/\r?\n/);
  for (const rawLine of lines) {
    const cleanLine = stripAnsi(rawLine.replace(/^\ufeff/, ""));
    const tm = cleanLine.match(TIMESTAMP_RE);
    const at = tm ? toMs(tm[1]) : null;
    const body = tm ? tm[2] : cleanLine;
    if (/RUN\s+v\d/.test(body)) {
      if (blockHasData(block)) finishBlock();
      continue;
    }
    const fileMatch = body.match(FILE_LINE_RE);
    if (fileMatch) {
      const file = safeTestPath(fileMatch[2]);
      const tests = Number(fileMatch[3]);
      const rest = fileMatch[4] || "";
      const skipped = Number((rest.match(/\|\s*(\d+)\s+skipped\b/) || [])[1] || 0);
      const failed = Number((rest.match(/\|\s*(\d+)\s+failed\b/) || [])[1] || 0);
      const symbol = fileMatch[1];
      if (file) {
        block.files.set(file, { file, tests, skipped, failed, ms: Math.round(Number(fileMatch[5])) });
        block.hasData = true;
      }
      if (file && (symbol === "×" || symbol === "❯") && markers.length < 200) {
        markers.push({ at, kind: "file-failure", file });
      }
      if (file && symbol === "↓") block.hasData = true;
      continue;
    }
    const fileSummary = body.match(TEST_FILES_RE);
    if (fileSummary) {
      const counts = parseCounts(fileSummary[1]);
      block.testFilesSummary = {
        total: Number(fileSummary[2]),
        passed: counts.passed,
        failed: counts.failed,
        skipped: counts.skipped,
        todo: counts.todo,
      };
      block.hasData = true;
      continue;
    }
    const testsSummary = body.match(TESTS_RE);
    if (testsSummary) {
      const counts = parseCounts(testsSummary[1]);
      block.testsSummary = {
        total: Number(testsSummary[2]),
        passed: counts.passed,
        failed: counts.failed,
        skipped: counts.skipped,
        todo: counts.todo,
      };
      block.hasData = true;
      if (counts.failed > 0 && markers.length < 200) markers.push({ at, kind: "tests-summary-failed", file: null });
      continue;
    }
    const duration = body.match(DURATION_RE);
    if (duration) {
      block.duration_s = Number(duration[1]);
      block.hasData = true;
      finishBlock();
      continue;
    }
    if (markers.length < 200) {
      const failListing = body.match(FAIL_LISTING_RE);
      if (failListing) {
        const file = safeTestPath(failListing[1]);
        markers.push({ at, kind: "fail-summary", file });
        continue;
      }
      if (TS_ERROR_RE.test(body)) {
        markers.push({ at, kind: "type-error", file: null });
        continue;
      }
      if (/^\s*✖\s+failing tests:/.test(body)) {
        markers.push({ at, kind: "failing-tests-summary", file: null });
        continue;
      }
      if (NODE_NOT_OK_RE.test(body)) {
        markers.push({ at, kind: "node-test-fail", file: null });
        continue;
      }
    }
  }
  if (blockHasData(block)) finishBlock();
  return { truncated, suites, markers };
}

const normalizeRunMeta = (raw = {}) => ({
  id: safeId(raw.id),
  workflow: safeLabel(raw.name ?? raw.workflow ?? "unknown", 120) || "unknown",
  event: safeLabel(raw.event, 40) || "unknown",
  head_sha: safeSha(raw.head_sha),
  run_attempt: Number.isInteger(raw.run_attempt) && raw.run_attempt > 0 ? raw.run_attempt : 1,
  status: safeLabel(raw.status, 40) || null,
  conclusion: safeLabel(raw.conclusion, 40) || null,
  created_at: typeof raw.created_at === "string" ? raw.created_at : null,
  jobs_total: Number.isInteger(raw.jobs_total) ? raw.jobs_total : null,
});

const normalizeJobMeta = (raw = {}) => ({
  id: safeId(raw.id),
  name: safeLabel(raw.name ?? "", 160),
  status: safeLabel(raw.status, 40) || null,
  conclusion: safeLabel(raw.conclusion, 40) || null,
  created_at: typeof raw.created_at === "string" ? raw.created_at : null,
  started_at: typeof raw.started_at === "string" ? raw.started_at : null,
  completed_at: typeof raw.completed_at === "string" ? raw.completed_at : null,
  steps: Array.isArray(raw.steps)
    ? raw.steps.map((step) => ({
        name: safeLabel(step?.name ?? "", 160),
        conclusion: safeLabel(step?.conclusion, 40) || null,
        started_at: typeof step?.started_at === "string" ? step.started_at : null,
        completed_at: typeof step?.completed_at === "string" ? step.completed_at : null,
      }))
    : [],
});

export function normalizeSnapshot(raw) {
  if (!raw || typeof raw !== "object") throw new Error("snapshot must be an object");
  const runsIn = raw.runs;
  if (!Array.isArray(runsIn)) throw new Error("snapshot must contain a runs array");
  if (runsIn.length > DEFAULT_CONFIG.maxRuns) throw new Error(`snapshot has ${runsIn.length} runs (limit ${DEFAULT_CONFIG.maxRuns})`);
  const required = Array.isArray(raw.required_contexts)
    ? raw.required_contexts.map((value) => safeLabel(value, 160)).filter(Boolean)
    : null;
  const runs = runsIn.map((item) => {
    if (!item || typeof item !== "object") throw new Error("snapshot run entry must be an object");
    const runRaw = item.run && typeof item.run === "object" ? item.run : item;
    const jobsList = Array.isArray(item.jobs) ? item.jobs : [];
    const logsRaw = item.logs && typeof item.logs === "object" && !Array.isArray(item.logs) ? item.logs : {};
    const logs = {};
    for (const [key, value] of Object.entries(logsRaw)) {
      const jobId = safeId(key);
      if (jobId && typeof value === "string") logs[jobId] = value;
    }
    return {
      run: normalizeRunMeta({ ...runRaw, jobs_total: item.jobs_total ?? runRaw.jobs_total }),
      jobs: jobsList.map(normalizeJobMeta),
      logs,
    };
  });
  return { schema: SNAPSHOT_SCHEMA, required_contexts: required, runs };
}

const readBoundedText = (filePath, maxBytes) => {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`not a regular file: ${path.basename(filePath)}`);
  const readLength = Math.min(stat.size, maxBytes);
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(readLength);
    fs.readSync(fd, buffer, 0, readLength, 0);
    return { text: buffer.toString("utf8"), truncated: stat.size > maxBytes };
  } finally {
    fs.closeSync(fd);
  }
};

export function loadInput(inputPath, options = {}) {
  const maxBytes = options.maxInputBytes ?? DEFAULT_CONFIG.maxInputBytes;
  const maxLogBytes = options.maxLogBytes ?? DEFAULT_CONFIG.maxLogBytes;
  const stat = fs.statSync(inputPath);
  if (stat.isFile()) {
    if (stat.size > maxBytes) throw new Error(`input exceeds ${maxBytes} byte bound: ${path.basename(inputPath)}`);
    const raw = JSON.parse(fs.readFileSync(inputPath, "utf8"));
    if (raw?.schema && raw.schema !== SNAPSHOT_SCHEMA) throw new Error(`unsupported snapshot schema: ${String(raw.schema)}`);
    return normalizeSnapshot(raw);
  }
  if (!stat.isDirectory()) throw new Error("input must be a snapshot JSON file or directory");
  const entries = fs.readdirSync(inputPath, { withFileTypes: true });
  const runFiles = entries
    .filter((entry) => entry.isFile() && /^run-.*\.json$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (!runFiles.length) throw new Error("snapshot directory has no run-*.json files");
  if (runFiles.length > DEFAULT_CONFIG.maxRuns) throw new Error(`snapshot directory has ${runFiles.length} runs (limit ${DEFAULT_CONFIG.maxRuns})`);
  const runs = [];
  const logsDir = path.join(inputPath, "logs");
  const hasLogsDir = fs.existsSync(logsDir) && fs.statSync(logsDir).isDirectory();
  for (const runFile of runFiles) {
    const runPath = path.join(inputPath, runFile);
    if (fs.statSync(runPath).size > maxBytes) throw new Error(`run file exceeds ${maxBytes} byte bound`);
    const runRaw = JSON.parse(fs.readFileSync(runPath, "utf8"));
    const runId = safeId(runRaw.id);
    if (!runId) throw new Error(`run file missing id: ${runFile}`);
    const jobsPath = path.join(inputPath, `jobs-${runId}.json`);
    if (!fs.existsSync(jobsPath)) throw new Error(`missing jobs-${runId}.json for run ${runId}`);
    if (fs.statSync(jobsPath).size > maxBytes) throw new Error(`jobs file exceeds ${maxBytes} byte bound`);
    const jobsRaw = JSON.parse(fs.readFileSync(jobsPath, "utf8"));
    const jobs = Array.isArray(jobsRaw) ? jobsRaw : Array.isArray(jobsRaw.jobs) ? jobsRaw.jobs : null;
    if (!jobs) throw new Error(`jobs file has no jobs array: jobs-${runId}.json`);
    const jobsTotal = !Array.isArray(jobsRaw) && Number.isInteger(jobsRaw.total_count) ? jobsRaw.total_count : jobs.length;
    const logs = {};
    if (hasLogsDir) {
      for (const job of jobs) {
        const jobId = safeId(job?.id);
        if (!jobId) continue;
        const candidates = [
          path.join(logsDir, `job-${jobId}.log`),
          path.join(logsDir, `${jobId}.log`),
          path.join(logsDir, `job-${jobId}.txt`),
        ];
        const found = candidates.find((candidate) => fs.existsSync(candidate));
        if (found) {
          const bounded = readBoundedText(found, maxLogBytes);
          logs[jobId] = bounded.truncated ? `${bounded.text}\n` : bounded.text;
        }
      }
    }
    runs.push({ run: { ...runRaw, jobs_total: jobsTotal }, jobs, logs });
  }
  return normalizeSnapshot({ schema: SNAPSHOT_SCHEMA, runs });
}

const resolveRequiredContexts = (snapshots, baseline) => {
  if (Array.isArray(baseline?.required_contexts) && baseline.required_contexts.length) return baseline.required_contexts;
  for (const snapshot of snapshots) {
    if (Array.isArray(snapshot.required_contexts) && snapshot.required_contexts.length) return snapshot.required_contexts;
  }
  return DEFAULT_REQUIRED_CONTEXTS;
};

const inferExpectedJobs = (snapshots) => {
  const perWorkflow = new Map();
  for (const snapshot of snapshots) {
    for (const rawRun of snapshot.runs) {
      const workflow = rawRun.run.workflow || "unknown";
      const names = [...new Set(rawRun.jobs.map((job) => job.name).filter(Boolean))].sort();
      if (!names.length) continue;
      if (!perWorkflow.has(workflow)) perWorkflow.set(workflow, new Map());
      const counts = perWorkflow.get(workflow);
      const key = names.join("\n");
      const current = counts.get(key) ?? { count: 0, names };
      current.count += 1;
      counts.set(key, current);
    }
  }
  const result = new Map();
  for (const [workflow, counts] of perWorkflow) {
    const best = [...counts.values()].sort((a, b) => b.count - a.count || b.names.length - a.names.length || a.names.join("\n").localeCompare(b.names.join("\n")))[0];
    result.set(workflow, best.names);
  }
  return result;
};

const resolveExpectedJobs = (snapshots, baseline) => {
  const expected = new Map();
  if (baseline?.cohorts && typeof baseline.cohorts === "object") {
    for (const cohort of Object.values(baseline.cohorts)) {
      for (const [workflow, data] of Object.entries(cohort?.workflows ?? {})) {
        if (Array.isArray(data?.job_names) && data.job_names.length) expected.set(workflow, [...data.job_names].sort());
      }
    }
  }
  for (const [workflow, names] of inferExpectedJobs(snapshots)) {
    if (!expected.has(workflow)) expected.set(workflow, names);
  }
  return expected;
};

const mergeConfig = (overrides = {}) => ({
  ...DEFAULT_CONFIG,
  ...overrides,
  noise: {
    ...DEFAULT_CONFIG.noise,
    ...(overrides.noise ?? {}),
    absFloor: { ...DEFAULT_CONFIG.noise.absFloor, ...(overrides.noise?.absFloor ?? {}) },
  },
});

const cohortOf = (event) => (event === "push" ? "main" : event === "pull_request" ? "pull_request" : "other");

const findTestStep = (steps) => {
  const matches = steps.filter(
    (step) =>
      TEST_STEP_HINTS_LIST.some((hint) => step.name.includes(hint)) &&
      step.conclusion !== "skipped" &&
      toMs(step.started_at) != null &&
      toMs(step.completed_at) != null,
  );
  return matches.at(-1) ?? null;
};

const summarizeJob = (job) => {
  const created = toMs(job.created_at);
  const started = toMs(job.started_at);
  const completed = toMs(job.completed_at);
  const queue_s = created != null && started != null ? round(seconds(created, started)) : null;
  const exec_s = started != null && completed != null ? round(seconds(started, completed)) : null;
  const step = findTestStep(job.steps);
  let test_s = 0;
  let pre_test_s = exec_s;
  if (step && started != null) {
    const stepStart = toMs(step.started_at);
    const stepEnd = toMs(step.completed_at);
    test_s = round(seconds(stepStart, stepEnd));
    pre_test_s = round(seconds(started, stepStart));
  }
  const setup_s = exec_s != null && test_s != null ? round(Math.max(0, exec_s - test_s)) : null;
  return {
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    required: false,
    queue_s,
    exec_s,
    setup_s,
    test_s,
    pre_test_s,
    started_at: job.started_at,
    completed_at: job.completed_at,
  };
};

const markerKey = (marker) => marker.kind;

const analyzeRun = (rawRun, context) => {
  const run = rawRun.run;
  const cohort = cohortOf(run.event);
  const workflow = run.workflow;
  const c0 = (() => {
    const values = rawRun.jobs.map((job) => toMs(job.created_at)).filter((value) => value != null);
    if (values.length) return Math.min(...values);
    return toMs(run.created_at);
  })();
  const requiredSet = context.required;
  const expected = context.expectedJobs.get(workflow) ?? null;
  const jobs = rawRun.jobs.map((job) => {
    const summary = summarizeJob(job);
    summary.required = requiredSet.has(job.name);
    return { ...summary, id: job.id };
  });
  const jobNames = jobs.map((job) => job.name);
  const flags = [];
  const exclusion = {};
  if ((run.run_attempt ?? 1) > 1) flags.push("rerun");
  if (run.status === "cancelled" || run.conclusion === "cancelled" || jobs.some((job) => job.conclusion === "cancelled")) {
    flags.push("cancelled");
  }
  const failedJobs = jobs.filter((job) => FAILED_CONCLUSIONS.has(job.conclusion));
  if (FAILED_CONCLUSIONS.has(run.conclusion) || failedJobs.length > 0) flags.push("failed");
  const incompleteReasons = [];
  if (run.status !== "completed" || !run.conclusion) incompleteReasons.push("run_not_completed");
  if (jobs.length === 0) incompleteReasons.push("no_jobs");
  if (run.jobs_total != null && run.jobs_total > rawRun.jobs.length) incompleteReasons.push("jobs_listing_truncated");
  if (expected) {
    const missing = expected.filter((name) => !jobNames.includes(name));
    const extra = jobNames.filter((name) => !expected.includes(name));
    if (missing.length || extra.length) {
      incompleteReasons.push("job_set_mismatch");
      exclusion.missing_jobs = missing;
      exclusion.extra_jobs = extra;
    }
  }
  const seen = new Set();
  const duplicateJobs = [];
  for (const name of jobNames) {
    if (seen.has(name)) duplicateJobs.push(name);
    seen.add(name);
  }
  if (duplicateJobs.length) incompleteReasons.push("duplicate_jobs");
  for (const job of jobs) {
    if (job.status !== "completed") incompleteReasons.push(`job_not_completed:${job.name}`);
    else if (!job.conclusion) incompleteReasons.push(`job_missing_conclusion:${job.name}`);
    else if (job.conclusion === "skipped") incompleteReasons.push(`job_skipped:${job.name}`);
    if (job.queue_s == null || job.exec_s == null || job.test_s == null) incompleteReasons.push(`job_missing_timestamps:${job.name}`);
  }
  if (incompleteReasons.length) {
    flags.push("incomplete");
    exclusion.incomplete_reasons = [...new Set(incompleteReasons)];
  }
  const jobsByName = new Map(jobs.map((job) => [job.name, job]));

  const logResults = new Map();
  const telemetry = [];
  const suitesByKey = new Map();
  const suites = [];
  for (const job of jobs) {
    const logText = job.id != null ? rawRun.logs[String(job.id)] : undefined;
    if (logText === undefined) {
      telemetry.push({ job: job.name, reason: "log_missing" });
      continue;
    }
    const parsed = parseJobLog(logText, { maxBytes: context.config.maxLogBytes });
    logResults.set(job.name, parsed);
    if (parsed.truncated) telemetry.push({ job: job.name, reason: "log_truncated" });
    const usableSuites = parsed.suites.filter((suite) => !suite.truncated);
    if (!usableSuites.length) {
      telemetry.push({ job: job.name, reason: parsed.truncated ? "log_truncated" : "suite_telemetry_unavailable" });
      continue;
    }
    usableSuites.forEach((suite, index) => {
      const key = `${job.name}#${index + 1}`;
      const suiteEntry = { ...suite, key, job: job.name, index: index + 1, usable: !suite.truncated };
      suitesByKey.set(key, suiteEntry);
      suites.push(suiteEntry);
      if (suite.cases_total == null) telemetry.push({ job: job.name, reason: "suite_summary_missing" });
    });
  }

  const failureMarkers = [];
  for (const job of jobs) {
    const parsed = logResults.get(job.name);
    if (!parsed) continue;
    if (!FAILED_CONCLUSIONS.has(job.conclusion)) continue;
    for (const marker of parsed.markers) {
      if (marker.at == null) continue;
      const at_s = c0 == null ? null : round((marker.at - c0) / 1000);
      if (at_s != null && at_s >= 0) {
        const entry = { job: job.name, kind: marker.kind, file: marker.file ?? null, at_s };
        failureMarkers.push(entry);
      }
    }
  }
  const actionableKinds = new Set(["file-failure", "type-error", "node-test-fail"]);
  const sortedMarkers = [...failureMarkers].sort((a, b) => a.at_s - b.at_s);
  const firstActionable = sortedMarkers.find((marker) => actionableKinds.has(marker.kind)) ?? null;
  const summaryMarker = sortedMarkers.find((marker) => marker.kind === "fail-summary" || marker.kind === "failing-tests-summary" || marker.kind === "tests-summary-failed") ?? null;
  const failedAt = (job) => {
    const end = toMs(job.completed_at);
    return c0 != null && end != null ? round((end - c0) / 1000) : null;
  };
  const failedJobSummaries = failedJobs.map((job) => ({
    job: job.name,
    required: job.required,
    conclusion: job.conclusion,
    at_s: failedAt(job),
  }));
  const requiredFailed = failedJobSummaries.filter((job) => job.required && job.at_s != null);
  const anyFailed = failedJobSummaries.filter((job) => job.at_s != null);
  const firstFailure =
    flags.includes("failed") || failedJobs.length
      ? {
          failed_jobs: failedJobSummaries.slice(0, 50),
          first_required_failure: requiredFailed.length ? [...requiredFailed].sort((a, b) => a.at_s - b.at_s)[0] : null,
          first_any_failure: anyFailed.length ? [...anyFailed].sort((a, b) => a.at_s - b.at_s)[0] : null,
          first_actionable_failure: firstActionable,
          first_failure_summary: summaryMarker,
          marker_to_summary_lag_s:
            firstActionable && summaryMarker && summaryMarker.at_s >= firstActionable.at_s
              ? round(summaryMarker.at_s - firstActionable.at_s)
              : null,
        }
      : null;

  const qValues = jobs.map((job) => job.queue_s).filter((value) => value != null);
  const execValues = jobs.map((job) => job.exec_s).filter((value) => value != null);
  const runnerSecondsRaw = execValues.reduce((sum, value) => sum + value, 0);
  const roundedMinutes = execValues.reduce((sum, value) => sum + (value > 0 ? Math.ceil(value / 60) : 0), 0);
  // The ruleset required contexts span both workflows; each workflow's critical
  // path uses the required contexts that actually belong to this workflow.
  const workflowRequired = [...requiredSet].filter((name) => jobsByName.has(name));
  const requiredJobsPresent = workflowRequired.length > 0;
  const requiredJobsTimed = requiredJobsPresent && workflowRequired.every((name) => toMs(jobsByName.get(name)?.completed_at) != null);
  const requiredElapsedValues = requiredJobsTimed && c0 != null
    ? workflowRequired.map((name) => ({ name, elapsed: round(seconds(c0, toMs(jobsByName.get(name).completed_at))) }))
    : [];
  const criticalPath = requiredElapsedValues.length
    ? [...requiredElapsedValues].sort((a, b) => b.elapsed - a.elapsed || a.name.localeCompare(b.name))[0]
    : null;
  const elapsedFullValues = jobs.map((job) => toMs(job.completed_at)).filter((value) => value != null);
  const allCompletedTimes = jobs.length > 0 && jobs.every((job) => toMs(job.completed_at) != null);
  const maxExec = executeMax(jobs);
  const elapsedRequired =
    requiredJobsTimed && c0 != null
      ? round(Math.max(...workflowRequired.map((name) => seconds(c0, toMs(jobsByName.get(name).completed_at)))))
      : null;
  return {
    run_id: run.id,
    workflow,
    event: run.event,
    cohort,
    head_sha: run.head_sha,
    run_attempt: run.run_attempt,
    status: run.status,
    conclusion: run.conclusion,
    created_at: run.created_at,
    job_count: jobs.length,
    flags,
    exclusion,
    jobs,
    jobsByName,
    suites,
    suitesByKey,
    telemetry,
    first_failure: firstFailure,
    elapsed_required_s: elapsedRequired,
    elapsed_full_s: allCompletedTimes && c0 != null ? round(seconds(c0, Math.max(...elapsedFullValues))) : null,
    critical_path_job: criticalPath?.name ?? null,
    critical_path_elapsed_s: criticalPath?.elapsed ?? null,
    max_job_exec_s: maxExec.exec_s,
    max_job_exec_job: maxExec.name,
    max_queue_s: qValues.length ? round(Math.max(...qValues)) : null,
    sum_queue_s: qValues.length ? round(qValues.reduce((sum, value) => sum + value, 0)) : null,
    runner_seconds: execValues.length ? round(runnerSecondsRaw) : null,
    rounded_minutes: execValues.length ? roundedMinutes : null,
  };
};

function executeMax(jobs) {
  let best = { exec_s: null, name: null };
  for (const job of jobs) {
    if (job.exec_s != null && (best.exec_s == null || job.exec_s > best.exec_s)) best = { exec_s: job.exec_s, name: job.name };
  }
  return best;
}

const isClean = (run) => run.flags.length === 0;

const compareGroupCohortWorkflow = ({ runs, cohort, workflow, baseline, config, requiredSet, snapshots }) => {
  const groupRuns = runs.filter((run) => run.cohort === cohort && run.workflow === workflow);
  const cleanRuns = groupRuns.filter(isClean);
  const excludedRuns = groupRuns.filter((run) => !isClean(run));
  const selectedCurrent = [...cleanRuns]
    .sort((a, b) => {
      const ta = toMs(a.created_at) ?? -Infinity;
      const tb = toMs(b.created_at) ?? -Infinity;
      return tb - ta || String(b.run_id ?? "").localeCompare(String(a.run_id ?? ""));
    })
    .slice(0, config.currentWindow);
  const baselineWorkflow = baseline?.cohorts?.[cohort]?.workflows?.[workflow] ?? null;
  const result = {
    cohort,
    workflow,
    status: "ok",
    baseline_samples: baselineWorkflow?.n_samples ?? 0,
    current_samples: selectedCurrent.length,
    current_run_ids: selectedCurrent.map((run) => run.run_id),
    runs: [],
    jobs: [],
    suites: [],
    files: [],
    findings: [],
    telemetry: {
      insufficient_baseline_suites: [],
      missing_current_suites: [],
      notes: [],
    },
  };
  if (!baselineWorkflow) {
    result.status = groupRuns.length ? "no_baseline" : "no_current_runs";
    result.current_summaries = selectedCurrent.map(compactRun);
    return result;
  }
  if ((baselineWorkflow.n_samples ?? 0) < config.minBaselineSamples) {
    result.status = "insufficient_baseline_samples";
    result.current_summaries = selectedCurrent.map(compactRun);
    return result;
  }
  if (selectedCurrent.length < config.minCurrentSamples) {
    const topologyMismatch = excludedRuns.some((run) => (run.exclusion.incomplete_reasons ?? []).includes("job_set_mismatch"));
    result.status = topologyMismatch ? "topology_mismatch" : "insufficient_current_samples";
    result.current_summaries = selectedCurrent.map(compactRun);
    return result;
  }
  const currentJobValues = new Map();
  const currentRunMetricValues = new Map(RUN_METRICS.map((metric) => [metric, []]));
  for (const run of selectedCurrent) {
    for (const metric of RUN_METRICS) if (run[metric] != null) currentRunMetricValues.get(metric).push(run[metric]);
    for (const job of run.jobs) {
      if (!currentJobValues.has(job.name)) currentJobValues.set(job.name, new Map(JOB_METRICS.map((metric) => [metric, []])));
      const metricMap = currentJobValues.get(job.name);
      for (const metric of JOB_METRICS) if (job[metric] != null) metricMap.get(metric).push(job[metric]);
    }
  }
  const minSuiteSamples = config.minSuiteBaselineSamples;
  const coverageJobs = new Set();
  const coverageFindings = [];
  const suiteEntries = [];

  const currentFileMaps = selectedCurrent.map((run) => {
    const map = new Map();
    for (const suite of run.suites) {
      if (!suite.usable) continue;
      for (const file of suite.files) {
        if (!map.has(file.file)) map.set(file.file, { ...file, job: suite.job });
      }
    }
    return map;
  });
  const baselineSuites = baselineWorkflow.metrics?.suites ?? {};
  const allSuiteKeys = new Set([...Object.keys(baselineSuites), ...[...selectedCurrent.flatMap((run) => [...run.suitesByKey.keys()])]]);
  for (const key of [...allSuiteKeys].sort()) {
    const baselineSuite = baselineSuites[key] ?? null;
    const currentSuitesAll = selectedCurrent.map((run) => run.suitesByKey.get(key)).filter((suite) => suite && suite.usable);
    const currentAll = selectedCurrent.every((run) => {
      const suite = run.suitesByKey.get(key);
      return Boolean(suite && suite.usable);
    });
    const jobName = baselineSuite?.job ?? currentSuitesAll[0]?.job ?? key.replace(/#\d+$/, "");
    if (!baselineSuite) {
      if (currentAll) {
        const durationStat = statsFor("duration_s", currentSuitesAll.map((suite) => suite.duration_s));
        const casesStat = statsFor("cases_total", currentSuitesAll.map((suite) => suite.cases_total));
        const skippedStat = statsFor("cases_skipped", currentSuitesAll.map((suite) => suite.cases_skipped));
        suiteEntries.push({
          key,
          job: jobName,
          status: "new",
          n_baseline_logs: 0,
          n_current_logs: currentSuitesAll.length,
          duration_s: { current: durationStat },
          cases_total: { current: casesStat },
          cases_skipped: { current: skippedStat },
          slowest_files: slowestFiles(currentSuitesAll, config.topFiles),
        });
      }
      continue;
    }
    if (!currentAll) {
      result.telemetry.missing_current_suites.push({ key, job: jobName, available: currentSuitesAll.length, expected: selectedCurrent.length });
      suiteEntries.push({
        key,
        job: jobName,
        status: "current_telemetry_missing",
        n_baseline_logs: baselineSuite.n_logs ?? 0,
        n_current_logs: currentSuitesAll.length,
      });
      continue;
    }
    const baselineDuration = baselineSuite.metrics?.duration_s ?? null;
    const baselineCases = baselineSuite.metrics?.cases_total ?? null;
    const baselineSkipped = baselineSuite.metrics?.cases_skipped ?? null;
    if (
      (baselineSuite.n_logs ?? 0) < minSuiteSamples ||
      !baselineDuration ||
      baselineDuration.n < minSuiteSamples ||
      !baselineCases ||
      baselineCases.n < minSuiteSamples
    ) {
      result.telemetry.insufficient_baseline_suites.push({
        key,
        job: jobName,
        n_logs: baselineSuite.n_logs ?? 0,
        minimum: minSuiteSamples,
      });
      suiteEntries.push({
        key,
        job: jobName,
        status: "insufficient_baseline_samples",
        n_baseline_logs: baselineSuite.n_logs ?? 0,
        n_current_logs: currentSuitesAll.length,
      });
      continue;
    }
    const currentDuration = statsFor("duration_s", currentSuitesAll.map((suite) => suite.duration_s));
    const currentCases = statsFor("cases_total", currentSuitesAll.map((suite) => suite.cases_total));
    const currentSkipped = statsFor("cases_skipped", currentSuitesAll.map((suite) => suite.cases_skipped));
    const durationCmp = compareMetric("duration_s", baselineDuration, currentDuration, config);
    const casesCmp = compareCount(baselineCases, currentCases);
    const skippedCmp = compareCount(baselineSkipped, currentSkipped);
    const casesDelta = casesCmp && casesCmp.baseline_median != null && casesCmp.current_median != null
      ? casesCmp.current_median - casesCmp.baseline_median
      : 0;
    const skippedDelta = skippedCmp && skippedCmp.baseline_median != null && skippedCmp.current_median != null
      ? skippedCmp.current_median - skippedCmp.baseline_median
      : 0;
    const coverageChanged = casesDelta !== 0 || skippedDelta !== 0;
    let status = "ok";
    if (coverageChanged) {
      status = "coverage_change";
      coverageJobs.add(jobName);
      const metric = casesDelta !== 0 ? "cases_total" : "cases_skipped";
      const cmp = metric === "cases_total" ? casesCmp : skippedCmp;
      coverageFindings.push({
        kind: "coverage_change",
        cohort,
        workflow,
        scope: "suite",
        target: key,
        job: jobName,
        metric,
        baseline_median: cmp.baseline_median,
        current_median: cmp.current_median,
        delta: cmp.current_median - cmp.baseline_median,
        pct: cmp.baseline_median ? round((cmp.current_median - cmp.baseline_median) / cmp.baseline_median, 3) : null,
        attribution: "coverage",
        component: "cases",
        cases_delta: casesDelta,
        skipped_delta: skippedDelta,
        related_timing:
          durationCmp && durationCmp.delta != null
            ? {
                metric: "duration_s",
                baseline_median: durationCmp.baseline_median,
                current_median: durationCmp.current_median,
                delta: durationCmp.delta,
                pct: durationCmp.pct,
                threshold: durationCmp.threshold,
                exceeds_threshold: durationCmp.status === "regression",
              }
            : null,
        owner_response: OWNER_RESPONSE.coverage,
      });
    } else if (durationCmp.status === "regression") {
      status = "regression";
      result.findings.push({
        kind: "timing_regression",
        cohort,
        workflow,
        scope: "suite",
        target: key,
        job: jobName,
        metric: "duration_s",
        baseline_median: durationCmp.baseline_median,
        current_median: durationCmp.current_median,
        delta: durationCmp.delta,
        pct: durationCmp.pct,
        threshold: durationCmp.threshold,
        attribution: "service",
        component: "duration",
        owner_response: OWNER_RESPONSE.service,
      });
    } else if (durationCmp.status === "improved") {
      status = "improved";
    }
    suiteEntries.push({
      key,
      job: jobName,
      status,
      n_baseline_logs: baselineSuite.n_logs ?? 0,
      n_current_logs: currentSuitesAll.length,
      duration_s: durationCmp,
      cases_total: casesCmp,
      cases_skipped: skippedCmp,
      slowest_files: slowestFiles(currentSuitesAll, config.topFiles),
    });
  }

  const baselineFiles = baselineWorkflow.metrics?.files ?? {};
  const currentFileNames = new Set();
  for (const map of currentFileMaps) for (const name of map.keys()) currentFileNames.add(name);
  const fileFindings = [];
  const fileEntries = [];
  for (const [fileName, baselineFile] of Object.entries(baselineFiles).sort(([a], [b]) => a.localeCompare(b))) {
    const presentCurrent = currentFileMaps.map((map) => map.get(fileName) ?? null);
    const currentAll = presentCurrent.every(Boolean);
    if (!currentAll) {
      if (currentFileNames.has(fileName) || presentCurrent.some(Boolean)) {
        fileEntries.push({ file: fileName, status: "current_telemetry_missing", baseline: baselineFile, present_current: presentCurrent.filter(Boolean).length });
      }
      continue;
    }
    if ((baselineFile.ms?.n ?? 0) < minSuiteSamples) continue;
    const currentMs = statsFor("ms", presentCurrent.map((file) => file.ms));
    const currentTests = statsFor("tests", presentCurrent.map((file) => file.tests));
    const currentSkipped = statsFor("skipped", presentCurrent.map((file) => file.skipped));
    const msCmp = compareMetric("ms", baselineFile.ms, currentMs, config);
    const testsCmp = compareCount(baselineFile.tests, currentTests);
    const skippedCmp = compareCount(baselineFile.skipped, currentSkipped);
    const testsDelta = testsCmp?.baseline_median != null && testsCmp?.current_median != null ? testsCmp.current_median - testsCmp.baseline_median : 0;
    const skippedDelta = skippedCmp?.baseline_median != null && skippedCmp?.current_median != null ? skippedCmp.current_median - skippedCmp.baseline_median : 0;
    let status = msCmp.status === "regression" ? "regression" : msCmp.status === "improved" ? "improved" : "ok";
    if (testsDelta !== 0 || skippedDelta !== 0) {
      status = "coverage_change";
      coverageJobs.add(baselineFile.job ?? presentCurrent[0].job);
    } else if (msCmp.status === "regression") {
      fileFindings.push({
        kind: "timing_regression",
        cohort,
        workflow,
        scope: "file",
        target: fileName,
        job: baselineFile.job ?? presentCurrent[0].job,
        metric: "ms",
        baseline_median: msCmp.baseline_median,
        current_median: msCmp.current_median,
        delta: msCmp.delta,
        pct: msCmp.pct,
        threshold: msCmp.threshold,
        attribution: "service",
        component: "file",
        owner_response: OWNER_RESPONSE.service,
      });
    }
    if (status !== "ok" || testsDelta !== 0 || skippedDelta !== 0) {
      fileEntries.push({
        file: fileName,
        job: baselineFile.job ?? presentCurrent[0].job,
        status,
        ms: msCmp,
        tests: testsCmp,
        skipped: skippedCmp,
      });
    }
  }
  for (const fileName of [...currentFileNames].sort()) {
    if (!baselineFiles[fileName]) {
      fileEntries.push({ file: fileName, status: "new" });
    }
  }
  fileFindings.sort((a, b) => b.delta - a.delta);
  if (fileFindings.length > config.maxFileFindings) {
    result.telemetry.notes.push({ kind: "file_findings_omitted", count: fileFindings.length - config.maxFileFindings });
    fileFindings.length = config.maxFileFindings;
  }
  result.findings.push(...fileFindings);
  result.findings.push(...coverageFindings);

  // Job-level comparisons after suite coverage is known so added cases are not called service regressions.
  const baselineJobs = baselineWorkflow.metrics?.jobs ?? {};
  const allJobNames = new Set([...Object.keys(baselineJobs), ...currentJobValues.keys()]);
  const serviceJobRegressions = new Set();
  const queueJobRegressions = new Set();
  const jobEntries = [];
  for (const name of [...allJobNames].sort()) {
    const baselineJob = baselineJobs[name] ?? null;
    const currentJob = currentJobValues.get(name) ?? null;
    const entry = { name, required: requiredSet.has(name), status: "ok", metrics: {} };
    if (!baselineJob || !currentJob) {
      entry.status = baselineJob ? "insufficient_current_samples" : "new";
      jobEntries.push(entry);
      continue;
    }
    let hasRegression = false;
    let hasCoverage = false;
    for (const metric of JOB_METRICS) {
      const baselineStat = baselineJob[metric] ?? null;
      const currentStat = statsFor(metric, currentJob.get(metric) ?? []);
      const cmp = compareMetric(metric, baselineStat, currentStat, config);
      let status = cmp.status;
      if (status === "regression") {
        if ((metric === "exec_s" || metric === "test_s") && coverageJobs.has(name)) {
          status = "coverage_change";
          hasCoverage = true;
        } else {
          hasRegression = true;
          const attribution = metric === "queue_s" ? "queue" : "service";
          const component = metric === "queue_s" ? "queue" : metric.replace("_s", "");
          if (attribution === "queue") queueJobRegressions.add(name);
          else serviceJobRegressions.add(name);
          result.findings.push({
            kind: "timing_regression",
            cohort,
            workflow,
            scope: "job",
            target: name,
            job: name,
            metric,
            baseline_median: cmp.baseline_median,
            current_median: cmp.current_median,
            delta: cmp.delta,
            pct: cmp.pct,
            threshold: cmp.threshold,
            attribution,
            component,
            owner_response: attribution === "queue" ? OWNER_RESPONSE.queue : component === "setup" ? OWNER_RESPONSE.setup : OWNER_RESPONSE.service,
          });
        }
      } else if (status === "improved" && coverageJobs.has(name)) {
        status = "coverage_change";
        hasCoverage = true;
      }
      entry.metrics[metric] = { ...cmp, status };
      if (status === "coverage_change") hasCoverage = true;
    }
    if (hasRegression) entry.status = "regression";
    else if (hasCoverage) entry.status = "coverage_change";
    else if (JOB_METRICS.some((metric) => entry.metrics[metric]?.status === "improved")) entry.status = "improved";
    jobEntries.push(entry);
  }
  result.jobs = jobEntries;
  result.suites = suiteEntries;
  result.files = fileEntries.slice(0, config.maxReportEntries);

  const runMetricEntries = {};
  for (const metric of RUN_METRICS) {
    const baselineStat = baselineWorkflow.metrics?.run?.[metric] ?? null;
    const currentStat = statsFor(metric, currentRunMetricValues.get(metric) ?? []);
    const cmp = compareMetric(metric, baselineStat, currentStat, config);
    runMetricEntries[metric] = cmp;
    if (cmp.status === "regression") {
      let attribution = "service";
      let component = metric === "runner_seconds" ? "runner" : metric === "max_queue_s" || metric === "sum_queue_s" ? "queue" : "elapsed";
      if (metric === "max_queue_s" || metric === "sum_queue_s") attribution = "queue";
      else if (serviceJobRegressions.size > 0) attribution = "service";
      else if (queueJobRegressions.size > 0) attribution = "queue";
      else if (coverageJobs.size > 0) attribution = "coverage";
      result.findings.push({
        kind: "timing_regression",
        cohort,
        workflow,
        scope: "run",
        target: workflow,
        job: null,
        metric,
        baseline_median: cmp.baseline_median,
        current_median: cmp.current_median,
        delta: cmp.delta,
        pct: cmp.pct,
        threshold: cmp.threshold,
        attribution,
        component,
        owner_response: attribution === "queue" ? OWNER_RESPONSE.queue : attribution === "coverage" ? OWNER_RESPONSE.coverage : OWNER_RESPONSE.service,
      });
    }
  }
  result.runs = [{ name: "workflow", metrics: runMetricEntries }];
  result.current_summaries = selectedCurrent.map(compactRun);
  result.run_metrics = runMetricEntries;
  result.critical_path = {
    current_jobs: countValues(selectedCurrent.map((run) => run.critical_path_job)),
    baseline_jobs: baselineWorkflow.critical_path_jobs ?? {},
  };
  result.baseline_run_ids = baselineWorkflow.run_ids ?? [];
  const timingFindings = result.findings.filter((finding) => finding.kind === "timing_regression");
  const coverageOnly = result.findings.filter((finding) => finding.kind === "coverage_change");
  result.status = timingFindings.length ? "timing_regressions" : coverageOnly.length ? "coverage_changes" : "ok";
  return result;
};

const compactRun = (run) => ({
  run_id: run.run_id,
  workflow: run.workflow,
  head_sha: run.head_sha,
  run_attempt: run.run_attempt,
  elapsed_required_s: run.elapsed_required_s,
  critical_path_job: run.critical_path_job,
  max_job_exec_s: run.max_job_exec_s,
  max_queue_s: run.max_queue_s,
  runner_seconds: run.runner_seconds,
});

const countValues = (values) => {
  const counts = {};
  for (const value of values.filter(Boolean).sort()) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
};

const slowestFiles = (suites, topN) => {
  const stats = new Map();
  for (const suite of suites) {
    for (const file of suite.files) {
      if (!stats.has(file.file)) stats.set(file.file, []);
      stats.get(file.file).push(file.ms);
    }
  }
  return [...stats.entries()]
    .map(([file, values]) => ({ file, median_ms: statsFor("ms", values)?.median ?? null }))
    .sort((a, b) => (b.median_ms ?? 0) - (a.median_ms ?? 0) || a.file.localeCompare(b.file))
    .slice(0, topN);
};

const thresholdFor = (metric, baselineStat, config) => {
  const floor = config.noise.absFloor[metric] ?? 0;
  const relative = Math.abs(baselineStat.median) * config.noise.relative;
  const noise = 1.4826 * (baselineStat.mad ?? 0) * config.noise.multiplier;
  return Math.max(floor, relative, noise);
};

const compareMetric = (metric, baselineStat, currentStat, config) => {
  if (!baselineStat || !currentStat) {
    return {
      status: "missing",
      baseline_median: baselineStat?.median ?? null,
      current_median: currentStat?.median ?? null,
      baseline: baselineStat,
      current: currentStat,
      delta: null,
      pct: null,
      threshold: null,
    };
  }
  const threshold = roundForMetric(metric, thresholdFor(metric, baselineStat, config));
  const delta = roundForMetric(metric, currentStat.median - baselineStat.median);
  const pct = baselineStat.median ? round(delta / baselineStat.median, 3) : null;
  const status = delta >= threshold && delta > 0 ? "regression" : -delta >= threshold && delta < 0 ? "improved" : "ok";
  return {
    status,
    baseline_median: baselineStat.median,
    current_median: currentStat.median,
    baseline: baselineStat,
    current: currentStat,
    delta,
    pct,
    threshold,
  };
};

const compareCount = (baselineStat, currentStat) => {
  if (!baselineStat || !currentStat) {
    return {
      status: "missing",
      baseline_median: baselineStat?.median ?? null,
      current_median: currentStat?.median ?? null,
      baseline: baselineStat,
      current: currentStat,
      delta: null,
      pct: null,
    };
  }
  const delta = currentStat.median - baselineStat.median;
  return {
    status: delta === 0 ? "ok" : "changed",
    baseline_median: baselineStat.median,
    current_median: currentStat.median,
    baseline: baselineStat,
    current: currentStat,
    delta,
    pct: baselineStat.median ? round(delta / baselineStat.median, 3) : null,
  };
};

const summarizeWorkflowGroup = ({ cleanRuns, requiredContexts, jobNames, config }) => {
  const runStats = {};
  for (const metric of RUN_METRICS) runStats[metric] = statsFor(metric, cleanRuns.map((run) => run[metric]));
  const jobs = {};
  for (const name of [...jobNames].sort()) {
    jobs[name] = {};
    const entries = cleanRuns.map((run) => run.jobsByName.get(name)).filter(Boolean);
    for (const metric of JOB_METRICS) jobs[name][metric] = statsFor(metric, entries.map((job) => job[metric]));
  }
  const suiteKeys = [...new Set(cleanRuns.flatMap((run) => [...run.suitesByKey.keys()]))].sort();
  const suites = {};
  for (const key of suiteKeys) {
    const entries = cleanRuns.map((run) => run.suitesByKey.get(key)).filter((suite) => suite && suite.usable);
    if (!entries.length) continue;
    const jobName = entries[0].job;
    const metrics = {};
    for (const metric of SUITE_METRICS) {
      const map = {
        duration_s: "duration_s",
        cases_total: "cases_total",
        cases_passed: "cases_passed",
        cases_failed: "cases_failed",
        cases_skipped: "cases_skipped",
        files_count: "files_count",
      };
      metrics[metric] = statsFor(metric, entries.map((suite) => suite[map[metric]]));
    }
    suites[key] = { job: jobName, n_logs: entries.length, metrics };
  }
  const fileValues = new Map();
  for (const run of cleanRuns) {
    const byFile = new Map();
    for (const suite of run.suites) {
      if (!suite.usable) continue;
      for (const file of suite.files) {
        if (!byFile.has(file.file)) byFile.set(file.file, { ...file, job: suite.job });
      }
    }
    for (const [file, entry] of byFile) {
      if (!fileValues.has(file)) fileValues.set(file, []);
      fileValues.get(file).push(entry);
    }
  }
  const files = {};
  const fileEntries = [...fileValues.entries()].map(([file, entries]) => ({
    file,
    job: entries[0].job,
    ms: statsFor("ms", entries.map((entry) => entry.ms)),
    tests: statsFor("tests", entries.map((entry) => entry.tests)),
    skipped: statsFor("skipped", entries.map((entry) => entry.skipped)),
  }));
  fileEntries.sort((a, b) => (b.ms?.median ?? 0) - (a.ms?.median ?? 0) || a.file.localeCompare(b.file));
  for (const entry of fileEntries.slice(0, config.maxBaselineFiles)) files[entry.file] = entry;
  return {
    workflow: cleanRuns[0].workflow,
    job_names: [...jobNames].sort(),
    n_samples: cleanRuns.length,
    run_ids: cleanRuns.map((run) => run.run_id).filter((id) => id != null).sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true })),
    head_shas: [...new Set(cleanRuns.map((run) => run.head_sha).filter(Boolean))].sort(),
    critical_path_jobs: countValues(cleanRuns.map((run) => run.critical_path_job)),
    required_contexts: requiredContexts,
    metrics: { run: runStats, jobs, suites, files },
  };
};

export function buildBaseline(snapshotOrSnapshots, options = {}) {
  const config = mergeConfig(options);
  const snapshots = (Array.isArray(snapshotOrSnapshots) ? snapshotOrSnapshots : [snapshotOrSnapshots]).map((snapshot) =>
    normalizeSnapshot(snapshot),
  );
  const requiredContexts = resolveRequiredContexts(snapshots, null);
  const expectedJobs = inferExpectedJobs(snapshots);
  const requiredSet = new Set(requiredContexts);
  const analyzed = snapshots.flatMap((snapshot) => snapshot.runs.map((rawRun) => analyzeRun(rawRun, { required: requiredSet, expectedJobs, config })));
  const cohorts = {};
  for (const cohort of ["main", "pull_request"]) {
    const workflows = {};
    const byWorkflow = new Map();
    for (const run of analyzed) {
      if (run.cohort !== cohort || !isClean(run)) continue;
      if (!byWorkflow.has(run.workflow)) byWorkflow.set(run.workflow, []);
      byWorkflow.get(run.workflow).push(run);
    }
    for (const [workflow, cleanRuns] of [...byWorkflow.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const jobNames = expectedJobs.get(workflow) ?? [];
      if (!jobNames.length) continue;
      if (cleanRuns.length < config.minBaselineSamples) {
        throw new Error(
          `insufficient clean baseline samples for ${cohort}/${workflow}: ${cleanRuns.length} < ${config.minBaselineSamples}`,
        );
      }
      workflows[workflow] = summarizeWorkflowGroup({ cleanRuns, requiredContexts, jobNames, config });
    }
    if (Object.keys(workflows).length) cohorts[cohort] = { workflows };
  }
  if (!Object.keys(cohorts).length) throw new Error("no clean baseline samples found for main or pull_request");
  return {
    schema: BASELINE_SCHEMA,
    required_contexts: requiredContexts,
    min_baseline_samples: config.minBaselineSamples,
    min_suite_baseline_samples: config.minSuiteBaselineSamples,
    noise: config.noise,
    cohorts,
  };
}

const validateBaseline = (baseline) => {
  if (!baseline || typeof baseline !== "object" || baseline.schema !== BASELINE_SCHEMA) {
    throw new Error(`unsupported baseline schema (expected ${BASELINE_SCHEMA})`);
  }
  if (!baseline.cohorts || typeof baseline.cohorts !== "object") throw new Error("baseline is missing cohorts");
  return baseline;
};

const addExcluded = (lists, run) => {
  const compact = {
    run_id: run.run_id,
    workflow: run.workflow,
    head_sha: run.head_sha,
    run_attempt: run.run_attempt,
    conclusion: run.conclusion,
    status: run.status,
    reasons: run.exclusion.incomplete_reasons ?? [],
    ...(run.exclusion.missing_jobs?.length ? { missing_jobs: run.exclusion.missing_jobs.slice(0, 20) } : {}),
    ...(run.exclusion.extra_jobs?.length ? { extra_jobs: run.exclusion.extra_jobs.slice(0, 20) } : {}),
    runner_seconds: run.runner_seconds,
    max_queue_s: run.max_queue_s,
  };
  if (run.flags.includes("rerun")) lists.reruns.push({ ...compact, run_attempt: run.run_attempt });
  if (run.flags.includes("cancelled")) lists.cancelled.push(compact);
  if (run.flags.includes("failed")) lists.failed.push({ ...compact, first_failure: run.first_failure });
  if (run.flags.includes("incomplete")) lists.incomplete.push(compact);
};

export function buildReport({ snapshot, snapshots, baseline: baselineInput = null, options = {} } = {}) {
  const config = mergeConfig(options);
  const rawSnapshots = snapshots ?? (snapshot ? [snapshot] : []);
  if (!rawSnapshots.length) throw new Error("buildReport requires snapshot or snapshots");
  const normalized = rawSnapshots.map((entry) => normalizeSnapshot(entry));
  const baseline = baselineInput ? validateBaseline(baselineInput) : null;
  const requiredContexts = resolveRequiredContexts(normalized, baseline);
  const expectedJobs = resolveExpectedJobs(normalized, baseline);
  const requiredSet = new Set(requiredContexts);
  const analyzed = normalized.flatMap((snap) => snap.runs.map((rawRun) => analyzeRun(rawRun, { required: requiredSet, expectedJobs, config })));
  const excluded = { reruns: [], cancelled: [], failed: [], incomplete: [] };
  for (const run of analyzed) if (!isClean(run)) addExcluded(excluded, run);

  const missingTelemetry = [];
  for (const run of analyzed) {
    for (const entry of run.telemetry) {
      missingTelemetry.push({ run_id: run.run_id, workflow: run.workflow, cohort: run.cohort, job: entry.job, reason: entry.reason });
    }
  }
  const cappedMissing = missingTelemetry.slice(0, config.maxReportEntries);
  const missingCounts = countValues(missingTelemetry.map((entry) => entry.reason));

  const workflowsForCohort = new Map();
  for (const cohort of ["main", "pull_request"]) {
    const names = new Set([
      ...Object.keys(baseline?.cohorts?.[cohort]?.workflows ?? {}),
      ...new Set(analyzed.filter((run) => run.cohort === cohort).map((run) => run.workflow)),
    ]);
    workflowsForCohort.set(cohort, [...names].sort());
  }
  const cohorts = {};
  for (const cohort of ["main", "pull_request"]) {
    const workflows = {};
    for (const workflow of workflowsForCohort.get(cohort)) {
      workflows[workflow] = compareGroupCohortWorkflow({
        runs: analyzed,
        cohort,
        workflow,
        baseline,
        config,
        requiredSet,
        snapshots: normalized,
      });
    }
    cohorts[cohort] = { workflows };
  }

  const slowFiles = (() => {
    const fileMap = new Map();
    for (const cohort of ["main", "pull_request"]) {
      const runs = analyzed.filter((run) => run.cohort === cohort && isClean(run));
      for (const run of runs) {
        for (const suite of run.suites) {
          if (!suite.usable) continue;
          for (const file of suite.files) {
            if (!fileMap.has(file.file)) fileMap.set(file.file, { file: file.file, values: [], jobs: new Set() });
            fileMap.get(file.file).values.push(file.ms);
            fileMap.get(file.file).jobs.add(suite.job);
          }
        }
      }
    }
    return [...fileMap.values()]
      .map((entry) => ({
        file: entry.file,
        median_ms: statsFor("ms", entry.values)?.median ?? null,
        observed_in_runs: entry.values.length,
        jobs: [...entry.jobs].sort(),
      }))
      .sort((a, b) => (b.median_ms ?? 0) - (a.median_ms ?? 0) || a.file.localeCompare(b.file))
      .slice(0, config.topFiles);
  })();

  const baselineSummary = baseline
    ? {
        provided: true,
        schema: baseline.schema,
        required_contexts: baseline.required_contexts,
        cohorts: Object.fromEntries(
          Object.entries(baseline.cohorts).map(([cohort, data]) => [
            cohort,
            {
              workflows: Object.fromEntries(
                Object.entries(data.workflows ?? {}).map(([workflow, wf]) => [
                  workflow,
                  { n_samples: wf.n_samples, run_ids: wf.run_ids, job_names: wf.job_names },
                ]),
              ),
            },
          ]),
        ),
      }
    : { provided: false };

  const report = {
    schema: REPORT_SCHEMA,
    advisory: true,
    inputs: {
      run_count: analyzed.length,
      cohorts: [...new Set(analyzed.map((run) => run.cohort))].sort(),
      workflows: [...new Set(analyzed.map((run) => run.workflow))].sort(),
    },
    baseline: baselineSummary,
    baseline_refresh: { mode: "explicit_only", automatic: false, modified_by_report: false },
    config: {
      min_baseline_samples: config.minBaselineSamples,
      min_suite_baseline_samples: config.minSuiteBaselineSamples,
      min_current_samples: config.minCurrentSamples,
      current_window: config.currentWindow,
      noise: config.noise,
      max_log_bytes: config.maxLogBytes,
      max_runs: config.maxRuns,
      top_files: config.topFiles,
      raw_logs_retained: false,
      redaction: {
        raw_log_lines_in_report: false,
        emitted_paths: "validated repo-relative test paths only",
        omitted_fields: ["branch names", "URLs", "runner names", "raw log text", "emails/tokens"],
      },
    },
    cohorts,
    excluded,
    missing_telemetry: {
      counts: missingCounts,
      entries: cappedMissing,
      omitted: Math.max(0, missingTelemetry.length - cappedMissing.length),
    },
    slow_files: slowFiles,
    owner_response_path: [
      "1. Advisory report only: never gates merges or required checks.",
      "2. Attribute timing changes to queue, service/setup, coverage or incomplete evidence.",
      "3. Confirm a regression on a repeat sample or explicit rerun; never treat missing execution as a speedup.",
      "4. Link an owner follow-up for the owning job/suite/workflow only when confirmed.",
      "5. Refresh baselines explicitly with --write-baseline after accepting coverage or environment changes.",
    ],
    opt_out_and_rollback: {
      opt_out: "Do not run this script; nothing is scheduled, wired into workflows, or notified automatically.",
      rollback: "Delete scripts/ci-performance-report.mjs, its test and the TESTING.md section, or revert the commit.",
    },
  };
  return report;
}

const fmtValue = (value, metric) => {
  if (value == null) return "n/a";
  if (metric === "ms") return `${Math.round(value)}ms`;
  if (metric === "rounded_minutes") return `${Math.round(value)}min`;
  if (["cases_total", "cases_passed", "cases_failed", "cases_skipped", "files_count", "tests", "skipped"].includes(metric)) return String(value);
  return `${value}s`;
};

const fmtDelta = (delta, metric) => {
  if (delta == null) return "n/a";
  const sign = delta > 0 ? "+" : "";
  if (metric === "ms") return `${sign}${Math.round(delta)}ms`;
  if (["cases_total", "cases_passed", "cases_failed", "cases_skipped", "files_count", "tests", "skipped"].includes(metric)) return `${sign}${delta}`;
  return `${sign}${delta}s`;
};

export function renderMarkdown(report) {
  const lines = [];
  lines.push("# CI performance report (advisory)");
  lines.push("");
  lines.push(
    "Advisory comparison of existing run metadata and logs only. No workflow, schedule, notification, required check or extra suite run is created.",
  );
  lines.push(
    `Inputs: ${report.inputs.run_count} run(s); baseline: ${report.baseline.provided ? "provided (read-only)" : "not provided"}; raw logs retained in report: no.`,
  );
  lines.push("");
  for (const cohort of ["main", "pull_request"]) {
    const workflows = Object.entries(report.cohorts?.[cohort]?.workflows ?? {});
    if (!workflows.length) continue;
    for (const [workflow, data] of workflows) {
      lines.push(`## ${cohort} / ${workflow}`);
      lines.push(
        `Status: **${data.status}** | baseline samples: ${data.baseline_samples} | current samples: ${data.current_samples} (${data.current_run_ids.join(", ") || "none"})`,
      );
      if (data.critical_path) {
        lines.push(
          `Critical path: current winner(s) ${JSON.stringify(data.critical_path.current_jobs)}; baseline ${JSON.stringify(data.critical_path.baseline_jobs)}.`,
        );
      }
      const findings = data.findings ?? [];
      if (findings.length) {
        lines.push("");
        lines.push("### Findings");
        for (const finding of findings) {
          const scope = finding.job && finding.scope !== "job" ? `${finding.scope} ${finding.target} (job ${finding.job})` : `${finding.scope} ${finding.target}`;
          lines.push(
            `- **${finding.kind}** [${finding.attribution}/${finding.component}] ${scope} \`${finding.metric}\`: ${fmtValue(finding.baseline_median, finding.metric)} → ${fmtValue(finding.current_median, finding.metric)} (${fmtDelta(finding.delta, finding.metric)}${
              finding.pct != null ? `, ${Math.round(finding.pct * 100)}%` : ""
            }${finding.threshold != null ? `, threshold ${fmtDelta(finding.threshold, finding.metric)}` : ""}). ${finding.owner_response}`,
          );
        }
      } else {
        lines.push("Findings: none.");
      }
      if (data.telemetry?.insufficient_baseline_suites?.length) {
        lines.push(
          `Insufficient baseline suite logs (n < ${report.config.min_suite_baseline_samples}): ${data.telemetry.insufficient_baseline_suites
            .map((entry) => `${entry.key} (n=${entry.n_logs})`)
            .join(", ")}.`,
        );
      }
      if (data.telemetry?.missing_current_suites?.length) {
        lines.push(
          `Current suite logs missing: ${data.telemetry.missing_current_suites.map((entry) => `${entry.key} (${entry.available}/${entry.expected})`).join(", ")}.`,
        );
      }
      if (data.jobs?.length) {
        lines.push("");
        lines.push("| Job | queue | exec | setup | test | status |");
        lines.push("| --- | ---: | ---: | ---: | ---: | --- |");
        for (const job of data.jobs) {
          const cell = (metric) => {
            const cmp = job.metrics?.[metric];
            if (!cmp) return "n/a";
            if (cmp.baseline_median == null && cmp.current_median == null) return "n/a";
            const delta = cmp.delta == null ? "" : ` (${fmtDelta(cmp.delta, metric)})`;
            return `${fmtValue(cmp.baseline_median, metric)} → ${fmtValue(cmp.current_median, metric)}${delta}`;
          };
          lines.push(`| ${job.name} | ${cell("queue_s")} | ${cell("exec_s")} | ${cell("setup_s")} | ${cell("test_s")} | ${job.status} |`);
        }
      }
      if (data.suites?.length) {
        lines.push("");
        lines.push("| Suite | duration | cases | skipped | status |");
        lines.push("| --- | ---: | ---: | ---: | --- |");
        for (const suite of data.suites.filter((entry) => entry.duration_s || entry.status !== "new").slice(0, 40)) {
          const cell = (cmp, metric) =>
            !cmp || (cmp.baseline_median == null && cmp.current_median == null)
              ? "n/a"
              : `${fmtValue(cmp.baseline_median, metric)} → ${fmtValue(cmp.current_median, metric)}`;
          lines.push(
            `| ${suite.key} | ${cell(suite.duration_s, "duration_s")} | ${cell(suite.cases_total, "cases_total")} | ${cell(suite.cases_skipped, "cases_skipped")} | ${suite.status} |`,
          );
        }
      }
      if (data.files?.length) {
        lines.push("");
        lines.push("### Changed files");
        for (const file of data.files.slice(0, 20)) {
          const detail = file.ms
            ? ` ${fmtValue(file.ms.baseline_median, "ms")} → ${fmtValue(file.ms.current_median, "ms")}`
            : "";
          lines.push(`- \`${file.file}\` [${file.status}]${detail}`);
        }
        if (data.files.length > 20) lines.push(`- ... ${data.files.length - 20} more file entries omitted`);
      }
      lines.push("");
    }
  }
  const excludedCounts = Object.fromEntries(Object.entries(report.excluded).map(([key, list]) => [key, list.length]));
  lines.push("## Excluded evidence (never counted as clean samples)");
  lines.push(JSON.stringify(excludedCounts));
  for (const [key, list] of Object.entries(report.excluded)) {
    if (!list.length) continue;
    lines.push(`- ${key}: ${list.map((entry) => `${entry.run_id} (${entry.workflow}${entry.reasons?.length ? `: ${entry.reasons.slice(0, 2).join(",")}` : ""})`).join("; ")}`);
  }
  lines.push("");
  lines.push("## Missing telemetry");
  lines.push(JSON.stringify(report.missing_telemetry.counts));
  if (report.missing_telemetry.omitted) lines.push(`(${report.missing_telemetry.omitted} entries omitted from the report bound)`);
  lines.push("");
  lines.push("## Slow files (current clean runs, median ms)");
  if (!report.slow_files.length) lines.push("No parsed Vitest file telemetry in current clean runs.");
  for (const file of report.slow_files) lines.push(`- \`${file.file}\`: ${file.median_ms == null ? "n/a" : `${file.median_ms}ms`} (${file.jobs.join(", ")})`);
  lines.push("");
  lines.push("## Baseline policy, opt-out and rollback");
  lines.push(`Noise: relative ${Math.round(report.config.noise.relative * 100)}%, multiplier ${report.config.noise.multiplier}, absolute floors ${JSON.stringify(report.config.noise.absFloor)}.`);
  lines.push(`Baseline refresh: explicit only via --write-baseline; report never modifies a baseline file. Minimum baseline samples: ${report.config.min_baseline_samples} (suite logs: ${report.config.min_suite_baseline_samples}).`);
  lines.push(`Opt-out: ${report.opt_out_and_rollback.opt_out}`);
  lines.push(`Rollback: ${report.opt_out_and_rollback.rollback}`);
  lines.push("");
  lines.push("## Owner response path");
  for (const step of report.owner_response_path) lines.push(`- ${step}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

const USAGE = `Usage: node scripts/ci-performance-report.mjs --input <snapshot-dir-or-json> [--input ...] [--baseline <baseline.json>] [--write-baseline <baseline.json>] [--format md|json] [--out <file>] [--top-files N] [--current-window N]`;

const parsePositiveInt = (value, name) => {
  if (value == null) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
};

export function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        input: { type: "string", multiple: true, short: "i" },
        baseline: { type: "string" },
        "write-baseline": { type: "string" },
        format: { type: "string", default: "md" },
        out: { type: "string" },
        "top-files": { type: "string" },
        "current-window": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });
    if (values.help) {
      io.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const inputs = values.input ?? [];
    if (!inputs.length) throw new Error("at least one --input is required");
    if (!["md", "json"].includes(values.format)) throw new Error("--format must be md or json");
    const options = {};
    const topFiles = parsePositiveInt(values["top-files"], "--top-files");
    const currentWindow = parsePositiveInt(values["current-window"], "--current-window");
    if (topFiles != null) options.topFiles = topFiles;
    if (currentWindow != null) options.currentWindow = currentWindow;
    const snapshots = inputs.map((inputPath) => loadInput(inputPath));
    let baseline = values.baseline ? JSON.parse(fs.readFileSync(values.baseline, "utf8")) : null;
    if (baseline) validateBaseline(baseline);
    if (values["write-baseline"]) {
      const newBaseline = buildBaseline(snapshots, options);
      fs.writeFileSync(values["write-baseline"], `${JSON.stringify(newBaseline, null, 2)}\n`);
      baseline = newBaseline;
    }
    const report = buildReport({ snapshots, baseline, options });
    const output = values.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report);
    if (values.out) fs.writeFileSync(values.out, output);
    else io.stdout.write(output);
    return 0;
  } catch (error) {
    io.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`);
    return 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = runCli(process.argv.slice(2));
  if (code) process.exitCode = code;
}
