import assert from "node:assert/strict";
import { test } from "node:test";
import { parseIssueKey } from "./validation.ts";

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
