import fs from "node:fs";
import path from "node:path";
import { getContext } from "./context.js";
import { serviceStatus } from "./lifecycle.js";

export const DOCTOR_PROBE_TIMEOUT_MS = 10_000;
const isProbeTimeout = (err: unknown): boolean => typeof err === "object" && err !== null && "name" in err && (err as { name: unknown }).name === "TimeoutError";

export async function doctor(opts: { probeTimeoutMs?: number } = {}): Promise<boolean> {
  const ctx = getContext();
  const probeTimeoutMs = opts.probeTimeoutMs ?? DOCTOR_PROBE_TIMEOUT_MS;
  const boundSeconds = probeTimeoutMs / 1000;
  let allGood = true;

  console.log("orcy installation doctor\n");

  const homeExists = fs.existsSync(ctx.orcyHome);
  console.log(`${homeExists ? "OK" : "FAIL"} ~/.orcy/ exists`);
  if (!homeExists) {
    allGood = false;
  }

  const binExists = fs.existsSync(ctx.binDir);
  console.log(`${binExists ? "OK" : "FAIL"} ${ctx.binDir} exists`);
  if (!binExists) {
    allGood = false;
  }

  const pathDirs = (process.env.PATH || "").split(":");
  const onPath = pathDirs.includes(ctx.binDir);
  console.log(`${onPath ? "OK" : "FAIL"} ${ctx.binDir} is on PATH`);
  if (!onPath) allGood = false; // T4.5: PATH missing is a real failure (shims unreachable)

  for (const bin of ["orcy", "orcy-api", "orcy-mcp"]) {
    const binPath = `${ctx.binDir}/${bin}`;
    const exists = fs.existsSync(binPath);
    console.log(`${exists ? "OK" : "FAIL"} ${bin} binary`);
    if (!exists) allGood = false;
  }

  try {
    const res = await fetch(`${ctx.apiUrl}/health`, { signal: AbortSignal.timeout(probeTimeoutMs) });
    const ok = res.ok;
    await res.body?.cancel().catch(() => {});
    console.log(`${ok ? "OK" : "FAIL"} API reachable at ${ctx.apiUrl}`);
    if (!ok) allGood = false;
    else {
      try {
        const ready = await fetch(`${ctx.apiUrl}/ready`, { signal: AbortSignal.timeout(probeTimeoutMs) });
        await ready.body?.cancel().catch(() => {});
        if (ready.status === 200) console.log(`OK API ready`);
        else if (ready.status === 503) { console.log(`FAIL API in recovery-only mode (pending migration) — not usable yet`); allGood = false; }
        else if (ready.status === 404) console.log(`WARN API readiness could not be verified at ${ctx.apiUrl} (no /ready route)`);
        else { console.log(`FAIL API readiness check failed with status ${ready.status} at ${ctx.apiUrl}`); allGood = false; }
      } catch (err) { console.log(isProbeTimeout(err) ? `FAIL API readiness check timed out after ${boundSeconds} seconds at ${ctx.apiUrl}` : `FAIL API readiness could not be verified at ${ctx.apiUrl}: ${err instanceof Error ? err.message : String(err)}`); allGood = false; }
    }
  } catch (err) {
    console.log(isProbeTimeout(err) ? `FAIL API health check timed out after ${boundSeconds} seconds at ${ctx.apiUrl}` : `FAIL API unreachable at ${ctx.apiUrl}`);
    allGood = false;
  }

  // T4.5: these are optional/context-dependent (API may be uninstalled, no agent
  // registered, fresh machine) — report as WARN (soft) so the printed status
  // matches the summary (WARN never claims FAIL-then-"all checks passed").
  const envExists = fs.existsSync(`${ctx.orcyHome}/.env`);
  console.log(`${envExists ? "OK" : "WARN"} ~/.orcy/.env exists`);

  const credsExists = fs.existsSync(`${ctx.orcyHome}/credentials.json`);
  console.log(`${credsExists ? "OK" : "WARN"} ~/.orcy/credentials.json exists`);

  const manifestExists = fs.existsSync(`${ctx.orcyHome}/install-manifest.json`);
  console.log(`${manifestExists ? "OK" : "WARN"} install manifest exists`);

  const staleJournal = fs.existsSync(path.join(ctx.orcyHome, "install-journal.json"));
  console.log(
    `${staleJournal ? "WARN" : "OK"} ${staleJournal ? "stale install journal present (interrupted install)" : "no stale install journal"}`,
  );

  if (ctx.platform === "linux" || ctx.platform === "darwin") {
    const active = serviceStatus(ctx);
    console.log(`${active ? "OK" : "FAIL"} service active`);
    if (!active) allGood = false;
  } else {
    console.log("-- service: no init system");
  }

  console.log(`\n${allGood ? "All checks passed" : "Some checks failed"}`);
  return allGood;
}
