import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { vi } from "vitest";
import { MemoryDb } from "../../../src/index.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { FieldPanel } from "../../../src/service/l3-field/field-panel.js";
import { rebuildFieldIndex } from "../../../src/service/l3-field/field-index.js";
import { FieldPanelOutputSchema } from "../../../src/contracts/index.js";
import type { LlmClient } from "../../../src/model/types.js";
import { ProjectEnvironmentService } from "../../../src/service/project-environment/project-environment-service.js";

export const at = "2026-01-02T12:00:00.000Z",
  machine = "m".repeat(64);
export function setup(onDisk = false) {
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "field-")));
  const db = new MemoryDb({ path: onDisk ? join(homeDir, "field.sqlite") : ":memory:" });
  const root = join(homeDir, "repo");
  mkdirSync(root);
  writeFileSync(join(root, "package.json"), '{"name":"demo","scripts":{"test":"vitest run"}}');
  writeFileSync(join(root, "index.ts"), "export const foo=1;");
  const dir = join(homeDir, ".codex");
  mkdirSync(dir);
  vi.stubEnv("CODEX_HOME", dir);
  const meta = new Database(join(dir, ".codex-global-state.sqlite"));
  meta.exec("CREATE TABLE settings(scope TEXT,key TEXT PRIMARY KEY,value TEXT)");
  const put = (key: string, value: unknown) =>
    meta.prepare("INSERT OR REPLACE INTO settings VALUES ('global',?,?)").run(key, JSON.stringify(value));
  const projects = {
    a: { id: "a", name: "Main", rootPaths: [root] },
    b: { id: "b", name: "Plugin", rootPaths: [root] }
  };
  put("local-projects", projects);
  put("thread-project-assignments", { parent: { projectId: "a" }, other: { projectId: "a" } });
  const threads = new Database(join(dir, "state_5.sqlite"));
  threads.exec(
    "CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,attached_thread_parent_id TEXT); INSERT INTO threads VALUES('side','Side',NULL,'parent')"
  );
  const repos = new Repositories(db.db);
  const unit = repos.l3Field.ensureProjectUnit({
    userId: "__memmy_device_memory__",
    machineId: machine,
    project: { identity: "dir:" + root, checkoutRoot: root, displayName: "Repo", source: "folder" }
  });
  for (const id of ["side", "other"]) {
    db.db
      .prepare(
        "INSERT INTO sessions(id,user_id,source,profile_id,conversation_id,opened_at,last_seen_at,updated_at) VALUES (?,'__memmy_device_memory__','codex','p',?,?,?,?)"
      )
      .run(id, id, at, at, at);
    db.db
      .prepare(
        `INSERT INTO memories(id,user_id,timeline,session_id,memory_layer,memory_value,info_json,created_at,updated_at)
      VALUES (?,'__memmy_device_memory__',?,?,'L1','memo','{"summary":"A stored summary"}',?,?)`
      )
      .run(id, at, id, at, at);
    db.db
      .prepare(
        "INSERT INTO episodes(id,user_id,session_id,title,status,turn_count,opened_at,updated_at) VALUES (?,'__memmy_device_memory__',?,?,'closed',3,?,?)"
      )
      .run(id, id, "Review " + id, at, at);
    db.db
      .prepare(
        "INSERT INTO raw_turns(id,user_id,session_id,episode_id,turn_id,created_at) VALUES (?,'__memmy_device_memory__',?,?,?,?)"
      )
      .run(id, id, id, id, at);
    db.db.prepare("INSERT INTO l3_world_model_input_traces VALUES (?,1,?,?,?,?)").run(id, id, id, id, at);
  }
  const item = (ids = ["side"], content = "文档有两种格式") => {
    const i = repos.l3Field.insertItem({
      unitKey: unit.unitKey,
      kind: "env_fact",
      content,
      evidence: { fragmentIds: [], l1MemoryIds: ids },
      evidenceAt: at
    });
    repos.l3Field.refreshSnapshot(unit.unitKey);
    return i;
  };
  const scan = () => Array.from(rebuildFieldIndex(repos, { machineId: machine, homeDir }, () => true));
  const complete = vi.fn<LlmClient["complete"]>();
  const llm = { complete, isConfigured: () => true } as unknown as LlmClient;
  const panel = new FieldPanel({
    repos,
    machine,
    tasks: { skillTaskConversation: vi.fn() },
    enabled: () => true,
    projects: new ProjectEnvironmentService({ repos, llm }),
    probe: vi.fn()
  });
  const catalog = async () =>
    FieldPanelOutputSchema.parse(await panel.run({ op: "catalog" })).projects!.filter((p) => p.kind !== "machine");
  const close = () => {
    threads.close();
    meta.close();
    db.close();
    rmSync(homeDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  };
  return { homeDir, repos, root, item, scan, put, projects, catalog, panel, unit, complete, llm, close };
}
