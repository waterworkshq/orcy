import { expectTypeOf, it } from "vitest";
import type { Pulse as SharedPulse, WebhookSubscription } from "@orcy/shared";
import type { AgentMessage, ProjectInsight, Pulse, Webhook } from "../types.js";

it("names the Habitat field habitatId on each response type", () => {
  expectTypeOf<Pulse["habitatId"]>().toEqualTypeOf<SharedPulse["habitatId"]>();
  // The served subscription row allows a null (global) habitat; the
  // habitat-scoped MCP Webhook row names the same field as a string.
  expectTypeOf<Webhook["habitatId"]>().toEqualTypeOf<NonNullable<WebhookSubscription["habitatId"]>>();
  expectTypeOf<AgentMessage["habitatId"]>().toEqualTypeOf<string>();
  expectTypeOf<ProjectInsight["habitatId"]>().toEqualTypeOf<string>();
});
