/**
 * Local session reader. Lists this machine's agent sessions so a person can pick which ones to associate with an
 * online project, and reads one session's turns so they can be uploaded to it. It runs in the desktop backend on
 * the backend's own agent adapters, so online projects do not depend on the Memory service.
 */
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readCodexProjectState } from "../../../../shared/codex-projects.js";
import type { SourceRegistry } from "@memmy/agent-source-readers/adapters/source-registry";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { codexMetadataVersion, codexSessionFileFor, listCodexIndexSessions } from "./session-metadata/codex-index.js";
import { FROM_TRANSCRIPT, indexedGroup } from "./session-metadata/membership.js";
import { rankLocalSessions } from "./local-session-rank.js";
import { canReadArchive, readArchivedSession, readIndexedRollout } from "./archived-rollout.js";
import { CLAUDE_CODE_SOURCE_ID, discoverClaudeSessionFiles } from "./claude-session-file.js";
import { readClaudeSessionFile } from "./claude-transcript.js";
import { readRecentSessionsFromMetadata } from "./session-metadata/index.js";
import { createSessionGrouper, type LocalSessionGroup, type SessionGrouper } from "./session-group.js";
import { appendMessage, finishSession, type SessionBuilder } from "./session-shape.js";
import { createStoreDigest, type StoreDigest } from "./store-digest.js";
import type { LinkedMemoryTurn } from "../../../../shared/project-memory-message.js";

export type { LocalSessionGroup } from "./session-group.js";
export { cleanQuestion, isHumanQuestion, isInternalUserMessage, stripInjectedContext } from "./session-shape.js";

/**
 * Maximum number of recent tasks listed per agent.
 *
 * <p>This number also sets the scan window (`recentScanWindow`): the window is four times it, capped at 200 files.
 * Raising it to 100 does not widen the window any further (a window for 30 already covers 120 files, and one for 100
 * covers 200), so the only effect is returning more entries, not reading more files. On a machine that holds fewer
 * session files than that (Claude Code here holds 122 in total), the cost stays exactly the same.</p>
 */
const DEFAULT_SESSIONS_PER_SOURCE = 100;
/**
 * The list counts tasks while the window counts files: empty records and background-derived records never enter the
 * list. When the count falls short the window widens, until it yields the requested number of tasks or reaches this
 * cap.
 */
const RECENT_SCAN_FACTORS = [1, 2, 4] as const;
/** A wider window used only when the recent list comes up short. */
const WIDE_SESSIONS_PER_SOURCE = 200;
/**
 * How old a snapshot may be before it counts as stale. It now only decides how often the digest is checked: the
 * check is a few-millisecond stat that never rereads the disk, which is why 15 s is kept — the picker still answers
 * with a list no older than that, and the per-minute background sync does not rescan because of it.
 */
const DEFAULT_SNAPSHOT_TTL_MS = 15_000;
const DEFAULT_AVAILABLE_LIMIT = 50;
const MAX_AVAILABLE_LIMIT = 500;
/** Sessions one batch read may ask for; their turns all travel in one response. */
export const MAX_READ_MANY = 50;

/** One question and everything the agent did until the next question. */
export interface LocalSessionTurn {
  question: string;
  reply: string;
  steps: string[];
  startedAt: string;
  projectMemory?: LinkedMemoryTurn;
}

/** A local agent session reduced to what association and reading need. */
export interface LocalSession {
  sourceId: string;
  agentName: string;
  conversationId: string;
  title: string;
  lastQuestion: string;
  workspacePath: string | null;
  /** The agent's project or workspace, or the directory; null outside every unit. */
  group: LocalSessionGroup | null;
  updatedAt: string;
  turns: LocalSessionTurn[];
  /**
   * The session only left a compressed archive: it is still listed, and reading its body decompresses it (the content
   * is reported unreadable only when decompression fails).
   */
  compressed?: boolean;
}

/** A session as listed in the association picker, without its turns. */
export interface LocalSessionCandidate {
  sourceId: string;
  agentName: string;
  conversationId: string;
  title: string;
  lastQuestion: string;
  workspacePath: string | null;
  group: LocalSessionGroup | null;
  updatedAt: string;
  turnCount: number;
  /**
   * The session only left a compressed archive: still listed and still linkable; the backend decompresses it on read.
   */
  compressed?: boolean;
}

/** The candidate pool, and whether a newer scan is running behind it. */
export interface LocalSessionListing {
  sessions: LocalSessionCandidate[];
  /** True when these came from the previous scan; asking again with `fresh` returns the newer one. */
  refreshing: boolean;
}

/** Contract for the candidate pool the association picker chooses from. */
export interface LocalSessionAvailableInput {
  query?: string;
  /** Sessions in this directory rank first. */
  cwd?: string | null;
  /** Only sessions of these agents, e.g. ["workbuddy"]; all agents when absent. */
  sourceIds?: readonly string[];
  limit?: number;
  /** Waits for a current scan instead of answering from the previous one. */
  fresh?: boolean;
}

/** Contract for local session reader. */
export interface LocalSessionReader {
  /** Complete candidate index for authorized linked sources, independent of the picker and cloud board quota. */
  linkedSessions?(sourceIds: readonly string[]): Promise<LocalSessionCandidate[]>;
  /** Full Codex index for group sync and delivery checks, independent of the recent picker page. */
  indexedCodexSessions?(): Promise<ReadonlyMap<string, LocalSessionCandidate> | null>;
  /** Check queued group links without reopening a transcript. Older Codex versions only have directory metadata. */
  codexAssignment?(conversationId: string): { groupId: string | null } | "legacy" | "unavailable";
  /** Current host membership. Null is ungrouped, undefined means it could not be verified. */
  groupForSession?(sourceId: string, conversationId: string, legacyCwd?: string | null): Promise<string | null | undefined>;
  /** The agents' sessions, most relevant first; answers from the last scan while a newer one runs. */
  available(input: LocalSessionAvailableInput): Promise<LocalSessionListing>;
  /** Rereads one session so an upload carries its latest turns. */
  read(input: { sourceId: string; conversationId: string; projectMemory?: boolean; linked?: boolean }): Promise<LocalSession>;
  /**
   * Rereads several sessions of one agent with one pass over its store. Reading them one by one costs a pass each,
   * since a store is only read whole; `missing` lists the requested sessions it no longer has, and `unreadable` the
   * ones the agent has compressed into an archive the store cannot read back.
   */
  readMany(input: { sourceId: string; conversationIds: readonly string[]; projectMemory?: boolean; linked?: boolean }): Promise<LocalSessionBatch>;
}

/** Never use the last uploaded group or the picker snapshot as proof of current membership. */
export async function currentSessionGroup(
  reader: LocalSessionReader, { sourceId, conversationId }: { sourceId: string; conversationId: string },
  legacyCwd?: string | null
): Promise<string | null | undefined> {
  if (sourceId === "codex") {
    const assignment = reader.codexAssignment?.(conversationId);
    if (assignment === "unavailable") return undefined;
    if (assignment && assignment !== "legacy") return assignment.groupId;
    const index = await reader.indexedCodexSessions?.();
    const session = index?.get(conversationId);
    if (session) return session.group?.id ?? null;
    if (index && !legacyCwd) return undefined;
  }
  // A file can disappear between discovery and stat while a session is being moved.
  if (reader.groupForSession) return reader.groupForSession(sourceId, conversationId, legacyCwd).catch(() => undefined);
  const batch = await reader.readMany({ sourceId, conversationIds: [conversationId] });
  const session = batch.sessions.find(s => s.sourceId === sourceId && s.conversationId === conversationId);
  return session?.group === undefined ? undefined : session.group?.id ?? null;
}

/** What one batch read found: the sessions, the ones gone, and the ones only an archive still holds. */
export interface LocalSessionBatch {
  sessions: LocalSession[];
  missing: string[];
  /**
   * The agent compressed this session into an archive (Codex's `.jsonl.zst`) that cannot be opened: it shows in the
   * list, but its body cannot be read this time.
   */
  unreadable: string[];
}

/**
 * A read the caller can explain: an unknown agent or session, a batch larger than one read allows, or a session
 * whose text only survives in an archive.
 */
export class LocalSessionReadError extends Error {
  constructor(readonly code: "not_found" | "invalid_argument" | "toolkit_unsupported", message: string) {
    super(message);
    this.name = "LocalSessionReadError";
  }
}

/**
 * What the user is told when an archive cannot be opened: what it is, why it happened, and what still works.
 *
 * <p>Normally the archive is decompressed and read (see {@link readArchivedSession}); this text appears only when
 * decompression or parsing fails.</p>
 */
export const ARCHIVED_SESSION_TEXT = "这个任务只留下了压缩存档，这次没能解开它的内容。在 Codex 里重新打开它之后可以正常关联。";

/**
 * One session's file: its path, and whether it is compressed (a compressed file may have no readable body),
 * and the directory the index recorded.
 */
export interface LocatedSessionFile {
  nativeTitle?: string;
  path: string;
  compressed: boolean;
  /**
   * The working directory the index recorded; a decompressed read uses it to put the task back in its original group,
   * otherwise it can only land in the "unrecorded directory" group.
   */
  workspacePath?: string | null;
}

/**
 * A session the agent still holds but the person archived in it.
 *
 * <p>Codex archives a session when somebody asks it to, which moves the file into `archived_sessions/` and marks it
 * in the index. Codex itself stops showing it, so listing, reading and sharing all leave it out instead of
 * publishing a task the person put away.</p>
 */
export interface BlockedSession {
  blocked: "userArchived";
}

/** Narrows a locate result to the case where the session exists but must not be read. */
export function isBlockedSession(value: LocatedSessionFile | BlockedSession): value is BlockedSession {
  return "blocked" in value;
}

/**
 * The index says this session only has an archive, and the disk still holds only an archive as well.
 *
 * <p>The index alone is not enough: reopening an old session in Codex writes a fresh plaintext rollout, and that one
 * reads normally. So the disk state is checked once more, letting the "already readable" case fall back to the scan
 * path.</p>
 */
function stillCompressed(located: LocatedSessionFile): boolean {
  if (!located.compressed) return false;
  try {
    return statSync(located.path).isFile();
  } catch {
    // In the index but missing on disk: still not a readable body.
    return true;
  }
}

/** One agent store a scan should read, and the store it must read it from. */
export interface LocalSessionScanRequest {
  sourceId: string;
  /** The store this source was seen at; a reader that only has the source id must refuse a store it does not own. */
  dataPath: string;
  /** Null requests a complete index for linked sync, with no transcript bodies in the reply. */
  limit: number | null;
}

/**
 * Reads the given stores somewhere else and answers with what it read, keyed by source id.
 *
 * <p>A source it does not answer for is read on this thread as usual, so a reader that cannot keep up leaves the
 * result unchanged and only gives back the responsiveness it was meant to save.</p>
 */
export type LocalSessionScanOffload = (
  requests: readonly LocalSessionScanRequest[]
) => Promise<ReadonlyMap<string, readonly LocalSession[]>>;

export interface CreateLocalSessionReaderDeps {
  registry: SourceRegistry;
  /** When set, each scan reads this list instead of `registry.list()`, so added agents can be loaded from disk. */
  adapters?: () => Promise<readonly SourceAdapter[]>;
  sessionsPerSource?: number;
  snapshotTtlMs?: number;
  now?: () => number;
  /** Cheap digest of whether a store changed; a shallow stat by default, replaceable with a fake in tests. */
  storeDigest?: StoreDigest;
  /**
   * Hands the disk read to another thread. Reading one store is a multi-second synchronous parse, and keeping it on
   * the caller's thread blocks every request that arrives meanwhile; a source that is not handed off, or handed off
   * but not read, is still read on this thread.
   */
  offloadScan?: LocalSessionScanOffload;
  /**
   * The session file of one session, answered by an index when it knows it, along with whether it is a compressed
   * archive.
   *
   * <p>The index (Codex's index database, Cursor's database) already knows where the file is, so one session does not
   * require scanning its whole history. A session that only left a compressed archive (`.jsonl.zst`) is decompressed
   * at that location, which also tells "cannot be read" apart from "does not exist".</p>
   */
  locateSessionFile?: (sourceId: string, conversationId: string) => Promise<LocatedSessionFile | BlockedSession | null>;
}

/** Creates the local session reader. */
export function createLocalSessionReader(deps: CreateLocalSessionReaderDeps): LocalSessionReader {
  const sessionsPerSource = deps.sessionsPerSource ?? DEFAULT_SESSIONS_PER_SOURCE;
  const snapshotTtlMs = deps.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
  const now = deps.now ?? Date.now;
  const storeDigest = deps.storeDigest ?? createStoreDigest();
  /** Digest and result of each store's last scan: an unchanged digest means no reread. */
  const perSource = new Map<string, { digest: string | null; sessions: LocalSession[] }>();
  /** Which agents the snapshot holds; it changes when permissions change. */
  let snapshotSources = "";
  let codexIndex: { root: string; version: string; loadedAt: number; sessions: Map<string, LocalSessionCandidate> } | undefined;
  const sidebarAdapters = new Map<string, SourceAdapter>();
  let snapshot: { loadedAt: number; sessions: LocalSession[] } | null = null;
  let loading: Promise<LocalSession[]> | null = null;

  /** One live read of the agents' stores at a time, shared by every caller waiting on it. */
  async function adapters(): Promise<readonly SourceAdapter[]> {
    return deps.adapters ? deps.adapters() : deps.registry.list();
  }

  /**
   * Takes each store's digest before scanning: only stores whose digest differs are actually read. The digests are
   * taken one step ahead of the scan, so content written during a scan makes the next digest differ and costs one
   * extra scan, never a missed session.
   */
  async function currentDigests(list: readonly SourceAdapter[]): Promise<Map<string, string | null>> {
    const digests = new Map<string, string | null>();
    // One at a time: a digest costs a few milliseconds, serial work never saturates the I/O pool, and it does not
    // compete with real requests.
    for (const adapter of list) {
      digests.set(adapter.descriptor.sourceId, await storeDigest(adapter.descriptor.dataPath));
    }
    return digests;
  }

  /** Stores whose digest changed, or whose digest cannot be determined at all. */
  function staleSources(list: readonly SourceAdapter[], digests: Map<string, string | null>): SourceAdapter[] {
    return list.filter((adapter) => {
      const cached = perSource.get(adapter.descriptor.sourceId);
      const digest = digests.get(adapter.descriptor.sourceId) ?? null;
      return !cached || digest === null || cached.digest !== digest;
    });
  }

  function sourceKey(list: readonly SourceAdapter[]): string {
    return list.map((adapter) => adapter.descriptor.sourceId).join(",");
  }

  /**
   * Reads these stores: asks another thread to read them first, uses whatever comes back, and reads the rest on this
   * thread.
   *
   * <p>A source the offload did not answer for must not be treated as "read, but with no sessions": the former still
   * has to be read here, the latter is simply an empty list.</p>
   */
  async function readStores(list: readonly SourceAdapter[], limit: number | null = sessionsPerSource): Promise<ReadonlyMap<string, readonly LocalSession[]>> {
    if (!list.length || !deps.offloadScan) {
      return new Map();
    }
    try {
      return await deps.offloadScan(list.map((adapter) => ({
        sourceId: adapter.descriptor.sourceId,
        dataPath: adapter.descriptor.dataPath,
        limit
      })));
    } catch {
      // The whole offload broke: everything stays on this thread, same result, just as slow as before.
      return new Map();
    }
  }

  function scan(list: readonly SourceAdapter[], digests: Map<string, string | null>): Promise<LocalSession[]> {
    loading ??= (async () => {
      /** Sources whose digest matches and which are already in the last scan need no reread. */
      const pending: SourceAdapter[] = [];
      for (const adapter of list) {
        const sourceId = adapter.descriptor.sourceId;
        const digest = digests.get(sourceId) ?? null;
        const cached = perSource.get(sourceId);
        if (!cached || digest === null || cached.digest !== digest) {
          pending.push(adapter);
        }
      }
      const offloaded = await readStores(pending);
      for (const adapter of pending) {
        const sourceId = adapter.descriptor.sourceId;
        const sessions = offloaded.get(sourceId) ?? await readRecentSessions(adapter, sessionsPerSource);
        perSource.set(sourceId, { digest: digests.get(sourceId) ?? null, sessions: [...sessions] });
      }
      // An agent that dropped out of the scan scope keeps no stale data: reopening a disabled agent should read it
      // from scratch.
      const visible = new Set(list.map((adapter) => adapter.descriptor.sourceId));
      for (const sourceId of perSource.keys()) {
        if (!visible.has(sourceId)) perSource.delete(sourceId);
      }
      const sessions = list.flatMap((adapter) => perSource.get(adapter.descriptor.sourceId)?.sessions ?? []);
      snapshot = { loadedAt: now(), sessions };
      snapshotSources = sourceKey(list);
      sidebarAdapters.clear();
      for (const adapter of list) {
        const id = adapter.descriptor.sourceId;
        if (id === "codex" || id === "cursor") sidebarAdapters.set(id, adapter);
      }
      if (!sidebarAdapters.has("codex")) codexIndex = undefined;
      return sessions;
    })().finally(() => {
      loading = null;
    });
    return loading;
  }

  /**
   * Scanning every agent takes seconds, so an expired snapshot is still answered at once while a new scan runs
   * behind it. Only the first request, or one that asks for `fresh`, waits for the scan.
   *
   * Once expired it first spends a few milliseconds comparing digests: if nothing on this machine changed, the
   * snapshot counts as just verified and no disk is read at all.
   */
  async function allSessions(fresh: boolean): Promise<{ sessions: LocalSession[]; refreshing: boolean }> {
    if (snapshot && !fresh && now() - snapshot.loadedAt < snapshotTtlMs) {
      return { sessions: snapshot.sessions, refreshing: false };
    }
    const list = await adapters();
    const digests = await currentDigests(list);
    if (snapshot && snapshotSources === sourceKey(list) && !staleSources(list, digests).length) {
      snapshot.loadedAt = now();
      return { sessions: snapshot.sessions, refreshing: false };
    }
    if (snapshot && !fresh) {
      void scan(list, digests);
      return { sessions: snapshot.sessions, refreshing: true };
    }
    return { sessions: await scan(list, digests), refreshing: false };
  }

  /** This source's own file lookup; without it the answer is "unknown" and the caller relies on the scan result. */
  async function locateOne(adapter: SourceAdapter, conversationId: string): Promise<LocatedSessionFile | BlockedSession | null> {
    const locate = deps.locateSessionFile;
    if (!locate) return adapter.descriptor.sourceId === "codex" ? codexSessionFileFor(adapter, conversationId) : null;
    return locate(adapter.descriptor.sourceId, conversationId).catch(() => null);
  }

  async function indexedCodexSessions() {
    const adapter = (await adapters()).find(item => item.descriptor.sourceId === "codex");
    if (!adapter) return null;
    const root = adapter.descriptor.dataPath;
    const version = codexMetadataVersion(root);
    if (codexIndex?.root === root && codexIndex.version === version && now() - codexIndex.loadedAt < snapshotTtlMs) {
      return codexIndex.sessions;
    }
    const indexed = await listCodexIndexSessions(adapter);
    if (!indexed) return null;
    const sessions = new Map(indexed.map(session => [session.conversationId, toCandidate(session)]));
    if (version !== null) codexIndex = { root, version, loadedAt: now(), sessions };
    return sessions;
  }

  // Keep the picker small. Only a source requested by a saved link gets a separate full index.
  // Both upload channels share one scan, and never cache messages, attachments or tool output here.
  type Index = Map<string, LocalSessionCandidate>;
  const indexes = new Map<string, { digest: string; sessions: Index }>();
  const indexing = new Map<string, Promise<Index>>();

  async function indexVersion(adapter: SourceAdapter): Promise<string | null> {
    const { sourceId, dataPath } = adapter.descriptor;
    if (sourceId === "codex") return null;
    // A move can touch only Cursor's global headers or only DeepSeek's desktop store.
    const paths = sourceId === "cursor" ? [dataPath, join(dirname(dataPath), "globalStorage", "state.vscdb")]
      : adapter.historyPaths ?? [dataPath];
    const versions: string[] = [];
    for (const path of paths) {
      const digest = await storeDigest(path);
      if (digest === null) return null;
      versions.push(digest);
    }
    return versions.every(v => v === "absent") ? null : JSON.stringify([paths, versions]);
  }

  async function loadIndex(adapter: SourceAdapter): Promise<Index> {
    const { sourceId } = adapter.descriptor;
    if (sourceId === "codex") {
      const codex = await indexedCodexSessions();
      if (codex) return codex;
    }
    const digest = await indexVersion(adapter);
    const cached = indexes.get(sourceId);
    if (cached && cached.digest === digest) return cached.sessions;
    const offloaded = await readStores([adapter], null);
    const sessions = offloaded.get(sourceId) ?? await readRecentSessions(adapter, null);
    const index: Index = new Map();
    for (const session of sessions) {
      if (session.sourceId === sourceId) index.set(session.conversationId, toCandidate(session));
    }
    if (digest !== null && index.size) indexes.set(sourceId, { digest, sessions: index });
    else indexes.delete(sourceId);
    return index;
  }

  return {
    indexedCodexSessions,

    async linkedSessions(sourceIds) {
      const requested = new Set(sourceIds);
      const active = await adapters();
      for (const id of indexes.keys()) {
        if (!active.some(a => a.descriptor.sourceId === id)) indexes.delete(id);
      }
      const sessions: LocalSessionCandidate[] = [];
      for (const adapter of active) {
        const id = adapter.descriptor.sourceId;
        if (!requested.has(id)) continue;
        let pending = indexing.get(id);
        if (!pending) {
          pending = loadIndex(adapter).finally(() => indexing.delete(id));
          indexing.set(id, pending);
        }
        const index = await pending;
        // Sidebar assignments and git worktree ownership can change independently of the conversation store.
        const group = createSessionGrouper(adapter);
        for (const session of index.values()) sessions.push({ ...session, group: group(session) });
      }
      return sessions;
    },

    async groupForSession(sourceId, conversationId, legacyCwd) {
      const adapter = (await adapters()).find(item => item.descriptor.sourceId === sourceId);
      if (!adapter) return undefined;
      const indexed = indexedGroup(adapter, conversationId);
      if (indexed !== FROM_TRANSCRIPT) return indexed;
      if (sourceId === "codex" && legacyCwd) {
        return createSessionGrouper(adapter)({ conversationId, workspacePath: legacyCwd })?.id ?? null;
      }
      // JSONL-only stores can reuse the last scan only after checking the files again, even inside the picker TTL.
      if (["claude_code", "workbuddy", "pi", "qwenwork", "deepseek_harness"].includes(sourceId)) {
        const cached = indexes.get(sourceId);
        const session = cached?.sessions.get(conversationId);
        if (session && await indexVersion(adapter) === cached?.digest) {
          return createSessionGrouper(adapter)(session)?.id ?? null;
        }
      }
      if (sourceId === CLAUDE_CODE_SOURCE_ID) {
        // Claude writes its cwd before the first completed turn. The file name, not a copied row, owns the id.
        const file = (await discoverClaudeSessionFiles(adapter.descriptor.dataPath, undefined, [conversationId])).get(conversationId);
        return file ? createSessionGrouper(adapter)({ conversationId, workspacePath: file.workspacePath })?.id ?? null : undefined;
      }
      const { sessions } = await readSessions(adapter, [conversationId], null);
      const current = sessions.find(s => s.sourceId === sourceId && s.conversationId === conversationId);
      return current ? current.group?.id ?? null : undefined;
    },

    codexAssignment(conversationId) {
      const adapter = deps.registry.get("codex");
      if (!adapter) return "unavailable";
      const state = readCodexProjectState(dirname(adapter.descriptor.dataPath), DatabaseSync);
      if (state?.unavailable) return "unavailable";
      if (!state || (state.inferFromRoots && !state.assignments.has(conversationId))) return "legacy";
      return { groupId: state.assignments.get(conversationId)?.id ?? null };
    },

    async available(input) {
      const sources = input.sourceIds?.length ? new Set(input.sourceIds) : null;
      const limit = Math.min(MAX_AVAILABLE_LIMIT, Math.max(1, Math.trunc(input.limit ?? DEFAULT_AVAILABLE_LIMIT)));
      const { sessions: all, refreshing } = await allSessions(input.fresh === true);
      const sessions = all.filter((session) => !sources || sources.has(session.sourceId));
      const candidates = rankLocalSessions(sessions, { query: input.query?.trim() ?? "", cwd: input.cwd ?? null })
        .slice(0, limit)
        .map(toCandidate);
      // Moving a thread or renaming a project changes only sidebar settings, not the cached transcripts.
      for (const [sourceId, adapter] of sidebarAdapters) {
        if (!candidates.some(s => s.sourceId === sourceId)) continue;
        const group = createSessionGrouper(adapter);
        for (const session of candidates) if (session.sourceId === sourceId) session.group = group(session);
      }
      return { sessions: candidates, refreshing };
    },

    async read(input) {
      const adapter = (await adapters()).find((item) => item.descriptor.sourceId === input.sourceId);
      if (!adapter) {
        throw new LocalSessionReadError("not_found", `Unknown agent source: ${input.sourceId}`);
      }
      // Ask the index first: a session that only left a compressed archive never shows up in a scan, so it has to be
      // decompressed and read on its own.
      const located = await locateOne(adapter, input.conversationId);
      if (located && isBlockedSession(located)) {
        // Archived in Codex: the task exists, but showing it would publish something the person put away.
        throw new LocalSessionReadError("not_found", `Session not found: ${input.sourceId}/${input.conversationId}`);
      }
      if (located && stillCompressed(located)) {
        const archived = await readArchive(adapter, input.conversationId, located, input.projectMemory);
        if (archived) return archived;
        throw new LocalSessionReadError("toolkit_unsupported", ARCHIVED_SESSION_TEXT);
      }
      const [session] = (await readSessions(adapter, [input.conversationId],
        input.projectMemory || input.linked ? null : sessionsPerSource, input.projectMemory)).sessions;
      if (!session) {
        throw new LocalSessionReadError("not_found", `Session not found: ${input.sourceId}/${input.conversationId}`);
      }
      return located?.nativeTitle ? { ...session, title: located.nativeTitle } : session;
    },

    async readMany(input) {
      const adapter = (await adapters()).find((item) => item.descriptor.sourceId === input.sourceId);
      if (!adapter) {
        throw new LocalSessionReadError("not_found", `Unknown agent source: ${input.sourceId}`);
      }
      const wanted = [...new Set(input.conversationIds)];
      if (wanted.length > MAX_READ_MANY) {
        throw new LocalSessionReadError("invalid_argument", `At most ${MAX_READ_MANY} sessions per read`);
      }
      // Read indexed Codex history directly for project memory. The recent scan can
      // miss older linked rollouts and never sees compressed files.
      const unreadable: string[] = [];
      const blocked: string[] = [];
      const readable: string[] = [];
      const indexed: LocalSession[] = [];
      let grouper: SessionGrouper | undefined;
      for (const conversationId of wanted) {
        const located = await locateOne(adapter, conversationId);
        if (located && isBlockedSession(located)) {
          // Archived in Codex counts as gone here, the same way the list leaves it out.
          blocked.push(conversationId);
          continue;
        }
        if (located && !located.compressed && input.sourceId === "codex" && (input.projectMemory || input.linked)) {
          grouper ??= createSessionGrouper(adapter);
          try {
            indexed.push(await readIndexedRollout(adapter, grouper, conversationId, located.path, located.workspacePath ?? null, input.projectMemory, located.nativeTitle));
            continue;
          } catch {
            // A stale index can point at the old path. Try the ordinary adapter scan.
          }
        }
        if (!located || !stillCompressed(located)) {
          readable.push(conversationId);
          continue;
        }
        const session = await readArchive(adapter, conversationId, located, input.projectMemory);
        if (session) indexed.push(session);
        else unreadable.push(conversationId);
      }
      const outcome = await readSessions(adapter, readable, input.projectMemory || input.linked ? null : sessionsPerSource, input.projectMemory);
      return {
        sessions: [...outcome.sessions, ...indexed],
        missing: [...outcome.missing, ...blocked],
        unreadable
      };
    }
  };

  /**
   * Decompresses one archive and reads its body; answers null when it cannot be opened, and the caller reports the
   * content as unreadable.
   */
  async function readArchive(
    adapter: SourceAdapter,
    conversationId: string,
    located: LocatedSessionFile,
    captureProjectMemory?: boolean
  ): Promise<LocalSession | null> {
    if (!canReadArchive(adapter.descriptor.sourceId)) return null;
    try {
      // Group by the directory the index recorded: a compressed file carries no ready-made directory information the
      // way a scan path does.
      return await readArchivedSession(adapter, createSessionGrouper(adapter), conversationId,
        located.path, located.workspacePath ?? null, captureProjectMemory, located.nativeTitle);
    } catch {
      return null;
    }
  }
}

/** How one listing reads the stores: through the metadata path, or the full scan it replaces. */
export interface ReadRecentSessionsOptions {
  /**
   * Whether to take the metadata path. The list needs four fields only, so reading both ends of a session is enough;
   * an upload needs the body and still goes through the full scan. Turning this off restores the old scan path, used
   * for comparison and as a fallback.
   */
  preferMetadata?: boolean;
}

/** A numeric limit is the recent picker. Null builds the complete, metadata-only linked index. */
export async function readRecentSessions(
  adapter: SourceAdapter,
  limit: number | null,
  options: ReadRecentSessionsOptions = {}
): Promise<LocalSession[]> {
  try {
    if (!(await adapter.detect())) {
      return [];
    }
    const window = limit === null ? undefined : recentScanWindow(limit);
    if (options.preferMetadata !== false) {
      const listed = await readRecentSessionsFromMetadata(adapter, { limit: limit ?? undefined, window });
      if (listed) return limit === null ? listed.map(session => ({ ...session, turns: [] })) : listed;
    }
    const grouper = createSessionGrouper(adapter);
    if (adapter.descriptor.sourceId === CLAUDE_CODE_SOURCE_ID) {
      // Do not fall back to the shared scan: it can make a fork containing only inherited rows look like its parent.
      const files = await discoverClaudeSessionFiles(adapter.descriptor.dataPath, window);
      const sessions: LocalSession[] = [];
      for (const file of files.values()) {
        const session = await readClaudeSessionFile(adapter, grouper, file.sessionFilePath, file.workspacePath);
        if (session) sessions.push(limit === null ? { ...session, turns: [] } : session);
        if (limit !== null && sessions.length >= limit) break;
      }
      return sessions;
    }
    const builders = new Map<string, SessionBuilder>();
    for await (const message of adapter.scan({ order: "recent_first", maxScanTargets: window, maxConversations: window, fullHistory: true })) {
      let builder = builders.get(message.conversationId);
      if (!builder) {
        builder = { workspacePath: null, updatedAt: "", turns: [], nativeTitle: "", summaryOnly: limit === null };
        builders.set(message.conversationId, builder);
      }
      appendMessage(builder, message);
    }
    const sessions = [...builders.entries()]
      .map(([conversationId, builder]) => finishSession(adapter, grouper, conversationId, builder))
      .filter((session): session is LocalSession => session !== null);
    // The scan returns most recent first, so whatever exceeds the limit is an older task.
    return limit === null ? sessions.map(session => ({ ...session, turns: [] })) : sessions.slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * The window one read uses: exactly the widest step the old progressive widening could reach.
 *
 * <p>The window counts files while the list counts tasks, and empty records and background-derived records take up
 * window space without entering the list, so the window has to be wider than `limit`. The old approach scanned once
 * and, when the count fell short, scanned again from scratch with a larger window, throwing away every earlier pass —
 * the same store was read two or three times. Now only the widest step is scanned once: sessions are ordered most
 * recent first, the first entries of a wider window are exactly what a narrower one returns, and each earlier pass
 * was never returned anyway, so the result set and its order stay unchanged.</p>
 */
function recentScanWindow(limit: number): number {
  return Math.min(WIDE_SESSIONS_PER_SOURCE, limit * RECENT_SCAN_FACTORS[RECENT_SCAN_FACTORS.length - 1]!);
}

/** Linked reads have exact ids, independent of activity rank. Ordinary recent reads keep their fast path. */
async function readSessions(
  adapter: SourceAdapter,
  conversationIds: readonly string[],
  recentLimit: number | null,
  captureProjectMemory?: boolean
): Promise<LocalSessionBatch> {
  try {
    if (!conversationIds.length || !(await adapter.detect())) {
      return { sessions: [], missing: [...conversationIds], unreadable: [] };
    }
    const grouper = createSessionGrouper(adapter);
    if (adapter.descriptor.sourceId === CLAUDE_CODE_SOURCE_ID) {
      // Choose the owner file before parsing its contents; the shared scan can conflate rows from multiple files.
      const byId = await discoverClaudeSessionFiles(adapter.descriptor.dataPath, undefined, conversationIds);
      const sessions: LocalSession[] = [];
      const missing: string[] = [];
      for (const id of conversationIds) {
        const file = byId.get(id);
        const session = file && await readClaudeSessionFile(adapter, grouper, file.sessionFilePath, file.workspacePath,
          captureProjectMemory);
        if (session) sessions.push(session);
        else missing.push(id);
      }
      return { sessions, missing, unreadable: [] };
    }
    const found: LocalSession[] = [];
    let remaining = new Set(conversationIds);
    const windows = recentLimit === null ? [undefined] : [recentLimit, WIDE_SESSIONS_PER_SOURCE];
    for (const limit of windows) {
      if (!remaining.size) break;
      const builders = new Map<string, SessionBuilder>();
      for await (const message of adapter.scan({ order: "recent_first", maxScanTargets: limit, maxConversations: limit, fullHistory: true,
        conversationIds: remaining,
        ...(captureProjectMemory ? { projectMemoryConversationIds: remaining } : {}) })) {
        if (!remaining.has(message.conversationId)) {
          continue;
        }
        let builder = builders.get(message.conversationId);
        if (!builder) {
          builder = { workspacePath: null, updatedAt: "", turns: [], nativeTitle: "", captureProjectMemory };
          builders.set(message.conversationId, builder);
        }
        appendMessage(builder, message);
      }
      for (const [conversationId, builder] of builders) {
        const session = finishSession(adapter, grouper, conversationId, builder);
        if (session) found.push(session);
      }
      remaining = new Set([...remaining].filter((id) => !builders.has(id)));
    }
    return { sessions: found, missing: [...remaining], unreadable: [] };
  } catch {
    return { sessions: [], missing: [...conversationIds], unreadable: [] };
  }
}

function toCandidate(session: LocalSession): LocalSessionCandidate {
  return {
    sourceId: session.sourceId,
    agentName: session.agentName,
    conversationId: session.conversationId,
    title: session.title,
    lastQuestion: session.lastQuestion,
    workspacePath: session.workspacePath,
    group: session.group,
    updatedAt: session.updatedAt,
    turnCount: session.turns.length,
    ...(session.compressed ? { compressed: true } : {})
  };
}

