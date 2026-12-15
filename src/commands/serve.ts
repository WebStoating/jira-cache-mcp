import { buildCommand } from "@stricli/core";
import { packageVersion } from "../common/package.ts";
import type { AppContext } from "../context.ts";
import { GraphNotFoundError } from "../services/graph.ts";
import { createMcpServer } from "../services/mcp.ts";
import { loadProfiles } from "../services/profiles.ts";
import { DEFAULT_PROFILE_NAME, parseProfileName } from "../services/validation.ts";

interface ServeFlags {
  readonly profile: string;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Runs the MCP server for one profile. stdout carries the MCP protocol, so
 * this command never uses `this.prompts` (clack writes to stdout): every
 * message goes to stderr, which MCP clients show in their logs.
 */
async function serve(this: AppContext, flags: ServeFlags): Promise<void> {
  const log = (message: string) => this.process.stderr.write(`jira-cache-mcp: ${message}\n`);

  const { profiles } = await loadProfiles(this.profilesPath);
  const profile = profiles.find((p) => p.name === flags.profile);
  if (!profile) {
    log(
      profiles.length === 0
        ? `No profiles configured yet. Run "jira-cache-mcp configure" first.`
        : `Profile "${flags.profile}" not found. Available profiles: ${profiles.map((p) => p.name).join(", ")}.`,
    );
    this.process.exitCode = 1;
    return;
  }

  // Check the graph once for the log; tools open it on every call, so a later sync is picked up.
  try {
    this.openTicketGraph(profile.name, { readOnly: true }).close();
  } catch (error) {
    log(
      error instanceof GraphNotFoundError
        ? `Profile "${profile.name}" has no ticket graph yet. Run "jira-cache-mcp sync --profile ${profile.name}"; tools fail until then.`
        : `Could not open the graph for profile "${profile.name}": ${errorMessage(error)}`,
    );
  }
  if (!this.ticketEmbedder) {
    log("OPENAI_API_KEY is not set, so search text is matched by keywords only, not by meaning.");
  }

  const server = createMcpServer({
    profileName: profile.name,
    version: packageVersion(),
    openGraph: () => this.openTicketGraph(profile.name, { readOnly: true }),
    ticketEmbedder: this.ticketEmbedder,
  });
  log(`Serving profile "${profile.name}" over MCP (stdio).`);
  await this.serveMcp(server);
}

export const serveCommand = buildCommand({
  func: serve,
  parameters: {
    flags: {
      profile: {
        kind: "parsed",
        parse: parseProfileName,
        brief: "Profile from ~/.jira-cache-mcp/profiles.yaml",
        default: DEFAULT_PROFILE_NAME,
      },
    },
  },
  docs: {
    brief: "Serve the profile's tickets to AI assistants over MCP (stdio)",
    fullDescription:
      'Runs a Model Context Protocol server on stdin/stdout for MCP clients such as Claude Code, for example: claude mcp add jira -- jira-cache-mcp serve --profile work\nTools (read-only, over the graph built by "sync"): search_tickets (text and filters), get_tickets (full tickets by ID) and list_field_values (types, statuses, assignees and labels to filter by).\nLogs go to stderr. Run "sync" separately to refresh the tickets; the server picks up changes on the next call.',
  },
});
