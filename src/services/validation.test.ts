import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  EmailSchema,
  parseDateTime,
  parseFilterValue,
  parseIssueKey,
  parseJql,
  parseLimit,
  parseProfileName,
  ProfileNameSchema,
  promptValidator,
  SiteUrlSchema,
} from "./validation.ts";

test("accepts valid Jira issue keys", () => {
  assert.equal(parseIssueKey("PROJ-123"), "PROJ-123");
  assert.equal(parseIssueKey("AB2_X-1"), "AB2_X-1");
});

test("normalizes case and whitespace", () => {
  assert.equal(parseIssueKey(" proj-42 "), "PROJ-42");
});

test("rejects invalid keys", () => {
  for (const input of [
    "",
    "123",
    "PROJ",
    "PROJ-",
    "-123",
    "PROJ-0",
    "PROJ-01",
    "1PROJ-5",
    "PROJ-12a",
    "PR OJ-1",
  ]) {
    assert.throws(() => parseIssueKey(input), /not a valid Jira ticket ID/, input);
  }
});

describe("profile schemas", () => {
  test("profile names", () => {
    for (const ok of ["default", "work", "My_Team-2", "a"]) {
      assert.equal(ProfileNameSchema.safeParse(ok).success, true, ok);
    }
    for (const bad of ["", " ", "-x", "has space", "a/b", "x".repeat(65)]) {
      assert.equal(ProfileNameSchema.safeParse(bad).success, false, bad);
    }
  });

  test("emails are trimmed and validated", () => {
    assert.equal(EmailSchema.parse(" me@example.com "), "me@example.com");
    assert.equal(EmailSchema.safeParse("me@").success, false);
  });

  test("site URLs are normalized", () => {
    for (const [input, expected] of [
      ["acme.atlassian.net", "https://acme.atlassian.net"],
      [" https://acme.atlassian.net/ ", "https://acme.atlassian.net"],
      ["HTTPS://ACME.atlassian.net", "https://acme.atlassian.net"],
      [
        "https://acme.atlassian.net/jira/software/projects/ABC/boards/1",
        "https://acme.atlassian.net",
      ],
      ["https://acme.atlassian.net/browse/ABC-1?focus=1#x", "https://acme.atlassian.net"],
      ["jira.example.com", "https://jira.example.com"],
      ["https://jira.example.com/jira/", "https://jira.example.com/jira"],
      ["http://jira.internal:8080", "http://jira.internal:8080"],
      ["http://localhost:8080", "http://localhost:8080"],
    ]) {
      assert.equal(SiteUrlSchema.parse(input), expected, input);
    }
  });

  test("invalid site URLs are rejected", () => {
    for (const bad of [
      "",
      "acme",
      "not a url",
      "ftp://acme.atlassian.net",
      "https://me:pw@acme.atlassian.net",
    ]) {
      assert.equal(SiteUrlSchema.safeParse(bad).success, false, bad);
    }
  });

  test("promptValidator returns the first error message or undefined", () => {
    const validate = promptValidator(EmailSchema);
    assert.equal(validate("me@example.com"), undefined);
    assert.equal(validate("nope"), "Enter a valid email address");
    assert.equal(validate(undefined), "Enter a valid email address");
  });
});

describe("sync flag parsers", () => {
  test("parseLimit accepts whole numbers from 1 to 1000", () => {
    assert.equal(parseLimit("1"), 1);
    assert.equal(parseLimit("1000"), 1000);
    for (const bad of ["0", "1001", "-1", "1.5", "abc", ""]) {
      assert.throws(() => parseLimit(bad), /whole number/, bad);
    }
  });

  test("parseJql trims and rejects empty queries", () => {
    assert.equal(parseJql(" project = X "), "project = X");
    assert.throws(() => parseJql("  "), /must not be empty/);
  });

  test("parseProfileName validates profile names", () => {
    assert.equal(parseProfileName("work"), "work");
    assert.throws(() => parseProfileName("bad name"));
  });
});

describe("parseDateTime", () => {
  test("reads YYYY-MM-DD as the start of that day in local time", () => {
    assert.equal(parseDateTime("2026-12-05"), new Date(2026, 11, 5).toISOString());
  });

  test("reads ISO 8601 date-times as UTC", () => {
    assert.equal(parseDateTime("2026-12-05T10:00:00Z"), "2026-12-05T10:00:00.000Z");
    assert.equal(parseDateTime(" 2026-12-05T10:00:00+01:00 "), "2026-12-05T09:00:00.000Z");
  });

  test("rejects anything else", () => {
    for (const input of [
      "",
      "12/05/2026x",
      "2026-13-40",
      "2026-02-30",
      "2026-02-30T10:00:00Z",
      "2026-04-31T00:00:00+02:00",
      "yesterday",
    ]) {
      assert.throws(() => parseDateTime(input), /YYYY-MM-DD or an ISO 8601 date-time/, input);
    }
  });
});

describe("parseFilterValue", () => {
  test("trims the value and rejects empty ones", () => {
    assert.equal(parseFilterValue("  In Progress "), "In Progress");
    assert.throws(() => parseFilterValue("  "), /must not be empty/);
  });
});
