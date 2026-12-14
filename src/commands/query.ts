import { buildCommand, type CommandContext } from "@stricli/core";
import { parseIssueKey } from "../services/validation.ts";

export const queryCommand = buildCommand({
  func(this: CommandContext, _flags: {}, id: string) {
    this.process.stdout.write(`query: would look up ${id} (test message)\n`);
  },
  parameters: {
    positional: {
      kind: "tuple",
      parameters: [
        {
          placeholder: "id",
          brief: "Jira ticket ID, for example PROJ-123",
          parse: parseIssueKey,
        },
      ],
    },
  },
  docs: { brief: "Show a cached ticket by its Jira ticket ID" },
});
