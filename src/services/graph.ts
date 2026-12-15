import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Connection, Database, float, type ParamValue } from "@relate/relate";
import { EMBEDDING_DIMENSIONS } from "./ai.ts";
import type { Ticket } from "./jira.ts";

/** Rows sent per `UNWIND` statement. */
const BATCH_SIZE = 500;

/** A ticket to store, with its embedding (`null` when there is none). */
export interface GraphTicket {
  readonly ticket: Ticket;
  readonly embedding: readonly number[] | null;
}

/** The profile's ticket knowledge graph. Tests replace it with a fake. */
export interface TicketGraph {
  /** The database directory, for messages. */
  readonly path: string;
  /** Number of `Ticket` nodes, placeholders included. */
  ticketCount(): Promise<number>;
  /**
   * Upserts tickets and their related-ticket relationships in one
   * transaction. `replace: true` first deletes every node and relationship.
   */
  saveTickets(tickets: readonly GraphTicket[], options: { replace: boolean }): Promise<void>;
  /** Releases the database. Idempotent. */
  close(): void;
}

/** Opens a profile's graph, by profile name. */
export type TicketGraphOpener = (profileName: string) => TicketGraph;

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

/** `type` must come from `relationshipType`. */
const mergeRelationships = (type: string) => `UNWIND $rows AS row
MATCH (a:Ticket {key: row.from}), (b:Ticket {key: row.to})
MERGE (a)-[r:\`${type}\`]->(b)
SET r.relation = coalesce(row.relation, r.relation)`;

interface RelationshipRow {
  [key: string]: ParamValue;
  from: string;
  to: string;
  /** Wording from `from`'s side; `null` when only the inbound side was seen. */
  relation: string | null;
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
 * can have a graph open for writing.
 */
export function openTicketGraph(path: string): TicketGraph {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const db = Database.open(path);
  let conn: Connection;
  try {
    conn = db.connect();
    for (const statement of SCHEMA) conn.query(statement);
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    path,
    async ticketCount() {
      const result = await conn.queryAsync("MATCH (t:Ticket) RETURN count(t) AS n");
      return Number(result.single().n);
    },
    async saveTickets(tickets, { replace }) {
      conn.begin();
      try {
        if (replace) await conn.queryAsync("MATCH (n) DETACH DELETE n");
        for (const rows of batches(tickets.map(ticketRow))) {
          await conn.queryAsync(UPSERT_TICKETS, { rows });
        }
        const keys = [
          ...new Set(tickets.flatMap(({ ticket }) => ticket.related.map((r) => r.key))),
        ];
        for (const batch of batches(keys)) {
          await conn.queryAsync(MERGE_PLACEHOLDERS, { keys: batch });
        }
        for (const [type, rows] of relationshipRows(tickets)) {
          for (const batch of batches(rows)) {
            await conn.queryAsync(mergeRelationships(type), { rows: batch });
          }
        }
        conn.commit();
      } catch (error) {
        conn.rollback();
        throw error;
      }
    },
    close() {
      conn.close();
      db.close();
    },
  };
}
