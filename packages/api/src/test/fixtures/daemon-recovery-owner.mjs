import { statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (process.env.ORCY_API_WORKER_CHILD_ACTIVE === "1") {
  throw new Error("Refusing recursive test worker execution");
}
process.env.ORCY_API_WORKER_CHILD_ACTIVE = "1";

const [distDir, path, initialDaemonId, mode] = process.argv.slice(2);
if (!distDir || !statSync(distDir, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error(`Invalid compiled API distDir: ${String(distDir)}`);
}

const moduleAt = (rel) => import(pathToFileURL(join(distDir, rel)).href);
const { initDb, closeDb } = await moduleAt("db/index.js");
const { initDaemonWiring } = await moduleAt("daemon-wiring.js");
const engine = await moduleAt("services/daemonEngine.js");
const repo = await moduleAt("repositories/daemon.js");
const { createDaemonStopIntent } = await moduleAt("services/daemonOwnerWitness.js");

let daemonId = initialDaemonId;
const RealDate = Date;
const fixed = RealDate.parse("2026-11-28T00:00:00.000Z");
class FixedDate extends RealDate {
  constructor(value) {
    super(value === undefined ? fixed : value instanceof RealDate ? value.getTime() : value);
  }
  static now() {
    return fixed;
  }
}
globalThis.Date = FixedDate;

try {
  await initDb(path);
  await initDaemonWiring();
  if (!mode || mode === "register") {
    const registered = engine.register("verified-owner", [], 1, mode === "register" ? ["claude-code"] : []);
    if (registered.agents.length !== (mode === "register" ? 1 : 0)) {
      throw new Error("synthetic registration failed");
    }
    daemonId = registered.daemonId;
  }
  if (mode === "reserve") {
    const old = repo.getDaemonById(daemonId)?.stopIntent;
    if (!old || !repo.reserveDaemonStart(daemonId, old, createDaemonStopIntent())) {
      throw new Error("start reservation failed");
    }
  } else {
    engine.start(daemonId);
    if (mode !== "start") {
      let failed = false;
      try {
        await engine.stop(daemonId);
      } catch {
        failed = true;
      }
      if (!failed) throw new Error("offline write should have failed");
    }
  }
  await new Promise((resolve, reject) =>
    process.send({ type: "ready", ...(!mode || mode === "register" ? { daemonId } : {}) }, (error) =>
      error ? reject(error) : resolve(),
    ),
  );
  process.on("message", (message) => {
    if (message === "exit") {
      closeDb();
      process.disconnect?.();
      process.exit(0);
    }
  });
} catch (error) {
  if (process.send) {
    await new Promise((resolve) => process.send({ type: "error", message: String(error) }, () => resolve()));
  }
  process.exit(1);
}
