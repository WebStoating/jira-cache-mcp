import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ExitCode } from "@stricli/core";
import { runCli } from "./test-support.ts";

const cli = (...argv: string[]) => runCli(argv);

describe("app", () => {
  test("--help lists all commands", async () => {
    const result = await cli("--help");
    assert.equal(result.exitCode, ExitCode.Success);
    for (const command of ["configure", "sync", "query <id>"]) {
      assert.match(result.stdout, new RegExp(`jira-cache-mcp ${command}`));
    }
  });

  test("fails on an unknown command", async () => {
    const result = await cli("nope");
    assert.equal(result.exitCode, ExitCode.UnknownCommand);
  });

  test("fails on an unknown flag", async () => {
    const result = await cli("sync", "--bogus");
    assert.equal(result.exitCode, ExitCode.InvalidArgument);
  });

  test("sync prints a test message", async () => {
    const result = await cli("sync");
    assert.equal(result.exitCode, ExitCode.Success);
    assert.match(result.stdout, /^sync:/);
  });

  describe("query", () => {
    test("accepts a Jira ticket ID and normalizes it", async () => {
      const result = await cli("query", "proj-123");
      assert.equal(result.exitCode, ExitCode.Success);
      assert.match(result.stdout, /PROJ-123/);
    });

    test("requires a ticket ID", async () => {
      const result = await cli("query");
      assert.equal(result.exitCode, ExitCode.InvalidArgument);
      assert.match(result.stderr, /Expected argument for id/);
    });

    test("rejects an invalid ticket ID", async () => {
      const result = await cli("query", "123");
      assert.equal(result.exitCode, ExitCode.InvalidArgument);
      assert.match(result.stderr, /not a valid Jira ticket ID/);
    });

    test("rejects more than one ticket ID", async () => {
      const result = await cli("query", "A-1", "B-2");
      assert.equal(result.exitCode, ExitCode.InvalidArgument);
    });
  });
});
