import type { Io } from "../io.ts";
import { parseIssueKey } from "../jira.ts";

export function query(args: string[], io: Io): number {
  const [id, ...extra] = args;
  if (id === undefined) {
    io.err("query: missing Jira ticket ID (for example: query PROJ-123)");
    return 1;
  }
  if (extra.length > 0) {
    io.err(`query: expected one ticket ID, got ${args.length}`);
    return 1;
  }
  const key = parseIssueKey(id);
  if (key === undefined) {
    io.err(`query: "${id}" is not a valid Jira ticket ID (expected a key like PROJ-123)`);
    return 1;
  }
  io.out(`query: would look up ${key} (test message)`);
  return 0;
}
