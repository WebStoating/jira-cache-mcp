import { buildCommand, type CommandContext } from "@stricli/core";

export const syncCommand = buildCommand({
  func(this: CommandContext) {
    this.process.stdout.write("sync: not implemented yet (test message)\n");
  },
  parameters: {},
  docs: { brief: "Sync Jira tickets into the local cache" },
});
