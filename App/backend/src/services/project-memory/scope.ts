import type { DatabaseSync } from "node:sqlite";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import type { Session } from "./contracts.js";

function canonical(path: string): string {
  const absolute = resolve(path);
  try { return realpathSync.native(absolute); } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonical(parent), basename(absolute));
  }
}

function contains(folder: string, cwd: string) {
  const path = relative(folder, cwd);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

// The desktop workspace picker uses the built-in agent's WebUI project registry.
function workspaceFolders() {
  const homePath = (path: string) => path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  const dir = process.env.MEMMY_AGENT_DATA_DIR || dirname(process.env.MEMMY_CONFIG || "~/.memmy/config.yaml");
  const file = join(homePath(dir), "webui", "projects.json");
  const result = new Map<string, string>();
  try {
    if (statSync(file).size > 8 * 1024 * 1024) return result;
    const registry = JSON.parse(readFileSync(file, "utf8"));
    for (const p of registry.projects) {
      if (p?.state === "active" && typeof p.id === "string" && typeof p.root_path === "string" && isAbsolute(p.root_path)) {
        result.set(p.id, canonical(p.root_path));
      }
    }
  } catch { /* A standalone installation may have no workspace registry. */ }
  return result;
}

// null means the source has a selection in this project but this thread is
// outside it. Never let an overlapping workspace silently override that choice.
export type LinkedScopes = Map<string, { groupId: string | null; revision: number } | null>;
type ResolveLinks = (account: string, native: Session) => Promise<LinkedScopes>;

export class ProjectMemoryScope {
  private collaborationWorkspaces?: (account: string) => ReadonlyMap<string, string>;
  private resolveLinks?: ResolveLinks;

  constructor(private db: DatabaseSync) {}

  setLinkedScopes(resolve: ResolveLinks) {
    this.resolveLinks = resolve;
  }

  setCollaborationWorkspaces(read: (account: string) => ReadonlyMap<string, string>) {
    this.collaborationWorkspaces = read;
  }

  bindings(account: string, project: string) {
    this.syncCollaborationWorkspaces(account, this.collaborationWorkspaces ? workspaceFolders() : undefined);
    const rows = this.db.prepare("SELECT kind, location FROM project_memory_bindings WHERE account=? AND project=? ORDER BY location").all(account, project);
    const locations = (...kinds: string[]) => [...new Set(rows.filter(row => kinds.includes(String(row.kind))).map(row => String(row.location)))];
    return { project_id: project, workspace_ids: locations("workspace", "collab_workspace"), folder_paths: locations("folder") };
  }

  replace(account: string, project: string, workspaces: string[], folders: string[]) {
    const requested = { workspace: new Set(workspaces), folder: new Set(folders.map(canonical)) };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare("SELECT binding_id, kind, location FROM project_memory_bindings WHERE account=? AND project=? AND kind IN ('workspace','folder')").all(account, project);
      for (const row of rows) {
        if (!requested[row.kind as keyof typeof requested].has(String(row.location))) {
          this.db.prepare("DELETE FROM project_memory_bindings WHERE binding_id=?").run(Number(row.binding_id));
        }
      }
      const insert = this.db.prepare("INSERT OR IGNORE INTO project_memory_bindings(account,project,kind,location) VALUES(?,?,?,?)");
      for (const [kind, values] of Object.entries(requested)) for (const value of values) insert.run(account, project, kind, value);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.bindings(account, project);
  }

  open(account: string, s: Session, firstTurn = false) {
    // Some hosts report their workspace on the first prompt, after session_start.
    if (!firstTurn && !s.cwd && !s.workspace_id && !s.workspace_roots?.length) return;
    const roots = !s.cwd && s.workspace_roots?.length ? [...new Set(s.workspace_roots.map(canonical))] : null;
    // Agent group IDs may use the original spelling (e.g. /var vs /private/var).
    // Only backfill it when it resolves to the previously pinned folder.
    this.db.prepare(`INSERT INTO project_memory_sessions(account,source,conversation,workspace,folder,workspace_roots,native_conversation,native_folder)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account,source,conversation) DO UPDATE SET
        native_conversation=coalesce(native_conversation,excluded.native_conversation),
        native_folder=coalesce(native_folder,CASE WHEN folder=excluded.folder THEN excluded.native_folder END)
      WHERE (native_conversation IS NULL AND excluded.native_conversation IS NOT NULL)
         OR (native_folder IS NULL AND folder=excluded.folder)`)
      .run(account, s.source, s.conversation_id, s.workspace_id ?? null, s.cwd ? canonical(s.cwd) : null,
        roots ? JSON.stringify(roots) : null, s.native_conversation_id ?? null, s.cwd ?? null);
  }

  hasLocation(account: string, session: Session): boolean {
    const location = this.location(account, session);
    return Boolean(location?.folder || location?.workspace || location?.workspace_roots);
  }

  /** A Codex CLI has the native thread id. Reuse the launch folder pinned by its Memory v2 hook. */
  workspaceSession(account: string, session: Session): Session {
    if (session.source !== "codex" || this.location(account, session)) return session;
    const stored = this.db.prepare(`SELECT conversation FROM project_memory_sessions
      WHERE account=? AND source=? AND native_conversation=? AND conversation NOT LIKE 'manual:%'
      ORDER BY rowid DESC LIMIT 1`).get(account, session.source, session.conversation_id);
    return stored ? { ...session, conversation_id: String(stored.conversation) } : session;
  }

  async workspaceProjects(account: string, cwd: string, session?: Session) {
    if (session) return (await this.resolve(account, this.workspaceSession(account, session), cwd)).projects();
    return [...new Set(this.matchesLocation(account, { folder: canonical(cwd) }).map(row => String(row.project)))];
  }

  private location(account: string, s: Session) {
    return this.db.prepare("SELECT workspace,folder,workspace_roots,native_conversation,native_folder FROM project_memory_sessions WHERE account=? AND source=? AND conversation=?")
      .get(account, s.source, s.conversation_id);
  }

  private syncCollaborationWorkspaces(account: string, registry?: ReadonlyMap<string, string>) {
    if (!registry || !this.collaborationWorkspaces) return;
    const current = this.collaborationWorkspaces(account);
    const rows = this.db.prepare("SELECT binding_id, project, location FROM project_memory_bindings WHERE account=? AND kind='collab_workspace'").all(account);
    const stored = new Map(rows.map(row => [String(row.project), String(row.location)]));
    const obsolete = rows.filter(row => !registry.has(String(row.location)) || current.get(String(row.project)) !== row.location);
    const added = [...current].filter(([project, workspace]) => registry.has(workspace) && stored.get(project) !== workspace);
    if (!obsolete.length && !added.length) return;

    // Keep binding IDs stable so turns in progress retain their original scope.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const remove = this.db.prepare("DELETE FROM project_memory_bindings WHERE binding_id=?");
      for (const row of obsolete) remove.run(Number(row.binding_id));
      const insert = this.db.prepare("INSERT OR IGNORE INTO project_memory_bindings(account,project,kind,location) VALUES(?,?,'collab_workspace',?)");
      for (const [project, workspace] of added) insert.run(account, project, workspace);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private matchesLocation(account: string, session: NonNullable<ReturnType<ProjectMemoryScope["location"]>>) {
    let registry = this.collaborationWorkspaces ? workspaceFolders() : undefined;
    this.syncCollaborationWorkspaces(account, registry);
    const bindings = this.db.prepare("SELECT binding_id, project, kind, location FROM project_memory_bindings WHERE account=? ORDER BY project,binding_id").all(account);
    if (!bindings.length) return [];
    const folders: string[] = session.folder ? [String(session.folder)] : JSON.parse(String(session.workspace_roots ?? "[]"));
    const workspaceOnly = !folders.length && !!session.workspace;
    if (workspaceOnly || bindings.some(row => row.kind === "workspace")) registry ??= workspaceFolders();
    if (workspaceOnly) {
      const root = registry?.get(String(session.workspace));
      if (root) folders.push(root);
    }
    return bindings.filter(row => {
      const isWorkspace = row.kind === "workspace" || row.kind === "collab_workspace";
      if (isWorkspace && session.workspace === row.location) return true;
      const folder = isWorkspace ? registry?.get(String(row.location)) : String(row.location);
      return folder && folders.some(cwd => contains(folder, cwd));
    });
  }

  async resolve(account: string, s: Session, fallbackFolder?: string) {
    const stored = this.location(account, s);
    const location = fallbackFolder && !(stored?.folder || stored?.workspace || stored?.workspace_roots)
      ? { folder: canonical(fallbackFolder) } : stored;
    const native: Session = {
      source: s.source, conversation_id: String(stored?.native_conversation ?? s.conversation_id),
      cwd: location?.folder ? String(stored?.native_folder ?? location.folder) : undefined,
      workspace_roots: stored?.workspace_roots ? JSON.parse(String(stored.workspace_roots)) : undefined
    };
    const links: LinkedScopes = await this.resolveLinks?.(account, native) ?? new Map();
    const matches: { project: string; key: string | number }[] = [];
    if (location) for (const row of this.matchesLocation(account, location)) {
      const project = String(row.project);
      if (!links.has(project)) matches.push({ project, key: Number(row.binding_id) });
    }
    for (const [project, link] of links) {
      if (link) matches.push({ project, key: JSON.stringify([project, link.revision, native.conversation_id, link.groupId]) });
    }
    // Old snapshots contain numeric binding IDs. Keep those valid and give
    // each linked grant its own key so moves cannot expand an in-flight turn.
    const projects = (turn?: string, start = false, linkedOnly = false) => {
      const eligible = linkedOnly ? matches.filter(m => links.get(m.project)) : matches;
      if (!turn) return [...new Set(eligible.map(m => m.project))];
      const key = [account, s.source, s.conversation_id, turn];
      if (start) this.db.prepare("INSERT OR IGNORE INTO project_memory_turns(account,source,conversation,turn,bindings,started) VALUES(?,?,?,?,?,?)")
        .run(...key, JSON.stringify(eligible.map(m => m.key)), new Date().toISOString());
      const row = this.db.prepare("SELECT bindings FROM project_memory_turns WHERE account=? AND source=? AND conversation=? AND turn=?").get(...key);
      const snapshot = new Set<string | number>(row ? JSON.parse(String(row.bindings)) : []);
      return [...new Set(eligible.filter(m => snapshot.has(m.key)).map(m => m.project))];
    };
    return { native, links, projects };
  }

  async projects(account: string, s: Session, turn?: string, start = false) {
    return (await this.resolve(account, s)).projects(turn, start);
  }

  markIndex(account: string, s: Session, needed: boolean) {
    this.db.prepare("UPDATE project_memory_sessions SET needs_index=? WHERE account=? AND source=? AND conversation=?")
      .run(Number(needed), account, s.source, s.conversation_id);
  }

  needsIndex(account: string, s: Session) {
    return !!this.db.prepare("SELECT needs_index FROM project_memory_sessions WHERE account=? AND source=? AND conversation=?")
      .get(account, s.source, s.conversation_id)?.needs_index;
  }
}
