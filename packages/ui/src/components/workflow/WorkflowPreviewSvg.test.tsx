import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import React from "react";
import { WorkflowPreviewSvg } from "./WorkflowPreviewSvg.js";
import type { TaskTemplateEntry, WorkflowTemplateGate } from "../../types/index.js";

afterEach(() => {
  cleanup();
});

const tasks: TaskTemplateEntry[] = [
  { key: "build", title: "Build" },
  { key: "test", title: "Test" },
  { key: "deploy", title: "Deploy" },
];

describe("WorkflowPreviewSvg", () => {
  it("renders three gates including a parallel pair and an unrelated edge with exact types and endpoints", () => {
    const gates: WorkflowTemplateGate[] = [
      { upstreamTaskKey: "build", downstreamTaskKey: "test", gateType: "on_complete" },
      { upstreamTaskKey: "build", downstreamTaskKey: "test", gateType: "on_manual" },
      { upstreamTaskKey: "test", downstreamTaskKey: "deploy", gateType: "on_approve" },
    ];

    render(<WorkflowPreviewSvg tasks={tasks} gates={gates} />);

    const g0 = screen.getByTestId("preview-gate-0");
    const g1 = screen.getByTestId("preview-gate-1");
    const g2 = screen.getByTestId("preview-gate-2");

    expect(g0.getAttribute("data-upstream")).toBe("build");
    expect(g0.getAttribute("data-downstream")).toBe("test");
    expect(g0.getAttribute("data-gate-type")).toBe("on_complete");
    expect(g0.querySelector("text")?.textContent).toBe("On Complete");

    expect(g1.getAttribute("data-upstream")).toBe("build");
    expect(g1.getAttribute("data-downstream")).toBe("test");
    expect(g1.getAttribute("data-gate-type")).toBe("on_manual");
    expect(g1.querySelector("text")?.textContent).toBe("On Manual");

    expect(g2.getAttribute("data-upstream")).toBe("test");
    expect(g2.getAttribute("data-downstream")).toBe("deploy");
    expect(g2.getAttribute("data-gate-type")).toBe("on_approve");
    expect(g2.querySelector("text")?.textContent).toBe("On Approve");

    const paths = [
      g0.querySelector("path")?.getAttribute("d"),
      g1.querySelector("path")?.getAttribute("d"),
      g2.querySelector("path")?.getAttribute("d"),
    ];
    expect(new Set(paths).size).toBe(3);
  });

  it("ignores dangling gates without mislabeling subsequent valid gates", () => {
    const gates: WorkflowTemplateGate[] = [
      { upstreamTaskKey: "missing", downstreamTaskKey: "test", gateType: "on_fail" },
      { upstreamTaskKey: "build", downstreamTaskKey: "test", gateType: "on_complete" },
      { upstreamTaskKey: "build", downstreamTaskKey: "test", gateType: "on_signal" },
      { upstreamTaskKey: "test", downstreamTaskKey: "deploy", gateType: "on_manual" },
    ];

    render(<WorkflowPreviewSvg tasks={tasks} gates={gates} />);

    expect(screen.queryByTestId("preview-gate-0")).toBeNull();
    expect(screen.getByTestId("preview-gate-1").querySelector("text")?.textContent).toBe(
      "On Complete",
    );
    expect(screen.getByTestId("preview-gate-2").querySelector("text")?.textContent).toBe("On Signal");
    expect(screen.getByTestId("preview-gate-3").querySelector("text")?.textContent).toBe("On Manual");
    expect(screen.getByTestId("preview-gate-3").getAttribute("data-upstream")).toBe("test");
    expect(screen.getByTestId("preview-gate-3").getAttribute("data-downstream")).toBe("deploy");
  });

  it("renders reverse-direction parallel gates with distinct paths and labels", () => {
    const gates: WorkflowTemplateGate[] = [
      { upstreamTaskKey: "build", downstreamTaskKey: "test", gateType: "on_complete" },
      { upstreamTaskKey: "test", downstreamTaskKey: "build", gateType: "on_fail" },
    ];

    render(<WorkflowPreviewSvg tasks={tasks.slice(0, 2)} gates={gates} />);

    const g0 = screen.getByTestId("preview-gate-0");
    const g1 = screen.getByTestId("preview-gate-1");

    expect(g0.getAttribute("data-upstream")).toBe("build");
    expect(g0.getAttribute("data-downstream")).toBe("test");
    expect(g1.getAttribute("data-upstream")).toBe("test");
    expect(g1.getAttribute("data-downstream")).toBe("build");
    expect(g0.querySelector("path")?.getAttribute("d")).not.toBe(
      g1.querySelector("path")?.getAttribute("d"),
    );
  });
});
