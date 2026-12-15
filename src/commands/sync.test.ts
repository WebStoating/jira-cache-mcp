import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ExitCode } from "@stricli/core";
import {
  EMBEDDING_DIMENSIONS,
  type RelatedTicketExtractor,
  type TicketEmbedder,
} from "../services/ai.ts";
import type { JiraClientFactory, RelatedTicket, SearchOptions, Ticket } from "../services/jira.ts";
import { loadProfiles, saveProfiles } from "../services/profiles.ts";
import { fakeTicketGraph, runCli, tempDir } from "../services/test-support.ts";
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

const vector = (value: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, () => value);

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
    extra: { graph?: ReturnType<typeof fakeTicketGraph>; ticketEmbedder?: TicketEmbedder } = {},
  ) =>
    runCli(["sync", ...argv], {
      profilesPath,
      createJiraClient: jira,
      relatedTicketExtractor,
      openTicketGraph: extra.graph?.open,
      ticketEmbedder: extra.ticketEmbedder,
    });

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

  const withSyncTime = async () => {
    await saveProfiles(profilesPath, {
      profiles: [{ ...personal, lastSyncedAt: "2026-12-10T14:00:00.000Z" }, work],
    });
  };

  describe("graph", () => {
    test("a full sync replaces the graph", async () => {
      const graph = fakeTicketGraph();
      const result = await sync([], undefined, undefined, { graph });

      assert.equal(result.exitCode, ExitCode.Success);
      assert.deepEqual(graph.openedProfiles, ["default"]);
      assert.equal(graph.saved.length, 1);
      assert.equal(graph.saved[0]!.replace, true);
      assert.deepEqual(
        graph.saved[0]!.tickets.map((t) => t.ticket.key),
        ["PROJ-1", "PROJ-2"],
      );
      assert.ok(graph.closed());
      assert.match(result.output.join("\n"), /Saved 2 tickets to the graph \(\/graphs\/default\)/);
    });

    test("an incremental sync only upserts", async () => {
      await withSyncTime();
      const graph = fakeTicketGraph({ hasFullSync: true });
      await sync(
        [],
        fakeJira(async () => [{ ...issues[1]!, updated: "2026-12-11T00:00:00.000Z" }]),
        undefined,
        { graph },
      );

      assert.match(calls[0]!.options.jql, /^updated >= -\d+m/);
      assert.equal(graph.saved[0]!.replace, false);
    });

    test("a graph without a completed full sync forces a full sync", async () => {
      await withSyncTime();
      const graph = fakeTicketGraph({ hasFullSync: false });
      const result = await sync([], undefined, undefined, { graph });

      assert.equal(result.exitCode, ExitCode.Success);
      assert.equal(calls[0]!.options.jql, DEFAULT_SYNC_JQL);
      assert.equal(graph.saved[0]!.replace, true);
      assert.match(result.output.join("\n"), /graph has no completed full sync/);
      const saved = (await loadProfiles(profilesPath)).profiles[0]!;
      assert.ok(saved.lastSyncedAt! > "2026-12-10T14:00:00.000Z");
    });

    test("--jql and --limit only upsert", async () => {
      for (const argv of [
        ["--jql", "project = X"],
        ["--limit", "5"],
      ]) {
        const graph = fakeTicketGraph({ hasFullSync: false });
        calls = [];
        await sync(argv, undefined, undefined, { graph });
        assert.equal(graph.saved[0]!.replace, false, argv.join(" "));
      }
      assert.equal(calls[0]!.options.jql, DEFAULT_SYNC_JQL);
    });

    test("--limit on an incomplete graph does not claim to be a full sync", async () => {
      await withSyncTime();
      const result = await sync(["--limit", "5"], undefined, undefined, {
        graph: fakeTicketGraph({ hasFullSync: false }),
      });
      assert.equal(calls[0]!.options.jql, DEFAULT_SYNC_JQL);
      assert.doesNotMatch(result.output.join("\n"), /this is a full sync/);
    });

    test("a graph error on the first query fails cleanly", async () => {
      await withSyncTime();
      const graph = fakeTicketGraph({ checkError: new Error("storage locked") });
      const result = await sync([], undefined, undefined, { graph });

      assert.equal(result.exitCode, 1);
      assert.equal(calls.length, 0);
      assert.match(result.output.join("\n"), /graph for profile "default".*storage locked/s);
      assert.ok(graph.closed());
    });

    test("--jql runs as given even when the graph is empty", async () => {
      await withSyncTime();
      await sync(["--jql", "project = X"], undefined, undefined, {
        graph: fakeTicketGraph({ hasFullSync: false }),
      });
      assert.equal(calls[0]!.options.jql, "project = X");
    });

    test("stores embeddings and AI-found related tickets", async () => {
      const graph = fakeTicketGraph();
      const found: RelatedTicket = {
        key: "PROJ-9",
        type: "Relates",
        direction: "outbound",
        relation: "relates to",
        source: "ai",
      };
      const extractor: RelatedTicketExtractor = {
        model: "test-model",
        extract: async (ticket) => (ticket.key === "PROJ-1" ? [found] : []),
      };
      const embedded: string[][] = [];
      const ticketEmbedder: TicketEmbedder = {
        model: "embed-test",
        embed: async (tickets) => {
          embedded.push(tickets.map((t) => t.key));
          return [vector(0.5), null];
        },
      };

      const result = await sync([], undefined, extractor, { graph, ticketEmbedder });

      assert.equal(result.exitCode, ExitCode.Success);
      assert.deepEqual(embedded, [["PROJ-1", "PROJ-2"]]);
      const [first, second] = graph.saved[0]!.tickets;
      assert.deepEqual(first!.embedding, vector(0.5));
      assert.equal(second!.embedding, null);
      assert.ok(first!.ticket.related.some((r) => r.key === "PROJ-9"));
      assert.match(result.output.join("\n"), /Creating embeddings with embed-test/);
    });

    test("saves tickets without embeddings when OPENAI_API_KEY is not set", async () => {
      const graph = fakeTicketGraph();
      const result = await sync([], undefined, undefined, { graph });

      assert.equal(result.exitCode, ExitCode.Success);
      assert.ok(graph.saved[0]!.tickets.every((t) => t.embedding === null));
      assert.match(result.output.join("\n"), /saved without embeddings/);
    });

    test("an embedding error fails the sync and saves nothing", async () => {
      const graph = fakeTicketGraph();
      const ticketEmbedder: TicketEmbedder = {
        model: "embed-test",
        embed: async () => {
          throw new Error("quota exceeded");
        },
      };
      const result = await sync([], undefined, undefined, { graph, ticketEmbedder });

      assert.equal(result.exitCode, 1);
      assert.match(result.output.join("\n"), /quota exceeded/);
      assert.equal(graph.saved.length, 0);
      assert.ok(graph.closed());
      assert.deepEqual((await loadProfiles(profilesPath)).profiles, [personal, work]);
    });

    test("a graph open error fails before calling Jira", async () => {
      await withSyncTime();
      const before = (await loadProfiles(profilesPath)).profiles;
      const graph = fakeTicketGraph({ openError: new Error("store is locked") });
      const result = await sync([], undefined, undefined, { graph });

      assert.equal(result.exitCode, 1);
      assert.equal(calls.length, 0);
      assert.match(result.output.join("\n"), /graph for profile "default".*store is locked/s);
      assert.deepEqual((await loadProfiles(profilesPath)).profiles, before);
    });

    test("a graph save error fails and keeps the last sync time", async () => {
      const graph = fakeTicketGraph({ saveError: new Error("disk full") });
      const result = await sync([], undefined, undefined, { graph });

      assert.equal(result.exitCode, 1);
      assert.match(result.output.join("\n"), /disk full/);
      assert.ok(graph.closed());
      assert.deepEqual((await loadProfiles(profilesPath)).profiles, [personal, work]);
    });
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
