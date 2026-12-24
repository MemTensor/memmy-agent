/**
 * 「这个 Agent 的存储有没有变」的廉价摘要。
 *
 * 后台同步每分钟跑一次，而一次扫描要把每个存储里最近的会话文件读一遍（本机十个 Agent 合计约 10 秒）。
 * 绝大多数时候本机什么都没变，所以先花几毫秒确认「没变」，再决定要不要读盘。
 *
 * 文件路径、标识和变更时间都要参与摘要。会话移到另一目录时，文件大小和最后写入时间可能都不变。
 *
 * 唯一的例外是 sqlite 的 `-shm`：读一次带 WAL 的库就会把它重建一遍，算进去会让「扫完就变」自激，
 * 于是每分钟都重新扫。它不装数据（数据在 `-wal` 与库里，两者都参与摘要）。
 *
 * 说明不了的时候一律返回 null，调用方照常扫描，宁可多扫一遍也不漏：
 * - 路径读不了但不是「不存在」（权限、损坏）。
 * - 目录项超过上限（本机 hermes 13 万、openclaw 5.5 万个文件，深达九层）。这类存储逐个 stat 要一两秒，
 *   但它们自己的扫描只要几十毫秒，直接扫更划算。
 *
 * 路径根本不存在时给的是一个确定的值（这个 Agent 没装，就是没有会话），不必每分钟再试一次。
 *
 * 存储以外的归属记录（如 Cursor 的全局数据库）由对应的分组逻辑另行核对。
 */
import { createHash, type Hash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import { join } from "node:path";

/** 一次摘要最多看这么多个目录项，超了就放弃：本机四个大存储合计 3400 项，留出几倍的余量。 */
const DEFAULT_MAX_ENTRIES = 10_000;
/** 会话文件最深的层级：codex 是 sessions/2026/10/28/*.jsonl，四层。 */
const DEFAULT_MAX_DEPTH = 5;
/** 同一个目录里一次并发 stat 的文件数：不走满 libuv 线程池，免得和真正的请求抢。 */
const STAT_BATCH = 8;
/** 这份存储不存在：确定没有会话，与「说不清」区分开。 */
const ABSENT_STORE = "absent";

/** 读一个存储现在长什么样；null 表示这份存储说不清有没有变。 */
export type StoreDigest = (dataPath: string) => Promise<string | null>;

export interface StoreDigestDeps {
  maxEntries?: number;
  maxDepth?: number;
}

/** 默认的摘要实现：浅层遍历 + 文件 mtime/大小的累加。 */
export function createStoreDigest(deps: StoreDigestDeps = {}): StoreDigest {
  const maxEntries = deps.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxDepth = deps.maxDepth ?? DEFAULT_MAX_DEPTH;
  return async (dataPath) => {
    let root: Stats;
    try {
      root = await lstat(dataPath);
    } catch (error) {
      return isNodeError(error) && error.code === "ENOENT" ? ABSENT_STORE : null;
    }
    // 链接本身的时间戳不能证明目标没变。
    if (root.isSymbolicLink()) return null;
    // OpenCode 的目录变更可能还在 WAL 里。
    if (!root.isDirectory()) {
      const wal = await lstat(dataPath + "-wal").catch((error: unknown) =>
        isNodeError(error) && error.code === "ENOENT" ? null : undefined);
      if (wal === undefined) return null;
      return `file:${root.ino}:${root.ctimeMs}:${root.mtimeMs}:${root.size}`
        + (wal ? `:${wal.ino}:${wal.ctimeMs}:${wal.mtimeMs}:${wal.size}` : "");
    }
    const tally: Tally = { entries: 0, files: 0, hash: createHash("sha256") };
    if (!(await walk(dataPath, 0, tally, maxEntries, maxDepth))) {
      return null;
    }
    return `dir:${tally.files}:${tally.hash.digest("hex")}`;
  };
}

interface Tally {
  entries: number;
  files: number;
  hash: Hash;
}

/** sqlite 的共享内存索引文件：只服务 WAL 读写，任何一次读取都会重建它，本身不装数据。 */
function isSqliteSharedIndex(name: string): boolean {
  return name.endsWith("-shm");
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/** 返回 false 表示这一层或更深处看不清，摘要作废。 */
async function walk(dir: string, depth: number, tally: Tally, maxEntries: number, maxDepth: number): Promise<boolean> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  const files: string[] = [];
  const directories: string[] = [];
  for (const entry of entries) {
    tally.entries += 1;
    if (tally.entries > maxEntries) return false;
    if (entry.isDirectory()) {
      directories.push(entry.name);
    } else if (entry.isFile() && !isSqliteSharedIndex(entry.name)) {
      files.push(entry.name);
    }
    // 符号链接与特殊文件不算：它们不承载会话，跟下去还会跑出这份存储之外。
  }
  if (directories.length && depth + 1 > maxDepth) {
    return false;
  }
  for (let index = 0; index < files.length; index += STAT_BATCH) {
    const stats = await Promise.all(
      files.slice(index, index + STAT_BATCH).map((name) => lstat(join(dir, name)).catch(() => null))
    );
    for (const [offset, stat] of stats.entries()) {
      if (!stat) return false;
      tally.files += 1;
      tally.hash.update(JSON.stringify([dir, files[index + offset], stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size]));
    }
  }
  for (const name of directories) {
    if (!(await walk(join(dir, name), depth + 1, tally, maxEntries, maxDepth))) return false;
  }
  return true;
}
