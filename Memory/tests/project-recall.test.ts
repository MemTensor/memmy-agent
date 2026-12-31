import { expect, it, vi } from "vitest";
import { DesktopProjectMemory, mixProjectRecall, awaitLocalRecall, prepareProjectRecall } from "../src/server/project-memory.js";
import { countSummaryTokens } from "../src/model/llm.js";
import { withInteractiveModelRequest } from "../src/model/request-scope.js";
import { FOLLOW_UP_MEMORY_TOOLS, RECALLED_HISTORICAL_EVIDENCE } from "../src/service/retrieval/retrieval-service.js";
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
  expect(mixed.projectInjections?.map(item => item.reference)).toEqual([
    { id: "topic_share", projectId: "A", kind: "topics" },
    { id: "decision_check", projectId: "A", kind: "decisions" },
    { id: "topic_other", projectId: "A", kind: "topics" }
  ]);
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
  const injected = mixed.projectInjections![0]!;
  expect(injected.content).toBe(mixed.projectMemory!.blocks[injected.position]);
  expect(injected.content).toMatch(/…$/u);
  expect(injected.content.length).toBeLessThan(items[0]!.content.length);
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
  expect(mixed.jointRanking).toMatchObject({
    kept: [
      { localIds: ["policy_restore"] },
      { project: { id: "decision_retention" } },
      { project: { id: "message_output" } }
    ],
    llmFiltered: [
      { project: { id: "topic_backups" } },
      { project: { id: "experience_restore" } },
      { project: { id: "timeline_restored" } },
      { localIds: ["skill_restore"] }
    ],
    llmApplied: true,
    projectRecalled: 6
  });
  expect(JSON.stringify(mixed.jointRanking)).not.toContain("Retain backups");
  expect(mixed.projectMemory?.blocks[0]).toContain("id: policy_restore");
  expect(mixed.projectMemory?.blocks[1]).toContain('"user_ids":["user_internal"]');
  expect(mixed.projectMemory?.blocks[2]).toContain("id: message_output");
  expect(mixed.projectMemory?.followUp).toContain("memmy_memory_get(id)");
});

it("distinguishes LLM drops from candidates outside the shortlist and the injection budget", async () => {
  const cloud = { project_mem: { topics: [
    { id: "kept", project_id: "p", content: "Team practices", relativity: 0.9 },
    { id: "dropped", project_id: "p", content: "Unrelated practice", relativity: 0.7 },
    { id: "not_ranked", project_id: "p", content: "Background detail", relativity: 0.5 }
  ] } };
  const empty = { hits: [], sourceMemoryIds: [], injectedContext: { sections: [], markdown: "" } };
  const result = await mixProjectRecall(empty, cloud, "What is the practice?", {
    limit: 2, budget: 1, rank: async () => ({ indices: [0], status: ["llm_filter:llm_filtered"] })
  });
  expect(result.jointRanking).toMatchObject({
    kept: [{ project: { id: "kept" } }],
    llmFiltered: [{ project: { id: "dropped" } }],
    llmApplied: true, projectRecalled: 3
  });
  expect(result.projectInjections).toEqual([]);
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
    await vi.advanceTimersByTimeAsync(9999);
    expect(result).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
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

it.each([8_000, 1_000])("keeps project evidence inside a %i ms HTTP budget when local search and ranking stall", async timeoutMs => {
  vi.useFakeTimers();
  try {
    const cloud = Promise.resolve({ project_mem: {
      decisions: [{ project_id: "p", id: "rule", content: "Retain the original decision." }]
    } });
    const rank = vi.fn(() => new Promise<never>(() => {}));
    const pending = withInteractiveModelRequest(async () => {
      const { found } = await awaitLocalRecall(new Promise<never>(() => {}), cloud);
      return mixProjectRecall({ hits: [], sourceMemoryIds: [], injectedContext: { sections: [], markdown: "" } },
        found!, "What did the project decide?", { limit: 2, rank });
    }, { timeoutMs });
    const result = expect(pending).resolves.toMatchObject({
      degraded: ["local_unavailable"],
      rankingStatus: ["llm_filter:joint_timeout_fallback"],
      projectMemory: { selectedIds: ["rule"] }
    });
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    await result;
    expect(rank).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps local recall that finishes after the old window and before 10 seconds", async () => {
  vi.useFakeTimers();
  try {
    const result = { project_mem: { topics: [{ project_id: "a", id: "item" }] } };
    const cloud = new Promise<Record<string, unknown>>(resolve => { setTimeout(() => resolve(result), 2000); });
    const preparation = prepareProjectRecall(cloud);
    const localPacket = (async () => {
      await preparation.available;
      await new Promise(resolve => setTimeout(resolve, 6500));
      return local;
    })();
    const both = awaitLocalRecall(localPacket, cloud);
    await vi.advanceTimersByTimeAsync(8500);
    await expect(both).resolves.toEqual({ local, found: result });
  } finally {
    vi.useRealTimers();
  }
});

it("returns project evidence within the Agent deadline when local retrieval and model admission are slow", async () => {
  vi.useFakeTimers();
  try {
    const cloud = Promise.resolve({
      project_mem: { decisions: [{ project_id: "p", id: "rule", content: "Retain the original decision." }] }
    });
    const slowLocal = new Promise<typeof local>(resolve => setTimeout(() => resolve(local), 11_900));
    const rank = vi.fn(() => new Promise<{ indices: number[]; status: string[] }>(resolve => {
      setTimeout(() => resolve({ indices: [], status: [] }), 18_600);
    }));
    const response = vi.fn();
    const recalled = awaitLocalRecall(slowLocal, cloud)
      .then(({ local: ready, found }) => mixProjectRecall(
        ready ?? { hits: [], sourceMemoryIds: [], injectedContext: { sections: [], markdown: "" } },
        found!, "What did the project decide?", { limit: 2, rank }))
      .then(response);
    await vi.advanceTimersByTimeAsync(12_999);
    expect(rank).toHaveBeenCalledOnce();
    expect(response).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(response).toHaveBeenCalledWith(expect.objectContaining({
      rankingStatus: ["llm_filter:joint_timeout_fallback"],
      jointRanking: expect.objectContaining({ llmApplied: false, llmFiltered: [] }),
      projectMemory: expect.objectContaining({ selectedIds: ["rule"] }),
      projectInjections: [{ reference: { id: "rule", kind: "decisions", projectId: "p" },
        position: 0, content: "id: rule\nRetain the original decision." }]
    }));
    await vi.advanceTimersByTimeAsync(15_600);
    expect(response).toHaveBeenCalledOnce();
    await recalled;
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

it("uses the same source weights with or without an explicit request for conventions", async () => {
  const messages = [0.99, 0.98, 0.94].map((relativity, i) => ({
    message_id: "m" + i, project_id: "A", conversation_id: "c", relativity,
    content: (i === 0 ? "[输出] " : "") + "file.py line " + i
  }));
  const decisions = [
    { id: "d0", project_id: "A", content: "团队约定使用 UTC", relativity: 0.55 },
    { id: "d1", project_id: "A", content: "All new names must be camelCase", relativity: 0.51 },
    { id: "d2", project_id: "A", content: "Merged a patch", relativity: 0.65,
      history: [{ content: "Always require approval" }] }
  ];
  const cloud = { project_mem: { messages, decisions } };
  const empty = { ...local, injectedContext: { sections: [], markdown: "" } };
  const rank = async () => ({ indices: [0, 1], status: [] });
  const top = async (query: string, useRanker = true) =>
    (await mixProjectRecall(empty, cloud, query, { limit: 2, rank: useRanker ? rank : undefined })).projectMemory?.selectedIds;
  for (const query of ["Fix file.py", "Fix file.py using team conventions", "按团队规范修改 file.py", "show me file.py"]) {
    expect(await top(query)).toEqual(["m1", "m2"]);
  }
  expect(await top("show me file.py test output")).toEqual(["m0", "m1"]);
  expect(await top("按团队规范修改 file.py", false)).toEqual(["m0", "m1"]);
  decisions[0]!.relativity = 0.99;
  expect(await top("按团队约定修改")).toEqual(["d0", "m1"]);
});

it("limits historical tool evidence, retains the exit status and preserves verbatim requests", async () => {
  const content = "[输出] start " + "line abc🙂 ".repeat(500) + "[退出码] 7";
  const messages = [{ message_id: "output", project_id: "a", conversation_id: "c", content }];
  const cloud = { project_mem: { messages } };
  const rank = vi.fn(async (_descriptions: string[]) => ({ indices: [0], status: [] }));
  const short = await mixProjectRecall(local, cloud, "遵守项目规范", { limit: 1, rank });
  const block = short.projectMemory!.blocks[0]!;
  expect(block).toContain("id: output\n[输出] start");
  expect(block).toContain("[退出码] 7");
  expect(block).not.toContain("�");
  expect(countSummaryTokens(block.slice("id: output\n".length))).toBeLessThanOrEqual(64);
  expect(rank.mock.calls[0]![0][0]).toContain("[退出码] 7");
  const full = await mixProjectRecall(local, cloud, "按项目规范检查原始日志", { limit: 1, rank });
  expect(rank.mock.calls[1]![0][0]).toContain(content);
  expect(full.projectMemory!.tokenEstimate).toBeLessThanOrEqual(3000);
  expect(messages[0]!.content).toBe(content);
});

it("keeps the history and provenance of unresolved conflicts for all requests", async () => {
  const decision = { project_id: "p", id: "d", content: "Always use UTC", history: [{ content: "Local time" }],
    conflicts: [{ content: "Use GMT+1" }], sources: [{ message_id: "source" }] };
  const cloud = { project_mem: { decisions: [decision] } };
  const rank = vi.fn(async (_d: string[]) => ({ indices: [0], status: [] }));
  const now = await mixProjectRecall(local, cloud, "What are our project conventions?", { limit: 1, rank });
  expect(rank.mock.calls[0]![0][0]).toContain("Local time");
  expect(now.projectMemory!.blocks[0]).toContain("Local time");
  expect(now.projectMemory!.blocks[0]).toContain("Use GMT+1");
  expect(now.projectMemory!.blocks[0]).toContain("source");
  const then = await mixProjectRecall(local, cloud, "Compare old conventions with current conventions", { limit: 1, rank });
  expect(then.projectMemory!.blocks[0]).toContain("Local time");
});

it("keeps the first ranked copy of a repeated statement and fills the remaining space", async () => {
  const cloud = { project_mem: { messages: ["local diagnosis", "another fact"].map((content, i) => ({
    project_id: "p", conversation_id: "c", message_id: "m" + i, content
  })) } };
  const rank = async () => ({ indices: [2, 0, 1], status: [] });
  const result = await mixProjectRecall(local, cloud, "team rules", { limit: 2, rank });
  expect(result.projectMemory!.selectedIds).toEqual(["memory-trace_log", "m1"]);
  expect(result.sourceMemoryIds).toEqual(["trace_log"]);
});

it("downweights tool echoes including exact filenames, but keeps requested diagnostic evidence", async () => {
  const source = { project_id: "p", conversation_id: "c" };
  const cloud = { project_mem: { messages: [
    { ...source, message_id: "output", content: "[输出] app.ts " + "log ".repeat(250), relativity: 0.99 },
    { ...source, message_id: "call", content: "[工具调用] app.ts", relativity: 0.97 },
    { ...source, message_id: "tool", content: "app.ts", role: "tool", relativity: 0.95 },
    { ...source, message_id: "rule", content: "Our package uses strict mode.", role: "user", relativity: 0.36 }
  ] } };
  const rank = async () => ({ indices: [0], status: [] });
  for (const query of ["Update app.ts", "Update app.ts using team rules", "给日志模块 app.ts 加一个字段"]) {
    const result = await mixProjectRecall(local, cloud, query, { limit: 1, rank });
    expect(result.projectMemory?.selectedIds).toEqual(["rule"]);
  }
  for (const query of ["按团队规范排查 app.ts 的日志", "Show the terminal output for app.ts"]) {
    const result = await mixProjectRecall(local, cloud, query, { limit: 1, rank });
    expect(result.projectMemory?.selectedIds).toEqual(["output"]);
    expect(result.projectMemory?.blocks[0]).toContain("log ".repeat(250));
  }
});

it("recognizes native shell and file results without mistaking a filename or a user quote for a tool request", async () => {
  const shell = "result ".repeat(180) + "\n\nExit code: 0\nElapsed: 1.2s";
  const file = " 1| start\n 2| " + "source ".repeat(180) + "\n\nEnd of file";
  const cloud = { project_mem: { messages: [shell, file, "[输出] quoted " + shell].map((content, i) => ({
    message_id: "m" + i, conversation_id: "c", project_id: "p", content, role: i === 2 ? "user" : undefined
  })) } };
  const run = async (query: string) => (await mixProjectRecall(local, cloud, query, {
    limit: 3, rank: async () => ({ indices: [0, 1, 2], status: [] })
  })).projectMemory!.blocks.join("\n");
  const short = await run("Follow team conventions in debug.py");
  expect(short).toContain("[输出] quoted " + shell);
  expect(short).not.toContain("id: m0\n" + shell);
  expect(short).not.toContain(file);
  expect(short).toContain("End of file");
  const full = await run("Debug this failure in debug.py using team conventions");
  expect(full).toContain("id: m0\n" + shell);
  expect(full).toContain(file);
});

it("ranks a message together with its conditions regardless of the request wording", async () => {
  const content = "团队约定使用下划线命名。仅适用于 Java 模块。";
  const cloud = { project_mem: { messages: [
    { project_id: "p", conversation_id: "c", message_id: "names", role: "user", content }
  ] } };
  for (const query of ["加一个变量", "按团队规范加一个变量", "Use team conventions"]) {
    const rank = vi.fn(async (_: string[]) => ({ indices: [0], status: [] }));
    const result = await mixProjectRecall(local, cloud, query, { limit: 1, rank });
    expect(rank.mock.calls[0]![0][0]).toBe("[PROJECT MESSAGES] " + content);
    expect(result.projectMemory!.blocks).toEqual(["id: names\n" + content]);
    expect(result.projectMemory!.header).toBe(RECALLED_HISTORICAL_EVIDENCE);
  }
});

it("keeps one-off exceptions, code, and historical evidence intact when ranking", async () => {
  const messages = ["团队规范。统一用 UTC。本次例外。", "Team rules. Use fenced code.\n```\nA. B.\n```"];
  const cloud = { project_mem: { messages: messages.map((content,i) => ({
    project_id: "p", conversation_id: "c", message_id: "r"+i, content
  })) } };
  for (const query of ["当前团队规范", "show previous team conventions"]) {
    const rank = vi.fn(async (_: string[]) => ({ indices: [0, 1], status: [] }));
    await mixProjectRecall(local, cloud, query, { limit: 2, rank });
    expect(rank.mock.calls[0]![0].filter(row => row.startsWith("[PROJECT"))).toHaveLength(2);
  }
});

it("does not splice an excerpt across projects or split tool output and assistant statements", async () => {
  const message = { conversation_id: "c", content: "Team rules. Use UTC. Record offsets.", relativity: 0.95 };
  const cloud = { project_mem: { messages: [
    ...["p", "q"].map(project_id => ({ ...message, project_id, message_id: "ambiguous", role: "user" })),
    { ...message, project_id: "p", message_id: "tool", role: "tool", content: "Team rules. Use YAML. Keep spelling." },
    { ...message, project_id: "p", message_id: "assistant", role: "assistant", content: "Team rules. Use JSON. Quote keys." }
  ] } };
  const rank = vi.fn(async (input: string[]) => ({ indices: input.map((_, i) => i), status: [] }));
  const result = await mixProjectRecall(local, cloud, "Use team conventions", { limit: 4, rank });
  const input = rank.mock.calls[0]![0];
  expect(input).toHaveLength(3);
  expect(input.join(" ")).not.toContain("UTC");
  expect(result.projectMemory?.selectedIds).not.toContain("ambiguous");
});

it("retains the original message on ranking fallback and charges the budget per source", async () => {
  const content = "团队要求如下。时间戳使用 UTC。保留原时区。";
  const cloud = { project_mem: { messages: [{
    project_id: "p", conversation_id: "c", message_id: "user", content, relativity: 0.9
  }] } };
  const rank = vi.fn(async (input: string[]) => ({
    indices: input.map((_, i) => i), status: ["llm_filter:llm_failed_fallback_cap"]
  }));
  const run = (budget?: number) => mixProjectRecall(local, cloud, "按团队规范修改", { limit: 1, rank, budget });
  const result = await run();
  expect(rank.mock.calls[0]![0].filter(x => x.includes("[source"))).toHaveLength(3);
  expect(result.projectMemory?.blocks).toEqual(["id: user\n" + content]);
  expect((await run(1)).projectMemory?.blocks).toHaveLength(0);
});

it("keeps whole ranked records across scopes even if their bodies look dated", async () => {
  const messages = ["[2026-01-01] Team rules require tabs. Only in scripts.",
    "[2026-02-01] We agreed on spaces for SQL.", "Team rules require tabs."].map((content, i) => ({
    project_id: i === 2 ? "other" : "private-alpha", conversation_id: "c", message_id: "msg" + i, content
  }));
  const rank = vi.fn(async (_: string[]) => ({ indices: [0, 1, 2], replacements: [[0, 1]] as [number, number][], status: [] }));
  const result = await mixProjectRecall(local, { project_mem: { messages } }, "Follow current team conventions", { limit: 3, rank });
  const input = rank.mock.calls[0]![0];
  expect(input[0]).toContain("[project 1]");
  expect(input[2]).toContain("[project 2]");
  expect(input.join(" ")).not.toContain("private-alpha");
  expect(result.projectMemory!.blocks).toEqual(messages.map(m => "id: " + m.message_id + "\n" + m.content));
});

it("keeps rule evidence compact without exposing unranked summary tails or changing historical reads", async () => {
  const decision = { project_id: "p", id: "d", content: "All new APIs must use UTC.",
    sources: [{ message_id: "origin", quote: "unused verbose quote ".repeat(300) }] };
  const episode = { project_id: "p", id: "e", content: "src/date.ts " + "old logs ".repeat(150) +
    "unreviewed middle " + "irrelevant examples ".repeat(140) + "end marker" };
  const run = (query: string) => mixProjectRecall(local, { project_mem: { decisions: [decision], episodes: [episode] } },
    query, { limit: 2, rank: async () => ({ indices: [0,1], status: ["llm_filter:llm_filtered"] }) });
  const result = await run("Update the date formatter");
  expect(result.projectMemory!.selectedIds).toEqual(["d","e"]);
  expect(result.injectedContext.markdown).toMatch(/id: d\nAll new APIs must use UTC/);
  expect(result.injectedContext.markdown).not.toMatch(/verbose quote|unreviewed middle/);
  expect(result.injectedContext.markdown).toContain("src/date.ts");
  expect(result.injectedContext.markdown).toContain("end marker");
  expect((await run("Show original team conventions")).injectedContext.markdown).toContain("verbose quote");
});

it("selects independent original clauses without a convention trigger or a wording bonus", async () => {
  const messages = [
    { project_id: "p", conversation_id: "c", message_id: "m", role: "user", relativity: 0.95,
      content: "Store the digest. Remove old files. Record its size." },
    { project_id: "p", conversation_id: "c", message_id: "other", role: "user", relativity: 0.6,
      content: "We agreed to use XML." }
  ];
  for (const query of ["Update the exporter", "Update the exporter using team conventions"]) {
    const rank = vi.fn(async (lines: string[]) => ({
      indices: [2, 0], status: ["llm_filter:llm_filtered"]
    }));
    const result = await mixProjectRecall(local, { project_mem: { messages } }, query, { limit: 1, rank });
    const lines = rank.mock.calls[0]![0];
    expect(lines.slice(0, 3).map(x => x.split("] ").at(-1))).toEqual(["Store the digest.", "Remove old files.", "Record its size."]);
    expect(lines.join(" ")).not.toContain("XML");
    expect(result.projectMemory?.blocks).toEqual(["id: m\nStore the digest. … Record its size."]);
    expect(result.jointRanking?.kept).toHaveLength(1);
    expect(result.projectInjections?.[0]?.content).toBe(result.projectMemory?.blocks[0]);
    expect(result.injectedContext.tokenEstimate).toBe(countSummaryTokens(result.injectedContext.markdown));
  }
});

it("distinguishes diagnostic feature names from requests to investigate a failure", async () => {
  const log = "[输出] " + "session log ".repeat(120) + "Exit code: 4";
  const cloud = { project_mem: { messages: [{ message_id: "log", conversation_id: "thread",
    project_id: "p", content: log, role: "tool" }] } };
  const rank = async () => ({ indices: [0], status: [] });
  const block = async (query: string) =>
    (await mixProjectRecall(local, cloud, query, { limit: 1, rank })).projectMemory!.blocks[0];
  for (const task of ["Add a debug endpoint", "Rename the debug toggle", "实现调试菜单"]) {
    const excerpt = await block(task);
    expect(excerpt).toContain("Exit code: 4");
    expect(excerpt!.length).toBeLessThan(log.length);
  }
  for (const task of ["Debug startup", "Can you troubleshoot the connection?", "请调试网络连接"]) {
    expect(await block(task)).toContain(log);
  }
});

it("bounds long message previews without treating partial text as an independent update", async () => {
  const base = { project_id: "p", conversation_id: "c", role: "user" };
  const content = "New export settings. " + "detail ".repeat(225) + "middle marker " + "detail ".repeat(225) + "Keep exceptions.";
  const messages = [
    { ...base, message_id: "a", content: "Use TSV.", chat_time: "2026-01-01", relativity: 1 },
    { ...base, message_id: "b", content, chat_time: "2026-02-02", relativity: 0.9 }
  ];
  const rank = vi.fn(async (_: string[]) => ({ indices: [0, 1], replacements: [[0, 1]] as [number, number][], status: [] }));
  const run = (query: string) => mixProjectRecall(local, { project_mem: { messages } }, query, { limit: 2, rank });
  const preview = await run("Prepare the export");
  expect(preview.projectMemory!.selectedIds).toEqual(["a", "b"]);
  const excerpt = preview.projectMemory!.blocks[1]!.slice("id: b\n".length);
  expect(excerpt).toContain("Keep exceptions.");
  expect(excerpt).not.toContain("middle marker");
  expect(rank.mock.calls[0]![0][1]).toBe("[PROJECT MESSAGES] " + excerpt);
  expect((await run("Show full messages")).projectMemory!.blocks[1]).toContain(content);
});

it("keeps topic provenance available on request and avoids duplicate decision timestamps", async () => {
  const time = "2026-05-10T08:00:00Z";
  const topics = [{ project_id: "p", id: "topic", content: "Delivery", sources: [{ message_id: "receipt" }] }];
  const decisions = [{ project_id: "p", id: "d", status: 0, chat_time: time, content: `[${time} | 1 | active] Keep a copy.` }];
  const rank = vi.fn(async (_: string[]) => ({ indices: [0, 1], status: [] }));
  const run = (query: string) => mixProjectRecall(local, { project_mem: { topics, decisions } }, query, { limit: 2, rank });
  expect((await run("Send the package")).injectedContext.markdown).not.toContain("receipt");
  expect(rank.mock.calls[0]![0].join("\n").split(time)).toHaveLength(2);
  expect((await run("Show the sources")).injectedContext.markdown).toContain("receipt");
});

it("uses API status for archived decisions, preserving direct lookups, history and conflicts", async () => {
  const base = { project_id: "p", chat_time: "2026-03-01" };
  const decisions = [
    { ...base, id: "a", status: 1, content: "Archive exports." },
    { ...base, id: "b", status: "archived", content: "Use JSON." },
    { ...base, id: "c", status: 2, content: "Pending review." },
    { ...base, id: "d", content: "[2026-03-01 | Joe | archived] Do not infer status from content." }
  ];
  const rank = async (lines: string[]) => ({ indices: lines.map((_, i) => i), status: [] });
  const run = async (query: string) => (await mixProjectRecall(local, { project_mem: { decisions } },
    query, { limit: 8, rank })).projectMemory!.selectedIds;
  expect(await run("Prepare an export")).toEqual(["c", "d", "memory-trace_log"]);
  expect(await run("Show history")).toEqual(["a", "b", "c", "d", "memory-trace_log"]);
  expect(await run("Find `a`")).toContain("a");
});

it("uses a shared source as a soft signal only within its project and conversation", async () => {
  const original = { project_id: "p", conversation_key: "thread", message_id: "m", content: "Prefer TSV.", relativity: 0.94 };
  const decision = { id: "d", project_id: "p", status: 0, chat_time: "2026-04-02", relativity: 0.9,
    content: "Exports use TSV.", sources: [{ conversation_key: "thread", message_id: "m" }] };
  const run = async (change = {}, query = "Build an export", limit = 1) =>
    (await mixProjectRecall(local, { project_mem: { messages: [original], decisions: [{ ...decision, ...change }] } },
      query, { limit, rank: async (lines: string[]) => ({ indices: lines.map((_, i) => i), status: [] }) })).projectMemory!.selectedIds;
  expect(await run()).toEqual(["d"]);
  expect(await run({}, "Build an export", 2)).toEqual(["m", "d"]);
  for (const change of [{ project_id: "q" }, { sources: [{ conversation_key: "another", message_id: "m" }] },
    { status: 2 }, { truncated: true }, { chat_time: "bad date" }, { chat_time: undefined, create_time: "2026-04-02" },
    { conflicts: [{content: "Use JSON."}] }, { relativity: 0.1 }]) expect(await run(change)).toEqual(["m"]);
  expect(await run({}, "Read `m`")).toEqual(["m"]);
  expect(await run({}, "Show original messages")).toEqual(["m"]);
});

it("preserves valid dates and only includes selected clauses in a partial source", async () => {
  const messages = [
    { project_id: "p", conversation_id: "c", message_id: "old", content: "[2026-01-02] 日期按本地时区。保留原始偏移量。" },
    { project_id: "p", conversation_id: "c", message_id: "new", content: "日期改用 UTC。", chat_time: "2026-03-01T00:00:00Z" },
    { project_id: "q", conversation_id: "c", message_id: "other", content: "[2026-01-02] 日期按本地时区。" }
  ];
  const rank = vi.fn(async (_: string[]) => ({ indices: [2, 1, 3], status: ["llm_filter:llm_filtered"] }));
  const result = await mixProjectRecall(local, { project_mem: { messages } }, "更新日期处理", { limit: 4, rank });
  const lines = rank.mock.calls[0]![0];
  expect(lines[1]).toContain("[2026-01-02]");
  expect(lines[2]).toContain("[2026-03-01T00:00:00Z]");
  expect(result.projectMemory?.selectedIds).toEqual(["new", "old", "other"]);
  expect(result.projectMemory?.blocks[1]).toContain("保留原始偏移量。");
  expect(result.projectMemory?.blocks[1]).not.toContain("本地时区");
  expect(result.projectMemory?.blocks[2]).toContain("本地时区");
});

it("never infers replacement from chronology or unrequested model fields", async () => {
  const run = async (date: string, options: { query?: string; chat_time?: string; indices?: number[]; pairs?: [number, number][] } = {}) => {
    const messages = [
      { project_id: "p", conversation_id: "c", message_id: "a", content: date + "Use TSV.", chat_time: options.chat_time },
      { project_id: "p", conversation_id: "c", message_id: "b", content: "[2026-03-02] Switch to CSV." }
    ];
    const result = await mixProjectRecall(local, { project_mem: { messages } }, options.query ?? "Update the export", {
      limit: 2, rank: async () => ({ indices: options.indices ?? [0, 1], replacements: options.pairs ?? [[0, 1]], status: [] })
    });
    return result.projectMemory!.selectedIds;
  };
  const older = "[2026-02-10] ";
  expect(await run(older)).toEqual(["a", "b"]);
  for (const date of ["", "[2026-02-31] ", "[2026-03-02] ", "[2026-03-03] ", "Updated [2025-01-01] "]) {
    expect(await run(date)).toEqual(["a", "b"]);
  }
  expect(await run(older, { chat_time: "2026-04-01T00:00:00Z" })).toEqual(["a", "b"]);
  expect(await run(older, { indices: [0] })).toEqual(["a"]);
  expect(await run(older, { pairs: [[0, 1], [1, 0]] })).toEqual(["a", "b"]);
  for (const query of ["Show the original messages", "List previous team conventions", "给我历史版本"]) {
    expect(await run(older, { query })).toEqual(["a", "b"]);
  }
});

it("lets a strong original compete with similar summaries without reserving a slot for messages", async () => {
  const summary = { project_id: "p", content: "Archive delivery receipts in encrypted cold storage" };
  const episodes = [
    { ...summary, id: "e1", relativity: 0.96 },
    { ...summary, id: "e2", content: summary.content + " nightly", relativity: 0.94 }
  ];
  const original = { project_id: "p", message_id: "m", conversation_id: "c",
    content: "Keep the encryption key outside the archive.", relativity: 0.87 };
  const rank = async () => ({ indices: [0, 1], status: [] });
  const run = async (relativity: number) => (await mixProjectRecall(local,
    { project_mem: { episodes, messages: [{ ...original, relativity }] } },
    "Secure receipt storage", { limit: 2, rank })).projectMemory!.selectedIds;
  expect(await run(original.relativity)).toEqual(["e1", "m"]);
  expect(await run(0.08)).toEqual(["e1", "e2"]);
});

it("uses source metadata and completeness, never treats a missing role as an explicit user", async () => {
  const base = { project_id: "p", conversation_id: "c" };
  const messages = [
    { ...base, message_id: "reply", role: "assistant", content: "My guess is seven days", relativity: 0.94 },
    { ...base, message_id: "fragment", content: "Retention covers " + "old exports ".repeat(300), relativity: 0.92 },
    { ...base, message_id: "source", role: "user", content: "Delete exports after a week.", relativity: 0.89 }
  ];
  const rank = async () => ({ indices: [0], status: [] });
  const top = async (query: string) => (await mixProjectRecall(local, { project_mem: { messages } },
    query, { limit: 1, rank })).projectMemory!.selectedIds;
  expect(await top("Schedule the export cleanup")).toEqual(["source"]);
  expect(await top("Show original messages")).toEqual(["reply"]);
  messages[1]!.content = "Delete exports after 14 days.";
  expect(await top("Schedule the export cleanup")).toEqual(["fragment"]);
});

it("bounds a filename echo without losing explicit record lookups", async () => {
  const decisions = [{ project_id: "p", id: "retention", content: "Store expired objects in cold storage.", relativity: 0.89 }];
  const episodes = [{ project_id: "p", id: "earlier", content: "Changed buckets.rs last year", relativity: 0.19 }];
  const rank = async () => ({ indices: [0], status: [] });
  const top = async (query: string) => (await mixProjectRecall(local, { project_mem: { decisions, episodes } },
    query, { limit: 1, rank })).projectMemory!.selectedIds;
  expect(await top("Implement the expiration policy in buckets.rs")).toEqual(["retention"]);
  expect(await top("Look up `earlier`")).toEqual(["earlier"]);
});

it("discounts only same-project near duplicates and keeps original scores for diagnostics", async () => {
  const data = [
    { project_id: "p", id: "first", content: "Store daily exports in cold storage", relativity: 0.95 },
    { project_id: "p", id: "repeat", content: "Store daily exports in cold storage nightly", relativity: 0.94 },
    { project_id: "p", id: "distinct", content: "Use per-tenant archive keys", relativity: 0.85 }
  ];
  const run = async () => mixProjectRecall(local, { project_mem: { decisions: data } }, "Archive exports", {
    limit: 2, rank: async () => ({ indices: [0, 1], status: [] })
  });
  const mixed = await run();
  expect(mixed.projectMemory!.selectedIds).toEqual(["first", "distinct"]);
  expect(mixed.jointRanking!.kept.map(x => "project" in x ? x.score : undefined)).toEqual([0.95, 0.85]);
  data[1]!.project_id = "q";
  expect((await run()).projectMemory!.selectedIds).toEqual(["first", "repeat"]);
});

it("keeps unrelated evidence ahead of weak decisions and never reserves a slot", async () => {
  const current = { id: "d", project_id: "p", chat_time: "2026-02-17", status: 0,
    topic_ids: ["t"], content: "Use regional storage.", relativity: 0.9 };
  const topic = { id: "t", project_id: "p", content: "Storage guide", relativity: 0.96 };
  const run = async (change = {}, query = "Plan storage") => {
    const cloud = { project_mem: { decisions: [{ ...current, ...change }], topics: [topic],
      episodes: [{ id: "e", project_id: "p", content: "Export format", relativity: 0.86 }] } };
    return (await mixProjectRecall(local, cloud, query, {
      limit: 1, rank: async () => ({ indices: [0], status: [] })
    })).projectMemory!.selectedIds;
  };
  expect(await run()).toEqual(["d"]);
  expect(await run({ relativity: 0.1 })).toEqual(["t"]);
  expect(await run({ status: 2 })).toEqual(["t"]);
  expect(await run({ project_id: "other" })).toEqual(["t"]);
  expect(await run({}, "Open `t`")).toEqual(["t"]);
});

it("labels an active decision only when its entire source prefix matches the gateway", async () => {
  const date = "2026-07-03T15:20:00Z";
  const content = `[${date} | Ann | active] Use ISO dates.`;
  const decision = { id: "d", project_id: "p", status: 0, speaker: "Ann", content, chat_time: date };
  const run = async (change = {}, query = "Format dates") => {
    const rank = async () => ({ indices: [0], status: [] });
    const cloud = { project_mem: { decisions: [{ ...decision, ...change }] } };
    return (await mixProjectRecall(local, cloud, query, { limit: 1, rank })).projectMemory!.blocks[0];
  };
  expect(await run()).toContain(`[${date} | Ann | active project decision]`);
  for (const change of [{ status: 2 }, { speaker: "Someone else" }, { truncated: true }, { chat_time: "bad" }]) {
    expect(await run(change)).toContain(content);
  }
  expect(await run({}, "Show original sources")).toContain(content);
});

it("offers only a missing passage alongside the original candidates without expanding the injection budget", async () => {
  const source = { conversation_id: "c", message_id: "m" };
  const message = { ...source, project_id: "p", role: "user", relativity: 0.8, content: "[2026-03-12] Ship the invoice as `JSON`. Sign it with `Ed25519`." };
  const decision = { id: "d", project_id: "p", status: 0, chat_time: "2026-03-12", sources: [source],
    content: "Ship the invoice as `JSON`.", relativity: 0.99 };
  const other = { ...decision, id: "e", content: "Store one copy.", sources: [], relativity: 0.95 };
  const rank = vi.fn(async (_: string[]) => ({ indices: [1, 2, 0], status: ["llm_filter:llm_filtered"] }));
  const run = (change = {}, query = "Update invoicing") => mixProjectRecall(local,
    { project_mem: { messages: [{ ...message, ...change }], decisions: [decision, other] } }, query, { limit: 2, rank });
  const result = await run();
  const lines = () => rank.mock.calls.at(-1)![0].filter(s => s.startsWith("[PROJECT "));
  expect(lines().slice(0, 2).every(s => s.startsWith("[PROJECT DECISIONS]"))).toBe(true);
  expect(lines()[2]).toBe("[PROJECT MESSAGES] [2026-03-12] … Sign it with `Ed25519`.");
  expect(result.projectMemory!.selectedIds).toEqual(["e", "m"]);
  expect(result.projectMemory!.blocks[1]).toBe("id: m\n[2026-03-12] … Sign it with `Ed25519`.");
  for (const change of [{ role: "assistant" }, { truncated: true }, { conversation_id: "other" },
    { project_id: "other" }, { content: "Ship the invoice as `JSON`. Only on this branch." },
    { content: "Ship the invoice as `JSON`. Display `format('Before. After')` beside `status`." },
    { content: "Ship the invoice as `JSON`. Use `JSON`." }]) {
    await run(change);
    expect(lines()).toHaveLength(2);
  }
  await run({ relativity: 1 }, "Show original messages");
  expect(lines()).toHaveLength(2);
  expect(lines().join(" ")).toContain(message.content);
});

it("widens only the initial project pool, staying within the API cap in a single call", async () => {
  const client = new DesktopProjectMemory();
  const call = vi.spyOn(client, "call").mockResolvedValue({});
  const run = (query: string, limit: number) => client.searchTurn({ sessionId: "s", query }, "t", limit);
  await run("Review invoices", 8);
  await run("Review invoices", 27);
  await run("Show original messages", 8);
  expect(call.mock.calls.map(([path, body]) => [path, body.limit, body.turn_id])).toEqual([
    ["search", 12, "t"], ["search", 30, "t"], ["search", 8, "t"]
  ]);
});

it("does one initial search even with explicit rules and incomplete or crowded evidence", async () => {
  const client = new DesktopProjectMemory();
  const call = vi.spyOn(client, "call");
  const topic = { id: "t", project_id: "p", content: "Workspace access" };
  const decisions = ["Rebuild `openPanel()`.", "Require approval.", "Record the owner."].map((content, i) =>
    ({ project_id: "p", id: "d" + i, status: 0, content }));
  for (const query of ["修改导出流程。遵循团队的最新规范。", "Add encrypted exports. Follow team privacy guidelines."]) {
    for (const project_mem of [{ topics: [topic] }, { decisions }]) {
      const result = { recall_scope: "grant", project_mem };
      call.mockReset().mockResolvedValue(result);
      expect(await client.searchTurn({ adapterId: "memmy-agent", sessionId: "s", query }, "t", 2)).toBe(result);
      expect(call).toHaveBeenCalledTimes(1);
      expect(call.mock.calls[0]![1]).toMatchObject({ query, include_index: true });
    }
  }
});

it("prefers independent requirements to a shared working directory or command line", async () => {
  const decisions = [{ id: "policy", project_id: "p", relativity: 0.92, content: "Sign all published files." }];
  const episodes = [{ id: "earlier", project_id: "p", relativity: 0.87,
    content: "Repair in /work/report/server. Run make check after editing parser.go." }];
  const top = async (query: string) => (await mixProjectRecall(local, { project_mem: { decisions, episodes } }, query,
    { limit: 1, rank: async () => ({ indices: [0], status: [] }) })).projectMemory!.selectedIds;
  expect(await top("Change `archive.go` in /work/report. Run `make check`.")).toEqual(["policy"]);
  expect(await top("Change `parser.go` in /work/report.")).toEqual(["earlier"]);
  expect(await top("Look up `earlier`.")).toEqual(["earlier"]);
});

it("softens unmatched call-specific or temporary evidence only for targeted requests", async () => {
  const common = { project_id: "p", status: 0, chat_time: "2026-04-01" };
  const run = async (query: string, content: string, score = 0.84) => {
    const decisions = [{ ...common, id: "old", relativity: 0.96, content },
      { ...common, id: "policy", relativity: score, content: "Retry outbound requests." }];
    const result = await mixProjectRecall(local, { project_mem: { decisions } }, query,
      { limit: 1, rank: async () => ({ indices: [0], status: [] }) });
    return result.projectMemory!.selectedIds;
  };
  const old = "Use `Billing.reconcile(batch)` to reconcile receipts.";
  expect(await run("Fix `Notifier.flush()`", old)).toEqual(["policy"]);
  expect(await run("Fix `Billing.reconcile`", old)).toEqual(["old"]);
  expect(await run("Explain the billing process", old)).toEqual(["old"]);
  expect(await run("Show previous rules for `Notifier.flush()`", old)).toEqual(["old"]);
  expect(await run("Fix `Notifier.flush()`", old, 0.45)).toEqual(["old"]);
  expect(await run("Fix `Notifier.flush()`", "Disable retries for this change.")).toEqual(["policy"]);
  expect(await run("Fix `Notifier.flush()`", "Disable retries only when offline.")).toEqual(["old"]);
});

it("excludes the verified gateway header from lexical similarity without changing the injected dates", async () => {
  const common = { project_id: "p", status: "active", chat_time: "2026-04-01T11:00:00Z", speaker: "Fran" };
  const prefix = "[2026-04-01T11:00:00Z | Fran | active] ";
  const decisions = [{ ...common, id: "a", content: prefix + "Sign packages before publication.", relativity: 1 },
    { ...common, id: "b", content: prefix + "Retain receipts for auditing.", relativity: 0.95 },
    { ...common, id: "c", content: "Configure the remote for uploads.", relativity: 0.91 }];
  const mixed = await mixProjectRecall(local, { project_mem: { decisions } }, "Release a build",
    { limit: 2, rank: async () => ({ indices: [0, 1], status: [] }) });
  expect(mixed.projectMemory!.selectedIds).toEqual(["a", "b"]);
  expect(mixed.projectMemory!.blocks[1]).toContain("[2026-04-01T11:00:00Z | Fran | active project decision]");
});

it("downweights untyped tool envelopes while preserving explicit user statements and historical lookups", async () => {
  const shell = JSON.stringify({ command: '/bin/sh -c "echo done"' });
  const tools = JSON.stringify({ tools: [{ name: "ls", description: "list files" }] });
  const top = async (content: string, role?: string, query = "Review export") => {
    const messages = [{ project_id: "p", conversation_id: "s", message_id: "m", relativity: 1, content, role }];
    const decisions = [{ project_id: "p", id: "policy", relativity: 0.8, content: "Sign exports." }];
    return (await mixProjectRecall(local, { project_mem: { messages, decisions } }, query,
      { limit: 1, rank: async () => ({ indices: [0], status: [] }) })).projectMemory!.selectedIds;
  };
  const discovered = JSON.stringify({ ...JSON.parse(tools), omittedForBudget: 0, hint: "See the tool schema." });
  const patch = JSON.stringify({ input: "*** Begin Patch\n*** Update File: abc\n@@\n-xyz\n+def\n*** End Patch" });
  for (const body of [shell, tools, discovered, patch]) {
    expect(await top(body)).toEqual(["policy"]);
    expect(await top(body, "user")).toEqual(["m"]);
    expect(await top(body, undefined, "Show original messages")).toEqual(["m"]);
  }
  expect(await top(JSON.stringify({ ...JSON.parse(discovered), metadata: "user" }))).toEqual(["m"]);
  expect(await top(JSON.stringify({ input: "*** Begin Patch" }))).toEqual(["m"]);
  expect(await top('{"command":"copy"}')).toEqual(["m"]);
  expect(await top('{"tools":["pen"]}')).toEqual(["m"]);
});

it("compacts verified project dates for ranking only and preserves same-day ordering evidence", async () => {
  const stamp = "2026-09-02T11:18:19+08:00";
  const entry = (id: string, time: string, body: string) => ({
    id, status: 0, speaker: "Lee", chat_time: time, project_id: "p",
    content: `[${time} | Lee | active] ${body}`, relativity: 0.9
  });
  const a = entry("first", stamp, "Use signed links.");
  const rank = vi.fn(async (_: string[]) => ({ indices: [0], status: [] }));
  const run = (decisions: Record<string, unknown>[], query = "Implement downloads") =>
    mixProjectRecall(local, { project_mem: { decisions } }, query, { limit: 4, rank });
  const input = () => rank.mock.calls.at(-1)![0];
  const result = await run([a]);
  expect(input()[0]).toBe("[PROJECT DECISIONS] [2026-09-02 | Lee | active] Use signed links.");
  expect(input().at(-1)).toBe("[LOCAL L1 trace] local diagnosis");
  expect(result.projectMemory!.blocks[0]).toContain(`[${stamp} | Lee | active project decision]`);
  const second = entry("second", "2026-09-02T12:30:00+08:00", "Never cache the link.");
  await run([a, second]);
  expect(input()[0]).toContain(stamp);
  expect(input()[1]).toContain(second.chat_time);
  await run([a], "Read `first`");
  expect(input()[0]).toContain(stamp);
  await run([a], "Show original sources");
  expect(input()[0]).toContain(a.content);
  for (const change of [{ speaker: "Sam" }, { status: 2 }, { truncated: true }, { conflicts: [{ content: "Wait." }] }]) {
    await run([{ ...a, ...change }]);
    expect(input()[0]).toContain(a.content);
  }
});

it("uses saved header space for new source messages without replacing the main shortlist or local rows", async () => {
  const time = "2026-09-02T11:18:19+08:00";
  const decision = (id: string, text: string, relativity: number, origin = id) => ({
    id, status: 0, speaker: "Lee", chat_time: time, project_id: "p", topic_ids: ["shared"],
    sources: [{ conversation_key: "one", message_id: origin }],
    content: `[${time} | Lee | active] ${text}`, relativity
  });
  const main = [decision("one", "Sign downloads.", 1), decision("two", "Rotate keys monthly.", 0.99),
    decision("three", "Keep audit logs.", 0.98), decision("four", "Store files offsite.", 0.97)];
  const extra = decision("extra", "Mask names.", 0.88);
  const rank = vi.fn(async (lines: string[]) => ({ indices: lines.map((_, i) => i), status: [] }));
  const run = (others: Record<string, unknown>[]) => mixProjectRecall(local,
    { project_mem: { decisions: [...main, ...others] } }, "Protect exports", { limit: 4, rank });
  const input = () => rank.mock.calls.at(-1)![0];
  const result = await run([decision("dup", "Use HSM.", 0.92, "two"), extra]);
  expect(result.projectMemory!.selectedIds).toEqual(main.map(d => d.id));
  expect(input()).toHaveLength(6);
  expect(input()[4]).toContain("Mask names.");
  expect(input()[5]).toBe("[LOCAL L1 trace] local diagnosis");
  const original = main.map(d => "[PROJECT DECISIONS] " + d.content.replace("active]", "active project decision]"));
  expect(countSummaryTokens(input().slice(0, -1).join("\n"))).toBeLessThan(countSummaryTokens(original.join("\n")));
  for (const change of [{ sources: [] }, { relativity: 0.05 }, { project_id: "q" }, { status: 1 },
    { content: extra.content.repeat(20) }, { sources: main[0]!.sources }]) {
    await run([{ ...extra, ...change }]);
    expect(input()).toHaveLength(5);
  }
  await run([{ ...extra, sources: [{ conversation_key: "another", message_id: "one" }] }]);
  expect(input()[4]).toContain("Mask names.");
});

it("keeps a multi-paragraph question and its example together for project ranking", async () => {
  const content = "Can you change the delivery method? The report is delayed.\n\nExample: select the next weekday.";
  const cloud = { project_mem: { messages: [{ project_id: "p", conversation_id: "c", message_id: "m", content }] } };
  const rank = vi.fn(async (_: string[]) => ({ indices: [0], status: [] }));
  const result = await mixProjectRecall(local, cloud, "Check report status", { limit: 2, rank });
  expect(rank.mock.calls[0]![0]).toEqual(["[PROJECT MESSAGES] " + content, "[LOCAL L1 trace] local diagnosis"]);
  expect(result.projectMemory!.blocks[0]).toBe("id: m\n" + content);
});

it("recovers an independent recurring rule from a summary without widening the ranking input", async () => {
  const first = "Every release must record its digest in `manifest.txt`.";
  const example = { id: "example", project_id: "p", status: 0, chat_time: "2026-08-19",
    content: "For example, display 'Orange grove' as the caption.", relativity: 0.94 };
  const summary = { id: "summary", project_id: "p", content: first + " Pat updated a different package.", relativity: 0.8 };
  const rank = vi.fn(async (_: string[]) => ({ indices: [0], status: [] }));
  const run = (episode = {}, decision = {}, query = "Update `pack.rs`", extra: object[] = []) =>
    mixProjectRecall(local, { project_mem: { decisions: [{ ...example, ...decision }, ...extra],
      episodes: [{ ...summary, ...episode }] } }, query, { limit: 1, rank });
  const result = await run();
  expect(rank.mock.calls.at(-1)![0]).toEqual(["[PROJECT EPISODES] " + first, "[LOCAL L1 trace] local diagnosis"]);
  expect(result.projectMemory!.blocks).toEqual(["id: summary\n" + first]);
  expect(result.projectInjections![0]!.reference).toEqual({ id: "summary", kind: "episodes", projectId: "p" });
  const retained = async (...args: Parameters<typeof run>) => {
    expect((await run(...args)).projectMemory!.selectedIds).toEqual(["example"]);
  };
  await retained({}, {}, "Implement `example`");
  await retained({}, {}, "Use 'Orange grove' in `pack.rs`");
  await retained({}, {}, "Show original sources for `pack.rs`");
  await retained({}, {}, "Update package");
  await retained({}, { content: "Set state to 'pending'." });
  await retained({}, { content: "Always use plain text, for example 'hello'." });
  await retained({}, {}, undefined, [{ ...example, id: "archive", status: 1, content: "Retire manifest.txt.", relativity: 0.1 }]);
  for (const change of [{ project_id: "q" }, { truncated: true }, { conflicts: [{ content: "Wait." }] },
    { relativity: 0.2 }, { content: first + " Except for previews." }, { content: "This time " + first },
    { content: "An update changed `manifest.txt`." }, { content: "Each build must pass." }]) {
    await retained(change);
  }
  expect((await run({ content: "每次发布必须更新 `manifest.txt`。然后执行了打包。" })).projectMemory!.blocks)
    .toEqual(["id: summary\n每次发布必须更新 `manifest.txt`。"]);
});

it("separates current project evidence from past work without changing sources or the local lane", async () => {
  const time = "2026-09-01T09:30:00+08:00";
  const decision = (id: string, text: string) => ({
    id, status: 0, speaker: "Lee", chat_time: time, project_id: "p",
    content: `[${time} | Lee | active] ${text}`, relativity: 0.9
  });
  const first = decision("first", "Use signed links.");
  const other = decision("second", "Retain an audit trail.");
  const run = (query: string, change = {}, indices = [0, 1], budget = 3000) =>
    mixProjectRecall(local, { project_mem: { decisions: [first, { ...other, ...change }] } },
      query, { limit: 3, rank: async () => ({ indices, status: ["llm_filter:llm_filtered"] }), budget });
  const a = await run("Implement exports");
  const b = await run("What is our policy?");
  expect(a.projectMemory!.header).toContain("Active project decisions are listed newest first");
  expect(b.projectMemory!.header).toBe(RECALLED_HISTORICAL_EVIDENCE);
  expect(a.projectMemory!.blocks).toEqual(b.projectMemory!.blocks);
  expect(a.projectInjections).toEqual(b.projectInjections);
  const mixed = await run("添加导出", {}, [0, 1, 2]);
  const control = await run("What is our policy?", {}, [0, 1, 2]);
  expect(mixed.projectMemory!.header!.startsWith(RECALLED_HISTORICAL_EVIDENCE)).toBe(true);
  expect(mixed.injectedContext.sections).toEqual(control.injectedContext.sections);
  expect(mixed.projectMemory!.blocks).toEqual(control.projectMemory!.blocks);
  const tight = await run("添加导出", {}, [0, 1, 2], control.projectMemory!.tokenEstimate);
  expect(tight.injectedContext).toEqual(control.injectedContext);
  expect((await run("Show original sources for this change")).projectMemory!.header).toBe(RECALLED_HISTORICAL_EVIDENCE);
  expect((await run("Update `first`")).projectMemory!.header).toBe(RECALLED_HISTORICAL_EVIDENCE);
  for (const change of [{ status: 1 }, { speaker: "Sam" }, { project_id: "q" }, { truncated: true }]) {
    expect((await run("Fix exports", change)).projectMemory!.header).toBe(RECALLED_HISTORICAL_EVIDENCE);
  }
});

it("orders only trusted, dated project statements and keeps local positions and references paired", async () => {
  const decision = (id: string, time: string, rule: string) => ({
    id, status: 0, project_id: "p", speaker: "Jo", chat_time: time,
    content: `[${time} | Jo | active] ${rule}`, relativity: 0.9
  });
  const decisions = [
    decision("past", "2025-09-02T12:00:00+01:00", "Use signed URLs."),
    decision("recent", "2025-09-02T10:00:00-05:00", "Set expiration.")
  ];
  const messages = [{ project_id: "p", conversation_id: "s", message_id: "m",
    content: "I exported the reports.", relativity: 0.7 }];
  const run = (query: string) => mixProjectRecall(local, { project_mem: { decisions, messages } }, query, {
    limit: 4, rank: async rows => ({
      indices: ["exported", "diagnosis", "signed", "expiration"].map(s => rows.findIndex(r => r.includes(s))),
      status: ["llm_filter:llm_kept_all"]
    })
  });
  const result = await run("Implement export reminders");
  expect(result.projectMemory!.selectedIds).toEqual(["recent", "memory-trace_log", "past", "m"]);
  expect(result.projectInjections!.map(i => i.position)).toEqual([0, 2, 3]);
  for (const i of result.projectInjections!) {
    expect(i.content).toBe(result.projectMemory!.blocks[i.position]);
    expect(i.content.startsWith("id: " + i.reference.id + "\n")).toBe(true);
  }
  expect((await run("Show original sources for this change")).projectMemory!.selectedIds)
    .toEqual(["m", "memory-trace_log", "past", "recent"]);
});

it("guides turn-start follow-ups only for retained project evidence, independent of query wording", async () => {
  const cloud = { project_mem: { decisions: [{ id: "d", project_id: "p", content: "Require approval." }] } };
  const run = (mode: "turn_start" | "search", query: string, indices: number[], budget = 3000) =>
    mixProjectRecall(local, cloud, query, { mode, budget, limit: 3,
      rank: async () => ({ indices, status: ["llm_filter:llm_filtered"] })
    });
  for (const query of ["导出流程", "What was agreed?", "Show original sources", "Update exports. Follow the latest policy."]) {
    for (const indices of [[0], [0, 1]]) {
      const base = await run("search", query, indices);
      const changed = await run("turn_start", query, indices);
      const packet = changed.projectMemory!;
      expect(packet.followUp).toContain("MUST call `memmy_memory_search` once");
      expect(packet.followUp).toContain("current project rules");
      expect(packet.followUp).toContain("may have changed");
      expect(packet.followUp).toContain("missing, unclear or disputed");
      expect(packet.followUp).toContain("`tool_search`");
      expect(packet.followUp).toContain('memmy-memory search "<query>" --limit 3');
      expect(packet.followUp).toContain("memmy-memory get <id>");
      expect(packet.followUp).toContain("fresh query");
      expect(packet.followUp).toContain("Otherwise skip");
      expect(packet.followUp).toContain("memmy_memory_get(id)");
      expect(changed.injectedContext.markdown.endsWith(packet.followUp!)).toBe(true);
      expect(packet.header).toEqual(base.projectMemory!.header);
      expect(packet.blocks).toEqual(base.projectMemory!.blocks);
      expect(changed.projectInjections).toEqual(base.projectInjections);
      expect(changed.injectedContext.sections).toEqual(base.injectedContext.sections);
      expect(changed.sourceMemoryIds).toEqual(base.sourceMemoryIds);
      expect(changed.jointRanking).toEqual(base.jointRanking);
      expect(base.projectMemory!.followUp).toBe(FOLLOW_UP_MEMORY_TOOLS);
      const budget = base.projectMemory!.tokenEstimate;
      const tight = await run("turn_start", query, indices, budget);
      expect(tight.projectMemory!.blocks).toEqual(packet.blocks);
      expect(tight.projectMemory!.followUp).toContain("MUST call `memmy_memory_search` once");
      expect(tight.projectMemory!.followUp).toContain('memmy-memory search "<query>" --limit 3');
      expect(tight.projectMemory!.tokenEstimate).toBeLessThanOrEqual(budget);
    }
  }
  for (const indices of [[], [1]]) {
    expect(await run("turn_start", "Fix exports", indices)).toEqual(await run("search", "Fix exports", indices));
  }
  // The ranker kept both items, but the local item consumes the entire budget.
  const localOnly = await run("turn_start", "Fix exports", [1]);
  const clipped = await run("turn_start", "Fix exports", [1, 0], localOnly.projectMemory!.tokenEstimate);
  expect(clipped.projectInjections).toEqual([]);
  expect(clipped.projectMemory?.selectedIds).toEqual([section.id]);
  expect(clipped.projectMemory?.followUp).toBe(FOLLOW_UP_MEMORY_TOOLS);
});

it("distinguishes an implementation request from a request for a diagnostic artifact", async () => {
  const { needsOriginalEvidence } = await import("../src/service/retrieval/project-evidence.js");
  expect(needsOriginalEvidence("Add an option to colorize the stack trace.")).toBe(false);
  expect(needsOriginalEvidence("Show the stack trace and fix the bug.")).toBe(true);
  expect(needsOriginalEvidence("Investigate the traceback below and update the driver.")).toBe(true);
  expect(needsOriginalEvidence("Fix the failing command. Traceback (most recent call last)")).toBe(true);
});

it("keeps a self-contained policy change when later sentences describe individual work", async () => {
  const { episodeRequirement } = await import("../src/service/retrieval/project-evidence.js");
  const text = "Going forward, every export must include a digest.";
  expect(episodeRequirement(text + " This time we used the batcher.")?.text).toBe(text);
  expect(episodeRequirement(text + " Except for source archives.")).toBeUndefined();
  expect(episodeRequirement("This task requires an export for each customer.")).toBeUndefined();
});
