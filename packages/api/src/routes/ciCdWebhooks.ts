import { applyDeclaredAuthPolicies } from "../authPolicy.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import * as ciCdService from "../services/ciCdService.js";
import * as releaseTriggerService from "../services/releaseTriggerService.js";
import * as releaseSettingsService from "../services/releaseSettingsService.js";
import * as pipelineRepo from "../repositories/pipelineEvent.js";
import {
  resolveCiCdHabitatIdsByGithubSignature,
  resolveCiCdHabitatIdsByGitlabToken,
} from "../services/habitatSecretCache.js";
import {
  dispatchGitHubWebhook,
  dispatchGitLabWebhook,
} from "../services/webhooks/webhook-secret-verification.js";
import { parseVersion, isPreRelease } from "@orcy/shared";
import { authorizeTaskAccess } from "../middleware/realtimeAuth.js";

function resolveSingleHabitat(habitatIds: string[]): { habitatId: string } | { refusal: string } {
  if (habitatIds.length === 0) return { refusal: "no_matching_habitat" };
  if (habitatIds.length > 1) return { refusal: "ambiguous_signature_habitat" };
  return { habitatId: habitatIds[0] };
}

export async function ciCdWebhookRoutes(fastify: FastifyInstance): Promise<void> {
  // Heterogeneous module: routes declare policy individually; this applier
  // installs their guards (a no-op on seam-constructed instances, where the
  // root installer has already done so).
  applyDeclaredAuthPolicies(fastify);

  // Credential verification runs in the policy-installed verified-ingress
  // guards (preHandler) over the exact raw bytes — fail-closed under remote
  // posture (zero configured secrets included) and whenever a secret is
  // configured; only zero-secret local development fail-opens. These
  // handlers only dispatch.
  fastify.post(
    "/webhooks/github-ci",
    { config: { authPolicy: { policy: "verified_ingress", verifier: "github_ci_hmac" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const signature = request.headers["x-hub-signature-256"] as string | undefined;
      const event = request.headers["x-github-event"] as string | undefined;
      const body = request.body as Record<string, unknown>;
      const rawBody = (request.rawBody ?? JSON.stringify(body)) as string;

      const result = await dispatchGitHubWebhook(
        { body, event },
        {
        workflow_run: async (b) => {
          const resolved = resolveSingleHabitat(
            resolveCiCdHabitatIdsByGithubSignature(rawBody, signature),
          );
          if ("refusal" in resolved) return { status: resolved.refusal };
          const habitatId = resolved.habitatId;

          const workflowEvent = b as Parameters<typeof ciCdService.handleGitHubWorkflowRunEvent>[0];
          const run = workflowEvent.workflow_run;
          // Release-workflow convention. Habitat is resolved first via the CI/CD
          // secret store (distinct from the code-review secret store), then the
          // per-habitat release settings drive the workflow-name + version-tag
          // convention. A matching run triggers release detection; a non-matching
          // run falls through to pipeline-status handling unchanged.
          const settings = releaseSettingsService.resolveReleaseSettings(habitatId);
          const isReleaseWorkflow =
            settings !== null &&
            run.conclusion === "success" &&
            typeof run.name === "string" &&
            run.name.includes(settings.releaseWorkflowName) &&
            (!settings.requireVersionTag ||
              /^v?\d+\.\d+\.\d+(-[a-zA-Z0-9]+(\.[a-zA-Z0-9]+)*)?$/.test(run.head_branch));
          if (isReleaseWorkflow) {
            const refusal = ciCdService.getCiCdRepositoryRefusal(
              habitatId,
              "github",
              ciCdService.getGitHubWorkflowRunRepository(workflowEvent)?.id,
            );
            if (refusal) return refusal;
            // Pass both final and suffixed semver branches to the trigger seam;
            // prereleases record inertly (`prerelease: true`, zero effects).
            let isSuffixed: boolean;
            try {
              isSuffixed = isPreRelease(parseVersion(run.head_branch));
            } catch {
              return {
                status: "error",
                statusCode: 400,
                error: `Invalid version tag: ${run.head_branch}`,
              };
            }
            try {
              const triggered = await releaseTriggerService.detectAndActivate(
                habitatId,
                run.head_branch,
                { detectedBy: "cicd_pipeline" },
              );
              return { status: "recorded", prerelease: triggered.release.prerelease };
            } catch (err) {
              const message = err instanceof Error ? err.message : "Unknown error";
              if (isSuffixed && /explicit type/i.test(message)) {
                return { status: "ignored" };
              }
              const isValidation = /invalid version|explicit type/i.test(message);
              return {
                status: "error",
                statusCode: isValidation ? 400 : 500,
                error: message,
              };
            }
          }
          return ciCdService.handleGitHubWorkflowRunEvent(workflowEvent, {
            authorizedHabitatId: habitatId,
          });
        },
        workflow_job: (b) => {
          const resolved = resolveSingleHabitat(
            resolveCiCdHabitatIdsByGithubSignature(rawBody, signature),
          );
          if ("refusal" in resolved) return { status: resolved.refusal };
          return ciCdService.handleGitHubWorkflowJobEvent(
            b as Parameters<typeof ciCdService.handleGitHubWorkflowJobEvent>[0],
            { authorizedHabitatId: resolved.habitatId },
          );
        },
      },
      );

      if (result.statusCode !== 200) {
        reply.code(result.statusCode).send(result.body);
        return;
      }
      return result.body;
    },
  );

  fastify.post(
    "/webhooks/gitlab-ci",
    { config: { authPolicy: { policy: "verified_ingress", verifier: "gitlab_ci_token" } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = request.body as Record<string, unknown>;
      const objectKind = body.object_kind as string | undefined;

      const token = request.headers["x-gitlab-token"] as string | undefined;

      const result = dispatchGitLabWebhook(
        { body, objectKind },
        {
          pipeline: (b) => {
            const resolved = resolveSingleHabitat(resolveCiCdHabitatIdsByGitlabToken(token));
            if ("refusal" in resolved) return { status: resolved.refusal };
            return ciCdService.handleGitLabPipelineEvent(
              b as Parameters<typeof ciCdService.handleGitLabPipelineEvent>[0],
              { authorizedHabitatId: resolved.habitatId },
            );
          },
          build: (b) => {
            const resolved = resolveSingleHabitat(resolveCiCdHabitatIdsByGitlabToken(token));
            if ("refusal" in resolved) return { status: resolved.refusal };
            return ciCdService.handleGitLabJobEvent(
              b as Parameters<typeof ciCdService.handleGitLabJobEvent>[0],
              { authorizedHabitatId: resolved.habitatId },
            );
          },
        },
      );

      if (result.statusCode !== 200) {
        reply.code(result.statusCode).send(result.body);
        return;
      }
      return result.body;
    },
  );

  fastify.get<{ Params: { id: string } }>(
    "/tasks/:id/pipeline-events",
    { config: { authPolicy: "human" } },
    async (request: FastifyRequest<{ Params: { id: string } }>, _reply: FastifyReply) => {
      const { id } = request.params;
      await authorizeTaskAccess(request, id);
      const events = pipelineRepo.getByTaskId(id);
      return { pipelineEvents: events };
    },
  );
}
