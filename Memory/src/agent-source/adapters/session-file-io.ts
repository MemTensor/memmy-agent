import { isUnavailableSessionFile } from "@memmy/agent-source-core";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { streamConversationWindow } from "./conversation-window.js";
import type { ScanOptions } from "./types.js";

type FileScanOptions = Pick<ScanOptions, "signal" | "sessionFiles"> & { sourceRoot?: string };

export function statSessionFile(path: string, options: FileScanOptions) {
  return inspectSessionFile(path, options, () => stat(path));
}

export async function inspectSessionFile<T>(
  path: string, options: FileScanOptions, inspect: () => Promise<T>
): Promise<T | undefined> {
  options.signal?.throwIfAborted();
  try {
    return await inspect();
  } catch (error) {
    if (!await recordUnavailableSessionFile(path, options, error)) throw error;
    return undefined;
  }
}

async function recordUnavailableSessionFile(path: string, options: FileScanOptions, error: unknown): Promise<boolean> {
  options.signal?.throwIfAborted();
  if (!isUnavailableSessionFile(error, path)) return false;
  // An open reports the target path even if directory traversal failed at the root.
  if (options.sourceRoot) await access(options.sourceRoot, constants.R_OK | constants.X_OK);
  options.signal?.throwIfAborted();
  options.sessionFiles?.failed(path, error);
  return true;
}

/** In a staged scan, an interrupted file can be rolled back after yielding rows. */
export async function* readSessionFile<T extends { conversationId: string; createdAt: string }>(
  path: string, options: ScanOptions & FileScanOptions, input: AsyncIterable<T>, maxMessages?: number,
  replaces?: string
): AsyncGenerator<T> {
  const files = options.sessionFiles;
  const recoveringReplacement = replaces !== undefined && files?.shouldReplay(replaces);
  const replay = recoveringReplacement || files?.shouldReplay(path);
  let complete = false;
  let failure: unknown;
  let emitted = false;
  files?.begin(path, recoveringReplacement ? [replaces] : undefined);
  try {
    const messages = streamConversationWindow(
      input, replay ? undefined : options.since, options.signal, maxMessages, replay || options.fullHistory
    );
    for await (const message of messages) {
      emitted = true;
      yield message;
    }
    options.signal?.throwIfAborted();
    complete = true;
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!isUnavailableSessionFile(error, path) || (!files && emitted)) throw error;
    failure = error;
  } finally {
    // An empty replacement has no evidence that it covers the unread file.
    files?.finish(complete && (!recoveringReplacement || emitted));
  }
  if (failure && !await recordUnavailableSessionFile(path, options, failure)) throw failure;
}
