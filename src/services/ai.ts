import { createOpenAI } from "@ai-sdk/openai";
import {
  embed,
  type EmbeddingModel,
  embedMany,
  generateText,
  type LanguageModel,
  Output,
} from "ai";
import { z } from "zod";
import type { RelatedTicket, Ticket } from "./jira.ts";
import { parseIssueKey } from "./validation.ts";

/** Model used when `OPENAI_MODEL` is not set. */
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";

/** Size of the ticket embedding vectors; the graph's vector index uses the same size. */
export const EMBEDDING_DIMENSIONS = 1536;

/** Embedding model used when `OPENAI_EMBEDDING_MODEL` is not set. */
export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";

/** Most texts sent in one embeddings request; requests are sent one at a time. */
export const EMBEDDING_BATCH_SIZE = 100;

/**
 * Most characters embedded per ticket. The model's limit is 8191 tokens, and
 * some text (CJK, logs, encoded data) uses about one token per character.
 */
export const MAX_EMBEDDING_INPUT_LENGTH = 8000;

/** Most characters of description and comments sent to the model per ticket. */
export const MAX_AI_INPUT_LENGTH = 20_000;

/** Finds related tickets mentioned in a ticket's description and comments. Tests replace it with a fake. */
export interface RelatedTicketExtractor {
  /** The model ID, for messages. */
  readonly model: string;
  /**
   * Returns tickets the text mentions, with `source: "ai"`. Leaves out the
   * ticket itself and tickets already in `ticket.related`.
   */
  extract(ticket: Ticket): Promise<RelatedTicket[]>;
}

const ExtractionSchema = z.object({
  relatedTickets: z.array(
    z.object({
      key: z.string().describe("Jira ticket ID of the other ticket, such as PROJ-123"),
      type: z
        .string()
        .describe(
          'Jira link type name that fits best: "Blocks", "Duplicate", "Cloners" or "Relates"; use "Relates" when unsure',
        ),
      direction: z
        .enum(["inbound", "outbound"])
        .describe(
          'Direction from the current ticket\'s side: "outbound" when the current ticket is the subject (it blocks, duplicates, clones or relates to the other ticket), "inbound" when the other ticket is the subject (the current ticket is blocked by, duplicated by or cloned by it)',
        ),
      relation: z
        .string()
        .describe(
          'The relation worded from the current ticket\'s side, such as "blocks", "is blocked by", "duplicates", "relates to"',
        ),
    }),
  ),
});

const SYSTEM_PROMPT = `You extract references to other Jira tickets from a Jira ticket's description and comments.
Return every other ticket the text mentions by ID (such as PROJ-123), once each, with how it relates to the current ticket.
Only return ticket IDs that appear in the text. Never return the current ticket's own ID. Return an empty list when the text mentions no other ticket.`;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** The text sent to the model: the description and the comments, oldest first. */
export function ticketText(ticket: Ticket): string {
  const parts: string[] = [];
  if (ticket.description) parts.push(`Description:\n${ticket.description}`);
  for (const comment of ticket.comments) {
    if (!comment.body) continue;
    parts.push(
      `Comment by ${comment.author || "unknown"} (${comment.created || "unknown date"}):\n${comment.body}`,
    );
  }
  return truncate(parts.join("\n\n"), MAX_AI_INPUT_LENGTH);
}

function validKey(key: string): string | undefined {
  try {
    return parseIssueKey(key);
  } catch {
    return undefined;
  }
}

/** Creates an extractor that asks `model` (an AI SDK language model) for related tickets. */
export function createRelatedTicketExtractor(
  model: LanguageModel,
  modelId: string,
): RelatedTicketExtractor {
  return {
    model: modelId,
    async extract(ticket) {
      const text = ticketText(ticket);
      if (!text) return [];

      const { output } = await generateText({
        model,
        output: Output.object({ schema: ExtractionSchema }),
        system: SYSTEM_PROMPT,
        prompt: `Current ticket: ${ticket.key} (${ticket.type || "unknown type"}): ${ticket.summary}\n\n${text}`,
      });

      // Models sometimes repeat tickets, invent malformed IDs or list the ticket itself.
      const seen = new Set([ticket.key, ...ticket.related.map((r) => r.key)]);
      const found: RelatedTicket[] = [];
      for (const item of output.relatedTickets) {
        const key = validKey(item.key);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        found.push({
          key,
          type: item.type.trim(),
          direction: item.direction,
          relation: item.relation.trim(),
          source: "ai",
        });
      }
      return found;
    },
  };
}

/**
 * Builds the extractor from environment variables, or returns `undefined`
 * when `OPENAI_API_KEY` is not set. `OPENAI_MODEL` picks the model (default
 * `DEFAULT_OPENAI_MODEL`) and `OPENAI_BASE_URL` an OpenAI-compatible endpoint.
 */
export function relatedTicketExtractorFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): RelatedTicketExtractor | undefined {
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return undefined;
  const modelId = env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL;
  const openai = createOpenAI({ apiKey, baseURL: env.OPENAI_BASE_URL?.trim() || undefined });
  return createRelatedTicketExtractor(openai(modelId), modelId);
}

/** Creates vectors for tickets' summaries and descriptions. Tests replace it with a fake. */
export interface TicketEmbedder {
  /** The model ID, for messages. */
  readonly model: string;
  /** One vector per ticket, in order; `null` for a ticket with no summary or description. */
  embed(tickets: readonly Ticket[]): Promise<(number[] | null)[]>;
  /** One vector for a search text, cut to `MAX_EMBEDDING_INPUT_LENGTH` characters. */
  embedText(text: string): Promise<number[]>;
}

/** The text embedded for a ticket: the summary, a blank line, then the description. */
export function embeddingText(ticket: Ticket): string {
  const text = [ticket.summary.trim(), ticket.description.trim()].filter(Boolean).join("\n\n");
  return text.slice(0, MAX_EMBEDDING_INPUT_LENGTH);
}

/** Creates an embedder that asks `model` (an AI SDK embedding model) for `EMBEDDING_DIMENSIONS`-sized vectors. */
export function createTicketEmbedder(model: EmbeddingModel, modelId: string): TicketEmbedder {
  const checkSize = (embedding: readonly number[]) => {
    if (embedding.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding model ${modelId} returned vectors of size ${embedding.length}, but the graph needs ${EMBEDDING_DIMENSIONS}. Use a model that supports ${EMBEDDING_DIMENSIONS} dimensions.`,
      );
    }
  };
  return {
    model: modelId,
    async embed(tickets) {
      const texts = tickets.map(embeddingText);
      const values = texts.filter(Boolean);
      if (values.length === 0) return texts.map(() => null);

      // Small batches, sent one at a time, stay under OpenAI's per-request
      // token limit and rate limits.
      const embeddings: number[][] = [];
      for (let i = 0; i < values.length; i += EMBEDDING_BATCH_SIZE) {
        const result = await embedMany({
          model,
          values: values.slice(i, i + EMBEDDING_BATCH_SIZE),
          dimensions: EMBEDDING_DIMENSIONS,
          maxParallelCalls: 1,
        });
        embeddings.push(...result.embeddings);
      }
      embeddings.forEach(checkSize);
      let next = 0;
      return texts.map((text) => (text ? embeddings[next++]! : null));
    },
    async embedText(text) {
      const { embedding } = await embed({
        model,
        value: text.slice(0, MAX_EMBEDDING_INPUT_LENGTH),
        dimensions: EMBEDDING_DIMENSIONS,
      });
      checkSize(embedding);
      return embedding;
    },
  };
}

/**
 * Builds the embedder from environment variables, or returns `undefined`
 * when `OPENAI_API_KEY` is not set. `OPENAI_EMBEDDING_MODEL` picks the model
 * (default `DEFAULT_EMBEDDING_MODEL`) and `OPENAI_BASE_URL` an
 * OpenAI-compatible endpoint.
 */
export function ticketEmbedderFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): TicketEmbedder | undefined {
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return undefined;
  const modelId = env.OPENAI_EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
  const openai = createOpenAI({ apiKey, baseURL: env.OPENAI_BASE_URL?.trim() || undefined });
  return createTicketEmbedder(openai.embeddingModel(modelId), modelId);
}
