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
  withHabitat,
} from "./helpers";

// Observe the app's real subscription. An extra EventSource could be ready
// before the board has subscribed and would not prove that the board is live.
async function openLiveBoard(page: Page, habitatId: string): Promise<void> {
  const stream = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/sse/habitats/${habitatId}/stream`,
  );
  await page.goto(`/app/habitats/${habitatId}`);
  const response = await stream;
  expect(response.ok()).toBe(true);
  expect(response.headers()["content-type"]).toContain("text/event-stream");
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
          await expect(page.getByTestId(`column-${columns[0].id}`).getByTestId(`feature-card-${mission.id}`)).toBeVisible({
            timeout: 15000,
          });

          // Move the mission to column 1 via the correct API endpoint (POST /missions/:id/move)
          await moveMission(request, token, mission.id, columns[1].id, mission.version);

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

          await expect(page.getByTestId(`column-header-${columns[0].id}`)).toBeVisible({
            timeout: 10000,
          });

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

        // Mission must be "done" to be archivable (status defaults to "not_started")
        const completed = await request.patch(`/api/missions/${mission.id}`, {
          data: { status: "done", version: mission.version },
          headers: { Authorization: `Bearer ${token}` },
        });

        await expect(completed).toBeOK();

        // Archive via API
        await archiveMission(request, token, mission.id);

        // Reload the page — the archived section should show count 1
        await page.goto(`/app/habitats/${habitatId}`);
        const archived = page.getByTestId("archived-toggle");
        await expect(archived).toBeVisible({ timeout: 15000 });
        await expect(archived).toHaveAccessibleName("Archived 1");
        // The last board column can be clipped horizontally. Exercise the
        // native button through its keyboard activation.
        await archived.press("Enter");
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

          const headings = page.locator('[data-testid^="column-header-"]').getByRole("heading");
          await expect(headings).toHaveText(columns.map((column) => column.name));

          const reordered = [columns.at(-1)!, ...columns.slice(1, -1), columns[0]];
          const response = await request.post(`/api/habitats/${habitatId}/columns/reorder`, {
            data: {
              expectedOrder: columns.map((column) => column.id),
              desiredOrder: reordered.map((column) => column.id),
            },
            headers: { Authorization: `Bearer ${token}` },
          });
          await expect(response).toBeOK();
          await expect(headings).toHaveText(reordered.map((column) => column.name), {
            timeout: 10000,
          });
        },
      );
    },
  );
});
