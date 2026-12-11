import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import "./helpers/setup.js";
import {
  readManifest,
  countEntries,
  createAgentConfigDir,
  defaultSkillRoot,
  tempHome,
  orcyHome,
  manifestPath,
} from "./helpers/setup.js";
import { wizard } from "../src/wizard.js";
import { getContext } from "../src/context.js";
import { updateInstall } from "../src/lifecycle.js";

describe("update", () => {
  it("should replay MCP config writes and skill installation on update", async () => {
    createAgentConfigDir();
    await wizard({
      components: ["cli", "api", "mcp"],
      mcpClients: ["claude-code"],
      patchFiles: [],
      skillRoots: [defaultSkillRoot()],
      interactive: false,
    });

    const mergedBefore = countEntries((e) => e.action === "merged-json");
    const copiedBefore = countEntries((e) => e.action === "copied");
    expect(mergedBefore, "precondition: MCP config written during install").toBeGreaterThanOrEqual(1);
    expect(copiedBefore, "precondition: skills copied during install").toBeGreaterThanOrEqual(1);

    // Delete MCP config + a skill dir so we can prove update replays them.
    const mcpConfigPath = path.join(tempHome(), ".claude", "settings.json");
    expect(fs.existsSync(mcpConfigPath), "precondition: MCP config exists after install").toBe(true);
    fs.unlinkSync(mcpConfigPath);

    const skillDir = path.join(defaultSkillRoot(), "orcy-overview");
    expect(fs.existsSync(skillDir), "precondition: skill dir exists after install").toBe(true);
    fs.rmSync(skillDir, { recursive: true });

    const ctx = getContext();
    await updateInstall(ctx);

    // Update replayed MCP config — file re-created with orcy server block.
    expect(fs.existsSync(mcpConfigPath), "MCP config re-created by update replay").toBe(true);
    const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf-8"));
    expect(mcpConfig.mcpServers?.orcy).toBeDefined();

    // Update replayed skills — dir re-created.
    expect(fs.existsSync(skillDir), "skill dir re-created by update replay").toBe(true);

    // Manifest dedup (P1.1 {path, action}) prevents duplicate entries — counts unchanged.
    expect(countEntries((e) => e.action === "merged-json")).toBe(mergedBefore);
    expect(countEntries((e) => e.action === "copied")).toBe(copiedBefore);
    expect(readManifest()).not.toBeNull();
  });

  it("update replay preserves secrets written with whitespace before `=`", async () => {
    await wizard({
      components: ["api"],
      mcpClients: [],
      patchFiles: [],
      skillRoots: [],
      interactive: false,
    });
    const intent = (
      JSON.parse(fs.readFileSync(manifestPath(), "utf-8")) as {
        intent?: { apiConfig?: { port: number; host: string } };
      }
    ).intent?.apiConfig;
    expect(intent, "precondition: install recorded endpoint intent").toBeDefined();

    const envPath = path.join(orcyHome(), ".env");
    fs.writeFileSync(
      envPath,
      [
        "PORT=9999",
        "HOST=0.0.0.0",
        "JWT_SECRET =secret-keep-me",
        "ORCY_REGISTRATION_TOKEN\t=token-keep-me",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    await updateInstall(getContext());

    const lines = fs.readFileSync(envPath, "utf-8").trim().split("\n");
    // Effective secrets unchanged: exactly one canonical line each, no
    // generated replacement appended alongside the padded original.
    expect(lines.filter((l) => l.startsWith("JWT_SECRET"))).toEqual([
      "JWT_SECRET=secret-keep-me",
    ]);
    expect(lines.filter((l) => l.startsWith("ORCY_REGISTRATION_TOKEN"))).toEqual([
      "ORCY_REGISTRATION_TOKEN=token-keep-me",
    ]);
    // Managed endpoint fields took the recorded intent.
    expect(lines.filter((l) => l.startsWith("PORT"))).toEqual([`PORT=${intent!.port}`]);
    expect(lines.filter((l) => l.startsWith("ORCY_API_URL"))).toEqual([
      `ORCY_API_URL=http://${intent!.host}:${intent!.port}`,
    ]);
  });

  it("older manifests without endpoint intent leave .env untouched on update", async () => {
    await wizard({
      components: ["api"],
      mcpClients: [],
      patchFiles: [],
      skillRoots: [],
      interactive: false,
    });
    // Simulate an older install: no recorded intent.
    const mp = manifestPath();
    const manifest = JSON.parse(fs.readFileSync(mp, "utf-8")) as Record<string, unknown>;
    delete manifest["intent"];
    fs.writeFileSync(mp, JSON.stringify(manifest, null, 2));

    const envPath = path.join(orcyHome(), ".env");
    const seeded = "PORT=9999\nJWT_SECRET =secret-keep-me\nORCY_REGISTRATION_TOKEN=token-keep-me\n";
    fs.writeFileSync(envPath, seeded, { mode: 0o600 });

    await updateInstall(getContext());

    expect(fs.readFileSync(envPath, "utf-8")).toBe(seeded);
  });
});
