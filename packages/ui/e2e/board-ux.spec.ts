/**
 * TG-15: Board UX smoke tests for real-browser interactions.
 *
 * These tests cover scenarios that the mocked unit/integration tests can't:
 * real SSE event delivery and real React Query reconciliation — all over real
 * network, not mocked fetch/EventSource.
 *
 * Covered:
 *   15.1: Mission moved between columns via API → SSE updates the board in realtime
 *   15.2: New mission created via API → SSE renders the card without page refresh
 *   15.3: Mission archived via API → board reflects the change after reload
 *   15.4: Column reorder via API → board reflects new order via SSE
 *
 * Note: The @dnd-kit drag interaction itself is covered by Habitat.drag.test.tsx
 * (unit-level, simulating dnd-kit events directly). These e2e tests verify the
 * full network roundtrip (API mutation → SSE event → React Query reconcile → DOM)
 * which is what the mocked tests cannot validate.
 */
import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import {
  login,
  authenticatePage,
  createMission,
  archiveMission,
  moveMission,
  prepareTask,
  withHabitat,
} from "./helpers";

// Wait for the actual board subscription before mutating data.
async function openLiveBoard(page: Page, habitatId: string) {
  const stream = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/sse/habitats/${habitatId}/stream`,
  );
  await page.goto(`/app/habitats/${habitatId}`);
  expect((await stream).status()).toBe(200);
}

test.describe("TG-15: Board UX smoke tests (real browser, real network)", () => {
  test(
    "15.1: mission moved between columns via API → SSE updates board",
    async ({ page, request }) => {
      const { token } = await login(request);
      await authenticatePage(page, token);

      await withHabitat(
        token,
        request,
        `TG15-Move ${Date.now()}`,
        async ({ habitatId, columns }) => {
          const { mission } = await createMission(
            request,
            token,
            habitatId,
            `Move Me ${Date.now()}`,
            columns[0].id,
          );

          await openLiveBoard(page, habitatId);

          // Verify mission starts in column 0
          await expect(page.locator(`[data-testid="feature-card-${mission.id}"]`)).toBeVisible({
            timeout: 15000,
          });

          // Move the mission to column 1 via the correct API endpoint (POST /missions/:id/move)
          await moveMission(request, token, mission.id, columns[1].id, 1);

          // The SSE event should update the board — card appears in column 1 without reload
          await expect(
            page
              .locator(`[data-testid="column-${columns[1].id}"]`)
              .locator(`[data-testid="feature-card-${mission.id}"]`),
          ).toBeVisible({ timeout: 10000 });
        },
      );
    },
  );

  test(
    "15.2: realtime SSE — new mission created via API appears in browser",
    async ({ page, request }) => {
      const { token } = await login(request);
      await authenticatePage(page, token);

      await withHabitat(
        token,
        request,
        `TG15-SSE-Create ${Date.now()}`,
        async ({ habitatId, columns }) => {
          await openLiveBoard(page, habitatId);

          const title = `SSE Created ${Date.now()}`;
          const { mission } = await createMission(request, token, habitatId, title, columns[0].id);

          await expect(page.locator(`[data-testid="feature-card-${mission.id}"]`)).toBeVisible({
            timeout: 10000,
          });
          await expect(page.locator(`[data-testid="feature-card-${mission.id}"]`)).toContainText(
            title,
          );
        },
      );
    },
  );

  test("15.3: mission archived via API → archived section reflects change", async ({
    page,
    request,
  }) => {
    test.setTimeout(60000);
    const { token } = await login(request);
    await authenticatePage(page, token);

    await withHabitat(
      token,
      request,
      `TG15-Archive ${Date.now()}`,
      async ({ habitatId, columns }) => {
        const { mission } = await createMission(
          request,
          token,
          habitatId,
          `Archive Me ${Date.now()}`,
          columns[0].id,
        );

        const task = await prepareTask(request, token, mission.id);
        await task.submit();
        await task.approve();
        await task.complete();
        await archiveMission(request, token, mission.id);

        // Reload the page — the archived section should show count 1
        await page.goto(`/app/habitats/${habitatId}`);
        await expect(page.locator('[data-testid="archived-toggle"]')).toBeVisible({
          timeout: 15000,
        });

        // Expand the archived section.
        // The toggle is rendered inside the board's overflow-x-auto container
        // (Habitat.tsx:290-308) and falls outside the default 1280×720 desktop
        // viewport once 4 columns + the archived column stack up — Playwright's
        // actionability check ("receives pointer events") hangs waiting for
        // an element that's outside viewport coordinates. Dispatch the click at
        // the DOM level to bypass viewport-position gating; the React handler
        // still fires and expands the section.
        await page.locator('[data-testid="archived-toggle"]').dispatchEvent("click");
        await expect(page.locator(`[data-testid="archived-feature-${mission.id}"]`)).toBeVisible({
          timeout: 10000,
        });
      },
    );
  });

  test(
    "15.4: column reorder via API → board reflects new order via SSE",
    async ({ page, request }) => {
      const { token } = await login(request);
      await authenticatePage(page, token);

      await withHabitat(
        token,
        request,
        `TG15-Reorder ${Date.now()}`,
        async ({ habitatId, columns }) => {
          await openLiveBoard(page, habitatId);

          const firstHeader = page.locator('[data-testid^="column-header-"]').first();
          await expect(firstHeader).toHaveAttribute("data-testid", `column-header-${columns[0].id}`);

          // Reorder: swap first and last
          const colIds = columns.map((c: { id: string }) => c.id);
          const reordered = [colIds[colIds.length - 1], ...colIds.slice(1, -1), colIds[0]];
          const res = await request.post(`/api/habitats/${habitatId}/columns/reorder`, {
            data: { expectedOrder: colIds, desiredOrder: reordered },
            headers: { Authorization: `Bearer ${token}` },
          });

          expect(res.status()).toBe(200);
          await expect(firstHeader).toHaveAttribute("data-testid", `column-header-${reordered[0]}`, {
            timeout: 10000,
          });
        },
      );
    },
  );
});
