import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { type Profile, type ProfilesFile, ProfilesFileSchema } from "./validation.ts";

export function defaultProfilesPath(home = homedir()): string {
  return join(home, ".jira-cache-mcp", "profiles.yaml");
}

export class ProfilesFileError extends Error {
  constructor(path: string, reason: string) {
    super(`Invalid profiles file ${path}:\n${reason}`);
    this.name = "ProfilesFileError";
  }
}

/** Reads and validates the profiles file. A missing file means no profiles. */
export async function loadProfiles(path: string): Promise<ProfilesFile> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { profiles: [] };
    }
    throw error;
  }

  let data: unknown;
  try {
    data = parse(contents);
  } catch (error) {
    throw new ProfilesFileError(path, (error as Error).message);
  }

  const result = ProfilesFileSchema.safeParse(data);
  if (!result.success) {
    throw new ProfilesFileError(path, z.prettifyError(result.error));
  }
  return result.data;
}

/**
 * Validates and writes the profiles file. The directory is created with
 * mode 0700 and the file with mode 0600, because it holds API tokens. The
 * file is written to a temporary path first and renamed into place.
 */
export async function saveProfiles(path: string, file: ProfilesFile): Promise<void> {
  const data = ProfilesFileSchema.parse(file);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, stringify(data), { mode: 0o600 });
  await rename(tmp, path);
}

/** Returns a copy of `file` with `profile` added, or replacing the profile with the same name. */
export function upsertProfile(file: ProfilesFile, profile: Profile): ProfilesFile {
  const index = file.profiles.findIndex((p) => p.name === profile.name);
  const profiles = [...file.profiles];
  if (index === -1) {
    profiles.push(profile);
  } else {
    profiles[index] = profile;
  }
  return { profiles };
}
