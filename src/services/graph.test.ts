import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { CypherDateTime, Database } from "@relate/relate";
import { EMBEDDING_DIMENSIONS } from "./ai.ts";
import {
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
