import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  createJiraClient,
  commentTotal,
  describeJiraError,
  jqlUpdatedSince,
  TICKET_FIELDS,
  toIsoTimestamp,
  toTicket,
} from "./jira.ts";

const profile = {
  name: "default",
  url: "https://acme.atlassian.net",
  email: "me@example.com",
  token: "secret-token",
};

describe("toIsoTimestamp", () => {
  test("converts Jira timestamps to ISO 8601 UTC", () => {
    assert.equal(toIsoTimestamp("2026-12-10T14:23:45.123+0000"), "2026-12-10T14:23:45.123Z");
    assert.equal(toIsoTimestamp("2026-12-10T09:23:45.123-0500"), "2026-12-10T14:23:45.123Z");
  });

  test("accepts Date objects, as jira.js returns them", () => {
    assert.equal(toIsoTimestamp(new Date("2026-12-10T14:23:45.123Z")), "2026-12-10T14:23:45.123Z");
  });

  test("returns an empty string for missing or invalid values", () => {
    for (const value of [undefined, null, "", "not a date", 123, new Date("nope")]) {
      assert.equal(toIsoTimestamp(value), "", String(value));
    }
  });
});

describe("toTicket", () => {
  test("reads ID, type, status, summary, description, labels, assignee and dates", () => {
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
        assignee: { accountId: "u1", displayName: "Bob" },
        created: "2026-12-01T09:00:00.000+0000",
        updated: "2026-12-10T14:23:45.123+0000",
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
      assignee: "Bob",
      created: "2026-12-01T09:00:00.000Z",
      updated: "2026-12-10T14:23:45.123Z",
      related: [
        {
          key: "PROJ-7",
          type: "Blocks",
          direction: "outbound",
          relation: "blocks",
          source: "jira",
        },
        {
          key: "PROJ-3",
          type: "Blocks",
          direction: "inbound",
          relation: "is blocked by",
          source: "jira",
        },
      ],
      comments: [],
    });
  });

  test("reads embedded comments", () => {
    const ticket = toTicket({
      key: "A-1",
      fields: {
        comment: {
          comments: [
            {
              id: "1",
              author: { displayName: "Alice" },
              body: {
                type: "doc",
                version: 1,
                content: [{ type: "paragraph", content: [{ type: "text", text: "Looks good" }] }],
              },
              created: "2026-12-10T14:23:45.123+0000",
            },
            null,
          ],
          total: 2,
        },
      },
    });
    assert.deepEqual(ticket.comments, [
      { author: "Alice", body: "Looks good", created: "2026-12-10T14:23:45.123Z" },
      { author: "", body: "", created: "" },
    ]);
  });

  test("skips malformed issue links", () => {
    const ticket = toTicket({
      key: "A-1",
      fields: {
        issuelinks: [null, "x", { type: { name: "Blocks" } }, { inwardIssue: { key: "B-2" } }],
      },
    });
    assert.deepEqual(ticket.related, [
      { key: "B-2", type: "", direction: "inbound", relation: "", source: "jira" },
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
      assignee: "",
      created: "",
      updated: "",
      related: [],
      comments: [],
    });
  });
});

const adf = (text: string) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

const comment = (n: number) => ({
  id: String(n),
  author: { accountId: "a", displayName: `User ${n}` },
  body: adf(`Comment ${n}`),
  created: `2026-12-1${n % 10}T10:00:00.000+0000`,
});

const page = (keys: string[], nextPageToken?: string) => ({
  issues: keys.map((key, i) => ({
    id: String(i),
    key,
    fields: {
      summary: `Title ${key}`,
      issuetype: { name: "Task" },
      status: { name: "Open" },
      assignee: { accountId: "u1", displayName: "Bob" },
      created: "2026-12-01T09:00:00.000+0000",
      updated: "2026-12-10T14:23:45.123+0000",
    },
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
        assignee: "Bob",
        created: "2026-12-01T09:00:00.000Z",
        updated: "2026-12-10T14:23:45.123Z",
        related: [],
        comments: [],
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

  test("fetches every page when there is no limit", async () => {
    pages.push(page(["A-1"], "token-2"), page(["A-2"], "token-3"), page(["A-3"]));
    const issues = await createJiraClient(profile).searchIssues({ jql: "x", limit: undefined });

    assert.deepEqual(
      issues.map((i) => i.key),
      ["A-1", "A-2", "A-3"],
    );
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.equal(new URL(request.url).searchParams.get("maxResults"), "100");
    }
  });

  test("uses comments embedded in the search result", async () => {
    const result = page(["A-1"]);
    Object.assign(result.issues[0]!.fields, {
      comment: { comments: [comment(1)], maxResults: 1, total: 1, startAt: 0 },
    });
    pages.push(result);

    const [ticket] = await createJiraClient(profile).searchIssues({ jql: "x", limit: 1 });

    assert.deepEqual(ticket?.comments, [
      { author: "User 1", body: "Comment 1", created: "2026-12-11T10:00:00.000Z" },
    ]);
    assert.equal(requests.length, 1);
  });

  test("fetches all comments when the search embeds only some", async () => {
    const result = page(["A-1"]);
    Object.assign(result.issues[0]!.fields, {
      comment: { comments: [comment(1)], maxResults: 1, total: 3, startAt: 0 },
    });
    pages.push(
      result,
      { startAt: 0, maxResults: 2, total: 3, comments: [comment(1), comment(2)] },
      { startAt: 2, maxResults: 2, total: 3, comments: [comment(3)] },
    );

    const [ticket] = await createJiraClient(profile).searchIssues({ jql: "x", limit: 1 });

    assert.deepEqual(
      ticket?.comments.map((c) => [c.author, c.body, c.created]),
      [
        ["User 1", "Comment 1", "2026-12-11T10:00:00.000Z"],
        ["User 2", "Comment 2", "2026-12-12T10:00:00.000Z"],
        ["User 3", "Comment 3", "2026-12-13T10:00:00.000Z"],
      ],
    );
    assert.equal(requests.length, 3);
    const [first, second] = requests.slice(1).map((r) => new URL(r.url));
    assert.equal(first!.pathname, "/rest/api/3/issue/A-1/comment");
    assert.equal(first!.searchParams.get("startAt"), "0");
    assert.equal(first!.searchParams.get("orderBy"), "created");
    assert.equal(second!.searchParams.get("startAt"), "2");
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

test("commentTotal reads the total, or counts embedded comments", () => {
  assert.equal(commentTotal({ comment: { comments: [{}], total: 5 } }), 5);
  assert.equal(commentTotal({ comment: { comments: [{}, {}] } }), 2);
  assert.equal(commentTotal({}), 0);
  assert.equal(commentTotal(undefined), 0);
});

describe("jqlUpdatedSince", () => {
  const now = new Date("2026-12-10T15:00:00.000Z");

  test("adds a relative updated condition with a spare minute, before ORDER BY", () => {
    assert.equal(
      jqlUpdatedSince("updated >= -180d ORDER BY updated DESC", "2026-12-10T14:00:00.000Z", now),
      "(updated >= -180d) AND updated >= -61m ORDER BY updated DESC",
    );
    assert.equal(
      jqlUpdatedSince("project = X or project = Y", "2026-12-10T14:58:30.000Z", now),
      "(project = X or project = Y) AND updated >= -3m",
    );
  });

  test("works with a query that is only an ORDER BY clause", () => {
    assert.equal(
      jqlUpdatedSince("order by key", "2026-12-10T14:59:00.000Z", now),
      "updated >= -2m order by key",
    );
  });

  test("uses at least one minute when the sync time is in the future", () => {
    assert.equal(jqlUpdatedSince("x", "2026-12-10T16:00:00.000Z", now), "(x) AND updated >= -1m");
  });
});

test("describeJiraError passes through unknown errors", () => {
  assert.equal(describeJiraError(new Error("boom"), profile), "boom");
});
