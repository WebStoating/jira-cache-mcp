import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ExitCode } from "@stricli/core";
import type { RelatedTicketExtractor } from "../services/ai.ts";
import type { JiraClientFactory, RelatedTicket, SearchOptions, Ticket } from "../services/jira.ts";
import { loadProfiles, saveProfiles } from "../services/profiles.ts";
import { runCli, tempDir } from "../services/test-support.ts";
import {
  formatComment,
  formatRelatedTicket,
  formatTicketDetails,
  formatTicketHeader,
  formatTimestamp,
  MAX_COMMENT_LENGTH,
  MAX_DESCRIPTION_LENGTH,
} from "./sync.ts";
import { DEFAULT_SYNC_JQL, type Profile } from "../services/validation.ts";

const work: Profile = {
  name: "work",
  url: "https://work.atlassian.net",
  email: "me@work.com",
  token: "t2",
};
const personal: Profile = {
  name: "default",
  url: "https://acme.atlassian.net",
  email: "me@example.com",
  token: "t1",
};

describe("sync", () => {
  let cleanup: () => void;
  let profilesPath: string;
  let calls: { profile: Profile; options: SearchOptions }[];

  const fakeJira =
    (result: () => Promise<unknown>): JiraClientFactory =>
    (profile) => ({
      searchIssues: async (options) => {
        calls.push({ profile, options });
        return (await result()) as never;
      },
    });

  const issues: Ticket[] = [
    {
      key: "PROJ-1",
      type: "Bug",
      status: "In Progress",
      summary: "Fix login",
      description: "Users are sent to a blank page.\nHappens on Safari only.",
      labels: ["auth", "web"],
      assignee: "Bob",
      created: "2026-12-01T09:00:00.000Z",
      updated: "2026-12-10T14:23:45.123Z",
      related: [
        {
          key: "PROJ-7",
          type: "Blocks",
          direction: "outbound",
          relation: "blocks",
          source: "jira",
        },
        {
          key: "PROJ-3",
          type: "Blocks",
          direction: "inbound",
          relation: "is blocked by",
          source: "jira",
        },
        {
          key: "OPS-12",
          type: "Relates",
          direction: "outbound",
          relation: "relates to",
          source: "jira",
        },
      ],
      comments: [
        {
          author: "Alice",
          body: "Reproduced on Safari 18.\nNot on Chrome.",
          created: "2026-12-10T15:00:00.000Z",
        },
        { author: "", body: "", created: "" },
      ],
    },
    {
      key: "PROJ-2",
      type: "Story",
      status: "To Do",
      summary: "Add search",
      description: "",
      labels: [],
      assignee: "",
      created: "",
      updated: "",
      related: [],
      comments: [],
    },
  ];

  beforeEach(async () => {
    let dir: string;
    ({ dir, cleanup } = tempDir());
    profilesPath = join(dir, "profiles.yaml");
    calls = [];
    await saveProfiles(profilesPath, { profiles: [personal, work] });
  });
  afterEach(() => cleanup());

  const sync = (
    argv: string[],
    jira = fakeJira(async () => issues),
    relatedTicketExtractor?: RelatedTicketExtractor,
  ) => runCli(["sync", ...argv], { profilesPath, createJiraClient: jira, relatedTicketExtractor });

  test("uses the default profile and JQL, and fetches all tickets", async () => {
    const result = await sync([]);

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(calls, [
      { profile: personal, options: { jql: DEFAULT_SYNC_JQL, limit: undefined } },
    ]);
  });

  test("saves when a full sync started to the profile", async () => {
    const before = new Date().toISOString();
    const result = await sync([]);
    const after = new Date().toISOString();

    assert.equal(result.exitCode, ExitCode.Success);
    const [saved, other] = (await loadProfiles(profilesPath)).profiles;
    assert.ok(saved?.lastSyncedAt, "lastSyncedAt is saved");
    assert.ok(saved.lastSyncedAt >= before && saved.lastSyncedAt <= after);
    assert.deepEqual(
      { ...saved, lastSyncedAt: undefined },
      { ...personal, lastSyncedAt: undefined },
    );
    assert.deepEqual(other, work);
  });

  test("does not save the sync time when --limit is given", async () => {
    await sync(["--limit", "5"]);
    assert.deepEqual((await loadProfiles(profilesPath)).profiles, [personal, work]);
  });

  test("does not save the sync time when fetching fails", async () => {
    await sync(
      [],
      fakeJira(async () => {
        throw new Error("connection reset");
      }),
    );
    assert.deepEqual((await loadProfiles(profilesPath)).profiles, [personal, work]);
  });

  test("after a sync, fetches only tickets updated after the last sync time", async () => {
    const lastSyncedAt = "2026-12-10T14:00:00.000Z";
    await saveProfiles(profilesPath, { profiles: [{ ...personal, lastSyncedAt }, work] });
    const tickets = [
      { ...issues[1]!, key: "NEW-1", updated: "2026-12-10T14:00:30.000Z" },
      { ...issues[1]!, key: "OLD-1", updated: "2026-12-10T13:59:59.000Z" },
      { ...issues[1]!, key: "SAME-1", updated: lastSyncedAt },
    ];

    const result = await sync(
      [],
      fakeJira(async () => tickets),
    );

    assert.equal(result.exitCode, ExitCode.Success);
    assert.match(calls[0]!.options.jql, /^updated >= -\d+m ORDER BY updated DESC$/);
    const output = result.output.join("\n");
    assert.match(output, /Fetched 1 ticket\b/);
    assert.match(output, /NEW-1/);
    assert.doesNotMatch(output, /OLD-1|SAME-1/);
    const saved = (await loadProfiles(profilesPath)).profiles[0]!;
    assert.ok(saved.lastSyncedAt! > lastSyncedAt, "lastSyncedAt moves forward");
  });

  test("--jql takes priority: runs as given and ignores and keeps the last sync time", async () => {
    const lastSyncedAt = "2026-12-10T14:00:00.000Z";
    const profiles = [{ ...personal, lastSyncedAt }, work];
    await saveProfiles(profilesPath, { profiles });
    const old = { ...issues[1]!, key: "OLD-1", updated: "2026-01-01T00:00:00.000Z" };

    const result = await sync(
      ["--jql", "project = X ORDER BY key"],
      fakeJira(async () => [old]),
    );

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(calls[0]!.options, { jql: "project = X ORDER BY key", limit: undefined });
    assert.match(result.output.join("\n"), /OLD-1/);
    assert.doesNotMatch(result.output.join("\n"), /last sync/);
    assert.deepEqual((await loadProfiles(profilesPath)).profiles, profiles);
  });

  test("does not save the sync time for a custom --jql without a profile sync time", async () => {
    await sync(["--jql", "project = X"]);
    assert.deepEqual((await loadProfiles(profilesPath)).profiles, [personal, work]);
  });

  test("says so when nothing changed since the last sync", async () => {
    await saveProfiles(profilesPath, {
      profiles: [{ ...personal, lastSyncedAt: "2026-12-10T14:00:00.000Z" }],
    });
    const result = await sync(
      [],
      fakeJira(async () => []),
    );
    assert.match(result.output.join("\n"), /No tickets were updated since the last sync/);
  });

  test("shows ID, type, status and summary, then description, labels and related tickets", async () => {
    const result = await sync([]);
    const output = result.output.join("\n");

    assert.match(output, /Fetched 2 tickets/);
    assert.ok(result.output.includes("PROJ-1 · Bug · In Progress · Fix login"));
    assert.ok(
      result.output.includes(
        [
          [
            "Assignee: Bob",
            `Created: ${formatTimestamp("2026-12-01T09:00:00.000Z")}`,
            `Last modified: ${formatTimestamp("2026-12-10T14:23:45.123Z")}`,
          ].join("\n"),
          "Description:\nUsers are sent to a blank page.\nHappens on Safari only.",
          "Labels: auth, web",
          [
            "Related tickets:",
            "- PROJ-7 · Blocks · outbound (blocks)",
            "- PROJ-3 · Blocks · inbound (is blocked by)",
            "- OPS-12 · Relates · outbound (relates to)",
          ].join("\n"),
          [
            "Comments (2):",
            `- Alice · ${formatTimestamp("2026-12-10T15:00:00.000Z")}`,
            "  Reproduced on Safari 18.",
            "  Not on Chrome.",
            "- (unknown author) · (unknown)",
            "  (empty)",
          ].join("\n"),
        ].join("\n\n"),
      ),
    );
    assert.ok(result.output.includes("PROJ-2 · Story · To Do · Add search"));
    assert.ok(
      result.output.includes(
        "Assignee: (unassigned)\nCreated: (unknown)\nLast modified: (unknown)\n\nDescription:\n(none)\n\nLabels: (none)\n\nRelated tickets: (none)\n\nComments: (none)",
      ),
    );
  });

  test("uses the profile, JQL and limit given as flags", async () => {
    const result = await sync(["--profile", "work", "--jql", "project = X", "--limit", "5"]);

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(calls, [{ profile: work, options: { jql: "project = X", limit: 5 } }]);
  });

  test("fails when the profile does not exist", async () => {
    const result = await sync(["--profile", "missing"]);

    assert.equal(result.exitCode, 1);
    assert.equal(calls.length, 0);
    assert.match(
      result.output.join("\n"),
      /Profile "missing" not found. Available profiles: default, work/,
    );
  });

  test("tells the user to run configure when there are no profiles", async () => {
    const result = await runCli(["sync"], {
      profilesPath: join(profilesPath, "..", "none.yaml"),
      createJiraClient: fakeJira(async () => []),
    });

    assert.equal(result.exitCode, 1);
    assert.match(
      result.output.join("\n"),
      /No profiles configured yet. Run "jira-cache-mcp configure"/,
    );
  });

  test("warns when no tickets match", async () => {
    const result = await sync(
      [],
      fakeJira(async () => []),
    );

    assert.equal(result.exitCode, ExitCode.Success);
    assert.match(result.output.join("\n"), /No tickets match/);
  });

  test("reports Jira errors", async () => {
    const result = await sync(
      [],
      fakeJira(async () => {
        throw new Error("connection reset");
      }),
    );

    assert.equal(result.exitCode, 1);
    assert.match(result.output.join("\n"), /spinner error: Fetching tickets failed/);
    assert.match(result.output.join("\n"), /connection reset/);
  });

  test("says AI extraction is off when OPENAI_API_KEY is not set", async () => {
    const result = await sync([]);
    assert.match(result.output.join("\n"), /OPENAI_API_KEY is not set/);
  });

  test("adds related tickets found by AI and logs them", async () => {
    const found: RelatedTicket = {
      key: "PROJ-9",
      type: "Relates",
      direction: "outbound",
      relation: "relates to",
      source: "ai",
    };
    const seen: string[] = [];
    const extractor: RelatedTicketExtractor = {
      model: "test-model",
      extract: async (ticket) => {
        seen.push(ticket.key);
        return ticket.key === "PROJ-1" ? [found] : [];
      },
    };

    const result = await sync([], undefined, extractor);

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(seen.toSorted(), ["PROJ-1", "PROJ-2"]);
    const output = result.output.join("\n");
    assert.match(output, /Extracting related tickets .* with AI \(test-model\)/);
    assert.ok(
      result.output.includes(
        "AI found in PROJ-1: PROJ-9 · Relates · outbound (relates to) · found by AI",
      ),
    );
    assert.match(output, /AI found 1 related ticket in 2 tickets/);
    assert.match(
      output,
      /- OPS-12 · Relates · outbound \(relates to\)\n- PROJ-9 · Relates · outbound \(relates to\) · found by AI/,
    );
  });

  test("reports an AI failure for one ticket and keeps going", async () => {
    const extractor: RelatedTicketExtractor = {
      model: "test-model",
      extract: async (ticket) => {
        if (ticket.key === "PROJ-1") throw new Error("rate limited");
        return [];
      },
    };

    const result = await sync([], undefined, extractor);

    assert.equal(result.exitCode, ExitCode.Success);
    assert.match(result.output.join("\n"), /AI extraction failed for PROJ-1: rate limited/);
    assert.ok(result.output.includes("PROJ-2 · Story · To Do · Add search"));
  });

  test("rejects invalid flag values", async () => {
    for (const argv of [
      ["--profile", "bad name"],
      ["--limit", "0"],
      ["--limit", "abc"],
      ["--jql", " "],
    ]) {
      const result = await sync(argv);
      assert.equal(result.exitCode, ExitCode.InvalidArgument, argv.join(" "));
    }
    assert.equal(calls.length, 0);
  });
});

describe("ticket formatting", () => {
  const ticket: Ticket = {
    key: "A-1",
    type: "",
    status: "",
    summary: "Title",
    description: "x".repeat(MAX_DESCRIPTION_LENGTH + 10),
    labels: [],
    assignee: "",
    created: "",
    updated: "",
    related: [],
    comments: [],
  };

  test("formats the last modified date in the given time zone", () => {
    const iso = "2026-12-10T14:23:45.123Z";
    assert.equal(formatTimestamp(iso, "UTC"), "2026-12-10 14:23 UTC");
    assert.equal(formatTimestamp(iso, "Europe/Berlin"), "2026-12-10 15:23 GMT+1");
    assert.equal(formatTimestamp(iso, "America/New_York"), "2026-12-10 09:23 EST");
    assert.equal(
      formatTimestamp("2026-12-31T23:30:00.000Z", "Asia/Tokyo"),
      "2027-01-01 08:30 GMT+9",
    );
    assert.equal(formatTimestamp(""), "(unknown)");
  });

  test("puts the assignee and dates first in the details", () => {
    const details = formatTicketDetails(
      {
        ...ticket,
        assignee: "Bob",
        created: "2026-12-01T09:00:00.000Z",
        updated: "2026-12-10T14:23:45.123Z",
      },
      "UTC",
    );
    assert.ok(
      details.startsWith(
        "Assignee: Bob\nCreated: 2026-12-01 09:00 UTC\nLast modified: 2026-12-10 14:23 UTC\n\nDescription:",
      ),
    );
  });

  test("marks related tickets found by AI", () => {
    assert.equal(
      formatRelatedTicket({
        key: "B-2",
        type: "Relates",
        direction: "outbound",
        relation: "relates to",
        source: "ai",
      }),
      "- B-2 · Relates · outbound (relates to) · found by AI",
    );
  });

  test("formats a related ticket without a relation phrase", () => {
    assert.equal(
      formatRelatedTicket({
        key: "B-2",
        type: "",
        direction: "inbound",
        relation: "",
        source: "jira",
      }),
      "- B-2 · - · inbound",
    );
  });

  test("shows '-' for a missing type or status", () => {
    assert.equal(formatTicketHeader(ticket), "A-1 · - · - · Title");
  });

  test("cuts long comments", () => {
    const text = formatComment({
      author: "A",
      body: "y".repeat(MAX_COMMENT_LENGTH + 10),
      created: "",
    });
    assert.ok(text.includes(`  ${"y".repeat(MAX_COMMENT_LENGTH)}…`));
    assert.ok(!text.includes("y".repeat(MAX_COMMENT_LENGTH + 1)));
  });

  test("cuts long descriptions", () => {
    const details = formatTicketDetails(ticket);
    assert.ok(details.includes(`${"x".repeat(MAX_DESCRIPTION_LENGTH)}…`));
    assert.ok(!details.includes("x".repeat(MAX_DESCRIPTION_LENGTH + 1)));
  });
});
