import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  EmailSchema,
  parseIssueKey,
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
