# Query Command Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `jira-cache-mcp query [text] [filters]` finds tickets in a profile's graph by field filters and hybrid (keyword + vector) text search, and prints them like `sync`, with related tickets resolved.

**Architecture:** `graph.ts` gains read-only query methods on `TicketGraph` (filtered key lists, keyword and vector search, ticket loading with related tickets). A new `src/services/search.ts` combines them (reciprocal rank fusion) behind `searchTickets`, which the MCP server will reuse. The ticket formatters move from `sync.ts` to `src/services/format.ts` so both commands print the same way.

**Tech Stack:** TypeScript (Node ≥ 22.18), `@relate/relate` 1.6, AI SDK 7, Stricli, clack, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-16-query-command-design.md`

## Global Constraints

- Only `graph.ts` imports `@relate/relate`; only `ai.ts` imports `ai`. Commands reach both through `AppContext`.
- Every user value is a Cypher parameter. WHERE clauses are fixed text using the `$x IS NULL OR …` pattern; never build statement text from user input.
- Placeholders are never results: results require `t.type IS NOT NULL`.
- Option names: `--id`, `--type`, `--status`, `--assignee`, `--label`, `--created-after`, `--created-before`, `--updated-after`, `--updated-before`, `--related-to`, `--limit`, `--profile`, positional `[text]`. Repeated option = OR, different options = AND.
- `--type/--status/--assignee/--label` match exactly, case-insensitive. `--id`/`--related-to` use `parseIssueKey`. Dates: `YYYY-MM-DD` = local midnight, or full ISO; "after" `>=`, "before" `<`.
- `--limit` optional (`parseLimit`, 1–1000); default: no limit.
- Text search: keyword = every match passing the filters; vector = the 50 closest passing the filters (`VECTOR_CANDIDATES = 50`); merge with RRF, `RRF_K = 60`, score Σ 1/(60 + rank), rank starting at 1. Without an embedder: keyword only, with a warning.
- Without text: newest `updated` first, tickets without `updated` last (`ORDER BY t.updated IS NULL, t.updated DESC, t.key`). Verified: plain `DESC` puts nulls first in Relate.
- Keyword text is escaped with `\` before every full-text special character (verified: `foo\:bar \(` works; unescaped `(` is a syntax error).
- `query` opens the graph read-only; a missing graph directory fails with a message telling the user to run `sync` first. (Verified: a read-only open of a missing store throws; a writer can open while a reader is open.)
- Run `pnpm run lint` and `pnpm test` before each commit; Conventional Commits; commit to `main`.

## Review Focus

- Text full of search syntax (`foo:bar (`, `"`, `*`, `~`, `\`, `AND`) must search literally, never error: Task 3, `escapeFullText` and a `searchTickets` test with that text.
- Filter values with odd case or quotes (`--status "in progress"`, `--assignee "O'Brien"`) must match case-insensitively and never break the query: Task 1 filter tests.
- A related ticket that is a placeholder must print without status/summary, and must never appear as a result itself: Task 1 and Task 4 tests.
- A ticket with no `updated` must sort last, not first: Task 1 test.
- `query` on a profile that never synced must say "run sync first", exit 1, and must not create the graph directory: Task 4 test.

---

### Task 1: Graph read API

**Files:** Modify `src/services/graph.ts`, `src/services/graph.test.ts`, `src/services/test-support.ts` (fake gets throwing stubs for the new methods), `src/context.ts`.

**Interfaces:**

- Produces:
  ```ts
  export interface TicketFilters {
    readonly ids?: readonly string[];        // exact keys
    readonly types?: readonly string[];      // case-insensitive
    readonly statuses?: readonly string[];
    readonly assignees?: readonly string[];
    readonly labels?: readonly string[];     // any label matches
    readonly createdAfter?: string;          // ISO, >=
    readonly createdBefore?: string;         // ISO, <
    readonly updatedAfter?: string;
    readonly updatedBefore?: string;
    readonly relatedTo?: readonly string[];  // linked in either direction
  }
  export interface StoredRelatedTicket {
    readonly key: string; readonly type: string; readonly direction: LinkDirection;
    readonly relation: string;               // "" when unknown (inbound)
    readonly status: string | null;          // null for a placeholder
    readonly summary: string | null;
  }
  export interface StoredTicket {
    readonly key: string; readonly type: string; readonly status: string; readonly summary: string;
    readonly description: string; readonly labels: readonly string[]; readonly assignee: string;
    readonly created: string; readonly updated: string;   // ISO UTC or ""
    readonly related: readonly StoredRelatedTicket[];
  }
  // added to TicketGraph:
  findKeys(filters: TicketFilters): Promise<string[]>;                       // newest updated first
  keywordSearch(text: string, filters: TicketFilters): Promise<string[]>;    // text already escaped; best first
  vectorSearch(embedding: readonly number[], filters: TicketFilters, limit: number): Promise<string[]>;
  getTickets(keys: readonly string[]): Promise<StoredTicket[]>;              // in the given order; unknown keys skipped
  // changed:
  export function openTicketGraph(path: string, options?: { readOnly?: boolean }): TicketGraph;
  export class GraphNotFoundError extends Error {}   // read-only open of a missing directory
  export type TicketGraphOpener = (profileName: string, options?: { readOnly?: boolean }) => TicketGraph;
  ```
- Relationship type for display: `saveTickets` also sets `r.linkType = row.linkType` (the original Jira name, e.g. `Blocks`); `getTickets` shows `coalesce(r.linkType, type(r))`, so graphs saved before this change show `BLOCKS` until the next sync.

- [ ] **Step 1: Write failing tests in `graph.test.ts`** (seed with `saveTickets`, then call the new methods):
  - `findKeys`: three tickets with `updated` `2026-12-10…`, `2026-12-12…` and `""` → `["B", "A", "C"]` (newest first, empty last); a placeholder (`OTHER-9` from a link) is never returned.
  - Each filter alone: `{ statuses: ["in progress"] }` matches status `In Progress`; `{ assignees: ["o'brien"] }` matches `O'Brien`; `{ labels: ["WEB"] }` matches labels `["web","auth"]`; `{ ids: ["A-1"] }`; `{ types: ["bug", "story"] }` (OR); `{ createdAfter: "2026-12-05T00:00:00.000Z" }` excludes a ticket created `2026-12-01` and tickets without `created`; `{ updatedBefore: … }`; `{ relatedTo: ["B-1"] }` returns tickets linked to B-1 in either direction, not B-1 itself unless it links to itself.
  - Two filters together are AND: `{ types: ["bug"], statuses: ["done"] }`.
  - `keywordSearch("safari", {})` returns the ticket whose description mentions Safari; `keywordSearch("safari", { statuses: ["done"] })` returns `[]` when that ticket is Open.
  - `vectorSearch(vector(5), { statuses: ["open"] }, 1)` returns the closest Open ticket even when a closer Done ticket exists (filter before the limit).
  - `getTickets(["B-1", "A-1", "NOPE"])` returns B-1 then A-1; A-1 (with `A-1 -[Blocks, "blocks"]-> B-1` and `A-1 -[Relates]-> OTHER-9` placeholder) has related `[{ key: "B-1", type: "Blocks", direction: "outbound", relation: "blocks", status: "Open", summary: … }, { key: "OTHER-9", …, status: null, summary: null }]`; B-1 has `{ key: "A-1", type: "Blocks", direction: "inbound", relation: "", … }`. Dates come back as the ISO UTC strings that were saved.
  - `openTicketGraph(missingPath, { readOnly: true })` throws `GraphNotFoundError` and does not create the directory.

- [ ] **Step 2: Run** `node --test src/services/graph.test.ts`. Expected: new tests FAIL.

- [ ] **Step 3: Implement.** One shared `WHERE` fragment for all three key queries, e.g.
      `t.type IS NOT NULL AND ($ids IS NULL OR t.key IN $ids) AND ($types IS NULL OR toLower(t.type) IN $types) AND … AND ($labels IS NULL OR any(l IN t.labels WHERE toLower(l) IN $labels)) AND ($createdAfter IS NULL OR t.created >= datetime($createdAfter)) AND … AND ($relatedTo IS NULL OR <related check>)`, with values lowercased in TS and absent filters bound as `null`. For the related check, verify which form Relate supports (`EXISTS { (t)--(o:Ticket) WHERE o.key IN $relatedTo }`, or a pattern comprehension `size([(t)--(o:Ticket) WHERE o.key IN $relatedTo | 1]) > 0`) and use it. `keywordSearch`: `CALL db.index.fulltext.queryNodes('ticket_text', $text) YIELD node AS t, score WHERE <filters> RETURN t.key ORDER BY score DESC`. `vectorSearch`: `db.index.vector.queryNodes` with `k` = number of `Ticket` nodes with an embedding (the procedure takes `k` before the WHERE), then `WHERE <filters> … ORDER BY score DESC LIMIT $limit`. Convert returned `CypherDateTime` values back to ISO UTC strings. Read-only open: if the directory doesn't exist, throw `GraphNotFoundError` before calling Relate; skip schema creation when read-only. Update `context.ts`'s opener to pass options; give `fakeTicketGraph` throwing stubs for the new methods.

- [ ] **Step 4: Run** `pnpm run lint` and `pnpm test`. Expected: all pass.

- [ ] **Step 5: Commit** `feat: add graph queries for filters, keyword and vector search`.

### Task 2: Embed query text

**Files:** Modify `src/services/ai.ts`, `src/services/ai.test.ts`, `src/services/test-support.ts`/`sync.test.ts` fakes only if the interface change requires it.

**Interfaces:** `TicketEmbedder` gains `embedText(text: string): Promise<number[]>` — one vector, `EMBEDDING_DIMENSIONS` long, text cut to `MAX_EMBEDDING_INPUT_LENGTH`; same size check as `embed`.

- [ ] **Step 1: Failing tests:** with `MockEmbeddingModelV4`, `embedText("login bug")` sends `["login bug"]` with `dimensions: 1536` and returns the vector; a wrong-size vector rejects with the model ID and `1536` in the message.
- [ ] **Step 2: Run** `node --test src/services/ai.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** with `embed` from `ai` (check `node_modules/ai/docs/03-ai-sdk-core/30-embeddings.mdx`). Add `embedText` to the fake embedders in `sync.test.ts` (they must satisfy the interface).
- [ ] **Step 4: Run** `pnpm run lint` and `pnpm test`. Expected: pass.
- [ ] **Step 5: Commit** `feat: embed query text`.

### Task 3: Hybrid search service

**Files:** Create `src/services/search.ts`, `src/services/search.test.ts`.

**Interfaces:**

- Consumes: Task 1 `TicketGraph` read methods, `TicketFilters`, `StoredTicket`; Task 2 `TicketEmbedder.embedText`.
- Produces:

  ```ts
  export const VECTOR_CANDIDATES = 50;
  export const RRF_K = 60;
  export interface TicketQuery {
    readonly text?: string;
    readonly filters: TicketFilters;
    readonly limit?: number;
  }
  export interface SearchResult {
    readonly tickets: StoredTicket[];
    readonly usedVectorSearch: boolean;
  }
  export function escapeFullText(text: string): string;
  export function fuseRankings(rankings: readonly (readonly string[])[]): string[]; // RRF, ties by first appearance
  export function searchTickets(
    graph: TicketGraph,
    embedder: TicketEmbedder | undefined,
    query: TicketQuery,
  ): Promise<SearchResult>;
  ```

- [ ] **Step 1: Failing tests** (`searchTickets` against a real graph in a temp dir, seeded with `saveTickets`, and a fake embedder returning fixed vectors):
  - `escapeFullText('foo:bar (x) "y" a*b~ \\ AND')` puts `\` before each of `+ - & | ! ( ) { } [ ] ^ " ~ * ? : \ /`; `searchTickets` with text `foo:bar (` resolves without error.
  - `fuseRankings([["A","B","C"],["C","A"]])` → `["A","C","B"]` (A: 1/61+1/62, C: 1/63+1/61, B: 1/62).
  - No text: returns `findKeys` order; `limit: 1` returns one ticket; no `limit` returns all.
  - Text with embedder: a ticket only the vector search finds (no keyword match) is included; a ticket found by both ranks above one found only by keyword; `usedVectorSearch: true`; the embedder got the raw (unescaped) text.
  - Text without embedder: keyword results only, `usedVectorSearch: false`.
  - Filters apply to both searches (a Done ticket matching the text is excluded by `statuses: ["open"]`).
- [ ] **Step 2: Run** `node --test src/services/search.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement.** Without text: `findKeys`. With text: `keywordSearch(escapeFullText(text))` and, when there is an embedder, `vectorSearch(await embedder.embedText(text), filters, VECTOR_CANDIDATES)`; `fuseRankings`; cut to `limit`; `getTickets`.
- [ ] **Step 4: Run** `pnpm run lint` and `pnpm test`. Expected: pass.
- [ ] **Step 5: Commit** `feat: add hybrid ticket search service`.

### Task 4: `query` command and shared formatting

**Files:** Create `src/services/format.ts` (moved from `sync.ts`: `formatTicketHeader`, `formatTicketDetails`, `formatRelatedTicket`, `formatTimestamp`), its tests moved from `sync.test.ts` to `src/services/format.test.ts`; rewrite `src/commands/query.ts`; create `src/commands/query.test.ts`; modify `src/commands/sync.ts`, `src/services/validation.ts` (+ tests), `CLAUDE.md`.

**Interfaces:**

- Formatters accept both shapes: `formatTicketHeader(ticket: Pick<Ticket, "key" | "type" | "status" | "summary">)`; `formatTicketDetails(ticket: { assignee; created; updated; related: readonly DisplayRelatedTicket[] }, timeZone?)` with `DisplayRelatedTicket = Pick<RelatedTicket, "key" | "type" | "direction" | "relation"> & { source?: RelatedTicketSource; status?: string | null; summary?: string | null }`. A related line appends ` · <status or "-"> · <summary>` only when `status`/`summary` is not `null`/`undefined`. `sync` output is unchanged.
- `validation.ts`: `parseDateTime(input: string): string` — `YYYY-MM-DD` → local midnight as ISO UTC; any other input must parse with `Date.parse` → ISO UTC; else throws `Date must be YYYY-MM-DD or an ISO 8601 date-time`. `parseFilterValue(input)`: trimmed, non-empty.

- [ ] **Step 1: Failing tests:**
  - `format.test.ts`: existing formatter tests (moved); a `DisplayRelatedTicket` with `status: "Open", summary: "Fix API"` → `"- PROJ-7 · Blocks · outbound (blocks) · Open · Fix API"`; with `status: null, summary: null` → no suffix.
  - `validation.test.ts`: `parseDateTime("2026-12-05")` equals `new Date(2026, 11, 5).toISOString()`; `parseDateTime("2026-12-05T10:00:00Z")` → `"2026-12-05T10:00:00.000Z"`; `"12/05/2026x"` and `"2026-13-40"` throw.
  - `query.test.ts` (runCli with a temp `profilesPath`, `openTicketGraph: (name, o) => openTicketGraph(graphPath(profilesPath, name), o)`, graph seeded through a writable open, then closed):
    - `query` with no arguments prints every synced ticket (header + details as in sync) and `Found N tickets`; placeholders are not printed as results but appear as related lines without status/summary.
    - `query --status "in progress" --label web` prints only the matching ticket; `--id`, `--type`, `--assignee`, `--created-after 2026-12-05`, `--updated-before`, `--related-to` each narrow results; repeated `--status Open --status Done` is OR.
    - `query "safari"` without an embedder prints the keyword match and warns that vector search needs `OPENAI_API_KEY`; with a fake embedder, results include the vector-only match.
    - `query --limit 1` prints one ticket.
    - No matches: a warning, exit 0.
    - Unknown profile: exit 1 with the same message as `sync`. Profile never synced: exit 1, message contains `run "jira-cache-mcp sync"`, and the graph directory still does not exist.
    - Bad flags exit with a Stricli argument error: `--id bad`, `--created-after nope`, `--limit 0`, `--status " "`.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement.** Move the formatters (sync imports them from `format.ts`). `query`: flags as listed in Global Constraints (`variadic: true` for the repeatable ones, `optional: true` everywhere), positional `[text]` optional (tuple with `optional: true`). Load the profile (same not-found message as `sync`), open the graph read-only (`GraphNotFoundError` → `fail("No graph for profile \"…\" yet. Run \"jira-cache-mcp sync\" first.")`; other open errors → `fail` with the message), `searchTickets` in a try (`fail` on error), print each ticket with `prompts.log.step(formatTicketHeader)` + `prompts.log.message(formatTicketDetails)`, then `Found N tickets` (or a warning when none); close the graph in `finally`. Warn when text is given and `this.ticketEmbedder` is undefined. Docs: brief and fullDescription listing the options and the hybrid search; CLAUDE.md: layout entries (`format.ts`, `search.ts`), a "Query" section (options, matching rules, RRF, VECTOR_CANDIDATES, read-only open), and the `query` row in the commands description.
- [ ] **Step 4: Run** `pnpm run lint` and `pnpm test`. Expected: pass. Then `HOME=$(mktemp -d) pnpm -s cli query --help` lists the options, and `HOME=$(mktemp -d) pnpm -s cli query` exits 1 with "No profiles configured yet".
- [ ] **Step 5: Commit** `feat: query the ticket graph by fields and hybrid text search`.
