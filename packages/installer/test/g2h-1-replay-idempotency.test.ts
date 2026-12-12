/**
 * G2H.1 — replay idempotency + dedup metadata merge (cold-review Tier 1, T1.2).
 *
 * Locks in the three fixes: (1) record/recordStep/commitJournal upsert metadata
 * instead of first-wins dropping it (so a refreshed hash survives); (2) skill
 * replay preserves user-modified dirs (G6); (3) env replay updates managed
 * endpoint fields while preserving secrets.
 *
 * MOCK BOUNDARY: imports ./helpers/setup.js FIRST.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import "./helpers/setup.js";
import { orcyHome } from "./helpers/setup.js";
import { getContext } from "../src/context.js";
import { record, readManifest } from "../src/manifest.js";
import { getInstallerDir, installSkills } from "../src/skill-installer.js";
import { generateEnvFile, readRegistrationToken } from "../src/env-bootstrap.js";

describe("G2H.1 — dedup metadata merge (record upserts, not first-wins)", () => {
  it("re-record with a changed hash refreshes the entry instead of dropping it", () => {
    const p = path.join(orcyHome(), "bin", "orcy");
    record({ path: p, action: "created" });
    record({ path: p, action: "created", hash: "hash-1" });

    let m = readManifest()!;
    const entry = m.files.find((f) => f.path === p && f.action === "created")!;
    expect(entry.hash).toBe("hash-1");

    // A later update recomputes the hash — it must replace hash-1, not be ignored.
    record({ path: p, action: "created", hash: "hash-2" });
    m = readManifest()!;
    const refreshed = m.files.find((f) => f.path === p && f.action === "created")!;
    expect(refreshed.hash).toBe("hash-2");
    // Still exactly one entry (no duplicate appended).
    expect(m.files.filter((f) => f.path === p && f.action === "created").length).toBe(1);
  });

  it("re-record with undefined metadata never clobbers existing fields", () => {
    const p = path.join(orcyHome(), "bin", "orcy-api");
    record({ path: p, action: "created", hash: "keep-me", backup: "/b" });
    // A later record() that omits hash/backup must not erase them.
    record({ path: p, action: "created" });
    const entry = readManifest()!.files.find((f) => f.path === p && f.action === "created")!;
    expect(entry.hash).toBe("keep-me");
    expect(entry.backup).toBe("/b");
  });
});

describe("G2H.1 — skill replay preserves user-modified dirs (G6)", () => {
  it("re-install copies updated source bytes over an unchanged destination", () => {
    const skillName = "orcy-overview";
    const root = path.join(orcyHome(), "skills");
    const fixture = path.join(orcyHome(), "bundled-skill");
    const sourceFile = path.join(fixture, "SKILL.md");
    const skillFile = path.join(root, skillName, "SKILL.md");
    const bundledSource = path.join(getInstallerDir(), "skills", skillName);
    const original = Buffer.from("# Original skill\n");
    const updated = Buffer.from("# Updated skill\n");
    fs.mkdirSync(fixture);
    fs.writeFileSync(sourceFile, original);

    // Redirect only the bundled source lookup to the disposable fixture.
    const join = path.join;
    const sourceLookup = vi.spyOn(path, "join").mockImplementation((...parts) => {
      const joined = join(...parts);
      return joined === bundledSource ? fixture : joined;
    });
    try {
      installSkills(getContext(), [root], [skillName]);
      expect(fs.readFileSync(skillFile)).toEqual(original);

      fs.writeFileSync(sourceFile, updated);
      installSkills(getContext(), [root], [skillName]);
      expect(fs.readFileSync(skillFile)).toEqual(updated);
    } finally {
      sourceLookup.mockRestore();
    }
  });

  it("re-install preserves a user-modified skill dir instead of overwriting", () => {
    const root = path.join(orcyHome(), "skills");
    installSkills(getContext(), [root], ["orcy-cli-usage"]);
    const dest = path.join(root, "orcy-cli-usage");

    // Simulate a user edit (changes the dir hash).
    fs.appendFileSync(path.join(dest, "SKILL.md"), "\n<!-- user edit -->\n");

    const beforeEdit = fs.readFileSync(path.join(dest, "SKILL.md"), "utf-8");
    installSkills(getContext(), [root], ["orcy-cli-usage"]);
    // User edit preserved — not overwritten by the re-install.
    expect(fs.readFileSync(path.join(dest, "SKILL.md"), "utf-8")).toBe(beforeEdit);
  });
});

describe("G2H.1 — env replay updates managed endpoint fields, preserves secrets", () => {
  it("update applies a changed port/host while keeping existing secrets", () => {
    const envPath = path.join(orcyHome(), ".env");
    // Seed an existing .env with both secrets + an old endpoint.
    fs.writeFileSync(
      envPath,
      [
        "PORT=9999",
        "HOST=0.0.0.0",
        "JWT_SECRET=secret-keep-me",
        "ORCY_REGISTRATION_TOKEN=token-keep-me",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    generateEnvFile(getContext(), { port: 4000, host: "127.0.0.1" });

    const after = fs.readFileSync(envPath, "utf-8");
    // Managed endpoint fields reflect the new intent.
    expect(after).toContain("PORT=4000");
    expect(after).toContain("HOST=127.0.0.1");
    expect(after).toContain("ORCY_API_URL=http://127.0.0.1:4000");
    // Secrets preserved (not regenerated).
    expect(after).toContain("JWT_SECRET=secret-keep-me");
    expect(after).toContain("ORCY_REGISTRATION_TOKEN=token-keep-me");
  });

  it("preserves secrets written with whitespace before `=` (valid dotenv) without appending replacements", () => {
    const envPath = path.join(orcyHome(), ".env");
    // The API's dotenv loader accepts whitespace before `=`; the replay reader
    // must recognise those assignments as the same keys, not as missing secrets.
    fs.writeFileSync(
      envPath,
      [
        "PORT =9999",
        "HOST=0.0.0.0",
        "  export JWT_SECRET =secret-keep-me",
        "ORCY_REGISTRATION_TOKEN\t=token-keep-me",
        "CUSTOM_KEEP=keepme",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    generateEnvFile(getContext(), { port: 4000, host: "127.0.0.1" });

    const after = fs.readFileSync(envPath, "utf-8");
    const lines = after.trim().split("\n");
    // Exactly one canonical line per key, carrying the original effective value
    // — no generated replacement appended alongside the padded original.
    expect(lines.filter((l) => l.startsWith("JWT_SECRET"))).toEqual([
      "JWT_SECRET=secret-keep-me",
    ]);
    expect(lines.filter((l) => l.startsWith("ORCY_REGISTRATION_TOKEN"))).toEqual([
      "ORCY_REGISTRATION_TOKEN=token-keep-me",
    ]);
    // Managed endpoint fields still take the update intent, once each.
    expect(lines.filter((l) => l.startsWith("PORT"))).toEqual(["PORT=4000"]);
    expect(lines.filter((l) => l.startsWith("HOST"))).toEqual(["HOST=127.0.0.1"]);
    expect(lines.filter((l) => l.startsWith("ORCY_API_URL"))).toEqual([
      "ORCY_API_URL=http://127.0.0.1:4000",
    ]);
    // Untouched settings survive, and the pre-replay backup still exists.
    expect(after).toContain("CUSTOM_KEEP=keepme");
    expect(fs.readdirSync(orcyHome()).some((f) => f.startsWith(".env.bak."))).toBe(true);

    // Repeating the replay is idempotent: byte-identical result, secrets intact.
    generateEnvFile(getContext(), { port: 4000, host: "127.0.0.1" });
    expect(fs.readFileSync(envPath, "utf-8")).toBe(after);
  });

  it("readRegistrationToken recognises padded and export-prefixed assignments", () => {
    const envPath = path.join(orcyHome(), ".env");
    fs.writeFileSync(envPath, "ORCY_REGISTRATION_TOKEN\t=token-keep-me\n", { mode: 0o600 });
    expect(readRegistrationToken()).toBe("token-keep-me");

    fs.writeFileSync(envPath, "  export ORCY_REGISTRATION_TOKEN =token-keep-me\n", {
      mode: 0o600,
    });
    expect(readRegistrationToken()).toBe("token-keep-me");

    // Quoted values read back unquoted, as the API's dotenv loader sees them;
    // a quote-only value is absent, not a literal two-character token.
    fs.writeFileSync(envPath, 'ORCY_REGISTRATION_TOKEN="token-keep-me"\n', { mode: 0o600 });
    expect(readRegistrationToken()).toBe("token-keep-me");
    // Whitespace inside quotes is part of the dotenv-effective value.
    fs.writeFileSync(envPath, 'ORCY_REGISTRATION_TOKEN=" token-keep-me "\n', { mode: 0o600 });
    expect(readRegistrationToken()).toBe(" token-keep-me ");
    // A whitespace-only value is absent, even though preserved verbatim above.
    fs.writeFileSync(envPath, 'ORCY_REGISTRATION_TOKEN=" "\n', { mode: 0o600 });
    expect(readRegistrationToken()).toBeNull();
    fs.writeFileSync(envPath, 'ORCY_REGISTRATION_TOKEN=""\n', { mode: 0o600 });
    expect(readRegistrationToken()).toBeNull();
  });

  it("readRegistrationToken returns the last duplicated assignment, as dotenv does", () => {
    const envPath = path.join(orcyHome(), ".env");
    // dotenv keeps the last occurrence of a duplicated key, so the reader
    // returns the second line's value — not the stale first one.
    fs.writeFileSync(
      envPath,
      "ORCY_REGISTRATION_TOKEN=stale\nORCY_REGISTRATION_TOKEN=fresh\n",
      { mode: 0o600 },
    );
    expect(readRegistrationToken()).toBe("fresh");
  });

  it("treats blank and quote-only secret values as missing, but preserves quoted values", () => {
    const envPath = path.join(orcyHome(), ".env");
    // dotenv reads whitespace-only and `""` values back as empty: those are
    // missing secrets, not present ones to persist.
    fs.writeFileSync(
      envPath,
      ["PORT=9999", "JWT_SECRET = ", 'ORCY_REGISTRATION_TOKEN=""'].join("\n") + "\n",
      { mode: 0o600 },
    );

    generateEnvFile(getContext(), { port: 4000, host: "127.0.0.1" });

    let lines = fs.readFileSync(envPath, "utf-8").trim().split("\n");
    expect(lines.find((l) => l.startsWith("JWT_SECRET="))).toMatch(
      /^JWT_SECRET=[0-9a-f]{128}$/,
    );
    expect(lines.find((l) => l.startsWith("ORCY_REGISTRATION_TOKEN="))).toMatch(
      /^ORCY_REGISTRATION_TOKEN=[0-9a-f]{64}$/,
    );

    // A quoted non-empty value is present and preserved verbatim.
    fs.writeFileSync(
      envPath,
      ["PORT=9999", 'JWT_SECRET="quoted-keep-me"', "ORCY_REGISTRATION_TOKEN=token-keep-me"].join(
        "\n",
      ) + "\n",
      { mode: 0o600 },
    );
    generateEnvFile(getContext(), { port: 4000, host: "127.0.0.1" });
    lines = fs.readFileSync(envPath, "utf-8").trim().split("\n");
    expect(lines.filter((l) => l.startsWith("JWT_SECRET"))).toEqual([
      'JWT_SECRET="quoted-keep-me"',
    ]);
    expect(lines.filter((l) => l.startsWith("ORCY_REGISTRATION_TOKEN"))).toEqual([
      "ORCY_REGISTRATION_TOKEN=token-keep-me",
    ]);
  });

  it("generates secrets that are absent from an existing .env", () => {
    const envPath = path.join(orcyHome(), ".env");
    fs.writeFileSync(envPath, "PORT=9999\nCUSTOM_KEEP=keepme\n", { mode: 0o600 });

    generateEnvFile(getContext(), { port: 4000, host: "127.0.0.1" });

    const after = fs.readFileSync(envPath, "utf-8");
    const lines = after.trim().split("\n");
    const jwt = lines.find((l) => l.startsWith("JWT_SECRET="));
    const token = lines.find((l) => l.startsWith("ORCY_REGISTRATION_TOKEN="));
    expect(jwt).toMatch(/^JWT_SECRET=[0-9a-f]{128}$/);
    expect(token).toMatch(/^ORCY_REGISTRATION_TOKEN=[0-9a-f]{64}$/);
    expect(after).toContain("PORT=4000");
    expect(after).toContain("CUSTOM_KEEP=keepme");
  });
});
