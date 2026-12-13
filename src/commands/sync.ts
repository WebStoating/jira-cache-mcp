import { buildCommand } from "@stricli/core";
import type { AppContext } from "../context.ts";
import { describeJiraError, type IssueSummary } from "../jira.ts";
import { loadProfiles } from "../profiles.ts";
import {
  DEFAULT_PROFILE_NAME,
  DEFAULT_SYNC_JQL,
  DEFAULT_SYNC_LIMIT,
  MAX_SYNC_LIMIT,
  parseJql,
  parseLimit,
  parseProfileName,
} from "../validation.ts";

interface SyncFlags {
  readonly profile: string;
  readonly jql: string;
  readonly limit: number;
}

function formatField({ id, name }: IssueSummary["fields"][number]): string {
  return name === id || !id.startsWith("customfield_") ? name : `${name} (${id})`;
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

  const spin = prompts.spinner();
  spin.start(`Fetching tickets from ${profile.url} (profile "${profile.name}")`);
  let issues: IssueSummary[];
  try {
    issues = await this.createJiraClient(profile).searchIssues({
      jql: flags.jql,
      limit: flags.limit,
    });
  } catch (error) {
    spin.error("Fetching tickets failed");
    fail(describeJiraError(error, profile));
    return;
  }
  spin.stop(`Fetched ${issues.length} ticket${issues.length === 1 ? "" : "s"}`);

  if (issues.length === 0) {
    prompts.log.warn(`No tickets match: ${flags.jql}`);
  }
  for (const issue of issues) {
    prompts.log.step(`${issue.key}  ${issue.title}`);
    prompts.log.message(
      `Fields (${issue.fields.length}): ${issue.fields.map(formatField).join(", ")}`,
    );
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
        brief: "JQL query that selects the tickets",
        default: DEFAULT_SYNC_JQL,
      },
      limit: {
        kind: "parsed",
        parse: parseLimit,
        brief: `Maximum number of tickets to fetch (1-${MAX_SYNC_LIMIT})`,
        default: String(DEFAULT_SYNC_LIMIT),
      },
    },
  },
  docs: {
    brief: "Fetch Jira tickets and show their IDs, titles and fields",
    fullDescription:
      "Searches Jira with the given JQL using the selected profile and lists each ticket's ID, title and the fields that have a value.",
  },
});
