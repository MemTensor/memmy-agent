/** Adapter tests. */
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sourceTurnFailureReason, sourceTurnFromMessages } from "@memmy/agent-source-core";
import { createCursorSourceAdapter } from "../../../../src/agent-source/adapters/cursor/index.js";
import { readCursorVscdb } from "../../../../src/agent-source/adapters/cursor/vscdb-reader.js";
import { discoverCursorWorkspaces } from "../../../../src/agent-source/adapters/cursor/workspace-discovery.js";
import { readCursorHookSourceTurn } from "../../../../src/agent-source/integration/workspace-bridge/runtime.js";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("cursor source adapter", () => {
  it("continues reading other databases when one vanishes after discovery and can replay the restored file", async () => {
    const global = createCursorGlobalStateFixture();
    const first = join(global.storageRoot, "a", "state.vscdb");
    const second = join(global.storageRoot, "z", "state.vscdb");
    for (const hash of ["a", "z"]) mkdirSync(join(global.storageRoot, hash), { recursive: true });
    for (const path of [first, second]) copyFileSync(global.stateDbPath, path);
    const adapter = createCursorSourceAdapter({ storageRoot: global.storageRoot });
    const sessionFiles = { begin: vi.fn(), finish: vi.fn(), failed: vi.fn(), shouldReplay: vi.fn((_path: string) => false) };
    const messages = await collect(adapter.scan({
      fullHistory: true,
      sessionFiles,
      onProgress: progress => {
        if (progress.phase === "read" && progress.message === "a") unlinkSync(first);
      }
    }));
    expect(messages.length).toBeGreaterThan(0);
    expect(new Set(messages.map(message => message.rawMeta.cursorStorageHash))).toEqual(new Set(["z"]));
    expect(sessionFiles.failed).toHaveBeenCalledExactlyOnceWith(first, expect.objectContaining({ code: "ENOENT" }));
    copyFileSync(global.stateDbPath, first);
    sessionFiles.shouldReplay.mockImplementation(path => path === first);
    const replayed = await collect(adapter.scan({ since: "2027-01-01T00:00:00.000Z", sessionFiles }));
    expect(replayed).toHaveLength(messages.length);
    expect(new Set(replayed.map(message => message.rawMeta.cursorStorageHash))).toEqual(new Set(["a"]));
    writeFileSync(first, "not a SQLite database");
    sessionFiles.failed.mockClear();
    await expect(collect(adapter.scan({ sessionFiles }))).rejects.toMatchObject({ code: "SQLITE_NOTADB" });
    expect(sessionFiles.failed).not.toHaveBeenCalled();
  });

  it("stages one native turn per user bubble with tools paired by tool call id", async () => {
    const globalState = createCursorGlobalStateFixture();

    const messages = await collect(readCursorVscdb(globalState.stateDbPath));
    const turn = sourceTurnFromMessages(messages.filter((message) => message.rawMeta.sourceTurnId === "bubble-user-1"));

    expect(turn).toMatchObject({
      source: "cursor",
      conversationId: "composer-1",
      turnId: "bubble-user-1",
      completionEvidence: "assistant_text:bubble-assistant-1",
      startedAt: "2026-06-01T09:04:35.523Z",
      completedAt: "2026-06-01T09:04:57.329Z",
      answer: "I can help with the Cursor global storage format.",
      status: "succeeded"
    });
    expect(turn?.query).toBe("Please remember OPENAI_API_KEY=[REDACTED:openai_api_key]");
    expect(turn?.toolCalls).toEqual([
      expect.objectContaining({ id: "call-read-1", name: "read_file_v2", status: "completed", output: "file body" })
    ]);
  });

  it("captures the same cross-chunk turn from the Hook and scan and skips a damaged index", async () => {
    const { stateDbPath } = createCursorGlobalStateFixture({ chunked: true });
    const hook = () => readCursorHookSourceTurn({
      conversationId: "composer-1", requestId: "generation-1", globalStateDbPath: stateDbPath
    });
    const scanned = sourceTurnFromMessages(await collect(readCursorVscdb(stateDbPath)));
    expect(scanned).toMatchObject({ turnId: "bubble-user-1", answer: "I can help with the Cursor global storage format." });
    expect((await hook()).turn).toEqual(scanned);

    const db = new DatabaseSync(stateDbPath);
    try {
      db.prepare("DELETE FROM cursorDiskKV WHERE key = ?").run("composerConvHeaders:composer-1:000001");
    } finally {
      db.close();
    }
    expect((await hook()).turn).toBeNull();
    expect(await collect(readCursorVscdb(stateDbPath))).toEqual([]);
  });

  it("keeps a turn without a closing assistant text unsubmitted so the scan can retry it", async () => {
    const globalState = createCursorGlobalStateFixture({ closingAssistantText: "" });

    const messages = await collect(readCursorVscdb(globalState.stateDbPath));

    expect(sourceTurnFromMessages(messages)).toBeNull();
    expect(sourceTurnFailureReason(messages)).toBe("turn_incomplete");
  });

  it("does not stage subagent chats", async () => {
    const globalState = createCursorGlobalStateFixture({ isSubagent: true });

    await expect(collect(readCursorVscdb(globalState.stateDbPath))).resolves.toEqual([]);
  });

  it("reads a chat whose header list Cursor keeps in composerConvHeaders rows", async () => {
    const globalState = createCursorGlobalStateFixture({ chunkedHeaders: 2 });

    const messages = await collect(readCursorVscdb(globalState.stateDbPath));
    const turn = sourceTurnFromMessages(messages.filter((message) => message.rawMeta.sourceTurnId === "bubble-user-1"));

    expect(turn).toMatchObject({
      source: "cursor",
      conversationId: "composer-1",
      turnId: "bubble-user-1",
      answer: "I can help with the Cursor global storage format.",
      status: "succeeded"
    });
    // The tool bubble travels with the turn it was run in, whichever chunk carried its header.
    expect(turn?.toolCalls).toEqual([
      expect.objectContaining({ id: "call-read-1", name: "read_file_v2", output: "file body" })
    ]);
  });

  it("treats a workspace database without chat tables as an empty history", async () => {
    const workspace = createCursorWorkspaceFixture();

    await expect(collect(readCursorVscdb(workspace.stateDbPath))).resolves.toEqual([]);
  });

  it("discovers Cursor workspaces with workspace path and git root", async () => {
    const workspace = createCursorWorkspaceFixture();

    const discovered = await discoverCursorWorkspaces({
      storageRoot: workspace.storageRoot
    });

    expect(discovered).toEqual([
      expect.objectContaining({
        storageHash: "cursor-hash-1",
        workspacePath: workspace.projectPath,
        gitRoot: workspace.projectPath,
        stateDbPath: workspace.stateDbPath
      })
    ]);
  });

  it("treats a missing workspace storage directory as an empty history", async () => {
    const storageRoot = join(tmpdir(), `memmy-missing-cursor-${crypto.randomUUID()}`);

    await expect(discoverCursorWorkspaces({ storageRoot })).resolves.toEqual([]);
    await expect(collect(createCursorSourceAdapter({ storageRoot }).scan({}))).resolves.toEqual([]);
  });

  it("streams staged ConversationMessage values from globalStorage and reports progress", async () => {
    const globalState = createCursorGlobalStateFixture();
    const progressPhases: string[] = [];
    const adapter = createCursorSourceAdapter({
      storageRoot: globalState.storageRoot,
      globalStateDbPath: globalState.stateDbPath
    });

    const messages = await collect(adapter.scan({ onProgress: (progress) => progressPhases.push(progress.phase) }));

    expect(messages).toEqual([
      expect.objectContaining({
        messageId: "bubble-user-1",
        sourceId: "cursor",
        conversationId: "composer-1",
        role: "user",
        content: "Please remember OPENAI_API_KEY=[REDACTED:openai_api_key]",
        workspacePath: null,
        gitRoot: null
      }),
      expect.objectContaining({ messageId: "bubble-tool-1", sourceId: "cursor", role: "tool" }),
      expect.objectContaining({
        messageId: "bubble-assistant-1",
        sourceId: "cursor",
        conversationId: "composer-1",
        role: "assistant",
        content: "I can help with the Cursor global storage format."
      })
    ]);
    expect(messages.every((message) => message.rawMeta.sourceTurnState === "complete")).toBe(true);
    expect(progressPhases).toEqual(expect.arrayContaining(["discover", "read", "redact", "emit", "done"]));
  });
});

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];

  for await (const value of iterable) {
    values.push(value);
  }

  return values;
}

function createCursorWorkspaceFixture(): {
  storageRoot: string;
  projectPath: string;
  stateDbPath: string;
} {
  tempDir = mkdtempSync(join(tmpdir(), "memmy-cursor-source-"));
  const storageRoot = join(tempDir, "workspaceStorage");
  const storagePath = join(storageRoot, "cursor-hash-1");
  const projectPath = join(tempDir, "project");
  const stateDbPath = join(storagePath, "state.vscdb");

  mkdirSync(join(projectPath, ".git"), { recursive: true });
  mkdirSync(storagePath, { recursive: true });
  writeFileSync(
    join(storagePath, "workspace.json"),
    JSON.stringify({ folder: pathToFileURL(projectPath).href }),
    "utf8"
  );

  const db = new DatabaseSync(stateDbPath);
  try {
    db.exec(readFileSync(join(import.meta.dirname, "__fixtures__", "cursor", "state.sql"), "utf8"));
  } finally {
    db.close();
  }

  return { storageRoot, projectPath, stateDbPath };
}

/** Mirrors Cursor globalStorage: a composerHeaders row plus composerData and bubble rows. */
function createCursorGlobalStateFixture(
  options: { closingAssistantText?: string; isSubagent?: boolean; chunkedHeaders?: number; chunked?: boolean } = {}
): {
  storageRoot: string;
  stateDbPath: string;
} {
  tempDir = mkdtempSync(join(tmpdir(), "memmy-cursor-global-source-"));
  const storageRoot = join(tempDir, "workspaceStorage");
  const globalStoragePath = join(tempDir, "globalStorage");
  const stateDbPath = join(globalStoragePath, "state.vscdb");

  mkdirSync(storageRoot, { recursive: true });
  mkdirSync(globalStoragePath, { recursive: true });

  const bubbles = [
    {
      bubbleId: "bubble-user-1",
      type: 1 as const,
      text: "Please remember OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCD",
      createdAt: "2026-06-01T09:04:35.523Z",
      requestId: "generation-1"
    },
    { bubbleId: "bubble-thinking-1", type: 2 as const, text: "", createdAt: "2026-06-01T09:04:50.100Z" },
    {
      bubbleId: "bubble-tool-1",
      type: 2 as const,
      text: "",
      createdAt: "2026-06-01T09:04:52.000Z",
      toolFormerData: {
        toolCallId: "call-read-1",
        name: "read_file_v2",
        status: "completed",
        rawArgs: "{\"path\":\"/tmp/example.md\"}",
        result: "file body"
      }
    },
    {
      bubbleId: "bubble-assistant-1",
      type: 2 as const,
      text: options.closingAssistantText ?? "I can help with the Cursor global storage format.",
      createdAt: "2026-06-01T09:04:57.329Z"
    }
  ];

  const db = new DatabaseSync(stateDbPath);
  try {
    db.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.exec("CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, isSubagent INTEGER, subagentTypeName TEXT)");
    db.prepare("INSERT INTO composerHeaders (composerId, isSubagent, subagentTypeName) VALUES (?, ?, ?)")
      .run("composer-1", options.isSubagent ? 1 : 0, options.isSubagent ? "explore" : "");
    const headers = bubbles.map(({ bubbleId, type, createdAt }) => ({ bubbleId, type, createdAt }));
    const chunkCount = options.chunked ? 2 : options.chunkedHeaders ?? 0;
    const size = options.chunked ? 2 : chunkCount ? Math.ceil(headers.length / chunkCount) : 0;
    const insert = db.prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)");
    insert.run("composerData:composer-1", JSON.stringify({
      composerId: "composer-1",
      fullConversationHeadersOnly: chunkCount ? [] : headers,
      ...(options.chunked ? { headerLog: { chunkSize: size, chunkCount, count: headers.length } } : {})
    }));
    if (chunkCount) {
      for (let index = 0; index < chunkCount; index += 1) {
        insert.run(`composerConvHeaders:composer-1:${String(index).padStart(6, "0")}`,
          JSON.stringify(headers.slice(index * size, (index + 1) * size)));
      }
    }
    for (const bubble of bubbles) {
      db.prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)").run(
        `bubbleId:composer-1:${bubble.bubbleId}`,
        JSON.stringify({ _v: 3, ...bubble })
      );
    }
  } finally {
    db.close();
  }

  return { storageRoot, stateDbPath };
}
