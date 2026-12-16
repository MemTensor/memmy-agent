import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createDirectoryResolver, isSameOrInside, trimSeparators, type LocalSessionGroup, type SessionGrouper } from "./session-path.js";

export interface CodexProject {
  id: string;
  name: string;
  roots: string[];
}

export interface CodexProjectState {
  projects: Map<string, CodexProject>;
  unavailable?: boolean;
  /** A present map is authoritative, even when empty. Only older clients infer membership from roots. */
  assignments?: Map<string, CodexProject>;
}

const GLOBAL_DATABASE = ".codex-global-state.sqlite";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Read one consistent snapshot of the desktop sidebar. Its IDs differ from those in state_N.sqlite. */
function desktopProjects(db: DatabaseSync): CodexProjectState | null {
  const rows = db.prepare(`SELECT key, value FROM settings WHERE scope = 'global'
    AND key IN ('local-projects', 'thread-project-assignments', 'projectless-thread-ids')`).all();
  if (!rows.length) return null;
  const settings = new Map(rows.map(row => [String(row.key), JSON.parse(String(row.value)) as unknown]));
  const projects = new Map<string, CodexProject>();
  for (const [id, entry] of Object.entries(object(settings.get("local-projects")) ?? {})) {
    const project = object(entry);
    if (!id || !project || (project.id !== undefined && project.id !== id)) continue;
    const roots = Array.isArray(project.rootPaths)
      ? project.rootPaths.filter((path): path is string => typeof path === "string" && Boolean(path.trim()))
      : [];
    const name = typeof project.name === "string" ? project.name.trim() : "";
    if (name) projects.set(id, { id, name, roots });
  }

  const assignments = new Map<string, CodexProject>();
  for (const [threadId, entry] of Object.entries(object(settings.get("thread-project-assignments")) ?? {})) {
    const link = object(entry);
    if (link?.projectKind !== "local" || typeof link.projectId !== "string") continue;
    const project = projects.get(link.projectId);
    if (project) assignments.set(threadId, project);
  }
  const projectless = settings.get("projectless-thread-ids");
  if (Array.isArray(projectless)) {
    for (const id of projectless) if (typeof id === "string") assignments.delete(id);
  }
  return { projects, assignments };
}

/** Do not revive stale project links if the desktop store is locked or corrupt. */
export function readCodexProjectState(home: string, Database: typeof DatabaseSync): CodexProjectState | null {
  const globalPath = join(home, GLOBAL_DATABASE);
  if (existsSync(globalPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new Database(globalPath, { readOnly: true });
      const state = desktopProjects(db);
      if (state) return state;
    } catch {
      return { projects: new Map(), assignments: new Map(), unavailable: true };
    } finally {
      db?.close();
    }
  }

  let db: DatabaseSync | undefined;
  try {
    const file = readdirSync(home)
      .map((name) => ({ name, version: Number(/^state_(\d+)\.sqlite$/u.exec(name)?.[1] ?? Number.NaN) }))
      .filter((entry) => Number.isFinite(entry.version))
      .sort((left, right) => right.version - left.version)[0];
    if (!file) return null;
    db = new Database(join(home, file.name), { readOnly: true });
    const rows = db.prepare(
      "SELECT p.id AS id, p.name AS name, r.path AS path FROM projects p JOIN project_roots r ON r.project_id = p.id"
    ).all() as unknown as Array<{ id: string; name: string; path: string }>;
    const projects = new Map<string, CodexProject>();
    for (const row of rows) {
      const project = projects.get(row.id) ?? { id: row.id, name: row.name, roots: [] };
      project.roots.push(row.path);
      projects.set(row.id, project);
    }
    return { projects };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function group(project: CodexProject | undefined): LocalSessionGroup | null {
  return project ? { id: project.id, label: project.name, path: null } : null;
}

/** Legacy Codex: only a unique longest root can identify a project. */
export function codexProjectGroup(projects: Iterable<CodexProject>, path: string | null): LocalSessionGroup | null {
  if (!path) return null;
  let best: CodexProject | undefined;
  let length = -1;
  for (const project of projects) {
    for (const root of project.roots) {
      const base = trimSeparators(root);
      if (!base || base.length < length || !isSameOrInside(path, base)) continue;
      if (base.length > length) {
        best = project;
        length = base.length;
      } else if (best?.id !== project.id) {
        best = undefined;
      }
    }
  }
  return group(best);
}

/** A null resolver means no project store. A null result means the thread is outside any known project. */
export function createCodexGrouper(home: string, Database: typeof DatabaseSync): SessionGrouper | null {
  const state = readCodexProjectState(home, Database);
  if (!state) return null;
  const { assignments, projects } = state;
  if (assignments) return ({ conversationId }) => group(assignments.get(conversationId));
  const directory = createDirectoryResolver();
  return ({ workspacePath }) => codexProjectGroup(projects.values(), directory(workspacePath));
}
