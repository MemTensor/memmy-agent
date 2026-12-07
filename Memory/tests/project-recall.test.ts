import { expect, it, vi } from "vitest";
import { mixProjectRecall, awaitLocalRecall, prepareProjectRecall } from "../src/server/project-memory.js";
import { countSummaryTokens } from "../src/model/llm.js";
import { RECALLED_HISTORICAL_EVIDENCE } from "../src/service/retrieval/retrieval-service.js";
import type { InjectedContext } from "../src/types.js";
const section: InjectedContext["sections"][number] = { id: "memory-trace_log", title: "trace_log", kind: "trace", memoryLayer: "L1", memoryIds: ["trace_log"], content: "local diagnosis" };
const local = { hits: [], sourceMemoryIds: ["trace_log"], injectedContext: { sections: [section], markdown: "local diagnosis" } };
const headerTokens = countSummaryTokens(`${RECALLED_HISTORICAL_EVIDENCE}\n\n`);
it("uses exact anchors for fallback, deduplicates within a project, and shares the budget", async () => {
  const topic = { id: "topic_share", project_id: "A", topic_name: "HTTP 409", content: "already shared" };
  const decision = { id: "decision_check", project_id: "A", topic_id: "topic_share", content: "HTTP 409: check first",
    conflicts: [{ content: "retry on HTTP 409", user_ids: ["Lee"], create_time: "2026-11-30T09:00:00Z" }] };
  const cloud = { project_mem: { topics: [{ id: "topic_other", project_id: "A", content: "general" }, topic, topic],
    decisions: [decision] } };
  const budget = 150 + headerTokens;
  const mixed = await mixProjectRecall(local, cloud, "HTTP 409", { limit: 5, budget });
  expect(mixed.projectMemory?.selectedIds.slice(0,2)).toEqual(["topic_share","decision_check"]);
  expect(mixed.projectMemory?.selectedIds.filter(id => id === "topic_share")).toHaveLength(1);
  expect(mixed.injectedContext.markdown).toContain("id: trace_log\nlocal diagnosis");
  expect(mixed.projectMemory?.header).toBe(RECALLED_HISTORICAL_EVIDENCE);
  expect(mixed.injectedContext.markdown.startsWith(`${RECALLED_HISTORICAL_EVIDENCE}\n\n`)).toBe(true);
  expect(mixed.injectedContext.markdown.endsWith(mixed.projectMemory!.followUp!)).toBe(true);
  expect(mixed.projectMemory?.blocks.join("\n")).not.toMatch(/Recalled historical evidence|Follow-up memory tools/);
  expect(mixed.injectedContext.markdown).toContain("Lee");
  expect(countSummaryTokens(mixed.injectedContext.markdown)).toBe(mixed.projectMemory?.tokenEstimate);
  expect(countSummaryTokens(mixed.injectedContext.markdown)).toBeLessThanOrEqual(budget);
  expect(mixed.sourceMemoryIds).toEqual(["trace_log"]);
  const empty = await mixProjectRecall(local, cloud, "HTTP 409", { limit: 5, budget: headerTokens });
  expect(empty.injectedContext.markdown).toBe("");
  expect((await mixProjectRecall(local, {}, "409", { limit: 5 })).injectedContext).toBe(local.injectedContext);
});
it("returns project evidence on a failed local retrieval and enforces the message evidence budget", async () => {
  const cloud = Promise.resolve({ project_mem: { topics: [{ project_id: "a", id: "1" }] } });
  expect((await awaitLocalRecall(Promise.reject(new Error("retriever offline")),cloud)).found?.degraded).toContain("local_unavailable");
  const items = Array.from({length:6}, (_,i) => ({ message_id: "message_" + i, conversation_id: "session-" + i, project_id: "a",
    content: "rollback " + "故障".repeat(600) }));
  const budget = 180 + headerTokens;
  const mixed = await mixProjectRecall(local, { project_mem: { messages: items } }, "rollback", { limit: 5, budget });
  expect(mixed.projectMemory?.selectedIds.length).toBeLessThanOrEqual(5);
  expect(mixed.injectedContext.markdown).toContain("rollback");
  expect(mixed.injectedContext.markdown).toContain("故障");
  expect(countSummaryTokens(mixed.injectedContext.markdown)).toBeLessThanOrEqual(budget);
});

it("omits project messages whose original IDs identify multiple conversations", async () => {
  const cloud = { project_mem: { messages: [
    { message_id: "msg_1", project_id: "a", conversation_id: "one", content: "one" },
    { message_id: "msg_1", project_id: "a", conversation_id: "two", content: "two" }
  ] } };
  expect((await mixProjectRecall(local, cloud, "messages", { limit: 5 })).projectMemory).toBeUndefined();
});

it("starts the local recall deadline while project retrieval is still in flight", async () => {
  vi.useFakeTimers();
  try {
    const stalledLocal = new Promise<never>(() => {});
    const cloud = new Promise<Record<string, unknown>>(resolve => {
      setTimeout(() => resolve({ project_mem: { topics: [{ project_id: "a", id: "item" }] } }), 2000);
    });
    const result = vi.fn();
    const joined = awaitLocalRecall(stalledLocal, cloud).then(result);
    await vi.advanceTimersByTimeAsync(2000);
    expect(result).toHaveBeenCalledWith({
      local: undefined,
      found: { project_mem: { topics: [{ project_id: "a", id: "item" }] }, degraded: ["local_unavailable"] }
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

it("keeps a local packet that reached the ranking stage before a slow gateway returned", async () => {
  vi.useFakeTimers();
  try {
    const result = { project_mem: { topics: [{ project_id: "a", id: "item" }] } };
    const cloud = new Promise<Record<string, unknown>>(resolve => { setTimeout(() => resolve(result), 2000); });
    const { preparation, ready } = prepareProjectRecall(cloud);
    const localPacket = (async () => {
      preparation.localReady?.();
      await preparation.available;
      return local;
    })();
    const both = awaitLocalRecall(localPacket, cloud, ready);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(both).resolves.toEqual({ local, found: result });
  } finally {
    vi.useRealTimers();
  }
});
