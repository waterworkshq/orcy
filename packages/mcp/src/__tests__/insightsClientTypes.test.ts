import { expectTypeOf, it } from "vitest";
import type { KanbanApiClient } from "../api.js";
import type { InsightClient } from "../api/interfaces.js";
import type { ProjectInsight } from "../types.js";

it("declares the served Insights page and list filters on both client surfaces", () => {
  type InsightPage = Promise<{ items: ProjectInsight[]; total: number }>;
  expectTypeOf<ReturnType<KanbanApiClient["getInsights"]>>().toEqualTypeOf<InsightPage>();
  expectTypeOf<InsightClient["getInsights"]>().toEqualTypeOf<KanbanApiClient["getInsights"]>();

  type AcceptedFilters = { signalType?: string; isActive?: boolean; limit?: number; offset?: number };
  expectTypeOf<Parameters<InsightClient["getInsights"]>[1]>().toEqualTypeOf<AcceptedFilters | undefined>();
});
