import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { NativeSources } from "../../../src/service/l3-field/native-sources.js";
import type { SessionRecord } from "../../../src/storage/repositories.js";
import { resolveCursorDataPaths } from "../../../src/agent-source/agent-paths.js";

let homeDir: string, root: string, reader: NativeSources;
function data(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}
function database(file: string, sql: string) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}
function lookup(source: string, id: string, meta: Record<string, unknown> = {}) {
  return reader.resolve({
    id,
    source,
    userId: "test",
    workspacePath: root,
    conversationId: source + "-memory-" + id,
    meta
  } as SessionRecord);
}
beforeEach(() => {
  homeDir = realpathSync(mkdtempSync(join(tmpdir(), "field-metadata-")));
  root = join(homeDir, "work");
  mkdirSync(root);
  for (const key of [
    "APPDATA",
    "XDG_CONFIG_HOME",
    "CLAUDE_CONFIG_DIR",
    "MEMMY_HOME",
    "DSH_HOME",
    "XDG_DATA_HOME",
    "HERMES_HOME",
    "OPENCLAW_STATE_DIR"
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv("HERMES_HOME", join(homeDir, ".hermes"));
  reader = new NativeSources({ machineId: "local", homeDir }, () => [
    { id: "one", rootPath: root, name: "First" },
    { id: "two", rootPath: root, name: "Second" }
  ]);
});
afterEach(() => {
  reader.close();
  vi.unstubAllEnvs();
  rmSync(homeDir, { recursive: true, force: true });
});
describe("native membership", () => {
  it("resolves Cursor folders, named workspaces and Claude initial cwd without conflating overlapping roots", () => {
    const cursor = resolveCursorDataPaths({ homeDirectory: homeDir });
    database(
      cursor.globalStateDbPath,
      "CREATE TABLE composerHeaders(composerId,workspaceId);INSERT INTO composerHeaders VALUES('a','simple'),('b','multi'),('c','empty-window')"
    );
    data(join(cursor.workspaceStorageDirectory, "simple", "workspace.json"), { folder: pathToFileURL(root).href });
    const workspace = join(homeDir, "review.code-workspace");
    data(workspace, { folders: [{ path: "work" }, { path: "docs" }] });
    data(join(cursor.workspaceStorageDirectory, "multi", "workspace.json"), {
      workspace: pathToFileURL(workspace).href
    });
    data(join(homeDir, ".claude/projects/p/test.jsonl"), { cwd: root, slug: "title" });
    const single = lookup("cursor", "a");
    expect(single.basis).toBe("workspace");
    expect(lookup("claude_code", "test").scope?.id).toBe(single.scope?.id);
    expect(lookup("cursor", "c").basis).toBe("none");
    const many = lookup("cursor", "b");
    expect(many.scope?.id).not.toBe(single.scope?.id);
    expect(many.scope?.roots).toEqual([join(homeDir, "docs"), root]);
    expect(many.workspace).toBe(workspace);
    expect(lookup("cursor", "missing").basis).toBe("unknown");
  });
  it("keeps explicit DeepSeek and Memmy groups separate when paths coincide", () => {
    data(join(homeDir, ".dsh/storages/workspace.json"), {
      tables: { workspaces: { one: { path: root, title: "DSH", sessionIds: ["grouped"] } } }
    });
    expect(lookup("deepseek_harness", "solo").basis).toBe("workspace");
    const grouped = lookup("deepseek_harness", "grouped");
    expect(grouped.scope?.name).toBe("DSH");
    data(join(homeDir, ".memmy/workspace/sessions/old_file.jsonl"), {
      key: "old:file",
      metadata: { webuiProjectId: "one" }
    });
    const a = lookup("memmy-agent", "old:file");
    const b = lookup("memmy-agent", "new", { webuiProjectId: "two" });
    expect([a.scope?.name, b.scope?.name]).toEqual(["First", "Second"]);
    expect(new Set([a.scope?.id, b.scope?.id, grouped.scope?.id]).size).toBe(3);
    expect(lookup("memmy-agent", "empty", { webuiProjectId: null }).basis).toBe("none");
  });
  it("honors OpenCode workspace boundaries and handles global sessions separately", () => {
    database(
      join(homeDir, ".local/share/opencode/opencode.db"),
      "CREATE TABLE session(id,project_id,workspace_id,directory);CREATE TABLE project(id,name,worktree);CREATE TABLE workspace(id,name,project_id,directory);INSERT INTO session VALUES('a','global',null,NULL),('b','p','w',NULL);INSERT INTO project VALUES('p','App',NULL);INSERT INTO workspace VALUES('w','Feature','p','/work/feature')"
    );
    expect(lookup("opencode", "a").basis).toBe("workspace");
    expect(lookup("opencode", "b").scope?.name).toBe("Feature");
  });
  it("reads Antigravity explicit opt-outs and authenticated project roots", () => {
    database(
      join(homeDir, ".gemini/antigravity/conversation_summaries.db"),
      "CREATE TABLE conversation_summaries(conversation_id,project_id,title,workspace_uris);INSERT INTO conversation_summaries VALUES('a','p','Review','[]'),('b','outside-of-project','Other','[]')"
    );
    data(join(homeDir, ".gemini/config/projects/p.json"), {
      name: "Docs",
      projectResources: { resources: [{ local: { folderUri: pathToFileURL(root).href } }] }
    });
    expect(lookup("antigravity", "a").scope).toMatchObject({ roots: [root], name: "Docs" });
    expect(lookup("antigravity", "b").basis).toBe("none");
  });
  it("reads Hermes registered projects by folder, leaving absent sources unknown", () => {
    database(
      join(homeDir, ".hermes/state.db"),
      "CREATE TABLE sessions(id,cwd,git_repo_root,title);INSERT INTO sessions VALUES('a',NULL,NULL,'Demo')"
    );
    const file = join(homeDir, ".hermes/projects.db");
    database(
      file,
      "CREATE TABLE projects(id,name,primary_path,archived);CREATE TABLE project_folders(project_id,path);INSERT INTO projects VALUES('p','Team',null,1)"
    );
    const db = new Database(file);
    db.prepare("INSERT INTO project_folders VALUES ('p',?)").run(root);
    db.close();
    expect(lookup("hermes", "a").scope).toMatchObject({ name: "Team", historical: true });
    expect(lookup("hermes", "missing").basis).toBe("unknown");
  });
  it("looks up OpenClaw by key and current id, never inferring a project from its default directory", () => {
    database(
      join(homeDir, ".openclaw/agents/main/agent/openclaw-agent.sqlite"),
      "CREATE TABLE session_nodes(session_key,current_session_id,project_id);INSERT INTO session_nodes VALUES('agent:main:one','session','p'),('agent:main:two','none',NULL)"
    );
    database(
      join(homeDir, ".openclaw/state/openclaw.sqlite"),
      "CREATE TABLE projects(id,display_name,repo_root);INSERT INTO projects VALUES('p','Assistant',NULL)"
    );
    expect(lookup("openclaw", "agent:main:one").scope?.name).toBe("Assistant");
    expect(lookup("openclaw", "session").scope?.name).toBe("Assistant");
    expect(lookup("openclaw", "none").basis).toBe("none");
    expect(lookup("openclaw", "absent").basis).toBe("unknown");
  });
});
