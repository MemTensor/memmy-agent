import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeepseekHarnessSourceAdapter, readDeepseekHarnessSession } from "../../../../src/agent-source/adapters/deepseek-harness/index.js";

const openAiKeyFixture = ["sk-", "abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMN"].join("");
const secretMessageFixture = `Remember OPENAI_API_KEY=${openAiKeyFixture}`;
let tempDir: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("DeepSeek Harness source adapter", () => {
  it.each(["ENOENT", "EACCES"])("continues after one snapshot fails with %s and can replay it below the cursor", async code => {
    const fixture = createFixture("session.jsonl");
    const failedPath = fixture.sessionFilePath;
    const content = readFileSync(failedPath, "utf8");
    const other = join(dirname(dirname(failedPath)), "dsh-session-2", "session.jsonl");
    mkdirSync(dirname(other), { recursive: true });
    writeFileSync(other, content.replaceAll("dsh-session-1", "dsh-session-2"));
    const readFile = fs.readFile;
    vi.spyOn(fs, "readFile").mockImplementation(async (path, options) => {
      if (path === failedPath && code === "EACCES") throw Object.assign(new Error("read denied"), { code });
      return readFile(path, options);
    });
    syncBuiltinESMExports();
    const sessionFiles = { begin: vi.fn(), finish: vi.fn(), failed: vi.fn(), shouldReplay: vi.fn((_path: string) => false) };
    const adapter = createDeepseekHarnessSourceAdapter({ rootDirectory: fixture.rootDirectory });
    const initial = await collect(adapter.scan({
      sessionFiles,
      onProgress: progress => {
        if (code === "ENOENT" && progress.phase === "read" && progress.message === failedPath) unlinkSync(failedPath);
      }
    }));
    expect(initial.map(message => message.conversationId)).toEqual(["dsh-session-2", "dsh-session-2"]);
    expect(sessionFiles.failed).toHaveBeenCalledExactlyOnceWith(failedPath, expect.objectContaining({ code }));
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    writeFileSync(failedPath, content);
    const backup = `${failedPath}.bak-1`;
    writeFileSync(backup, content);
    sessionFiles.shouldReplay.mockImplementation(path => path === failedPath || path === backup);
    sessionFiles.begin.mockClear();
    const replayed = await collect(adapter.scan({ since: "2027-01-01T00:00:00.000Z", sessionFiles }));
    expect(replayed.map(message => message.conversationId)).toEqual(["dsh-session-1", "dsh-session-1"]);
    expect(sessionFiles.begin).toHaveBeenCalledWith(failedPath, [backup]);
  });

  it("reads independently compressed Zstandard frames and ignores plugin context", async () => {
    const fixture = createFixture("session.jsonl.zstd");

    const messages = await readDeepseekHarnessSession(fixture.sessionFilePath);

    expect(messages).toEqual([
      expect.objectContaining({
        messageId: "user-1",
        conversationId: "dsh-session-1",
        role: "user",
        content: secretMessageFixture,
        workspacePath: fixture.workspacePath
      }),
      expect.objectContaining({
        messageId: "assistant-1",
        conversationId: "dsh-session-1",
        role: "assistant",
        content: "Done from DeepSeek Harness",
        workspacePath: fixture.workspacePath
      })
    ]);
  });

  it("ignores an incomplete trailing Zstandard frame", async () => {
    const fixture = createFixture("session.jsonl.zstd");
    const incompleteFrame = zstdCompressSync(Buffer.from(JSON.stringify({
      type: "user/message",
      seq: 5,
      time: 1780404003000,
      data: {
        id: "incomplete-user",
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: "This frame is still being written" }]
      }
    }) + "\n"));
    appendFileSync(fixture.sessionFilePath, incompleteFrame.subarray(0, incompleteFrame.length - 8));

    const messages = await readDeepseekHarnessSession(fixture.sessionFilePath);

    expect(messages.map((message) => message.messageId)).toEqual(["user-1", "assistant-1"]);
  });

  it("discovers sessions and redacts secrets during source scans", async () => {
    const fixture = createFixture("session.jsonl");
    const adapter = createDeepseekHarnessSourceAdapter({ rootDirectory: fixture.rootDirectory });

    await expect(adapter.detect()).resolves.toBe(true);
    const messages = await collect(adapter.scan({}));

    expect(messages).toEqual([
      expect.objectContaining({
        sourceId: "deepseek_harness",
        role: "user",
        content: "Remember OPENAI_API_KEY=[REDACTED:openai_api_key]",
        workspacePath: fixture.workspacePath
      }),
      expect.objectContaining({
        sourceId: "deepseek_harness",
        role: "assistant",
        content: "Done from DeepSeek Harness",
        workspacePath: fixture.workspacePath
      })
    ]);
  });

  it("discovers only the newest session generation in a directory", async () => {
    const fixture = createFixture("session.jsonl");
    writeFileSync(join(fixture.sessionFilePath.replace(/session\.jsonl$/u, "session.v1.jsonl")), "{}\n", "utf8");
    writeFileSync(
      join(fixture.sessionFilePath.replace(/session\.jsonl$/u, "session.v3.jsonl.zstd")),
      zstdCompressSync(Buffer.from(JSON.stringify({
        type: "session",
        id: "dsh-session-1",
        cwd: fixture.workspacePath
      }) + "\n" + JSON.stringify({
        type: "turn/start",
        seq: 0,
        time: 1780404000000,
        data: { turn: 1 }
      }) + "\n" + JSON.stringify({
        type: "user/message",
        seq: 1,
        time: 1780404001000,
        data: {
          id: "user-v3",
          role: "user",
          source: { kind: "user" },
          content: [{ type: "text", text: "from v3" }]
        }
      }) + "\n" + JSON.stringify({
        type: "assistant/message",
        seq: 2,
        time: 1780404002000,
        data: {
          message: { id: "assistant-v3", role: "assistant", content: [{ type: "text", text: "v3 answer" }] }
        }
      }) + "\n" + JSON.stringify({
        type: "turn/end",
        seq: 3,
        time: 1780404003000,
        data: { turn: 1, reason: { kind: "completed" } }
      }) + "\n"))
    );
    const adapter = createDeepseekHarnessSourceAdapter({ rootDirectory: fixture.rootDirectory });
    const messages = await collect(adapter.scan({}));
    expect(messages.map((message) => message.messageId)).toEqual(["user-v3", "assistant-v3"]);
  });

  it("does not detect a missing DeepSeek Harness home", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "memmy-dsh-source-missing-"));
    const rootDirectory = join(tempDir, ".dsh");
    const adapter = createDeepseekHarnessSourceAdapter({ rootDirectory });

    await expect(adapter.detect()).resolves.toBe(false);
    await expect(collect(adapter.scan({}))).resolves.toEqual([]);
  });
});

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

function createFixture(fileName: "session.jsonl" | "session.jsonl.zstd"): {
  rootDirectory: string;
  sessionFilePath: string;
  workspacePath: string;
} {
  tempDir = mkdtempSync(join(tmpdir(), "memmy-dsh-source-"));
  const rootDirectory = join(tempDir, ".dsh");
  const workspacePath = join(tempDir, "project");
  const sessionDirectory = join(rootDirectory, "sessions", "encoded-workspace", "dsh-session-1");
  const sessionFilePath = join(sessionDirectory, fileName);
  mkdirSync(sessionDirectory, { recursive: true });
  mkdirSync(workspacePath, { recursive: true });
  const rows = [
    { type: "session", id: "dsh-session-1", createdAt: 1780404000000, cwd: workspacePath },
    {
      type: "turn/start",
      seq: 0,
      time: 1780404000000,
      data: { turn: 1 }
    },
    {
      type: "user/message",
      seq: 1,
      time: 1780404001000,
      data: {
        id: "user-1",
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: secretMessageFixture }]
      }
    },
    {
      type: "user/message",
      seq: 2,
      time: 1780404001500,
      data: {
        id: "plugin-1",
        role: "user",
        source: { kind: "plugin", plugin: "memmy-memory", form: "recall" },
        content: [{ type: "text", text: "Injected memory must not be imported as user history" }]
      }
    },
    {
      type: "assistant/message",
      seq: 3,
      time: 1780404002000,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: "assistant-1",
          role: "assistant",
          source: { kind: "model", provider: "test", model: "test" },
          content: [{ type: "text", text: "Done from DeepSeek Harness" }]
        }
      }
    },
    {
      type: "turn/end",
      seq: 4,
      time: 1780404002500,
      data: { turn: 1, reason: { kind: "completed" } }
    }
  ];
  const lines = rows.map((row) => JSON.stringify(row) + "\n");
  writeFileSync(
    sessionFilePath,
    fileName.endsWith(".zstd")
      ? Buffer.concat([zstdCompressSync(Buffer.from(lines.slice(0, 2).join(""))), zstdCompressSync(Buffer.from(lines.slice(2).join("")))])
      : lines.join("")
  );
  return { rootDirectory, sessionFilePath, workspacePath };
}
