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
