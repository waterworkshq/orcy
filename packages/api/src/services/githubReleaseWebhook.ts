import * as releaseTriggerService from "./releaseTriggerService.js";
import { parseVersion, isPreRelease } from "@orcy/shared";

interface GitHubReleaseEvent {
  action: string;
  release: {
    tag_name: string;
    name: string | null;
    body: string | null;
    html_url: string;
    draft: boolean;
    prerelease: boolean;
  };
  repository: { full_name: string };
}

interface HandleContext {
  habitatId: string;
}

/**
 * Handles a GitHub `release` webhook event for the resolved habitat. Drafts
 * are ignored for every action. Non-draft `published`, `released`,
 * `prereleased`, and `created` deliveries proceed; `edited`, `deleted`,
 * `unpublished`, and other actions are ignored (Orcy does not retract a
 * recorded release).
 *
 * Semver prerelease tags (any `-suffix`, e.g. `-rc.1`, `-beta`) are passed
 * through to the release trigger regardless of GitHub's `prerelease` flag so
 * the trigger records them inertly under their exact version with provenance
 * `github_release_webhook` (no activation epoch or release effects). When no
 * final baseline exists to classify a prerelease against, the handler maps
 * the trigger's explicit-type refusal to HTTP 200 `ignored` (a webhook
 * carries no type). A clean tag with no suffix that GitHub flags as
 * `prerelease: true` stays `ignored` because nothing distinguishes its row
 * from the final release of that version.
 *
 * Both `published` and `released` are accepted alongside `created` and
 * `prereleased` because different GitHub tooling paths emit different
 * actions (gh-release CLI emits `released`, GitHub UI emits `published` or
 * `created` when publishing without a saved draft). Repeated deliveries for
 * the same release (such as `created` followed by `published`) replay
 * idempotently on `(habitatId, version)`.
 *
 * Validation errors for finals (bad version, first final release requires
 * explicit type) return `statusCode: 400` so the webhook dispatcher can
 * propagate a non-2xx to GitHub, enabling redelivery (REL-1).
 */
export async function handleGitHubReleaseEvent(
  body: GitHubReleaseEvent,
  ctx: HandleContext,
): Promise<{ status: string; statusCode?: number; error?: string; release?: unknown }> {
  const release = body.release;
  if (!release || release.draft) {
    return { status: "ignored" };
  }
  const isReleaseAction =
    body.action === "published" ||
    body.action === "released" ||
    body.action === "prereleased" ||
    body.action === "created";
  if (!isReleaseAction) {
    return { status: "ignored" };
  }

  let isSuffixed: boolean;
  try {
    isSuffixed = isPreRelease(parseVersion(release.tag_name));
  } catch {
    return { status: "error", statusCode: 400, error: `Invalid version tag: ${release.tag_name}` };
  }

  // A clean tag flagged as a pre-release by GitHub has no suffix to tell its
  // row from the final release of that version, so it stays ignored.
  if (!isSuffixed && release.prerelease) {
    return { status: "ignored" };
  }

  try {
    const result = await releaseTriggerService.detectAndActivate(ctx.habitatId, release.tag_name, {
      detectedBy: "github_release_webhook",
      releaseNotes: release.body ?? release.name ?? undefined,
    });
    return { status: "recorded", release: result.release };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    // A webhook carries no explicit type: if a prerelease arrives before any
    // final baseline, ignore it instead of requesting redelivery. Finals
    // keep the 400 response so GitHub redelivers them.
    if (isSuffixed && /explicit type/i.test(message)) {
      return { status: "ignored" };
    }
    const isValidation = /invalid version|explicit type/i.test(message);
    return { status: "error", statusCode: isValidation ? 400 : 500, error: message };
  }
}
