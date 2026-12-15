import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "../services/mcp.ts";
import { graphPath, openTicketGraph, type TicketGraphOpener } from "../services/graph.ts";
import type { Profile } from "../services/validation.ts";
import { saveProfiles } from "../services/profiles.ts";
import { runCli, tempDir } from "../services/test-support.ts";

const profile: Profile = {
  name: "work",
  url: "https://example.atlassian.net",
  email: "me@example.com",
  token: "secret-token",
};

interface ToolText {
  content: { text: string }[];
}

/** A `serveMcp` that connects an in-memory client, runs `use`, then disconnects. */
const clientSession = (use: (client: Client) => Promise<void>) => async (server: McpServer) => {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  try {
    await use(client);
  } finally {
    await client.close();
  }
};

describe("serve", () => {
  let cleanup: () => void;
  let profilesPath: string;
  let openGraph: TicketGraphOpener;

  beforeEach(async () => {
    const temp = tempDir();
    cleanup = temp.cleanup;
    profilesPath = join(temp.dir, "profiles.yaml");
    openGraph = (name, options) => openTicketGraph(graphPath(profilesPath, name), options);
    await saveProfiles(profilesPath, { profiles: [profile] });
    const graph = openGraph("work");
    await graph.saveTickets(
      [
        {
          ticket: {
            key: "A-1",
            type: "Bug",
            status: "Open",
            summary: "Login fails",
            description: "",
            labels: [],
            assignee: "Bob",
            created: "",
            updated: "",
            related: [],
            comments: [],
          },
          embedding: null,
        },
      ],
      { replace: true },
    );
    graph.close();
  });
  afterEach(() => cleanup());

  test("serves the profile's graph over MCP and writes nothing to stdout", async () => {
    let text = "";
    const result = await runCli(["serve", "--profile", "work"], {
      profilesPath,
      openTicketGraph: openGraph,
      serveMcp: clientSession(async (client) => {
        const found = (await client.callTool({
          name: "search_tickets",
          arguments: { text: "login" },
        })) as ToolText;
        text = found.content[0]!.text;
      }),
    });

    assert.equal(result.exitCode, 0);
    assert.match(text, /A-1 · Bug · Open · Login fails/);
    assert.equal(result.stdout, "");
    assert.deepEqual(result.messages, []);
    assert.match(result.stderr, /Serving profile "work"/);
    assert.match(result.stderr, /keywords only/);
  });

  test("fails on an unknown profile without starting the server", async () => {
    let started = false;
    const result = await runCli(["serve", "--profile", "other"], {
      profilesPath,
      openTicketGraph: openGraph,
      serveMcp: async () => {
        started = true;
      },
    });

    assert.equal(result.exitCode, 1);
    assert.equal(started, false);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Profile "other" not found/);
  });

  test("warns on stderr, but still serves, when the profile has no graph yet", async () => {
    await saveProfiles(profilesPath, { profiles: [profile, { ...profile, name: "fresh" }] });
    let text = "";
    const result = await runCli(["serve", "--profile", "fresh"], {
      profilesPath,
      openTicketGraph: openGraph,
      serveMcp: clientSession(async (client) => {
        const found = (await client.callTool({ name: "search_tickets" })) as ToolText;
        text = found.content[0]!.text;
      }),
    });

    assert.equal(result.exitCode, 0);
    assert.match(result.stderr, /no ticket graph yet/);
    assert.match(text, /jira-cache-mcp sync --profile fresh/);
  });
});
