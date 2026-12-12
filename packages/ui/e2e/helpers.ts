import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const ADMIN = { username: "admin", password: "admin123" };

export async function login(
  request: APIRequestContext,
): Promise<{ token: string; userId: string }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await request.post("/api/auth/login", { data: ADMIN });
    if (res.status() === 429) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    const body = await res.json();
    return { token: body.token, userId: body.user.id };
  }
  throw new Error("login failed after 5 retries");
}

export async function authenticatePage(page: Page, token: string): Promise<void> {
  await page.goto("/app/login");
  await page.evaluate((t) => localStorage.setItem("orcy_token", t), token);
}

export async function createHabitat(
  request: APIRequestContext,
  token: string,
  name: string,
): Promise<{
  habitat: { id: string; name: string };
  columns: Array<{ id: string; name: string; order: number }>;
}> {
  const res = await request.post("/api/habitats", {
    data: { name, defaultColumns: true },
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.json();
  return {
    habitat: body.habitat,
    columns: body.columns,
  };
}

export async function createMission(
  request: APIRequestContext,
  token: string,
  habitatId: string,
  title: string,
  columnId: string,
): Promise<{ mission: { id: string; title: string } }> {
  const res = await request.post(`/api/habitats/${habitatId}/missions`, {
    data: { title, columnId },
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(201);
  const body = await res.json();
  return { mission: body.mission };
}

export async function archiveMission(
  request: APIRequestContext,
  token: string,
  missionId: string,
): Promise<void> {
  const res = await request.post(`/api/missions/${missionId}/archive`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(200);
}

export async function moveMission(
  request: APIRequestContext,
  token: string,
  missionId: string,
  columnId: string,
  expectedVersion: number,
): Promise<void> {
  const res = await request.post(`/api/missions/${missionId}/move`, {
    data: { columnId, expectedVersion },
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(200);
}

export async function unarchiveMission(
  request: APIRequestContext,
  token: string,
  missionId: string,
): Promise<void> {
  await request.post(`/api/missions/${missionId}/unarchive`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

export async function deleteHabitat(
  request: APIRequestContext,
  token: string,
  habitatId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await request.delete(`/api/habitats/${habitatId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status() === 429) {
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    return;
  }
}

/**
 * Scoped habitat helper — creates a habitat, runs the test body, and cleans up.
 */
export async function withHabitat(
  token: string,
  request: APIRequestContext,
  name: string,
  fn: (ctx: {
    habitatId: string;
    columns: Array<{ id: string; name: string; order: number }>;
    token: string;
  }) => Promise<void>,
): Promise<void> {
  const { habitat, columns } = await createHabitat(request, token, name);
  try {
    await fn({ habitatId: habitat.id, columns, token });
  } finally {
    await deleteHabitat(request, token, habitat.id);
  }
}

/** Publish one Task, claim it through the observation gate and satisfy its real checklist. */
export async function prepareTask(request: APIRequestContext, token: string, missionId: string) {
  const human = { Authorization: `Bearer ${token}` };
  const registration = await request.post("/api/agents", {
    headers: human,
    data: { name: `e2e-${missionId}`, type: "codex", domain: "fullstack", capabilities: ["coding"] },
  });
  expect(registration.status()).toBe(201);
  const { apiKey } = await registration.json();
  expect(apiKey).toBeTruthy();
  const agent = { "X-Agent-API-Key": apiKey };
  const title = `Lifecycle task ${missionId}`;
  const publication = await request.post(`/api/missions/${missionId}/task-publications`, {
    headers: human,
    data: { attemptKey: `e2e-${missionId}`, title, assignment: { kind: "auto" } },
  });
  expect([201, 202]).toContain(publication.status());
  const { taskId } = await publication.json();
  expect(taskId).toBeTruthy();
  const path = `/api/tasks/${taskId}`;
  let claim = await request.post(path + "/claim", { headers: agent, data: {} });
  for (let i = 0; i < 19 && claim.status() === 409; i++) {
    expect((await claim.json()).error).toBe("observation_pending");
    await new Promise((resolve) => setTimeout(resolve, 500));
    claim = await request.post(path + "/claim", { headers: agent, data: {} });
  }
  expect(claim.status()).toBe(200);
  const { task: { executionToken } } = await claim.json();
  const start = await request.post(path + "/start", { headers: agent, data: { executionToken } });
  expect(start.status()).toBe(200);
  const report = await request.get(path + "/quality-checklist", { headers: agent });
  expect(report.status()).toBe(200);
  for (const checklist of (await report.json()).checklists) {
    for (const item of checklist.items) {
      const updated = await request.put(path + `/quality-checklist/${checklist.id}/items/${item.id}`, {
        headers: agent, data: { isCompleted: true },
      });
      expect(updated.status()).toBe(200);
    }
  }
  return {
    taskId, title,
    async submit() {
      const res = await request.post(path + "/submit", {
        headers: agent, data: { executionToken, result: "E2E work completed." },
      });
      expect(res.status()).toBe(200);
    },
    async approve() {
      const res = await request.post(path + "/approve", { headers: human, data: {} });
      expect(res.status()).toBe(200);
      expect((await res.json()).task.status).toBe("approved");
    },
    async complete() {
      const res = await request.post(path + "/complete", { headers: agent, data: {} });
      expect(res.status()).toBe(200);
      expect((await res.json()).task.status).toBe("done");
    },
  };
}
