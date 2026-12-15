import process from "node:process";
import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { TicketEmbedder } from "./ai.ts";
import { formatTicketDetails, formatTicketHeader } from "./format.ts";
import {
  type FieldValue,
  GraphNotFoundError,
  type StoredTicket,
  type TicketFilters,
  type TicketGraph,
} from "./graph.ts";
import { searchTickets, VECTOR_CANDIDATES } from "./search.ts";
import { parseDateTime } from "./validation.ts";

export type { McpServer };

/** Tickets `search_tickets` returns when the client gives no `limit`; results go into the model's context. */
export const MCP_DEFAULT_LIMIT = 20;

/** Most tickets one `search_tickets` call may ask for. */
export const MCP_MAX_LIMIT = 100;

/** Longest description in `search_tickets` results; `get_tickets` returns descriptions in full. */
export const MAX_SEARCH_DESCRIPTION_LENGTH = 500;

/** Most tickets one `get_tickets` call may ask for. */
export const MAX_GET_TICKETS = 50;

export interface McpServerOptions {
  /** The profile served, for messages. */
  readonly profileName: string;
  /** The package version, reported to clients. */
  readonly version: string;
  /** Opens the profile's graph read-only; called once per tool call, so a running `sync` is picked up. */
  readonly openGraph: () => TicketGraph;
  /** Embeds search text; `undefined` when AI is not configured (keyword search only). */
  readonly ticketEmbedder?: TicketEmbedder;
}

const relatedSchema = z.object({
  key: z.string(),
  type: z.string(),
  direction: z.enum(["inbound", "outbound"]),
  relation: z.string(),
  status: z.string().nullable(),
  summary: z.string().nullable(),
});

const ticketSchema = z.object({
  key: z.string(),
  type: z.string(),
  status: z.string(),
  summary: z.string(),
  description: z.string(),
  labels: z.array(z.string()),
  assignee: z.string(),
  created: z.string(),
  updated: z.string(),
  related: z.array(relatedSchema),
});

const fieldValueSchema = z.object({ value: z.string(), count: z.number() });

const ticketId = z.string().trim().min(1).describe("Jira ticket ID, such as PROJ-123");
const values = (description: string) =>
  z.array(z.string().trim().min(1)).optional().describe(description);
const dateTime = (description: string) =>
  z
    .string()
    .optional()
    .describe(`${description}: YYYY-MM-DD (start of that day, server's local time) or ISO 8601`);

const RELATED_NOTE =
  "Each ticket lists its related tickets (Jira issue links and links found by AI), with the link type, direction (outbound: this ticket is the subject, e.g. it blocks the other; inbound: the other ticket points at this one, wording unknown) and the related ticket's status and summary when it was synced.";

/** The ticket as text for the model: the same lines `sync` prints, then the description. */
function ticketText(ticket: StoredTicket): string {
  const description = ticket.description || "(none)";
  return `${formatTicketHeader(ticket)}\n${formatTicketDetails(ticket)}\n\nLabels: ${
    ticket.labels.length > 0 ? ticket.labels.join(", ") : "(none)"
  }\n\nDescription:\n${description}`;
}

const ticketsText = (tickets: readonly StoredTicket[]) =>
  tickets.length === 0 ? "No tickets match." : tickets.map(ticketText).join("\n\n---\n\n");

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);

const withWarnings = (warnings: readonly string[], text: string) =>
  warnings.length > 0 ? `${warnings.map((w) => `Warning: ${w}`).join("\n")}\n\n${text}` : text;

const optionalDate = (value: string | undefined) => (value ? parseDateTime(value) : undefined);

const fieldText = (label: string, items: readonly FieldValue[]) =>
  `${label}: ${items.length > 0 ? items.map((i) => `${i.value} (${i.count})`).join(", ") : "(none)"}`;

/**
 * Creates the MCP server with three read-only tools over the profile's
 * ticket graph: `search_tickets`, `get_tickets` and `list_field_values`.
 */
export function createMcpServer(options: McpServerOptions): McpServer {
  const { profileName } = options;
  const server = new McpServer({ name: "jira-cache-mcp", version: options.version });
  const syncFirst = `Run "jira-cache-mcp sync --profile ${profileName}" first.`;

  /** Opens the graph for one call, checks it has tickets, and always closes it. */
  async function withGraph<T>(
    use: (graph: TicketGraph, warnings: string[]) => Promise<T>,
  ): Promise<T> {
    let graph: TicketGraph;
    try {
      graph = options.openGraph();
    } catch (error) {
      if (error instanceof GraphNotFoundError) {
        throw new Error(`Profile "${profileName}" has no ticket graph yet. ${syncFirst}`, {
          cause: error,
        });
      }
      throw error;
    }
    try {
      const warnings: string[] = [];
      if (!(await graph.hasFullSync())) {
        if ((await graph.findKeys({})).length === 0) {
          throw new Error(
            `Profile "${profileName}" has no synced tickets yet (or a sync is still running). ${syncFirst}`,
          );
        }
        warnings.push(
          "The graph has no completed full sync (one never finished or is running now), so results may be incomplete.",
        );
      }
      return await use(graph, warnings);
    } finally {
      graph.close();
    }
  }

  server.registerTool(
    "search_tickets",
    {
      title: "Search Jira tickets",
      description: `Searches the locally cached Jira tickets of profile "${profileName}". Use it to find tickets by text and/or fields; then call get_tickets for full descriptions.
Text is matched against summaries and descriptions by keywords and by meaning (the ${VECTOR_CANDIDATES} closest tickets), merged by rank. Without text, the most recently updated tickets come first.
Filters match exact values, ignoring case; a list matches any of its values, and different filters must all match. Call list_field_values to see the types, statuses, assignees and labels that exist.
Descriptions in results are cut to ${MAX_SEARCH_DESCRIPTION_LENGTH} characters. ${RELATED_NOTE}`,
      inputSchema: {
        text: z
          .string()
          .optional()
          .describe("Words to look for in summaries and descriptions (keywords and meaning)"),
        ids: z.array(ticketId).optional().describe("Only these ticket IDs"),
        types: values("Issue types, such as Bug or Story"),
        statuses: values('Statuses, such as "In Progress"'),
        assignees: values("Assignees' display names"),
        labels: values("Labels; a ticket matches when it has any of them"),
        createdAfter: dateTime("Created at or after"),
        createdBefore: dateTime("Created before"),
        updatedAfter: dateTime("Updated at or after"),
        updatedBefore: dateTime("Updated before"),
        relatedTo: z
          .array(ticketId)
          .optional()
          .describe("Only tickets linked to one of these tickets, in either direction"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MCP_MAX_LIMIT)
          .optional()
          .describe(`Most tickets to return (default ${MCP_DEFAULT_LIMIT})`),
      },
      outputSchema: { tickets: z.array(ticketSchema), warnings: z.array(z.string()) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const filters: TicketFilters = {
        ids: args.ids,
        types: args.types,
        statuses: args.statuses,
        assignees: args.assignees,
        labels: args.labels,
        createdAfter: optionalDate(args.createdAfter),
        createdBefore: optionalDate(args.createdBefore),
        updatedAfter: optionalDate(args.updatedAfter),
        updatedBefore: optionalDate(args.updatedBefore),
        relatedTo: args.relatedTo,
      };
      return withGraph(async (graph, warnings) => {
        const result = await searchTickets(graph, options.ticketEmbedder, {
          text: args.text,
          filters,
          limit: args.limit ?? MCP_DEFAULT_LIMIT,
        });
        if (args.text?.trim() && !options.ticketEmbedder) {
          warnings.push("AI is not configured, so the text was matched by keywords only.");
        }
        if (result.vectorError) {
          warnings.push(
            `Searching by meaning failed, so the text was matched by keywords only: ${result.vectorError}`,
          );
        }
        const tickets = result.tickets.map((ticket) => ({
          ...ticket,
          description: cut(ticket.description, MAX_SEARCH_DESCRIPTION_LENGTH),
        }));
        return {
          content: [{ type: "text" as const, text: withWarnings(warnings, ticketsText(tickets)) }],
          structuredContent: { tickets, warnings },
        };
      });
    },
  );

  server.registerTool(
    "get_tickets",
    {
      title: "Get Jira tickets",
      description: `Returns cached Jira tickets of profile "${profileName}" by ID, with full descriptions. ${RELATED_NOTE} Call it again with related ticket IDs to follow links.`,
      inputSchema: {
        ids: z.array(ticketId).min(1).max(MAX_GET_TICKETS).describe("Ticket IDs, such as PROJ-123"),
      },
      outputSchema: { tickets: z.array(ticketSchema), notFound: z.array(z.string()) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ ids }) =>
      withGraph(async (graph, warnings) => {
        const keys = [...new Set(ids.map((id) => id.toUpperCase()))];
        const tickets = await graph.getTickets(keys);
        const found = new Set(tickets.map((t) => t.key));
        const notFound = keys.filter((key) => !found.has(key));
        const missing = notFound.length > 0 ? `\n\nNot found: ${notFound.join(", ")}` : "";
        return {
          content: [
            {
              type: "text" as const,
              text: withWarnings(warnings, `${ticketsText(tickets)}${missing}`),
            },
          ],
          structuredContent: { tickets, notFound },
        };
      }),
  );

  server.registerTool(
    "list_field_values",
    {
      title: "List ticket field values",
      description: `Lists the issue types, statuses, assignees and labels of the cached tickets of profile "${profileName}", with how many tickets have each, most common first. Use the exact values as search_tickets filters.`,
      outputSchema: {
        types: z.array(fieldValueSchema),
        statuses: z.array(fieldValueSchema),
        assignees: z.array(fieldValueSchema),
        labels: z.array(fieldValueSchema),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      withGraph(async (graph, warnings) => {
        const fields = await graph.fieldValues();
        const text = [
          fieldText("Types", fields.types),
          fieldText("Statuses", fields.statuses),
          fieldText("Assignees", fields.assignees),
          fieldText("Labels", fields.labels),
        ].join("\n");
        return {
          content: [{ type: "text" as const, text: withWarnings(warnings, text) }],
          structuredContent: { ...fields },
        };
      }),
  );

  return server;
}

/**
 * Serves `server` over stdio (one JSON-RPC message per line) until stdin
 * ends, which is how MCP clients stop a server they started, and every
 * request read by then is answered. stdout carries only the protocol: log
 * to stderr.
 */
export async function serveOverStdio(
  server: McpServer,
  stdin: Readable = process.stdin,
  stdout: Writable = process.stdout,
): Promise<void> {
  // The SDK's transport doesn't watch for the end of stdin, so do it here.
  const ended = new Promise<void>((resolve) => {
    stdin.once("end", resolve);
    stdin.once("close", resolve);
  });
  const transport = new StdioServerTransport(stdin, stdout);

  // Count requests not yet answered, so closing doesn't drop their responses.
  let pending = 0;
  let onIdle: (() => void) | undefined;
  const send = transport.send.bind(transport);
  transport.send = async (message: JSONRPCMessage) => {
    await send(message);
    if ("id" in message && !("method" in message)) {
      pending -= 1;
      if (pending === 0) onIdle?.();
    }
  };
  // Set before connecting: the server calls an existing handler first, then its own.
  // The SDK transport has no addEventListener; `onmessage` is its only hook.
  // oxlint-disable-next-line unicorn/prefer-add-event-listener
  transport.onmessage = (message: JSONRPCMessage) => {
    if ("id" in message && "method" in message) pending += 1;
  };
  await server.connect(transport);

  await ended;
  if (pending > 0) await new Promise<void>((resolve) => (onIdle = resolve));
  await server.close();
}
