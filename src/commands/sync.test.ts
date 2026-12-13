import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ExitCode } from "@stricli/core";
import type { JiraClientFactory, SearchOptions } from "../jira.ts";
import { saveProfiles } from "../profiles.ts";
import { runCli, tempDir } from "../test-support.ts";
import { DEFAULT_SYNC_JQL, DEFAULT_SYNC_LIMIT, type Profile } from "../validation.ts";

const work: Profile = {
  name: "work",
  url: "https://work.atlassian.net",
  email: "me@work.com",
  token: "t2",
};
const personal: Profile = {
  name: "default",
  url: "https://acme.atlassian.net",
  email: "me@example.com",
  token: "t1",
};

describe("sync", () => {
  let cleanup: () => void;
  let profilesPath: string;
  let calls: { profile: Profile; options: SearchOptions }[];

  const fakeJira =
    (result: () => Promise<unknown>): JiraClientFactory =>
    (profile) => ({
      searchIssues: async (options) => {
        calls.push({ profile, options });
        return (await result()) as never;
      },
    });

  const issues = [
    {
      key: "PROJ-1",
      title: "Fix login",
      fields: [
        { id: "customfield_10020", name: "Sprint" },
        { id: "status", name: "Status" },
        { id: "summary", name: "Summary" },
      ],
    },
    { key: "PROJ-2", title: "Add search", fields: [{ id: "summary", name: "Summary" }] },
  ];

  beforeEach(async () => {
    let dir: string;
    ({ dir, cleanup } = tempDir());
    profilesPath = join(dir, "profiles.yaml");
    calls = [];
    await saveProfiles(profilesPath, { profiles: [personal, work] });
  });
  afterEach(() => cleanup());

  const sync = (argv: string[], jira = fakeJira(async () => issues)) =>
    runCli(["sync", ...argv], { profilesPath, createJiraClient: jira });

  test("uses the default profile, default JQL and limit", async () => {
    const result = await sync([]);

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(calls, [
      { profile: personal, options: { jql: DEFAULT_SYNC_JQL, limit: DEFAULT_SYNC_LIMIT } },
    ]);
  });

  test("shows ticket ID, title and fields", async () => {
    const result = await sync([]);
    const output = result.output.join("\n");

    assert.match(output, /Fetched 2 tickets/);
    assert.match(output, /PROJ-1 {2}Fix login/);
    assert.match(output, /Fields \(3\): Sprint \(customfield_10020\), Status, Summary/);
    assert.match(output, /PROJ-2 {2}Add search/);
    assert.match(output, /Fields \(1\): Summary/);
  });

  test("uses the profile, JQL and limit given as flags", async () => {
    const result = await sync(["--profile", "work", "--jql", "project = X", "--limit", "5"]);

    assert.equal(result.exitCode, ExitCode.Success);
    assert.deepEqual(calls, [{ profile: work, options: { jql: "project = X", limit: 5 } }]);
  });

  test("fails when the profile does not exist", async () => {
    const result = await sync(["--profile", "missing"]);

    assert.equal(result.exitCode, 1);
    assert.equal(calls.length, 0);
    assert.match(
      result.output.join("\n"),
      /Profile "missing" not found. Available profiles: default, work/,
    );
  });

  test("tells the user to run configure when there are no profiles", async () => {
    const result = await runCli(["sync"], {
      profilesPath: join(profilesPath, "..", "none.yaml"),
      createJiraClient: fakeJira(async () => []),
    });

    assert.equal(result.exitCode, 1);
    assert.match(
      result.output.join("\n"),
      /No profiles configured yet. Run "jira-cache-mcp configure"/,
    );
  });

  test("warns when no tickets match", async () => {
    const result = await sync(
      [],
      fakeJira(async () => []),
    );

    assert.equal(result.exitCode, ExitCode.Success);
    assert.match(result.output.join("\n"), /No tickets match/);
  });

  test("reports Jira errors", async () => {
    const result = await sync(
      [],
      fakeJira(async () => {
        throw new Error("connection reset");
      }),
    );

    assert.equal(result.exitCode, 1);
    assert.match(result.output.join("\n"), /spinner error: Fetching tickets failed/);
    assert.match(result.output.join("\n"), /connection reset/);
  });

  test("rejects invalid flag values", async () => {
    for (const argv of [
      ["--profile", "bad name"],
      ["--limit", "0"],
      ["--limit", "abc"],
      ["--jql", " "],
    ]) {
      const result = await sync(argv);
      assert.equal(result.exitCode, ExitCode.InvalidArgument, argv.join(" "));
    }
    assert.equal(calls.length, 0);
  });
});
