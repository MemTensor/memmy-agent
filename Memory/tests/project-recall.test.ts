import { expect, it, vi } from "vitest";
import { mixProjectRecall, awaitLocalRecall } from "../src/server/project-memory.js";
import { countSummaryTokens } from "../src/model/llm.js";
import type { InjectedContext } from "../src/types.js";
const section: InjectedContext["sections"][number] = { id: "local", title: "log", kind: "trace", memoryLayer: "L1", memoryIds: ["log"], content: "local diagnosis" };
const local = { hits: [], sourceMemoryIds: ["log"], injectedContext: { sections: [section], markdown: "local diagnosis" } };
it("ranks exact anchors, deduplicates within a project, keeps conflicts, and shares the budget", () => {
  const topic = { id: "share", project_id: "A", topic_name: "HTTP 409", content: "already shared" };
  const decision = { id: "d1", project_id: "A", topic_id: "share", content: "HTTP 409: check first",
    conflicts: [{ content: "retry on HTTP 409", user_ids: ["Lee"], create_time: "2026-11-30T09:00:00Z" }] };
  const cloud = { project_mem: { topics: [{ id: "other", project_id: "A", content: "general" }, topic, topic, { ...topic, project_id: "B" }],
    decisions: [decision] } };
  const mixed = mixProjectRecall(local, cloud, "HTTP 409", 150);
  expect(mixed.projectMemory?.selectedIds.slice(0,2)).toEqual(["project:A:share","project:B:share"]);
  expect(mixed.projectMemory?.selectedIds.filter(id => id === "project:A:share")).toHaveLength(1);
  expect(mixed.injectedContext.markdown).toContain("local diagnosis");
  expect(mixed.injectedContext.markdown).toContain("Lee");
  expect(countSummaryTokens(mixed.injectedContext.markdown)).toBeLessThanOrEqual(150);
  expect(mixed.sourceMemoryIds).toEqual(["log"]);
  expect(mixProjectRecall(local, {}, "409").injectedContext).toBe(local.injectedContext);
});
it("returns project evidence on a failed local retrieval and enforces the message evidence budget", async () => {
  const cloud = Promise.resolve({ project_mem: { topics: [{ project_id: "a", id: "1" }] } });
  expect((await awaitLocalRecall(Promise.reject(new Error("retriever offline")),cloud)).found?.degraded).toContain("local_unavailable");
  const items = Array.from({length:6}, (_,i) => ({ message_id: "same-message", conversation_id: "session-" + i, project_id: "a",
    content: "rollback " + "故障".repeat(600) }));
  const mixed = mixProjectRecall(local, { project_mem: { messages: items } }, "rollback", 180);
  expect(mixed.projectMemory?.selectedIds.length).toBeLessThanOrEqual(5);
  expect(mixed.injectedContext.markdown).toContain("rollback");
  expect(mixed.injectedContext.markdown).toContain("故障");
  expect(countSummaryTokens(mixed.injectedContext.markdown)).toBeLessThanOrEqual(180);
});

it("starts the local recall deadline while project retrieval is still in flight", async () => {
  vi.useFakeTimers();
  try {
    const stalledLocal = new Promise<never>(() => {});
    const cloud = new Promise<Record<string, unknown>>(resolve => {
      setTimeout(() => resolve({ project_mem: { topics: [{ id: "item" }] } }), 2000);
    });
    const result = vi.fn();
    const joined = awaitLocalRecall(stalledLocal, cloud).then(result);
    await vi.advanceTimersByTimeAsync(2000);
    expect(result).toHaveBeenCalledWith({
      local: undefined,
      found: { project_mem: { topics: [{ id: "item" }] }, degraded: ["local_unavailable"] }
    });
    await joined;
  } finally {
    vi.useRealTimers();
  }
});

it("returns local recall when the project request fails", async () => {
  const joined = awaitLocalRecall(Promise.resolve(local), Promise.reject(new Error("gateway offline")));
  await expect(joined).resolves.toEqual({ local, found: { degraded: ["desktop_unavailable"] } });
});
