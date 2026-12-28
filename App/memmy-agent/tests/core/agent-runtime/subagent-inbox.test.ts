import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SubagentManager } from "../../../src/core/agent-runtime/subagent.js";
import { WaitSubagentsTool } from "../../../src/core/agent-runtime/tools/spawn.js";

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "memmy-wait-"));
  roots.push(workspace);
  const manager = new SubagentManager({ workspace });
  const tool = new WaitSubagentsTool({ manager });
  tool.setContext({ sessionKey: "parent", metadata: { turnId: "turn" } });
  function running(taskId: string, parentTurnId = "turn", parentSessionKey = "parent") {
    manager.store.create({
      taskId, parentTurnId, parentSessionKey, state: "running", task: "check", label: taskId,
      channel: "cli", chatId: "direct", workspace, media: [], readonlySkillRoots: [],
      temperature: null, originMessageId: null, startedAt: "", updatedAt: "", report: null, consumed: false,
    });
  }
  const finish = (id: string, text: string, status = "ok") =>
    manager.announceResult(id, id, "check", text, { sessionKey: "parent" }, status);
  return { manager, tool, running, finish };
}

it("wakes concurrent waits on the first matching report and delivers it once, even across restart", async () => {
  const { manager, tool, running, finish } = setup();
  running("one");
  running("two");
  const token = randomUUID();
  const first = tool.execute({});
  const second = tool.execute({ task_ids: ["one", "one"] });
  await finish("one", token, "error");
  expect(JSON.parse(await first)).toMatchObject({
    reports: [{ taskId: "one", label: "one", status: "error", text: token }],
    running_task_ids: ["two"], timed_out: false, all_finished: false,
  });
  expect(JSON.parse(await second)).toMatchObject({ reports: [], consumed_task_ids: ["one"], all_finished: true });
  expect(new SubagentManager({ workspace: manager.workspace }).store.get("one"))
    .toMatchObject({ consumed: true, resultTurnId: "turn" });
});

it("defaults to this turn and outstanding reports and rejects foreign IDs before consuming anything", async () => {
  const { tool, running, finish } = setup();
  running("previous", "earlier");
  running("old", "earlier");
  running("current");
  running("foreign", "turn", "sibling");
  await finish("previous", "done");
  await expect(tool.execute({ task_ids: ["previous", "foreign"] })).rejects.toThrow("subagent_task_not_owned");
  expect(JSON.parse(await tool.execute({}))).toMatchObject({
    reports: [{ taskId: "previous", status: "stop", text: "done" }], running_task_ids: ["current"],
  });
  expect(JSON.parse(await tool.execute({ task_ids: ["old"], timeout_ms: 0 })))
    .toMatchObject({ reports: [], running_task_ids: ["old"], timed_out: true });
  await expect(tool.execute({ timeout_ms: 60_001 })).rejects.toThrow("invalid_wait");
  await expect(tool.execute({ task_ids: Array(21).fill("old") })).rejects.toThrow("invalid_wait");
});

it("times out after 30s without killing the task and releases timers on abort", async () => {
  const { tool, running, finish } = setup();
  running("one");
  vi.useFakeTimers();
  const waiting = tool.execute();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(JSON.parse(await waiting)).toMatchObject({ timed_out: true, running_task_ids: ["one"], all_finished: false });
  const controller = new AbortController();
  const aborted = tool.execute({ timeout_ms: 60_000 }, { abortSignal: controller.signal });
  controller.abort();
  await expect(aborted).rejects.toThrow("run_ended");
  expect(vi.getTimerCount()).toBe(0);
  await finish("one", "late");
  expect(JSON.parse(await tool.execute())).toMatchObject({ reports: [{ text: "late" }], all_finished: true });
});

it("returns cancellation once and does not take a report leased to an active request", async () => {
  const { manager, tool, running, finish } = setup();
  running("one");
  const waiting = tool.execute();
  manager.store.update("one", { state: "cancelled" });
  manager.inbox.wake("parent");
  expect(JSON.parse(await waiting)).toMatchObject({ cancelled_task_ids: ["one"], all_finished: true });
  running("two");
  await finish("two", "value");
  const leases = new Set<string>();
  expect(manager.inbox.receive("parent", 3, leases)).toHaveLength(1);
  expect(JSON.parse(await tool.execute())).toMatchObject({
    reports: [], delivery_pending_task_ids: ["two"], consumed_task_ids: ["one"], all_finished: false,
  });
  manager.inbox.release("parent", leases);
  expect(JSON.parse(await tool.execute())).toMatchObject({ reports: [{ taskId: "two" }], all_finished: true });
  expect(manager.buildTools().has("wait_subagents")).toBe(false);
});
