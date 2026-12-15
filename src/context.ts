import * as clack from "@clack/prompts";
import type { CommandContext, StricliProcess } from "@stricli/core";
import {
  type RelatedTicketExtractor,
  relatedTicketExtractorFromEnv,
  type TicketEmbedder,
  ticketEmbedderFromEnv,
} from "./services/ai.ts";
import { graphPath, openTicketGraph, type TicketGraphOpener } from "./services/graph.ts";
import { createJiraClient, type JiraClientFactory } from "./services/jira.ts";
import { type McpServer, serveOverStdio } from "./services/mcp.ts";
import { defaultProfilesPath } from "./services/profiles.ts";

/** The clack functions commands use; tests replace them with fakes. */
export type Prompts = Pick<
  typeof clack,
  | "intro"
  | "outro"
  | "cancel"
  | "note"
  | "log"
  | "spinner"
  | "text"
  | "password"
  | "confirm"
  | "isCancel"
>;

export interface AppContext extends CommandContext {
  readonly process: StricliProcess;
  readonly prompts: Prompts;
  readonly profilesPath: string;
  readonly createJiraClient: JiraClientFactory;
  /** Finds related tickets in descriptions and comments; `undefined` when AI is not configured. */
  readonly relatedTicketExtractor: RelatedTicketExtractor | undefined;
  /** Opens a profile's ticket graph, by profile name. */
  readonly openTicketGraph: TicketGraphOpener;
  /** Creates embeddings for the graph's vector search; `undefined` when AI is not configured. */
  readonly ticketEmbedder: TicketEmbedder | undefined;
  /** Runs an MCP server until its client disconnects (stdio in the real CLI). */
  readonly serveMcp: (server: McpServer) => Promise<void>;
}

export function buildContext(process: NodeJS.Process): AppContext {
  const profilesPath = defaultProfilesPath();
  return {
    process,
    prompts: clack,
    profilesPath,
    createJiraClient,
    relatedTicketExtractor: relatedTicketExtractorFromEnv(process.env),
    openTicketGraph: (profileName, options) =>
      openTicketGraph(graphPath(profilesPath, profileName), options),
    ticketEmbedder: ticketEmbedderFromEnv(process.env),
    serveMcp: (server) => serveOverStdio(server),
  };
}
