import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));

function cli(...args: string[]) {
  return spawnSync(process.execPath, [entry, ...args], { encoding: "utf8" });
}

test("entry point runs a command and exits 0", () => {
  const result = cli("query", "PROJ-1");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /PROJ-1/);
});

test("entry point exits 1 on errors", () => {
  const result = cli("query", "bad");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not a valid Jira ticket ID/);
});
