import type { FastifyBaseLogger } from "fastify";
import { releaseStaleTasks } from "./agentService.js";
import { startRetryProcessor as startTaskRetryProcessor } from "./retryService.js";
import { startPresenceCleanup } from "../sse/presence.js";
import { scanAllHabitats } from "./anomalyService.js";
import { archiveAllHabitats } from "./auditArchivalService.js";
import { createScheduledPrioritizationSweep } from "./prioritizationService.js";
import { startScheduledTaskProcessor as startScheduledTaskPoller } from "./scheduledTaskService.js";
import { autoCompleteSprints } from "./sprintService.js";
import { nudgeAllDaemons } from "./daemonNudgeService.js";
import { generateAllDigests as generateAllHabitatDigests } from "./habitatDigestService.js";
import {
  generateDailyDigests,
  generateHourlyDigests,
  generateWeeklyDigests,
  type DigestGroupResult,
} from "./notificationDigestService.js";
import type { DigestCalendarScan } from "./notificationDigestCalendar.js";
import { regenerateAllSkills } from "./habitatSkillService.js";
import { runAllScans } from "./automationScanService.js";
import {
  OVERDUE_TERMINAL_STATUSES,
  reconsiderDueOverdueThresholds,
} from "./automationThresholdReconsider.js";
import { runScheduledClearance } from "./notificationClearanceService.js";
import {
  getStalePluginRunThresholdMinutes,
  scanStalePluginRuns,
} from "./pluginEnrollmentService.js";
import { getDb, isDatabaseInitialized } from "../db/index.js";
import { tasks, missions } from "../db/schema/index.js";
import { and, or, sql, notInArray, eq } from "drizzle-orm";
import type { Column } from "drizzle-orm";
import { sseBroadcaster } from "../sse/broadcaster.js";

const overdueNotifiedIds = new Set<string>();

/** `julianday` of a stored deadline, NULL when it is not a timestamp. SQLite's date parser reads only `±HH:MM` offsets, so a compact `±HHMM` suffix, which the import routes persist verbatim, gets its colon back before parsing. */
function deadlineJulianday(column: Column) {
  return sql`julianday(
    CASE
      WHEN substr(${column}, -5, 1) IN ('+', '-') AND substr(${column}, -4) NOT GLOB '*[^0-9]*'
      THEN substr(${column}, 1, length(${column}) - 2) || ':' || substr(${column}, -2)
      ELSE ${column}
    END
  )`;
}

/** Publishes `task.overdue` SSE events for tasks newly detected as overdue, tracking already-notified IDs in the supplied set to avoid duplicate notifications. */
export function checkOverdueTasks(
  notifiedIds: Set<string>,
  onError: (err: unknown) => void,
): number {
  try {
    const db = getDb();
    // Deadline columns hold mixed timestamp texts (canonical ISO, explicit
    // offsets, legacy SQLite), so they are compared as instants. A text
    // comparison against SQLite's space-separated clock sorts every same-day
    // ISO value after it, hiding the overdue Task until the date changes.
    const overdueRows = db
      .select({ id: tasks.id, habitatId: missions.habitatId })
      .from(tasks)
      .innerJoin(missions, eq(tasks.missionId, missions.id))
      .where(
        and(
          notInArray(tasks.status, [...OVERDUE_TERMINAL_STATUSES]),
          or(
            sql`${deadlineJulianday(missions.dueAt)} < julianday('now')`,
            sql`${deadlineJulianday(missions.slaDeadlineAt)} < julianday('now')`,
          ),
        ),
      )
      .all();

    const currentIds = new Set<string>(overdueRows.map((r) => r.id));
    const now = new Date().toISOString();
    let published = 0;

    for (const row of overdueRows) {
      if (!notifiedIds.has(row.id)) {
        sseBroadcaster.publish(row.habitatId, {
          type: "task.overdue",
          data: { taskId: row.id, habitatId: row.habitatId, detectedAt: now },
        });
        published++;
      }
    }

    for (const id of currentIds) {
      notifiedIds.add(id);
    }
    for (const id of notifiedIds) {
      if (!currentIds.has(id)) {
        notifiedIds.delete(id);
      }
    }

    return published;
  } catch (err) {
    onError(err);
    return 0;
  }
}

/** Registers every background scheduler (stale-task release, anomaly scans, archival, prioritization, automation, digests, etc.) and returns a handle that stops them all. */
export function startAllSchedulers(log: FastifyBaseLogger): { stop: () => void } {
  const intervals: NodeJS.Timeout[] = [];

  intervals.push(
    setInterval(() => {
      try {
        releaseStaleTasks(30);
      } catch (err) {
        log.error({ err }, "Error releasing stale tasks");
      }
    }, 60_000),
  );

  intervals.push(startPresenceCleanup(60_000));

  intervals.push(
    setInterval(() => {
      checkOverdueTasks(overdueNotifiedIds, (err) => {
        log.error({ err }, "Error checking overdue tasks");
      });
    }, 60_000),
  );

  intervals.push(
    setInterval(() => {
      reconsiderDueOverdueThresholds()
        .then((report) => {
          if (report.attempted > 0) log.info(report, "Overdue thresholds reconsidered");
        })
        .catch((err) => {
          log.error({ err }, "Error reconsidering overdue thresholds");
        });
    }, 60_000),
  );

  intervals.push(startTaskRetryProcessor(30_000));

  intervals.push(
    setInterval(() => {
      try {
        scanAllHabitats();
      } catch (err) {
        log.error({ err }, "Error scanning for anomalies");
      }
    }, 5 * 60_000),
  );

  const stalePluginRunThresholdMinutes = getStalePluginRunThresholdMinutes();
  intervals.push(
    setInterval(() => {
      try {
        scanStalePluginRuns(stalePluginRunThresholdMinutes, log);
      } catch (err) {
        log.error({ err }, "Error scanning for stale plugin runs");
      }
    }, 5 * 60_000),
  );

  intervals.push(
    setInterval(
      () => {
        try {
          let failedHabitats = 0;
          const results = archiveAllHabitats(({ habitatId, error }) => {
            failedHabitats++;
            log.error({ habitatId, err: error }, "Audit archival failed for habitat");
          });
          if (failedHabitats > 0) {
            log.info({ results, failedHabitats }, "Audit archival completed with failures");
          } else if (results.length > 0) {
            log.info({ results }, "Audit archival completed");
          }
        } catch (err) {
          log.error({ err }, "Error archiving old events");
        }
      },
      24 * 60 * 60_000,
    ),
  );

  const runPrioritization = createScheduledPrioritizationSweep();
  intervals.push(
    setInterval(() => {
      try {
        const results = runPrioritization();
        if (results.length > 0) {
          log.info({ count: results.length }, "Prioritization evaluation completed");
        }
      } catch (err) {
        log.error({ err }, "Error applying prioritization rules");
      }
    }, 60_000),
  );

  intervals.push(startScheduledTaskPoller(60_000));

  intervals.push(
    setInterval(() => {
      try {
        autoCompleteSprints();
      } catch (err) {
        log.error({ err }, "Error auto-completing expired sprints");
      }
    }, 5 * 60_000),
  );

  intervals.push(
    setInterval(() => {
      try {
        const results = nudgeAllDaemons();
        const nudged = results.filter((r) => r.pulseId);
        if (nudged.length > 0) {
          log.info({ count: nudged.length }, "Daemon idle nudge emitted");
        }
      } catch (err) {
        log.error({ err }, "Error nudging idle daemons");
      }
    }, 5 * 60_000),
  );

  intervals.push(
    setInterval(
      () => {
        try {
          const results = generateAllHabitatDigests();
          const generated = results.filter((r) => r.pulseId);
          if (generated.length > 0) {
            log.info({ count: generated.length }, "Habitat digest generated");
          }
        } catch (err) {
          log.error({ err }, "Error generating habitat digests");
        }
      },
      24 * 60 * 60_000,
    ),
  );

  intervals.push(
    setInterval(
      () => {
        regenerateAllSkills()
          .then((results) => {
            if (results.regenerated > 0) {
              log.info({ count: results.regenerated }, "Habitat skills regenerated");
            }
          })
          .catch((err) => {
            log.error({ err }, "Error regenerating habitat skills");
          });
      },
      24 * 60 * 60_000,
    ),
  );

  intervals.push(
    setInterval(() => {
      runAllScans()
        .then((reports) => {
          const matched = reports.reduce((sum, r) => sum + r.rulesMatched, 0);
          if (matched > 0 || reports.some((r) => r.errors.length > 0)) {
            log.info({ count: reports.length, matched }, "Automation scans completed");
          }
        })
        .catch((err) => {
          log.error({ err }, "Error running automation scans");
        });
    }, 5 * 60_000),
  );

  function runNotificationDigests(generate: () => DigestGroupResult[]): DigestGroupResult[] | null {
    try {
      const results = generate();
      const grouped = results.reduce((sum, r) => sum + r.deliveriesGrouped, 0);
      if (grouped > 0) {
        log.info({ results: results.length, grouped }, "Notification digests generated");
      }
      const failures = results.filter((result) => result.errors.length > 0);
      if (failures.length > 0) {
        log.error({ failures }, "Error generating notification digests");
      }
      return failures;
    } catch (err) {
      log.error({ err }, "Error generating notification digests");
      return null;
    }
  }

  intervals.push(setInterval(() => runNotificationDigests(generateHourlyDigests), 60 * 60_000));

  function calendarDigestJob(generate: typeof generateDailyDigests) {
    let retry: { scan: DigestCalendarScan; keys?: Set<string> } | null = null;

    return (scan: DigestCalendarScan) => {
      const previousRetry = retry;
      const failures = runNotificationDigests(() => generate(scan));
      if (failures === null) {
        // Discovery failed before it could identify individual occurrences.
        retry = { scan };
      } else {
        const keys = new Set(failures.flatMap(({ failedOccurrenceKey }) => failedOccurrenceKey ? [failedOccurrenceKey] : []));
        retry = keys.size > 0 ? { scan, keys } : null;
      }

      // Retry the failed window once on the next tick within five minutes.
      // Resolve against the current clock so newer occurrences supersede it.
      if (previousRetry && scan.now >= previousRetry.scan.now && scan.now - previousRetry.scan.now <= 5 * 60_000) {
        const retryScan = { now: scan.now, after: previousRetry.scan.after, through: previousRetry.scan.now };
        runNotificationDigests(() => generate(retryScan, previousRetry.keys));
      }
    };
  }

  const runDailyDigests = calendarDigestJob(generateDailyDigests);
  const runWeeklyDigests = calendarDigestJob(generateWeeklyDigests);
  let lastCalendarScan: number | null = null;
  function runCalendarDigests() {
    const scan = { now: Date.now(), after: lastCalendarScan };
    lastCalendarScan = scan.now;
    runDailyDigests(scan);
    runWeeklyDigests(scan);
  }
  if (isDatabaseInitialized()) runCalendarDigests();
  intervals.push(setInterval(runCalendarDigests, 60_000));

  intervals.push(
    setInterval(
      () => {
        try {
          const clearanceResults = runScheduledClearance();
          const cleared = clearanceResults.reduce((sum, r) => sum + r.cleared, 0);
          // A Habitat's failures stay inside its result and never reach the
          // catch below, so each failed Habitat is reported on its own. The
          // deliveries it did clear still count: those transitions happened.
          const failed = clearanceResults.filter((r) => r.errors.length > 0);
          for (const { habitatId, cleared: habitatCleared, errors } of failed) {
            log.error(
              { habitatId, cleared: habitatCleared, errors },
              "Notification clearance failed for habitat",
            );
          }
          if (failed.length > 0) {
            log.info(
              { habitats: clearanceResults.length, cleared, failedHabitats: failed.length },
              "Notification clearance completed with failures",
            );
          } else if (cleared > 0) {
            log.info(
              { habitats: clearanceResults.length, cleared },
              "Notification clearance completed",
            );
          }
        } catch (err) {
          log.error({ err }, "Error running notification clearance");
        }
      },
      24 * 60 * 60_000,
    ),
  );

  return {
    stop() {
      for (const handle of intervals) {
        clearInterval(handle);
      }
    },
  };
}
