import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ExitCode } from "@stricli/core";
import type { JiraClientFactory, SearchOptions, Ticket } from "../services/jira.ts";
import { saveProfiles } from "../services/profiles.ts";
import { runCli, tempDir } from "../services/test-support.ts";
import {
  formatRelatedTicket,
  formatTicketDetails,
  formatTicketHeader,
  formatTimestamp,
  MAX_DESCRIPTION_LENGTH,
} from "./sync.ts";
import { DEFAULT_SYNC_JQL, DEFAULT_SYNC_LIMIT, type Profile } from "../services/validation.ts";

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
      updated: "2026-12-10T14:23:45.123Z",
      related: [
        { key: "PROJ-7", type: "Blocks", direction: "outbound", relation: "blocks" },
        { key: "PROJ-3", type: "Blocks", direction: "inbound", relation: "is blocked by" },
        { key: "OPS-12", type: "Relates", direction: "outbound", relation: "relates to" },
      ],
    },
    {
      key: "PROJ-2",
      type: "Story",
      status: "To Do",
      summary: "Add search",
      description: "",
      labels: [],
      updated: "",
      related: [],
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

  const sync = (argv: string[], jira = fakeJira(async () => issues)) =>
    runCli(["sync", ...argv], { profilesPath, createJiraClient: jira });

  test("uses the default profile, default JQL and limit", async () => {
    const result = await sync([]);

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(calls, [
      { profile: personal, options: { jql: DEFAULT_SYNC_JQL, limit: DEFAULT_SYNC_LIMIT } },
    ]);
  });

  test("shows ID, type, status and summary, then description, labels and related tickets", async () => {
    const result = await sync([]);
    const output = result.output.join("\n");

    assert.match(output, /Fetched 2 tickets/);
    assert.ok(result.output.includes("PROJ-1 · Bug · In Progress · Fix login"));
    assert.ok(
      result.output.includes(
        [
          `Last modified: ${formatTimestamp("2026-12-10T14:23:45.123Z")}`,
          "Description:\nUsers are sent to a blank page.\nHappens on Safari only.",
          "Labels: auth, web",
          [
            "Related tickets:",
            "- PROJ-7 · Blocks · outbound (blocks)",
            "- PROJ-3 · Blocks · inbound (is blocked by)",
            "- OPS-12 · Relates · outbound (relates to)",
          ].join("\n"),
        ].join("\n\n"),
      ),
    );
    assert.ok(result.output.includes("PROJ-2 · Story · To Do · Add search"));
    assert.ok(
      result.output.includes(
        "Last modified: (unknown)\n\nDescription:\n(none)\n\nLabels: (none)\n\nRelated tickets: (none)",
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
    updated: "",
    related: [],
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

  test("puts the last modified date first in the details", () => {
    const details = formatTicketDetails({ ...ticket, updated: "2026-12-10T14:23:45.123Z" }, "UTC");
    assert.ok(details.startsWith("Last modified: 2026-12-10 14:23 UTC\n\nDescription:"));
  });

  test("formats a related ticket without a relation phrase", () => {
    assert.equal(
      formatRelatedTicket({ key: "B-2", type: "", direction: "inbound", relation: "" }),
      "- B-2 · - · inbound",
    );
  });

  test("shows '-' for a missing type or status", () => {
    assert.equal(formatTicketHeader(ticket), "A-1 · - · - · Title");
  });

  test("cuts long descriptions", () => {
    const details = formatTicketDetails(ticket);
    assert.ok(details.includes(`${"x".repeat(MAX_DESCRIPTION_LENGTH)}…`));
    assert.ok(!details.includes("x".repeat(MAX_DESCRIPTION_LENGTH + 1)));
  });
});
