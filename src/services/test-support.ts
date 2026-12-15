import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExitCode, run } from "@stricli/core";
import { app } from "../app.ts";
import type { AppContext, Prompts } from "../context.ts";
import type { RelatedTicketExtractor, TicketEmbedder } from "./ai.ts";
import type { GraphTicket, TicketGraphOpener } from "./graph.ts";
import type { JiraClientFactory } from "./jira.ts";

/** Answer that makes a fake prompt behave as if the user pressed Ctrl+C. */
export const CANCEL = Symbol("cancel");

export type Answer = string | boolean | typeof CANCEL;

interface PromptOptions {
  message: string;
  defaultValue?: string;
  validate?: unknown;
}

/**
 * Fake clack prompts that return scripted answers in order. Like clack, they
 * run `validate` on the answer and apply `defaultValue` to empty text input.
 * An answer that fails validation throws, so tests notice bad scripts.
 */
export function fakePrompts(answers: Answer[]) {
  const queue = [...answers];
  const messages: string[] = [];
  const output: string[] = [];

  function next(opts: PromptOptions): Answer {
    messages.push(opts.message);
    if (queue.length === 0) throw new Error(`No scripted answer for prompt "${opts.message}"`);
    const value = queue.shift() as Answer;
    if (typeof value === "string" && typeof opts.validate === "function") {
      const problem = (opts.validate as (v: string) => unknown)(value);
      if (problem !== undefined) {
        throw new Error(
          `Answer "${value}" for "${opts.message}" failed validation: ${String(problem)}`,
        );
      }
    }
    if (value === "" && opts.defaultValue !== undefined) return opts.defaultValue;
    return value;
  }

  const record = (message?: string) => void output.push(message ?? "");
  const prompts = {
    intro: record,
    outro: record,
    cancel: record,
    note: (message?: string, title?: string) => record(`${title}: ${message}`),
    log: {
      message: record,
      info: record,
      success: record,
      step: record,
      warn: record,
      warning: record,
      error: record,
    },
    spinner: () => ({
      start: (message?: string) => record(`spinner: ${message}`),
      stop: (message?: string) => record(`spinner stop: ${message}`),
      error: (message?: string) => record(`spinner error: ${message}`),
      cancel: (message?: string) => record(`spinner cancel: ${message}`),
      message: () => {},
      clear: () => {},
      isCancelled: false,
    }),
    text: async (opts: PromptOptions) => next(opts),
    password: async (opts: PromptOptions) => next(opts),
    confirm: async (opts: PromptOptions) => next(opts),
    isCancel: (value: unknown): value is symbol => value === CANCEL,
  } as unknown as Prompts;

  return { prompts, messages, output, remaining: queue };
}

/** Creates a temporary directory that is removed by the returned cleanup function. */
export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "jira-cache-mcp-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const notFaked = async (): Promise<never> => {
  throw new Error("fakeTicketGraph does not support queries; use a real graph in a temp directory");
};

/**
 * A fake ticket graph that records what is saved. `hasFullSync` (default
 * `true`, a graph that was fully synced before) is what the graph reports;
 * `openError`, `checkError` and `saveError` make opening, `hasFullSync` or
 * saving fail.
 */
export function fakeTicketGraph(
  options: { hasFullSync?: boolean; openError?: Error; checkError?: Error; saveError?: Error } = {},
) {
  const saved: { tickets: GraphTicket[]; replace: boolean }[] = [];
  const openedProfiles: string[] = [];
  let isClosed = false;
  const open: TicketGraphOpener = (profileName) => {
    openedProfiles.push(profileName);
    if (options.openError) throw options.openError;
    return {
      path: `/graphs/${profileName}`,
      hasFullSync: async () => {
        if (options.checkError) throw options.checkError;
        return options.hasFullSync ?? true;
      },
      saveTickets: async (tickets, { replace }) => {
        if (options.saveError) throw options.saveError;
        saved.push({ tickets: [...tickets], replace });
      },
      findKeys: notFaked,
      keywordSearch: notFaked,
      vectorSearch: notFaked,
      getTickets: notFaked,
      fieldValues: notFaked,
      close: () => {
        isClosed = true;
      },
    };
  };
  return { open, saved, openedProfiles, closed: () => isClosed };
}

/** Runs the CLI app in-process with fake streams, prompts and profiles path. */
export async function runCli(
  argv: string[],
  options: {
    answers?: Answer[];
    profilesPath?: string;
    createJiraClient?: JiraClientFactory;
    relatedTicketExtractor?: RelatedTicketExtractor;
    openTicketGraph?: TicketGraphOpener;
    ticketEmbedder?: TicketEmbedder;
    serveMcp?: AppContext["serveMcp"];
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const fake = fakePrompts(options.answers ?? []);
  const context: AppContext = {
    process: {
      stdout: { write: (s) => void (stdout += s) },
      stderr: { write: (s) => void (stderr += s) },
      env: {},
    },
    prompts: fake.prompts,
    profilesPath: options.profilesPath ?? "/nonexistent/profiles.yaml",
    createJiraClient:
      options.createJiraClient ??
      (() => {
        throw new Error("Tests must pass createJiraClient to talk to Jira");
      }),
    relatedTicketExtractor: options.relatedTicketExtractor,
    openTicketGraph: options.openTicketGraph ?? fakeTicketGraph().open,
    ticketEmbedder: options.ticketEmbedder,
    serveMcp:
      options.serveMcp ??
      (async () => {
        throw new Error("Tests must pass serveMcp to run an MCP server");
      }),
  };
  await run(app, argv, { ...context, forCommand: () => context });
  return {
    exitCode: context.process.exitCode ?? ExitCode.Success,
    stdout,
    stderr,
    messages: fake.messages,
    output: fake.output,
    remainingAnswers: fake.remaining,
  };
}
