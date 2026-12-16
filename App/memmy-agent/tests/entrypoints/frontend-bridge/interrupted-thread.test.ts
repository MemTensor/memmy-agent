import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { appendTranscriptObject, buildWebuiThreadResponse, webuiTranscriptPath } from "../../../src/entrypoints/frontend-bridge/transcript.js";
import { SessionManager } from "../../../src/core/session/manager.js";
import { MessageBus } from "../../../src/core/runtime-messages/index.js";
import { WebSocketChannel } from "../../../src/integrations/channels/providers/websocket/channel.js";

const key = "websocket:interrupted-test";
const oldDataDir = process.env.MEMMY_AGENT_DATA_DIR;
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "interrupted-thread-"));
  process.env.MEMMY_AGENT_DATA_DIR = root;
});
afterEach(() => {
  if (oldDataDir === undefined) delete process.env.MEMMY_AGENT_DATA_DIR;
  else process.env.MEMMY_AGENT_DATA_DIR = oldDataDir;
  fs.rmSync(root, { recursive: true, force: true });
});

function openTurn() {
  for (const event of [
    { event: "user", text: "Compare the pages" },
    { event: "reasoning_delta", text: "Checking the next page" },
    { event: "delta", text: "Partial answer" },
    { event: "message", kind: "progress", tool_events: [{ call_id: "pending", name: "read_file", phase: "start" }] },
    { event: "context_compaction", compaction_id: "c", status: "running" },
  ]) appendTranscriptObject(key, { ...event, chat_id: "interrupted-test", turn_id: "old-turn" });
}

it("marks an orphaned turn interrupted without changing its transcript or declaring completion", () => {
  openTurn();
  const before = fs.readFileSync(webuiTranscriptPath(key), "utf8");
  const thread = buildWebuiThreadResponse(key, { runningTurn: null });
  expect(thread).toMatchObject({ last_turn_id: "old-turn", last_turn_closed: false, last_turn_interrupted: true });
  expect(thread!.messages.some((m: any) => m.isStreaming || m.reasoningStreaming)).toBe(false);
  expect(thread!.messages.find((m: any) => m.kind === "context_compaction").compactionStatus).toBe("error");
  expect(thread!.messages.flatMap((m: any) => m.toolEvents ?? []).find((event: any) => event.call_id === "pending")).toMatchObject({ phase: "error" });
  expect(fs.readFileSync(webuiTranscriptPath(key), "utf8")).toBe(before);
});

it("keeps a live turn running, but removes streaming flags from older orphaned turns", () => {
  openTurn();
  expect(buildWebuiThreadResponse(key, { runningTurn: { turnId: "old-turn" } })).toMatchObject({ last_turn_interrupted: false });
  appendTranscriptObject(key, { event: "user", text: "Continue", turn_id: "new-turn" });
  appendTranscriptObject(key, { event: "delta", text: "Continuing", turn_id: "new-turn" });
  const thread = buildWebuiThreadResponse(key, { runningTurn: { turnId: "new-turn" } });
  expect(thread!.messages.filter((m: any) => m.isStreaming || m.reasoningStreaming).every((m: any) => m.turnId === "new-turn")).toBe(true);
  expect(thread!.messages.some((m: any) => m.isStreaming)).toBe(true);
});

it("does not interrupt a closed turn or a proactive-only transcript", () => {
  appendTranscriptObject(key, { event: "message", text: "Notification" });
  expect(buildWebuiThreadResponse(key, { runningTurn: null })).toMatchObject({ last_turn_interrupted: false });
  openTurn();
  appendTranscriptObject(key, { event: "turn_end", turn_id: "old-turn" });
  expect(buildWebuiThreadResponse(key, { runningTurn: null })).toMatchObject({ last_turn_closed: true, last_turn_interrupted: false });
});

it("uses the fresh gateway runtime when serving history after restart", async () => {
  openTurn();
  const sessions = new SessionManager(root);
  const session = sessions.getOrCreate(key);
  session.metadata.webui = true;
  session.metadata.webuiProjectId = null;
  session.metadata.webuiWorkspaceCwd = fs.realpathSync(root);
  sessions.save(session);
  const channel = new WebSocketChannel({}, new MessageBus(), { sessionManager: sessions });
  channel.apiTokens.set("test", Date.now() / 1000 + 60);
  const request = { headers: { authorization: "Bearer test" }, path: "/" };
  const read = () => JSON.parse(String(channel.handleWebuiThreadGet(request, key).body));
  expect(read()).toMatchObject({ last_turn_interrupted: true });
  await channel.sendRunStatus("interrupted-test", "running", { startedAt: Date.now() / 1000, turnId: "old-turn" });
  try { expect(read()).toMatchObject({ last_turn_interrupted: false }); }
  finally { await channel.sendRunStatus("interrupted-test", "idle", { turnId: "old-turn" }); }
});
