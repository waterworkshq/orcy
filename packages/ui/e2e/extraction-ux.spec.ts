/**
 * Extraction / Learning Loop E2E browser flow.
 *
 * Verifies the settings flow: navigate to habitat settings → Learning Loop
 * tab → verify disabled-by-default → create policy via API → verify rendering
 * → verify no Wiki publish or Automation Rule affordance.
 */
import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { login, authenticatePage, withHabitat } from "./helpers.js";

async function openLearningLoop(page: Page, habitatId: string, name: string) {
  await page.goto(`/app/habitats/${habitatId}`);
  await expect(page.getByText(name, { exact: true })).toBeAttached({ timeout: 15000 });
  const settings = page.getByTitle("Habitat settings", { exact: true });
  await expect(settings).toBeVisible();
  await settings.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Habitat Settings" });
  await expect(dialog).toBeVisible({ timeout: 10000 });
  // The Learning Loop control can sit beyond the modal’s pointer hit area.
  const learningLoop = dialog.getByRole("button", { name: "Learning Loop", exact: true });
  await expect(learningLoop).toBeVisible();
  await learningLoop.press("Enter");
  const tab = dialog.getByTestId("learning-loop-tab");
  await expect(tab).toBeVisible();
  return tab;
}

test.describe("Learning Loop / Extraction UI", () => {
  test("settings tab shows disabled-by-default state and no Wiki/Automation affordance", async ({
    page,
    request,
  }) => {
    const { token } = await login(request);
    await authenticatePage(page, token);

    await withHabitat(token, request, "E2E Learning Loop", async ({ habitatId }) => {
      const learningLoop = await openLearningLoop(page, habitatId, "E2E Learning Loop");

      // Verify disabled-by-default state is shown honestly
      await expect(learningLoop.getByText("Learning Loop: Disabled (off by default)", { exact: true })).toBeVisible({
        timeout: 10000,
      });
      await expect(learningLoop.getByText(/No extraction runs occur/)).toBeVisible();

      for (const name of [/publish.*wiki/i, /create.*automation.*rule/i, /enable.*automation.*rule/i]) {
        const action = learningLoop.getByRole("button", { name })
          .or(learningLoop.getByRole("link", { name }))
          .or(learningLoop.getByRole("switch", { name }))
          .or(learningLoop.getByRole("checkbox", { name }));
        await expect(action).toHaveCount(0);
      }

      // Close dialog
      await page.keyboard.press("Escape");
    });
  });

  test("policy created via API renders in settings tab", async ({ page, request }) => {
    const { token } = await login(request);
    await authenticatePage(page, token);

    await withHabitat(token, request, "E2E Policy Render", async ({ habitatId }) => {
      // Create a policy via API
      const res = await request.post(`/api/habitats/${habitatId}/extraction/policies`, {
        data: {
          extractorKey: "builtin:pattern_v1",
          sourceTypes: ["task_lifecycle_audit"],
          schedule: "*/5 * * * *",
          windowSeconds: 3600,
          lookbackSeconds: 86400,
        },
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status()).toBe(201);
      const body = await res.json();
      expect(body.outcome).toBe("created");
      expect(body.policy.enabled).toBe(false);

      const learningLoop = await openLearningLoop(page, habitatId, "E2E Policy Render");

      // Verify the policy renders
      await expect(learningLoop.getByText("builtin:pattern_v1", { exact: true })).toBeVisible({ timeout: 10000 });
      await expect(learningLoop.getByText("Disabled", { exact: true })).toBeVisible();

      // Verify run history empty state
      await expect(learningLoop.getByText("No extraction runs recorded.", { exact: true })).toBeVisible();

      // Close dialog
      await page.keyboard.press("Escape");
    });
  });

  test("review queue shows empty state when no findings", async ({ page, request }) => {
    const { token } = await login(request);
    await authenticatePage(page, token);

    await withHabitat(token, request, "E2E Empty Queue", async ({ habitatId }) => {
      // Query the review queue via API — should be empty
      const res = await request.get(`/api/habitats/${habitatId}/extraction/review/queue`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(body.findings).toEqual([]);
    });
  });
});
