import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ExitCode } from "@stricli/core";
import { runCli } from "./services/test-support.ts";

const cli = (...argv: string[]) => runCli(argv);

describe("app", () => {
  test("--help lists all commands", async () => {
    const result = await cli("--help");
    assert.equal(result.exitCode, ExitCode.Success);
    for (const command of ["configure", "sync", "query"]) {
      assert.match(result.stdout, new RegExp(`jira-cache-mcp ${command}`));
    }
  });

  test("fails on an unknown command", async () => {
    const result = await cli("nope");
    assert.equal(result.exitCode, ExitCode.UnknownCommand);
  });

  test("fails on an unknown flag", async () => {
    const result = await cli("query", "--bogus");
    assert.equal(result.exitCode, ExitCode.InvalidArgument);
  });
});
