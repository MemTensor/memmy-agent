import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SubagentManager } from "../../../src/core/agent-runtime/subagent.js";
import { AgentRunner, AgentRunSpec, AgentRunResult } from "../../../src/core/agent-runtime/runner.js";
import { LLMResponse } from "../../../src/providers/base.js";
import { SpawnTool } from "../../../src/core/agent-runtime/tools/spawn.js";

const roots: string[] = [];
function setup() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-recovery-"));
  roots.push(workspace);
  const stateDir = path.join(workspace, "children");
  return { workspace, stateDir };
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it("recovers parent linkage and progress without starting work, and requires explicit same-parent continuation", async () => {
  const init = setup();
  const first = new SubagentManager(init);
  first.runSubagent = async () => new Promise(() => {});
  await first.spawn({ task: "inspect repo", sessionKey: "parent", parentTurnId: "turn-1" });
  const task = first.listTasks("parent")[0];
  first.store.update(task.taskId, {}, [
    { role: "user", content: "inspect repo" },
    { role: "assistant", content: "Already inspected configuration." },
  ]);
  const recovered = new SubagentManager(init);
  expect(recovered.getRunningCount()).toBe(0);
  expect(recovered.listTasks("parent")[0]).toMatchObject({ state: "interrupted", parentTurnId: "turn-1" });
  const run = vi.spyOn(recovered.runner, "run").mockImplementation(async spec => {
    expect(JSON.stringify(spec.messages)).toContain("Already inspected configuration.");
    expect(JSON.stringify(spec.messages)).toContain("unknown outcome");
    return new AgentRunResult({ finalContent: "finished", stopReason: "completed" });
  });
  const tool = new SpawnTool({ manager: recovered });
  tool.setContext({ sessionKey: "wrong-parent" });
  expect(await tool.execute({ resume_task_id: task.taskId })).toContain("not found");
  expect(run).not.toHaveBeenCalled();
  tool.setContext({ sessionKey: "parent" });
  expect(await tool.execute({ resume_task_id: task.taskId })).toContain("started");
  await Promise.all(recovered.runningTasks.values());
  expect(run).toHaveBeenCalledTimes(1);
  const final = new SubagentManager(init);
  expect(final.listTasks("parent")).toHaveLength(1);
  expect(final.listTasks("parent")[0].state).toBe("complete");
  expect(final.pendingResults("parent")[0].report).toContain("finished");
});

it("keeps a report pending across failures, omission and restart until a successful request contains the full report", async () => {
  const init = setup();
  const onStateChange = vi.fn();
  const manager = new SubagentManager({ ...init, onStateChange });
  manager.runner.run = async () => new AgentRunResult({ finalContent: "child evidence", stopReason: "completed" });
  await manager.spawn({ task: "inspect", sessionKey: "parent" });
  await Promise.all(manager.runningTasks.values());
  const report = manager.pendingResults("parent")[0].report!;
  onStateChange.mockClear();
  const runner = new AgentRunner();
  const response = vi.fn().mockResolvedValue(new LLMResponse({ content: "failed", finishReason: "error" }));
  const spec = () => new AgentRunSpec({
    messages: [{ role: "user", content: report }],
    provider: { chat: response } as any,
    maxIterations: 1,
    onModelRequestSucceeded: messages => manager.acknowledgeResults("parent", messages, "result-turn"),
  });
  await runner.run(spec());
  expect(new SubagentManager(init).pendingResults("parent")).toHaveLength(1);
  response.mockResolvedValue(new LLMResponse({ content: "ok", finishReason: "stop" }));
  const omitted = spec();
  omitted.messages = omitted.initialMessages = [{ role: "user", content: "unrelated" }];
  await runner.run(omitted);
  expect(manager.pendingResults("parent")).toHaveLength(1);
  expect(onStateChange).not.toHaveBeenCalled();
  await runner.run(spec());
  const recovered = new SubagentManager(init);
  expect(recovered.pendingResults("parent")).toHaveLength(0);
  expect(recovered.listTasks("parent")[0].resultTurnId).toBe("result-turn");
  expect(onStateChange).toHaveBeenCalledExactlyOnceWith("parent", expect.arrayContaining([
    expect.objectContaining({ consumed: true, resultTurnId: "result-turn" }),
  ]));
});

it("does not acknowledge a late model response after cancellation", async () => {
  const controller = new AbortController();
  const acknowledged = vi.fn();
  await new AgentRunner().run(new AgentRunSpec({
    messages: [{ role: "user", content: "report" }], maxIterations: 1,
    abortSignal: controller.signal,
    provider: { chat: async () => { controller.abort(); return new LLMResponse({ content: "late" }); } } as any,
    onModelRequestSucceeded: acknowledged,
  }));
  expect(acknowledged).not.toHaveBeenCalled();
});

it("cancels a reserved child while its asynchronous start hook is still pending", async () => {
  const { AgentHook } = await import("../../../src/core/agent-runtime/hook.js");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const hook = new AgentHook();
  hook.subagentStart = async () => gate;
  const manager = new SubagentManager({ ...setup(), lifecycleHook: () => hook });
  const run = vi.spyOn(manager.runner, "run");
  const spawn = manager.spawn({ task: "inspect", sessionKey: "parent" });
  expect(manager.getRunningCountBySession("parent")).toBe(1);
  expect(await manager.cancelBySession("parent")).toBe(1);
  release();
  expect(await spawn).toContain("cancelled before startup");
  expect(run).not.toHaveBeenCalled();
  expect(manager.listTasks("parent")[0].state).toBe("cancelled");
});

it("replays saved reports into the parent model request after restart, without rerunning children", async () => {
  const { AgentLoop } = await import("../../../src/core/agent-runtime/loop.js");
  const { Config } = await import("../../../src/config/schema.js");
  const init = setup();
  const provider = { generation: { maxTokens: 100 }, getDefaultModel: () => "test-model",
    chat: vi.fn(async () => new LLMResponse({ content: "parent received" })) };
  const args = { workspace: init.workspace, sessionDir: path.join(init.workspace, "parents"), provider,
    config: new Config({ memmyMemory: { enabled: false } }), contextWindowTokens: 64000 };
  const first = new AgentLoop(args);
  const session = first.sessions.getOrCreate("cli:parent");
  first.sessions.save(session);
  first.subagents.runner.run = async () => new AgentRunResult({ finalContent: "durable evidence", stopReason: "completed" });
  await first.subagents.spawn({ task: "inspect", sessionKey: session.key });
  await Promise.all(first.subagents.runningTasks.values());
  const recovered = new AgentLoop(args);
  await recovered.subagents.replayPendingResults(key => recovered.sessions.has(key));
  const message = recovered.bus.inbound.getNowait()!;
  expect(message.sessionKey).toBe(session.key);
  expect(recovered.subagents.getRunningCount()).toBe(0);
  await recovered.runAgentLoop([{ role: "user", content: "summarize" }], { session: recovered.sessions.get(session.key), turnId: "result-turn" });
  expect(JSON.stringify(provider.chat.mock.calls)).toContain("durable evidence");
  expect(recovered.subagents.pendingResults(session.key)).toEqual([]);
  expect(recovered.sessions.get(session.key)?.metadata.subagentTasks).toEqual([
    expect.objectContaining({ state: "complete", pendingResult: false, resultTurnId: "result-turn" }),
  ]);
  recovered.subagents.store.deleteByParent(session.key);
  expect(new AgentLoop(args).subagents.listTasks(session.key)).toEqual([]);
});

it("holds saved reports for an interrupted sibling until the user continues the parent", async () => {
  const init = setup();
  const first = new SubagentManager(init);
  const parent = { sessionKey: "websocket:parent", parentTurnId: "parent-turn" };
  first.runner.run = async () => new AgentRunResult({ finalContent: "saved work", stopReason: "completed" });
  await first.spawn({ task: "finished", ...parent });
  await Promise.all(first.runningTasks.values());
  first.runSubagent = async () => new Promise(() => {});
  await first.spawn({ task: "unfinished", ...parent });
  const recovered = new SubagentManager(init);
  await recovered.replayPendingResults(() => true);
  expect(recovered.bus.inboundSize).toBe(0);
  expect(recovered.pendingResults(parent.sessionKey)[0].report).toContain("saved work");
  const interrupted = recovered.listTasks(parent.sessionKey).find(task => task.state === "interrupted")!;
  recovered.runSubagent = async () => new Promise(() => {});
  await recovered.spawn({ task: interrupted.task, sessionKey: parent.sessionKey,
    parentTurnId: "continued-turn", resumeTaskId: interrupted.taskId });
  expect(new SubagentManager(init).store.get(interrupted.taskId)).toMatchObject({
    state: "interrupted", parentTurnId: "continued-turn",
  });
});

it("retains a finished sibling across restart without injecting or replaying it before Continue", async () => {
  const init = setup();
  const parent = { sessionKey: "websocket:zebra", parentTurnId: "turn-a" };
  const first = new SubagentManager(init);
  first.runner.run = async () => new AgentRunResult({ finalContent: "saved report", stopReason: "completed" });
  await first.spawn({ task: "finished", ...parent });
  await Promise.all(first.runningTasks.values());
  const queued = first.bus.inbound.getNowait()!;
  await first.pauseTurn(parent.sessionKey, parent.parentTurnId);
  const restarted = new SubagentManager(init);
  await restarted.replayPendingResults(() => true);
  expect(restarted.bus.inboundSize).toBe(0);
  expect(restarted.shouldSkipResult(queued)).toBe(true);
  expect(restarted.pendingResults(parent.sessionKey)).toEqual([]);
  restarted.continueTurn(parent.sessionKey, "other", "turn-b");
  expect(restarted.pendingResults(parent.sessionKey)).toEqual([]);
  restarted.continueTurn(parent.sessionKey, "turn-a", "turn-c");
  expect(restarted.shouldSkipResult(queued)).toBe(true);
  expect(restarted.pendingResults(parent.sessionKey)[0].report).toContain("saved report");
  expect(restarted.getRunningCount()).toBe(0);
});
