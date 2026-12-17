import { expectTypeOf, it } from "vitest";
import type { Pulse as SharedPulse, WebhookSubscription } from "@orcy/shared";
import type { AgentMessage, ProjectInsight, Pulse, Webhook } from "../types.js";

it("names the Habitat field habitatId on each response type", () => {
  expectTypeOf<Pulse["habitatId"]>().toEqualTypeOf<SharedPulse["habitatId"]>();
  expectTypeOf<Webhook["habitatId"]>().toEqualTypeOf<WebhookSubscription["habitatId"]>();
  expectTypeOf<AgentMessage["habitatId"]>().toEqualTypeOf<string>();
  expectTypeOf<ProjectInsight["habitatId"]>().toEqualTypeOf<string>();
});
