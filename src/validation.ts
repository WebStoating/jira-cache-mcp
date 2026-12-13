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

export const ProfileNameSchema = z
  .string()
  .trim()
  .min(1, "Profile name is required")
  .max(64, "Profile name must be at most 64 characters")
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
    "Profile name may contain only letters, digits, '-' and '_', and must start with a letter or digit",
  );

export const EmailSchema = z.string().trim().pipe(z.email("Enter a valid email address"));

export const ApiTokenSchema = z.string().trim().min(1, "API token is required");

export const ProfileSchema = z.object({
  name: ProfileNameSchema,
  email: EmailSchema,
  token: ApiTokenSchema,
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
