import { parseArgs } from "node:util";
import { configure } from "./commands/configure.ts";
import { query } from "./commands/query.ts";
import { sync } from "./commands/sync.ts";
import type { Io } from "./io.ts";

export const USAGE = `Usage: jira-cache-mcp <command> [options]

Commands:
  configure       Set up the Jira connection
  sync            Sync Jira tickets into the local cache
  query <ID>      Show a cached ticket by its Jira ID (for example PROJ-123)

Options:
  -h, --help      Show this help`;

export function run(argv: string[], io: Io): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: { help: { type: "boolean", short: "h" } },
      allowPositionals: true,
    });
  } catch (error) {
    io.err((error as Error).message);
    io.err(USAGE);
    return 1;
  }

  const [command, ...rest] = parsed.positionals;
  if (parsed.values.help) {
    io.out(USAGE);
    return 0;
  }

  switch (command) {
    case "configure":
      return configure(io);
    case "sync":
      return sync(io);
    case "query":
      return query(rest, io);
    case undefined:
      io.err(USAGE);
      return 1;
    default:
      io.err(`Unknown command: ${command}`);
      io.err(USAGE);
      return 1;
  }
}
