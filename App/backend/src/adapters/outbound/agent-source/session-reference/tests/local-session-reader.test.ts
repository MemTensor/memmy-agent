import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { createCodexSourceAdapter } from "@memmy/agent-source-readers/adapters/codex/adapter";
import { createSourceRegistry } from "@memmy/agent-source-readers/adapters/source-registry";
import type { ConversationMessage, SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { cleanQuestion, createLocalSessionReader, isInternalUserMessage } from "../local-session-reader.js";

describe("local session reader", () => {
  it("lists each session once with its first question as title", async () => {
    const reader = readerWith([fakeAdapter("codex", "Codex", [
      message("codex", "c-1", "user", "分享弹窗重复分享时怎么提示？", "2026-10-20T08:00:00.000Z", "/repo"),
      message("codex", "c-1", "assistant", "返回 409 时提示「已分享给该成员」。", "2026-10-20T08:00:05.000Z", "/repo"),
      message("codex", "c-1", "user", "账号不存在呢？", "2026-10-20T08:05:00.000Z", "/repo"),
      message("codex", "c-no-question", "system", "boot", "2026-10-20T07:00:00.000Z", "/repo")
    ])]);

    expect((await reader.available({})).sessions).toEqual([{
      sourceId: "codex",
      agentName: "Codex",
      conversationId: "c-1",
      title: "分享弹窗重复分享时怎么提示？",
      lastQuestion: "账号不存在呢？",
      workspacePath: "/repo",
      group: { id: "/repo", label: "repo", path: "/repo" },
      updatedAt: "2026-10-20T08:05:00.000Z",
      turnCount: 2
    }]);
  });

  it("fills the list with the number of sessions asked for, skipping files that hold no question", async () => {
    const messages: ConversationMessage[] = [];
    const start = Date.UTC(2026, 9, 21, 12, 0, 0);
    for (let index = 0; index < 40; index += 1) {
      const id = `c-${String(index).padStart(2, "0")}`;
      const at = new Date(start - index * 60_000).toISOString();
      // The first 6 are empty records, like records with no human question in a real directory: they take up window
      // space without entering the list.
      messages.push(index < 6
        ? message("codex", id, "system", "boot", at, "/repo")
        : message("codex", id, "user", `第 ${index} 个问题`, at, "/repo"));
    }
    const reader = readerWith([windowedAdapter("codex", "Codex", messages)]);

    const { sessions } = await reader.available({ limit: 30 });

    expect(sessions).toHaveLength(30);
    // What fills the gap are older tasks, and empty records never enter the list.
    expect(sessions.map((session) => session.conversationId))
      .toEqual(Array.from({ length: 30 }, (_, index) => `c-${String(index + 6).padStart(2, "0")}`));
  });

  it("reads the store once at the widest window it may need, instead of rescanning wider from scratch", async () => {
    const windows: number[] = [];
    const messages: ConversationMessage[] = [];
    const start = Date.UTC(2026, 9, 21, 12, 0, 0);
    // The first 12 are empty records: a window based on limit falls short of the list, and the old implementation
    // rescanned from scratch with a wider window.
    for (let index = 0; index < 200; index += 1) {
      const id = `c-${String(index).padStart(3, "0")}`;
      const at = new Date(start - index * 60_000).toISOString();
      messages.push(index < 12
        ? message("codex", id, "system", "boot", at, "/repo")
        : message("codex", id, "user", `第 ${index} 个问题`, at, "/repo"));
    }
    const windowed = windowedAdapter("codex", "Codex", messages);
    const counted: SourceAdapter = {
      ...windowed,
      scan: (options) => {
        windows.push(options.maxScanTargets ?? 0);
        return windowed.scan(options);
      }
    };
    // Sessions per source is fixed at 30 here: this case watches "the window is scanned once", not the default value.
    const reader = createLocalSessionReader({ registry: createSourceRegistry([counted]), snapshotTtlMs: 0, sessionsPerSource: 30 });

    const { sessions } = await reader.available({ limit: 30 });

    // A single pass at the widest window it can reach (min(200, 30 * 4)), with no progressive rescan.
    expect(windows).toEqual([120]);
    expect(sessions).toHaveLength(30);
    expect(sessions[0]?.conversationId).toBe("c-012");
    expect(sessions.at(-1)?.conversationId).toBe("c-041");
  });

  it("ranks keyword hits, then the given directory, then the most recent, and filters by agent", async () => {
    const reader = readerWith([
      fakeAdapter("codex", "Codex", [
        message("codex", "new-other", "user", "别的仓库的分享", "2026-10-21T10:00:00.000Z", "/elsewhere"),
        message("codex", "old-here", "user", "同仓库旧会话", "2026-10-19T10:00:00.000Z", "/repo/App")
      ]),
      fakeAdapter("pi", "Pi", [message("pi", "new-here", "user", "同仓库新会话", "2026-10-21T09:00:00.000Z", "/repo")])
    ]);

    expect((await reader.available({ cwd: "/repo" })).sessions.map((session) => session.conversationId))
      .toEqual(["new-here", "old-here", "new-other"]);
    expect((await reader.available({ query: "分享" })).sessions.map((session) => session.conversationId)).toEqual(["new-other"]);
    expect((await reader.available({ sourceIds: ["pi"] })).sessions.map((session) => session.conversationId)).toEqual(["new-here"]);
  });

  it("keeps listing other agents when one source fails", async () => {
    const broken: SourceAdapter = {
      descriptor: { sourceId: "cursor", displayName: "Cursor", builtin: true, dataPath: "/missing" },
      detect: async () => true,
      scan: async function* () {
        throw new Error("native module mismatch");
      }
    };
    const reader = readerWith([
      broken,
      fakeAdapter("workbuddy", "WorkBuddy", [message("workbuddy", "w-1", "user", "sitemap 是什么", "2026-10-21T03:00:00.000Z", null)])
    ]);

    expect((await reader.available({})).sessions.map((session) => session.conversationId)).toEqual(["w-1"]);
  });

  it("answers from the last scan at once while a newer scan runs, and waits only when asked for fresh", async () => {
    const messages = [message("codex", "c-1", "user", "第一个会话", "2026-10-21T08:00:00.000Z", "/repo")];
    let clock = 0;
    const reader = createLocalSessionReader({
      registry: createSourceRegistry([fakeAdapter("codex", "Codex", messages)]),
      snapshotTtlMs: 15_000,
      now: () => clock,
      // A store whose digest cannot be determined: once expired it still answers from the old list first and scans in
      // the background. A store with a knowable digest is covered by another test.
      storeDigest: async () => null
    });

    expect(await reader.available({})).toMatchObject({ refreshing: false, sessions: [{ conversationId: "c-1" }] });
    messages.push(message("codex", "c-2", "user", "新会话", "2026-10-21T09:00:00.000Z", "/repo"));
    expect((await reader.available({})).sessions).toHaveLength(1);

    clock = 20_000;
    const stale = await reader.available({});
    expect(stale.refreshing).toBe(true);
    expect(stale.sessions).toHaveLength(1);
    const fresh = await reader.available({ fresh: true });
    expect(fresh.refreshing).toBe(false);
    expect(fresh.sessions.map((session) => session.conversationId)).toEqual(["c-2", "c-1"]);
  });

  it("reads one session's turns with replies and tool steps, without injected context", async () => {
    const reader = readerWith([fakeAdapter("pi", "Pi", [
      message("pi", "s-1", "user", "<memmy_memory_context>旧记忆</memmy_memory_context>修复权限弹窗卡死", "2026-10-21T07:00:00.000Z", "/repo"),
      message("pi", "s-1", "tool", "Tool: Bash\n\nInput: ls", "2026-10-21T07:00:01.000Z", "/repo", { toolName: "Bash" }),
      message("pi", "s-1", "tool", "Tool: Edit\n\nInput: {}", "2026-10-21T07:00:03.000Z", "/repo"),
      message("pi", "s-1", "assistant", "检测请求加了超时。", "2026-10-21T07:00:04.000Z", "/repo"),
      message("pi", "s-2", "user", "别的会话", "2026-10-21T08:00:00.000Z", "/repo")
    ])]);

    const session = await reader.read({ sourceId: "pi", conversationId: "s-1" });

    expect(session.title).toBe("修复权限弹窗卡死");
    expect(session.turns).toEqual([{
      question: "修复权限弹窗卡死",
      reply: "检测请求加了超时。",
      steps: ["Bash", "Edit"],
      startedAt: "2026-10-21T07:00:00.000Z"
    }]);
    await expect(reader.read({ sourceId: "pi", conversationId: "missing" })).rejects.toThrow(/Session not found/u);
    await expect(reader.read({ sourceId: "nope", conversationId: "s-1" })).rejects.toThrow(/Unknown agent source/u);
  });

  it("reads several sessions of an agent in one pass, widening once for older ones", async () => {
    const windows: number[] = [];
    // c-0 is the most recent; a scan yields only as many conversations as its window allows, like the real stores.
    const conversations = Array.from({ length: 40 }, (_, index) => `c-${index}`);
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: "/fake/codex" },
      detect: async () => true,
      scan: async function* (options) {
        windows.push(options.maxConversations ?? 0);
        for (const [index, id] of conversations.slice(0, options.maxConversations).entries()) {
          yield message("codex", id, "user", `问题 ${id}`, new Date(Date.UTC(2026, 9, 21, 8, 0, 40 - index)).toISOString(), "/repo");
        }
      }
    };
    const reader = createLocalSessionReader({ registry: createSourceRegistry([adapter]), snapshotTtlMs: 0, sessionsPerSource: 30 });

    const recent = await reader.readMany({ sourceId: "codex", conversationIds: ["c-1", "c-5", "c-1"] });
    expect(recent.sessions.map((session) => session.conversationId).sort()).toEqual(["c-1", "c-5"]);
    expect(recent.missing).toEqual([]);
    expect(windows).toEqual([30]);

    const mixed = await reader.readMany({ sourceId: "codex", conversationIds: ["c-2", "c-35", "gone"] });
    expect(mixed.sessions.map((session) => session.conversationId).sort()).toEqual(["c-2", "c-35"]);
    expect(mixed.missing).toEqual(["gone"]);
    expect(windows).toEqual([30, 30, 200]);

    await expect(reader.readMany({ sourceId: "codex", conversationIds: Array.from({ length: 51 }, (_, index) => `x-${index}`) }))
      .rejects.toThrow(/At most 50/u);
  });

  it("tells an archived session apart from one that is gone when the archive cannot be decompressed", async () => {
    const scanned: number[] = [];
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: "/fake/codex" },
      detect: async () => true,
      scan: async function* (options) {
        scanned.push(options.maxScanTargets ?? 0);
        yield message("codex", "c-live", "user", "明文会话里的问题", "2026-10-21T08:00:00.000Z", "/repo");
      }
    };
    const reader = createLocalSessionReader({
      registry: createSourceRegistry([adapter]),
      snapshotTtlMs: 0,
      // The index knows this one only has a compressed archive, this one was archived in Codex, and the "missing"
      // one answers null.
      locateSessionFile: async (sourceId, conversationId) => {
        if (sourceId !== "codex") return null;
        if (conversationId === "c-put-away") return { blocked: "userArchived" };
        return conversationId === "c-old" ? { path: "/does/not/matter.jsonl.zst", compressed: true } : null;
      }
    });

    // Archived in Codex: reading it says it is not there, the same way the list leaves it out. It never decompresses.
    await expect(reader.read({ sourceId: "codex", conversationId: "c-put-away" })).rejects.toMatchObject({
      code: "not_found"
    });

    // The archive cannot be opened (the file is gone): it says the compressed archive has no readable content rather
    // than "the task is no longer on this machine".
    await expect(reader.read({ sourceId: "codex", conversationId: "c-old" })).rejects.toMatchObject({
      code: "toolkit_unsupported"
    });
    // A batch read lists the archives it cannot open separately and reads the rest as usual; an archive need not
    // enter the scan, which could never read it anyway.
    const batch = await reader.readMany({ sourceId: "codex", conversationIds: ["c-old", "c-live", "c-put-away"] });
    expect(batch.unreadable).toEqual(["c-old"]);
    expect(batch.missing).toEqual(["c-put-away"]);
    expect(batch.sessions.map((session) => session.conversationId)).toEqual(["c-live"]);
    expect(scanned).toEqual([100]);
  });

  it("captures complete Codex turns from task_complete without displaying the marker or syncing partial replies", async () => {
    const directory = await mkdtemp(join(tmpdir(), "memmy-codex-link-"));
    try {
      const conversationId = "c-linked";
      const transcript = codexRollout(conversationId, ["succeeded", "failed", "incomplete"]);
      await writeFile(join(directory, "rollout-c-linked.jsonl"), transcript);
      const reader = readerWith([createCodexSourceAdapter({ sessionsRoot: directory })]);
      const input = { sourceId: "codex", conversationIds: [conversationId] };
      const plain = await reader.readMany(input);
      expect(plain.sessions[0]?.turns.every(turn => !turn.projectMemory)).toBe(true);
      const batch = await reader.readMany({ ...input, projectMemory: true });
      const turns = batch.sessions[0]!.turns;
      expect(turns).toHaveLength(3);
      expect(turns.map(({ projectMemory: _linked, ...visible }) => visible)).toEqual(plain.sessions[0]!.turns);
      expect(turns[0]?.steps).toEqual([]);
      expect(turns[0]?.reply).toBe("存档里的回答");
      expect(turns[0]?.projectMemory).toEqual({ id: "t-1", messages: [
        { role: "user", content: "存档里的问题", chat_time: "2026-10-01T08:00:00.000Z" },
        { role: "assistant", content: "存档里的回答", chat_time: "2026-10-01T08:00:04.000Z" }
      ] });
      expect(turns[1]?.projectMemory).toBeUndefined();
      expect(turns[2]?.projectMemory).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains Codex user images only for a linked turn, before redaction, excluding host data and file bodies", async () => {
    const directory = await mkdtemp(join(tmpdir(), "memmy-image-link-"));
    try {
      const conversationId = "c-linked";
      const url = "data:image/png;base64,iVBORw0KGgo" + "a".repeat(1025);
      const rows = codexRollout(conversationId, ["succeeded", "succeeded"]).trim().split("\n").map(row => JSON.parse(row));
      const user = rows[2].payload;
      const embedded = "iVBORw0KGgo" + "b".repeat(1025);
      user.content[0].text += ` 对比${embedded}和附件`;
      user.content.push({ type: "input_image", image_url: url },
        { type: "input_image", image_url: "data:image/png;base64,QUJD" },
        { type: "input_file", path: "/repo/spec.md", file_data: "file body" },
        { type: "input_text", text: "data:image/jpeg;base64,/9j/AAAA" });
      user.internal_chat_message_metadata_passthrough = {
        content_item_kinds: ["user.text", "user.image", "plugins.recommendations", "user.file", "user.text"]
      };
      await writeFile(join(directory, "rollout-c-linked.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
      const reader = readerWith([createCodexSourceAdapter({ sessionsRoot: directory })]);
      const input = { sourceId: "codex", conversationIds: [conversationId] };
      const plain = await reader.readMany(input);
      expect(JSON.stringify(plain)).not.toContain(url);
      const linked = await reader.readMany({ ...input, projectMemory: true });
      const turns = linked.sessions[0]!.turns;
      expect(turns[0]!.projectMemory?.images).toEqual(["data:image/png;base64," + embedded, url, "data:image/jpeg;base64,/9j/AAAA"]);
      expect(turns[0]!.projectMemory?.messages[0]?.content).toContain("对比[image 1]和附件");
      expect(turns[0]!.projectMemory?.messages[0]?.content).toContain("/repo/spec.md");
      expect(turns[1]!.projectMemory?.images).toBeUndefined();
      expect(JSON.stringify(linked)).not.toContain("file body");
      expect(turns[0]!.question).not.toContain("base64");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("lists an image-only Codex task without exposing its bytes to the picker", async () => {
    const directory = await mkdtemp(join(tmpdir(), "memmy-codex-image-"));
    try {
      const id = "c-image";
      const url = "data:image/png;base64,iVBORw0KGgo=";
      const rows = codexRollout(id).trim().split("\n").map(row => JSON.parse(row));
      rows[2].payload.content = [{ type: "input_image", image_url: url }];
      rows[2].payload.internal_chat_message_metadata_passthrough = { content_item_kinds: ["user.image"] };
      await writeFile(join(directory, "rollout-c-image.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
      const reader = readerWith([createCodexSourceAdapter({ sessionsRoot: directory })]);
      const listed = await reader.available({});
      expect(listed.sessions[0]?.conversationId).toBe(id);
      expect(JSON.stringify(listed)).not.toContain(url);
      const batch = await reader.readMany({ sourceId: "codex", conversationIds: [id], projectMemory: true });
      expect(batch.sessions[0]?.turns[0]?.projectMemory?.images).toEqual([url]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("decompresses an archived session and reads it like a plain one", async () => {
    const directory = await mkdtemp(join(tmpdir(), "memmy-archive-test-"));
    try {
      const conversationId = "c-archived";
      const archivePath = join(directory, `rollout-2026-10-01T08-00-00-${conversationId}.jsonl.zst`);
      await writeFile(archivePath, zstdCompressSync(Buffer.from(codexRollout(conversationId), "utf8")));
      const adapter: SourceAdapter = {
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: directory },
        detect: async () => true,
        // The scan only sees plaintext: an archived task never reaches scan results and can only be read through the
        // decompression path.
        scan: async function* () {}
      };
      const reader = createLocalSessionReader({
        registry: createSourceRegistry([adapter]),
        snapshotTtlMs: 0,
        locateSessionFile: async (sourceId, id) => sourceId === "codex" && id === conversationId
          ? { path: archivePath, compressed: true, workspacePath: "/repo" }
          : null
      });

      const session = await reader.read({ sourceId: "codex", conversationId });
      expect(session.title).toBe("存档里的问题");
      expect(session.workspacePath).toBe("/repo");
      expect(session.turns).toEqual([{
        question: "存档里的问题",
        reply: "存档里的回答",
        steps: [],
        startedAt: "2026-10-01T08:00:01.000Z"
      }]);

      // A batch read picks it up too, so it is no longer listed as having no readable content.
      const batch = await reader.readMany({ sourceId: "codex", conversationIds: [conversationId], projectMemory: true });
      expect(batch.sessions[0]?.turns[0]?.projectMemory?.id).toBe("t-1");
      expect(batch.unreadable).toEqual([]);
      expect(batch.sessions.map((item) => item.conversationId)).toEqual([conversationId]);
      const linked = await reader.read({ sourceId: "codex", conversationId, projectMemory: true });
      expect(linked.turns[0]?.projectMemory?.id).toBe("t-1");
      expect(linked.turns[0]?.steps).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("strips host-injected blocks and automation ids from titles", () => {
    expect(cleanQuestion("<environment_context>cwd</environment_context>帮我拉起服务")).toBe("帮我拉起服务");
    expect(cleanQuestion("Automation: MemOS 社区周报 Automation ID: abc")).toBe("MemOS 社区周报");
    // Comments and quote prefixes left behind when tasks reference each other do not belong in a title
    expect(cleanQuestion("<!-- reply 2 --> > conversation_id 写入项目记忆时还是必填？ <!-- reply --> > 否"))
      .toBe("conversation_id 写入项目记忆时还是必填？ 否");
  });

  it("does not turn harness notes into questions or titles", async () => {
    // Qoder writes interrupt markers, workspace descriptions and skill bodies into user messages; none of them is
    // something a person asked.
    expect(isInternalUserMessage("[Request interrupted by user for tool use]")).toBe(true);
    expect(isInternalUserMessage("Base directory for this skill: ~/.qoder/skills/memmy-project")).toBe(true);
    expect(isInternalUserMessage("Repository: MemOS-WorkSpace 聚合工作区\nBranch: local\n\n== Root-level Directory Tree (depth 2) ==\n.")).toBe(true);
    expect(isInternalUserMessage("Module: memmy/app\nSlug: app\nForm: leaf\n\nDirectory tree for this module's scope:")).toBe(true);
    expect(isInternalUserMessage("Do not call any more tools. Follow the original output format and provide the final answer now.")).toBe(true);
    expect(isInternalUserMessage("帮我看下部署")).toBe(false);

    const reader = readerWith([fakeAdapter("qoder", "Qoder", [
      message("qoder", "q-1", "user", "[Request interrupted by user]", "2026-10-21T07:00:00.000Z", "/repo"),
      message("qoder", "q-1", "user", "去看看决策冲突处理方案", "2026-10-21T07:00:10.000Z", "/repo"),
      message("qoder", "q-1", "assistant", "读完了。", "2026-10-21T07:00:20.000Z", "/repo"),
      message("qoder", "q-1", "user", "Base directory for this skill: ~/.qoder/skills/memmy-project\n\n# Memmy 协作项目", "2026-10-21T07:00:30.000Z", "/repo")
    ])]);
    const listed = (await reader.available({})).sessions;
    expect(listed[0]?.title).toBe("去看看决策冲突处理方案");
    expect(listed[0]?.lastQuestion).toBe("去看看决策冲突处理方案");
    expect(listed[0]?.turnCount).toBe(1);
  });

  it("uses the title the agent generated, not the first sentence the person typed", async () => {
    const reader = readerWith([fakeAdapter("pi", "Pi", [
      message("pi", "s-1", "user", "关于MemOS项目记忆这部分内容，算法这边提出了疑问，也是我心中的疑问", "2026-10-21T07:00:00.000Z", "/repo"),
      message("pi", "s-1", "assistant", "先看写入时机。", "2026-10-21T07:00:04.000Z", "/repo", {}, "Memmy项目协作记忆方案"),
      message("pi", "s-1", "user", "那 conversation_id 呢？", "2026-10-21T07:05:00.000Z", "/repo", {}, "Memmy项目协作记忆方案")
    ])]);

    const listed = (await reader.available({})).sessions;
    expect(listed[0]?.title).toBe("Memmy项目协作记忆方案");
    expect((await reader.read({ sourceId: "pi", conversationId: "s-1" })).title).toBe("Memmy项目协作记忆方案");
  });

  it("keeps the last title the agent wrote, and falls back when it wrote none", async () => {
    const reader = readerWith([fakeAdapter("codex", "Codex", [
      message("codex", "retitled", "user", "调研记忆产品", "2026-10-21T07:00:00.000Z", "/repo", {}, "旧标题"),
      message("codex", "retitled", "user", "继续", "2026-10-21T07:05:00.000Z", "/repo", {}, "调研三款记忆产品商业版"),
      message("codex", "untitled", "user", "没有原生标题的首问", "2026-10-21T08:00:00.000Z", "/repo")
    ])]);

    const titles = new Map((await reader.available({})).sessions.map((session) => [session.conversationId, session.title]));
    expect(titles.get("retitled")).toBe("调研三款记忆产品商业版");
    expect(titles.get("untitled")).toBe("没有原生标题的首问");
  });
});

function readerWith(adapters: SourceAdapter[]) {
  return createLocalSessionReader({ registry: createSourceRegistry(adapters), snapshotTtlMs: 0 });
}

function fakeAdapter(sourceId: string, displayName: string, messages: ConversationMessage[]): SourceAdapter {
  return {
    descriptor: { sourceId, displayName, builtin: true, dataPath: `/fake/${sourceId}` },
    detect: async () => true,
    scan: async function* () {
      yield* messages;
    }
  };
}

/** Stops after `maxScanTargets` conversations, the way the file-based adapters do. */
function windowedAdapter(sourceId: string, displayName: string, messages: ConversationMessage[]): SourceAdapter {
  return {
    descriptor: { sourceId, displayName, builtin: true, dataPath: `/fake/${sourceId}` },
    detect: async () => true,
    scan: async function* (options) {
      const window = options.maxScanTargets ?? Number.MAX_SAFE_INTEGER;
      const seen = new Set<string>();
      for (const entry of messages) {
        if (!seen.has(entry.conversationId)) {
          if (seen.size >= window) return;
          seen.add(entry.conversationId);
        }
        yield entry;
      }
    }
  };
}

function message(
  sourceId: string,
  conversationId: string,
  role: ConversationMessage["role"],
  content: string,
  createdAt: string,
  workspacePath: string | null,
  rawMeta: Record<string, unknown> = {},
  sessionTitle?: string
): ConversationMessage {
  return {
    messageId: `${conversationId}:${createdAt}`,
    sourceId,
    conversationId,
    role,
    content,
    createdAt,
    workspacePath,
    gitRoot: null,
    rawMeta,
    ...(sessionTitle ? { sessionTitle } : {})
  };
}

/** A final reply without task_complete is still an unfinished Codex turn. */
function codexRollout(conversationId: string, states: ("succeeded" | "failed" | "incomplete")[] = ["succeeded"]): string {
  const rows: object[] = [
    { type: "session_meta", timestamp: "2026-10-01T08:00:00.000Z", payload: { id: conversationId, cwd: "/repo" } }
  ];
  for (const [index, status] of states.entries()) {
    const turn_id = `t-${index + 1}`;
    const at = (seconds: number) => new Date(Date.UTC(2026, 9, 1, 8, index, seconds)).toISOString();
    rows.push(
      { type: "turn_context", timestamp: at(0), payload: { turn_id, cwd: "/repo" } },
      { type: "response_item", timestamp: at(1),
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "存档里的问题" }] } },
      { type: "response_item", timestamp: at(3),
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "存档里的回答" }] } }
    );
    if (status !== "incomplete") {
      rows.push({ type: "event_msg", timestamp: at(4), payload: { type: "task_complete", turn_id, status } });
    }
  }
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}
