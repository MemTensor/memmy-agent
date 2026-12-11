import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";

export async function readDirectoryIfExists(path: string, signal?: AbortSignal): Promise<Dirent[]> {
  signal?.throwIfAborted();
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    signal?.throwIfAborted();
    if (isNodeError(error) && error.code === "ENOENT") {
      return [];
    }

    throw error;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
