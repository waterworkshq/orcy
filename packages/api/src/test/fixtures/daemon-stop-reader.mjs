import { statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import jwt from "jsonwebtoken";

if (process.env.ORCY_API_WORKER_CHILD_ACTIVE === "1") {
  throw new Error("Refusing recursive test worker execution");
}
process.env.ORCY_API_WORKER_CHILD_ACTIVE = "1";

const [distDir, path, id, mode] = process.argv.slice(2);
if (!distDir || !statSync(distDir, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error(`Invalid compiled API distDir: ${String(distDir)}`);
}

const moduleAt = (rel) => import(pathToFileURL(join(distDir, rel)).href);

if (mode === "start") {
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
}

const secret = "durable-stop-synthetic-test-secret";
async function send(message) {
  if (!process.send) return;
  await new Promise((resolve, reject) => process.send(message, (error) => (error ? reject(error) : resolve())));
}

try {
  const { initDb, closeDb } = await moduleAt("db/index.js");
  const { createHttpApplication } = await moduleAt("httpApp.js");
  const { setJwtSecret } = await moduleAt("middleware/jwt-verification.js");
  const { initDaemonWiring } = await moduleAt("daemon-wiring.js");

  await initDb(path);
  setJwtSecret(secret);
  const app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const headers = {
    authorization: `Bearer ${jwt.sign({ sub: "admin", username: "admin", role: "admin" }, secret, { issuer: "orcy" })}`,
  };
  if (mode === "start") {
    await initDaemonWiring();
    const start = await app.inject({ method: "POST", url: `/api/daemons/${id}/start`, headers });
    const detail = await app.inject({ method: "GET", url: `/api/daemons/${id}`, headers });
    if (!process.send && start.statusCode !== 200) throw new Error(`synthetic Start failed: ${start.statusCode}`);
    await send({
      startStatus: start.statusCode,
      detail: detail.json().daemon.status,
      ...(start.statusCode >= 400 ? { error: start.json().error } : {}),
    });
    await app.close();
    closeDb();
    process.disconnect?.();
    process.exit(0);
  }
  const list = await app.inject({ method: "GET", url: "/api/daemons", headers });
  const detail = await app.inject({ method: "GET", url: `/api/daemons/${id}`, headers });
  const stop = await app.inject({ method: "POST", url: `/api/daemons/${id}/stop`, headers });
  await send({
    list: list.json().daemons.find((daemon) => daemon.id === id).status,
    detail: detail.json().daemon.status,
    retryStatus: stop.statusCode,
  });
  await app.close();
  closeDb();
  process.disconnect?.();
  process.exit(0);
} catch (error) {
  if (process.send) await send({ error: String(error) }).catch(() => {});
  process.exitCode = 1;
  process.disconnect?.();
  process.exit(1);
}
