import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { loadEnv } from "./env.ts";

const dir = mkdtempSync(join(tmpdir(), "jira-cache-mcp-env-"));
const NAMES = ["TEST_ENV_FROM_FILE", "TEST_ENV_PRESET", "TEST_ENV_QUOTED"];

afterEach(() => {
  for (const name of NAMES) delete process.env[name];
});
after(() => rmSync(dir, { recursive: true, force: true }));

function envFile(contents: string): string {
  const path = join(dir, `${Math.random().toString(36).slice(2)}.env`);
  writeFileSync(path, contents);
  return path;
}

test("loads variables from the file", () => {
  const path = envFile('TEST_ENV_FROM_FILE=hello\n# comment\nTEST_ENV_QUOTED="a # b"\n');
  assert.equal(loadEnv(path), true);
  assert.equal(process.env.TEST_ENV_FROM_FILE, "hello");
  assert.equal(process.env.TEST_ENV_QUOTED, "a # b");
});

test("does not override variables already set", () => {
  process.env.TEST_ENV_PRESET = "from-shell";
  loadEnv(envFile("TEST_ENV_PRESET=from-file\n"));
  assert.equal(process.env.TEST_ENV_PRESET, "from-shell");
});

test("returns false when the file is missing", () => {
  assert.equal(loadEnv(join(dir, "missing.env")), false);
});
