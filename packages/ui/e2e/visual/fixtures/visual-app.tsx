import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { CheckCircle2, Clock, Users } from "lucide-react";
import "../../../src/index.css";
import { Habitat } from "../../../src/components/habitat/Habitat.js";
import { MissionHeader } from "../../../src/components/habitat/MissionHeader.js";
import { FeatureMetrics } from "../../../src/components/habitat/MissionMetrics.js";
import { FeatureTaskKanban } from "../../../src/components/habitat/MissionTaskKanban.js";
import { TaskDetailModal } from "../../../src/components/habitat/TaskDetailModal.js";
import { EditMissionForm } from "../../../src/components/habitat/EditMissionForm.js";
import { HabitatSettingsDialog } from "../../../src/components/habitat/HabitatSettingsDialog.js";
import { MobileNav } from "../../../src/components/habitat/MobileNav.js";
import { AgentRegistrationDialog } from "../../../src/components/ui/AgentRegistrationDialog.js";
import { Button } from "../../../src/components/ui/Button.js";
import { Card, CardContent, CardHeader, CardTitle } from "../../../src/components/ui/Card.js";
import { KPICard } from "../../../src/components/dashboard/KPICard.js";
import { ThroughputChart } from "../../../src/components/dashboard/ThroughputChart.js";
import { TaskDistribution } from "../../../src/components/dashboard/TaskDistribution.js";
import { WipHealthChart } from "../../../src/components/dashboard/WipHealthChart.js";
import { WorkflowDagView } from "../../../src/components/workflow/WorkflowDagView.js";
import { RichTextEditor } from "../../../src/components/ui/RichTextEditor.js";
import { WikiPageViewer } from "../../../src/components/wiki/WikiPageViewer.js";
import { useHabitat } from "../../../src/lib/useHabitatData.js";
import { useHabitatStore } from "../../../src/store/habitatStore.js";
import {
  DASHBOARD_PRIORITY,
  DASHBOARD_STATUS,
  DASHBOARD_THROUGHPUT,
  DASHBOARD_STATS,
  HABITAT,
  HABITAT_ID,
  MISSION,
  MISSION_ID,
  RICH_TEXT_CONTENT,
  TASKS,
  WIKI_PAGE,
  WORKFLOW_TASKS,
} from "./synthetic-data.js";

type Surface = "board" | "mission" | "dashboard" | "wiki" | "agents";

const params = new URLSearchParams(window.location.search);
const surface = (params.get("surface") ?? "board") as Surface;
const theme = params.get("theme") === "light" ? "light" : "dark";
// Exercise the real theme slice (html.dark + localStorage) for the requested theme.
useHabitatStore.getState().setTheme(theme);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: 0, gcTime: Infinity },
    mutations: { retry: false },
  },
});

function Loading({ label }: { label: string }) {
  return <div data-testid="visual-loading">{label}</div>;
}

function BoardSurface() {
  const { data } = useHabitat(HABITAT_ID);
  if (!data) return <Loading label="Loading board..." />;
  return (
    <div className="h-full w-full bg-surface text-on-surface">
      <Habitat
        habitat={data.habitat}
        columns={data.columns ?? []}
        missions={data.missions}
        onColumnSettingsClick={() => {}}
        onAddColumnClick={() => {}}
        presence={[]}
      />
    </div>
  );
}

function MissionSurface() {
  const [editOpen, setEditOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    (window as unknown as { __visual: Record<string, unknown> }).__visual = {
      openSettings: () => setSettingsOpen(true),
      openEdit: () => setEditOpen(true),
    };
    return () => {
      delete (window as unknown as { __visual?: unknown }).__visual;
    };
  }, []);

  return (
    <div className="min-h-screen bg-background text-foreground">
      <MissionHeader mission={MISSION} onEdit={() => setEditOpen(true)} />
      <div className="mx-auto max-w-5xl space-y-6 p-6">
        <FeatureMetrics
          progress={{
            completed: 2,
            total: 4,
            percentage: 50,
            byStatus: {
              pending: 0,
              claimed: 0,
              in_progress: 1,
              submitted: 1,
              approved: 1,
              rejected: 1,
              done: 0,
              failed: 0,
            },
          }}
          tasks={TASKS}
          dependencies={{ dependsOn: ["m-backlog-01"], blocks: ["m-review-01"] }}
        />
        <FeatureTaskKanban tasks={TASKS} />
      </div>
      <EditMissionForm open={editOpen} onClose={() => setEditOpen(false)} mission={MISSION} />
      <TaskDetailModal />
      {settingsOpen && (
        <HabitatSettingsDialog
          habitat={HABITAT}
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          onUpdate={() => {}}
          onDelete={() => {}}
        />
      )}
    </div>
  );
}

function DashboardSurface() {
  return (
    <div className="min-h-screen bg-background p-4 text-foreground space-y-4">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <KPICard
          title="Completion Events"
          value="27"
          subtitle="In last 30d"
          trend="up"
          trendValue="+12%"
          icon={<CheckCircle2 className="h-5 w-5 text-[var(--badge-done-text)]" />}
        />
        <KPICard
          title="In Progress"
          value="5"
          subtitle="Active tasks"
          icon={<Clock className="h-5 w-5 text-primary" />}
        />
        <KPICard
          title="Active Agents"
          value="2"
          subtitle="2 tracked"
          icon={<Users className="h-5 w-5 text-[var(--agent-orange)]" />}
        />
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Throughput (Tasks Completed per Day)</CardTitle>
          </CardHeader>
          <CardContent>
            <ThroughputChart data={DASHBOARD_THROUGHPUT} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Task Distribution</CardTitle>
          </CardHeader>
          <CardContent>
            <TaskDistribution priority={DASHBOARD_PRIORITY} status={DASHBOARD_STATUS} />
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>WIP Health</CardTitle>
        </CardHeader>
        <CardContent>
          <WipHealthChart data={DASHBOARD_STATS.wipHealth} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Workflow Graph</CardTitle>
        </CardHeader>
        <CardContent>
          <WorkflowDagView missionId={MISSION_ID} tasks={WORKFLOW_TASKS} isAdmin />
        </CardContent>
      </Card>
    </div>
  );
}

function WikiSurface() {
  const [, setHtml] = useState(RICH_TEXT_CONTENT);
  return (
    <div className="min-h-screen bg-background p-4 text-foreground">
      <div className="mx-auto max-w-3xl space-y-6">
        <WikiPageViewer
          habitatId={HABITAT_ID}
          pageId={WIKI_PAGE.id}
          onBack={() => {}}
          onEdit={() => {}}
        />
        <div className="rounded-lg border border-[var(--outline-variant)] bg-[var(--surface-container-low)] p-4 space-y-2">
          <label
            id="visual-rte-label"
            className="block text-xs font-semibold uppercase tracking-wider text-[var(--on-surface-variant)]"
          >
            Task description editor
          </label>
          <RichTextEditor
            content={RICH_TEXT_CONTENT}
            onChange={setHtml}
            ariaLabelledBy="visual-rte-label"
          />
        </div>
      </div>
    </div>
  );
}

function AgentsSurface() {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="glass-panel border-b border-border px-4 py-3">
        <div className="mx-auto flex max-w-5xl items-center justify-between">
          <h1 className="text-lg font-semibold">Agents</h1>
          <Button size="sm" onClick={() => setOpen(true)}>
            Register Agent
          </Button>
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 space-y-3 p-4 pb-28 md:pb-6">
        <p className="text-sm text-on-surface-variant">
          Deterministic fixture for agent registration and mobile navigation.
        </p>
        <div className="glass-card max-w-md p-4">
          <p className="text-sm font-medium">No agents registered</p>
          <p className="mt-1 text-xs text-on-surface-variant">
            Register an AI agent to start working on tasks.
          </p>
        </div>
      </main>
      <MobileNav
        onAddTask={() => {}}
        onStats={() => {}}
        onAgents={() => {}}
        onBoardSettings={() => {}}
        boardName={HABITAT.name}
        habitatId={HABITAT_ID}
      />
      <AgentRegistrationDialog open={open} onClose={() => setOpen(false)} />
    </div>
  );
}

function VisualFixture() {
  switch (surface) {
    case "board":
      return <BoardSurface />;
    case "mission":
      return <MissionSurface />;
    case "dashboard":
      return <DashboardSurface />;
    case "wiki":
      return <WikiSurface />;
    case "agents":
      return <AgentsSurface />;
    default:
      return <div>Unknown surface: {surface}</div>;
  }
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={[surface === "board" ? `/habitats/${HABITAT_ID}` : "/"]}>
      <VisualFixture />
    </MemoryRouter>
  </QueryClientProvider>,
);
