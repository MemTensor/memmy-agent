/**
 * The metadata listing path: the way session files are read has changed, but the fields it produces must match the
 * full scan.
 *
 * These cases pin down two things: lines skipped by the parser must not affect the last activity time, and the
 * first and last question a person asked must be picked correctly.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFileFactsCache } from "../session-metadata/file-facts-cache.js";
import { summarizeJsonlFile } from "../session-metadata/jsonl-facts.js";
import type { JsonlMetadataSource } from "../session-metadata/jsonl-facts.js";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

/** Claude Code's own row shape, reduced to what the listing reads. */
function claudeSource(): JsonlMetadataSource {
  return {
    sourceId: "claude_code",
    createObserver: () => (record, sink) => {
      const type = text(record.type);
      const conversationId = text(record.sessionId) || "s";
      const createdAt = text(record.timestamp);
      if (type === "user" && isRecord(record.origin) && record.origin.kind === "human") {
        const message = isRecord(record.message) ? record.message : {};
        const blocks = Array.isArray(message.content) ? message.content.filter(isRecord) : [];
        const words = blocks.filter((b) => b.type === "text").map((b) => text(b.text)).join("\n");
        if (words.trim()) sink.user(conversationId, words, createdAt);
        return;
      }
      if (type === "assistant") {
        sink.message(conversationId, createdAt);
      }
    },
    // Attachments, bookkeeping rows and tool results are not parsed: the full scan produces no messages for them
    // either.
    wantsParse: (line) => line.includes('"type":"user"') || line.includes('"type":"assistant"')
  };
}

describe("session metadata listing", () => {
  it("stops the last activity time at the last row that becomes a message", async () => {
    const path = writeSession([
      row("2026-10-29T11:00:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "第一问" }] } }),
      row("2026-10-29T11:00:05.000Z", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "答" }] } }),
      row("2026-10-29T11:05:00.000Z", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "最后一条助手正文" }] } }),
      // Bookkeeping rows and attachments carry timestamps, but they produce no messages, so they must not push the
      // last activity time later.
      row("2026-10-29T11:09:59.000Z", { type: "attachment", attachment: { type: "hook_success" } }),
      row("2026-10-29T11:10:00.000Z", { type: "last-prompt", lastPrompt: "不该算作提问" })
    ]);

    const facts = await summarizeJsonlFile(path, claudeSource(), { hasTitle: false });
    const factsOf = facts.conversations.get("s");

    expect(factsOf?.updatedAt).toBe("2026-10-29T11:05:00.000Z");
    expect(factsOf?.questions.map((q) => q.question)).toEqual(["第一问"]);
  });

  it("keeps the questions in the order they were asked", async () => {
    const path = writeSession([
      row("2026-10-29T11:00:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "最早的一问" }] } }),
      row("2026-10-29T11:01:00.000Z", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "答" }] } }),
      row("2026-10-29T11:02:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "最新的一问" }] } })
    ]);

    const facts = await summarizeJsonlFile(path, claudeSource(), { hasTitle: false });
    const asked = facts.conversations.get("s")?.questions.map((q) => q.question);

    expect(asked).toEqual(["最早的一问", "最新的一问"]);
  });

  it("reads a row's own timestamp even when the row is not parsed", async () => {
    const path = writeSession([
      row("2026-10-29T11:00:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "问" }] } }),
      JSON.stringify({ type: "api-request", timestamp: "2026-10-29T11:30:00.000Z" })
    ]);

    const facts = await summarizeJsonlFile(path, claudeSource(), { hasTitle: false });

    // Lines that are not parsed do not advance the time, consistent with the full scan.
    expect(facts.conversations.get("s")?.updatedAt).toBe("2026-10-29T11:00:00.000Z");
  });
});

describe("incremental listing", () => {
  it("answers an unchanged file from the cache without reading it again", async () => {
    const cache = createFileFactsCache();
    const path = writeSession([
      row("2026-10-29T11:00:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "第一问" }] } })
    ]);

    const first = await summarizeJsonlFile(path, claudeSource(), { hasTitle: false }, cache);
    const second = await summarizeJsonlFile(path, claudeSource(), { hasTitle: false }, cache);

    // The same object means nothing was reread at all, not that an identical result was recomputed.
    expect(second).toBe(first);
  });

  it("reads only what was appended and keeps the questions in order", async () => {
    const cache = createFileFactsCache();
    const path = writeSession([
      row("2026-10-29T11:00:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "第一问" }] } }),
      row("2026-10-29T11:00:05.000Z", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "答" }] } })
    ]);
    await summarizeJsonlFile(path, claudeSource(), { hasTitle: false }, cache);

    appendFileSync(path, [
      row("2026-10-29T11:20:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "第二问" }] } }),
      row("2026-10-29T11:20:05.000Z", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "再答" }] } })
    ].join("\n") + "\n");

    const facts = await summarizeJsonlFile(path, claudeSource(), { hasTitle: false }, cache);
    const conversation = facts.conversations.get("s");

    expect(conversation?.questions.map((question) => question.question)).toEqual(["第一问", "第二问"]);
    expect(conversation?.updatedAt).toBe("2026-10-29T11:20:05.000Z");
  });

  it("rereads the whole file when it was rewritten instead of appended to", async () => {
    const cache = createFileFactsCache();
    const path = writeSession([
      row("2026-10-29T11:00:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "第一问" }] } })
    ]);
    await summarizeJsonlFile(path, claudeSource(), { hasTitle: false }, cache);

    // Longer, but with the content replaced: the old conclusion cannot be appended to, and the whole file has to be
    // reread.
    writeFileSync(path, [
      row("2026-10-29T12:00:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "重写后的一问，比原来长" }] } }),
      row("2026-10-29T12:00:05.000Z", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "答" }] } })
    ].join("\n") + "\n");

    const facts = await summarizeJsonlFile(path, claudeSource(), { hasTitle: false }, cache);

    expect(facts.conversations.get("s")?.questions.map((question) => question.question)).toEqual(["重写后的一问，比原来长"]);
  });

  it("rereads the whole file when it got shorter", async () => {
    const cache = createFileFactsCache();
    const path = writeSession([
      row("2026-10-29T11:00:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "第一问" }] } }),
      row("2026-10-29T11:05:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "第二问" }] } })
    ]);
    await summarizeJsonlFile(path, claudeSource(), { hasTitle: false }, cache);

    writeFileSync(path, `${row("2026-10-29T11:00:00.000Z", { type: "user", origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "只剩这一问" }] } })}\n`);

    const facts = await summarizeJsonlFile(path, claudeSource(), { hasTitle: false }, cache);

    expect(facts.conversations.get("s")?.questions.map((question) => question.question)).toEqual(["只剩这一问"]);
  });
});

function writeSession(rows: readonly string[]): string {
  tempDir = mkdtempSync(join(tmpdir(), "session-metadata-"));
  const dir = join(tempDir, "projects");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "s.jsonl");
  writeFileSync(path, `${rows.join("\n")}\n`);
  return path;
}

function row(timestamp: string, body: Record<string, unknown>): string {
  return JSON.stringify({ timestamp, sessionId: "s", ...body });
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
