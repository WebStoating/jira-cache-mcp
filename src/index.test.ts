import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));

function cli(...args: string[]) {
  return spawnSync(process.execPath, [entry, ...args], { encoding: "utf8" });
}

// Only help and argument errors: anything else would read the real ~/.jira-cache-mcp.
test("entry point runs a command and exits 0", () => {
  const result = cli("query", "--help");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /jira-cache-mcp query/);
});

test("entry point exits non-zero on errors", () => {
  const result = cli("query", "--id", "bad");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a valid Jira ticket ID/);
});
