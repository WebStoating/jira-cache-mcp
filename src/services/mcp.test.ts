import assert from "node:assert/strict";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { EMBEDDING_DIMENSIONS, type TicketEmbedder } from "./ai.ts";
import { type GraphTicket, openTicketGraph } from "./graph.ts";
import type { Ticket } from "./jira.ts";
import {
  createMcpServer,
  MCP_DEFAULT_LIMIT,
  MAX_SEARCH_DESCRIPTION_LENGTH,
  type McpServerOptions,
  serveOverStdio,
} from "./mcp.ts";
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

const vector = (seed: number) =>
  Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => ((i * seed) % 7) / 8 + 0.125);

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

const longDescription = `Users on Safari see a blank page. ${"x".repeat(2000)}`;

const seed: GraphTicket[] = [
  {
    ticket: ticket("A-1", {
      status: "In Progress",
      summary: "Login fails",
      description: longDescription,
      labels: ["web"],
      assignee: "Bob",
      updated: "2026-12-10T10:00:00.000Z",
      related: [
        { key: "B-1", type: "Blocks", direction: "outbound", relation: "blocks", source: "jira" },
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
      updated: "2026-12-12T10:00:00.000Z",
    }),
    embedding: vector(5),
  },
];

const keys = (result: ToolResult) =>
  (result.structuredContent!.tickets as { key: string }[]).map((t) => t.key);

describe("MCP server", () => {
  let cleanup: () => void;
  let dir: string;
  let client: Client;

  async function connect(options: Partial<McpServerOptions> & { graphDir?: string } = {}) {
    const path = join(dir, options.graphDir ?? "work");
    const server = createMcpServer({
      profileName: "work",
      version: "1.2.3",
      openGraph: () => openTicketGraph(path, { readOnly: true }),
      ...options,
    });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
  }

  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as ToolResult;

  beforeEach(async () => {
    ({ dir, cleanup } = tempDir());
    const writer = openTicketGraph(join(dir, "work"));
    await writer.saveTickets(seed, { replace: true });
    writer.close();
  });
  afterEach(async () => {
    await client?.close();
    cleanup();
  });

  test("lists three read-only tools", async () => {
    await connect();
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["search_tickets", "get_tickets", "list_field_values"],
    );
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
      assert.ok(tool.description && tool.description.length > 40, tool.name);
    }
  });

  test("search_tickets without arguments returns the newest tickets", async () => {
    await connect();
    const result = await call("search_tickets");

    assert.equal(result.isError, undefined);
    assert.deepEqual(keys(result), ["B-1", "A-1"]);
    const text = result.content[0]!.text;
    assert.match(text, /B-1 · Story · Done · Sign-in page/);
    assert.match(text, /- B-1 · Blocks · outbound \(blocks\) · Done · Sign-in page/);
  });

  test("search_tickets cuts descriptions; get_tickets returns them in full", async () => {
    await connect();
    const search = await call("search_tickets", { ids: ["A-1"] });
    const [found] = search.structuredContent!.tickets as { description: string }[];
    assert.equal(found!.description.length, MAX_SEARCH_DESCRIPTION_LENGTH + 1);
    assert.ok(found!.description.endsWith("…"));

    const get = await call("get_tickets", { ids: ["a-1"] });
    const [full] = get.structuredContent!.tickets as { description: string }[];
    assert.equal(full!.description, longDescription);
    assert.match(get.content[0]!.text, /Description:\nUsers on Safari/);
  });

  test("search_tickets applies filters and text", async () => {
    await connect();
    assert.deepEqual(keys(await call("search_tickets", { statuses: ["done"] })), ["B-1"]);
    assert.deepEqual(keys(await call("search_tickets", { relatedTo: ["b-1"] })), ["A-1"]);
    assert.deepEqual(keys(await call("search_tickets", { text: "safari" })), ["A-1"]);
    assert.deepEqual(keys(await call("search_tickets", { updatedAfter: "2026-12-11T00:00:00Z" })), [
      "B-1",
    ]);
    assert.deepEqual(keys(await call("search_tickets", { limit: 1 })), ["B-1"]);
  });

  test("search_tickets returns at most MCP_DEFAULT_LIMIT tickets by default", async () => {
    const many = Array.from({ length: MCP_DEFAULT_LIMIT + 5 }, (_, i) => ({
      ticket: ticket(`M-${i}`),
      embedding: null,
    }));
    const writer = openTicketGraph(join(dir, "many"));
    await writer.saveTickets(many, { replace: true });
    writer.close();
    await connect({ graphDir: "many" });

    const result = await call("search_tickets");
    assert.equal(keys(result).length, MCP_DEFAULT_LIMIT);
  });

  test("search_tickets falls back to keywords and says so when embedding fails", async () => {
    const ticketEmbedder: TicketEmbedder = {
      model: "embed-test",
      embed: async () => [],
      embedText: async () => {
        throw new Error("rate limited");
      },
    };
    await connect({ ticketEmbedder });
    const result = await call("search_tickets", { text: "safari" });

    assert.equal(result.isError, undefined);
    assert.deepEqual(keys(result), ["A-1"]);
    assert.match(result.content[0]!.text, /keywords only.*rate limited/s);
  });

  test("search_tickets rejects invalid dates", async () => {
    await connect();
    const result = await call("search_tickets", { createdAfter: "2026-02-30" });
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /YYYY-MM-DD or an ISO 8601 date-time/);
  });

  test("get_tickets lists IDs it could not find", async () => {
    await connect();
    const result = await call("get_tickets", { ids: ["B-1", "NOPE-1"] });
    assert.deepEqual(keys(result), ["B-1"]);
    assert.deepEqual(result.structuredContent?.notFound, ["NOPE-1"]);
    assert.match(result.content[0]!.text, /Not found: NOPE-1/);
  });

  test("list_field_values returns the values in the graph", async () => {
    await connect();
    const result = await call("list_field_values");
    assert.deepEqual(result.structuredContent?.statuses, [
      { value: "Done", count: 1 },
      { value: "In Progress", count: 1 },
    ]);
    assert.match(result.content[0]!.text, /Statuses: Done \(1\), In Progress \(1\)/);
  });

  test("tells the client to run sync when the profile has no graph", async () => {
    await connect({ graphDir: "missing" });
    const result = await call("search_tickets");
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /jira-cache-mcp sync --profile work/);
  });

  test("serveOverStdio answers every request, even when stdin ends right after it", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = "";
    stdout.on("data", (chunk) => (output += chunk));
    const server = createMcpServer({
      profileName: "work",
      version: "1.2.3",
      openGraph: () => openTicketGraph(join(dir, "work"), { readOnly: true }),
    });
    const served = serveOverStdio(server, stdin, stdout);

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      })}\n`,
    );
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_tickets", arguments: { ids: ["A-1"] } },
      })}\n`,
    );
    stdin.end();
    await served;

    const responses = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
    assert.deepEqual(
      responses.map((r) => r.id),
      [1, 2],
    );
    assert.deepEqual(responses[0]!.result.serverInfo, { name: "jira-cache-mcp", version: "1.2.3" });
    assert.match(JSON.stringify(responses[1]!.result), /Login fails/);
  });
});
