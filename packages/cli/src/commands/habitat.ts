import type { Command } from "commander";
import { operatorApi } from "../human-session.js";
import { withErrorHandling } from "../error-handler.js";

/** Registers the `orcy habitat` subcommands (list, find, settings, summary, metrics) on the given {@link Command}. */
export function registerHabitatCommands(program: Command) {
  const habitat = program.command("habitat").description("Habitat-level operations");

  habitat
    .command("list")
    .description("List all available habitats")
    .option("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (options: { as?: string }) => {
        const result = await operatorApi(options.as).get("/api/habitats");
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  habitat
    .command("find")
    .description("Find a habitat by name")
    .option("--as <username>", "Use a signed-in human account")
    .argument("<name>", "Habitat name to search for")
    .action(
      withErrorHandling(async (name: string, options: { as?: string }) => {
        const result = await operatorApi(options.as).get(`/api/habitats?name=${encodeURIComponent(name)}`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  habitat
    .command("get-settings")
    .description("Get habitat settings and metadata")
    .option("--as <username>", "Use a signed-in human account")
    .argument("<habitatId>", "Habitat UUID")
    .action(
      withErrorHandling(async (habitatId: string, options: { as?: string }) => {
        const result = await operatorApi(options.as).get(`/api/habitats/${encodeURIComponent(habitatId)}`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  habitat
    .command("update-settings")
    .description("Update a Habitat's name or description")
    .argument("<habitatId>", "Habitat UUID")
    .requiredOption("--as <username>", "Use a signed-in human account with Habitat access")
    .option("--name <name>", "New Habitat name")
    .option("--description <description>", "New Habitat description")
    .action(withErrorHandling(async (
      habitatId: string,
      options: { as: string; name?: string; description?: string },
    ) => {
      const { as, name, description } = options;
      if (name === undefined && description === undefined) {
        throw new Error("Provide --name or --description.");
      }
      const result = await operatorApi(as).patch(`/api/habitats/${encodeURIComponent(habitatId)}`, {
        name,
        description,
      });
      console.log(JSON.stringify(result, null, 2));
    }));

  habitat
    .command("summary")
    .description("Get habitat activity summary")
    .option("--as <username>", "Use a signed-in human account")
    .argument("<habitatId>", "Habitat UUID")
    .option("--since <range>", "Time range: 24h, 7d, 30d, all", "7d")
    .option("--max-tasks <n>", "Max Mission narratives (default 20, range 1 to 50)", "20")
    .option("--no-digest", "Exclude markdown digest")
    .action(
      withErrorHandling(
        async (
          habitatId: string,
          options: { since: string; maxTasks: string; digest: boolean; as?: string },
        ) => {
          const params = new URLSearchParams({ since: options.since, maxTasks: options.maxTasks });
          if (!options.digest) params.set("includeDigest", "false");
          const result = await operatorApi(options.as).get(`/api/habitats/${encodeURIComponent(habitatId)}/summary?${params}`);
          console.log(JSON.stringify(result, null, 2));
        },
      ),
    );

  habitat
    .command("metrics")
    .description("Get habitat performance metrics")
    .option("--as <username>", "Use a signed-in human account")
    .argument("<habitatId>", "Habitat UUID")
    .action(
      withErrorHandling(async (habitatId: string, options: { as?: string }) => {
        const result = await operatorApi(options.as).get(`/api/habitats/${encodeURIComponent(habitatId)}/metrics`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );
}
