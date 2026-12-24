import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { createSourceRegistry } from "@memmy/agent-source-readers/adapters/source-registry";
import { createAntigravitySourceAdapter } from "@memmy/agent-source-readers/adapters/antigravity/index";
import { createClaudeCodeSourceAdapter } from "@memmy/agent-source-readers/adapters/claude-code/index";
import { createCursorSourceAdapter } from "@memmy/agent-source-readers/adapters/cursor/index";
import { createDeepseekHarnessSourceAdapter } from "@memmy/agent-source-readers/adapters/deepseek-harness/index";
import { createHermesSourceAdapter } from "@memmy/agent-source-readers/adapters/hermes/index";
import { createOpencodeSourceAdapter } from "@memmy/agent-source-readers/adapters/opencode/index";
import { createPiSourceAdapter } from "@memmy/agent-source-readers/adapters/pi/index";
import { createQwenworkSourceAdapter } from "@memmy/agent-source-readers/adapters/qwenwork/index";
import { createWorkbuddySourceAdapter } from "@memmy/agent-source-readers/adapters/workbuddy/index";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { createLocalSessionReader, currentSessionGroup } from "../../../adapters/outbound/agent-source/session-reference/local-session-reader.js";
import { createSessionGrouper } from "../../../adapters/outbound/agent-source/session-reference/session-group.js";
import { createAppStateStore } from "../../../infrastructure/app-state-store/index.js";
import { LinkedProjectMemory } from "../linked-sessions.js";
import { ProjectMemoryService } from "../service.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "memmy-agent-moves-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const A = join(root, "dir-A"), B = join(root, "dir-B");
  mkdirSync(A);
  mkdirSync(B);
  return { root, A, B };
}

function database(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  cleanup.push(() => db.close());
  return db;
}

function fixture(root: string, adapter: SourceAdapter, folder: string) {
  const { sourceId } = adapter.descriptor;
  const store = createAppStateStore({ databasePath: join(root, "app.sqlite") });
  cleanup.push(() => store.close());
  const reader = createLocalSessionReader({ registry: createSourceRegistry([adapter]), now: () => 0 });
  const deliveries: string[] = [];
  const memory = new ProjectMemoryService(store.db, () => ({ id: "account", credential: "test" }), {
    async projectMemory(_credential, _method, path, body) {
      if (path !== "add") throw new Error(path);
      deliveries.push(String(body!.conversation_id));
      return { task_id: "accepted" };
    }
  });
  const linked = new LinkedProjectMemory({
    db: store.db, reader, memory,
    getCollabAccount: () => ({ accountId: "account", credential: "test" }),
    agentAccess: async () => ({ granted: true, disabledAgents: [] }),
    collab: {
      getLinks: async () => ({ groups: [{ sourceId, groupId: folder, excluded: ["private"] }],
        sessions: [{ sourceId, conversationId: "picked" }] }),
      listLocalSessions: input => reader.available(input)
    }
  });
  const session = (conversation_id: string) => ({ source: sourceId, conversation_id });
  const scope = async (id: string, cwd: string) => {
    const input = { ...session(id), cwd };
    memory.scope.open("account", input);
    return memory.scope.projects("account", input);
  };
  return {
    reader, linked, deliveries, scope, memory,
    pending: () => store.db.prepare("SELECT count(*) AS n FROM project_memory_submissions WHERE request IS NOT NULL").get()?.n,
    queue: (id: string) => memory.queueLinkedTurns("space", "test", session(id), [{
      id: "turn", messages: [{ role: "user", content: "Question" }, { role: "assistant", content: "Reply" }]
    }], folder),
    scan: () => linked.sync()
  };
}

const at = "2026-11-02T00:00:00.000Z";
const fileAdapters = {
  claude_code: (rootDirectory: string) => createClaudeCodeSourceAdapter({ projectsRoot: join(rootDirectory, "projects") }),
  workbuddy: (rootDirectory: string) => createWorkbuddySourceAdapter({ rootDirectory }),
  qwenwork: (rootDirectory: string) => createQwenworkSourceAdapter({ rootDirectory }),
  pi: (rootDirectory: string) => createPiSourceAdapter({ rootDirectory }),
  deepseek_harness: (rootDirectory: string) => createDeepseekHarnessSourceAdapter({ rootDirectory })
};

function files(root: string, id: keyof typeof fileAdapters) {
  const adapter = fileAdapters[id](root);
  let tick = 1795514529;
  function write(sessionId: string, cwd: string, activity = ++tick) {
    const deepseek = id === "deepseek_harness";
    const file = deepseek ? join(root, "sessions", "project", sessionId, "session.jsonl")
      : join(adapter.descriptor.dataPath, "project", sessionId + ".jsonl");
    mkdirSync(dirname(file), { recursive: true });
    if (id === "workbuddy") {
      // The sidecar moves while the transcript retains the original working directory.
      const meta = join(dirname(file), sessionId + ".meta.json");
      writeFileSync(meta, JSON.stringify({ cwd }));
      utimesSync(meta, ++tick, tick);
    }
    const rows = deepseek ? [
      { type: "session", id: sessionId, cwd },
      { type: "turn/start", time: 1780404000000, seq: 0, data: { turn: 1 } },
      { type: "user/message", time: 1780404001000, seq: 1, data: { id: "q", role: "user", source: { kind: "user" },
        content: [{ type: "text", text: "Question" }] } },
      { type: "assistant/message", time: 1780404002000, seq: 2, data: { message: { id: "a", role: "assistant",
        content: [{ type: "text", text: "Reply" }] } } },
      { type: "turn/end", time: 1780404003000, seq: 3, data: { turn: 1, reason: { kind: "completed" } } }
    ] : ["user", "assistant"].map(role => ({
      type: id === "pi" || id === "workbuddy" ? "message" : role, id: role, uuid: role, sessionId,
      cwd: id === "workbuddy" ? join(root, "dir-A") : cwd, timestamp: at,
      message: { role, content: [{ type: "text", text: role === "user" ? "Question" : "Reply" }] }
    }));
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    utimesSync(file, activity, activity);
  }
  return { adapter, write };
}

function cursor(root: string) {
  const storageRoot = join(root, "workspaceStorage");
  const globalStateDbPath = join(root, "globalStorage", "state.vscdb");
  const adapter = createCursorSourceAdapter({ storageRoot, globalStateDbPath });
  const db = database(globalStateDbPath);
  db.exec(`CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY,workspaceId TEXT,isSubagent INTEGER,lastUpdatedAt INTEGER)`);
  function write(id: string, cwd: string, activity = 1) {
    const workspaceId = cwd ? cwd.split("/").at(-1)! : "empty-window";
    if (cwd) {
      mkdirSync(join(storageRoot, workspaceId), { recursive: true });
      writeFileSync(join(storageRoot, workspaceId, "workspace.json"), JSON.stringify({ folder: pathToFileURL(cwd).href }));
    }
    db.prepare("INSERT INTO composerHeaders VALUES(?,?,0,?) ON CONFLICT(composerId) DO UPDATE SET workspaceId=excluded.workspaceId")
      .run(id, workspaceId, activity);
    const insert = db.prepare("INSERT OR IGNORE INTO cursorDiskKV VALUES(?,?)");
    const bubbles = [{ bubbleId: "q", type: 1, createdAt: at, text: "Question", requestId: "request" },
      { bubbleId: "a", type: 2, createdAt: "2026-11-02T00:01:00.000Z", text: "Reply" }];
    insert.run("composerData:" + id, JSON.stringify({ composerId: id, fullConversationHeadersOnly: bubbles }));
    for (const bubble of bubbles) insert.run("bubbleId:" + id + ":" + bubble.bubbleId, JSON.stringify({ _v: 3, ...bubble }));
  }
  return { adapter, write };
}

function opencode(root: string) {
  const databasePath = join(root, "opencode.db");
  const adapter = createOpencodeSourceAdapter({ databasePath });
  const db = database(databasePath);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT,time_created INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER,data TEXT);
    CREATE TABLE part(id TEXT PRIMARY KEY,message_id TEXT,time_created INTEGER,data TEXT)`);
  function write(id: string, cwd: string, activity: number) {
    const created = activity * 1000;
    if (db.prepare("UPDATE session SET directory=? WHERE id=?").run(cwd, id).changes) return;
    // OpenCode enumerates by creation time. The other sessions were started earlier but used more recently.
    db.prepare("INSERT INTO session VALUES(?,NULL,?,?)").run(id, cwd, id.startsWith("a-") ? created - 1000000 : created);
    const message = db.prepare("INSERT INTO message VALUES(?,?,?,?)");
    const part = db.prepare("INSERT INTO part VALUES(?,?,?,?)");
    message.run(id + "-q", id, created, JSON.stringify({ role: "user", agent: "build", time: { created } }));
    message.run(id + "-a", id, created + 1, JSON.stringify({ role: "assistant", finish: "stop", parentID: id + "-q", time: { created, completed: created + 2 } }));
    part.run(id + "-1", id + "-q", created, JSON.stringify({ type: "text", text: "Question" }));
    part.run(id + "-2", id + "-a", created + 1, JSON.stringify({ type: "text", text: "Reply" }));
  }
  return { adapter, write };
}

function hermes(root: string) {
  const adapter = createHermesSourceAdapter({ rootDirectory: root });
  const db = database(join(root, "state.db"));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE sessions(id TEXT PRIMARY KEY,cwd TEXT);
    CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,timestamp INTEGER,finish_reason TEXT)`);
  function write(id: string, cwd: string, activity: number) {
    if (db.prepare("UPDATE sessions SET cwd=? WHERE id=?").run(cwd, id).changes) return;
    db.prepare("INSERT INTO sessions VALUES(?,?)").run(id, cwd);
    const message = db.prepare("INSERT INTO messages VALUES(NULL,?,?,?,?,?)");
    message.run(id, "user", "Question", activity, null);
    message.run(id, "assistant", "Reply", activity + 1, "stop");
  }
  return { adapter, write };
}

function antigravity(root: string) {
  const adapter = createAntigravitySourceAdapter(root);
  const db = database(join(root, "conversation_summaries.db"));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,workspace_uris TEXT,title TEXT,status TEXT,not_fully_idle INTEGER)`);
  function write(id: string, cwd: string, activity: number) {
    const uris = JSON.stringify([pathToFileURL(cwd).href]);
    if (db.prepare("UPDATE conversation_summaries SET workspace_uris=? WHERE conversation_id=?").run(uris, id).changes) return;
    db.prepare("INSERT INTO conversation_summaries VALUES(?,?,'','CASCADE_RUN_STATUS_IDLE',0)").run(id, uris);
    const file = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const rows = [{ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Question" },
      { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: "Reply" }];
    writeFileSync(file, rows.map((row, step_index) => JSON.stringify({ ...row, step_index, created_at: at })).join("\n") + "\n");
    utimesSync(file, activity, activity);
  }
  return { adapter, write };
}

it.each(["cursor", "claude_code", "workbuddy", "pi", "qwenwork", "deepseek_harness", "hermes", "antigravity", "opencode"] as const)(
  "%s syncs an old session moved outside the picker window without any new messages", async source => {
    const { root, A, B } = workspace();
    const { adapter, write } = source === "cursor" ? cursor(root) : source === "hermes" ? hermes(root)
      : source === "antigravity" ? antigravity(root) : source === "opencode" ? opencode(root) : files(root, source);
    const f = fixture(root, adapter, B);
    const old = 1700000000;
    write("moving", A, old);
    write("private", B, old);
    for (let i = 1; i <= 505; i++) write("a-" + i, A, old + i);
    await f.linked.save("space");
    const picker = await f.reader.available({ limit: 500, fresh: true });
    expect(picker.sessions).toHaveLength(100);
    expect(picker.sessions.some(s => s.conversationId === "moving")).toBe(false);
    const read = vi.spyOn(f.reader, "readMany");
    await f.scan();
    expect(f.pending()).toBe(0);
    if (source === "workbuddy") {
      writeFileSync(join(root, "projects", "project", "moving.meta.json"), JSON.stringify({ cwd: B }));
    } else {
      write("moving", B, old);
    }
    await f.scan();
    expect(f.pending()).toBe(1);
    expect(read.mock.calls.map(([input]) => input.conversationIds)).toEqual([["moving"]]);
    await f.memory.retryPending();
    await f.scan();
    await f.memory.retryPending();
    expect(f.deliveries).toEqual([source + ":moving"]);
    expect(await f.scope("moving", A)).toEqual(["space"]);
    expect(await f.scope("private", B)).toEqual([]);
  }, 20000);

it("syncs an old move into a folder already larger than the board quota, keeping the other checkpoints", async () => {
  const { root, A, B } = workspace();
  const { adapter, write } = opencode(root);
  const f = fixture(root, adapter, B);
  const old = 1700000000;
  write("moving", A, old);
  write("private", B, old);
  for (let i = 1; i <= 101; i++) write("a-" + i, B, old + i);
  await f.linked.save("space");
  await f.scan();
  expect(f.pending()).toBe(101);
  const read = vi.spyOn(f.reader, "readMany");
  write("moving", B, old);
  await f.scan();
  await f.scan();
  expect(f.pending()).toBe(102);
  expect(read.mock.calls.map(([input]) => input.conversationIds)).toEqual([["moving"]]);
});

it.each(["cursor", "claude_code", "workbuddy", "pi", "qwenwork", "deepseek_harness"] as const)(
  "%s checks the current owner for recall, queue delivery, re-entry and deduplication", async source => {
    const { root, A, B } = workspace();
    const { adapter, write } = source === "cursor" ? cursor(root) : files(root, source);
    const f = fixture(root, adapter, B);
    write("moving", A);
    write("staying", A);
    write("private", B);
    await f.linked.save("space");
    await f.scan();
    expect(await f.scope("moving", B)).toEqual([]);
    expect(await f.scope("private", B)).toEqual([]);
    write("moving", B);
    if (source === "cursor") {
      expect(createSessionGrouper(adapter)({ conversationId: "moving", workspacePath: A })?.id).toBe(B);
    }
    expect(await f.scope("moving", A)).toEqual(["space"]);
    expect(await f.scope("staying", B)).toEqual([]);
    await f.scan();
    expect(f.pending()).toBe(1);
    write("moving", source === "cursor" ? "" : A);
    if (source === "cursor") {
      expect(createSessionGrouper(adapter)({ conversationId: "moving", workspacePath: B })).toBeNull();
    }
    // Last scan still reports B. Both the queue and the open hook must reject it immediately.
    expect(await f.scope("moving", B)).toEqual([]);
    await f.memory.retryPending();
    expect(f.deliveries).toEqual([]);
    expect(f.pending()).toBe(0);
    write("moving", B);
    await f.scan();
    await f.memory.retryPending();
    await f.scan();
    await f.memory.retryPending();
    expect(f.deliveries).toEqual([source + ":moving"]);
  });

it.each(["opencode", "antigravity", "hermes"])("%s checks current SQLite membership even with an old launch directory", async sourceId => {
  const { root, A, B } = workspace();
  const dataPath = sourceId === "opencode" ? join(root, "opencode.db") : root;
  const db = database(sourceId === "opencode" ? dataPath : join(root, sourceId === "hermes" ? "state.db" : "conversation_summaries.db"));
  const [table, id, column] = sourceId === "opencode" ? ["session", "id", "directory"] :
    sourceId === "hermes" ? ["sessions", "id", "cwd"] : ["conversation_summaries", "conversation_id", "workspace_uris"];
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE ${table}(${id} TEXT PRIMARY KEY,${column} TEXT)`);
  const write = (thread: string, cwd: string) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES(?,?)`)
    .run(thread, sourceId === "antigravity" ? JSON.stringify([pathToFileURL(cwd).href]) : cwd);
  const adapter = { descriptor: { sourceId, dataPath, builtin: true, displayName: sourceId },
    detect: async () => true, scan: vi.fn() };
  const f = fixture(root, adapter, B);
  await f.linked.save("space");
  for (const thread of ["moving", "staying", "picked"]) write(thread, A);
  write("private", B);
  expect(await f.scope("moving", B)).toEqual([]);
  write("moving", B);
  if (sourceId === "hermes") {
    expect(createSessionGrouper(adapter)({ conversationId: "moving", workspacePath: A })?.id).toBe(B);
  }
  expect(await f.scope("moving", A)).toEqual(["space"]);
  expect(await f.queue("moving")).toBe(true);
  expect(await f.queue("picked")).toBe(true);
  expect(await f.queue("private")).toBe(false);
  expect(await f.queue("staying")).toBe(false);
  write("moving", A);
  expect(await f.scope("moving", B)).toEqual([]);
  await f.memory.retryPending();
  expect(f.deliveries).toEqual([sourceId + ":picked"]);
  write("moving", B);
  for (let i = 0; i < 2; i++) {
    await f.queue("moving");
    await f.memory.retryPending();
  }
  expect(f.deliveries).toEqual([sourceId + ":picked", sourceId + ":moving"]);
});

it("OpenCode follows the current v2 directory even if the pre-migration table still points to the bound folder", async () => {
  const { root, A, B } = workspace();
  const databasePath = join(root, "opencode.db");
  const db = database(databasePath);
  db.exec("CREATE TABLE session(id TEXT,directory TEXT); CREATE TABLE session_v2(id TEXT,directory TEXT); CREATE TABLE session_message(id TEXT)");
  db.prepare("INSERT INTO session VALUES('moving',?)").run(B);
  db.prepare("INSERT INTO session_v2 VALUES('moving',?)").run(A);
  const f = fixture(root, createOpencodeSourceAdapter({ databasePath }), B);
  await f.linked.save("space");
  expect(await f.scope("moving", B)).toEqual([]);
  db.prepare("UPDATE session_v2 SET directory=?").run(B);
  expect(await f.scope("moving", A)).toEqual(["space"]);
});

it("OpenClaw has no workspace identity and never grants a group from a hook cwd", async () => {
  const { root, B } = workspace();
  const f = fixture(root, { descriptor: { sourceId: "openclaw", dataPath: root, builtin: true, displayName: "OpenClaw" },
    detect: async () => true, scan: vi.fn() }, B);
  await f.linked.save("space");
  expect(await currentSessionGroup(f.reader, { sourceId: "openclaw", conversationId: "unknown" }, B)).toBeNull();
  expect(await f.scope("unknown", B)).toEqual([]);
  expect(await f.scope("picked", B)).toEqual(["space"]);
  expect(await f.queue("unknown")).toBe(false);
  expect(await f.queue("picked")).toBe(true);
  await f.memory.retryPending();
  expect(f.deliveries).toEqual(["openclaw:picked"]);
});

it("pauses while ownership is unknown and rechecks a move between receipt lookup and retry", async () => {
  const { root, A, B } = workspace();
  const store = createAppStateStore({ databasePath: join(root, "app.sqlite") });
  cleanup.push(() => store.close());
  let current: string | undefined = B;
  const requests: string[] = [];
  const memory = new ProjectMemoryService(store.db, () => ({ id: "local", credential: "test" }), {
    async projectMemory(_credential, method) {
      requests.push(method);
      if (method === "POST") throw new Error("response lost");
      current = A;
      return { status: "not_accepted" };
    }
  });
  const sourceId = "cursor";
  const linked = new LinkedProjectMemory({
    db: store.db, memory,
    reader: { available: vi.fn(), read: vi.fn(), readMany: vi.fn(), groupForSession: async () => current },
    getCollabAccount: () => ({ accountId: "member", credential: "test" }),
    agentAccess: async () => ({ granted: true, disabledAgents: [] }),
    collab: { getLinks: async () => ({ groups: [{ sourceId, groupId: B, excluded: [] }], sessions: [] }), listLocalSessions: vi.fn() }
  });
  await linked.save("space");
  expect(await memory.queueLinkedTurns("space", "test", { source: sourceId, conversation_id: "moving" }, [{
    id: "q", messages: [{ role: "user", content: "Question" }, { role: "assistant", content: "Reply" }]
  }], B)).toBe(true);
  current = undefined;
  await memory.retryPending();
  expect(requests).toEqual([]);
  current = B;
  for (let retry = 0; retry < 2; retry++) {
    store.db.exec("UPDATE project_memory_submissions SET retry_at=0");
    await memory.retryPending();
  }
  expect(requests).toEqual(["POST", "GET"]);
  expect(store.db.prepare("SELECT request FROM project_memory_submissions").get()?.request).toBeNull();
});
