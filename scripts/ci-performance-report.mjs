#!/usr/bin/env node
/**
 * Advisory CI performance comparison from existing run metadata and logs.
 *
 * Offline and read-only: no network calls, subprocesses, suite launches,
 * workflows, schedules, notifications or timing assertions. Reads pre-collected
 * GitHub Actions run/job JSON and optional job logs, compares clean main and
 * pull_request cohorts against an explicit baseline, and attributes timing
 * changes to queue, service (setup/runner/test work), coverage (case/skip
 * changes) or incomplete/missing evidence.
 *
 * Snapshot directory (bounded, redacted before retention):
 *   run-<runId>.json     gh api repos/<owner>/<repo>/actions/runs/<runId>
 *   jobs-<runId>.json    gh api repos/<owner>/<repo>/actions/runs/<runId>/jobs?per_page=100
 *   logs/<jobId>.log     optional: gh run view --job <jobId> --log
 * Snapshot JSON: `{ schema, required_contexts?, runs: [{ run, jobs, logs? }] }`.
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
  maxJobsPerRun: 100,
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
      duration_s: 5,
      ms: 1000,
    },
  },
};

const RUN_METRICS = ["elapsed_required_s", "elapsed_full_s", "runner_seconds", "max_queue_s", "sum_queue_s", "max_job_exec_s"];
const JOB_METRICS = ["queue_s", "exec_s", "setup_s", "test_s"];
const SUITE_METRICS = ["duration_s", "cases_total", "cases_skipped"];
const COUNT_METRICS = new Set(["cases_total", "cases_skipped", "files_count", "tests", "skipped"]);
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure", "action_required"]);
// Real Actions logs carry ESC CSI; `gh run view --log` text can carry literal `^[[` CSI.
const ANSI_RE = /(?:\u001b|\^\[)\[[0-9;?]*[ -/]*[@-~]/g;
const TEST_STEP_HINTS = [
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
};

const REDACTIONS = [
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, "[redacted]"],
  [/\bwww\.[^\s<>"']+/gi, "[redacted]"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted]"],
  [/\b(?:gh[pousr]|github_pat|glpat)[_-][A-Za-z0-9_-]+/gi, "[redacted]"],
  [/\b(?:Bearer|Basic)\s+\S+/gi, "[redacted]"],
  [/\b(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|authorization)\b\s*[:=]\s*\S+/gi, "[redacted]"],
  [/\b[A-Za-z0-9+/_=-]{32,}\b/g, "[redacted]"],
];
const stripAnsi = (value) => value.replace(ANSI_RE, "");
const safeLabel = (value, max = 160) => {
  if (typeof value !== "string") return "";
  let clean = value.replace(/[\u0000-\u001f\u007f]/g, " ");
  for (const [pattern, replacement] of REDACTIONS) clean = clean.replace(pattern, replacement);
  return clean.trim().slice(0, max);
};
const safeSha = (value) => (typeof value === "string" && /^[0-9a-f]{6,40}$/i.test(value) ? value.toLowerCase() : null);
const safeId = (value) =>
  (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(value))
    ? String(value)
    : null;
const toMs = (value) => {
  if (!value || typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};
const round = (value, digits = 2) => (value == null || !Number.isFinite(value) ? null : Number(value.toFixed(digits)));
const seconds = (start, end) => (start == null || end == null ? null : Math.max(0, (end - start) / 1000));
const medianOf = (sorted) => {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};
const roundMetric = (metric, value) => {
  if (value == null || !Number.isFinite(value)) return null;
  if (metric === "ms") return Math.round(value);
  if (COUNT_METRICS.has(metric)) return Number.isInteger(value) ? value : round(value, 2);
  return round(value, 2);
};

export function safeTestPath(raw) {
  if (typeof raw !== "string") return null;
  const p = raw.trim().replace(/^\.\//, "");
  if (!p || p.startsWith("/") || p.includes("\\") || p.includes("~") || /^[A-Za-z]:/.test(p)) return null;
  if (/[\s"'`$<>|;]/.test(p)) return null;
  if (p.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  if (!/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p)) return null;
  return p.slice(0, 300);
}

export function statsFor(metric, values) {
  const clean = values
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .map((value) => roundMetric(metric, value))
    .sort((a, b) => a - b);
  if (!clean.length) return null;
  const median = medianOf(clean);
  const mad = medianOf(clean.map((value) => Math.abs(value - median)).sort((a, b) => a - b));
  return { n: clean.length, median: roundMetric(metric, median), mad: roundMetric(metric, mad), min: clean[0], max: clean[clean.length - 1] };
}

const parseCounts = (text) => {
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const match of String(text).matchAll(/(\d+)\s+(passed|failed|skipped)\b/g)) counts[match[2]] += Number(match[1]);
  return counts;
};

const FILE_LINE_RE = /^\s*([✓×❯↓])\s+(\S+)\s+\(\s*(\d+)\s+tests?\b([^)]*)\)\s*([\d.]+)\s*ms\s*$/;
const TEST_FILES_RE = /^\s*Test Files\s+(.+?)\s+\((\d+)\)\s*$/;
const TESTS_RE = /^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/;
const DURATION_RE = /\bDuration\s+([\d.]+)\s*s\b/;
const TIMESTAMP_RE = /(?:^|\t)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s?(.*)$/;

/**
 * Parse one job log for Vitest suites and failure markers. Handles both raw
 * Actions timestamps and `gh run view --job --log` prefixes; raw log lines are
 * never returned.
 */
export function parseJobLog(text, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_CONFIG.maxLogBytes;
  let truncated = false;
  let input = typeof text === "string" ? text : "";
  if (Buffer.byteLength(input, "utf8") > maxBytes) {
    truncated = true;
    input = Buffer.from(input, "utf8").subarray(0, maxBytes).toString("utf8");
  }
  const suites = [];
  const markers = [];
  let block = null;
  const newBlock = () => ({ files: new Map(), filesCount: null, tests: null, duration_s: null });
  const finish = () => {
    if (!block) return;
    const { files, filesCount, tests, duration_s } = block;
    block = null;
    if (!files.size && !tests && !duration_s && filesCount == null) return;
    const list = [...files.values()];
    const cases = tests ?? {
      total: list.reduce((sum, file) => sum + file.tests, 0),
      passed: list.reduce((sum, file) => sum + Math.max(0, file.tests - file.skipped - file.failed), 0),
      failed: list.reduce((sum, file) => sum + file.failed, 0),
      skipped: list.reduce((sum, file) => sum + file.skipped, 0),
    };
    suites.push({
      duration_s: duration_s == null ? null : round(duration_s, 2),
      cases_total: tests ? tests.total : list.length ? cases.total : null,
      cases_passed: tests ? tests.passed : list.length ? cases.passed : null,
      cases_failed: tests ? tests.failed : list.length ? cases.failed : null,
      cases_skipped: tests ? tests.skipped : list.length ? cases.skipped : null,
      files_count: filesCount ?? (list.length || null),
      files: list,
      summary_present: Boolean(tests),
      truncated,
    });
  };
  const addMarker = (marker) => {
    if (markers.length < 200) markers.push(marker);
  };

  for (const rawLine of input.split(/\r?\n/)) {
    const cleanLine = stripAnsi(rawLine.replace(/^\ufeff/, ""));
    const tm = cleanLine.match(TIMESTAMP_RE);
    const at = tm ? toMs(tm[1]) : null;
    const body = tm ? tm[2] : cleanLine;
    if (/RUN\s+v\d/.test(body)) {
      finish();
      continue;
    }
    const fileMatch = body.match(FILE_LINE_RE);
    if (fileMatch) {
      const file = safeTestPath(fileMatch[2]);
      const rest = fileMatch[4] || "";
      const symbol = fileMatch[1];
      if (file) {
        block ??= newBlock();
        block.files.set(file, {
          file,
          tests: Number(fileMatch[3]),
          skipped: Number((rest.match(/\|\s*(\d+)\s+skipped\b/) || [])[1] || 0),
          failed: Number((rest.match(/\|\s*(\d+)\s+failed\b/) || [])[1] || 0),
          ms: Math.round(Number(fileMatch[5])),
        });
        if (symbol === "×" || symbol === "❯") addMarker({ at, kind: "file-failure", file });
      }
      continue;
    }
    const fileSummary = body.match(TEST_FILES_RE);
    if (fileSummary) {
      block ??= newBlock();
      block.filesCount = Number(fileSummary[2]);
      continue;
    }
    const testsSummary = body.match(TESTS_RE);
    if (testsSummary) {
      block ??= newBlock();
      block.tests = { total: Number(testsSummary[2]), ...parseCounts(testsSummary[1]) };
      if (block.tests.failed > 0) addMarker({ at, kind: "tests-summary-failed", file: null });
      continue;
    }
    const duration = body.match(DURATION_RE);
    if (duration) {
      block ??= newBlock();
      block.duration_s = Number(duration[1]);
      finish();
      continue;
    }
    if (/^\s*FAIL\s+/.test(body)) {
      addMarker({ at, kind: "fail-summary", file: safeTestPath(body.trim().split(/\s+/)[1] || "") });
    } else if (/(?:^|\s)error TS\d+:/.test(body)) {
      addMarker({ at, kind: "type-error", file: null });
    } else if (/^\s*✖\s+failing tests:/.test(body)) {
      addMarker({ at, kind: "failing-tests-summary", file: null });
    } else if (/^\s*(?:not ok \d+ - |✖\s+(?!failing tests:))/.test(body)) {
      addMarker({ at, kind: "node-test-fail", file: null });
    }
  }
  finish();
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

export function normalizeSnapshot(raw, options = {}) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.runs)) throw new Error("snapshot must contain a runs array");
  const maxRuns = options.maxRuns ?? DEFAULT_CONFIG.maxRuns;
  const maxJobsPerRun = options.maxJobsPerRun ?? DEFAULT_CONFIG.maxJobsPerRun;
  if (raw.runs.length > maxRuns) throw new Error(`snapshot has ${raw.runs.length} runs (limit ${maxRuns})`);
  const runs = raw.runs.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error("snapshot run entry must be an object");
    const runRaw = item.run && typeof item.run === "object" ? item.run : item;
    const jobsRaw = Array.isArray(item.jobs) ? item.jobs : [];
    if (jobsRaw.length > maxJobsPerRun) {
      throw new Error(`run entry ${index} has ${jobsRaw.length} jobs (limit ${maxJobsPerRun})`);
    }
    const logs = {};
    for (const [key, value] of Object.entries(item.logs && typeof item.logs === "object" && !Array.isArray(item.logs) ? item.logs : {})) {
      const jobId = safeId(key);
      if (jobId && typeof value === "string") logs[jobId] = value;
    }
    return {
      run: normalizeRunMeta({ ...runRaw, jobs_total: item.jobs_total ?? runRaw.jobs_total }),
      jobs: jobsRaw.map(normalizeJobMeta),
      logs,
    };
  });
  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    required_contexts: Array.isArray(raw.required_contexts) ? raw.required_contexts.map((v) => safeLabel(v, 160)).filter(Boolean) : null,
    runs,
  };
  Object.defineProperty(snapshot, "_normalized", { value: true });
  return snapshot;
}

const asSnapshot = (value, config = DEFAULT_CONFIG) => {
  const maxRuns = config.maxRuns ?? DEFAULT_CONFIG.maxRuns;
  const maxJobsPerRun = config.maxJobsPerRun ?? DEFAULT_CONFIG.maxJobsPerRun;
  if (value?._normalized) {
    if (value.runs.length > maxRuns) throw new Error(`snapshot has ${value.runs.length} runs (limit ${maxRuns})`);
    if (value.runs.some((run) => run.jobs.length > maxJobsPerRun)) {
      throw new Error(`snapshot run has more than ${maxJobsPerRun} jobs`);
    }
    return value;
  }
  return normalizeSnapshot(value, { maxRuns, maxJobsPerRun });
};

const readLogText = (filePath, maxBytes) => {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`not a regular file: ${path.basename(filePath)}`);
  const length = Math.min(stat.size, maxBytes + 1);
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, 0);
    return buffer.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
};

const readJsonBounded = (filePath, maxBytes, label) => {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`${label} must be a regular file: ${path.basename(filePath)}`);
  if (stat.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} byte bound: ${path.basename(filePath)}`);
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
};

export function loadInput(inputPath, options = {}) {
  const maxBytes = options.maxInputBytes ?? DEFAULT_CONFIG.maxInputBytes;
  const maxLogBytes = options.maxLogBytes ?? DEFAULT_CONFIG.maxLogBytes;
  const maxRuns = options.maxRuns ?? DEFAULT_CONFIG.maxRuns;
  const maxJobsPerRun = options.maxJobsPerRun ?? DEFAULT_CONFIG.maxJobsPerRun;
  const stat = fs.statSync(inputPath);
  if (stat.isFile()) {
    const raw = readJsonBounded(inputPath, maxBytes, "input");
    if (raw?.schema && raw.schema !== SNAPSHOT_SCHEMA) throw new Error(`unsupported snapshot schema: ${String(raw.schema)}`);
    return normalizeSnapshot(raw, { maxRuns, maxJobsPerRun });
  }
  if (!stat.isDirectory()) throw new Error("input must be a snapshot JSON file or directory");
  const runFiles = fs
    .readdirSync(inputPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^run-.*\.json$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (!runFiles.length) throw new Error("snapshot directory has no run-*.json files");
  if (runFiles.length > maxRuns) throw new Error(`snapshot directory has ${runFiles.length} runs (limit ${maxRuns})`);
  const logsDir = path.join(inputPath, "logs");
  const hasLogs = fs.existsSync(logsDir) && fs.statSync(logsDir).isDirectory();
  const runs = runFiles.map((runFile) => {
    const runRaw = readJsonBounded(path.join(inputPath, runFile), maxBytes, "run file");
    const runId = safeId(runRaw.id);
    if (!runId) throw new Error(`run file missing id: ${runFile}`);
    const jobsRaw = readJsonBounded(path.join(inputPath, `jobs-${runId}.json`), maxBytes, "jobs file");
    const jobs = Array.isArray(jobsRaw) ? jobsRaw : Array.isArray(jobsRaw.jobs) ? jobsRaw.jobs : null;
    if (!jobs) throw new Error(`jobs file has no jobs array: jobs-${runId}.json`);
    if (jobs.length > maxJobsPerRun) throw new Error(`jobs file has ${jobs.length} jobs (limit ${maxJobsPerRun}): jobs-${runId}.json`);
    const jobsTotal = !Array.isArray(jobsRaw) && Number.isInteger(jobsRaw.total_count) ? jobsRaw.total_count : jobs.length;
    const logs = {};
    if (hasLogs) {
      const seenJobIds = new Set();
      for (const job of jobs) {
        const jobId = safeId(job?.id);
        if (!jobId || seenJobIds.has(jobId)) continue;
        seenJobIds.add(jobId);
        const found = [`job-${jobId}.log`, `${jobId}.log`].map((name) => path.join(logsDir, name)).find((candidate) => fs.existsSync(candidate));
        if (found) logs[jobId] = readLogText(found, maxLogBytes);
      }
    }
    return { run: { ...runRaw, jobs_total: jobsTotal }, jobs, logs };
  });
  return normalizeSnapshot({ schema: SNAPSHOT_SCHEMA, runs }, { maxRuns, maxJobsPerRun });
}

const resolveRequiredContexts = (snapshots, baseline) => {
  if (Array.isArray(baseline?.required_contexts) && baseline.required_contexts.length) return baseline.required_contexts;
  for (const snapshot of snapshots) if (snapshot.required_contexts?.length) return snapshot.required_contexts;
  return DEFAULT_REQUIRED_CONTEXTS;
};

const workflowKey = (cohort, workflow) => `${cohort}\u0000${workflow}`;

const inferExpectedJobs = (snapshots) => {
  const perKey = new Map();
  for (const snapshot of snapshots) {
    for (const rawRun of snapshot.runs) {
      const cohorts = cohortOf(rawRun.run.event);
      const workflow = rawRun.run.workflow || "unknown";
      const names = [...new Set(rawRun.jobs.map((job) => job.name).filter(Boolean))].sort();
      if (!names.length) continue;
      const groupKey = workflowKey(cohorts, workflow);
      const counts = perKey.get(groupKey) ?? new Map();
      const key = names.join("\n");
      const current = counts.get(key) ?? { count: 0, names };
      current.count += 1;
      counts.set(key, current);
      perKey.set(groupKey, counts);
    }
  }
  const result = new Map();
  for (const [groupKey, counts] of perKey) {
    const best = [...counts.values()].sort(
      (a, b) => b.count - a.count || b.names.length - a.names.length || a.names.join("\n").localeCompare(b.names.join("\n")),
    )[0];
    result.set(groupKey, best.names);
  }
  return result;
};

const resolveExpectedJobs = (snapshots, baseline) => {
  const expected = new Map();
  for (const [cohort, data] of Object.entries(baseline?.cohorts ?? {})) {
    for (const [workflow, workflowData] of Object.entries(data?.workflows ?? {})) {
      if (workflowData?.job_names?.length) expected.set(workflowKey(cohort, workflow), [...workflowData.job_names].sort());
    }
  }
  for (const [groupKey, names] of inferExpectedJobs(snapshots)) if (!expected.has(groupKey)) expected.set(groupKey, names);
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
const countValues = (values) => {
  const counts = new Map();
  for (const value of values.filter(Boolean).sort()) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Object.fromEntries(counts);
};
const suiteList = (run) => [...run.suitesByKey.values()];

const findTestStep = (steps) => {
  const matches = steps.filter(
    (step) =>
      TEST_STEP_HINTS.some((hint) => step.name.includes(hint)) &&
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
  const exec_s = started != null && completed != null ? round(seconds(started, completed)) : null;
  const step = findTestStep(job.steps);
  const test_s = step && started != null ? round(seconds(toMs(step.started_at), toMs(step.completed_at))) : null;
  return {
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    required: false,
    queue_s: created != null && started != null ? round(seconds(created, started)) : null,
    exec_s,
    setup_s: exec_s != null && test_s != null ? round(Math.max(0, exec_s - test_s)) : null,
    test_s,
    completed_at: job.completed_at,
  };
};

const parsedLogCache = new WeakMap();
const parseLogForRun = (rawRun, job, logText, config) => {
  let cache = parsedLogCache.get(rawRun);
  if (!cache) {
    cache = new Map();
    parsedLogCache.set(rawRun, cache);
  }
  const key = `${job.id ?? job.name}\u0000${config.maxLogBytes}`;
  if (!cache.has(key)) cache.set(key, parseJobLog(logText, { maxBytes: config.maxLogBytes }));
  return cache.get(key);
};

const analyzeRun = (rawRun, { requiredSet, expectedJobs, config }) => {
  const { run } = rawRun;
  const cohort = cohortOf(run.event);
  const workflow = run.workflow;
  const createdTimes = rawRun.jobs.map((job) => toMs(job.created_at)).filter((value) => value != null);
  const c0 = createdTimes.length ? Math.min(...createdTimes) : toMs(run.created_at);
  const expected = expectedJobs.get(workflowKey(cohort, workflow)) ?? null;
  const jobs = rawRun.jobs.map((job) => {
    const summary = summarizeJob(job);
    return { ...summary, id: job.id, required: requiredSet.has(job.name) };
  });
  const jobNames = jobs.map((job) => job.name);
  const jobsByName = new Map(jobs.map((job) => [job.name, job]));
  const flags = [];
  const exclusion = {};
  if ((run.run_attempt ?? 1) > 1) flags.push("rerun");
  if (run.status === "cancelled" || run.conclusion === "cancelled" || jobs.some((job) => job.conclusion === "cancelled")) {
    flags.push("cancelled");
  }
  const failedJobs = jobs.filter((job) => FAILED_CONCLUSIONS.has(job.conclusion));
  if (FAILED_CONCLUSIONS.has(run.conclusion) || failedJobs.length) flags.push("failed");
  const incomplete = [];
  if (run.status !== "completed" || !run.conclusion) incomplete.push("run_not_completed");
  if (!jobs.length) incomplete.push("no_jobs");
  if (run.jobs_total != null && run.jobs_total > rawRun.jobs.length) incomplete.push("jobs_listing_truncated");
  if (expected) {
    const missing = expected.filter((name) => !jobNames.includes(name));
    const extra = jobNames.filter((name) => !expected.includes(name));
    if (missing.length || extra.length) {
      incomplete.push("job_set_mismatch");
      exclusion.missing_jobs = missing;
      exclusion.extra_jobs = extra;
    }
  }
  const seenNames = new Set();
  let hasDuplicates = false;
  for (const name of jobNames) {
    if (seenNames.has(name)) hasDuplicates = true;
    else seenNames.add(name);
  }
  if (hasDuplicates) incomplete.push("duplicate_jobs");
  for (const job of jobs) {
    if (job.status !== "completed") incomplete.push(`job_not_completed:${job.name}`);
    else if (!job.conclusion) incomplete.push(`job_missing_conclusion:${job.name}`);
    else if (job.conclusion === "skipped") incomplete.push(`job_skipped:${job.name}`);
    if (job.queue_s == null || job.exec_s == null) incomplete.push(`job_missing_timestamps:${job.name}`);
  }
  if (incomplete.length) {
    flags.push("incomplete");
    exclusion.incomplete_reasons = [...new Set(incomplete)];
  }

  const markersByJob = new Map();
  const telemetry = [];
  const suitesByKey = new Map();
  for (const job of jobs) {
    const logText = job.id != null ? rawRun.logs[String(job.id)] : undefined;
    if (logText === undefined) {
      telemetry.push({ job: job.name, reason: "log_missing" });
      continue;
    }
    const parsed = parseLogForRun(rawRun, job, logText, config);
    if (parsed.truncated) telemetry.push({ job: job.name, reason: "log_truncated" });
    markersByJob.set(job.name, parsed.markers);
    const usable = parsed.suites.filter((suite) => !suite.truncated);
    if (!usable.length) {
      if (!parsed.truncated) telemetry.push({ job: job.name, reason: "suite_telemetry_unavailable" });
      continue;
    }
    usable.forEach((suite, index) => {
      const key = `${job.name}#${index + 1}`;
      suitesByKey.set(key, { ...suite, key, job: job.name, usable: true });
      if (suite.cases_total == null) telemetry.push({ job: job.name, reason: "suite_summary_missing" });
    });
  }

  const failureMarkers = [];
  for (const job of failedJobs) {
    for (const marker of markersByJob.get(job.name) ?? []) {
      if (marker.at == null) continue;
      const at_s = c0 == null ? null : round((marker.at - c0) / 1000);
      if (at_s != null && at_s >= 0) failureMarkers.push({ job: job.name, kind: marker.kind, file: marker.file ?? null, at_s });
    }
  }
  const sortedMarkers = failureMarkers.sort((a, b) => a.at_s - b.at_s);
  const actionable = sortedMarkers.find((m) => ["file-failure", "type-error", "node-test-fail"].includes(m.kind)) ?? null;
  const summaryMarker = sortedMarkers.find((m) => ["fail-summary", "failing-tests-summary", "tests-summary-failed"].includes(m.kind)) ?? null;
  const jobFailureAt = (job) => (c0 != null && toMs(job.completed_at) != null ? round((toMs(job.completed_at) - c0) / 1000) : null);
  const failedJobSummaries = failedJobs.map((job) => ({
    job: job.name,
    required: job.required,
    conclusion: job.conclusion,
    at_s: jobFailureAt(job),
  }));
  const firstOf = (list) => (list.length ? [...list].sort((a, b) => a.at_s - b.at_s)[0] : null);
  const firstFailure = flags.includes("failed")
    ? {
        failed_jobs: failedJobSummaries.slice(0, 50),
        first_required_failure: firstOf(failedJobSummaries.filter((job) => job.required && job.at_s != null)),
        first_any_failure: firstOf(failedJobSummaries.filter((job) => job.at_s != null)),
        first_actionable_failure: actionable,
        first_failure_summary: summaryMarker,
        marker_to_summary_lag_s:
          actionable && summaryMarker && summaryMarker.job === actionable.job && summaryMarker.at_s >= actionable.at_s
            ? round(summaryMarker.at_s - actionable.at_s)
            : null,
      }
    : null;

  const queueValues = jobs.map((job) => job.queue_s).filter((value) => value != null);
  const execValues = jobs.map((job) => job.exec_s).filter((value) => value != null);
  const workflowRequired = [...requiredSet].filter((name) => jobsByName.has(name));
  const requiredTimed =
    workflowRequired.length > 0 && workflowRequired.every((name) => toMs(jobsByName.get(name)?.completed_at) != null) && c0 != null;
  const criticalPath = requiredTimed
    ? workflowRequired
        .map((name) => ({ name, elapsed: round(seconds(c0, toMs(jobsByName.get(name).completed_at))) }))
        .sort((a, b) => b.elapsed - a.elapsed || a.name.localeCompare(b.name))[0]
    : null;
  const maxExec = jobs
    .filter((job) => job.exec_s != null)
    .reduce((best, job) => (best == null || job.exec_s > best.exec_s ? job : best), null);
  const allCompleted = jobs.length > 0 && jobs.every((job) => toMs(job.completed_at) != null);
  return {
    run_id: run.id,
    workflow,
    cohort,
    head_sha: run.head_sha,
    run_attempt: run.run_attempt,
    status: run.status,
    conclusion: run.conclusion,
    created_at: run.created_at,
    flags,
    exclusion,
    jobs,
    jobsByName,
    suitesByKey,
    telemetry,
    first_failure: firstFailure,
    elapsed_required_s: criticalPath?.elapsed ?? null,
    elapsed_full_s: allCompleted ? round(seconds(c0, Math.max(...jobs.map((job) => toMs(job.completed_at))))) : null,
    critical_path_job: criticalPath?.name ?? null,
    max_job_exec_s: maxExec?.exec_s ?? null,
    max_queue_s: queueValues.length ? round(Math.max(...queueValues)) : null,
    sum_queue_s: queueValues.length ? round(queueValues.reduce((sum, value) => sum + value, 0)) : null,
    runner_seconds: execValues.length ? round(execValues.reduce((sum, value) => sum + value, 0)) : null,
  };
};

const isClean = (run) => run.flags.length === 0;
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

const thresholdFor = (metric, baselineStat, config) =>
  Math.max(
    config.noise.absFloor[metric] ?? 0,
    Math.abs(baselineStat.median) * config.noise.relative,
    1.4826 * (baselineStat.mad ?? 0) * config.noise.multiplier,
  );

const compareMetric = (metric, baselineStat, currentStat, config) => {
  if (!baselineStat || !currentStat) {
    return {
      status: "missing",
      baseline_median: baselineStat?.median ?? null,
      current_median: currentStat?.median ?? null,
      delta: null,
      pct: null,
      threshold: null,
    };
  }
  const threshold = roundMetric(metric, thresholdFor(metric, baselineStat, config));
  const delta = roundMetric(metric, currentStat.median - baselineStat.median);
  return {
    status: delta >= threshold && delta > 0 ? "regression" : -delta >= threshold && delta < 0 ? "improved" : "ok",
    baseline_median: baselineStat.median,
    current_median: currentStat.median,
    delta,
    pct: baselineStat.median ? round(delta / baselineStat.median, 3) : null,
    threshold,
  };
};

const compareCount = (baselineStat, currentStat) => {
  if (!baselineStat || !currentStat) {
    return {
      status: "missing",
      baseline_median: baselineStat?.median ?? null,
      current_median: currentStat?.median ?? null,
      delta: null,
      pct: null,
    };
  }
  const delta = currentStat.median - baselineStat.median;
  return {
    status: delta === 0 ? "ok" : "changed",
    baseline_median: baselineStat.median,
    current_median: currentStat.median,
    delta,
    pct: baselineStat.median ? round(delta / baselineStat.median, 3) : null,
  };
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

const timingFinding = ({ cohort, workflow, scope, target, job = null, metric, cmp, attribution, component }) => ({
  kind: "timing_regression",
  cohort,
  workflow,
  scope,
  target,
  job,
  metric,
  baseline_median: cmp.baseline_median,
  current_median: cmp.current_median,
  delta: cmp.delta,
  pct: cmp.pct,
  threshold: cmp.threshold,
  attribution,
  component,
  owner_response: attribution === "queue" ? OWNER_RESPONSE.queue : attribution === "coverage" ? OWNER_RESPONSE.coverage : component === "setup" ? OWNER_RESPONSE.setup : OWNER_RESPONSE.service,
});

const compareGroup = ({ runs, cohort, workflow, baseline, config, requiredSet }) => {
  const groupRuns = runs.filter((run) => run.cohort === cohort && run.workflow === workflow);
  const cleanRuns = groupRuns.filter(isClean);
  const excludedRuns = groupRuns.filter((run) => !isClean(run));
  const selectedCurrent = [...cleanRuns]
    .sort(
      (a, b) =>
        (toMs(b.created_at) ?? -Infinity) - (toMs(a.created_at) ?? -Infinity) ||
        String(b.run_id ?? "").localeCompare(String(a.run_id ?? "")),
    )
    .slice(0, config.currentWindow);
  const baselineWorkflow = baseline?.cohorts?.[cohort]?.workflows?.[workflow] ?? null;
  const result = {
    cohort,
    workflow,
    status: "ok",
    baseline_samples: baselineWorkflow?.n_samples ?? 0,
    current_samples: selectedCurrent.length,
    current_run_ids: selectedCurrent.map((run) => run.run_id),
    current_summaries: selectedCurrent.map(compactRun),
    run_metrics: {},
    jobs: [],
    suites: [],
    files: [],
    findings: [],
    telemetry: { insufficient_baseline_suites: [], missing_current_suites: [], notes: [] },
  };
  if (!baselineWorkflow) {
    result.status = groupRuns.length ? "no_baseline" : "no_current_runs";
    return result;
  }
  if ((baselineWorkflow.n_samples ?? 0) < config.minBaselineSamples) {
    result.status = "insufficient_baseline_samples";
    return result;
  }
  if (selectedCurrent.length < config.minCurrentSamples) {
    result.status = excludedRuns.some((run) => run.exclusion.incomplete_reasons?.includes("job_set_mismatch"))
      ? "topology_mismatch"
      : "insufficient_current_samples";
    return result;
  }

  const currentJobValues = new Map();
  const currentRunValues = new Map(RUN_METRICS.map((metric) => [metric, []]));
  for (const run of selectedCurrent) {
    for (const metric of RUN_METRICS) if (run[metric] != null) currentRunValues.get(metric).push(run[metric]);
    for (const job of run.jobs) {
      if (!currentJobValues.has(job.name)) currentJobValues.set(job.name, new Map(JOB_METRICS.map((metric) => [metric, []])));
      for (const metric of JOB_METRICS) if (job[metric] != null) currentJobValues.get(job.name).get(metric).push(job[metric]);
    }
  }

  const minSuite = config.minSuiteBaselineSamples;
  const coverageJobs = new Set();
  const coverageFindings = [];
  const baselineSuites = baselineWorkflow.metrics?.suites ?? {};
  const currentFileMaps = selectedCurrent.map((run) => {
    const map = new Map();
    for (const suite of suiteList(run)) for (const file of suite.files) if (!map.has(file.file)) map.set(file.file, { ...file, job: suite.job });
    return map;
  });

  const suiteKeys = new Set([...Object.keys(baselineSuites), ...selectedCurrent.flatMap((run) => [...run.suitesByKey.keys()])]);
  for (const key of [...suiteKeys].sort()) {
    const baselineSuite = baselineSuites[key] ?? null;
    const currentSuites = selectedCurrent.map((run) => run.suitesByKey.get(key)).filter((suite) => suite?.usable);
    const currentAll = currentSuites.length === selectedCurrent.length && currentSuites.length > 0;
    const jobName = baselineSuite?.job ?? currentSuites[0]?.job ?? key.replace(/#\d+$/, "");
    const entry = { key, job: jobName, n_baseline_logs: baselineSuite?.n_logs ?? 0, n_current_logs: currentSuites.length };
    if (!baselineSuite) {
      if (currentAll) {
        result.suites.push({
          ...entry,
          status: "new",
          duration_s: { current_median: statsFor("duration_s", currentSuites.map((s) => s.duration_s))?.median ?? null },
          cases_total: { current_median: statsFor("cases_total", currentSuites.map((s) => s.cases_total))?.median ?? null },
          slowest_files: slowestFiles(currentSuites, config.topFiles),
        });
      }
      continue;
    }
    if (!currentAll) {
      result.telemetry.missing_current_suites.push({ key, job: jobName, available: currentSuites.length, expected: selectedCurrent.length });
      result.suites.push({ ...entry, status: "current_telemetry_missing" });
      continue;
    }
    const baselineDuration = baselineSuite.metrics?.duration_s;
    const baselineCases = baselineSuite.metrics?.cases_total;
    const baselineSkipped = baselineSuite.metrics?.cases_skipped;
    if (
      (baselineSuite.n_logs ?? 0) < minSuite ||
      !baselineDuration ||
      baselineDuration.n < minSuite ||
      !baselineCases ||
      baselineCases.n < minSuite
    ) {
      result.telemetry.insufficient_baseline_suites.push({ key, job: jobName, n_logs: baselineSuite.n_logs ?? 0, minimum: minSuite });
      result.suites.push({ ...entry, status: "insufficient_baseline_samples" });
      continue;
    }
    const durationCmp = compareMetric("duration_s", baselineDuration, statsFor("duration_s", currentSuites.map((s) => s.duration_s)), config);
    const casesCmp = compareCount(baselineCases, statsFor("cases_total", currentSuites.map((s) => s.cases_total)));
    const skippedCmp = compareCount(baselineSkipped, statsFor("cases_skipped", currentSuites.map((s) => s.cases_skipped)));
    const casesDelta = casesCmp.delta ?? 0;
    const skippedDelta = skippedCmp.delta ?? 0;
    let status = "ok";
    if (casesDelta !== 0 || skippedDelta !== 0) {
      status = "coverage_change";
      coverageJobs.add(jobName);
      const cmp = casesDelta !== 0 ? casesCmp : skippedCmp;
      coverageFindings.push({
        kind: "coverage_change",
        cohort,
        workflow,
        scope: "suite",
        target: key,
        job: jobName,
        metric: casesDelta !== 0 ? "cases_total" : "cases_skipped",
        baseline_median: cmp.baseline_median,
        current_median: cmp.current_median,
        delta: cmp.delta,
        pct: cmp.pct,
        attribution: "coverage",
        component: "cases",
        cases_delta: casesDelta,
        skipped_delta: skippedDelta,
        related_timing:
          durationCmp.delta != null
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
      result.findings.push(
        timingFinding({ cohort, workflow, scope: "suite", target: key, job: jobName, metric: "duration_s", cmp: durationCmp, attribution: "service", component: "duration" }),
      );
    } else if (durationCmp.status === "improved") {
      status = "improved";
    }
    result.suites.push({
      ...entry,
      status,
      duration_s: durationCmp,
      cases_total: casesCmp,
      cases_skipped: skippedCmp,
      slowest_files: slowestFiles(currentSuites, config.topFiles),
    });
  }

  const baselineFiles = baselineWorkflow.metrics?.files ?? {};
  const currentFileNames = new Set(currentFileMaps.flatMap((map) => [...map.keys()]));
  const fileFindings = [];
  for (const [fileName, baselineFile] of Object.entries(baselineFiles).sort(([a], [b]) => a.localeCompare(b))) {
    const currentFiles = currentFileMaps.map((map) => map.get(fileName) ?? null);
    if (!currentFiles.every(Boolean)) {
      if (currentFileNames.has(fileName) || currentFiles.some(Boolean)) {
        result.files.push({ file: fileName, status: "current_telemetry_missing", present_current: currentFiles.filter(Boolean).length });
      }
      continue;
    }
    if ((baselineFile.ms?.n ?? 0) < minSuite) continue;
    const msCmp = compareMetric("ms", baselineFile.ms, statsFor("ms", currentFiles.map((file) => file.ms)), config);
    const testsCmp = compareCount(baselineFile.tests, statsFor("tests", currentFiles.map((file) => file.tests)));
    const skippedCmp = compareCount(baselineFile.skipped, statsFor("skipped", currentFiles.map((file) => file.skipped)));
    const testsDelta = testsCmp.delta ?? 0;
    const skippedDelta = skippedCmp.delta ?? 0;
    let status = msCmp.status === "regression" ? "regression" : msCmp.status === "improved" ? "improved" : "ok";
    if (testsDelta !== 0 || skippedDelta !== 0) {
      status = "coverage_change";
      coverageJobs.add(baselineFile.job ?? currentFiles[0].job);
    } else if (msCmp.status === "regression") {
      fileFindings.push(
        timingFinding({
          cohort,
          workflow,
          scope: "file",
          target: fileName,
          job: baselineFile.job ?? currentFiles[0].job,
          metric: "ms",
          cmp: msCmp,
          attribution: "service",
          component: "file",
        }),
      );
    }
    if (status !== "ok" || testsDelta !== 0 || skippedDelta !== 0) {
      result.files.push({ file: fileName, job: baselineFile.job ?? currentFiles[0].job, status, ms: msCmp, tests: testsCmp, skipped: skippedCmp });
    }
  }
  for (const fileName of [...currentFileNames].sort()) if (!baselineFiles[fileName]) result.files.push({ file: fileName, status: "new" });
  fileFindings.sort((a, b) => b.delta - a.delta);
  if (fileFindings.length > config.maxFileFindings) {
    result.telemetry.notes.push({ kind: "file_findings_omitted", count: fileFindings.length - config.maxFileFindings });
    fileFindings.length = config.maxFileFindings;
  }
  result.findings.push(...fileFindings, ...coverageFindings);

  const serviceJobs = new Set();
  const queueJobs = new Set();
  const baselineJobs = baselineWorkflow.metrics?.jobs ?? {};
  for (const name of [...new Set([...Object.keys(baselineJobs), ...currentJobValues.keys()])].sort()) {
    const baselineJob = baselineJobs[name];
    const currentJob = currentJobValues.get(name);
    const entry = { name, required: requiredSet.has(name), status: "ok", metrics: {} };
    if (!baselineJob || !currentJob) {
      entry.status = baselineJob ? "insufficient_current_samples" : "new";
      result.jobs.push(entry);
      continue;
    }
    for (const metric of JOB_METRICS) {
      const cmp = compareMetric(metric, baselineJob[metric], statsFor(metric, currentJob.get(metric) ?? []), config);
      let status = cmp.status;
      if (status === "regression") {
        if ((metric === "exec_s" || metric === "test_s") && coverageJobs.has(name)) {
          status = "coverage_change";
        } else {
          const attribution = metric === "queue_s" ? "queue" : "service";
          const component = metric === "queue_s" ? "queue" : metric.replace("_s", "");
          if (attribution === "queue") queueJobs.add(name);
          else serviceJobs.add(name);
          result.findings.push(timingFinding({ cohort, workflow, scope: "job", target: name, job: name, metric, cmp, attribution, component }));
        }
      } else if (status === "improved" && coverageJobs.has(name)) {
        status = "coverage_change";
      }
      entry.metrics[metric] = { ...cmp, status };
    }
    const statuses = Object.values(entry.metrics).map((metric) => metric.status);
    entry.status = statuses.includes("regression")
      ? "regression"
      : statuses.includes("coverage_change")
        ? "coverage_change"
        : statuses.includes("improved")
          ? "improved"
          : "ok";
    result.jobs.push(entry);
  }
  result.files = result.files.slice(0, config.maxReportEntries);

  const lastFinishingJob = (run) =>
    run.jobs
      .filter((job) => toMs(job.completed_at) != null)
      .sort((a, b) => toMs(b.completed_at) - toMs(a.completed_at))[0]?.name ?? null;
  const longestJob = (run) =>
    run.jobs.filter((job) => job.exec_s != null).sort((a, b) => b.exec_s - a.exec_s)[0]?.name ?? null;
  const coverageExplains = (metric) => {
    if (!coverageJobs.size || serviceJobs.size > 0 || queueJobs.size > 0) return false;
    const majority = (pickJob) =>
      selectedCurrent.length > 0 && selectedCurrent.filter((run) => coverageJobs.has(pickJob(run))).length * 2 > selectedCurrent.length;
    if (metric === "elapsed_required_s") return majority((run) => run.critical_path_job);
    if (metric === "elapsed_full_s") return majority(lastFinishingJob);
    if (metric === "max_job_exec_s") return majority(longestJob);
    if (metric !== "runner_seconds") return false;
    const coverageExecGrowth = [...coverageJobs].reduce((sum, name) => {
      const delta = result.jobs.find((entry) => entry.name === name)?.metrics?.exec_s?.delta;
      return sum + (typeof delta === "number" && delta > 0 ? delta : 0);
    }, 0);
    const runnerCmp = result.run_metrics.runner_seconds;
    const runnerDelta = (runnerCmp?.current_median ?? 0) - (runnerCmp?.baseline_median ?? 0);
    return runnerDelta > 0 && coverageExecGrowth > 0 && coverageExecGrowth >= runnerDelta / 2;
  };
  for (const metric of RUN_METRICS) {
    const cmp = compareMetric(metric, baselineWorkflow.metrics?.run?.[metric], statsFor(metric, currentRunValues.get(metric) ?? []), config);
    result.run_metrics[metric] = cmp;
    if (cmp.status !== "regression") continue;
    const queueMetric = metric === "max_queue_s" || metric === "sum_queue_s";
    const coverageAttributed = coverageExplains(metric);
    let attribution = queueMetric ? "queue" : "service";
    if (!queueMetric) {
      if (serviceJobs.size > 0) attribution = "service";
      else if (queueJobs.size > 0) attribution = "queue";
      else if (coverageAttributed) attribution = "coverage";
    }
    const component = queueMetric ? "queue" : metric === "runner_seconds" ? "runner" : "elapsed";
    if (coverageAttributed) result.run_metrics[metric] = { ...cmp, status: "coverage_change" };
    const finding = timingFinding({ cohort, workflow, scope: "run", target: workflow, metric, cmp, attribution, component });
    if (coverageAttributed) {
      finding.kind = "coverage_change";
      finding.owner_response = OWNER_RESPONSE.coverage;
    }
    result.findings.push(finding);
  }
  result.critical_path = {
    current_jobs: countValues(selectedCurrent.map((run) => run.critical_path_job)),
    baseline_jobs: baselineWorkflow.critical_path_jobs ?? {},
  };
  result.baseline_run_ids = baselineWorkflow.run_ids ?? [];
  result.status = result.findings.some((finding) => finding.kind === "timing_regression")
    ? "timing_regressions"
    : result.findings.length
      ? "coverage_changes"
      : "ok";
  return result;
};

const summarizeWorkflowGroup = ({ cleanRuns, jobNames, config }) => {
  const runMetrics = Object.fromEntries(RUN_METRICS.map((metric) => [metric, statsFor(metric, cleanRuns.map((run) => run[metric]))]));
  const jobs = Object.fromEntries(
    [...jobNames].sort().map((name) => {
      const entries = cleanRuns.map((run) => run.jobsByName.get(name)).filter(Boolean);
      return [name, Object.fromEntries(JOB_METRICS.map((metric) => [metric, statsFor(metric, entries.map((job) => job[metric]))]))];
    }),
  );
  const suiteEntries = [];
  for (const key of [...new Set(cleanRuns.flatMap((run) => [...run.suitesByKey.keys()]))].sort()) {
    const entries = cleanRuns.map((run) => run.suitesByKey.get(key)).filter((suite) => suite?.usable);
    if (!entries.length) continue;
    suiteEntries.push([
      key,
      {
        job: entries[0].job,
        n_logs: entries.length,
        metrics: Object.fromEntries(SUITE_METRICS.map((metric) => [metric, statsFor(metric, entries.map((suite) => suite[metric]))])),
      },
    ]);
  }
  const suites = Object.fromEntries(suiteEntries);
  const fileValues = new Map();
  for (const run of cleanRuns) {
    const byFile = new Map();
    for (const suite of suiteList(run)) for (const file of suite.files) if (!byFile.has(file.file)) byFile.set(file.file, { ...file, job: suite.job });
    for (const [file, entry] of byFile) fileValues.set(file, [...(fileValues.get(file) ?? []), entry]);
  }
  const fileEntries = [...fileValues.entries()]
    .map(([file, entries]) => ({
      file,
      job: entries[0].job,
      ms: statsFor("ms", entries.map((entry) => entry.ms)),
      tests: statsFor("tests", entries.map((entry) => entry.tests)),
      skipped: statsFor("skipped", entries.map((entry) => entry.skipped)),
    }))
    .sort((a, b) => (b.ms?.median ?? 0) - (a.ms?.median ?? 0) || a.file.localeCompare(b.file));
  const files = Object.fromEntries(fileEntries.slice(0, config.maxBaselineFiles).map((entry) => [entry.file, entry]));
  return {
    job_names: [...jobNames].sort(),
    n_samples: cleanRuns.length,
    run_ids: cleanRuns
      .map((run) => run.run_id)
      .filter((id) => id != null)
      .sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true })),
    head_shas: [...new Set(cleanRuns.map((run) => run.head_sha).filter(Boolean))].sort(),
    critical_path_jobs: countValues(cleanRuns.map((run) => run.critical_path_job)),
    metrics: { run: runMetrics, jobs, suites, files },
  };
};

export function buildBaseline(snapshotOrSnapshots, options = {}) {
  const config = mergeConfig(options);
  const snapshots = (Array.isArray(snapshotOrSnapshots) ? snapshotOrSnapshots : [snapshotOrSnapshots]).map((snapshot) =>
    asSnapshot(snapshot, config),
  );
  const requiredContexts = resolveRequiredContexts(snapshots, null);
  const expectedJobs = inferExpectedJobs(snapshots);
  const requiredSet = new Set(requiredContexts);
  const analyzed = snapshots.flatMap((snapshot) => snapshot.runs.map((rawRun) => analyzeRun(rawRun, { requiredSet, expectedJobs, config })));
  const cohorts = {};
  for (const cohort of ["main", "pull_request"]) {
    const byWorkflow = new Map();
    for (const run of analyzed) {
      if (run.cohort !== cohort || !isClean(run)) continue;
      byWorkflow.set(run.workflow, [...(byWorkflow.get(run.workflow) ?? []), run]);
    }
    const workflows = [];
    for (const [workflow, cleanRuns] of [...byWorkflow.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const jobNames = expectedJobs.get(workflowKey(cohort, workflow)) ?? [];
      if (!jobNames.length) continue;
      if (cleanRuns.length < config.minBaselineSamples) {
        throw new Error(
          `insufficient clean baseline samples for ${cohort}/${workflow}: ${cleanRuns.length} < ${config.minBaselineSamples}`,
        );
      }
      workflows.push([workflow, summarizeWorkflowGroup({ cleanRuns, jobNames, config })]);
    }
    if (workflows.length) cohorts[cohort] = { workflows: Object.fromEntries(workflows) };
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
  if (!baseline || typeof baseline !== "object" || baseline.schema !== BASELINE_SCHEMA || !baseline.cohorts) {
    throw new Error(`unsupported baseline schema (expected ${BASELINE_SCHEMA})`);
  }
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
  if (run.flags.includes("rerun")) lists.reruns.push(compact);
  if (run.flags.includes("cancelled")) lists.cancelled.push(compact);
  if (run.flags.includes("failed")) lists.failed.push({ ...compact, first_failure: run.first_failure });
  if (run.flags.includes("incomplete")) lists.incomplete.push(compact);
};

export function buildReport({ snapshots, baseline: baselineInput = null, options = {} } = {}) {
  if (!Array.isArray(snapshots) || !snapshots.length) throw new Error("buildReport requires snapshots");
  const config = mergeConfig(options);
  const normalized = snapshots.map((snapshot) => asSnapshot(snapshot, config));
  const baseline = baselineInput ? validateBaseline(baselineInput) : null;
  const requiredContexts = resolveRequiredContexts(normalized, baseline);
  const expectedJobs = resolveExpectedJobs(normalized, baseline);
  const requiredSet = new Set(requiredContexts);
  const analyzed = normalized.flatMap((snapshot) => snapshot.runs.map((rawRun) => analyzeRun(rawRun, { requiredSet, expectedJobs, config })));
  const excluded = { reruns: [], cancelled: [], failed: [], incomplete: [] };
  for (const run of analyzed) if (!isClean(run)) addExcluded(excluded, run);

  const missing = [];
  for (const run of analyzed) {
    for (const entry of run.telemetry) missing.push({ run_id: run.run_id, workflow: run.workflow, cohort: run.cohort, job: entry.job, reason: entry.reason });
  }
  const cappedMissing = missing.slice(0, config.maxReportEntries);

  const cohorts = {};
  for (const cohort of ["main", "pull_request"]) {
    const workflowNames = new Set([
      ...Object.keys(baseline?.cohorts?.[cohort]?.workflows ?? {}),
      ...analyzed.filter((run) => run.cohort === cohort).map((run) => run.workflow),
    ]);
    const workflows = Object.fromEntries(
      [...workflowNames].sort().map((workflow) => [workflow, compareGroup({ runs: analyzed, cohort, workflow, baseline, config, requiredSet })]),
    );
    cohorts[cohort] = { workflows };
  }

  const fileMap = new Map();
  for (const cohort of ["main", "pull_request"]) {
    for (const run of analyzed.filter((entry) => entry.cohort === cohort && isClean(entry))) {
      for (const suite of suiteList(run)) {
        for (const file of suite.files) {
          if (!fileMap.has(file.file)) fileMap.set(file.file, { values: [], jobs: new Set() });
          fileMap.get(file.file).values.push(file.ms);
          fileMap.get(file.file).jobs.add(suite.job);
        }
      }
    }
  }
  const slowFiles = [...fileMap.entries()]
    .map(([file, entry]) => ({
      file,
      median_ms: statsFor("ms", entry.values)?.median ?? null,
      observed_in_runs: entry.values.length,
      jobs: [...entry.jobs].sort(),
    }))
    .sort((a, b) => (b.median_ms ?? 0) - (a.median_ms ?? 0) || a.file.localeCompare(b.file))
    .slice(0, config.topFiles);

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
                Object.entries(data.workflows ?? {}).map(([workflow, wf]) => [workflow, { n_samples: wf.n_samples, run_ids: wf.run_ids, job_names: wf.job_names }]),
              ),
            },
          ]),
        ),
      }
    : { provided: false };

  return {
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
    missing_telemetry: { counts: countValues(missing.map((entry) => entry.reason)), entries: cappedMissing, omitted: Math.max(0, missing.length - cappedMissing.length) },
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
}

const fmt = (value, metric) => {
  if (value == null) return "n/a";
  if (metric === "ms") return `${Math.round(value)}ms`;
  if (COUNT_METRICS.has(metric)) return String(value);
  return `${value}s`;
};
const fmtDelta = (delta, metric) => {
  if (delta == null) return "n/a";
  const sign = delta > 0 ? "+" : "";
  if (metric === "ms") return `${sign}${Math.round(delta)}ms`;
  if (COUNT_METRICS.has(metric)) return `${sign}${delta}`;
  return `${sign}${delta}s`;
};
const fmtPair = (cmp, metric) =>
  !cmp || (cmp.baseline_median == null && cmp.current_median == null)
    ? "n/a"
    : `${fmt(cmp.baseline_median, metric)} → ${fmt(cmp.current_median, metric)}${cmp.delta == null ? "" : ` (${fmtDelta(cmp.delta, metric)})`}`;

export function renderMarkdown(report) {
  const lines = [
    "# CI performance report (advisory)",
    "",
    "Advisory comparison of existing run metadata and logs only. No workflow, schedule, notification, required check or extra suite run is created.",
    `Inputs: ${report.inputs.run_count} run(s); baseline: ${report.baseline.provided ? "provided (read-only)" : "not provided"}; raw logs retained in report: no.`,
    "",
  ];
  for (const cohort of ["main", "pull_request"]) {
    for (const [workflow, data] of Object.entries(report.cohorts?.[cohort]?.workflows ?? {})) {
      lines.push(`## ${cohort} / ${workflow}`);
      lines.push(`Status: **${data.status}** | baseline samples: ${data.baseline_samples} | current samples: ${data.current_samples} (${data.current_run_ids.join(", ") || "none"})`);
      if (data.critical_path) {
        lines.push(`Critical path: current winner(s) ${JSON.stringify(data.critical_path.current_jobs)}; baseline ${JSON.stringify(data.critical_path.baseline_jobs)}.`);
      }
      lines.push("");
      if (data.findings.length) {
        lines.push("### Findings");
        for (const finding of data.findings) {
          const scope = finding.job && finding.scope !== "job" ? `${finding.scope} ${finding.target} (job ${finding.job})` : `${finding.scope} ${finding.target}`;
          lines.push(
            `- **${finding.kind}** [${finding.attribution}/${finding.component}] ${scope} \`${finding.metric}\`: ${fmt(finding.baseline_median, finding.metric)} → ${fmt(finding.current_median, finding.metric)} (${fmtDelta(finding.delta, finding.metric)}${finding.pct != null ? `, ${Math.round(finding.pct * 100)}%` : ""}${finding.threshold != null ? `, threshold ${fmtDelta(finding.threshold, finding.metric)}` : ""}). ${finding.owner_response}`,
          );
        }
        lines.push("");
      } else {
        lines.push("Findings: none.", "");
      }
      for (const entry of data.telemetry.insufficient_baseline_suites) {
        lines.push(`Insufficient baseline suite logs (n < ${report.config.min_suite_baseline_samples}): ${entry.key} (n=${entry.n_logs}).`);
      }
      for (const entry of data.telemetry.missing_current_suites) {
        lines.push(`Current suite logs missing: ${entry.key} (${entry.available}/${entry.expected}).`);
      }
      if (data.jobs.length) {
        lines.push("", "| Job | queue | exec | setup | test | status |", "| --- | ---: | ---: | ---: | ---: | --- |");
        for (const job of data.jobs) {
          lines.push(
            `| ${job.name} | ${fmtPair(job.metrics.queue_s, "queue_s")} | ${fmtPair(job.metrics.exec_s, "exec_s")} | ${fmtPair(job.metrics.setup_s, "setup_s")} | ${fmtPair(job.metrics.test_s, "test_s")} | ${job.status} |`,
          );
        }
      }
      if (data.suites.length) {
        lines.push("", "| Suite | duration | cases | skipped | status |", "| --- | ---: | ---: | ---: | --- |");
        for (const suite of data.suites.slice(0, 40)) {
          lines.push(
            `| ${suite.key} | ${fmtPair(suite.duration_s, "duration_s")} | ${fmtPair(suite.cases_total, "cases_total")} | ${fmtPair(suite.cases_skipped, "cases_skipped")} | ${suite.status} |`,
          );
        }
      }
      if (data.files.length) {
        lines.push("", "### Changed files");
        for (const file of data.files.slice(0, 20)) lines.push(`- \`${file.file}\` [${file.status}]${file.ms ? ` ${fmt(file.ms.baseline_median, "ms")} → ${fmt(file.ms.current_median, "ms")}` : ""}`);
        if (data.files.length > 20) lines.push(`- ... ${data.files.length - 20} more file entries omitted`);
      }
      lines.push("");
    }
  }
  lines.push("## Excluded evidence (never counted as clean samples)", JSON.stringify(Object.fromEntries(Object.entries(report.excluded).map(([k, v]) => [k, v.length]))));
  for (const [key, list] of Object.entries(report.excluded)) {
    if (list.length) lines.push(`- ${key}: ${list.map((entry) => `${entry.run_id} (${entry.workflow}${entry.reasons?.length ? `: ${entry.reasons.slice(0, 2).join(",")}` : ""})`).join("; ")}`);
  }
  lines.push("", "## Missing telemetry", JSON.stringify(report.missing_telemetry.counts));
  if (report.missing_telemetry.omitted) lines.push(`(${report.missing_telemetry.omitted} entries omitted from the report bound)`);
  lines.push("", "## Slow files (current clean runs, median ms)");
  if (!report.slow_files.length) lines.push("No parsed Vitest file telemetry in current clean runs.");
  for (const file of report.slow_files) lines.push(`- \`${file.file}\`: ${file.median_ms == null ? "n/a" : `${file.median_ms}ms`} (${file.jobs.join(", ")})`);
  lines.push(
    "",
    "## Baseline policy, opt-out and rollback",
    `Noise: relative ${Math.round(report.config.noise.relative * 100)}%, multiplier ${report.config.noise.multiplier}, absolute floors ${JSON.stringify(report.config.noise.absFloor)}.`,
    `Baseline refresh: explicit only via --write-baseline; report never modifies a baseline file. Minimum baseline samples: ${report.config.min_baseline_samples} (suite logs: ${report.config.min_suite_baseline_samples}).`,
    `Opt-out: ${report.opt_out_and_rollback.opt_out}`,
    `Rollback: ${report.opt_out_and_rollback.rollback}`,
    "",
    "## Owner response path",
    ...report.owner_response_path.map((step) => `- ${step}`),
    "",
  );
  return `${lines.join("\n")}\n`;
}

const USAGE = `Usage: node scripts/ci-performance-report.mjs --input <snapshot-dir-or-json> [--input ...] [--baseline <baseline.json>] [--write-baseline <baseline.json>] [--format md|json] [--out <file>] [--top-files N] [--current-window N]`;
const positiveInt = (value, name) => {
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
    if (!values.input?.length) throw new Error("at least one --input is required");
    if (!["md", "json"].includes(values.format)) throw new Error("--format must be md or json");
    const options = {};
    const topFiles = positiveInt(values["top-files"], "--top-files");
    const currentWindow = positiveInt(values["current-window"], "--current-window");
    if (topFiles != null) options.topFiles = topFiles;
    if (currentWindow != null) options.currentWindow = currentWindow;
    const snapshots = values.input.map((inputPath) => loadInput(inputPath, options));
    const maxInputBytes = options.maxInputBytes ?? DEFAULT_CONFIG.maxInputBytes;
    let baseline = values.baseline ? validateBaseline(readJsonBounded(values.baseline, maxInputBytes, "baseline")) : null;
    if (values["write-baseline"]) {
      baseline = buildBaseline(snapshots, options);
      fs.writeFileSync(values["write-baseline"], `${JSON.stringify(baseline, null, 2)}\n`);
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
  if (runCli(process.argv.slice(2))) process.exitCode = 1;
}
