# Ticket Knowledge Graph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `sync` writes every fetched ticket, its embedding and its related tickets into a per-profile Relate graph database at `~/.jira-cache-mcp/<profile>/`.

**Architecture:** A new `src/services/graph.ts` is the only module that imports `@relate/relate`; it exposes a small `TicketGraph` interface. Embeddings come from a new `TicketEmbedder` in `src/services/ai.ts` (AI SDK `embedMany`). Commands reach both through `AppContext` (`openTicketGraph`, `ticketEmbedder`), so command tests use fakes.

**Tech Stack:** TypeScript on Node ≥ 22.18 (type stripping), `@relate/relate` 1.6.x (embedded openCypher), AI SDK 7 (`ai`, `@ai-sdk/openai`), Stricli, clack, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-15-ticket-knowledge-graph-design.md`

## Global Constraints

- Only `src/services/graph.ts` imports `@relate/relate`; only `src/services/ai.ts` imports `ai` / `@ai-sdk/openai`.
- Graph directory: `join(dirname(profilesPath), profileName)`, i.e. `~/.jira-cache-mcp/<profile>/`, created with mode `0700`.
- Schema: unique constraint on `Ticket.key`; full-text index `ticket_text` on `Ticket(summary, description)`; vector index `ticket_embedding` on `Ticket(embedding)`, cosine, `EMBEDDING_DIMENSIONS = 1536`. All `IF NOT EXISTS`, created on every open.
- Node properties: `key`, `type`, `status`, `summary`, `description`, `labels`, `assignee` (strings / list), `created` and `updated` as Cypher DateTime (`null` when `""`), `embedding` (list of floats, or `null`).
- Relationships ignore `RelatedTicket.source`. Type = cleaned `related.type`; `outbound` → `(this)-[:T]->(other)`, `inbound` → `(other)-[:T]->(this)`; `MERGE`d, so stored once. `relation` property set only when written from the outbound side.
- Unsynced related tickets get placeholder nodes `MERGE (:Ticket {key})`.
- Every value is a Cypher parameter; the cleaned relationship type is the only Jira-derived statement text.
- `OPENAI_EMBEDDING_MODEL`, default `text-embedding-3-small`; uses `OPENAI_API_KEY` / `OPENAI_BASE_URL`. Request `dimensions: 1536`; a vector of another length fails the run.
- Full sync (default query, no `--jql`, no `--limit`, and no usable `lastSyncedAt`) deletes every node and relationship, then writes. Every other run only upserts.
- A missing or empty graph (0 `Ticket` nodes) means `lastSyncedAt` is ignored for this run.
- `lastSyncedAt` is saved only after the graph write succeeds.
- Tests never call a real model and never open `~/.jira-cache-mcp`.
- Run `pnpm run lint` and `pnpm test` before each commit; Conventional Commits; commit to `main`.

## Review Focus

- Hostile Jira link type names (backticks, quotes, spaces, Unicode, empty, leading digit) must give a valid, injection-safe relationship type: Task 1, `relationshipType` tests.
- A ticket with an empty summary and description must be stored without an embedding, and `""` must never be sent to the model: Task 2, `embedTickets` test.
- The graph is already open by another process (single-writer lease): `sync` reports it, exits 1 and does not change `lastSyncedAt`: Task 3, "graph open error" test.
- The same link seen from both tickets in one batch, or across two runs, makes one relationship, not two: Task 1, "stores a link once" test.
- Empty `created` / `updated` must store `null`, not fail in `datetime("")`: Task 1, upsert test.

---

### Task 1: Graph module

**Files:**

- Modify: `package.json`, `pnpm-lock.yaml` (`pnpm add @relate/relate`); `pnpm-workspace.yaml` only if pnpm blocks koffi's install script (approve it the way `ai` is approved)
- Create: `src/services/graph.ts`, `src/services/graph.test.ts`
- Modify: `src/services/ai.ts` (export `EMBEDDING_DIMENSIONS = 1536` only; Task 2 uses it too)

**Interfaces:**

- Consumes: `Ticket`, `RelatedTicket` from `src/services/jira.ts`.
- Produces:

  ```ts
  export interface GraphTicket {
    readonly ticket: Ticket;
    readonly embedding: readonly number[] | null;
  }
  export interface TicketGraph {
    /** The database directory, for messages. */
    readonly path: string;
    /** Number of `Ticket` nodes (placeholders included). */
    ticketCount(): Promise<number>;
    /** Upserts tickets and their relationships; `replace: true` first deletes everything, in the same transaction. */
    saveTickets(tickets: readonly GraphTicket[], options: { replace: boolean }): Promise<void>;
    close(): void;
  }
  export type TicketGraphOpener = (profileName: string) => TicketGraph;
  export function graphPath(profilesPath: string, profileName: string): string;
  export function openTicketGraph(path: string): TicketGraph; // mkdir 0700, open, create schema
  export function relationshipType(linkType: string): string;
  ```

- [ ] **Step 1: Add the dependency.** `pnpm add @relate/relate`. Check that `node -e "import('@relate/relate').then(m => console.log(Object.keys(m)))"` lists `Database`. If ESM named imports fail (it is CommonJS), use `import relate from "@relate/relate"` and destructure.

- [ ] **Step 2: Write failing tests in `src/services/graph.test.ts`** (each test opens `openTicketGraph(join(tempDir().dir, "p"))`; to check what was stored, it closes the graph and reopens the directory with `Database.open(path, { readOnly: true })` from `@relate/relate`. Test files may import Relate directly):
  - `relationshipType`: `"Blocks"` → `"BLOCKS"`, `"Is cloned by"` → `"IS_CLONED_BY"`, ``"a`b) DETACH DELETE n//"`` → `"A_B_DETACH_DELETE_N"`, `"Größe"` → `"GR_SSE"` (JS uppercases `ß` to `SS`), `"1-to-1"` → `"_1_TO_1"`, `""` and `"!!!"` → `"RELATES"`. Every result matches `/^[A-Z_][A-Z0-9_]*$/`.
  - `graphPath("/h/.jira-cache-mcp/profiles.yaml", "work")` → `"/h/.jira-cache-mcp/work"`.
  - "creates the directory and schema": after open, the directory exists with mode `0o700`; `SHOW INDEXES` lists `ticket_text` (FULLTEXT) and `ticket_embedding` (VECTOR); opening twice in sequence (close between) does not throw.
  - "upserts ticket properties": save one ticket (`labels: ["a"]`, `created: "2026-12-01T09:00:00.000Z"`, `updated: ""`, embedding of 1536 numbers), then save it again with `status: "Done"` and `embedding: null` → exactly 1 `Ticket` node with that key, `status = "Done"`, `created` is a DateTime equal to the ISO time, `updated IS NULL`, `embedding IS NULL`, `ticketCount()` is 1.
  - "stores a link once": ticket A with `related: [{ key: "B-1", type: "Blocks", direction: "outbound", relation: "blocks" }]` and ticket B-1 with `[{ key: "A-1", type: "Blocks", direction: "inbound", relation: "is blocked by" }]`, saved in one call and then again in a second call → exactly one `(:Ticket {key:"A-1"})-[:BLOCKS {relation:"blocks"}]->(:Ticket {key:"B-1"})`, and no other relationship.
  - "creates placeholder nodes": A links to `OTHER-9` (not saved) → a `Ticket` node `OTHER-9` with only the `key` property; `ticketCount()` is 2.
  - "replace deletes everything first": save A and B linked, then `saveTickets([C], { replace: true })` → only node C remains, no relationships.
  - "full-text and vector indexes find tickets": after saving, `db.index.fulltext.queryNodes('ticket_text', 'safari')` returns the ticket whose description contains "Safari", and `db.index.vector.queryNodes('ticket_embedding', 1, $v)` with its own vector returns it.

- [ ] **Step 3: Run** `node --test src/services/graph.test.ts`. Expected: FAIL (module missing).

- [ ] **Step 4: Implement `src/services/graph.ts`.** Use `queryAsync` and one transaction per `saveTickets` call (`begin` / `commit`, `rollback` on error). Upsert nodes with `UNWIND $rows AS row MERGE (t:Ticket {key: row.key}) SET …`, using `CASE WHEN row.created = '' THEN null ELSE datetime(row.created) END` for the dates. Group relationships by cleaned type and write each group with one `UNWIND` statement whose type is interpolated: ``MERGE (a)-[r:`${type}`]->(b)`` plus `SET r.relation = row.relation` for rows from the outbound side only. Placeholder nodes via `MERGE (:Ticket {key: row.other})` before the relationship statements. `relationshipType`: uppercase, replace `[^A-Z0-9_]` with `_`, collapse `_+`, trim `_`, prefix `_` if it starts with a digit, `RELATES` if empty. Write the index statements exactly as verified in the spec (`OPTIONS {indexConfig: {\`vector.dimensions\`: 1536, \`vector.similarity_function\`: 'cosine'}}`).

- [ ] **Step 5: Run** `node --test src/services/graph.test.ts`, then `pnpm run lint` and `pnpm test`. Expected: all pass.

- [ ] **Step 6: Commit** `feat: add Relate ticket graph store`.

### Task 2: Ticket embeddings

**Files:**

- Modify: `src/services/ai.ts`, `src/services/ai.test.ts`, `.env.sample`

**Interfaces:**

- Consumes: `EMBEDDING_DIMENSIONS` (Task 1), `Ticket`.
- Produces:

  ```ts
  export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
  export const MAX_EMBEDDING_INPUT_LENGTH = 16_000; // characters; the model's limit is 8191 tokens
  export interface TicketEmbedder {
    readonly model: string;
    /** One vector per ticket, in order; `null` for a ticket with no text. */
    embed(tickets: readonly Ticket[]): Promise<(number[] | null)[]>;
  }
  export function embeddingText(ticket: Ticket): string; // summary, blank line, description; trimmed; truncated
  export function createTicketEmbedder(model: EmbeddingModel, modelId: string): TicketEmbedder;
  export function ticketEmbedderFromEnv(
    env: Readonly<Record<string, string | undefined>>,
  ): TicketEmbedder | undefined;
  ```

- [ ] **Step 1: Write failing tests in `src/services/ai.test.ts`** using `MockEmbeddingModelV4` from `ai/test` (read `node_modules/ai/docs/03-ai-sdk-core/30-embeddings.mdx` and the mock's `.d.ts` for the `doEmbed` result shape):
  - `embeddingText`: `"Fix login\n\nSteps"` for summary "Fix login" and description "Steps"; `"Fix login"` with no description; `""` for neither; length ≤ `MAX_EMBEDDING_INPUT_LENGTH` for a 50 000-char description.
  - "embeds tickets in order and skips empty ones": three tickets, the middle one with empty summary and description → result `[v1, null, v2]`; the mock's `doEmbedCalls` contain only the two non-empty texts, and the call carries dimensions 1536.
  - "rejects vectors of the wrong length": the mock returns a 3-number vector → `embed` rejects with a message containing the model ID and `1536`.
  - "ticketEmbedderFromEnv": `undefined` without `OPENAI_API_KEY`; `model` is `text-embedding-3-small` by default and `OPENAI_EMBEDDING_MODEL` when set.
  - OpenAI wiring (stub `globalThis.fetch` as the existing extractor test does): the request goes to `…/embeddings` with `model: "text-embedding-3-small"` and `dimensions: 1536`.

- [ ] **Step 2: Run** `node --test src/services/ai.test.ts`. Expected: new tests FAIL.

- [ ] **Step 3: Implement** in `src/services/ai.ts` with `embedMany({ model, values, dimensions: EMBEDDING_DIMENSIONS })` on the non-empty texts only; `createOpenAI(...).embeddingModel(modelId)` in `ticketEmbedderFromEnv`. Add to `.env.sample`, after `OPENAI_MODEL`: a comment and `OPENAI_EMBEDDING_MODEL=text-embedding-3-small`, noting that after changing it the user should run a full sync.

- [ ] **Step 4: Run** `pnpm run lint` and `pnpm test`. Expected: all pass.

- [ ] **Step 5: Commit** `feat: create ticket embeddings with OpenAI`.

### Task 3: Write the graph during sync

**Files:**

- Modify: `src/context.ts`, `src/services/test-support.ts`, `src/commands/sync.ts`, `src/commands/sync.test.ts`, `CLAUDE.md`

**Interfaces:**

- Consumes: `TicketGraph`, `TicketGraphOpener`, `graphPath`, `openTicketGraph` (Task 1); `TicketEmbedder`, `ticketEmbedderFromEnv` (Task 2).
- Produces:
  - `AppContext.openTicketGraph: TicketGraphOpener` and `AppContext.ticketEmbedder: TicketEmbedder | undefined`. `buildContext` sets `openTicketGraph: (name) => openTicketGraph(graphPath(profilesPath, name))`.
  - `test-support.ts`: `export function fakeTicketGraph(options?: { ticketCount?: number; openError?: Error; saveError?: Error })` returning `{ open: TicketGraphOpener; saved: { tickets: GraphTicket[]; replace: boolean }[]; openedProfiles: string[]; closed: () => boolean }`. `runCli` accepts `openTicketGraph?` and `ticketEmbedder?`; when `openTicketGraph` is omitted it uses a fresh `fakeTicketGraph().open`, so existing tests keep passing.

- [ ] **Step 1: Write failing tests in `src/commands/sync.test.ts`:**
  - "full sync replaces the graph": profile without `lastSyncedAt`, no flags → one save with `replace: true` containing both tickets; graph closed; `openedProfiles` is `["work"]` (or whichever profile the test uses).
  - "incremental sync upserts": profile with `lastSyncedAt`, graph `ticketCount: 5` → JQL is incremental and the save has `replace: false`.
  - "an empty graph forces a full sync": profile with `lastSyncedAt`, graph `ticketCount: 0` → JQL is `DEFAULT_SYNC_JQL`, save has `replace: true`, an info line mentions the empty graph, and `lastSyncedAt` is updated afterwards.
  - "`--jql` and `--limit` only upsert": each run saves with `replace: false`; `--jql` still runs as given even when the graph is empty.
  - "stores embeddings from the embedder": fake embedder returning `[[…1536 numbers], null]` → saved `GraphTicket.embedding` values match in order, including the AI-added related tickets on the ticket.
  - "without OPENAI_API_KEY": no embedder → warning that embeddings are skipped; saved embeddings are all `null`; exit code 0.
  - "embedding error fails the sync": embedder rejects → exit code 1, `cancel` message contains the error, nothing saved, `lastSyncedAt` unchanged.
  - "graph open error": `openError: new Error("store is locked")` → exit code 1, message names the graph path or profile and the error, Jira not called, `lastSyncedAt` unchanged.
  - "graph save error": `saveError` → exit code 1, `lastSyncedAt` unchanged, graph closed.
  - Output contains `Saved 2 tickets to the graph`.

- [ ] **Step 2: Run** `node --test src/commands/sync.test.ts`. Expected: new tests FAIL.

- [ ] **Step 3: Implement in `src/commands/sync.ts`:**
  1. After loading the profile, open the graph (`this.openTicketGraph(profile.name)`); on error `fail(...)` and return. Close it in a `finally` for the rest of the function.
  2. `const graphEmpty = (await graph.ticketCount()) === 0;` `lastSyncedAt = flags.jql === undefined && !graphEmpty ? profile.lastSyncedAt : undefined`. If `graphEmpty && profile.lastSyncedAt && flags.jql === undefined`, log info that the graph is empty, so all tickets from the last 180 days are fetched.
  3. Fetch, filter, AI extraction: unchanged.
  4. Embeddings: without `this.ticketEmbedder`, `prompts.log.warn` that `OPENAI_API_KEY` is not set, so tickets are saved without embeddings; otherwise spinner `Creating embeddings with <model>`; on error `fail` and return.
  5. Save with `replace: flags.limit === undefined && flags.jql === undefined && !lastSyncedAt`; spinner ends `Saved N tickets to the graph (<graph.path>)`; on error `fail` and return.
  6. Only then save `lastSyncedAt` (same condition as today: no `--limit`, no `--jql`).
  7. Print tickets as today. Update the command's `fullDescription` to mention the graph, the full-sync rebuild and the embedding model.
- Update `CLAUDE.md`: layout entries for `graph.ts` and the embedder; a "Graph" section (storage path, schema, relationship rules, full vs incremental, only `graph.ts` imports Relate, tests use `fakeTicketGraph` / temp dirs); `OPENAI_EMBEDDING_MODEL` row in the env table; the `lastSyncedAt` paragraph (empty graph forces a full sync; saved after the graph write).

- [ ] **Step 4: Run** `pnpm run lint` and `pnpm test`. Expected: all pass.

- [ ] **Step 5: Smoke test** with a temp home: `HOME=$(mktemp -d) pnpm cli sync --help` shows the new description (no Jira call needed).

- [ ] **Step 6: Commit** `feat: store synced tickets in a per-profile knowledge graph`.
