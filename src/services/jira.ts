import {
  createCloudClient,
  isApiError,
  isAuthError,
  isForbiddenError,
  isNetworkError,
  isNotFoundError,
  isRateLimitError,
} from "jira.js";
import { adfToText } from "../common/adf.ts";
import type { Profile } from "./validation.ts";

/** Largest page the Jira search endpoint returns. */
const MAX_PAGE_SIZE = 100;

export interface Ticket {
  /** Ticket ID, such as `PROJ-123`. */
  readonly key: string;
  /** Issue type name, such as `Bug` or `Story`. */
  readonly type: string;
  /** Status name, such as `In Progress`. */
  readonly status: string;
  /** The ticket's summary (Jira's `summary` field). */
  readonly summary: string;
  /** Plain-text description, converted from Atlassian Document Format. */
  readonly description: string;
  readonly labels: readonly string[];
  /** When the ticket was last modified (Jira's `updated` field), as an ISO 8601 UTC string; `""` if unknown. */
  readonly updated: string;
  /** Linked tickets (Jira issue links), in the order Jira returns them. */
  readonly related: readonly RelatedTicket[];
}

export type LinkDirection = "inbound" | "outbound";

export interface RelatedTicket {
  /** Linked ticket ID, such as `PROJ-7`. */
  readonly key: string;
  /** Link type name, such as `Blocks` or `Relates`. */
  readonly type: string;
  /**
   * `outbound` when this ticket is the link's source (this ticket "blocks"
   * the other one); `inbound` when the other ticket points at this one
   * (this ticket "is blocked by" it).
   */
  readonly direction: LinkDirection;
  /** The relation as Jira words it from this ticket's side, such as `blocks` or `is blocked by`. */
  readonly relation: string;
}

export interface SearchOptions {
  readonly jql: string;
  /** Maximum number of tickets; `undefined` fetches every matching ticket. */
  readonly limit: number | undefined;
}

/** The Jira operations the CLI uses. Tests replace it with a fake. */
export interface JiraClient {
  searchIssues(options: SearchOptions): Promise<Ticket[]>;
}

export type JiraClientFactory = (profile: Profile) => JiraClient;

/** Jira fields `searchIssues` requests; `toTicket` reads only these. */
export const TICKET_FIELDS = [
  "summary",
  "issuetype",
  "status",
  "description",
  "labels",
  "issuelinks",
  "updated",
];

function nameOf(value: unknown): string {
  if (typeof value === "object" && value !== null && "name" in value) {
    const { name } = value;
    if (typeof name === "string") return name;
  }
  return "";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Reads one entry of Jira's `issuelinks` field; skips entries without a linked ticket key. */
export function toRelatedTicket(link: unknown): RelatedTicket | undefined {
  const entry = record(link);
  const type = record(entry?.type);
  const outward = record(entry?.outwardIssue);
  const inward = record(entry?.inwardIssue);
  const other = outward ?? inward;
  const key = str(other?.key);
  if (!key) return undefined;
  const direction: LinkDirection = outward ? "outbound" : "inbound";
  return {
    key,
    type: str(type?.name),
    direction,
    relation: str(direction === "outbound" ? type?.outward : type?.inward),
  };
}

/**
 * Converts a Jira timestamp to ISO 8601 UTC; `""` if missing or invalid.
 * Accepts a `Date` (jira.js parses fields such as `updated` into `Date`s) or
 * a raw string such as `2026-12-10T14:23:45.123+0000`.
 */
export function toIsoTimestamp(value: unknown): string {
  let date: Date;
  if (value instanceof Date) date = value;
  else if (typeof value === "string" && value) date = new Date(value);
  else return "";
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

/** Builds a `Ticket` from a raw Jira issue. */
export function toTicket(issue: {
  key?: string;
  id?: string;
  fields?: Record<string, unknown>;
}): Ticket {
  const fields = issue.fields ?? {};
  const labels = Array.isArray(fields.labels)
    ? fields.labels.filter((label): label is string => typeof label === "string")
    : [];
  return {
    key: issue.key ?? issue.id ?? "(no key)",
    type: nameOf(fields.issuetype),
    status: nameOf(fields.status),
    summary: typeof fields.summary === "string" ? fields.summary : "",
    description: adfToText(fields.description),
    labels,
    updated: toIsoTimestamp(fields.updated),
    related: Array.isArray(fields.issuelinks)
      ? fields.issuelinks.flatMap((link) => toRelatedTicket(link) ?? [])
      : [],
  };
}

/**
 * Narrows `jql` to tickets updated at or after `since` (an ISO timestamp),
 * keeping any `ORDER BY` clause at the end. JQL compares minutes only, and
 * absolute dates are read in the Jira user's time zone, so this uses a
 * relative condition (`updated >= -Nm`) rounded to include a spare minute.
 * Filter the results by `Ticket.updated` for an exact cut-off.
 */
export function jqlUpdatedSince(jql: string, since: string, now: Date): string {
  const minutes = Math.max(1, Math.ceil((now.getTime() - Date.parse(since)) / 60_000) + 1);
  const orderBy = /\border\s+by\b/i.exec(jql);
  const where = (orderBy ? jql.slice(0, orderBy.index) : jql).trim();
  const order = orderBy ? ` ${jql.slice(orderBy.index).trim()}` : "";
  return `${where ? `(${where}) AND ` : ""}updated >= -${minutes}m${order}`;
}

/** Creates a Jira Cloud client that authenticates with the profile's email and API token. */
export function createJiraClient(profile: Profile): JiraClient {
  const jira = createCloudClient({
    host: profile.url,
    auth: { type: "basic", email: profile.email, apiToken: profile.token },
  });

  return {
    async searchIssues({ jql, limit = Number.POSITIVE_INFINITY }) {
      const tickets: Ticket[] = [];
      let nextPageToken: string | undefined;
      do {
        const page = await jira.issueSearch.searchIssues({
          jql,
          maxResults: Math.min(MAX_PAGE_SIZE, limit - tickets.length),
          fields: TICKET_FIELDS,
          nextPageToken,
        });
        for (const issue of page.issues ?? []) {
          tickets.push(toTicket(issue));
        }
        nextPageToken = page.nextPageToken ?? undefined;
      } while (nextPageToken && tickets.length < limit);
      return tickets.slice(0, limit);
    },
  };
}

/** Turns an error from jira.js into a message that tells the user what to do. */
export function describeJiraError(error: unknown, profile: Profile): string {
  const fix = `Run "jira-cache-mcp configure" and update profile "${profile.name}".`;
  if (isAuthError(error)) {
    return `Jira rejected the email or API token (HTTP ${error.status}). ${fix}`;
  }
  if (isForbiddenError(error)) {
    return `Access denied by Jira (HTTP 403). Check that ${profile.email} can browse these tickets.`;
  }
  if (isNotFoundError(error)) {
    return `Jira returned "not found" (HTTP 404). Check the site URL ${profile.url}. ${fix}`;
  }
  if (isRateLimitError(error)) {
    return "Jira is rate limiting requests (HTTP 429). Try again in a minute.";
  }
  if (isApiError(error)) {
    return `Jira request failed (HTTP ${error.status}): ${error.message}`;
  }
  if (isNetworkError(error)) {
    return `Could not reach ${profile.url}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
