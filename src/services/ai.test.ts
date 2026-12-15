import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { MockEmbeddingModelV4, MockLanguageModelV4 } from "ai/test";
import {
  createRelatedTicketExtractor,
  createTicketEmbedder,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_OPENAI_MODEL,
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_DIMENSIONS,
  embeddingText,
  MAX_AI_INPUT_LENGTH,
  MAX_EMBEDDING_INPUT_LENGTH,
  relatedTicketExtractorFromEnv,
  ticketEmbedderFromEnv,
  ticketText,
} from "./ai.ts";
import type { Ticket } from "./jira.ts";

const ticket: Ticket = {
  key: "PROJ-1",
  type: "Bug",
  status: "Open",
  summary: "Fix login",
  description: "Blocked by PROJ-3 until the API is ready. See also proj-9.",
  labels: [],
  assignee: "",
  created: "",
  updated: "",
  related: [
    { key: "PROJ-7", type: "Blocks", direction: "outbound", relation: "blocks", source: "jira" },
  ],
  comments: [
    { author: "Alice", body: "This duplicates OPS-12.", created: "2026-12-10T15:00:00.000Z" },
    { author: "Bob", body: "", created: "" },
  ],
};

/** A mock model that answers with `relatedTickets` as JSON and records the prompts it gets. */
function mockModel(relatedTickets: unknown[]) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: JSON.stringify({ relatedTickets }) }],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
      warnings: [],
    }),
  });
}

describe("ticketText", () => {
  test("joins the description and non-empty comments", () => {
    assert.equal(
      ticketText(ticket),
      [
        "Description:\nBlocked by PROJ-3 until the API is ready. See also proj-9.",
        "Comment by Alice (2026-12-10T15:00:00.000Z):\nThis duplicates OPS-12.",
      ].join("\n\n"),
    );
  });

  test("is empty without a description or comments", () => {
    assert.equal(ticketText({ ...ticket, description: "", comments: [] }), "");
  });

  test("is cut to MAX_AI_INPUT_LENGTH", () => {
    const text = ticketText({ ...ticket, description: "x".repeat(MAX_AI_INPUT_LENGTH * 2) });
    assert.equal(text.length, MAX_AI_INPUT_LENGTH + 1);
  });
});

describe("createRelatedTicketExtractor", () => {
  test("returns the tickets the model finds, marked as found by AI", async () => {
    const model = mockModel([
      { key: "PROJ-3", type: "Blocks", direction: "inbound", relation: "is blocked by" },
      { key: " proj-9 ", type: "Relates", direction: "outbound", relation: "relates to " },
      { key: "OPS-12", type: "Duplicate", direction: "outbound", relation: "duplicates" },
    ]);
    const extractor = createRelatedTicketExtractor(model, "test-model");

    assert.equal(extractor.model, "test-model");
    assert.deepEqual(await extractor.extract(ticket), [
      {
        key: "PROJ-3",
        type: "Blocks",
        direction: "inbound",
        relation: "is blocked by",
        source: "ai",
      },
      {
        key: "PROJ-9",
        type: "Relates",
        direction: "outbound",
        relation: "relates to",
        source: "ai",
      },
      {
        key: "OPS-12",
        type: "Duplicate",
        direction: "outbound",
        relation: "duplicates",
        source: "ai",
      },
    ]);

    const [call] = model.doGenerateCalls;
    const prompt = JSON.stringify(call?.prompt);
    assert.match(prompt, /Current ticket: PROJ-1 \(Bug\): Fix login/);
    assert.match(prompt, /This duplicates OPS-12/);
  });

  test("leaves out the ticket itself, known links, repeats and invalid IDs", async () => {
    const extractor = createRelatedTicketExtractor(
      mockModel([
        { key: "PROJ-1", type: "Relates", direction: "outbound", relation: "relates to" },
        { key: "PROJ-7", type: "Blocks", direction: "outbound", relation: "blocks" },
        { key: "not a key", type: "Relates", direction: "outbound", relation: "relates to" },
        { key: "PROJ-3", type: "Blocks", direction: "inbound", relation: "is blocked by" },
        { key: "PROJ-3", type: "Relates", direction: "outbound", relation: "relates to" },
      ]),
      "test-model",
    );

    assert.deepEqual(
      (await extractor.extract(ticket)).map((r) => r.key),
      ["PROJ-3"],
    );
  });

  test("does not call the model when there is no text", async () => {
    const model = mockModel([]);
    const extractor = createRelatedTicketExtractor(model, "test-model");

    assert.deepEqual(await extractor.extract({ ...ticket, description: "", comments: [] }), []);
    assert.equal(model.doGenerateCalls.length, 0);
  });
});

describe("relatedTicketExtractorFromEnv", () => {
  const realFetch = globalThis.fetch;
  let requests: Request[];

  beforeEach(() => {
    requests = [];
    globalThis.fetch = async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ error: { message: "stubbed" } }, { status: 400 });
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("is undefined without OPENAI_API_KEY", () => {
    assert.equal(relatedTicketExtractorFromEnv({}), undefined);
    assert.equal(relatedTicketExtractorFromEnv({ OPENAI_API_KEY: "  " }), undefined);
  });

  test("uses the default model unless OPENAI_MODEL is set", () => {
    assert.equal(
      relatedTicketExtractorFromEnv({ OPENAI_API_KEY: "k" })?.model,
      DEFAULT_OPENAI_MODEL,
    );
    assert.equal(
      relatedTicketExtractorFromEnv({ OPENAI_API_KEY: "k", OPENAI_MODEL: "gpt-other" })?.model,
      "gpt-other",
    );
  });

  test("calls OpenAI with the API key, model and base URL", async () => {
    const extractor = relatedTicketExtractorFromEnv({
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-test",
      OPENAI_BASE_URL: "https://llm.example.com/v1",
    });

    await assert.rejects(extractor!.extract(ticket));
    const [request] = requests;
    assert.ok(request);
    assert.ok(request.url.startsWith("https://llm.example.com/v1/"), request.url);
    assert.equal(request.headers.get("authorization"), "Bearer sk-test");
    assert.equal(((await request.json()) as { model?: string }).model, "gpt-test");
  });
});

describe("embeddingText", () => {
  test("joins the summary and description with a blank line", () => {
    assert.equal(
      embeddingText({ ...ticket, summary: "Fix login", description: "Steps" }),
      "Fix login\n\nSteps",
    );
    assert.equal(embeddingText({ ...ticket, summary: "Fix login", description: "" }), "Fix login");
    assert.equal(embeddingText({ ...ticket, summary: " ", description: "" }), "");
  });

  test("stays under the model's 8191-token limit even at one token per character", () => {
    assert.ok(MAX_EMBEDDING_INPUT_LENGTH <= 8000);
    const text = embeddingText({ ...ticket, description: "漢".repeat(50_000) });
    assert.ok(text.length <= 8000);
  });

  test("is cut to MAX_EMBEDDING_INPUT_LENGTH", () => {
    const text = embeddingText({ ...ticket, description: "x".repeat(50_000) });
    assert.ok(text.length <= MAX_EMBEDDING_INPUT_LENGTH);
  });
});

const vector = (value: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, () => value);

function mockEmbeddingModel(embeddings: number[][]) {
  return new MockEmbeddingModelV4({
    modelId: "embed-test",
    maxEmbeddingsPerCall: 100,
    doEmbed: async () => ({ embeddings, warnings: [] }),
  });
}

describe("createTicketEmbedder", () => {
  test("embeds tickets in order and skips tickets without text", async () => {
    const model = mockEmbeddingModel([vector(0.1), vector(0.2)]);
    const embedder = createTicketEmbedder(model, "embed-test");
    const result = await embedder.embed([
      { ...ticket, summary: "One", description: "" },
      { ...ticket, summary: "", description: "" },
      { ...ticket, summary: "Three", description: "" },
    ]);

    assert.deepEqual(result, [vector(0.1), null, vector(0.2)]);
    assert.equal(model.doEmbedCalls.length, 1);
    assert.deepEqual(model.doEmbedCalls[0]!.values, ["One", "Three"]);
    assert.equal(model.doEmbedCalls[0]!.dimensions, EMBEDDING_DIMENSIONS);
  });

  test("sends at most EMBEDDING_BATCH_SIZE texts per request, one request at a time", async () => {
    let active = 0;
    let maxActive = 0;
    const model = new MockEmbeddingModelV4({
      modelId: "embed-test",
      maxEmbeddingsPerCall: 10_000,
      supportsParallelCalls: true,
      doEmbed: async ({ values }) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--;
        return { embeddings: values.map(() => vector(0.1)), warnings: [] };
      },
    });
    const tickets = Array.from({ length: 250 }, (_, i) => ({
      ...ticket,
      summary: `T${i}`,
      description: "",
    }));

    const result = await createTicketEmbedder(model, "embed-test").embed(tickets);

    assert.equal(EMBEDDING_BATCH_SIZE, 100);
    assert.equal(result.length, 250);
    assert.deepEqual(
      model.doEmbedCalls.map((call) => call.values.length),
      [100, 100, 50],
    );
    assert.equal(model.doEmbedCalls[2]!.values[0], "T200");
    assert.equal(maxActive, 1);
  });

  test("does not call the model when no ticket has text", async () => {
    const model = mockEmbeddingModel([]);
    const embedder = createTicketEmbedder(model, "embed-test");
    assert.deepEqual(await embedder.embed([{ ...ticket, summary: "", description: "" }]), [null]);
    assert.equal(model.doEmbedCalls.length, 0);
  });

  test("rejects vectors of the wrong size", async () => {
    const embedder = createTicketEmbedder(mockEmbeddingModel([[0.1, 0.2, 0.3]]), "embed-test");
    await assert.rejects(embedder.embed([ticket]), (error: Error) => {
      assert.match(error.message, /embed-test/);
      assert.match(error.message, new RegExp(String(EMBEDDING_DIMENSIONS)));
      return true;
    });
  });
});

describe("embedText", () => {
  test("embeds one text with the graph's dimensions", async () => {
    const model = mockEmbeddingModel([vector(0.3)]);
    const embedding = await createTicketEmbedder(model, "embed-test").embedText("login bug");
    assert.deepEqual(embedding, vector(0.3));
    assert.deepEqual(model.doEmbedCalls[0]!.values, ["login bug"]);
    assert.equal(model.doEmbedCalls[0]!.dimensions, EMBEDDING_DIMENSIONS);
  });

  test("cuts long text and rejects vectors of the wrong size", async () => {
    const model = mockEmbeddingModel([[0.1, 0.2]]);
    await assert.rejects(
      createTicketEmbedder(model, "embed-test").embedText("x".repeat(20_000)),
      /embed-test.*1536/s,
    );
    assert.equal(model.doEmbedCalls[0]!.values[0]!.length, MAX_EMBEDDING_INPUT_LENGTH);
  });
});

describe("ticketEmbedderFromEnv", () => {
  const realFetch = globalThis.fetch;
  let requests: Request[];

  beforeEach(() => {
    requests = [];
    globalThis.fetch = async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({ error: { message: "stubbed" } }, { status: 400 });
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("is undefined without OPENAI_API_KEY", () => {
    assert.equal(ticketEmbedderFromEnv({}), undefined);
    assert.equal(ticketEmbedderFromEnv({ OPENAI_API_KEY: "  " }), undefined);
  });

  test("uses text-embedding-3-small unless OPENAI_EMBEDDING_MODEL is set", () => {
    assert.equal(DEFAULT_EMBEDDING_MODEL, "text-embedding-3-small");
    assert.equal(ticketEmbedderFromEnv({ OPENAI_API_KEY: "k" })?.model, DEFAULT_EMBEDDING_MODEL);
    assert.equal(
      ticketEmbedderFromEnv({ OPENAI_API_KEY: "k", OPENAI_EMBEDDING_MODEL: "embed-other" })?.model,
      "embed-other",
    );
  });

  test("calls the OpenAI embeddings endpoint with the model and dimensions", async () => {
    const embedder = ticketEmbedderFromEnv({
      OPENAI_API_KEY: "sk-test",
      OPENAI_BASE_URL: "https://llm.example.com/v1",
    });

    await assert.rejects(embedder!.embed([ticket]));
    const [request] = requests;
    assert.ok(request);
    assert.equal(request.url, "https://llm.example.com/v1/embeddings");
    assert.equal(request.headers.get("authorization"), "Bearer sk-test");
    const body = (await request.json()) as { model?: string; dimensions?: number };
    assert.equal(body.model, "text-embedding-3-small");
    assert.equal(body.dimensions, EMBEDDING_DIMENSIONS);
  });
});
