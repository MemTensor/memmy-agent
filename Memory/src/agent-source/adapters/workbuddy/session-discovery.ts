import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { discoverJsonlSessionFiles } from "../jsonl-session-files.js";
import { inspectSessionFile } from "../session-file-io.js";
import type { ScanOptions } from "../types.js";
import { readWorkbuddyHistory } from "./history-reader.js";

export interface WorkbuddySessionFile {
  sessionFilePath: string;
  workspacePath: string | null;
  gitRoot: string | null;
}

export interface DiscoverWorkbuddySessionsOptions extends Pick<ScanOptions, "signal" | "sessionFiles"> {
  projectsRoot: string;
  order?: "path_asc" | "recent_first";
  maxSessions?: number;
}

export async function discoverWorkbuddySessions(
  options: DiscoverWorkbuddySessionsOptions
): Promise<WorkbuddySessionFile[]> {
  const fileOptions = { ...options, sourceRoot: options.projectsRoot };
  const files = await discoverJsonlSessionFiles({ ...fileOptions, root: options.projectsRoot });
  const sessions = await Promise.all(files.map(async ({ sessionFilePath }) => {
    const workspacePath = await readWorkspacePath(sessionFilePath, fileOptions);
    if (workspacePath === undefined) return undefined;
    return { sessionFilePath, workspacePath, gitRoot: workspacePath ? findGitRoot(workspacePath) : null };
  }));
  return sessions.filter(session => session !== undefined);
}

async function readWorkspacePath(
  filePath: string, options: DiscoverWorkbuddySessionsOptions & { sourceRoot: string }
): Promise<string | null | undefined> {
  const fromMeta = await readWorkspacePathFromMeta(filePath, options);
  if (fromMeta) {
    return fromMeta;
  }
  return inspectSessionFile(filePath, options, async () => {
    for await (const message of readWorkbuddyHistory(filePath, options.signal)) {
      if (message.workspacePath) {
        return message.workspacePath;
      }
    }
    return null;
  });
}

async function readWorkspacePathFromMeta(
  filePath: string, options: Pick<ScanOptions, "signal"> & { sourceRoot: string }
): Promise<string | null> {
  const metaPath = join(dirname(filePath), `${basename(filePath, ".jsonl")}.meta.json`);
  // This sidecar only supplies optional workspace metadata. The transcript is
  // still usable when the sidecar alone is unreadable.
  const content = await inspectSessionFile(metaPath, { sourceRoot: options.sourceRoot, signal: options.signal }, async () => {
    try {
      return await readFile(metaPath, { encoding: "utf8", signal: options.signal });
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return undefined;
      throw error;
    }
  });
  if (content === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(content);
    if (isRecord(parsed) && typeof parsed.cwd === "string" && parsed.cwd.trim()) {
      return parsed.cwd;
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
  return null;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
