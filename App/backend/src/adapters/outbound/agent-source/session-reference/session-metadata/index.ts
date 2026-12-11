/**
 * Lists local sessions from their stores' metadata instead of from every message they hold.
 *
 * <p>The association picker shows a title, the last question, the directory and a time. Reading a session whole to
 * fill those four fields costs seconds per agent, because an agent's history is mostly tool output. Each source that
 * can answer from the ends of its store does so here; the rest, and anything this path cannot read, keeps the scan
 * path in local-session-reader, which stays the source of truth every field is compared against.</p>
 */
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import type { LocalSession } from "../local-session-reader.js";
import { listCodexIndexSessions } from "./codex-index.js";
import { listCursorSessions, planCursorSessions } from "./cursor-facts.js";
import { createSessionScanCaches, type SessionScanCaches } from "./file-facts-cache.js";
import { listJsonlSessions } from "./jsonl-facts.js";
import { planJsonlSessions } from "./jsonl-sources.js";

/** How wide the recent window is, in files, as the scan path computes it. */
export interface MetadataListOptions {
  limit: number;
  /** Files one source may look at, from `recentScanWindow`. */
  window: number;
  /** Conclusions from the previous scan; when omitted, the set shared by this thread is used. */
  cache?: SessionScanCaches;
}

/**
 * File facts cache shared within this thread.
 *
 * <p>The same files get listed again and again (the once-a-minute sync, every time the picker opens) and they are
 * only appended to. The cache lives here rather than with the caller because worker threads need it too: the scan
 * actually happens there, so each thread keeps its own copy and they do not affect each other.</p>
 */
const sharedCaches = createSessionScanCaches();

/**
 * The most recent sessions of one source, read from its store's metadata.
 *
 * @returns The sessions, or `null` when this source has no metadata path or it could not read the store.
 */
export async function readRecentSessionsFromMetadata(adapter: SourceAdapter, options: MetadataListOptions): Promise<LocalSession[] | null> {
  try {
    // The Codex index database answers with every field in a single query, so no session file is read; when it
    // cannot be read, the file scan below runs as before.
    const indexed = adapter.descriptor.sourceId === "codex"
      ? await listCodexIndexSessions(adapter, options.limit)
      : null;
    if (indexed) {
      return indexed;
    }
    const caches = options.cache ?? sharedCaches;
    const jsonl = await planJsonlSessions(adapter, options.window, caches.titles);
    if (jsonl && jsonl.files.length) {
      const listed = await listJsonlSessions(adapter, jsonl.source, jsonl.files, options.limit, caches.facts);
      // Not a single session came out, which may mean this store's format does not line up: hand it to the full
      // scan, slower beats missing.
      if (listed.length) {
        return listed;
      }
    }
    const cursor = await planCursorSessions(adapter, options.window);
    if (cursor) {
      return await listCursorSessions(adapter, cursor, options);
    }
    return null;
  } catch {
    // When nothing can be read, hand it to the full scan: that path is slow, but its result is always right.
    return null;
  }
}