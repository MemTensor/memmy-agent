/** Adapter tests. */
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { sourceTurnFailureReason, sourceTurnFromMessages } from "@memmy/agent-source-core";
import { createClaudeCodeSourceAdapter } from "../../../../src/agent-source/adapters/claude-code/index.js";
import { discoverClaudeCodeSessions } from "../../../../src/agent-source/adapters/claude-code/project-discovery.js";
import { readClaudeCodeTranscript } from "../../../../src/agent-source/adapters/claude-code/transcript-reader.js";

let tempDir: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("claude code source adapter", () => {
  it("stages one native turn per human prompt with tools paired by tool_use id", async () => {
    const fixture = createFixture();

    const messages = await collect(readClaudeCodeTranscript(fixture.sessionFilePath));
    const turn = sourceTurnFromMessages(messages);

    expect(turn).toMatchObject({
      source: "claude_code",
      conversationId: "session-1",
      turnId: "prompt-1",
      completionEvidence: "turn_duration:duration-uuid",
      startedAt: "2026-05-29T10:00:00.000Z",
      completedAt: "2026-05-29T10:00:03.000Z",
      answer: "I will inspect files.\nThen patch.",
      status: "succeeded"
    });
    expect(turn?.query).toBe("Please use ANTHROPIC_API_KEY=[REDACTED:anthropic_api_key]");
    expect(turn?.toolCalls).toEqual([
      expect.objectContaining({ id: "toolu_read_1", name: "Read", output: "file body" })
    ]);
  });

  it("keeps a turn with an unanswered tool call unsubmitted so the scan can retry it", async () => {
    const fixture = createFixture({ withToolResult: false });

    const messages = await collect(readClaudeCodeTranscript(fixture.sessionFilePath));

    expect(sourceTurnFromMessages(messages)).toBeNull();
    expect(sourceTurnFailureReason(messages)).toBe("turn_incomplete");
  });

  it("does not stage sidechain rows as main session turns", async () => {
    const fixture = createFixture({ sidechain: true });

    await expect(collect(readClaudeCodeTranscript(fixture.sessionFilePath))).resolves.toEqual([]);
  });

  it("discovers session files and streams redacted conversation messages", async () => {
    const fixture = createFixture();
    const phases: string[] = [];
    const adapter = createClaudeCodeSourceAdapter({ projectsRoot: fixture.projectsRoot });

    await expect(discoverClaudeCodeSessions({ root: fixture.projectsRoot })).resolves.toEqual([
      expect.objectContaining({ sessionFilePath: fixture.sessionFilePath, workspacePath: fixture.workspacePath })
    ]);

    const messages = await collect(adapter.scan({ onProgress: (progress) => phases.push(progress.phase) }));

    expect(messages).toEqual([
      expect.objectContaining({
        sourceId: "claude_code",
        role: "user",
        content: "Please use ANTHROPIC_API_KEY=[REDACTED:anthropic_api_key]",
        workspacePath: fixture.workspacePath
      }),
      expect.objectContaining({ sourceId: "claude_code", role: "assistant" }),
      expect.objectContaining({ sourceId: "claude_code", role: "tool" }),
      expect.objectContaining({ sourceId: "claude_code", role: "tool" })
    ]);
    expect(messages.every((message) => message.rawMeta.sourceTurnState === "complete")).toBe(true);
    expect(phases).toEqual(expect.arrayContaining(["discover", "read", "redact", "emit", "done"]));
  });

  it("continues when a discovered file disappears before open and preserves the next title", async () => {
    const fixture = createFixture();
    const gone = join(dirname(fixture.sessionFilePath), "0-gone.jsonl");
    copyFileSync(fixture.sessionFilePath, gone);
    const titled = join(dirname(fixture.sessionFilePath), "1-titled.jsonl");
    copyFileSync(fixture.sessionFilePath, titled);
    unlinkSync(fixture.sessionFilePath);
    await fs.appendFile(titled, '\n{"type":"custom-title","customTitle":"A useful session title"}\n');
    const failed = vi.fn();
    const messages = await collect(createClaudeCodeSourceAdapter({ projectsRoot: fixture.projectsRoot }).scan({
      sessionFiles: { begin: vi.fn(), finish: vi.fn(), failed, shouldReplay: () => false },
      onProgress(progress) {
        if (progress.phase === "read" && progress.message === gone) unlinkSync(gone);
      }
    }));
    expect(failed).toHaveBeenCalledExactlyOnceWith(gone, expect.objectContaining({ code: "ENOENT" }));
    expect(messages).toHaveLength(4);
    expect(messages.every(message => message.sessionTitle === "A useful session title")).toBe(true);
  });

  it.each(["ENOENT", "EACCES"])("continues discovery when stat on one listed file returns %s", async code => {
    const fixture = createFixture();
    const unstable = join(dirname(fixture.sessionFilePath), "unstable.jsonl");
    copyFileSync(fixture.sessionFilePath, unstable);
    const stat = fs.stat;
    vi.spyOn(fs, "stat").mockImplementation(async (path, options) => {
      if (path === unstable) throw Object.assign(new Error("session unavailable"), { code, path });
      return stat(path, options);
    });
    syncBuiltinESMExports();
    const failed = vi.fn();
    const sessions = await discoverClaudeCodeSessions({
      root: fixture.projectsRoot,
      sessionFiles: { begin: vi.fn(), finish: vi.fn(), failed, shouldReplay: () => false }
    });
    expect(failed).toHaveBeenCalledExactlyOnceWith(unstable, expect.objectContaining({ code }));
    expect(sessions.map(session => session.sessionFilePath)).toEqual([fixture.sessionFilePath]);
  });

  it("keeps directory permission errors at source scope", async () => {
    const { projectsRoot } = createFixture();
    const denied = Object.assign(new Error("projects root denied"), { code: "EACCES", path: projectsRoot });
    vi.spyOn(fs, "readdir").mockRejectedValueOnce(denied);
    syncBuiltinESMExports();
    const failed = vi.fn();
    const options = { sessionFiles: { begin: vi.fn(), finish: vi.fn(), failed, shouldReplay: () => false } };
    await expect(collect(createClaudeCodeSourceAdapter({ projectsRoot }).scan(options))).rejects.toBe(denied);
    expect(failed).not.toHaveBeenCalled();
    expect(fs.readdir).toHaveBeenCalledWith(projectsRoot, { withFileTypes: true });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps permission loss after discovery at source scope", async () => {
      const { projectsRoot } = createFixture();
      const failed = vi.fn();
      try {
        await expect(collect(createClaudeCodeSourceAdapter({ projectsRoot }).scan({
          onProgress: progress => { if (progress.phase === "read") chmodSync(projectsRoot, 0o000); },
          sessionFiles: { begin: vi.fn(), finish: vi.fn(), failed, shouldReplay: () => false }
        }))).rejects.toMatchObject({ code: "EACCES", path: projectsRoot });
        expect(failed).not.toHaveBeenCalled();
      } finally {
        chmodSync(projectsRoot, 0o700);
      }
    }
  );

  it("treats a missing projects directory as an empty history", async () => {
    const projectsRoot = join(tmpdir(), `memmy-missing-claude-${crypto.randomUUID()}`);

    await expect(discoverClaudeCodeSessions({ root: projectsRoot })).resolves.toEqual([]);
    await expect(collect(createClaudeCodeSourceAdapter({ projectsRoot }).scan({}))).resolves.toEqual([]);
  });

  it("throws AbortError when scan is aborted before reading", async () => {
    const fixture = createFixture();
    const controller = new AbortController();
    controller.abort();

    await expect(collect(createClaudeCodeSourceAdapter({ projectsRoot: fixture.projectsRoot }).scan({ signal: controller.signal }))).rejects.toMatchObject({
      name: "AbortError"
    });
  });
});

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) {
    values.push(value);
  }

  return values;
}

/** Mirrors a Claude Code session file: a human prompt, assistant text, a tool exchange, then turn_duration. */
function createFixture(options: { withToolResult?: boolean; sidechain?: boolean } = {}): {
  projectsRoot: string;
  workspacePath: string;
  sessionFilePath: string;
} {
  tempDir = mkdtempSync(join(tmpdir(), "memmy-claude-code-"));
  const projectsRoot = join(tempDir, "projects");
  const workspacePath = join(tempDir, "project");
  const projectDirectory = join(projectsRoot, "-tmp-project");
  const sessionFilePath = join(projectDirectory, "session-1.jsonl");
  const shared = { sessionId: "session-1", cwd: workspacePath, isSidechain: options.sidechain === true };

  mkdirSync(join(workspacePath, ".git"), { recursive: true });
  mkdirSync(projectDirectory, { recursive: true });
  const rows: unknown[] = [
    { type: "summary", summary: "skip", sessionId: "session-1" },
    {
      ...shared,
      type: "user",
      origin: { kind: "human" },
      promptId: "prompt-1",
      message: { role: "user", content: "Please use ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN" },
      uuid: "user-uuid",
      timestamp: "2026-05-29T10:00:00.000Z"
    },
    {
      ...shared,
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "I will inspect files." },
          { type: "thinking", thinking: "internal reasoning that never becomes the answer" },
          { type: "tool_use", id: "toolu_read_1", name: "Read", input: { file_path: "/tmp/example.md" } },
          { type: "text", text: "Then patch." }
        ]
      },
      uuid: "assistant-uuid",
      timestamp: "2026-05-29T10:00:01.000Z"
    }
  ];
  if (options.withToolResult !== false) {
    rows.push({
      ...shared,
      type: "user",
      promptId: "prompt-1",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read_1", content: "file body" }] },
      uuid: "tool-result-uuid",
      timestamp: "2026-05-29T10:00:02.000Z"
    });
    rows.push({ ...shared, type: "system", subtype: "turn_duration", uuid: "duration-uuid", timestamp: "2026-05-29T10:00:03.000Z" });
  }
  writeFileSync(sessionFilePath, rows.map((row) => JSON.stringify(row)).join("\n"), "utf8");

  return { projectsRoot, workspacePath, sessionFilePath };
}
