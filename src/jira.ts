import {
  createCloudClient,
  isApiError,
  isAuthError,
  isForbiddenError,
  isNetworkError,
  isNotFoundError,
  isRateLimitError,
} from "jira.js";
import type { Profile } from "./validation.ts";

/** Largest page the Jira search endpoint returns. */
const MAX_PAGE_SIZE = 100;

export interface IssueField {
  /** Field ID, such as `summary` or `customfield_10020`. */
  readonly id: string;
  /** Display name, such as `Summary` or `Sprint`. */
  readonly name: string;
}

export interface IssueSummary {
  /** Ticket ID, such as `PROJ-123`. */
  readonly key: string;
  readonly title: string;
  /** Fields that have a value on this ticket, sorted by name. */
  readonly fields: readonly IssueField[];
}

export interface SearchOptions {
  readonly jql: string;
  readonly limit: number;
}

/** The Jira operations the CLI uses. Tests replace it with a fake. */
export interface JiraClient {
  searchIssues(options: SearchOptions): Promise<IssueSummary[]>;
}

export type JiraClientFactory = (profile: Profile) => JiraClient;

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** Builds an `IssueSummary` from a raw Jira issue and the search's field-name map. */
export function toIssueSummary(
  issue: { key?: string; id?: string; fields?: Record<string, unknown> },
  names: Record<string, string> = {},
): IssueSummary {
  const fields = Object.entries(issue.fields ?? {})
    .filter(([, value]) => hasValue(value))
    .map(([id]) => ({ id, name: names[id] ?? id }))
    .toSorted((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
  const summary = issue.fields?.summary;
  return {
    key: issue.key ?? issue.id ?? "(no key)",
    title: typeof summary === "string" ? summary : "",
    fields,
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
      const issues: IssueSummary[] = [];
      let nextPageToken: string | undefined;
      do {
        const page = await jira.issueSearch.searchIssues({
          jql,
          maxResults: Math.min(MAX_PAGE_SIZE, limit - issues.length),
          fields: ["*all"],
          expand: "names",
          nextPageToken,
        });
        for (const issue of page.issues ?? []) {
          issues.push(toIssueSummary(issue, page.names));
        }
        nextPageToken = page.nextPageToken ?? undefined;
      } while (nextPageToken && issues.length < limit);
      return issues.slice(0, limit);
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
