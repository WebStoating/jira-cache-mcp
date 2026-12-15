# Query command — design

Date: 2026-12-16 · Status: approved

## Intent

Find tickets in a profile's knowledge graph by their fields and by text (hybrid search), and show each
result with its related tickets resolved. For now it is a CLI tool; later the MCP server will use the
same search to give context to AI tools, so the search lives in a service, not in the command.

## Goals

- `jira-cache-mcp query [text] [options]` replaces the placeholder `query <id>` command.
- Filter by every stored field; search summary and description by text, combining keyword and
  meaning (vector) search.
- Print results the same way as `sync`, with each related ticket's status and summary added.

## Non-goals

- Searching comments (not stored), following links more than one step, JSON output, the MCP server.

## Approaches

- **Search in a service, command only parses and prints** (chosen): the MCP server reuses it.
- Cypher built inside the command: would be rewritten for the MCP server.
- Raw Cypher passthrough: lets anything run against the graph.

## Design

### Options

- `[text]`: optional positional; hybrid search over summary and description.
- `--id PROJ-1`: exact ticket ID (validated with `parseIssueKey`).
- `--type`, `--status`, `--assignee`, `--label`: exact value, case-insensitive.
- `--created-after`, `--created-before`, `--updated-after`, `--updated-before`: `YYYY-MM-DD` (start of
  that day in the user's local time zone) or a full ISO 8601 time. "after" is `>=`, "before" is `<`.
- `--related-to PROJ-1`: tickets with a relationship to that ticket, in either direction.
- `--limit N`: optional, `parseLimit` (1–1000). **Default: no limit, return everything found.**
- `--profile`: as in `sync`.
- Repeating an option is OR; different options are AND.

### Search

- Placeholder nodes (never synced, only `key`) are never results. Saved tickets always have a
  `type` property (possibly `""`) and placeholders don't, so results require `t.type IS NOT NULL`.
- No text: every ticket matching the filters, newest `updated` first (nulls last).
- Text: keyword search (`db.index.fulltext.queryNodes('ticket_text', …)`) returns every match that
  passes the filters. Meaning search (`db.index.vector.queryNodes('ticket_embedding', …)` with the
  embedded text) returns the **50 closest tickets that pass the filters** (_my call_: meaning search
  ranks the whole graph, so "everything" would be every ticket). The vector procedure takes `k`
  before filtering, so ask for more (e.g. 50 + a margin, or up to the graph size) and filter after.
- Merge with reciprocal rank fusion: score = Σ 1 / (60 + rank) over the lists a ticket appears in.
  Highest score first.
- The user's text is escaped for the full-text (Lucene-style) query syntax so special characters
  can't cause a syntax error.
- Without `OPENAI_API_KEY`: keyword search only, with a `prompts.log.warn`.
- `--limit` cuts the final, ordered list.

### Output

- Same `formatTicketHeader` / `formatTicketDetails` as `sync`. Related tickets come from the graph's
  relationships in both directions: outgoing → `outbound` with the stored `relation`; incoming →
  `inbound` with no wording. "found by AI" is not shown (the graph does not keep the source).
- Each related ticket line adds the related ticket's status and summary when it was synced:
  `- PROJ-7 · Blocks · outbound (blocks) · Open · Fix API`.
- A summary line at the end: `Found N tickets`. No results: a warning.

### Code

- `graph.ts`: read-only search methods (filtered find, keyword search, vector search, related
  tickets) on `TicketGraph`, plus a read-only open. Opening a profile whose graph directory does not
  exist fails with "run sync first".
- `src/services/search.ts` (new): `searchTickets(graph, embedder, query)` — runs the searches,
  merges with RRF, applies the limit. The MCP server will call this.
- `ai.ts`: `TicketEmbedder` gains `embedText(text): Promise<number[]>`.
- `src/commands/query.ts`: parses options, calls `searchTickets`, prints.
- Docs: CLAUDE.md (layout, a "Query" section), `query --help`.
