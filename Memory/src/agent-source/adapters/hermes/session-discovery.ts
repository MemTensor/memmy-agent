/** Session discovery module. */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { readJsonlObjects } from "../jsonl-lines.js";
import { discoverJsonlSessionFiles } from "../jsonl-session-files.js";
import { inspectSessionFile } from "../session-file-io.js";
import type { ScanOptions } from "../types.js";

/** Contract for hermes session file. */
export interface HermesSessionFile {
  sessionFilePath: string;
  workspacePath: string | null;
  gitRoot: string | null;
}

/** Contract for discover hermes sessions options. */
export interface DiscoverHermesSessionsOptions extends Pick<ScanOptions, "signal" | "sessionFiles"> {
  root: string;
  order?: "path_asc" | "recent_first";
  maxSessions?: number;
}

/** Handles discover hermes sessions. */
export async function discoverHermesSessions(options: DiscoverHermesSessionsOptions): Promise<HermesSessionFile[]> {
  const sourceRoot = join(options.root, "sessions");
  const files = await discoverJsonlSessionFiles({ ...options, root: sourceRoot });
  const sessions: HermesSessionFile[] = [];

  for (const { sessionFilePath } of files) {
    const metadata = await inspectSessionFile(sessionFilePath, { ...options, sourceRoot }, () => readFirstWorkspaceMetadata(sessionFilePath, options.signal));
    if (!metadata) continue;
    sessions.push({
      sessionFilePath,
      workspacePath: metadata.workspacePath,
      gitRoot: metadata.gitRoot ?? (metadata.workspacePath ? findGitRoot(metadata.workspacePath) : null)
    });
  }

  return sessions;
}

async function readFirstWorkspaceMetadata(filePath: string, signal?: AbortSignal): Promise<{ workspacePath: string | null; gitRoot: string | null }> {
  for await (const record of readJsonlObjects(filePath, signal)) {
    const workspacePath = getString(record.cwd) ?? getString(record.workspacePath) ?? getString(record.payload, "cwd");
    const gitRoot = getString(record.gitRoot) ?? getString(record.payload, "gitRoot");
    if (workspacePath || gitRoot) return { workspacePath, gitRoot };
  }
  return { workspacePath: null, gitRoot: null };
}

function findGitRoot(workspacePath: string): string | null {
  let current = workspacePath;
  while (current !== dirname(current)) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }

    current = dirname(current);
  }

  return existsSync(join(current, ".git")) ? current : null;
}

function getString(record: unknown, key?: string): string | null {
  if (!key) {
    return typeof record === "string" && record.length > 0 ? record : null;
  }

  if (!isRecord(record)) {
    return null;
  }

  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
