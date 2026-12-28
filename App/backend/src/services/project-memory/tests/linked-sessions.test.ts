import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { projectMemoryTestApp } from "../../../tests/project-memory-app.js";
import { readClaudeSessionFile } from "../../../adapters/outbound/agent-source/session-reference/claude-transcript.js";
import type { LocalSession, LocalSessionReader } from "../../../adapters/outbound/agent-source/session-reference/local-session-reader.js";
import { createAppStateStore } from "../../../infrastructure/app-state-store/index.js";
import type { CollabLinks, CollabService } from "../../collab-service.js";
import { LinkedProjectMemory } from "../linked-sessions.js";
import { ProjectMemoryService } from "../service.js";

it("captures Claude user image blocks and references documents without reading files or including tool images", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-claude-image-"));
  try {
    const path = join(root, "session-1.jsonl");
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
    const file = { type: "document", title: "manual.md", source: { type: "text", data: "private file" } };
    writeFileSync(path, [
      ["user", [image, file, { type: "text", text: "Describe it" }]],
      ["assistant", [{ type: "tool_use", id: "t", name: "Read", input: {} }]],
      ["user", [{ type: "tool_result", tool_use_id: "t", content: [image] }]],
      ["assistant", [{ type: "text", text: "Done" }]]
    ].map(([role, content], i) => JSON.stringify({ type: role, uuid: "m" + i, sessionId: "session-1",
      timestamp: "2026-12-11T02:00:00Z", message: { role, content } })).join("\n"));
    const read = (capture: boolean) => readClaudeSessionFile({
      descriptor: { sourceId: "claude_code", displayName: "Claude Code", builtin: true, dataPath: root },
      detect: async () => true, async *scan() {}
    }, () => null, path, "/repo", capture);
    expect(JSON.stringify(await read(false))).not.toContain(image.source.data);
    const session = await read(true);
    expect(session!.turns[0]!.projectMemory?.images).toEqual(["data:image/png;base64," + image.source.data]);
    expect(session!.turns[0]!.projectMemory?.messages[0]?.content).toContain("manual.md");
    expect(JSON.stringify(session)).not.toContain("private file");
    expect(session!.turns).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("queues only opted-in sessions through the project memory endpoint and resumes them in order after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-linked-memory-"));
  const databasePath = join(root, "app.sqlite");
  const transcript = join(root, "session-1.jsonl");
  writeFileSync(transcript, [
    ["user", "Check the build"],
    ["assistant", [{ type: "tool_use", id: "call-1", name: "Read", input: { path: "build.log" } }]],
    ["user", [{ type: "tool_result", tool_use_id: "call-1", content: "Build passed" }]],
    ["assistant", [{ type: "text", text: "The build passed." }]],
    ["user", "Can we merge?"],
    ["assistant", [{ type: "text", text: "Yes." }]]
  ].map(([role, content], index) => JSON.stringify({
    type: role, uuid: `message-${index}`, sessionId: "session-1", cwd: "/repo",
    timestamp: `2026-12-11T02:00:0${index}Z`, message: { role, content }
  })).join("\n"));
  let store = createAppStateStore({ databasePath });
  const writes: Array<Record<string, unknown>> = [];
  const receiptPaths: string[] = [];
  const setup = () => {
    const memory = new ProjectMemoryService(store.db, () => ({ id: "active", credential: "member-token" }), {
      async projectMemory(_credential, method, path, body) {
        if (method === "GET") {
          receiptPaths.push(path);
          return { status: "not_accepted" };
        }
        expect(path).toBe("add");
        writes.push(body!);
        if (writes.length === 1) throw new Error("offline");
        return { task_id: `task-${writes.length}` };
      }
    });
    const collab = {
      getLinks: vi.fn(async () => ({ groups: [], sessions: [{ sourceId: "claude_code", conversationId: "session-1" }] })),
      listLocalSessions: vi.fn(async () => ({ sessions: [{
        sourceId: "claude_code", conversationId: "session-1", updatedAt: "2026-12-11T02:00:05.000Z",
        title: "", lastQuestion: "", agentName: "Claude Code", turnCount: 2, workspacePath: "/repo", group: null
      }] }))
    };
    const reader = {
      available: vi.fn(), read: vi.fn(), readMany: vi.fn(async ({ projectMemory }: { projectMemory?: boolean }) => {
        const session = (await readClaudeSessionFile({
          descriptor: { sourceId: "claude_code", displayName: "Claude Code", builtin: true, dataPath: root },
          detect: async () => true, async *scan() {}
        }, () => null, transcript, "/repo", projectMemory))!;
        return { sessions: [{ ...session, turns: [...session.turns].reverse() }], missing: [], unreadable: [] };
      })
    };
    const linked = new LinkedProjectMemory({
      db: store.db, memory, collab, reader,
      getCollabAccount: () => ({ accountId: "member", credential: "member-token" }),
      agentAccess: async () => ({ granted: true, disabledAgents: [] })
    });
    return { memory, linked, reader };
  };
  const { memory, linked, reader } = setup();
  const app = projectMemoryTestApp(memory, linked);
  let stopped = false;
  try {
    await app.ready();
    await linked.sync();
    expect(reader.readMany).not.toHaveBeenCalled();
    const req = { method: "PUT" as const, url: "/api/project-memory/linked-sessions", payload: { project_id: "p-1" } };
    expect((await app.inject(req)).statusCode).toBe(401);
    expect((await app.inject({ ...req, headers: { "x-memmy-local-token": "local" } })).json()).toEqual({ ok: true });
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    await app.close();
    stopped = true;
    expect(store.db.prepare("SELECT count(*) AS count FROM project_memory_submissions WHERE request IS NOT NULL").get()?.count).toBe(2);
    expect(writes[0]).toMatchObject({ conversation_id: "claude_code:session-1", messages: [
      { role: "user", content: "Check the build" },
      { role: "assistant", tool_calls: [{ id: "call-1", function: { name: "Read" } }] },
      { role: "tool", tool_call_id: "call-1", content: "Build passed" },
      { role: "assistant", content: "The build passed." }
    ] });
    rmSync(transcript);
    store.close();
    store = createAppStateStore({ databasePath });
    const restarted = setup();
    store.db.exec("UPDATE project_memory_submissions SET retry_at=0 WHERE request IS NOT NULL");
    await restarted.memory.retryPending();
    expect(receiptPaths).toEqual([`submissions/${writes[0]!.submission_id}?project_id=p-1`]);
    expect(writes).toHaveLength(3);
    expect(writes[1]).toEqual(writes[0]);
    expect(writes[2]).toMatchObject({ conversation_id: "claude_code:session-1", messages: [
      { role: "user", content: "Can we merge?", chat_time: "2026-12-11T02:00:04.000Z" },
      { role: "assistant", content: "Yes.", chat_time: "2026-12-11T02:00:05.000Z" }
    ] });
    expect(restarted.reader.readMany).not.toHaveBeenCalled();
  } finally {
    if (!stopped) await app.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("restores the previous memory selection without writing the collaboration links file", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-linked-selection-"));
  const store = createAppStateStore({ databasePath: join(root, "app.sqlite") });
  const legacy = join(root, "projects");
  const optedIn = { groups: [], sessions: [{ sourceId: "codex", conversationId: "one" }] };
  const legacyContents = JSON.stringify({ projectId: "project", accountId: "member", memoryLinks: optedIn });
  mkdirSync(join(legacy, "project"), { recursive: true });
  writeFileSync(join(legacy, "project", "links.json"), legacyContents);
  const memory = new ProjectMemoryService(store.db, () => ({ id: "active", credential: "member-token" }), {});
  const linked = new LinkedProjectMemory({
    db: store.db, memory, legacyProjectsDir: legacy,
    collab: { getLinks: vi.fn(), listLocalSessions: vi.fn() },
    reader: { available: vi.fn(), read: vi.fn(), readMany: vi.fn() },
    getCollabAccount: () => ({ accountId: "member", credential: "member-token" }),
    agentAccess: async () => ({ granted: true, disabledAgents: [] })
  });
  try {
    await linked.restoreSelections();
    const row = store.db.prepare("SELECT project, selection FROM project_memory_linked_projects WHERE account=?").get("active");
    expect(row).toEqual({ project: "project", selection: JSON.stringify(optedIn) });
    expect(readFileSync(join(legacy, "project", "links.json"), "utf8")).toBe(legacyContents);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("registers just the CLI-linked session and submits its history and later turns through the shared scanner", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-cli-linked-memory-"));
  const store = createAppStateStore({ databasePath: join(root, "app.sqlite") });
  const sourceId = "claude_code";
  const accountId = "member";
  const projectId = "project";
  function session(conversationId: string, questions: string[]): LocalSession {
    return {
      conversationId, sourceId, agentName: "Claude Code", title: conversationId, lastQuestion: questions.at(-1)!,
      workspacePath: "/repo", group: null, updatedAt: `2026-12-11T02:00:0${questions.length}Z`,
      turns: questions.map((question, index) => ({
        question, reply: "Done", steps: [], startedAt: `2026-12-11T02:00:0${index}Z`,
        projectMemory: { id: String(index), messages: [{ role: "user", content: question }, { role: "assistant", content: "Done" }] }
      }))
    };
  }
  const picked = { sourceId, conversationId: "picked" };
  let sessions = [session("saved", ["Saved from the board"]), session("picked", ["Before adding"]),
    session("other", ["Another linked session"])];
  const links: CollabLinks = { groups: [], sessions: [{ sourceId, conversationId: "saved" }] };
  const collab = {
    getLinks: async () => links,
    listLocalSessions: async () => ({ sessions: sessions.map(({ turns, ...item }) => ({ ...item, turnCount: turns.length })), refreshing: false }),
    addCurrentSession: async () => ({ text: "已关联。", linkedSession: { ...picked, projectId, accountId } })
  } satisfies Pick<CollabService, "getLinks" | "listLocalSessions" | "addCurrentSession">;
  const readMany = vi.fn<LocalSessionReader["readMany"]>(async ({ conversationIds }) => ({
    sessions: sessions.filter(item => conversationIds.includes(item.conversationId)), missing: [], unreadable: []
  }));
  const writes: unknown[] = [];
  const memory = new ProjectMemoryService(store.db, () => ({ id: "active", credential: "local" }), {
    async projectMemory(_credential, _method, path, body) {
      expect(path).toBe("add");
      writes.push(body);
      return { task_id: `task-${writes.length}` };
    }
  });
  const linked = new LinkedProjectMemory({
    db: store.db, memory, collab, reader: { available: vi.fn(), read: vi.fn(), readMany },
    getCollabAccount: () => ({ accountId, credential: "local" }),
    agentAccess: async () => ({ granted: true, disabledAgents: [] })
  });
  const app = projectMemoryTestApp(memory, linked, collab as CollabService);
  const headers = { "x-memmy-local-token": "local" };
  const add = () => app.inject({ method: "POST", url: "/api/collab/sessions/add", headers, payload: { project: projectId } });

  try {
    await app.ready();
    expect((await app.inject({ method: "PUT", url: "/api/project-memory/linked-sessions", headers, payload: { project_id: projectId } })).json())
      .toEqual({ ok: true });
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    readMany.mockClear();

    // The collaboration link must still be present when the CLI requests registration.
    expect((await add()).json().text).toContain("项目记忆同步未启动");
    links.sessions.push(picked, { sourceId, conversationId: "other" });
    expect((await add()).json()).toEqual({ text: "已关联。" });
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect((await add()).json()).toEqual({ text: "已关联。" });
    await linked.sync();
    expect(readMany.mock.calls).toEqual([[{ sourceId, conversationIds: ["picked"], projectMemory: true }]]);

    sessions = sessions.map(item => item.conversationId === "picked" ? session("picked", ["Before adding", "After adding"]) : item);
    await linked.sync();
    await memory.retryPending();
    expect(writes).toEqual([
      expect.objectContaining({ conversation_id: "claude_code:saved" }),
      expect.objectContaining({ conversation_id: "claude_code:picked", messages: [
        expect.objectContaining({ content: "Before adding" }), expect.objectContaining({ content: "Done" })
      ] }),
      expect.objectContaining({ conversation_id: "claude_code:picked", messages: [
        expect.objectContaining({ content: "After adding" }), expect.objectContaining({ content: "Done" })
      ] })
    ]);
  } finally {
    await app.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("rechecks queued Codex group links on delivery and keeps explicit picks after a move", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-codex-queue-"));
  const store = createAppStateStore({ databasePath: join(root, "app.sqlite") });
  const deliver = vi.fn(async () => ({ task_id: "done" }));
  const memory = new ProjectMemoryService(store.db, () => ({ id: "active", credential: "member" }), { projectMemory: deliver });
  const selection = {
    groups: [{ sourceId: "codex", groupId: "web", excluded: [] }],
    sessions: [{ sourceId: "codex", conversationId: "picked" }]
  };
  const codexAssignment = vi.fn(() => ({ groupId: "web" }));
  const linked = new LinkedProjectMemory({
    db: store.db, memory,
    collab: { getLinks: async () => selection, listLocalSessions: vi.fn() },
    reader: { available: vi.fn(), read: vi.fn(), readMany: vi.fn(), codexAssignment },
    getCollabAccount: () => ({ accountId: "active", credential: "member" }),
    agentAccess: async () => ({ granted: true, disabledAgents: [] })
  });
  try {
    await linked.save("p");
    for (const conversation_id of ["moved", "picked"]) {
      expect(await memory.queueLinkedTurns("p", "member", { source: "codex", conversation_id }, [{
        id: "web-turn", messages: [{ role: "user" as const, content: "Question" }, { role: "assistant" as const, content: "Answer" }]
      }], "web")).toBe(true);
    }
    codexAssignment.mockReturnValue({ groupId: "memory" });
    await memory.retryPending();
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith("member", "POST", "add", expect.objectContaining({ conversation_id: "codex:picked" }));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("shares a space across different agent folders and uses Claude's transcript ID for both writers", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-cross-agent-"));
  const store = createAppStateStore({ databasePath: join(root, "app.sqlite") });
  const gateway = vi.fn(async (_credential, _method, path, body) => path === "search"
    ? { project_mem: { topics: body.project_ids.map((project_id: string) => ({ project_id, id: "topic" })) } }
    : { task_id: "accepted" });
  const memory = new ProjectMemoryService(store.db, () => ({ id: "local", credential: "test" }), { projectMemory: gateway });
  const app = projectMemoryTestApp(memory);
  const cwd = join(root, "claude");
  const selected = { sourceId: "claude_code", conversationId: "picked", group: { id: cwd }, updatedAt: "2026-12-01T02:00:00.000Z" };
  const messages = [{ role: "user", content: "Question", chat_time: selected.updatedAt }, { role: "assistant", content: "Answer" }];
  const readMany = vi.fn().mockResolvedValue({ sessions: [
    { ...selected, turns: [{ projectMemory: { id: "message-uuid", messages } }] }
  ] });
  const linked = new LinkedProjectMemory({
    db: store.db, memory, getCollabAccount: () => ({ accountId: "member", credential: "test" }),
    agentAccess: async () => ({ granted: true, disabledAgents: [] }),
    reader: { readMany, read: vi.fn(), available: vi.fn(), codexAssignment: () => ({ groupId: "B" }) },
    collab: { listLocalSessions: vi.fn().mockResolvedValue({ sessions: [selected] }),
      getLinks: async () => ({ groups: [
        { sourceId: "codex", groupId: "B", excluded: [] },
        { sourceId: "claude_code", groupId: cwd, excluded: ["private"] }
      ], sessions: [] }) }
  });
  try {
    await linked.save("space");
    const post = async (path: string, payload: object) => (await app.inject({
      method: "POST", url: "/api/project-memory/" + path, headers: { "x-memmy-local-token": "local" }, payload
    })).json();
    const turn = { source: "claude_code", conversation_id: "picked", cwd, turn_id: "recall" };
    expect((await post("search", { ...turn, query: "Question", conversation_id: "private" })).project_mem.topics).toEqual([]);
    expect((await post("search", { ...turn, query: "Question", source: "codex", cwd: join(root, "B") }))
      .project_mem.topics).toHaveLength(1);
    expect((await post("search", { ...turn, query: "Question" })).project_mem.topics).toHaveLength(1);
    expect((await post("add", { ...turn, submission_id: "prompt-id", messages })).submissions).toHaveLength(1);
    await linked.sync();
    await memory.retryPending();
    expect(gateway.mock.calls.filter(c => c[2] === "add")).toHaveLength(1);
    expect(gateway.mock.calls.at(-1)![3]).toMatchObject({ conversation_id: "claude_code:picked", project_ids: ["space"] });
  } finally {
    await app.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
