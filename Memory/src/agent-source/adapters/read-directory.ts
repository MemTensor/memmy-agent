import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { discoverSessionFile } from "./session-file-io.js";

/** A denied or otherwise inconclusive probe must leave the historical error active. */
export async function isConfirmedMissingDirectory(path: string): Promise<boolean> {
  if (!isAbsolute(path)) return false;
  try {
    await stat(path);
    return false;
  } catch (error) {
    return isNodeError(error) && error.code === "ENOENT";
  }
}

export async function readDirectoryIfExists(path: string, root = path, skipPermissionErrors?: boolean): Promise<Dirent[]> {
  if (path !== root) {
    return await discoverSessionFile(path, () => readdir(path, { withFileTypes: true }), root, skipPermissionErrors) ?? [];
  }
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return [];
    }

    throw error;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
