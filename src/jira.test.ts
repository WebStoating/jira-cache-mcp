import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createJiraClient, describeJiraError, toIssueSummary } from "./jira.ts";

const profile = {
  name: "default",
  url: "https://acme.atlassian.net",
  email: "me@example.com",
  token: "secret-token",
};

describe("toIssueSummary", () => {
  test("keeps fields that have a value and uses display names", () => {
    const summary = toIssueSummary(
      {
        key: "PROJ-1",
        fields: {
          summary: "Fix login",
          status: { name: "Open" },
          customfield_10020: [{ id: 1 }],
          assignee: null,
          description: "",
          labels: [],
          priority: undefined,
        },
      },
      { summary: "Summary", status: "Status", customfield_10020: "Sprint" },
    );

    assert.deepEqual(summary, {
      key: "PROJ-1",
      title: "Fix login",
      fields: [
        { id: "customfield_10020", name: "Sprint" },
        { id: "status", name: "Status" },
        { id: "summary", name: "Summary" },
      ],
    });
  });

  test("falls back to field IDs and an empty title", () => {
    assert.deepEqual(toIssueSummary({ key: "A-1", fields: { foo: 1 } }), {
      key: "A-1",
      title: "",
      fields: [{ id: "foo", name: "foo" }],
    });
  });
});

const page = (keys: string[], nextPageToken?: string) => ({
  issues: keys.map((key, i) => ({ id: String(i), key, fields: { summary: `Title ${key}` } })),
  names: { summary: "Summary" },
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

  test("searches with JQL, basic auth, all fields and field names", async () => {
    pages.push(page(["PROJ-1"]));
    const issues = await createJiraClient(profile).searchIssues({
      jql: "project = PROJ",
      limit: 10,
    });

    assert.deepEqual(issues, [
      { key: "PROJ-1", title: "Title PROJ-1", fields: [{ id: "summary", name: "Summary" }] },
    ]);
    const [request] = requests;
    assert.ok(request);
    const url = new URL(request.url);
    assert.equal(url.origin + url.pathname, "https://acme.atlassian.net/rest/api/3/search/jql");
    assert.equal(url.searchParams.get("jql"), "project = PROJ");
    assert.equal(url.searchParams.get("maxResults"), "10");
    assert.equal(url.searchParams.get("fields"), "*all");
    assert.equal(url.searchParams.get("expand"), "names");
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
