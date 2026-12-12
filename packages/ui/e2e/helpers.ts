import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";

export const ADMIN = { username: "admin", password: "admin123" };

export async function login(
  request: APIRequestContext,
): Promise<{ token: string; userId: string }> {
  const res = await request.post("/api/auth/login", { data: ADMIN });
  await expect(res).toBeOK();
  const body = await res.json();
  return { token: body.token, userId: body.user.id };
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
  await expect(res).toBeOK();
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
): Promise<{ mission: { id: string; title: string; version: number } }> {
  const res = await request.post(`/api/habitats/${habitatId}/missions`, {
    data: { title, columnId },
    headers: { Authorization: `Bearer ${token}` },
  });
  await expect(res).toBeOK();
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
  await expect(res).toBeOK();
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
  await expect(res).toBeOK();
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
  const res = await request.delete(`/api/habitats/${habitatId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await expect(res).toBeOK();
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

export async function publishTask(
  request: APIRequestContext,
  token: string,
  missionId: string,
  title: string,
): Promise<string> {
  const headers = { Authorization: `Bearer ${token}` };
  const res = await request.post(`/api/missions/${missionId}/task-publications`, {
    data: { attemptKey: randomUUID(), title },
    headers,
  });
  await expect(res).toBeOK();
  // The fresh publication commits before it is eligible to be claimed.
  expect(res.status()).toBe(202);
  const body = await res.json();
  expect(body).toMatchObject({
    outcome: "created",
    recovering: true,
    attemptId: expect.any(String),
    taskId: expect.any(String),
  });
  await expect.poll(async () => {
    const status = await request.get(`/api/task-creation-attempts/${body.attemptId}`, { headers });
    await expect(status).toBeOK();
    return status.json();
  }).toMatchObject({ state: "created", committedTaskId: body.taskId, committedMissionId: missionId });
  return body.taskId;
}
