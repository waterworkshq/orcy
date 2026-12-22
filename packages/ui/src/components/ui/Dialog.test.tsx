import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import '@testing-library/jest-dom/vitest';
import React from "react";
import { Dialog, DialogTitle } from "./Dialog.js";

afterEach(() => {
  cleanup();
});

describe("Dialog — conditional render", () => {
  it("renders children when open=true", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>Hello</DialogTitle>
        <p>Body content</p>
      </Dialog>,
    );
    expect(screen.getByText("Hello")).toBeTruthy();
    expect(screen.getByText("Body content")).toBeTruthy();
  });

  it("renders nothing when open=false", () => {
    const { container } = render(
      <Dialog open={false} onClose={vi.fn()}>
        <DialogTitle>Hidden</DialogTitle>
        <p>Should not render</p>
      </Dialog>,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText("Hidden")).toBeNull();
    expect(screen.queryByText("Should not render")).toBeNull();
  });
});

describe("Dialog — a11y wiring", () => {
  it("has role='dialog' and aria-modal='true'", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>My Dialog</DialogTitle>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });

  it("wires aria-labelledby to the DialogTitle id", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>Titled</DialogTitle>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog");
    const title = screen.getByText("Titled");
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(labelledBy).toBe(title.id);
  });

  it("panel uses outline-hidden (v3 invisible-outline semantics) instead of outline-none", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>Outline</DialogTitle>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("outline-hidden");
    expect(dialog.className.split(/\s+/)).not.toContain("outline-none");
  });

  it("panel uses tabIndex=-1 to be programmatically focusable", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>Focusable</DialogTitle>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("tabindex")).toBe("-1");
  });
});

describe("Dialog — escape closes", () => {
  it("fires onClose when Escape is pressed while open", () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose}>
        <DialogTitle>Esc me</DialogTitle>
      </Dialog>,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not fire onClose for Escape while IME composition is active", () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose}>
        <DialogTitle>IME Escape</DialogTitle>
        <input data-testid="ime-input" />
        <button data-testid="ime-next">Next</button>
      </Dialog>,
    );
    const input = screen.getByTestId("ime-input");
    const next = screen.getByTestId("ime-next");
    input.focus();
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    next.focus();
    fireEvent.keyDown(next, { key: "Tab", isComposing: true });
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: "Escape", isComposing: false });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not fire onClose for Escape with legacy IME keyCode 229 while isComposing is false", () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose}>
        <DialogTitle>Legacy IME Escape</DialogTitle>
        <input data-testid="legacy-ime-input" defaultValue="draft text" />
        <button data-testid="legacy-ime-next">Next</button>
      </Dialog>,
    );
    const input = screen.getByTestId("legacy-ime-input") as HTMLInputElement;
    const next = screen.getByTestId("legacy-ime-next");
    const windowKeys: string[] = [];
    const onWindowKey = (e: KeyboardEvent) => {
      windowKeys.push(e.key);
    };
    window.addEventListener("keydown", onWindowKey);
    try {
      input.focus();
      fireEvent.keyDown(input, { key: "Escape", isComposing: false, keyCode: 229 });
      expect(onClose).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("draft text");
      // The IME-cancel Escape must not reach window-level shortcut listeners.
      expect(windowKeys).toEqual([]);

      // Tab trapping stays active even with the legacy IME signal.
      next.focus();
      fireEvent.keyDown(next, { key: "Tab", isComposing: false, keyCode: 229 });
      expect(document.activeElement).toBe(input);
      expect(windowKeys).toEqual(["Tab"]);

      fireEvent.keyDown(input, { key: "Escape", isComposing: false });
      expect(onClose).toHaveBeenCalledTimes(1);
      // Ordinary Escape still stops propagation to window listeners.
      expect(windowKeys).toEqual(["Tab"]);
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });

  it("does not fire onClose for non-Escape keys", () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose}>
        <DialogTitle>Other keys</DialogTitle>
      </Dialog>,
    );
    fireEvent.keyDown(document, { key: "Enter" });
    fireEvent.keyDown(document, { key: "a" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("Dialog — overlay click closes", () => {
  it("fires onClose when the overlay backdrop is clicked", () => {
    const onClose = vi.fn();
    const { container } = render(
      <Dialog open onClose={onClose}>
        <DialogTitle>Click backdrop</DialogTitle>
      </Dialog>,
    );
    // The backdrop is the first fixed overlay inside the dialog wrapper.
    const overlay = container.querySelector('[aria-hidden="true"]') as HTMLElement;
    expect(overlay).toBeTruthy();
    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Dialog — focus trap (Tab / Shift+Tab)", () => {
  it("cycles to first focusable when Tab pressed from last", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>Tab cycle</DialogTitle>
        <input data-testid="first" />
        <input data-testid="second" />
        <input data-testid="last" />
      </Dialog>,
    );
    const first = screen.getByTestId("first");
    const last = screen.getByTestId("last");
    last.focus();
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  it("cycles to last focusable when Shift+Tab pressed from first", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>Shift tab</DialogTitle>
        <input data-testid="first" />
        <input data-testid="last" />
      </Dialog>,
    );
    const first = screen.getByTestId("first");
    const last = screen.getByTestId("last");
    first.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("cancels forward Tab at the only focusable control and keeps focus there", () => {
    render(
      <>
        <Dialog open onClose={vi.fn()}>
          <DialogTitle>Inside</DialogTitle>
          <input data-testid="only" />
        </Dialog>
        <button>Outside</button>
      </>,
    );
    const only = screen.getByTestId("only");
    only.focus();
    expect(only).toHaveFocus();

    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    fireEvent(only, tab);

    expect(tab.defaultPrevented).toBe(true);
    expect(only).toHaveFocus();
  });
});

describe("Dialog — focus management on open", () => {
  it("focuses the panel when no focusable children exist", async () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>No focusables</DialogTitle>
        <p>Just text</p>
      </Dialog>,
    );
    // The Dialog moves focus via requestAnimationFrame.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveFocus();
  });

  it("focuses the first focusable child when present", async () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>Has focusable</DialogTitle>
        <button data-testid="primary">Primary</button>
        <button data-testid="other">Other</button>
      </Dialog>,
    );
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const primary = screen.getByTestId("primary");
    expect(primary).toHaveFocus();
  });

  it("restores focus to the triggering control when a single Dialog closes on Escape", async () => {
    function SingleHarness() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button data-testid="opener" onClick={() => setOpen(true)}>
            Open
          </button>
          <Dialog open={open} onClose={() => setOpen(false)}>
            <DialogTitle>Single</DialogTitle>
            <button data-testid="inside">Inside</button>
          </Dialog>
        </>
      );
    }

    render(<SingleHarness />);
    const opener = screen.getByTestId("opener");
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    const inside = screen.getByTestId("inside");
    await waitFor(() => expect(inside).toHaveFocus());

    fireEvent.keyDown(inside, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("closes only the nested Dialog on Escape, restores outer Dialog focus, then closes outer Dialog on next Escape", async () => {
    function NestedDialogHarness() {
      const [outerOpen, setOuterOpen] = React.useState(false);
      const [innerOpen, setInnerOpen] = React.useState(false);
      return (
        <>
          <button data-testid="page-trigger" onClick={() => setOuterOpen(true)}>
            Open Outer
          </button>
          <Dialog open={outerOpen} onClose={() => setOuterOpen(false)}>
            <DialogTitle>Outer Dialog</DialogTitle>
            <button data-testid="inner-trigger" onClick={() => setInnerOpen(true)}>
              Open Inner
            </button>
            <Dialog open={innerOpen} onClose={() => setInnerOpen(false)}>
              <DialogTitle>Inner Dialog</DialogTitle>
              <button data-testid="inner-action">Inner Action</button>
            </Dialog>
          </Dialog>
        </>
      );
    }

    render(<NestedDialogHarness />);
    const pageTrigger = screen.getByTestId("page-trigger");
    pageTrigger.focus();
    fireEvent.click(pageTrigger);

    const innerTrigger = screen.getByTestId("inner-trigger");
    await waitFor(() => expect(innerTrigger).toHaveFocus());
    fireEvent.click(innerTrigger);
    const innerAction = screen.getByTestId("inner-action");
    await waitFor(() => expect(innerAction).toHaveFocus());

    fireEvent.keyDown(innerAction, { key: "Escape" });
    expect(screen.queryByText("Inner Dialog")).toBeNull();
    expect(screen.getByText("Outer Dialog")).toBeTruthy();
    expect(innerTrigger).toHaveFocus();

    fireEvent.keyDown(innerTrigger, { key: "Escape" });
    expect(screen.queryByText("Outer Dialog")).toBeNull();
    expect(pageTrigger).toHaveFocus();
  });

  it("keeps initially-open nested Dialog topmost over its parent Dialog", async () => {
    function InitiallyOpenNestedHarness() {
      const [outerOpen, setOuterOpen] = React.useState(true);
      const [innerOpen, setInnerOpen] = React.useState(true);
      return (
        <Dialog open={outerOpen} onClose={() => setOuterOpen(false)}>
          <DialogTitle>Outer Initial</DialogTitle>
          <button data-testid="outer-btn">Outer Button</button>
          <Dialog open={innerOpen} onClose={() => setInnerOpen(false)}>
            <DialogTitle>Inner Initial</DialogTitle>
            <button data-testid="inner-btn">Inner Button</button>
          </Dialog>
        </Dialog>
      );
    }

    render(<InitiallyOpenNestedHarness />);
    const innerButton = screen.getByTestId("inner-btn");
    await waitFor(() => expect(innerButton).toHaveFocus());

    fireEvent.keyDown(innerButton, { key: "Escape" });
    expect(screen.queryByText("Inner Initial")).toBeNull();
    expect(screen.getByText("Outer Initial")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId("outer-btn"));

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("Outer Initial")).toBeNull();
  });

  it("wraps Shift+Tab to the last focusable when the dialog panel itself has focus", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        <DialogTitle>Panel Focus</DialogTitle>
        <button data-testid="first">First</button>
        <button data-testid="last">Last</button>
      </Dialog>,
    );

    const dialog = screen.getByRole("dialog");
    dialog.focus();
    expect(document.activeElement).toBe(dialog);

    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByTestId("last"));
  });

  it("falls back inside parent Dialog when a nested Dialog and its trigger unmount in the same commit", async () => {
    function SameCommitTriggerUnmountHarness() {
      const [outerOpen, setOuterOpen] = React.useState(true);
      const [innerOpen, setInnerOpen] = React.useState(false);
      const [showTrigger, setShowTrigger] = React.useState(true);
      return (
        <Dialog open={outerOpen} onClose={() => setOuterOpen(false)}>
          <DialogTitle>Outer</DialogTitle>
          <button data-testid="outer-fallback">Fallback</button>
          {showTrigger && (
            <button data-testid="dynamic-trigger" onClick={() => setInnerOpen(true)}>
              Open Dynamic
            </button>
          )}
          <Dialog
            open={innerOpen}
            onClose={() => {
              setShowTrigger(false);
              setInnerOpen(false);
            }}
          >
            <DialogTitle>Inner</DialogTitle>
            <button data-testid="inner-close">Inside</button>
          </Dialog>
        </Dialog>
      );
    }

    render(<SameCommitTriggerUnmountHarness />);
    const trigger = screen.getByTestId("dynamic-trigger");
    trigger.focus();
    fireEvent.click(trigger);
    const inside = screen.getByTestId("inner-close");
    await waitFor(() => expect(inside).toHaveFocus());

    fireEvent.keyDown(inside, { key: "Escape" });
    expect(screen.queryByText("Inner")).toBeNull();
    expect(screen.queryByTestId("dynamic-trigger")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("outer-fallback"));
  });

  it("does not steal focus from a foreground Dialog when a background Dialog closes programmatically", () => {
    function BackgroundCloseHarness() {
      const [bgOpen, setBgOpen] = React.useState(true);
      const [fgOpen, setFgOpen] = React.useState(true);
      return (
        <>
          <button data-testid="page-btn">Page</button>
          <Dialog open={bgOpen} onClose={() => setBgOpen(false)}>
            <DialogTitle>Background</DialogTitle>
            <button data-testid="bg-btn">BG</button>
          </Dialog>
          <Dialog open={fgOpen} onClose={() => setFgOpen(false)}>
            <DialogTitle>Foreground</DialogTitle>
            <button data-testid="fg-first">FG First</button>
            <button data-testid="fg-active" onClick={() => setBgOpen(false)}>
              Close BG
            </button>
          </Dialog>
        </>
      );
    }

    render(<BackgroundCloseHarness />);
    const fgActive = screen.getByTestId("fg-active");
    fgActive.focus();
    fireEvent.click(fgActive);

    expect(screen.queryByText("Background")).toBeNull();
    expect(screen.getByText("Foreground")).toBeTruthy();
    expect(document.activeElement).toBe(fgActive);
  });
});
