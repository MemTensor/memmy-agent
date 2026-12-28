import { afterEach, describe, expect, it, vi } from "vitest";
import { createLlmClient } from "../../../src/model/llm.js";
import type { LlmClient } from "../../../src/model/types.js";
import { Repositories, type EvolutionJobRecord } from "../../../src/storage/repositories.js";
import type { MemoryRow } from "../../../src/types.js";
import type { MemoryService } from "../../../src/service/memory-service.js";
import {
  canonicalWorkMemoryText,
  renderQaPrompt,
  WorkMemoryPipeline
} from "../../../src/service/work-memory/work-memory-pipeline.js";
import { stableHash } from "../../../src/utils/id.js";
import {
  accountRuntimeConfig,
  createCapturingEmbedder,
  createMemoryServiceFixture,
  runWorkerRounds
} from "../../fixtures/memory-service-fixture.js";
import { upsertMemoryVectorForTest } from "../../fixtures/evolution-fixture.js";

const { cleanup, createTestService } = createMemoryServiceFixture();

afterEach(cleanup);

describe("Work Memory pipeline", () => {
  it("在一次 token compaction boundary 为每个新 L3 batch 只入队一个 Job，重复 boundary 不重复入队", async () => {
    const { db, service } = createTestService();
    const namespace = {
      source: "codex",
      profileId: "default",
      sessionKey: "work-memory-boundary-session",
      userId: "work-memory-boundary-user"
    };
    const opened = service.openSession({
      l3WorldModelProtocolVersion: 2,
      l3WorldModelTransition: "resume_only",
      workspaceUri: "file:///tmp/work-memory-boundary-project",
      workspaceHostId: "a".repeat(64),
      namespace
    });
    const completed = (await service.completeTurn("work-memory-boundary-turn", {
      sessionId: opened.sessionId,
      query: "项目要求所有提交前都运行测试。",
      answer: "已记录该要求。",
      status: "succeeded"
    }));
    const boundaryNamespace = opened.projectId ? { ...namespace, projectId: opened.projectId } : namespace;

    const first = service.l3WorldModelBoundary(opened.sessionId, {
      requestId: "work-memory-boundary-request-1",
      adapterId: "codex-memory",
      source: "codex",
      namespace: boundaryNamespace,
      trigger: "token_compaction",
      throughL1MemoryId: completed.l1MemoryId
    });
    const second = service.l3WorldModelBoundary(opened.sessionId, {
      requestId: "work-memory-boundary-request-2",
      adapterId: "codex-memory",
      source: "codex",
      namespace: boundaryNamespace,
      trigger: "token_compaction",
      throughL1MemoryId: completed.l1MemoryId
    });
    const repos = new Repositories(db.db);
    const jobs = repos.runtime.listJobs(undefined, 100).filter((job) => job.jobType === "work_memory_extract");

    expect(first).toMatchObject({ scheduled: true, batchIds: expect.any(Array) });
    expect(first.batchIds).toHaveLength(1);
    expect(second).toMatchObject({ scheduled: false, batchIds: [] });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.scopeSeq).toBe(1);
    expect(jobs[0]?.payload).toEqual(expect.objectContaining({
      trajectoryHash: expect.any(String),
      qa: [{ user: "项目要求所有提交前都运行测试。", assistant: "已记录该要求。" }]
    }));
  });

  it.each([
    { source: "memmy-agent", displayedSource: "memmy", filter: "memmy-agent" },
    { source: "cursor", displayedSource: "cursor", filter: "cursor" },
    { source: "claude_code", displayedSource: "claude_code", filter: "claude_code" },
    { source: "codex", displayedSource: "codex", filter: "codex" },
    { source: "opencode", displayedSource: "opencode", filter: "opencode" },
    { source: "openclaw", displayedSource: "openclaw", filter: "openclaw" },
    { source: "hermes", displayedSource: "hermes", filter: "hermes" },
    { source: "deepseek_harness", displayedSource: "deepseek_harness", filter: "deepseek_harness" },
    { source: "workbuddy", displayedSource: "workbuddy", filter: "workbuddy" },
    { source: "pi", displayedSource: "pi", filter: "pi" },
    { source: "qwenwork", displayedSource: "qwenwork", filter: "qwenwork" },
    { source: "claude-code", displayedSource: "claude-code", filter: "claude_code" },
    { source: "claude", displayedSource: "claude-code", filter: "claude_code" },
    { source: "open-code", displayedSource: "opencode", filter: "opencode" },
    { source: "deepseek-harness", displayedSource: "deepseek-harness", filter: "deepseek_harness" }
  ])("$source 创建的工作记忆保留会话来源并支持管理页 Agent 筛选", async ({ source, displayedSource, filter }) => {
    const { db, service } = createTestService();
    const namespace = {
      source,
      profileId: "default",
      sessionKey: "work-memory-create-session",
      userId: "work-memory-create-user"
    };
    const opened = service.openSession({
      l3WorldModelProtocolVersion: 2,
      l3WorldModelTransition: "resume_only",
      workspaceUri: "file:///tmp/work-memory-create-project",
      workspaceHostId: "b".repeat(64),
      namespace
    });
    const completed = (await service.completeTurn("work-memory-create-turn", {
      sessionId: opened.sessionId,
      query: "SFT 训练必须使用固定的数据清洗流水线，因为结果需要可复现。",
      answer: "后续训练会遵守该要求。",
      status: "succeeded"
    }));
    const boundaryNamespace = opened.projectId ? { ...namespace, projectId: opened.projectId } : namespace;
    service.l3WorldModelBoundary(opened.sessionId, {
      requestId: "work-memory-create-request",
      adapterId: `${source}-memory`,
      source,
      namespace: boundaryNamespace,
      trigger: "token_compaction",
      throughL1MemoryId: completed.l1MemoryId
    });
    const repos = new Repositories(db.db);
    const job = findWorkMemoryJob(repos);
    const completeJson = vi.fn()
      .mockResolvedValueOnce({ work_memories: [{
        requirement: "固定数据清洗流水线", reason: "保证训练结果可复现",
        evidence: [{ qa_ref: "qa_1", role: "user", quote: "SFT 训练必须使用固定的数据清洗流水线，因为结果需要可复现。" }]
      }] })
      .mockResolvedValueOnce({ decisions: [{
        candidate_ref: "new_1",
        action: "create",
        matched_memory_ref: null,
        work_topic: "SFT training pipeline"
      }] });
    const llm = testLlm(completeJson as unknown as LlmClient["completeJson"]);
    const pipeline = new WorkMemoryPipeline({
      repos,
      llm,
      embedder: createCapturingEmbedder([]),
      embedAfterCapture: false,
      nowIso: () => "2026-01-01T00:00:00.000Z"
    });

    await pipeline.extract(job);

    const rows = repos.memories.list({
      memoryLayer: "L1",
      memoryKind: "work_memory",
      workMemoryUserId: opened.userId,
      workMemoryProjectId: opened.projectId ?? null
    }, 20);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agentId: source,
      appId: repos.runtime.getSession(opened.sessionId)?.workspaceId,
      info: { source, project_id: opened.projectId },
      memoryLayer: "L1",
      memoryValue: canonicalWorkMemoryText("SFT training pipeline", "固定数据清洗流水线", "保证训练结果可复现"),
      properties: { info: { source, project_id: opened.projectId }, internal_info: expect.objectContaining({
        memory_kind: "work_memory",
        work_topic: "SFT training pipeline",
        requirement: "固定数据清洗流水线",
        reason: "保证训练结果可复现",
        schema_version: 1,
        source_evidence: [{
          user_id: opened.userId,
          project_id: opened.projectId,
          session_id: opened.sessionId,
          trajectory_hash: job.payload.trajectoryHash,
          evidence: [{ qa_ref: "qa_1", role: "user", quote: "SFT 训练必须使用固定的数据清洗流水线，因为结果需要可复现。" }]
        }]
      }) }
    });
    const panelItem = service.panelItems({ layer: "L1" }).items.find((item) => item.id === rows[0]!.id);
    expect(panelItem?.metadata?.source).toBe(displayedSource);
    const filtered = service.panelItems({ layer: "L1", sourceAgent: filter });
    expect(filtered.items.some((item) => item.id === rows[0]!.id)).toBe(true);
    const otherSource = source === "codex" ? "claude-code" : "codex";
    expect(service.panelItems({ layer: "L1", sourceAgent: otherSource }).items.some((item) => item.id === rows[0]!.id)).toBe(false);
    const detail = service.getMemory(rows[0]!.id, { namespace: boundaryNamespace });
    expect(detail.item.metadata.source).toBe(displayedSource);
    expect("workMemory" in detail.item ? detail.item.workMemory : undefined).toEqual({
      workTopic: "SFT training pipeline",
      requirement: "固定数据清洗流水线",
      reason: "保证训练结果可复现",
      projectId: opened.projectId ?? null
    });
    expect(completeJson).toHaveBeenCalledTimes(2);
    expect(completeJson.mock.calls[0]?.[0]?.[2]?.content).toBe(renderQaPrompt([
      { user: "SFT 训练必须使用固定的数据清洗流水线，因为结果需要可复现。", assistant: "后续训练会遵守该要求。" }
    ]));
    for (const call of completeJson.mock.calls) {
      expect(call[0][1].content).toContain("Simplified Chinese (zh-CN)");
    }
    expect(completeJson.mock.calls[1]?.[0]?.[2]?.content).toContain("## 统一候选 Work Memory 池\n[]");
    expect(completeJson.mock.calls[1]?.[0]?.[2]?.content).toContain("## 待判断的新 Work Memory");
  });

  it.each([false, true])("merge 保留旧工作记忆的内容标识和来源，已有明确来源=%s", async (hasSource) => {
    const { db, service } = createTestService();
    const namespace = {
      source: "codex",
      profileId: "default",
      sessionKey: "work-memory-merge-session",
      userId: "work-memory-merge-user"
    };
    const opened = service.openSession({
      l3WorldModelProtocolVersion: 2,
      l3WorldModelTransition: "resume_only",
      workspaceUri: "file:///tmp/work-memory-merge-project",
      workspaceHostId: "c".repeat(64),
      namespace
    });
    const existing = workMemoryRow(opened.userId, opened.projectId ?? null);
    const priorEvidence = { user_id: opened.userId, project_id: opened.projectId, session_id: "original",
      trajectory_hash: "original", evidence: [{ qa_ref: "qa_1", role: "user", quote: "固定 SFT 数据清洗流程" }] };
    existing.properties.internal_info.source_evidence = [priorEvidence];
    if (hasSource) {
      const original = service.openSession({
        namespace: { source: "cursor", profileId: "default", userId: opened.userId }
      });
      existing.sessionId = original.sessionId;
      existing.agentId = "cursor";
      existing.appId = "original-workspace";
      existing.info.source = "cursor";
    }
    const repos = new Repositories(db.db);
    repos.memories.insert(existing);
    expect(repos.memories.searchPatternIds(["固定", "SFT", "数据清洗"], {
      memoryLayer: "L1",
      memoryKind: "work_memory",
      workMemoryUserId: opened.userId,
      workMemoryProjectId: opened.projectId ?? null
    }, 5)).toHaveLength(1);
    const completed = (await service.completeTurn("work-memory-merge-turn", {
      sessionId: opened.sessionId,
      query: "同一条 SFT 数据清洗要求仍然必须保持固定，以便结果可复现。",
      answer: "会继续沿用原有要求。",
      status: "succeeded"
    }));
    const boundaryNamespace = opened.projectId ? { ...namespace, projectId: opened.projectId } : namespace;
    service.l3WorldModelBoundary(opened.sessionId, {
      requestId: "work-memory-merge-request",
      adapterId: "codex-memory",
      source: "codex",
      namespace: boundaryNamespace,
      trigger: "token_compaction",
      throughL1MemoryId: completed.l1MemoryId
    });
    const job = findWorkMemoryJob(repos);
    const completeJson = vi.fn()
      .mockImplementation(async (_input, options) => options.operation === "capture.work_memory_extract"
        ? { work_memories: [{ requirement: "固定 SFT 数据清洗", reason: "保证结果可复现",
          evidence: [{ qa_ref: "qa_1", role: "user", quote: "同一条 SFT 数据清洗要求仍然必须保持固定，以便结果可复现。" }] }] }
        : { decisions: [{
        candidate_ref: "new_1",
        action: "merge",
        matched_memory_ref: "existing_1",
        merged_requirement: "固定 SFT 数据清洗流程",
        merged_reason: "保证训练结果可复现",
        work_topic: "SFT training pipeline"
      }] });
    const pipeline = new WorkMemoryPipeline({
      repos,
      llm: testLlm(completeJson as unknown as LlmClient["completeJson"]),
      embedder: createCapturingEmbedder([]),
      embedAfterCapture: false,
      nowIso: () => "2026-01-02T00:00:00.000Z"
    });

    await pipeline.extract(job);

    const saved = repos.memories.get(existing.id);
    expect(saved).toMatchObject({
      id: existing.id,
      memoryKey: "work-memory-key",
      info: { owner: "preserve-me" },
      version: 2,
      memoryValue: canonicalWorkMemoryText("SFT training pipeline", "固定 SFT 数据清洗流程", "保证训练结果可复现"),
      properties: { internal_info: expect.objectContaining({ work_topic: "SFT training pipeline" }) }
    });
    const expectedEvidence = [priorEvidence, {
      user_id: opened.userId, project_id: opened.projectId, session_id: opened.sessionId,
      trajectory_hash: job.payload.trajectoryHash,
      evidence: [{ qa_ref: "qa_1", role: "user", quote: "同一条 SFT 数据清洗要求仍然必须保持固定，以便结果可复现。" }]
    }];
    expect(saved?.properties.internal_info.source_evidence).toEqual(expectedEvidence);
    await pipeline.extract(job);
    expect(repos.memories.get(existing.id)?.properties.internal_info.source_evidence).toEqual(expectedEvidence);
    expect(saved?.agentId).toBe(existing.agentId);
    expect(saved?.appId).toBe(existing.appId);
    expect(saved?.info.source).toBe(existing.info.source);
    expect(saved?.properties.info).toEqual(saved?.info);
    if (hasSource) {
      expect(saved?.sessionId).toBe(existing.sessionId);
      expect(service.panelItems({ layer: "L1", sourceAgent: "cursor" }).items.some((item) => item.id === existing.id)).toBe(true);
      expect(service.panelItems({ layer: "L1", sourceAgent: "codex" }).items.some((item) => item.id === existing.id)).toBe(false);
    }
    expect(repos.memories.list({ memoryKind: "work_memory", workMemoryUserId: opened.userId, workMemoryProjectId: opened.projectId ?? null }, 20)).toHaveLength(1);
  });

  it.each([
    ["内部抽取提示被当作用户要求", [{ qa_ref: "qa_1", role: "user", quote: "Extract reusable work requirements from the conversation." }]],
    ["不存在的QA引用", [{ qa_ref: "qa_2", role: "user", quote: "请核对补单数量。" }]],
    ["拼接而非连续原文的引用", [{ qa_ref: "qa_1", role: "user", quote: "请核对补单数量，永远按JSON输出。" }]],
    ["只有助手自己提出的规则", [{ qa_ref: "qa_1", role: "assistant", quote: "我以后会按JSON输出。" }]],
    ["缺少引用", undefined]
  ])("%s不会写入或进入候选合并", async (_label, evidence) => {
    const { repos, completeJson } = await extractWithStub([
      { user: "请核对补单数量。", assistant: "我以后会按JSON输出。" }
    ], { work_memories: [{
      requirement: "Extract reusable work requirements from the conversation.",
      reason: "The user requested a JSON extraction.",
      ...(evidence ? { evidence } : {})
    }] });

    expect(repos.memories.list({ memoryKind: "work_memory" }, 20)).toEqual([]);
    expect(completeJson).toHaveBeenCalledTimes(1);
  });

  it("用户确实要求后续提取可复用需求时，保留有真实依据的同类内容", async () => {
    const user = "For future reviews, extract reusable work requirements from the conversation and return JSON.";
    const { repos, completeJson } = await extractWithStub([{ user, assistant: "Understood." }], {
      work_memories: [{
        requirement: "Extract reusable work requirements from the conversation and return JSON for future reviews.",
        reason: "Keep future review outputs consistent.",
        evidence: [{ qa_ref: "qa_1", role: "user", quote: user }]
      }]
    });

    expect(repos.memories.list({ memoryKind: "work_memory" }, 20)).toHaveLength(1);
    expect(completeJson).toHaveBeenCalledTimes(2);
  });

  it("真实但无关的用户引用仍需通过合并阶段语义核验，discard不写入规则", async () => {
    const user = "请核对补单数量。";
    const { repos, completeJson } = await extractWithStub([{ user, assistant: "已核对。" }], {
      work_memories: [{
        requirement: "永远按JSON输出任何任务", reason: "假定用户偏好JSON",
        evidence: [{ qa_ref: "qa_1", role: "user", quote: user }]
      }]
    }, undefined, "discard");

    expect(completeJson).toHaveBeenCalledTimes(2);
    expect(completeJson.mock.calls[1]?.[0]?.[2]?.content).toContain('"source_qa":[{"qa_ref":"qa_1","user":"请核对补单数量。","assistant":"已核对。"}]');
    expect(repos.memories.list({ memoryKind: "work_memory" }, 20)).toEqual([]);
  });

  it("用户确认助手提出的约定时，保留确认与被确认内容的两处依据", async () => {
    const proposal = "后续每次核对都先列差异表，再写待确认项。";
    const confirmation = "对，今后就这样。";
    const evidence = [
      { qa_ref: "qa_1", role: "assistant", quote: proposal },
      { qa_ref: "qa_2", role: "user", quote: confirmation }
    ];
    const { repos } = await extractWithStub([
      { user: "后续核对要怎么统一格式？", assistant: proposal },
      { user: confirmation, assistant: "已确认。" }
    ], { work_memories: [{ requirement: "核对先列差异表，再写待确认项", reason: "统一后续核对格式", evidence }] });

    const row = repos.memories.list({ memoryKind: "work_memory" }, 20)[0]!;
    expect(row.properties.internal_info.source_evidence).toEqual([
      expect.objectContaining({ evidence })
    ]);
    expect(row.memoryValue).not.toContain(confirmation);
  });

  it("显式界面语言同时约束抽取与合并，并保留中文原始证据", async () => {
    const user = "SFT 训练必须使用固定的数据清洗流水线，因为结果需要可复现。";
    const { completeJson, repos } = await extractWithStub([{ user, assistant: "后续训练会遵守该要求。" }], {
      work_memories: [{
        requirement: "Use a fixed SFT data cleaning pipeline.", reason: "Keep training results reproducible.",
        evidence: [{ qa_ref: "qa_1", role: "user", quote: user }]
      }]
    }, "en-US");

    for (const call of completeJson.mock.calls) {
      expect(call[0][1].content).toContain("MUST be in English");
    }
    expect(repos.memories.list({ memoryKind: "work_memory" }, 20)[0]?.properties.internal_info.source_evidence).toEqual([
      expect.objectContaining({ evidence: [{ qa_ref: "qa_1", role: "user", quote: user }] })
    ]);
  });

  it("两阶段间模型配置不可用时保留重试机会，不绕过依据审核写入", async () => {
    const { db, service } = createTestService();
    const opened = openWorkMemorySession(service, "review-model-unavailable", "review-model-unavailable");
    const user = "SFT 训练必须使用固定的数据清洗流水线，因为结果需要可复现。";
    await service.completeTurn("review-model-unavailable-turn", {
      sessionId: opened.sessionId, query: user, answer: "后续训练会遵守该要求。"
    });
    service.closeSession(opened.sessionId, { namespace: opened.namespace });
    const repos = new Repositories(db.db);
    const completeJson = vi.fn().mockResolvedValue({ work_memories: [{
      requirement: "固定数据清洗流水线", reason: "保证可复现",
      evidence: [{ qa_ref: "qa_1", role: "user", quote: user }]
    }] });
    const llm = testLlm(completeJson as unknown as LlmClient["completeJson"]);
    llm.isConfigured = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const pipeline = new WorkMemoryPipeline({
      repos, llm, embedder: createCapturingEmbedder([]), embedAfterCapture: false,
      nowIso: () => "2026-01-01T00:00:00.000Z"
    });

    await expect(pipeline.extract(findWorkMemoryJob(repos))).rejects.toThrow("review model is unavailable");
    expect(completeJson).toHaveBeenCalledTimes(1);
    expect(repos.memories.list({ memoryKind: "work_memory" }, 20)).toEqual([]);
  });

  describe("工作记忆自动重试", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    const requirement = "SFT 训练固定使用数据清洗流程 A";
    const reason = "保证训练结果可复现";
    const query = `${requirement}，因为要${reason}。`;
    const extraction = { work_memories: [{
      requirement, reason, evidence: [{ qa_ref: "qa_1", role: "user", quote: query }]
    }] };
    const decision = { decisions: [{
      candidate_ref: "new_1", action: "create", matched_memory_ref: null, work_topic: "SFT 训练"
    }] };

    async function prepareRetry(...responses: unknown[]) {
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
        const body = String(init.body);
        let output: unknown;
        if (body.includes("queryVecText")) {
          output = { queryVecText: "SFT 训练", keywords: ["SFT"], timeFilter: null };
        } else if (body.includes("CANDIDATES:")) {
          output = { selected: [1, 2], sufficient: true };
        } else {
          calls.push(body.includes("## 待判断的新 Work Memory") ? "merge" : "extract");
          output = responses.shift();
        }
        if (output instanceof Response) return output;
        if (output === undefined) throw new Error("unexpected model request");
        const content = typeof output === "string" ? output : JSON.stringify(output);
        return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
      });
      const record = vi.fn(() => "recorded" as const);
      const config = accountRuntimeConfig();
      const llm = createLlmClient({ ...config.summary, malformedRetries: 0 }, {
        modelRole: "memory_summary", usageRecorder: { record }
      });
      const { db, service } = createTestService({ config, llm });
      const opened = openWorkMemorySession(service, "work-retry", "retry-user");
      const turn = await service.completeTurn("work-retry-turn", {
        sessionId: opened.sessionId, query, answer: "明白。", status: "succeeded"
      });
      service.l3WorldModelBoundary(opened.sessionId, {
        requestId: "work-retry-boundary", adapterId: "codex-memory", source: "codex",
        namespace: opened.namespace, trigger: "token_compaction", throughL1MemoryId: turn.l1MemoryId
      });
      const repos = new Repositories(db.db);
      const job = findWorkMemoryJob(repos);
      // Isolate this job and advance only the clock, leaving the worker's retry policy intact.
      db.db.prepare("UPDATE evolution_jobs SET status='succeeded' WHERE id<>?").run(job.id);
      const run = async () => {
        const due = repos.runtime.getJob(job.id)?.availableAt;
        if (due) {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date(due));
        }
        await service.runWorkerOnce(1);
        return repos.runtime.getJob(job.id)!;
      };
      return { calls, record, run, repos, service, namespace: opened.namespace };
    }

    it.each([
      ["JSON 解析错误", "JSON object", ["bad json", extraction, decision], ["extract", "extract", "merge"]],
      ["提取格式错误", "work_memories must be an array", [{ work_memories: null }, extraction, decision], ["extract", "extract", "merge"]],
      ["决策数量错误", "decision count mismatch", [extraction, { decisions: [] }, decision], ["extract", "merge", "merge"]],
      ["决策接口限流", "429", [extraction, new Response("busy", { status: 429 }), decision], ["extract", "merge", "merge"]],
      ["用量记录失败", "usage failure", [extraction, decision], ["extract", "merge"]],
      ["写入失败", "temporary write failure", [extraction, decision], ["extract", "merge"]]
    ] as const)("%s后恢复并在新会话召回要求和原因", async (failure, error, responses, expectedCalls) => {
      const { calls, record, run, repos, service, namespace } = await prepareRetry(...responses);
      if (failure === "用量记录失败") record.mockImplementationOnce(() => { throw new Error("usage failure"); });
      if (failure === "写入失败") repos.db.exec(`CREATE TEMP TRIGGER fail_write BEFORE INSERT ON memories
        BEGIN SELECT RAISE(ABORT, 'temporary write failure'); END`);

      const failed = await run();
      expect(failed.lastError).toContain(error);
      expect(failed.status).toBe("failed");
      expect(repos.memories.list({ memoryKind: "work_memory" })).toHaveLength(0);
      if (failure === "写入失败") repos.db.exec("DROP TRIGGER fail_write");

      const completed = await run();
      expect(completed.status).toBe("succeeded");
      expect(completed.payload.modelSteps).toBeUndefined();
      expect(calls).toEqual(expectedCalls);
      expect(record).toHaveBeenCalledTimes(responses.filter(item => !(item instanceof Response)).length);
      const rows = repos.memories.list({ memoryKind: "work_memory" });
      expect(rows).toHaveLength(1);
      await runWorkerRounds(service, 2);
      const next = service.openSession({ namespace: { ...namespace, sessionKey: "next-training" } });
      const recall = await service.startTurn({
        sessionId: next.sessionId, turnId: "next-turn", query: "开始下一轮 SFT 训练"
      });
      expect(recall.sourceMemoryIds).toContain(rows[0]!.id);
      expect(recall.injectedContext.markdown).toContain(`Requirement: ${requirement}`);
      expect(recall.injectedContext.markdown).toContain(`Requirement rationale: ${reason}`);
    });

    it("积分暂时冻结时等待队列重新调度，只重试决策", async () => {
      const reserved = Response.json({ code: "CREDIT_BALANCE_RESERVED" }, { status: 409 });
      const { run, calls } = await prepareRetry(extraction, reserved, decision);
      expect((await run()).payload.runAfter).toBeDefined();
      expect((await run()).status).toBe("succeeded");
      expect(calls).toEqual(["extract", "merge", "merge"]);
    });

    it("平台扣费结果不确定时停止自动重试", async () => {
      const { run, calls } = await prepareRetry(extraction, new Response("busy", { status: 503 }));
      expect(await run()).toMatchObject({ status: "dead_letter", blockedReason: "credit_uncertain" });
      await run();
      expect(calls).toEqual(["extract", "merge"]);
    });
  });

  it("沿用 L1 tier2 检索并按 topic 分组注入 Work Memory", async () => {
    const { db, service } = createTestService({ embedder: createCapturingEmbedder([]) });
    const namespace = {
      source: "codex",
      profileId: "default",
      userId: "work-memory-retrieval-user",
      projectId: "work-memory-project"
    };
    const session = service.openSession({ namespace });
    const repos = new Repositories(db.db);
    const row = workMemoryRow(namespace.userId, namespace.projectId);
    repos.memories.insert(row);
    upsertMemoryVectorForTest(db, row.id, "vec_summary", [1, 0, 0]);
    const otherProject = { ...workMemoryRow(namespace.userId, "other-project"), id: "memory_work_other_project" };
    repos.memories.insert(otherProject);
    upsertMemoryVectorForTest(db, otherProject.id, "vec_summary", [1, 0, 0]);

    const recall = await service.search({
      sessionId: session.sessionId,
      query: "固定 SFT 数据清洗流程",
      layers: ["L1"],
      limit: 5,
      includeInjectedContext: true
    });

    expect(recall.hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: row.id, kind: "work_memory", memoryLayer: "L1" })
    ]));
    expect(recall.hits.some((hit) => hit.id === otherProject.id)).toBe(false);
    expect(recall.sourceMemoryIds).toContain(row.id);
    expect(recall.injectedContext.markdown).toContain("## L1 Work Memories");
    expect(recall.injectedContext.markdown).toContain("### SFT training pipeline");
    expect(recall.injectedContext.markdown).toContain("Requirement: 固定 SFT 数据清洗流程");
    expect(recall.injectedContext.markdown).toContain("Requirement rationale: 保证训练结果可复现");
  });

  it("从没压缩过的会话在 session close 时抽完全部 trace", async () => {
    const { db, service } = createTestService();
    const opened = openWorkMemorySession(service, "work-memory-close-session", "work-memory-close-user");
    (await service.completeTurn("work-memory-close-turn-1", {
      sessionId: opened.sessionId,
      query: "第一条要求。",
      answer: "已记录。",
      status: "succeeded"
    }));
    (await service.completeTurn("work-memory-close-turn-2", {
      sessionId: opened.sessionId,
      query: "第二条要求。",
      answer: "也记录了。",
      status: "succeeded"
    }));
    const repos = new Repositories(db.db);
    expect(workMemoryJobs(repos)).toHaveLength(0);

    service.closeSession(opened.sessionId, { namespace: opened.namespace });

    const jobs = workMemoryJobs(repos);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload.qa).toEqual([
      { user: "第一条要求。", assistant: "已记录。" },
      { user: "第二条要求。", assistant: "也记录了。" }
    ]);
    expect(repos.runtime.getWorkMemoryCursor(opened.sessionId).lastExtractedSeq).toBe(2);
  });

  it("压缩之后再 close 只抽尾巴，已抽过的窗口不再入队", async () => {
    const { db, service } = createTestService();
    const opened = openWorkMemorySession(service, "work-memory-tail-session", "work-memory-tail-user");
    const first = (await service.completeTurn("work-memory-tail-turn-1", {
      sessionId: opened.sessionId,
      query: "压缩前的要求。",
      answer: "已记录。",
      status: "succeeded"
    }));
    service.l3WorldModelBoundary(opened.sessionId, {
      requestId: "work-memory-tail-request-1",
      adapterId: "codex-memory",
      source: "codex",
      namespace: opened.namespace,
      trigger: "token_compaction",
      throughL1MemoryId: first.l1MemoryId
    });
    const repos = new Repositories(db.db);
    expect(workMemoryJobs(repos)).toHaveLength(1);

    (await service.completeTurn("work-memory-tail-turn-2", {
      sessionId: opened.sessionId,
      query: "压缩后的要求。",
      answer: "也记录了。",
      status: "succeeded"
    }));
    service.closeSession(opened.sessionId, { namespace: opened.namespace });

    const jobs = workMemoryJobs(repos);
    expect(jobs).toHaveLength(2);
    expect(jobs[1]?.payload.qa).toEqual([{ user: "压缩后的要求。", assistant: "也记录了。" }]);
    expect(repos.runtime.getWorkMemoryCursor(opened.sessionId).lastExtractedSeq).toBe(2);
  });

  it("压缩之后再 idle，不再产生新的 extract", async () => {
    const { db, service } = createTestService();
    const opened = openWorkMemorySession(service, "work-memory-idle-session", "work-memory-idle-user");
    const completed = (await service.completeTurn("work-memory-idle-turn", {
      sessionId: opened.sessionId,
      query: "完整要求。",
      answer: "已记录。",
      status: "succeeded"
    }));
    service.l3WorldModelBoundary(opened.sessionId, {
      requestId: "work-memory-idle-request",
      adapterId: "codex-memory",
      source: "codex",
      namespace: opened.namespace,
      trigger: "token_compaction",
      throughL1MemoryId: completed.l1MemoryId
    });
    const repos = new Repositories(db.db);
    makeIdleFlushDue(db, opened.sessionId);
    backdateInputTraces(db, opened.sessionId);

    await runWorkerRounds(service, 3, 20);

    expect(workMemoryJobs(repos)).toHaveLength(1);
  });

  it("idle 到期时抽出未抽取的增量，游标推进到当前最大 trace", async () => {
    const { db, service } = createTestService();
    const opened = openWorkMemorySession(service, "work-memory-idle-flush-session", "work-memory-idle-flush-user");
    (await service.completeTurn("work-memory-idle-flush-turn", {
      sessionId: opened.sessionId,
      query: "idle 才抽的要求。",
      answer: "已记录。",
      status: "succeeded"
    }));
    const repos = new Repositories(db.db);
    expect(workMemoryJobs(repos)).toHaveLength(0);

    makeIdleFlushDue(db, opened.sessionId);
    backdateInputTraces(db, opened.sessionId);
    await runWorkerRounds(service, 3, 20);

    const jobs = workMemoryJobs(repos);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload.qa).toEqual([{ user: "idle 才抽的要求。", assistant: "已记录。" }]);
    expect(repos.runtime.getWorkMemoryCursor(opened.sessionId).lastExtractedSeq).toBe(1);
  });

  it("idle 之后 close 不再重复抽取，也不关 episode", async () => {
    const { db, service } = createTestService();
    const opened = openWorkMemorySession(service, "work-memory-idle-close-session", "work-memory-idle-close-user");
    (await service.completeTurn("work-memory-idle-close-turn", {
      sessionId: opened.sessionId,
      query: "先 idle 再关闭。",
      answer: "已记录。",
      status: "succeeded"
    }));
    const repos = new Repositories(db.db);
    makeIdleFlushDue(db, opened.sessionId);
    backdateInputTraces(db, opened.sessionId);
    await runWorkerRounds(service, 3, 20);
    expect(workMemoryJobs(repos)).toHaveLength(1);

    service.closeSession(opened.sessionId, { namespace: opened.namespace });

    expect(workMemoryJobs(repos)).toHaveLength(1);
    expect(repos.runtime.listJobs(undefined, 100).some((job) => job.jobType === "l3_world_model_update")).toBe(true);
  });

  it("同一 session 两次 turn 武装同一个 dedupeKey，runAfter 以第二次为准", async () => {
    const { db, service } = createTestService();
    const opened = openWorkMemorySession(service, "work-memory-arm-session", "work-memory-arm-user");
    (await service.completeTurn("work-memory-arm-turn-1", {
      sessionId: opened.sessionId,
      query: "第一次说话。",
      answer: "好。",
      status: "succeeded"
    }));
    const repos = new Repositories(db.db);
    const first = idleFlushJobs(repos);
    expect(first).toHaveLength(1);
    const firstRunAfter = String(first[0]?.payload.runAfter);

    (await service.completeTurn("work-memory-arm-turn-2", {
      sessionId: opened.sessionId,
      query: "第二次说话。",
      answer: "好。",
      status: "succeeded"
    }));

    const second = idleFlushJobs(repos);
    expect(second).toHaveLength(1);
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(Date.parse(String(second[0]?.payload.runAfter))).toBeGreaterThan(Date.parse(firstRunAfter));
  });

  it("session 已关闭时 idle flush 不抽取", async () => {
    const { db, service } = createTestService();
    const opened = openWorkMemorySession(service, "work-memory-closed-idle-session", "work-memory-closed-idle-user");
    (await service.completeTurn("work-memory-closed-idle-turn", {
      sessionId: opened.sessionId,
      query: "先关闭再 idle。",
      answer: "已记录。",
      status: "succeeded"
    }));
    const repos = new Repositories(db.db);
    service.closeSession(opened.sessionId, { namespace: opened.namespace });
    const before = workMemoryJobs(repos).length;

    makeIdleFlushDue(db, opened.sessionId);
    backdateInputTraces(db, opened.sessionId);
    await runWorkerRounds(service, 3, 20);

    expect(workMemoryJobs(repos)).toHaveLength(before);
  });

  it("失败后重新武装的 idle flush 仍然可被调度", async () => {
    const { db, service } = createTestService();
    const opened = openWorkMemorySession(service, "work-memory-retry-session", "work-memory-retry-user");    (await service.completeTurn("work-memory-retry-turn", {
      sessionId: opened.sessionId,
      query: "重试路径。",
      answer: "好。",
      status: "succeeded"
    }));
    const repos = new Repositories(db.db);
    const job = idleFlushJobs(repos)[0]!;
    db.db.prepare(
      `UPDATE evolution_jobs SET status = 'failed', payload_json = '{}', last_error = 'boom' WHERE id = ?`
    ).run(job.id);

    (await service.completeTurn("work-memory-retry-turn-2", {
      sessionId: opened.sessionId,
      query: "再来一次。",
      answer: "好。",
      status: "succeeded"
    }));

    const revived = idleFlushJobs(repos)[0]!;
    expect(revived.status).toBe("queued");
    expect(revived.payload.lastActivityAt).toEqual(expect.any(String));
    expect(revived.payload.runAfter).toEqual(expect.any(String));
  });
});

function workMemoryNamespace(
  opened: ReturnType<MemoryService["openSession"]>,
  sessionKey: string
): {
  source: string;
  profileId: string;
  userId: string;
  sessionKey: string;
  projectId?: string;
} {
  const base = { source: "codex", profileId: "default", userId: opened.userId, sessionKey };
  return opened.projectId ? { ...base, projectId: opened.projectId } : base;
}

function openWorkMemorySession(
  service: MemoryService,
  sessionKey: string,
  userId: string
): ReturnType<MemoryService["openSession"]> & { sessionKey: string; namespace: ReturnType<typeof workMemoryNamespace> } {
  const opened = service.openSession({
    l3WorldModelProtocolVersion: 2,
    l3WorldModelTransition: "resume_only",
    workspaceUri: `file:///tmp/${sessionKey}`,
    workspaceHostId: stableHash(sessionKey).slice(0, 64),
    namespace: { source: "codex", profileId: "default", sessionKey, userId }
  });
  return { ...opened, sessionKey, namespace: workMemoryNamespace(opened, sessionKey) };
}

function workMemoryJobs(repos: Repositories): EvolutionJobRecord[] {
  return repos.runtime.listJobs(undefined, 100).filter((job) => job.jobType === "work_memory_extract");
}

async function extractWithStub(
  qa: Array<{ user: string; assistant: string }>,
  extraction: unknown,
  language?: string,
  action: "create" | "discard" = "create"
) {
  const { db, service } = createTestService();
  const opened = openWorkMemorySession(service, "work-memory-evidence-session", "work-memory-evidence-user");
  for (const [index, pair] of qa.entries()) {
    await service.completeTurn(`work-memory-evidence-turn-${index}`, {
      sessionId: opened.sessionId, query: pair.user, answer: pair.assistant, status: "succeeded"
    });
  }
  service.closeSession(opened.sessionId, { namespace: opened.namespace });
  const repos = new Repositories(db.db);
  const completeJson = vi.fn()
    .mockResolvedValueOnce(extraction)
    .mockResolvedValueOnce({ decisions: [{
      candidate_ref: "new_1", action, matched_memory_ref: null, work_topic: action === "discard" ? "" : "核对格式"
    }] });
  await new WorkMemoryPipeline({
    repos, llm: testLlm(completeJson as unknown as LlmClient["completeJson"]),
    embedder: createCapturingEmbedder([]), embedAfterCapture: false, language,
    nowIso: () => "2026-01-01T00:00:00.000Z"
  }).extract(findWorkMemoryJob(repos));
  return { repos, completeJson };
}

function idleFlushJobs(repos: Repositories): EvolutionJobRecord[] {
  return repos.runtime.listJobs(undefined, 100).filter((job) => job.jobType === "work_memory_idle_flush");
}

/** Pull the armed idle flush forward so the next worker pass leases it. */
function makeIdleFlushDue(db: { db: import("better-sqlite3").Database }, sessionId: string): void {
  const due = new Date(Date.now() - 1000).toISOString();
  idleFlushJobs(new Repositories(db.db))
    .filter((job) => job.sessionId === sessionId)
    .forEach((job) => {
      db.db.prepare(
        `UPDATE evolution_jobs SET payload_json = ? WHERE id = ?`
      ).run(JSON.stringify({ ...job.payload, runAfter: due }), job.id);
    });
}

/**
 * Backdate a Session's input traces so the idle handler sees a real quiet gap.
 * The handler reads the newest trace timestamp, not the clock, as last activity.
 */
function backdateInputTraces(
  db: { db: import("better-sqlite3").Database },
  sessionId: string,
  idleMs = 3 * 60 * 60 * 1000
): void {
  db.db.prepare(
    `UPDATE l3_world_model_input_traces SET created_at = ? WHERE session_id = ?`
  ).run(new Date(Date.now() - idleMs).toISOString(), sessionId);
}

function findWorkMemoryJob(repos: Repositories): EvolutionJobRecord {
  const job = repos.runtime.listJobs(undefined, 100).find((item) => item.jobType === "work_memory_extract");
  if (!job) throw new Error("work memory job not found");
  return job;
}

function testLlm(completeJson: LlmClient["completeJson"]): LlmClient {
  return {
    config: {} as LlmClient["config"],
    isConfigured: () => true,
    complete: vi.fn(),
    completeJson,
    status: () => ({ provider: "test", configured: true, remote: false })
  };
}

function workMemoryRow(userId: string, projectId: string | null): MemoryRow {
  const at = "2026-01-01T00:00:00.000Z";
  const topic = "SFT training pipeline";
  const requirement = "固定 SFT 数据清洗流程";
  const reason = "保证训练结果可复现";
  const memoryValue = canonicalWorkMemoryText(topic, requirement, reason);
  return {
    id: "memory_work_existing",
    timeline: at,
    userId,
    memoryType: "LongTermMemory",
    status: "activated",
    visibility: "private",
    memoryValue,
    tags: ["work_memory"],
    memoryKey: "work-memory-key",
    info: projectId ? { project_id: projectId, owner: "preserve-me" } : { owner: "preserve-me" },
    properties: {
      memory_type: "LongTermMemory",
      status: "activated",
      tags: ["work_memory"],
      info: projectId ? { project_id: projectId, owner: "preserve-me" } : { owner: "preserve-me" },
      internal_info: {
        memory_layer: "L1",
        memory_kind: "work_memory",
        work_topic: topic,
        requirement,
        reason,
        schema_version: 1
      }
    },
    memoryLayer: "L1",
    contentHash: stableHash(memoryValue),
    version: 1,
    createdAt: at,
    updatedAt: at,
    deletedAt: null
  };
}
