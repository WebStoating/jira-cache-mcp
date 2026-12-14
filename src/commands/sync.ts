import { buildCommand } from "@stricli/core";
import type { AppContext } from "../context.ts";
import {
  describeJiraError,
  jqlUpdatedSince,
  type RelatedTicket,
  type Ticket,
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

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).trimEnd()}…`;
}

/** Header line: Ticket ID · Issue Type · Status · Summary. */
export function formatTicketHeader(ticket: Ticket): string {
  return [ticket.key, ticket.type || "-", ticket.status || "-", ticket.summary].join(" · ");
}

/** One related ticket: ID · link type · direction (relation from this ticket's side). */
export function formatRelatedTicket(related: RelatedTicket): string {
  const relation = related.relation ? ` (${related.relation})` : "";
  return `- ${related.key} · ${related.type || "-"} · ${related.direction}${relation}`;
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

/** Details below the header: last modified date, description, labels and related tickets. */
export function formatTicketDetails(ticket: Ticket, timeZone?: string): string {
  const description = ticket.description
    ? truncate(ticket.description, MAX_DESCRIPTION_LENGTH)
    : "(none)";
  return [
    `Last modified: ${formatTimestamp(ticket.updated, timeZone)}`,
    `Description:\n${description}`,
    `Labels: ${ticket.labels.length > 0 ? ticket.labels.join(", ") : "(none)"}`,
    ticket.related.length > 0
      ? `Related tickets:\n${ticket.related.map(formatRelatedTicket).join("\n")}`
      : "Related tickets: (none)",
  ].join("\n\n");
}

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

  // --jql runs as given. Otherwise the last sync time, when there is one,
  // replaces the default 180-day window, so Jira scans only recent changes.
  const lastSyncedAt = flags.jql === undefined ? profile.lastSyncedAt : undefined;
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

  // Only a full run of the default query covers everything the next sync skips.
  if (flags.limit === undefined && flags.jql === undefined) {
    // Re-read the file so changes made while fetching are kept.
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
      "Searches Jira with the given JQL using the selected profile and lists each ticket's ID, issue type, status and summary, followed by its last modified date, description, labels and related tickets (issue links, with the link type and whether the link is inbound or outbound).\nWithout --jql, sync fetches tickets updated in the last 180 days, or only those updated after the profile's last sync time when it has one. Without --jql and --limit it fetches every matching ticket and saves the time the sync started to the profile (lastSyncedAt).\n--jql takes priority: the query runs exactly as given, and the last sync time is neither used nor changed.",
  },
});
