import { closeDb, getDb, initDb } from "../../db/index.js";
import { getPolicyByIdWithClient } from "../../repositories/extraction/policies.js";
import { runExtractionReconciliationPass } from "../../services/extractionRecovery.js";
import { runExtraction } from "../../services/extractionRunLifecycle.js";

const [path, policyId, mode, now] = process.argv.slice(2);

try {
  await initDb(path);
  const db = getDb();
  const policy = getPolicyByIdWithClient(db, policyId!);
  if (!policy) throw new Error("Missing contender policy");
  const start = new Promise<void>((resolve) => process.once("message", () => resolve()));
  process.send?.({ type: "ready" });
  await start;

  // Signal the writer-lock boundary, then run the real SQLite transaction.
  const transaction = db.transaction.bind(db);
  db.transaction = (callback, config) => {
    if (config?.behavior === "immediate") process.send?.({ type: "contending" });
    return transaction(callback, config);
  };

  const result = mode === "boot"
    ? runExtractionReconciliationPass()
    : runExtraction({
      habitatId: policy.habitatId,
      policy,
      deliveryMode: mode === "manual" ? "manual" : "scheduled",
      actorType: mode === "manual" ? "human" : "system",
      actorId: "contender",
      now,
    });
  process.send?.({ type: "result", result });
} catch (err) {
  process.send?.({ type: "error", message: (err as Error).stack });
} finally {
  closeDb();
  process.disconnect?.();
}
