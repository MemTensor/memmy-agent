/**
 * Groups local sessions the way each agent organizes them, so a person can associate a whole group with an online
 * project: Codex projects, Cursor workspaces, WorkBuddy workspaces, and the working directory everywhere else.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createCodexGrouper, readCodexProjectState, type CodexProject } from "../../../../shared/codex-projects.js";
import { createDirectoryResolver, directoryName, trimSeparators, type LocalSessionGroup, type SessionGrouper } from "../../../../shared/session-path.js";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";

export { codexProjectGroup, type CodexProject } from "../../../../shared/codex-projects.js";
export { directoryName, isSameOrInside, mainCheckoutOf, trimSeparators, type LocalSessionGroup, type SessionGrouper } from "../../../../shared/session-path.js";

export function readCodexProjects(home: string): CodexProject[] | null {
  const state = readCodexProjectState(home, DatabaseSync);
  return state ? [...state.projects.values()] : null;
}

/** WorkBuddy runs one-off tasks in ~/WorkBuddy/<date-time>; they are not a workspace. */
const WORKBUDDY_PLAYGROUND = /\/WorkBuddy\/\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\/?$/u;

const CODE_WORKSPACE_SUFFIX = ".code-workspace";
/** Cursor's id for chats opened without a folder. */
const CURSOR_EMPTY_WINDOW = "empty-window";

/** Returns the grouping rule for an agent. A store that cannot be read falls back to grouping by directory. */
export function createSessionGrouper(adapter: SourceAdapter): SessionGrouper {
  const directory = createDirectoryResolver();
  switch (adapter.descriptor.sourceId) {
    case "codex":
      return createCodexGrouper(dirname(adapter.descriptor.dataPath), DatabaseSync)
        ?? (({ workspacePath }) => directoryGroup(directory(workspacePath)));
    case "workbuddy":
      return ({ workspacePath }) => (workspacePath && WORKBUDDY_PLAYGROUND.test(workspacePath) ? null : directoryGroup(directory(workspacePath)));
    case "cursor": {
      // Chats in Cursor's global store carry no folder; their header names the workspace they were opened in.
      const workspaceOf = readCursorWorkspaces(adapter.descriptor.dataPath);
      return ({ workspacePath, conversationId }) => cursorWorkspaceGroup(workspacePath ?? workspaceOf(conversationId));
    }
    default:
      return ({ workspacePath }) => directoryGroup(directory(workspacePath));
  }
}

/** One group per working directory, named after the folder. */
export function directoryGroup(path: string | null): LocalSessionGroup | null {
  const trimmed = trimSeparators(path ?? "");
  if (!trimmed) {
    return null;
  }
  return { id: trimmed, label: directoryName(trimmed) || trimmed, path: trimmed };
}

/** Cursor 3 saves multi-folder workspaces as <name>.code-workspace; the name is what Cursor shows. */
export function cursorWorkspaceGroup(path: string | null): LocalSessionGroup | null {
  const group = directoryGroup(path);
  if (group?.label.endsWith(CODE_WORKSPACE_SUFFIX)) {
    return { ...group, label: group.label.slice(0, -CODE_WORKSPACE_SUFFIX.length) };
  }
  return group;
}

/** Maps a Cursor chat to the folder or .code-workspace file of the workspace it belongs to, read-only. */
function readCursorWorkspaces(workspaceStorage: string): (conversationId: string) => string | null {
  const workspaceIds = new Map<string, string>();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(join(dirname(workspaceStorage), "globalStorage", "state.vscdb"), { readOnly: true });
    const rows = db.prepare("SELECT composerId, workspaceId FROM composerHeaders WHERE isSubagent = 0").all() as unknown as Array<{ composerId: string; workspaceId: string | null }>;
    for (const row of rows) {
      if (row.workspaceId && row.workspaceId !== CURSOR_EMPTY_WINDOW) workspaceIds.set(row.composerId, row.workspaceId);
    }
  } catch {
    // No global store, or a format this version does not know: those chats stay outside every workspace.
  } finally {
    db?.close();
  }
  const paths = new Map<string, string | null>();
  return (conversationId) => {
    const workspaceId = workspaceIds.get(conversationId);
    if (!workspaceId) {
      return null;
    }
    if (!paths.has(workspaceId)) {
      paths.set(workspaceId, readCursorWorkspacePath(join(workspaceStorage, workspaceId)));
    }
    return paths.get(workspaceId) ?? null;
  };
}

function readCursorWorkspacePath(storagePath: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(storagePath, "workspace.json"), "utf8")) as { folder?: unknown; workspace?: unknown };
    const value = typeof parsed.folder === "string" ? parsed.folder : typeof parsed.workspace === "string" ? parsed.workspace : null;
    if (!value) {
      return null;
    }
    return value.startsWith("file://") ? fileURLToPath(value) : value;
  } catch {
    return null;
  }
}

/**
 * The folders a multi-root Cursor workspace covers. Paths inside a .code-workspace file are usually relative to
 * the file, so they are resolved here; a file that cannot be read covers nothing.
 */
export function readWorkspaceRoots(workspaceFile: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(workspaceFile, "utf8")) as { folders?: Array<{ path?: unknown }> };
    const roots: string[] = [];
    for (const folder of parsed.folders ?? []) {
      const value = typeof folder?.path === "string" ? folder.path : null;
      if (!value) continue;
      const resolved = value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value) ? value : join(dirname(workspaceFile), value);
      roots.push(resolved.replace(/\/+$/u, ""));
    }
    return roots;
  } catch {
    return [];
  }
}
