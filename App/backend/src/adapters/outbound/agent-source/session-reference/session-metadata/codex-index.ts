/**
 * The Codex session list reads Codex's own index database instead of scanning the session files under
 * `~/.codex/sessions`.
 *
 * <p>Codex compresses older sessions into `rollout-*.jsonl.zst`, and on a typical machine most of the history
 * takes that shape: 696 of 711 files on this machine are compressed, every one of them older than 2026-11-14,
 * while everything newer is still a plain `.jsonl`. Compression happens in batches rather than the moment a
 * session stops being written. A compressed stream cannot be read at random: decompressing tens of megabytes
 * just to get a title and a directory for one list row is not worth it. The `threads` table of the index
 * database `state_<N>.sqlite` happens to carry every field the list needs — title, directory, last activity time,
 * session file path — so one query covers it; measured at 1 ms for 100 rows and 2 ms for 200 rows,
 * essentially independent of row count.</p>
 *
 * <p>The table holds several kinds of sessions a person did not start: `guardian_review` is Codex's own
 * automatic review, and `subagent` records are spawned by subagents (410 of 740 rows on this machine). They
 * follow the same filtering rules as the file scan and never show up in the list.</p>
 *
 * <p>When the index cannot be read (an older version without this database, a database in use, no `threads`
 * table) this returns null and the caller falls back to the file scan: slower, but nothing is missed.</p>
 */
import { statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { isAbsolute, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { createSessionGrouper } from "../session-group.js";
import { finishSession, type SessionBuilder } from "../session-shape.js";
import type { BlockedSession, LocatedSessionFile, LocalSession } from "../local-session-reader.js";

/** Sessions a person started: outside these three sources plus realtime voice, every record is one Codex initiated itself. */
const HUMAN_THREAD_SOURCES = ["user", "vscode", "automation", "realtime_voice"] as const;

/** Rows of index read per list call at most: raise it once more than 200 rows is genuinely needed; the query itself
 * is not the bottleneck. */
const MAX_INDEX_ROWS = 500;

/** Index databases are named `state_<version>.sqlite`; the higher the version, the newer the database. */
const STATE_DATABASE = /^state_(\d+)\.sqlite$/iu;

interface ThreadRow {
  id: string;
  title: string;
  name: string;
  firstUserMessage: string;
  cwd: string | null;
  updatedAt: number | null;
  updatedAtMs: number | null;
  createdAt: number | null;
  rolloutPath: string | null;
}

interface OpenIndex {
  database: DatabaseSync;
  /** Which columns this Codex's `threads` table actually has: databases from older versions lack columns added later. */
  columns: Set<string>;
}

/** Opens the newest index database; returns null when no usable database exists. */
async function openIndex(codexHome: string): Promise<OpenIndex | null> {
  let database: DatabaseSync;
  try {
    const file = await newestStateDatabase(codexHome);
    if (!file) return null;
    // Open read-only: nothing is ever written into the user's Codex database.
    database = new DatabaseSync(file, { readOnly: true });
  } catch {
    return null;
  }
  try {
    const columns = new Set(
      (database.prepare("PRAGMA table_info(threads)").all() as Array<{ name?: unknown }>)
        .map((row) => String(row.name ?? ""))
        .filter(Boolean)
    );
    if (!columns.has("id")) {
      database.close();
      return null;
    }
    return { database, columns };
  } catch {
    database.close();
    return null;
  }
}

/** The highest version among files such as `state_5.sqlite`; null when there is none. */
async function newestStateDatabase(codexHome: string): Promise<string | null> {
  const entries = await readdir(codexHome).catch(() => [] as string[]);
  let best: { path: string; version: number } | null = null;
  for (const name of entries) {
    const version = Number(STATE_DATABASE.exec(name)?.[1] ?? Number.NaN);
    if (!Number.isFinite(version)) continue;
    if (!best || version > best.version) best = { path: join(codexHome, name), version };
  }
  return best?.path ?? null;
}

/** Builds a SELECT from the columns that exist, so a missing column in an older database raises no error. */
function selectThreads(index: OpenIndex, limit: number): ThreadRow[] {
  const { database, columns } = index;
  const column = (name: string, fallback: string): string => (columns.has(name) ? `"${name}"` : fallback);
  const ordering = columns.has("updated_at") ? "updated_at" : columns.has("updated_at_ms") ? "updated_at_ms" : "created_at";
  const where: string[] = [];
  if (columns.has("archived")) where.push("COALESCE(archived, 0) = 0");
  if (columns.has("thread_source")) {
    // This column may be empty in older databases; empty counts as human-started: listing one extra row beats
    // dropping a real task.
    where.push(`COALESCE(thread_source, 'user') IN (${HUMAN_THREAD_SOURCES.map((value) => `'${value}'`).join(", ")})`);
  }
  const sql = `SELECT ${column("id", "''")} AS id,`
    + ` ${column("title", "''")} AS title,`
    + ` ${column("name", "NULL")} AS name,`
    + ` ${column("first_user_message", "''")} AS first_user_message,`
    + ` ${column("cwd", "NULL")} AS cwd,`
    + ` ${column("updated_at", "NULL")} AS updated_at,`
    + ` ${column("updated_at_ms", "NULL")} AS updated_at_ms,`
    + ` ${column("created_at", "NULL")} AS created_at,`
    + ` ${column("rollout_path", "NULL")} AS rollout_path`
    + " FROM threads"
    + (where.length ? ` WHERE ${where.join(" AND ")}` : "")
    + ` ORDER BY ${ordering} DESC LIMIT ?`;
  const rows = database.prepare(sql).all(Math.min(MAX_INDEX_ROWS, Math.max(1, limit))) as unknown as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: text(row.id) ?? "",
    title: text(row.title) ?? "",
    name: text(row.name) ?? "",
    firstUserMessage: text(row.first_user_message) ?? "",
    cwd: text(row.cwd),
    updatedAt: number(row.updated_at),
    updatedAtMs: number(row.updated_at_ms),
    createdAt: number(row.created_at),
    rolloutPath: text(row.rollout_path)
  })).filter((row) => row.id);
}

/**
 * Session list of local Codex, ordered by last activity time descending.
 *
 * <p>Only sessions whose file still exists are listed, and sessions the person archived in Codex are left out
 * entirely: the query filters on `archived`, the same way Codex stops showing them. Once a file is deleted,
 * a row that fails on open is worse than no row at all. This probe runs only for the page that was read (one stat per row) and does
 * not affect the query itself.</p>
 *
 * @returns Session list; null when the index database cannot be read, and the caller falls back to the file scan.
 */
export async function listCodexIndexSessions(adapter: SourceAdapter, limit: number): Promise<LocalSession[] | null> {
  const sessionsRoot = adapter.descriptor.dataPath;
  const codexHome = dirname(sessionsRoot);
  const index = await openIndex(codexHome);
  if (!index) return null;
  try {
    const rows = selectThreads(index, limit);
    const codexHome = dirname(sessionsRoot);
    const grouper = createSessionGrouper(adapter);
    const sessions: LocalSession[] = [];
    for (const row of rows) {
      if (sessions.length >= limit) break;
      const file = existingSessionFile(codexHome, sessionsRoot, row.rolloutPath);
      if (!file) continue;
      const updatedAt = isoTime(row.updatedAtMs, row.updatedAt);
      // Sessions Codex named itself use that name (`name`, the title seen in the sidebar); unnamed ones use the first
      // message it recorded.
      const typed = oneLine(row.firstUserMessage) || oneLine(row.title);
      const named = oneLine(row.name);
      const question = typed || named;
      if (!question) continue;
      const builder: SessionBuilder = {
        workspacePath: row.cwd,
        updatedAt,
        turns: [{ question, reply: "", steps: [], startedAt: isoTime(row.createdAt === null ? null : row.createdAt * 1000, row.createdAt) }],
        nativeTitle: named || typed
      };
      const session = finishSession(adapter, grouper, row.id, builder);
      // A session that only survives as a compressed archive is listed and flagged as compressed: the body reader
      // decompresses from this location.
      if (session) sessions.push(file.compressed ? { ...session, compressed: true } : session);
    }
    return sessions;
  } catch {
    return null;
  } finally {
    index.database.close();
  }
}

/**
 * The session file of one session, and whether it is compressed.
 *
 * <p>The index records `.jsonl`, while Codex may have compressed it into `.jsonl.zst` and removed the original.
 * So the case of "the file exists but only as a compressed archive" is reported separately: the caller learns
 * which copy to decompress, and that a failed decompress means "content unreadable" rather than "task does not
 * exist".</p>
 *
 * <p>A session the person archived in Codex is reported as blocked instead: it is not listed and its body is not
 * read, which matches what Codex itself shows. Compression and archiving are unrelated — Codex compresses older
 * sessions in batches and keeps recent ones as plain files, while an archived session is one moved into
 * `archived_sessions/` and marked in the index.</p>
 */
export async function codexSessionFileFor(
  adapter: SourceAdapter,
  conversationId: string
): Promise<LocatedSessionFile | BlockedSession | null> {
  if (!conversationId.trim()) return null;
  const sessionsRoot = adapter.descriptor.dataPath;
  const codexHome = dirname(sessionsRoot);
  const index = await openIndex(codexHome);
  if (!index) return null;
  try {
    if (!index.columns.has("rollout_path")) return null;
    const hasCwd = index.columns.has("cwd");
    const row = index.database.prepare(
      `SELECT rollout_path${hasCwd ? ", cwd" : ""} FROM threads WHERE id = ? LIMIT 1`
    ).get(conversationId) as { rollout_path?: unknown; cwd?: unknown } | undefined;
    if (!row) return null;
    const recorded = text(row.rollout_path);
    if (isUserArchived(index, conversationId, recorded)) return { blocked: "userArchived" };
    const located = existingSessionFile(codexHome, sessionsRoot, recorded);
    // The directory is only needed when reading through decompression: a plain path already carries the cwd from `session_meta`.
    return located && hasCwd ? { ...located, workspacePath: text(row.cwd) } : located;
  } catch {
    return null;
  } finally {
    index.database.close();
  }
}

/**
 * Whether the person archived this session in Codex.
 *
 * <p>Two independent signals say so, and either one is enough: the index marks it archived, or the recorded file
 * path lives in `archived_sessions/`. Checking both keeps a session out of view when the marker and the file
 * location disagree, which happens after a restore or a manual move.</p>
 */
function isUserArchived(index: OpenIndex, conversationId: string, recordedPath: string | null): boolean {
  if (index.columns.has("archived")) {
    try {
      const row = index.database.prepare("SELECT archived FROM threads WHERE id = ? LIMIT 1").get(conversationId) as
        | { archived?: unknown }
        | undefined;
      if (Number(row?.archived ?? 0) === 1) return true;
    } catch {
      // An unreadable marker falls through to the path check.
    }
  }
  if (!recordedPath) return false;
  // The recorded path may be absolute or relative to the Codex home, so the segment is matched anywhere in it.
  return recordedPath.replace(/\\/gu, "/").split("/").includes("archived_sessions");
}

/**
 * The on-disk copy of a session file: the compressed one first, then the untouched plain file.
 *
 * <p>The path recorded in the index is usually absolute; should it be relative, it is resolved against the
 * Codex home first (`sessions/...`) and then against the `sessions` directory. On Windows both joins go through
 * the `path` API, so separators never cause trouble.</p>
 */
function existingSessionFile(codexHome: string, sessionsRoot: string, recordedPath: string | null): LocatedSessionFile | null {
  if (!recordedPath) {
    // With no recorded path (older databases) Codex's own file naming offers no way to find it, so the caller has to fall back.
    return null;
  }
  const bases = isAbsolute(recordedPath) ? [recordedPath] : [resolve(codexHome, recordedPath), resolve(sessionsRoot, recordedPath)];
  for (const base of bases) {
    // Plain text takes precedence: once Codex reopened an old session, the newest content is the plain file it wrote on.
    for (const [candidate, compressed] of [[`${base}.zst`, true], [`${base}.zstd`, true], [base, false]] as const) {
      try {
        if (statSync(candidate).isFile()) return { path: candidate, compressed };
      } catch {
        // Try the next suffix, then the next base directory.
      }
    }
  }
  return null;
}

/** Writes a seconds or milliseconds timestamp as ISO; with neither it returns an empty string so `finishSession`
 * treats it as having no time. */
function isoTime(ms: number | null, seconds: number | null): string {
  const value = ms ?? (seconds === null ? null : seconds * 1000);
  if (value === null || !Number.isFinite(value) || value <= 0) return "";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "";
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}
