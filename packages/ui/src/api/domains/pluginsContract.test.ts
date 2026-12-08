import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { pluginsApi } from "./plugins.js";

const SYNTHETIC_AUTH_HEADER = "synthetic-ui-test-header";
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem("orcy_token", SYNTHETIC_AUTH_HEADER);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

function jsonOk(body: unknown) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
}

describe("pluginsApi wire contract", () => {
  it("listEnrollments reads bare enrollment array and forwards AbortSignal", async () => {
    const row = {
      id: "enr-1",
      habitatId: "hab-1",
      pluginId: "detector-a",
      contributionId: "c-1",
      contributionKind: "signalDetector",
      enabled: 1,
      config: null,
      enrolledBy: "user-1",
      enrolledAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      disabledAt: null,
      lastScannedAt: null,
    };
    fetchMock.mockReturnValue(jsonOk([row]));
    const controller = new AbortController();

    const result = await pluginsApi.listEnrollments("hab-1", controller.signal);

    expect(result).toEqual([row]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/habitats/hab-1/plugins/enrollments",
      expect.objectContaining({
        signal: controller.signal,
        headers: expect.objectContaining({ Authorization: `Bearer ${SYNTHETIC_AUTH_HEADER}` }),
      }),
    );
  });

  it("listRuns reads bare run array with query params and forwards AbortSignal", async () => {
    const run = {
      id: "run-1",
      habitatId: "hab-1",
      pluginId: "detector-a",
      contributionId: "c-1",
      contributionKind: "signalDetector",
      triggerEventId: "evt-1",
      triggerType: "pulseCreated",
      status: "failed",
      fingerprint: "fp",
      signalsEmitted: 0,
      error: "Timeout",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:05.000Z",
    };
    fetchMock.mockReturnValue(jsonOk([run]));
    const controller = new AbortController();

    const result = await pluginsApi.listRuns(
      "hab-1",
      { pluginId: "detector-a", status: "failed", since: "2026-01-01T00:00:00.000Z", limit: 20 },
      controller.signal,
    );

    expect(result).toEqual([run]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/habitats/hab-1/plugins/runs?pluginId=detector-a&status=failed&since=2026-01-01T00%3A00%3A00.000Z&limit=20",
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it("createEnrollment and updateEnrollment return unwrapped rows and deleteEnrollment returns { deleted }", async () => {
    const row = { id: "enr-1", enabled: 0 };
    fetchMock.mockReturnValueOnce(jsonOk(row));
    expect(
      await pluginsApi.createEnrollment("hab-1", { pluginId: "p", contributionId: "c" }),
    ).toEqual(row);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/habitats/hab-1/plugins/enrollments",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ pluginId: "p", contributionId: "c" }),
      }),
    );

    fetchMock.mockReturnValueOnce(jsonOk({ ...row, enabled: 1 }));
    expect(await pluginsApi.updateEnrollment("hab-1", "enr-1", { enabled: true })).toEqual({
      ...row,
      enabled: 1,
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/habitats/hab-1/plugins/enrollments/enr-1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ enabled: true }),
      }),
    );

    fetchMock.mockReturnValueOnce(jsonOk({ deleted: true }));
    expect(await pluginsApi.deleteEnrollment("hab-1", "enr-1")).toEqual({ deleted: true });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/habitats/hab-1/plugins/enrollments/enr-1",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("listLoaded preserves the { plugins } catalog wrapper", async () => {
    const payload = { plugins: [{ id: "detector-a", version: "1.0.0", description: "Desc" }] };
    fetchMock.mockReturnValue(jsonOk(payload));
    const controller = new AbortController();

    expect(await pluginsApi.listLoaded(controller.signal)).toEqual(payload);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/plugins",
      expect.objectContaining({ signal: controller.signal }),
    );
  });
});
