import { test, expect } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";
import { login, authenticatePage, createMission, publishTask, withHabitat } from "./helpers";

async function claimAndStartTask(request: APIRequestContext, token: string, taskId: string) {
  const registration = await request.post("/api/agents", {
    data: {
      name: `e2e-agent-${Date.now()}`,
      type: "opencode",
      domain: "fullstack",
      capabilities: ["typescript", "react", "nodejs"],
    },
    headers: { Authorization: `Bearer ${token}` },
  });
  await expect(registration).toBeOK();
  const { apiKey } = await registration.json();
  const headers = { "X-Agent-API-Key": apiKey };

  const claim = await request.post(`/api/tasks/${taskId}/claim`, { data: {}, headers });
  await expect(claim).toBeOK();
  const { task: claimed } = await claim.json();
  expect(claimed).toMatchObject({ id: taskId, status: "claimed", executionToken: expect.any(String) });

  const start = await request.post(`/api/tasks/${taskId}/start`, {
    data: { executionToken: claimed.executionToken },
    headers,
  });
  await expect(start).toBeOK();
  const { task: started } = await start.json();
  expect(started).toMatchObject({ id: taskId, status: "in_progress", executionToken: expect.any(String) });
  return { headers, executionToken: started.executionToken as string };
}

async function completeRequiredQualityGates(
  request: APIRequestContext,
  token: string,
  taskId: string,
): Promise<void> {
  const reportRes = await request.get(`/api/tasks/${taskId}/quality-checklist`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await expect(reportRes).toBeOK();
  const report = await reportRes.json();
  expect(Array.isArray(report.checklists)).toBe(true);
  for (const checklist of report.checklists) {
    for (const item of checklist.items ?? []) {
      if (item.required && !item.isCompleted) {
        const update = await request.put(
          `/api/tasks/${taskId}/quality-checklist/${checklist.id}/items/${item.id}`,
          { data: { isCompleted: true }, headers: { Authorization: `Bearer ${token}` } },
        );
        await expect(update).toBeOK();
      }
    }
  }
}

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
      const card = page.getByTestId(`column-${columns[0].id}`).getByTestId(`feature-card-${mission.id}`);
      await expect(card).toBeVisible({
        timeout: 15000,
      });
      await expect(card).toContainText(title);
    });
  });

  test(
    "18.2: create, claim, start and submit a task, then verify approval on its card",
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

          const title = `Lifecycle Task ${Date.now()}`;
          const taskId = await publishTask(request, token, mission.id, title);
          const { headers, executionToken } = await claimAndStartTask(request, token, taskId);

          await completeRequiredQualityGates(request, token, taskId);

          const submit = await request.post(`/api/tasks/${taskId}/submit`, {
            data: { executionToken, result: "E2E test completed successfully." },
            headers,
          });
          await expect(submit).toBeOK();
          expect((await submit.json()).task).toMatchObject({ id: taskId, status: "submitted" });

          const approve = await request.post(`/api/tasks/${taskId}/approve`, {
            data: {},
            headers: { Authorization: `Bearer ${token}` },
          });
          await expect(approve).toBeOK();
          expect((await approve.json()).task).toMatchObject({ id: taskId, status: "approved" });

          await page.goto(`/app/missions/${mission.id}`);
          const card = page.getByRole("button").filter({ has: page.getByText(title, { exact: true }) });
          await expect(card.getByText("Approved", { exact: true }).first()).toBeVisible({ timeout: 10000 });
        },
      );
    },
  );

  test(
    "18.3: submit task via API and verify SSE event reaches the browser",
    async ({ page, request }) => {
      const { token } = await login(request);

      await withHabitat(token, request, `E2E SSE ${Date.now()}`, async ({ habitatId, columns }) => {
        const { mission } = await createMission(
          request,
          token,
          habitatId,
          `SSE Mission ${Date.now()}`,
          columns[0].id,
        );

        const taskId = await publishTask(request, token, mission.id, `SSE Task ${Date.now()}`);
        const { headers, executionToken } = await claimAndStartTask(request, token, taskId);
        await completeRequiredQualityGates(request, token, taskId);
        await authenticatePage(page, token);

        const streamTokenResponse = await request.get("/api/auth/stream-token", {
          headers: { Authorization: `Bearer ${token}` },
        });
        await expect(streamTokenResponse).toBeOK();
        const { token: streamToken } = await streamTokenResponse.json();
        const subscription = await page.evaluateHandle(
          ({ habitatId, streamToken, taskId }) => {
            const stream = new EventSource(
              `/sse/habitats/${habitatId}/stream?token=${encodeURIComponent(streamToken)}`,
            );
            const state = { connected: false, submitted: false, failed: false };
            stream.addEventListener("message", (message) => {
              const event = JSON.parse(message.data);
              if (event.type === "connected" && event.data.habitatId === habitatId) {
                state.connected = true;
              }
              if (event.type === "task.submitted" && event.data.taskId === taskId) {
                state.submitted = true;
              }
            });
            stream.addEventListener("error", () => {
              state.failed = true;
              stream.close();
            });
            return { stream, state };
          },
          { habitatId, streamToken, taskId },
        );

        try {
          await expect.poll(() => subscription.evaluate(({ state }) => state.connected || state.failed))
            .toBe(true);
          expect(await subscription.evaluate(({ state }) => state.failed)).toBe(false);

          const submit = await request.post(`/api/tasks/${taskId}/submit`, {
            data: { executionToken, result: "SSE test submission." },
            headers,
          });
          await expect(submit).toBeOK();
          await expect.poll(() => subscription.evaluate(({ state }) => state.submitted)).toBe(true);
        } finally {
          await subscription.evaluate(({ stream }) => stream.close());
          await subscription.dispose();
        }
      });
    },
  );
});
