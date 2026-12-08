import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "../ui/Dialog.js";
import { Button } from "../ui/Button.js";
import { api } from "../../api/index.js";
import { notify } from "../../lib/toast.js";
import { useSessionLiveness } from "../../lib/sessionState.js";
import { Download } from "lucide-react";

interface AuditExportModalProps {
  habitatId: string;
  open: boolean;
  onClose: () => void;
}

export function AuditExportModal({ habitatId, open, onClose }: AuditExportModalProps) {
  const isSessionActive = useSessionLiveness();
  const fieldId = useId();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [format, setFormat] = useState<"csv" | "json" | "jsonl">("csv");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const [actions, setActions] = useState("");
  const [actorType, setActorType] = useState("");
  const [exporting, setExporting] = useState(false);

  const handleExport = async () => {
    setExporting(true);
    try {
      const params: Record<string, string> = { format };
      if (since) params.since = new Date(since).toISOString();
      if (until) params.until = new Date(until).toISOString();
      if (actions) params.actions = actions;
      if (actorType) params.actorType = actorType;

      const { blob, headers } = await api.audit.export(habitatId, params);
      if (!mounted.current || !isSessionActive()) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `audit-${habitatId.slice(0, 8)}-${new Date().toISOString().split("T")[0]}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      const truncated = headers.get("X-Audit-Result-Truncated");
      const partial = headers.get("X-Audit-Result-Partial");
      if (partial === "true" && truncated === "true") {
        notify.warning("Some source records could not be included, and the export was truncated. Narrow the time range or filters and export again.");
      } else if (partial === "true") {
        notify.warning("Some source records could not be included. This audit export may be incomplete.");
      } else if (truncated === "true") {
        notify.warning("Audit export is incomplete. Narrow the time range or filters and export again.");
      } else if (truncated === "false" && partial === "false") {
        notify.success("Audit log exported");
      } else {
        notify.warning("Audit export completeness could not be determined.");
      }
      onClose();
    } catch (err) {
      if (!mounted.current || !isSessionActive()) return;
      notify.error((err as Error).message);
    } finally {
      if (mounted.current) setExporting(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose}>
      <DialogHeader>
        <DialogTitle>Export Audit Log</DialogTitle>
      </DialogHeader>
      <DialogContent>
        <div className="space-y-4">
          <div>
            <label htmlFor={`${fieldId}-format`} className="block text-xs font-semibold text-[var(--on-surface)] mb-1">Format</label>
            <select id={`${fieldId}-format`}
              value={format}
              onChange={(e) => setFormat(e.target.value as "csv" | "json" | "jsonl")}
              className="w-full bg-[var(--surface-container-high)] text-[var(--on-surface)] text-sm px-3 py-2 rounded border border-[var(--outline-variant)]"
            >
              <option value="csv">CSV (spreadsheets)</option>
              <option value="json">JSON (BI tools)</option>
              <option value="jsonl">JSONL (streaming)</option>
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor={`${fieldId}-from`} className="block text-xs font-semibold text-[var(--on-surface)] mb-1">From</label>
              <input id={`${fieldId}-from`}
                type="date"
                value={since}
                onChange={(e) => setSince(e.target.value)}
                className="w-full bg-[var(--surface-container-high)] text-[var(--on-surface)] text-sm px-3 py-2 rounded border border-[var(--outline-variant)]"
              />
            </div>
            <div>
              <label htmlFor={`${fieldId}-to`} className="block text-xs font-semibold text-[var(--on-surface)] mb-1">To</label>
              <input id={`${fieldId}-to`}
                type="date"
                value={until}
                onChange={(e) => setUntil(e.target.value)}
                className="w-full bg-[var(--surface-container-high)] text-[var(--on-surface)] text-sm px-3 py-2 rounded border border-[var(--outline-variant)]"
              />
            </div>
          </div>

          <div>
            <label htmlFor={`${fieldId}-actions`} className="block text-xs font-semibold text-[var(--on-surface)] mb-1">Actions (comma-separated)</label>
            <input id={`${fieldId}-actions`}
              type="text"
              value={actions}
              onChange={(e) => setActions(e.target.value)}
              placeholder="claimed, submitted, approved"
              className="w-full bg-[var(--surface-container-high)] text-[var(--on-surface)] text-sm px-3 py-2 rounded border border-[var(--outline-variant)] placeholder:text-[var(--on-surface-variant)]/60"
            />
          </div>

          <div>
            <label htmlFor={`${fieldId}-actor-type`} className="block text-xs font-semibold text-[var(--on-surface)] mb-1">Actor Type</label>
            <select id={`${fieldId}-actor-type`}
              value={actorType}
              onChange={(e) => setActorType(e.target.value)}
              className="w-full bg-[var(--surface-container-high)] text-[var(--on-surface)] text-sm px-3 py-2 rounded border border-[var(--outline-variant)]"
            >
              <option value="">All</option>
              <option value="human">Human</option>
              <option value="agent">Agent</option>
              <option value="system">System</option>
              <option value="remote_human">Remote Human</option>
              <option value="remote_orcy">Remote Orcy</option>
              <option value="remote_pod">Remote Pod</option>
            </select>
          </div>
        </div>
      </DialogContent>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={exporting}>
          Cancel
        </Button>
        <Button variant="default" onClick={handleExport} disabled={exporting}>
          <Download className="h-3.5 w-3.5 mr-1.5" />
          {exporting ? "Exporting..." : "Export"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
