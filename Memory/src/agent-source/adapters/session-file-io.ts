import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { access } from "node:fs/promises";

interface SessionFileStaging {
  begin(): void;
  finish(keep: boolean): void;
  unavailable(error: NodeJS.ErrnoException): void;
}

const sessionFileStaging = new AsyncLocalStorage<SessionFileStaging>();

export function withSessionFileStaging<T>(staging: SessionFileStaging, run: () => Promise<T>): Promise<T> {
  return sessionFileStaging.run(staging, run);
}

export function isUnavailableSessionFile(error: unknown, filename: string, skipPermissionErrors = sessionFileStaging.getStore() !== undefined): error is NodeJS.ErrnoException {
  if (!(error instanceof Error)) return false;
  const { code, path } = error as NodeJS.ErrnoException;
  return path === filename && (code === "ENOENT" || (skipPermissionErrors && (code === "EACCES" || code === "EPERM")));
}

async function unavailable(error: NodeJS.ErrnoException, sourceRoot: string) {
  // An open can report the file path even when its root lost access.
  if (error.code !== "ENOENT") await access(sourceRoot, constants.R_OK | constants.X_OK);
  sessionFileStaging.getStore()?.unavailable(error);
}

export async function discoverSessionFile<T>(filename: string, inspect: () => Promise<T>, sourceRoot: string, skipPermissionErrors?: boolean): Promise<T | undefined> {
  try {
    return await inspect();
  } catch (error) {
    if (!isUnavailableSessionFile(error, filename, skipPermissionErrors)) throw error;
    await unavailable(error, sourceRoot);
    return undefined;
  }
}

export async function* readSessionFile<T>(filename: string, read: AsyncIterable<T>, sourceRoot: string, skipPermissionErrors?: boolean): AsyncIterable<T> {
  const staging = sessionFileStaging.getStore();
  let completed = false;
  let emitted = false;
  staging?.begin();
  try {
    for await (const message of read) {
      emitted = true;
      yield message;
    }
    completed = true;
  } catch (error) {
    if (!isUnavailableSessionFile(error, filename, skipPermissionErrors) || (!staging && emitted)) throw error;
    await unavailable(error, sourceRoot);
  } finally {
    staging?.finish(completed);
  }
}
