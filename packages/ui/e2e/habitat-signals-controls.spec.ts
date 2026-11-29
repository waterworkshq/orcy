import { test, expect } from "@playwright/test";
import { build } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Bundle the real component into an in-memory page, without starting services.
const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
  import { HabitatPulsePanel } from "./src/components/habitat/HabitatPulsePanel.tsx";
  createRoot(document.getElementById("root")).render(
    React.createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      React.createElement(HabitatPulsePanel, { habitatId: "test" })));
`;

test("Signals disclosure and Post work independently with the keyboard", async ({ page }) => {
  const result = await build({
    configFile: false,
    root: uiRoot,
    logLevel: "silent",
    build: {
      write: false,
      rollupOptions: {
        input: "virtual:habitat-controls",
        plugins: [{
          name: "habitat-controls-fixture",
          resolveId(id) {
            if (id === "virtual:habitat-controls") return "\0habitat-controls";
            if (id.startsWith("./src/")) return path.resolve(uiRoot, id);
          },
          load(id) { if (id === "\0habitat-controls") return entry; },
        }],
      },
    },
  });
  if (Array.isArray(result)) throw new Error("Expected a single browser bundle");
  if (!("output" in result)) throw new Error("Expected a browser bundle, not a watcher");
  const chunk = result.output.find((item) => item.type === "chunk");
  if (!chunk) throw new Error("Browser bundle was not generated");

  await page.route("**/*", (route) => route.fulfill({ json: { items: [], total: 0 } }));
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: chunk.code, type: "module" });
  const disclosure = page.getByRole("button", { name: /Habitat Signals/ });
  const post = page.getByRole("button", { name: "Post", exact: true });
  await expect(disclosure).toBeVisible();
  await expect(page.locator("button button")).toHaveCount(0);
  await page.keyboard.press("Tab");
  await expect(disclosure).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(post).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Post Habitat Signal")).toBeVisible();
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "Cancel" }).click();
  await disclosure.focus();
  await page.keyboard.press("Space");
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect(post).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(post).toBeVisible();
});
