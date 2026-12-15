import { readFileSync } from "node:fs";

/**
 * The version in package.json. It sits two levels up from both
 * `src/common/` and the built `dist/common/`.
 */
export function packageVersion(): string {
  const text = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  return (JSON.parse(text) as { version: string }).version;
}
