import { z } from "zod";

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;

/**
 * Parses a Jira issue key such as `PROJ-123`. Lowercase input is accepted
 * and normalized to uppercase. Throws when the key is invalid, so it can be
 * used directly as a Stricli positional `parse` function.
 */
export function parseIssueKey(input: string): string {
  const key = input.trim().toUpperCase();
  if (!ISSUE_KEY_PATTERN.test(key)) {
    throw new Error(`"${input}" is not a valid Jira ticket ID (expected a key like PROJ-123)`);
  }
  return key;
}

export const DEFAULT_PROFILE_NAME = "default";

/** Sort order of the default `sync` query. */
export const DEFAULT_SYNC_ORDER = "ORDER BY updated DESC";

/**
 * Default JQL for `sync` when the profile has no last sync time. Jira
 * requires a bounded query, so it limits to recently updated tickets. After a
 * sync, `sync` replaces the 180-day window with the last sync time.
 */
export const DEFAULT_SYNC_JQL = `updated >= -180d ${DEFAULT_SYNC_ORDER}`;

/** Largest `--limit` accepted by `sync`. Without `--limit`, `sync` fetches every matching ticket. */
export const MAX_SYNC_LIMIT = 1000;

export const ProfileNameSchema = z
  .string()
  .trim()
  .min(1, "Profile name is required")
  .max(64, "Profile name must be at most 64 characters")
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
    "Profile name may contain only letters, digits, '-' and '_', and must start with a letter or digit",
  );

const SITE_URL_MESSAGE = "Enter your Jira site URL, for example yourcompany.atlassian.net";

/**
 * Jira site URL. Accepts a bare host (`yourcompany.atlassian.net`) or a full
 * URL and normalizes it to `https://host` (no trailing slash). For Jira Cloud
 * (`*.atlassian.net`) any path is dropped, so a pasted board or issue link
 * works; for self-hosted Jira the path (context path such as `/jira`) is kept.
 */
export const SiteUrlSchema = z
  .string()
  .trim()
  .min(1, "Jira site URL is required")
  .transform((value, ctx) => {
    const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`;
    let url: URL;
    try {
      url = new URL(withScheme);
    } catch {
      ctx.addIssue({ code: "custom", message: SITE_URL_MESSAGE });
      return z.NEVER;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      ctx.addIssue({ code: "custom", message: "Jira site URL must use https:// or http://" });
      return z.NEVER;
    }
    if (url.username || url.password) {
      ctx.addIssue({ code: "custom", message: "Don't put credentials in the Jira site URL" });
      return z.NEVER;
    }
    if (!url.hostname.includes(".") && url.hostname !== "localhost") {
      ctx.addIssue({ code: "custom", message: SITE_URL_MESSAGE });
      return z.NEVER;
    }
    if (url.hostname.endsWith(".atlassian.net")) return url.origin;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  });

export const EmailSchema = z.string().trim().pipe(z.email("Enter a valid email address"));

export const ApiTokenSchema = z.string().trim().min(1, "API token is required");

export const ProfileSchema = z.object({
  name: ProfileNameSchema,
  url: SiteUrlSchema,
  email: EmailSchema,
  token: ApiTokenSchema,
  /**
   * When the last full `sync` (one without `--limit`) started, as an ISO 8601
   * UTC timestamp. The next `sync` fetches only tickets updated after it.
   */
  lastSyncedAt: z.iso.datetime().optional(),
});

export type Profile = z.infer<typeof ProfileSchema>;

export const ProfilesFileSchema = z.object({
  profiles: z.array(ProfileSchema).superRefine((profiles, ctx) => {
    const seen = new Set<string>();
    for (const [index, profile] of profiles.entries()) {
      if (seen.has(profile.name)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate profile name "${profile.name}"`,
          path: [index, "name"],
        });
      }
      seen.add(profile.name);
    }
  }),
});

export type ProfilesFile = z.infer<typeof ProfilesFileSchema>;

/**
 * Turns a Zod schema into a clack `validate` function: returns the first
 * issue's message, or `undefined` when the value is valid.
 */
export function promptValidator(
  schema: z.ZodType,
): (value: string | undefined) => string | undefined {
  return (value) => {
    const result = schema.safeParse(value ?? "");
    return result.success ? undefined : result.error.issues[0]?.message;
  };
}

/** Stricli `parse` function for `--profile`. */
export function parseProfileName(input: string): string {
  const result = ProfileNameSchema.safeParse(input);
  if (!result.success) throw new Error(result.error.issues[0]?.message ?? "Invalid profile name");
  return result.data;
}

/** Stricli `parse` function for `--jql`. */
export function parseJql(input: string): string {
  const jql = input.trim();
  if (!jql) throw new Error("JQL must not be empty");
  return jql;
}

/** Stricli `parse` function for `--limit`: a whole number from 1 to MAX_SYNC_LIMIT. */
export function parseLimit(input: string): number {
  const value = Number(input);
  if (!/^\d+$/.test(input.trim()) || value < 1 || value > MAX_SYNC_LIMIT) {
    throw new Error(`Limit must be a whole number from 1 to ${MAX_SYNC_LIMIT}`);
  }
  return value;
}

const invalidDate = () => new Error("Date must be YYYY-MM-DD or an ISO 8601 date-time");

/**
 * Stricli `parse` function for date options: `YYYY-MM-DD` means the start of
 * that day in the local time zone; anything else must be an ISO 8601
 * date-time. Returns ISO 8601 UTC.
 */
export function parseDateTime(input: string): string {
  const text = input.trim();
  const day = /^(\d{4})-(\d{2})-(\d{2})(T.*)?$/.exec(text);
  if (!day) throw invalidDate();
  const [year, month, date] = day.slice(1, 4).map(Number) as [number, number, number];
  // Reject days that don't exist, such as 2026-02-30, instead of rolling over.
  const calendar = new Date(Date.UTC(year, month - 1, date));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== date
  ) {
    throw invalidDate();
  }
  if (!day[4]) return new Date(year, month - 1, date).toISOString();
  const time = Date.parse(text);
  if (Number.isNaN(time)) throw invalidDate();
  return new Date(time).toISOString();
}

/** Stricli `parse` function for `query` filter values such as `--status`: trimmed, not empty. */
export function parseFilterValue(input: string): string {
  const value = input.trim();
  if (!value) throw new Error("Value must not be empty");
  return value;
}
