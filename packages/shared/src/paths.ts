import path from "path";
import os from "os";

// Vite's browser placeholders throw when a Node member is read. Keep each
// property access inside the Node branch, including in the dev server.

const isBrowser = typeof (globalThis as Record<string, unknown>).window !== "undefined";

/** Absolute path to the user's `.orcy` directory under their home folder, the root for all on-disk Orcy state. */
export const ORCY_HOME = isBrowser ? "" : path.join(os.homedir(), ".orcy");

/** Canonical filesystem layout derived from {@link ORCY_HOME}: subdirectories and files (bin, ui, env, credentials, database, run, logs) used across packages. */
export const ORCY_PATHS = {
  home: ORCY_HOME,
  bin: isBrowser ? "" : path.join(ORCY_HOME, "bin"),
  ui: isBrowser ? "" : path.join(ORCY_HOME, "ui"),
  envFile: isBrowser ? "" : path.join(ORCY_HOME, ".env"),
  credentialsFile: isBrowser ? "" : path.join(ORCY_HOME, "credentials.json"),
  databaseFile: isBrowser ? "" : path.join(ORCY_HOME, "orcy.db"),
  run: isBrowser ? "" : path.join(ORCY_HOME, "run"),
  logs: isBrowser ? "" : path.join(ORCY_HOME, "logs"),
} as const;
