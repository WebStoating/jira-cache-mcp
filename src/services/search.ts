import type { TicketEmbedder } from "./ai.ts";
import type { StoredTicket, TicketFilters, TicketGraph } from "./graph.ts";

/** How many tickets the meaning (vector) search contributes to a text search. */
export const VECTOR_CANDIDATES = 50;

/** The `k` of reciprocal rank fusion: score = Σ 1 / (RRF_K + rank). */
export const RRF_K = 60;

/** What to look for: field filters, optional text, optional limit (none = everything found). */
export interface TicketQuery {
  readonly text?: string;
  readonly filters: TicketFilters;
  readonly limit?: number;
}

export interface SearchResult {
  /** Best match first: by relevance with text, newest `updated` first without. */
  readonly tickets: StoredTicket[];
  /** Whether the meaning search ran (it needs an embedder). */
  readonly usedVectorSearch: boolean;
  /** Why the meaning search failed, when it did; the keyword results are still returned. */
  readonly vectorError?: string;
}

const FULL_TEXT_SPECIAL = /[+\-&|!(){}[\]^"~*?:\\/]/g;

/**
 * Makes user text safe for the full-text query syntax: escapes every
 * operator character and lowercases the text, so words such as `AND` are not
 * read as operators (the index lowercases what it stores anyway).
 */
export function escapeFullText(text: string): string {
  return text.toLowerCase().replace(FULL_TEXT_SPECIAL, (char) => `\\${char}`);
}

/**
 * Merges ranked key lists with reciprocal rank fusion (rank starts at 1).
 * Ties keep the order in which keys were first seen.
 */
export function fuseRankings(rankings: readonly (readonly string[])[]): string[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((key, index) => {
      scores.set(key, (scores.get(key) ?? 0) + 1 / (RRF_K + index + 1));
    });
  }
  // Map keeps insertion order and `toSorted` is stable, so ties stay first-seen.
  return [...scores.entries()].toSorted((a, b) => b[1] - a[1]).map(([key]) => key);
}

/**
 * Finds tickets in the graph. Without text: every ticket matching the
 * filters. With text: every keyword match plus the `VECTOR_CANDIDATES`
 * closest tickets by meaning (when there is an embedder), all matching the
 * filters, merged with reciprocal rank fusion. `limit` cuts the final list.
 */
export async function searchTickets(
  graph: TicketGraph,
  embedder: TicketEmbedder | undefined,
  query: TicketQuery,
): Promise<SearchResult> {
  const text = query.text?.trim();
  let keys: string[];
  let usedVectorSearch = false;
  let vectorError: string | undefined;
  if (!text) {
    keys = await graph.findKeys(query.filters);
  } else {
    const rankings = [await graph.keywordSearch(escapeFullText(text), query.filters)];
    if (embedder) {
      // A local keyword answer beats none when the model is unreachable.
      try {
        const embedding = await embedder.embedText(text);
        rankings.push(await graph.vectorSearch(embedding, query.filters, VECTOR_CANDIDATES));
        usedVectorSearch = true;
      } catch (error) {
        vectorError = error instanceof Error ? error.message : String(error);
      }
    }
    keys = fuseRankings(rankings);
  }
  if (query.limit !== undefined) keys = keys.slice(0, query.limit);
  return { tickets: await graph.getTickets(keys), usedVectorSearch, vectorError };
}
