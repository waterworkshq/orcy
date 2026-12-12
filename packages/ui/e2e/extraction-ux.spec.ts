/**
 * Extraction / Learning Loop E2E browser flow.
 *
 * Verifies the settings flow: navigate to habitat settings → Learning Loop
 * tab → verify disabled-by-default → create policy via API → verify rendering
 * → verify no Wiki publish or Automation Rule affordance.
 *
 * The seeded harness covers enablement, extraction and review decisions.
 */
import { test, expect, type Page } from "@playwright/test";
import { login, authenticatePage, withHabitat } from "./helpers.js";

async function openLearningLoop(page: Page, habitatId: string, name: string) {
  await page.goto(`/app/habitats/${habitatId}`);
  await expect(page.getByText(name, { exact: true }).first()).toBeAttached();
  // The header and settings tab strip overflow at desktop test widths.
  // Use the buttons' keyboard activation and verify both transitions.
  await page.getByRole("button", { name: "Habitat settings", exact: true }).press("Enter");
  await expect(page.getByText("Habitat Settings", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Learning Loop", exact: true }).press("Enter");
  await expect(page.getByTestId("learning-loop-tab")).toBeVisible();
}

test.describe("Learning Loop / Extraction UI", () => {
  test("settings tab shows disabled-by-default state and no Wiki/Automation affordance", async ({
    page,
    request,
  }) => {
    const { token } = await login(request);
    await authenticatePage(page, token);

    await withHabitat(token, request, "E2E Learning Loop", async ({ habitatId }) => {
      await openLearningLoop(page, habitatId, "E2E Learning Loop");

      // Verify disabled-by-default state is shown honestly
      await page.waitForSelector('text="Learning Loop: Disabled (off by default)"', { timeout: 10000 });
      await expect(page.getByText("No extraction runs occur")).toBeVisible();

      // Other settings tabs stay mounted while hidden. Check the Learning
      // Loop itself, plus accessible controls (including icon-only actions).
      const tab = page.getByTestId("learning-loop-tab");
      for (const name of [/publish.*wiki/i, /create.*automation.*rule/i, /enable.*automation.*rule/i]) {
        await expect(tab.getByText(name)).toHaveCount(0);
        await expect(page.getByRole("button", { name })).toHaveCount(0);
        await expect(page.getByRole("link", { name })).toHaveCount(0);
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

      await openLearningLoop(page, habitatId, "E2E Policy Render");

      // Verify the policy renders
      await page.waitForSelector('text="builtin:pattern_v1"', { timeout: 10000 });
      await expect(page.locator('text="Disabled"')).toBeVisible();

      // Verify run history empty state
      await expect(page.locator('text="No extraction runs recorded."')).toBeVisible();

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
