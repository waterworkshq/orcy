import React, { useEffect, useState, useRef, useMemo, useCallback, Suspense } from "react";
import { useParams, Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { HealthScoreWidget } from "./HealthScoreWidget.js";
import { useHabitatStore } from "../../store/habitatStore.js";
import { useHabitat } from "../../lib/useHabitatData.js";
import { queryKeys } from "../../lib/queryKeys.js";
import { useSessionLiveness } from "../../lib/sessionState.js";
import { useModalStore } from "../../store/modalStore.js";
import { useSSE } from "../../hooks/useSSE.js";
import { useSSENotifications } from "../../hooks/useSSENotifications.js";
import { usePresence } from "../../hooks/usePresence.js";
import { useIsMobile } from "../../hooks/useMediaQuery.js";
import { Habitat } from "./Habitat.js";
import { AgentPanel } from "./AgentPanel.js";
import { FilterBar } from "./FilterBar.js";
import { getHabitatView, readHabitatFilters } from "./habitatFilters.js";
import { StatsModal } from "./StatsModal.js";
import { ColumnSettingsDialog } from "./ColumnSettingsDialog.js";
import { HabitatSettingsDialog } from "./HabitatSettingsDialog.js";
import { CreateColumnDialog } from "./CreateColumnDialog.js";
import { Button } from "../ui/Button.js";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/Dialog.js";
import { HelpDrawer } from "../ui/HelpDrawer.js";
import { HelpContent } from "../ui/HelpContent.js";
import { BulkActionBar } from "./BulkActionBar.js";
import { TaskTableView } from "./TaskTableView.js";
import { MobileNav } from "./MobileNav.js";
import {
  Plus,
  Users,
  BarChart3,
  Settings,
  HelpCircle,
  Activity,
  BookOpen,
  CheckSquare,
  Square,
  Menu,
  GitBranch,
} from "lucide-react";
import { HabitatPresence } from "./HabitatPresence.js";
import { HabitatPulsePanel } from "./HabitatPulsePanel.js";
import { InsightsPanel } from "./InsightsPanel.js";
import { SkillPanel } from "./SkillPanel.js";
import { SprintSelector } from "./SprintSelector.js";
import { SprintPlanningPanel } from "./SprintPlanningPanel.js";
import { IntakeReviewPanel } from "./IntakeReviewPanel.js";
import type { Column } from "../../types/index.js";
import { useRegisterDrawerBridge } from "../layout/DrawerBridgeContext.js";
import { hasActiveModalOverlay } from "../ui/useModalOverlay.js";

const MODAL_OVERLAY_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]';

function resolveEventElement(target: EventTarget | null): Element | null {
  if (!target || typeof Node === "undefined" || !(target instanceof Node)) {
    return null;
  }
  return target instanceof Element ? target : target.parentElement;
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    return true;
  }
  // Walk ancestors so nested nodes inside contenteditable (and plaintext-only /
  // empty-attribute editables in jsdom) are treated identically to browsers.
  let current: Element | null = el;
  while (current) {
    if (current.hasAttribute("contenteditable")) {
      const value = current.getAttribute("contenteditable")?.trim().toLowerCase();
      if (value === "false") return false;
      if (value === "" || value === "true" || value === "plaintext-only") return true;
    }
    current = current.parentElement;
  }
  return false;
}

function isEditableEventContext(e: KeyboardEvent): boolean {
  return (
    isEditableElement(resolveEventElement(e.target)) ||
    isEditableElement(document.activeElement)
  );
}

const CreateTaskForm = React.lazy(() =>
  import("./CreateTaskForm.js").then((m) => ({ default: m.CreateTaskForm })),
);
const CreateMissionForm = React.lazy(() =>
  import("./CreateMissionForm.js").then((m) => ({ default: m.CreateMissionForm })),
);
const DependencyGraphModal = React.lazy(() =>
  import("./DependencyGraphModal.js").then((m) => ({ default: m.DependencyGraphModal })),
);



function isTaskModalOpen(): boolean {
  return typeof useModalStore.getState === "function" ? useModalStore.getState().isOpen : false;
}

export function HabitatPage() {
  const { habitatId } = useParams<{ habitatId: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const view = getHabitatView(searchParams);
  const filters = useMemo(() => readHabitatFilters(searchParams, view), [searchParams, view]);

  const { data: boardData, isLoading, } = useHabitat(habitatId);
  const board = boardData?.habitat ?? null;
  const columns = boardData?.columns ?? [];
  const qc = useQueryClient();

  const {
    presence,
    isBulkSelectMode,
    setBulkSelectMode,
    clearTaskSelection,
    clearMissionSelection,
    clearSelectionOnHabitatChange,
  } = useHabitatStore();
  const [createTaskDialog, setCreateTaskDialog] = useState<{ habitatId: string; open: boolean } | null>(null);
  const activeCreateTaskDialog = createTaskDialog?.habitatId === habitatId ? createTaskDialog : null;
  const showCreateTask = activeCreateTaskDialog?.open ?? false;
  const openCreateTask = useCallback(() => {
    if (!habitatId) return;
    setCreateTaskDialog((current) => current?.habitatId === habitatId && current.open
      ? current
      : { habitatId, open: true });
  }, [habitatId]);
  const closeCreateTask = () => setCreateTaskDialog((current) => current === activeCreateTaskDialog ? null : current);
  const [showCreateFeature, setShowCreateFeature] = useState(false);
  const [showAgentPanel, setShowAgentPanel] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [settingsColumn, setSettingsColumn] = useState<Column | null>(null);
  const [showBoardSettings, setShowBoardSettings] = useState(false);
  const [showCreateColumn, setShowCreateColumn] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [showDepGraph, setShowDepGraph] = useState(false);
  const [showSprintPlanning, setShowSprintPlanning] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const isMobile = useIsMobile();
  const registerDrawerBridge = useRegisterDrawerBridge();
  const isSessionActive = useSessionLiveness();
  // Latest Habitat for post-await guards (the handler closure must not act on a
  // route the user already left while the modal close was being confirmed).
  const habitatIdRef = useRef(habitatId);
  habitatIdRef.current = habitatId;
  // The page can unmount while a dirty-close confirmation is pending; the
  // continuation after the await must not engage bulk mode for a gone page.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Bulk mode and the mobile menu change only after the modal's acknowledged
  // close request — a dirty draft is confirmed first, and a save in flight
  // settles the request false without touching the save.
  const engageBulkSelect = useCallback(async () => {
    const targetHabitat = habitatIdRef.current;
    if (!targetHabitat) return;
    const accepted = await useModalStore.getState().requestClose();
    if (!accepted || !isSessionActive()) return;
    if (!mountedRef.current) return;
    if (habitatIdRef.current !== targetHabitat) return;
    setBulkSelectMode(true, targetHabitat);
    setMobileMenuOpen(false);
  }, [isSessionActive, setBulkSelectMode]);

  useSSE(habitatId ?? "", () => {
    if (!habitatId) return;
    // Cancel even an initial fetch, which a refetch would otherwise reuse.
    void qc.cancelQueries({ queryKey: queryKeys.sprints.list(habitatId) });
    void qc.invalidateQueries({ queryKey: queryKeys.sprints.list(habitatId) });
    void qc.cancelQueries({ queryKey: queryKeys.sprints.active(habitatId) });
    void qc.invalidateQueries({ queryKey: queryKeys.sprints.active(habitatId) });
    void qc.cancelQueries({ queryKey: queryKeys.habitats.detail(habitatId) });
    void qc.invalidateQueries({ queryKey: queryKeys.habitats.detail(habitatId) });
    void qc.cancelQueries({ queryKey: ["habitats", "tasks", habitatId] as const });
    void qc.invalidateQueries({ queryKey: ["habitats", "tasks", habitatId] as const });
    void qc.cancelQueries({ queryKey: queryKeys.pulse.byHabitat(habitatId) });
    void qc.invalidateQueries({ queryKey: queryKeys.pulse.byHabitat(habitatId) });
    void qc.cancelQueries({ queryKey: queryKeys.insights.byHabitat(habitatId) });
    void qc.invalidateQueries({ queryKey: queryKeys.insights.byHabitat(habitatId) });
  });
  useSSENotifications();
  usePresence(habitatId);

  const drawerCallbacks = useMemo(
    () => ({
      onDeployAgent: () => setShowAgentPanel(true),
      onOpenStats: () => setShowStats(true),
      onOpenAgents: () => setShowAgentPanel(true),
      onOpenDependencies: () => setShowDepGraph(true),
    }),
    [],
  );

  useEffect(() => registerDrawerBridge(drawerCallbacks), [drawerCallbacks, registerDrawerBridge]);

  useEffect(() => {
    function closeTopmostDialog() {
      // CreateTaskForm owns Escape so it can guard an unresolved publication.
      if (showCreateTask) return;
      if (showCreateFeature) {
        setShowCreateFeature(false);
        return;
      }
      if (showAgentPanel) {
        setShowAgentPanel(false);
        return;
      }
      if (showStats) {
        setShowStats(false);
        return;
      }
      if (showBoardSettings) {
        setShowBoardSettings(false);
        return;
      }
      if (showCreateColumn) {
        setShowCreateColumn(false);
        return;
      }
      if (helpOpen) {
        setHelpOpen(false);
        return;
      }
      if (showDepGraph) {
        setShowDepGraph(false);
        return;
      }
      if (settingsColumn) {
        setSettingsColumn(null);
        return;
      }
      if (showSprintPlanning) {
        setShowSprintPlanning(false);
        return;
      }
      if (isTaskModalOpen()) {
        return;
      }
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const taskModalOpen = isTaskModalOpen();
      const hasNonHelpPageOverlay =
        showCreateTask ||
        showCreateFeature ||
        showAgentPanel ||
        showStats ||
        showBoardSettings ||
        showCreateColumn ||
        showDepGraph ||
        Boolean(settingsColumn) ||
        showSprintPlanning ||
        taskModalOpen;

      const domDialogs = Array.from(document.querySelectorAll(MODAL_OVERLAY_SELECTOR));
      const targetEl = resolveEventElement(e.target);
      const activeEl = document.activeElement;
      const focusInDomDialog = Boolean(
        targetEl?.closest(MODAL_OVERLAY_SELECTOR) ||
        activeEl?.closest(MODAL_OVERLAY_SELECTOR),
      );
      const hasNonHelpDomDialog = domDialogs.some(
        (dialog) => !dialog.querySelector('[data-habitat-help-drawer="true"]'),
      );
      const hasAnyOverlay =
        hasNonHelpPageOverlay ||
        helpOpen ||
        domDialogs.length > 0 ||
        focusInDomDialog ||
        hasActiveModalOverlay();

      if (e.key === "Escape") {
        // Active shared/custom overlays (useModalOverlay) and TaskDetailModal own
        // Escape via document listeners so topmost and draft-guard rules hold.
        if (!hasActiveModalOverlay() && !taskModalOpen) {
          closeTopmostDialog();
        }
        return;
      }

      if (isEditableEventContext(e)) return;

      if (e.key === "?") {
        const allowHelpToggle = helpOpen
          ? !hasNonHelpPageOverlay && !hasNonHelpDomDialog
          : !hasAnyOverlay;
        if (!allowHelpToggle) return;
        e.preventDefault();
        setHelpOpen((prev) => !prev);
        return;
      }

      if (hasAnyOverlay) return;

      switch (e.key) {
        case "n":
        case "N":
          e.preventDefault();
          openCreateTask();
          break;
        case "/":
          e.preventDefault();
          searchRef.current?.focus();
          break;
        case "d":
        case "D":
          e.preventDefault();
          setShowDepGraph(true);
          break;
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    showCreateTask,
    openCreateTask,
    showCreateFeature,
    showAgentPanel,
    showStats,
    showBoardSettings,
    showCreateColumn,
    helpOpen,
    settingsColumn,
    showDepGraph,
    showSprintPlanning,
  ]);

  const prevViewRef = useRef(view);
  useEffect(() => {
    if (prevViewRef.current !== view) {
      clearTaskSelection();
    }
    prevViewRef.current = view;
  }, [view, clearTaskSelection]);

  const prevHabitatIdRef = useRef(habitatId);
  useEffect(() => {
    if (prevHabitatIdRef.current !== habitatId) {
      setCreateTaskDialog((dialog) => dialog?.habitatId === habitatId ? dialog : null);
      setShowBoardSettings(false);
      clearMissionSelection();
      clearSelectionOnHabitatChange(habitatId ?? "");
    }
    prevHabitatIdRef.current = habitatId;
  }, [habitatId, clearMissionSelection, clearSelectionOnHabitatChange]);

  useEffect(() => {
    clearSelectionOnHabitatChange(habitatId ?? "");
  }, []);

  useEffect(() => {
    return () => {
      clearMissionSelection();
      setBulkSelectMode(false);
    };
  }, []);

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  if (!habitatId) {
    return (
      <div className="flex h-full items-center justify-center text-on-surface-variant">
        Habitat not found.
      </div>
    );
  }

  return (
    <>
      <div className="flex h-full flex-col overflow-hidden p-2 pb-20 md:p-6 md:pb-6">
        <div className="mb-2 md:mb-4 glass-panel p-3 md:p-4 rounded-lg space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 md:gap-3 min-w-0">
              <Link
                to="/"
                className="text-xs text-on-surface-variant hover:text-on-surface whitespace-nowrap"
              >
                Habitats
              </Link>
              <span className="text-on-surface-variant text-xs">/</span>
              <span className="text-xs font-medium text-on-surface truncate">
                {board?.name ?? "Habitat"}
              </span>
              {habitatId && <HealthScoreWidget habitatId={habitatId} />}
              {habitatId && (
                <SprintSelector
                  habitatId={habitatId}
                  onOpenPlanning={() => setShowSprintPlanning(true)}
                />
              )}
              {board && (
                <button
                  type="button"
                  onClick={() => setShowBoardSettings(true)}
                  className="rounded p-1 text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface transition-colors"
                  title="Habitat settings"
                >
                  <Settings className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {isMobile ? (
              <button
                type="button"
                onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
                className="rounded p-2 text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
              >
                <Menu className="h-5 w-5" />
              </button>
            ) : (
              <div className="flex items-center gap-1.5">
                <HabitatPresence presence={presence} />
                <button
                  type="button"
                  onClick={() => setHelpOpen(true)}
                  className="rounded p-1 text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface transition-colors"
                  title="Help"
                >
                  <HelpCircle className="h-3.5 w-3.5" />
                </button>
                <div className="w-px h-5 bg-outline-variant mx-0.5" />
                <Button variant="outline" size="sm" onClick={() => setShowStats(true)}>
                  <BarChart3 className="h-4 w-4" />
                  Stats
                </Button>
                <Button variant="outline" size="sm" onClick={() => setShowAgentPanel(true)}>
                  <Users className="h-4 w-4" />
                  Agents
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => navigate(`/habitats/${habitatId}/activity`)}
                >
                  <Activity className="h-4 w-4" />
                  Activity
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => navigate(`/habitats/${habitatId}/wiki`)}
                >
                  <BookOpen className="h-4 w-4" />
                  Wiki
                </Button>
                <div className="w-px h-5 bg-outline-variant mx-0.5" />
                <Button variant="outline" size="sm" onClick={() => setShowDepGraph(true)}>
                  <GitBranch className="h-4 w-4" />
                  Dependencies
                </Button>
                {isBulkSelectMode ? (
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => {
                      setBulkSelectMode(false);
                    }}
                  >
                    <CheckSquare className="h-4 w-4" />
                    Done Selecting
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      void engageBulkSelect();
                    }}
                  >
                    <Square className="h-4 w-4" />
                    Bulk Select
                  </Button>
                )}
                <div className="w-px h-5 bg-outline-variant mx-0.5" />
                <Button variant="outline" size="sm" onClick={() => setShowCreateFeature(true)}>
                  <Plus className="h-4 w-4" />
                  Add Mission
                </Button>
              </div>
            )}
          </div>
        </div>

        {isMobile && mobileMenuOpen && (
          <div className="mb-2 flex flex-col gap-2 glass-card p-3 animate-fade-in">
            <div className="flex items-center justify-between">
              <span className="text-sm text-on-surface-variant">Help</span>
              <button
                type="button"
                onClick={() => {
                  setHelpOpen(true);
                  setMobileMenuOpen(false);
                }}
                className="flex items-center gap-2 rounded border border-outline-variant px-3 py-1.5 text-sm text-on-surface"
              >
                <HelpCircle className="h-4 w-4" />
                Shortcuts
              </button>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sm text-on-surface-variant">Dependencies</span>
              <button
                type="button"
                onClick={() => {
                  setShowDepGraph(true);
                  setMobileMenuOpen(false);
                }}
                className="flex items-center gap-2 rounded border border-outline-variant px-3 py-1.5 text-sm text-on-surface"
              >
                <GitBranch className="h-4 w-4" />
                Graph
              </button>
            </div>
            {isBulkSelectMode ? (
              <button
                type="button"
                onClick={() => setBulkSelectMode(false)}
                className="flex items-center gap-2 rounded border border-outline-variant px-3 py-1.5 text-sm text-on-surface"
              >
                <CheckSquare className="h-4 w-4" />
                Done Selecting
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  void engageBulkSelect();
                }}
                className="flex items-center gap-2 rounded border border-outline-variant px-3 py-1.5 text-sm text-on-surface"
              >
                <Square className="h-4 w-4" />
                Bulk Select
              </button>
            )}
          </div>
        )}

        {!isMobile && (
          <HabitatPresence presence={presence} className="mb-2 w-fit md:hidden" />
        )}

        <FilterBar habitatId={habitatId} focusSearchRef={searchRef} />

        <div className="space-y-3 mb-3">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <HabitatPulsePanel habitatId={habitatId} />
            <InsightsPanel habitatId={habitatId} />
          </div>
          <SkillPanel habitatId={habitatId} />
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          {view === "intake" && habitatId ? (
            <IntakeReviewPanel habitatId={habitatId} />
          ) : view === "table" && habitatId ? (
            <TaskTableView key={habitatId} habitatId={habitatId} filters={filters} />
          ) : (
            <Habitat
              habitat={board}
              columns={columns}
              missions={boardData?.missions ?? []}
              onColumnSettingsClick={(col) => setSettingsColumn(col)}
              onAddColumnClick={() => setShowCreateColumn(true)}
              presence={presence}
            />
          )}
        </div>

        {isBulkSelectMode && habitatId && (
          <div className="sticky bottom-0 z-20 mt-3">
            <BulkActionBar habitatId={habitatId} />
          </div>
        )}
      </div>

      {isMobile && (
        <MobileNav
          onAddTask={openCreateTask}
          onStats={() => setShowStats(true)}
          onAgents={() => setShowAgentPanel(true)}
          onBoardSettings={() => setShowBoardSettings(true)}
          boardName={board?.name}
          habitatId={habitatId}
        />
      )}

      {showAgentPanel && (
        <AgentPanel habitatId={habitatId} onClose={() => setShowAgentPanel(false)} />
      )}
      {showSprintPlanning && habitatId && (
        <SprintPlanningPanel habitatId={habitatId} onClose={() => setShowSprintPlanning(false)} />
      )}
      {activeCreateTaskDialog && (
        <Suspense fallback={
          <Dialog open={showCreateTask} onClose={closeCreateTask}>
            <DialogHeader>
              <DialogTitle>Create Task</DialogTitle>
              <DialogDescription>Loading the task form…</DialogDescription>
            </DialogHeader>
            <DialogFooter className="mt-4">
              <Button variant="ghost" onClick={closeCreateTask}>Cancel</Button>
            </DialogFooter>
          </Dialog>
        }>
          <CreateTaskForm
            key={activeCreateTaskDialog.habitatId}
            open={activeCreateTaskDialog.open}
            onClose={closeCreateTask}
            onCloseForNow={() => setCreateTaskDialog((current) =>
              current === activeCreateTaskDialog ? { ...current, open: false } : current
            )}
            habitatId={habitatId}
            missions={boardData?.missions ?? []}
          />
        </Suspense>
      )}
      {showCreateFeature && habitatId && (
        <Suspense fallback={null}>
          <CreateMissionForm
            open={showCreateFeature}
            onClose={() => setShowCreateFeature(false)}
            habitatId={habitatId}
          />
        </Suspense>
      )}
      {showStats && habitatId && (
        <StatsModal habitatId={habitatId} onClose={() => setShowStats(false)} />
      )}
      {showDepGraph && habitatId && (
        <Suspense fallback={null}>
          <DependencyGraphModal
            habitatId={habitatId}
            onClose={() => setShowDepGraph(false)}
            onSelectMission={(missionId) => {
              setShowDepGraph(false);
              navigate(`/missions/${missionId}`);
            }}
          />
        </Suspense>
      )}
      {settingsColumn && (
        <ColumnSettingsDialog
          column={settingsColumn}
          open={!!settingsColumn}
          onClose={() => setSettingsColumn(null)}
          onUpdate={(_col) => {
            qc.invalidateQueries({ queryKey: queryKeys.habitats.detail(habitatId!) });
            setSettingsColumn(null);
          }}
          onDelete={(_columnId) => {
            qc.invalidateQueries({ queryKey: queryKeys.habitats.detail(habitatId!) });
            setSettingsColumn(null);
          }}
          columns={columns}
        />
      )}
      {board && showBoardSettings && (
        <HabitatSettingsDialog
          key={board.id}
          habitat={board}
          open={showBoardSettings}
          onClose={() => setShowBoardSettings(false)}
          onUpdate={(_b, options) => {
            qc.invalidateQueries({ queryKey: queryKeys.habitats.detail(habitatId!) });
            if (!options?.keepOpen) {
              setShowBoardSettings(false);
            }
          }}
          onDelete={() => {
            setShowBoardSettings(false);
            navigate("/");
          }}
        />
      )}
      <HelpDrawer isOpen={helpOpen} onClose={() => setHelpOpen(false)}>
        <HelpContent />
      </HelpDrawer>
      {showCreateColumn && habitatId && (
        <CreateColumnDialog
          habitatId={habitatId}
          open={showCreateColumn}
          onClose={() => setShowCreateColumn(false)}
          onAdd={(_column) => {
            qc.invalidateQueries({ queryKey: queryKeys.habitats.detail(habitatId!) });
            setShowCreateColumn(false);
          }}
        />
      )}
    </>
  );
}
