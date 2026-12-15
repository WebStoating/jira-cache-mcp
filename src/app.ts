import { buildApplication, buildRouteMap } from "@stricli/core";
import { configureCommand } from "./commands/configure.ts";
import { queryCommand } from "./commands/query.ts";
import { syncCommand } from "./commands/sync.ts";
import type { AppContext } from "./context.ts";

const routes = buildRouteMap<"configure" | "sync" | "query", AppContext>({
  routes: {
    configure: configureCommand,
    sync: syncCommand,
    query: queryCommand,
  },
  docs: { brief: "Cache Jira tickets locally and query them" },
});

export const app = buildApplication(routes, {
  name: "jira-cache-mcp",
  // Flags such as `createdAfter` are typed and shown as `--created-after`.
  // `--` ends the flags, so `query -- -text` searches for "-text".
  scanner: { caseStyle: "allow-kebab-for-camel", allowArgumentEscapeSequence: true },
  documentation: { caseStyle: "convert-camel-to-kebab" },
});
