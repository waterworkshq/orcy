import * as React from "react";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface OverlayEntry {
  id: symbol;
  panelRef: React.RefObject<HTMLDivElement | null>;
}

const overlayStack: OverlayEntry[] = [];

function getTopmostOverlay(): OverlayEntry | undefined {
  return overlayStack[overlayStack.length - 1];
}

function isTopmostOverlay(id: symbol): boolean {
  return getTopmostOverlay()?.id === id;
}

function focusPanelOrFirst(panel: HTMLElement): void {
  const firstFocusable = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
  if (firstFocusable) {
    firstFocusable.focus();
  } else {
    panel.focus();
  }
}

interface UseModalOverlayOptions {
  open: boolean;
  onClose: () => void;
  panelRef: React.RefObject<HTMLDivElement | null>;
}

/**
 * Coordinates stack-based Escape dismissal, Tab focus trapping, and
 * open/close focus restoration across shared modal overlays (Dialog/Drawer).
 */
export function useModalOverlay({ open, onClose, panelRef }: UseModalOverlayOptions): void {
  const onCloseRef = React.useRef(onClose);
  React.useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });
  const previouslyFocusedRef = React.useRef<HTMLElement | null>(null);

  React.useLayoutEffect(() => {
    if (!open) return;

    const overlayId = Symbol("modal-overlay");
    const mountedPanel = panelRef.current;
    // React mounts child effects before parent effects; when nested overlays
    // mount open in the same commit, insert the ancestor before its descendants
    // so the innermost overlay remains topmost.
    const descendantIdx = mountedPanel
      ? overlayStack.findIndex((entry) => {
          const existingPanel = entry.panelRef.current;
          return (
            existingPanel !== null &&
            existingPanel !== mountedPanel &&
            mountedPanel.contains(existingPanel)
          );
        })
      : -1;
    if (descendantIdx !== -1) {
      overlayStack.splice(descendantIdx, 0, { id: overlayId, panelRef });
    } else {
      overlayStack.push({ id: overlayId, panelRef });
    }
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;

    // Defer focus until after the panel mounts so focusable children are present.
    const raf = requestAnimationFrame(() => {
      if (!isTopmostOverlay(overlayId)) return;
      const panel = panelRef.current;
      if (!panel) return;
      focusPanelOrFirst(panel);
    });

    const handleKey = (e: KeyboardEvent) => {
      // Only the topmost active overlay owns Escape and Tab trapping.
      if (!isTopmostOverlay(overlayId)) return;
      if (e.key === "Escape") {
        // Prevent window-level shortcuts (e.g. HabitatPage) from closing an underlying drawer/dialog.
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
      if (focusable.length === 0) {
        // Keep focus inside the panel even if it has no focusable children.
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (e.shiftKey && (active === first || active === panel || !panel.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !panel.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKey);

    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", handleKey);

      const idx = overlayStack.findIndex((entry) => entry.id === overlayId);
      if (idx !== -1) {
        overlayStack.splice(idx, 1);
      }

      const previous = previouslyFocusedRef.current;
      const parentPanel = getTopmostOverlay()?.panelRef.current ?? null;
      if (parentPanel && document.contains(parentPanel)) {
        // When an underlying overlay remains open, keep restored focus inside it
        // (falling back to the parent panel if the original trigger unmounted).
        if (
          previous &&
          typeof previous.focus === "function" &&
          document.contains(previous) &&
          parentPanel.contains(previous)
        ) {
          previous.focus();
        } else {
          focusPanelOrFirst(parentPanel);
        }
      } else if (previous && typeof previous.focus === "function" && document.contains(previous)) {
        previous.focus();
      }
    };
  }, [open, panelRef]);
}
