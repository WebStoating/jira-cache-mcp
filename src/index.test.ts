import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));

test("prints hello world", () => {
  const output = execFileSync(process.execPath, [entry], { encoding: "utf8" });
  assert.equal(output, "Hello, world!\n");
});
