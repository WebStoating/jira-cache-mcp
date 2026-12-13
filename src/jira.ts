import {
  createCloudClient,
  isApiError,
  isAuthError,
  isForbiddenError,
  isNetworkError,
  isNotFoundError,
  isRateLimitError,
} from "jira.js";
import { adfToText } from "./adf.ts";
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
}

export interface SearchOptions {
  readonly jql: string;
  readonly limit: number;
}

/** The Jira operations the CLI uses. Tests replace it with a fake. */
export interface JiraClient {
  searchIssues(options: SearchOptions): Promise<Ticket[]>;
}

export type JiraClientFactory = (profile: Profile) => JiraClient;

/** Jira fields `searchIssues` requests; `toTicket` reads only these. */
export const TICKET_FIELDS = ["summary", "issuetype", "status", "description", "labels"];

function nameOf(value: unknown): string {
  if (typeof value === "object" && value !== null && "name" in value) {
    const { name } = value;
    if (typeof name === "string") return name;
  }
  return "";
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
  };
}

/** Creates a Jira Cloud client that authenticates with the profile's email and API token. */
export function createJiraClient(profile: Profile): JiraClient {
  const jira = createCloudClient({
    host: profile.url,
    auth: { type: "basic", email: profile.email, apiToken: profile.token },
  });

  return {
    async searchIssues({ jql, limit }) {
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
