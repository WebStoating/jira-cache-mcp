import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Connection, CypherDateTime, Database, float, type ParamValue } from "@relate/relate";
import { EMBEDDING_DIMENSIONS } from "./ai.ts";
import type { LinkDirection, Ticket } from "./jira.ts";

/** Rows sent per `UNWIND` statement. */
const BATCH_SIZE = 500;

/** A ticket to store, with its embedding (`null` when there is none). */
export interface GraphTicket {
  readonly ticket: Ticket;
  readonly embedding: readonly number[] | null;
}

/**
 * Narrows which tickets a query returns. Every filter is optional; a list
 * matches any of its values (OR) and different filters must all match (AND).
 * Text values and ticket IDs match exactly, ignoring case. Dates are ISO 8601 strings.
 */
export interface TicketFilters {
  readonly ids?: readonly string[];
  readonly types?: readonly string[];
  readonly statuses?: readonly string[];
  readonly assignees?: readonly string[];
  /** A ticket matches when any of its labels does. */
  readonly labels?: readonly string[];
  /** Created at or after this time. */
  readonly createdAfter?: string;
  /** Created before this time. */
  readonly createdBefore?: string;
  readonly updatedAfter?: string;
  readonly updatedBefore?: string;
  /** Linked to any of these tickets, in either direction. */
  readonly relatedTo?: readonly string[];
}

/** A related ticket as stored in the graph, with its status and summary when it was synced. */
export interface StoredRelatedTicket {
  readonly key: string;
  /** Jira link type name, such as `Blocks` (the relationship type for graphs saved before it was stored). */
  readonly type: string;
  readonly direction: LinkDirection;
  /** Wording from this ticket's side; `""` when unknown (inbound links). */
  readonly relation: string;
  /** `null` when the related ticket was never synced. */
  readonly status: string | null;
  readonly summary: string | null;
}

/** A ticket read back from the graph. */
export interface StoredTicket {
  readonly key: string;
  readonly type: string;
  readonly status: string;
  readonly summary: string;
  readonly description: string;
  readonly labels: readonly string[];
  readonly assignee: string;
  /** ISO 8601 UTC, or `""` when unknown. */
  readonly created: string;
  readonly updated: string;
  readonly related: readonly StoredRelatedTicket[];
}

/** A field value and how many synced tickets have it. */
export interface FieldValue {
  readonly value: string;
  readonly count: number;
}

/** The values present in the graph, most common first, for building filters. */
export interface FieldValues {
  readonly types: FieldValue[];
  readonly statuses: FieldValue[];
  readonly assignees: FieldValue[];
  readonly labels: FieldValue[];
}

/** Thrown when a graph is opened read-only before it was ever created. */
export class GraphNotFoundError extends Error {
  constructor(path: string) {
    super(`No graph at ${path}`);
    this.name = "GraphNotFoundError";
  }
}

/** The profile's ticket knowledge graph. Tests replace it with a fake. */
export interface TicketGraph {
  /** The database directory, for messages. */
  readonly path: string;
  /** Whether a full save (`replace: true`) has completed since the graph was created or cleared. */
  hasFullSync(): Promise<boolean>;
  /**
   * Upserts tickets and their related-ticket relationships, committing one
   * batch at a time (Relate caps the size of a commit). `replace: true` first
   * deletes every node and relationship, and records a completed full sync
   * after the last batch. A failed batch is rolled back; earlier batches stay.
   */
  saveTickets(tickets: readonly GraphTicket[], options: { replace: boolean }): Promise<void>;
  /** Keys of the synced tickets matching `filters`, newest `updated` first, undated last. */
  findKeys(filters: TicketFilters): Promise<string[]>;
  /** Keys matching a full-text query (already escaped) on summary and description, best first. */
  keywordSearch(text: string, filters: TicketFilters): Promise<string[]>;
  /** Keys of the `limit` tickets closest to `embedding` among those matching `filters`. */
  vectorSearch(
    embedding: readonly number[],
    filters: TicketFilters,
    limit: number,
  ): Promise<string[]>;
  /** The synced tickets with these keys, in the same order; unknown keys and placeholders are skipped. */
  getTickets(keys: readonly string[]): Promise<StoredTicket[]>;
  /** The types, statuses, assignees and labels of synced tickets, with counts; empty values left out. */
  fieldValues(): Promise<FieldValues>;
  /** Releases the database. Idempotent. */
  close(): void;
}

/** Opens a profile's graph, by profile name. */
export type TicketGraphOpener = (
  profileName: string,
  options?: { readOnly?: boolean },
) => TicketGraph;

/** The profile's graph directory: a folder named after the profile, next to the profiles file. */
export function graphPath(profilesPath: string, profileName: string): string {
  return join(dirname(profilesPath), profileName);
}

/**
 * Turns a Jira link type name into a relationship type: uppercase letters,
 * digits and `_` only, never starting with a digit; `RELATES` when nothing
 * is left. The result is put into Cypher statement text, so it must stay
 * this strict.
 */
export function relationshipType(linkType: string): string {
  const type = linkType
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  if (!type) return "RELATES";
  return /^[0-9]/.test(type) ? `_${type}` : type;
}

const SCHEMA = [
  "CREATE CONSTRAINT ticket_key IF NOT EXISTS FOR (t:Ticket) REQUIRE t.key IS UNIQUE",
  "CREATE FULLTEXT INDEX ticket_text IF NOT EXISTS FOR (t:Ticket) ON EACH [t.summary, t.description]",
  `CREATE VECTOR INDEX ticket_embedding IF NOT EXISTS FOR (t:Ticket) ON t.embedding OPTIONS {indexConfig: {\`vector.dimensions\`: ${EMBEDDING_DIMENSIONS}, \`vector.similarity_function\`: 'cosine'}}`,
];

const UPSERT_TICKETS = `UNWIND $rows AS row
MERGE (t:Ticket {key: row.key})
SET t.type = row.type, t.status = row.status, t.summary = row.summary,
    t.description = row.description, t.labels = row.labels, t.assignee = row.assignee,
    t.created = CASE WHEN row.created = '' THEN null ELSE datetime(row.created) END,
    t.updated = CASE WHEN row.updated = '' THEN null ELSE datetime(row.updated) END,
    t.embedding = row.embedding`;

const MERGE_PLACEHOLDERS = "UNWIND $keys AS key MERGE (:Ticket {key: key})";

/** Written after a full save completes; deleted with everything else when the next one starts. */
const MARK_FULL_SYNC = "MERGE (s:SyncState {id: 'graph'}) SET s.fullSyncAt = datetime()";

/** `type` must come from `relationshipType`. */
const mergeRelationships = (type: string) => `UNWIND $rows AS row
MATCH (a:Ticket {key: row.from}), (b:Ticket {key: row.to})
MERGE (a)-[r:\`${type}\`]->(b)
SET r.relation = coalesce(row.relation, r.relation), r.linkType = row.linkType`;

/** Conditions every query result meets; placeholders (never synced) have no `type`. */
const FILTER_WHERE = `t.type IS NOT NULL
  AND ($ids IS NULL OR t.key IN $ids)
  AND ($types IS NULL OR toLower(t.type) IN $types)
  AND ($statuses IS NULL OR toLower(t.status) IN $statuses)
  AND ($assignees IS NULL OR toLower(t.assignee) IN $assignees)
  AND ($labels IS NULL OR any(l IN t.labels WHERE toLower(l) IN $labels))
  AND ($createdAfter IS NULL OR t.created >= datetime($createdAfter))
  AND ($createdBefore IS NULL OR t.created < datetime($createdBefore))
  AND ($updatedAfter IS NULL OR t.updated >= datetime($updatedAfter))
  AND ($updatedBefore IS NULL OR t.updated < datetime($updatedBefore))
  AND ($relatedTo IS NULL OR EXISTS { (t)--(o:Ticket) WHERE o.key IN $relatedTo })`;

const FIND_KEYS = `MATCH (t:Ticket) WHERE ${FILTER_WHERE}
RETURN t.key AS key ORDER BY t.updated IS NULL, t.updated DESC, t.key`;

const KEYWORD_SEARCH = `CALL db.index.fulltext.queryNodes('ticket_text', $text) YIELD node AS t, score
WHERE ${FILTER_WHERE}
RETURN t.key AS key ORDER BY score DESC, t.updated IS NULL, t.updated DESC, t.key`;

const VECTOR_SEARCH = `CALL db.index.vector.queryNodes('ticket_embedding', $k, $embedding) YIELD node AS t, score
WHERE ${FILTER_WHERE}
RETURN t.key AS key ORDER BY score DESC, t.key LIMIT $limit`;

const relatedProjection = (direction: "outgoing" | "incoming") =>
  `[(t)${direction === "outgoing" ? "-[r]->" : "<-[r]-"}(o:Ticket) | {key: o.key, type: coalesce(r.linkType, type(r)), relation: coalesce(r.relation, ''), status: o.status, summary: o.summary}]`;

const GET_TICKETS = `MATCH (t:Ticket) WHERE t.key IN $keys AND t.type IS NOT NULL
RETURN t.key AS key, t.type AS type, t.status AS status, t.summary AS summary,
  t.description AS description, t.labels AS labels, t.assignee AS assignee,
  t.created AS created, t.updated AS updated,
  ${relatedProjection("outgoing")} AS outgoing,
  ${relatedProjection("incoming")} AS incoming`;

/**
 * A filter list as a parameter: `null` when empty. Text values are
 * lowercased (compared with `toLower`); ticket IDs are uppercased, as stored.
 */
const filterList = (values: readonly string[] | undefined, ticketIds = false) =>
  values && values.length > 0
    ? values.map((v) => (ticketIds ? v.toUpperCase() : v.toLowerCase()))
    : null;

function filterParams(filters: TicketFilters): { [key: string]: ParamValue } {
  const list = filterList;
  return {
    ids: list(filters.ids, true),
    types: list(filters.types),
    statuses: list(filters.statuses),
    assignees: list(filters.assignees),
    labels: list(filters.labels),
    createdAfter: filters.createdAfter ?? null,
    createdBefore: filters.createdBefore ?? null,
    updatedAfter: filters.updatedAfter ?? null,
    updatedBefore: filters.updatedBefore ?? null,
    relatedTo: list(filters.relatedTo, true),
  };
}

/** A DATETIME read from the graph as ISO 8601 UTC; `""` for anything else. */
function toIso(value: unknown): string {
  if (!(value instanceof CypherDateTime)) return "";
  const n = Number;
  const utc =
    Date.UTC(
      n(value.year),
      n(value.month) - 1,
      n(value.day),
      n(value.hour),
      n(value.minute),
      n(value.second),
      Math.floor(n(value.nanosecond) / 1e6),
    ) -
    n(value.offsetSeconds) * 1000;
  return new Date(utc).toISOString();
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const textOrNull = (value: unknown) => (typeof value === "string" ? value : null);

function toStoredRelated(value: unknown, direction: LinkDirection): StoredRelatedTicket {
  const entry = value as Record<string, unknown>;
  return {
    key: text(entry.key),
    type: text(entry.type),
    direction,
    relation: direction === "outbound" ? text(entry.relation) : "",
    status: textOrNull(entry.status),
    summary: textOrNull(entry.summary),
  };
}

const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function toStoredTicket(row: Record<string, unknown>): StoredTicket {
  const list = asList;
  return {
    key: text(row.key),
    type: text(row.type),
    status: text(row.status),
    summary: text(row.summary),
    description: text(row.description),
    labels: list(row.labels).filter((l): l is string => typeof l === "string"),
    assignee: text(row.assignee),
    created: toIso(row.created),
    updated: toIso(row.updated),
    related: [
      ...list(row.outgoing).map((r) => toStoredRelated(r, "outbound")),
      ...list(row.incoming).map((r) => toStoredRelated(r, "inbound")),
    ],
  };
}

/** `field` must be one of the fixed property names below, never user input. */
const fieldValuesQuery = (field: "type" | "status" | "assignee") =>
  `MATCH (t:Ticket) WHERE t.type IS NOT NULL AND t.${field} IS NOT NULL AND t.${field} <> ''
RETURN t.${field} AS value, count(*) AS count ORDER BY count DESC, value`;

const LABEL_VALUES = `MATCH (t:Ticket) WHERE t.type IS NOT NULL UNWIND t.labels AS value
WITH value WHERE value <> ''
RETURN value, count(*) AS count ORDER BY count DESC, value`;

const toFieldValues = (rows: Record<string, unknown>[]): FieldValue[] =>
  rows.map((row) => ({ value: text(row.value), count: Number(row.count) }));

const keysOf = (rows: Record<string, unknown>[]) => rows.map((row) => text(row.key));

interface RelationshipRow {
  [key: string]: ParamValue;
  from: string;
  to: string;
  /** Wording from `from`'s side; `null` when only the inbound side was seen. */
  relation: string | null;
  /** The Jira link type name, such as `Blocks`. */
  linkType: string;
}

function ticketRow(item: GraphTicket): { [key: string]: ParamValue } {
  const { ticket, embedding } = item;
  return {
    key: ticket.key,
    type: ticket.type,
    status: ticket.status,
    summary: ticket.summary,
    description: ticket.description,
    labels: [...ticket.labels],
    assignee: ticket.assignee,
    created: ticket.created,
    updated: ticket.updated,
    // `float` keeps whole numbers such as 0 from binding as INTEGER.
    embedding: embedding ? embedding.map(float) : null,
  };
}

/** Relationship rows grouped by relationship type, in Jira direction. */
function relationshipRows(tickets: readonly GraphTicket[]): Map<string, RelationshipRow[]> {
  const groups = new Map<string, RelationshipRow[]>();
  for (const { ticket } of tickets) {
    for (const related of ticket.related) {
      const outbound = related.direction === "outbound";
      const row: RelationshipRow = {
        from: outbound ? ticket.key : related.key,
        to: outbound ? related.key : ticket.key,
        relation: outbound && related.relation ? related.relation : null,
        linkType: related.type,
      };
      const type = relationshipType(related.type);
      const group = groups.get(type) ?? [];
      group.push(row);
      groups.set(type, group);
    }
  }
  return groups;
}

function batches<T>(items: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) result.push(items.slice(i, i + BATCH_SIZE));
  return result;
}

/**
 * Opens (creating if needed) the Relate graph in `path` and makes sure its
 * schema exists. The directory is created with mode 0700. Only one process
 * can have a graph open for writing. With `readOnly`, a missing graph throws
 * `GraphNotFoundError` instead, and nothing is created or written.
 */
export function openTicketGraph(path: string, options: { readOnly?: boolean } = {}): TicketGraph {
  const readOnly = options.readOnly ?? false;
  if (readOnly && !existsSync(path)) throw new GraphNotFoundError(path);
  if (!readOnly) mkdirSync(path, { recursive: true, mode: 0o700 });
  const db = Database.open(path, { readOnly });
  let conn: Connection;
  try {
    conn = db.connect();
    if (!readOnly) for (const statement of SCHEMA) conn.query(statement);
  } catch (error) {
    db.close();
    throw error;
  }

  /** Runs one statement in its own transaction. */
  const commit = async (cypher: string, params?: { [name: string]: ParamValue }) => {
    conn.begin();
    try {
      await conn.queryAsync(cypher, params);
      conn.commit();
    } catch (error) {
      conn.rollback();
      throw error;
    }
  };

  return {
    path,
    async hasFullSync() {
      const result = await conn.queryAsync("MATCH (s:SyncState) RETURN count(s) AS n");
      return Number(result.single().n) > 0;
    },
    async saveTickets(tickets, { replace }) {
      if (replace) await commit("MATCH (n) DETACH DELETE n");
      for (const rows of batches(tickets.map(ticketRow))) {
        await commit(UPSERT_TICKETS, { rows });
      }
      const keys = [...new Set(tickets.flatMap(({ ticket }) => ticket.related.map((r) => r.key)))];
      for (const batch of batches(keys)) {
        await commit(MERGE_PLACEHOLDERS, { keys: batch });
      }
      for (const [type, rows] of relationshipRows(tickets)) {
        for (const batch of batches(rows)) {
          await commit(mergeRelationships(type), { rows: batch });
        }
      }
      if (replace) await commit(MARK_FULL_SYNC);
    },
    async findKeys(filters) {
      return keysOf((await conn.queryAsync(FIND_KEYS, filterParams(filters))).rows);
    },
    async keywordSearch(query, filters) {
      const result = await conn.queryAsync(KEYWORD_SEARCH, {
        ...filterParams(filters),
        text: query,
      });
      return keysOf(result.rows);
    },
    async vectorSearch(embedding, filters, limit) {
      // The procedure takes its `k` before the WHERE, so ask for every embedded ticket.
      const count = await conn.queryAsync(
        "MATCH (t:Ticket) WHERE t.embedding IS NOT NULL RETURN count(t) AS n",
      );
      const k = Number(count.single().n);
      if (k === 0) return [];
      const result = await conn.queryAsync(VECTOR_SEARCH, {
        ...filterParams(filters),
        k,
        limit,
        embedding: embedding.map(float),
      });
      return keysOf(result.rows);
    },
    async getTickets(keys) {
      const result = await conn.queryAsync(GET_TICKETS, { keys: [...keys] });
      const byKey = new Map(result.rows.map((row) => [text(row.key), toStoredTicket(row)]));
      return keys.flatMap((key) => byKey.get(key) ?? []);
    },
    async fieldValues() {
      return {
        types: toFieldValues((await conn.queryAsync(fieldValuesQuery("type"))).rows),
        statuses: toFieldValues((await conn.queryAsync(fieldValuesQuery("status"))).rows),
        assignees: toFieldValues((await conn.queryAsync(fieldValuesQuery("assignee"))).rows),
        labels: toFieldValues((await conn.queryAsync(LABEL_VALUES)).rows),
      };
    },
    close() {
      conn.close();
      db.close();
    },
  };
}
