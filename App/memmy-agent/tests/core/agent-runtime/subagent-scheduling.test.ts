import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { Config } from "../../../src/config/schema.js";
import { AgentLoop } from "../../../src/core/agent-runtime/loop.js";
import { AgentRunResult } from "../../../src/core/agent-runtime/runner.js";
import { definitionName } from "../../../src/core/agent-runtime/tool-discovery.js";
import { InboundMessage, MessageBus } from "../../../src/core/runtime-messages/index.js";
import { LLMResponse, ToolCallRequest } from "../../../src/providers/base.js";

it.each(["wait", "active", "yield", "interleaved"])("delivers a child report once to the parent model via %s", async route => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-parent-"));
  const token = randomUUID();
  const key = "cli:parent";
  const bus = new MessageBus();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const requests: string[] = [];
  const definitions: string[][] = [];
  const tool = (name: string, args: Record<string, unknown>) => new LLMResponse({
    content: null, finishReason: "tool_calls", toolCalls: [new ToolCallRequest({ id: name, name, arguments: args })],
  });
  const provider = {
    generation: { maxTokens: 256 }, getDefaultModel: () => "test-model",
    chat: async ({ messages, tools }: any): Promise<LLMResponse> => {
      requests.push(JSON.stringify(messages));
      definitions.push((tools ?? []).map(definitionName));
      if (requests.length === 1) return tool("spawn", { task: "check" });
      if (requests.length === 2) {
        if (route === "wait") return tool("wait_subagents", {});
        if (route === "active") {
          release();
          await Promise.all(loop.subagents.runningTasks.values());
        }
        return new LLMResponse({ content: "Independent work done" });
      }
      return new LLMResponse({ content: "Verified" });
    },
  };
  const loop = new AgentLoop({
    workspace, bus, provider, model: "test-model", sessionDir: path.join(workspace, "sessions"),
    config: new Config({ memmyMemory: { enabled: false }, fileMemory: { enabled: false }, sessionDag: { enabled: false }, contextCompaction: { summaryMode: "text" } }),
  });
  loop.initializeRuntimeTools = vi.fn(async () => undefined);
  loop.subagents.runner.run = async () => {
    await gate;
    return new AgentRunResult({ finalContent: token, stopReason: "completed" });
  };
  const wait = vi.spyOn(loop.subagents.inbox, "wait");
  const running = loop.run();
  try {
    await bus.publishInbound(new InboundMessage({ channel: "cli", chatId: "parent", senderId: "user", content: "Check in parallel" }));
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    expect(definitions[0]).toEqual(expect.arrayContaining(["spawn", "wait_subagents"]));
    expect(requests[1]).not.toContain(token);
    if (route === "yield" || route === "interleaved") {
      await vi.waitFor(() => expect(loop.isSessionBusy(key)).toBe(false));
      expect(loop.subagents.getRunningCountBySession(key)).toBe(1);
    }
    if (route === "interleaved") {
      await bus.publishInbound(new InboundMessage({ channel: "cli", chatId: "parent", senderId: "user", content: "Independent question" }));
      await vi.waitFor(() => {
        expect(requests.length).toBe(3);
        expect(loop.isSessionBusy(key)).toBe(false);
      }, { timeout: 5_000 });
      expect(loop.sessions.get(key)?.messages.at(-1)?.content).toBe("Verified");
    }
    if (route === "wait") await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
    release();
    await vi.waitFor(() => {
      expect(requests.length).toBe(route === "interleaved" ? 4 : 3);
      expect(loop.isSessionBusy(key)).toBe(false);
      expect(loop.subagents.pendingResults(key)).toHaveLength(0);
    }, { timeout: 5_000 });
    expect(requests.at(-1)).not.toContain("尚未确认交付");
    expect(requests.at(-1)!.split(token)).toHaveLength(2);
    const [task] = loop.subagents.listTasks(key);
    expect(task.parentTurnId).toBeTruthy();
    expect(task.consumed).toBe(true);
    expect(task.resultTurnId === task.parentTurnId).toBe(route === "active" || route === "wait");
    expect(wait).toHaveBeenCalledTimes(route === "wait" ? 1 : 0);
  } finally {
    release();
    await Promise.allSettled(loop.subagents.runningTasks.values());
    loop.stop();
    await running;
    await loop.closeRuntimeTools();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}, 15_000);
