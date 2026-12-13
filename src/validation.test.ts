import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EmailSchema, parseIssueKey, ProfileNameSchema, promptValidator } from "./validation.ts";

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

  test("promptValidator returns the first error message or undefined", () => {
    const validate = promptValidator(EmailSchema);
    assert.equal(validate("me@example.com"), undefined);
    assert.equal(validate("nope"), "Enter a valid email address");
    assert.equal(validate(undefined), "Enter a valid email address");
  });
});
