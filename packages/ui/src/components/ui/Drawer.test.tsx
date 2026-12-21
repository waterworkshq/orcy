import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import React from "react";
import { Drawer } from "./Drawer.js";
import { HelpDrawer } from "./HelpDrawer.js";

afterEach(() => {
  cleanup();
});

describe("Drawer — conditional render", () => {
  it("renders children when open=true", () => {
    render(
      <Drawer open onClose={vi.fn()}>
        <h2 id="title">Drawer Title</h2>
        <p>Drawer body</p>
      </Drawer>,
    );
    expect(screen.getByText("Drawer Title")).toBeTruthy();
    expect(screen.getByText("Drawer body")).toBeTruthy();
  });

  it("renders nothing when open=false", () => {
    const { container } = render(
      <Drawer open={false} onClose={vi.fn()}>
        <h2>Hidden</h2>
      </Drawer>,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText("Hidden")).toBeNull();
  });
});

describe("Drawer — a11y wiring", () => {
  it("has role='dialog' and aria-modal='true'", () => {
    render(
      <Drawer open onClose={vi.fn()}>
        <h2 id="title">Modal-ish</h2>
      </Drawer>,
    );
    const panel = screen.getByRole("dialog");
    expect(panel.getAttribute("aria-modal")).toBe("true");
  });

  it("uses aria-labelledby from prop when provided", () => {
    render(
      <Drawer open onClose={vi.fn()} aria-labelledby="custom-title-id">
        <h2 id="custom-title-id">Labelled</h2>
      </Drawer>,
    );
    const panel = screen.getByRole("dialog");
    expect(panel).toHaveAttribute("aria-labelledby", "custom-title-id");
    expect(panel).toHaveAccessibleName("Labelled");
  });

  it("auto-generates an aria-labelledby when not provided", () => {
    const first = render(<Drawer open onClose={vi.fn()}>First panel</Drawer>);
    const firstId = screen.getByRole("dialog").getAttribute("aria-labelledby");
    expect(firstId).toMatch(/\S/);
    first.unmount();

    render(<Drawer open onClose={vi.fn()}>Second panel</Drawer>);
    const secondId = screen.getByRole("dialog").getAttribute("aria-labelledby");
    expect(secondId).toMatch(/\S/);
    expect(secondId).not.toBe(firstId);
  });

  it("uses the generated heading ID supplied by HelpDrawer to name its dialog", () => {
    render(
      <HelpDrawer isOpen onClose={vi.fn()}>
        Help content
      </HelpDrawer>,
    );
    const heading = screen.getByRole("heading", { name: "Help" });
    const panel = screen.getByRole("dialog", { name: "Help" });
    expect(panel).toHaveAttribute("aria-labelledby", heading.id);
  });

  it("panel uses outline-hidden (v3 invisible-outline semantics) instead of outline-none", () => {
    render(
      <Drawer open onClose={vi.fn()}>
        <h2>Outline</h2>
      </Drawer>,
    );
    const panel = screen.getByRole("dialog");
    expect(panel).toHaveClass("outline-hidden");
    expect(panel.className.split(/\s+/)).not.toContain("outline-none");
  });

  it("panel is programmatically focusable (tabIndex=-1)", () => {
    render(
      <Drawer open onClose={vi.fn()}>
        <h2>Focusable</h2>
      </Drawer>,
    );
    const panel = screen.getByRole("dialog");
    expect(panel.getAttribute("tabindex")).toBe("-1");
  });
});

describe("Drawer — escape closes", () => {
  it("fires onClose when Escape is pressed while open", () => {
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose}>
        <h2>Esc me</h2>
      </Drawer>,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not fire onClose for Escape with legacy IME keyCode 229 while isComposing is false", () => {
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose}>
        <h2 id="legacy-ime-title">Legacy IME Escape</h2>
        <input data-testid="legacy-ime-input" defaultValue="draft text" />
        <button data-testid="legacy-ime-next">Next</button>
      </Drawer>,
    );
    const input = screen.getByTestId("legacy-ime-input") as HTMLInputElement;
    const next = screen.getByTestId("legacy-ime-next");
    input.focus();
    fireEvent.keyDown(input, { key: "Escape", isComposing: false, keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("draft text");

    // Tab trapping stays active even with the legacy IME signal.
    next.focus();
    fireEvent.keyDown(next, { key: "Tab", isComposing: false, keyCode: 229 });
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: "Escape", isComposing: false });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not fire onClose for non-Escape keys", () => {
    const onClose = vi.fn();
    render(
      <Drawer open onClose={onClose}>
        <h2>Other keys</h2>
      </Drawer>,
    );
    fireEvent.keyDown(document, { key: " " });
    fireEvent.keyDown(document, { key: "Tab" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("Drawer — overlay click closes", () => {
  it("fires onClose when backdrop overlay is clicked", () => {
    const onClose = vi.fn();
    const { container } = render(
      <Drawer open onClose={onClose}>
        <h2>Backdrop click</h2>
      </Drawer>,
    );
    const overlay = container.querySelector('[aria-hidden="true"]') as HTMLElement;
    expect(overlay).toBeTruthy();
    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Drawer — focus management", () => {
  it("focuses the panel when no focusable children exist", async () => {
    render(
      <Drawer open onClose={vi.fn()}>
        <p>Plain text only</p>
      </Drawer>,
    );
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const panel = screen.getByRole("dialog");
    expect(panel).toHaveFocus();
  });

  it("focuses the first focusable child when present", async () => {
    render(
      <Drawer open onClose={vi.fn()}>
        <button data-testid="primary">Primary Action</button>
        <button data-testid="secondary">Other</button>
      </Drawer>,
    );
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const primary = screen.getByTestId("primary");
    expect(primary).toHaveFocus();
  });

  it("cycles focus forward (Tab on last wraps to first)", () => {
    render(
      <Drawer open onClose={vi.fn()}>
        <input data-testid="first" />
        <input data-testid="last" />
      </Drawer>,
    );
    const last = screen.getByTestId("last");
    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByTestId("first"));
  });

  it("cycles focus backward (Shift+Tab on first wraps to last)", () => {
    render(
      <Drawer open onClose={vi.fn()}>
        <input data-testid="first" />
        <input data-testid="last" />
      </Drawer>,
    );
    screen.getByTestId("first").focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByTestId("last"));
  });
});
