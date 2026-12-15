import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ExitCode } from "@stricli/core";
import { EMBEDDING_DIMENSIONS, type TicketEmbedder } from "../services/ai.ts";
import { graphPath, openTicketGraph, type TicketGraphOpener } from "../services/graph.ts";
import type { Ticket } from "../services/jira.ts";
import { saveProfiles } from "../services/profiles.ts";
import { runCli, tempDir } from "../services/test-support.ts";
import type { Profile } from "../services/validation.ts";

const profile: Profile = {
  name: "default",
  url: "https://acme.atlassian.net",
  email: "me@example.com",
  token: "t1",
};

function ticket(key: string, overrides: Partial<Ticket> = {}): Ticket {
  return {
    key,
    type: "Bug",
    status: "Open",
    summary: `Summary of ${key}`,
    description: "",
    labels: [],
    assignee: "",
    created: "",
    updated: "",
    related: [],
    comments: [],
    ...overrides,
  };
}

const vector = (seed: number) =>
  Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => ((i * seed) % 7) / 8 + 0.125);

const resultHeaders = (output: string[]) => output.filter((line) => /^[A-Z]+-\d+ · /.test(line));

describe("query", () => {
  let cleanup: () => void;
  let profilesPath: string;
  let openGraph: TicketGraphOpener;

  beforeEach(async () => {
    let dir: string;
    ({ dir, cleanup } = tempDir());
    profilesPath = join(dir, "profiles.yaml");
    await saveProfiles(profilesPath, { profiles: [profile] });
    openGraph = (name, options) => openTicketGraph(graphPath(profilesPath, name), options);
    const graph = openGraph("default");
    await graph.saveTickets(
      [
        {
          ticket: ticket("A-1", {
            type: "Bug",
            status: "In Progress",
            summary: "Login fails",
            description: "Users on Safari see a blank page",
            labels: ["web"],
            assignee: "Bob",
            created: "2026-12-01T09:00:00.000Z",
            updated: "2026-12-10T10:00:00.000Z",
            related: [
              {
                key: "B-1",
                type: "Blocks",
                direction: "outbound",
                relation: "blocks",
                source: "jira",
              },
              {
                key: "OTHER-9",
                type: "Relates",
                direction: "outbound",
                relation: "relates to",
                source: "ai",
              },
            ],
          }),
          embedding: vector(3),
        },
        {
          ticket: ticket("B-1", {
            type: "Story",
            status: "Done",
            summary: "Sign-in page",
            description: "Cannot authenticate",
            assignee: "Alice",
            created: "2026-12-06T09:00:00.000Z",
            updated: "2026-12-12T10:00:00.000Z",
          }),
          embedding: vector(5),
        },
      ],
      { replace: true },
    );
    graph.close();
  });
  afterEach(() => cleanup());

  const query = (argv: string[], ticketEmbedder?: TicketEmbedder) =>
    runCli(["query", ...argv], { profilesPath, openTicketGraph: openGraph, ticketEmbedder });

  test("without arguments, prints every synced ticket like sync does", async () => {
    const result = await query([]);
    const output = result.output.join("\n");

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(resultHeaders(result.output), [
      "B-1 · Story · Done · Sign-in page",
      "A-1 · Bug · In Progress · Login fails",
    ]);
    assert.match(output, /Assignee: Bob\nCreated: .*\nLast modified: .*\n\nRelated tickets:/);
    assert.match(output, /- B-1 · Blocks · outbound \(blocks\) · Done · Sign-in page/);
    assert.match(output, /- OTHER-9 · Relates · outbound \(relates to\)$/m);
    assert.match(output, /- A-1 · Blocks · inbound · In Progress · Login fails/);
    assert.match(output, /Found 2 tickets/);
    assert.doesNotMatch(output, /^OTHER-9 · /m);
  });

  test("filters by each field", async () => {
    const cases: [string[], string[]][] = [
      [["--id", "a-1"], ["A-1"]],
      [["--type", "story"], ["B-1"]],
      [["--status", "in progress"], ["A-1"]],
      [["--status", "Open", "--status", "Done"], ["B-1"]],
      [
        ["--status", "In Progress", "--status", "Done"],
        ["B-1", "A-1"],
      ],
      [["--assignee", "alice"], ["B-1"]],
      [["--label", "WEB"], ["A-1"]],
      [["--created-after", "2026-12-05"], ["B-1"]],
      [["--created-before", "2026-12-05"], ["A-1"]],
      [["--updated-after", "2026-12-11T00:00:00Z"], ["B-1"]],
      [["--updated-before", "2026-12-11T00:00:00Z"], ["A-1"]],
      [["--related-to", "B-1"], ["A-1"]],
      [["--status", "in progress", "--label", "web"], ["A-1"]],
      [["--status", "done", "--label", "web"], []],
    ];
    for (const [argv, expected] of cases) {
      const result = await query(argv);
      assert.equal(result.exitCode, ExitCode.Success, argv.join(" "));
      assert.deepEqual(
        resultHeaders(result.output).map((line) => line.split(" · ")[0]),
        expected,
        argv.join(" "),
      );
    }
  });

  test("searches text with keywords only when AI is not configured", async () => {
    const result = await query(["safari"]);
    const output = result.output.join("\n");
    assert.deepEqual(resultHeaders(result.output), ["A-1 · Bug · In Progress · Login fails"]);
    assert.match(output, /OPENAI_API_KEY is not set/);
  });

  test("searches text by meaning too when AI is configured", async () => {
    const embedder: TicketEmbedder = {
      model: "embed-test",
      embed: async () => [],
      embedText: async () => vector(5),
    };
    const result = await query(["safari"], embedder);
    const keys = resultHeaders(result.output).map((line) => line.split(" · ")[0]);
    // B-1 does not mention Safari but is the closest by meaning.
    assert.deepEqual(keys.toSorted(), ["A-1", "B-1"]);
    assert.doesNotMatch(result.output.join("\n"), /OPENAI_API_KEY/);
  });

  test("warns and uses keywords only when embedding the text fails", async () => {
    const embedder: TicketEmbedder = {
      model: "embed-test",
      embed: async () => [],
      embedText: async () => {
        throw new Error("rate limited");
      },
    };
    const result = await query(["safari"], embedder);
    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(resultHeaders(result.output), ["A-1 · Bug · In Progress · Login fails"]);
    assert.match(result.output.join("\n"), /keywords only.*rate limited/s);
  });

  test("joins unquoted words into one search text, and accepts text after --", async () => {
    const words = await query(["blank", "safari"]);
    assert.equal(words.exitCode, ExitCode.Success);
    assert.deepEqual(resultHeaders(words.output), ["A-1 · Bug · In Progress · Login fails"]);

    const dash = await query(["--", "-safari"]);
    assert.equal(dash.exitCode, ExitCode.Success);
  });

  test("tells the user to sync first when the graph has no synced tickets", async () => {
    await saveProfiles(profilesPath, { profiles: [profile, { ...profile, name: "failed" }] });
    openGraph("failed").close(); // a first sync that failed after opening the graph
    const result = await query(["--profile", "failed"]);

    assert.equal(result.exitCode, 1);
    assert.match(result.output.join("\n"), /run "jira-cache-mcp sync --profile failed" first/i);
  });

  test("warns when the graph has tickets but no completed full sync", async () => {
    await saveProfiles(profilesPath, { profiles: [profile, { ...profile, name: "partial" }] });
    const graph = openGraph("partial");
    await graph.saveTickets([{ ticket: ticket("P-1"), embedding: null }], { replace: false });
    graph.close();
    const result = await query(["--profile", "partial"]);

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(resultHeaders(result.output), ["P-1 · Bug · Open · Summary of P-1"]);
    assert.match(result.output.join("\n"), /no completed full sync/);
  });

  test("--limit cuts the results", async () => {
    const result = await query(["--limit", "1"]);
    assert.deepEqual(resultHeaders(result.output), ["B-1 · Story · Done · Sign-in page"]);
    assert.match(result.output.join("\n"), /Found 1 ticket\b/);
  });

  test("warns when nothing matches", async () => {
    const result = await query(["--status", "nope"]);
    assert.equal(result.exitCode, ExitCode.Success);
    assert.match(result.output.join("\n"), /No tickets match/);
  });

  test("fails for an unknown profile", async () => {
    const result = await query(["--profile", "missing"]);
    assert.equal(result.exitCode, 1);
    assert.match(
      result.output.join("\n"),
      /Profile "missing" not found. Available profiles: default/,
    );
  });

  test("tells the user to sync first when the profile has no graph", async () => {
    await saveProfiles(profilesPath, { profiles: [profile, { ...profile, name: "fresh" }] });
    const result = await query(["--profile", "fresh"]);

    assert.equal(result.exitCode, 1);
    assert.match(result.output.join("\n"), /run "jira-cache-mcp sync --profile fresh" first/i);
    assert.equal(existsSync(graphPath(profilesPath, "fresh")), false);
  });

  test("rejects invalid options", async () => {
    for (const argv of [
      ["--id", "bad"],
      ["--created-after", "nope"],
      ["--limit", "0"],
      ["--status", " "],
    ]) {
      const result = await query(argv);
      assert.notEqual(result.exitCode, ExitCode.Success, argv.join(" "));
      assert.notEqual(result.exitCode, 1, argv.join(" "));
    }
  });
});
