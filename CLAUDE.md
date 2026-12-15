# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Project

`jira-cache-mcp` is a Node.js CLI written entirely in TypeScript (ES modules, `"type": "module"`).
The entry point is `src/index.ts`.

## Layout

- `src/index.ts`: entry point; loads `.env`, then runs the Stricli app with the real context.
- `src/app.ts`: the [Stricli](https://bloomberg.github.io/stricli/) application and its route map (`@stricli/core`).
- `src/context.ts`: `AppContext`, the Stricli command context: `process`, `prompts` (clack functions), `profilesPath`, `createJiraClient`, `relatedTicketExtractor`, `openTicketGraph`, `ticketEmbedder` and `serveMcp`. `buildContext()` builds the real one.
- `src/commands/<name>.ts`: one Stricli command per file (`configure`, `sync`, `query`, `serve`), built with `buildCommand`.
- `src/services/`: the app's domain modules (validation, Jira access, profiles) and the test helpers.
- `src/common/`: generic helpers with no knowledge of commands or services (`adf.ts`, `env.ts`, `package.ts`). Modules here must not import from `services/` or `commands/`.

Import direction: `commands/` → `services/` → `common/`. Tests sit next to the module they test.

- `src/services/validation.ts`: all input validation. `parseIssueKey` (validates and uppercases Jira ticket IDs like `PROJ-123`; throws, so it works as a Stricli `parse` function) and the Zod schemas for profiles and the profiles file. `promptValidator()` turns a schema into a clack `validate` function. Stricli `parse` functions for options: `parseProfileName`, `parseJql`, `parseLimit`, `parseDateTime` (`YYYY-MM-DD` as local midnight or an ISO 8601 date-time, rejecting days that don't exist; returns ISO UTC) and `parseFilterValue` (trimmed, not empty).
- `src/services/jira.ts`: the only module that imports [jira.js](https://github.com/MrRefactoring/jira.js) (v6, Jira Cloud REST API v3). Wraps it behind the small `JiraClient` interface (`searchIssues`, returning `Ticket`s), plus `toTicket` and `describeJiraError` (turns jira.js errors into actionable messages). Searches request only `TICKET_FIELDS`; add a field there and in `Ticket`/`toTicket` to use it. Related tickets come from the `issuelinks` field (`toRelatedTicket`): `outwardIssue` means the link is `outbound` from this ticket (wording from `type.outward`), `inwardIssue` means `inbound` (wording from `type.inward`). Comments come from the `comment` field (`toTicketComment`); the search embeds only some when a ticket has many, so `searchIssues` fetches all of them with `issueComments.getComments` when `commentTotal` is larger than what was embedded.
- `src/services/ai.ts`: the only module that imports the [Vercel AI SDK](https://ai-sdk.dev) (`ai`, `@ai-sdk/openai`). `RelatedTicketExtractor` finds tickets mentioned in a ticket's description and comments (`generateText` with `Output.object` and a Zod schema) and returns them as `RelatedTicket`s with `source: "ai"`, leaving out the ticket itself, known links, repeats and invalid IDs. `relatedTicketExtractorFromEnv()` builds it from the environment, or returns `undefined` when `OPENAI_API_KEY` is not set. `TicketEmbedder` creates `EMBEDDING_DIMENSIONS` (1536) sized vectors of each ticket's summary and description (`embeddingText`) with `embedMany`, `EMBEDDING_BATCH_SIZE` texts per request, one request at a time; `ticketEmbedderFromEnv()` builds it the same way.
- `src/services/graph.ts`: the only module that imports [Relate](https://relatedb.ai/) (`@relate/relate`, an embedded openCypher graph database). `openTicketGraph(path)` opens a profile's graph, creates its schema and returns a `TicketGraph` (`hasFullSync`, `saveTickets`, the read queries `findKeys`, `keywordSearch`, `vectorSearch`, `getTickets`, `fieldValues`, and `close`); `{ readOnly: true }` opens without writing and throws `GraphNotFoundError` when the graph does not exist. `graphPath()` gives the profile's directory, `relationshipType()` turns a Jira link type into a relationship type.
- `src/services/search.ts`: `searchTickets(graph, embedder, query)`, the hybrid search used by `query` (and later the MCP server): filters only, or keyword + vector search merged with reciprocal rank fusion (`fuseRankings`, `RRF_K`). `escapeFullText` makes user text safe for the full-text query syntax.
- `src/services/mcp.ts`: the only module that imports the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/sdk`, v1). `createMcpServer(options)` builds the server and its tools; `serveOverStdio(server)` runs it on stdin/stdout until stdin ends and every request read by then is answered.
- `src/services/format.ts`: how tickets are printed (`formatTicketHeader`, `formatTicketDetails`, `formatRelatedTicket`, `formatTimestamp`), shared by `sync` and `query`. They take `DisplayTicket`, which both a Jira `Ticket` and a graph `StoredTicket` satisfy.
- `src/common/adf.ts`: `adfToText()` converts Atlassian Document Format (rich-text fields such as `description` in REST API v3) to plain text.
- `src/services/profiles.ts`: reads and writes the profiles file (`loadProfiles`, `saveProfiles`, `upsertProfile`).
- `src/common/package.ts`: `packageVersion()` reads `version` from `package.json` (same relative path from `src/` and `dist/`).
- `src/common/env.ts`: `loadEnv()` loads `.env` from the current directory at startup.
- `src/services/test-support.ts`: test helpers (`runCli`, `fakePrompts`, `fakeTicketGraph`, `tempDir`). Excluded from the build in `tsconfig.build.json`.

## CLI rules

- Use Stricli for all argument parsing, help and errors. Multi-word flags are camelCase in code and kebab-case on the command line (`createdAfter` → `--created-after`; `scanner`/`documentation` `caseStyle` in `src/app.ts`). Do not write a custom argument parser or dispatcher.
- Add a command by creating `src/commands/<name>.ts` with `buildCommand` and registering it in the route map in `src/app.ts`.
- Define positional arguments and flags in the command's `parameters` and validate them with `parse` functions, not inside `func`.
- In command functions, write output through `this.process.stdout` / `this.process.stderr` (the Stricli context). Don't call `console` or `process.exit`; return or throw an `Error` instead. This keeps commands testable.
- Test commands end to end with `runCli(argv, { answers, profilesPath })` from `src/services/test-support.ts`. Stricli sets `process.exitCode` (see `ExitCode`; argument errors are negative codes, not 1) and catches errors thrown by commands, so check `exitCode`/`stderr` rather than expecting a rejection.

## Interactive prompts (TUI)

- Use [@clack/prompts](https://bomb.sh/docs/clack/packages/prompts/) for all interactive input and TUI output. Don't add other prompt libraries.
- Commands call clack through `this.prompts`, never by importing `@clack/prompts` directly, so tests can swap in `fakePrompts`. If a command needs another clack function, add it to the `Prompts` type in `src/context.ts` and to `fakePrompts`.
- Validate prompt input with the Zod schemas from `src/services/validation.ts` via `promptValidator(schema)`, then parse the answer with the same schema.
- Handle Ctrl+C: check every answer with `prompts.isCancel`, call `prompts.cancel(...)`, save nothing, and set `this.process.exitCode` to 130.

## Jira access

- Commands reach Jira only through `this.createJiraClient(profile)`, never by importing `jira.js` directly. Add new Jira operations to the `JiraClient` interface in `src/services/jira.ts`.
- Profiles use basic auth (email + API token), so the client is the Jira Cloud one (`createCloudClient`).
- Search uses `GET /rest/api/3/search/jql` (`issueSearch.searchIssues`) with `nextPageToken` paging. Jira rejects unbounded JQL, so always send a bounded query (see `DEFAULT_SYNC_JQL`). `limit: undefined` fetches every page.
- Incremental sync narrows the JQL with `jqlUpdatedSince`. The 180-day window of `DEFAULT_SYNC_JQL` is replaced by the last sync time, so the query is the condition plus `DEFAULT_SYNC_ORDER`. A custom `--jql` is never changed. `jqlUpdatedSince` adds a relative `updated >= -Nm` condition before any `ORDER BY`. Don't use absolute JQL dates: Jira reads them in the Jira user's time zone and compares whole minutes. The condition includes a spare minute, so `sync` then filters by `Ticket.updated > lastSyncedAt` for the exact cut-off.
- jira.js validates responses with Zod and converts some fields: timestamps such as `updated` and `created` arrive as `Date` objects, not strings. Handle both (see `toIsoTimestamp`), and include such fields in the stubbed `fetch` responses in `src/services/jira.test.ts` so the conversion is tested.
- Command tests pass a fake `createJiraClient` to `runCli`. `src/services/jira.test.ts` tests the real jira.js client by stubbing `globalThis.fetch`. Tests never call a real Jira.
- Pass Jira errors through `describeJiraError` and report them with `prompts.cancel` + `this.process.exitCode = 1`.

## AI

- Commands reach the model only through `this.relatedTicketExtractor` and `this.ticketEmbedder`, never by importing `ai` or `@ai-sdk/openai` directly. Each is `undefined` when AI is not configured: say so with `prompts.log.warn` and carry on without AI.
- `sync` sends up to `AI_CONCURRENCY` tickets at a time, logs every ticket AI finds (`AI found in …`) as it goes, and adds them after the Jira issue links. `formatRelatedTicket` marks them "found by AI". An AI error for one ticket is reported with `prompts.log.warn` and doesn't fail the sync.
- Tests never call a real model. Command tests pass a fake `relatedTicketExtractor` and `ticketEmbedder` to `runCli`. `src/services/ai.test.ts` tests the extractor with `MockLanguageModelV4` and the embedder with `MockEmbeddingModelV4` from `ai/test`, and the OpenAI wiring by stubbing `globalThis.fetch`.
- The `ai` package's install script is approved in `pnpm-workspace.yaml`. It links the version-matched `ai-sdk` skill into `.claude/skills/ai-sdk` (git-ignored). Write AI SDK code from that skill and the bundled docs in `node_modules/ai/docs/`, not from memory: the API changes between versions.

## Knowledge graph

`sync` stores tickets in a per-profile Relate graph in `~/.jira-cache-mcp/<profile>/` (directory mode `0700`, `graphPath(profilesPath, name)`).

- Commands reach it only through `this.openTicketGraph(profileName)`, never by importing `@relate/relate` directly. Only one process can open a graph for writing, so `sync` opens it once and closes it in a `finally`.
- Schema (created with `IF NOT EXISTS` on every open): unique `Ticket.key`; full-text index `ticket_text` on `summary` and `description`; vector index `ticket_embedding` on `embedding` (cosine, 1536 dimensions).
- `Ticket` node properties: `key`, `type`, `status`, `summary`, `description`, `labels`, `assignee`, `created` and `updated` (Cypher DateTime, `null` when unknown), `embedding` (`null` without AI). Comments are not stored.
- Each `RelatedTicket` becomes one relationship, whatever its `source`. The type is `relationshipType(related.type)` (`Blocks` → `BLOCKS`). It points the Jira way: `outbound` from this ticket, `inbound` to it, so a link seen from both tickets is stored once. `relation` holds the outbound wording. A related ticket that was not synced gets a placeholder node with only `key`.
- Everything is a Cypher parameter except the relationship type, which Cypher can't parameterize; keep `relationshipType` strict.
- `saveTickets` commits one batch (`BATCH_SIZE` rows) per transaction, because Relate caps a commit at 256 MB; a failed batch rolls back, earlier ones stay. A full sync (default query, no `--jql`, no `--limit`, no usable `lastSyncedAt`) deletes everything first (`replace: true`) and, after the last batch, writes a `(:SyncState)` marker. Every other run only upserts, so tickets and links removed from Jira stay until the next full sync. Until the marker exists (`hasFullSync()`), `sync` ignores `lastSyncedAt`, so an interrupted or partial graph is rebuilt.
- Without `OPENAI_API_KEY` tickets are saved with `embedding: null` and a warning. An embedding error fails the sync before anything is saved.
- Command tests use `fakeTicketGraph()` (also `runCli`'s default; it reports a completed full sync unless told otherwise). `src/services/graph.test.ts` tests the real database in a temp directory and reads it back with a read-only `Database.open`. Tests never open `~/.jira-cache-mcp`.
- koffi (Relate's native bridge) ships prebuilt binaries; its install script is denied in `pnpm-workspace.yaml` (`build: false`).

## Query

`query [text] [--id …] [--type …] [--status …] [--assignee …] [--label …] [--created-after …] [--created-before …] [--updated-after …] [--updated-before …] [--related-to …] [--limit N] [--profile …]` searches the profile's graph and prints results like `sync`.

- It opens the graph read-only (`sync` can still write meanwhile). A profile without a graph, or whose graph has no synced tickets (a failed first sync, or a full sync that is clearing it), fails with a message to run `sync` first; nothing is created. A graph with tickets but no completed full sync (`hasFullSync()`) gives a warning that results may be incomplete.
- Unquoted words form one search text (`query login page`); `--` ends the options, so `query -- -text` searches for `-text` (`allowArgumentEscapeSequence` in `src/app.ts`).
- Filters (`TicketFilters` in `graph.ts`): repeating an option is OR, different options are AND. `--type`, `--status`, `--assignee`, `--label` match exactly, ignoring case. Dates (`parseDateTime`): `YYYY-MM-DD` is local midnight, otherwise ISO 8601; "after" is `>=`, "before" is `<`. Placeholders are never results (`t.type IS NOT NULL`).
- Every query is fixed Cypher text with parameters (`$x IS NULL OR …`); never build statement text from user input.
- Without text: every match, newest `updated` first, undated last. With text: every keyword match plus the `VECTOR_CANDIDATES` (50) closest by meaning, both filtered, merged by RRF. Without `OPENAI_API_KEY`, or when embedding the text fails (`SearchResult.vectorError`), keywords only, with a warning. No `--limit` means everything found.
- Related tickets come from the graph in both directions: outgoing are `outbound` with their stored wording, incoming are `inbound` without it; "found by AI" is not stored. Each shows the related ticket's status and summary when it was synced. Link names come from `r.linkType` (the Jira name), falling back to the relationship type for links saved before it was stored.
- Tests: `src/commands/query.test.ts` and `src/services/search.test.ts` use a real graph in a temp directory (`fakeTicketGraph` does not support queries). Tests that spawn the CLI (`src/index.test.ts`) may only use `--help` or argument errors, so they never read the real `~/.jira-cache-mcp`.

## MCP server

`serve [--profile …]` runs a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio for one profile, e.g. `claude mcp add jira -- jira-cache-mcp serve --profile work`. It only reads the graph; `sync` refreshes it separately.

- stdout carries the protocol. `serve` never uses `this.prompts` (clack writes to stdout) and logs only through `this.process.stderr`. An unknown profile exits 1 before the server starts; a missing graph is a warning, and tools report "run sync first" until it exists.
- Commands reach the SDK only through `src/services/mcp.ts` and `this.serveMcp`, never by importing `@modelcontextprotocol/sdk` directly.
- Every tool call opens the graph read-only and closes it (`withGraph`), with the same checks as `query`: no graph or no synced tickets is an error, no completed full sync a warning. A running `sync` is picked up on the next call.
- Tools, all `readOnlyHint`, each returning text (the `format.ts` lines plus labels and description) and `structuredContent` matching its `outputSchema`:
  - `search_tickets`: text plus the `query` filters as arrays (`ids`, `types`, `statuses`, `assignees`, `labels`, `relatedTo`), dates through `parseDateTime`, and `limit` (default `MCP_DEFAULT_LIMIT` 20, at most `MCP_MAX_LIMIT` 100, because results go into the model's context). Descriptions are cut to `MAX_SEARCH_DESCRIPTION_LENGTH` (500). Keyword fallback and graph warnings are returned in `warnings` and at the top of the text.
  - `get_tickets`: up to `MAX_GET_TICKETS` (50) IDs, any case, with full descriptions; unknown IDs come back in `notFound`.
  - `list_field_values`: the types, statuses, assignees and labels in the graph with counts (`TicketGraph.fieldValues`), so the model uses exact filter values.
- Tool descriptions are the model's instructions: keep them accurate when behaviour changes. Errors (bad dates, no graph) are thrown in the handler; the SDK returns them as `isError` results.
- `serveOverStdio` counts requests still being answered and closes only when stdin has ended and none remain; the SDK's stdio transport doesn't notice the end of stdin itself.
- Tests: `src/services/mcp.test.ts` connects a real MCP `Client` with `InMemoryTransport` to a server over a temp graph, and drives `serveOverStdio` with `PassThrough` streams. `src/commands/serve.test.ts` passes a `serveMcp` that connects an in-memory client. `runCli`'s default `serveMcp` throws. Tests never spawn `serve` (it would read the real `~/.jira-cache-mcp`).

## Configuration file

Jira connection profiles live in `~/.jira-cache-mcp/profiles.yaml`, written by `configure`:

```yaml
profiles:
  - name: default # letters, digits, '-', '_'; unique
    url: https://yourcompany.atlassian.net # Jira site URL (normalized by SiteUrlSchema)
    email: me@example.com # Jira email for basic auth
    token: <api-token> # from https://id.atlassian.com/manage-profile/security/api-tokens
    lastSyncedAt: 2026-12-10T14:00:00.000Z # optional; written by `sync`
```

- `lastSyncedAt` is written by `sync` after a full sync (no `--limit`, no `--jql`) succeeds, once the tickets are saved to the graph: the time the sync started, as ISO 8601 UTC. When it is set, `sync` without `--jql` fetches only tickets updated after it, also with `--limit` (a limited run never saves it). `--jql` has the highest priority: it runs exactly as given, and `lastSyncedAt` is neither used nor changed. `configure` keeps it while the site URL stays the same and drops it when the URL changes. It is ignored until the profile's graph has completed a full sync. To rebuild the graph, remove it and run `sync`.

- The file is validated with `ProfilesFileSchema` (Zod) both when it is read and before it is written. An invalid file is reported, never overwritten.
- It holds API tokens: the directory is created with mode `0700` and the file with `0600`, and the file is written atomically (temp file + rename). Never log or print tokens.

## Environment variables

Configuration comes from environment variables, optionally loaded from a `.env` file (dotenv format) by Node's built-in `process.loadEnvFile`; there is no `dotenv` dependency. Variables already set in the shell win over `.env`, and a missing `.env` is fine.

- `.env` is git-ignored and must never be committed.
- `.env.sample` is the committed template. When adding a new variable, add it to `.env.sample` with a placeholder value and a comment.

| Variable                 | Purpose                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENAI_API_KEY`         | OpenAI API key. Without it, `sync` doesn't use AI to find related tickets.                                                                                       |
| `OPENAI_MODEL`           | Model that finds related tickets (default `gpt-6-luna`, `DEFAULT_OPENAI_MODEL`).                                                                                 |
| `OPENAI_EMBEDDING_MODEL` | Model for the graph's embeddings (default `text-embedding-3-small`, `DEFAULT_EMBEDDING_MODEL`); must support 1536 dimensions. Run a full sync after changing it. |
| `OPENAI_BASE_URL`        | Optional OpenAI-compatible endpoint (default `https://api.openai.com/v1`).                                                                                       |

## Toolchain

- **Package manager:** pnpm (version pinned in `packageManager`). Always use `pnpm`, never `npm` or `yarn`; the lockfile is `pnpm-lock.yaml`.
- **Runtime:** Node.js >= 22.18. Node runs `.ts` files directly through built-in type stripping, so there is no separate dev runner (no `tsx`/`ts-node`).
- **TypeScript:** used for type checking (`tsc`, `noEmit`) and for the production build (`tsconfig.build.json` → `dist/`).
  - `erasableSyntaxOnly` is on: do not use `enum`, `namespace`, parameter properties or other syntax that Node can't strip. Use `as const` objects and union types instead.
  - `verbatimModuleSyntax` is on: use `import type` for type-only imports.
  - Import local modules with the `.ts` extension (`import { x } from "./x.ts"`); `rewriteRelativeImportExtensions` rewrites them to `.js` in the build.
- **Formatter:** [oxfmt](https://oxc.rs) (`.oxfmtrc.json`).
- **Linter:** [oxlint](https://oxc.rs) (`.oxlintrc.json`).
- **Tests:** Node's built-in test runner (`node:test` + `node:assert/strict`). Test files sit next to the code as `*.test.ts`.

## Commands

| Command              | What it does                                                     |
| -------------------- | ---------------------------------------------------------------- |
| `pnpm cli`           | Run the CLI from source (`node src/index.ts`). `pnpm start` too. |
| `pnpm test`          | Run all `src/**/*.test.ts` tests                                 |
| `pnpm run lint`      | Check formatting (`oxfmt --check`), lint (`oxlint`), type check  |
| `pnpm run format`    | Format all files in place with oxfmt                             |
| `pnpm run typecheck` | Type check only (`tsc`)                                          |
| `pnpm run build`     | Compile to `dist/` (the published `bin`)                         |

Before reporting work as done, run `pnpm run lint` and `pnpm test`.

## Git hooks and commits

Hooks are managed by husky (`.husky/`) and installed by `pnpm install` (`prepare` script).

- **pre-commit** runs lint-staged on staged files: **oxfmt first, then `oxlint --fix`**. Keep this order: formatting always comes before linting.
- **commit-msg** runs commitlint with `@commitlint/config-conventional`.

Commits must follow [Conventional Commits](https://www.conventionalcommits.org/): `type(scope?): subject`, e.g. `feat: add issue cache`, `fix(cli): handle missing config`, `chore: bump deps`. Allowed types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`.

Do not bypass hooks with `--no-verify`.
