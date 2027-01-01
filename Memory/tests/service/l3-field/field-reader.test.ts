import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountRuntimeConfig, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";
import { ModelHttpError } from "../../../src/model/http.js";
import { MemoryDb } from "../../../src/index.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { FieldPanel } from "../../../src/service/l3-field/field-panel.js";
import { decideScope, rebuildFieldIndex } from "../../../src/service/l3-field/field-index.js";
import {
  COPY_VERSION,
  protectFact,
  checkCard,
  validatedCard,
  parseResponse
} from "../../../src/service/l3-field/field-copy.js";
import {
  planCards,
  planFieldWork,
  enqueueFieldWork,
  generateFieldWork,
  planIntro
} from "../../../src/service/l3-field/field-generation.js";
import { currentIdentity } from "../../../src/service/l3-field/field-profiles.js";
import { FieldPanelInputSchema, FieldPanelOutputSchema } from "../../../src/contracts/index.js";
import { runMaintenanceWorker } from "../../../src/service/worker/startup-maintenance-thread.js";
import { checkModelSend } from "../../../src/model/request-scope.js";
import type { LlmClient } from "../../../src/model/types.js";
import { ProjectEnvironmentService } from "../../../src/service/project-environment/project-environment-service.js";

const at = "2026-01-02T12:00:00.000Z",
  machine = "m".repeat(64);
function setup() {
  const db = new MemoryDb({ path: ":memory:" });
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "field-")));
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
let x: ReturnType<typeof setup>;
beforeEach(() => {
  x = setup();
});
afterEach(() => x.close());

describe("project ownership and pinned field view", () => {
  it("shows only the stored OS, architecture and shell in the device header, even without a summary model", async () => {
    const unit = x.repos.l3Field.ensureMachineUnit({ userId: x.unit.userId, machineId: machine });
    vi.spyOn(x.llm, "isConfigured").mockReturnValue(false);
    const scope = (await x.panel.run({ op: "catalog" })).projects!.find((p) => p.kind === "machine")!.id;
    const directory = async () => FieldPanelOutputSchema.parse(await x.panel.run({ op: "open", scope })).directories![0]!;
    expect(await directory()).toMatchObject({ hasProfile: false, canGenerate: true });
    x.repos.l3Field.setProfile(unit.unitKey, { text: "- 系统：macOS 26.6.2（arm64）\n- shell：zsh\n- 已安装：git", fingerprint: "fixture" });
    expect((await directory()).deviceSummary).toBe("macOS 26.6.2 · arm64 · zsh");
    expect(x.complete).not.toHaveBeenCalled();
  });
  it("re-resolves attached threads without new messages, preserving direct and explicit opt-outs", async () => {
    x.item();
    x.item(["side", "other"]);
    x.scan();
    expect(await x.catalog()).toMatchObject([{ name: "Main", count: 2, conversations: 2 }]);
    x.put("thread-project-assignments", { parent: { projectId: "b" }, other: { projectId: "a" } });
    x.scan();
    expect((await x.catalog()).map((p) => p.count)).toEqual([1, 1]);
    x.put("thread-project-assignments", { parent: { projectId: "b" }, other: { projectId: "b" } });
    x.scan();
    expect(await x.catalog()).toMatchObject([{ name: "Plugin", count: 2 }]);
    x.put("thread-project-assignments", {
      side: { projectId: "b" },
      parent: { projectId: "a" },
      other: { projectId: "b" }
    });
    x.scan();
    expect(await x.catalog()).toMatchObject([{ name: "Plugin", count: 2 }]);
    x.put("projectless-thread-ids", ["side", "other"]);
    x.scan();
    expect(await x.catalog()).toEqual([]);
    expect(decideScope("a", ["b", undefined])).toMatchObject({ scope: "a", reason: "pending_move" });
    expect(decideScope(undefined, ["b", "a", "a"])).toEqual({ reason: "conflict" });
  });
  it("keeps facts when all evidence is deleted, rechecks access, and blocks stale deletion", async () => {
    const i = x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    const open = await x.panel.run({ op: "open", scope });
    const ref = open.refs![0]!;
    const page = async () =>
      FieldPanelOutputSchema.parse(await x.panel.run({ op: "page", scope, refs: [ref] })).cards!;
    expect((await page())[0]?.evidence).toMatchObject([
      { task: "side", turn: "side", summary: "A stored summary" }
    ]);
    x.repos.db.exec("UPDATE memories SET status='deleted' WHERE memory_layer='L1'");
    x.scan();
    expect((await page())[0]?.evidence).toEqual([]);
    expect((await x.panel.run({ op: "delete", scope, ref: { ...ref, version: "wrong" } })).ok).toBe(false);
    expect((await x.panel.run({ op: "delete", scope, ref })).ok).toBe(true);
    expect((await x.panel.run({ op: "delete", scope, ref })).ok).toBe(false);
    expect(await page()).toEqual([]);
    expect(x.repos.l3Field.suppressed(i.unitKey, i.kind, i.content, at)).toBe(true);
    expect(x.repos.l3Field.suppressed(i.unitKey, i.kind, i.content, "2099-01-01")).toBe(false);
    expect(await x.catalog()).toEqual([]);
  });
  it("performs a resumable on-disk upgrade without leasing the writer for external reads", async () => {
    const path = join(x.homeDir, "reader.sqlite");
    const old = x.repos.l3WorldModels.upsertField({
      userId: x.unit.userId,
      targetField: "general_rules_and_safety_constraints",
      value: "old rule"
    })!;
    x.item();
    x.repos.db.prepare("INSERT INTO field_metadata VALUES ('sessions','1')").run();
    await x.repos.db.backup(path);
    const enabled = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(enabled, 0, 1);
    let held = 0;
    const run = () =>
      runMaintenanceWorker(
        path,
        { type: "fields", environment: { homeDir: x.homeDir, machineId: machine } },
        new AbortController().signal,
        {
          writeEnabled: enabled,
          settings: () => ({ embedAfterCapture: false }),
          acquire: async () => {
            expect(held).toBe(0);
            held++;
            return () => {
              held--;
            };
          }
        }
      );
    await run();
    expect(held).toBe(0);
    const copy = new MemoryDb({ path });
    try {
      expect(copy.db.prepare("SELECT session FROM field_source").pluck().all()).toEqual(["other"]);
      expect(copy.db.prepare("SELECT status FROM memories WHERE id=?").pluck().get(old.id)).toBe("archived");
      await run();
      expect(copy.db.prepare("SELECT count(*) FROM field_source").pluck().get()).toBe(2);
      expect(copy.db.prepare("SELECT count(*) FROM field_request WHERE op='card'").pluck().get()).toBe(1);
      expect(copy.db.prepare("SELECT count(*) FROM field_request WHERE op='intro'").pluck().get()).toBe(1);
      expect(
        copy.db
          .prepare("SELECT count(*) FROM memories WHERE memory_layer='L1' AND status='activated'")
          .pluck()
          .get()
      ).toBe(2);
    } finally {
      copy.close();
    }
  }, 15000);
  it("reserves only the batch write, so a live turn cannot invalidate its WAL snapshot", async () => {
    const path = join(x.homeDir, "concurrent.sqlite");
    const item = x.item();
    await x.repos.db.backup(path);
    const disk = new MemoryDb({ path });
    const other = new Database(path, { timeout: 0 });
    try {
      const repos = new Repositories(disk.db);
      const saveTurn = other.prepare("UPDATE sessions SET last_seen_at=? WHERE id='side'");
      const get = repos.l3Field.getItem.bind(repos.l3Field);
      const check = vi.spyOn(repos.l3Field, "getItem").mockImplementationOnce((id) => {
        const row = get(id);
        // Interleave a second writer after reading the item and before linking it.
        expect(() => saveTurn.run("2026-01-02T15:01:00Z")).toThrow(/locked/);
        return row;
      });
      const steps = rebuildFieldIndex(repos, { homeDir: x.homeDir, machineId: machine }, () => true);
      expect(steps.next().value).toBe("read");
      expect(saveTurn.run("2026-01-02T15:00:00Z").changes).toBe(1);
      Array.from(steps);
      expect(check).toHaveBeenCalledWith(item.id);
      expect(saveTurn.run("2026-01-02T15:01:00Z").changes).toBe(1);
      expect(disk.db.prepare("SELECT scope FROM field_entry WHERE item=?").pluck().get(item.id)).toBeTruthy();
    } finally {
      other.close();
      disk.close();
    }
  });
  it("keeps an explicit historical project but never infers deletion from missing metadata", async () => {
    x.item();
    x.scan();
    x.put("local-projects", null);
    x.scan();
    expect(await x.catalog()).toMatchObject([{ name: "Main", historical: false }]);
    x.put("local-projects", { a: { ...x.projects.a, deleted: true } });
    x.scan();
    expect(await x.catalog()).toMatchObject([{ name: "Main", historical: true }]);
    x.put("projectless-thread-ids", ["parent"]);
    x.scan();
    expect(await x.catalog()).toEqual([]);
  });
  it.each(["side", "other"])("merges OpenCode roots regardless of which session is last (%s)", async (extraSession) => {
    const extra = join(x.homeDir, "checkout2"), workspace = join(x.homeDir, "separate");
    const store = join(x.homeDir, "xdg");
    for (const dir of [extra, workspace, join(store, "opencode")]) mkdirSync(dir, { recursive: true });
    vi.stubEnv("XDG_DATA_HOME", store);
    const meta = new Database(join(store, "opencode/opencode.db"));
    try {
      meta.exec(`
        CREATE TABLE session(id TEXT PRIMARY KEY,project_id TEXT,workspace_id TEXT,directory TEXT);
        CREATE TABLE project(id TEXT PRIMARY KEY,name TEXT,worktree TEXT);
        CREATE TABLE workspace(id TEXT PRIMARY KEY,project_id TEXT,name TEXT,directory TEXT);
      `);
      meta.prepare("INSERT INTO project VALUES('p','Docs',?)").run(x.root);
      meta.prepare("INSERT INTO workspace VALUES('w','p','Release',?)").run(workspace);
      for (const session of ["side", "other"])
        meta.prepare("INSERT INTO session VALUES (?,'p',NULL,?)").run(session, session === extraSession ? extra : x.root);
      x.repos.db.exec("UPDATE sessions SET source='opencode'");
      const { unitKey } = x.repos.l3Field.ensureProjectUnit({
        userId: x.unit.userId, machineId: machine,
        project: { identity: "dir:" + extra, checkoutRoot: extra, displayName: "checkout2", source: "folder" }
      });
      x.repos.l3Field.setProfile(unitKey, { text: "Second checkout profile", fingerprint: "second" });
      x.item(["side"]);
      x.item(["other"]);
      x.scan();
      const scope = (await x.catalog())[0]!.id;
      const rows = async () => (await x.panel.run({ op: "open", scope })).directories!;
      expect((await rows()).map((r) => r.path)).toEqual([x.root, extra]);
      // Upgrade a previously truncated scope even when all source revisions are cached.
      x.repos.db.prepare("UPDATE field_scope SET roots=? WHERE id=?").run(JSON.stringify([x.root]), scope);
      x.scan();
      expect((await rows())[1]).toMatchObject({ path: extra, hasProfile: true, unit: unitKey });
      meta.prepare("UPDATE session SET workspace_id='w' WHERE id=?").run(extraSession);
      x.scan();
      x.scan();
      expect((await rows()).map((r) => r.path)).toEqual([x.root]);
      const moved = (await x.catalog()).find((v) => v.name === "Release")!;
      expect(moved.roots).toEqual([workspace, extra]);
    } finally {
      meta.close();
    }
  });
  it.each(["both", "offline-first", "feature-first"])("pins profile jobs to a checked-out directory (%s)", async (mode) => {
    const main = join(x.homeDir, "main"), feature = join(x.homeDir, "feature");
    for (const path of [main, feature]) {
      mkdirSync(join(path, ".git"), { recursive: true });
      writeFileSync(join(path, ".git", "config"), '[remote "origin"]\nurl = https://example.invalid/org/demo.git');
    }
    const identity = currentIdentity(feature)!;
    expect(identity).toBe(currentIdentity(main));
    const { unitKey: unit } = x.repos.l3Field.ensureProjectUnit({
      userId: x.unit.userId, machineId: machine, project: { identity, checkoutRoot: feature, displayName: "demo", source: "git" }
    });
    x.item();
    const rootPaths = mode === "feature-first" ? [feature, main] : [main, feature];
    x.put("local-projects", { a: { ...x.projects.a, rootPaths } });
    x.scan();
    if (mode === "offline-first") renameSync(main, main + "-detached");
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    const rows = (await x.panel.run({ op: "open", scope })).directories!;
    expect(rows.map((r) => r.unit)).toEqual([unit, unit]);
    expect(rows.find((r) => r.path === feature)?.canGenerate).toBe(true);
    const target = { scope, unit, path: feature };
    const run = (input: unknown) => x.panel.run(FieldPanelInputSchema.parse(input));
    await expect(run({ op: "refresh", scope, unit, revision: 0 })).rejects.toThrow("unavailable");
    await expect(run({ op: "clear", ...target, path: x.root, revision: 0 })).rejects.toThrow("unavailable");
    expect((await run({ op: "profile", ...target })).profile).toMatchObject({ path: feature, accessible: true });
    expect((await run({ op: "refresh", ...target, revision: 0 })).ok).toBe(true);
    const id = x.repos.db.prepare("SELECT job FROM field_profile").pluck().get() as string;
    const job = x.repos.runtime.getJob(id)!;
    expect(job.payload.checkoutRoot).toBe(feature);
    if (mode === "both") x.put("local-projects", { a: { ...x.projects.a, rootPaths: [main] } });
    else renameSync(feature, feature + "-detached");
    x.scan();
    await new ProjectEnvironmentService({ repos: x.repos, llm: x.llm }).processProfileJob(job);
    expect(x.complete).not.toHaveBeenCalled();
  });
  it("offers a first profile only for an eligible unit and never queues work from a read", async () => {
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id, unit = x.unit.unitKey;
    const row = async () => FieldPanelOutputSchema.parse(await x.panel.run({ op: "open", scope })).directories![0];
    expect(await row()).toMatchObject({ hasProfile: false, canGenerate: true, generating: false, revision: 0 });
    const configured = vi.spyOn(x.llm, "isConfigured").mockReturnValue(false);
    const request = { op: "refresh" as const, scope, unit, revision: 0 };
    expect((await row())?.canGenerate).toBe(false);
    expect((await x.panel.run(request)).ok).toBe(false);
    configured.mockReturnValue(true);
    expect((await x.panel.run(request)).ok).toBe(true);
    expect(await row()).toMatchObject({ canGenerate: false, generating: true });
    expect((await x.panel.run(request)).ok).toBe(false);
    x.repos.db.prepare("UPDATE field_profile SET state='unknown' WHERE unit=?").run(unit);
    expect(await row()).toMatchObject({ canGenerate: false, generating: false });
    expect(x.complete).not.toHaveBeenCalled();
  });
  it.each(["manual", "automatic", "legacy", "uncertain"])("handles profile billing on the worker (%s)", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fixture = createMemoryServiceFixture();
    let blocked = true, calls = 0;
    vi.stubGlobal("fetch", async (url: unknown) => {
      if (String(url).endsWith("/credits/v1/summary"))
        return Response.json({ code: 0, data: { account: { spendable: blocked ? "0.00" : "20.00" } } });
      calls++;
      if (blocked) {
        const code = mode === "uncertain" ? "CREDIT_CALL_UNCERTAIN" : "CREDIT_INSUFFICIENT";
        return Response.json({ code, message: code }, { status: mode === "uncertain" ? 502 : 422 });
      }
      const content = JSON.stringify({ op: "create", profile: "### Environment\nTypeScript repo, tested with vitest." });
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
    });
    try {
      x.item();
      x.scan();
      const scope = (await x.catalog())[0]!.id, unit = x.unit.unitKey;
      const path = join(x.homeDir, "credit.sqlite");
      await x.repos.db.backup(path);
      const db = new MemoryDb({ path }), repos = new Repositories(db.db);
      const config = structuredClone(accountRuntimeConfig());
      config.algorithm.l3FieldCognition.enabled = true;
      const service = fixture.createTestMemoryService({
        config, db, mode: "dev", l3FieldEnvironment: () => ({ homeDir: x.homeDir, machineId: machine, tempRoots: [] })
      });
      const req = { op: "refresh" as const, scope, unit, revision: 0 };
      if (mode === "automatic") {
        const auto = new ProjectEnvironmentService({ repos, llm: x.llm });
        expect(auto.requestL3UnitProfile({ userId: x.unit.userId, unitKey: unit, checkoutRoot: x.root })).toBe(true);
      } else expect((await service.panelFields(req)).ok).toBe(true);
      const id = db.db.prepare("SELECT id FROM evolution_jobs WHERE job_type='project_environment_profile'").pluck().get() as string;
      await service.runWorkerOnce(1);
      expect(calls).toBe(1);
      if (mode !== "uncertain") expect(repos.runtime.getJob(id)?.payload.creditState).toBe("PAUSED_CREDIT");
      if (mode === "legacy") db.db.prepare("UPDATE field_profile SET state='unknown',pending='old' WHERE job=?").run(id);
      vi.setSystemTime(Date.now() + 31_000);
      await service.runWorkerOnce(1);
      expect(calls).toBe(1);
      expect((await service.panelFields(req)).ok).toBe(false);
      blocked = false;
      vi.setSystemTime(Date.now() + 31_000);
      await service.runWorkerOnce(1);
      vi.setSystemTime(Date.now() + 3_600_000);
      await service.runWorkerOnce(1);
      const row = (await service.panelFields({ op: "open", scope })).directories![0]!;
      if (mode === "uncertain") {
        expect(calls).toBe(1);
        expect(row).toMatchObject({ hasProfile: false, canGenerate: false });
        expect((await service.panelFields(req)).ok).toBe(false);
      } else {
        expect(calls).toBe(2);
        expect(row).toMatchObject({ hasProfile: true, revision: 1 });
        expect(repos.runtime.getJob(id)?.status).toBe("succeeded");
      }
    } finally {
      await fixture.cleanup();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
  it("allows manual generation after a definite terminal rejection", async () => {
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id, unit = x.unit.unitKey;
    const req = { op: "refresh" as const, scope, unit, revision: 0 };
    expect((await x.panel.run(req)).ok).toBe(true);
    const id = x.repos.db.prepare("SELECT job FROM field_profile").pluck().get() as string;
    const service = new ProjectEnvironmentService({ repos: x.repos, llm: x.llm });
    x.complete.mockImplementation(async () => {
      checkModelSend(true);
      throw new ModelHttpError("too long", "test", 400, "CONTEXT_LENGTH_EXCEEDED", "");
    });
    await expect(service.processProfileJob(x.repos.runtime.getJob(id)!)).rejects.toThrow("too long");
    x.repos.db.prepare("UPDATE evolution_jobs SET status='dead_letter' WHERE id=?").run(id);
    expect((await x.panel.run(req)).ok).toBe(true);
  });
  it("never restores the profile if the user clears it while a result is in flight", async () => {
    x.item();
    x.repos.l3Field.setProfile(x.unit.unitKey, { text: "old", fingerprint: "unchanged" });
    x.scan();
    const scope = (await x.catalog())[0]!.id,
      unit = x.unit.unitKey;
    const input = { unit, scope, revision: 0 };
    expect((await x.panel.run({ ...input, op: "refresh" })).ok).toBe(true);
    const job = x.repos.runtime.getJob(
      x.repos.db.prepare("SELECT job FROM field_profile").pluck().get() as string
    )!;
    x.complete.mockImplementation(async () => {
      checkModelSend(true);
      expect((await x.panel.run({ ...input, op: "clear" })).ok).toBe(true);
      expect((await x.panel.run({ ...input, op: "refresh", revision: 1 })).ok).toBe(false);
      return JSON.stringify({ op: "create", profile: "### Overview\nA new profile" });
    });
    await new ProjectEnvironmentService({ repos: x.repos, llm: x.llm }).processProfileJob(job);
    expect(x.complete).toHaveBeenCalledOnce();
    expect(x.repos.l3Field.getUnit(unit)?.profileText).toBeUndefined();
    expect((await x.panel.run({ ...input, op: "refresh", revision: 1 })).ok).toBe(true);
  });
  it("clears only the current image and rejects an older generation", async () => {
    x.item();
    x.repos.l3Field.setProfile(x.unit.unitKey, { text: "old", fingerprint: "unchanged" });
    x.scan();
    const scope = (await x.catalog())[0]!.id,
      unit = x.unit.unitKey;
    const input = { unit, scope, revision: 0 };
    expect((await x.panel.run({ ...input, op: "profile" })).profile?.text).toBe("old");
    expect((await x.panel.run({ ...input, op: "refresh" })).ok).toBe(true);
    expect((await x.panel.run({ ...input, op: "refresh" })).ok).toBe(false);
    const job = x.repos.runtime.getJob(
      x.repos.db.prepare("SELECT job FROM field_profile").pluck().get() as string
    )!;
    expect((await x.panel.run({ ...input, op: "clear" })).ok).toBe(true);
    await new ProjectEnvironmentService({ repos: x.repos, llm: x.llm }).processProfileJob(job);
    expect(x.complete).not.toHaveBeenCalled();
    expect(x.repos.l3Field.getUnit(unit)).toMatchObject({
      profileFingerprint: "unchanged",
      profileText: undefined
    });
    expect((await x.catalog())[0]?.count).toBe(1);
    expect((await x.panel.run({ op: "open", scope })).directories?.[0]).toMatchObject({
      hasProfile: false, canGenerate: true, revision: 1
    });
    mkdirSync(join(x.root, ".git"));
    writeFileSync(join(x.root, ".git", "config"), '[remote "origin"]\nurl = https://example.com/new.git');
    expect((await x.panel.run({ op: "open", scope })).directories?.[0]?.unit).toBeUndefined();
  });
  it("revokes a live project and never returns a stale page or a stale profile", async () => {
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    const refs = (await x.panel.run({ op: "open", scope })).refs!;
    x.put("local-projects", { a: { ...x.projects.a, access: "revoked" } });
    x.scan();
    expect((await x.panel.run({ op: "page", scope, refs })).cards).toEqual([]);
    expect(await x.catalog()).toEqual([]);
  });
});
describe("field presentation work", () => {
  const now = Date.parse(at);
  const enqueue = () => x.repos.runtime.getJob(enqueueFieldWork(x.repos, now + 3600000)!)!;
  const run = async (job: ReturnType<typeof enqueue>) => {
    await generateFieldWork(x.repos, job, x.llm, () => true);
    x.repos.db.prepare("UPDATE evolution_jobs SET status='succeeded' WHERE id=?").run(job.id);
  };
  const readCards = async (language: "zh" | "en") => {
    const scope = (await x.catalog())[0]!.id;
    const refs = (await x.panel.run({ op: "open", scope, language })).refs!;
    return FieldPanelOutputSchema.parse(await x.panel.run({ op: "page", scope, refs })).cards!;
  };
  it("repairs only the missing translation, keeping the accepted question through a rescan", async () => {
    x.item(["side"], "上线前必须先确认，再发布。");
    x.scan();
    planCards(x.repos, now);
    const zh = ["上线前先做什么？", "必须先确认，再发布。"];
    const en = ["Release sequence", "Confirm first, then release."];
    x.complete
      .mockResolvedValueOnce(JSON.stringify({ A: [...zh, "", ""] }))
      .mockResolvedValueOnce(JSON.stringify({ A: en }));
    await run(enqueue());
    expect(x.repos.db.prepare("SELECT state, attempts FROM field_request").get()).toEqual({
      state: "repair",
      attempts: 1
    });
    x.scan();
    planCards(x.repos, now);
    await run(enqueue());
    const [messages, options] = x.complete.mock.calls[1]!;
    expect(options).toMatchObject({
      maxRetries: 0,
      thinkingMode: "disabled",
      jsonSchema: { properties: { A: { minItems: 2, maxItems: 2 } } }
    });
    expect(messages[0]!.content).toContain("English topic");
    expect(messages[1]!.content).not.toContain(zh[0]);
    expect(JSON.parse(messages[1]!.content).A.form).toBe("T");
    expect((await readCards("en"))[0]!.values).toEqual([...zh, ...en]);
    planCards(x.repos, now);
    expect(enqueueFieldWork(x.repos, now + 3600000)).toBeUndefined();
    expect(x.complete).toHaveBeenCalledTimes(2);
  });
  it("falls back to a faithful bilingual translation on the single repair if both questions fail", async () => {
    x.item(["side"], "发布前必须校验 plugin.json。");
    x.scan();
    planCards(x.repos, now);
    x.complete.mockResolvedValueOnce("{}").mockResolvedValueOnce(
      JSON.stringify({
        A: ["发布检查", "发布前必须校验 @1@。", "Pre-release check", "Check @1@ before release."]
      })
    );
    await run(enqueue());
    await run(enqueue());
    const [messages, options] = x.complete.mock.calls[1]!;
    expect(options?.jsonSchema).toMatchObject({ properties: { A: { minItems: 4, maxItems: 4 } } });
    expect(JSON.parse(messages[1]!.content).A).toMatchObject({ form: "T", literal: ["plugin.json"] });
    expect((await readCards("zh"))[0]!.values).toEqual([
      "发布检查",
      "发布前必须校验 plugin.json。",
      "Pre-release check",
      "Check plugin.json before release."
    ]);
    expect(enqueueFieldWork(x.repos, now + 3600000)).toBeUndefined();
  });
  it("uses each language's usable titles first, retaining partial cards when repairs fail", async () => {
    x.item();
    x.item();
    x.scan();
    planCards(x.repos, now);
    const zh = ["文档格式", "文档有两种格式。"];
    const en = ["Formats", "Two formats."];
    x.complete
      .mockResolvedValueOnce(
        JSON.stringify({
          A: [...zh, "Incorrect?", "Two formats."],
          B: ["几种格式？", "两种格式。", ...en]
        })
      )
      .mockResolvedValue("{}");
    await run(enqueue());
    await run(enqueue());
    await run(enqueue());
    expect(x.complete.mock.calls[2]![0][0]!.content).toContain("中文主题");
    const cnCards = await readCards("zh");
    const enCards = await readCards("en");
    expect(cnCards.map((r) => r.values)).toEqual([
      [...zh, null, null],
      [null, null, ...en]
    ]);
    expect(enCards.map((r) => r.id)).toEqual(cnCards.map((r) => r.id).reverse());
    planCards(x.repos, now);
    expect(enqueueFieldWork(x.repos, now + 3600000)).toBeUndefined();
    expect(x.complete).toHaveBeenCalledTimes(3);
  });
  it("uses the accepted language after a repair timeout and never retries an uncertain request", async () => {
    x.item();
    x.scan();
    planCards(x.repos, now);
    x.complete
      .mockResolvedValueOnce(JSON.stringify({ A: ["", "", "Formats", "Two formats."] }))
      .mockImplementationOnce(async () => {
        checkModelSend(false);
        throw Error("timeout");
      });
    await run(enqueue());
    const job = enqueue();
    await run(job);
    await run(job);
    expect(x.repos.db.prepare("SELECT state, attempts FROM field_request").get()).toEqual({
      state: "unknown",
      attempts: 2
    });
    expect((await readCards("en"))[0]!.values).toEqual([null, null, "Formats", "Two formats."]);
    planCards(x.repos, now);
    expect(enqueueFieldWork(x.repos, now + 86400000)).toBeUndefined();
    expect(x.complete).toHaveBeenCalledTimes(2);
  });
  it("flushes the last upgrade batch once, even after interruption, keeping new edits debounced", () => {
    for (let i = 0; i < 7; i++) x.item();
    x.scan();
    const db = x.repos.db;
    const plan = (at: number) => Array.from(planFieldWork(x.repos, () => true, at));
    // Stop after checkpointing the cards but before the first project brief.
    planFieldWork(x.repos, () => true, now).next();
    plan(now + 1);
    const batches = [];
    for (let n = 0; n < 3; n++) {
      const id = enqueueFieldWork(x.repos, now + 1);
      expect(id).toBeTruthy();
      expect(enqueueFieldWork(x.repos, now + 1)).toBeUndefined();
      const rows = db.prepare("SELECT op FROM field_request WHERE job=?").pluck().all(id);
      batches.push([rows[0], rows.length]);
      db.prepare("UPDATE field_request SET state='failed' WHERE job=?").run(id);
      db.prepare("UPDATE evolution_jobs SET status='succeeded' WHERE id=?").run(id);
    }
    expect(batches).toEqual([["card", 4], ["card", 3], ["intro", 1]]);
    x.item();
    x.scan();
    plan(now + 100);
    plan(now + 200);
    expect(enqueueFieldWork(x.repos, now + 100 + 599999)).toBeUndefined();
    expect(enqueueFieldWork(x.repos, now + 100 + 600000)).toBeTruthy();
  });
  it("keeps a new user's partial batch on the regular schedule", () => {
    x.scan();
    x.item();
    x.scan();
    x.repos.db.prepare("UPDATE episodes SET status='open'").run();
    Array.from(planFieldWork(x.repos, () => true, now));
    expect(enqueueFieldWork(x.repos, now + 599999)).toBeUndefined();
    expect(enqueueFieldWork(x.repos, now + 600000)).toBeTruthy();
  });
  const brief = { zh: "你在这里维护项目文档。", en: "You maintain project docs here." };
  describe("project changes during intro repair", () => {
    const hour = 3_600_000;
    const first = { zh: brief.zh };
    const replacement = { zh: "你在这里审阅译文。", en: "You review translations here." };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"], now });
    });
    afterEach(() => vi.useRealTimers());

    async function prepareRepair() {
      x.item();
      x.item(["other"]);
      const db = x.repos.db;
      db.prepare("UPDATE episodes SET status='open' WHERE id='other'").run();
      x.scan();
      const scope = (await x.catalog())[0]!.id;
      const read = async () => (await x.panel.run({ op: "open", scope })).current?.intro;
      const plan = (elapsed: number) => planIntro(x.repos, scope, x.unit.userId, now + elapsed);
      plan(0);
      x.complete.mockResolvedValueOnce(JSON.stringify({ ...first, en: "" }));
      await run(enqueue());
      const repair = enqueue();
      expect(repair.payload.repair).toBe(true);
      expect(await read()).toEqual(first);
      return { db, read, plan, repair };
    }

    it.each(["queued", "before dispatch", "sent", "before planning"])(
      "keeps the published language when a new task supersedes a repair (%s)",
      async (phase) => {
        const { db, read, plan, repair } = await prepareRepair();
        const finishTask = () => {
          db.prepare("UPDATE episodes SET status='closed' WHERE id='other'").run();
          if (phase !== "before planning") plan(30_000);
        };
        if (phase === "queued" || phase === "before planning") finishTask();
        x.complete.mockImplementationOnce(async () => {
          if (phase === "before dispatch") finishTask();
          checkModelSend(true);
          if (phase === "sent") finishTask();
          return JSON.stringify({ en: brief.en });
        });
        await run(repair);
        await run(repair);
        plan(60_000);
        expect(await read()).toEqual(first);
        expect(db.prepare("SELECT attempts FROM field_request WHERE result IS NOT NULL").pluck().get())
          .toBe(phase === "sent" ? 2 : 1);
        expect(x.complete).toHaveBeenCalledTimes(phase === "queued" || phase === "before planning" ? 1 : 2);
        expect(enqueueFieldWork(x.repos, now + 72 * hour - 1)).toBeUndefined();
        x.complete.mockReset().mockResolvedValueOnce(JSON.stringify(replacement));
        const next = enqueueFieldWork(x.repos, now + 72 * hour);
        expect(next).toBeTruthy();
        await run(x.repos.runtime.getJob(next!)!);
        expect(await read()).toEqual(replacement);
        expect(x.complete).toHaveBeenCalledTimes(1);
        expect(enqueueFieldWork(x.repos, now + 100 * hour)).toBeUndefined();
      }
    );
    it("withdraws a redacted source even if its translation arrives later", async () => {
      const { db, read, plan, repair } = await prepareRepair();
      let duringRepair = await read();
      x.complete.mockImplementationOnce(async () => {
        checkModelSend(true);
        db.prepare("UPDATE raw_turns SET redacted_at=? WHERE id='side'").run(at);
        plan(30_000);
        duringRepair = await read();
        return JSON.stringify({ en: brief.en });
      });
      await run(repair);
      expect(duringRepair).toBeUndefined();
      expect(await read()).toBeUndefined();
      expect(db.prepare("SELECT state,result,attempts FROM field_request").get())
        .toEqual({ state: "unknown", result: null, attempts: 2 });
      expect(enqueueFieldWork(x.repos, now + 100 * hour)).toBeUndefined();
    });
    it("shortens an existing update when the old source disappears outside the new sample", async () => {
      const { db, read, plan, repair } = await prepareRepair();
      // Only the latest task from a thread is sampled. Withdrawing the older one
      // changes whether we can show the brief, but does not change the new input.
      db.prepare("UPDATE episodes SET session_id='side', status='closed', opened_at=? WHERE id='other'")
        .run(new Date(now + 1_000).toISOString());
      db.prepare("UPDATE raw_turns SET session_id='side' WHERE id='other'").run();
      plan(30_000);
      await run(repair);
      const pending = db.prepare<[], { fingerprint: string; due_ms: number }>(
        "SELECT fingerprint,due_ms FROM field_request WHERE state='pending'"
      );
      const scheduled = pending.all();
      expect(scheduled).toEqual([{ fingerprint: expect.any(String), due_ms: now + 72 * hour }]);
      db.prepare("UPDATE raw_turns SET deleted_at=? WHERE id='side'").run(at);
      plan(60_000);
      plan(90_000);
      expect(await read()).toBeUndefined();
      expect(pending.all()).toEqual([{ ...scheduled[0], due_ms: now + hour }]);
      expect(enqueueFieldWork(x.repos, now + hour - 1)).toBeUndefined();
      const next = enqueueFieldWork(x.repos, now + hour);
      expect(next).toBeTruthy();
      x.complete.mockResolvedValueOnce(JSON.stringify(replacement));
      await run(x.repos.runtime.getJob(next!)!);
      expect(await read()).toEqual(replacement);
      expect(x.complete).toHaveBeenCalledTimes(2);
    });
    it("keeps a valid publication if the replacement fails validation", async () => {
      const { db, read, plan, repair } = await prepareRepair();
      db.prepare("UPDATE episodes SET status='closed' WHERE id='other'").run();
      plan(30_000);
      await run(repair);
      x.complete.mockResolvedValueOnce("{}");
      const next = enqueueFieldWork(x.repos, now + 72 * hour);
      expect(next).toBeTruthy();
      await run(x.repos.runtime.getJob(next!)!);
      plan(96 * hour);
      expect(await read()).toEqual(first);
      expect(enqueueFieldWork(x.repos, now + 100 * hour)).toBeUndefined();
      expect(x.complete).toHaveBeenCalledTimes(2);
    });
  });
  it.each(["zh", "en"] as const)("publishes the valid %s intro before repairing only the missing language", async (kept) => {
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    const missing = kept === "zh" ? "en" : "zh";
    const first = { [kept]: brief[kept] };
    x.complete.mockResolvedValueOnce(JSON.stringify({ ...first, [missing]: "" }))
      .mockResolvedValueOnce(JSON.stringify({ [missing]: brief[missing] }));
    planIntro(x.repos, scope, x.unit.userId, now);
    await run(enqueue());
    expect((await x.catalog())[0]?.intro).toEqual(first);
    x.scan();
    planIntro(x.repos, scope, x.unit.userId, now + 1000);
    const repair = enqueue();
    expect((await x.catalog())[0]?.intro).toEqual(first);
    await run(repair);
    await run(repair);
    expect(x.complete.mock.calls[1]![1]?.jsonSchema).toMatchObject({ required: [missing], additionalProperties: false });
    expect((await x.catalog())[0]?.intro).toEqual(brief);
    planIntro(x.repos, scope, x.unit.userId, now + 96 * 3600000);
    expect(enqueueFieldWork(x.repos, now + 100 * 3600000)).toBeUndefined();
    expect(x.complete).toHaveBeenCalledTimes(2);
  });
  it.each(["broken", "overwrite", "timeout", "conflict"])("keeps one language after a %s intro repair", async (mode) => {
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    const saved = { zh: brief.zh };
    x.complete.mockResolvedValueOnce(JSON.stringify({ ...saved, en: "未翻译" })).mockImplementationOnce(async () => {
      checkModelSend(true);
      if (mode === "timeout") throw new Error("timeout");
      if (mode === "overwrite") return JSON.stringify({ zh: "替换原文", en: brief.en });
      if (mode === "conflict") return JSON.stringify({ en: "You maintain 5 documents." });
      return "{}";
    });
    planIntro(x.repos, scope, x.unit.userId, now);
    await run(enqueue());
    await run(enqueue());
    expect((await x.catalog())[0]?.intro).toEqual(saved);
    expect(x.complete).toHaveBeenCalledTimes(2);
    planIntro(x.repos, scope, x.unit.userId, now + 96 * 3600000);
    expect(enqueueFieldWork(x.repos, now + 100 * 3600000)).toBeUndefined();
    x.repos.db.prepare("UPDATE raw_turns SET redacted_at=?").run(at);
    expect((await x.catalog())[0]?.intro).toBeUndefined();
  });
  it.each([{ zh: "", en: "" }, { zh: "维护 3 个文档", en: "Maintain 5 files" }])(
    "does not guess which language to keep for an empty or inconsistent intro", async (response) => {
      x.item();
      x.scan();
      const scope = (await x.catalog())[0]!.id;
      x.complete.mockResolvedValueOnce(JSON.stringify(response));
      planIntro(x.repos, scope, x.unit.userId, now);
      await run(enqueue());
      expect((await x.catalog())[0]?.intro).toBeUndefined();
      planIntro(x.repos, scope, x.unit.userId, now + 96 * 3600000);
      expect(enqueueFieldWork(x.repos, now + 100 * 3600000)).toBeUndefined();
    }
  );
  it("coalesces changed input while the first introduction is still pending", async () => {
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    planIntro(x.repos, scope, x.unit.userId, now);
    x.repos.db.prepare("UPDATE episodes SET title='Revised title' WHERE id='side'").run();
    planIntro(x.repos, scope, x.unit.userId, now + 60000);
    expect(enqueueFieldWork(x.repos, now + 359999)).toBeUndefined();
    expect(enqueueFieldWork(x.repos, now + 360000)).toBeTruthy();
  });
  it("pins original mode and repairs only the failed member once", async () => {
    x.item();
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    const old = (await x.panel.run({ op: "open", scope })).refs!;
    planCards(x.repos, now);
    x.complete
      .mockResolvedValueOnce(
        JSON.stringify({
          A: ["文档格式", "文档有两种格式。", "Document formats", "There are two formats."],
          B: []
        })
      )
      .mockResolvedValueOnce("{}");
    await run(enqueue());
    await run(enqueue());
    planCards(x.repos, now);
    expect(enqueueFieldWork(x.repos, now + 3600000)).toBeUndefined();
    expect(x.complete).toHaveBeenCalledTimes(2);
    expect(Object.keys(JSON.parse(x.complete.mock.calls[1]![0][1]!.content))).toEqual(["A"]);
    expect((await x.panel.run({ op: "open", scope })).refs?.map((r) => r.copy)).toEqual([true, false]);
    expect((await x.panel.run({ op: "page", scope, refs: old })).cards!.every((c) => !c.values)).toBe(true);
    expect(x.repos.db.prepare("SELECT version FROM field_request").pluck().get()).toBe(COPY_VERSION);
  });
  it("never sends a recovered unacknowledged request or submits the rest of an offline backlog", async () => {
    for (let i = 0; i < 8; i++) x.item();
    x.scan();
    planCards(x.repos, now);
    const job = enqueue();
    x.repos.db.prepare("UPDATE field_request SET state='sent',attempts=1 WHERE job=?").run(job.id);
    await run(job);
    expect(x.complete).not.toHaveBeenCalled();
    expect(x.repos.db.prepare("SELECT count(*) FROM field_request WHERE state='unknown'").pluck().get()).toBe(4);
    expect(enqueueFieldWork(x.repos, Date.now())).toBeUndefined();
  });
  it("uses a single shared credit pause and counts only accepted dispatch attempts", async () => {
    x.item();
    x.scan();
    planCards(x.repos, now);
    const job = enqueue();
    x.complete.mockImplementationOnce(async () => {
      checkModelSend(true);
      throw Error("CREDIT_INSUFFICIENT");
    });
    await expect(run(job)).rejects.toThrow("CREDIT_INSUFFICIENT");
    expect(enqueueFieldWork(x.repos, now + 3600000)).toBeUndefined();
    x.complete.mockImplementationOnce(async () => {
      checkModelSend(true);
      return "{}";
    });
    await run(job);
    planCards(x.repos, now);
    expect(x.repos.db.prepare("SELECT state,attempts FROM field_request").get()).toEqual({
      state: "failed",
      attempts: 2
    });
    expect(enqueueFieldWork(x.repos, now + 3600000)).toBeUndefined();
  });
  it("batches four immediately, withdraws stale input and debounces partial batches", async () => {
    x.item();
    x.scan();
    planCards(x.repos, now);
    x.item();
    x.scan();
    planCards(x.repos, now + 9 * 60000);
    expect(enqueueFieldWork(x.repos, now + 10 * 60000)).toBeUndefined();
    x.item();
    x.item();
    x.scan();
    planCards(x.repos, now + 11 * 60000);
    const job = x.repos.runtime.getJob(enqueueFieldWork(x.repos, now + 11 * 60000)!)!;
    x.complete.mockImplementationOnce(async () => {
      checkModelSend(true);
      x.put("projectless-thread-ids", ["side"]);
      x.scan();
      return JSON.stringify({
        A: ["文档格式", "文档有两种格式。", "Document formats", "There are two formats."],
        B: [],
        C: [],
        D: []
      });
    });
    await run(job);
    expect(x.repos.db.prepare("SELECT count(*) FROM field_request WHERE state='expired'").pluck().get()).toBe(4);
  });
  it("does not resend a batch after an ambiguous timeout or a second scan", async () => {
    x.item();
    x.scan();
    planCards(x.repos, now);
    x.complete.mockImplementation(async () => {
      checkModelSend(false);
      throw Error("timeout");
    });
    const job = enqueue();
    await run(job);
    await run(job);
    planCards(x.repos, now);
    expect(x.complete).toHaveBeenCalledTimes(1);
    expect(x.repos.db.prepare("SELECT state FROM field_request").pluck().get()).toBe("unknown");
    expect(enqueueFieldWork(x.repos, now + 3600000)).toBeUndefined();
  });
  it("restores a withdrawn intro once after the original sources return, respecting the hour limit", async () => {
    x.item();
    x.item(["other"]);
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    const read = async () => (await x.catalog()).find((v) => v.id === scope)?.intro;
    const plan = (elapsed: number) => planIntro(x.repos, scope, x.unit.userId, now + elapsed);
    const move = (projectId: string) => {
      x.put("thread-project-assignments", { parent: { projectId }, other: { projectId: "a" } });
      x.scan();
    };
    plan(0);
    x.complete.mockResolvedValue(JSON.stringify(brief));
    await run(enqueue());
    x.repos.db.prepare("UPDATE field_request SET sent_ms=?").run(now);
    expect(await read()).toEqual(brief);
    move("b");
    expect(await read()).toBeUndefined();
    plan(60_000);
    move("a");
    plan(120_000);
    plan(180_000);
    expect(await read()).toBeUndefined();
    expect(enqueueFieldWork(x.repos, now + 3_599_999)).toBeUndefined();
    const restored = enqueueFieldWork(x.repos, now + 3_600_000);
    expect(restored).toBeTruthy();
    plan(3_600_001);
    expect(enqueueFieldWork(x.repos, now + 3_600_002)).toBeUndefined();
    await run(x.repos.runtime.getJob(restored!)!);
    expect(await read()).toEqual(brief);
    x.scan();
    plan(100 * 3_600_000);
    expect(enqueueFieldWork(x.repos, now + 101 * 3_600_000)).toBeUndefined();
    expect(x.complete).toHaveBeenCalledTimes(2);
    expect(x.repos.db.prepare("SELECT attempts,state FROM field_request").all()).toEqual([{ attempts: 2, state: "done" }]);
  });
  it.each(["unknown", "failed", "exhausted"])("does not rearm an %s intro after a round trip", async (mode) => {
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    const plan = (name: string, hours: number) => {
      x.put("local-projects", { a: { ...x.projects.a, name } });
      x.scan();
      planIntro(x.repos, scope, x.unit.userId, now + hours * 3_600_000);
    };
    plan("Main", 0);
    x.repos.db.prepare("UPDATE field_request SET state=?, attempts=?, sent_ms=?")
      .run(mode === "exhausted" ? "expired" : mode, mode === "exhausted" ? 2 : 1, now);
    plan("Other", 1);
    plan("Main", 2);
    plan("Main", 100);
    expect(enqueueFieldWork(x.repos, now + 101 * 3_600_000)).toBeUndefined();
    expect(x.complete).not.toHaveBeenCalled();
  });
  it("limits project refresh to 72 hours or one hour after a withdrawal", async () => {
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    const owner = x.unit.userId,
      db = x.repos.db;
    const next = () => db.prepare("SELECT due_ms FROM field_request WHERE state='pending'").pluck().get();
    planIntro(x.repos, scope, owner, now);
    x.complete.mockResolvedValueOnce(JSON.stringify({ zh: "你在这里维护文档。", en: "You maintain docs here." }));
    await run(enqueue());
    db.prepare("UPDATE field_request SET sent_ms=?").run(now);
    db.prepare("UPDATE episodes SET title='New summary' WHERE id='side'").run();
    planIntro(x.repos, scope, owner, now + 60000);
    expect(next()).toBe(now + 72 * 3600000);
    db.prepare("UPDATE raw_turns SET redacted_at=? WHERE id='side'").run(at);
    planIntro(x.repos, scope, owner, now + 120000);
    expect(next()).toBe(now + 3600000);
    expect((await x.catalog())[0]?.intro).toBeUndefined();
  });
  it("preserves product names, paths and negation even when only one language passes", () => {
    const input = protectFact(
      "Publishing workflow still relies on GitHub Actions (.github/workflows/publish.yml etc.) and has not been migrated to Codeup CI"
    );
    expect(input.literal).toEqual([".github/workflows/publish.yml"]);
    const zh = ["发布工作流", "发布工作流仍依赖 GitHub Actions（如 @1@），尚未迁移至 Codeup CI。"];
    const en = ["Publishing workflow", input.fact];
    const saved = validatedCard(input, [zh[0], zh[1]!.replace("尚未", "已"), ...en]);
    expect(saved).toEqual([null, null, en[0], input.fact.replace("@1@", input.literal[0]!)]);
    expect(validatedCard(input, [zh[0], zh[1]!.replace("GitHub", "Hub")], saved)).toEqual(saved);
    expect(validatedCard(input, [zh[0], zh[1]!.replace("@1@", "@2@")], saved)).toEqual(saved);
    expect(validatedCard(input, [...zh, ...en], saved)).toEqual(saved);
    expect(validatedCard(input, zh, saved)?.[1]).toContain(".github/workflows/publish.yml");
    expect(validatedCard(input, [...zh, en[0], "https://example.com"])).toBeUndefined();
    expect(validatedCard(input, null)).toBeUndefined();
  });
  it("keeps paths intact without treating slash-separated words as file names", () => {
    expect(protectFact("个人在定位/设计/指导实施中参与").literal).toEqual([]);
    expect(protectFact("保存到 优化专项一期/交付文档/后续安排/").literal).toEqual([
      "优化专项一期/交付文档/后续安排/"
    ]);
    expect(protectFact("使用 CR报告模板.md 和 docs/release-notes-<version>.md").literal).toEqual([
      "CR报告模板.md",
      "docs/release-notes-<version>.md"
    ]);
    expect(
      protectFact("位置 /Users/test/Library/Application Support/Memmy 及 /opt/homebrew/opt/node@22/bin/node")
        .literal
    ).toEqual(["/Users/test/Library/Application Support/Memmy", "/opt/homebrew/opt/node@22/bin/node"]);
  });
  it("compares ordinals, units and versions while preserving the language that passed", () => {
    const input = protectFact("第四节记录第三阶段的 120 秒超时，版本 1.3.3。");
    const zh = ["超时记录", input.fact];
    const en = ["Timeout", "Section 4 records a 120-second timeout for the third phase in version 1.3.3."];
    expect(checkCard(input, [...zh, ...en])).toEqual([...zh, ...en]);
    for (const [from, to] of [
      ["second", "milliseconds"],
      ["third", "fourth"],
      ["1.3.3", "1.3.2"]
    ] as const) {
      const body = en[1]!.replace(from, to);
      expect(validatedCard(input, [...zh, en[0], body])).toEqual([...zh, null, null]);
    }
  });
  it("protects literal paths, rejects swapped measurements and isolates duplicate ids", () => {
    const fact = protectFact("在「一期/交付文档/」保存，备份最多 120 秒");
    expect(fact.literal).toEqual(["一期/交付文档/"]);
    const fields = [
      "文档备份",
      "在「@1@」保存，备份最多 120 秒。",
      "Backup",
      "Save to @1@. Backup takes up to 120 seconds."
    ];
    expect(checkCard({ ...fact, form: "T" }, fields)?.[3]).toContain("一期/交付文档/");
    expect(
      checkCard({ ...fact, form: "T" }, [...fields.slice(0, 3), fields[3]!.replace("seconds", "milliseconds")])
    ).toBeNull();
    expect(parseResponse('{"B":[],"A":1,"A":2}', ["A", "B"])).toEqual({ B: [] });
    expect(parseResponse('{"C":[]}', ["A", "B"])).toEqual({});
  });
  it("deduplicates project briefs and enforces bilingual title forms and quantities", async () => {
    x.item();
    x.scan();
    const scope = (await x.catalog())[0]!.id;
    planIntro(x.repos, scope, "__memmy_device_memory__", now);
    planIntro(x.repos, scope, "__memmy_device_memory__", now + 120000);
    expect(x.repos.db.prepare("SELECT count(*) FROM field_request").pluck().get()).toBe(1);
    expect(enqueueFieldWork(x.repos, now)).toBeTruthy();
    expect(enqueueFieldWork(x.repos, now + 300000)).toBeUndefined();
    const input = protectFact("必须先预览再发布");
    expect(input.form).toBe("Q");
    expect(checkCard(input, ["发布前", "先预览", "Before release", "Preview first."])).toBeNull();
    expect(
      checkCard(protectFact("用户有 42 个项目"), ["项目", "共 43 个", "Projects", "There are 43."])
    ).toBeNull();
  });
});
