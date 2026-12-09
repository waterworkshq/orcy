import { z } from "zod";
import { EXTRACTION_SOURCE_TYPES, type ExtractionWorkItemRow, type LearningLoopPolicyRow } from "@orcy/shared";
import { BUILTIN_EXTRACTOR_KEY, BUILTIN_EXTRACTOR_VERSION } from "./extractionExtractors.js";

const replaySnapshot = z.object({
  schedule: z.string(),
  windowSeconds: z.number(),
  lookbackSeconds: z.number(),
  sourceTypes: z.array(z.enum(EXTRACTION_SOURCE_TYPES)).min(1),
  minConfidence: z.number().nullable(),
  minSampleSize: z.number().nullable(),
  config: z.record(z.string(), z.unknown()).optional(),
  dryRun: z.boolean().optional(),
});
const replayTokens = z.partialRecord(z.enum(EXTRACTION_SOURCE_TYPES), z.string());

export function resolveFrozenInputs(
  work: ExtractionWorkItemRow,
  live: LearningLoopPolicyRow,
  allowLegacyScheduledParent = false,
): { policy: LearningLoopPolicyRow; dryRun: boolean } | null {
  if (live.habitatId !== work.habitatId || live.extractorKey !== work.extractorKey ||
      work.extractorKey !== BUILTIN_EXTRACTOR_KEY || work.extractorVersion !== BUILTIN_EXTRACTOR_VERSION) {
    return null;
  }
  if (!(Date.parse(work.windowFrom) < Date.parse(work.windowTo))) return null;

  const snapshot = replaySnapshot.safeParse(work.policySnapshot);
  const tokens = replayTokens.safeParse(work.sourceBoundaryTokens);
  if (!snapshot.success || !tokens.success ||
      Object.keys(tokens.data).some((source) => !snapshot.data.sourceTypes.some((type) => type === source))) {
    return null;
  }
  const { config, dryRun, ...frozen } = snapshot.data;
  if (config !== undefined && dryRun !== undefined) {
    return { policy: { ...live, ...frozen, config, version: work.policyVersion }, dryRun };
  }

  // Older work recorded neither config nor dry-run intent. Served scheduled
  // delivery always persisted; the policy version CAS proves config unchanged.
  if (allowLegacyScheduledParent && config === undefined && dryRun === undefined &&
      work.deliveryMode === "scheduled" && live.version === work.policyVersion) {
    return { policy: { ...live, ...frozen }, dryRun: false };
  }

  return null;
}
