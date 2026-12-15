import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { CypherDateTime, Database } from "@relate/relate";
import { EMBEDDING_DIMENSIONS } from "./ai.ts";
import {
  GraphNotFoundError,
  type GraphTicket,
  graphPath,
  openTicketGraph,
  relationshipType,
  type TicketGraph,
} from "./graph.ts";
import type { RelatedTicket, Ticket } from "./jira.ts";
import { tempDir } from "./test-support.ts";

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

function link(key: string, direction: "inbound" | "outbound", relation: string): RelatedTicket {
  return { key, type: "Blocks", direction, relation, source: "jira" };
}

function vector(seed: number): number[] {
  return Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => ((i * seed) % 7) / 8 + 0.125);
}

describe("relationshipType", () => {
  test("turns Jira link type names into safe relationship types", () => {
    const cases: [string, string][] = [
      ["Blocks", "BLOCKS"],
      ["Is cloned by", "IS_CLONED_BY"],
      ["a`b) DETACH DELETE n//", "A_B_DETACH_DELETE_N"],
      ["Größe", "GR_SSE"],
      ["1-to-1", "_1_TO_1"],
      ["", "RELATES"],
      ["!!!", "RELATES"],
    ];
    for (const [input, expected] of cases) {
      const type = relationshipType(input);
      assert.equal(type, expected, input);
      assert.match(type, /^[A-Z_][A-Z0-9_]*$/, input);
    }
  });
});

describe("graphPath", () => {
  test("puts each profile's graph next to the profiles file", () => {
    assert.equal(graphPath("/h/.jira-cache-mcp/profiles.yaml", "work"), "/h/.jira-cache-mcp/work");
  });
});

describe("openTicketGraph", () => {
  let cleanup: () => void;
  let path: string;
  let graph: TicketGraph | undefined;

  beforeEach(() => {
    let dir: string;
    ({ dir, cleanup } = tempDir());
    path = join(dir, "work");
  });
  afterEach(() => {
    graph?.close();
    graph = undefined;
    cleanup();
  });

  /** Closes the graph and runs a read-only query against what it stored. */
  function read(cypher: string, params: Record<string, never> | { v: number[] } = {}) {
    graph?.close();
    graph = undefined;
    const db = Database.open(path, { readOnly: true });
    const conn = db.connect();
    try {
      return conn.query(cypher, params).rows;
    } finally {
      conn.close();
      db.close();
    }
  }

  const save = (tickets: GraphTicket[], replace = false) => {
    graph ??= openTicketGraph(path);
    return graph.saveTickets(tickets, { replace });
  };

  test("creates the directory and schema", () => {
    graph = openTicketGraph(path);
    assert.equal(graph.path, path);
    assert.equal(statSync(path).mode & 0o777, 0o700);
    graph.close();
    graph = openTicketGraph(path);
    const indexes = read("SHOW INDEXES").map((row) => [row.name, row.type]);
    assert.ok(indexes.some(([name, type]) => name === "ticket_text" && type === "FULLTEXT"));
    assert.ok(indexes.some(([name, type]) => name === "ticket_embedding" && type === "VECTOR"));
  });

  test("upserts ticket properties", async () => {
    await save([
      {
        ticket: ticket("A-1", { labels: ["a"], created: "2026-12-01T09:00:00.000Z" }),
        embedding: vector(3),
      },
    ]);
    await save([
      {
        ticket: ticket("A-1", {
          status: "Done",
          description: "Steps to reproduce\nOpen the login page",
          labels: ["a"],
          assignee: "Bob",
          created: "2026-12-01T09:00:00.000Z",
        }),
        embedding: null,
      },
    ]);
    const rows = read(
      "MATCH (t:Ticket) RETURN t.key AS key, t.status AS status, t.description AS description, t.labels AS labels, t.assignee AS assignee, t.created AS created, t.updated AS updated, t.embedding AS embedding",
    );
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row!.key, "A-1");
    assert.equal(row!.status, "Done");
    assert.equal(row!.description, "Steps to reproduce\nOpen the login page");
    assert.deepEqual(row!.labels, ["a"]);
    assert.equal(row!.assignee, "Bob");
    assert.ok(row!.created instanceof CypherDateTime);
    const created = row!.created as CypherDateTime;
    assert.deepEqual(
      [created.year, created.month, created.day, created.hour, created.offsetSeconds],
      [2026, 12, 1, 9, 0],
    );
    assert.equal(row!.updated, null);
    assert.equal(row!.embedding, null);
  });

  test("stores a link seen from both tickets once", async () => {
    const tickets = [
      { ticket: ticket("A-1", { related: [link("B-1", "outbound", "blocks")] }), embedding: null },
      {
        ticket: ticket("B-1", { related: [link("A-1", "inbound", "is blocked by")] }),
        embedding: null,
      },
    ];
    await save(tickets);
    await save(tickets);
    const rows = read(
      "MATCH (a:Ticket)-[r]->(b:Ticket) RETURN a.key AS from, type(r) AS type, r.relation AS relation, b.key AS to",
    );
    assert.deepEqual(rows, [{ from: "A-1", type: "BLOCKS", relation: "blocks", to: "B-1" }]);
  });

  test("stores the Jira direction for a link seen only from the inbound side", async () => {
    await save([
      {
        ticket: ticket("B-1", { related: [link("A-1", "inbound", "is blocked by")] }),
        embedding: null,
      },
    ]);
    const rows = read("MATCH (a:Ticket)-[r]->(b:Ticket) RETURN a.key AS from, b.key AS to");
    assert.deepEqual(rows, [{ from: "A-1", to: "B-1" }]);
  });

  test("creates placeholder nodes for tickets that were not synced", async () => {
    await save([
      {
        ticket: ticket("A-1", {
          related: [
            { ...link("OTHER-9", "outbound", "relates to"), type: "Relates", source: "ai" },
          ],
        }),
        embedding: null,
      },
    ]);
    assert.deepEqual(read("MATCH (t:Ticket) RETURN count(t) AS n"), [{ n: 2 }]);
    const rows = read("MATCH (t:Ticket {key: 'OTHER-9'}) RETURN properties(t) AS props");
    assert.deepEqual(rows, [{ props: { key: "OTHER-9" } }]);
  });

  test("replace deletes everything first", async () => {
    await save([
      { ticket: ticket("A-1", { related: [link("B-1", "outbound", "blocks")] }), embedding: null },
      { ticket: ticket("B-1"), embedding: null },
    ]);
    await save([{ ticket: ticket("C-1"), embedding: null }], true);
    assert.deepEqual(read("MATCH (t:Ticket) RETURN t.key AS key"), [{ key: "C-1" }]);
    assert.deepEqual(read("MATCH ()-[r]->() RETURN count(r) AS n"), [{ n: 0 }]);
  });

  test("keywordSearch breaks score ties by newest updated, not by key text", async () => {
    await save([
      {
        ticket: ticket("P-10", { summary: "Same words", updated: "2026-12-01T00:00:00.000Z" }),
        embedding: null,
      },
      {
        ticket: ticket("P-2", { summary: "Same words", updated: "2026-12-05T00:00:00.000Z" }),
        embedding: null,
      },
    ]);
    assert.deepEqual(await graph!.keywordSearch("same", {}), ["P-2", "P-10"]);
  });

  test("records a full sync only after a full save completes", async () => {
    graph = openTicketGraph(path);
    assert.equal(await graph.hasFullSync(), false);
    await save([{ ticket: ticket("A-1"), embedding: null }]);
    assert.equal(await graph.hasFullSync(), false);
    await save([{ ticket: ticket("A-1"), embedding: null }], true);
    assert.equal(await graph.hasFullSync(), true);
    graph.close();
    graph = openTicketGraph(path);
    assert.equal(await graph.hasFullSync(), true);
    assert.deepEqual(read("MATCH (t:Ticket) RETURN count(t) AS n"), [{ n: 1 }]);
  });

  test("commits in batches: a failed batch keeps earlier batches and no full sync is recorded", async () => {
    await save([{ ticket: ticket("OLD-1"), embedding: null }], true);
    const tickets = Array.from({ length: 600 }, (_, i) => ({
      ticket: ticket(`B-${i}`, i === 550 ? { created: "not-a-date" } : {}),
      embedding: null,
    }));
    await assert.rejects(save(tickets, true));
    assert.equal(await graph!.hasFullSync(), false);
    assert.deepEqual(read("MATCH (t:Ticket) RETURN count(t) AS n"), [{ n: 500 }]);
  });

  test("rolls back a failed batch", async () => {
    await assert.rejects(
      save([
        { ticket: ticket("A-1"), embedding: null },
        { ticket: ticket("A-2", { updated: "not-a-date" }), embedding: null },
      ]),
    );
    assert.deepEqual(read("MATCH (n) RETURN count(n) AS n"), [{ n: 0 }]);
  });

  test("full-text and vector indexes find tickets", async () => {
    await save([
      {
        ticket: ticket("A-1", { description: "Login fails on Safari" }),
        embedding: vector(3),
      },
      { ticket: ticket("B-1", { description: "Add search" }), embedding: vector(5) },
    ]);
    graph!.close();
    graph = openTicketGraph(path);
    assert.deepEqual(
      read(
        "CALL db.index.fulltext.queryNodes('ticket_text', 'safari') YIELD node RETURN node.key AS key",
      ),
      [{ key: "A-1" }],
    );
    assert.deepEqual(
      read(
        "CALL db.index.vector.queryNodes('ticket_embedding', 1, $v) YIELD node RETURN node.key AS key",
        { v: vector(5) },
      ),
      [{ key: "B-1" }],
    );
  });
});

describe("graph queries", () => {
  let cleanup: () => void;
  let path: string;
  let graph: TicketGraph;

  const tickets: GraphTicket[] = [
    {
      ticket: ticket("A-1", {
        type: "Bug",
        status: "In Progress",
        summary: "Login fails",
        description: "Users on Safari see a blank page",
        labels: ["web", "auth"],
        assignee: "O'Brien",
        created: "2026-12-01T09:00:00.000Z",
        updated: "2026-12-10T10:00:00.000Z",
        related: [
          link("B-1", "outbound", "blocks"),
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
        summary: "Add search",
        description: "Search box on Safari too",
        assignee: "Alice",
        created: "2026-12-06T09:00:00.000Z",
        updated: "2026-12-12T10:00:00.000Z",
        related: [link("A-1", "inbound", "is blocked by")],
      }),
      embedding: vector(5),
    },
    {
      ticket: ticket("C-1", { type: "Task", status: "Open", summary: "Tidy up" }),
      embedding: vector(4),
    },
  ];

  beforeEach(async () => {
    let dir: string;
    ({ dir, cleanup } = tempDir());
    path = join(dir, "work");
    const writer = openTicketGraph(path);
    await writer.saveTickets(tickets, { replace: true });
    writer.close();
    graph = openTicketGraph(path, { readOnly: true });
  });
  afterEach(() => {
    graph.close();
    cleanup();
  });

  test("findKeys returns synced tickets, newest updated first and undated last", async () => {
    assert.deepEqual(await graph.findKeys({}), ["B-1", "A-1", "C-1"]);
  });

  test("each filter narrows the results, case-insensitively", async () => {
    const cases: [Parameters<TicketGraph["findKeys"]>[0], string[]][] = [
      [{ ids: ["A-1"] }, ["A-1"]],
      [{ ids: ["a-1"] }, ["A-1"]],
      [{ relatedTo: ["b-1"] }, ["A-1"]],
      [{ types: ["bug", "story"] }, ["B-1", "A-1"]],
      [{ statuses: ["in progress"] }, ["A-1"]],
      [{ assignees: ["o'brien"] }, ["A-1"]],
      [{ labels: ["WEB"] }, ["A-1"]],
      [{ createdAfter: "2026-12-05T00:00:00.000Z" }, ["B-1"]],
      [{ createdBefore: "2026-12-05T00:00:00.000Z" }, ["A-1"]],
      [{ updatedAfter: "2026-12-11T00:00:00.000Z" }, ["B-1"]],
      [{ updatedBefore: "2026-12-11T00:00:00.000Z" }, ["A-1"]],
      [{ relatedTo: ["B-1"] }, ["A-1"]],
      [{ relatedTo: ["OTHER-9"] }, ["A-1"]],
      [{ types: ["bug"], statuses: ["done"] }, []],
    ];
    for (const [filters, expected] of cases) {
      assert.deepEqual(await graph.findKeys(filters), expected, JSON.stringify(filters));
    }
  });

  test("keywordSearch finds text in summary and description and applies filters", async () => {
    assert.deepEqual((await graph.keywordSearch("safari", {})).toSorted(), ["A-1", "B-1"]);
    assert.deepEqual(await graph.keywordSearch("safari", { statuses: ["done"] }), ["B-1"]);
    assert.deepEqual(await graph.keywordSearch("tidy", {}), ["C-1"]);
  });

  test("vectorSearch filters before taking the closest tickets", async () => {
    assert.deepEqual(await graph.vectorSearch(vector(5), {}, 1), ["B-1"]);
    assert.deepEqual(await graph.vectorSearch(vector(5), { statuses: ["in progress"] }, 1), [
      "A-1",
    ]);
  });

  test("getTickets loads tickets in order with related tickets resolved", async () => {
    const [b, a, ...rest] = await graph.getTickets(["B-1", "A-1", "NOPE", "OTHER-9"]);
    assert.equal(rest.length, 0);
    assert.equal(a!.key, "A-1");
    assert.equal(a!.created, "2026-12-01T09:00:00.000Z");
    assert.equal(a!.updated, "2026-12-10T10:00:00.000Z");
    assert.deepEqual(a!.labels, ["web", "auth"]);
    assert.equal(a!.assignee, "O'Brien");
    assert.equal(a!.description, "Users on Safari see a blank page");
    assert.deepEqual(
      a!.related.toSorted((x, y) => x.key.localeCompare(y.key)),
      [
        {
          key: "B-1",
          type: "Blocks",
          direction: "outbound",
          relation: "blocks",
          status: "Done",
          summary: "Add search",
        },
        {
          key: "OTHER-9",
          type: "Relates",
          direction: "outbound",
          relation: "relates to",
          status: null,
          summary: null,
        },
      ],
    );
    assert.deepEqual(b!.related, [
      {
        key: "A-1",
        type: "Blocks",
        direction: "inbound",
        relation: "",
        status: "In Progress",
        summary: "Login fails",
      },
    ]);
    const [c] = await graph.getTickets(["C-1"]);
    assert.equal(c!.created, "");
  });

  test("fieldValues lists each field's values with counts, placeholders excluded", async () => {
    assert.deepEqual(await graph.fieldValues(), {
      types: [
        { value: "Bug", count: 1 },
        { value: "Story", count: 1 },
        { value: "Task", count: 1 },
      ],
      statuses: [
        { value: "Done", count: 1 },
        { value: "In Progress", count: 1 },
        { value: "Open", count: 1 },
      ],
      assignees: [
        { value: "Alice", count: 1 },
        { value: "O'Brien", count: 1 },
      ],
      labels: [
        { value: "auth", count: 1 },
        { value: "web", count: 1 },
      ],
    });
  });

  test("a read-only open of a missing graph fails without creating it", () => {
    const missing = join(path, "..", "never-synced");
    assert.throws(() => openTicketGraph(missing, { readOnly: true }), GraphNotFoundError);
    assert.equal(existsSync(missing), false);
  });
});
