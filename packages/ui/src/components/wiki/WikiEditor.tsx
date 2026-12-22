import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2, Save, Eye, Pencil, AlertTriangle, Tag, X } from "lucide-react";
import { wikiApi } from "../../api/domains/wiki.js";
import { queryKeys } from "../../lib/queryKeys.js";
import { notify } from "../../lib/toast.js";
import { MarkdownContent } from "../ui/MarkdownContent.js";
import { AuthoringPanel } from "./AuthoringPanel.js";
import { LinkPicker } from "./LinkPicker.js";
import { WikiReadFailure } from "./WikiReadFailure.js";
import type { WikiPage, WikiPageStatus } from "../../types/index.js";

interface WikiEditorProps {
  habitatId: string;
  mode: "create" | "edit";
  pageId?: string;
  onDone: (pageId: string, draft?: CreatedDraft) => void;
  initialDraft?: CreatedDraft;
  onCancel: () => void;
  onCancelBeforeLoad?: () => void;
}

interface DraftValues {
  title: string;
  content: string;
  parentId: string;
  tags: string[];
  status: WikiPageStatus;
}

export interface CreatedDraft {
  values: DraftValues;
  saved: DraftValues;
  tagInput: string;
}

export function WikiEditor(props: WikiEditorProps) {
  return <WikiEditorSession key={JSON.stringify([props.habitatId, props.mode, props.pageId])} {...props} />;
}

function WikiEditorSession({ habitatId, mode, pageId, onDone, onCancel, onCancelBeforeLoad, initialDraft }: WikiEditorProps) {
  const queryClient = useQueryClient();
  const isEdit = mode === "edit" && !!pageId;
  const active = useRef(true);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const [hasBaseline, setHasBaseline] = useState(() => !!initialDraft);
  const [draft, setDraft] = useState(() => {
    const values: DraftValues = { title: "", content: "", parentId: "", tags: [], status: "draft" };
    return { values: initialDraft?.values ?? values, saved: initialDraft?.saved ?? values, conflicts: {} as Partial<Record<keyof DraftValues, boolean>> };
  });
  const currentDraft = useRef(draft);
  useLayoutEffect(() => { currentDraft.current = draft; }, [draft]);
  const pendingMetadata = useRef<DraftValues | null>(null);
  const pendingText = useRef<DraftValues | null>(null);
  const { title, content, parentId, tags, status } = draft.values;
  function setField<K extends keyof DraftValues>(field: K, value: DraftValues[K]) {
    setDraft((current) => ({
      ...current,
      values: { ...current.values, [field]: value },
      conflicts: {
        ...current.conflicts,
        [field]: JSON.stringify(value) === JSON.stringify(current.saved[field]) ? false : current.conflicts[field],
      },
    }));
  }
  const [editSummary, setEditSummary] = useState("");
  const [tagInput, setTagInput] = useState(initialDraft?.tagInput ?? "");
  const currentTagInput = useRef(tagInput);
  useLayoutEffect(() => { currentTagInput.current = tagInput; }, [tagInput]);
  const [preview, setPreview] = useState(false);

  const { data: pageData, isError: pageError, isFetching: pageFetching, isPaused: pagePaused, refetch: refetchPage } = useQuery({
    queryKey: queryKeys.wiki.page(habitatId, pageId ?? "new"),
    queryFn: () => wikiApi.getPage(habitatId, pageId!),
    enabled: isEdit,
  });

  const {
    data: allPages,
    isError: allPagesError,
    refetch: refetchAllPages,
  } = useQuery({
    queryKey: queryKeys.wiki.pages(habitatId),
    queryFn: () => wikiApi.listPages(habitatId),
    staleTime: 30 * 1000,
  });

  function reconcilePage(page: WikiPage, fields: (keyof DraftValues)[]) {
    const saved: DraftValues = {
      title: page.title, content: page.content, parentId: page.parentId ?? "",
      tags: page.tags, status: page.status,
    };
    setDraft((current) => {
      const next = {
        values: { ...current.values }, saved: { ...current.saved }, conflicts: { ...current.conflicts },
      };
      for (const field of fields) {
        // A refetch may observe our write before the mutation acknowledges its submitted fields.
        const pending = field === "title" || field === "content" ? pendingText.current : pendingMetadata.current;
        if (pending) continue;
        const clean = JSON.stringify(current.values[field]) === JSON.stringify(current.saved[field]);
        const matchesServer = JSON.stringify(current.values[field]) === JSON.stringify(saved[field]);
        if (clean) Object.assign(next.values, { [field]: saved[field] });
        if (clean || matchesServer) next.conflicts[field] = false;
        else if (JSON.stringify(current.saved[field]) !== JSON.stringify(saved[field])) next.conflicts[field] = true;
        Object.assign(next.saved, { [field]: saved[field] });
      }
      return next;
    });
  }

  useEffect(() => {
    if (isEdit && pageData) {
      reconcilePage(pageData, ["title", "content", "parentId", "tags", "status"]);
      setHasBaseline(true);
    }
  }, [isEdit, pageData]);

  function reconcileAcknowledgement(
    acknowledged: typeof draft, baseline: DraftValues | null, observed: WikiPage | undefined,
    written: WikiPage, fields: (keyof DraftValues)[],
  ) {
    if (!baseline || !observed) return acknowledged;
    // Version order takes precedence over server clock changes; timestamps only compare peers.
    const sameVersion = observed.currentVersionNumber === written.currentVersionNumber;
    const observedTime = Date.parse(observed.updatedAt);
    const writtenTime = Date.parse(written.updatedAt);
    if (observed.currentVersionNumber < written.currentVersionNumber ||
      (sameVersion && observedTime < writtenTime)) return acknowledged;
    const values: DraftValues = {
      title: observed.title, content: observed.content, parentId: observed.parentId ?? "",
      tags: observed.tags, status: observed.status,
    };
    const newerObservation = observed.currentVersionNumber > written.currentVersionNumber ||
      (sameVersion && observedTime > writtenTime);
    for (const field of fields) {
      // A newer observed write can also restore a field to its pre-request value.
      if ((!newerObservation && JSON.stringify(values[field]) === JSON.stringify(baseline[field])) ||
        JSON.stringify(values[field]) === JSON.stringify(acknowledged.saved[field])) continue;
      Object.assign(acknowledged.saved, { [field]: values[field] });
      acknowledged.conflicts[field] = JSON.stringify(acknowledged.values[field]) !== JSON.stringify(values[field]);
    }
    return acknowledged;
  }

  const contentChanged = isEdit
    ? title !== draft.saved.title || content !== draft.saved.content
    : title.trim().length > 0 && content.trim().length > 0;
  const metadataChanged =
    isEdit &&
    (parentId !== draft.saved.parentId ||
      JSON.stringify(tags) !== JSON.stringify(draft.saved.tags) ||
      status !== draft.saved.status);

  const createMutation = useMutation({
    mutationFn: (submitted: DraftValues) =>
      wikiApi.createPage(habitatId, {
        ...submitted, title: submitted.title.trim(), parentId: submitted.parentId || null,
      }),
    onSuccess: (page: WikiPage, submitted) => {
      if (!active.current) return;
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.pages(habitatId) });
      notify.success("Page created");
      const saved: DraftValues = { title: page.title, content: page.content, parentId: page.parentId ?? "", tags: page.tags, status: page.status };
      const current = currentDraft.current.values;
      const values = { ...current };
      for (const field of Object.keys(saved) as (keyof DraftValues)[]) {
        if (JSON.stringify(current[field]) === JSON.stringify(submitted[field])) Object.assign(values, { [field]: saved[field] });
      }
      const changed = JSON.stringify(current) !== JSON.stringify(submitted) || !!currentTagInput.current;
      if (changed) onDone(page.id, { values, saved, tagInput: currentTagInput.current });
      else onDone(page.id);
    },
    onError: (err) => { if (active.current) notify.error((err as Error).message); },
  });

  const saveMutation = useMutation({
    mutationFn: (submitted: { title: string; content: string; editSummary: string }) =>
      wikiApi.saveVersion(habitatId, pageId!, {
        title: submitted.title.trim(), content: submitted.content,
        editSummary: submitted.editSummary.trim() || undefined,
      }),
    onSuccess: (page, submitted) => {
      if (!active.current) return;
      const baseline = pendingText.current;
      const observed = queryClient.getQueryData<WikiPage>(queryKeys.wiki.page(habitatId, pageId!));
      // An initial fetch without cached data is otherwise reused by invalidation.
      if (!observed) void queryClient.cancelQueries({ queryKey: queryKeys.wiki.page(habitatId, pageId!), exact: true });
      setDraft((current) => reconcileAcknowledgement({
        conflicts: { ...current.conflicts, title: false, content: false },
        saved: { ...current.saved, title: page.title, content: page.content },
        values: {
          ...current.values,
          title: current.values.title === submitted.title ? page.title : current.values.title,
          content: current.values.content === submitted.content ? page.content : current.values.content,
        },
      }, baseline, observed, page, ["title", "content"]));
      pendingText.current = null;
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.page(habitatId, pageId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.versions(habitatId, pageId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.pages(habitatId) });
      setEditSummary((current) => current === submitted.editSummary ? "" : current);
      notify.success("New version saved");
    },
    onError: (err) => {
      if (!active.current) return;
      pendingText.current = null;
      const observed = queryClient.getQueryData<WikiPage>(queryKeys.wiki.page(habitatId, pageId!));
      if (observed) reconcilePage(observed, ["title", "content"]);
      notify.error((err as Error).message);
    },
  });

  const metadataMutation = useMutation({
    mutationFn: (submitted: Pick<DraftValues, "parentId" | "tags" | "status">) =>
      wikiApi.updatePageMetadata(habitatId, pageId!, { ...submitted, parentId: submitted.parentId || null }),
    onSuccess: (page, submitted) => {
      if (!active.current) return;
      const baseline = pendingMetadata.current;
      const observed = queryClient.getQueryData<WikiPage>(queryKeys.wiki.page(habitatId, pageId!));
      // An initial fetch without cached data is otherwise reused by invalidation.
      if (!observed) void queryClient.cancelQueries({ queryKey: queryKeys.wiki.page(habitatId, pageId!), exact: true });
      setDraft((current) => reconcileAcknowledgement({
        conflicts: { ...current.conflicts, parentId: false, tags: false, status: false },
        saved: { ...current.saved, parentId: page.parentId ?? "", tags: page.tags, status: page.status },
        values: {
          ...current.values,
          parentId: current.values.parentId === submitted.parentId ? page.parentId ?? "" : current.values.parentId,
          tags: JSON.stringify(current.values.tags) === JSON.stringify(submitted.tags) ? page.tags : current.values.tags,
          status: current.values.status === submitted.status ? page.status : current.values.status,
        },
      }, baseline, observed, page, ["parentId", "tags", "status"]));
      pendingMetadata.current = null;
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.page(habitatId, pageId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.pages(habitatId) });
      notify.success("Metadata updated");
    },
    onError: (err) => {
      if (!active.current) return;
      pendingMetadata.current = null;
      const observed = queryClient.getQueryData<WikiPage>(queryKeys.wiki.page(habitatId, pageId!));
      if (observed) reconcilePage(observed, ["parentId", "tags", "status"]);
      notify.error((err as Error).message);
    },
  });

  const saving = createMutation.isPending || saveMutation.isPending;
  const textConflict = draft.conflicts.title || draft.conflicts.content;
  const metadataConflict = draft.conflicts.parentId || draft.conflicts.tags || draft.conflicts.status;
  const canSave = contentChanged && !saving && !textConflict;

  function handleSave() {
    if (!canSave) return;
    if (isEdit) {
      pendingText.current = draft.saved;
      saveMutation.mutate({ title, content, editSummary });
    } else {
      createMutation.mutate({ ...draft.values, tags: [...tags] });
    }
  }

  function addTag() {
    const t = tagInput.trim().toLowerCase();
    if (t && !tags.includes(t)) {
      setField("tags", [...tags, t]);
    }
    setTagInput("");
  }

  function removeTag(t: string) {
    setField("tags", tags.filter((x) => x !== t));
  }

  if (isEdit && !hasBaseline) {
    if (pagePaused) {
      return (
        <div role="status" className="rounded-md border border-[var(--outline-variant)] p-4 space-y-3">
          <p>Waiting for a connection to load this page.</p>
          <button type="button" onClick={onCancelBeforeLoad ?? onCancel}>Cancel</button>
        </div>
      );
    }
    if (pageError && !pageFetching) {
      return (
        <div role="alert" className="rounded-md border border-[var(--outline-variant)] p-4 space-y-3">
          <p>Failed to load this page. Retry before editing.</p>
          <div className="flex gap-3">
            <button type="button" onClick={() => void refetchPage()}>Retry</button>
            <button type="button" onClick={onCancelBeforeLoad ?? onCancel}>Cancel</button>
          </div>
        </div>
      );
    }
    return (
      <div className="flex items-center justify-center gap-3 py-16">
        <Loader2 className="h-6 w-6 animate-spin text-[var(--on-surface-variant)]" />
        <button type="button" onClick={onCancelBeforeLoad ?? onCancel}>Cancel</button>
      </div>
    );
  }

  const parentOptions = (allPages ?? []).filter((p) => p.id !== pageId);
  const hasUnlistedParent = parentId !== "" && !parentOptions.some((p) => p.id === parentId);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--on-surface-variant)] hover:text-[var(--on-surface)] transition-colors"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Cancel
        </button>
        <span className="text-xs font-semibold text-[var(--on-surface)] ml-auto">
          {isEdit ? "Edit Page" : "New Page"}
        </span>
      </div>

      {(Object.keys(draft.conflicts) as (keyof DraftValues)[]).filter((field) => draft.conflicts[field]).map((field) => {
        const label = { title: "Title", content: "Content", parentId: "Parent page", tags: "Tags", status: "Status" }[field];
        return <div key={field} role="alert" className="rounded-md border border-[var(--outline-variant)] p-3 text-xs space-x-3">
          <span>{label} changed on the server.</span>
          <button type="button" onClick={() => setDraft((current) => ({
            ...current, conflicts: { ...current.conflicts, [field]: false },
          }))}>Keep my {label}</button>
          <button type="button" onClick={() => setDraft((current) => ({
            ...current,
            values: { ...current.values, [field]: current.saved[field] },
            conflicts: { ...current.conflicts, [field]: false },
          }))}>Use server {label}</button>
        </div>;
      })}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-3">
        <div className="space-y-3 min-w-0">
          <input
            type="text"
            value={title}
            onChange={(e) => setField("title", e.target.value)}
            placeholder="Page title…"
            className="w-full rounded-md border border-[var(--outline-variant)] bg-[var(--surface-container-low)] px-3 py-2 text-base font-semibold text-[var(--on-surface)] placeholder:text-[var(--on-surface-variant)] focus:outline-hidden focus:ring-1 focus:ring-[var(--primary)]"
          />

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPreview(false)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                !preview
                  ? "bg-[var(--surface-container-high)] text-[var(--on-surface)]"
                  : "text-[var(--on-surface-variant)] hover:bg-[var(--surface-container)]"
              }`}
            >
              <Pencil className="h-3.5 w-3.5" /> Write
            </button>
            <button
              type="button"
              onClick={() => setPreview(true)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors ${
                preview
                  ? "bg-[var(--surface-container-high)] text-[var(--on-surface)]"
                  : "text-[var(--on-surface-variant)] hover:bg-[var(--surface-container)]"
              }`}
            >
              <Eye className="h-3.5 w-3.5" /> Preview
            </button>
          </div>

          {preview ? (
            <div className="rounded-md border border-[var(--outline-variant)] bg-[var(--surface)] p-3 min-h-[300px] max-h-[60vh] overflow-y-auto">
              {content.trim() ? (
                <MarkdownContent content={content} />
              ) : (
                <p className="text-xs text-[var(--on-surface-variant)] italic">
                  Nothing to preview yet.
                </p>
              )}
            </div>
          ) : (
            <textarea
              value={content}
              onChange={(e) => setField("content", e.target.value)}
              placeholder="Write page content in markdown…"
              className="w-full rounded-md border border-[var(--outline-variant)] bg-[var(--surface-container-low)] px-3 py-2 text-sm text-[var(--on-surface)] placeholder:text-[var(--on-surface-variant)] focus:outline-hidden focus:ring-1 focus:ring-[var(--primary)] min-h-[300px] max-h-[60vh] resize-y font-mono"
            />
          )}

          <div className="rounded-md border border-[var(--outline-variant)] bg-[var(--surface-container-low)] p-3 space-y-2.5">
            <label className="block">
              <span className="text-[10px] font-semibold text-[var(--on-surface-variant)] uppercase tracking-wider">
                Parent page
              </span>
              <select
                value={parentId}
                onChange={(e) => setField("parentId", e.target.value)}
                className="mt-1 w-full rounded-md border border-[var(--outline-variant)] bg-[var(--surface)] px-2 py-1.5 text-xs text-[var(--on-surface)] focus:outline-hidden focus:ring-1 focus:ring-[var(--primary)]"
              >
                <option value="">— Root page (no parent) —</option>
                {hasUnlistedParent && (
                  <option value={parentId}>Current parent (name unavailable)</option>
                )}
                {parentOptions.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            </label>
            {allPagesError && (
              <WikiReadFailure
                label="parent page options"
                refreshing={allPages !== undefined}
                variant="banner"
                onRetry={() => void refetchAllPages()}
              />
            )}

            <label className="block">
              <span className="text-[10px] font-semibold text-[var(--on-surface-variant)] uppercase tracking-wider">
                Status
              </span>
              <select
                value={status}
                onChange={(e) => setField("status", e.target.value as WikiPageStatus)}
                className="mt-1 w-full rounded-md border border-[var(--outline-variant)] bg-[var(--surface)] px-2 py-1.5 text-xs text-[var(--on-surface)] focus:outline-hidden focus:ring-1 focus:ring-[var(--primary)]"
              >
                <option value="draft">Draft</option>
                <option value="published">Published</option>
              </select>
            </label>

            <div>
              <span className="text-[10px] font-semibold text-[var(--on-surface-variant)] uppercase tracking-wider flex items-center gap-1">
                <Tag className="h-3 w-3" /> Tags
              </span>
              <div className="mt-1 flex flex-wrap gap-1">
                {tags.map((t) => (
                  <span
                    key={t}
                    className="inline-flex items-center gap-0.5 bg-[var(--surface-container-high)] text-[var(--on-surface-variant)] text-[10px] px-1.5 py-0.5 rounded-full"
                  >
                    #{t}
                    <button
                      type="button"
                      onClick={() => removeTag(t)}
                      className="hover:text-[var(--error)]"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </span>
                ))}
              </div>
              <input
                type="text"
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === ",") {
                    e.preventDefault();
                    addTag();
                  }
                }}
                onBlur={addTag}
                placeholder="Add tag…"
                className="mt-1 w-full rounded-md border border-[var(--outline-variant)] bg-[var(--surface)] px-2 py-1 text-xs text-[var(--on-surface)] placeholder:text-[var(--on-surface-variant)] focus:outline-hidden focus:ring-1 focus:ring-[var(--primary)]"
              />
            </div>

            {isEdit && (
              <label className="block">
                <span className="text-[10px] font-semibold text-[var(--on-surface-variant)] uppercase tracking-wider">
                  Edit summary (optional)
                </span>
                <input
                  type="text"
                  value={editSummary}
                  onChange={(e) => setEditSummary(e.target.value)}
                  placeholder="Briefly describe this change…"
                  className="mt-1 w-full rounded-md border border-[var(--outline-variant)] bg-[var(--surface)] px-2 py-1.5 text-xs text-[var(--on-surface)] placeholder:text-[var(--on-surface-variant)] focus:outline-hidden focus:ring-1 focus:ring-[var(--primary)]"
                />
              </label>
            )}
          </div>

          {isEdit && <LinkPicker habitatId={habitatId} pageId={pageId!} />}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleSave}
              disabled={!canSave}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold bg-[var(--primary)] text-[var(--on-primary)] hover:opacity-90 transition-opacity disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {isEdit ? "Save version" : "Create page"}
            </button>
            {isEdit && metadataChanged && !saveMutation.isPending && (
              <button
                type="button"
                onClick={() => {
                  pendingMetadata.current = draft.saved;
                  metadataMutation.mutate({ parentId, tags: [...tags], status });
                }}
                disabled={metadataMutation.isPending || !!metadataConflict}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold border border-[var(--outline-variant)] text-[var(--on-surface)] hover:bg-[var(--surface-container-high)] transition-colors disabled:opacity-50"
              >
                {metadataMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                Save metadata
              </button>
            )}
            {!canSave && !isEdit && (
              <span className="text-[10px] text-[var(--on-surface-variant)]">
                Enter a title and some content to save.
              </span>
            )}
            {saveMutation.isError && (
              <span className="text-[10px] text-[var(--error)] inline-flex items-center gap-1">
                <AlertTriangle className="h-3 w-3" /> Save failed
              </span>
            )}
          </div>
        </div>

        <aside className="lg:border-l lg:border-[var(--outline-variant)] lg:pl-3">
          <AuthoringPanel
            habitatId={habitatId}
            pageId={isEdit ? pageId : undefined}
            contentLength={content.length}
          />
        </aside>
      </div>
    </div>
  );
}
