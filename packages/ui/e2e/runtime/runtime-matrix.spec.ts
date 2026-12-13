import { test, expect } from "@playwright/test";
import { build } from "vite";
import { fileURLToPath } from "node:url";

test("theme toggle, modal keyboard focus and column creation callback after POST", async ({ page, browser }) => {
  console.log(browser.browserType().name(), browser.version());
  const bundle = await build({
    configFile: false,
    root: fileURLToPath(new URL("../../", import.meta.url)),
    logLevel: "error",
    build: {
      write: false,
      rolldownOptions: { input: "e2e/runtime/runtime-board.tsx" },
    },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (Array.isArray(bundle) || !("output" in bundle)) throw new Error("Expected one bundle");
  const script = bundle.output.find((item) => item.type === "chunk" && item.isEntry);
  const css = bundle.output.find((item) => item.type === "asset" && item.fileName.endsWith(".css"));
  if (script?.type !== "chunk" || css?.type !== "asset") throw new Error("Missing JS or CSS");

  // A real origin for localStorage, with no live API, database or listening port.
  await page.route("**/*", (route) => {
    const request = route.request();
    if (request.url() === "https://orcy.test/") {
      return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    }
    if (request.method() === "POST" && request.url() === "https://orcy.test/api/habitats/fixture/columns") {
      return route.fulfill({ json: { column: request.postDataJSON() } });
    }
    return route.abort();
  });
  await page.goto("https://orcy.test/");
  const stylesheet = typeof css.source === "string" ? css.source : new TextDecoder().decode(css.source);
  await page.addStyleTag({ content: stylesheet });
  await page.addScriptTag({ type: "module", content: script.code });

  const background = () => page.locator("output").evaluate((element) => getComputedStyle(element).backgroundColor);
  const light = await background();
  const toggle = page.getByRole("button", { name: "Toggle theme" });
  const storedTheme = () => page.evaluate(() => localStorage.getItem("orcy_theme"));
  await toggle.click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await expect.poll(background).not.toBe(light);
  expect(await storedTheme()).toBe("dark");
  await toggle.click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await expect.poll(background).toBe(light);
  expect(await storedTheme()).toBe("light");

  const add = page.getByRole("button", { name: "Add column" });
  await add.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Add Column" });
  const name = dialog.getByPlaceholder("Column name");
  await expect(name).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  const create = dialog.getByRole("button", { name: "Create Column" });
  await expect(create).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(name).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(add).toBeFocused();
  await page.keyboard.press("Enter");
  await name.fill("Review");
  await create.click();
  await expect(dialog).toBeHidden();
  // The fixture displays the name passed to the dialog's onAdd callback.
  await expect(page.locator("output")).toHaveText("Review");
});
