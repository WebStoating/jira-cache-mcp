const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;

/**
 * Parses a Jira issue key such as `PROJ-123`. Lowercase input is accepted
 * and normalized to uppercase. Returns `undefined` when the key is invalid.
 */
export function parseIssueKey(input: string): string | undefined {
  const key = input.trim().toUpperCase();
  return ISSUE_KEY_PATTERN.test(key) ? key : undefined;
}
