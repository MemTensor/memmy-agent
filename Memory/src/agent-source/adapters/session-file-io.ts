import { isUnavailableSessionFile } from "@memmy/agent-source-core";
import { stat } from "node:fs/promises";
import { streamConversationWindow } from "./conversation-window.js";
import type { ScanOptions } from "./types.js";

type FileScanOptions = Pick<ScanOptions, "signal" | "sessionFiles">;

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
    options.signal?.throwIfAborted();
    if (!isUnavailableSessionFile(error, path)) throw error;
    options.sessionFiles?.failed(path, error);
    return undefined;
  }
}

/** In a staged scan, an interrupted file can be rolled back after yielding rows. */
export async function* readSessionFile<T extends { conversationId: string; createdAt: string }>(
  path: string, options: ScanOptions, input: AsyncIterable<T>, maxMessages?: number
): AsyncGenerator<T> {
  const files = options.sessionFiles;
  const replay = files?.shouldReplay(path);
  let complete = false;
  let failure: Error | undefined;
  let emitted = false;
  files?.begin(path);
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
    files?.finish(complete);
  }
  if (failure) files?.failed(path, failure);
}
