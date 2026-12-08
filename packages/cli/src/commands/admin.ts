import type { Command } from "commander";
import type { WebhookSubscription } from "@orcy/shared";
import { operatorApi } from "../human-session.js";
import { withErrorHandling } from "../error-handler.js";

function webhookSummary({
  id, habitatId, name, events, format, enabled, createdAt, updatedAt,
}: WebhookSubscription) {
  return { id, habitatId, name, events, format, enabled, createdAt, updatedAt };
}

/** Registers the `orcy admin` subcommands (webhooks, templates, batch ops) on the given {@link Command}. */
export function registerAdminCommands(program: Command) {
  const admin = program
    .command("admin")
    .description("Admin operations (webhooks, templates, batch)");

  admin
    .command("list-webhooks")
    .description("List webhooks applicable to a Habitat")
    .argument("<habitatId>", "Habitat UUID")
    .requiredOption("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (habitatId: string, options: { as: string }) => {
        if (!habitatId.trim()) throw new Error("A Habitat ID is required.");
        const query = new URLSearchParams({ habitatId });
        const result = await operatorApi(options.as).get<WebhookSubscription[]>(`/api/webhooks?${query}`);
        console.log(JSON.stringify(result.map(webhookSummary), null, 2));
      }),
    );

  admin
    .command("create-webhook")
    .description("Create a webhook on a habitat")
    .argument("<habitatId>", "Habitat UUID")
    .argument("<name>", "Webhook name")
    .argument("<url>", "Webhook URL")
    .option("--events <events>", "Comma-separated event types (e.g., task.created,task.completed)")
    .option("--format <format>", "Payload format: standard, slack, discord", "standard")
    .requiredOption("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(
        async (
          habitatId: string,
          name: string,
          url: string,
          options: { events?: string; format: string; as: string },
        ) => {
          if (!habitatId.trim()) throw new Error("A Habitat ID is required.");
          const result = await operatorApi(options.as).post<WebhookSubscription>("/api/webhooks", {
            habitatId,
            name,
            url,
            format: options.format,
            events: options.events?.split(",").map((event) => event.trim()),
          });
          console.log(JSON.stringify(webhookSummary(result), null, 2));
        },
      ),
    );

  admin
    .command("delete-webhook")
    .description("Delete a webhook")
    .argument("<webhookId>", "Webhook UUID")
    .requiredOption("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (webhookId: string, options: { as: string }) => {
        await operatorApi(options.as).delete(`/api/webhooks/${encodeURIComponent(webhookId)}`);
        console.log(JSON.stringify({ success: true }, null, 2));
      }),
    );

  admin
    .command("list-templates")
    .description("List templates on a habitat")
    .argument("<habitatId>", "Habitat UUID")
    .option("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (habitatId: string, options: { as?: string }) => {
        const result = await operatorApi(options.as).get(`/api/habitats/${encodeURIComponent(habitatId)}/templates`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  admin
    .command("create-template")
    .description("Create a template on a habitat")
    .argument("<habitatId>", "Habitat UUID")
    .argument("<name>", "Template name")
    .requiredOption("--title-pattern <pattern>", "Default title pattern")
    .option("--description-pattern <pattern>", "Default description pattern")
    .option("--priority <priority>", "Default priority")
    .option("--labels <labels>", "Comma-separated default labels")
    .option("--domain <domain>", "Default required domain")
    .requiredOption("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (
        habitatId: string,
        name: string,
        options: {
          as: string;
          titlePattern: string;
          descriptionPattern?: string;
          priority?: string;
          labels?: string;
          domain?: string;
        },
      ) => {
        if (!name.trim() || !options.titlePattern.trim()) throw new Error("Provide a name and title pattern.");
        const result = await operatorApi(options.as).post(`/api/habitats/${encodeURIComponent(habitatId)}/templates`, {
          name,
          titlePattern: options.titlePattern,
          descriptionPattern: options.descriptionPattern,
          priority: options.priority,
          labels: options.labels?.split(",").map((label) => label.trim()),
          requiredDomain: options.domain,
        });
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  admin
    .command("delete-template")
    .description("Delete a template")
    .argument("<templateId>", "Template UUID")
    .requiredOption("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (templateId: string, options: { as: string }) => {
        await operatorApi(options.as).delete(`/api/templates/${encodeURIComponent(templateId)}`);
        console.log(JSON.stringify({ success: true }, null, 2));
      }),
    );

  admin
    .command("batch-assign-tasks")
    .description("Batch assign tasks to an agent")
    .argument("<habitatId>", "Habitat UUID")
    .argument("<taskIds>", "Comma-separated task UUIDs")
    .argument("<agentId>", "Agent UUID")
    .option("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (habitatId: string, taskIds: string, agentId: string, options: { as?: string }) => {
        const ids = taskIds.split(",").map((s: string) => s.trim());
        const result = await operatorApi(options.as).post(`/api/habitats/${encodeURIComponent(habitatId)}/tasks/batch`, {
          taskIds: ids,
          operation: "assign",
          payload: { assignedAgentId: agentId },
        });
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  admin
    .command("batch-set-priority")
    .description("Batch set task priority")
    .argument("<habitatId>", "Habitat UUID")
    .argument("<taskIds>", "Comma-separated task UUIDs")
    .argument("<priority>", "New priority: low, medium, high, critical")
    .option("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (habitatId: string, taskIds: string, priority: string, options: { as?: string }) => {
        const ids = taskIds.split(",").map((s: string) => s.trim());
        const result = await operatorApi(options.as).post(`/api/habitats/${encodeURIComponent(habitatId)}/tasks/batch`, {
          taskIds: ids,
          operation: "priority",
          payload: { priority },
        });
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  admin
    .command("batch-delete-tasks")
    .description("Batch delete tasks")
    .argument("<habitatId>", "Habitat UUID")
    .argument("<taskIds>", "Comma-separated task UUIDs")
    .option("--as <username>", "Use a signed-in human account")
    .action(
      withErrorHandling(async (habitatId: string, taskIds: string, options: { as?: string }) => {
        const ids = taskIds.split(",").map((s: string) => s.trim());
        const result = await operatorApi(options.as).post(`/api/habitats/${encodeURIComponent(habitatId)}/tasks/batch`, {
          taskIds: ids,
          operation: "delete",
          payload: {},
        });
        console.log(JSON.stringify(result, null, 2));
      }),
    );
}
