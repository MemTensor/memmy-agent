import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createCodexSourceAdapter } from "@memmy/agent-source-readers/adapters/codex/adapter";
import { createSourceRegistry } from "@memmy/agent-source-readers/adapters/source-registry";
import { createLocalSessionReader } from "../../../adapters/outbound/agent-source/session-reference/local-session-reader.js";
import { createAppStateStore } from "../../../infrastructure/app-state-store/index.js";
import { projectMemoryTestApp } from "../../../tests/project-memory-app.js";
import type { CollabLinks } from "../../collab-service.js";
import { readCollaborationWorkspaces } from "../collaboration-workspaces.js";
import { LinkedProjectMemory } from "../linked-sessions.js";
import { ProjectMemoryService } from "../service.js";
import { createCodexSkillTarget } from "../../../adapters/outbound/skill-writer/codex/target.js";
import { ProjectActivity } from "../activity.js";

const pick = (conversationId: string) => ({ sourceId: "codex", conversationId });
const group = (groupId: string, ...excluded: string[]) => ({ sourceId: "codex", groupId, excluded });

function fixture(search?: (ids: string[]) => Record<string, unknown>, withDecisions = false) {
  const root = mkdtempSync(join(tmpdir(), "memmy-linked-live-"));
  vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
  const sessionsRoot = join(root, "sessions"), projects = join(root, "projects");
  const A = join(root, "dir-A"), B = join(root, "Local_Cloud_Co"), workspace = join(root, "memos项目协作");
  for (const path of [sessionsRoot, A, B, workspace, join(root, "webui"), join(projects, "space")]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(join(root, "webui", "projects.json"), JSON.stringify({
    projects: [{ id: "desktop", state: "active", root_path: workspace }]
  }));
  const store = createAppStateStore({ databasePath: join(root, "desktop.sqlite") });
  const index = new DatabaseSync(join(root, "state_5.sqlite"));
  index.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,updated_at INTEGER,rollout_path TEXT)");
  const assignments: Record<string, string> = {};
  function sidebar() {
    writeFileSync(join(root, ".codex-global-state.json"), JSON.stringify({
      "local-projects": { A: { name: "dir-A", rootPaths: [A] }, B: { name: "项目记忆研发", rootPaths: [B, A] } },
      "app-server-project-id-by-legacy-project-id-by-host": { local: { B: "server-B" } },
      "thread-project-assignments": assignments
    }));
  }
  let tick = 1795514529;
  function write(id: string, owner: "A" | "B", n = 1) {
    const cwd = owner === "A" ? A : B;
    assignments[id] = owner;
    sidebar();
    const file = join(sessionsRoot, "rollout-" + id + ".jsonl");
    const rows: unknown[] = [{ type: "session_meta", payload: { id, cwd } }];
    for (let i = 1; i <= n; i++) {
      const timestamp = new Date((tick + i) * 1000).toISOString(), turn_id = id + "-" + i;
      rows.push({ timestamp, type: "turn_context", payload: { turn_id, cwd } },
        ...["user", "assistant"].map(role => ({ timestamp, type: "response_item",
          payload: { type: "message", role, content: [{ text: role + turn_id }] } })),
        { timestamp, type: "event_msg", payload: { type: "task_complete", turn_id } });
    }
    writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    index.prepare("INSERT OR REPLACE INTO threads VALUES(?,?,?,?,?)").run(id, id, cwd, ++tick, file);
  }
  const reader = createLocalSessionReader({
    registry: createSourceRegistry([createCodexSourceAdapter({ sessionsRoot })]), sessionsPerSource: 1
  });
  const writes: string[] = [], searches: string[][] = [];
  const memory = new ProjectMemoryService(store.db, () => ({ id: "local", credential: "test" }), {
    async projectMemory(_credential, _method, path, body) {
      const ids = body?.project_ids as string[];
      if (path === "search") {
        searches.push(ids);
        if (search) return { project_mem: search(ids) };
        return { project_mem: { topics: ids.map(project_id => ({ project_id, id: "topic-" + project_id, topic_summary: "Only for this space" })) } };
      }
      if (withDecisions && path === "topics/target?project_id=space") return {
        id: "target", project_id: "space", decisions: [
          { id: "decision", content: "Use explicit binding", conflicts: [{ content: "Bind on startup" }] },
          { id: "other", project_id: "unrelated", content: "Private" }
        ]
      };
      if (withDecisions && path === "index") return { projects: [
        { project_id: "space", topics: [{ id: "target", topic_name: "Viewer CLI" }] }
      ] };
      if (path === "index") return { projects: ids.map(project_id => ({ project_id, topics: [] })) };
      if (path !== "add") throw new Error(path);
      writes.push(ids[0] + "/" + body!.conversation_id);
      return { task_id: "accepted-" + writes.length };
    }
  });
  memory.scope.setCollaborationWorkspaces(() => readCollaborationWorkspaces(projects, "member"));
  const selections: Record<string, CollabLinks> = {};
  const access = { granted: true, disabledAgents: [] as string[] };
  const linked = new LinkedProjectMemory({
    db: store.db, memory, reader, legacyProjectsDir: projects,
    getCollabAccount: () => ({ accountId: "member", credential: "test" }),
    agentAccess: async () => access,
    collab: { listLocalSessions: input => reader.available(input), getLinks: async id => selections[id]! }
  });
  const app = projectMemoryTestApp(memory);
  async function post(path: string, payload: object) {
    const res = await app.inject({ method: "POST", url: "/api/project-memory/" + path,
      headers: { "x-memmy-local-token": "local" }, payload });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  }
  const session = (id: string) => ({ source: "codex", conversation_id: "session_opaque_" + id });
  async function start(id: string, turn_id = "hook", cwd = B) {
    await post("sessions/open", { ...session(id), native_conversation_id: id, cwd });
    const found = await post("search", { ...session(id), turn_id, query: "project status", include_index: true });
    return found.project_mem.topics.map((t: { project_id: string }) => t.project_id).sort();
  }
  async function finish(id: string, n = 1, turn_id = "hook") {
    const submission_id = id + "-" + n;
    const result = await post("add", { ...session(id), turn_id, submission_id,
      messages: [{ role: "user", content: "user" + submission_id }, { role: "assistant", content: "assistant" + submission_id }] });
    return result.submissions.map((s: { project_id: string }) => s.project_id).sort();
  }
  return {
    A, B, projects, workspace, selections, memory, access, linked, writes, searches, start, finish, write, post, session, store,
    move(id: string, to: string) { assignments[id] = to; sidebar(); },
    async sync() { await linked.sync(); await memory.retryPending(); },
    async close() {
      await app.close();
      store.close();
      index.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  };
}

it("recalls a named topic's decision and conflict within the linked project", async () => {
  const f = fixture(() => ({ topics: [] }), true);
  try {
    f.selections.space = { groups: [group("B")], sessions: [] };
    await f.linked.save("space");
    f.write("linked", "B");
    const query = "How does Viewer CLI bind?";
    const result = await f.post("search", { ...f.session("linked"), native_conversation_id: "linked",
      turn_id: "first", query, include_index: true });
    expect(result.project_mem.decisions).toEqual([expect.objectContaining({ id: "decision" })]);
    expect(result.project_mem.decisions[0].conflicts).toEqual([{ content: "Bind on startup" }]);
    expect(await f.linked.codexPrompt({ conversation_id: "linked", turn_id: "next", query }))
      .toEqual(["Use explicit binding Conflicting decision: Bind on startup"]);
  } finally { await f.close(); }
});

it("resolves both linked spaces for manual commands before any Memory session opens", async () => {
  const f = fixture();
  try {
    f.write("native", "B", 0);
    for (const id of ["one", "two", "excluded"]) {
      f.selections[id] = { groups: [id === "excluded" ? group("B", "native") : group("B")], sessions: [] };
      await f.linked.save(id);
    }
    const input = { source: "codex", conversation_id: "native", cwd: f.B };
    await f.post("search/workspace", { ...input, query: "release" });
    expect(f.searches).toEqual([["one", "two"]]);
    const result = await f.post("add", { ...input, memory_id: "manual-1", chat_time: "2026-12-01T00:00:00Z", content: "release" });
    expect(result.submissions.map((s: { project_id: string }) => s.project_id).sort()).toEqual(["one", "two"]);
    expect(f.writes).toHaveLength(2);
  } finally { await f.close(); }
});

it("restores a sibling Codex project, keeps unchecked history private and shares receipts in either arrival order", async () => {
  const f = fixture();
  try {
    const six = Array.from({ length: 6 }, (_, i) => "picked-" + i);
    for (const id of [...six, "unchecked"]) f.write(id, "B");
    const picked = { groups: [], sessions: six.map(pick) };
    f.selections.space = picked;
    writeFileSync(join(f.projects, "space", "links.json"), JSON.stringify({
      accountId: "member", projectId: "space", localProjectId: "desktop", ...picked, memoryLinks: picked
    }));
    // No re-save after upgrade. The workspace and Codex launch folder are siblings.
    expect(await f.start("picked-0")).toEqual(["space"]);
    expect(await f.start("unchecked")).toEqual([]);
    f.write("unrelated-new", "B");
    expect(await f.start("unrelated-new")).toEqual([]);
    await f.sync();
    expect(f.writes.sort()).toEqual(six.map(id => "space/codex:" + id));
    expect(await f.finish("picked-0")).toEqual(["space"]);
    expect(f.writes).toHaveLength(6);
    f.selections.space = { groups: [group("B", "unchecked", "unrelated-new")], sessions: six.map(pick) };
    await f.linked.save("space");
    f.write("unchecked", "B", 2);
    f.write("new", "B");
    expect(await f.start("unchecked", "continued")).toEqual([]);
    expect(await f.finish("unchecked", 2, "continued")).toEqual([]);
    expect(await f.start("new")).toEqual(["space"]);
    await Promise.all([f.finish("new"), f.finish("new")]);
    await f.sync();
    await f.sync();
    expect(f.writes.slice(6)).toEqual(["space/codex:new"]);
    expect(f.memory.scope.bindings("local", "space")).toMatchObject({ workspace_ids: ["desktop"], folder_paths: [] });
    expect((await f.post("search", { source: "memmy-agent", conversation_id: "desktop", cwd: f.workspace,
      turn_id: "t", query: "test" })).project_mem.topics).toHaveLength(1);
  } finally { await f.close(); }
});

it("moves one existing thread from A to B without granting A, even when A becomes a secondary root of B", async () => {
  const f = fixture();
  try {
    f.write("session-1", "A", 2);
    f.write("session-2", "A");
    f.selections.space = { groups: [group("B")], sessions: [] };
    // A selection saved by the previous client, with no native IDs on old Memory sessions.
    f.store.db.prepare("INSERT INTO project_memory_linked_projects(account,project,selection) VALUES(?,?,?)")
      .run("local", "space", JSON.stringify(f.selections.space));
    await f.post("sessions/open", { ...f.session("session-1"), cwd: f.A });
    expect(await f.start("session-1", "before", f.A)).toEqual([]);
    await f.sync();
    expect(f.writes).toEqual([]);
    f.move("session-1", "B"); // No new message, updated_at and cwd are unchanged.
    expect(await f.finish("session-1", 1, "before")).toEqual([]);
    await f.sync();
    expect(f.writes).toEqual(["space/codex:session-1", "space/codex:session-1"]);
    expect(await f.start("session-1", "after", f.A)).toEqual(["space"]);
    expect(await f.finish("session-1", 2, "after")).toEqual(["space"]);
    expect(await f.start("session-2", "other", f.A)).toEqual([]);
    expect(await f.finish("session-2", 1, "other")).toEqual([]);
    f.write("session-3", "A");
    await f.sync();
    expect(f.writes).toHaveLength(2);
    expect(await f.start("session-1", "moving", f.A)).toEqual(["space"]);
    f.move("session-1", "A");
    expect(await f.finish("session-1", 3, "moving")).toEqual([]);
    expect(await f.start("session-1", "back", f.A)).toEqual([]);
    f.move("session-1", "B");
    await f.sync();
    expect(f.writes).toHaveLength(2);
  } finally { await f.close(); }
});

it("gates each space separately, including overlapping path grants, revocation and concurrent delivery", async () => {
  const f = fixture();
  try {
    f.write("shared", "B");
    f.write("private", "B");
    f.write("only-one", "B");
    f.selections.one = { groups: [group("B", "private"), group("A")], sessions: [] };
    f.selections.two = { groups: [], sessions: [pick("shared")] };
    for (const p of ["one", "two"]) {
      await f.linked.save(p);
      f.memory.scope.replace("local", p, [], [f.B]);
    }
    expect(await f.start("private")).toEqual([]);
    expect(await f.finish("private")).toEqual([]);
    expect(f.searches).toEqual([]);
    expect(await f.start("only-one")).toEqual(["one"]);
    expect(await f.start("shared")).toEqual(["one", "two"]);
    await Promise.all([f.finish("shared"), f.sync()]);
    await f.sync();
    expect(f.writes.sort()).toEqual(["one/codex:only-one", "one/codex:shared", "two/codex:shared"]);
    const activity = new ProjectActivity(f.store.db, () => "local");
    const shared = await activity.list({ sourceAgent: "codex", q: "codex:shared" }, async () => ({
      logs: [], total: 0, limit: 20, offset: 0, serverTime: new Date().toISOString()
    }));
    expect(shared.logs.map(log => JSON.parse(log.inputJson).projectIds).sort()).toEqual([["one"], ["two"]]);
    f.access.disabledAgents.push("codex");
    expect(await f.start("shared", "disabled")).toEqual([]);
    f.access.disabledAgents.length = 0;
    f.selections.one.groups[0]!.excluded.push("shared");
    expect(await f.start("shared", "exclude")).toEqual(["two"]);
    f.selections.two.sessions.length = 0;
    expect(await f.finish("shared", 2, "exclude")).toEqual([]);
    expect(f.writes).toHaveLength(3);
  } finally { await f.close(); }
});

it("imports collaboration-only links once, preserving exclusions, existing SQLite choices and account isolation", async () => {
  const f = fixture();
  try {
    const save = (projectId: string, accountId: string, selection: CollabLinks) => {
      const path = join(f.projects, projectId);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "links.json"), JSON.stringify({ projectId, accountId, ...selection }));
      f.selections[projectId] = selection;
    };
    f.write("yes", "B");
    f.write("no", "B");
    save("space", "member", { groups: [group("B", "no")], sessions: [] });
    save("different-account", "other", { groups: [group("B")], sessions: [] });
    save("cleared", "member", { groups: [group("B")], sessions: [] });
    f.store.db.prepare("INSERT INTO project_memory_linked_projects(account,project,selection) VALUES(?,?,?)")
      .run("local", "cleared", JSON.stringify({ groups: [], sessions: [] }));
    await f.sync();
    expect(await f.start("yes")).toEqual(["space"]);
    expect(await f.start("no")).toEqual([]);
    expect(f.writes).toEqual(["space/codex:yes"]);
    f.selections.space = { groups: [], sessions: [] };
    await f.linked.save("space");
    await f.sync();
    expect(await f.start("yes", "removed")).toEqual([]);
    expect(f.writes).toHaveLength(1);
  } finally { await f.close(); }
});

it("recognizes the earlier folder-only receipt when the same thread is later linked", async () => {
  const f = fixture();
  try {
    f.memory.scope.replace("local", "space", [], [f.B]);
    f.write("existing", "B");
    expect(await f.start("existing")).toEqual(["space"]);
    expect(await f.finish("existing")).toEqual(["space"]);
    expect(f.writes).toEqual(["space/codex:session_opaque_existing"]);
    f.selections.space = { groups: [group("B")], sessions: [] };
    await f.linked.save("space");
    await f.sync();
    expect(f.writes).toHaveLength(1);
    f.write("existing", "B", 2);
    expect(await f.start("existing", "second")).toEqual(["space"]);
    await f.finish("existing", 2, "second");
    await f.sync();
    expect(f.writes).toEqual(["space/codex:session_opaque_existing", "space/codex:existing"]);
  } finally { await f.close(); }
});

it("runs the installed project-only hook for every space bound to a Codex project without enabling personal memory", async () => {
  const f = fixture(() => ({
    topics: Array.from({ length: 5 }, (_, i) => ({ project_id: "one", topic_summary: "Only for this space " + i })),
    messages: [{ project_id: "two", content: "Release progress" }, { project_id: "unrelated", content: "Wrong project" }]
  }));
  const home = dirname(f.projects);
  const app = projectMemoryTestApp(f.memory, f.linked);
  try {
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    await f.linked.sync();
    writeFileSync(join(home, "runtime.json"), JSON.stringify({ baseUrl, localToken: "local" }));
    writeFileSync(join(home, "collab-agent-access.json"), JSON.stringify({ granted: true, disabledAgents: [] }));
    const target = createCodexSkillTarget({ rootDirectory: home, memmyConfigPath: join(home, "config.yaml"),
      trustHooks: async () => {} });
    await target.installProjectHook!();
    const hook = (session_id: string, hook_event_name = "UserPromptSubmit") => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [join(home, "hooks", "memmy-project-hook.mjs")], { cwd: home });
      let stdout = "", stderr = "";
      child.stdout.on("data", data => { stdout += data; });
      child.stderr.on("data", data => { stderr += data; });
      child.on("error", reject);
      child.on("close", code => code ? reject(new Error(stderr)) : resolve(stdout));
      child.stdin.end(JSON.stringify({ session_id, hook_event_name, cwd: f.B, turn_id: "first",
        prompt: "unique request text", last_assistant_message: "Never accept an answer from stdin" }));
    });

    const shared = group("B", "private");
    const entry = { scopes: [shared], text: "", updatedAt: "2026-12-12T00:00:00Z" };
    writeFileSync(join(home, "collab-project-instructions.json"), JSON.stringify({ version: 1, projects: {
      one: { ...entry, name: "研发", text: "团队约定" },
      two: { ...entry, name: "发布", members: ["小李"] },
      other: { ...entry, name: "其他", scopes: [{ sourceId: "codex", groupId: "C", roots: [f.B] }] }
    } }));
    f.memory.scope.replace("local", "unrelated", [], [f.B]);
    for (const id of ["one", "two"]) {
      f.selections[id] = { groups: [shared], sessions: [] };
      await f.linked.save(id);
    }
    f.write("selected", "B", 0);
    f.write("private", "B");
    f.write("staying", "A");
    for (const id of ["private", "staying"]) {
      expect(await hook(id)).not.toMatch(/Only for this space|Release progress|collab_project/u);
      await hook(id, "Stop");
    }
    expect(f.searches).toEqual([]);
    expect(f.writes).toEqual([]);
    const context = JSON.parse(await hook("selected")).hookSpecificOutput.additionalContext;
    expect(context).toContain('<collab_project name="研发">');
    expect(context).toContain('<collab_project name="发布">');
    expect(context).toContain("检索全部关联项目");
    expect(context).toContain("Only for this space");
    expect(context).toContain("Release progress");
    expect(context).not.toMatch(/Wrong project|其他/u);
    expect(f.searches).toEqual([["one", "two"]]);
    f.write("selected", "B");
    await hook("selected", "Stop");
    const expectedWrites = ["one/codex:selected", "two/codex:selected"];
    await vi.waitFor(() => expect(f.writes.sort()).toEqual(expectedWrites));
    await hook("selected", "Stop");
    await f.sync();
    expect(f.writes.sort()).toEqual(expectedWrites);
    const activity = new ProjectActivity(f.store.db, () => "local");
    const page = await activity.list({ sourceAgent: "codex" }, async () => ({
      logs: [], total: 0, limit: 20, offset: 0, serverTime: new Date().toISOString()
    }));
    expect(page.logs.map(log => log.toolName)).toEqual(["memory_add", "memory_add", "memory_search"]);
    expect(page.logs.slice(0, 2).map(log => JSON.parse(log.inputJson).projectIds).sort()).toEqual([["one"], ["two"]]);
    expect(JSON.parse(page.logs[2]!.inputJson).projectIds).toEqual(["one", "two"]);
    expect(JSON.stringify(page.logs)).not.toMatch(/unique request text|Only for this space|Release progress|Never accept an answer|private|staying/u);
    expect(JSON.parse(page.logs[2]!.outputJson)).toMatchObject({ status: "success", count: 6 });
    f.access.granted = false;
    expect(await hook("selected")).not.toContain("Only for this space");
    f.access.granted = true;
    await target.installPlugin!("codex");
    expect(await hook("selected")).not.toContain("Only for this space");
    f.write("selected", "B", 2);
    await hook("selected", "Stop");
    expect(f.searches).toHaveLength(1);
    expect(f.writes).toHaveLength(2);
  } finally {
    await app.close();
    await f.close();
  }
}, 30000);
