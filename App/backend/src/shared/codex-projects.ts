import { existsSync, readFileSync, readdirSync } from "node:fs";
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
  /** Explicit removals and unknown assignments must not fall back to the launch directory. */
  assignments: Map<string, CodexProject | null>;
  inferFromRoots?: boolean;
}

const GLOBAL_STATE = ".codex-global-state";
const ASSIGNMENTS = "thread-project-assignments";
const PROJECTLESS = "projectless-thread-ids";
const PROJECT_IDS = "app-server-project-id-by-legacy-project-id-by-host";
const HOSTS = "thread-project-membership-host-ids";

/** Use the same versioned database for thread discovery, project roots and membership. */
export function newestCodexIndex(home: string): string | null {
  const file = readdirSync(home)
    .map(name => ({ name, version: Number(/^state_(\d+)\.sqlite$/iu.exec(name)?.[1] ?? Number.NaN) }))
    .filter(entry => Number.isFinite(entry.version))
    .sort((a, b) => b.version - a.version)[0];
  return file ? join(home, file.name) : null;
}

function projectsIn(db: DatabaseSync): Map<string, CodexProject> {
  const projects = new Map<string, CodexProject>();
  const rows = db.prepare(
    "SELECT p.id, p.name, r.path FROM projects p LEFT JOIN project_roots r ON r.project_id = p.id ORDER BY p.position, r.position"
  ).all();
  for (const row of rows) {
    const id = String(row.id);
    const project = projects.get(id) ?? { id, name: String(row.name), roots: [] };
    if (typeof row.path === "string" && row.path.trim()) project.roots.push(row.path);
    projects.set(id, project);
  }
  return projects;
}

function desktopSettings(home: string, Database: typeof DatabaseSync): Record<string, unknown> {
  const path = join(home, GLOBAL_STATE);
  if (!existsSync(path + ".sqlite")) {
    return existsSync(path + ".json") ? JSON.parse(readFileSync(path + ".json", "utf8")) : {};
  }
  const db = new Database(path + ".sqlite", { readOnly: true });
  try {
    const rows = db.prepare("SELECT key, value FROM settings WHERE scope='global' AND key IN (?,?,?,?,?)")
      .all("local-projects", ASSIGNMENTS, PROJECTLESS, PROJECT_IDS, HOSTS);
    return Object.fromEntries(rows.map(row => [row.key, JSON.parse(String(row.value))]));
  } finally {
    db.close();
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The current desktop registry is authoritative, even with an empty assignment list. */
function desktopProjects(entries: unknown, projectId: (id: string) => string): Map<string, CodexProject> {
  const projects = new Map<string, CodexProject>();
  for (const [id, entry] of Object.entries(object(entries))) {
    const project = object(entry);
    if (!id || (project.id !== undefined && project.id !== id)) continue;
    const roots = Array.isArray(project.rootPaths)
      ? project.rootPaths.filter((path): path is string => typeof path === "string" && Boolean(path.trim()))
      : [];
    const name = typeof project.name === "string" ? project.name.trim() : "";
    const key = projectId(id);
    if (name) projects.set(key, { id: key, name, roots });
  }
  return projects;
}

/** Use the same membership for the picker, the project hook and background delivery. */
export function readCodexProjectState(home: string, Database: typeof DatabaseSync): CodexProjectState | null {
  if (!existsSync(home)) return null;
  let db: DatabaseSync | undefined;
  const assignments = new Map<string, CodexProject | null>();
  try {
    const settings = desktopSettings(home, Database);
    const hosts = object(settings[HOSTS]);
    const byHost = object(settings[PROJECT_IDS]);
    const ids = object(byHost[`local:${home}`] ?? byHost.local);
    // Preserve links saved with the app-server ID when the desktop uses a legacy ID.
    const projectId = (id: string) => typeof ids[id] === "string" && ids[id] ? ids[id] : id;
    const inferFromRoots = !Object.hasOwn(settings, "local-projects");
    let projects: Map<string, CodexProject>;
    if (!inferFromRoots) {
      projects = desktopProjects(settings["local-projects"], projectId);
    } else {
      const path = newestCodexIndex(home);
      if (!path) return null;
      db = new Database(path, { readOnly: true });
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'").get()) return null;
      projects = projectsIn(db);
      if (db.prepare("PRAGMA table_info(threads)").all().some(row => row.name === "project_id")) {
        for (const row of db.prepare("SELECT id, project_id FROM threads WHERE project_id IS NOT NULL AND project_id <> ''").all()) {
          assignments.set(String(row.id), projects.get(String(row.project_id)) ?? null);
        }
      }
    }

    for (const [thread, entry] of Object.entries(object(settings[ASSIGNMENTS]))) {
      const link = object(entry);
      const id = typeof entry === "string" ? entry : link.projectId;
      const local = (!link.projectKind || link.projectKind === "local") && (!hosts[thread] || hosts[thread] === "local");
      const project = local && typeof id === "string" ? projects.get(projectId(id)) : null;
      assignments.set(thread, project ?? null);
    }
    const projectless = settings[PROJECTLESS];
    if (Array.isArray(projectless)) {
      for (const thread of projectless) if (typeof thread === "string") assignments.set(thread, null);
    }
    return { projects, assignments, inferFromRoots };
  } catch {
    // A locked or corrupt store cannot grant new group access. Leave queued sends paused.
    return { projects: new Map(), assignments: new Map(), unavailable: true };
  } finally {
    db?.close();
  }
}

function group(project: CodexProject | null | undefined): LocalSessionGroup | null {
  return project ? { id: project.id, label: project.name, path: null } : null;
}

/** Legacy Codex: prefer the deepest root, then its primary owner. Never resolve a tie by sidebar order. */
export function codexProjectGroup(projects: Iterable<CodexProject>, path: string | null): LocalSessionGroup | null {
  if (!path) return null;
  let best: CodexProject | undefined;
  let length = -1;
  let primary = false;
  for (const project of projects) {
    for (const [index, root] of project.roots.entries()) {
      const base = trimSeparators(root);
      if (!base || base.length < length || !isSameOrInside(path, base)) continue;
      if (base.length > length || (index === 0 && !primary)) {
        best = project;
        length = base.length;
        primary = index === 0;
      } else if ((index === 0) === primary && best?.id !== project.id) {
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
  const directory = createDirectoryResolver();
  return ({ conversationId, workspacePath }) => {
    const assigned = state.assignments.get(conversationId);
    if (assigned !== undefined || !state.inferFromRoots) return group(assigned);
    return codexProjectGroup(state.projects.values(), directory(workspacePath));
  };
}
