import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { ORCY_PATHS } from "@orcy/shared";
import type { InstallContext } from "./context.js";
import { backupFile } from "./writers/index.js";

export function generateSecret(length = 32): string {
  return randomBytes(length).toString("hex");
}

export interface EnvConfig {
  port: number;
  host: string;
}

// Match the API's dotenv parser: whitespace around the key (including before
// `=`) and an optional `export` prefix do not change the key. Shared by both
// .env readers in this file so they cannot drift apart again.
function normalizeEnvKey(rawKey: string): string {
  return rawKey.trim().replace(/^export\s+/, "");
}

// The dotenv-effective value of a raw .env value: surrounding whitespace is
// dropped and one pair of matching surrounding quotes is unwrapped, the way
// the API's dotenv loader reads it. Shared by both readers in this file.
function effectiveEnvValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

// A secret counts as present only when its dotenv-effective value is
// non-empty: whitespace-only and quote-only (`""` / `''`) values read back
// as empty, so they are treated as missing and regenerated below. Present
// values are still stored verbatim — this only judges presence.
function hasSecretValue(value: string | undefined): boolean {
  return value !== undefined && effectiveEnvValue(value).trim().length > 0;
}

export function generateEnvFile(ctx: InstallContext, config: EnvConfig): void {
  const envPath = path.join(ctx.orcyHome, ".env");

  if (fs.existsSync(envPath)) {
    const existing = fs.readFileSync(envPath, "utf-8");
    const lines = existing.split("\n");
    backupFile(envPath);
    const entries: Record<string, string> = {};
    for (const line of lines) {
      const idx = line.indexOf("=");
      if (idx > 0) {
        const key = normalizeEnvKey(line.slice(0, idx));
        if (key) entries[key] = line.slice(idx + 1);
      }
    }
    const hadSecrets =
      hasSecretValue(entries["JWT_SECRET"]) &&
      hasSecretValue(entries["ORCY_REGISTRATION_TOKEN"]);
    // Secrets are preserved — generated only if absent, never regenerated.
    if (!hasSecretValue(entries["JWT_SECRET"])) entries["JWT_SECRET"] = generateSecret(64);
    if (!hasSecretValue(entries["ORCY_REGISTRATION_TOKEN"]))
      entries["ORCY_REGISTRATION_TOKEN"] = generateSecret(32);
    // Managed endpoint fields always reflect the install intent (G2H.1: an update
    // with a changed port/host must reach .env, not no-op because secrets exist).
    entries["PORT"] = String(config.port);
    entries["HOST"] = config.host;
    entries["ORCY_API_URL"] = `http://${config.host}:${config.port}`;
    if (!entries["LOG_LEVEL"]) entries["LOG_LEVEL"] = "info";
    if (!entries["NODE_ENV"]) entries["NODE_ENV"] = "production";
    const updated =
      Object.entries(entries)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") + "\n";
    fs.writeFileSync(envPath, updated, { mode: 0o600 });
    // Don't track .env in manifest — it's preserved on uninstall.
    console.log(
      hadSecrets
        ? "    Refreshed ~/.orcy/.env endpoint (secrets preserved)"
        : "    Updated existing .env with missing secrets",
    );
    return;
  }

  const content =
    [
      `PORT=${config.port}`,
      `HOST=${config.host}`,
      `JWT_SECRET=${generateSecret(64)}`,
      `ORCY_REGISTRATION_TOKEN=${generateSecret(32)}`,
      `ORCY_API_URL=http://${config.host}:${config.port}`,
      `LOG_LEVEL=info`,
      `NODE_ENV=production`,
    ].join("\n") + "\n";

  fs.mkdirSync(ctx.orcyHome, { recursive: true });
  fs.writeFileSync(envPath, content, { mode: 0o600 });
  // Don't track .env in manifest — it's preserved on uninstall
  console.log("    Generated ~/.orcy/.env with secrets");
}

export function readRegistrationToken(): string | null {
  const envPath = ORCY_PATHS.envFile;
  if (!fs.existsSync(envPath)) return null;
  const lines = fs.readFileSync(envPath, "utf-8").split("\n");
  let token: string | null = null;
  for (const line of lines) {
    const idx = line.indexOf("=");
    if (idx > 0 && normalizeEnvKey(line.slice(0, idx)) === "ORCY_REGISTRATION_TOKEN") {
      // dotenv keeps the last occurrence of a duplicated key, so keep
      // scanning: the effective token is the last match (or null if blank).
      // Presence is judged trimmed (as in hasSecretValue) but the returned
      // value is preserved verbatim, quoted whitespace included.
      const value = effectiveEnvValue(line.slice(idx + 1));
      token = value.trim().length > 0 ? value : null;
    }
  }
  return token;
}
