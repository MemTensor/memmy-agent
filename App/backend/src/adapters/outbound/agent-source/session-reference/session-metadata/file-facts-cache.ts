/**
 * The cache behind list scans: neither opening the picker once nor the once-a-minute sync has to read the same
 * batch of files from the start again.
 *
 * <p>Every field the list needs (title, last question, directory, last activity time) comes out of the body of
 * the session file, and session files are only ever appended to. The cache records the conclusions it computed
 * per file together with the size and mtime read up to: an unchanged file is used as it stands, a longer one only
 * reads the newly appended stretch, and only a shrunk or rewritten file is read again. Claude Code history on
 * this machine totals 760MB and a full read takes about 3 seconds; once the cache hits it is a few stats.</p>
 *
 * <p>Titles need a cache of their own: Claude Code and WorkBuddy write the title into a record at the end of the
 * session file, reading it means scrolling up to 1MB, and like the body conclusion it can only change when the
 * file changes.</p>
 *
 * <p>In memory only, gone on restart: re-reading costs the same as it does now, nothing needs to be written to
 * disk, and a stale conclusion on disk can never disagree with the real files on this machine.</p>
 */
import { resolve } from "node:path";
import type { FileFacts } from "./jsonl-facts.js";

/** The facts read from one file, together with the file state they belong to. */
export interface FileFactsEntry {
  /** Byte offset where the facts read so far end; the next read continues from here. */
  offset: number;
  size: number;
  mtimeMs: number;
  facts: FileFacts;
}

/** The title read from one file, together with the file state it belongs to. */
export interface FileTitleEntry {
  size: number;
  mtimeMs: number;
  title: string | null;
}

export interface FileFactsCache {
  get(filePath: string): FileFactsEntry | undefined;
  set(filePath: string, entry: FileFactsEntry): void;
  /** Invalidates one entry by hand (the file shrank, the read failed). */
  delete(filePath: string): void;
  size(): number;
}

export interface FileTitleCache {
  get(filePath: string): FileTitleEntry | undefined;
  set(filePath: string, entry: FileTitleEntry): void;
  delete(filePath: string): void;
  size(): number;
}

/** The two caches one scan uses; repeated scans on the same thread share one set. */
export interface SessionScanCaches {
  facts: FileFactsCache;
  titles: FileTitleCache;
}

/**
 * A cache with an upper bound.
 *
 * <p>The session files of the agents on this machine total two to three thousand, and each entry stores only a few
 * questions and a few times, on the order of hundreds of KB. When the bound is exceeded the earliest written entry
 * is dropped: those files are ordered by recent activity in the list anyway, so the one unread the longest is
 * exactly the one not worth keeping.</p>
 */
function boundedMap<T>(maxEntries: number): {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  delete(key: string): void;
  size(): number;
} {
  const entries = new Map<string, T>();
  return {
    get(key) {
      return entries.get(resolve(key));
    },
    set(key, value) {
      const normalized = resolve(key);
      // A rewrite moves the key to the tail: LRU recency is expressed by write order and a read hit does not
      // reorder, so a list call never rewrites the whole Map.
      entries.delete(normalized);
      entries.set(normalized, value);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    delete(key) {
      entries.delete(resolve(key));
    },
    size() {
      return entries.size;
    }
  };
}

export function createFileFactsCache(maxEntries = 4_000): FileFactsCache {
  return boundedMap<FileFactsEntry>(maxEntries);
}

export function createFileTitleCache(maxEntries = 4_000): FileTitleCache {
  return boundedMap<FileTitleEntry>(maxEntries);
}

export function createSessionScanCaches(): SessionScanCaches {
  return { facts: createFileFactsCache(), titles: createFileTitleCache() };
}
