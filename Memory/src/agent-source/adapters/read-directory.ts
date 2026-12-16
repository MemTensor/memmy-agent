import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { discoverSessionFile } from "./session-file-io.js";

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
