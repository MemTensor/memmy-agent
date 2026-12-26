import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AgentLoop } from "../../../src/core/agent-runtime/loop.js";
import { AgentRunResult } from "../../../src/core/agent-runtime/runner.js";
import { InboundMessage } from "../../../src/core/runtime-messages/index.js";
import { Session, SessionManager } from "../../../src/core/session/manager.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it("restores all completed iterations from disk and continues only on the next user message", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-restart-"));
  roots.push(workspace);
  const provider = { generation: {}, getDefaultModel: () => "m" };
  const writer = new AgentLoop({ workspace, provider });
  const key = "feishu:restart";
  const session = writer.sessions.getOrCreate(key);
  session.addMessage("user", "Compare three pages");
  session.metadata.pendingUserTurn = true;
  const checkpoint = (iteration: number, pending: boolean) => ({
    phase: pending ? "awaitingTools" : "toolsCompleted", iteration,
    assistantMessage: { role: "assistant", content: "", tool_calls: [{ id: `tool-${iteration}`, type: "function", function: { name: "read_file", arguments: "{}" } }] },
    completedToolResults: pending ? [] : [{ role: "tool", tool_call_id: `tool-${iteration}`, name: "read_file",
      content: [{ type: "text", text: `page-${iteration}` }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" }, meta: { path: `/tmp/page-${iteration}.png` } }] }],
    pendingToolCalls: pending ? [{ id: `tool-${iteration}`, function: { name: "read_file" } }] : [],
  });
  for (let iteration = 0; iteration < 3; iteration++) {
    writer.setRuntimeCheckpoint(session, checkpoint(iteration, true));
    writer.setRuntimeCheckpoint(session, checkpoint(iteration, false));
  }
  writer.setRuntimeCheckpoint(session, checkpoint(3, true));
  const disk = fs.readFileSync(writer.sessions.pathFor(key), "utf8");
  expect(disk).not.toContain("data:image");
  expect(session.messages).toHaveLength(1);

  const reader = new AgentLoop({ workspace, provider, sessionManager: new SessionManager(writer.sessions.root) });
  // Isolate the real disk restoration and turn admission from unrelated model/compaction services.
  reader.consolidator.maybeConsolidateByTokens = vi.fn(async () => ({
    kind: "token" as const, replayMaxMessages: reader.maxMessages, changed: false, summary: null, error: null, started: false,
  }));
  reader.autoCompact.checkExpired = vi.fn();
  reader.autoCompact.prepareSession = vi.fn((session: Session): [Session, string | null] => [session, null]);
  reader.commands.dispatch = vi.fn(async () => null);
  const execute = vi.spyOn(reader.tools, "execute");
  const run = vi.spyOn(reader.runner, "run").mockImplementation(async spec => new AgentRunResult({
    finalContent: "Resumed", messages: [...spec.initialMessages, { role: "assistant", content: "Resumed" }],
    stopReason: "completed", toolsUsed: [], toolCalls: [], toolEvents: [], usage: {}, error: null,
  }));
  expect(run).not.toHaveBeenCalled();
  await reader.processMessage(new InboundMessage({ channel: "feishu", senderId: "user", chatId: "restart", content: "Continue task" }));
  const messages = run.mock.calls[0][0].initialMessages;
  expect(messages.filter(m => m.role === "tool").map(m => m.tool_call_id)).toEqual(["tool-0", "tool-1", "tool-2", "tool-3"]);
  expect(JSON.stringify(messages)).toContain("[image: /tmp/page-0.png]");
  expect(messages.find(m => m.tool_call_id === "tool-3")?.content).toContain("interrupted");
  expect(execute).not.toHaveBeenCalled();
  expect(reader.sessions.get(key)?.metadata.runtimeCheckpoint).toBeUndefined();
});
