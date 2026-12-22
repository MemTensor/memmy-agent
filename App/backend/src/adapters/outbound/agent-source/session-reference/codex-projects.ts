import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface CodexProject {
  id: string;
  name: string;
  roots: string[];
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

/** A sidebar move can change only the desktop settings, leaving every rollout untouched. */
export function codexMetadataVersion(sessionsRoot: string): string | null {
  const home = dirname(sessionsRoot);
  try {
    const index = newestCodexIndex(home);
    const desktop = join(home, GLOBAL_STATE);
    const files = [index, desktop + ".sqlite"].flatMap(path => path ? [path, path + "-wal"] : []);
    files.push(desktop + ".json");
    return files.map(path => {
      const info = statSync(path, { throwIfNoEntry: false });
      return info ? `${path}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` : "";
    }).join("|");
  } catch {
    return null;
  }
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

function desktopSettings(home: string): Record<string, unknown> {
  const path = join(home, GLOBAL_STATE);
  if (!existsSync(path + ".sqlite")) {
    return existsSync(path + ".json") ? JSON.parse(readFileSync(path + ".json", "utf8")) : {};
  }
  const db = new DatabaseSync(path + ".sqlite", { readOnly: true });
  try {
    const rows = db.prepare("SELECT key, value FROM settings WHERE scope='global' AND key IN (?,?,?,?)")
      .all(ASSIGNMENTS, PROJECTLESS, PROJECT_IDS, HOSTS);
    return Object.fromEntries(rows.map(row => [row.key, JSON.parse(String(row.value))]));
  } finally {
    db.close();
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A missing key permits directory inference. An explicit null must stay outside local projects. */
function desktopAssignments(home: string, projects: Map<string, CodexProject>, byThread: Map<string, CodexProject | null>) {
  const settings = desktopSettings(home);
  const hosts = object(settings[HOSTS]);
  const byHost = object(settings[PROJECT_IDS]);
  // Keep existing links keyed by the app-server project ID when the desktop still uses legacy IDs.
  const ids = object(byHost[`local:${home}`] ?? byHost.local);
  for (const [thread, assignment] of Object.entries(object(settings[ASSIGNMENTS]))) {
    const { projectKind, projectId } = object(assignment);
    const id = typeof assignment === "string" ? assignment : projectId;
    const local = (!projectKind || projectKind === "local") && (!hosts[thread] || hosts[thread] === "local");
    const mapped = typeof id === "string" ? ids[id] : undefined;
    const project = local && typeof id === "string"
      ? projects.get(id) ?? (typeof mapped === "string" ? projects.get(mapped) : null)
      : null;
    byThread.set(thread, project ?? null);
  }
  const projectless = settings[PROJECTLESS];
  if (Array.isArray(projectless)) {
    for (const thread of projectless) if (typeof thread === "string") byThread.set(thread, null);
  }
}

/** The desktop records sidebar assignments independently of the app-server index and the launch directory. */
export function readCodexMembership(home: string) {
  let db: DatabaseSync | undefined;
  try {
    const path = newestCodexIndex(home);
    if (!path) return null;
    db = new DatabaseSync(path, { readOnly: true });
    const projects = projectsIn(db);
    const byThread = new Map<string, CodexProject | null>();
    if (db.prepare("PRAGMA table_info(threads)").all().some(row => row.name === "project_id")) {
      for (const row of db.prepare("SELECT id, project_id FROM threads WHERE project_id IS NOT NULL AND project_id <> ''").all()) {
        byThread.set(String(row.id), projects.get(String(row.project_id)) ?? null);
      }
    }
    try {
      desktopAssignments(home, projects, byThread);
    } catch {
      // A locked or invalid settings store must not expand a group via an obsolete cwd.
      return { projects: [], byThread: new Map<string, CodexProject | null>() };
    }
    return { projects: [...projects.values()], byThread };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export function readCodexProjects(home: string): CodexProject[] | null {
  let db: DatabaseSync | undefined;
  try {
    const path = newestCodexIndex(home);
    if (!path) return null;
    db = new DatabaseSync(path, { readOnly: true });
    return [...projectsIn(db).values()];
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
