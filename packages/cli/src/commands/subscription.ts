import { withErrorHandling } from "../error-handler.js";

const UNAVAILABLE =
  "This CLI does not toggle subscriptions over HTTP. Use the served Habitat stream GET /sse/habitats/:id/stream instead; see the installed orcy-cli-usage guide.";

/** Registers the `orcy subscription` subcommands (subscribe, unsubscribe) on the given {@link Command}. Both stay registered so existing scripts get the diagnostic below instead of an unknown-command error; neither makes a network request. */
export function registerSubscriptionCommands(program: any) {
  const sub = program
    .command("subscription")
    .description("Real-time event subscription operations (unavailable)");

  const unavailable = withErrorHandling(async (_habitatId: string) => {
    throw new Error(UNAVAILABLE);
  });

  sub
    .command("subscribe")
    .description("Subscribe to real-time habitat events (unavailable)")
    .argument("<habitatId>", "Habitat UUID")
    .action(unavailable);

  sub
    .command("unsubscribe")
    .description("Unsubscribe from real-time habitat events (unavailable)")
    .argument("<habitatId>", "Habitat UUID")
    .action(unavailable);
}
