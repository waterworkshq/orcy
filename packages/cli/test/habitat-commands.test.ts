import { describe, expect, it } from "vitest";
import { Command } from "commander";
import { registerHabitatCommands } from "../src/commands/habitat.js";

describe("habitat summary help", () => {
  it("describes --max-tasks as a distinct Missions narrated cap with its default and range", () => {
    const program = new Command();
    registerHabitatCommands(program);
    const habitat = program.commands.find((command) => command.name() === "habitat");
    const option = habitat?.commands.find((command) => command.name() === "summary")
      ?.options.find((entry) => entry.long === "--max-tasks");
    expect(option?.description).toContain("distinct Missions narrated");
    expect(option?.defaultValue).toBe("20");
    expect(option?.description).toMatch(/1 to 50/);
  });
});
