import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerProjectMemoryRoutes } from "../../../adapters/inbound/local-api/routes/project-memory.js";
import { ProjectMemoryService } from "../service.js";

const schema = ["0031-project-memory.sql", "0032-project-memory-workspace-roots.sql", "0033-project-memory-references.sql"]
  .map(name => readFileSync(new URL("../../../infrastructure/app-state-store/migrations/" + name, import.meta.url), "utf8"))
  .join("\n");
const origin = { source: "codex", conversation_id: "s", cwd: "/work/repo/src" };
const query = { ...origin, turn_id: "t", query: "409" };
const add = { ...origin, turn_id: "t", submission_id: "submission", messages: [{ role: "user", content: "Fix 409" },
  { role: "assistant", content: "<memmy_memory_context>other project's note</memmy_memory_context>Fixed" }] };
let account: string | null, db: DatabaseSync, app: ReturnType<typeof Fastify>, svc: ProjectMemoryService;
const gateway = vi.fn();
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE app_settings(active_uuid TEXT);" + schema);
  account = "alice";
  gateway.mockReset().mockImplementation(async (_auth, _method, path, body) => {
    if (path === "search") return { topic_detail_list: [...body.project_ids, "foreign"].map(id => ({ project_id: id, id })) };
    if (path === "index") return { projects: body.project_ids.map(id => ({ project_id: id, topics: [] })) };
    if (path === "add") return { status: "running", task_id: "task-" + body.project_ids[0] };
    return {};
  });
  svc = new ProjectMemoryService(db, () => account ? { id: account, credential: "bearer-" + account } : null, { projectMemory: gateway });
  app = Fastify();
  registerProjectMemoryRoutes(app, { services: { projectMemory: svc } as never, authenticateRuntimeToken: async (req, res) => {
    if (req.headers["x-memmy-local-token"] !== "local") await res.code(401).send({});
  } });
});
afterEach(async () => { await app.close(); db.close(); });
const post = (path: string, body: object) => app.inject({ method: "POST", url: "/api/project-memory/" + path, headers: { "x-memmy-local-token": "local" }, payload: body });
const bind = (id: string, paths = ["/work/repo"], workspaces: string[] = []) => svc.scope.replace(account!, id, workspaces, paths);

it.each(["memmy-agent", "codex", "hermes", "claude-code"])("pins %s to its launch location and writes each still-bound project once", async source => {
  bind("A"); bind("B", ["/work/repo/src"]); bind("C", ["/work/repo-old"]);
  const response = await post("search", { ...query, source, include_index: true });
  expect(response.statusCode).toBe(200);
  expect(response.json().topic_detail_list.map(t => t.id)).toEqual(["A", "B"]);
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
  expect((await post("search", { ...query, source, cwd: "/work/repo-old", turn_id: "next" })).json().topic_detail_list.map(t => t.id)).toEqual(["A","D"]);
});

it("isolates accounts, unbound folders and workspaces, including a binding removed while reading", async () => {
  bind("A"); bind("B", [], ["ws"]);
  for (const cwd of ["/work/repo-old", undefined]) {
    const session = { ...query, conversation_id: String(cwd), cwd };
    expect((await post("search", session)).json().topic_detail_list).toEqual([]);
    expect((await post("add", { ...add, ...session, query: undefined })).json().submissions).toEqual([]);
  }
  expect(gateway).not.toHaveBeenCalled();
  expect((await post("search", { ...query, workspace_id: "ws" })).json().topic_detail_list).toHaveLength(2);
  gateway.mockImplementationOnce(async () => { bind("A", []); return { topic_detail_list: [{ project_id: "A", id: "private" }] }; });
  expect((await post("search", query)).json().topic_detail_list).toEqual([]);
  account = "bob";
  expect((await post("search", query)).json().topic_detail_list).toEqual([]);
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
    expect(later.json().topic_detail_list.map(t => t.id)).toEqual(expected);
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
    return { topic_detail_list: [{ id: "1", project_id: "A" }] };
  });
  const result = (await post("search", query)).json();
  expect(result.topic_detail_list).toEqual([{ id: "1", project_id: "A" }]);
  expect(result.degraded).toEqual([{ project_id: "B", code: "forbidden" }]);
});

it("forwards the source conversation when reading a window and reports ambiguous references", async () => {
  bind("A");
  const hit = { project_id: "A", window_key: "w7", conversation_key: "source-1", source_refs: [] };
  gateway.mockResolvedValueOnce({ project_evidence_list: [hit, { ...hit, project_id: "private" }] });
  const response = await post("search", query);
  expect(response.json().project_evidence_list).toEqual([hit]);
  expect(gateway.mock.lastCall![3].project_result_format).toBe("topic");
  gateway.mockResolvedValueOnce({ project_id: "A", memory_id: hit.window_key, kind: "window", content: hit });
  const target = { ...origin, turn_id: query.turn_id, project_id: "A", memory_id: hit.window_key };
  expect((await post("read", target)).json().content).toEqual(hit);
  const params = new URLSearchParams(gateway.mock.lastCall![2].split("?")[1]);
  expect(params.get("source_conversation_id")).toBe(hit.conversation_key);
  expect(params.get("kind")).toBe("window");
  gateway.mockResolvedValueOnce({ project_id: "A", memory_id: hit.window_key, kind: "window", content: hit });
  expect((await post("read", { ...target, source_read: { message_id: "other", source_path: "/content" } })).statusCode).toBe(404);
  expect(gateway.mock.lastCall![2]).toMatch(/^items\//);
  gateway.mockResolvedValueOnce({ project_evidence_list: [{ ...hit, conversation_key: "source-2" }] });
  await post("search", query);
  expect((await post("read", target)).statusCode).toBe(409);
});

it("interleaves project ranks across batches of at most twenty bindings", async () => {
  for (let i = 0; i < 21; i++) bind("p" + String(i).padStart(2, "0"));
  gateway.mockImplementation(async (_a, _m, _path, body) => ({ topic_detail_list:
    [1, 2].map(rank => ({ id: body.project_ids[0] + "-" + rank, project_id: body.project_ids[0] })) }));
  const response = await post("search", { ...query, limit: 3 });
  expect(gateway.mock.calls.map(call => call[3].project_ids.length)).toEqual([20, 1]);
  expect(response.json().topic_detail_list.map(item => item.id)).toEqual(["p00-1", "p20-1", "p00-2"]);
});
