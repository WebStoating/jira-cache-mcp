import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  defaultProfilesPath,
  loadProfiles,
  ProfilesFileError,
  saveProfiles,
  upsertProfile,
} from "./profiles.ts";
import { tempDir } from "./test-support.ts";

const alice = {
  name: "default",
  url: "https://acme.atlassian.net",
  email: "alice@example.com",
  token: "t1",
};
const bob = {
  name: "work",
  url: "https://jira.example.com/jira",
  email: "bob@example.com",
  token: "t2",
};

describe("profiles", () => {
  let dir: string;
  let cleanup: () => void;
  let path: string;

  beforeEach(() => {
    ({ dir, cleanup } = tempDir());
    path = join(dir, "nested", "profiles.yaml");
  });
  afterEach(() => cleanup());

  test("defaultProfilesPath is ~/.jira-cache-mcp/profiles.yaml", () => {
    assert.equal(defaultProfilesPath("/home/me"), "/home/me/.jira-cache-mcp/profiles.yaml");
  });

  test("a missing file means no profiles", async () => {
    assert.deepEqual(await loadProfiles(path), { profiles: [] });
  });

  test("saves and loads profiles", async () => {
    await saveProfiles(path, { profiles: [alice, bob] });
    assert.deepEqual(await loadProfiles(path), { profiles: [alice, bob] });
  });

  test("refuses to save invalid profiles", async () => {
    await assert.rejects(saveProfiles(path, { profiles: [{ ...alice, email: "nope" }] }));
  });

  for (const [label, contents] of [
    ["malformed YAML", "profiles: [unclosed"],
    ["a missing profiles list", "other: 1\n"],
    ["a profile missing fields", "profiles:\n  - name: default\n"],
    ["a missing site URL", "profiles:\n  - {name: a, email: a@b.co, token: t}\n"],
    [
      "an invalid site URL",
      "profiles:\n  - {name: a, url: 'ftp://x.com', email: a@b.co, token: t}\n",
    ],
    [
      "an invalid email",
      "profiles:\n  - {name: a, url: acme.atlassian.net, email: nope, token: t}\n",
    ],
    [
      "an invalid last sync time",
      "profiles:\n  - {name: a, url: acme.atlassian.net, email: a@b.co, token: t, lastSyncedAt: yesterday}\n",
    ],
    [
      "duplicate profile names",
      "profiles:\n  - {name: a, url: acme.atlassian.net, email: a@b.co, token: t}\n  - {name: a, url: acme.atlassian.net, email: c@d.co, token: u}\n",
    ],
  ] as const) {
    test(`rejects a file with ${label}`, async () => {
      writeFileSync(join(dir, "bad.yaml"), contents);
      await assert.rejects(loadProfiles(join(dir, "bad.yaml")), ProfilesFileError);
    });
  }

  test("upsertProfile adds new and replaces existing profiles", () => {
    const added = upsertProfile({ profiles: [alice] }, bob);
    assert.deepEqual(added.profiles, [alice, bob]);

    const replaced = upsertProfile(added, { ...alice, token: "new" });
    assert.deepEqual(replaced.profiles, [{ ...alice, token: "new" }, bob]);
  });
});
