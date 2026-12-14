import * as clack from "@clack/prompts";
import type { CommandContext, StricliProcess } from "@stricli/core";
import { type RelatedTicketExtractor, relatedTicketExtractorFromEnv } from "./services/ai.ts";
import { createJiraClient, type JiraClientFactory } from "./services/jira.ts";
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
}

export function buildContext(process: NodeJS.Process): AppContext {
  return {
    process,
    prompts: clack,
    profilesPath: defaultProfilesPath(),
    createJiraClient,
    relatedTicketExtractor: relatedTicketExtractorFromEnv(process.env),
  };
}
