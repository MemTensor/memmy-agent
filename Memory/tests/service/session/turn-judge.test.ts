import { assignedEpisodeId } from "../../fixtures/memory-service-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";
import { createLlmClient } from "../../../src/model/llm.js";
import type { LlmCompletionOptions, LlmMessage } from "../../../src/model/types.js";
import {
  captureJob,
  createTurnJudgeLlm,
  l1For,
  memoryProperties,
  openSession,
  rawTurnPayload,
  turnJudgeConfig
} from "./turn-judge-llm.js";

const { cleanup, createTestService } = createMemoryServiceFixture();

afterEach(async () => { vi.useRealTimers(); await cleanup(); });

function restoreV1PendingObservation(db: ReturnType<typeof createTestService>["db"], id: string) {
  db.db.prepare(`UPDATE memories SET
    info_json = json_remove(info_json, '$.evidence_status_scope'),
    properties_json = json_set(json_remove(properties_json, '$.info.evidence_status_scope',
      '$.internal_info.evidence_status_scope', '$.internal_info.assistant_evidence_status'),
      '$.internal_info.capture_decision.original_evidence_status', 'verified',
      '$.internal_info.claims', json('[{"source_role":"tool","evidence_status":"verified"}]'))
    WHERE id = ?`).run(id);
}

describe("turn.judge.v2 capture (switch on)", () => {
  it("keeps the capture-only decision while the switch is off", async () => {
    const { llm, judgeCalls, otherCalls } = createTurnJudgeLlm();
    const { service, db } = createTestService({ llm, config: turnJudgeConfig(false) });
    const session = openSession(service, "turn-judge-off");
    const turn = (await service.completeTurn("t1", { sessionId: session.sessionId, query: "帮我写一个部署脚本", answer: "好的，脚本如下。" }));
    await service.runWorkerOnce(20);

    expect(judgeCalls).toHaveLength(0);
    expect(otherCalls.some((call) => call.options.operation === "capture.summarize")).toBe(true);
    expect(captureJob(db, turn.l1MemoryId).turnJudge).toBeUndefined();
    expect(rawTurnPayload(db, turn.rawTurnId).turn_judge).toBeUndefined();
  });

  it("judges the first turn with TASK SO FAR empty and records the prompt version", async () => {
    const { llm, judgeCalls } = createTurnJudgeLlm();
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const session = openSession(service, "turn-judge-first");
    const turn = (await service.completeTurn("t1", { sessionId: session.sessionId, query: "帮我写一个部署脚本", answer: "好的，脚本如下。" }));
    expect(captureJob(db, turn.l1MemoryId)).toMatchObject({ turnJudge: true, promptVersion: "turn.judge.v2", decideCapture: true });

    await service.runWorkerOnce(20);

    expect(judgeCalls).toHaveLength(1);
    expect(judgeCalls[0]!.options).toMatchObject({ maxTokens: 1024, inputTokenBudget: 12_800, thinkingMode: "disabled" });
    expect(judgeCalls[0]!.messages.at(-1)!.content).toContain("<first_user_message></first_user_message>");
    const payload = rawTurnPayload(db, turn.rawTurnId);
    expect(payload.turn_judge).toMatchObject({ prompt_version: "turn.judge.v2", status: "judged", relation: null, feedback: null });
    expect(payload.turn_judge.input).toMatchObject({ taskEmpty: true, filedByRule: "first_turn" });
    const decision = memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision;
    expect(decision).toMatchObject({
      status: "accepted",
      prompt_version: "turn.judge.v2",
      unverified_answer: false,
      turn_judge: { relation: null, feedback: null }
    });
  });

  it("builds TASK SO FAR only from turns before this one", async () => {
    const { llm, judgeCalls } = createTurnJudgeLlm({
      "第一轮": [{ relation: null, feedback: null, reason: "r", l1: l1For("第一轮：写部署脚本", { title: "部署脚本初稿" }), user: null }]
    });
    const { service } = createTestService({ llm, config: turnJudgeConfig() });
    const session = openSession(service, "turn-judge-cutoff");
    (await service.completeTurn("t1", { sessionId: session.sessionId, query: "第一轮：写部署脚本", answer: "第一轮回答：脚本在此。" }));
    await service.runWorkerOnce(20);
    const secondTurn = await service.completeTurn("t2", { sessionId: session.sessionId, query: "第二轮：加上回滚", answer: "第二轮回答。" });
    (await service.completeTurn("t3", { sessionId: session.sessionId, query: "第三轮：再加日志", answer: "第三轮回答。" }));
    // A targeted one-job budget exposes the intermediate ordering boundary.
    await service.runWorkerOnce(1, { targetMemoryIds: [secondTurn.l1MemoryId] });
    expect(judgeCalls.map((call) => call.user.slice(0, 3))).toEqual(["第一轮", "第二轮"]);
    await service.runWorkerOnce(20);

    const second = judgeCalls.find((call) => call.user.startsWith("第二轮"))!.messages.at(-1)!.content;
    expect(second).toContain("<first_user_message>第一轮：写部署脚本</first_user_message>");
    expect(second).toContain("<recent_user_messages>\n</recent_user_messages>");
    expect(second).toContain("- 部署脚本初稿");
    expect(second).toContain("<previous_assistant_reply>第一轮回答：脚本在此。</previous_assistant_reply>");
    expect(second).not.toContain("第三轮");
    const third = judgeCalls.find((call) => call.user.startsWith("第三轮"))!.messages.at(-1)!.content;
    expect(third).toContain("<user_message>第二轮：加上回滚</user_message>");
    expect(third).toContain("<previous_assistant_reply>第二轮回答。</previous_assistant_reply>");
  });

  it("leaves TASK SO FAR empty when the previous turn's task is already closed", async () => {
    const { llm, judgeCalls } = createTurnJudgeLlm();
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const session = openSession(service, "turn-judge-closed-task");
    const first = (await service.completeTurn("t1", { sessionId: session.sessionId, query: "第一轮：写周报", answer: "好。" }));
    await service.runWorkerOnce(20);
    db.db.prepare(`UPDATE episodes SET status = 'closed', meta_json = json_set(meta_json, '$.closeReason', 'end_topic') WHERE id = ?`)
      .run(assignedEpisodeId(service, first));
    const second = (await service.completeTurn("t2", { sessionId: session.sessionId, query: "第二轮：接着写周报", answer: "好。" }));
    await service.runWorkerOnce(20);

    expect(judgeCalls.find((call) => call.user.startsWith("第二轮"))!.messages.at(-1)!.content)
      .toContain("<first_user_message></first_user_message>");
    expect(rawTurnPayload(db, second.rawTurnId).turn_judge.input).toMatchObject({
      taskEmpty: true,
      filedByRule: "previous_task_closed",
      baseEpisodeId: assignedEpisodeId(service, first)
    });
  });

  it("keeps only the small fields of the stored input after a successful judgment", async () => {
    const { llm } = createTurnJudgeLlm();
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const session = openSession(service, "turn-judge-pruned-input");
    const turn = (await service.completeTurn("t1", { sessionId: session.sessionId, query: "帮我写一个部署脚本", answer: "好的。" }));
    await service.runWorkerOnce(20);

    const input = rawTurnPayload(db, turn.rawTurnId).turn_judge.input;
    expect(input).toMatchObject({ promptVersion: "turn.judge.v2", taskEmpty: true, inputPruned: true });
    expect(input.inputTokens).toBeGreaterThan(0);
    expect(input).not.toHaveProperty("messages");
    expect(input).not.toHaveProperty("visible");
  });

  it("keeps the full stored input without the system prompt when turnJudgeKeepInput is on", async () => {
    const { llm, judgeCalls } = createTurnJudgeLlm();
    const config = turnJudgeConfig();
    config.algorithm.session = { ...config.algorithm.session, turnJudgeKeepInput: true };
    const { service, db } = createTestService({ llm, config });
    const session = openSession(service, "turn-judge-kept-input");
    const turn = (await service.completeTurn("t1", { sessionId: session.sessionId, query: "帮我写一个部署脚本", answer: "好的。" }));
    await service.runWorkerOnce(20);

    const input = rawTurnPayload(db, turn.rawTurnId).turn_judge.input;
    expect(input).toMatchObject({ systemPromptOmitted: true, visible: { userText: "帮我写一个部署脚本" } });
    expect(input).not.toHaveProperty("inputPruned");
    expect(input.messages).toEqual(judgeCalls[0]!.messages.slice(1));
    expect(JSON.stringify(input)).not.toContain("Judge L1 and User Memory");
  });

  it("sends USER from the stored turn in full, not the 4000-character trace copy", async () => {
    const { llm, judgeCalls } = createTurnJudgeLlm();
    const { service } = createTestService({ llm, config: turnJudgeConfig() });
    const session = openSession(service, "turn-judge-long-user");
    const query = `长消息开头${"内容".repeat(2_500)}结尾才是要求：只改第三段`;
    (await service.completeTurn("t1", { sessionId: session.sessionId, query, answer: "已改。" }));
    await service.runWorkerOnce(20);

    expect(judgeCalls[0]!.user).toBe(query);
  });

  it.each(["redact", "delete"] as const)("clears retained source paths and tool results on %s", async mode => {
    const { llm } = createTurnJudgeLlm();
    const config = turnJudgeConfig();
    config.algorithm.session = { ...config.algorithm.session, turnJudgeKeepInput: true };
    const { service, db } = createTestService({ llm, config });
    const turn = await service.completeTurn("t1", {
      sessionId: openSession(service, "retained-source").sessionId,
      query: "检查项目配置", answer: "已检查。",
      toolCalls: [{ id: "read", name: "read_file", input: { path: "/private/config.yaml" } }],
      toolResults: [{ toolCallId: "read", output: "private setting" }]
    });
    await service.runWorkerOnce(20);
    const input = () => rawTurnPayload(db, turn.rawTurnId).turn_judge.input;
    expect(input().visible).toMatchObject({
      sourcePaths: { toolTargetPaths: ["/private/config.yaml"] },
      toolResults: [{ callId: "read", text: "private setting" }]
    });
    service.redactRawTurn(turn.rawTurnId, { mode });
    expect(input()).not.toHaveProperty("messages");
    expect(input()).not.toHaveProperty("visible");
  });

  it("reuses the stored input when the answer is rejected and the job retries", async () => {
    const { llm, judgeCalls } = createTurnJudgeLlm({
      "帮我": [
        { relation: null, feedback: null, reason: "r", l1: { title: "t", summary: "s", evidence: [] }, user: null },
        { relation: null, feedback: null, reason: "r", l1: l1For("帮我写一个部署脚本"), user: null }
      ]
    });
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const session = openSession(service, "turn-judge-retry");
    const turn = (await service.completeTurn("t1", { sessionId: session.sessionId, query: "帮我写一个部署脚本", answer: "好的。" }));
    await service.runWorkerOnce(20);
    (await service.completeTurn("t2", { sessionId: session.sessionId, query: "另一轮", answer: "好的。" }));
    const retry = db.db.prepare("SELECT available_at FROM evolution_jobs WHERE job_type='trace_summary' AND target_memory_id=?").get(turn.l1MemoryId) as { available_at: string };
    expect(Date.parse(retry.available_at)).toBeGreaterThan(Date.now());
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.parse(retry.available_at));
    await service.runWorkerOnce(20);

    const firstTurnCalls = judgeCalls.filter((call) => call.user.startsWith("帮我"));
    expect(firstTurnCalls).toHaveLength(2);
    expect(firstTurnCalls[1]!.messages).toEqual(firstTurnCalls[0]!.messages);
    expect(memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision).toMatchObject({
      status: "accepted",
      unverified_answer: false
    });
  });

  it("retries a rejected HTTP judgment but reuses a valid one after a storage failure", async () => {
    const { llm } = createTurnJudgeLlm();
    const config = turnJudgeConfig();
    const { service, db } = createTestService({ llm, config });
    const { sessionId } = openSession(service, "turn-judge-checkpoint");
    await service.completeTurn("t1", { sessionId, query: "Sort the beads", answer: "OK." });
    await service.runWorkerOnce(20);

    const record = vi.fn(() => "recorded" as const);
    const client = createLlmClient({
      ...config.summary, provider: "anthropic", endpoint: "https://fixture.invalid", apiKey: "test", model: "claude-haiku"
    }, { modelRole: "memory_summary", usageRecorder: { record } });
    const completeJson = llm.completeJson.bind(llm);
    llm.completeJson = (messages, options) => options.operation === "capture.summarize"
      ? client.completeJson(messages, options) : completeJson(messages, options);
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      requests.push(String(init.body));
      const judgment = requests.length === 1
        ? { relation: null, feedback: null, reason: "Empty task", l1: null, user: null }
        : { relation: "follow_up", feedback: "neutral", reason: "Same task", l1: null, user: null };
      return Response.json({ content: [{ type: "text", text: JSON.stringify(judgment) }], stop_reason: "end_turn" });
    });
    try {
      const turn = await service.completeTurn("t2", { sessionId, query: "By size please", answer: "OK." });
      const job = db.db.prepare("SELECT available_at, last_error, status FROM evolution_jobs WHERE job_type='trace_summary' AND target_memory_id=?");
      const run = async () => {
        const row = job.get(turn.l1MemoryId) as { available_at: string | null };
        if (row.available_at) vi.setSystemTime(Date.parse(row.available_at));
        await service.runWorkerOnce(1, { targetMemoryIds: [turn.l1MemoryId] });
        return job.get(turn.l1MemoryId);
      };
      vi.useFakeTimers({ toFake: ["Date"] });
      expect(await run()).toMatchObject({ last_error: expect.stringContaining("turn judgment requires relation") });
      expect(requests).toHaveLength(1);
      db.db.exec(`CREATE TRIGGER fail_judgment BEFORE UPDATE ON raw_turns
        WHEN json_extract(NEW.message_payload_json, '$.turn_judge.status') = 'judged'
        BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
      const retry = await run();
      expect(requests).toHaveLength(2);
      expect(requests[1]).toBe(requests[0]);
      expect(retry).toMatchObject({ last_error: expect.stringContaining("write failed") });
      db.db.exec("DROP TRIGGER fail_judgment");
      expect(await run()).toMatchObject({ status: "succeeded" });
      expect(requests).toHaveLength(2);
      expect(record).toHaveBeenCalledTimes(2);
      expect(rawTurnPayload(db, turn.rawTurnId).turn_judge).toMatchObject({ status: "judged", relation: "follow_up" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects an invalid saved result range pointing to the argument on retry", async () => {
    const query = "核对端口";
    const { llm } = createTurnJudgeLlm({
      [query]: [new Error("retry"), {
        relation: null, feedback: null, reason: "r", user: null, l1: l1For(query, {
          evidence: ["argument only", "port 443"].map(quote => ({ role: "tool", kind: "verified_tool_result", quote }))
        })
      }]
    });
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const turn = await service.completeTurn("retry", {
      sessionId: openSession(service, "retry-result").sessionId, query, answer: "已核对。",
      toolCalls: [{ id: "read", name: "read_file", input: "argument only" }],
      toolResults: [{ toolCallId: "read", output: "port 443" }]
    });
    await service.runWorkerOnce(20);
    const payload = rawTurnPayload(db, turn.rawTurnId);
    const input = payload.turn_judge.input;
    input.visible.toolResults.push({ callId: "read", text: "argument only", start: input.messages.at(-1).content.indexOf("argument only") });
    db.db.prepare("UPDATE raw_turns SET message_payload_json = ? WHERE id = ?").run(JSON.stringify(payload), turn.rawTurnId);
    db.db.prepare("UPDATE evolution_jobs SET available_at = ? WHERE job_type = 'trace_summary' AND target_memory_id = ?")
      .run(new Date(0).toISOString(), turn.l1MemoryId);
    await service.runWorkerOnce(20);
    expect(memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision.l1_evidence)
      .toEqual([{ quote: "port 443", source_role: "tool", kind: "verified_tool_result" }]);
  });

  it("preserves the model's unverified answer alongside a verified tool observation", async () => {
    const unverified = (user: string) => ({
      relation: null,
      feedback: null,
      reason: "r",
      l1: l1For(user, { unverified_answer: true }),
      user: null
    });
    const { llm } = createTurnJudgeLlm({
      "火星": [unverified("火星的基本数据写一段")],
      "读一下": [unverified("读一下配置文件")],
      "为什么": [{ relation: null, feedback: null, reason: "r", l1: l1For("为什么登录测试失败？"), user: null }]
    });
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const general = (await service.completeTurn("t1", {
      sessionId: openSession(service, "turn-judge-unverified-1").sessionId,
      query: "火星的基本数据写一段",
      answer: "火星直径约 6779 公里。"
    }));
    const withTool = (await service.completeTurn("t1", {
      sessionId: openSession(service, "turn-judge-unverified-2").sessionId,
      query: "读一下配置文件",
      answer: "配置里端口是 443。",
      toolCalls: [{ id: "call-1", name: "read_file", input: { path: "config.yaml" } }],
      toolResults: [{ toolCallId: "call-1", output: "port: 443", success: true }]
    }));
    const question = (await service.completeTurn("t1", {
      sessionId: openSession(service, "turn-judge-unverified-3").sessionId,
      query: "为什么登录测试失败？",
      answer: "因为 token 字段为空。"
    }));
    await service.runWorkerOnce(30);

    const generalMemory = memoryProperties(db, general.l1MemoryId);
    expect(generalMemory.info).toMatchObject({ evidence_status: "provisional", policy_eligible: false });
    expect(generalMemory.internal_info.claims).toEqual([expect.objectContaining({ source_role: "agent", evidence_status: "provisional" })]);
    expect(generalMemory.internal_info.capture_decision.unverified_answer).toBe(true);

    const toolMemory = memoryProperties(db, withTool.l1MemoryId);
    expect(toolMemory.info).toMatchObject({
      evidence_status: "provisional", evidence_status_scope: "tool_observation_only", policy_eligible: false
    });
    expect(toolMemory.internal_info.claims).toEqual([
      expect.objectContaining({ source_role: "tool", tool_call_id: "call-1", evidence_status: "verified" }),
      expect.objectContaining({ source_role: "agent", evidence_status: "provisional" })
    ]);
    expect(toolMemory.internal_info.capture_decision.unverified_answer).toBe(true);

    // A question no longer becomes provisional by keyword.
    const questionMemory = memoryProperties(db, question.l1MemoryId);
    expect(questionMemory.info.evidence_status).toBeUndefined();
    expect(questionMemory.internal_info.capture_decision.original_evidence_status).toBeUndefined();
  });

  it("keeps the conversation, targets and results in both judges when session lookup fails", async () => {
    const { llm, judgeCalls, otherCalls } = createTurnJudgeLlm();
    const { service } = createTestService({ llm, config: turnJudgeConfig() });
    const query = "检查应用端口";
    const answer = "已读取配置。";
    const turn = await service.completeTurn("t1", {
      sessionId: openSession(service, "missing-workspace").sessionId, query, answer,
      toolCalls: [{ id: "read", name: "read_file", input: { path: "/repo/config.yaml" } }],
      toolResults: [{ toolCallId: "read", output: "port: 8443" }]
    });
    const { runtime, memories } = service["repos"];
    const trace = service["traceMeta"](memories.get(turn.l1MemoryId))!;
    const rawTurn = runtime.getRawTurn(turn.rawTurnId)!;
    const jobs = service["evolutionJobs"];
    const lookup = vi.spyOn(runtime, "getSession").mockImplementation(() => { throw new Error("session unavailable"); });
    const snapshot = jobs.buildTurnJudgeSnapshot({ trace, rawTurn, mustKeep: false, at: rawTurn.createdAt });
    await jobs.judgeTurnForCapture({ trace, rawTurn, snapshot });
    await jobs.decideTurnMemoryForCapture({ trace, userText: query, agentText: answer, toolCalls: trace.toolCalls, reflectionText: "" });
    const singleSummary = vi.spyOn(llm, "completeJson").mockResolvedValueOnce({ title: "配置", summary: "已读取配置。" });
    await jobs.summarizeTraceForCapture({ trace, userText: query, agentText: answer, toolCalls: trace.toolCalls, reflectionText: "" }, { strict: true });
    expect(lookup).toHaveBeenCalledTimes(3);
    lookup.mockRestore();
    expect(snapshot.visible.sourcePaths?.sourceWorkspace).toBe("");
    const legacy = otherCalls.find(call => call.options.operation === "capture.summarize")!;
    for (const messages of [judgeCalls[0]!.messages, legacy.messages, singleSummary.mock.calls[0]![0]]) {
      const prompt = messages.at(-1)!.content;
      expect(prompt).toContain(query);
      expect(prompt).toContain(answer);
      expect(prompt).toContain('Historical tool targets: ["/repo/config.yaml"]');
      expect(prompt).toContain("port: 8443");
      expect(prompt).not.toContain("Source workspace:");
    }
  });

  it("rebuilds a pending v1 input with provenance and keeps only supported evidence", async () => {
    const query = "核对项目配置并记录结果";
    const { llm, judgeCalls } = createTurnJudgeLlm({
      "核对": [{ relation: null, feedback: null, reason: "r", user: null, l1: l1For(query, {
        evidence: [
          { quote: "port: 443", role: "tool", kind: "verified_tool_result" },
          { quote: "file read denied", role: "tool", kind: "verified_tool_result" },
          { quote: "/project-A/config.yaml", role: "tool", kind: "task_outcome" },
          { quote: "recall-only result", role: "tool", kind: "verified_tool_result" },
          { quote: "unpaired-result", role: "tool", kind: "verified_tool_result" },
          { quote: "所有登录测试通过", role: "assistant", kind: "verified_tool_result" },
          { quote: "所有登录测试通过", role: "assistant", kind: "task_outcome" }
        ]
      }) }]
    });
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const session = service.openSession({
      namespace: { source: "codex", profileId: "default", userId: "source-v2" },
      workspacePath: "/project-A"
    });
    const completed = await service.completeTurn("t1", {
      sessionId: session.sessionId, query, answer: "助手报告所有登录测试通过。",
      toolCalls: [
        { id: "read", name: "read_file", input: { path: "/project-A/config.yaml" } },
        { id: "denied", name: "read_file", input: { path: "./relative" } },
        { id: "recall", name: "mcp__memmy__memmy_memory_get", input: { path: "/unrelated/history" } },
        { id: "missing", name: "read_file", output: "unpaired-result" }
      ],
      toolResults: [
        { toolCallId: "denied", error: "file read denied", success: false },
        { toolCallId: "recall", output: "recall-only result" },
        { toolCallId: "read", output: "port: 443" }
      ]
    });
    const stale = rawTurnPayload(db, completed.rawTurnId);
    stale.turn_judge = {
      prompt_version: "turn.judge.v1", status: "pending",
      input: { promptVersion: "turn.judge.v1", messages: [{ role: "user", content: "stale v1 input" }], visible: {} }
    };
    db.db.prepare("UPDATE raw_turns SET message_payload_json = ? WHERE id = ?")
      .run(JSON.stringify(stale), completed.rawTurnId);
    restoreV1PendingObservation(db, completed.l1MemoryId);
    await service.runWorkerOnce(20);

    expect(judgeCalls).toHaveLength(1);
    const messages = judgeCalls[0]!.messages;
    expect(messages[0]!.content).toContain("Source and verification:");
    expect(messages.at(-1)!.content).toContain('Source workspace: "/project-A"');
    expect(messages.at(-1)!.content).toContain('Historical tool targets: ["/project-A/config.yaml"]');
    expect(messages.at(-1)!.content).not.toMatch(/stale v1 input|recall-only result/);
    expect(messages.at(-1)!.content).toContain("unpaired-result");
    const stored = memoryProperties(db, completed.l1MemoryId);
    expect(stored.info).toMatchObject({ evidence_status_scope: "tool_observation_only", policy_eligible: false });
    expect(stored.internal_info).toMatchObject({
      assistant_evidence_status: "unverified", claims: [{ tool_call_id: "read" }, { tool_call_id: "denied" }]
    });
    expect(stored.internal_info.capture_decision).toMatchObject({ prompt_version: "turn.judge.v2", l1_evidence: [
      expect.objectContaining({ quote: "port: 443", source_role: "tool" }),
      expect.objectContaining({ quote: "file read denied", source_role: "tool" }),
      expect.objectContaining({ quote: "所有登录测试通过", source_role: "assistant", kind: "task_outcome" })
    ] });

    await service.runWorkerOnce(20);
    expect(judgeCalls).toHaveLength(1);
    expect(memoryProperties(db, completed.l1MemoryId).internal_info.capture_decision).toEqual(stored.internal_info.capture_decision);
  });

  it.each([true, false])("does not verify call metadata or arguments without an output (turnJudge=%s)", async turnJudge => {
    const { llm } = createTurnJudgeLlm();
    const completeJson = llm.completeJson.bind(llm);
    llm.completeJson = async <T extends Record<string, unknown>>(messages: LlmMessage[], options: LlmCompletionOptions): Promise<T> => {
      if (options.operation !== "capture.summarize") return completeJson(messages, options);
      return {
        relation: null, feedback: null, reason: "check configuration", user: null,
        l1: l1For("核对项目配置", { evidence: [
          { role: "tool", kind: "task_outcome", quote: "Assistant guessed result" },
          { role: "tool", kind: "verified_tool_result", quote: "argument only" }
        ] })
      } as unknown as T;
    };
    const { service, db } = createTestService({ llm, config: turnJudgeConfig(turnJudge) });
    const turn = await service.completeTurn("metadata", {
      sessionId: openSession(service, "metadata").sessionId, query: "核对项目配置", answer: "助手报告已核对配置。",
      toolCalls: [{ id: "a", name: "read_file" }, { id: "b", name: "read_file" }],
      toolResults: [
        { toolCallId: "a", assistantTextBefore: "Assistant guessed result" },
        { toolCallId: "b", function: { arguments: "argument only" } }
      ]
    });
    await service.runWorkerOnce(20);
    const stored = memoryProperties(db, turn.l1MemoryId);
    expect(stored.internal_info.capture_decision).toMatchObject({ status: "accepted", policy_eligible: false, l1_evidence: [] });
    expect(stored.info.evidence_status).toBeUndefined();
  });

  it("drops an unpaired v1 tool observation when accepting the pending summary", async () => {
    const { llm } = createTurnJudgeLlm();
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const turn = await service.completeTurn("unpaired", {
      sessionId: openSession(service, "v1-unpaired").sessionId,
      query: "核对项目配置并记录结果", answer: "助手报告已核对配置。",
      toolCalls: [{ id: "read", name: "read_file" }],
      toolResults: [{ toolCallId: "other", output: "port: 443" }]
    });
    restoreV1PendingObservation(db, turn.l1MemoryId);
    await service.runWorkerOnce(20);
    const stored = memoryProperties(db, turn.l1MemoryId);
    expect(stored.internal_info.capture_decision.status).toBe("accepted");
    expect(stored.internal_info.capture_decision.original_evidence_status).toBeUndefined();
    expect(stored.internal_info.claims).toEqual([]);
    expect(stored.info.evidence_status).toBeUndefined();
  });

  it.each([
    { turnJudge: false, source: "v1" },
    { turnJudge: true, source: "v1" },
    { turnJudge: true, source: "retry" },
    { turnJudge: true, source: "redact" },
    { turnJudge: true, source: "delete" }
  ])("rechecks a pending device claim before forcing L1 ($source, turnJudge=$turnJudge)", async ({ turnJudge, source }) => {
    const { llm } = createTurnJudgeLlm();
    const completeJson = llm.completeJson.bind(llm);
    const calls: LlmMessage[][] = [];
    llm.completeJson = async <T extends Record<string, unknown>>(messages: LlmMessage[], options: LlmCompletionOptions): Promise<T> => {
      if (options.operation !== "capture.summarize") return completeJson(messages, options);
      calls.push(messages);
      return { relation: null, feedback: null, reason: "unpaired", l1: null, user: null } as unknown as T;
    };
    const { service, db } = createTestService({ llm, config: turnJudgeConfig(turnJudge) });
    const turn = await service.completeTurn("old-device", {
      sessionId: openSession(service, "old-device").sessionId,
      query: "我的电脑内存多大？", answer: "无法确定。",
      toolCalls: [{ id: "read", name: "shell" }],
      toolResults: [{ toolCallId: "read", output: "17179869184" }]
    });
    if (source === "redact" || source === "delete") {
      service.redactRawTurn(turn.rawTurnId, { mode: source });
    } else {
      // v1 kept a verified claim even when the result belonged to another call.
      db.db.prepare(`UPDATE memories SET properties_json = json_remove(properties_json,
        '$.internal_info.claims[0].tool_call_id') WHERE id = ?`).run(turn.l1MemoryId);
      const snapshot = source === "retry"
        ? { promptVersion: "turn.judge.v2", mustKeep: true, messages: [{ role: "user", content: "stale request" }], visible: {} }
        : { promptVersion: "turn.judge.v1", mustKeep: true };
      db.db.prepare(`UPDATE raw_turns SET tool_results_json = json_set(tool_results_json, '$[0].toolCallId', 'other'),
        message_payload_json = json_set(message_payload_json, '$.turn_judge.input', json(?))
        WHERE id = ?`).run(JSON.stringify(snapshot), turn.rawTurnId);
    }
    await service.runWorkerOnce(20);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.some(message => message.content.includes("This turn has verified durable tool evidence"))).toBe(false);
    expect(calls[0]!.at(-1)?.content).not.toContain("stale request");
    const stored = memoryProperties(db, turn.l1MemoryId).internal_info;
    expect(stored.capture_decision.status).toBe("rejected");
    expect(stored.capture_decision.original_evidence_status).toBeUndefined();
    expect(stored.claims).toEqual([]);
  });

  it("retains only the output fragments visible after a client cut, even if the input repeats the missing text", async () => {
    const query = "核对工具输出";
    const { llm } = createTurnJudgeLlm({
      [query]: ({ messages, options }) => {
        const sent = messages.map(message => message.role === "user"
          ? { ...message, content: message.content.replace("first hidden last", "first\n[... input truncated ...]\nlast") }
          : message);
        options.onInputPrepared?.(sent);
        return { relation: null, feedback: null, reason: "r", user: null, l1: l1For(query, {
          evidence: ["first", "hidden", "last"].map(quote => ({ quote, role: "tool", kind: "task_outcome" }))
        }) };
      }
    });
    const config = turnJudgeConfig();
    config.algorithm.session = { ...config.algorithm.session, turnJudgeKeepInput: true };
    const { service, db } = createTestService({ llm, config });
    const turn = await service.completeTurn("t1", {
      sessionId: openSession(service, "client-cut").sessionId, query, answer: "已核对。",
      toolCalls: [{ id: "list", name: "list_files", input: { query: "hidden" } }],
      toolResults: [{ toolCallId: "list", output: "first hidden last" }]
    });
    await service.runWorkerOnce(20);
    expect(memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision.l1_evidence)
      .toEqual(["first", "last"].map(quote => ({ quote, source_role: "tool", kind: "task_outcome" })));
    const input = rawTurnPayload(db, turn.rawTurnId).turn_judge.input;
    expect(input.visible.toolResults).toMatchObject([{ callId: "list", text: "first" }, { callId: "list", text: "last" }]);
    expect(input.messages.at(-1).content).not.toContain("first hidden last");
    expect(input.visible.toolText).not.toContain("first hidden last");
  });

  it("keeps exact legacy tool quotes only when the quoted output reaches the model", async () => {
    const { llm } = createTurnJudgeLlm();
    const completeJson = llm.completeJson.bind(llm);
    let trimmed = false;
    llm.completeJson = async <T extends Record<string, unknown>>(messages: LlmMessage[], options: LlmCompletionOptions): Promise<T> => {
      if (!messages[0]?.content.startsWith("Judge L1 and User Memory independently")) {
        return completeJson(messages, options);
      }
      expect(messages.at(-1)!.content).toContain("actual tool output");
      if (trimmed) {
        options.onInputPrepared?.(messages.map(message => message.role === "user"
          ? { ...message, content: message.content.replace("actual tool output", "[... input truncated ...]") } : message));
      }
      return { l1: { title: "Legacy result", summary: "Earlier check required follow-up.", evidence: [
        { quote: "actual tool output", role: "tool", kind: "task_outcome" },
        { quote: "Actual Tool Output", role: "tool", kind: "task_outcome" },
        { quote: "/legacy/argument.txt", role: "tool", kind: "task_outcome" }
      ] }, user: null } as unknown as T;
    };
    const { service, db } = createTestService({ llm, config: turnJudgeConfig(false) });
    const capture = (id: string) => service.completeTurn("t1", {
      sessionId: openSession(service, id).sessionId,
      query: "Inspect the legacy configuration", answer: "I checked the file.",
      toolCalls: [{ id: "read", name: "read_file", input: { path: "/legacy/argument.txt" } }],
      toolResults: [{ toolCallId: "read", output: "actual tool output" }]
    });
    const intactTurn = await capture("legacy-intact");
    await service.runWorkerOnce(20);
    expect(memoryProperties(db, intactTurn.l1MemoryId).internal_info.capture_decision.l1_evidence).toEqual([
      { quote: "actual tool output", source_role: "tool", kind: "task_outcome" }
    ]);

    trimmed = true;
    const trimmedTurn = await capture("legacy-trimmed");
    await service.runWorkerOnce(20);
    expect(memoryProperties(db, trimmedTurn.l1MemoryId).internal_info.capture_decision).toMatchObject({
      status: "accepted", policy_eligible: false, l1_evidence: []
    });
  });

  it.each([
    { quote: "report A.txt", eligible: false },
    { quote: "report  A.txt", eligible: true },
    { quote: "middle.txt", eligible: true },
    { quote: "hidden.txt", eligible: false },
    { quote: "...", eligible: false },
    { quote: "output", eligible: false },
    { quote: "inline context", eligible: false },
    { quote: "read  denied", eligible: true },
    { quote: "read denied", eligible: false }
  ])("checks legacy tool quotes against the visible whitespace in '$quote'", async ({ quote, eligible }) => {
    const { llm } = createTurnJudgeLlm();
    const completeJson = llm.completeJson.bind(llm);
    let prompt = "";
    llm.completeJson = async <T extends Record<string, unknown>>(messages: LlmMessage[], options: LlmCompletionOptions): Promise<T> => {
      if (!messages[0]?.content.startsWith("Judge L1 and User Memory independently")) return completeJson(messages, options);
      prompt = messages.at(-1)!.content;
      return { l1: { title: "Check report", summary: "The report could not be read.",
        evidence: [{ role: "tool", kind: "task_outcome", quote }] }, user: null } as unknown as T;
    };
    const { service, db } = createTestService({ llm, config: turnJudgeConfig(false) });
    const turn = await service.completeTurn("files", {
      sessionId: openSession(service, "legacy-filenames").sessionId,
      query: "Check the report", answer: "I checked the directory.",
      toolCalls: [{ id: "list", name: "list_dir" }, { id: "read", name: "read_file" },
        { id: "inline", name: "read_file", output: "inline context" }],
      toolResults: [
        { toolCallId: "list", output: "report  A.txt\n" + "x".repeat(250) + "middle.txt" + "y".repeat(300) + "hidden.txt" },
        { toolCallId: "read", error: "read  denied" }
      ]
    });
    await service.runWorkerOnce(20);
    expect(prompt).toContain("report  A.txt");
    expect(prompt).toContain("middle.txt");
    expect(prompt).toContain("...; read_file");
    expect(prompt).toContain("inline context");
    expect(prompt).not.toContain("hidden.txt");
    expect(prompt).toContain("read  denied");
    expect(memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision).toMatchObject({
      policy_eligible: eligible,
      l1_evidence: eligible ? [{ quote, source_role: "tool", kind: "task_outcome" }] : []
    });
  });

  it("no longer forces L1 for an ordinary tool result", async () => {
    const { llm, judgeCalls } = createTurnJudgeLlm({
      "看看": [{ relation: null, feedback: null, reason: "r", l1: null, user: null }]
    });
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const session = openSession(service, "turn-judge-tool");
    const turn = (await service.completeTurn("t1", {
      sessionId: session.sessionId,
      query: "看看当前目录",
      answer: "目录里有三个文件。",
      toolCalls: [{ name: "list_dir", input: { path: "." }, output: "a b c", success: true }]
    }));
    await service.runWorkerOnce(20);

    expect(judgeCalls[0]!.messages.filter((message) => message.role === "system")).toHaveLength(2);
    const decision = memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision;
    expect(decision).toMatchObject({ status: "rejected", create_l1: false });
  });

  it.each([
    { name: "system_info", input: {}, output: "MemTotal: 16GB" },
    { name: "shell", input: { command: "sysctl hw.memsize" }, output: "hw.memsize: 17179869184" },
    { name: "shell", input: { command: "sysctl -n hw.memsize" }, output: "17179869184" }
  ])("forces device L1 and retries a missing summary for $output", async ({ name, input, output }) => {
    const { llm, judgeCalls } = createTurnJudgeLlm({
      "我的电脑": [
        { relation: null, feedback: null, reason: "r", l1: null, user: null },
        { relation: null, feedback: null, reason: "r", l1: l1For("我的电脑内存多大？"), user: null }
      ]
    });
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const session = openSession(service, "turn-judge-device-memory");
    const turn = (await service.completeTurn("t1", {
      sessionId: session.sessionId,
      query: "我的电脑内存多大？",
      answer: "你的电脑内存是 16GB。",
      toolCalls: [{ id: "call-1", name, input }],
      toolResults: [{ toolCallId: "call-1", output, success: true }]
    }));
    expect(memoryProperties(db, turn.l1MemoryId).internal_info.claims).toContainEqual(
      expect.objectContaining({ key: "device.total_memory", tool_call_id: "call-1" })
    );
    await service.runWorkerOnce(20);
    const retry = db.db.prepare("SELECT available_at FROM evolution_jobs WHERE job_type='trace_summary' AND target_memory_id=?").get(turn.l1MemoryId) as { available_at: string };
    expect(Date.parse(retry.available_at)).toBeGreaterThan(Date.now());
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.parse(retry.available_at));
    await service.runWorkerOnce(20);

    expect(judgeCalls).toHaveLength(2);
    expect(judgeCalls[0]!.messages.filter((message) => message.role === "system")).toHaveLength(3);
    expect(memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision.status).toBe("accepted");
  });

  it("keeps the device claim without assigning the first of several observations to it", async () => {
    const { llm, judgeCalls } = createTurnJudgeLlm();
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const turn = await service.completeTurn("multiple", {
      sessionId: openSession(service, "device-multiple").sessionId,
      query: "我的电脑内存多大？", answer: "16GB。",
      toolCalls: [{ id: "date", name: "date" }, { id: "ram", name: "system_info" }],
      toolResults: [{ toolCallId: "date", output: "Monday" }, { toolCallId: "ram", output: "17179869184" }]
    });
    const claim = () => memoryProperties(db, turn.l1MemoryId).internal_info.claims[0];
    expect(claim()).toMatchObject({ key: "device.total_memory", evidence_status: "verified" });
    expect(claim().tool_call_id).toBeUndefined();
    await service.runWorkerOnce(20);
    expect(judgeCalls[0]!.messages.filter(message => message.role === "system")).toHaveLength(3);
    expect(memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision.status).toBe("accepted");
    expect(claim().tool_call_id).toBeUndefined();
  });

  it.each([
    { name: "memmy_memory_get", toolCallId: "call-1" },
    { name: "shell", toolCallId: "unrelated" }
  ])("does not force device L1 for $name with result $toolCallId", async ({ name, toolCallId }) => {
    const { llm } = createTurnJudgeLlm({
      "我的电脑": [{ relation: null, feedback: null, reason: "r", l1: null, user: null }]
    });
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const turn = await service.completeTurn("device", {
      sessionId: openSession(service, "device-no-observation").sessionId,
      query: "我的电脑内存多大？", answer: "你的电脑内存是 16GB。",
      toolCalls: [{ id: "call-1", name }], toolResults: [{ toolCallId, output: "MemTotal: 16GB" }]
    });
    await service.runWorkerOnce(20);
    expect(memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision.status).toBe("rejected");
  });

  it("stores quotes aligned to the text the model saw and records what it dropped", async () => {
    const { llm } = createTurnJudgeLlm({
      "以后": [{
        relation: null,
        feedback: null,
        reason: "r",
        l1: l1For("以后每次提交前先跑测试", {
          evidence: [
            { quote: "以后每次提交前…先跑测试", role: "user", kind: "user_directive" },
            { quote: "原文里没有", role: "user", kind: "decision" }
          ]
        }),
        user: { action: "create", evidence: [{ quote: "每次提交前 先跑测试", type: "User Preference" }], target: "", replacement: "" }
      }]
    });
    const { service, db } = createTestService({ llm, config: turnJudgeConfig() });
    const session = openSession(service, "turn-judge-quotes");
    const turn = (await service.completeTurn("t1", { sessionId: session.sessionId, query: "以后每次提交前先跑测试", answer: "好的，记住了。" }));
    await service.runWorkerOnce(20);

    const decision = memoryProperties(db, turn.l1MemoryId).internal_info.capture_decision;
    expect(decision.l1_evidence).toEqual([{ quote: "以后每次提交前先跑测试", source_role: "user", kind: "user_directive" }]);
    expect(decision.user_memory_evidence).toEqual([{ quote: "每次提交前先跑测试", type: "User Preference" }]);
    expect(decision.turn_judge.dropped_quotes).toEqual({ l1: 1, user: 0 });
    expect(decision.policy_eligible).toBe(true);
  });
});
