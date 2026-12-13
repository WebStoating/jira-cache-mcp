import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createJiraClient, describeJiraError, TICKET_FIELDS, toTicket } from "./jira.ts";

const profile = {
  name: "default",
  url: "https://acme.atlassian.net",
  email: "me@example.com",
  token: "secret-token",
};

describe("toTicket", () => {
  test("reads ID, type, status, summary, description and labels", () => {
    const ticket = toTicket({
      key: "PROJ-1",
      fields: {
        summary: "Fix login",
        issuetype: { id: "1", name: "Bug" },
        status: { id: "3", name: "In Progress" },
        description: {
          type: "doc",
          version: 1,
          content: [{ type: "paragraph", content: [{ type: "text", text: "Steps to reproduce" }] }],
        },
        labels: ["auth", "web"],
        issuelinks: [
          {
            id: "10",
            type: { id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" },
            outwardIssue: { id: "7", key: "PROJ-7", fields: { summary: "Other" } },
          },
          {
            id: "11",
            type: { id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" },
            inwardIssue: { id: "3", key: "PROJ-3" },
          },
        ],
      },
    });

    assert.deepEqual(ticket, {
      key: "PROJ-1",
      type: "Bug",
      status: "In Progress",
      summary: "Fix login",
      description: "Steps to reproduce",
      labels: ["auth", "web"],
      related: [
        { key: "PROJ-7", type: "Blocks", direction: "outbound", relation: "blocks" },
        { key: "PROJ-3", type: "Blocks", direction: "inbound", relation: "is blocked by" },
      ],
    });
  });

  test("skips malformed issue links", () => {
    const ticket = toTicket({
      key: "A-1",
      fields: {
        issuelinks: [null, "x", { type: { name: "Blocks" } }, { inwardIssue: { key: "B-2" } }],
      },
    });
    assert.deepEqual(ticket.related, [
      { key: "B-2", type: "", direction: "inbound", relation: "" },
    ]);
  });

  test("uses empty values for missing fields", () => {
    assert.deepEqual(toTicket({ key: "A-1", fields: { description: null } }), {
      key: "A-1",
      type: "",
      status: "",
      summary: "",
      description: "",
      labels: [],
      related: [],
    });
  });
});

const page = (keys: string[], nextPageToken?: string) => ({
  issues: keys.map((key, i) => ({
    id: String(i),
    key,
    fields: { summary: `Title ${key}`, issuetype: { name: "Task" }, status: { name: "Open" } },
  })),
  nextPageToken,
  isLast: !nextPageToken,
});

describe("createJiraClient", () => {
  const realFetch = globalThis.fetch;
  let requests: Request[];
  let pages: unknown[];

  beforeEach(() => {
    requests = [];
    pages = [];
    globalThis.fetch = async (input, init) => {
      requests.push(new Request(input, init));
      const body = pages.shift();
      if (body instanceof Response) return body;
      return Response.json(body);
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("searches with JQL, basic auth and only the fields it shows", async () => {
    pages.push(page(["PROJ-1"]));
    const issues = await createJiraClient(profile).searchIssues({
      jql: "project = PROJ",
      limit: 10,
    });

    assert.deepEqual(issues, [
      {
        key: "PROJ-1",
        type: "Task",
        status: "Open",
        summary: "Title PROJ-1",
        description: "",
        labels: [],
        related: [],
      },
    ]);
    const [request] = requests;
    assert.ok(request);
    const url = new URL(request.url);
    assert.equal(url.origin + url.pathname, "https://acme.atlassian.net/rest/api/3/search/jql");
    assert.equal(url.searchParams.get("jql"), "project = PROJ");
    assert.equal(url.searchParams.get("maxResults"), "10");
    assert.equal(url.searchParams.getAll("fields").join(","), TICKET_FIELDS.join(","));
    assert.equal(url.searchParams.has("expand"), false);
    assert.equal(
      request.headers.get("authorization"),
      `Basic ${Buffer.from("me@example.com:secret-token").toString("base64")}`,
    );
  });

  test("follows nextPageToken until the limit is reached", async () => {
    pages.push(page(["A-1", "A-2"], "token-2"), page(["A-3", "A-4"], "token-3"));
    const issues = await createJiraClient(profile).searchIssues({ jql: "x", limit: 3 });

    assert.deepEqual(
      issues.map((i) => i.key),
      ["A-1", "A-2", "A-3"],
    );
    assert.equal(requests.length, 2);
    assert.equal(new URL(requests[1]!.url).searchParams.get("nextPageToken"), "token-2");
    assert.equal(new URL(requests[1]!.url).searchParams.get("maxResults"), "1");
  });

  test("stops on the last page", async () => {
    pages.push(page(["A-1"]));
    const issues = await createJiraClient(profile).searchIssues({ jql: "x", limit: 50 });
    assert.equal(issues.length, 1);
    assert.equal(requests.length, 1);
  });

  test("turns HTTP errors into helpful messages", async () => {
    pages.push(
      Response.json(
        { errorMessages: ["Unauthorized"] },
        { status: 401, statusText: "Unauthorized" },
      ),
    );
    const error = await createJiraClient(profile)
      .searchIssues({ jql: "x", limit: 1 })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    assert.match(describeJiraError(error, profile), /rejected the email or API token.*configure/);
  });
});

test("describeJiraError passes through unknown errors", () => {
  assert.equal(describeJiraError(new Error("boom"), profile), "boom");
});
