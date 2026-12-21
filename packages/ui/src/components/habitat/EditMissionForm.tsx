import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  releaseAuthoringEnabled,
  titleReady,
  updateMissionInputFromDraft,
  useMissionAuthoring,
} from "../../lib/missionAuthoring.js";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/Dialog.js";
import { Button } from "../ui/Button.js";
import { RichTextEditor } from "../ui/RichTextEditor.js";
import { notify } from "../../lib/toast.js";
import { useSessionLiveness } from "../../lib/sessionState.js";
import { useUpdateMission, useHabitat } from "../../lib/useHabitatData.js";
import { isVersionConflict } from "../../lib/habitatMutations.js";
import type { MissionWithProgress, TaskPriority } from "../../types/index.js";

interface EditMissionFormProps {
  open: boolean;
  onClose: () => void;
  mission: MissionWithProgress;
  /** Identifies the parent's current Edit opening; changes end the prior presentation. */
  presentationId?: number;
}

/**
 * Full edit form for an existing mission (RM-13). Mirrors CreateMissionForm but
 * pre-fills from the mission and PATCHes with `version` for optimistic concurrency.
 * The PATCH route/schema/service/repo already support every field (incl. release-gate
 * and release-deadline). A 409 VERSION_CONFLICT surfaces a refresh hint.
 */
export function EditMissionForm({ open, onClose, mission, presentationId }: EditMissionFormProps) {
  const isSessionActive = useSessionLiveness();
  // A save continuation acts for its starting presentation. It is superseded
  // only while a newer presentation is showing (reopened, or another Mission
  // with Edit open); if its presentation was merely dismissed and nothing
  // newer is open, it still reports its outcome but does not close anything.
  // The mutation and its cache reconciliation are unaffected either way.
  const presentationRef = useRef(0);
  const [presentationToken, setPresentationToken] = useState(0);
  const [submittingPresentation, setSubmittingPresentation] = useState<number | null>(null);
  const presentationKeyRef = useRef({ open, missionId: mission.id, presentationId });
  const openRef = useRef(open);
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    const prev = presentationKeyRef.current;
    if (prev.open !== open || prev.missionId !== mission.id || prev.presentationId !== presentationId) {
      presentationKeyRef.current = { open, missionId: mission.id, presentationId };
      presentationRef.current++;
      setPresentationToken(presentationRef.current);
    }
    openRef.current = open;
  }, [open, mission.id, presentationId]);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; presentationRef.current++; };
  }, []);
  const {
    draft,
    title,
    description,
    priority,
    labels,
    dueAt,
    slaMinutes,
    releaseGateType,
    releaseGateVersion,
    releaseDeadlineType,
    releaseDeadlineVersion,
    setTitle,
    setDescription,
    setPriority,
    setLabels,
    setDueAt,
    setSlaMinutes,
    setReleaseGateType,
    setReleaseGateVersion,
    setReleaseDeadlineType,
    setReleaseDeadlineVersion,
    baselineVersion,
    baselineMissionId,
    baselineDueAt,
  } = useMissionAuthoring(open, mission);
  const updateMission = useUpdateMission(mission.id, mission.habitatId);
  const { data: boardData } = useHabitat(mission.habitatId);
  // Feature-based habitats hide release-gate/deadline authoring (RM-6).
  const releaseMode = boardData ? releaseAuthoringEnabled(boardData) : false;
  const instanceId = useId().replace(/:/g, "");
  const fieldId = (name: string) => `edit-mission-${name}-${instanceId}`;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!titleReady(draft) || baselineVersion === undefined || baselineMissionId !== mission.id) return;
    const presentation = presentationRef.current;
    if (submittingPresentation === presentation) return;
    setSubmittingPresentation(presentation);
    // "current": still this presentation; "report-only": it ended and no
    // newer presentation is showing; "silent": superseded by a newer showing.
    const continuation = () => {
      if (!isSessionActive() || !mountedRef.current) return "silent";
      if (presentationRef.current === presentation) return "current";
      return openRef.current ? "silent" : "report-only";
    };
    try {
      await updateMission.mutateAsync(updateMissionInputFromDraft(draft, baselineVersion, releaseMode, baselineDueAt));
      const outcome = continuation();
      if (outcome === "silent") return;
      notify.success("Mission updated");
      if (outcome === "current") onClose();
    } catch (err) {
      if (continuation() === "silent") return;
      if (isVersionConflict(err)) notify.error("This mission was edited elsewhere — refresh and try again");
      else notify.error((err as Error).message || "Failed to update mission");
    } finally {
      setSubmittingPresentation((current) => (current === presentation ? null : current));
    }
  }
  // Pending is scoped to the submitting presentation: an abandoned save must
  // not leave a reopened editor's Save disabled/loading behind it.
  const savePending = submittingPresentation !== null && submittingPresentation === presentationToken;

  return (
    <Dialog open={open} onClose={onClose}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit mission</DialogTitle>
          <DialogDescription>
            Update the mission's details. Release-gate and deadline changes take effect immediately.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor={fieldId("title")} className="mb-1 block text-sm font-medium">Title</label>
            <input
              id={fieldId("title")}
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
              required
            />
          </div>

          <div>
            <label
              id={fieldId("description-label")}
              className="mb-1 block text-sm font-medium"
              onClick={(event) => {
                event.currentTarget.parentElement
                  ?.querySelector<HTMLElement>('[contenteditable]:not([contenteditable="false"])')
                  ?.focus();
              }}
            >
              Description
            </label>
            <RichTextEditor content={description} onChange={setDescription} ariaLabelledBy={fieldId("description-label")} />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor={fieldId("priority")} className="mb-1 block text-sm font-medium">Priority</label>
              <select
                id={fieldId("priority")}
                value={priority}
                onChange={(e) => setPriority(e.target.value as TaskPriority)}
                className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="critical">Critical</option>
              </select>
            </div>
            <div>
              <label htmlFor={fieldId("labels")} className="mb-1 block text-sm font-medium">Labels (comma-separated)</label>
              <input
                id={fieldId("labels")}
                type="text"
                value={labels}
                onChange={(e) => setLabels(e.target.value)}
                className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor={fieldId("due-date")} className="mb-1 block text-sm font-medium">Due date</label>
              <input
                id={fieldId("due-date")}
                type="datetime-local"
                value={dueAt}
                onChange={(e) => setDueAt(e.target.value)}
                className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
              />
            </div>
            <div>
              <label htmlFor={fieldId("sla-minutes")} className="mb-1 block text-sm font-medium">SLA minutes</label>
              <input
                id={fieldId("sla-minutes")}
                type="number"
                min="1"
                value={slaMinutes}
                onChange={(e) => setSlaMinutes(e.target.value)}
                className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
              />
            </div>
          </div>

          {releaseMode && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor={fieldId("release-gate")} className="mb-1 block text-sm font-medium">Release Gate</label>
                <select
                  id={fieldId("release-gate")}
                  value={releaseGateType}
                  onChange={(e) =>
                    setReleaseGateType(e.target.value as "patch" | "minor" | "major" | "")
                  }
                  className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                >
                  <option value="">No gate</option>
                  <option value="patch">Patch</option>
                  <option value="minor">Minor</option>
                  <option value="major">Major</option>
                </select>
              </div>
              {releaseGateType && (
                <div>
                  <label htmlFor={fieldId("gate-version")} className="mb-1 block text-sm font-medium">Gate Version</label>
                  <input
                    id={fieldId("gate-version")}
                    type="text"
                    value={releaseGateVersion}
                    onChange={(e) => setReleaseGateVersion(e.target.value)}
                    placeholder="e.g. v0.25 or v0.25.0"
                    className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                  />
                </div>
              )}
            </div>
          )}

          {releaseMode && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor={fieldId("release-deadline")} className="mb-1 block text-sm font-medium">Release Deadline</label>
                <select
                  id={fieldId("release-deadline")}
                  value={releaseDeadlineType}
                  onChange={(e) =>
                    setReleaseDeadlineType(e.target.value as "patch" | "minor" | "major" | "")
                  }
                  className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                >
                  <option value="">No deadline</option>
                  <option value="patch">Patch</option>
                  <option value="minor">Minor</option>
                  <option value="major">Major</option>
                </select>
              </div>
              {releaseDeadlineType && (
                <div>
                  <label htmlFor={fieldId("deadline-version")} className="mb-1 block text-sm font-medium">Deadline Version</label>
                  <input
                    id={fieldId("deadline-version")}
                    type="text"
                    value={releaseDeadlineVersion}
                    onChange={(e) => setReleaseDeadlineVersion(e.target.value)}
                    placeholder="e.g. v0.26 or v0.26.0"
                    className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
                  />
                </div>
              )}
            </div>
          )}
        </form>

        <DialogFooter className="mt-4">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            loading={savePending}
            disabled={savePending || !titleReady(draft) || baselineVersion === undefined || baselineMissionId !== mission.id}
            onClick={handleSubmit}
          >
            Save Changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
