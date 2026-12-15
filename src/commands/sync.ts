import { buildCommand } from "@stricli/core";
import type { AppContext } from "../context.ts";
import type { TicketGraph } from "../services/graph.ts";
import {
  describeJiraError,
  jqlUpdatedSince,
  type RelatedTicket,
  type Ticket,
  type TicketComment,
} from "../services/jira.ts";
import { loadProfiles, saveProfiles, upsertProfile } from "../services/profiles.ts";
import {
  DEFAULT_PROFILE_NAME,
  DEFAULT_SYNC_JQL,
  DEFAULT_SYNC_ORDER,
  MAX_SYNC_LIMIT,
  parseJql,
  parseLimit,
  parseProfileName,
  type Profile,
} from "../services/validation.ts";

interface SyncFlags {
  readonly profile: string;
  /**
   * Custom JQL. It takes priority: it runs exactly as given, ignoring and
   * keeping the last sync time. `undefined` means the default query.
   */
  readonly jql?: string;
  /** `undefined` fetches every ticket; with the default query, that also saves the sync time. */
  readonly limit?: number;
}

/** Longest description `sync` prints; longer ones are cut and marked with "…". */
export const MAX_DESCRIPTION_LENGTH = 500;

/** How many tickets `sync` sends to the AI model at the same time. */
export const AI_CONCURRENCY = 4;

/** Longest comment body `sync` prints; longer ones are cut and marked with "…". */
export const MAX_COMMENT_LENGTH = 500;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`;
}

/** Header line: Ticket ID · Issue Type · Status · Summary. */
export function formatTicketHeader(ticket: Ticket): string {
  return [ticket.key, ticket.type || "-", ticket.status || "-", ticket.summary].join(" · ");
}

/**
 * One related ticket: ID · link type · direction (relation from this
 * ticket's side), marked "found by AI" when AI found it in the text.
 */
export function formatRelatedTicket(related: RelatedTicket): string {
  const relation = related.relation ? ` (${related.relation})` : "";
  const source = related.source === "ai" ? " · found by AI" : "";
  return `- ${related.key} · ${related.type || "-"} · ${related.direction}${relation}${source}`;
}

/** Runs `task` on every item, at most `concurrency` at a time; results keep the items' order. */
async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * Formats an ISO timestamp as `YYYY-MM-DD HH:mm <zone>` in the given time
 * zone (default: the user's local one), for example `2026-12-10 15:23 GMT+1`.
 */
export function formatTimestamp(iso: string, timeZone?: string): string {
  if (!iso) return "(unknown)";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    })
      .formatToParts(new Date(iso))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${parts.timeZoneName}`;
}

/** One comment: `- Author · created`, then the body indented below it. */
export function formatComment(comment: TicketComment, timeZone?: string): string {
  const header = `- ${comment.author || "(unknown author)"} · ${formatTimestamp(comment.created, timeZone)}`;
  const body = comment.body ? truncate(comment.body, MAX_COMMENT_LENGTH) : "(empty)";
  return `${header}\n${body.replace(/^/gm, "  ")}`;
}

/** Details below the header: assignee, created and last modified dates, description, labels, related tickets and comments. */
export function formatTicketDetails(ticket: Ticket, timeZone?: string): string {
  const description = ticket.description
    ? truncate(ticket.description, MAX_DESCRIPTION_LENGTH)
    : "(none)";
  return [
    [
      `Assignee: ${ticket.assignee || "(unassigned)"}`,
      `Created: ${formatTimestamp(ticket.created, timeZone)}`,
      `Last modified: ${formatTimestamp(ticket.updated, timeZone)}`,
    ].join("\n"),
    `Description:\n${description}`,
    `Labels: ${ticket.labels.length > 0 ? ticket.labels.join(", ") : "(none)"}`,
    ticket.related.length > 0
      ? `Related tickets:\n${ticket.related.map(formatRelatedTicket).join("\n")}`
      : "Related tickets: (none)",
    ticket.comments.length > 0
      ? `Comments (${ticket.comments.length}):\n${ticket.comments.map((c) => formatComment(c, timeZone)).join("\n")}`
      : "Comments: (none)",
  ].join("\n\n");
}

/**
 * Adds related tickets that AI finds in each ticket's description and
 * comments, logging each one as it is found. A failure for one ticket is
 * reported and leaves that ticket as it was.
 */
async function addAiRelatedTickets(this: AppContext, tickets: Ticket[]): Promise<Ticket[]> {
  const { prompts, relatedTicketExtractor: extractor } = this;
  if (tickets.length === 0) return tickets;
  if (!extractor) {
    prompts.log.warn(
      "OPENAI_API_KEY is not set, so related tickets are not extracted from descriptions and comments.",
    );
    return tickets;
  }

  prompts.log.step(
    `Extracting related tickets from descriptions and comments with AI (${extractor.model})`,
  );
  let found = 0;
  const updated = await mapConcurrent(tickets, AI_CONCURRENCY, async (ticket) => {
    let extracted: RelatedTicket[];
    try {
      extracted = await extractor.extract(ticket);
    } catch (error) {
      prompts.log.warn(
        `AI extraction failed for ${ticket.key}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return ticket;
    }
    for (const related of extracted) {
      prompts.log.info(`AI found in ${ticket.key}: ${formatRelatedTicket(related).slice(2)}`);
    }
    found += extracted.length;
    return extracted.length > 0
      ? { ...ticket, related: [...ticket.related, ...extracted] }
      : ticket;
  });
  prompts.log.success(
    `AI found ${found} related ticket${found === 1 ? "" : "s"} in ${tickets.length} ticket${tickets.length === 1 ? "" : "s"}`,
  );
  return updated;
}

/** Creates embeddings for the tickets, or `null`s with a warning when AI is not configured. */
async function embedTickets(
  this: AppContext,
  tickets: readonly Ticket[],
): Promise<(number[] | null)[]> {
  const { prompts, ticketEmbedder: embedder } = this;
  if (!embedder) {
    prompts.log.warn(
      "OPENAI_API_KEY is not set, so tickets are saved without embeddings and vector search will not find them.",
    );
    return tickets.map(() => null);
  }
  if (tickets.length === 0) return [];
  const spin = prompts.spinner();
  spin.start(`Creating embeddings with ${embedder.model}`);
  try {
    const embeddings = await embedder.embed(tickets);
    spin.stop(`Created embeddings for ${tickets.length} ticket${tickets.length === 1 ? "" : "s"}`);
    return embeddings;
  } catch (error) {
    spin.error("Creating embeddings failed");
    throw error;
  }
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function sync(this: AppContext, flags: SyncFlags): Promise<void> {
  const { prompts } = this;
  prompts.intro("Sync Jira tickets");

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

  const graphError = (error: unknown) =>
    fail(`Could not open the graph for profile "${profile.name}": ${errorMessage(error)}`);
  let graph: TicketGraph;
  try {
    graph = this.openTicketGraph(profile.name);
  } catch (error) {
    graphError(error);
    return;
  }
  try {
    let hasFullSync: boolean;
    try {
      hasFullSync = await graph.hasFullSync();
    } catch (error) {
      graphError(error);
      return;
    }
    await syncInto.call(this, flags, profile, graph, hasFullSync, fail);
  } finally {
    graph.close();
  }
}

async function syncInto(
  this: AppContext,
  flags: SyncFlags,
  profile: Profile,
  graph: TicketGraph,
  hasFullSync: boolean,
  fail: (message: string) => void,
): Promise<void> {
  const { prompts } = this;

  // A graph that never finished a full sync (new, deleted, or interrupted)
  // needs every ticket, not just recent changes.
  if (!hasFullSync && profile.lastSyncedAt && flags.jql === undefined) {
    prompts.log.info(
      `The graph has no completed full sync, so the last sync time is ignored (${graph.path})`,
    );
  }

  // --jql runs as given. Otherwise the last sync time, when there is one,
  // replaces the default 180-day window, so Jira scans only recent changes.
  const lastSyncedAt = flags.jql === undefined && hasFullSync ? profile.lastSyncedAt : undefined;
  const startedAt = new Date();
  const jql =
    flags.jql ??
    (lastSyncedAt
      ? jqlUpdatedSince(DEFAULT_SYNC_ORDER, lastSyncedAt, startedAt)
      : DEFAULT_SYNC_JQL);
  if (lastSyncedAt) {
    prompts.log.info(
      `Fetching tickets updated after the last sync (${formatTimestamp(lastSyncedAt)})`,
    );
  }

  const spin = prompts.spinner();
  spin.start(`Fetching tickets from ${profile.url} (profile "${profile.name}")`);
  let tickets: Ticket[];
  try {
    tickets = await this.createJiraClient(profile).searchIssues({ jql, limit: flags.limit });
  } catch (error) {
    spin.error("Fetching tickets failed");
    fail(describeJiraError(error, profile));
    return;
  }
  if (lastSyncedAt) {
    // JQL matches whole minutes; drop tickets not updated after the exact sync time.
    tickets = tickets.filter((ticket) => !ticket.updated || ticket.updated > lastSyncedAt);
  }
  spin.stop(`Fetched ${tickets.length} ticket${tickets.length === 1 ? "" : "s"}`);

  tickets = await addAiRelatedTickets.call(this, tickets);

  let embeddings: (number[] | null)[];
  try {
    embeddings = await embedTickets.call(this, tickets);
  } catch (error) {
    fail(`Could not create embeddings: ${errorMessage(error)}`);
    return;
  }

  // Only a full run of the default query covers everything the next sync skips.
  const fullRun = flags.limit === undefined && flags.jql === undefined;
  const saveSpin = prompts.spinner();
  saveSpin.start(`Saving tickets to the graph (${graph.path})`);
  try {
    await graph.saveTickets(
      tickets.map((ticket, i) => ({ ticket, embedding: embeddings[i] ?? null })),
      // A full sync rebuilds the graph, which drops tickets and links gone from Jira.
      { replace: fullRun && !lastSyncedAt },
    );
  } catch (error) {
    saveSpin.error("Saving to the graph failed");
    fail(`Could not save tickets to the graph (${graph.path}): ${errorMessage(error)}`);
    return;
  }
  saveSpin.stop(
    `Saved ${tickets.length} ticket${tickets.length === 1 ? "" : "s"} to the graph (${graph.path})`,
  );

  if (fullRun) {
    // Re-read the file so changes made while syncing are kept.
    const file = await loadProfiles(this.profilesPath);
    const current = file.profiles.find((p) => p.name === profile.name);
    if (current) {
      await saveProfiles(
        this.profilesPath,
        upsertProfile(file, { ...current, lastSyncedAt: startedAt.toISOString() }),
      );
    }
  }

  if (tickets.length === 0) {
    prompts.log.warn(
      lastSyncedAt ? "No tickets were updated since the last sync" : `No tickets match: ${jql}`,
    );
  }
  for (const ticket of tickets) {
    prompts.log.step(formatTicketHeader(ticket));
    prompts.log.message(formatTicketDetails(ticket));
  }
  prompts.outro("Done");
}

export const syncCommand = buildCommand({
  func: sync,
  parameters: {
    flags: {
      profile: {
        kind: "parsed",
        parse: parseProfileName,
        brief: "Profile from ~/.jira-cache-mcp/profiles.yaml",
        default: DEFAULT_PROFILE_NAME,
      },
      jql: {
        kind: "parsed",
        parse: parseJql,
        brief: `JQL query that selects the tickets; used as given, ignoring the last sync time (default: ${DEFAULT_SYNC_JQL}, or tickets updated since the last sync)`,
        optional: true,
      },
      limit: {
        kind: "parsed",
        parse: parseLimit,
        brief: `Maximum number of tickets to fetch (1-${MAX_SYNC_LIMIT}); omit it to fetch all and save the sync time`,
        optional: true,
      },
    },
  },
  docs: {
    brief: "Fetch Jira tickets and show their details",
    fullDescription:
      "Searches Jira with the given JQL using the selected profile and lists each ticket's ID, issue type, status and summary, followed by its assignee, created and last modified dates, description, labels and related tickets (issue links, with the link type and whether the link is inbound or outbound) and comments (author, date and text, oldest first).\nWhen OPENAI_API_KEY is set, AI (OPENAI_MODEL, default gpt-6-luna) also finds tickets mentioned in each description and its comments and adds them to the related tickets, marked \"found by AI\".\nWithout --jql, sync fetches tickets updated in the last 180 days, or only those updated after the profile's last sync time when it has one. Without --jql and --limit it fetches every matching ticket and saves the time the sync started to the profile (lastSyncedAt).\n--jql takes priority: the query runs exactly as given, and the last sync time is neither used nor changed.\nEvery run saves the tickets and their related tickets to the profile's knowledge graph (~/.jira-cache-mcp/<profile>/), with OpenAI embeddings (OPENAI_EMBEDDING_MODEL, default text-embedding-3-small) of each summary and description for vector search. A full sync (no last sync time, no --jql, no --limit) rebuilds the graph from scratch; other runs update and add tickets. Until a full sync of the graph has completed, the last sync time is ignored.",
  },
});
