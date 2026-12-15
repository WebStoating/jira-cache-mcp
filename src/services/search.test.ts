import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { EMBEDDING_DIMENSIONS, type TicketEmbedder } from "./ai.ts";
import { type GraphTicket, openTicketGraph, type TicketGraph } from "./graph.ts";
import type { Ticket } from "./jira.ts";
import { escapeFullText, fuseRankings, searchTickets } from "./search.ts";
import { tempDir } from "./test-support.ts";

function ticket(key: string, overrides: Partial<Ticket> = {}): Ticket {
  return {
    key,
    type: "Bug",
    status: "Open",
    summary: "",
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

function vector(seed: number): number[] {
  return Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => ((i * seed) % 7) / 8 + 0.125);
}

const keys = (result: { tickets: { key: string }[] }) => result.tickets.map((t) => t.key);

describe("escapeFullText", () => {
  test("escapes every full-text operator and lowercases boolean words", () => {
    assert.equal(
      escapeFullText('foo:bar (x) "y" a*b~ \\ +-&|!{}[]^?/ AND OR NOT'),
      'foo\\:bar \\(x\\) \\"y\\" a\\*b\\~ \\\\ \\+\\-\\&\\|\\!\\{\\}\\[\\]\\^\\?\\/ and or not',
    );
  });
});

describe("fuseRankings", () => {
  test("ranks by reciprocal rank fusion", () => {
    assert.deepEqual(
      fuseRankings([
        ["A", "B", "C"],
        ["C", "A"],
      ]),
      ["A", "C", "B"],
    );
  });

  test("keeps first-seen order for ties", () => {
    assert.deepEqual(fuseRankings([["A"], ["B"]]), ["A", "B"]);
  });
});

describe("searchTickets", () => {
  let cleanup: () => void;
  let graph: TicketGraph;
  const embedded: string[] = [];

  const tickets: GraphTicket[] = [
    {
      ticket: ticket("A-1", {
        summary: "Login fails",
        description: "Users on Safari see a blank page",
        updated: "2026-12-10T10:00:00.000Z",
      }),
      embedding: vector(3),
    },
    {
      ticket: ticket("B-1", {
        summary: "Sign-in broken",
        description: "Cannot authenticate",
        updated: "2026-12-12T10:00:00.000Z",
      }),
      embedding: vector(5),
    },
    {
      ticket: ticket("C-1", { summary: "Login page styles", status: "Done" }),
      embedding: vector(4),
    },
    { ticket: ticket("D-1", { summary: "Login docs" }), embedding: null },
  ];

  /** Embeds every query as B-1's vector, so B-1 is the closest by meaning. */
  const embedder: TicketEmbedder = {
    model: "embed-test",
    embed: async () => [],
    embedText: async (text) => {
      embedded.push(text);
      return vector(5);
    },
  };

  beforeEach(async () => {
    embedded.length = 0;
    let dir: string;
    ({ dir, cleanup } = tempDir());
    const path = join(dir, "work");
    const writer = openTicketGraph(path);
    await writer.saveTickets(tickets, { replace: true });
    writer.close();
    graph = openTicketGraph(path, { readOnly: true });
  });
  afterEach(() => {
    graph.close();
    cleanup();
  });

  test("without text, returns every match newest first, cut to the limit", async () => {
    const all = await searchTickets(graph, embedder, { filters: {} });
    assert.deepEqual(keys(all), ["B-1", "A-1", "C-1", "D-1"]);
    assert.equal(all.usedVectorSearch, false);
    assert.deepEqual(keys(await searchTickets(graph, embedder, { filters: {}, limit: 1 })), [
      "B-1",
    ]);
    assert.deepEqual(embedded, []);
  });

  test("with text, combines keyword and meaning matches", async () => {
    const result = await searchTickets(graph, embedder, { text: "login", filters: {} });
    const found = keys(result);

    assert.equal(result.usedVectorSearch, true);
    assert.deepEqual(embedded, ["login"]);
    // B-1 has no keyword match; only the meaning search finds it.
    assert.ok(found.includes("B-1"));
    // A-1 is found by both searches, D-1 (no embedding) only by keyword.
    assert.ok(found.indexOf("A-1") < found.indexOf("D-1"), found.join(","));
  });

  test("without an embedder, uses keyword search only", async () => {
    const result = await searchTickets(graph, undefined, { text: "login", filters: {} });
    assert.equal(result.usedVectorSearch, false);
    assert.deepEqual(keys(result).toSorted(), ["A-1", "C-1", "D-1"]);
  });

  test("falls back to keyword search when embedding fails", async () => {
    const failing: TicketEmbedder = {
      ...embedder,
      embedText: async () => {
        throw new Error("network down");
      },
    };
    const result = await searchTickets(graph, failing, { text: "login", filters: {} });
    assert.equal(result.usedVectorSearch, false);
    assert.equal(result.vectorError, "network down");
    assert.deepEqual(keys(result).toSorted(), ["A-1", "C-1", "D-1"]);
  });

  test("filters apply to both searches", async () => {
    const result = await searchTickets(graph, embedder, {
      text: "login",
      filters: { statuses: ["done"] },
    });
    assert.deepEqual(keys(result), ["C-1"]);
  });

  test("searches literally for text full of search syntax", async () => {
    for (const text of ["foo:bar (", '"', "*", "~", "\\", "AND", "login OR", "-"]) {
      const result = await searchTickets(graph, undefined, { text, filters: {} });
      assert.ok(Array.isArray(result.tickets), text);
    }
    assert.deepEqual(embedded, []);
  });

  test("finds tickets whose text contains search syntax", async () => {
    const { dir, cleanup: cleanupOwn } = tempDir();
    const path = join(dir, "syntax");
    try {
      const writer = openTicketGraph(path);
      await writer.saveTickets(
        [
          { ticket: ticket("S-1", { summary: "Error foo:bar in config" }), embedding: null },
          { ticket: ticket("S-2", { summary: "Port the C++ parser" }), embedding: null },
          { ticket: ticket("S-3", { summary: "Unrelated" }), embedding: null },
        ],
        { replace: true },
      );
      writer.close();
      const reader = openTicketGraph(path, { readOnly: true });
      try {
        const search = async (text: string) =>
          keys(await searchTickets(reader, undefined, { text, filters: {} }));
        assert.deepEqual(await search("foo:bar"), ["S-1"]);
        assert.deepEqual(await search("C++"), ["S-2"]);
      } finally {
        reader.close();
      }
    } finally {
      cleanupOwn();
    }
  });
});
