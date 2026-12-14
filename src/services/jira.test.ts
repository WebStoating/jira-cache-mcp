import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  createJiraClient,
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
      updated: "2026-12-10T14:23:45.123Z",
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
      updated: "",
      related: [],
    });
  });
});

const page = (keys: string[], nextPageToken?: string) => ({
  issues: keys.map((key, i) => ({
    id: String(i),
    key,
    fields: {
      summary: `Title ${key}`,
      issuetype: { name: "Task" },
      status: { name: "Open" },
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
        updated: "2026-12-10T14:23:45.123Z",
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
