# Ticket knowledge graph — design

Date: 2026-12-15 · Status: approved (amended after review, see Amendments)

## Intent

`sync` already fetches tickets from Jira (and adds related tickets found by AI) and prints them.
It should also store them in a knowledge graph, so later features (the MCP server, `query`) can search
tickets by text and meaning and follow the links between them. The graph is a local, embedded
[Relate](https://relatedb.ai/) database (`@relate/relate`, openCypher, in-process).

## Goals

- One graph database per profile, in `~/.jira-cache-mcp/<profile>/`.
- Every synced ticket is a `Ticket` node; every related ticket becomes a relationship.
- Full-text search and vector search over `summary` and `description`.
- `sync` upserts: syncing a ticket again updates its node, never duplicates it.
- A full sync rebuilds the graph from scratch.

## Non-goals

- No delete operation. To drop tickets or links that are gone from Jira, the user removes
  `lastSyncedAt` from the profile and runs a full sync.
- No querying the graph yet (no search command, no MCP tools). This change only writes it.
- Comments are not stored in the graph.

## Anti-goals

- Tests must never call a real model or open a real user's database in `~/.jira-cache-mcp`.
- Never put Jira text into Cypher statement text except the cleaned relationship type name (see
  below); everything else is a parameter.
- A graph failure must not leave `lastSyncedAt` advanced past tickets that were never written.

## Constraints (from the project and from Relate)

- Relate 1.6.0, verified in a scratch spike: `CREATE CONSTRAINT … REQUIRE t.key IS UNIQUE`,
  `CREATE FULLTEXT INDEX … ON EACH [t.summary, t.description]`, `CREATE VECTOR INDEX … OPTIONS
  {indexConfig: {`vector.dimensions`: N, `vector.similarity_function`: 'cosine'}}`, `MERGE`,
  `datetime($iso)`, `db.index.fulltext.queryNodes` and `db.index.vector.queryNodes` all work. A plain
  JS number array binds as a vector property. A JS `Date` cannot be a parameter: use `datetime($iso)`
  in Cypher with the ISO string.
- One writer per database (a second writable open is refused). `sync` opens the DB, writes,
  and closes it.
- Relate is native code (koffi + a platform package). It must be wrapped like jira.js and the AI SDK:
  only `src/services/graph.ts` imports `@relate/relate`, and commands reach it through the context
  (`this.openTicketGraph(profile)`), so command tests use a fake. `graph.test.ts` tests the real
  module against `":memory:"` or a temp directory.
- Embeddings are made with the AI SDK in `src/services/ai.ts` (the only module that imports `ai`),
  not by calling OpenAI directly.

## Approaches considered (relationship modeling)

- **A. One relationship type per Jira link type** (chosen): `(PROJ-1)-[:BLOCKS {relation: "blocks"}]->(PROJ-7)`.
  Natural Cypher queries and a self-describing schema for AI tools. Cost: Cypher cannot take a
  relationship type as a parameter, so the name is cleaned and put into the statement text.
- **B. One generic type** `[:LINKS_TO {type, relation}]`: everything parameterized, but queries need
  `WHERE r.type = …` and the schema doesn't show link kinds.

The user picked **A**.

## Design

### Storage

- Database path: `~/.jira-cache-mcp/<profile name>/` (Relate directory store). Profile names are
  already restricted to letters, digits, `-` and `_`, so they are safe folder names. Create it with
  mode `0700`, like the profiles directory. The path is derived from the profiles file's directory
  (`dirname(profilesPath)`), so tests that use a temp profiles path get a temp graph path too.

### Schema (created idempotently on every open, `IF NOT EXISTS`)

- `Ticket` node, unique constraint on `key`.
- Full-text index `ticket_text` on `Ticket(summary, description)`.
- Vector index `ticket_embedding` on `Ticket(embedding)`, cosine, 1536 dimensions
  (`text-embedding-3-small`).

### Ticket node

| Property      | From `Ticket` | Graph type                             |
| ------------- | ------------- | -------------------------------------- |
| `key`         | `key`         | string, unique ID                      |
| `type`        | `type`        | string                                 |
| `status`      | `status`      | string                                 |
| `summary`     | `summary`     | string                                 |
| `description` | `description` | string (needed by the full-text index) |
| `labels`      | `labels`      | list of strings                        |
| `assignee`    | `assignee`    | string (`""` if unassigned)            |
| `created`     | `created`     | DateTime, `null` when `""`             |
| `updated`     | `updated`     | DateTime, `null` when `""`             |
| `embedding`   | computed      | list of floats; absent without AI      |

Upsert: `MERGE (t:Ticket {key: $key}) SET t.type = …, …` — every property is overwritten.
Send tickets in batches with `UNWIND $rows`.

### Relationships

- For each `RelatedTicket` of a synced ticket, ignoring `source` (Jira link or AI makes no difference):
  - Relationship type: `related.type` uppercased, every character outside `[A-Z0-9_]` replaced by
    `_`, repeated `_` collapsed, leading digit prefixed with `_`; empty becomes `RELATES`. This
    cleaned name is the only Jira-derived text in a statement, and must be tested against hostile
    input (backticks, quotes, spaces, Unicode).
  - Direction: `outbound` → `(this)-[:TYPE]->(other)`; `inbound` → `(other)-[:TYPE]->(this)`. So a
    Jira link seen from both of its tickets is stored once.
  - Property `relation`: the wording from the **source** node's side. For an outbound link that is
    `related.relation`; for an inbound link it isn't known from this ticket alone, so store the
    outbound wording only when written from the outbound side, and leave `relation` unset when a
    link is only ever seen inbound. (Builder may simplify: store no `relation` at all if it adds
    nothing beyond the type.)
  - `MERGE` the relationship, so repeats don't duplicate it.
- A related ticket that has not been synced (for example, in another project) gets a placeholder
  node: `MERGE (:Ticket {key})` with no other properties. It is filled in when that ticket syncs.

### Embeddings

- New env var `OPENAI_EMBEDDING_MODEL` (default `text-embedding-3-small`), added to `.env.sample`
  and the CLAUDE.md table. Uses the same `OPENAI_API_KEY` and `OPENAI_BASE_URL`.
- Text embedded per ticket: summary, a blank line, then description. Batch with the AI SDK's
  `embedMany`. Check the bundled docs in `node_modules/ai/docs/` for the current API.
- Without `OPENAI_API_KEY`: tickets are stored with `embedding` set to `null` (removed), with a
  `prompts.log.warn` (same pattern as the related-ticket extractor). _My call:_ a vector that no
  longer matches the changed summary or description gives wrong search results, which is worse than
  none.
- Dimensions: request 1536 dimensions from the model (the OpenAI `dimensions` option) and check each
  vector's length; a different length fails the graph step with a message naming the model.
  Switching `OPENAI_EMBEDDING_MODEL` mixes vectors from two models until the next full sync; the docs
  say to run a full sync after changing it. _My call._ An embedding error fails the graph step for the
  run (see failure handling); it is not per-ticket like AI extraction.
- Wrapped behind a small interface in the context (like `relatedTicketExtractor`) so command tests
  pass a fake; `ai.test.ts` tests it with the AI SDK mock embedding model.

### When sync writes the graph

- After fetching and AI extraction, before printing tickets.
- The graph is opened **before** the fetch, so its state can decide the query.
- A missing or empty graph (no `Ticket` nodes) is treated as having no `lastSyncedAt`: the run
  fetches with the default 180-day query instead of the incremental one. This covers profiles synced
  before this change and a deleted graph folder. _My call._ (`--jql` still runs as given.)
- **Full sync** = default query, no `lastSyncedAt` (or a missing/empty graph), no `--jql`,
  no `--limit`: delete every node and
  relationship in the profile's graph (`MATCH (n) DETACH DELETE n`), then write all tickets.
- **Every other run** (incremental, `--limit`, `--jql`): upsert only. Nothing is deleted, so a link
  removed in Jira stays until the next full sync.
- `lastSyncedAt` is saved only after the graph write succeeds (today it is saved right after the
  fetch; move it).
- A full sync that fetches 0 tickets still clears the graph.
- Output: a spinner/step like `Saved N tickets to the graph (~/.jira-cache-mcp/<profile>)`.

### Failure handling

- Graph open errors (including "already open by another process") and write errors are reported with
  `prompts.cancel` + exit code 1, and `lastSyncedAt` is not saved. Write a full sync's delete and
  inserts in one transaction if Relate's transaction size allows; otherwise accept that a failed full
  sync leaves a partial graph that the next full sync rebuilds.

## Left to the builder

- Batch sizes for `UNWIND` and `embedMany`.
- Names of the new modules, interfaces and context fields.
- Whether `relation` is stored on relationships (see above).
- pnpm setup for the native dependency (koffi approval in `pnpm-workspace.yaml` if needed).
- Updating CLAUDE.md (layout, a "Graph" section, env table) and the `sync` docs text.

## Amendments (after the final code review)

- "Missing or empty graph" became "graph without a completed full sync": a full save writes a
  `(:SyncState)` marker after its last batch, and `sync` ignores `lastSyncedAt` until the marker
  exists. A `--limit`/`--jql` run or an interrupted full sync no longer leaves the graph incomplete
  for good.
- `saveTickets` commits one batch per transaction (Relate caps a commit at 256 MB, about 4.5k
  tickets with embeddings), not one transaction per run.
- Embeddings are requested 100 texts at a time, one request at a time, and each text is capped at
  8000 characters.
