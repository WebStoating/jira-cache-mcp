import { buildCommand, type CommandContext } from "@stricli/core";

export const configureCommand = buildCommand({
  func(this: CommandContext) {
    this.process.stdout.write("configure: not implemented yet (test message)\n");
  },
  parameters: {},
  docs: { brief: "Set up the Jira connection" },
});
