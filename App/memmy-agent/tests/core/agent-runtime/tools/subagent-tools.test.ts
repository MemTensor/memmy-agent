import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../../../../src/core/agent-runtime/loop.js";
import { AgentRunResult } from "../../../../src/core/agent-runtime/runner.js";
import { SubagentManager, SubagentStatus } from "../../../../src/core/agent-runtime/subagent.js";
import { SpawnTool } from "../../../../src/core/agent-runtime/tools/spawn.js";
import { AsyncQueue, InboundMessage, MessageBus } from "../../../../src/core/runtime-messages/index.js";
import { AgentDefaults, ToolsConfig } from "../../../../src/config/schema.js";
import { LLMResponse, ToolCallRequest } from "../../../../src/providers/base.js";
import { definitionName } from "../../../../src/core/agent-runtime/tool-discovery.js";
import { Session } from "../../../../src/core/session/manager.js";

const roots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-subagent-tools-"));
  roots.push(root);
  return root;
}

function provider() {
  return { getDefaultModel: () => "test-model" };
}

function result() {
  return { stopReason: "done", finalContent: "done", error: null, toolEvents: [] };
}

function loopResult() {
  return { ...result(), messages: [], usage: {}, hadInjections: false, toolsUsed: [] };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("subagent tools", () => {
  it("returns a failed write to the model and delivers only the corrected result to the parent", async () => {
    const workspace = tempRoot();
    const token = randomUUID();
    fs.writeFileSync(path.join(workspace, "blocked"), "keep");
    const write = (path: string) => new LLMResponse({ content: "", toolCalls: [
      new ToolCallRequest({ id: path, name: "write_file", arguments: { path, content: token } }),
    ] });
    const chat = vi.fn()
      .mockResolvedValueOnce(write("blocked/report.txt"))
      .mockResolvedValueOnce(write("report.txt"))
      .mockResolvedValueOnce(new LLMResponse({ content: "Saved report.txt" }));
    const manager = new SubagentManager({ workspace, provider: { ...provider(), chat } });
    await manager.spawn({ sessionKey: "parent", task: "write a report" });
    await Promise.all(manager.runningTasks.values());
    expect(chat).toHaveBeenCalledTimes(3);
    expect(chat.mock.calls[1][0].messages).toContainEqual(expect.objectContaining({
      role: "tool", tool_call_id: "blocked/report.txt", content: expect.stringContaining("Error"),
    }));
    expect(fs.readFileSync(path.join(workspace, "blocked"), "utf8")).toBe("keep");
    expect(fs.readFileSync(path.join(workspace, "report.txt"), "utf8")).toBe(token);
    expect(manager.pendingResults("parent")).toMatchObject([{ state: "complete", report: expect.stringContaining("Saved report.txt") }]);
    expect(manager.bus.inbound.getNowait()?.content).toBe(manager.pendingResults("parent")[0].report);
    expect(manager.bus.inbound.getNowait()).toBeFalsy();
  });

  it("bounds consecutive failed rounds, resets on progress and returns partial evidence", async () => {
    const workspace = tempRoot();
    const token = randomUUID();
    fs.writeFileSync(path.join(workspace, "evidence.txt"), token);
    let round = 0;
    const chat = vi.fn(async () => {
      round++;
      const paths = round === 3 ? ["evidence.txt"] : ["missing-a", "missing-b"];
      return new LLMResponse({ content: "", toolCalls: paths.map(path => new ToolCallRequest({
        id: `${round}-${path}`, name: "read_file", arguments: { path },
      })) });
    });
    const manager = new SubagentManager({ workspace, maxIterations: 8, provider: { ...provider(), chat } });
    await manager.spawn({ sessionKey: "parent", task: "collect evidence" });
    await Promise.all(manager.runningTasks.values());
    expect(chat).toHaveBeenCalledTimes(6);
    const [record] = manager.pendingResults("parent");
    expect(record.state).toBe("failed");
    expect(record.report).toContain(token);
    expect(record.report).toContain("read_file failed for 3 consecutive rounds");
    expect(record.report).toContain("Error reading file: not found");
  });

  it.each(["maxIterations", "emptyFinalResponse"])("does not announce %s as success", async stopReason => {
    const manager = new SubagentManager({ workspace: tempRoot() });
    manager.runner.run = async () => new AgentRunResult({ stopReason, finalContent: "partial evidence" });
    await manager.spawn({ sessionKey: "parent", task: "investigate" });
    await Promise.all(manager.runningTasks.values());
    const [record] = manager.pendingResults("parent");
    expect(record.state).toBe("failed");
    if (stopReason === "maxIterations") expect(record.report).toContain("partial evidence");
  });

  it("keeps blocked fetches out of successful progress even after tool discovery", async () => {
    const chat = vi.fn()
      .mockResolvedValueOnce(new LLMResponse({ content: "", toolCalls: [
        new ToolCallRequest({ id: "find", name: "tool_search", arguments: { query: "web_fetch" } }),
      ] }))
      .mockResolvedValueOnce(new LLMResponse({ content: "", toolCalls: [
        new ToolCallRequest({ id: "fetch", name: "web_fetch", arguments: { url: "file:///example.txt" } }),
      ] }))
      .mockResolvedValueOnce(new LLMResponse({ content: "done" }));
    const manager = new SubagentManager({ workspace: tempRoot(), provider: { ...provider(), chat } });
    await manager.spawn({ sessionKey: "parent", task: "fetch" });
    await Promise.all(manager.runningTasks.values());
    expect(manager.pendingResults("parent")).toMatchObject([{ state: "failed", report: expect.stringContaining("URL validation failed") }]);
  });

  it("passes a search outage to the next step without replaying the tool or claiming success", async () => {
    const fetch = vi.fn(async () => new Response("busy", { status: 429, headers: { "retry-after": "45" } }));
    vi.stubGlobal("fetch", fetch);
    try {
      const chat = vi.fn()
        .mockResolvedValueOnce(new LLMResponse({ content: "", toolCalls: [
          new ToolCallRequest({ id: "search", name: "web_search", arguments: { query: "example" } }),
        ] }))
        .mockResolvedValueOnce(new LLMResponse({ content: "done" }));
      const manager = new SubagentManager({ workspace: tempRoot(), provider: { ...provider(), chat } });
      await manager.spawn({ sessionKey: "parent", task: "search" });
      await Promise.all(manager.runningTasks.values());
      expect(chat).toHaveBeenCalledTimes(2);
      expect(chat.mock.calls[1][0].messages).toContainEqual(expect.objectContaining({
        role: "tool", tool_call_id: "search", content: expect.stringContaining("Retry after 45s"),
      }));
      expect(fetch).toHaveBeenCalledOnce();
      expect(manager.pendingResults("parent")).toMatchObject([{ state: "failed", report: expect.stringContaining("HTTP 429") }]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("discovers web tools in the child model request and runs the configured search", async () => {
    const requests: string[][] = [];
    const responses = [
      new ToolCallRequest({ id: "find-search", name: "tool_search", arguments: { query: "web_search" } }),
      new ToolCallRequest({ id: "find-fetch", name: "tool_search", arguments: { query: "web_fetch" } }),
      new ToolCallRequest({ id: "search", name: "web_search", arguments: { query: "example" } }),
    ];
    const fetch = vi.fn(async () => Response.json({ results: [{ title: "fixture", url: "https://example.org", content: "evidence" }] }));
    vi.stubGlobal("fetch", fetch);
    try {
      const manager = new SubagentManager({
        workspace: tempRoot(),
        toolsConfig: new ToolsConfig({ web: { search: { provider: "tavily", apiKey: "synthetic" } } }),
        provider: { ...provider(), chat: async ({ tools, messages }: { tools: Record<string, unknown>[]; messages: { content: string }[] }) => {
          requests.push(tools.map(definitionName));
          const call = responses.shift();
          return call ? new LLMResponse({ content: "", toolCalls: [call] }) : new LLMResponse({ content: messages.at(-1)!.content });
        } },
      });
      await manager.spawn({ task: "check the web", sessionKey: "parent" });
      await Promise.all(manager.runningTasks.values());
      expect(requests[0]).not.toContain("web_search");
      expect(requests[2]).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));
      expect(fetch).toHaveBeenCalledOnce();
      expect(manager.pendingResults("parent")[0]).toMatchObject({ state: "complete", report: expect.stringContaining("evidence") });
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps web access disabled in child registries when disabled by the parent", () => {
    const manager = new SubagentManager({ workspace: tempRoot(), toolsConfig: new ToolsConfig({ web: { enable: false } }) });
    const registry = manager.buildTools();
    expect(registry.has("web_search")).toBe(false);
    expect(registry.has("web_fetch")).toBe(false);
  });

  it("reserves five slots per parent before asynchronous startup", async () => {
    const manager = new SubagentManager({ workspace: tempRoot() });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    manager.runSubagent = async () => gate;
    const starts = await Promise.all(Array.from({ length: 6 }, (_, index) =>
      manager.spawn({ task: `task ${index}`, sessionKey: "parent-a" })));
    expect(starts.filter(text => text.includes("started"))).toHaveLength(5);
    expect(starts[5]).toContain("concurrency limit reached");
    expect(await manager.spawn({ task: "other parent", sessionKey: "parent-b" })).toContain("started");
    release();
    await Promise.all(manager.runningTasks.values());
  });

  it("copies current-turn attachments into the child model request", async () => {
    const workspace = tempRoot();
    const image = path.join(workspace, "photo.png");
    const file = path.join(workspace, "notes.txt");
    fs.writeFileSync(image, Buffer.from("89504e470d0a1a0a", "hex"));
    fs.writeFileSync(file, "notes");
    const manager = new SubagentManager({ workspace });
    manager.announceResult = async () => undefined;
    const requests: any[] = [];
    manager.runner.run = async spec => { requests.push(spec); return result() as any; };
    const tool = new SpawnTool({ manager });
    tool.setContext({ sessionKey: "parent", metadata: { turnAttachments: [image, file] } });
    await tool.execute({ task: "inspect" });
    await Promise.all(manager.runningTasks.values());
    expect(requests[0].messages[1].content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "image_url" }),
      expect.objectContaining({ type: "text", text: expect.stringContaining(file) }),
    ]));
    tool.setContext({ sessionKey: "parent", metadata: {} });
    await tool.execute({ task: "next turn" });
    await Promise.all(manager.runningTasks.values());
    expect(requests[1].messages[1].content).toBe("next turn");
  });

  it("forwards allowed env keys to the subagent exec tool", async () => {
    const manager = new SubagentManager({
      provider: provider() as any,
      workspace: tempRoot(),
      bus: new MessageBus(),
      toolsConfig: new ToolsConfig({ exec: { allowedEnvKeys: ["GOPATH", "JAVA_HOME"] } }),
    });
    manager.announceResult = async () => undefined;
    let ran = false;
    manager.runner.run = async (spec: any) => {
      ran = true;
      expect(spec.tools.get("exec")?.allowedEnvKeys).toEqual(["GOPATH", "JAVA_HOME"]);
      return result() as any;
    };

    await manager.runSubagent("sub-1", "do task", "label", { channel: "test", chatId: "c1" }, new SubagentStatus({ taskId: "sub-1", label: "label", taskDescription: "do task" }));

    expect(ran).toBe(true);
  });

  it("uses the configured max iteration limit", async () => {
    const manager = new SubagentManager({
      provider: provider() as any,
      workspace: tempRoot(),
      bus: new MessageBus(),
      maxIterations: 37,
    });
    manager.announceResult = async () => undefined;
    let ran = false;
    manager.runner.run = async (spec: any) => {
      ran = true;
      expect(spec.maxIterations).toBe(37);
      return result() as any;
    };

    await manager.runSubagent("sub-1", "do task", "label", { channel: "test", chatId: "c1" }, new SubagentStatus({ taskId: "sub-1", label: "label", taskDescription: "do task" }));

    expect(ran).toBe(true);
  });

  it("forwards spawn temperature to the run spec", async () => {
    const manager = new SubagentManager({ provider: provider() as any, workspace: tempRoot(), bus: new MessageBus() });
    manager.announceResult = async () => undefined;
    let seen: number | null = null;
    manager.runner.run = async (spec: any) => {
      seen = spec.temperature;
      return result() as any;
    };

    await manager.spawn({ task: "do task", temperature: 0.9 });
    await Promise.allSettled([...manager.runningTasks.values()]);

    expect(seen).toBe(0.9);
  });

  it("passes origin context into the subagent manager", async () => {
    const calls: any[] = [];
    const tool = new SpawnTool({ manager: { getRunningCount: () => 0, maxConcurrentSubagents: 2, spawn: async (args: any) => { calls.push(args); return "started"; } } });
    tool.setContext({ channel: "telegram", chatId: "chat-1", sessionKey: "s1", messageId: "m1" });

    expect(await tool.execute({ task: "do work", label: "work", temperature: 0.2 })).toBe("started");
    expect(calls[0]).toMatchObject({ originChannel: "telegram", originChatId: "chat-1", sessionKey: "s1", originMessageId: "m1" });
  });

  it("rejects spawn when the concurrency limit is reached", async () => {
    const tool = new SpawnTool({ manager: { getRunningCount: () => 1, maxConcurrentSubagents: 1, spawn: async () => "started" } });

    const out = await tool.execute({ task: "second task" });

    expect(out).toContain("Cannot spawn subagent");
    expect(out).toContain("concurrency limit reached");
    expect(out).toContain("Wait for a running subagent to complete");
  });

  it("returns an explicit error when no subagent manager is available", async () => {
    const tool = new SpawnTool();

    const out = await tool.execute({ task: "do work" });

    expect(out).toContain("Error: subagent manager is unavailable");
    expect(out).not.toContain("queued");
  });

  it("returns an explicit error when the manager cannot spawn", async () => {
    const tool = new SpawnTool({ manager: { getRunningCount: () => 0, maxConcurrentSubagents: 2 } });

    const out = await tool.execute({ task: "do work" });

    expect(out).toContain("Error: subagent manager is unavailable");
    expect(out).not.toContain("queued");
  });

  it("uses AgentDefaults for default max concurrency", () => {
    const manager = new SubagentManager({ provider: provider() as any, workspace: tempRoot(), bus: new MessageBus() });

    expect(manager.maxConcurrentSubagents).toBe(new AgentDefaults().maxConcurrentSubagents);
  });

  it("uses AgentDefaults for default max iterations", () => {
    const manager = new SubagentManager({ provider: provider() as any, workspace: tempRoot(), bus: new MessageBus() });

    expect(manager.maxIterations).toBe(new AgentDefaults().maxToolIterations);
  });

  it("passes AgentLoop max iterations to subagents at construction", () => {
    const loop = new AgentLoop({
      bus: new MessageBus(),
      provider: provider(),
      workspace: tempRoot(),
      model: "test-model",
      maxIterations: 42,
    });

    expect(loop.subagents.maxIterations).toBe(42);
  });

  it("syncs updated AgentLoop max iterations before runner execution", async () => {
    const loop = new AgentLoop({
      bus: new MessageBus(),
      provider: provider(),
      workspace: tempRoot(),
      model: "test-model",
      maxIterations: 42,
    });
    loop.tools.getDefinitions = vi.fn(() => []);
    loop.runner.run = vi.fn(async (spec: any) => {
      expect(spec.maxIterations).toBe(55);
      expect(loop.subagents.maxIterations).toBe(55);
      return loopResult() as any;
    });
    loop.maxIterations = loop.maxIterations = 55;

    await loop.runAgentLoop([]);

    expect(loop.runner.run).toHaveBeenCalledTimes(1);
  });

  it("blocks pending-message drain while subagents are still running for the session", async () => {
    const loop = new AgentLoop({ bus: new MessageBus(), provider: provider(), workspace: tempRoot(), model: "test-model" });
    const pendingQueue = new AsyncQueue<InboundMessage>();
    const session = new Session({ key: "test:drain-block" });
    let injectionCallback: any = null;
    loop.runner.run = vi.fn(async (spec: any) => {
      injectionCallback = spec.injectionCallback;
      return loopResult() as any;
    });
    (loop.subagents as any).sessionTasks.set(session.key, new Set(["sub-drain-1"]));
    (loop.subagents as any).runningTasks.set("sub-drain-1", new Promise<void>(() => undefined));

    await loop.runAgentLoop([{ role: "user", content: "test" }], {
      session,
      channel: "test",
      chatId: "c1",
      pendingQueue,
    });
    const drainTask = injectionCallback();
    let settled = false;
    drainTask.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);

    pendingQueue.put(new InboundMessage({
      senderId: "subagent",
      channel: "test",
      chatId: "c1",
      content: "Sub-agent result",
      media: [],
      metadata: {},
    }));
    const results = await drainTask;

    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results[0].role).toBe("user");
    expect(String(results[0].content)).toContain("Sub-agent result");
    (loop.subagents as any).runningTasks.clear();
    (loop.subagents as any).sessionTasks.clear();
  });

  it("does not block pending-message drain when no subagents are running", async () => {
    const loop = new AgentLoop({ bus: new MessageBus(), provider: provider(), workspace: tempRoot(), model: "test-model" });
    const pendingQueue = new AsyncQueue<InboundMessage>();
    let injectionCallback: any = null;
    loop.runner.run = vi.fn(async (spec: any) => {
      injectionCallback = spec.injectionCallback;
      return loopResult() as any;
    });

    await loop.runAgentLoop([{ role: "user", content: "test" }], {
      channel: "test",
      chatId: "c1",
      pendingQueue,
    });

    await expect(injectionCallback()).resolves.toEqual([]);
  });

  it("returns an empty injection list after pending-message drain timeout", async () => {
    const loop = new AgentLoop({ bus: new MessageBus(), provider: provider(), workspace: tempRoot(), model: "test-model" });
    loop.subagentPendingWaitMs = 20;
    const pendingQueue = new AsyncQueue<InboundMessage>();
    const session = new Session({ key: "test:drain-timeout" });
    let injectionCallback: any = null;
    loop.runner.run = vi.fn(async (spec: any) => {
      injectionCallback = spec.injectionCallback;
      return loopResult() as any;
    });
    (loop.subagents as any).sessionTasks.set(session.key, new Set(["sub-timeout-1"]));
    (loop.subagents as any).runningTasks.set("sub-timeout-1", new Promise<void>(() => undefined));

    await loop.runAgentLoop([{ role: "user", content: "test" }], {
      session,
      channel: "test",
      chatId: "c1",
      pendingQueue,
    });

    await expect(injectionCallback()).resolves.toEqual([]);
    (loop.subagents as any).runningTasks.clear();
    (loop.subagents as any).sessionTasks.clear();
  });
});
