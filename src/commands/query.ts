import { buildCommand } from "@stricli/core";
import type { AppContext } from "../context.ts";
import { formatTicketDetails, formatTicketHeader } from "../services/format.ts";
import { GraphNotFoundError, type TicketGraph } from "../services/graph.ts";
import { loadProfiles } from "../services/profiles.ts";
import { searchTickets, VECTOR_CANDIDATES } from "../services/search.ts";
import {
  DEFAULT_PROFILE_NAME,
  MAX_SYNC_LIMIT,
  parseDateTime,
  parseFilterValue,
  parseIssueKey,
  parseLimit,
  parseProfileName,
} from "../services/validation.ts";

interface QueryFlags {
  readonly profile: string;
  readonly id?: readonly string[];
  readonly type?: readonly string[];
  readonly status?: readonly string[];
  readonly assignee?: readonly string[];
  readonly label?: readonly string[];
  readonly createdAfter?: string;
  readonly createdBefore?: string;
  readonly updatedAfter?: string;
  readonly updatedBefore?: string;
  readonly relatedTo?: readonly string[];
  /** `undefined` returns everything found. */
  readonly limit?: number;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function query(this: AppContext, flags: QueryFlags, ...words: string[]): Promise<void> {
  // Unquoted words form one search text: `query login page` = `query "login page"`.
  const text = words.join(" ").trim() || undefined;
  const { prompts } = this;
  prompts.intro("Query Jira tickets");

  const fail = (message: string) => {
    prompts.cancel(message);
    this.process.exitCode = 1;
  };

  const { profiles } = await loadProfiles(this.profilesPath);
  const profile = profiles.find((p) => p.name === flags.profile);
  if (!profile) {
    const available = profiles.map((p) => p.name).join(", ");
    fail(
      profiles.length === 0
        ? `No profiles configured yet. Run "jira-cache-mcp configure" first.`
        : `Profile "${flags.profile}" not found. Available profiles: ${available}. Run "jira-cache-mcp configure" to add it.`,
    );
    return;
  }

  let graph: TicketGraph;
  try {
    graph = this.openTicketGraph(profile.name, { readOnly: true });
  } catch (error) {
    fail(
      error instanceof GraphNotFoundError
        ? `Profile "${profile.name}" has no graph yet. Run "jira-cache-mcp sync --profile ${profile.name}" first.`
        : `Could not open the graph for profile "${profile.name}": ${errorMessage(error)}`,
    );
    return;
  }

  try {
    // A graph without a completed full sync is new, failed, partial or being rebuilt.
    if (!(await graph.hasFullSync())) {
      if ((await graph.findKeys({})).length === 0) {
        fail(
          `Profile "${profile.name}" has no synced tickets yet (or a sync is still running). Run "jira-cache-mcp sync --profile ${profile.name}" first.`,
        );
        return;
      }
      prompts.log.warn(
        `The graph has no completed full sync (one never finished or is running now), so results may be incomplete. Run "jira-cache-mcp sync --profile ${profile.name}".`,
      );
    }
    if (text && !this.ticketEmbedder) {
      prompts.log.warn(
        "OPENAI_API_KEY is not set, so the text is matched by keywords only, not by meaning.",
      );
    }
    let result;
    try {
      result = await searchTickets(graph, this.ticketEmbedder, {
        text,
        limit: flags.limit,
        filters: {
          ids: flags.id,
          types: flags.type,
          statuses: flags.status,
          assignees: flags.assignee,
          labels: flags.label,
          createdAfter: flags.createdAfter,
          createdBefore: flags.createdBefore,
          updatedAfter: flags.updatedAfter,
          updatedBefore: flags.updatedBefore,
          relatedTo: flags.relatedTo,
        },
      });
    } catch (error) {
      fail(`Search failed: ${errorMessage(error)}`);
      return;
    }
    if (result.vectorError) {
      prompts.log.warn(
        `Searching by meaning failed, so the text is matched by keywords only: ${result.vectorError}`,
      );
    }
    const { tickets } = result;

    if (tickets.length === 0) {
      prompts.log.warn("No tickets match");
    }
    for (const ticket of tickets) {
      prompts.log.step(formatTicketHeader(ticket));
      prompts.log.message(formatTicketDetails(ticket));
    }
    prompts.outro(`Found ${tickets.length} ticket${tickets.length === 1 ? "" : "s"}`);
  } finally {
    graph.close();
  }
}

const filter = (brief: string) =>
  ({
    kind: "parsed",
    parse: parseFilterValue,
    brief,
    variadic: true,
    optional: true,
  }) as const;

const date = (brief: string) =>
  ({ kind: "parsed", parse: parseDateTime, brief, optional: true }) as const;

export const queryCommand = buildCommand({
  func: query,
  parameters: {
    positional: {
      kind: "array",
      parameter: {
        placeholder: "text",
        brief:
          "Text to search for in summaries and descriptions (keywords and meaning); several words form one text, use -- before text that starts with -",
        parse: String,
      },
    },
    flags: {
      profile: {
        kind: "parsed",
        parse: parseProfileName,
        brief: "Profile from ~/.jira-cache-mcp/profiles.yaml",
        default: DEFAULT_PROFILE_NAME,
      },
      id: {
        kind: "parsed",
        parse: parseIssueKey,
        brief: "Ticket ID, such as PROJ-123",
        variadic: true,
        optional: true,
      },
      type: filter("Issue type, such as Bug (ignores case)"),
      status: filter('Status, such as "In Progress" (ignores case)'),
      assignee: filter("Assignee's display name (ignores case)"),
      label: filter("Label (ignores case)"),
      createdAfter: date("Created at or after: YYYY-MM-DD (local time) or an ISO 8601 date-time"),
      createdBefore: date("Created before: YYYY-MM-DD (local time) or an ISO 8601 date-time"),
      updatedAfter: date("Updated at or after: YYYY-MM-DD (local time) or an ISO 8601 date-time"),
      updatedBefore: date("Updated before: YYYY-MM-DD (local time) or an ISO 8601 date-time"),
      relatedTo: {
        kind: "parsed",
        parse: parseIssueKey,
        brief: "Linked to this ticket, in either direction",
        variadic: true,
        optional: true,
      },
      limit: {
        kind: "parsed",
        parse: parseLimit,
        brief: `Maximum number of tickets to show (1-${MAX_SYNC_LIMIT}); default: all`,
        optional: true,
      },
    },
  },
  docs: {
    brief: "Find tickets in the profile's knowledge graph",
    fullDescription: `Finds tickets saved by "sync" in the profile's knowledge graph and shows each one like sync does, with its related tickets' status and summary.\nFilters: repeat an option to match any of its values (--status Open --status Done); different options must all match. Text filters ignore case.\nText: matches summaries and descriptions by keywords and, when OPENAI_API_KEY is set, by meaning (the ${VECTOR_CANDIDATES} closest tickets), merged by rank. Without text, the newest updated tickets come first.\nBy default every match is shown; --limit shows fewer.`,
  },
});
