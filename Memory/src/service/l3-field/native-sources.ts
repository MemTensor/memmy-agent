import Database from "better-sqlite3";
import { closeSync, openSync, readSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import * as paths from "../../agent-source/agent-paths.js";
import { sha256Hex } from "../../contracts/index.js";
import type { SessionRecord } from "../../storage/repositories.js";
import { isPathWithin } from "./project-resolver.js";
import { sessionWorkingDirectory, type L3FieldEnvironment } from "./session-units.js";
import type { L3UserProject } from "./types.js";

export type FieldScope = {
  id: string;
  owner: string;
  machine: string;
  kind: "project" | "workspace" | "machine";
  name: string;
  roots: string[];
  native?: string;
  agent?: string;
  historical?: boolean;
  revoked?: boolean;
};
export interface FieldOrigin {
  agent: string;
  native: string;
  parent?: string;
  title?: string;
  cwd?: string;
  workspace?: string;
  basis: "direct" | "parent" | "none" | "unknown" | "workspace" | "revoked";
  scope?: FieldScope;
}
type Project = { id: string; name: string; roots: string[]; revoked?: boolean; historical?: boolean };
type Row = Record<string, unknown>;
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const obj = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const safeId = (v: string) => /^[\w.-]+$/.test(v) && v !== "." && v !== "..";
function read(path: string) {
  if (statSync(path).size > 32 * 1024 * 1024) throw new Error("Project index too large");
  return obj(JSON.parse(readFileSync(path, "utf8")));
}
function files(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((f) => !f.isSymbolicLink());
  } catch {
    return [];
  }
}
function head(path: string, size: number) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(size);
    return buf.toString("utf8", 0, readSync(fd, buf, 0, size, 0)).split("\n");
  } finally {
    closeSync(fd);
  }
}
export function localPath(raw: unknown): string | undefined {
  let value = text(raw);
  if (!value) return;
  try {
    if (value.startsWith("file:")) value = fileURLToPath(value);
  } catch {
    return;
  }
  if (!isAbsolute(value) || /[\0\r\n]/.test(value)) return;
  try {
    value = realpathSync.native(value);
  } catch {
    value = normalize(value);
  }
  return process.platform === "win32" ? value.toLowerCase() : value;
}
function roots(values: unknown[]) {
  return [...new Set(values.map(localPath).filter((v): v is string => !!v))];
}
export function nativeId(s: SessionRecord) {
  const key = s.conversationId || s.hostSessionKey || s.id;
  const prefix = s.source + "-memory-";
  return key.startsWith(prefix) ? key.slice(prefix.length) : key;
}
export function fieldId(...parts: unknown[]) {
  return "field:" + sha256Hex(JSON.stringify(parts));
}

// A short-lived snapshot per maintenance pass. The adapters never open an agent
// store for writing. Missing fields, lock errors and unknown formats are not removals.
export class NativeSources {
  // Only stable observations can be skipped. Include WAL changes from the
  // native app, even when no new turns were captured by Memmy.
  private codexIndex() {
    const dir = paths.resolveCodexHomeDirectory(this.opts);
    const file = this.once(
      "thread-db",
      () =>
        files(dir)
          .map((f) => f.name)
          .filter((v) => /^state_\d+\.sqlite$/.test(v))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]
    );
    return { dir, file };
  }
  revision(agent: string) {
    return this.once("revision:" + agent, () => {
      if (agent === "claude_code") return "initial-directory";
      const stores: string[] = [];
      if (agent === "codex") {
        const { dir, file } = this.codexIndex();
        stores.push(join(dir, ".codex-global-state.sqlite"));
        if (file) stores.push(join(dir, file));
      }
      if (agent === "opencode") stores.push(paths.resolveOpencodeDatabasePath(this.opts));
      if (agent === "hermes") {
        const dir = paths.resolveHermesHomeDirectory(this.opts);
        stores.push(join(dir, "state.db"), join(dir, "projects.db"));
      }
      if (agent === "deepseek_harness")
        stores.push(join(paths.resolveDeepseekHarnessHomeDirectory(this.opts), "storages/workspace.json"));
      if (!stores.length) return;
      const files = stores.flatMap((path) => [path, path + "-wal"]);
      return sha256Hex(
        JSON.stringify(
          files.map((file) => {
            try {
              const { ino, mtimeNs, size } = statSync(file, { bigint: true });
              return [file, String(ino), String(mtimeNs), String(size)];
            } catch {
              return null;
            }
          })
        )
      );
    });
  }
  private connections = new Map<string, Database.Database | null>();
  private cache = new Map<string, unknown>();
  private opts: paths.ResolveAgentPathOptions;
  private memmy: string;
  constructor(
    private env: L3FieldEnvironment,
    private registry: (owner: string) => L3UserProject[]
  ) {
    this.opts = { homeDirectory: env.homeDir };
    this.memmy = process.env.MEMMY_HOME || join(env.homeDir, ".memmy");
  }
  close() {
    for (const db of this.connections.values()) db?.close();
  }
  private once<T>(key: string, load: () => T): T {
    if (!this.cache.has(key)) this.cache.set(key, load());
    return this.cache.get(key) as T;
  }
  private db(file: string) {
    if (!this.connections.has(file)) {
      try {
        this.connections.set(file, new Database(file, { readonly: true, fileMustExist: true, timeout: 30 }));
      } catch {
        this.connections.set(file, null);
      }
    }
    const db = this.connections.get(file);
    if (!db) throw new Error("Source unavailable");
    return db;
  }

  resolve(s: SessionRecord): FieldOrigin {
    const agent = s.source,
      native = nativeId(s),
      owner = s.userId,
      machine = this.env.machineId;
    const location = sessionWorkingDirectory(s);
    const out: FieldOrigin = {
      agent,
      native,
      basis: "unknown",
      cwd: location.cwd ?? undefined,
      title: text(s.meta.sessionTitle) ?? text(s.meta.title)
    };
    const none = () => ({ ...out, basis: "none" as const });
    function project(p: Project, inherited = false): FieldOrigin {
      return {
        ...out,
        basis: p.revoked ? "revoked" : inherited ? "parent" : "direct",
        scope: { ...p, id: fieldId(owner, agent, p.id), owner, machine, kind: "project", native: p.id, agent }
      };
    }
    function workspace(dirs: unknown[], file?: string): FieldOrigin {
      const r = roots(dirs).sort();
      if (!r.length || r.length !== dirs.length || !location.isLocal) return out;
      out.workspace = file ?? r.join("\n");
      return {
        ...out,
        basis: "workspace",
        scope: {
          owner,
          machine,
          kind: "workspace",
          roots: r,
          id: fieldId(owner, machine, r, file),
          name: file ? basename(file, ".code-workspace") : basename(r[0]!)
        }
      };
    }
    try {
      switch (agent) {
        case "codex": {
          const { dir, file } = this.codexIndex();
          const settings = this.once("codex", () => {
            const db = this.db(join(dir, ".codex-global-state.sqlite"));
            const readKey = (k: string) =>
              JSON.parse(
                (db
                  .prepare("SELECT value FROM settings WHERE scope='global' AND key=?")
                  .pluck()
                  .get(k) as string) ?? "null"
              ) as unknown;
            return {
              projects: obj(readKey("local-projects")),
              assigned: obj(readKey("thread-project-assignments")),
              excluded: new Set(list(readKey("projectless-thread-ids")))
            };
          });
          const visited = new Set<string>();
          let cursor: string | undefined = native;
          while (cursor && !visited.has(cursor) && visited.size < 32) {
            visited.add(cursor);
            let row: Row = {};
            try {
              if (file)
                row = obj(
                  this.db(join(dir, file))
                    .prepare("SELECT title,cwd,attached_thread_parent_id FROM threads WHERE id=?")
                    .get(cursor)
                );
            } catch {
              /* direct assignments still apply */
            }
            const parent = text(row.attached_thread_parent_id);
            if (cursor === native) {
              out.parent = parent;
              out.title = text(row.title) ?? out.title;
              out.cwd ??= localPath(row.cwd);
            }
            if (settings.excluded.has(cursor)) return none();
            const assigned = settings.assigned[cursor];
            if (assigned != null) {
              const id = text(obj(assigned).projectId) ?? text(assigned);
              if (!id) return out;
              const p = obj(settings.projects[id]);
              if (p.access === "revoked") return project({ id, name: id, roots: [], revoked: true });
              if (!text(p.name)) return out;
              return project(
                this.once("codex-project:" + id, () => ({
                  id,
                  name: text(p.name)!,
                  roots: roots(list(p.rootPaths)),
                  historical: p.deleted === true || p.archived === true || p.status === "deleted"
                })),
                cursor !== native
              );
            }
            cursor = parent;
          }
          return out;
        }
        case "cursor": {
          const dirs = paths.resolveCursorDataPaths(this.opts);
          const row = obj(
            this.db(dirs.globalStateDbPath).prepare("SELECT * FROM composerHeaders WHERE composerId=?").get(native)
          );
          const key = text(row.workspaceId);
          if (!key || !safeId(key)) return out;
          if (key === "empty-window") return none();
          try {
            out.title = text(obj(JSON.parse(String(row.value))).name) ?? out.title;
          } catch {
            /* optional */
          }
          const meta = read(join(dirs.workspaceStorageDirectory, key, "workspace.json"));
          if (meta.folder) return workspace([meta.folder]);
          const file = localPath(meta.workspace);
          if (!file || !file.endsWith(".code-workspace")) return out;
          const config = obj(parse(readFileSync(file, "utf8")));
          return workspace(
            list(config.folders).map((f) => {
              const p = text(obj(f).path);
              return p ? resolve(dirname(file), p) : obj(f).uri;
            }),
            file
          );
        }
        case "claude_code": {
          if (!safeId(native)) return out;
          const dir = paths.resolveClaudeCodeProjectsDirectory(this.opts);
          const candidates = this.once("claude", () =>
            files(dir)
              .filter((f) => f.isDirectory())
              .map((f) => f.name)
          );
          for (const folder of candidates) {
            try {
              const lines = head(join(dir, folder, native + ".jsonl"), 65536);
              for (const line of lines) {
                if (!line) continue;
                const row = obj(JSON.parse(line));
                out.title ??= text(row.customTitle) ?? text(row.slug);
                if (row.cwd) {
                  out.cwd = localPath(row.cwd);
                  return workspace([out.cwd]);
                }
              }
            } catch {
              /* unrelated folder or incomplete final record */
            }
          }
          return workspace([out.cwd]);
        }
        case "deepseek_harness": {
          const groups = this.once(agent, () =>
            obj(
              obj(
                read(join(paths.resolveDeepseekHarnessHomeDirectory(this.opts), "storages/workspace.json")).tables
              ).workspaces
            )
          );
          const matches = Object.entries(groups).filter(([, v]) => list(obj(v).sessionIds).includes(native));
          if (!matches.length) return Object.keys(groups).length ? workspace([out.cwd]) : out;
          if (matches.length > 1) return out;
          const [id, v] = matches[0]!,
            p = obj(v);
          return project({ id, name: text(p.title) ?? basename(String(p.path)), roots: roots([p.path]) });
        }
        case "opencode": {
          const db = this.db(paths.resolveOpencodeDatabasePath(this.opts));
          const row = obj(db.prepare("SELECT * FROM session WHERE id=?").get(native));
          out.title = text(row.title);
          out.cwd ??= localPath(row.directory);
          const wid = text(row.workspace_id),
            pid = text(row.project_id);
          if (!pid) return out;
          if (pid === "global" && !wid) return workspace([out.cwd]);
          const p = obj(db.prepare("SELECT worktree,name FROM project WHERE id=?").get(pid));
          const w = wid
            ? obj(db.prepare("SELECT directory,name FROM workspace WHERE id=? AND project_id=?").get(wid, pid))
            : {};
          const r = roots([w.directory ?? (wid ? out.cwd : p.worktree), row.directory]);
          if (!r.length) return out;
          return project({
            id: JSON.stringify([pid, wid]),
            name: text(w.name) ?? text(p.name) ?? basename(r[0]!),
            roots: r
          });
        }
        case "antigravity": {
          const dir = join(this.env.homeDir, ".gemini");
          const row = obj(
            this.db(join(dir, "antigravity/conversation_summaries.db"))
              .prepare(
                "SELECT project_id,title,workspace_uris FROM conversation_summaries WHERE conversation_id=?"
              )
              .get(native)
          );
          const id = text(row.project_id);
          out.title = text(row.title);
          if (id === "outside-of-project") return none();
          if (!id || !safeId(id)) return out;
          const p = read(join(dir, "config/projects", id + ".json"));
          const paths = list(obj(p.projectResources).resources).flatMap((v) =>
            Object.values(obj(v)).map((f) => obj(f).folderUri)
          );
          return project({
            id,
            name: text(p.name) ?? id,
            roots: roots([...paths, ...list(JSON.parse(text(row.workspace_uris) ?? "[]"))])
          });
        }
        case "hermes": {
          const dir = paths.resolveHermesHomeDirectory(this.opts);
          const row = obj(
            this.db(join(dir, "state.db"))
              .prepare("SELECT cwd,git_repo_root,title FROM sessions WHERE id=?")
              .get(native)
          );
          if (!Object.keys(row).length) return out;
          out.cwd ??= localPath(row.cwd);
          out.title = text(row.title);
          const root = localPath(row.git_repo_root) ?? out.cwd;
          if (!root || root === this.env.homeDir) return none();
          const db = this.db(join(dir, "projects.db"));
          const mappings = this.once(agent, () =>
            db
              .prepare(
                "SELECT p.id,p.name,p.primary_path,f.path,p.archived FROM projects p LEFT JOIN project_folders f ON p.id=f.project_id"
              )
              .all()
              .map(obj)
          );
          const hits = mappings
            .flatMap((p) => roots([p.path, p.primary_path]).map((path) => ({ p, path })))
            .filter(({ path }) => isPathWithin(path, root))
            .sort((a, b) => b.path.length - a.path.length);
          if (!hits.length) return workspace([root]);
          const { p, path } = hits[0]!;
          if (hits.some((h) => h.path === path && h.p.id !== p.id)) return out;
          return project({
            id: String(p.id),
            name: text(p.name) ?? basename(path),
            historical: !!p.archived,
            roots: roots([p.primary_path, ...mappings.filter((v) => v.id === p.id).map((v) => v.path)])
          });
        }
        case "openclaw": {
          const dir = paths.resolveOpenclawStateDirectory(this.opts);
          const key = native.split(":")[1] ?? "main";
          if (!safeId(key)) return out;
          let row: Row = {};
          try {
            const db = this.db(join(dir, "agents", key, "agent/openclaw-agent.sqlite"));
            const node = obj(
              db
                .prepare(
                  "SELECT * FROM session_nodes WHERE session_key=? OR current_session_id=? ORDER BY session_key=? DESC LIMIT 1"
                )
                .get(native, native, native)
            );
            if (node.session_key) {
              row = { projectId: node.project_id, displayName: node.display_name, label: node.label };
              out.parent = text(node.parent_session_key);
              if (node.entry_valid === 0) return out;
            }
          } catch {
            /* Older versions only have sessions.json. */
          }
          if (!Object.keys(row).length) {
            const index = this.once("openclaw:" + key, () =>
              read(join(dir, "agents", key, "sessions/sessions.json"))
            );
            row = obj(index[native] ?? Object.values(index).find((v) => obj(v).sessionId === native));
          }
          out.title = text(row.displayName) ?? text(row.label);
          const id = text(row.projectId) ?? text(obj(row.project).id);
          if (!id) return Object.keys(row).length ? none() : out;
          const p = obj(
            this.db(join(dir, "state/openclaw.sqlite"))
              .prepare("SELECT display_name,repo_root FROM projects WHERE id=?")
              .get(id)
          );
          return p.display_name ? project({ id, name: String(p.display_name), roots: roots([p.repo_root]) }) : out;
        }
        case "memmy-agent":
        case "memmy": {
          let meta = s.meta;
          const key = native.replace(/:/g, "_");
          if (safeId(key)) {
            try {
              const first = obj(
                JSON.parse(head(join(this.memmy, "workspace/sessions", key + ".jsonl"), 65536)[0]!)
              );
              if (first.key === native) meta = obj(first.metadata);
            } catch {
              /* newly opened session */
            }
          }
          out.title = text(meta.title);
          out.cwd ??= localPath(meta.webuiWorkspaceCwd);
          const id = text(meta.webuiProjectId);
          if (!id) return meta.webuiProjectId === null ? none() : out;
          const p = this.registry(owner).find((v) => v.id === id);
          if (p) return project({ id, name: p.name, roots: roots([p.rootPath]) });
          const saved = list(read(join(this.memmy, "webui/projects.json")).projects)
            .map(obj)
            .find((v) => v.id === id && v.state === "active");
          return saved ? project({ id, name: text(saved.name) ?? id, roots: roots([saved.root_path]) }) : out;
        }
        default:
          return out;
      }
    } catch {
      return out;
    }
  }
}
