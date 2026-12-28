#!/usr/bin/env python3
"""Throwaway VM-paired UI worker-count probe (runs only on GitHub-hosted CI)."""
import json, os, re, shutil, signal, subprocess, sys, time

ui = os.path.realpath("packages/ui")
assert os.path.basename(ui) == "ui" and os.path.isdir(ui)
os.chdir(ui)

cpuinfo = {}
for line in open("/proc/cpuinfo"):
    if ":" in line:
        k, v = line.split(":", 1)
        k = k.strip()
        if k in ("model name", "cpu MHz", "bogomips") and k not in cpuinfo:
            cpuinfo[k] = v.strip()
print("AB_CPU " + json.dumps(cpuinfo), flush=True)

ANSI = re.compile(r"\x1b\[[0-9;]*m")
vitest_bin = os.path.realpath("node_modules/vitest/vitest.mjs")
assert vitest_bin.endswith("vitest.mjs") and os.path.exists(vitest_bin)

plan = [
    ("D", 0, False),
    ("D", 1, True), ("W", 1, True), ("W", 2, True), ("D", 2, True),
]
pos_d = [i for i, p in enumerate(plan) if p[2] and p[0] == "D"]
pos_w = [i for i, p in enumerate(plan) if p[2] and p[0] == "W"]
assert len(pos_d) == 2 and len(pos_w) == 2
assert sum(pos_d) == sum(pos_w)  # exact mean position parity

for label, seq, timed in plan:
    for cdir in ("node_modules/.vite", "node_modules/.vitest"):
        shutil.rmtree(os.path.join(ui, cdir), ignore_errors=True)
    out_json = os.path.join(os.environ["RUNNER_TEMP"], f"vitest-{label}-{seq}.json")
    argv = ["node", vitest_bin, "run", "--passWithNoTests", "--reporter=default", "--reporter=json", f"--outputFile.json={out_json}"]
    if label == "W":
        argv.append("--maxWorkers=4")
    env = dict(os.environ, CI="1", NO_COLOR="1")
    t0 = time.monotonic()
    p = subprocess.Popen(argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True, text=True)
    timed_out = False
    try:
        out, _ = p.communicate(timeout=300)
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        out, _ = p.communicate(timeout=20)
    wall = round(time.monotonic() - t0, 3)
    clean = ANSI.sub("", out)
    dur_line = tf_line = tests_line = ""
    unhandled = 0
    for l in clean.splitlines():
        s2 = l.strip()
        if s2.startswith("Duration "):
            dur_line = s2
        elif s2.startswith("Test Files "):
            tf_line = s2
        elif s2.startswith("Tests "):
            tests_line = s2
        elif "Vitest caught" in s2 and "unhandled error" in s2:
            unhandled += 1
    j = json.load(open(out_json)) if os.path.exists(out_json) else {}
    m = re.search(r"Duration\s+([\d.]+)(ms|s)", dur_line)
    vdur = float(m.group(1)) * (0.001 if m and m.group(2) == "ms" else 1.0) if m else None
    rec = {
        "vm_label": sys.argv[1] if len(sys.argv) > 1 else "?",
        "arm": "W" if label == "W" else "D", "label": label, "seq": seq, "timed": timed,
        "rc": p.returncode, "timed_out": timed_out, "wall_s": wall, "vitest_s": vdur,
        "passed": j.get("numPassedTests"), "failed": j.get("numFailedTests"), "total": j.get("numTotalTests"),
        "unhandled": unhandled, "dur_line": dur_line, "tf": tf_line,
    }
    print("AB_RESULT " + json.dumps(rec), flush=True)
