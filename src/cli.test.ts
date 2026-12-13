import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { run, USAGE } from "./cli.ts";
import type { Io } from "./io.ts";

function capture(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (m) => out.push(m), err: (m) => err.push(m) };
  const code = run(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("cli", () => {
  test("prints usage and fails without a command", () => {
    const result = capture([]);
    assert.equal(result.code, 1);
    assert.equal(result.err, USAGE);
  });

  test("prints usage with --help", () => {
    const result = capture(["--help"]);
    assert.equal(result.code, 0);
    assert.equal(result.out, USAGE);
  });

  test("fails on an unknown command", () => {
    const result = capture(["nope"]);
    assert.equal(result.code, 1);
    assert.match(result.err, /Unknown command: nope/);
  });

  test("fails on an unknown option", () => {
    assert.equal(capture(["sync", "--bogus"]).code, 1);
  });

  test("configure prints a test message", () => {
    const result = capture(["configure"]);
    assert.equal(result.code, 0);
    assert.match(result.out, /^configure:/);
  });

  test("sync prints a test message", () => {
    const result = capture(["sync"]);
    assert.equal(result.code, 0);
    assert.match(result.out, /^sync:/);
  });

  describe("query", () => {
    test("accepts a Jira ticket ID", () => {
      const result = capture(["query", "proj-123"]);
      assert.equal(result.code, 0);
      assert.match(result.out, /PROJ-123/);
    });

    test("requires a ticket ID", () => {
      const result = capture(["query"]);
      assert.equal(result.code, 1);
      assert.match(result.err, /missing Jira ticket ID/);
    });

    test("rejects an invalid ticket ID", () => {
      const result = capture(["query", "123"]);
      assert.equal(result.code, 1);
      assert.match(result.err, /not a valid Jira ticket ID/);
    });

    test("rejects more than one ticket ID", () => {
      assert.equal(capture(["query", "A-1", "B-2"]).code, 1);
    });
  });
});
