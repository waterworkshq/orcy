import { inject } from "vitest";

export const CLI_BUILD_ERROR_KEY = "builtCliError" as const;

declare module "vitest" {
  export interface ProvidedContext {
    [CLI_BUILD_ERROR_KEY]: string | null;
  }
}

/** Fail a built-CLI suite before it spawns or packs stale output after a failed watch rebuild. */
export function assertBuiltCliReady(): void {
  const error = inject(CLI_BUILD_ERROR_KEY);
  if (error) throw new Error(error);
}
