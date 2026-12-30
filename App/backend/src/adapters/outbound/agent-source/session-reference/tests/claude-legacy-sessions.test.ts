import { describe, expect, it } from "vitest";
import { appendFile, mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { createClaudeCodeSourceAdapter } from "@memmy/agent-source-readers/adapters/claude-code/index";
import { claudeQuestionText } from "../claude-question.js";
import { readClaudeSessionFile } from "../claude-transcript.js";
import { createSourceRegistry } from "@memmy/agent-source-readers/adapters/source-registry";
import { createLocalSessionReader, readRecentSessions } from "../local-session-reader.js";
import { createSessionGrouper } from "../session-group.js";
import { listJsonlSessions } from "../session-metadata/jsonl-facts.js";
import { planJsonlSessions } from "../session-metadata/jsonl-sources.js";

/** A Claude Code adapter over one temporary projects directory; the scan is never used by these paths. */
function adapterAt(root: string, id = "claude_code"): SourceAdapter {
  return {
    descriptor: { sourceId: id, displayName: "Claude Code", dataPath: root, builtin: true },
    detect: async () => true,
    scan: async function* scan() { /* not used */ }
  } as unknown as SourceAdapter;
}

const base = { sessionId: "session-1", cwd: "/repo/saas", timestamp: "2026-11-10T09:00:00.000Z" };

/** A prompt as Claude writes it before 2.1.183: no origin, no promptSource. */
const legacyUser = (text: string, at = base.timestamp) => ({
  ...base, type: "user", uuid: `${text}-${at}`, timestamp: at, message: { role: "user", content: text }
});

/** A prompt as Claude writes it now. */
const markedUser = (text: string, at = base.timestamp) => ({
  ...base, type: "user", uuid: `${text}-${at}`, timestamp: at, origin: { kind: "human" },
  message: { role: "user", content: [{ type: "text", text }] }
});

const assistant = (text: string, at = base.timestamp, blocks: unknown[] = []) => ({
  ...base, type: "assistant", uuid: `a-${at}`, timestamp: at,
  message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }, ...blocks] }
});

const toolResult = (at = base.timestamp) => ({
  ...base, type: "user", uuid: `r-${at}`, timestamp: at,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok" }] }
});

describe("claude question rule", () => {
  it("counts a prompt written before any origin mark", () => {
    expect(claudeQuestionText(legacyUser("saas 方案 review 继续")).trim()).toBe("saas 方案 review 继续");
  });

  it("counts a prompt marked as human", () => {
    expect(claudeQuestionText(markedUser("继续评审"))).toBe("继续评审");
  });

  it("keeps turns the harness started out", () => {
    expect(claudeQuestionText({ ...legacyUser("后台任务完成"), origin: { kind: "task-notification" } })).toBe("");
    expect(claudeQuestionText({ ...legacyUser("团队消息"), origin: { kind: "coordinator" } })).toBe("");
    expect(claudeQuestionText({ ...legacyUser("另一台设备发来"), origin: { kind: "peer" } })).toBe("");
    expect(claudeQuestionText({ ...legacyUser("自动续跑"), origin: { kind: "auto-continuation" } })).toBe("");
    expect(claudeQuestionText({ ...legacyUser("合成的输入"), origin: { kind: "unclassified" } })).toBe("");
  });

  it("counts a prompt the desktop app drives through the SDK", () => {
    // Measured on this machine: the desktop app writes 995 prompts with promptSource "sdk". Treating only "typed"
    // and "queued" as human dropped every one of them.
    expect(claudeQuestionText({ ...markedUser("桌面端发出的问题"), promptSource: "sdk" })).toBe("桌面端发出的问题");
  });

  it("keeps host prompts out", () => {
    expect(claudeQuestionText({ ...legacyUser("系统注入"), promptSource: "system" })).toBe("");
    expect(claudeQuestionText({ ...legacyUser("元数据行"), isMeta: true })).toBe("");
    expect(claudeQuestionText({ ...legacyUser("子 Agent 的行"), isSidechain: true })).toBe("");
  });

  it("ignores a tool result, which is also written as a user row", () => {
    expect(claudeQuestionText(toolResult())).toBe("");
  });

  it("ignores text the harness wrote itself", () => {
    expect(claudeQuestionText(legacyUser("<local-command-stdout>ok</local-command-stdout>"))).toBe("");
    expect(claudeQuestionText(legacyUser("Caveat: the messages below were generated…"))).toBe("");
    expect(claudeQuestionText(legacyUser("This session is being continued from a previous conversation"))).toBe("");
    expect(claudeQuestionText(legacyUser("[Request interrupted by user]"))).toBe("");
  });

  it("counts a prompt typed while the agent was working", () => {
    expect(claudeQuestionText({
      ...base, type: "attachment", attachment: { type: "queued_command", prompt: "补充一句", origin: { kind: "human" } }
    })).toBe("补充一句");
  });
});

describe("claude sessions written before prompts were marked", () => {
  it("lists a task whose rows carry no origin mark", async () => {
    const root = await mkdtemp(join(tmpdir(), "claude-legacy-"));
    try {
      const project = join(root, "-repo-saas");
      await mkdir(project, { recursive: true });
      await writeFile(join(project, "session-1.jsonl"), [
        legacyUser("saas 方案 review", "2026-11-10T09:00:00.000Z"),
        toolResult("2026-11-10T09:00:30.000Z"),
        assistant("已经读过两份文档", "2026-11-10T09:01:00.000Z")
      ].map((row) => JSON.stringify(row)).join("\n"));
      // A fork made after the format change: its rows carry the mark.
      await writeFile(join(project, "session-2.jsonl"), [
        { ...markedUser("saas方案review (fork)", "2026-12-01T19:53:00.000Z"), sessionId: "session-2" },
        { ...assistant("新建一份写进去", "2026-12-01T19:54:00.000Z"), sessionId: "session-2" }
      ].map((row) => JSON.stringify(row)).join("\n"));

      const plan = await planJsonlSessions(adapterAt(root), 100);
      expect(plan).not.toBeNull();
      const sessions = await listJsonlSessions(adapterAt(root), plan!.source, plan!.files, 100);
      expect(sessions.map((session) => session.conversationId).sort()).toEqual(["session-1", "session-2"]);
      expect(sessions.map((session) => session.title)).toEqual(expect.arrayContaining(["saas 方案 review", "saas方案review (fork)"]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads an old task directly for upload", async () => {
    const root = await mkdtemp(join(tmpdir(), "claude-legacy-batch-"));
    try {
      const project = join(root, "-repo-saas");
      await mkdir(project, { recursive: true });
      await writeFile(join(project, "session-1.jsonl"), [
        { ...legacyUser("saas 方案 review", "2026-11-10T09:00:00.000Z"), sessionId: undefined },
        assistant("已经读过两份文档", "2026-11-10T09:01:00.000Z")
      ].map((row) => JSON.stringify(row)).join("\n"));

      const reader = createLocalSessionReader({
        registry: createSourceRegistry([adapterAt(root)]),
        snapshotTtlMs: 0
      });
      const outcome = await reader.readMany({ sourceId: "claude_code", conversationIds: ["session-1"] });

      expect(outcome.missing).toEqual([]);
      expect(outcome.sessions).toHaveLength(1);
      expect(outcome.sessions[0]).toMatchObject({ conversationId: "session-1", title: "saas 方案 review" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads the same task's turns, replies and steps for an upload", async () => {
    const root = await mkdtemp(join(tmpdir(), "claude-legacy-read-"));
    try {
      const filePath = join(root, "session-1.jsonl");
      await writeFile(filePath, [
        { ...legacyUser("saas 方案 review", "2026-11-10T09:00:00.000Z") },
        { ...assistant("", "2026-11-10T09:00:20.000Z", [{ type: "tool_use", id: "call-1", name: "Read", input: {} }]) },
        toolResult("2026-11-10T09:00:30.000Z"),
        assistant("已经读过两份文档", "2026-11-10T09:01:00.000Z"),
        // A prompt typed mid-turn: written as an attachment, still a question of its own.
        { ...base, type: "attachment", timestamp: "2026-11-10T09:02:00.000Z",
          attachment: { type: "queued_command", prompt: "顺便看下管理端技术方案", origin: { kind: "human" } } },
        assistant("已补看", "2026-11-10T09:03:00.000Z")
      ].map((row) => JSON.stringify(row)).join("\n"));

      const adapter = adapterAt(root);
      const session = await readClaudeSessionFile(adapter, createSessionGrouper(adapter), filePath);
      expect(session).not.toBeNull();
      expect(session!.title).toBe("saas 方案 review");
      expect(session!.lastQuestion).toBe("顺便看下管理端技术方案");
      expect(session!.turns).toHaveLength(2);
      expect(session!.turns[0]).toMatchObject({ question: "saas 方案 review", reply: "已经读过两份文档", steps: ["Read"] });
      expect(session!.workspacePath).toBe("/repo/saas");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/** A desktop fork copies the record objects as-is, including their IDs and title metadata. */
async function withForkedSessions(run: (root: string, parentFile: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "claude-fork-"));
  try {
    const project = join(root, "-repo-saas");
    await mkdir(project, { recursive: true });
    const copied = Array.from({ length: 301 }, (_, index) => {
      const time = new Date(Date.UTC(2026, 10, 10, 9, index)).toISOString();
      return [markedUser(`Parent history ${index + 1}`, time), assistant(`Parent reply ${index + 1}`, time)];
    }).flat();
    const inherited = [...copied, { type: "custom-title", sessionId: "session-1", customTitle: "Parent title" }];
    const parentFile = join(project, "session-1.jsonl");
    await writeFile(parentFile, jsonl(inherited));
    // Including a draft with only copied history verifies that the fallback must not list it as a real task.
    const forkFile = join(project, "session-2.jsonl");
    await writeFile(forkFile, jsonl([
      ...inherited,
      { ...markedUser("Fork question", "2026-12-01T09:01:00.000Z"), sessionId: "session-2" },
      { ...assistant("Fork reply", "2026-12-01T09:02:00.000Z"), sessionId: "session-2" },
      { type: "ai-title", sessionId: "session-2", aiTitle: "Fork title" },
      markedUser("Foreign row after the fork", "2026-12-02T09:01:00.000Z"),
      assistant("Foreign reply after the fork", "2026-12-02T09:02:00.000Z")
    ]));
    await writeFile(join(project, "session-3.jsonl"), jsonl(inherited));
    await utimes(forkFile, 1796000001, 1796000001);
    await utimes(parentFile, 1796000002, 1796000002);
    await run(root, parentFile);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function jsonl(rows: object[]): string {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function createClaudeReader(root: string) {
  const adapter = createClaudeCodeSourceAdapter({ projectsRoot: root });
  const reader = createLocalSessionReader({ registry: createSourceRegistry([adapter]), snapshotTtlMs: 0 });
  return { adapter, reader };
}

describe("Claude desktop forks", () => {
  it("uses each file's own questions and title in the picker, including after an append", async () => {
    await withForkedSessions(async (root, parentFile) => {
      const { adapter, reader } = createClaudeReader(root);
      const sourceIds = ["claude_code"];
      const { sessions } = await reader.available({ sourceIds, fresh: true });
      expect(sessions).toHaveLength(2);
      expect(sessions.find((item) => item.conversationId === "session-1")).toMatchObject({
        title: "Parent title", lastQuestion: "Parent history 301", turnCount: 301
      });
      expect(sessions.find((item) => item.conversationId === "session-2")).toMatchObject({
        title: "Fork title", lastQuestion: "Fork question", turnCount: 302
      });
      const fallback = await readRecentSessions(adapter, 100, { preferMetadata: false });
      expect(fallback.map((item) => [item.conversationId, item.title]).sort()).toEqual([
        ["session-1", "Parent title"], ["session-2", "Fork title"]
      ]);

      await appendFile(parentFile, jsonl([
        assistant("A late reply", "2026-12-03T09:00:00.000Z"),
        { type: "ai-title", sessionId: "session-1", aiTitle: "Lower priority title" }
      ]));
      const updated = await reader.available({ sourceIds, fresh: true });
      expect(updated.sessions.find((item) => item.conversationId === "session-1")).toMatchObject({
        title: "Parent title", lastQuestion: "Parent history 301", updatedAt: "2026-12-03T09:00:00.000Z"
      });
      expect(updated.sessions.find((item) => item.conversationId === "session-2")?.updatedAt)
        .toBe("2026-12-01T09:02:00.000Z");
    });
  });

  it("keeps the copied prefix only in the fork and the newest parent turn in the upload window", async () => {
    await withForkedSessions(async (root, parentFile) => {
      const { reader } = createClaudeReader(root);
      await appendFile(parentFile, jsonl([
        markedUser("Continue on the parent", "2026-12-03T09:02:00.000Z"),
        assistant("Parent continuation", "2026-12-03T09:03:00.000Z")
      ]));
      const batch = await reader.readMany({ sourceId: "claude_code", conversationIds: ["session-1", "session-2", "session-3"] });
      expect(batch.missing).toEqual(["session-3"]);
      const parent = batch.sessions.find((item) => item.conversationId === "session-1");
      expect(parent?.title).toBe("Parent title");
      expect(parent?.turns).toHaveLength(302);
      expect(parent?.turns.slice(-300).at(-1)).toMatchObject({ question: "Continue on the parent", reply: "Parent continuation" });
      const fork = await reader.read({ sourceId: "claude_code", conversationId: "session-2" });
      expect(fork.title).toBe("Fork title");
      expect(fork.turns).toHaveLength(302);
      expect(fork.turns[0]).toMatchObject({ question: "Parent history 1", reply: "Parent reply 1" });
      expect(fork.turns[300]).toMatchObject({ question: "Parent history 301", reply: "Parent reply 301" });
      expect(fork.turns.at(-1)).toMatchObject({ question: "Fork question", reply: "Fork reply" });
      expect(fork.turns.some((turn) => turn.question === "Continue on the parent")).toBe(false);
      expect(parent?.turns.some((turn) => turn.question === "Fork question")).toBe(false);
    });
  });
});
