import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { Command } from "commander";
import { operatorApi } from "../human-session.js";
import { withErrorHandling } from "../error-handler.js";

const OAUTH_CALLBACK_PORT = 17530;

async function startCallbackServer() {
  let expectedState: Buffer | undefined;
  const callback = Promise.withResolvers<string>();
  const server = createServer((req, res) => {
    const [path, query] = (req.url ?? "").split("?", 2);
    if (req.method !== "GET" || path !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const params = new URLSearchParams(query);
    const receivedState = Buffer.from(params.get("state") ?? "");
    if (!expectedState || receivedState.length !== expectedState.length ||
        !timingSafeEqual(receivedState, expectedState)) {
      res.writeHead(400).end("Invalid OAuth state");
      return;
    }

    const code = params.get("code");
    if (params.has("error")) {
      res.writeHead(200).end("Authorization cancelled. You can close this tab.");
      callback.reject(new Error("Provider authorization was cancelled or denied."));
    } else if (code) {
      res.writeHead(200).end("Authorization received. Return to the Orcy CLI.");
      callback.resolve(code);
    } else {
      res.writeHead(400).end("Missing OAuth authorization code");
    }
  });

  server.listen(OAUTH_CALLBACK_PORT, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new Error(
        `Port ${OAUTH_CALLBACK_PORT} is already in use. Close the process using it and try again.`,
        { cause: error },
      );
    }
    throw error;
  }

  const timeout = setTimeout(
    () => callback.reject(new Error("OAuth callback timed out after 5 minutes")),
    5 * 60 * 1000,
  );
  // The callback can fail while the API start request is still in progress.
  void callback.promise.catch(() => {});
  return {
    port: OAUTH_CALLBACK_PORT,
    callback: callback.promise,
    expectState(state: string) { expectedState = Buffer.from(state); },
    close() {
      clearTimeout(timeout);
      server.close();
    },
  };
}

function openBrowser(target: URL): Promise<undefined> {
  // A successful launch leaves the loopback callback in charge of the flow.
  return new Promise((resolve) => {
    const command = process.platform === "darwin" ? "open" : "xdg-open";
    const browser = spawn(command, [target.href], { stdio: "ignore", shell: false });
    const failed = () => resolve(undefined);
    browser.once("error", failed);
    browser.once("exit", (code) => { if (code !== 0) failed(); });
    browser.unref();
  });
}

function printIntegrationGuide(provider?: string): void {
  const selected = provider?.toLowerCase();
  if (selected && !["jira", "linear", "all"].includes(selected)) {
    throw new Error(`Provider '${provider}' is not supported. Use 'jira', 'linear', or 'all'.`);
  }

  if (!selected || selected === "all" || selected === "linear") {
    console.log("Linear setup");
    console.log("  Recommended: OAuth PKCE via `orcy integrations connect <habitat-id> linear --as <username>`");
    console.log("  First run: orcy auth login <username>");
    console.log("  Dashboard callback URL: http://127.0.0.1:17530/callback");
    console.log("  Secret handling: no Linear client secret is required for the PKCE flow.");
    console.log(
      "  Optional override: ORCY_LINEAR_OAUTH_CLIENT_ID if you use your own Linear OAuth app.",
    );
    console.log("");
  }

  if (!selected || selected === "all" || selected === "jira") {
    console.log("Jira Cloud setup");
    console.log(
      "  Recommended: API token setup in the Orcy UI: Habitat Settings -> Integrations -> Jira Cloud.",
    );
    console.log(
      "  You need: Atlassian email, Atlassian API token, Jira site URL, and project key.",
    );
    console.log("  Create token: https://id.atlassian.com/manage-profile/security/api-tokens");
    console.log("  Site URL example: https://your-site.atlassian.net");
    console.log("  Project key example: ENG from issue ENG-123");
    console.log(
      "  Advanced OAuth: `orcy integrations connect <habitat-id> jira --as <username>` only works when the API server has ORCY_JIRA_OAUTH_CLIENT_ID and ORCY_JIRA_OAUTH_CLIENT_SECRET configured.",
    );
    console.log(
      "  Secret handling: never commit Jira OAuth client secrets; self-hosted users must provide their own env vars.",
    );
    console.log("");
  }
}

async function runOAuthConnect(
  habitatId: string,
  provider: "jira" | "linear",
  username: string,
  launchBrowser: boolean,
): Promise<void> {
  const client = operatorApi(username);
  const oauthPath = `/api/habitats/${encodeURIComponent(habitatId)}/integrations/${provider}/oauth`;

  if (provider === "jira") {
    console.log(
      "Jira OAuth is an advanced self-hosted path. For most local installs, use Jira API token setup in the UI.",
    );
    console.log(
      "Required for OAuth: ORCY_JIRA_OAUTH_CLIENT_ID and ORCY_JIRA_OAUTH_CLIENT_SECRET on the API server.",
    );
  }

  console.log(`Starting ${provider} OAuth flow...`);
  const listener = await startCallbackServer();
  try {
    const { authUrl, state } = await client.post<{ authUrl: string; state: string }>(
      `${oauthPath}/start`,
      { redirectPort: listener.port },
    );
    const target = new URL(authUrl);
    if (target.protocol !== "https:" || target.username || target.password ||
        typeof state !== "string" || !state) {
      throw new Error("The Orcy API returned an invalid OAuth authorization response.");
    }
    listener.expectState(state);
    let code: string | undefined;
    if (launchBrowser) {
      console.log(`Opening browser for ${provider} authorization...`);
      code = await Promise.race([listener.callback, openBrowser(target)]);
      if (code === undefined && !process.stderr.isTTY) {
        throw new Error("Could not open a browser. Run this command with --no-browser for manual authorization.");
      }
    }
    if (code === undefined) {
      console.error(`Open this URL in a browser that can reach this CLI's loopback callback.\n${target.href}`);
      code = await listener.callback;
    }
    const result = await client.post<{ integration: { name: string; id: string } }>(`${oauthPath}/complete`, {
      code,
      state,
      redirectPort: listener.port,
    });
    console.log(`Connected ${provider}: ${result.integration.name} (${result.integration.id})`);
  } finally {
    listener.close();
  }
}

/** Registers the `orcy integrations` subcommands (guide, connect, sync, intake) on the given {@link Command}. */
export function registerIntegrationCommands(program: Command) {
  const integration = program
    .command("integrations")
    .description("External integration operations");

  integration
    .command("guide")
    .description("Show setup guidance for Jira and Linear integrations")
    .argument("[provider]", "Provider: jira, linear, or all")
    .action(
      withErrorHandling(async (provider?: string) => {
        printIntegrationGuide(provider);
      }),
    );

  integration
    .command("connect")
    .description("Connect an external provider via OAuth (opens browser)")
    .argument("<habitat-id>", "Habitat ID to connect to")
    .argument("<provider>", "Provider: jira, linear")
    .requiredOption("--as <username>", "Use a signed-in human account with Habitat access")
    .option("--no-browser", "Print the authorization URL for manual sign-in")
    .action(
      withErrorHandling(async (habitatId: string, provider: string, options: { as: string; browser: boolean }) => {
        if (provider !== "jira" && provider !== "linear") {
          throw new Error(
            `Provider '${provider}' is not supported for OAuth. Use 'jira' or 'linear'.`,
          );
        }
        await runOAuthConnect(habitatId, provider, options.as, options.browser);
      }),
    );

  integration
    .command("sync")
    .description("Trigger manual sync for a connection")
    .argument("<connection-id>", "Connection ID to sync")
    .requiredOption("--as <username>", "Use a signed-in human account with Habitat access")
    .action(
      withErrorHandling(async (connectionId: string, options: { as: string }) => {
        const { syncRunId, status, createdCount, updatedCount, skippedCount, failedCount } =
          await operatorApi(options.as).post<{
            syncRunId: string;
            status: string;
            createdCount: number;
            updatedCount: number;
            skippedCount: number;
            failedCount: number;
          }>(`/api/integrations/${encodeURIComponent(connectionId)}/sync`);
        console.log(JSON.stringify({ syncRunId, status, createdCount, updatedCount, skippedCount, failedCount }, null, 2));
      }),
    );

  integration
    .command("list")
    .description("List integrations for a habitat")
    .argument("<habitat-id>", "Habitat ID")
    .option("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (habitatId: string, options: { as?: string }) => {
        const result = await operatorApi(options.as).get<Record<string, unknown>>(
          `/api/habitats/${encodeURIComponent(habitatId)}/integrations`,
        );
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  integration
    .command("disconnect")
    .description("Disconnect (disable) an integration")
    .argument("<connection-id>", "Connection ID to disconnect")
    .requiredOption("--as <username>", "Use a signed-in human account with Habitat access")
    .action(
      withErrorHandling(async (connectionId: string, options: { as: string }) => {
        await operatorApi(options.as).delete(`/api/integrations/${encodeURIComponent(connectionId)}`);
        console.log("Connection disabled.");
      }),
    );

  integration
    .command("intake")
    .description("List intake candidates for a habitat")
    .argument("<habitat-id>", "Habitat ID")
    .option(
      "--status <status>",
      "Filter by review status: new, needs_clarification, ready, promoted, ignored",
    )
    .option("--provider <provider>", "Filter by provider: jira, linear, github")
    .option("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(
        async (habitatId: string, options: { status?: string; provider?: string; as?: string }) => {
          const params = new URLSearchParams();
          if (options.status) params.set("reviewStatus", options.status);
          if (options.provider) params.set("provider", options.provider);
          const qs = params.toString();
          const result = await operatorApi(options.as).get<Record<string, unknown>>(
            `/api/habitats/${encodeURIComponent(habitatId)}/intake-candidates${qs ? `?${qs}` : ""}`,
          );
          console.log(JSON.stringify(result, null, 2));
        },
      ),
    );

  integration
    .command("promote")
    .description("Promote an intake candidate to a mission")
    .argument("<candidate-id>", "Candidate ID to promote")
    .requiredOption("--as <username>", "Use a signed-in human account with Habitat access")
    .action(
      withErrorHandling(async (candidateId: string, options: { as: string }) => {
        const result = await operatorApi(options.as).post<{ mission?: { title?: string } }>(
          `/api/intake-candidates/${encodeURIComponent(candidateId)}/promote`,
        );
        console.log(`Promoted to mission: ${result?.mission?.title ?? candidateId}`);
      }),
    );

  integration
    .command("ignore")
    .description("Ignore an intake candidate")
    .argument("<candidate-id>", "Candidate ID to ignore")
    .requiredOption("--as <username>", "Use a signed-in human account with Habitat access")
    .action(
      withErrorHandling(async (candidateId: string, options: { as: string }) => {
        await operatorApi(options.as).post<Record<string, unknown>>(`/api/intake-candidates/${encodeURIComponent(candidateId)}/ignore`);
        console.log("Candidate ignored.");
      }),
    );
}
