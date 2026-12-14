import { buildCommand } from "@stricli/core";
import type { AppContext } from "../context.ts";
import { loadProfiles, saveProfiles, upsertProfile } from "../services/profiles.ts";
import {
  ApiTokenSchema,
  DEFAULT_PROFILE_NAME,
  EmailSchema,
  ProfileNameSchema,
  promptValidator,
  SiteUrlSchema,
} from "../services/validation.ts";

export const API_TOKEN_URL = "https://id.atlassian.com/manage-profile/security/api-tokens";

/** Exit code used when the user cancels a prompt (same as Ctrl+C in a shell). */
export const CANCELLED_EXIT_CODE = 130;

class Cancelled extends Error {}

async function configure(this: AppContext): Promise<void> {
  const { prompts, profilesPath } = this;

  function answer<T>(value: T | symbol): T {
    if (prompts.isCancel(value)) throw new Cancelled();
    return value as T;
  }

  prompts.intro("Configure Jira connection");
  try {
    const file = await loadProfiles(profilesPath);

    const name = ProfileNameSchema.parse(
      answer(
        await prompts.text({
          message: "Profile name",
          placeholder: DEFAULT_PROFILE_NAME,
          defaultValue: DEFAULT_PROFILE_NAME,
          validate: (value) => (value ? promptValidator(ProfileNameSchema)(value) : undefined),
        }),
      ),
    );

    const existing = file.profiles.find((p) => p.name === name);
    if (existing) {
      const update = answer(
        await prompts.confirm({
          message: `Profile "${name}" already exists. Update it?`,
          initialValue: true,
        }),
      );
      if (!update) throw new Cancelled();
    }

    const url = SiteUrlSchema.parse(
      answer(
        await prompts.text({
          message: "Jira site URL",
          placeholder: "yourcompany.atlassian.net",
          initialValue: existing?.url,
          validate: promptValidator(SiteUrlSchema),
        }),
      ),
    );

    const email = EmailSchema.parse(
      answer(
        await prompts.text({
          message: "Jira email",
          placeholder: "you@example.com",
          initialValue: existing?.email,
          validate: promptValidator(EmailSchema),
        }),
      ),
    );

    prompts.note(`Generate an API token at:\n${API_TOKEN_URL}`, "Jira API token");
    const tokenInput = answer(
      await prompts.password({
        message: existing ? "API token (leave empty to keep the current one)" : "API token",
        validate: (value) =>
          existing && !value ? undefined : promptValidator(ApiTokenSchema)(value),
      }),
    );
    const token = existing && !tokenInput ? existing.token : ApiTokenSchema.parse(tokenInput);

    // The last sync time belongs to the site; a different site needs a full sync.
    const lastSyncedAt = existing?.url === url ? existing.lastSyncedAt : undefined;
    await saveProfiles(
      profilesPath,
      upsertProfile(file, { name, url, email, token, ...(lastSyncedAt && { lastSyncedAt }) }),
    );
    prompts.outro(`Saved profile "${name}" to ${profilesPath}`);
  } catch (error) {
    if (error instanceof Cancelled) {
      prompts.cancel("Configuration cancelled. Nothing was saved.");
      this.process.exitCode = CANCELLED_EXIT_CODE;
      return;
    }
    throw error;
  }
}

export const configureCommand = buildCommand({
  func: configure,
  parameters: {},
  docs: {
    brief: "Set up a Jira connection profile",
    fullDescription: `Asks for a profile name, your Jira site URL, your Jira email and an API token, and saves them to ~/.jira-cache-mcp/profiles.yaml.\nGenerate an API token at ${API_TOKEN_URL}`,
  },
});
