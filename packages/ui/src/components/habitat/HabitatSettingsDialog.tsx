import React, { useState, useRef, useCallback, useEffect, useMemo } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "../ui/Dialog.js";
import { Button } from "../ui/Button.js";
import { ConfirmDialog } from "../ui/ConfirmDialog.js";
import { GeneralTab, type GeneralTabHandle } from "./settings/GeneralTab.js";
import { NotificationsTab, type NotificationsTabHandle } from "./settings/NotificationsTab.js";
import { ChatIntegrationsTab } from "./settings/ChatIntegrationsTab.js";
import { RetryPolicyTab, type RetryPolicyTabHandle } from "./settings/RetryPolicyTab.js";
import {
  AnomalyDetectionTab,
  type AnomalyDetectionTabHandle,
} from "./settings/AnomalyDetectionTab.js";
import { AutoAssignTab, type AutoAssignTabHandle } from "./settings/AutoAssignTab.js";
import { PrioritizationTab, type PrioritizationTabHandle } from "./settings/PrioritizationTab.js";
import { AutomationTab, type AutomationTabHandle } from "./settings/AutomationTab.js";
import { ScheduledTasksTab } from "./settings/ScheduledTasksTab.js";
import { ReviewRulesTab } from "./settings/ReviewRulesTab.js";
import { IntegrationsTab } from "./settings/IntegrationsTab.js";
import { WorktreeTab } from "./settings/WorktreeTab.js";
import { RepositoryTab, type RepositoryTabHandle } from "./settings/RepositoryTab.js";
import { PluginsTab } from "./settings/PluginsTab.js";
import { LearningLoopTab } from "./settings/LearningLoopTab.js";
import { TriageSettingsTab, type TriageSettingsTabHandle } from "./settings/TriageSettingsTab.js";
import {
  RoadmapSettingsTab,
  type RoadmapSettingsTabHandle,
} from "./settings/RoadmapSettingsTab.js";
import { ExportHabitatDialog } from "./ExportHabitatDialog.js";
import { ImportHabitatManifestDialog } from "./ImportHabitatManifestDialog.js";
import { TemplateManagerDialog } from "../ui/TemplateManagerDialog.js";
import { api } from "../../api/index.js";
import { notify } from "../../lib/toast.js";
import { useSessionLiveness } from "../../lib/sessionState.js";
import type { PublicHabitat } from "../../types/index.js";

type SettingsTab =
  | "general"
  | "notifications"
  | "chat"
  | "retry"
  | "anomaly"
  | "auto_assign"
  | "prioritization"
  | "automation"
  | "scheduled_tasks"
  | "review_rules"
  | "integrations"
  | "worktree"
  | "repository"
  | "plugins"
  | "triage"
  | "roadmap"
  | "learning_loop";

const TAB_CONFIG: Array<{ key: SettingsTab; label: string }> = [
  { key: "general", label: "General" },
  { key: "notifications", label: "Notifications" },
  { key: "chat", label: "Chat Integrations" },
  { key: "retry", label: "Retry Policy" },
  { key: "anomaly", label: "Anomaly Detection" },
  { key: "auto_assign", label: "Auto-Assign" },
  { key: "prioritization", label: "Prioritization" },
  { key: "automation", label: "Automation" },
  { key: "scheduled_tasks", label: "Scheduled Tasks" },
  { key: "review_rules", label: "Review Rules" },
  { key: "integrations", label: "Integrations" },
  { key: "worktree", label: "Worktree" },
  { key: "repository", label: "Repository" },
  { key: "plugins", label: "Plugins" },
  { key: "triage", label: "Triage" },
  { key: "roadmap", label: "Roadmap" },
  { key: "learning_loop", label: "Learning Loop" },
];

const SAVE_LABELS: Partial<Record<SettingsTab, string>> = {
  general: "Save",
  notifications: "Save Notifications",
  retry: "Save Retry Policy",
  anomaly: "Save Anomaly Settings",
  auto_assign: "Save Auto-Assign Settings",
  prioritization: "Save Prioritization Rules",
  repository: "Save Repository",
  triage: "Save Triage Settings",
  roadmap: "Save Roadmap Settings",
};

export interface HabitatSettingsUpdateOptions {
  /** Keep the settings dialog open when another tab saves over an unpersisted failed General draft. */
  keepOpen?: boolean;
}

interface HabitatSettingsDialogProps {
  habitat: PublicHabitat;
  open: boolean;
  onClose: () => void;
  onUpdate: (habitat: PublicHabitat, options?: HabitatSettingsUpdateOptions) => void;
  onDelete: () => void;
}

export function HabitatSettingsDialog({
  habitat,
  open,
  onClose,
  onUpdate,
  onDelete,
}: HabitatSettingsDialogProps) {
  const isSessionActive = useSessionLiveness();
  const [activeTab, setActiveTab] = useState<SettingsTab>("general");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [tabSaving, setTabSaving] = useState(false);
  const [canSavePrioritization, setCanSavePrioritization] = useState(false);
  // Fence close actions and failed-draft tracking to the dialog open/habitat instance.
  const instance = useMemo(
    () => ({ alive: open, hasFailedGeneralSave: false }),
    [open, habitat.id],
  );
  useEffect(() => {
    instance.alive = open;
    if (!open) {
      instance.hasFailedGeneralSave = false;
    }
    return () => {
      instance.alive = false;
      instance.hasFailedGeneralSave = false;
    };
  }, [instance, open]);

  const handleFailedGeneralSaveChange = useCallback(
    (hasFailed: boolean) => {
      if (!instance.alive) return;
      instance.hasFailedGeneralSave = hasFailed;
    },
    [instance],
  );

  const handleGeneralUpdate = useCallback(
    (updated: PublicHabitat) => {
      if (!instance.alive) {
        onUpdate(updated, { keepOpen: true });
        return;
      }
      instance.hasFailedGeneralSave = false;
      onUpdate(updated);
    },
    [onUpdate, instance],
  );

  const handleOtherTabUpdate = useCallback(
    (updated: PublicHabitat) => {
      if (!instance.alive || instance.hasFailedGeneralSave) {
        onUpdate(updated, { keepOpen: true });
      } else {
        onUpdate(updated);
      }
    },
    [onUpdate, instance],
  );

  const handleDialogClose = useCallback(() => {
    if (!instance.alive) return;
    onClose();
  }, [onClose, instance]);

  const generalRef = useRef<GeneralTabHandle>(null);
  const notificationsRef = useRef<NotificationsTabHandle>(null);
  const retryRef = useRef<RetryPolicyTabHandle>(null);
  const anomalyRef = useRef<AnomalyDetectionTabHandle>(null);
  const autoAssignRef = useRef<AutoAssignTabHandle>(null);
  const prioritizationRef = useRef<PrioritizationTabHandle>(null);
  const automationRef = useRef<AutomationTabHandle>(null);
  const repositoryRef = useRef<RepositoryTabHandle>(null);
  const triageRef = useRef<TriageSettingsTabHandle>(null);
  const roadmapRef = useRef<RoadmapSettingsTabHandle>(null);

  const handleTabSavingChange = useCallback((saving: boolean) => {
    setTabSaving(saving);
  }, []);

  function getActiveRef(): React.RefObject<{ save: () => Promise<void> } | null> {
    switch (activeTab) {
      case "general":
        return generalRef;
      case "notifications":
        return notificationsRef;
      case "retry":
        return retryRef;
      case "anomaly":
        return anomalyRef;
      case "auto_assign":
        return autoAssignRef;
      case "prioritization":
        return prioritizationRef;
      case "automation":
        return automationRef;
      case "repository":
        return repositoryRef;
      case "triage":
        return triageRef;
      case "roadmap":
        return roadmapRef;
      default:
        return { current: null };
    }
  }

  async function handleTabSave() {
    const ref = getActiveRef();
    setTabSaving(true);
    try {
      await ref.current?.save();
    } catch {
      // Individual tabs surface their own save errors.
    } finally {
      setTabSaving(false);
    }
  }

  const hasSaveButton = activeTab in SAVE_LABELS;

  return (
    <>
      <Dialog open={open} onClose={handleDialogClose}>
        <DialogHeader>
          <DialogTitle>Habitat Settings</DialogTitle>
        </DialogHeader>
        <div className="flex border-b border-border px-6">
          {TAB_CONFIG.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                activeTab === key
                  ? "border-primary text-primary"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
              onClick={() => setActiveTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <DialogContent>
          <div className={activeTab !== "general" ? "hidden" : ""}>
            <GeneralTab
              ref={generalRef}
              habitatId={habitat.id}
              boardName={habitat.name}
              boardDescription={habitat.description}
              onUpdate={handleGeneralUpdate}
              onClose={handleDialogClose}
              onSavingChange={handleTabSavingChange}
              onFailedSaveChange={handleFailedGeneralSaveChange}
              onExportOpen={() => setExportOpen(true)}
              onImportOpen={() => setImportOpen(true)}
              onDeleteOpen={() => setDeleteOpen(true)}
              onTemplatesOpen={() => setTemplatesOpen(true)}
            />
          </div>
          <div className={activeTab !== "notifications" ? "hidden" : ""}>
            <NotificationsTab
              ref={notificationsRef}
              habitatId={habitat.id}
              onSavingChange={handleTabSavingChange}
            />
          </div>
          <div className={activeTab !== "chat" ? "hidden" : ""}>
            <ChatIntegrationsTab habitatId={habitat.id} />
          </div>
          <div className={activeTab !== "retry" ? "hidden" : ""}>
            <RetryPolicyTab
              ref={retryRef}
              habitatId={habitat.id}
              boardRetrySettings={habitat.retrySettings}
              onUpdate={handleOtherTabUpdate}
              onSavingChange={handleTabSavingChange}
            />
          </div>
          <div className={activeTab !== "anomaly" ? "hidden" : ""}>
            <AnomalyDetectionTab
              ref={anomalyRef}
              habitatId={habitat.id}
              boardAnomalySettings={habitat.anomalySettings}
              onUpdate={handleOtherTabUpdate}
              onSavingChange={handleTabSavingChange}
            />
          </div>
          <div className={activeTab !== "auto_assign" ? "hidden" : ""}>
            <AutoAssignTab
              ref={autoAssignRef}
              habitatId={habitat.id}
              boardAutoAssignSettings={habitat.autoAssignSettings}
              onUpdate={handleOtherTabUpdate}
              onSavingChange={handleTabSavingChange}
            />
          </div>
          <div className={activeTab !== "prioritization" ? "hidden" : ""}>
            <PrioritizationTab
              ref={prioritizationRef}
              habitatId={habitat.id}
              isActive={open && activeTab === "prioritization"}
              boardPrioritizationSettings={habitat.prioritizationSettings}
              onSaveAvailabilityChange={setCanSavePrioritization}
              onSaved={(prioritizationSettings) =>
                handleOtherTabUpdate({ ...habitat, prioritizationSettings })
              }
            />
          </div>
          <div className={activeTab !== "scheduled_tasks" ? "hidden" : ""}>
            <ScheduledTasksTab habitatId={habitat.id} />
          </div>
          <div className={activeTab !== "automation" ? "hidden" : ""}>
            <AutomationTab
              ref={automationRef}
              habitatId={habitat.id}
              boardAutomationSettings={habitat.automationSettings}
              onSavingChange={handleTabSavingChange}
            />
          </div>
          <div className={activeTab !== "review_rules" ? "hidden" : ""}>
            <ReviewRulesTab habitatId={habitat.id} />
          </div>
          <div className={activeTab !== "integrations" ? "hidden" : ""}>
            <IntegrationsTab habitatId={habitat.id} />
          </div>
          <div className={activeTab !== "worktree" ? "hidden" : ""}>
            <WorktreeTab boardGitWorktreeSettings={habitat.gitWorktreeSettings} />
          </div>
          <div className={activeTab !== "repository" ? "hidden" : ""}>
            <RepositoryTab
              ref={repositoryRef}
              habitatId={habitat.id}
              onSavingChange={handleTabSavingChange}
            />
          </div>
          <div className={activeTab !== "plugins" ? "hidden" : ""}>
            <PluginsTab habitatId={habitat.id} />
          </div>
          <div className={activeTab !== "triage" ? "hidden" : ""}>
            <TriageSettingsTab
              ref={triageRef}
              habitatId={habitat.id}
              boardTriageSettings={habitat.triageSettings}
              onUpdate={handleOtherTabUpdate}
              onSavingChange={handleTabSavingChange}
            />
          </div>
          <div className={activeTab !== "roadmap" ? "hidden" : ""}>
            <RoadmapSettingsTab
              ref={roadmapRef}
              habitatId={habitat.id}
              boardRoadmapSettings={habitat.roadmapSettings}
              onUpdate={handleOtherTabUpdate}
              onSavingChange={handleTabSavingChange}
            />
          </div>
          <div className={activeTab !== "learning_loop" ? "hidden" : ""}>
            <LearningLoopTab habitatId={habitat.id} />
          </div>
        </DialogContent>
        <DialogFooter>
          <Button variant="ghost" onClick={handleDialogClose} disabled={tabSaving}>
            Cancel
          </Button>
          {hasSaveButton && (
            <Button
              onClick={handleTabSave}
              loading={tabSaving}
              disabled={activeTab === "prioritization" && !canSavePrioritization}
            >
              {SAVE_LABELS[activeTab]}
            </Button>
          )}
        </DialogFooter>
      </Dialog>
      <ConfirmDialog
        open={deleteOpen}
        onConfirm={async () => {
          setDeleteOpen(false);
          try {
            await api.habitats.delete(habitat.id);
            if (!isSessionActive()) return;
            notify.success("Habitat deleted");
            onDelete();
            onClose();
          } catch (err) {
            if (!isSessionActive()) return;
            notify.error((err as Error).message);
          }
        }}
        onCancel={() => setDeleteOpen(false)}
        title="Delete Habitat"
        description={`Are you sure you want to delete "${habitat.name}"? This will permanently remove all columns, tasks, and activity history. This cannot be undone.`}
        confirmLabel="Delete"
        variant="danger"
      />
      <ExportHabitatDialog
        habitatId={habitat.id}
        boardName={habitat.name}
        open={exportOpen}
        onClose={() => setExportOpen(false)}
      />
      {/* Mounted per Habitat and only while open: it starts clean each time and adds no requests while closed. */}
      {templatesOpen && (
        <TemplateManagerDialog
          key={habitat.id}
          habitatId={habitat.id}
          open
          onClose={() => setTemplatesOpen(false)}
        />
      )}
      {/*
        T10C M4 — v3-aware import dialog (consolidated mount). The new dialog
        dispatches on response shape (v3 closed union vs. legacy
        {habitat, imported, warnings}) so a single mount handles both code
        paths. The legacy `ImportHabitatDialog` component file stays in the
        source tree byte-identical for the T11 cutover cleanup — only its
        import + mount point are removed (its export signature is preserved).
      */}
      <ImportHabitatManifestDialog
        habitatId={habitat.id}
        boardName={habitat.name}
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImport={(importedHabitatId, resolvedMode) => {
          if (resolvedMode === "new" || importedHabitatId !== habitat.id) {
            notify.success("Habitat imported as new habitat");
          } else {
            notify.success("Habitat replaced via import");
          }
        }}
      />
    </>
  );
}
