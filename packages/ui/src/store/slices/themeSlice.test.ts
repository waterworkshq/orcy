import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

async function loadProductionStore() {
  const { useHabitatStore } = await import("../habitatStore.js");
  return useHabitatStore;
}

describe("theme slice persistence", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    localStorage.clear();
    document.documentElement.className = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    document.documentElement.className = "";
  });

  it("hydrates stored light without writing storage and clears the dark class", async () => {
    localStorage.setItem("orcy_theme", "light");
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    const useHabitatStore = await loadProductionStore();

    expect(useHabitatStore.getState().theme).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");
    expect(localStorage.getItem("orcy_theme")).toBe("light");
    expect(setItem).not.toHaveBeenCalled();
  });

  it("hydrates stored dark without writing storage and applies the dark class", async () => {
    localStorage.setItem("orcy_theme", "dark");
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    const useHabitatStore = await loadProductionStore();

    expect(useHabitatStore.getState().theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem("orcy_theme")).toBe("dark");
    expect(setItem).not.toHaveBeenCalled();
  });

  it("defaults to dark without writing storage when the stored theme is absent", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    const useHabitatStore = await loadProductionStore();

    expect(useHabitatStore.getState().theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem("orcy_theme")).toBeNull();
    expect(setItem).not.toHaveBeenCalled();
  });

  it("defaults to dark without writing storage when the stored theme is invalid", async () => {
    localStorage.setItem("orcy_theme", "sepia");
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    const useHabitatStore = await loadProductionStore();

    expect(useHabitatStore.getState().theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem("orcy_theme")).toBe("sepia");
    expect(setItem).not.toHaveBeenCalled();
  });

  it("defaults to dark when storage reads throw", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("storage is blocked", "SecurityError");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    const useHabitatStore = await loadProductionStore();

    expect(getItem).toHaveBeenCalledWith("orcy_theme");
    expect(useHabitatStore.getState().theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(setItem).not.toHaveBeenCalled();
  });

  it("persists explicit setTheme and toggle calls while keeping state, storage and html synchronized", async () => {
    const useHabitatStore = await loadProductionStore();
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    useHabitatStore.getState().setTheme("light");

    expect(useHabitatStore.getState().theme).toBe("light");
    expect(document.documentElement).not.toHaveClass("dark");
    expect(localStorage.getItem("orcy_theme")).toBe("light");
    expect(setItem).toHaveBeenLastCalledWith("orcy_theme", "light");

    setItem.mockClear();
    useHabitatStore.getState().toggleTheme();

    expect(useHabitatStore.getState().theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem("orcy_theme")).toBe("dark");
    expect(setItem).toHaveBeenLastCalledWith("orcy_theme", "dark");
  });

  it("applies explicit theme changes even when storage writes throw", async () => {
    const useHabitatStore = await loadProductionStore();
    localStorage.setItem("orcy_theme", "light");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("storage is blocked", "SecurityError");
    });

    expect(() => useHabitatStore.getState().setTheme("dark")).not.toThrow();

    expect(useHabitatStore.getState().theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem("orcy_theme")).toBe("light");
  });

  it("retains the current theme through session state replacement", async () => {
    localStorage.setItem("orcy_theme", "light");
    const useHabitatStore = await loadProductionStore();

    useHabitatStore.getState().toggleTheme();
    const theme = useHabitatStore.getState().theme;
    useHabitatStore.setState({ ...useHabitatStore.getInitialState(), theme }, true);

    expect(useHabitatStore.getState().theme).toBe("dark");
    expect(document.documentElement).toHaveClass("dark");
    expect(localStorage.getItem("orcy_theme")).toBe("dark");
  });
});
