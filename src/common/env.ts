/**
 * Loads environment variables from a `.env` file (dotenv format) into
 * `process.env`, using Node's built-in `process.loadEnvFile`.
 *
 * Variables that are already set in the environment take precedence over the
 * file. A missing file is not an error: returns `false` in that case.
 */
export function loadEnv(path = ".env"): boolean {
  try {
    process.loadEnvFile(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
