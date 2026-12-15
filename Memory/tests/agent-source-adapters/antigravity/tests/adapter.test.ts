import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAntigravityTranscript } from "@memmy/agent-source-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAntigravitySourceAdapter } from "../../../../src/agent-source/adapters/antigravity/index.js";
import type { ScanOptions } from "../../../../src/agent-source/adapters/types.js";

vi.mock(import("@memmy/agent-source-core"), async original => ({
  ...await original(),
  readAntigravityTranscript: vi.fn()
}));

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "antigravity-reader-"));
  for (const id of ["a", "b", "c"]) {
    const logs = join(root, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), "");
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.mocked(readAntigravityTranscript).mockReset();
  rmSync(root, { recursive: true, force: true });
});

function interruptSecondFile(code: string, options: { abort?: AbortController; path?: string } = {}) {
  vi.mocked(readAntigravityTranscript).mockImplementation(async function* ({ conversationId, transcriptPath }) {
    yield { conversationId, messageId: conversationId, role: "user", content: "question",
      createdAt: "2026-12-01T00:00:00Z", ordinal: 1, rawMeta: {} };
    if (conversationId === "b") {
      options.abort?.abort();
      throw Object.assign(new Error("interrupted read"), { code, path: options.path ?? transcriptPath });
    }
  });
}

async function scan(options: ScanOptions = {}) {
  const ids: string[] = [];
  for await (const message of createAntigravitySourceAdapter(root).scan({ fullHistory: true, ...options })) {
    ids.push(message.conversationId);
  }
  return ids;
}

it("keeps already streamed messages and reads later conversations when a transcript disappears", async () => {
  interruptSecondFile("ENOENT");
  await expect(scan()).resolves.toEqual(["a", "b", "c"]);
});

it("keeps completed sessions for unstaged readers when the brain directory disappears", async () => {
  vi.mocked(readAntigravityTranscript).mockImplementation(async function* ({ conversationId, transcriptPath }) {
    await fs.access(transcriptPath);
    yield { conversationId, messageId: conversationId, role: "user", content: "question",
      createdAt: "2026-12-01T00:00:00Z", ordinal: 1, rawMeta: {} };
  });
  await expect(scan({ onProgress(progress) {
    if (progress.phase === "read" && progress.current === 1) renameSync(join(root, "brain"), join(root, "moved"));
  } })).resolves.toEqual(["a"]);
  expect(readAntigravityTranscript).toHaveBeenCalledTimes(2);
});

it("fails a staged scan if brain disappears after listing and before probing transcripts", async () => {
  const brain = join(root, "brain");
  const list = fs.readdir;
  vi.spyOn(fs, "readdir").mockImplementationOnce(async (path, options) => {
    const entries = await list(path, options);
    renameSync(brain, join(root, "moved"));
    return entries;
  });
  syncBuiltinESMExports();
  const sessionFiles = { begin: vi.fn(), finish: vi.fn(), failed: vi.fn() };
  await expect(scan({ sessionFiles })).rejects.toMatchObject({ code: "ENOENT", path: brain });
  expect(sessionFiles.failed).not.toHaveBeenCalled();
});

it("still marks an interrupted staged file incomplete and reports its path", async () => {
  interruptSecondFile("ENOENT");
  const sessionFiles = { begin: vi.fn(), finish: vi.fn(), failed: vi.fn() };
  await expect(scan({ sessionFiles })).resolves.toEqual(["a", "b", "c"]);
  expect(sessionFiles.finish.mock.calls).toEqual([[true], [false], [true]]);
  expect(sessionFiles.failed).toHaveBeenCalledExactlyOnceWith(
    join(root, "brain", "b", ".system_generated", "logs", "transcript.jsonl"),
    expect.objectContaining({ code: "ENOENT" })
  );
});

it("propagates a permission failure after streaming a partial transcript", async () => {
  interruptSecondFile("EACCES");
  await expect(scan()).rejects.toMatchObject({ code: "EACCES" });
});

it.each(["discovery", "read"])("stops when the brain directory becomes inaccessible during %s", async phase => {
  interruptSecondFile("EACCES");
  const denied = Object.assign(new Error("brain denied"), { code: "EACCES", path: join(root, "brain") });
  vi.spyOn(fs, "access").mockRejectedValue(denied);
  if (phase === "discovery") {
    vi.spyOn(fs, "stat").mockImplementationOnce(async path => {
      throw Object.assign(new Error("file denied"), { code: "EACCES", path });
    });
  }
  syncBuiltinESMExports();
  const sessionFiles = { begin: vi.fn(), finish: vi.fn(), failed: vi.fn() };
  await expect(scan({ sessionFiles })).rejects.toBe(denied);
  expect(fs.access).toHaveBeenCalledExactlyOnceWith(join(root, "brain"), expect.any(Number));
  expect(sessionFiles.failed).not.toHaveBeenCalled();
  expect(readAntigravityTranscript).toHaveBeenCalledTimes(phase === "read" ? 2 : 0);
});

it("does not suppress a missing path unrelated to the current transcript", async () => {
  const path = join(root, "other.jsonl");
  interruptSecondFile("ENOENT", { path });
  await expect(scan()).rejects.toMatchObject({ code: "ENOENT", path });
});

it("honors cancellation even when a transcript disappears at the same time", async () => {
  const controller = new AbortController();
  interruptSecondFile("ENOENT", { abort: controller });
  await expect(scan({ signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
});
