import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { projectMemoryTestApp } from "../../../tests/project-memory-app.js";
import { readCollaborationWorkspaces } from "../collaboration-workspaces.js";
import { LinkedProjectMemory } from "../linked-sessions.js";
import { ProjectMemoryService } from "../service.js";

const schema = ["0031-project-memory.sql", "0032-project-memory-workspace-roots.sql", "0033-project-memory-references.sql",
  "0034-project-memory-linked-submissions.sql", "0035-project-memory-linked-projects.sql", "0038-project-memory-native-sessions.sql",
  "0039-project-memory-activity.sql"]
  .map(name => readFileSync(new URL("../../../infrastructure/app-state-store/migrations/" + name, import.meta.url), "utf8"))
  .join("\n");
const origin = { source: "codex", conversation_id: "s", cwd: "/work/repo/src" };
const query = { ...origin, turn_id: "t", query: "409" };
const add = { ...origin, turn_id: "t", submission_id: "submission", messages: [{ role: "user", content: "Fix 409" },
  { role: "assistant", content: "<memmy_memory_context>other project's note</memmy_memory_context>Fixed" }] };
let account: string | null, db: DatabaseSync, app: ReturnType<typeof projectMemoryTestApp>, svc: ProjectMemoryService;
const gateway = vi.fn();
const projectMemory = (topics: object[] = [], messages: object[] = []) => ({
  project_mem: { topics, decisions: [] as object[], experiences: [], timelines: [], episodes: [], messages }
});
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE app_settings(active_uuid TEXT);" + schema);
  account = "alice";
  gateway.mockReset().mockImplementation(async (_auth, _method, path, body) => {
    if (path === "search") return projectMemory([...body.project_ids, "foreign"].map(id => ({ project_id: id, id })));
    if (path === "index") return { projects: body.project_ids.map(id => ({ project_id: id, topics: [] })) };
    if (path === "add") return { status: "running", task_id: "task-" + body.project_ids[0] };
    return {};
  });
  svc = new ProjectMemoryService(db, () => account ? { id: account, credential: "bearer-" + account } : null, { projectMemory: gateway });
  app = projectMemoryTestApp(svc);
});
afterEach(async () => { await app.close(); db.close(); });
const post = (path: string, body: object) => app.inject({ method: "POST", url: "/api/project-memory/" + path, headers: { "x-memmy-local-token": "local" }, payload: body });
const bind = (id: string, paths = ["/work/repo"], workspaces: string[] = []) => svc.scope.replace(account!, id, workspaces, paths);

const imagePart = (url: string) => ({ type: "image_url", image_url: { url } });
const png = imagePart("data:image/png;base64,iVBORw0KGgo=");

it("forwards ordered user image parts, strips injected text and includes the images in retry identity", async () => {
  bind("A");
  await post("search", query);
  gateway.mockClear();
  const jpeg = imagePart("data:image/jpeg;base64,/9j/AAAA");
  const content = [
    png, { type: "text", text: "Compare <memmy_project_quote>private</memmy_project_quote>images" },
    jpeg, { type: "text", text: "<memmy_memory_context>hidden" },
    imagePart("data:image/gif;base64,R0lGODlh"), { type: "text", text: "private</memmy_memory_context>" }
  ];
  const body = { ...add, messages: [{ role: "user", message_id: "u", content }, add.messages[1]] };
  const response = await post("add", body);
  expect(response.statusCode).toBe(200);
  expect(response.json().submissions[0].task_id).toBe("task-A");
  expect(gateway.mock.calls[0]![3].messages).toMatchObject([
    { id: "u", role: "user", content: [png, { type: "text", text: "Compare images" }, jpeg] },
    { role: "assistant", content: "Fixed" }
  ]);
  expect(db.prepare("SELECT request FROM project_memory_submissions").get()?.request).toBeNull();
  expect((await post("add", body)).json()).toEqual(response.json());
  content[0] = jpeg;
  expect((await post("add", body)).statusCode).toBe(409);
  expect(gateway).toHaveBeenCalledTimes(1);
});

it("sends the same extracted image for linked, live and imported queries without charging Base64 as text", async () => {
  bind("A");
  await post("search", query);
  gateway.mockClear();
  const raw = "iVBORw0KGgoa" + "aB3d9xQz".repeat(32_000);
  const url = "data:image/png;base64," + raw;
  const text = `前${raw}中${url}后`;
  const messages = [{ role: "user" as const, content: text }, { role: "assistant" as const, content: "Done" }];
  svc.setLinkedSessionAccess(async () => "linked");
  await svc.queueLinkedTurns("A", "bearer-alice", origin, [{ id: "big-image", messages }], null);
  await svc.retryPending();
  const live = { ...add, messages };
  expect((await post("add", live)).statusCode).toBe(200);
  expect((await post("add", live)).statusCode).toBe(200);
  const history = { ...origin, submission_id: "image-history", project_ids: ["A"], confirmed: true,
    messages: messages.map((message, index) => ({ ...message, message_id: "m" + index, chat_time: "2026-11-01T00:00:00Z" })) };
  expect((await post("import", history)).statusCode).toBe(200);
  expect(gateway).toHaveBeenCalledTimes(3);
  for (const call of gateway.mock.calls) {
    expect(call[3].messages[0].content).toEqual([{ type: "text", text: "前[image 1]中[image 1]后" }, imagePart(url)]);
    expect(call[3].messages[1].content).toBe("Done");
  }
});

it("extracts only visible user images from multimodal text without duplicating explicit parts", async () => {
  bind("A");
  await post("search", query);
  gateway.mockClear();
  const hidden = "data:image/jpeg;base64,/9j/AAAA";
  const content = [
    { type: "text", text: `Look ${png.image_url.url} here <memmy_project_quote>${hidden}` },
    { type: "text", text: `${hidden}</memmy_project_quote>Done` }, png
  ];
  const body = { ...add, messages: [{ role: "user", content }, { role: "assistant", content: hidden }] };
  expect((await post("add", body)).statusCode).toBe(200);
  expect(gateway.mock.lastCall![3].messages.map(m => m.content)).toEqual([
    [{ type: "text", text: "Look [image 1] here" }, png, { type: "text", text: "Done" }], hidden
  ]);
});

it("numbers images across text and image parts, starting over in each user message", async () => {
  bind("A");
  await post("search", query);
  gateway.mockClear();
  const jpeg = imagePart("data:image/jpeg;base64,/9j/AAAA");
  const content = [
    png, { type: "text", text: `Compare with ${jpeg.image_url.url}` },
    { type: "text", text: `再检查${png.image_url.url}` }
  ];
  const body = { ...add, messages: [{ role: "user", content }, { role: "user", content: jpeg.image_url.url }] };
  expect((await post("add", body)).statusCode).toBe(200);
  expect(gateway.mock.lastCall![3].messages.map(m => m.content)).toEqual([
    [png, { type: "text", text: "Compare with [image 2]" }, jpeg, { type: "text", text: "再检查[image 1]" }],
    [{ type: "text", text: "[image 1]" }, jpeg]
  ]);
});

it("accepts image-only manual project adds above the default Fastify body limit", async () => {
  bind("A");
  const content = [imagePart("data:image/webp;base64,UklGRgAA" + "A".repeat(1024 * 1024))];
  const response = await post("add", { ...origin, memory_id: "picture", chat_time: "2026-12-01T00:00:00Z", content });
  expect(response.statusCode).toBe(200);
  expect(gateway.mock.calls[0]![3].messages[0]).toMatchObject({ role: "user", content });
});

it("rejects unsupported project images and non-user arrays before submission", async () => {
  bind("A");
  await post("search", query);
  gateway.mockClear();
  const invalid = [
    ...["assistant", "system", "tool"].map(role => ({ role, content: [png] })),
    ...["https://example.com/a.png", "file:///tmp/a.png", "data:image/svg+xml;base64,YQ==",
      "data:image/png;base64,", "data:image/png;base64,%%%", "data:image/png;base64,a==", "data:image/png;base64,a"]
      .map(url => ({ role: "user", content: [imagePart(url)] })),
    { role: "user", content: [] }, { role: "user", content: [{ type: "text", text: " " }] },
    { role: "user", content: [{ type: "file", file_data: "private" }] },
    { role: "user", content: [png], tool_call_id: "t" }
  ];
  for (const message of invalid) {
    expect((await post("add", { ...add, messages: [message] })).statusCode).toBe(400);
  }
  expect(gateway).not.toHaveBeenCalled();
});

it("checks native task sharing before writes and again before retrying a queued turn", async () => {
  bind("A");
  const session = { ...origin, source: "memmy-agent", conversation_id: "session_1" };
  let included = false;
  const access = vi.fn(async () => included);
  svc.setTaskAccess(access);
  await post("search", { ...query, ...session });
  gateway.mockClear();
  const imageTurn = { ...add, ...session, messages: [{ role: "user", content: [png] }] };
  expect((await post("add", imageTurn)).json()).toEqual({ submissions: [] });
  expect(gateway).not.toHaveBeenCalled();
  included = true;
  gateway.mockRejectedValueOnce(new Error("offline"));
  await post("add", imageTurn);
  expect(gateway).toHaveBeenCalledWith("bearer-alice", "POST", "add", expect.objectContaining({
    source: "memmy-agent", conversation_id: "memmy-agent:session_1"
  }));
  expect(gateway.mock.calls[0]![3]).not.toHaveProperty("memmy_task_id");
  included = false;
  db.exec("UPDATE project_memory_submissions SET retry_at=0");
  await svc.retryPending();
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(db.prepare("SELECT request FROM project_memory_submissions").get()?.request).toBeNull();
});

it("reads source messages through the authenticated project gateway", async () => {
  const scope = { project_id: "A", conversation_id: "canonical-source-key" };
  const data = { message_detail_list: [{ role: "assistant", content: "Source message" }] };
  expect((await app.inject({ method: "POST", url: "/api/project-memory/get/message", payload: scope })).statusCode).toBe(401);
  expect((await post("get/message", { project_id: "A" })).statusCode).toBe(400);
  expect(gateway).not.toHaveBeenCalled();

  gateway.mockResolvedValueOnce(data);
  const result = await post("get/message", scope);
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual(data);
  expect(gateway).toHaveBeenCalledWith("bearer-alice", "POST", "get/message", { ...scope, message_limit_number: 200 });

  gateway.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { code: "forbidden" }));
  expect((await post("get/message", scope)).statusCode).toBe(403);
});

it("uses the joined project's registered workspace for new turns and drops it when the member leaves", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-collab-memory-"));
  vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
  try {
    const projectsDir = join(root, "projects");
    const workspace = join(root, "online-projects", "Joined");
    mkdirSync(join(workspace, "src"), { recursive: true });
    mkdirSync(join(root, "webui"));
    writeFileSync(join(root, "webui", "projects.json"), JSON.stringify({
      projects: [{ id: "local-project", state: "active", root_path: workspace }]
    }));
    function writeLink(projectId: string, accountId: string, localProjectId: string | null) {
      const dir = join(projectsDir, projectId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "links.json"), JSON.stringify({ projectId, accountId, localProjectId, workingDirectory: workspace }));
    }
    writeLink("other-account", "another-member", "local-project");
    writeLink("joined", "member", null);
    svc.scope.setCollaborationWorkspaces(() => readCollaborationWorkspaces(projectsDir, "member"));

    const session = { ...origin, source: "memmy-agent", cwd: join(workspace, "src") };
    const start = (turn_id: string) => post("search", { ...query, ...session, turn_id });
    const finish = (turn_id: string) => post("add", { ...add, ...session, turn_id, submission_id: turn_id });
    expect((await start("before-binding")).json().project_mem.topics).toEqual([]);

    writeLink("joined", "member", "local-project");
    expect(svc.scope.bindings(account!, "joined").workspace_ids).toEqual(["local-project"]);
    expect(bind("joined", []).workspace_ids).toEqual(["local-project"]);
    expect(await svc.scope.workspaceProjects(account!, workspace)).toEqual(["joined"]);
    expect((await finish("before-binding")).json().submissions).toEqual([]);

    expect((await start("after-binding")).json().project_mem.topics).toEqual([expect.objectContaining({ id: "joined" })]);
    expect((await finish("after-binding")).json().submissions).toEqual([
      expect.objectContaining({ project_id: "joined", task_id: "task-joined" })
    ]);
    expect(gateway.mock.calls.filter(call => call[2] === "add")).toHaveLength(1);

    await start("before-leaving");
    writeLink("joined", "member", null);
    expect((await finish("before-leaving")).json().submissions).toEqual([]);
    expect(svc.scope.bindings(account!, "joined").workspace_ids).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["memmy-agent", "codex", "hermes", "claude-code"])("pins %s to its launch location and writes each still-bound project once", async source => {
  bind("A"); bind("B", ["/work/repo/src"]); bind("C", ["/work/repo-old"]);
  const response = await post("search", { ...query, source, include_index: true });
  expect(response.statusCode).toBe(200);
  expect(response.json().project_mem.topics.map(t => t.id)).toEqual(["A", "B"]);
  expect(response.json().projects).toHaveLength(2);
  expect(gateway.mock.calls.every(call => !JSON.stringify(call[3]).includes("/work"))).toBe(true);
  bind("D"); bind("B", []);
  const body = { ...add, source, cwd: "/work/repo-old" };
  const replies = await Promise.all([post("add", body), post("add", body)]);
  for (const r of replies) expect(r.json().submissions).toEqual([expect.objectContaining({ project_id: "A", task_id: "task-A" })]);
  const writes = gateway.mock.calls.filter(c => c[2] === "add");
  expect(writes).toHaveLength(1);
  expect(writes[0]![3].messages[1]).toMatchObject({ content: "Fixed", id: expect.any(String), chat_time: expect.any(String) });
  expect((await post("add", { ...body, messages: [{ role: "user", content: "different" }] })).statusCode).toBe(409);
  expect((await post("search", { ...query, source, cwd: "/work/repo-old", turn_id: "next" })).json().project_mem.topics.map(t => t.id)).toEqual(["A","D"]);
});

it("isolates accounts, unbound folders and workspaces, including a binding removed while reading", async () => {
  bind("A"); bind("B", [], ["ws"]);
  for (const cwd of ["/work/repo-old", undefined]) {
    const session = { ...query, conversation_id: String(cwd), cwd };
    expect((await post("search", session)).json().project_mem.topics).toEqual([]);
    expect((await post("add", { ...add, ...session, query: undefined })).json().submissions).toEqual([]);
  }
  expect(gateway).not.toHaveBeenCalled();
  expect((await post("search", { ...query, workspace_id: "ws" })).json().project_mem.topics).toHaveLength(2);
  gateway.mockImplementationOnce(async () => { bind("A", []); return projectMemory([{ project_id: "A", id: "private" }]); });
  expect((await post("search", query)).json().project_mem.topics).toEqual([]);
  account = "bob";
  expect((await post("search", query)).json().project_mem.topics).toEqual([]);
  account = null;
  expect((await post("search", query)).statusCode).toBe(401);
  expect((await app.inject({ url: "/api/project-memory/bindings?project_id=A" })).statusCode).toBe(401);
});

it("accepts a startup folder on the first prompt and keeps that scope on later prompts", async () => {
  bind("A");
  for (const [conversation, firstFolder, laterFolder, expected] of [
    ["bound", "/work/repo/src", "/elsewhere", ["A"]],
    ["unknown", undefined, "/work/repo/src", []],
  ] as const) {
    const s = { source: "openclaw", conversation_id: conversation };
    await post("sessions/open", s);
    await post("search", { ...query, ...s, cwd: firstFolder });
    const later = await post("search", { ...query, ...s, cwd: laterFolder, turn_id: "next" });
    expect(later.json().project_mem.topics.map(t => t.id)).toEqual(expected);
  }
});

it("recovers unknown acceptance without sending a duplicate and persists only outstanding payloads", async () => {
  bind("A"); bind("B"); await post("search", query);
  gateway.mockImplementation(async (_a,_m,path,b) => {
    if (path === "add" && b.project_ids[0] === "A") throw new Error("lost response");
    if (path.startsWith("submissions/")) return { task_id: "task-A", status: "running" };
    return { task_id: "task-B", status: "completed" };
  });
  const submitted = await post("add", add);
  expect(submitted.statusCode).toBe(202);
  expect(submitted.json().submissions.map(x => x.status)).toEqual(["acceptance_unknown","completed"]);
  db.exec("UPDATE project_memory_submissions SET retry_at=0 WHERE request IS NOT NULL");
  await svc.retryPending();
  expect((await post("add", add)).json().submissions.map(x => x.task_id)).toEqual(["task-A","task-B"]);
  expect(gateway.mock.calls.filter(c => c[2] === "add")).toHaveLength(2);
  expect(db.prepare("SELECT count(*) AS n FROM project_memory_submissions WHERE request IS NOT NULL").get()?.n).toBe(0);
});

it("sends compatible message IDs on every attempt while retaining the queued payload", async () => {
  bind("A");
  const turn = { ...add, source: "memmy-agent", messages: [
    { role: "user", content: "Check the build" },
    { role: "assistant", message_id: "a".repeat(64), content: "",
      tool_calls: [{ id: "call-1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", message_id: "a".repeat(63) + "b", tool_call_id: "call-1", content: "Build passed" },
    { role: "assistant", message_id: "existing-short-id", content: "The build passed." }
  ] };
  await post("search", { ...query, source: turn.source });
  gateway.mockImplementationOnce(async () => { throw new Error("lost response"); });
  expect((await post("add", turn)).statusCode).toBe(202);

  const first = gateway.mock.lastCall![3];
  expect(first.conversation_id).toBe("memmy-agent:s");
  const ids = first.messages.map(message => message.id);
  expect(ids.slice(0, 3)).toEqual(Array(3).fill(expect.stringMatching(/^[a-f0-9]{32}$/)));
  expect(ids[3]).toBe("existing-short-id");
  expect(new Set(ids).size).toBe(4);
  expect(first.messages.map(({ role }) => role)).toEqual(["user", "assistant", "tool", "assistant"]);
  expect(first.messages[1].tool_calls[0].id).toBe(first.messages[2].tool_call_id);
  const queued = JSON.parse(String(db.prepare("SELECT request FROM project_memory_submissions").get()?.request));
  expect(queued.body.messages[1].id).toBe(turn.messages[1]!.message_id);

  gateway.mockImplementationOnce(async () => ({ status: "not_accepted" }));
  db.exec("UPDATE project_memory_submissions SET retry_at=0 WHERE request IS NOT NULL");
  await svc.retryPending();
  expect(gateway.mock.lastCall![3]).toEqual(first);
  expect((await post("add", turn)).json().submissions).toEqual([expect.objectContaining({ task_id: "task-A" })]);
  expect(gateway.mock.calls.filter(call => call[2] === "add")).toHaveLength(2);
});

it("pauses queued associated turns when access is disabled and drops them after unlinking", async () => {
  let access: "linked" | "paused" | "unlinked" = "linked";
  svc.setLinkedSessionAccess(async () => access);
  gateway.mockRejectedValue(new Error("offline"));
  const turns = ["one", "two"].map(id => ({
    id, messages: [{ role: "user" as const, content: id }, { role: "assistant" as const, content: "Done" }]
  }));
  await svc.queueLinkedTurns("A", "bearer-alice", origin, turns, null);
  await svc.retryPending();
  const count = () => db.prepare("SELECT count(*) AS n FROM project_memory_submissions WHERE request IS NOT NULL").get()?.n;
  expect(count()).toBe(2);
  expect(gateway).toHaveBeenCalledOnce();

  for (const nextAccess of ["paused", "unlinked"] as const) {
    access = nextAccess;
    db.exec("UPDATE project_memory_submissions SET retry_at=0 WHERE request IS NOT NULL");
    await svc.retryPending();
    expect(gateway).toHaveBeenCalledOnce();
    expect(count()).toBe(nextAccess === "paused" ? 2 : 0);
  }
});

it("reads project details from the gateway every time and propagates revocation", async () => {
  gateway.mockResolvedValueOnce({ memory_id: "m", project_id: "A", kind: "topic", content: { topic_name: "first" } });
  gateway.mockResolvedValueOnce({ memory_id: "m", project_id: "A", kind: "topic", content: { topic_name: "second" } });
  gateway.mockRejectedValueOnce(Object.assign(new Error("revoked"), { code: "not_found" }));
  const read = () => svc.item(svc.account(), "A", "m");
  expect((await read()).content).toEqual({ topic_name: "first" });
  expect((await read()).content).toEqual({ topic_name: "second" });
  await expect(read()).rejects.toThrow("revoked");
  expect(gateway.mock.calls.map(call => call[2])).toEqual(Array(3).fill("items/m?project_id=A"));
});

it("rejects obsolete detail views before calling the gateway", async () => {
  for (const view of ["metadata", "content"]) {
    const response = await app.inject({
      url: "/api/project-memory/items/m",
      query: { project_id: "A", view },
      headers: { "x-memmy-local-token": "local" },
    });
    expect(response.statusCode).toBe(400);
  }
  expect(gateway).not.toHaveBeenCalled();
});

it("creates project state without a body cache and clears pending payloads on account change", () => {
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name=?").get("project_memory_cache")).toBeUndefined();
  db.exec("INSERT INTO app_settings VALUES ('alice'); INSERT INTO project_memory_submissions(account,submission,project,digest,result,request,retry_at) VALUES ('alice','s','A','digest','{}','{}',1); UPDATE app_settings SET active_uuid='bob'");
  expect(db.prepare("SELECT request, retry_at FROM project_memory_submissions").get()).toEqual({ request: null, retry_at: null });
});

it("imports only explicitly selected bound projects in timestamp order, excluding injected text", async () => {
  bind("A"); bind("B");
  const payload = { ...origin, submission_id: "history", project_ids: ["B", "foreign"], confirmed: true,
    messages: [{ role: "assistant", chat_time: "2026-11-01T00:05:00Z", message_id: "2", content: "Fixed" },
      { role: "user", chat_time: "2026-11-01T00:00:00Z", message_id: "1", content: "Fix <memmy_project_quote>private</memmy_project_quote>409" }] };
  expect((await post("import", { ...payload, confirmed: false })).statusCode).toBe(400);
  const r = await post("import", payload);
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json().submissions).toEqual([expect.objectContaining({ project_id: "B" })]);
  expect(gateway.mock.lastCall![3].messages.map(x => x.content)).toEqual(["Fix 409", "Fixed"]);
});

it("retains readable projects when the gateway denies a multi-project batch", async () => {
  bind("A"); bind("B");
  gateway.mockImplementation(async (_a,_m,_p,b) => {
    if (b.project_ids.includes("B")) throw Object.assign(new Error("private"), { code: "forbidden" });
    return projectMemory([{ id: "1", project_id: "A" }]);
  });
  const result = (await post("search", query)).json();
  expect(result.project_mem.topics).toEqual([{ id: "1", project_id: "A" }]);
  expect(result.degraded).toEqual([{ project_id: "B", code: "forbidden" }]);
});

it("forwards the search fields and records message provenance without caching contents", async () => {
  bind("A");
  const hit = { project_id: "A", message_id: "m7", conversation_id: "source-1", content: "first", relativity: 1 };
  const second = { ...hit, conversation_id: "source-2" };
  const result = projectMemory([], [hit, second, { ...hit, project_id: "private" }]);
  result.project_mem.decisions.push({ id: "d1", project_id: "A" });
  gateway.mockResolvedValueOnce(result);
  const response = await post("search", query);
  expect(response.json().project_mem).toEqual({ ...result.project_mem, messages: [hit, second] });
  expect(gateway.mock.lastCall![3]).toEqual({
    project_ids: ["A"], conversation_id: "codex:s", query: query.query, limit: 10
  });
  expect(db.prepare("SELECT project,memory,origin,kind FROM project_memory_references ORDER BY origin").all()).toEqual([
    { project: "A", memory: "d1", origin: "", kind: "item" },
    { project: "A", memory: "m7", origin: "source-1", kind: "message" },
    { project: "A", memory: "m7", origin: "source-2", kind: "message" }
  ]);
  expect((await post("read", { ...query, memory_id: "m7" })).statusCode).toBe(409);
  expect((await post("search", { ...query, limit: 31 })).statusCode).toBe(400);
});

it("resolves raw project IDs using only the active turn's authorized projects", async () => {
  bind("A"); bind("B");
  const item = { project_id: "B", memory_id: "decision_1", kind: "decision", content: { content: "Do a rollback" } };
  gateway.mockResolvedValueOnce({ ...projectMemory(), project_mem: {
    ...projectMemory().project_mem, decisions: [{ project_id: "B", id: item.memory_id }]
  } });
  await post("search", query);
  gateway.mockResolvedValueOnce(item);
  expect((await post("read", { ...query, memory_id: item.memory_id })).json()).toEqual(item);
  expect(gateway.mock.lastCall?.slice(1)).toEqual(["GET", "items/decision_1?project_id=B", undefined]);

  bind("B", []);
  gateway.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "not_found" }));
  expect((await post("read", { ...query, memory_id: item.memory_id })).statusCode).toBe(404);
  expect(gateway.mock.lastCall?.[2]).toBe("items/decision_1?project_id=A");
});

it("recovers search-only message details by exact project, ID and conversation", async () => {
  bind("A");
  const message = {
    project_id: "A", message_id: "search-id", conversation_key: "source-1", content: "Recalled message text"
  };
  gateway.mockResolvedValueOnce(projectMemory([], [message]));
  await post("search", query);
  const lookup = { ...query, project_id: "A", memory_id: message.message_id, recall_query: query.query };
  gateway.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "not_found" }));
  gateway.mockResolvedValueOnce(projectMemory([], [{ ...message, conversation_key: "other", content: "Wrong source" }, message]));
  const response = await post("read", lookup);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ project_id: "A", memory_id: "search-id", kind: "message", content: message.content });
  expect(gateway.mock.lastCall?.slice(1)).toEqual(["POST", "search", {
    project_ids: ["A"], conversation_id: "codex:s", query: "409", limit: 30
  }]);

  gateway.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "not_found" }));
  gateway.mockResolvedValueOnce(projectMemory([], [{ ...message, conversation_key: "other" }]));
  expect((await post("read", lookup)).statusCode).toBe(404);
  bind("A", []);
  gateway.mockClear();
  expect((await post("read", lookup)).statusCode).toBe(404);
  expect(gateway).not.toHaveBeenCalled();
});

it("shares the result limit across spaces in one batch for turn and workspace searches", async () => {
  bind("A"); bind("B");
  gateway.mockImplementation(async (_a, _m, _path, body) => projectMemory(
    body.project_ids.flatMap(project_id => [1, 2, 3].map(rank => ({ id: project_id + rank, project_id })))));
  const turn = await post("search", { ...query, limit: 3 });
  const workspace = await post("search/workspace", { ...origin, query: "409", limit: 3 });
  for (const response of [turn, workspace]) {
    expect(response.json().project_mem.topics.map(item => item.id)).toEqual(["A1", "B1", "A2"]);
  }
  expect(gateway.mock.calls.map(call => call[3].project_ids)).toEqual([["A", "B"], ["A", "B"]]);
});

it("checks spaces crowded out by a full gateway page without duplicating the first space", async () => {
  bind("A"); bind("B");
  gateway.mockImplementation(async (_a, _m, _path, body) => projectMemory(
    body.project_ids.flatMap(project_id => [1, 2].map(rank => ({ id: project_id + rank, project_id }))).slice(0, body.limit)));
  const response = await post("search", { ...query, limit: 2 });
  expect(gateway.mock.calls.map(call => call[3].project_ids)).toEqual([["A", "B"], ["B"]]);
  expect(response.json().project_mem.topics.map(item => item.id)).toEqual(["A1", "B1"]);
});

it("interleaves project ranks across batches of at most twenty bindings", async () => {
  for (let i = 0; i < 21; i++) bind("p" + String(i).padStart(2, "0"));
  gateway.mockImplementation(async (_a, _m, _path, body) => projectMemory(
    [1, 2].map(rank => ({ id: body.project_ids[0] + "-" + rank, project_id: body.project_ids[0] }))));
  const response = await post("search", { ...query, limit: 3 });
  expect(gateway.mock.calls.map(call => call[3].project_ids.length)).toEqual([20, 1]);
  expect(response.json().project_mem.topics.map(item => item.id)).toEqual(["p00-1", "p20-1", "p00-2"]);
});

it("sends only versions to the overview and leaves query parameters and project checks intact", async () => {
  const version = { project_id: "A", id: "topic_1", update_time: "2026-12-17T06:00:00Z" };
  const request = () => app.inject({ method: "GET", url: "/api/project-memory/topics?project_id=A&view=versions",
    headers: { "x-memmy-local-token": "local" } });
  gateway.mockResolvedValueOnce({ total: 1, topic_detail_list: [{ ...version, topic_name: "release",
    sources: [{ quote: "private" }], timeline: [{ content: "private" }] }] });
  expect((await request()).json()).toEqual({ total: 1, topics: [version] });
  expect(gateway.mock.lastCall?.slice(1)).toEqual(["POST", "topics", { project_id: "A", page: 1, size: 20 }]);
  gateway.mockResolvedValueOnce({ total: 0, space_bound: false, topic_detail_list: [] });
  expect((await request()).json()).toEqual({ total: 0, space_bound: false, topics: [] });
  gateway.mockResolvedValueOnce({ total: 1, topic_detail_list: [{ ...version, project_id: "B" }] });
  expect((await request()).statusCode).toBe(404);
});

it("reads a topic page and direct details forwarded by the authorized gateway", async () => {
  const topic = { project_id: "A", id: "topic_1", space_id: "s", topic_name: "release",
    decisions: [], experiences: [], timeline: [], sources: [] };
  gateway.mockResolvedValueOnce({ total: 1, topic_detail_list: [topic] });
  const listing = await svc.topics(svc.account(), { project_id: "A", page: 1, size: 10 });
  expect(listing).toEqual({ topics: [topic], total: 1, page: 1, size: 10 });

  const entry = { id: "d1", project_id: "A", space_id: "s", topic_id: topic.id,
    topic_name: topic.topic_name, content: "roll back", time: "2026-11-30", user_ids: [] };
  for (const [kind, detail] of [
    ["topic", topic], ["decision", { ...entry, source: {} }],
    ["experience", { ...entry, card: {}, sources: [] }], ["timeline", entry]
  ] as const) {
    gateway.mockResolvedValueOnce(detail);
    expect(await svc.item(svc.account(), "A", detail.id)).toEqual({
      project_id: "A", memory_id: detail.id, kind, content: detail
    });
  }
  gateway.mockResolvedValueOnce({ ...topic, project_id: "B" });
  await expect(svc.item(svc.account(), "A", topic.id)).rejects.toThrow();
  gateway.mockResolvedValueOnce({ ...topic, id: "other" });
  await expect(svc.item(svc.account(), "A", topic.id)).rejects.toThrow();
});

it("deletes one topic through the owner-only gateway endpoint", async () => {
  gateway.mockResolvedValueOnce({ success: true });
  const remove = () => app.inject({ method: "DELETE", url: "/api/project-memory/topics/topic_1?project_id=A",
    headers: { "x-memmy-local-token": "local" } });
  const result = await remove();
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual({ ok: true });
  expect(gateway.mock.lastCall?.slice(1)).toEqual(["POST", "topics/delete", { project_id: "A", topic_id: "topic_1" }]);
  gateway.mockRejectedValueOnce(Object.assign(new Error("只有项目创建者可以删除项目事项"), { code: "forbidden" }));
  expect((await remove()).statusCode).toBe(403);
  gateway.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "not_found" }));
  expect((await remove()).statusCode).toBe(404);
  expect((await app.inject({ method: "DELETE", url: "/api/project-memory/topics/topic_1",
    headers: { "x-memmy-local-token": "local" } })).statusCode).toBe(400);
  expect((await app.inject({ method: "DELETE", url: "/api/project-memory/topics/topic_1?project_id=A" })).statusCode).toBe(401);
});

it("uses the same directory boundaries for standalone project search, add and get", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-cli-project-"));
  try {
    const parent = join(root, "parent");
    const child = join(parent, "child", "nested");
    const sibling = join(root, "parent-old");
    mkdirSync(child, { recursive: true });
    mkdirSync(sibling);
    const outsideLink = join(parent, "outside");
    symlinkSync(sibling, outsideLink, "junction");
    bind("A", [parent]);
    const item = { project_id: "A", memory_id: "d", kind: "decision", content: "Review before release" };
    const cases = [[parent, true], [child, true], [sibling, false], [outsideLink, false]] as const;
    for (const [i, [cwd, bound]] of cases.entries()) {
      const request = { source: "codex", cwd };
      gateway.mockClear();
      const result = await post("search/workspace", { ...request, query: "release", limit: 3 });
      expect(result.statusCode).toBe(200);
      expect(result.json().project_mem.topics).toEqual(bound ? [{ project_id: "A", id: "A" }] : []);
      if (bound) {
        expect(gateway.mock.lastCall?.[3]).toEqual({
          project_ids: ["A"], query: "release", limit: 3, conversation_id: expect.stringMatching(/^codex:/)
        });
        gateway.mockResolvedValueOnce(item);
      }
      const detail = await post("read/workspace", { ...request, memory_id: item.memory_id });
      expect(detail.statusCode).toBe(bound ? 200 : 404);
      const saved = await post("add", { ...request, memory_id: "note-" + i,
        chat_time: "2026-12-01T00:00:00Z", content: "Review before release" });
      expect(saved.json().submissions).toHaveLength(bound ? 1 : 0);
      expect(gateway.mock.calls.map(call => call[2])).toEqual(bound ? ["search", "items/d?project_id=A", "add"] : []);
      expect(JSON.stringify(gateway.mock.calls)).not.toContain(root);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("rechecks bindings after workspace search and does not create a conversation or turn", async () => {
  bind("A");
  const input = { source: "claude_code", cwd: "/work/repo/src", query: "release" };
  expect((await post("search/workspace", { ...input, cwd: "relative" })).statusCode).toBe(400);
  expect((await post("search/workspace", { ...input, project_ids: ["other"] })).statusCode).toBe(400);
  expect(gateway).not.toHaveBeenCalled();
  gateway.mockImplementationOnce(async () => {
    bind("A", []);
    return projectMemory([{ project_id: "A", id: "private" }]);
  });
  expect((await post("search/workspace", input)).json().project_mem.topics).toEqual([]);
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(db.prepare("SELECT count(*) AS n FROM project_memory_sessions").get()?.n).toBe(0);
  expect(db.prepare("SELECT count(*) AS n FROM project_memory_turns").get()?.n).toBe(0);
});

it("keeps the opened workspace when an explicit session searches from another directory", async () => {
  bind("A");
  bind("B", ["/other"]);
  await post("sessions/open", origin);
  const result = await post("search/workspace", { ...origin, cwd: "/other", query: "release" });
  expect(result.json().project_mem.topics).toEqual([{ project_id: "A", id: "A" }]);
  expect(gateway.mock.lastCall?.[3]).toMatchObject({ project_ids: ["A"], conversation_id: "codex:s" });
});

it("reads exact IDs from the bound workspace without creating a session or widening the existing turn scope", async () => {
  bind("A");
  bind("B", ["/other"]);
  const input = { source: "codex", cwd: "/work/repo/src", memory_id: "opaque-id" };
  const item = { project_id: "A", memory_id: input.memory_id, kind: "message", content: "Evidence" };
  gateway.mockResolvedValueOnce(item);
  const fromFolder = await post("read/workspace", input);
  expect(fromFolder.statusCode).toBe(200);
  expect(fromFolder.json()).toEqual(item);
  expect(gateway.mock.lastCall?.[2]).toBe("items/opaque-id?project_id=A");
  expect(db.prepare("SELECT count(*) AS count FROM project_memory_sessions").get()?.count).toBe(0);

  gateway.mockClear();
  expect((await post("read/workspace", { ...input, cwd: "/work/repo-old" })).statusCode).toBe(404);
  expect((await post("read/workspace", { ...input, project_id: "B" })).statusCode).toBe(404);
  expect(gateway).not.toHaveBeenCalled();

  gateway.mockResolvedValueOnce(projectMemory([], [{
    project_id: "A", message_id: input.memory_id, conversation_id: "source-1", content: "Evidence"
  }]));
  await post("search", query);
  gateway.mockResolvedValueOnce({ ...item, conversation_key: "source-1" });
  const fromTurn = await post("read/workspace", { ...input, conversation_id: query.conversation_id, turn_id: query.turn_id, cwd: "/other" });
  expect(fromTurn.statusCode).toBe(200);
  expect(gateway.mock.lastCall?.[2]).toBe("items/opaque-id?project_id=A&source_conversation_id=source-1&kind=message");
  expect((await post("read/workspace", { ...input, conversation_id: query.conversation_id, turn_id: query.turn_id,
    cwd: "/other", project_id: "B" })).statusCode).toBe(404);
});

it("returns a conflict for an ID in two bound projects and respects a binding revoked during the read", async () => {
  bind("A"); bind("B");
  const input = { source: "codex", cwd: "/work/repo", memory_id: "topic_1" };
  const item = (id: string) => ({ project_id: id, memory_id: input.memory_id, kind: "topic", content: { topic_name: id } });
  gateway.mockResolvedValueOnce(item("A")).mockResolvedValueOnce(item("B"));
  expect((await post("read/workspace", input)).statusCode).toBe(409);
  gateway.mockImplementationOnce(async () => {
    bind("A", []);
    return item("A");
  });
  expect((await post("read/workspace", { ...input, project_id: "A" })).statusCode).toBe(404);
});

function stageLinked(conversation: string, size = 2) {
  svc.setLinkedSessionAccess(async () => "linked");
  return svc.queueLinkedTurns("A", "bearer-alice", { source: "codex", conversation_id: conversation },
    Array.from({ length: size }, (_, index) => ({
      id: String(index),
      messages: [{ role: "user" as const, content: String(index) }, { role: "assistant" as const, content: "Done" }]
    })), null);
}

function dueNow() {
  db.exec("UPDATE project_memory_submissions SET retry_at=0 WHERE retry_at IS NOT NULL");
  return svc.retryPending();
}

function linkedResults() {
  return db.prepare("SELECT result FROM project_memory_submissions ORDER BY rowid").all()
    .map(row => JSON.parse(String(row.result)));
}

it("persists all turns before delivery and drains independent conversations while one is waiting", async () => {
  await stageLinked("slow");
  await stageLinked("fast");
  expect(gateway).not.toHaveBeenCalled();
  expect(linkedResults().map(row => row.status)).toEqual(Array(4).fill("queued"));
  const held = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  const calls: string[] = [];
  gateway.mockImplementation(async (_auth, _method, _path, body) => {
    const name = body.conversation_id + ":" + body.messages[0].content;
    calls.push(name);
    if (name === "codex:slow:0") await held.promise;
    if (name === "codex:fast:1") arrived.resolve();
    return { task_id: name, status: "running" };
  });
  const first = svc.retryPending();
  const second = svc.retryPending();
  try {
    await arrived.promise;
    expect(calls).toEqual(["codex:slow:0", "codex:fast:0", "codex:fast:1"]);
  } finally {
    held.resolve();
    await Promise.all([first, second]);
  }
  expect(calls).toEqual(["codex:slow:0", "codex:fast:0", "codex:fast:1", "codex:slow:1"]);
});

it("keeps active writes in order and isolates an unresolved receipt without resubmitting it", async () => {
  await stageLinked("lost", 3);
  gateway.mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce({ status: "acceptance_unknown", in_flight: true })
    .mockResolvedValueOnce({ status: "acceptance_unknown", in_flight: false });
  await svc.retryPending();
  await dueNow();
  expect(linkedResults().map(row => row.status)).toEqual(["acceptance_unknown", "queued", "queued"]);
  await dueNow();
  expect(linkedResults()[0]).toMatchObject({ status: "acceptance_unknown", requires_review: true });
  expect(linkedResults().slice(1).every(row => row.task_id)).toBe(true);
  await stageLinked("lost", 3);
  await dueNow();
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["POST", "GET", "GET", "POST", "POST"]);
});

it("counts only explicit unknown receipts from old gateways and never resends an ambiguous turn", async () => {
  await stageLinked("legacy");
  gateway.mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce({ status: "acceptance_unknown" })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ status: "acceptance_unknown" })
    .mockResolvedValueOnce({ status: "acceptance_unknown" });
  await svc.retryPending();
  for (let i = 0; i < 3; i++) await dueNow();
  expect(linkedResults()[1].status).toBe("queued");
  await dueNow();
  expect(linkedResults()[0].requires_review).toBe(true);
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["POST", "GET", "GET", "GET", "GET", "POST"]);
});

it.each(["invalid_argument", "conflict", "input_token_limit_exceeded"])("releases a rejected turn (%s) and skips it on rescan", async code => {
  await stageLinked("failed");
  gateway.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
  await svc.retryPending();
  expect(linkedResults()[0]).toMatchObject({ status: "failed", error: code });
  expect(linkedResults()[1].task_id).toBeTruthy();
  await stageLinked("failed");
  await dueNow();
  expect(gateway).toHaveBeenCalledTimes(2);
});

function migrateRejections() {
  db.exec(readFileSync(new URL("../../../infrastructure/app-state-store/migrations/0037-project-memory-recheck-rejections.sql", import.meta.url), "utf8"));
}

const rejected = () => Object.assign(new Error("rejected"), { code: "invalid_argument" });

it("stops a legacy 503 retry loop on the first explicit token-limit response and drains the next turn", async () => {
  await stageLinked("token-budget");
  gateway.mockRejectedValueOnce(new Error("old gateway returned 503"))
    .mockResolvedValueOnce({ status: "not_accepted" })
    .mockRejectedValueOnce(Object.assign(new Error("40305"), { code: "input_token_limit_exceeded" }));
  await svc.retryPending();
  await dueNow();
  migrateRejections();
  await stageLinked("token-budget");
  await dueNow();
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["POST", "GET", "POST", "POST"]);
  expect(linkedResults()[0]).toMatchObject({ status: "failed", error: "input_token_limit_exceeded" });
  expect(linkedResults()[1].task_id).toBeTruthy();
  expect(db.prepare("SELECT count(*) n FROM project_memory_submissions WHERE request IS NOT NULL").get()?.n).toBe(0);
});

it("discards stale queued bodies alongside accepted or protected receipts and never retries a conflict", async () => {
  await stageLinked("stale", 6);
  db.exec(`UPDATE project_memory_submissions SET result='{"status":"completed","memory_ids":[]}' WHERE rowid=1;
    UPDATE project_memory_submissions SET result='{"status":"failed","task_id":"accepted","error":"invalid_argument"}' WHERE rowid=2;
    UPDATE project_memory_submissions SET result='{"status":"acceptance_unknown","requires_review":true}' WHERE rowid=3;
    UPDATE project_memory_submissions SET result='{"status":"failed","error":"conflict"}', request=NULL,retry_at=NULL WHERE rowid=4;
    UPDATE project_memory_submissions SET result='{"status":"failed","error":"invalid_argument","task_id":"sent"}',request=NULL,retry_at=NULL WHERE rowid=5;
    UPDATE project_memory_submissions SET result='{"status":"failed","error":"invalid_argument","requires_review":true}',request=NULL,retry_at=NULL WHERE rowid=6`);
  migrateRejections();
  await dueNow();
  await stageLinked("stale", 6);
  await dueNow();
  expect(gateway).not.toHaveBeenCalled();
  expect(linkedResults().some(row => row.retry_rejected)).toBe(false);
  expect(db.prepare("SELECT count(*) n FROM project_memory_submissions WHERE request IS NOT NULL").get()?.n).toBe(0);
});

it("recovers a rejected image from an unchanged, still-linked session once without replaying its successful siblings", async () => {
  const sessions = ["image", "other"].map(conversationId => ({
    sourceId: "codex", conversationId, updatedAt: "2026-12-23T03:35:00Z", group: null
  }));
  let linked = true;
  const turn = (id: string, images?: string[]) => ({ projectMemory: { id, images, messages: [
    { role: "user", content: "Question " + id }, { role: "assistant", content: "Done" }
  ] } });
  const turns = [turn("1", [png.image_url.url]), turn("2")];
  const readMany = vi.fn().mockImplementation(async ({ conversationIds }) => ({
    sessions: sessions.filter(s => conversationIds.includes(s.conversationId)).map(s => ({
      ...s, turns: s.conversationId === "image" ? turns : [turn("3")]
    }))
  }));
  const sync = new LinkedProjectMemory({
    db, memory: svc, reader: { available: vi.fn(), read: vi.fn(), readMany },
    collab: { listLocalSessions: vi.fn().mockResolvedValue({ sessions }),
      getLinks: async () => ({ groups: [], sessions: linked ? sessions : [] }) },
    getCollabAccount: () => ({ accountId: "alice", credential: "bearer-alice" }),
    agentAccess: async () => ({ granted: true, disabledAgents: [] })
  });
  await sync.save("A");
  await sync.sync();
  gateway.mockImplementation(async (_auth, _method, _path, body) => {
    if (body.conversation_id === "codex:other") return { task_id: "other" };
    if (JSON.stringify(body.messages).includes(png.image_url.url)) throw rejected();
    return { status: "completed", task_id: "already-done", memory_views: { project: { memory_ids: [] } } };
  });
  await svc.retryPending();
  const original = gateway.mock.calls[0]![3];
  expect(original.messages[0].content).toContainEqual(png);
  expect(linkedResults()[0].error).toBe("invalid_argument");
  expect(db.prepare("SELECT count(*) n FROM project_memory_submissions WHERE request IS NOT NULL").get()?.n).toBe(0);
  migrateRejections();
  gateway.mockClear();
  readMany.mockClear();
  linked = false;
  await sync.sync();
  expect(readMany).not.toHaveBeenCalled();
  linked = true;
  turns.push(turn("unseen"));
  await sync.sync();
  expect(readMany).toHaveBeenCalledWith(expect.objectContaining({ conversationIds: ["image"] }));
  gateway.mockResolvedValueOnce({ project_id: "A", submission_id: original.submission_id, status: "not_accepted" })
    .mockResolvedValueOnce({ task_id: "image-recovered", status: "running" });
  await Promise.all([svc.retryPending(), svc.retryPending()]);
  await sync.sync();
  await dueNow();
  expect(readMany).toHaveBeenCalledTimes(1);
  expect(gateway.mock.calls.map(call => call[2])).toEqual([`submissions/${original.submission_id}?project_id=A`, "add"]);
  expect(gateway.mock.calls[1]![3]).toEqual(original);
  expect(linkedResults().map(row => row.task_id)).toEqual(["image-recovered", "already-done", "other"]);
});

it("only restores the exact rejected part of a split turn and consumes the marker even on another rejection", async () => {
  svc.setLinkedSessionAccess(async () => "linked");
  const stage = () => svc.queueLinkedTurns("A", "bearer-alice", origin, [{ id: "split", messages: [
    { role: "user", content: "question" }, { role: "assistant", content: " word".repeat(45_000) }
  ] }], null);
  await stage();
  gateway.mockResolvedValueOnce({ task_id: "accepted-but-failed", status: "failed" }).mockRejectedValueOnce(rejected());
  await svc.retryPending();
  expect(gateway.mock.calls.length).toBeGreaterThan(2);
  const original = gateway.mock.calls[1]![3];
  migrateRejections();
  gateway.mockClear().mockResolvedValueOnce({ project_id: "A", submission_id: original.submission_id, status: "not_accepted" })
    .mockRejectedValueOnce(rejected());
  await stage();
  await dueNow();
  await stage();
  await dueNow();
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["GET", "POST"]);
  expect(gateway.mock.calls[1]![3]).toEqual(original);
  expect(linkedResults()[0].task_id).toBe("accepted-but-failed");
  expect(linkedResults()[1]).toMatchObject({ status: "failed", error: "invalid_argument" });
});

it("reconciles historical receipts after a restart, including a lost reply, without a second Add", async () => {
  await stageLinked("restart");
  gateway.mockRejectedValueOnce(rejected()).mockRejectedValueOnce(rejected());
  await svc.retryPending();
  const [first, second] = linkedResults();
  migrateRejections();
  await stageLinked("restart");
  const reboot = () => {
    svc = new ProjectMemoryService(db, () => ({ id: "alice", credential: "bearer-alice" }), { projectMemory: gateway });
    svc.setLinkedSessionAccess(async () => "linked");
  };
  reboot();
  gateway.mockClear().mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ ...first, task_id: "existing", status: "completed" })
    .mockResolvedValueOnce({ ...second, status: "not_accepted" })
    .mockRejectedValueOnce(new Error("lost Add response"))
    .mockResolvedValueOnce({ ...second, task_id: "recovered", status: "running" });
  await dueNow();
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["GET"]);
  await dueNow();
  reboot();
  await dueNow();
  await stageLinked("restart");
  await dueNow();
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["GET", "GET", "GET", "POST", "GET"]);
  expect(gateway.mock.calls[3]![3].submission_id).toBe(second.submission_id);
  expect(linkedResults().map(row => row.task_id)).toEqual(["existing", "recovered"]);
});

it("rechecks permission between recovery lookup and Add, and reconciles again after relinking", async () => {
  await stageLinked("permission", 1);
  gateway.mockRejectedValueOnce(rejected());
  await svc.retryPending();
  const { project_id, submission_id } = linkedResults()[0];
  migrateRejections();
  await stageLinked("permission", 1);
  gateway.mockClear().mockImplementationOnce(async () => {
    svc.setLinkedSessionAccess(async () => "unlinked");
    return { project_id, submission_id, status: "not_accepted" };
  });
  await dueNow();
  expect(db.prepare("SELECT request FROM project_memory_submissions").get()?.request).toBeNull();
  gateway.mockResolvedValueOnce({ project_id, submission_id, status: "running", task_id: "already-accepted" });
  await stageLinked("permission", 1);
  await dueNow();
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["GET", "GET"]);
  expect(linkedResults()[0].task_id).toBe("already-accepted");
});

it("never posts mismatched, ambiguous, retired or changed historical submissions", async () => {
  await stageLinked("uncertain", 5);
  for (let i = 0; i < 5; i++) gateway.mockRejectedValueOnce(rejected());
  await svc.retryPending();
  const [, second] = linkedResults();
  migrateRejections();
  db.exec("UPDATE project_memory_submissions SET digest='different' WHERE rowid=5");
  gateway.mockClear().mockResolvedValueOnce({ ...second, status: "not_accepted" })
    .mockResolvedValueOnce({ ...second, status: "acceptance_unknown", in_flight: false })
    .mockRejectedValueOnce(Object.assign(new Error("retired"), { code: "not_found" }))
    .mockResolvedValueOnce({ status: "not_accepted" });
  await stageLinked("uncertain", 5);
  await dueNow();
  await stageLinked("uncertain", 5);
  await dueNow();
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["GET", "GET", "GET", "GET"]);
  expect(linkedResults().every(row => row.requires_review)).toBe(true);
});

it("backs off a rate-limited turn and retries it in place even after not_accepted", async () => {
  await stageLinked("limited");
  gateway.mockRejectedValueOnce(new Error("lost response"))
    .mockResolvedValueOnce({ status: "not_accepted" })
    .mockRejectedValueOnce(Object.assign(new Error("later"), { code: "rate_limited" }));
  await svc.retryPending();
  await dueNow();
  await svc.retryPending();
  expect(linkedResults()[0].error).toBe("rate_limited");
  expect(linkedResults()[1].status).toBe("queued");
  await dueNow();
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["POST", "GET", "POST", "POST", "POST"]);
  expect(gateway.mock.calls[3]![3]).toEqual(gateway.mock.calls[0]![3]);
});

it("migrates an old failed head without dropping any due or unknown requests", async () => {
  await stageLinked("old");
  await stageLinked("unknown");
  db.exec(`UPDATE project_memory_submissions SET result='{"status":"failed","error":"conflict"}',retry_at=NULL WHERE rowid=1;
    UPDATE project_memory_submissions SET result='{"status":"acceptance_unknown"}' WHERE rowid=3`);
  db.exec(readFileSync(new URL("../../../infrastructure/app-state-store/migrations/0036-project-memory-release-failed-heads.sql", import.meta.url), "utf8"));
  expect(db.prepare("SELECT rowid FROM project_memory_submissions WHERE request IS NOT NULL ORDER BY rowid").all()
    .map(row => row.rowid)).toEqual([2, 3, 4]);
  await svc.retryPending();
  expect(linkedResults()[1].task_id).toBeTruthy();
});

it("keeps the linked payload for a renewed login and resumes in order", async () => {
  await stageLinked("renew");
  gateway.mockRejectedValueOnce(Object.assign(new Error("expired"), { code: "unauthorized" }));
  await svc.retryPending();
  expect(linkedResults().map(row => row.status)).toEqual(["failed", "queued"]);
  await dueNow();
  expect(gateway.mock.calls.map(call => call[3].messages[0].content)).toEqual(["0", "0", "1"]);
  expect(linkedResults().every(row => row.task_id)).toBe(true);
});

it.each(["not_found", "forbidden"])("allows a new selection to recover an inaccessible project (%s)", async code => {
  await stageLinked("relink");
  gateway.mockRejectedValueOnce(Object.assign(new Error(code), { code }));
  await svc.retryPending();
  expect(linkedResults().map(row => row.status)).toEqual(["failed", "running"]);
  await stageLinked("relink");
  await dueNow();
  expect(linkedResults().every(row => row.task_id)).toBe(true);
  expect(gateway).toHaveBeenCalledTimes(3);
});

it("bounds concurrent requests and leaves unsent turns durable on shutdown", async () => {
  for (let i = 0; i < 24; i++) await stageLinked("session-" + i);
  const stop = new AbortController();
  const held = Promise.withResolvers<void>();
  gateway.mockImplementation(async () => {
    await held.promise;
    return { status: "running", task_id: "accepted" };
  });
  const first = svc.retryPending(stop.signal);
  const next = svc.retryPending(stop.signal);
  try {
    await vi.waitFor(() => expect(gateway).toHaveBeenCalledTimes(8));
    stop.abort();
  } finally {
    held.resolve();
    await Promise.all([first, next]);
  }
  expect(linkedResults().filter(row => row.status === "queued")).toHaveLength(40);
  await svc.retryPending();
  expect(gateway).toHaveBeenCalledTimes(48);
});

it("validates retained turns using one index read, their original bindings and current membership", async () => {
  bind("A");
  const first = (await post("search", query)).json();
  const next = (await post("search", { ...query, turn_id: "next" })).json();
  const validate = async () => (await post("validate", { ...origin, turn_ids: ["t", "next"] })).json().scopes;
  gateway.mockClear();
  expect(await validate()).toEqual([first.recall_scope, next.recall_scope]);
  expect(gateway).toHaveBeenCalledExactlyOnceWith("bearer-alice", "POST", "index", { project_ids: ["A"], size: 1 });
  gateway.mockResolvedValueOnce({ projects: [], degraded: [{ project_id: "A", code: "memory_layer_unavailable" }] });
  expect(await validate()).toEqual([first.recall_scope, next.recall_scope]);
  gateway.mockResolvedValueOnce({ projects: [], degraded: [{ project_id: "A", code: "forbidden" }] });
  expect(await validate()).toEqual([]);
  account = "bob";
  bind("A");
  await post("search", query);
  expect(await validate()).not.toContain(first.recall_scope);
  account = "alice";
  gateway.mockImplementationOnce(async () => {
    bind("A", []);
    return { projects: [{ project_id: "A" }] };
  });
  expect(await validate()).toEqual([]);
  bind("A");
  expect(await validate()).toEqual([]);
});

async function expectAddBudget(bodies: unknown[]) {
  const { get_encoding } = await import("tiktoken");
  expect(bodies.length).toBeGreaterThan(0);
  for (const encoding of ["o200k_base", "cl100k_base"] as const) {
    const encoder = get_encoding(encoding);
    try {
      for (const body of bodies) {
        const text = JSON.stringify(body, (key, value) => key === "image_url" ? { url: "" } : value);
        expect(encoder.encode(text, [], []).length).toBeLessThanOrEqual(38_000);
      }
    } finally { encoder.free(); }
  }
}

it("counts the entire live Add, preserving domains and complete tool pairs in order", async () => {
  bind("A");
  const source = "memmy-agent";
  await post("search", { ...query, source });
  gateway.mockClear();
  const domains = ["example", "domain".repeat(160)];
  const messages = [
    { role: "user", content: "question" },
    { role: "assistant", content: "", tool_calls: [
      { id: "read", type: "function", function: { name: "read", arguments: "{}" } }
    ] },
    { role: "tool", tool_call_id: "read", content: "word" + " word".repeat(37_199) },
    { role: "assistant", content: "done" + " done".repeat(449) }
  ];
  const input = { ...add, source, domains, messages };
  const response = await post("add", input);
  expect(response.statusCode).toBe(200);
  const bodies = gateway.mock.calls.map(call => call[3]);
  expect(bodies.map(body => body.messages.map(m => m.role))).toEqual([["user"], ["assistant", "tool"], ["assistant"]]);
  expect(bodies.flatMap(body => body.messages)).toMatchObject(messages);
  expect(bodies.every(body => body.conversation_id === "memmy-agent:s" && body.domains[1] === domains[1])).toBe(true);
  await expectAddBudget(bodies);
  expect((await post("add", input)).json()).toEqual(response.json());
  expect((await post("add", { ...input, messages: [...messages, { role: "assistant", content: "extra" }] })).statusCode).toBe(409);
  expect(gateway).toHaveBeenCalledTimes(3);
});

it("splits a manual Add below 40k without losing text, changing image order or repeating an attachment", async () => {
  bind("A");
  const text = "hello" + " hello".repeat(38_999);
  const jpeg = imagePart("data:image/jpeg;base64,/9j/AAAA");
  const input = { ...origin, memory_id: "manual-long", chat_time: "2026-11-01T00:00:00Z",
    content: [{ type: "text", text }, png, { type: "text", text: "end" }, jpeg] };
  const response = await post("add", input);
  const bodies = gateway.mock.calls.map(call => call[3]);
  expect(bodies.length).toBeGreaterThan(1);
  expect(new Set(bodies.map(b => b.submission_id)).size).toBe(bodies.length);
  expect(response.json().submissions.map(s => s.submission_id)).toEqual(bodies.map(b => b.submission_id));
  const messages = bodies.flatMap(body => body.messages);
  expect(new Set(messages.map(m => m.id)).size).toBe(messages.length);
  expect(messages.every(m => m.role === "user" && m.chat_time === input.chat_time)).toBe(true);
  const parts = messages.flatMap(m => Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]);
  expect(parts.map(p => p.text ?? p.image_url.url).join("")).toBe(text + png.image_url.url + "end" + jpeg.image_url.url);
  await expectAddBudget(bodies);
  expect((await post("add", input)).json()).toEqual(response.json());
  expect(gateway).toHaveBeenCalledTimes(bodies.length);
});

it("keeps a fitting manual note together and respects backoff before sending the rest of a longer note", async () => {
  bind("A");
  const note = { ...origin, memory_id: "note", chat_time: "2026-11-01T00:00:00Z",
    content: "hello" + " hello".repeat(37_499) };
  expect((await post("add", note)).json().submissions).toHaveLength(1);
  expect(gateway.mock.calls[0]![3].messages[0].content).toBe(note.content);
  gateway.mockClear().mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "rate_limited" }));
  const longer = { ...note, memory_id: "longer", content: note.content + " hello".repeat(1_500) };
  const result = await post("add", longer);
  expect(result.json().submissions.map(s => s.status)).toEqual(["failed", "queued"]);
  await post("add", longer);
  expect(gateway).toHaveBeenCalledOnce();
  await dueNow();
  const bodies = gateway.mock.calls.map(c => c[3]);
  expect(bodies[0]).toEqual(bodies[1]);
  expect(bodies.slice(1).flatMap(b => b.messages).map(m => m.content).join("")).toBe(longer.content);
  await expectAddBudget(bodies.slice(1));
});

it("keeps a split live Add in order across a lost receipt, a duplicate request and a restart", async () => {
  bind("A");
  await post("search", query);
  gateway.mockClear().mockRejectedValueOnce(new Error("lost reply"));
  const answer = "hello" + " hello".repeat(38_999);
  const input = { ...add, messages: [add.messages[0], { role: "assistant", content: answer }] };
  const result = await post("add", input);
  expect(result.statusCode).toBe(202);
  expect(result.json().submissions.map(s => s.status)).toEqual(["acceptance_unknown", "queued", "queued"]);
  await post("add", input);
  expect(gateway).toHaveBeenCalledOnce();
  gateway.mockResolvedValueOnce({ status: "running", task_id: "recovered" });
  svc = new ProjectMemoryService(db, () => ({ id: "alice", credential: "bearer-alice" }), { projectMemory: gateway });
  await dueNow();
  expect(gateway.mock.calls.map(call => call[1])).toEqual(["POST", "GET", "POST", "POST"]);
  const bodies = gateway.mock.calls.filter(c => c[2] === "add").map(c => c[3]);
  expect(bodies.slice(1).flatMap(b => b.messages).map(m => m.content).join("")).toBe(answer);
  expect((await post("add", input)).json().submissions.map(s => s.task_id)).toEqual(["recovered", "task-A", "task-A"]);
  expect(gateway).toHaveBeenCalledTimes(4);
  await expectAddBudget(bodies);
});

it("applies the 38k budget to linked sessions and rejects oversized single history messages", async () => {
  const content = "hello" + " hello".repeat(38_999);
  const message = { role: "user" as const, content, chat_time: "2026-11-01T00:00:00Z", message_id: "m" };
  bind("A");
  const history = { ...origin, confirmed: true, submission_id: "history", project_ids: ["A"], messages: [message] };
  const rejected = await post("import", history);
  expect(rejected.statusCode).toBe(400);
  expect(rejected.json().error.message).toContain("38000");
  expect(gateway).not.toHaveBeenCalled();
  // The message itself fits, but the gateway envelope pushes the Add over budget.
  const nearLimit = { ...message, content: "hello" + " hello".repeat(37_919) };
  const imported = await post("import", { ...history, messages: [nearLimit], domains: ["example.com"] });
  expect(imported.statusCode).toBe(200);
  expect(gateway).toHaveBeenCalledTimes(2);
  await expectAddBudget(gateway.mock.calls.map(c => c[3]));
  gateway.mockClear();
  svc.setLinkedSessionAccess(async () => "linked");
  await svc.queueLinkedTurns("A", "bearer-alice", origin, [{ id: "linked", messages: [
    message, { role: "assistant", content: "done" }
  ] }], null);
  await svc.retryPending();
  const bodies = gateway.mock.calls.map(c => c[3]);
  expect(bodies).toHaveLength(3);
  await expectAddBudget(bodies);
});

it("splits only over-budget linked turns into ordered query, whole tool groups and answer, resuming once", async () => {
  const { get_encoding } = await import("tiktoken");
  const encoder = get_encoding("cl100k_base");
  svc.setLinkedSessionAccess(async () => "linked");
  const tools = Array.from({ length: 100 }, (_, i) => [
    { role: "assistant" as const, content: "", tool_calls: [
      { type: "function" as const, id: "t-" + i, function: { name: "read", arguments: JSON.stringify({ idx: i }) } }
    ] },
    { role: "tool" as const, tool_call_id: "t-" + i, content: " hello".repeat(600) }
  ]).flat();
  const turns = [{ id: "big", messages: [
    { role: "user" as const, content: "question" }, ...tools, { role: "assistant" as const, content: "answer" }
  ] }];
  const stage = () => svc.queueLinkedTurns("A", "bearer-alice", origin, turns, null);
  try {
    await stage();
    gateway.mockResolvedValueOnce({ task_id: "first" })
      .mockRejectedValueOnce(Object.assign(new Error("slow"), { code: "rate_limited" }));
    await svc.retryPending();
    expect(gateway).toHaveBeenCalledTimes(2);
    await stage();
    await dueNow();
    await stage();
    await dueNow();
    // A later scan with a shorter transcript cannot re-send the same turn whole.
    await svc.queueLinkedTurns("A", "bearer-alice", origin, [{ id: "big", messages: [
      { role: "user", content: "question" }, { role: "assistant", content: "answer" }
    ] }], null);
    await dueNow();
    const all = gateway.mock.calls.map(call => call[3]);
    expect(all[1]).toEqual(all[2]);
    const requests = all.filter((_, i) => i !== 1);
    expect(requests.length).toBeGreaterThanOrEqual(4);
    expect(new Set(requests.map(body => body.submission_id)).size).toBe(requests.length);
    expect(requests[0].messages).toEqual([expect.objectContaining({ role: "user", content: "question" })]);
    expect(requests.at(-1).messages).toEqual([expect.objectContaining({ role: "assistant", content: "answer" })]);
    for (const body of requests) {
      expect(body.conversation_id).toBe("codex:s");
      expect(encoder.encode(JSON.stringify(body), [], []).length).toBeLessThanOrEqual(38_000);
    }
    const middle = requests.slice(1, -1);
    for (const { messages } of middle) {
      for (let i = 0; i < messages.length; i += 2) expect(messages[i].tool_calls[0].id).toBe(messages[i+1].tool_call_id);
    }
    expect(middle.flatMap(b => b.messages).map(m => m.tool_call_id).filter(Boolean))
      .toEqual(tools.filter(t => t.role === "tool").map(t => t.tool_call_id));
  } finally { encoder.free(); }
});

it("preserves a single oversized tool result and long Unicode answer without breaking message identity", async () => {
  const { get_encoding } = await import("tiktoken");
  const encoder = get_encoding("cl100k_base");
  try {
    const output = " line 123\n".repeat(12500);
    const answer = "文字💡".repeat(15000);
    svc.setLinkedSessionAccess(async () => "linked");
    await svc.queueLinkedTurns("A", "bearer-alice", origin, [{ id: "big", messages: [
      { role: "user", content: "question" },
      { role: "assistant", content: "", tool_calls: [{ id: "t", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", content: output.trim(), tool_call_id: "t" },
      { role: "assistant", content: answer }
    ] }], null);
    await svc.retryPending();
    const bodies = gateway.mock.calls.map(call => call[3]);
    for (const body of bodies) expect(encoder.encode(JSON.stringify(body), [], []).length).toBeLessThanOrEqual(38_000);
    const messages = bodies.flatMap(b => b.messages);
    expect(new Set(messages.map(m => m.id)).size).toBe(messages.length);
    expect(messages.filter(m => m.role === "tool").map(m => m.content).join("")).toBe(output.trim());
    expect(messages.filter(m => m.role === "assistant").map(m => m.content).join("")).toBe(answer);
    expect(JSON.stringify(messages)).not.toContain("\ufffd");
  } finally { encoder.free(); }
});

it("moves inline images into multimodal content and never copies a named file body into the queue", async () => {
  const url = "data:image/png;base64,iVBORw0KGgo=";
  const longFile = '<file name="guide.md" path="docs/guide.md">' + "private text ".repeat(30000) + "</file>";
  svc.setLinkedSessionAccess(async () => "linked");
  await svc.queueLinkedTurns("A", "bearer-alice", origin, [{ id: "image", messages: [
    { role: "user", content: "分析 " + url + "\n" + longFile },
    { role: "assistant", content: "answer" }
  ] }], null);
  const queued = String(db.prepare("SELECT request FROM project_memory_submissions").get()?.request);
  expect(queued.includes("private text")).toBe(false);
  await svc.retryPending();
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(gateway.mock.calls[0]![3].messages[0].content).toEqual([
    { type: "text", text: expect.stringContaining("docs/guide.md") },
    { type: "image_url", image_url: { url } }
  ]);
});

it("keeps a numbered image marker whole at a split boundary and sends each image once", async () => {
  svc.setLinkedSessionAccess(async () => "linked");
  const side = " word".repeat(23_000);
  const jpeg = "data:image/jpeg;base64,/9j/AAAA";
  const content = `${png.image_url.url}${side} ${jpeg} ${side}123456789`;
  await svc.queueLinkedTurns("A", "bearer-alice", origin, [{ id: "images", messages: [
    { role: "user", content }, { role: "assistant", content: "Done" }
  ] }], null);
  await svc.retryPending();
  const messages = gateway.mock.calls.flatMap(call => call[3].messages).filter(m => m.role === "user");
  const texts = messages.map(m => typeof m.content === "string" ? m.content : m.content[0].text);
  expect(texts.length).toBeGreaterThan(1);
  expect(texts.flatMap(value => value.match(/\[image \d+\]/g) ?? [])).toEqual(["[image 1]", "[image 2]"]);
  expect(texts.join("")).toBe(`[image 1]${side} [image 2] ${side}123456789`);
  expect(messages.flatMap(m => Array.isArray(m.content) ? m.content.slice(1) : [])).toEqual([png, imagePart(jpeg)]);
});

it("separates raw image data from a long user request and splits a large tool argument without duplicating the image", async () => {
  svc.setLinkedSessionAccess(async () => "linked");
  const query = " analyze".repeat(45_000);
  const args = JSON.stringify({ patch: " change".repeat(45_000) });
  const url = "data:image/jpeg;base64,/9j/AAAA";
  await svc.queueLinkedTurns("A", "bearer-alice", origin, [{ id: "huge", messages: [
    { role: "user", content: url + query },
    { role: "assistant", content: "", tool_calls: [{ id: "write", type: "function", function: { name: "write", arguments: args } }] },
    { role: "tool", tool_call_id: "write", content: "ok" },
    { role: "assistant", content: "done" }
  ] }], null);
  await svc.retryPending();
  const sent = gateway.mock.calls.map(call => call[3]);
  const messages = sent.flatMap(body => body.messages);
  expect(JSON.stringify(sent).split(url)).toHaveLength(2);
  expect(messages.filter(m => m.role === "user").map(m => typeof m.content === "string" ? m.content : m.content[0].text)
    .join("")).toBe("[image 1]" + query);
  expect(messages.flatMap(m => m.tool_calls ?? []).map(c => c.function.arguments).join("")).toBe(args);
  expect(messages.at(-1)).toMatchObject({ content: "done" });
  expect(sent.length).toBeGreaterThanOrEqual(5);
});
