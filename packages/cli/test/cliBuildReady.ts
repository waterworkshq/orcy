import { inject } from "vitest";

export const CLI_BUILD_ERROR_KEY = "orcyCliBuildError";

declare module "vitest" {
  interface ProvidedContext {
    orcyCliBuildError: string | undefined;
  }
}

export function assertBuiltCliReady(): void {
  const error = inject(CLI_BUILD_ERROR_KEY);
  if (error) throw new Error(error);
}
