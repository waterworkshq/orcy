import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ActivityPanel } from "../habitat/ActivityPanel.js";
import { AgentPanel } from "../habitat/AgentPanel.js";
import { ArchivedFeaturesPanel } from "../habitat/ArchivedMissionsPanel.js";
import { SprintPlanningPanel } from "../habitat/SprintPlanningPanel.js";
import { HelpDrawer } from "./HelpDrawer.js";

vi.mock("../../lib/useHabitatData.js", () => ({
  useHabitatEvents: () => ({}),
  useHabitatAnomalies: () => ({}),
  useHabitat: () => ({}),
  useAgentsListWithTasks: () => ({}),
  useArchivedMissionsInfinite: () => ({}),
  useResetArchivedMissions: () => vi.fn(),
}));

vi.mock("../../api/index.js", () => ({
  api: {
    sprints: {
      list: async () => ({ sprints: [] }),
      getActive: async () => ({ sprint: null }),
    },
  },
}));

vi.mock("../habitat/DaemonSection.js", () => ({ DaemonSection: () => null }));

afterEach(cleanup);

describe("accessible names at mounted Drawer consumers", () => {
  const habitatProps = { habitatId: "habitat-1", onClose: vi.fn() };

  it.each([
    ["Activity Feed", <ActivityPanel {...habitatProps} />],
    ["Agents", <AgentPanel {...habitatProps} />],
    ["Archived Features", <ArchivedFeaturesPanel {...habitatProps} />],
    ["Sprint Management", <SprintPlanningPanel {...habitatProps} />],
    ["Help", <HelpDrawer isOpen onClose={vi.fn()}>Help body</HelpDrawer>],
  ] as const)("names the %s dialog from its visible heading", (name, component) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          {component}
          {component}
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const panels = screen.getAllByRole("dialog");
    expect(panels).toHaveLength(2);
    const headingIds = panels.map((panel) => {
      const heading = within(panel).getByRole("heading", { name });
      expect(panel).toHaveAccessibleName(name);
      expect(heading.id).toBeTruthy();
      expect(panel).toHaveAttribute("aria-labelledby", heading.id);
      return heading.id;
    });
    expect(new Set(headingIds).size).toBe(panels.length);
  });
});
