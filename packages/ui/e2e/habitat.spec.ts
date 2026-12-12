import { test, expect } from "@playwright/test";
import { login, authenticatePage, createMission, prepareTask, withHabitat } from "./helpers";

test.describe("E2E: Core Agent Workflow", () => {
  test("18.1: create habitat, create mission, verify it appears in column", async ({
    page,
    request,
  }) => {
    const { token } = await login(request);
    await authenticatePage(page, token);

    await withHabitat(token, request, `E2E Board ${Date.now()}`, async ({ habitatId, columns }) => {
      const title = `E2E Mission ${Date.now()}`;
      const { mission } = await createMission(request, token, habitatId, title, columns[0].id);

      await page.goto(`/app/habitats/${habitatId}`);
      await expect(page.locator(`[data-testid="feature-card-${mission.id}"]`)).toBeVisible({
        timeout: 15000,
      });
      await expect(page.locator(`[data-testid="feature-card-${mission.id}"]`)).toContainText(title);
    });
  });

  test(
    "18.2: create task, claim, submit, approve, verify done",
    async ({ page, request }) => {
      const { token } = await login(request);
      await authenticatePage(page, token);

      await withHabitat(
        token,
        request,
        `E2E Lifecycle ${Date.now()}`,
        async ({ habitatId, columns }) => {
          const { mission } = await createMission(
            request,
            token,
            habitatId,
            `Lifecycle Mission ${Date.now()}`,
            columns[0].id,
          );

          const task = await prepareTask(request, token, mission.id);
          await task.submit();
          await task.approve();

          await page.goto(`/app/missions/${mission.id}`);
          await expect(page.getByText(task.title, { exact: true }).first()).toBeVisible({ timeout: 10000 });
          await expect(page.getByText(/^approved$/i).first()).toBeVisible({ timeout: 10000 });
          await task.complete();
        },
      );
    },
  );

  test(
    "18.3: submit task via API and verify SSE event reaches the browser",
    async ({ browser, request }) => {
      const { token } = await login(request);

      await withHabitat(token, request, `E2E SSE ${Date.now()}`, async ({ habitatId, columns }) => {
        const { mission } = await createMission(
          request,
          token,
          habitatId,
          `SSE Mission ${Date.now()}`,
          columns[0].id,
        );

        const task = await prepareTask(request, token, mission.id);
        const context = await browser.newContext();
        const page = await context.newPage();
        try {
          await page.goto("/app/login");
          await page.evaluate((t) => localStorage.setItem("orcy_token", t), token);

          // Connect SSE and wait for 'connected' event
          await page.evaluate(async (hId: string) => {
            const tokenRes = await fetch("/api/auth/stream-token", {
              headers: { Authorization: `Bearer ${localStorage.getItem("orcy_token")}` },
            });
            const { token: streamToken } = await tokenRes.json();
            (window as any).__sseEvents = [];
            await new Promise<void>((resolve, reject) => {
              const es = new EventSource(
                `/sse/habitats/${hId}/stream?token=${encodeURIComponent(streamToken)}`,
              );
              es.onmessage = (e) => {
                try {
                  const event = JSON.parse(e.data);
                  (window as any).__sseEvents.push(event);
                  if (event.type === "connected") resolve();
                } catch {}
              };
              es.onerror = () => reject(new Error("Habitat stream failed"));
            });
          }, habitatId);

          await task.submit();

          await expect
            .poll(async () => {
              const events: Array<{ type: string; data: { taskId?: string } }> = await page.evaluate(
                () => (window as any).__sseEvents || [],
              );
              return events.some((e) => e.type === "task.submitted" && e.data.taskId === task.taskId);
            })
            .toBe(true);
        } finally {
          await context.close();
        }
      });
    },
  );
});
