#!/usr/bin/env node
import "dotenv/config";
import * as habitatRepo from "./repositories/habitat.js";
import * as habitatHealthService from "./services/boardHealthService.js";
import { registerCreationDispatchAdapters } from "./services/taskCreationDispatchAdapters.js";
import { startOccurrenceLeaseRecoveryWorker } from "./services/scheduledOccurrenceRecovery.js";
import { startCreationDispatchWorker } from "./services/creationDispatchWorker.js";
import {
  startRetryProcessor as startWebhookRetryProcessor,
  stopRetryProcessor as stopWebhookRetryProcessor,
} from "./services/webhooks/webhook-delivery.js";
import {
  startNotificationDeliveryWorker,
  stopNotificationDeliveryWorker,
} from "./services/notificationDeliveryWorker.js";
import {
  startEffectDeliverer,
  stopEffectDeliverer,
  processEffectReceipts,
} from "./services/effects/effectDeliverer.js";
import { rebuildCache as rebuildHabitatSecretCache } from "./services/habitatSecretCache.js";
import { seedDefaultTemplates as seedQualityTemplates } from "./services/qualityGateService.js";
import { startAllSchedulers } from "./services/scheduler.js";
import {
  startMissionOutboxDrain,
  stopMissionOutboxDrain,
} from "./services/missionOutboxService.js";
import { initSkillHooks } from "./services/habitatSkillService.js";
import { initWorkflowService } from "./services/workflowService.js";
import { runRecoveryReconciliationPass } from "./services/workflow/recoveryCoordinator.js";
import { runExtractionReconciliationPass, startDeferredExtractionRecovery } from "./services/extractionRecovery.js";
import { initWikiScheduler } from "./services/wikiSchedulerService.js";
import { getDeferredEnforcement, initDb } from "./db/index.js";
import {
  sweepDaemonSessionOutcomes,
  startDaemonSessionSweep,
  stopDaemonSessionSweep,
} from "./services/daemonSessionRecovery.js";

import { createHttpApplication } from "./httpApp.js";
import { setJwtSecret } from "./middleware/jwt-verification.js";
import * as pluginManager from "./plugins/pluginManager.js";
import { runPluginBoot } from "./plugins/pluginBoot.js";
import { assertSecurityConfigOrExit } from "./config/security.js";

const securityConfig = assertSecurityConfigOrExit();
setJwtSecret(securityConfig.jwtSecret);

const PORT = parseInt(process.env.PORT ?? "3000", 10);
const HOST = process.env.HOST ?? "127.0.0.1";

let occurrenceRecoveryHandle: NodeJS.Timeout | undefined;
let creationDispatchHandle: { stop: () => void } | undefined;
let deferredExtractionWorkIds: string[] = [];
let stopDeferredExtractionRecovery: (() => void) | undefined;
let shuttingDown = false;

// The entire HTTP surface (root plugins/hooks, both API prefix groups,
// realtime, remote participant API, root redirect, optional UI) is owned by
// the staged assembly in `httpApp.ts` (ADR-0049); boot holds only the narrow
// runtime handle — staged plugin install, finalize, listen, close, logging.
// Boot keeps operational startup outside it: DB, caches, schedulers, workers,
// plugin discovery, daemon wiring, listen orchestration.

// The database initializes before anything consults the schema: the assembly
// consults it to decide whether the worker waypoint may run, and so does
// every operational step after it.
await initDb();
if (!process.env.DB_PATH && process.env.NODE_ENV !== "production") {
  const defaultPath = (await import("./db/index.js")).getDefaultDbPath();
  console.warn(`WARNING: No DB_PATH set. API is using production database at: ${defaultPath}`);
  console.warn("Set DB_PATH env var to a different path to keep dev/test data separate.");
}

// A deferred enforcement migration leaves the schema behind this code. The
// API then boots recovery-only: the assembly serves liveness, fails readiness,
// and refuses every other request, and nothing below that depends on the
// schema is started.
const recovery = getDeferredEnforcement();

const app = await createHttpApplication({
  // T11 Phase 1A — boot-registration of the creation dispatch infrastructure,
  // at its historical waypoint (dd75a98): after both local API prefix groups,
  // before realtime / Remote Participant / root redirect / optional static
  // registration. The assembly invokes this exactly once — never once per
  // prefix group. Always started (not gated by the flag) so that a rollback
  // (flag OFF after being ON) can still drain committed
  // published_pending_observation / published_pending_assignment / publishing
  // attempts. The workers are no-ops when there are no post-cutover attempts
  // to process.
  onLocalPrefixesRegistered: () => {
    // The assembly does not invoke this waypoint while recovery-only.
    registerCreationDispatchAdapters();
    occurrenceRecoveryHandle = startOccurrenceLeaseRecoveryWorker(60_000);
    creationDispatchHandle = startCreationDispatchWorker(5_000);
    // Outgoing-webhook retry/recovery worker (lease/fence + bounded claim
    // budget). Interval-only start: the first pass fires one tick later;
    // initDb() has already completed by the time this waypoint runs.
    startWebhookRetryProcessor();
    // Notification V2 delivery worker (initial push + bounded retry, unit
    // state machine) — same operational waypoint and the same interval-only
    // start discipline as the webhook worker above.
    startNotificationDeliveryWorker();
    // T2 effect-receipt deliverer (failure-effect completion): same waypoint,
    // same interval-only start discipline. A boot reconciliation pass runs
    // further down, once operational startup has completed.
    startEffectDeliverer();
  },
});

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopDeferredExtractionRecovery?.();
  await app.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

if (recovery) {
  // The assembly cannot finalize until a plugin catalog is installed exactly
  // once. Recovery-only installs an empty one: no plugin is discovered —
  // discovery imports plugin modules — and no detector hook is activated.
  await app.installPluginRoutes([]);
  app.log.error(
    recovery,
    "Orcy API is in recovery-only mode: liveness and readiness are served and normal operation " +
      "is refused, because a deferred enforcement migration leaves the database schema behind " +
      "this version. No worker, scheduler, or plugin is running. Remediate the reported " +
      "anomalies and restart the API.",
  );
} else {
  try {
    rebuildHabitatSecretCache();
  } catch (err) {
    app.log.error({ err }, "Failed to rebuild habitat secret cache");
  }

  try {
    seedQualityTemplates();
  } catch (err) {
    app.log.error({ err }, "Failed to seed quality templates");
  }

  const schedulers = startAllSchedulers(app.log);
  startMissionOutboxDrain();

  try {
    initSkillHooks();
  } catch (err) {
    app.log.error({ err }, "Failed to initialize skill hooks");
  }

  try {
    initWorkflowService();
  } catch (err) {
    app.log.error({ err }, "Failed to initialize workflow service");
  }

  try {
    initWikiScheduler();
  } catch (err) {
    app.log.error({ err }, "Failed to initialize wiki scheduler");
  }

  const healthSnapshotInterval = setInterval(async () => {
    try {
      const habitats = habitatRepo.listHabitats();
      for (const habitat of habitats) {
        try {
          habitatHealthService.calculateHealth(habitat.id);
        } catch (err) {
          app.log.error({ err, habitatId: habitat.id }, "Health snapshot failed");
        }
      }
    } catch (err) {
      app.log.error({ err }, "Health snapshot scan failed");
    }
  }, 60 * 60_000);

  app.onClose(async () => {
    stopDeferredExtractionRecovery?.();
    schedulers.stop();
    stopMissionOutboxDrain();
    clearInterval(healthSnapshotInterval);
    creationDispatchHandle?.stop();
    if (occurrenceRecoveryHandle) clearInterval(occurrenceRecoveryHandle);
    // Drain-aware stop: awaits in-flight webhook sends (bounded by the fetch
    // cap) so outcome writes cannot race process teardown.
    await stopWebhookRetryProcessor();
    // Same drain discipline for the notification delivery worker.
    await stopNotificationDeliveryWorker();
    // T2: drain the effect deliverer BEFORE the DB closes — its fenced outcome
    // writes (acks, composer commits) must never race teardown.
    await stopEffectDeliverer();
    // Daemon-worker contract: stop the sweep interval, then a BOUNDED drain of
    // the embedded engines' shutdown (each stop's session releases + terminal
    // writes are synchronous better-sqlite3; the race is loop completion, not
    // per-write durability) — the prior fire-and-forget raced process.exit.
    // Recovery drives stay void-launched by design; the boot sweep backstops.
    stopDaemonSessionSweep();
    const { shutdownAll } = await import("./services/daemonEngine.js");
    // Bounded drain: race the (usually immediate) engine shutdown against a
    // short timer — and CLEAR the timer as soon as the race settles so a
    // successful drain leaves no pending timer holding the event loop.
    {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          shutdownAll(),
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, 5_000);
          }),
        ]);
      } finally {
        clearTimeout(drainTimer);
      }
    }
    const { stopExtractionScan } = await import("./services/extractionScheduler.js");
    stopExtractionScan();
  });

  pluginManager.loadQuarantinesFromDb();

  // Crash-loud activation contract (ADR-0041/0050): `loadPlugins` failures are
  // non-fatal while catalog installation / detector-hook failures are fatal.
  // The two regimes live in `runPluginBoot` so they are unit-testable without
  // spawning the compiled server (see pluginBoot.test.ts). Boot order is
  // unchanged: loadQuarantinesFromDb → runPluginBoot (loadPlugins → assembly
  // installPluginRoutes → registerDetectorHooks) → initDaemonWiring → finalize
  // → listen.
  await runPluginBoot(app);

  const { initDaemonWiring } = await import("./daemon-wiring.js");
  await initDaemonWiring();

  const { initDetectorScan } = await import("./services/detectorScanService.js");
  initDetectorScan();

  try {
    // Boot-only recovery reconciliation closes the crash window between the
    // atomic gate handoff and the publication attempt. No periodic timer is
    // scheduled; operators/tests may call the exported pass on demand.
    runRecoveryReconciliationPass();
  } catch (err) {
    app.log.error({ err }, "Failed to reconcile workflow recovery handoffs at boot");
  }

  try {
    // Recover stale attempts and incomplete finalization before listen.
    // Retain ordinary first-attempt overflow for the post-listen continuation.
    runExtractionReconciliationPass((workItemId) => deferredExtractionWorkIds.push(workItemId));
  } catch (err) {
    app.log.error({ err }, "Failed to reconcile extraction stale leases at boot");
  }

  try {
    // T2 boot reconciliation: one deliverer pass for receipts admitted before
    // this boot (crash between act-tx and the first scheduled pass).
    await processEffectReceipts();
  } catch (err) {
    app.log.error({ err }, "Failed to run effect-receipt boot reconciliation pass");
  }

  try {
    // Daemon-worker contract boot pass: ghost sweep + task-side recovery for
    // sessions orphaned by a crash (post-initDb ONLY — never at the pre-DB
    // onLocalPrefixesRegistered hook), beside the T2 boot reconciliation. The
    // 60 s interval owns subsequent passes; boot crash-recovery of release
    // effects rides the deliverer pass above + this sweep's drives.
    sweepDaemonSessionOutcomes();
  } catch (err) {
    app.log.error({ err }, "Failed to run daemon session recovery boot sweep");
  }
  startDaemonSessionSweep();

  const { initExtractionScan } = await import("./services/extractionScheduler.js");
  initExtractionScan();

  // Automation inbox consumer (restored lifecycle T7): one boot recovery pass
  // for events admitted before a crash, plus a bounded interval pass. The
  // fenced inbox owns rule processing; `release.shipped` projections complete
  // on durable handoff, not on external action completion.
  const { initAutomationInboxDrain } = await import("./services/releaseReconciliationService.js");
  initAutomationInboxDrain();

  const { registerExtractionAuditEmitter } = await import("./services/extractionAuditEmitter.js");
  registerExtractionAuditEmitter();
}

try {
  await app.finalize();
  await app.listen({ port: PORT, host: HOST });
  app.log.info(`Orcy API running at http://${HOST}:${PORT}`);
  if (!recovery && !shuttingDown) {
    stopDeferredExtractionRecovery = startDeferredExtractionRecovery(deferredExtractionWorkIds);
    deferredExtractionWorkIds = [];
  }
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
