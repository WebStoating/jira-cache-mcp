import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import {
  createRelatedTicketExtractor,
  DEFAULT_OPENAI_MODEL,
  MAX_AI_INPUT_LENGTH,
  relatedTicketExtractorFromEnv,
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
