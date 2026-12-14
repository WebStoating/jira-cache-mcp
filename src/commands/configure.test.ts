import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ExitCode } from "@stricli/core";
import { parse } from "yaml";
import { loadProfiles, saveProfiles } from "../services/profiles.ts";
import { type Answer, CANCEL, runCli, tempDir } from "../services/test-support.ts";
import { API_TOKEN_URL, CANCELLED_EXIT_CODE } from "./configure.ts";

describe("configure", () => {
  let dir: string;
  let cleanup: () => void;
  let profilesPath: string;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
    profilesPath = join(dir, ".jira-cache-mcp", "profiles.yaml");
  });
  afterEach(() => cleanup());

  const configure = (...answers: Answer[]) => runCli(["configure"], { answers, profilesPath });

  test("creates the profiles file with the default profile", async () => {
    const result = await configure("", "acme.atlassian.net", "me@example.com", "secret-token");

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(result.messages, ["Profile name", "Jira site URL", "Jira email", "API token"]);
    assert.ok(result.output.some((line) => line.includes(API_TOKEN_URL)));
    assert.deepEqual(parse(readFileSync(profilesPath, "utf8")), {
      profiles: [
        {
          name: "default",
          url: "https://acme.atlassian.net",
          email: "me@example.com",
          token: "secret-token",
        },
      ],
    });
  });

  test("restricts file permissions because the file holds API tokens", async () => {
    await configure("", "acme.atlassian.net", "me@example.com", "secret-token");
    assert.equal(statSync(profilesPath).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, ".jira-cache-mcp")).mode & 0o777, 0o700);
  });

  test("adds a named profile next to existing ones", async () => {
    await configure("", "acme.atlassian.net", "me@example.com", "token-1");
    await configure("work", "acme.atlassian.net", "me@work.com", "token-2");

    const file = await loadProfiles(profilesPath);
    assert.deepEqual(
      file.profiles.map((p) => p.name),
      ["default", "work"],
    );
  });

  test("updates an existing profile after confirmation", async () => {
    await configure("work", "acme.atlassian.net", "old@work.com", "old-token");
    const result = await configure("work", true, "acme.atlassian.net", "new@work.com", "new-token");

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual((await loadProfiles(profilesPath)).profiles, [
      {
        name: "work",
        url: "https://acme.atlassian.net",
        email: "new@work.com",
        token: "new-token",
      },
    ]);
  });

  test("keeps the last sync time unless the site URL changes", async () => {
    const lastSyncedAt = "2026-12-10T14:00:00.000Z";
    const existing = {
      name: "work",
      url: "https://acme.atlassian.net",
      email: "me@work.com",
      token: "t",
      lastSyncedAt,
    };
    await saveProfiles(profilesPath, { profiles: [existing] });

    await configure("work", true, "acme.atlassian.net", "new@work.com", "");
    assert.equal((await loadProfiles(profilesPath)).profiles[0]?.lastSyncedAt, lastSyncedAt);

    await configure("work", true, "other.atlassian.net", "new@work.com", "");
    const [updated] = (await loadProfiles(profilesPath)).profiles;
    assert.ok(updated && !("lastSyncedAt" in updated));
  });

  test("keeps the current token when the token prompt is left empty", async () => {
    await configure("work", "acme.atlassian.net", "old@work.com", "old-token");
    await configure("work", true, "acme.atlassian.net", "new@work.com", "");

    assert.deepEqual((await loadProfiles(profilesPath)).profiles, [
      {
        name: "work",
        url: "https://acme.atlassian.net",
        email: "new@work.com",
        token: "old-token",
      },
    ]);
  });

  test("does not change an existing profile when the update is declined", async () => {
    await configure("work", "acme.atlassian.net", "old@work.com", "old-token");
    const result = await configure("work", false);

    assert.equal(result.exitCode, CANCELLED_EXIT_CODE);
    assert.deepEqual((await loadProfiles(profilesPath)).profiles, [
      {
        name: "work",
        url: "https://acme.atlassian.net",
        email: "old@work.com",
        token: "old-token",
      },
    ]);
  });

  test("saves nothing when cancelled", async () => {
    const result = await configure("", "acme.atlassian.net", "me@example.com", CANCEL);

    assert.equal(result.exitCode, CANCELLED_EXIT_CODE);
    assert.throws(() => statSync(profilesPath), { code: "ENOENT" });
  });

  test("rejects invalid input in the prompts", async () => {
    for (const answers of [
      ["bad name!"],
      ["", "not a url"],
      ["", "acme.atlassian.net", "not-an-email"],
      ["", "acme.atlassian.net", "me@example.com", ""],
    ]) {
      const result = await configure(...answers);
      assert.notEqual(result.exitCode, ExitCode.Success, answers.join(", "));
      assert.match(result.stderr, /failed validation/);
      assert.throws(() => statSync(profilesPath), { code: "ENOENT" });
    }
  });

  test("fails without overwriting an invalid profiles file", async () => {
    await saveProfiles(profilesPath, { profiles: [] });
    writeFileSync(profilesPath, "profiles:\n  - name: x\n");

    const result = await configure("", "acme.atlassian.net", "me@example.com", "secret-token");

    assert.notEqual(result.exitCode, ExitCode.Success);
    assert.match(result.stderr, /Invalid profiles file/);
    assert.equal(readFileSync(profilesPath, "utf8"), "profiles:\n  - name: x\n");
  });
});
