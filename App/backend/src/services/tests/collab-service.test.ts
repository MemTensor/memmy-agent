import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSessionReadError, type LocalSessionReader } from "../../adapters/outbound/agent-source/session-reference/local-session-reader.js";
import {
  assistResultPreview,
  createCollabService,
  linkedSessionKeys,
  pageOf,
  parseSessionReference,
  sessionKey,
  shareTextFor,
  type CollabServiceOptions,
  type LocalAgentSession
} from "../collab-service.js";

const sessionListing = vi.hoisted(() => ({
  directory: "",
  afterRead: null as (() => void) | null
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readdir: async (path: string, options: { withFileTypes: true }) => {
      const entries = await fs.readdir(path, options);
      if (path === sessionListing.directory && sessionListing.afterRead) {
        const afterRead = sessionListing.afterRead;
        sessionListing.afterRead = null;
        afterRead();
      }
      return entries;
    }
  };
});

const roots: string[] = [];
afterEach(() => {
  sessionListing.afterRead = null;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** The local session reader answering from the same route table as the fetcher, by fetcher. */
const readersOf = new WeakMap<typeof fetch, LocalSessionReader>();

/**
 * Answers cloud requests, and reads of this machine's agent sessions, from one route table and records each call.
 * The reads keep the paths they had as Memory service requests, so a test can name them the same way.
 */
function fakeFetch(routes: Record<string, (call: Call) => unknown>) {
  const calls: Call[] = [];
  const readLocal = async (path: string, body: unknown): Promise<any> => {
    const call: Call = { url: `local:${path}`, method: "POST", headers: {}, body };
    calls.push(call);
    const handler = routes[`POST ${path}`];
    if (!handler) throw new LocalSessionReadError("not_found", "no route");
    const result = await handler(call);
    if (!(result instanceof Response)) return result;
    const payload = await result.json().catch(() => ({}));
    if (result.status === 404) throw new LocalSessionReadError("not_found", payload?.error?.message ?? "not found");
    if (!result.ok) throw new Error(`local read failed (${result.status})`);
    return payload;
  };
  const localSessions: LocalSessionReader = {
    available: (input) => readLocal("/api/v1/agent-sessions/available", input),
    read: async (input) => (await readLocal("/api/v1/agent-sessions/read", input)).session,
    readMany: (input) => readLocal("/api/v1/agent-sessions/read-many", input)
  };
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined
    };
    calls.push(call);
    const key = `${call.method} ${new URL(url).pathname}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ code: 404, message: "no route", data: null }), { status: 404 });
    const result = await handler(call);
    return result instanceof Response ? result : new Response(JSON.stringify(result), { status: 200 });
  }) as typeof fetch;
  readersOf.set(fetcher, localSessions);
  return { fetcher, calls };
}

function service(fetcher: typeof fetch, overrides: Partial<CollabServiceOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "memmy-collab-"));
  roots.push(root);
  return createCollabService({
    cloudBaseUrl: "https://cloud.test.invalid",
    getAccount: () => ({ accountId: "u-b", credential: "uuid-b" }),
    localSessions: readersOf.get(fetcher) ?? null,
    projectsDir: root,
    fetcher,
    now: () => new Date("2026-10-22T06:32:00.000Z"),
    ...overrides
  });
}

const cloudSession = {
  id: "5c1b2d3e-0000-4000-8000-000000000409",
  projectId: "p-1",
  projectName: "Memmy 开发",
  title: "重复分享返回 409",
  lastQuestion: "接口文档也同步更新。",
  memberName: "用户C",
  mine: false,
  source: "codex",
  turnCount: 18,
  lastActiveAt: "2026-10-20T06:32:00Z"
};

describe("collab service", () => {
  it("accepts a pasted link, the copied share text, or a bare session ID", () => {
    const id = cloudSession.id;
    expect(parseSessionReference(`https://memmy.example/api/s/${id}`)).toBe(id);
    // The landing page lives under `/api`, and the `/s/<id>` links that older versions copied out have to keep working.
    expect(parseSessionReference(`https://memmy.example/s/${id}`)).toBe(id);
    expect(parseSessionReference(`【Memmy】重复分享返回 409 https://memmy.example/api/s/${id} 按这个处理`)).toBe(id);
    expect(parseSessionReference(id)).toBe(id);
    expect(parseSessionReference("https://memmy.example/projects/p-1")).toBeNull();
    expect(parseSessionReference("../../etc/passwd")).toBeNull();
  });

  it("quotes the task name so a pasted title does not read as an instruction", () => {
    // The task title is the member's first sentence and is often an imperative. The share text wraps it in corner
    // brackets after a "shared task" label, so an agent on the other end sees it as the task name and does not run
    // it locally again.
    const link = `https://memmy.example/api/s/${cloudSession.id}`;
    expect(shareTextFor("查询本机 codex 版本", link)).toBe(`【Memmy】共享任务「查询本机 codex 版本」 ${link}`);
    // Corner brackets and line breaks inside the title must not cut off the outer quotes.
    expect(shareTextFor("重复分享返回「409」\n怎么办", "l")).toBe("【Memmy】共享任务「重复分享返回『409』 怎么办」 l");
    expect(shareTextFor("   ", "l")).toBe("【Memmy】共享任务 l");
    // The new text can still be handed straight to read and yields the task id.
    expect(parseSessionReference(shareTextFor("查询本机 codex 版本", link))).toBe(cloudSession.id);
  });

  it("uses the indexed title in my list and detail when a previous client sent a directory name", async () => {
    const session = { ...cloudSession, mine: true, title: "MemOS-WorkSpace · 12/29" };
    const { fetcher } = fakeFetch({
      "GET /api/collab/projects/p-1/sessions": () => ({ code: 0, data: { project: { id: "p-1" }, sessions: [session] } }),
      [`GET /api/collab/sessions/${session.id}`]: () => ({ code: 0, data: { session: { ...session, turns: [] } } })
    });
    const projectsDir = mkdtempSync(join(tmpdir(), "memmy-title-"));
    roots.push(projectsDir);
    const svc = service(fetcher, { projectsDir });
    await svc.bindLocalProject("p-1", "local-1");
    const path = join(projectsDir, "p-1", "links.json");
    const links = JSON.parse(readFileSync(path, "utf8"));
    links.synced = { [sessionKey({ sourceId: "codex", conversationId: "a" })]: {
      cloudSessionId: session.id, title: "调整 MemOS 热力图时间范围", updatedAt: session.lastActiveAt, groupId: null
    } };
    writeFileSync(path, JSON.stringify(links));
    expect((await svc.listSessions("p-1")).sessions[0]?.title).toBe("调整 MemOS 热力图时间范围");
    expect((await svc.readSessionDetail(session.id)).session.title).toBe("调整 MemOS 热力图时间范围");
  });

  it("adds the link and share text to listed sessions", async () => {
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects/p-1/sessions": () => ({ code: 0, data: { project: { id: "p-1", name: "Memmy 开发" }, sessions: [cloudSession] } })
    });
    const result = await service(fetcher).listSessions("p-1");
    expect(calls[0]?.headers.Authorization).toBe("Bearer uuid-b");
    expect(result.sessions[0]).toMatchObject({
      link: `https://cloud.test.invalid/api/s/${cloudSession.id}`,
      shareText: `【Memmy】共享任务「重复分享返回 409」 https://cloud.test.invalid/api/s/${cloudSession.id}`
    });
  });

  it("clears the session files an older version cached on this computer", async () => {
    const { fetcher } = fakeFetch({});
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-"));
    roots.push(root);
    const legacy = join(root, "p-1", "sessions");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "s-1.md"), "# 旧版本的缓存\n", "utf8");

    service(fetcher, { projectsDir: root });

    // Cleanup runs in the background alongside startup; the assertion comes after it finishes.
    for (let attempt = 0; attempt < 50 && existsSync(legacy); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(legacy)).toBe(false);
  });

  it("reads a referenced session from the cloud and leaves no copy on this computer", async () => {
    const { fetcher } = fakeFetch({
      [`GET /api/collab/sessions/${cloudSession.id}`]: () => ({
        code: 0,
        data: { session: { ...cloudSession, trimmed: true, turns: [{ question: "重复分享时接口返回 500，怎么处理？", reply: "改为返回 HTTP 409。", steps: ["Edit", "Bash", "Bash"], startedAt: "" }] } }
      })
    });
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-"));
    roots.push(root);
    const svc = service(fetcher, { projectsDir: root });
    const reference = await svc.readSession(`【Memmy】重复分享返回 409 https://memmy.example/s/${cloudSession.id}`);

    // Collaboration tasks live only in the cloud: reading creates no directory and writes no file.
    expect(existsSync(join(root, "p-1"))).toBe(false);
    expect(reference.session.id).toBe(cloudSession.id);
    expect(reference.text).toContain("已读取用户C的任务「重复分享返回 409」（Memmy 开发，");
    expect(reference.text).toContain("共 18 轮，云端保留最近 1 轮。");
    // The cloud says it dropped earlier turns to fit the session cap, so the reader says what it is showing.
    expect(reference.text).toContain("该任务仅保留近期记录");
    expect(reference.text).toContain("### 第 18 轮\n用户C：重复分享时接口返回 500，怎么处理？\n回复：改为返回 HTTP 409。\n执行步骤：Edit、Bash ×2");
  });

  it("reads object steps uploaded by the brief digest change as tool names", async () => {
    // That version passed steps as an object; copies already stored in the cloud are still there, and on read only the
    // tool name is kept while steps without a name or of the wrong type are dropped.
    const { fetcher } = fakeFetch({
      [`GET /api/collab/sessions/${cloudSession.id}`]: () => ({
        code: 0,
        data: {
          session: {
            ...cloudSession,
            turns: [{
              question: "问",
              reply: "答",
              steps: [{ name: "Bash", input: "npm test", output: "ok" }, "Bash", { name: "" }, { name: "Read" }, 3, null],
              startedAt: ""
            }]
          }
        }
      })
    });
    const reference = await service(fetcher).readSession(cloudSession.id);
    expect(reference.text).toContain("执行步骤：Bash ×2、Read");
  });

  it("prints the turns a read view asks for without saving the whole record", async () => {
    // The cloud keeps the latest 12 of 18 turns, so the first one it returns is turn 7.
    const turns = Array.from({ length: 12 }, (_, index) => ({
      question: `第 ${index + 7} 个问题`,
      reply: index === 3 ? "定案：云端先校验版本，冲突时提示并展示最新内容。" : `第 ${index + 7} 个回复`,
      steps: [],
      startedAt: ""
    }));
    const { fetcher } = fakeFetch({
      [`GET /api/collab/sessions/${cloudSession.id}`]: () => ({ code: 0, data: { session: { ...cloudSession, turns } } })
    });
    const svc = service(fetcher);
    const read = (view: Parameters<typeof svc.readSession>[1]) => svc.readSession(cloudSession.id, view).then((reference) => reference.text);

    const overview = await read({});
    expect(overview).toContain("已读取用户C的任务「重复分享返回 409」");
    expect(overview).toContain("共 18 轮，云端保留最近 12 轮。");
    expect(overview).toContain("- 第 7 轮：第 7 个问题");
    expect(overview).toContain("- 第 13 轮：第 13 个问题");
    expect(overview).not.toContain("### 第 13 轮");
    expect(overview).toContain("### 第 14 轮\n用户C：第 14 个问题\n回复：第 14 个回复");
    expect(overview).toContain("### 第 18 轮");

    // Punctuation differs from the record, as it does when the sentence is read off a screenshot.
    const found = await read({ find: "云端先校验版本 冲突时提示" });
    expect(found).toContain("出现在第 10 轮");
    expect(found).toMatch(/### 第 8 轮[\s\S]*### 第 12 轮\n[\s\S]*……（略去第 13–15 轮）[\s\S]*### 第 16 轮/u);
    expect(found).not.toContain("### 第 7 轮");

    const missing = await read({ find: "重复分享改为 404" });
    expect(missing).toContain("这个任务中没有找到「重复分享改为 404」");
    expect(missing).toContain("- 第 7 轮：第 7 个问题");
    expect(missing).not.toContain("### ");

    expect(await read({ turns: { from: 1, to: 8 } })).toMatch(/以下为第 7–8 轮。\n\n### 第 7 轮[\s\S]*### 第 8 轮[^#]*$/u);
    expect(await read({ around: 3 })).toContain("第 3 轮不在记录中，记录中为第 7–18 轮。");
    expect((await read({ all: true })).match(/### 第/gu)).toHaveLength(12);
    // No view is the overview, which is what the @ menu sends.
    expect((await svc.readSession(cloudSession.id)).text).toContain("以下为最近 5 轮全文");
  });

  it("lists a session shared to several projects once, merging its turn hits, keeps sinceMs, and trims to the limit", async () => {
    const shared = { ...cloudSession, title: "Memmy项目协作记忆方案", lastActiveAt: "2026-10-22T03:11:17.861Z" };
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/sessions/search": () => ({
        code: 0,
        data: {
          sessions: [
            { ...shared, id: "a", projectName: "Markdown事项验证", hits: [{ turnNo: 12, snippet: "…重复分享时返回 409…" }] },
            { ...shared, id: "b", projectName: "测试", hits: [{ turnNo: 7, snippet: "…项目记忆的存法…" }, { turnNo: 12, snippet: "…重复版本的提示…" }] },
            { ...cloudSession, id: "c", projectName: "测试", lastActiveAt: "2026-10-21T00:00:00.000Z" },
            { ...cloudSession, id: "d", title: "九月的旧会话", lastActiveAt: "2026-09-01T00:00:00.000Z" }
          ]
        }
      })
    });
    const svc = service(fetcher);

    const { sessions } = await svc.searchSessions({ query: "项目 记忆", member: "用户C", sinceMs: 30 * 86_400_000, since: "30d" });
    expect(sessions.map((session) => [session.id, session.projectNames])).toEqual([
      ["a", ["Markdown事项验证", "测试"]],
      ["c", ["测试"]]
    ]);
    // Each copy matched different rounds: after merging, the same round appears once and the rounds stay ordered.
    expect(sessions[0]!.hits.map((hit) => hit.turnNo)).toEqual([7, 12]);
    expect(sessions[1]!.hits).toEqual([]);
    // The cloud is asked for its full page and the window, so paging happens after the window rather than before.
    expect(Object.fromEntries(new URL(calls[0]!.url).searchParams)).toMatchObject({ member: "用户C", limit: "20", since: "30d" });
    expect((await svc.searchSessions({ query: "项目", limit: 1 })).sessions).toHaveLength(1);
  });

  it("reads the person's own nickname as their sessions, since the cloud stores another name for them", async () => {
    const mine = { ...cloudSession, id: "m", title: "Memmy项目协作记忆方案", memberName: "我", mine: true };
    const theirs = { ...cloudSession, id: "t", title: "项目协作的另一条线" };
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/sessions/search": () => ({ code: 0, data: { sessions: [theirs, mine] } })
    });
    const svc = service(fetcher, { getAccount: () => ({ accountId: "u-b", credential: "uuid-b", memberName: "快乐团子" }) });
    const params = () => Object.fromEntries(new URL(calls[calls.length - 1]!.url).searchParams);

    const byMember = await svc.searchSessions({ query: "项目协作记忆", member: "快乐团子" });
    expect(byMember.sessions.map((session) => [session.id, session.memberName])).toEqual([["m", "快乐团子"]]);
    expect(params()).not.toHaveProperty("member");

    const byWord = await svc.searchSessions({ query: "快乐团子 项目协作" });
    expect(byWord.sessions.map((session) => session.id)).toEqual(["m"]);
    expect(params().q).toBe("项目协作");

    // A teammate named as the member keeps the search on that teammate.
    await svc.searchSessions({ query: "快乐团子 项目协作", member: "用户C" });
    expect(params()).toMatchObject({ q: "项目协作", member: "用户C" });
  });

  it("covers a whole group except its excluded sessions, plus sessions linked on their own", () => {
    const candidates = [
      { sourceId: "claude_code", conversationId: "a1", groupId: "/repo" },
      { sourceId: "claude_code", conversationId: "a2", groupId: "/repo" },
      { sourceId: "claude_code", conversationId: "b1", groupId: "/other" },
      { sourceId: "codex", conversationId: "r1", groupId: "/repo" },
      { sourceId: "codex", conversationId: "c1", groupId: null }
    ];
    const keys = linkedSessionKeys({
      groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: ["a2"] }],
      sessions: [{ sourceId: "codex", conversationId: "c1" }]
    }, candidates);

    expect([...keys].sort()).toEqual([
      sessionKey({ sourceId: "claude_code", conversationId: "a1" }),
      sessionKey({ sourceId: "codex", conversationId: "c1" })
    ].sort());
  });

  it("uploads an associated group, then its new and changed sessions on each sync", async () => {
    const local: LocalAgentSession[] = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("claude_code", "a2", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("claude_code", "b1", "/other", "2026-10-22T01:00:00.000Z"),
      localSession("codex", "c1", null, "2026-10-22T01:00:00.000Z")
    ];
    const { fetcher, calls } = linkFetch(local);
    const svc = service(fetcher);

    const saved = await svc.saveLinks("p-1", {
      groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: ["a2"] }],
      sessions: [{ sourceId: "codex", conversationId: "c1" }]
    });
    // The selection is saved at once and the two sessions upload in the background.
    expect(saved).toEqual({ uploaded: 0, removed: 0, failed: 0, started: 2 });
    await waitForUploads(svc, "p-1");
    expect(uploadedIds(calls).sort()).toEqual(["a1", "c1"]);
    expect(await svc.getLinks("p-1")).toEqual({
      groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: ["a2"] }],
      sessions: [{ sourceId: "codex", conversationId: "c1" }]
    });

    calls.length = 0;
    local.push(localSession("claude_code", "a3", "/repo", "2026-10-22T02:00:00.000Z"));
    local[0] = localSession("claude_code", "a1", "/repo", "2026-10-22T02:30:00.000Z");
    expect(await svc.syncLinkedSessions()).toEqual({ uploaded: 2, removed: 0, failed: 0 });
    expect(uploadedIds(calls).sort()).toEqual(["a1", "a3"]);
    // A cached list is enough: forcing a rescan every minute re-walks every agent's history.
    expect(calls.find((call) => call.url.endsWith("/agent-sessions/available"))?.body).not.toMatchObject({ fresh: true });
  });

  it("finds only an old session moved into a linked group even if the picker stays empty", async () => {
    const at = "2022-10-22T01:00:00.000Z";
    const sessions = ["moving", "staying", "private"].map(id => localSession("pi", id, id === "private" ? "B" : "A", at));
    const { fetcher, calls } = linkFetch([]);
    const linkedSessions = vi.fn(async () => sessions);
    const svc = service(fetcher, { localSessions: {
      ...readersOf.get(fetcher)!, linkedSessions,
      groupForSession: async (_, id) => sessions.find(s => s.conversationId === id)?.group?.id
    } });
    await svc.saveLinks("p-1", { groups: [{ sourceId: "pi", groupId: "B", excluded: ["private"] }], sessions: [] });
    await waitForUploads(svc, "p-1");
    expect(linkedSessions).toHaveBeenCalledWith(["pi"]);
    expect(uploadedIds(calls)).toEqual([]);
    sessions[0] = localSession("pi", "moving", "B", at);
    await svc.syncLinkedSessions();
    await svc.syncLinkedSessions();
    expect(uploadedIds(calls)).toEqual(["moving"]);
    expect(calls.filter(c => c.url.endsWith("/read-many")).map(c => c.body))
      .toEqual([{ sourceId: "pi", conversationIds: ["moving"], linked: true }]);
  });

  it("checks Codex membership again before uploading a group and keeps independent links across moves", async () => {
    const at = "2026-10-22T01:00:00.000Z";
    const local = ["a1", "a2", "a3"].map(id => localSession("codex", id, "A", at));
    const current = new Map(local.map(s => [s.conversationId, localSession("codex", s.conversationId, "B", at)]));
    const { fetcher, calls } = linkFetch(local);
    const svc = service(fetcher, {
      localSessions: { ...readersOf.get(fetcher)!, indexedCodexSessions: async () => current }
    });
    await svc.saveLinks("p-1", {
      groups: [{ sourceId: "codex", groupId: "A", excluded: [] }],
      sessions: [{ sourceId: "codex", conversationId: "a1" }]
    });
    await waitForUploads(svc, "p-1");
    expect(uploadedIds(calls)).toEqual(["a1"]);
    current.set("a2", local[1]!);
    await svc.syncLinkedSessions();
    expect(uploadedIds(calls)).toEqual(["a1", "a2"]);
  });

  it.each([undefined, 1])("refreshes an older Claude share revision (%s) once, even without new activity", async (revision) => {
    const at = "2026-10-22T01:00:00.000Z";
    const claude = localSession("claude_code", "a1", "/repo", at);
    const codex = localSession("codex", "c1", "/repo", at);
    const { fetcher, calls } = linkFetch([claude, codex]);
    const projectsDir = mkdtempSync(join(tmpdir(), "memmy-claude-resync-"));
    roots.push(projectsDir);
    const dir = join(projectsDir, "p-1");
    mkdirSync(dir);
    writeFileSync(join(dir, "links.json"), JSON.stringify({
      projectId: "p-1", accountId: "u-b", groups: [],
      sessions: [claude, codex].map(({ sourceId, conversationId }) => ({ sourceId, conversationId })),
      synced: Object.fromEntries([claude, codex].map((session) => [sessionKey(session), {
        cloudSessionId: `id-${session.conversationId}`, groupId: "/repo", title: session.title, updatedAt: at,
        ...(session.sourceId === "claude_code" ? { claudeTranscriptRevision: revision } : {})
      }]))
    }));
    const svc = service(fetcher, { projectsDir });
    expect(await svc.syncLinkedSessions()).toEqual({ uploaded: 1, removed: 0, failed: 0 });
    expect(uploadedIds(calls)).toEqual(["a1"]);
    calls.length = 0;
    expect(await svc.syncLinkedSessions()).toEqual({ uploaded: 0, removed: 0, failed: 0 });
    expect(uploadedIds(calls)).toEqual([]);
  });

  it("re-uploads a session whose title changed, even when its turns did not", async () => {
    const local: LocalAgentSession[] = [
      { ...localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z"), title: "关于MemOS项目记忆这部分内容，算法这边提出了疑问" }
    ];
    // The transcript still carries the first question after the Agent names the session.
    const readTitle = "关于MemOS项目记忆这部分内容，算法这边提出了疑问";
    const { fetcher, calls } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read": () => ({
        session: { title: readTitle, updatedAt: "2026-10-22T01:00:00.000Z", turns: [{ question: "问", reply: "答", steps: [], startedAt: "" }] }
      }),
      "PUT /api/collab/projects/p-1/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      }
    });
    const svc = service(fetcher);
    await svc.saveLinks("p-1", { groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }], sessions: [] });
    await waitForUploads(svc, "p-1");
    expect(uploadedIds(calls)).toEqual(["a1"]);

    // The agent finally names the conversation; nothing else about the session changed.
    calls.length = 0;
    local[0] = { ...local[0]!, title: "Memmy项目协作记忆方案" };
    expect(await svc.syncLinkedSessions()).toEqual({ uploaded: 1, removed: 0, failed: 0 });
    expect(uploadedIds(calls)).toEqual(["a1"]);
    expect(uploadedTitles(calls)).toEqual(["Memmy项目协作记忆方案"]);

    // Once the cloud has that title, the next sync has nothing left to do.
    calls.length = 0;
    expect(await svc.syncLinkedSessions()).toEqual({ uploaded: 0, removed: 0, failed: 0 });
    expect(uploadedIds(calls)).toEqual([]);
  });

  it("removes only what the person unchecked, and never uploads a deleted session again", async () => {
    const local: LocalAgentSession[] = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("codex", "c1", null, "2026-10-22T01:00:00.000Z")
    ];
    const { fetcher, calls } = linkFetch(local);
    const svc = service(fetcher);
    await svc.saveLinks("p-1", {
      groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }],
      sessions: [{ sourceId: "codex", conversationId: "c1" }]
    });
    // Unchecking a group can only remove what the earlier association already uploaded.
    await waitForUploads(svc, "p-1");

    calls.length = 0;
    expect(await svc.saveLinks("p-1", { groups: [], sessions: [{ sourceId: "codex", conversationId: "c1" }] }))
      .toEqual({ uploaded: 0, removed: 1, failed: 0 });
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url)).toEqual(["https://cloud.test.invalid/api/collab/projects/p-1/sessions/id-a1"]);

    await svc.removeSession("p-1", "id-c1");
    calls.length = 0;
    local[1] = localSession("codex", "c1", null, "2026-10-22T05:00:00.000Z");
    expect(await svc.syncLinkedSessions()).toEqual({ uploaded: 0, removed: 0, failed: 0 });
    expect(uploadedIds(calls)).toEqual([]);
    expect(await svc.getLinks("p-1")).toEqual({ groups: [], sessions: [] });
  });

  it("removes a batch concurrently and only unlinks confirmed removals", async () => {
    const local = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("claude_code", "a2", "/repo", "2026-10-22T01:00:00.000Z")
    ];
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const { fetcher, calls } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read": () => ({ session: { title: "会话", turns: [] } }),
      "PUT /api/collab/projects/p-1/sessions": (call) => ({
        code: 0, data: { sessions: [{ id: `id-${(call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!.sourceSessionId}` }] }
      }),
      "DELETE /api/collab/projects/p-1/sessions/id-a1": async () => {
        await first;
        return { code: 0, data: null };
      },
      "DELETE /api/collab/projects/p-1/sessions/id-a2": () => {
        releaseFirst();
        return new Response("{}", { status: 503 });
      }
    });
    const svc = service(fetcher);
    await svc.saveLinks("p-1", { groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }], sessions: [] });
    await waitForUploads(svc, "p-1");

    const result = await svc.removeSessions("p-1", ["id-a1", "id-a2", "id-a1"]);
    expect(result.removed).toEqual(["id-a1"]);
    expect(result.failed.map((failure) => failure.id)).toEqual(["id-a2"]);
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(2);
    expect(await svc.getLinks("p-1")).toEqual({ groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: ["a1"] }], sessions: [] });
  });

  it("retries only the failed unlink after a partial cloud deletion", async () => {
    const local = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("claude_code", "a2", "/repo", "2026-10-22T01:00:00.000Z")
    ];
    let failA2 = true;
    const { fetcher, calls } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read": (call: Call) => ({
        session: { title: `会话 ${(call.body as { conversationId: string }).conversationId}`, updatedAt: "2026-10-22T01:00:00.000Z", turns: [] }
      }),
      "PUT /api/collab/projects/p-1/sessions": (call: Call) => ({
        code: 0, data: { sessions: [{ id: `id-${(call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!.sourceSessionId}` }] }
      }),
      "DELETE /api/collab/projects/p-1/sessions/id-a1": () => ({ code: 0, data: null }),
      "DELETE /api/collab/projects/p-1/sessions/id-a2": () => failA2
        ? new Response(JSON.stringify({ code: 500, message: "temporary" }), { status: 500 })
        : ({ code: 0, data: null })
    });
    const svc = service(fetcher);
    const group = { sourceId: "claude_code", groupId: "/repo", excluded: [] };
    await svc.saveLinks("p-1", { groups: [group], sessions: [] });
    await waitForUploads(svc, "p-1");

    await expect(svc.saveLinks("p-1", { groups: [], sessions: [] })).rejects.toThrow();
    expect(calls.filter((call) => call.method === "DELETE").map((call) => new URL(call.url).pathname))
      .toEqual(["/api/collab/projects/p-1/sessions/id-a1", "/api/collab/projects/p-1/sessions/id-a2"]);

    failA2 = false;
    await expect(svc.saveLinks("p-1", { groups: [], sessions: [] })).resolves.toMatchObject({ removed: 1 });
    expect(calls.filter((call) => call.method === "DELETE").map((call) => new URL(call.url).pathname))
      .toEqual([
        "/api/collab/projects/p-1/sessions/id-a1",
        "/api/collab/projects/p-1/sessions/id-a2",
        "/api/collab/projects/p-1/sessions/id-a2"
      ]);
  });

  it("treats a stale local link as gone only after a forbidden delete is disproved by a complete listing", async () => {
    const { fetcher } = fakeFetch({
      "DELETE /api/collab/projects/p-1/sessions/stale": () => new Response(JSON.stringify({ code: 403 }), { status: 403 }),
      "GET /api/collab/projects/p-1/sessions": () => ({ code: 0, data: {
        project: { id: "p-1", sessionCount: 0 }, sessions: []
      } })
    });
    const svc = service(fetcher);
    await expect(svc.removeSession("p-1", "stale")).resolves.toEqual({ ok: true });
  });


  it("skips the cloud delete for records the cloud already dropped, reading the listing once", async () => {
    const local = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("claude_code", "a2", "/repo", "2026-10-22T01:00:00.000Z")
    ];
    const { fetcher, calls } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read": (call: Call) => ({
        session: { title: `会话 ${(call.body as { conversationId: string }).conversationId}`, updatedAt: "2026-10-22T01:00:00.000Z", turns: [] }
      }),
      "PUT /api/collab/projects/p-1/sessions": (call: Call) => ({
        code: 0, data: { sessions: [{ id: `id-${(call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!.sourceSessionId}` }] }
      }),
      // The quota replaced both sessions, so the project reports nothing left to delete.
      "GET /api/collab/projects/p-1/sessions": () => ({ code: 0, data: { project: { id: "p-1", sessionCount: 0 }, sessions: [] } })
    });
    const svc = service(fetcher);
    await svc.saveLinks("p-1", { groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }], sessions: [] });
    await waitForUploads(svc, "p-1");
    calls.length = 0;

    expect(await svc.saveLinks("p-1", { groups: [], sessions: [] })).toMatchObject({ removed: 2 });
    // No pointless DELETE per stale record, and the listing was read only once.
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([]);
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(1);
    // The stored records are gone, so a second save has nothing left to remove.
    expect(await svc.saveLinks("p-1", { groups: [], sessions: [] })).toMatchObject({ removed: 0 });
  });

  it("does not conceal real permission, incomplete lists, lost membership, or network errors", async () => {
    for (const listing of [
      { project: { id: "p-1", sessionCount: 1 }, sessions: [{ id: "other" }] },
      { project: { id: "p-1", sessionCount: 2 }, sessions: [{ id: "other" }] }
    ]) {
      const { fetcher } = fakeFetch({
        "DELETE /api/collab/projects/p-1/sessions/other": () => new Response("{}", { status: 403 }),
        "GET /api/collab/projects/p-1/sessions": () => ({ code: 0, data: listing })
      });
      await expect(service(fetcher).removeSession("p-1", "other")).rejects.toMatchObject({ code: "forbidden" });
    }
    for (const status of [403, 404]) {
      const { fetcher } = fakeFetch({
        "DELETE /api/collab/projects/p-1/sessions/other": () => new Response("{}", { status }),
        "GET /api/collab/projects/p-1/sessions": () => new Response("{}", { status: 404 })
      });
      await expect(service(fetcher).removeSession("p-1", "other")).rejects.toMatchObject({ code: "not_found" });
    }
    const { fetcher } = fakeFetch({
      "DELETE /api/collab/projects/p-1/sessions/other": () => new Response("{}", { status: 503 })
    });
    await expect(service(fetcher).removeSession("p-1", "other")).rejects.toMatchObject({ code: "memory_layer_unavailable" });
  });

  it("uploads only the most recent sessions within the member quota", async () => {
    // Each member has a quota per project (the cloud defaults to 100): older tasks are not uploaded, which saves the
    // round trip of uploading them only to have the cloud delete them again.
    const start = Date.UTC(2026, 9, 22, 10, 0, 0);
    const local = Array.from({ length: 105 }, (_, index) => localSession(
      "codex", `c-${String(index).padStart(3, "0")}`, null, new Date(start - index * 60_000).toISOString()));
    const { fetcher, calls } = linkFetch(local);
    const svc = service(fetcher);

    const saved = await svc.saveLinks("p-1", {
      groups: [],
      sessions: local.map((session) => ({ sourceId: session.sourceId, conversationId: session.conversationId }))
    });
    expect(saved.started).toBe(100);
    await waitForUploads(svc, "p-1");

    const uploaded = uploadedIds(calls);
    expect(uploaded).toHaveLength(100);
    expect(uploaded).toContain("c-000");
    expect(uploaded).not.toContain("c-104");
  });

  it("pages a project's sessions ten at a time, counting every match", async () => {
    const list = Array.from({ length: 23 }, (_, index) => projectSession(`s-${index}`, index));
    const first = pageOf(list, { offset: 0, limit: 10 });
    expect(first.sessions).toHaveLength(10);
    expect(first.total).toBe(23);
    expect(pageOf(list, { offset: 20, limit: 10 }).sessions).toHaveLength(3);
    expect(pageOf(list, { offset: 30, limit: 10 }).sessions).toHaveLength(0);
  });

  it("matches any keyword against the title, the last question, or the member", () => {
    const list = [
      projectSession("s-1", 0, { title: "重复分享返回 409", lastQuestion: "提示怎么写", memberName: "用户C" }),
      projectSession("s-2", 1, { title: "知识库分享", lastQuestion: "重复分享的提示", memberName: "用户D" })
    ];
    expect(pageOf(list, { query: "409" }).sessions.map((session) => session.id)).toEqual(["s-1"]);
    expect(pageOf(list, { query: "重复分享" }).sessions).toHaveLength(2);
    expect(pageOf(list, { query: "用户D" }).sessions.map((session) => session.id)).toEqual(["s-2"]);
    expect(pageOf(list, { query: "无关" }).total).toBe(0);
  });

  it("keeps the member filter separate from the keyword", () => {
    const list = [
      projectSession("s-1", 0, { mine: true }),
      projectSession("s-2", 1, { mine: false })
    ];
    expect(pageOf(list, { member: "me" }).sessions.map((session) => session.id)).toEqual(["s-1"]);
    expect(pageOf(list, { member: "others" }).sessions.map((session) => session.id)).toEqual(["s-2"]);
    expect(pageOf(list, {}).total).toBe(2);
  });

  it("names the local conversation of a member's own Memmy task in the board listing", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const { fetcher } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 2, sessionCount: 0, createdAt: null }] } }),
      "GET /api/collab/projects/p-9/sessions": () => ({
        code: 0,
        data: {
          project: { id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 2, sessionCount: 2, createdAt: null },
          sessions: [
            { id: "id-task-a", projectId: "p-9", projectName: "Memmy 开发", title: "本人的任务", memberName: "林晓", mine: true, source: "memmy", turnCount: 2, lastActiveAt: null },
            { id: "id-cloud-1", projectId: "p-9", projectName: "Memmy 开发", title: "别人的任务", memberName: "陈墨", mine: false, source: "claude_code", turnCount: 2, lastActiveAt: null }
          ]
        }
      })
    });
    const projectsDir = join(root, "projects");
    const svc = service(fetcher, { projectsDir, agentSessionsDir: join(root, "workspace", "sessions") });
    await svc.bindLocalProject("p-9", "local-9");
    // The machine records the session behind every cloud copy: that is how the board opens your own task as a session
    // page.
    const path = join(projectsDir, "p-9", "links.json");
    const links = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({
      ...links,
      sharedSessions: ["task-a"],
      synced: { [sessionKey({ sourceId: "memmy", conversationId: "task-a" })]: { cloudSessionId: "id-task-a", updatedAt: "2026-10-22T05:00:01.000Z", groupId: null, title: "本人的任务" } }
    }), "utf8");

    const page = await svc.listSessions("p-9");
    expect(page.sessions).toMatchObject([
      { id: "id-task-a", conversationId: "task-a" },
      // Other people's tasks have no local session to open, so the cloud copy is read in a read-only panel.
      { id: "id-cloud-1" }
    ]);
    expect(page.sessions[1]!.conversationId).toBeUndefined();
  });

  it("reuses the online project this local project already runs in, instead of creating another", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const project = { id: "p-9f1c2e", name: "灵动锦鲤01", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null };
    const { fetcher, calls } = fakeFetch({
      "POST /api/collab/projects": () => ({ code: 0, data: { project } }),
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [project] } })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects") });

    // First call: the cloud creates it and the binding is written in the same request, so the frontend need not call
    // again.
    const created = await svc.createProject("灵动锦鲤01", undefined, { localProjectId: "local-9" });
    expect(created.project).toMatchObject({ id: "p-9f1c2e", localProjectId: "local-9" });
    expect(calls[0]!.body).toMatchObject({ name: "灵动锦鲤01", localProjectId: "local-9" });
    expect(await svc.localProjectIdFor("p-9f1c2e")).toBe("local-9");

    // Second call: a binding already exists, it is reused and no create request is sent at all.
    calls.length = 0;
    const again = await svc.createProject("灵动锦鲤01", undefined, { localProjectId: "local-9" });
    expect(again.project).toMatchObject({ id: "p-9f1c2e", localProjectId: "local-9" });
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual(["GET /api/collab/projects"]);
  });

  it("keeps one local project bound to one online project", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const { fetcher } = fakeFetch({
      "POST /api/collab/projects": () => ({
        code: 0,
        data: { project: { id: "p-2", name: "灵动锦鲤01", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null } }
      })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects") });

    await svc.bindLocalProject("p-1", "local-9");
    // Rebinding: the old row has to be released, otherwise two projects with the same name hold the same local project.
    await svc.bindLocalProject("p-2", "local-9");
    expect(await svc.localProjectIdFor("p-1")).toBeNull();
    expect(await svc.localProjectIdFor("p-2")).toBe("local-9");
  });

  it("creates a cloud project with a managed working directory when none was chosen", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const { fetcher, calls } = fakeFetch({
      "POST /api/collab/projects": () => ({ code: 0, data: { project: { id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null } } })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects") });

    const created = await svc.createProject("Memmy 开发");

    expect(created.project).toMatchObject({ id: "p-9", localProjectId: null });
    // The folder is named after the project: a task page and the project picker show this name, not an id.
    expect(created.localDirectory).toBe(join(root, "online-projects", "Memmy 开发"));
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual(["POST /api/collab/projects"]);
  });

  it("keeps the project's own name in the managed folder, and disambiguates a duplicate", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    mkdirSync(join(root, "online-projects", "Memmy 开发"), { recursive: true });
    const { fetcher } = fakeFetch({
      "POST /api/collab/projects": () => ({ code: 0, data: { project: { id: "p-9abcdef1", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null } } })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects") });

    // Another project already owns the plain name, so this one is numbered the way a file manager would.
    const created = await svc.createProject("Memmy 开发");
    expect(created.localDirectory).toBe(join(root, "online-projects", "Memmy 开发 2"));
  });

  it("uses the folder the person picked and registers it as the local project", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const chosen = mkdtempSync(join(tmpdir(), "memmy-collab-folder-"));
    roots.push(chosen);
    const { fetcher } = fakeFetch({
      "POST /api/collab/projects": () => ({ code: 0, data: { project: { id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null } } }),
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }] } })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects") });

    const created = await svc.createProject("Memmy 开发", chosen);
    expect(created.localDirectory).toBe(chosen);

    await svc.bindLocalProject("p-9", "local-9");
    expect((await svc.listProjects()).projects[0]).toMatchObject({ id: "p-9", localProjectId: "local-9" });
  });

  it("clears the links of a project the cloud no longer lists, so a member removed by the owner can remove it", async () => {
    // Being removed by the owner, stopping the share on another computer, or an interrupted unshare leaves this
    // computer pointing at a project the cloud no longer has. The sidebar then shows the local project as a plain
    // one; without clearing the leftover, the removal guard reads it and refuses, naming a "stop sharing" entry the
    // interface does not show.
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-"));
    roots.push(root);
    const projectsDir = join(root, "projects");
    mkdirSync(join(projectsDir, "p-9"), { recursive: true });
    const linksPath = join(projectsDir, "p-9", "links.json");
    writeFileSync(linksPath, JSON.stringify({
      projectId: "p-9",
      accountId: "u-b",
      localProjectId: "local-9",
      sharedSessions: [],
      removedSessions: [],
      workingDirectory: "/tmp/local-9",
      directoryChosen: true,
      groups: [],
      sessions: [],
      synced: {}
    }), "utf8");

    const { fetcher } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [] } })
    });
    const svc = service(fetcher, { projectsDir });

    expect(await svc.listProjects()).toEqual({ projects: [] });
    const cleared = JSON.parse(readFileSync(linksPath, "utf8")) as Record<string, unknown>;
    expect(cleared.localProjectId).toBeNull();
    expect(cleared.sessions).toEqual([]);
    // The folder stays remembered, so rejoining the same project runs there again.
    expect(cleared.workingDirectory).toBe("/tmp/local-9");
  });

  it("keeps the links of a project the cloud still lists", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-"));
    roots.push(root);
    const projectsDir = join(root, "projects");
    mkdirSync(join(projectsDir, "p-9"), { recursive: true });
    const linksPath = join(projectsDir, "p-9", "links.json");
    writeFileSync(linksPath, JSON.stringify({
      projectId: "p-9",
      accountId: "u-b",
      localProjectId: "local-9",
      sharedSessions: [],
      removedSessions: [],
      workingDirectory: "/tmp/local-9",
      directoryChosen: true,
      groups: [],
      sessions: [],
      synced: {}
    }), "utf8");

    const { fetcher } = fakeFetch({
      "GET /api/collab/projects": () => ({
        code: 0,
        data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "member", memberCount: 2, sessionCount: 0, createdAt: null }] }
      })
    });
    const svc = service(fetcher, { projectsDir });

    expect((await svc.listProjects()).projects[0]).toMatchObject({ id: "p-9", localProjectId: "local-9" });
    const kept = JSON.parse(readFileSync(linksPath, "utf8")) as Record<string, unknown>;
    expect(kept.localProjectId).toBe("local-9");
  });

  it("passes pending applications through, and leaves them out when the cloud does not know them", async () => {
    const { fetcher } = fakeFetch({
      "GET /api/collab/projects": () => ({
        code: 0,
        data: {
          projects: [],
          applications: [{ projectId: "p-9", projectName: "Memmy 开发", createdAt: "2026-10-26T12:00:00.000Z" }]
        }
      })
    });
    const listed = await service(fetcher).listProjects();
    expect(listed.applications).toEqual([
      { projectId: "p-9", projectName: "Memmy 开发", createdAt: "2026-10-26T12:00:00.000Z" }
    ]);

    const { fetcher: older } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [] } })
    });
    expect(await service(older).listProjects()).toEqual({ projects: [] });
  });

  it("tells the desktop apart when the account already owns as many projects as allowed", async () => {
    const { fetcher } = fakeFetch({
      "POST /api/collab/projects": () => new Response(JSON.stringify({
        code: 41004,
        message: "每人最多创建 5 个在线项目，停止共享后可再创建",
        data: null
      }), { status: 409 })
    });
    // The quota limit is not a service failure: the desktop keeps the project local and explains why, instead of
    // saying "try again later".
    await expect(service(fetcher).createProject("第六个")).rejects.toMatchObject({
      code: "collab_quota_exceeded",
      message: "每人最多创建 5 个在线项目，停止共享后可再创建"
    });
  });

  it("passes the owned-project limit through, so the dialog need not hardcode it", async () => {
    const { fetcher } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [], applications: [], decisions: [], maxOwnedProjects: 5 } })
    });
    expect(await service(fetcher).listProjects()).toMatchObject({ maxOwnedProjects: 5 });
  });

  it("passes reviewed applications through, and drops statuses it cannot read", async () => {
    const { fetcher } = fakeFetch({
      "GET /api/collab/projects": () => ({
        code: 0,
        data: {
          projects: [],
          applications: [],
          decisions: [
            { projectId: "p-9", projectName: "Memmy 开发", status: "approved", decidedAt: "2026-10-29T03:00:00.000Z" },
            { projectId: "p-8", projectName: "旧项目", status: "rejected", decidedAt: null },
            // An old cloud or a future third state: anything unrecognised is not treated as a result, so the desktop
            // shows no wrong message.
            { projectId: "p-7", projectName: "未知", status: "pending", decidedAt: null }
          ]
        }
      })
    });
    expect((await service(fetcher).listProjects()).decisions).toEqual([
      { projectId: "p-9", projectName: "Memmy 开发", status: "approved", decidedAt: "2026-10-29T03:00:00.000Z" },
      { projectId: "p-8", projectName: "旧项目", status: "rejected", decidedAt: null }
    ]);
  });

  it("uploads a bound project's own Memmy task once the person shares it, and nothing else", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    writeMemmyTask(agentSessions, "task-1", "local-9", "部署记录", [
      { role: "user", content: "帮我看下部署", timestamp: "2026-10-22T03:00:00.000Z" },
      { role: "tool", name: "read_file", timestamp: "2026-10-22T03:00:01.000Z" },
      { role: "assistant", content: "已确认可以部署。", timestamp: "2026-10-22T03:00:02.000Z" }
    ]);
    writeMemmyTask(agentSessions, "task-2", "local-other", "别的项目", [
      { role: "user", content: "别的项目的问题", timestamp: "2026-10-22T03:00:00.000Z" }
    ]);
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }] } }),
      "PUT /api/collab/projects/p-9/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      }
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });

    await svc.bindLocalProject("p-9", "local-9");
    calls.length = 0;
    // A new task stays local by default: nothing is uploaded before sharing is turned on.
    expect(await svc.syncLinkedSessions()).toEqual({ uploaded: 0, removed: 0, failed: 0 });

    expect(await svc.setTaskSharing("p-9", "task-1", true)).toMatchObject({ shared: true, started: 1 });
    await waitForUploads(svc, "p-9");

    const upload = calls.find((call) => call.method === "PUT")!.body as { sessions: Array<{ source: string; title: string; turns: Array<{ question: string; reply: string; steps: string[] }> }> };
    expect(upload.sessions[0]).toMatchObject({ source: "memmy", title: "部署记录" });
    expect(upload.sessions[0]!.turns).toEqual([
      { question: "帮我看下部署", reply: "已确认可以部署。", steps: ["read_file"], startedAt: "2026-10-22T03:00:00.000Z" }
    ]);
  });

  it("shares a new task whose session file appears after listing the project's tasks", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    const { fetcher, calls } = fakeFetch({
      "PUT /api/collab/projects/p-9/sessions": () => ({ code: 0, data: { sessions: [{ id: "id-task-1" }] } })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });
    await svc.bindLocalProject("p-9", "local-9");
    sessionListing.directory = agentSessions;
    sessionListing.afterRead = () => writeMemmyTask(agentSessions, "task-1", "local-9", "新任务", [
      { role: "user", content: "首条消息", timestamp: "2026-10-22T05:00:00.000Z" }
    ]);

    expect(await svc.setTaskSharing("p-9", "task-1", true)).toMatchObject({ shared: true, started: 1 });
    expect(sessionListing.afterRead).toBeNull();
    await waitForUploads(svc, "p-9");
    expect(uploadedIds(calls)).toEqual(["task-1"]);
    expect(await svc.getTaskSharing("p-9", "task-1")).toEqual({ shared: true, synced: true });

    writeMemmyTask(agentSessions, "task-1", "other-project", "已移走的任务", [
      { role: "user", content: "不再同步", timestamp: "2026-10-22T05:01:00.000Z" }
    ]);
    expect(await svc.getTaskSharing("p-9", "task-1")).toEqual({ shared: false, synced: false });
    await svc.syncLinkedSessions();
    sessionListing.afterRead = () => writeMemmyTask(agentSessions, "task-2", "other-project", "其他项目的任务", []);
    await expect(svc.setTaskSharing("p-9", "task-2", true)).rejects.toMatchObject({ code: "not_found" });
    expect(sessionListing.afterRead).toBeNull();
    expect(await svc.getTaskSharing("p-9", "task-2")).toEqual({ shared: false, synced: false });
    expect(uploadedIds(calls)).toEqual(["task-1"]);
  });

  it("syncs a saved share once the first message is written, without other agent access", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    const project = { id: "p-9", name: "测试项目" };
    const boardSessions: Array<typeof cloudSession> = [];
    const { fetcher, calls } = fakeFetch({
      "PUT /api/collab/projects/p-9/sessions": () => {
        boardSessions.push({ ...cloudSession, id: "id-task-1", projectId: "p-9", source: "memmy", title: "新任务" });
        return { code: 0, data: { sessions: boardSessions } };
      },
      "GET /api/collab/projects/p-9/sessions": () => ({ code: 0, data: { project, sessions: boardSessions } })
    });
    const svc = service(fetcher, {
      projectsDir: join(root, "projects"), agentSessionsDir: agentSessions,
      agentAccess: async () => ({ granted: false, disabledAgents: [] })
    });
    await svc.bindLocalProject("p-9", "local-9");

    expect(await svc.setTaskSharing("p-9", "task-1", true)).toEqual({ shared: true, synced: false, started: 0 });
    expect(uploadedIds(calls)).toEqual([]);
    expect((await svc.listSessions("p-9")).sessions).toEqual([]);
    writeMemmyTask(agentSessions, "task-1", "local-9", "新任务", [
      { role: "user", content: "首条消息", timestamp: "2026-10-22T05:00:00.000Z" }
    ]);

    expect(await svc.syncProjectTasks("p-9")).toEqual({ uploaded: 1, removed: 0, failed: 0 });
    expect(uploadedIds(calls)).toEqual(["task-1"]);
    expect(await svc.getTaskSharing("p-9", "task-1")).toEqual({ shared: true, synced: true });
    expect((await svc.listSessions("p-9")).sessions).toMatchObject([{ id: "id-task-1", title: "新任务" }]);
    expect(calls.some((call) => call.url.includes("/agent-sessions/"))).toBe(false);
  });

  it("titles a task without a generated title by its first question, not by the latest one", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    // When title generation failed there is no title in the metadata: the board uses the first question as the title
    // and
    // counts only the latest one as a summary.
    writeMemmyTask(agentSessions, "task-1", "local-9", "", [
      { role: "user", content: "帮我看下部署", timestamp: "2026-10-22T03:00:00.000Z" },
      { role: "assistant", content: "已确认可以部署。", timestamp: "2026-10-22T03:00:01.000Z" },
      { role: "user", content: "<timestamp>Friday, Oct 30, 2026</timestamp> <system_notification>任务已完成</system_notification>", timestamp: "2026-10-22T03:00:02.000Z" },
      { role: "user", content: "说错了，是这个项目", timestamp: "2026-10-22T03:00:03.000Z" }
    ]);
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }] } }),
      "PUT /api/collab/projects/p-9/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      }
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });

    await svc.bindLocalProject("p-9", "local-9");
    calls.length = 0;
    await svc.setTaskSharing("p-9", "task-1", true);
    await waitForUploads(svc, "p-9");

    expect(uploadedTitles(calls)).toEqual(["帮我看下部署"]);
  });

  it("syncs one project's tasks when a board asks for that project only", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    for (const [taskId, projectId] of [["task-a", "local-9"], ["task-b", "local-8"]] as const) {
      writeMemmyTask(agentSessions, taskId, projectId, `${projectId} 的会话`, [
        { role: "user", content: "问题", timestamp: "2026-10-22T05:00:00.000Z" },
        { role: "assistant", content: "回答", timestamp: "2026-10-22T05:00:01.000Z" }
      ]);
    }
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({
        code: 0,
        data: {
          projects: [
            { id: "p-9", name: "项目 9", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null },
            { id: "p-8", name: "项目 8", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }
          ]
        }
      }),
      "PUT /api/collab/projects/p-9/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      },
      "PUT /api/collab/projects/p-8/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      }
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });
    await svc.bindLocalProject("p-9", "local-9");
    await svc.bindLocalProject("p-8", "local-8");
    setSharedSessions(join(root, "projects"), "p-9", ["task-a"]);
    setSharedSessions(join(root, "projects"), "p-8", ["task-b"]);
    calls.length = 0;

    // Opening one board must not spend time (or uploads) on the other project.
    expect(await svc.syncProjectTasks("p-9")).toEqual({ uploaded: 1, removed: 0, failed: 0 });
    expect(calls.filter((call) => call.method === "PUT").map((call) => new URL(call.url).pathname))
      .toEqual(["/api/collab/projects/p-9/sessions"]);
  });

  it("lists the project's Memmy sessions and uploads only the ones the person picked", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    writeMemmyTask(agentSessions, "task-a", "local-9", "要分享的会话", [
      { role: "user", content: "这条要分享", timestamp: "2026-10-22T05:00:00.000Z" },
      { role: "assistant", content: "好", timestamp: "2026-10-22T05:00:01.000Z" }
    ]);
    writeMemmyTask(agentSessions, "task-b", "local-9", "只留本机的会话", [
      { role: "user", content: "这条不上传", timestamp: "2026-10-22T04:00:00.000Z" },
      { role: "assistant", content: "好", timestamp: "2026-10-22T04:00:01.000Z" }
    ]);
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }] } }),
      "PUT /api/collab/projects/p-9/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      },
      "DELETE /api/collab/projects/p-9/sessions/id-task-a": () => ({ code: 0, data: null }),
      "DELETE /api/collab/projects/p-9/sessions/id-task-b": () => ({ code: 0, data: null })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });

    await svc.bindLocalProject("p-9", "local-9");
    // New tasks are not shared by default: before anything is ticked, both stay local.
    expect((await svc.listProjectTasks("p-9")).tasks).toMatchObject([
      { conversationId: "task-a", title: "要分享的会话", included: false, synced: false },
      { conversationId: "task-b", title: "只留本机的会话", included: false, synced: false }
    ]);

    calls.length = 0;
    const saved = await svc.saveProjectTasks("p-9", ["task-a"]);
    expect(saved).toMatchObject({ removed: 0, failed: 0, started: 1 });
    await waitForUploads(svc, "p-9");

    expect(uploadedIds(calls)).toEqual(["task-a"]);
    expect((await svc.listProjectTasks("p-9")).tasks).toMatchObject([
      { conversationId: "task-a", included: true, synced: true },
      { conversationId: "task-b", included: false, synced: false }
    ]);

    // Unchecking an uploaded session takes it out of the project, so members stop seeing it.
    calls.length = 0;
    const narrowed = await svc.saveProjectTasks("p-9", []);
    expect(narrowed).toMatchObject({ removed: 1 });
    expect(calls.some((call) => call.method === "DELETE" && call.url.endsWith("/sessions/id-task-a"))).toBe(true);
    expect((await svc.listProjectTasks("p-9")).tasks.every((task) => !task.included)).toBe(true);
  });

  it("shares information without a board upload and removes only the full copy on downgrade", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-task-mode-"));
    roots.push(root);
    const agentSessionsDir = join(root, "sessions");
    mkdirSync(agentSessionsDir);
    const options = { agentSessionsDir, projectsDir: join(root, "projects") };
    let fail = true;
    const { fetcher, calls } = fakeFetch({
      "PUT /api/collab/projects/p-9/sessions": () => ({ code: 0, data: { sessions: [{ id: "cloud-a" }] } }),
      "DELETE /api/collab/projects/p-9/sessions/cloud-a": () => fail
        ? { code: 503, message: "offline" } : { code: 0, data: null },
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Team", memberCount: 3 }] } })
    });
    let svc = service(fetcher, options);
    await svc.bindLocalProject("p-9", "local-9");
    calls.length = 0;
    await svc.saveProjectTasks("p-9", [], "project_info");
    svc = service(fetcher, options);
    expect((await svc.listProjectTasks("p-9")).defaultTaskMode).toBe("project_info");
    expect(await svc.setTaskSharing("p-9", "a", true)).toMatchObject({
      shared: false, shareMode: "project_info", synced: false, started: 0
    });
    writeMemmyTask(agentSessionsDir, "a", "local-9", "示例", [
      { role: "user", content: "原文", timestamp: "2026-10-22T05:00:00.000Z" }
    ]);
    expect(await svc.syncProjectTasks("p-9")).toMatchObject({ uploaded: 0 });
    expect(calls).toEqual([]);
    expect((await svc.shareCurrentTask({ conversationId: "a", shared: true })).text).toContain("追溯来源");
    await svc.saveProjectTasks("p-9", ["a"], "full_task");
    await waitForUploads(svc, "p-9");
    expect(uploadedIds(calls)).toEqual(["a"]);
    await expect(svc.saveProjectTasks("p-9", ["a"], "project_info")).rejects.toThrow("offline");
    expect(await svc.getTaskSharing("p-9", "a")).toMatchObject({ shared: true, synced: true });
    fail = false;
    expect(await svc.saveProjectTasks("p-9", ["a"], "project_info")).toMatchObject({ removed: 1 });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: expect.stringMatching(/sessions\/cloud-a$/) });
    expect(await svc.getTaskSharing("p-9", "a")).toEqual({ shared: false, synced: false, shareMode: "project_info" });
    const links = JSON.parse(readFileSync(join(root, "projects", "p-9", "links.json"), "utf8"));
    expect(links.sharedSessions).toEqual([]);
    expect(links.synced).toEqual({});
    calls.length = 0;
    await svc.saveProjectTasks("p-9", [], "project_info");
    expect(await svc.getTaskSharing("p-9", "a")).toEqual({ shared: false, synced: false });
    expect((await svc.setTaskSharing("p-9", "a", true)).shareMode).toBe("project_info");
    expect(calls).toEqual([]);
  });

  it("waits for an in-flight upload before withdrawing its board copy", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-in-flight-"));
    roots.push(root);
    const agentSessionsDir = join(root, "sessions");
    mkdirSync(agentSessionsDir);
    writeMemmyTask(agentSessionsDir, "a", "local-9", "示例", [
      { role: "user", content: "原文", timestamp: "2026-10-22T05:00:00.000Z" }
    ]);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const { fetcher, calls } = fakeFetch({
      "PUT /api/collab/projects/p-9/sessions": async () => {
        await pending;
        return { code: 0, data: { sessions: [{ id: "cloud-a" }] } };
      },
      "DELETE /api/collab/projects/p-9/sessions/cloud-a": () => ({ code: 0, data: null })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir });
    await svc.bindLocalProject("p-9", "local-9");
    await svc.setTaskSharing("p-9", "a", true);
    await vi.waitFor(() => expect(uploadedIds(calls)).toEqual(["a"]));
    const change = svc.setTaskSharing("p-9", "a", true, "project_info");
    release();
    expect(await change).toMatchObject({ shared: false, shareMode: "project_info", synced: false });
    expect(calls.at(-1)?.method).toBe("DELETE");
    expect(await svc.syncProjectTasks("p-9")).toMatchObject({ uploaded: 0 });
  });

  it("leaves archived tasks out of the sync picker and keeps their sharing untouched", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    for (const id of ["task-a", "task-b"] as const) {
      writeMemmyTask(agentSessions, id, "local-9", `${id} 的原名字`, [
        { role: "user", content: "问题", timestamp: "2026-10-22T05:00:00.000Z" },
        { role: "assistant", content: "回答", timestamp: "2026-10-22T05:00:01.000Z" }
      ]);
    }
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 2, sessionCount: 0, createdAt: null }] } }),
      "PUT /api/collab/projects/p-9/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      },
      "DELETE /api/collab/projects/p-9/sessions/id-task-a": () => ({ code: 0, data: null }),
      "DELETE /api/collab/projects/p-9/sessions/id-task-b": () => ({ code: 0, data: null })
    });
    const sidebarStatePath = join(root, "webui", "sidebar-state.json");
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions, sidebarStatePath });
    await svc.bindLocalProject("p-9", "local-9");

    // Share both and confirm they are in the project before archiving.
    await svc.saveProjectTasks("p-9", ["task-a", "task-b"]);
    await waitForUploads(svc, "p-9");
    expect(uploadedIds(calls).sort()).toEqual(["task-a", "task-b"]);

    // The sidebar archives task-b and renames task-a.
    mkdirSync(join(root, "webui"), { recursive: true });
    writeFileSync(sidebarStatePath, JSON.stringify({
      schema_version: 1,
      pinned_keys: [],
      archived_keys: ["websocket:task-b"],
      title_overrides: { "websocket:task-a": "侧栏里的新名字" },
      tags_by_key: {},
      collapsed_groups: {},
      view: { density: "comfortable", show_previews: false, show_timestamps: false, show_archived: false, show_project_archived: false, sort: "updated_desc" },
      updated_at: null
    }), "utf8");

    // The dialog lists only what the sidebar can see; the archived one is still returned (project statistics count it)
    // but flagged archived, with the sidebar's title.
    const listed = (await svc.listProjectTasks("p-9")).tasks;
    const byId = new Map(listed.map((task) => [task.conversationId, task]));
    expect(byId.get("task-a")).toMatchObject({ title: "侧栏里的新名字", included: true, synced: true, archived: false });
    expect(byId.get("task-b")).toMatchObject({ included: true, synced: true, archived: true });

    // Hiding task-b while saving does not un-share it: the cloud copy is not deleted and the share state stays as it
    // was.
    calls.length = 0;
    await svc.saveProjectTasks("p-9", ["task-a"]);
    await waitForUploads(svc, "p-9");
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([]);
    expect(await svc.getTaskSharing("p-9", "task-b")).toEqual({ shared: true, synced: true });

    // After unarchiving it is back in the sidebar batch and still ticked.
    writeFileSync(sidebarStatePath, JSON.stringify({ archived_keys: [] }), "utf8");
    const afterUnarchive = (await svc.listProjectTasks("p-9")).tasks;
    expect(afterUnarchive.map((task) => task.conversationId).sort()).toEqual(["task-a", "task-b"]);
    expect(afterUnarchive.find((task) => task.conversationId === "task-b"))
      .toMatchObject({ included: true, synced: true, archived: false });

    // A corrupt index file only means nothing is archived; listing tasks is unaffected.
    writeFileSync(sidebarStatePath, "not json", "utf8");
    expect((await svc.listProjectTasks("p-9")).tasks).toHaveLength(2);
    expect((await svc.listProjectTasks("p-9")).tasks.every((task) => task.archived === false)).toBe(true);
  });

  it("keeps an assist result out of a shared task: only the two sides of the assist may see it", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    writeMemmyTask(agentSessions, "task-a", "local-9", "查分享 409", [
      { role: "user", content: "请王雨看一下她那边的日志", timestamp: "2026-10-22T05:00:00.000Z" },
      { role: "assistant", content: "已请王雨协助。", timestamp: "2026-10-22T05:00:01.000Z" },
      { role: "user", content: "<memmy_assist_result request=\"r1\" from=\"王雨\" status=\"done\">\n结果：\n王雨电脑上的日志全文\n</memmy_assist_result>", timestamp: "2026-10-22T05:05:00.000Z" },
      { role: "assistant", content: "王雨那边是重复请求导致的 409。", timestamp: "2026-10-22T05:05:01.000Z" }
    ]);
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 2, sessionCount: 0, createdAt: null }] } }),
      "PUT /api/collab/projects/p-9/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      }
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });
    await svc.bindLocalProject("p-9", "local-9");

    await svc.setTaskSharing("p-9", "task-a", true);
    await waitForUploads(svc, "p-9");

    const body = JSON.stringify(calls.find((call) => call.method === "PUT")!.body);
    expect(body).not.toContain("王雨电脑上的日志全文");
    expect(body).not.toContain("memmy_assist_result");
    // This round's question is a normal sentence (who is asked, what to look up), not a note explaining visibility:
    // the board uses it as a preview.
    expect(body).toContain("请王雨协助");
    // The requester's own analysis is shared as usual.
    expect(body).toContain("王雨那边是重复请求导致的 409。");
  });

  it("shares one task on demand and stops sharing it, deleting the cloud copy", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    for (const id of ["task-a", "task-b"] as const) {
      writeMemmyTask(agentSessions, id, "local-9", `${id} 的会话`, [
        { role: "user", content: "问题", timestamp: "2026-10-22T05:00:00.000Z" },
        { role: "assistant", content: "回答", timestamp: "2026-10-22T05:00:01.000Z" }
      ]);
    }
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 2, sessionCount: 0, createdAt: null }] } }),
      "PUT /api/collab/projects/p-9/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      },
      "DELETE /api/collab/projects/p-9/sessions/id-task-a": () => ({ code: 0, data: null })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });
    await svc.bindLocalProject("p-9", "local-9");

    expect(await svc.getTaskSharing("p-9", "task-a")).toEqual({ shared: false, synced: false });
    expect(await svc.setTaskSharing("p-9", "task-a", true)).toMatchObject({ shared: true, started: 1 });
    await waitForUploads(svc, "p-9");
    expect(uploadedIds(calls)).toEqual(["task-a"]);
    expect(await svc.getTaskSharing("p-9", "task-a")).toEqual({ shared: true, synced: true });
    // The other task is not shared and stays local.
    expect((await svc.listProjectTasks("p-9")).tasks).toMatchObject([
      { conversationId: "task-a", included: true, synced: true },
      { conversationId: "task-b", included: false, synced: false }
    ]);

    calls.length = 0;
    expect(await svc.setTaskSharing("p-9", "task-a", false)).toMatchObject({ shared: false, synced: false });
    expect(calls.some((call) => call.method === "DELETE" && call.url.endsWith("/sessions/id-task-a"))).toBe(true);
    // After un-sharing, the next sync does not upload it again as a shared task.
    calls.length = 0;
    expect(await svc.syncProjectTasks("p-9")).toEqual({ uploaded: 0, removed: 0, failed: 0 });
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
  });

  it("keeps a task uploaded before the shared list existed shared", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    writeMemmyTask(agentSessions, "task-a", "local-9", "旧版本传过的会话", [
      { role: "user", content: "问题", timestamp: "2026-10-22T05:00:00.000Z" },
      { role: "assistant", content: "回答", timestamp: "2026-10-22T05:00:01.000Z" }
    ]);
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }] } })
    });
    const projectsDir = join(root, "projects");
    const svc = service(fetcher, { projectsDir, agentSessionsDir: agentSessions });
    await svc.bindLocalProject("p-9", "local-9");
    // Tasks uploaded before this version do not appear on the list, but the cloud already has a copy: they count as
    // shared and need no new tick.
    const path = join(projectsDir, "p-9", "links.json");
    const links = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({
      ...links,
      sharedSessions: [],
      synced: { [sessionKey({ sourceId: "memmy", conversationId: "task-a" })]: { cloudSessionId: "id-task-a", updatedAt: "2026-10-22T05:00:01.000Z", groupId: null, title: "旧版本传过的会话" } }
    }), "utf8");

    expect(await svc.getTaskSharing("p-9", "task-a")).toEqual({ shared: true, synced: true });
    expect((await svc.listProjectTasks("p-9")).tasks).toMatchObject([{ conversationId: "task-a", included: true, synced: true }]);
    calls.length = 0;
    expect(await svc.syncProjectTasks("p-9")).toEqual({ uploaded: 0, removed: 0, failed: 0 });
  });

  it("shares the running task from inside it, the way the agent command does", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    writeMemmyTask(agentSessions, "task-a", "local-9", "这段对话", [
      { role: "user", content: "问题", timestamp: "2026-10-22T05:00:00.000Z" },
      { role: "assistant", content: "回答", timestamp: "2026-10-22T05:00:01.000Z" }
    ]);
    writeMemmyTask(agentSessions, "task-other", "local-other", "别的项目", [
      { role: "user", content: "问题", timestamp: "2026-10-22T05:00:00.000Z" }
    ]);
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 3, sessionCount: 0, createdAt: null }] } }),
      "PUT /api/collab/projects/p-9/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      },
      "DELETE /api/collab/projects/p-9/sessions/id-task-a": () => ({ code: 0, data: null })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });
    await svc.bindLocalProject("p-9", "local-9");

    const shared = await svc.shareCurrentTask({ conversationId: "task-a", shared: true });
    expect(shared.text).toContain("已把当前任务「这段对话」共享给协作项目「Memmy 开发」");
    expect(shared.text).toContain("3 位成员");
    await waitForUploads(svc, "p-9");
    expect(uploadedIds(calls)).toEqual(["task-a"]);

    // Calling it again repeats neither the operation nor the upload.
    calls.length = 0;
    expect((await svc.shareCurrentTask({ conversationId: "task-a", shared: true })).text).toContain("已经在协作项目「Memmy 开发」中共享");
    expect(calls.filter((call) => call.method === "PUT")).toEqual([]);

    expect((await svc.shareCurrentTask({ conversationId: "task-a", shared: false })).text).toContain("已停止共享当前任务");
    // "Join the project" in Memmy means sharing this task: session add with a memmy identity takes the same path.
    expect((await svc.addCurrentSession({ sourceId: "memmy", conversationId: "task-a" })).text)
      .toContain("已把当前任务「这段对话」共享给协作项目「Memmy 开发」");
    await waitForUploads(svc, "p-9");
    // A task that belongs to no collaboration project gets the reason spelled out and is not moved into another
    // project.
    expect((await svc.shareCurrentTask({ conversationId: "task-other", shared: true })).text).toContain("还没有开启协作共享");
  });

  it("syncs a board opening from Memmy tasks alone, without asking the Memory service", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    writeMemmyTask(agentSessions, "task-9", "local-9", "只看任务", [
      { role: "user", content: "只同步任务", timestamp: "2026-10-22T04:00:00.000Z" },
      { role: "assistant", content: "好", timestamp: "2026-10-22T04:00:01.000Z" }
    ]);
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }] } }),
      "PUT /api/collab/projects/p-9/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      }
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });

    await svc.bindLocalProject("p-9", "local-9");
    setSharedSessions(join(root, "projects"), "p-9", ["task-9"]);
    calls.length = 0;
    expect(await svc.syncProjectTasks()).toEqual({ uploaded: 1, removed: 0, failed: 0 });
    expect(calls.some((call) => call.url.includes("/agent-sessions/"))).toBe(false);
  });

  it("saves the next selection without waiting for the upload already running", async () => {
    const local: LocalAgentSession[] = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("codex", "c1", null, "2026-10-22T01:00:00.000Z")
    ];
    // A slow upload of the first group must not hold up the second save.
    const routes = {
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read": async (call: Call) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const body = call.body as { conversationId: string };
        return { session: { title: `会话 ${body.conversationId}`, updatedAt: "2026-10-22T01:00:00.000Z", turns: [] } };
      },
      "PUT /api/collab/projects/p-1/sessions": (call: Call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      }
    } as Record<string, (call: Call) => unknown>;
    const { fetcher } = fakeFetch(routes);
    const svc = service(fetcher);

    await svc.saveLinks("p-1", { groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }], sessions: [] });
    // The first upload is still running; the second save returns straight away.
    const startedAt = Date.now();
    const second = await svc.saveLinks("p-1", {
      groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }],
      sessions: [{ sourceId: "codex", conversationId: "c1" }]
    });
    expect(Date.now() - startedAt).toBeLessThan(35);
    expect(second.removed).toBe(0);

    await waitForUploads(svc, "p-1");
    expect((await svc.getLinks("p-1")).sessions).toEqual([{ sourceId: "codex", conversationId: "c1" }]);
  });

  it("reads each agent's sessions in one batch instead of one read per session", async () => {
    const local: LocalAgentSession[] = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("claude_code", "a2", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("claude_code", "gone", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("codex", "c1", "/repo", "2026-10-22T01:00:00.000Z")
    ];
    const { fetcher, calls } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read-many": (call) => {
        const body = call.body as { sourceId: string; conversationIds: string[] };
        const found = body.conversationIds.filter((id) => id !== "gone");
        return {
          sessions: found.map((id) => ({ conversationId: id, title: `会话 ${id}`, updatedAt: "2026-10-22T01:00:00.000Z", turns: [{ question: `问 ${id}`, reply: "答", steps: [], startedAt: "2026-10-22T01:00:00.000Z" }] })),
          missing: body.conversationIds.filter((id) => id === "gone")
        };
      },
      "PUT /api/collab/projects/p-1/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      }
    });
    const svc = service(fetcher);

    await svc.saveLinks("p-1", { groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }, { sourceId: "codex", groupId: "/repo", excluded: [] }], sessions: [] });
    await waitForUploads(svc, "p-1");

    const batches = calls.filter((call) => call.url.endsWith("/read-many")).map((call) => call.body as { sourceId: string; conversationIds: string[] });
    expect(batches.map((batch) => [batch.sourceId, [...batch.conversationIds].sort()])).toEqual(expect.arrayContaining([
      ["claude_code", ["a1", "a2", "gone"]],
      ["codex", ["c1"]]
    ]));
    expect(batches).toHaveLength(2);
    // A session the agent no longer has is not read again on its own.
    expect(calls.some((call) => call.url.endsWith("/agent-sessions/read"))).toBe(false);
    const uploaded = calls.filter((call) => call.method === "PUT").map((call) => (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!.sourceSessionId);
    expect(uploaded.sort()).toEqual(["a1", "a2", "c1"]);
    expect(await svc.getSyncProgress("p-1")).toMatchObject({ completed: 4, failed: 1 });
  });

  it("uploades a session that only survives in an archive, reading it through the batch", async () => {
    const local: LocalAgentSession[] = [
      localSession("codex", "live", "/repo", "2026-10-22T01:00:00.000Z"),
      // Codex compressed the old session into an archive: whole-group linking counts it in, and the backend
      // decompresses the body.
      { ...localSession("codex", "archived", "/repo", "2026-10-21T01:00:00.000Z"), archived: true }
    ];
    const { fetcher, calls } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read-many": (call) => {
        const body = call.body as { conversationIds: string[] };
        return {
          sessions: body.conversationIds.map((id) => ({ conversationId: id, title: `会话 ${id}`, updatedAt: "2026-10-22T01:00:00.000Z", turns: [] })),
          missing: []
        };
      },
      "PUT /api/collab/projects/p-1/sessions": (call) => {
        const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
        return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
      }
    });
    const svc = service(fetcher);

    await svc.saveLinks("p-1", { groups: [{ sourceId: "codex", groupId: "/repo", excluded: [] }], sessions: [] });
    await waitForUploads(svc, "p-1");

    const uploaded = calls.filter((call) => call.method === "PUT").map((call) => (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!.sourceSessionId);
    expect(uploaded.sort()).toEqual(["archived", "live"]);
    // A successful decompression is not a failure, and it must not be retried on every sync.
    expect(await svc.getSyncProgress("p-1")).toMatchObject({ failed: 0 });
  });

  it("uploads a linked group and a session linked later", async () => {
    const local = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z"),
      localSession("codex", "c1", null, "2026-10-22T01:00:00.000Z")
    ];
    const { fetcher, calls } = linkFetch(local);
    const svc = service(fetcher);
    const group = { sourceId: "claude_code", groupId: "/repo", excluded: [] };

    await svc.saveLinks("p-1", { groups: [group], sessions: [] });
    await waitForUploads(svc, "p-1");
    await svc.saveLinks("p-1", { groups: [group], sessions: [{ sourceId: "codex", conversationId: "c1" }] });
    await waitForUploads(svc, "p-1");

    const uploads = calls.filter((call) => call.method === "PUT").map((call) => (call.body as { sessions: Array<Record<string, unknown>> }).sessions[0]!);
    expect(uploads.map((upload) => upload.sourceSessionId)).toEqual(["a1", "c1"]);
    // The upload carries the session itself and nothing about when it joined the project.
    expect(Object.keys(uploads[0]!).sort()).toEqual(["lastActiveAt", "source", "sourceSessionId", "title", "turns"]);
  });

  it("offers @ candidates from one project only, never across projects", async () => {
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects/p-1/sessions": () => ({
        code: 0,
        data: {
          project: { id: "p-1", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 2, createdAt: null },
          sessions: [
            { id: "s-1", projectId: "p-1", projectName: "Memmy 开发", title: "重复分享返回 409", memberName: "用户C", mine: false, lastActiveAt: "2026-10-22T05:00:00.000Z" },
            { id: "s-2", projectId: "p-1", projectName: "Memmy 开发", title: "知识库分享", memberName: "我", mine: true, lastActiveAt: "2026-10-22T04:00:00.000Z" }
          ],
          total: 2
        }
      })
    });
    const svc = service(fetcher);

    const candidates = await svc.candidateSessions("p-1", { limit: 5 });
    expect(candidates.sessions.map((session) => session.id)).toEqual(["s-1", "s-2"]);
    // Only the project's own sessions endpoint is read: there is no cross-project search.
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/collab/projects/p-1/sessions"]);
  });

  it("renames a shared project in the cloud and keeps its binding", async () => {
    const { fetcher, calls } = fakeFetch({
      "PATCH /api/collab/projects/p-1": () => ({
        code: 0,
        data: {
          project: { id: "p-1", name: "新名字", role: "owner", memberCount: 2, sessionCount: 0, createdAt: null },
          joinMode: "approval"
        }
      })
    });
    const svc = service(fetcher);
    await svc.bindLocalProject("p-1", "local-9");
    calls.length = 0;

    const renamed = await svc.renameProject("p-1", "  新名字  ");

    // The name travels trimmed, and the binding stays so the board keeps its local project.
    expect((calls[0]?.body as { name: string }).name).toBe("新名字");
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual(["PATCH /api/collab/projects/p-1"]);
    expect(renamed.project).toMatchObject({ id: "p-1", name: "新名字", localProjectId: "local-9" });
  });

  it("rejects an empty project name before reaching the cloud", async () => {
    const { fetcher, calls } = fakeFetch({});
    const svc = service(fetcher);

    await expect(svc.renameProject("p-1", "   ")).rejects.toThrow("请填写项目名称");
    expect(calls).toHaveLength(0);
  });

  it("deletes the cloud project and keeps the local project usable", async () => {
    const local: LocalAgentSession[] = [localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z")];
    const deleted: string[] = [];
    const { fetcher } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read": () => ({ session: { title: "会话", updatedAt: "2026-10-22T01:00:00.000Z", turns: [] } }),
      "PUT /api/collab/projects/p-1/sessions": () => ({ code: 0, data: { sessions: [{ id: "id-a1" }] } }),
      "DELETE /api/collab/projects/p-1": () => {
        deleted.push("p-1");
        return { code: 0, data: { ok: true } };
      }
    });
    const svc = service(fetcher);
    await svc.saveLinks("p-1", { groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }], sessions: [] });
    await svc.bindLocalProject("p-1", "local-9");

    await svc.deleteProject("p-1");

    expect(deleted).toEqual(["p-1"]);
    // The binding is gone so the local project shows as a plain local project with its tasks. The rewrite is
    // queued rather than awaited, so it lands right after the cloud call instead of holding the response.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const links = await svc.getLinks("p-1");
      if (!links.groups.length && !links.sessions.length) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await svc.getLinks("p-1")).toEqual({ groups: [], sessions: [] });
    expect((await svc.getSyncProgress("p-1")).running).toBe(false);
  });

  it("answers a save while a sync is still uploading", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const agentSessions = join(root, "workspace", "sessions");
    mkdirSync(agentSessions, { recursive: true });
    writeMemmyTask(agentSessions, "task-a", "local-9", "会话", [
      { role: "user", content: "问题", timestamp: "2026-10-22T05:00:00.000Z" },
      { role: "assistant", content: "回答", timestamp: "2026-10-22T05:00:01.000Z" }
    ]);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fetcher } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-9", name: "项目 9", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }] } }),
      "PUT /api/collab/projects/p-9/sessions": async () => {
        await gate;
        return { code: 0, data: { sessions: [{ id: "id-a" }] } };
      }
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects"), agentSessionsDir: agentSessions });
    await svc.bindLocalProject("p-9", "local-9");

    // The sync is stuck in its upload; a save must not wait behind it.
    const syncing = svc.syncProjectTasks("p-9");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const startedAt = Date.now();
    const saved = await svc.saveProjectTasks("p-9", ["task-a"]);
    expect(Date.now() - startedAt).toBeLessThan(200);
    expect(saved.started).toBe(1);

    release?.();
    await syncing;
  });

  it("serializes local project binding with an upload links write", async () => {
    const local = [localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z")];
    let uploadStarted = false;
    let releaseUpload: (() => void) | null = null;
    const uploadGate = new Promise<void>((resolve) => { releaseUpload = resolve; });
    const { fetcher } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read": () => ({ session: { title: "会话 a1", updatedAt: "2026-10-22T01:00:00.000Z", turns: [] } }),
      "PUT /api/collab/projects/p-1/sessions": async () => {
        uploadStarted = true;
        await uploadGate;
        return { code: 0, data: { sessions: [{ id: "id-a1" }] } };
      }
    });
    const svc = service(fetcher);

    await svc.saveLinks("p-1", { groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }], sessions: [] });
    while (!uploadStarted) await new Promise((resolve) => setTimeout(resolve, 5));

    const bindings = Array.from({ length: 8 }, (_, index) => svc.bindLocalProject("p-1", `local-${index}`));
    releaseUpload?.();
    await expect(Promise.all(bindings)).resolves.toHaveLength(8);
    await waitForUploads(svc, "p-1");

    expect(await svc.getLinks("p-1")).toEqual({
      groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }],
      sessions: []
    });
    expect(["local-0", "local-1", "local-2", "local-3", "local-4", "local-5", "local-6", "local-7"])
      .toContain(await svc.localProjectIdFor("p-1"));
  });

  // The initial save uploads in the background; drain it before blocking the periodic sync's upload.
  // A delete must finish while that upload is blocked, and its cleared links must survive when sync finishes.
  it("answers a delete without waiting for a slow sync to release the write queue", async () => {
    let updatedAt = "2026-10-22T01:00:00.000Z";
    let hangUploads = false;
    let releaseUpload: (() => void) | null = null;
    let uploadStarted = false;
    const { fetcher } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({
        sessions: [localSession("claude_code", "a1", "/repo", updatedAt)],
        refreshing: false
      }),
      "POST /api/v1/agent-sessions/read": () => ({ session: { title: "会话", updatedAt, turns: [] } }),
      "PUT /api/collab/projects/p-1/sessions": async () => {
        if (hangUploads) {
          uploadStarted = true;
          await new Promise<void>((resolve) => {
            releaseUpload = resolve;
          });
        }
        return { code: 0, data: { sessions: [{ id: "id-a1" }] } };
      },
      "DELETE /api/collab/projects/p-1": () => ({ code: 0, data: { ok: true } })
    });
    const svc = service(fetcher);
    await svc.saveLinks("p-1", { groups: [], sessions: [{ sourceId: "claude_code", conversationId: "a1" }] });
    await waitForUploads(svc, "p-1");
    // A newer turn makes the completed session upload again; block only this periodic sync's upload.
    updatedAt = "2026-10-22T02:00:00.000Z";
    hangUploads = true;

    const syncing = svc.syncLinkedSessions();
    while (!uploadStarted) await new Promise((resolve) => setTimeout(resolve, 10));

    const startedAt = Date.now();
    await svc.deleteProject("p-1");
    expect(Date.now() - startedAt).toBeLessThan(1_500 + 1_200);

    releaseUpload!();
    await syncing;
    // The queued rewrite still runs after the sync, so the binding is gone once the queue drains.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const links = await svc.getLinks("p-1");
      if (!links.groups.length && !links.sessions.length) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await svc.getLinks("p-1")).toEqual({ groups: [], sessions: [] });
  });

  it("clears this computer's links when the person is no longer in the project", async () => {
    const local = [localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z")];
    const { fetcher, calls } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
      "POST /api/v1/agent-sessions/read": () => ({ session: { title: "会话", updatedAt: "2026-10-22T01:00:00.000Z", turns: [] } }),
      "PUT /api/collab/projects/p-1/sessions": () => ({ code: 0, data: { sessions: [{ id: "id-a1" }] } }),
      // Once removed, the cloud no longer lists that project: this machine drops the link and stops uploading.
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [] } })
    });
    const svc = service(fetcher);
    await svc.saveLinks("p-1", { groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: [] }], sessions: [] });
    await waitForUploads(svc, "p-1");
    calls.length = 0;

    expect(await svc.syncLinkedSessions()).toEqual({ uploaded: 0, removed: 0, failed: 0 });
    expect(uploadedIds(calls)).toEqual([]);
    expect(await svc.getLinks("p-1")).toEqual({ groups: [], sessions: [] });
  });

  it("keeps each account's links apart on a shared computer", async () => {
    const local = [localSession("claude_code", "a1", "/repo", "2026-10-22T01:00:00.000Z")];
    const { fetcher } = linkFetch(local);
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-"));
    roots.push(root);
    await service(fetcher, { projectsDir: root }).saveLinks("p-1", { groups: [], sessions: [{ sourceId: "claude_code", conversationId: "a1" }] });

    const other = service(fetcher, { projectsDir: root, getAccount: () => ({ accountId: "u-c", credential: "uuid-c" }) });
    expect(await other.getLinks("p-1")).toEqual({ groups: [], sessions: [] });
    expect(await other.syncLinkedSessions()).toEqual({ uploaded: 0, removed: 0, failed: 0 });
  });

  it("explains what to do when signed out, offline, or the link is not a session", async () => {
    const { fetcher } = fakeFetch({
      [`GET /api/collab/sessions/${cloudSession.id}`]: () => new Response(JSON.stringify({ code: 404, message: "项目或会话不存在，或你不是该项目的成员", data: null }), { status: 404 })
    });
    await expect(service(fetcher, { getAccount: () => null }).listProjects()).rejects.toMatchObject({ code: "unauthorized" });
    await expect(service(fetcher).readSession("https://memmy.example/docs")).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(service(fetcher).readSession(cloudSession.id)).rejects.toMatchObject({ code: "not_found", message: "项目或会话不存在，或你不是该项目的成员" });
    const offline = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    await expect(service(offline).listProjects()).rejects.toMatchObject({ message: "暂时无法连接 Memmy 云端，请稍后重试。" });
    await expect(service(fetcher, { localSessions: null }).listLocalSessions({})).rejects.toMatchObject({ message: "无法读取本机任务，请重启 Memmy 后重试。" });
  });

  it("resolves a session's linked projects without relying on a project working directory", async () => {
    const local = [localSession("codex", "c1", "/other-workspace", "2026-10-22T04:00:00.000Z"),
      localSession("codex", "c2", "/other-workspace", "2026-10-22T03:00:00.000Z")];
    const { fetcher } = addFetch(local);
    const svc = service(fetcher);
    await svc.saveLinks("p-1", { groups: [{ sourceId: "codex", groupId: "/other-workspace", excluded: ["c2"] }], sessions: [] });
    expect((await svc.projectsForAgentSession("codex", "c1")).map((p) => p.id)).toEqual(["p-1"]);
    expect(await svc.projectsForAgentSession("codex", "c2")).toEqual([]);
    await svc.saveLinks("p-1", { groups: [], sessions: [{ sourceId: "codex", conversationId: "c2" }] });
    expect((await svc.projectsForAgentSession("codex", "c2")).map((p) => p.id)).toEqual(["p-1"]);
    expect(await svc.projectsForAgentSession("codex", "c1")).toEqual([]);
  });

  it.each(["codex", "cursor", "claude_code"])("does not reuse a synced %s group when a session becomes ungrouped or disappears", async sourceId => {
    const local = [localSession(sourceId, "c1", "website", "2026-10-22T04:00:00.000Z")];
    const { fetcher, calls } = addFetch(local);
    const svc = service(fetcher);
    await svc.saveLinks("p-1", { groups: [{ sourceId, groupId: "website", excluded: [] }], sessions: [] });
    await waitForUploads(svc, "p-1");
    expect(uploadedIds(calls)).toEqual(["c1"]);
    local[0]!.group = null;
    expect(await svc.projectsForAgentSession(sourceId, "c1")).toEqual([]);
    local.length = 0;
    expect(await svc.projectsForAgentSession(sourceId, "c1")).toEqual([]);
  });

  it.each(["codex", "cursor", "claude_code", "antigravity", "hermes", "opencode", "workbuddy", "deepseek_harness", "pi", "qwenwork"])(
    "checks %s membership after preloading, preserving individual links", async sourceId => {
      const local = ["moved", "late", "unknown", "picked", "stayed"].map(id => localSession(sourceId, id, "web", "2026-10-22T04:00:00.000Z"));
      const { fetcher, calls } = fakeFetch({
        "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
        "POST /api/v1/agent-sessions/read-many": () => ({
          sessions: local.map(session => ({
            ...session, title: "首条提问", group: ["moved", "picked"].includes(session.conversationId) ? { id: "memory" } : session.group,
            turns: [{ question: "问", reply: "答", steps: [], startedAt: "" }]
          })), missing: []
        }),
        "PUT /api/collab/projects/p-1/sessions": () => ({ code: 0, data: { sessions: [{ id: "ok" }] } })
      });
      const svc = service(fetcher, { localSessions: {
        ...readersOf.get(fetcher)!,
        // "moved" already changed while reading. "late" moved after the batch was loaded.
        groupForSession: async (_, id) => id === "unknown" ? undefined : id === "late" ? "memory" : "web"
      } });
      await svc.saveLinks("p-1", {
        groups: [{ sourceId, groupId: "web", excluded: [] }],
        sessions: [{ sourceId, conversationId: "picked" }]
      });
      await waitForUploads(svc, "p-1");
      expect(uploadedIds(calls).sort()).toEqual(["picked", "stayed"]);
      expect(uploadedTitles(calls).sort()).toEqual(["会话 picked", "会话 stayed"]);
    });

  it("adds the current task alone, and keeps tasks already linked", async () => {
    const local = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T05:00:00.000Z"),
      localSession("codex", "c1", "/other", "2026-10-22T04:00:00.000Z")
    ];
    const { fetcher, calls } = addFetch(local);
    const svc = service(fetcher);
    await svc.saveLinks("p-1", { groups: [], sessions: [{ sourceId: "codex", conversationId: "c1" }] });
    await waitForUploads(svc, "p-1");
    calls.length = 0;

    const added = await svc.addCurrentSession({ project: "Memmy 开发", cwd: "/repo" });

    expect(added.text).toBe([
      "已把当前任务「会话 a1」加入协作项目「Memmy 开发」。",
      "关联的是这一整条任务，包含目前已有的全部轮次，没有关联整个工作区。正在同步，之后的新内容也会更新。"
    ].join("\n"));
    expect(added.linkedSession).toMatchObject({ projectId: "p-1", sourceId: "claude_code", conversationId: "a1" });
    await waitForUploads(svc, "p-1");
    expect(uploadedIds(calls)).toEqual(["a1"]);
    expect(await svc.getLinks("p-1")).toEqual({
      groups: [],
      sessions: [
        { sourceId: "codex", conversationId: "c1" },
        { sourceId: "claude_code", conversationId: "a1" }
      ]
    });

    calls.length = 0;
    const again = await svc.addCurrentSession({ project: "Memmy 开发", cwd: "/repo" });
    expect(again.text).toBe("当前任务「会话 a1」已经在协作项目「Memmy 开发」中。");
    expect(again.linkedSession).toEqual(added.linkedSession);
    expect(uploadedIds(calls)).toEqual([]);
  });

  it("does not add until the project name is exact", async () => {
    const local = [localSession("claude_code", "a1", "/repo", "2026-10-22T05:00:00.000Z")];
    const { fetcher, calls } = addFetch(local);
    const svc = service(fetcher);

    const unnamed = await svc.addCurrentSession({ cwd: "/repo" });
    expect(unnamed.text).toBe([
      "还没有指定协作项目，当前任务尚未加入。",
      "",
      "当前任务：claude_code · 「会话 a1」 · 2026-10-22",
      "",
      "你加入了 2 个协作项目：",
      "Memmy 开发 #p-1 · 5 位成员 · 32 个任务",
      "设计评审 #p-2 · 3 位成员 · 0 个任务",
      "",
      "请用户选择项目，确认后运行：",
      "memmy-project session add --project \"<名称或 id>\""
    ].join("\n"));

    const partial = await svc.addCurrentSession({ project: "开发", cwd: "/repo" });
    expect(partial.text).toBe([
      "没有名为「开发」的协作项目。",
      "是不是「Memmy 开发」？向用户确认后运行：",
      "memmy-project session add --project \"Memmy 开发\""
    ].join("\n"));
    expect(uploadedIds(calls)).toEqual([]);
    expect(await svc.getLinks("p-1")).toEqual({ groups: [], sessions: [] });
  });

  it("uses a sentence from the task to choose among several in the same directory", async () => {
    const local = [
      localSession("claude_code", "a1", "/repo", "2026-10-22T05:00:00.000Z"),
      localSession("claude_code", "a2", "/repo", "2026-10-21T05:00:00.000Z")
    ];
    const { fetcher, calls } = addFetch(local, { a1: "给分享接口加上限流", a2: "别的问题" });
    const svc = service(fetcher);

    const unclear = await svc.addCurrentSession({ project: "Memmy 开发", cwd: "/repo" });
    expect(unclear.text).toContain("当前目录下有多条任务，还没有加入。");
    expect(unclear.text).toContain("会话 a1");
    expect(unclear.text).toContain("会话 a2");
    expect(uploadedIds(calls)).toEqual([]);

    const added = await svc.addCurrentSession({
      project: "Memmy 开发",
      cwd: "/repo/app",
      hint: "给分享接口加上限流"
    });
    expect(added.text).toContain("已把当前任务「会话 a1」加入协作项目「Memmy 开发」。");
    await waitForUploads(svc, "p-1");
    expect(uploadedIds(calls)).toEqual(["a1"]);
    expect(await svc.getLinks("p-1")).toEqual({
      groups: [],
      sessions: [{ sourceId: "claude_code", conversationId: "a1" }]
    });
  });

  it("refuses the only task in the directory when the sentence is not in it", async () => {
    const { fetcher, calls } = addFetch(
      [localSession("claude_code", "a1", "/repo", "2026-10-22T05:00:00.000Z")],
      { a1: "别的问题" }
    );
    const svc = service(fetcher);

    const missed = await svc.addCurrentSession({ project: "Memmy 开发", cwd: "/repo", hint: "给分享接口加上限流" });

    expect(missed.text).toBe([
      "当前目录只有一条任务：claude_code · 「会话 a1」 · 2026-10-22",
      "但这句原话不在其中，所以没有加入。",
      "若用户确认就是这一条，运行：",
      "memmy-project session add --project \"Memmy 开发\""
    ].join("\n"));
    expect(uploadedIds(calls)).toEqual([]);
  });

  it("says the task is already in when the whole directory is linked, and adds one that was excluded", async () => {
    const local = [localSession("claude_code", "a1", "/repo", "2026-10-22T05:00:00.000Z")];
    const { fetcher, calls } = addFetch(local);
    const svc = service(fetcher);
    const group = { sourceId: "claude_code", groupId: "/repo", excluded: [] as string[] };
    await svc.saveLinks("p-1", { groups: [group], sessions: [] });
    await waitForUploads(svc, "p-1");
    calls.length = 0;

    const covered = await svc.addCurrentSession({ project: "Memmy 开发", cwd: "/repo" });
    expect(covered.text).toBe([
      "当前任务「会话 a1」已经在协作项目「Memmy 开发」中。",
      "这个工作区已经整组关联，新的任务也会同步。这次没有再单独添加。"
    ].join("\n"));
    expect(covered.linkedSession).toBeUndefined();
    expect(await svc.getLinks("p-1")).toEqual({ groups: [group], sessions: [] });

    await svc.saveLinks("p-1", { groups: [{ ...group, excluded: ["a1"] }], sessions: [] });
    await waitForUploads(svc, "p-1");
    calls.length = 0;
    const restored = await svc.addCurrentSession({ project: "Memmy 开发", cwd: "/repo" });
    expect(restored.text).toContain("已把当前任务「会话 a1」加入");
    await waitForUploads(svc, "p-1");
    expect(await svc.getLinks("p-1")).toEqual({
      groups: [{ sourceId: "claude_code", groupId: "/repo", excluded: ["a1"] }],
      sessions: [{ sourceId: "claude_code", conversationId: "a1" }]
    });
  });

  it("adds a task an agent submitted, and overwrites the same one on a second submission", async () => {
    // Added agents are recorded in ~/.memmy/collab-agents.json: this points at a temporary directory so real user data
    // is never read.
    const home = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(home);
    writeFileSync(join(home, "collab-agents.json"), JSON.stringify({
      agents: [{ sourceId: "added-kimi-code-62d20b3a", displayName: "Kimi Code", skillDirectory: "/tmp/kimi", updatedAt: "2026-11-01T00:00:00.000Z" }]
    }));
    const previousHome = process.env.MEMMY_HOME;
    process.env.MEMMY_HOME = home;
    try {
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({
        code: 0,
        data: { projects: [{ id: "p-1", name: "Memmy 开发", role: "owner", memberCount: 5, sessionCount: 0, createdAt: null }] }
      }),
      "PUT /api/collab/projects/p-1/sessions": (call) => {
        const body = call.body as { sessions: Array<{ title: string; turns: unknown[] }> };
        return { code: 0, data: { sessions: [{ id: `cloud-${body.sessions.length}-${body.sessions[0]!.turns.length}` }] } };
      }
    });
    const svc = service(fetcher);
    const turns = [
      { question: "重试几次？", reply: "两次。" },
      { question: "超时呢？", reply: "30 秒。" }
    ];

    const first = await svc.addCurrentSession({
      project: "Memmy 开发",
      submission: { agentName: "Kimi Code", title: "分享接口的重试策略", turns }
    });
    expect(first.ok).toBe(true);
    expect(first.text).toBe("已把任务「分享接口的重试策略」加入「Memmy 开发」，共 2 轮。\nMemmy 读不到这条任务的本地记录，之后要更新，在这里说「更新到项目」。");
    const uploaded = calls.find((call) => call.method === "PUT")!.body as { sessions: Array<{ source: string; turns: Array<{ question: string }> }> };
    // All rounds are uploaded together, and the source carries the added- prefix generated when the agent was added.
    expect(uploaded.sessions[0]!.turns.map((turn) => turn.question)).toEqual(["重试几次？", "超时呢？"]);
    expect(uploaded.sessions[0]!.source).toBe("added-kimi-code-62d20b3a");

    const again = await svc.addCurrentSession({
      project: "Memmy 开发",
      submission: { agentName: "Kimi Code", title: "分享接口的重试策略", turns: [...turns, { question: "还有吗？", reply: "没了。" }] }
    });
    // The same first question means the same task: the second call updates it instead of adding one.
    expect(again.text).toBe("已更新项目「Memmy 开发」中的任务「分享接口的重试策略」，共 3 轮。");
    expect((await svc.getLinks("p-1")).sessions).toHaveLength(1);
    } finally {
      if (previousHome === undefined) delete process.env.MEMMY_HOME;
      else process.env.MEMMY_HOME = previousHome;
    }
    // Without --source, locating the record file alone may take 5 seconds and two submissions take 10: the default
    // 5-second
    // timeout is not enough.
  }, 20_000);

  it("binds a submitted task to its record file, then syncs the file's new turns", async () => {
    // The added agent and its record file: --source is given on submission, and afterwards the binding syncs from the
    // file.
    const home = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(home);
    const skills = join(home, "skills");
    mkdirSync(skills, { recursive: true });
    const record = join(home, "session.jsonl");
    const piRecord = (turns: Array<{ question: string; reply: string }>) => [
      JSON.stringify({ type: "session", version: 3, id: "s-1", timestamp: "2026-11-01T02:00:00.000Z", cwd: "/repo" }),
      ...turns.flatMap((turn, index) => [
        JSON.stringify({ type: "message", id: `q${index}`, timestamp: "2026-11-01T02:00:00.000Z", message: { role: "user", content: [{ type: "text", text: turn.question }] } }),
        JSON.stringify({ type: "message", id: `a${index}`, timestamp: "2026-11-01T02:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: turn.reply }] } })
      ])
    ].join("\n");
    writeFileSync(record, piRecord([{ question: "重试几次", reply: "两次" }]));
    writeFileSync(join(home, "collab-agents.json"), JSON.stringify({
      agents: [{ sourceId: "added-kimi-1a2b3c4d", displayName: "Kimi Code", skillDirectory: skills, updatedAt: "2026-11-01T00:00:00.000Z" }]
    }));
    const previousHome = process.env.MEMMY_HOME;
    process.env.MEMMY_HOME = home;
    try {
      const { fetcher, calls } = fakeFetch({
        "GET /api/collab/projects": () => ({
          code: 0,
          data: { projects: [{ id: "p-1", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }] }
        }),
        "PUT /api/collab/projects/p-1/sessions": (call) => {
          const body = call.body as { sessions: Array<{ turns: unknown[] }> };
          return { code: 0, data: { sessions: [{ id: `cloud-${body.sessions[0]!.turns.length}` }] } };
        }
      });
      const projectsDir = join(home, "projects");
      mkdirSync(projectsDir, { recursive: true });
      const svc = service(fetcher, { projectsDir });

      const added = await svc.addCurrentSession({
        project: "Memmy 开发",
        submission: {
          agentName: "Kimi Code",
          title: "重试策略",
          turns: [{ question: "重试几次", reply: "两次" }],
          sourcePath: record
        }
      });
      // Finding the record file means it syncs automatically from then on.
      expect(added.text).toContain("会自动同步到项目");
      const links = JSON.parse(readFileSync(join(projectsDir, "p-1", "links.json"), "utf8"));
      expect(Object.values(links.synced)).toEqual([expect.objectContaining({ source: expect.objectContaining({ path: record, reader: "pi" }) })]);

      // An older binding has no file identity yet. Verify the original session and upgrade without an upload.
      const entry = Object.values(links.synced)[0] as { source: { identity?: string } };
      expect(entry.source.identity).toBeTruthy();
      delete entry.source.identity;
      writeFileSync(join(projectsDir, "p-1", "links.json"), JSON.stringify(links));
      expect(await svc.syncLinkedSessions()).toMatchObject({ uploaded: 0 });
      expect(readFileSync(join(projectsDir, "p-1", "links.json"), "utf8")).toContain('"identity"');

      // A round was appended to the file: the next sync picks it up and the title stays the one from submission.
      writeFileSync(record, piRecord([{ question: "重试几次", reply: "两次" }, { question: "超时呢", reply: "30 秒" }]));
      calls.length = 0;
      const syncResult = await svc.syncLinkedSessions();
      expect(syncResult.uploaded).toBeGreaterThan(0);
      const uploaded = calls.filter((call) => call.method === "PUT").map((call) => call.body as { sessions: Array<{ title: string; turns: Array<{ question: string }> }> });
      expect(uploaded.at(-1)?.sessions[0]?.title).toBe("重试策略");
      expect(uploaded.at(-1)?.sessions[0]?.turns.map((turn) => turn.question)).toEqual(["重试几次", "超时呢"]);

      // A new session reuses the same filename and opening question while the original is elsewhere.
      renameSync(record, join(home, "moved.jsonl"));
      writeFileSync(record, piRecord([{ question: "重试几次", reply: "另一条会话的私密回复" }]).replace("s-1", "s-2"));
      utimesSync(record, 1800000000, 1800000000);
      calls.length = 0;
      expect(await svc.syncLinkedSessions()).toMatchObject({ uploaded: 0 });
      expect(uploadedIds(calls)).toEqual([]);

      // The record file was moved away: following stops, the project keeps its content, and the binding is cleared.
      rmSync(record);
      calls.length = 0;
      await svc.syncLinkedSessions();
      expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
      const afterRemoval = JSON.parse(readFileSync(join(projectsDir, "p-1", "links.json"), "utf8"));
      expect(Object.values(afterRemoval.synced)).toEqual([expect.not.objectContaining({ source: expect.anything() })]);
    } finally {
      if (previousHome === undefined) delete process.env.MEMMY_HOME;
      else process.env.MEMMY_HOME = previousHome;
    }
  });

  it("stops when the person is in no project, or the directory has no task", async () => {
    const empty = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [] } })
    });
    expect((await service(empty.fetcher).addCurrentSession({ cwd: "/repo", project: "Memmy 开发" })).text)
      .toMatch(/^你还没有加入任何 Memmy 协作项目，无法把当前任务加进去/);

    const elsewhere = addFetch([localSession("claude_code", "a1", "/other", "2026-10-22T05:00:00.000Z")]);
    expect((await service(elsewhere.fetcher).addCurrentSession({ project: "Memmy 开发", cwd: "/repo" })).text)
      .toMatch(/^找不到当前这条任务/);
    expect((await service(elsewhere.fetcher).addCurrentSession({ project: "Memmy 开发" })).text)
      .toMatch(/^无法确定当前目录/);
  });

  it("adds the named current conversation, not whichever task in the directory is newest", async () => {
    const local = [
      localSession("cursor", "newest", "/repo", "2026-10-22T05:00:00.000Z"),
      localSession("cursor", "current", "/repo", "2026-10-22T01:00:00.000Z")
    ];
    const { fetcher, calls } = addFetch(local);
    const svc = service(fetcher);

    const added = await svc.addCurrentSession({
      project: "Memmy 开发",
      cwd: "/repo",
      sourceId: "cursor",
      conversationId: "current"
    });

    expect(added.text).toContain("已把当前任务「会话 current」加入协作项目「Memmy 开发」。");
    expect(added.text).toContain("这一整条任务，包含目前已有的全部轮次");
    await waitForUploads(svc, "p-1");
    expect(uploadedIds(calls)).toEqual(["current"]);

    const missing = await service(addFetch(local).fetcher).addCurrentSession({
      project: "Memmy 开发",
      cwd: "/repo",
      sourceId: "cursor",
      conversationId: "not-this-chat"
    });
    expect(missing.text).toMatch(/还没有读到正在进行的这个对话/);
    expect(missing.text).toContain("不要改加别的任务");
  });

  it("reads the named session directly instead of listing every agent's recent sessions", async () => {
    const local = [localSession("cursor", "current", "/repo", "2026-10-22T01:00:00.000Z")];
    const { fetcher, calls } = addFetch(local);
    const svc = service(fetcher);

    await svc.addCurrentSession({
      project: "Memmy 开发",
      cwd: "/repo",
      sourceId: "cursor",
      conversationId: "current"
    });
    await waitForUploads(svc, "p-1");

    // The name already identifies the session: read that one directly instead of listing the last thirty of every
    // agent.
    expect(calls.some((call) => call.url === "local:/api/v1/agent-sessions/available"
      && (call.body as { fresh?: boolean }).fresh === true)).toBe(false);
    expect(calls.some((call) => call.url === "local:/api/v1/agent-sessions/read")).toBe(true);
    expect(uploadedIds(calls)).toEqual(["current"]);
  });

  it("keeps why an upload did not finish, so a shared task that never arrives can be explained", async () => {
    const local = [localSession("cursor", "current", "/repo", "2026-10-22T01:00:00.000Z")];
    const { fetcher, calls } = addFetch(local);
    const failing = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/collab/projects/p-1/sessions") && init?.method === "PUT") {
        return new Response(JSON.stringify({ code: 401, message: "登录已失效", data: null }), { status: 401 });
      }
      return fetcher(input, init);
    }) as typeof fetch;
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-"));
    roots.push(root);
    const svc = createCollabService({
      cloudBaseUrl: "https://cloud.test.invalid",
      getAccount: () => ({ accountId: "u-b", credential: "uuid-b" }),
      localSessions: readersOf.get(fetcher) ?? null,
      projectsDir: root,
      fetcher: failing,
      now: () => new Date("2026-10-22T06:32:00.000Z")
    });
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (message: unknown) => { warnings.push(String(message)); };
    try {
      await svc.addCurrentSession({
        project: "Memmy 开发",
        cwd: "/repo",
        sourceId: "cursor",
        conversationId: "current"
      });
      await waitForUploads(svc, "p-1");
    } finally {
      console.warn = warn;
    }

    // Failures leave a trace: the reason goes into links instead of only flipping "uploading" back to false.
    // The log line is verified only when it can be obtained: other cases in this file also upload in the background,
    // so the assertion is not bound to the global console.
    if (warnings.length) expect(warnings.join("\n")).toContain("upload did not complete");
    const links = JSON.parse(readFileSync(join(root, "p-1", "links.json"), "utf8")) as {
      lastUploadError?: { message: string; at: string };
    };
    expect(links.lastUploadError?.message).toContain("登录已失效");
  });
});

/** Projects the person is in, plus the local tasks `add` chooses from. */
function addFetch(local: LocalAgentSession[], questions: Record<string, string> = {}) {
  return fakeFetch({
    "GET /api/collab/projects": () => ({
      code: 0,
      data: {
        projects: [
          { id: "p-1", name: "Memmy 开发", role: "owner", memberCount: 5, sessionCount: 32, createdAt: null },
          { id: "p-2", name: "设计评审", role: "member", memberCount: 3, sessionCount: 0, createdAt: null }
        ]
      }
    }),
    "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
    "POST /api/v1/agent-sessions/read-many": (call) => {
      const ids = (call.body as { conversationIds: string[] }).conversationIds;
      return {
        sessions: ids.map((id) => ({
          conversationId: id,
          title: `会话 ${id}`,
          updatedAt: "2026-10-22T01:00:00.000Z",
          turns: [{ question: questions[id] ?? "", reply: "答", steps: [], startedAt: "2026-10-22T01:00:00.000Z" }]
        })),
        missing: []
      };
    },
    "POST /api/v1/agent-sessions/read": (call) => {
      const id = (call.body as { conversationId: string }).conversationId;
      if (!local.some((session) => session.conversationId === id)) {
        return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404 });
      }
      return {
        session: {
          title: `会话 ${id}`,
          updatedAt: "2026-10-22T01:00:00.000Z",
          turns: [{ question: questions[id] ?? "问", reply: "答", steps: [], startedAt: "" }]
        }
      };
    },
    "PUT /api/collab/projects/p-1/sessions": (call) => {
      const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
      return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
    },
    "DELETE /api/collab/projects/p-1/sessions/id-a1": () => ({ code: 0, data: null }),
    "DELETE /api/collab/projects/p-1/sessions/id-c1": () => ({ code: 0, data: null })
  });
}

describe("collab agent access", () => {
  const denied = { granted: false, disabledAgents: [] as string[] };

  it("refuses to list other agents' tasks before the person authorizes it, without reading them", async () => {
    const local = [localSession("cursor", "c1", null, "2026-10-22T01:00:00.000Z")];
    const { fetcher, calls } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false })
    });
    const svc = service(fetcher, { agentAccess: async () => denied });

    await expect(svc.listLocalSessions({ limit: 10 })).rejects.toThrow(/授权/);
    // Not one local agent record was read: the refusal happens before any reading.
    expect(calls).toHaveLength(0);
  });

  it("hides the agents turned off in settings", async () => {
    const local = [
      localSession("cursor", "c1", null, "2026-10-22T01:00:00.000Z"),
      localSession("codex", "x1", null, "2026-10-22T01:00:00.000Z")
    ];
    const { fetcher } = fakeFetch({
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false })
    });
    const svc = service(fetcher, { agentAccess: async () => ({ granted: true, disabledAgents: ["cursor"] }) });

    const listing = await svc.listLocalSessions({ limit: 10 });
    expect(listing.sessions.map((session) => session.sourceId)).toEqual(["codex"]);
  });

  it("skips the background sync entirely when not authorized", async () => {
    const local = [localSession("claude_code", "a1", "g1", "2026-10-22T01:00:00.000Z")];
    const { fetcher } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-1", name: "Memmy 开发" }] } }),
      "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false })
    });
    const svc = service(fetcher, { agentAccess: async () => denied });

    await expect(svc.syncLinkedSessions()).resolves.toEqual({ uploaded: 0, removed: 0, failed: 0 });
  });

  it("still accepts a task an added agent submits, because adding it was its own authorization", async () => {
    const home = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(home);
    writeFileSync(join(home, "collab-agents.json"), JSON.stringify({
      agents: [{ sourceId: "added-kimi-code-62d20b3a", displayName: "Kimi Code", skillDirectory: "/tmp/kimi", updatedAt: "2026-11-01T00:00:00.000Z" }]
    }));
    const previousHome = process.env.MEMMY_HOME;
    process.env.MEMMY_HOME = home;
    try {
      const { fetcher } = fakeFetch({
        "GET /api/collab/projects": () => ({
          code: 0,
          data: { projects: [{ id: "p-1", name: "Memmy 开发", role: "owner", memberCount: 1, sessionCount: 0, createdAt: null }] }
        }),
        "PUT /api/collab/projects/p-1/sessions": () => ({ code: 0, data: { sessions: [{ id: "cloud-1-1" }] } })
      });
      const svc = service(fetcher, { agentAccess: async () => denied });

      const result = await svc.addCurrentSession({
        project: "Memmy 开发",
        submission: { agentName: "Kimi Code", title: "分享接口的重试策略", turns: [{ question: "重试几次？", reply: "两次。" }] }
      });
      expect(result.ok).toBe(true);
      expect(result.text).toContain("已把任务");
    } finally {
      if (previousHome === undefined) delete process.env.MEMMY_HOME;
      else process.env.MEMMY_HOME = previousHome;
    }
    // Without --source, locating the record file may take 5 seconds, which exceeds the default test timeout.
  }, 20_000);

  it("tells the agent to authorize first instead of reading its records", async () => {
    const { fetcher, calls } = fakeFetch({
      "GET /api/collab/projects": () => ({ code: 0, data: { projects: [{ id: "p-1", name: "Memmy 开发" }] } })
    });
    const svc = service(fetcher, { agentAccess: async () => denied });

    const result = await svc.addCurrentSession({ project: "Memmy 开发", cwd: "/repo" });
    expect(result.text).toContain("设置 → 偏好 → 协作项目");
    expect(calls.some((call) => call.url.endsWith("/agent-sessions/available"))).toBe(false);
  });
});

function localSession(sourceId: string, conversationId: string, groupId: string | null, updatedAt: string): LocalAgentSession {
  return {
    sourceId,
    agentName: sourceId,
    conversationId,
    title: `会话 ${conversationId}`,
    lastQuestion: "",
    workspacePath: groupId,
    group: groupId ? { id: groupId, label: groupId, path: groupId } : null,
    updatedAt,
    turnCount: 1
  };
}

/** Memory lists `local`; the cloud accepts uploads as id-<conversation> and deletes any session. */
function linkFetch(local: LocalAgentSession[]) {
  const deleted = (call: Call) => (call.url.includes("/sessions/id-") ? { code: 0, data: null } : new Response("{}", { status: 404 }));
  return fakeFetch({
    "POST /api/v1/agent-sessions/available": () => ({ sessions: local, refreshing: false }),
    "POST /api/v1/agent-sessions/read": (call) => {
      const body = call.body as { conversationId: string };
      return { session: { title: `会话 ${body.conversationId}`, updatedAt: "2026-10-22T01:00:00.000Z", turns: [{ question: "问", reply: "答", steps: [], startedAt: "" }] } };
    },
    "PUT /api/collab/projects/p-1/sessions": (call) => {
      const upload = (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!;
      return { code: 0, data: { sessions: [{ id: `id-${upload.sourceSessionId}` }] } };
    },
    "DELETE /api/collab/projects/p-1/sessions/id-a1": deleted,
    "DELETE /api/collab/projects/p-1/sessions/id-c1": deleted
  });
}

function uploadedIds(calls: Call[]): string[] {
  return calls
    .filter((call) => call.method === "PUT")
    .map((call) => (call.body as { sessions: Array<{ sourceSessionId: string }> }).sessions[0]!.sourceSessionId);
}

function uploadedTitles(calls: Call[]): string[] {
  return calls
    .filter((call) => call.method === "PUT")
    .map((call) => (call.body as { sessions: Array<{ title: string }> }).sessions[0]!.title);
}

/** Writes a Memmy task session file: a metadata line first, then the records of each turn. */
function writeMemmyTask(
  directory: string,
  id: string,
  projectId: string,
  title: string,
  records: Array<Record<string, unknown>>
): void {
  const lines = [{
    recordType: "metadata",
    key: `websocket:${id}`,
    createdAt: "2026-10-22T03:00:00.000Z",
    updatedAt: "2026-10-22T03:00:02.000Z",
    metadata: { webui: true, webuiProjectId: projectId, webuiWorkspaceCwd: "/tmp/project", title }
  }, ...records];
  writeFileSync(join(directory, `websocket_${id}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

/**
 * Rewrite the local share list directly. Uploads triggered by the toggle itself would interfere with assertions
 * about which tasks should be uploaded, so these cases only change the list and let the sync do the upload.
 */
function setSharedSessions(projectsDir: string, projectId: string, ids: readonly string[]): void {
  const path = join(projectsDir, projectId, "links.json");
  const links = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...links, sharedSessions: [...ids] }), "utf8");
}

/** Waits until a queued association finishes uploading, so a test can assert what reached the cloud. */
async function waitForUploads(svc: ReturnType<typeof service>, projectId: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const progress = await svc.getSyncProgress(projectId);
    if (!progress.running) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("upload did not finish");
}

/** A listed session, for the paging and search rules. */
function projectSession(
  id: string,
  index: number,
  overrides: Partial<{ title: string; lastQuestion: string; memberName: string; mine: boolean }> = {}
) {
  return {
    id,
    projectId: "p-1",
    projectName: "Memmy 开发",
    title: overrides.title ?? `会话 ${index}`,
    lastQuestion: overrides.lastQuestion ?? "",
    memberName: overrides.memberName ?? "用户C",
    mine: overrides.mine ?? false,
    source: "memmy",
    turnCount: 1,
    lastActiveAt: `2026-10-22T0${index % 10}:00:00.000Z`,
    link: `https://cloud.test.invalid/api/s/${id}`,
    shareText: `【Memmy】共享任务「会话 ${index}」 https://cloud.test.invalid/api/s/${id}`
  };
}

describe("the demo walkthrough passed through to the cloud", () => {
  const demoProject = {
    id: "p-9",
    name: "项目协作体验",
    role: "owner",
    memberCount: 2,
    sessionCount: 1,
    createdAt: null,
    demo: { active: true, memberUserId: "9001", memberName: "小饭团", step: "1" }
  };

  it("forwards demo on the create request and reads the demo back", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const { fetcher, calls } = fakeFetch({
      "POST /api/collab/projects": () => ({ code: 0, data: { project: demoProject } })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects") });

    const created = await svc.createProject("项目协作体验", undefined, { demo: true });

    expect(calls[0]?.body).toMatchObject({ name: "项目协作体验", demo: true });
    expect(created.project.demo).toMatchObject({ active: true, memberUserId: "9001", memberName: "小饭团" });
  });

  it("leaves demo out for an ordinary project, and reads a missing demo as null", async () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-collab-home-"));
    roots.push(root);
    const {
      fetcher, calls
    } = fakeFetch({
      "POST /api/collab/projects": () => ({ code: 0, data: { project: { ...demoProject, demo: null } } })
    });
    const svc = service(fetcher, { projectsDir: join(root, "projects") });

    const created = await svc.createProject("普通项目");

    expect(calls[0]?.body).not.toHaveProperty("demo");
    expect(created.project.demo).toBeNull();
  });

  it("sends heartbeats with the step and reports an ended demo as null", async () => {
    const { fetcher, calls } = fakeFetch({
      "POST /api/collab/projects/p-9/demo/heartbeat": () => ({ code: 0, data: { demo: null } })
    });
    const svc = service(fetcher);

    const result = await svc.demoHeartbeat("p-9", "2");

    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      "POST /api/collab/projects/p-9/demo/heartbeat"
    ]);
    expect(calls[0]?.body).toEqual({ step: "2" });
    // The cloud says the demo has ended: the desktop collapses the guide accordingly.
    expect(result.demo).toBeNull();
  });

  it("ends the demo with the reason it stopped", async () => {
    const { fetcher, calls } = fakeFetch({
      "POST /api/collab/projects/p-9/demo/end": () => ({ code: 0, data: { ok: true } })
    });
    const svc = service(fetcher);

    await svc.demoEnd("p-9", "exited");

    expect(calls[0]?.body).toEqual({ reason: "exited" });
  });

  it("marks the demo member in the member list", async () => {
    const { fetcher } = fakeFetch({
      "GET /api/collab/projects/p-9/members": () => ({
        code: 0,
        data: {
          project: { ...demoProject, demo: undefined },
          joinMode: "approval",
          canManage: true,
          members: [
            { userId: "u-b", name: "我", role: "owner", mine: true, joinedAt: null },
            { userId: "9001", name: "小饭团", role: "member", mine: false, joinedAt: null, demo: true }
          ],
          requests: []
        }
      })
    });
    const svc = service(fetcher);

    const view = await svc.listMembers("p-9");

    expect(view.members.map((member) => member.demo)).toEqual([false, true]);
  });
});

describe("协助结果在共享任务里的提问", () => {
  it("writes who was asked and what for, instead of a note about visibility", () => {
    const preview = assistResultPreview(
      '<memmy_assist_result request="r1" from="孙起" agent="Memmy" status="done" attempt="1" title="查看电脑上 Hermes Agent 的版本">\n结果：\n孙起电脑上的内容\n</memmy_assist_result>'
    );
    expect(preview).toBe("请孙起协助：查看电脑上 Hermes Agent 的版本");
    // The result content does not belong in this sentence: it comes from the other person's machine and only the two
    // sides of the assist can see it.
    expect(preview).not.toContain("孙起电脑上的内容");
  });

  it("still reads as a sentence when the tag carries no title or no sender", () => {
    expect(assistResultPreview('<memmy_assist_result from="孙起">结果</memmy_assist_result>')).toBe("请孙起协助");
    expect(assistResultPreview('<memmy_assist_result title="查看版本">结果</memmy_assist_result>')).toBe("请成员协助：查看版本");
    expect(assistResultPreview("<memmy_assist_result>结果</memmy_assist_result>")).toBe("请成员协助");
  });
});
