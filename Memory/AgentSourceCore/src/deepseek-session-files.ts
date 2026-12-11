import type { Stats } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decompress, ZstdErrorCode } from "fzstd";
import type { DeepseekHarnessEvent } from "./deepseek-source-turn.js";
import { isUnavailableSessionFile } from "./jsonl-lines.js";

export interface DeepseekHarnessSessionFile {
  sessionFilePath: string;
  gitRoot: string | null;
}

export interface DeepseekHarnessLogName {
  version: number;
  compressed: boolean;
  backupTimestamp?: string;
}

const ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * Discovers DeepSeek Harness session logs. Production files are `session.vN.jsonl.zstd`;
 * older `session.jsonl` names still count as version 0. Each session directory contributes
 * only its newest normal generation so a leftover v1 next to v3 is not imported twice.
 * History scans may additionally opt into rotated backups; live plugins must not.
 */
export async function discoverDeepseekHarnessSessions(options: {
  root?: string;
  roots?: string[];
  includeBackups?: boolean;
  signal?: AbortSignal;
  order?: "path_asc" | "recent_first";
  maxSessions?: number;
  statSessionFile?: (path: string, sourceRoot: string) => Promise<Stats | undefined>;
}): Promise<DeepseekHarnessSessionFile[]> {
  const byDirectory = new Map<string, { path: string; version: number; compressed: boolean; mtimeMs: number }>();
  const backups: Array<{ path: string; mtimeMs: number }> = [];
  const seenDirectories = new Set<string>();
  const directories = [...new Set([...(options.root ? [options.root] : []), ...(options.roots ?? [])])]
    .map(root => ({ directory: root, sourceRoot: root }));
  for (let index = 0; index < directories.length; index += 1) {
    options.signal?.throwIfAborted();
    const { directory, sourceRoot } = directories[index]!;
    let entries;
    try {
      const canonical = await realpath(directory);
      if (seenDirectories.has(canonical)) continue;
      seenDirectories.add(canonical);
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) continue;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        directories.push({ directory: path, sourceRoot });
        continue;
      }
      if (!entry.isFile()) continue;
      const parsed = parseDeepseekHarnessLogName(entry.name);
      if (!parsed || (parsed.backupTimestamp !== undefined && !options.includeBackups)) continue;
      const info = options.statSessionFile ? await options.statSessionFile(path, sourceRoot) : await statIfPresent(path);
      if (!info) continue;
      const { mtimeMs } = info;
      if (parsed.backupTimestamp !== undefined) {
        backups.push({ path, mtimeMs });
        continue;
      }
      const current = byDirectory.get(directory);
      if (current && !isNewerLog(parsed, current)) continue;
      byDirectory.set(directory, {
        path,
        version: parsed.version,
        compressed: parsed.compressed,
        mtimeMs
      });
    }
  }
  const compare = (left: { path: string; mtimeMs: number }, right: { path: string; mtimeMs: number }) =>
    options.order === "recent_first"
      ? right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path)
      : left.path.localeCompare(right.path);
  // Limited callers must not lose live sessions to a directory's many rotations.
  return [...[...byDirectory.values()].sort(compare), ...backups.sort(compare)]
    .slice(0, options.maxSessions)
    .map((file) => ({ sessionFilePath: file.path, gitRoot: null }));
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Picks the newest generation in one session directory. Used by the plugin after flush. */
export async function findLatestDeepseekHarnessSessionFile(directory: string): Promise<string | undefined> {
  const discovered = await discoverDeepseekHarnessSessions({ root: directory, maxSessions: 1 });
  const match = discovered.find((file) => dirname(file.sessionFilePath) === directory);
  return match?.sessionFilePath ?? discovered[0]?.sessionFilePath;
}

export function parseDeepseekHarnessLogName(fileName: string): DeepseekHarnessLogName | undefined {
  const match = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?(?:\.bak-(\d+))?$/u.exec(fileName);
  if (!match) return undefined;
  return { version: match[1] ? Number(match[1]) : 0, compressed: Boolean(match[2]), ...(match[3] ? { backupTimestamp: match[3] } : {}) };
}

/** DSH session-directory encoding. Same rules as `session-persistence-jsonl`. */
export function encodeDeepseekHarnessSegment(raw: string): string {
  if (!raw) throw new Error("cannot encode an empty path segment");
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  return [...raw].map((character) => {
    const code = character.charCodeAt(0);
    return character !== "~" && /^[A-Za-z0-9._-]$/u.test(character)
      ? character
      : `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
  }).join("");
}

export function deepseekHarnessProjectKey(cwd: string): string {
  if (!cwd) throw new Error("cannot encode an empty project path");
  let readable = "";
  let separatorRun = false;
  for (const character of cwd) {
    if (character === "/" || character === "\\" || character === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
      continue;
    }
    readable += character !== "~" && /^[A-Za-z0-9._-]$/u.test(character)
      ? character
      : `~${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
    separatorRun = false;
  }
  return `--${(readable.replace(/^-+/u, "") || "root").slice(0, 251)}--`;
}

export function deepseekHarnessSessionDirectory(
  sessionsRoot: string,
  cwd: string,
  sessionId: string
): string {
  return join(sessionsRoot, deepseekHarnessProjectKey(cwd), encodeDeepseekHarnessSegment(sessionId));
}

/** Loads the session file the scan and the plugin both read, including zstd frames. */
export async function loadDeepseekHarnessEvents(
  filePath: string,
  signal?: AbortSignal
): Promise<DeepseekHarnessEvent[]> {
  signal?.throwIfAborted();
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (isUnavailableSessionFile(error)) error.path ??= filePath;
    throw error;
  }
  signal?.throwIfAborted();
  const text = /\.jsonl\.zstd(?:\.bak-\d+)?$/u.test(filePath) ? decompressFrames(bytes) : bytes.toString("utf8");
  return parseDeepseekHarnessEvents(text);
}

export function parseDeepseekHarnessEvents(text: string): DeepseekHarnessEvent[] {
  const events: DeepseekHarnessEvent[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) events.push(parsed as DeepseekHarnessEvent);
    } catch {
      continue;
    }
  }
  return events;
}

function decompressFrames(bytes: Buffer): string {
  if (!bytes.subarray(0, ZSTD_FRAME_MAGIC.length).equals(ZSTD_FRAME_MAGIC)) {
    throw new Error("DeepSeek Harness session has no Zstandard frame header");
  }
  try {
    return Buffer.from(decompress(bytes)).toString("utf8");
  } catch (error) {
    if (!isUnexpectedEndOfFile(error)) throw error;
    const trailingFrameOffset = bytes.lastIndexOf(ZSTD_FRAME_MAGIC);
    if (trailingFrameOffset <= 0) throw error;
    return Buffer.from(decompress(bytes.subarray(0, trailingFrameOffset))).toString("utf8");
  }
}

function isUnexpectedEndOfFile(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === ZstdErrorCode.UnexpectedEOF;
}

function isNewerLog(next: DeepseekHarnessLogName, current: { version: number; compressed: boolean }): boolean {
  if (next.version !== current.version) return next.version > current.version;
  return next.compressed && !current.compressed;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
