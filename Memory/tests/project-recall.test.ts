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

it("ranks the text evidence and keeps IDs and provenance available for injection", async () => {
  const source = {
    project_id: "project_internal",
    user_ids: ["user_internal"],
    conversation_id: "conversation_internal",
    message_id: "message_origin"
  };
  const provenance = { project_id: source.project_id, relativity: 0.97651, sources: [source] };
  const cloud = { project_mem: {
    topics: [{ ...provenance, id: "topic_without_text" }, { ...provenance, id: "topic_backups", topic_name: "Backup retention",
      content: "Nightly backup policy", topic_description: "Nightly backup policy", update_time: "2026-12-08" }],
    decisions: [{ ...provenance, id: "decision_retention", content: "Retain backups for 14 days", create_time: "2026-12-08",
      history: [{ content: "Retained for 7 days", create_time: "2026-12-07", reason: "Audit window doubled",
        user_ids: source.user_ids, change_sources: [source] }],
      conflicts: [{ content: "Keep for 3 days", create_time: "2026-12-06", sources: [source] }] }],
    experiences: [{ ...provenance, id: "experience_restore", task_intent: "Verify a backup",
      content: "Restore to an isolated test database" }],
    timelines: [{ ...provenance, id: "timeline_restored", content: "Restore completed", create_time: "2026-12-08" }],
    messages: [{ ...source, message_id: "message_output", content:
      '<memmy_memory_context source="turn_start">duplicate recall</memmy_memory_context>\n{"restore_result":"OK"}' }]
  } };
  const skill: InjectedContext["sections"][number] = { id: "memory-skill_restore", title: "Skill",
    kind: "skill", memoryLayer: "Skill", memoryIds: ["skill_restore"], content:
      "id: skill_restore\nsource agent: agent_internal\nsource skill: skill_internal\nsource version: version_internal\n\nName:\nRestore backups\n\nDescription:\nid: audit-evidence" };
  const policy: InjectedContext["sections"][number] = { id: "memory-policy_restore", title: "Experience",
    kind: "policy", memoryLayer: "L2", memoryIds: ["policy_restore"], content:
      "id: policy_restore\n\nUse:\nUse as prior successful guidance when the current task matches.\n\nTrigger:\nVerify backup integrity\n\nGuidance:\nCompare checksums" };
  const localEvidence = {
    hits: [], sourceMemoryIds: ["skill_restore", "policy_restore"],
    injectedContext: { sections: [skill, policy], markdown: "" }
  };
  const rank = vi.fn(async (candidates: string[]) =>
    ({ indices: [candidates.length - 1, 1, 4], status: ["llm_filter:llm_filtered"] }));
  const mixed = await mixProjectRecall(localEvidence, cloud, "How did the backups go?", { limit: 5, rank });

  expect(rank).toHaveBeenCalledExactlyOnceWith([
    "[PROJECT TOPICS] 2026-12-08\nBackup retention\nNightly backup policy",
    "[PROJECT DECISIONS] 2026-12-08\nRetain backups for 14 days\nPrevious decision (2026-12-07): Retained for 7 days Reason: Audit window doubled\nConflicting decision (2026-12-06): Keep for 3 days",
    "[PROJECT EXPERIENCES] Restore to an isolated test database\nVerify a backup",
    "[PROJECT TIMELINES] 2026-12-08\nRestore completed",
    '[PROJECT MESSAGES] {"restore_result":"OK"}',
    "[LOCAL Skill skill] Name:\nRestore backups\n\nDescription:\nid: audit-evidence",
    "[LOCAL L2 policy] Trigger:\nVerify backup integrity\n\nGuidance:\nCompare checksums"
  ]);
  expect(mixed.projectMemory?.selectedIds).toEqual(["memory-policy_restore", "decision_retention", "message_output"]);
  expect(mixed.projectMemory?.blocks[0]).toContain("id: policy_restore");
  expect(mixed.projectMemory?.blocks[1]).toContain('"user_ids":["user_internal"]');
  expect(mixed.projectMemory?.blocks[2]).toContain("id: message_output");
  expect(mixed.projectMemory?.followUp).toContain("memmy_memory_get(id)");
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

it("admits a strongly matching original statement when older structured results fill the project limit", async () => {
  const cloud = { project_mem: {
    topics: [{ project_id: "p", id: "topic_old", content: "Publishing and deployment overview", relativity: 0.72 }],
    decisions: [
      { project_id: "p", id: "decision_old_1", content: "The public API export was previously frozen", relativity: 0.73 },
      { project_id: "p", id: "decision_old_2", content: "Earlier deployments used the legacy digest", relativity: 0.68 }
    ],
    messages: [
      { project_id: "p", conversation_id: "c", message_id: "m_current", content: "Release engineers now use a SHA-512 package digest", relativity: 0.97 },
      { project_id: "p", conversation_id: "c", message_id: "m_ack", content: "Release engineers now use a SHA-512 package digest", relativity: 0.96 }
    ]
  } };
  const rank = vi.fn(async (_candidates: string[]) => ({ indices: [0, 1], status: [] }));
  const result = await mixProjectRecall(local, cloud, "Recover the current package digest and the public API export policy", { limit: 2, rank });
  const candidates = rank.mock.calls[0]?.[0];
  expect(candidates?.filter(candidate => candidate.startsWith("[PROJECT "))).toHaveLength(2);
  expect(candidates?.filter(candidate => candidate.includes("SHA-512"))).toHaveLength(1);
  expect(result.projectMemory?.selectedIds).toContain("m_current");
});
