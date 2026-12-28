import { assignedEpisodeId, settleCaptureAssignments } from "../../fixtures/memory-service-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  insertActivePolicyMemory,
  insertActiveSkillMemoryForTest,
  insertWorldModelMemoryForTest,
  upsertMemoryVectorForTest
} from "../../fixtures/evolution-fixture.js";
import {
  createBatchReflectionLlm,
  createCapturingEmbedder,
  configWithMemoryGates,
  createMemoryServiceFixture,
  runWorkerRounds
} from "../../fixtures/memory-service-fixture.js";

const {
  cleanup,
  createTestMemoryService,
  createTestService
} = createMemoryServiceFixture();

afterEach(cleanup);

describe("MemoryService / retrieval / injected context", () => {
  it("recalls only recent, explicitly tagged SideDive preferences, even before indexing", async () => {
    const { service } = createTestService();
    const request = {
      adapterId: "SideDive", purpose: "preferences" as const, recordEvent: false,
      query: "How do I usually work?", verbose: true
    };
    const preference = ["SideDive-preference", "spoken_summary"];
    let index = 0;
    const add = (text: string, tags = preference, source = "SideDive") => service.addMemory({
      source, adapterId: source, tags, layer: "L1", turnId: "voice-" + (++index),
      createdAt: new Date(Date.UTC(2026, 10, 1, 10, index)).toISOString(),
      content: "## user\n" + text
    });
    expect((await service.search(request)).hits).toHaveLength(0);
    add("Old preference");
    const previous = add("Remember that I prefer prose.", ["sky-dive-preference"], "sky-dive");
    const latest = add("Remember to use my initials by default.");
    add("This time only", ["spoken_summary"]);
    add("Wrong preference tag", ["sky-dive-preference"]);
    add("Not from this adapter", [...preference, "SideDive"], "different-source");
    const recalled = await service.search(request);
    expect(recalled.status).toContain("preferences:explicit");
    expect(recalled.hits.map(row => row.id)).toEqual([latest.id, previous.id]);
    expect(recalled.hits[0]?.snippet).toBe("Remember to use my initials by default.");
    expect(recalled.sourceMemoryIds).toContain(latest.id);
    expect(service.apiLogs({ tools: ["memory_search"], limit: 1 }).logs).toHaveLength(0);
    for (const different of [
      { ...request, purpose: undefined }, { ...request, adapterId: "other" },
      { ...request, tags: ["other"] }, { ...request, layers: ["L2" as const] }
    ]) expect((await service.search(different)).status).not.toContain("preferences:explicit");
    expect((await service.search({ ...request, limit: 1 })).hits.map(h => h.id)).toEqual([latest.id]);
    expect((await service.search({ ...request, contextBudget: 0 })).sourceMemoryIds).toHaveLength(0);
    service.deleteMemory(latest.id);
    expect((await service.search(request)).hits[0]?.id).toBe(previous.id);
  });

  it("keeps the disable-search gate in force for tagged preferences", async () => {
    const { service } = createTestService({ config: configWithMemoryGates({ enableMemorySearch: false }) });
    service.addMemory({
      adapterId: "SideDive", source: "SideDive", layer: "L1", tags: ["SideDive-preference"],
      content: "## user\nRemember my default writing style."
    });
    const result = await service.search({
      adapterId: "SideDive", purpose: "preferences", query: "My preferences", recordEvent: false
    });
    expect(result.status).toContain("memory_search:disabled");
    expect(result.hits).toEqual([]);
  });

  it("injects only the latest complete Memmy first report for bilingual handoff queries", async () => {
    const { db, service } = createTestService();
    const namespace = {
      source: "hermes",
      profileId: "jiang",
      userId: "user-first-report-handoff"
    };
    const session = service.openSession({ namespace });
    const addFirstReport = (input: {
      requestId: string;
      createdAt: string;
      userText: string;
      report: string;
    }) => service.addMemory({
      namespace,
      adapterId: "agent-source:memmy-onboarding",
      requestId: input.requestId,
      layer: "L1",
      source: "memmy-onboarding",
      tags: [
        "agent-source",
        "memmy",
        "memmy-first-report",
        "first-encounter-report",
        "onboarding-report",
        "continue-from-first-report"
      ],
      title: "Memmy 初见报告 / First Encounter Report",
      turnId: `first-report:${input.requestId}`,
      content: [
        `## user\n\n${input.userText}`,
        `## assistant\n\n${input.report}`
      ].join("\n\n"),
      createdAt: input.createdAt,
      deferProcessing: true
    });
    const oldReport = addFirstReport({
      requestId: "old",
      createdAt: "2026-08-04T10:00:00.000Z",
      userText: "OLD_SCANNED_TRANSCRIPT",
      report: "STALE_FIRST_REPORT"
    });
    const fullReport = [
      "The latest Memmy first report.",
      "Confirmed implementation details. ".repeat(45),
      "FINAL_NEXT_STEP_MARKER"
    ].join("\n");
    const latestReport = addFirstReport({
      requestId: "latest",
      createdAt: "2026-08-05T10:00:00.000Z",
      userText: `语言：中文\nSCANNED_TRANSCRIPT_MUST_NOT_BE_INJECTED ${"history ".repeat(2_000)}`,
      report: fullReport
    });
    service.addMemory({
      namespace,
      adapterId: "agent-source:codex",
      requestId: "related-but-unrelated-memory",
      layer: "L1",
      source: "codex",
      tags: ["agent-source", "memmy", "onboarding-report"],
      title: "Related onboarding history",
      turnId: "codex:related:0",
      content: [
        "## user\n\nPlease continue the Memmy onboarding report.",
        "## assistant\n\nUNRELATED_MEMORY_MUST_NOT_BE_INJECTED"
      ].join("\n\n"),
      createdAt: "2026-08-05T11:00:00.000Z",
      deferProcessing: true
    });

    for (const query of [
      "请接着我刚才在 Memmy 里的初见报告继续聊天。先告诉我我们已经确定了什么，再给出一个最合适的下一步。",
      "Please continue from the first report I just had in Memmy. First tell me what we already decided, then give me the single best next step."
    ]) {
      const recall = await service.search({
        sessionId: session.sessionId,
        query,
        layers: ["Skill", "L2", "L1", "L3"],
        limit: 10,
        includeInjectedContext: true
      });

      expect(recall.hits.map((hit) => hit.id)).toEqual([latestReport.id]);
      expect(recall.candidateMemoryIds).toEqual([latestReport.id]);
      expect(recall.sourceMemoryIds).toEqual([latestReport.id]);
      expect(recall.status).toContain("first_report_handoff:latest_only");
      expect(recall.injectedContext.markdown).toContain("FINAL_NEXT_STEP_MARKER");
      expect(recall.injectedContext.markdown).toContain(`id \`${latestReport.id}\``);
      expect(recall.injectedContext.markdown).toContain("memmy_memory_get(id)");
      expect(recall.injectedContext.markdown).not.toContain("...[truncated]");
      expect(recall.injectedContext.markdown).not.toContain("SCANNED_TRANSCRIPT_MUST_NOT_BE_INJECTED");
      expect(recall.injectedContext.markdown).not.toContain("UNRELATED_MEMORY_MUST_NOT_BE_INJECTED");
      expect(recall.injectedContext.markdown).not.toContain("STALE_FIRST_REPORT");

      const searchLog = service.apiLogs({ tools: ["memory_search"], limit: 1 }).logs[0];
      const searchOutput = JSON.parse(searchLog?.outputJson ?? "{}") as {
        candidates?: Array<{ refId?: string; content?: string }>;
      };
      expect(searchOutput.candidates).toEqual([
        expect.objectContaining({
          refId: latestReport.id,
          content: expect.stringContaining("用户请求：")
        })
      ]);
      expect(searchOutput.candidates?.[0]?.content).toContain("SCANNED_TRANSCRIPT_MUST_NOT_BE_INJECTED");
      expect(searchOutput.candidates?.[0]?.content).toContain("助手回复：");
      expect(searchOutput.candidates?.[0]?.content).not.toContain("User query");
      expect(searchOutput.candidates?.[0]?.content).not.toContain("Assistant response");
      expect(searchOutput.candidates?.[0]?.content).toContain("FINAL_NEXT_STEP_MARKER");
      expect(searchOutput.candidates?.[0]?.content).not.toContain("...[truncated]");
    }
    expect(oldReport.id).not.toBe(latestReport.id);
    db.close();
  });

  it("injects repository repair protocol on turn start even without memory hits", async () => {
    const { db } = createTestService();
    const service = createTestMemoryService({
      db,
      mode: "dev",
      config: configWithMemoryGates({
        enableMemoryAdd: false,
        enableMemorySearch: true
      })
    });
    const namespace = {
      source: "codex",
      profileId: "jiang",
      userId: "user-repair-protocol-no-hits"
    };
    const prompt = [
      "COMMAND_WRAPPER run \"cd /tmp/repo && ...\"",
      "You need to fix a bug in the example repository.",
      "",
      "## Issue Description",
      "SQLite PRAGMA introspection fails for a table named select because the reserved keyword identifier is not quoted.",
      "",
      "## Hints",
      "Inspect backend metadata SQL and patch the source."
    ].join("\n");

    const start = await service.startTurn({
      namespace,
      sessionId: "repair-protocol-session",
      turnId: "repair-protocol-turn",
      query: prompt
    });

    expect(start.hits).toEqual([]);
    expect(start.sourceMemoryIds).toEqual([]);
    expect(start.injectedContext.markdown).toContain("# Current task protocol and recalled memories");
    expect(start.injectedContext.markdown).toContain("Repository repair task protocol");
    expect(start.injectedContext.markdown).toContain("backend identifier quoting boundary");
    expect(start.status).toContain("memory_add:disabled:no_turn_write");
    db.close();
  });

  it("keeps repository repair protocol when memory search is disabled", async () => {
    const { db } = createTestService();
    const service = createTestMemoryService({
      db,
      mode: "dev",
      config: configWithMemoryGates({
        enableMemoryAdd: false,
        enableMemorySearch: false
      })
    });
    const namespace = {
      source: "codex",
      profileId: "jiang",
      userId: "user-repair-protocol-search-disabled"
    };
    const prompt = [
      "COMMAND_WRAPPER run \"cd /tmp/repo && ...\"",
      "You need to fix a bug in the example repository.",
      "",
      "## Issue Description",
      "A lookup filter subquery returns too many columns because annotations leak into the select list projection.",
      "",
      "## Hints",
      "Inspect the relationship lookup and projection reset."
    ].join("\n");

    const start = await service.startTurn({
      namespace,
      sessionId: "repair-protocol-search-disabled-session",
      turnId: "repair-protocol-search-disabled-turn",
      query: prompt
    });

    expect(start.hits).toEqual([]);
    expect(start.sourceMemoryIds).toEqual([]);
    expect(start.injectedContext.markdown).toContain("Repository repair task protocol");
    expect(start.injectedContext.markdown).toContain("single-column subquery projection");
    expect(start.status).toContain("memory_search:disabled");
    db.close();
  });

  it("renders injected recall packets with plugin-style sections and tool hints", async () => {
    const { db, service } = createTestService();
    const namespace = {
      source: "codex",
      profileId: "jiang",
      userId: "user-injected-packet"
    };
    const session = service.openSession({ namespace });
    (await service.completeTurn("turn-injected-packet", {
      sessionId: session.sessionId,
      query: "Use the sqlite migration checklist and preserve local memory service state.",
      answer: "Applied the sqlite migration checklist and verified the local memory service state."
    }));
    await service.runWorkerOnce(20);
    insertActiveSkillMemoryForTest(db, {
      id: "skill_injected_packet",
      userId: namespace.userId,
      sessionId: session.sessionId,
      agentId: namespace.source,
      appId: "memmy-test",
      profileId: namespace.profileId
    });
    insertWorldModelMemoryForTest(db, {
      id: "world_injected_packet",
      userId: namespace.userId,
      sessionId: session.sessionId,
      agentId: namespace.source,
      appId: "memmy-test",
      profileId: namespace.profileId,
      memoryKey: "world:sqlite_migration",
      domainKey: "sqlite|migration",
      domainTags: ["sqlite", "migration"],
      policyIds: []
    });

    const recall = await service.search({
      sessionId: session.sessionId,
      query: "sqlite migration checklist world model neutral reward skill",
      layers: ["Skill", "L1", "L3"],
      limit: 8,
      includeInjectedContext: true
    });

    expect(recall.hits.some((hit) => hit.memoryLayer === "Skill")).toBe(true);
    expect(recall.hits.some((hit) => hit.memoryLayer === "L1")).toBe(true);
    expect(recall.hits.some((hit) => hit.memoryLayer === "L3")).toBe(true);
    expect(recall.injectedContext.markdown).not.toContain("# Memory context");
    expect(recall.injectedContext.markdown).toContain("# Recalled historical evidence");
    expect(recall.injectedContext.markdown).toContain("paraphrase, negation, comparison, chronology, or concise synthesis");
    expect(recall.injectedContext.markdown).toContain("the user's question alone is not support");
    expect(recall.injectedContext.markdown).toContain("do not invent a missing value");
    expect(recall.injectedContext.markdown).toContain("## Skill Memories");
    expect(recall.injectedContext.markdown).toContain("id: skill_injected_packet");
    expect(recall.injectedContext.markdown).toContain("## L1 Trace Memories");
    expect(recall.injectedContext.markdown).toContain("Historical user statement:\n   Use the sqlite migration checklist");
    expect(recall.injectedContext.markdown).toContain("Historical assistant response:\n   Applied the sqlite migration checklist");
    expect(recall.injectedContext.markdown).toContain("## L3 Environment Knowledge");
    expect(recall.injectedContext.markdown).not.toContain("kind=\"world_model\"");
    expect(recall.injectedContext.markdown).not.toContain("memmy_memory_get(id=\"skill_injected_packet\")");
    expect(recall.injectedContext.markdown).not.toContain("[user]");
    expect(recall.injectedContext.markdown).not.toContain("[assistant]");
    expect(recall.injectedContext.markdown).toContain("## Follow-up memory tools");
    expect(recall.injectedContext.markdown).toContain("memmy_memory_get(id)");
    expect(recall.injectedContext.markdown).toContain("memmy_memory_search(query)");
    expect(recall.injectedContext.markdown.indexOf("## L1 Trace Memories")).toBeLessThan(
      recall.injectedContext.markdown.indexOf("## L3 Environment Knowledge")
    );
    expect(recall.injectedContext.markdown.indexOf("## L3 Environment Knowledge")).toBeLessThan(
      recall.injectedContext.markdown.indexOf("## Skill Memories")
    );

    const latestSearchLog = service.apiLogs({ tools: ["memory_search"], limit: 1 }).logs[0];
    const logInput = JSON.parse(latestSearchLog!.inputJson) as { sessionId?: string; sourceAgent?: string };
    const output = JSON.parse(latestSearchLog!.outputJson) as {
      candidates: Array<{ refId?: string; content?: string }>;
    };
    expect(logInput.sessionId).toBe(session.sessionId);
    expect(logInput.sourceAgent).toBeUndefined();
    expect(latestSearchLog?.sourceAgent).toBe("codex");
    const traceCandidate = output.candidates.find((candidate) =>
      candidate.content?.includes("Use the sqlite migration checklist")
    );
    expect(traceCandidate?.content).toContain("Historical user statement:");
    expect(traceCandidate?.content).toContain("Historical assistant response:");
    expect(traceCandidate?.content).not.toContain("[assistant]");
    db.close();
  });

  it("renders similar past tasks with the unified episode get hint", async () => {
    const { db, service } = createTestService({
      llm: createBatchReflectionLlm([], "sqlite migration pytest failed because migration table was missing")
    });
    const namespace = {
      source: "codex",
      profileId: "jiang",
      userId: "user-episode-get-hint"
    };
    const session = service.openSession({ namespace });
    const first = (await service.completeTurn("turn-episode-get-hint-a", {
      sessionId: session.sessionId,
      query: "sqlite migration pytest failed because migration table was missing",
      answer: "inspected the migration output and fixed the sqlite migration path"
    }));
    await settleCaptureAssignments(service);
    (await service.completeTurn("turn-episode-get-hint-b", {
      sessionId: session.sessionId,
      episodeId: assignedEpisodeId(service, first),
      query: "rerun the focused sqlite migration pytest after the fix",
      answer: "reran the focused pytest and verified the migration state"
    }));
    service.closeSession(session.sessionId);
    await service.runWorkerOnce(20);
    await service.runWorkerOnce(20);
    await service.runWorkerOnce(20);
    await service.runWorkerOnce(20);

    const recall = await service.search({
      sessionId: session.sessionId,
      query: "sqlite migration pytest failed need rerun fix",
      layers: ["L1"],
      limit: 8,
      includeInjectedContext: true
    });

    expect(recall.hits).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: assignedEpisodeId(service, first),
        source: "episode",
        memoryLayer: "L1"
      })
    ]));
    expect(recall.injectedContext.markdown).not.toContain("## L1 Trace Memories");
    expect(recall.injectedContext.markdown).toContain("## Similar Past Episodes");
    expect(recall.injectedContext.markdown).toContain(`id: ${assignedEpisodeId(service, first)}`);
    expect(recall.injectedContext.markdown).toContain("step 1");
    expect(recall.injectedContext.markdown).not.toContain(`memmy_memory_get(id="${first.l1MemoryId}")`);
    expect(recall.injectedContext.markdown).not.toContain("trace_id:");
    expect(recall.injectedContext.markdown).toContain("If details are needed, use `memmy_memory_get(id)`");
    db.close();
  });

  it("suppresses isolated skill injection for standalone math final-answer tasks", async () => {
    const { db, service } = createTestService();
    const namespace = {
      source: "codex",
      profileId: "jiang",
      userId: "user-standalone-math-skill"
    };
    const session = service.openSession({ namespace });
    insertActiveSkillMemoryForTest(db, {
      id: "skill_isolated_math",
      userId: namespace.userId,
      sessionId: session.sessionId,
      agentId: namespace.source,
      profileId: namespace.profileId,
      tags: ["skill", "math", "algebra"],
      name: "algebra olympiad method",
      invocationGuide: "Use this algebra method to compute a final boxed answer for prior olympiad tasks."
    });

    const recall = await service.search({
      sessionId: session.sessionId,
      query: "Solve the following math competition problem. Find the algebra value and give the final answer in \\boxed{...}.",
      layers: ["Skill"],
      limit: 4,
      includeInjectedContext: true
    });

    expect(recall.hits.some((hit) => hit.memoryLayer === "Skill")).toBe(true);
    expect(recall.injectedContext.markdown).toContain("Standalone math task guardrails");
    expect(recall.injectedContext.markdown).not.toContain("Candidate method memories");
    expect(recall.injectedContext.markdown).not.toContain("skill_isolated_math");
    db.close();
  });

  it("renders multiple standalone math skills as advisory methods without get-call hints", async () => {
    const { db, service } = createTestService();
    const namespace = {
      source: "codex",
      profileId: "jiang",
      userId: "user-standalone-math-methods"
    };
    const session = service.openSession({ namespace });
    insertActiveSkillMemoryForTest(db, {
      id: "skill_math_method_a",
      userId: namespace.userId,
      sessionId: session.sessionId,
      agentId: namespace.source,
      profileId: namespace.profileId,
      tags: ["skill", "math", "algebra"],
      name: "algebra invariant method",
      invocationGuide: "Use algebra invariants as a candidate method for competition problems."
    });
    insertActiveSkillMemoryForTest(db, {
      id: "skill_math_method_b",
      userId: namespace.userId,
      sessionId: session.sessionId,
      agentId: namespace.source,
      profileId: namespace.profileId,
      tags: ["skill", "math", "number_theory"],
      name: "modular arithmetic method",
      invocationGuide: "Use modular arithmetic as a candidate method for olympiad final-answer problems."
    });

    const recall = await service.search({
      sessionId: session.sessionId,
      query: "Solve this math olympiad algebra problem and give the final answer in \\boxed{...}.",
      layers: ["Skill"],
      limit: 4,
      includeInjectedContext: true
    });

    expect(recall.injectedContext.markdown).toContain("## Candidate method memories");
    expect(recall.injectedContext.markdown).not.toContain("algebra invariant method");
    expect(recall.injectedContext.markdown).toContain("modular arithmetic method");
    expect(recall.injectedContext.markdown).not.toContain("memmy_memory_get(id=\"skill_math_method_");
    db.close();
  });

  it("records turn.start recall context and search log", async () => {
    const { db, service } = createTestService();
    const seedSession = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "user-prepare-recall-budget",
        sessionKey: "seed-recall-budget"
      }
    });
    for (const suffix of ["alpha", "beta", "gamma"]) {
      (await service.completeTurn(`turn-budget-seed-${suffix}`, {
        sessionId: seedSession.sessionId,
        episodeId: `episode-budget-seed-${suffix}`,
        query: `sqlite budget migration ${suffix}`,
        answer: `Remember sqlite budget migration ${suffix} with a deliberately long explanation ${"detail ".repeat(80)}`
      }));
    }
    await runWorkerRounds(service, 2, 50);
    const activeSession = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "user-prepare-recall-budget",
        sessionKey: "active-recall-budget"
      }
    });

    const prepared = await service.startTurn({ turnId: "turn-budget-prepare",
      sessionId: activeSession.sessionId,
      query: "fix sqlite budget migration",
      contextBudget: 5
    });

    expect(prepared.hits.length).toBeGreaterThan(1);
    expect(prepared.sourceMemoryIds).toEqual([]);
    expect(prepared.injectedContext.markdown).toBe("");
    expect(prepared.droppedDueToBudget.length).toBeGreaterThan(0);
    expect(prepared.droppedDueToBudget.every(item => item.reason === "token_budget")).toBe(true);

    expect(db.db.prepare(
      `SELECT turn_id, json_extract(request_json, '$.retrievalMode') AS retrieval_mode
       FROM recall_events
       WHERE id = ?`
    ).get(prepared.searchEventId)).toEqual({
      turn_id: "turn-budget-prepare",
      retrieval_mode: "turn_start"
    });
    expect(db.db.prepare(
      `SELECT tool_name, json_extract(input_json, '$.retrievalMode') AS retrieval_mode
       FROM api_logs
       WHERE tool_name = 'memory_search'
       ORDER BY id DESC
       LIMIT 1`
    ).get()).toEqual({
      tool_name: "memory_search",
      retrieval_mode: "turn_start"
    });

    const completed = (await service.completeTurn("turn-budget-prepare", {
      sessionId: activeSession.sessionId,
      query: "fix sqlite budget migration",
      answer: "The sqlite budget migration is fixed."
    }));
    expect(prepared).not.toHaveProperty("episodeId");
    expect(assignedEpisodeId(service, completed)).toMatch(/^episode_/u);
    const rawTurn = db.db.prepare(
      "SELECT source_memory_ids_json, message_payload_json FROM raw_turns WHERE id = ?"
    ).get(completed.rawTurnId) as {
      source_memory_ids_json: string;
      message_payload_json: string;
    };
    expect(JSON.parse(rawTurn.source_memory_ids_json)).toEqual(prepared.sourceMemoryIds);
    expect(JSON.parse(rawTurn.message_payload_json)).toMatchObject({
      turn_start: {
        contextPacketId: prepared.contextPacketId,
        searchEventId: prepared.searchEventId,
        sourceMemoryIds: prepared.sourceMemoryIds
      }
    });

    db.close();
  });

  it("includes decision guidance sources in injected recall source ids", async () => {
    const { db, service } = createTestService();
    const namespace = {
      source: "codex",
      profileId: "jiang",
      userId: "user-guidance-source"
    };
    const session = service.openSession({ namespace });
    const complete = (await service.completeTurn("turn-guidance-source", {
      sessionId: session.sessionId,
      query: "visible alpha trace source",
      answer: "visible alpha trace result"
    }));
    await service.runWorkerOnce(20);
    const at = new Date().toISOString();
    const policyId = "policy_guidance_source";
    db.db.prepare(
      `INSERT INTO memories (
        id, timeline, user_id, conversation_id, session_id, agent_id, app_id,
        memory_type, status, visibility, memory_key, memory_value,
        tags_json, info_json, properties_json, memory_layer, content_hash,
        version, created_at, updated_at, deleted_at
      ) VALUES (
        @id, @timeline, @userId, @conversationId, @sessionId, @agentId, @appId,
        @memoryType, @status, @visibility, @memoryKey, @memoryValue,
        @tagsJson, @infoJson, @propertiesJson, @memoryLayer, @contentHash,
        1, @createdAt, @updatedAt, NULL
      )`
    ).run({
      id: policyId,
      timeline: at,
      userId: namespace.userId,
      conversationId: null,
      sessionId: session.sessionId,
      agentId: namespace.source,
      appId: null,
      memoryType: "LongTermMemory",
      status: "activated",
      visibility: "private",
      memoryKey: "policy:orthogonal",
      memoryValue: "Orthogonal banana cleanup policy.",
      tagsJson: JSON.stringify(["policy"]),
      infoJson: JSON.stringify({ profile_id: namespace.profileId }),
      propertiesJson: JSON.stringify({
        memory_type: "LongTermMemory",
        status: "activated",
        tags: ["policy"],
        info: { profile_id: namespace.profileId },
        internal_info: {
          memory_layer: "L2",
          memory_kind: "policy",
          schema_version: 1,
          policy: {
            title: "Orthogonal banana cleanup",
            trigger: "banana cleanup",
            procedure: "Keep this policy out of direct lexical recall.",
            verification: "Only inject as decision guidance when linked trace is visible.",
            boundary: "source id attribution",
            support: 1,
            gain: 0.1,
            policy_confidence: 0.8,
            status: "active",
            source_trace_ids: [complete.l1MemoryId],
            source_episode_ids: [assignedEpisodeId(service, complete)],
            decision_guidance: {
              preference: ["prefer linked policy guidance when the visible trace is recalled"],
              anti_pattern: ["avoid dropping guidance source ids from injected recall packets"]
            }
          }
        }
      }),
      memoryLayer: "L2",
      contentHash: "policy-guidance-source",
      createdAt: at,
      updatedAt: at
    });
    upsertMemoryVectorForTest(db, policyId, "vec", [1, 0, 0]);

    const recall = await service.search({
      sessionId: session.sessionId,
      query: "visible alpha trace source",
      layers: ["L1", "L2"],
      includeInjectedContext: true
    });
    const guidance = recall.injectedContext.sections.find((section) => section.id === "decision-guidance");
    expect(guidance?.memoryIds).toContain(policyId);
    expect(recall.sourceMemoryIds).toEqual(expect.arrayContaining(guidance!.memoryIds));
    const recallRow = db.db.prepare(
      `SELECT injected_memory_ids_json
       FROM recall_events
       WHERE id = ?`
    ).get(recall.searchEventId) as { injected_memory_ids_json: string };
    expect(JSON.parse(recallRow.injected_memory_ids_json)).toEqual(expect.arrayContaining([policyId]));

    db.close();
  });

  it("orders and caps decision guidance like the plugin collector", async () => {
    const { db, service } = createTestService();
    const namespace = {
      source: "codex",
      profileId: "jiang",
      userId: "user-guidance-ranking"
    };
    const session = service.openSession({ namespace });
    const complete = (await service.completeTurn("turn-guidance-ranking", {
      sessionId: session.sessionId,
      query: "visible guidance ranking trace",
      answer: "visible guidance ranking result"
    }));

    const base = {
      userId: namespace.userId,
      sessionId: session.sessionId,
      agentId: namespace.source,
      appId: "memmy-test",
      profileId: namespace.profileId,
      sourceTraceId: complete.l1MemoryId,
      sourceEpisodeId: assignedEpisodeId(service, complete)
    };
    insertActivePolicyMemory(db, {
      ...base,
      id: "policy_guidance_a",
      decisionGuidance: {
        preference: ["shared guidance", "zeta single"],
        anti_pattern: ["shared avoid"]
      }
    });
    insertActivePolicyMemory(db, {
      ...base,
      id: "policy_guidance_b",
      decisionGuidance: {
        preference: ["shared guidance", "alpha single"],
        anti_pattern: ["shared avoid", "beta avoid"]
      }
    });
    insertActivePolicyMemory(db, {
      ...base,
      id: "policy_guidance_c",
      decisionGuidance: {
        preference: ["shared guidance", "beta single"],
        anti_pattern: ["gamma avoid"]
      }
    });
    insertActivePolicyMemory(db, {
      ...base,
      id: "policy_guidance_d",
      decisionGuidance: {
        preference: ["delta single"],
        anti_pattern: ["alpha avoid"]
      }
    });

    const recall = await service.search({
      sessionId: session.sessionId,
      query: "visible guidance ranking trace",
      layers: ["L1", "L2"],
      includeInjectedContext: true
    });

    const guidance = recall.injectedContext.sections.find((section) => section.id === "decision-guidance");
    const lines = guidance?.content.split("\n") ?? [];
    expect(lines).toContain("## Decision guidance (distilled from past similar situations)");
    const preferIndex = lines.indexOf("**Prefer**");
    const avoidIndex = lines.indexOf("**Avoid**");
    expect(lines.slice(preferIndex + 1, avoidIndex).filter((line) => line.trim().match(/^\d+\./))).toEqual([
      "  1. shared guidance",
      "  2. alpha single",
      "  3. beta single"
    ]);
    expect(lines.slice(avoidIndex + 1).filter((line) => line.trim().match(/^\d+\./))).toEqual([
      "  1. shared avoid",
      "  2. alpha avoid",
      "  3. beta avoid"
    ]);
    expect(guidance?.memoryIds).toEqual(expect.arrayContaining([
      "policy_guidance_a",
      "policy_guidance_b",
      "policy_guidance_c",
      "policy_guidance_d"
    ]));

    db.close();
  });

  it.each([false, true])("accounts for legacy skill advice sources (failure=%s)", async (failure) => {
    const { db, service } = createTestService();
    const namespace = {
      source: "codex",
      profileId: "jiang",
      userId: "user-legacy-skill-guidance"
    };
    const session = service.openSession({ namespace });
    const at = new Date().toISOString();
    const policyId = "policy_legacy_skill_guidance";
    const skillId = "skill_legacy_guidance";

    db.db.prepare(
      `INSERT INTO memories (
        id, timeline, user_id, conversation_id, session_id, agent_id, app_id,
        memory_type, status, visibility, memory_key, memory_value,
        tags_json, info_json, properties_json, memory_layer, content_hash,
        version, created_at, updated_at, deleted_at
      ) VALUES (
        @id, @timeline, @userId, NULL, @sessionId, @agentId, NULL,
        'LongTermMemory', 'activated', 'private', @memoryKey, @memoryValue,
        @tagsJson, @infoJson, @propertiesJson, 'L2', @contentHash,
        1, @createdAt, @updatedAt, NULL
      )`
    ).run({
      id: policyId,
      timeline: at,
      userId: namespace.userId,
      sessionId: session.sessionId,
      agentId: namespace.source,
      memoryKey: "policy:legacy_skill_source",
      memoryValue: "Orthogonal source policy text that should not directly match the recall query.",
      tagsJson: JSON.stringify(["policy"]),
      infoJson: JSON.stringify({ profile_id: namespace.profileId }),
      propertiesJson: JSON.stringify({
        memory_type: "LongTermMemory",
        status: "activated",
        tags: ["policy"],
        info: { profile_id: namespace.profileId },
        internal_info: {
          memory_layer: "L2",
          memory_kind: "policy",
          schema_version: 1,
          policy: {
            title: "Legacy skill source policy",
            ...(failure ? { experience_type: "failure_avoidance", evidence_polarity: "negative" } : {}),
            trigger: "orthogonal source trigger",
            procedure: "Use only as source guidance for a legacy skill.",
            verification: "The guidance source is included in recall source ids.",
            boundary: "legacy skill fallback",
            support: 1,
            gain: 0.3,
            policy_confidence: 0.8,
            status: "active",
            source_trace_ids: [],
            source_episode_ids: [],
            decision_guidance: {
              preference: ["prefer source policy guidance for legacy skills"],
              anti_pattern: ["avoid dropping legacy skill source guidance"]
            }
          }
        }
      }),
      contentHash: "policy-legacy-skill-guidance",
      createdAt: at,
      updatedAt: at
    });
    upsertMemoryVectorForTest(db, policyId, "vec", [0, 1, 0]);

    db.db.prepare(
      `INSERT INTO memories (
        id, timeline, user_id, conversation_id, session_id, agent_id, app_id,
        memory_type, status, visibility, memory_key, memory_value,
        tags_json, info_json, properties_json, memory_layer, content_hash,
        version, created_at, updated_at, deleted_at
      ) VALUES (
        @id, @timeline, @userId, NULL, @sessionId, @agentId, NULL,
        'SkillMemory', 'activated', 'private', @memoryKey, @memoryValue,
        @tagsJson, @infoJson, @propertiesJson, 'Skill', @contentHash,
        1, @createdAt, @updatedAt, NULL
      )`
    ).run({
      id: skillId,
      timeline: at,
      userId: namespace.userId,
      sessionId: session.sessionId,
      agentId: namespace.source,
      memoryKey: "skill:legacy_widget_fallback",
      memoryValue: "Legacy widget fallback skill guide",
      tagsJson: JSON.stringify(["skill", "widget"]),
      infoJson: JSON.stringify({
        profile_id: namespace.profileId,
        source_memory_ids: [policyId]
      }),
      propertiesJson: JSON.stringify({
        memory_type: "SkillMemory",
        status: "activated",
        tags: ["skill", "widget"],
        info: {
          profile_id: namespace.profileId,
          source_memory_ids: [policyId]
        },
        internal_info: {
          memory_layer: "Skill",
          memory_kind: "skill",
          schema_version: 1,
          source_memory_ids: [policyId],
          source_policy_ids: [policyId],
          name: "legacy_widget_fallback",
          invocation_guide: "Legacy widget fallback skill guide",
          procedure_json: { summary: "Legacy skill has no embedded decision guidance." },
          eta: 0.8,
          support: 1,
          gain: 0.3,
          skill: {
            name: "legacy_widget_fallback",
            eta: 0.8,
            status: "active",
            support: 1,
            gain: 0.3,
            source_policy_ids: [policyId],
            source_world_model_ids: [],
            evidence_anchor_ids: [],
            invocation_guide: "Legacy widget fallback skill guide",
            procedure_json: { summary: "Legacy skill has no embedded decision guidance." },
            trials_attempted: 1,
            trials_passed: 1,
            success_rate: 1,
            beta_posterior: { alpha: 2, beta: 1, mean: 2 / 3 }
          }
        }
      }),
      contentHash: "skill-legacy-guidance",
      createdAt: at,
      updatedAt: at
    });
    upsertMemoryVectorForTest(db, skillId, "vec", [1, 0, 0]);

    const recall = await service.search({
      sessionId: session.sessionId,
      query: "legacy widget fallback skill guide",
      layers: ["Skill", "L2"],
      includeInjectedContext: true
    });

    expect(recall.hits.map((hit) => hit.id)).toContain(skillId);
    const guidance = recall.injectedContext.sections.find((section) => section.id === (failure ? "failure-avoidance" : "decision-guidance"));
    expect(guidance?.content).toContain("prefer source policy guidance for legacy skills");
    expect(guidance?.memoryIds).toContain(policyId);
    expect(recall.sourceMemoryIds).toEqual(expect.arrayContaining([skillId, policyId]));
    const recallRow = db.db.prepare(
      `SELECT injected_memory_ids_json
       FROM recall_events
       WHERE id = ?`
    ).get(recall.searchEventId) as { injected_memory_ids_json: string };
    expect(JSON.parse(recallRow.injected_memory_ids_json)).toEqual(expect.arrayContaining([policyId]));

    // A linked policy is injected as advice even though it is not a direct hit.
    expect(recall.hits.map((hit) => hit.id)).not.toContain(policyId);
    const ampleEvent = db.db.prepare("SELECT dropped_json FROM recall_events WHERE id = ?")
      .get(recall.searchEventId) as { dropped_json: string };
    expect.soft(JSON.parse(ampleEvent.dropped_json)).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: policyId })
    ]));
    for (const contextBudget of [0, 1]) {
      const bounded = await service.search({
        sessionId: session.sessionId,
        query: "legacy widget fallback skill guide",
        layers: ["Skill", "L2"], includeInjectedContext: true, contextBudget
      });
      expect(bounded.sourceMemoryIds).toEqual([]);
      const expected = [
        expect.objectContaining({ id: skillId, kind: "skill", memoryLayer: "Skill", reason: "token_budget" }),
        expect.objectContaining({ id: policyId, kind: "policy", memoryLayer: "L2", reason: "token_budget" })
      ];
      expect.soft(bounded.droppedDueToBudget).toEqual(expect.arrayContaining(expected));
      const event = db.db.prepare("SELECT dropped_json FROM recall_events WHERE id = ?")
        .get(bounded.searchEventId) as { dropped_json: string };
      const dropped = JSON.parse(event.dropped_json);
      expect.soft(dropped).toEqual(expect.arrayContaining(expected));
      expect(dropped.filter((item: { id: string }) => item.id === policyId)).toHaveLength(1);
    }

    db.close();
  });

  it.each(["介绍下你自己", "What can you do?", "谢谢"])(
    "avoids remote work for a no-recall turn in an existing session: %s",
    async (query) => {
      const llm = createBatchReflectionLlm([]);
      const embedder = createCapturingEmbedder([]);
      const complete = vi.spyOn(llm, "complete");
      const completeJson = vi.spyOn(llm, "completeJson");
      const embed = vi.spyOn(embedder, "embed");
      const embedOne = vi.spyOn(embedder, "embedOne");
      const { db, service } = createTestService({ llm, embedder });
      const namespace = { source: "memmy-agent", profileId: "default", userId: "self-introduction-user" };
      const session = service.openSession({ namespace });
      const previous = await service.completeTurn("turn-before-introduction", {
        sessionId: session.sessionId,
        query: "Fix the pytest failure and run the tests again.",
        answer: "The pytest failure is fixed and the tests pass."
      });
      await settleCaptureAssignments(service);
    insertActivePolicyMemory(db, {
        id: "policy-introduction-test",
        userId: namespace.userId,
        sessionId: session.sessionId,
        agentId: namespace.source,
        appId: "memmy",
        profileId: namespace.profileId,
        sourceTraceId: previous.l1MemoryId,
        sourceEpisodeId: assignedEpisodeId(service, previous)
      });
      expect(db.db.prepare("SELECT status FROM memories WHERE id = ?").get("policy-introduction-test"))
        .toEqual({ status: "activated" });
      for (const spy of [complete, completeJson, embed, embedOne]) spy.mockClear();

      const prepared = await service.startTurn({
        turnId: "turn-self-introduction",
        sessionId: session.sessionId,
        query
      });
      expect(prepared.sourceMemoryIds).toEqual([]);
      expect(prepared.status).toContain(
        query === "谢谢" ? "intent:chitchat:retrieval_skipped" : "intent:meta:retrieval_skipped"
      );
      const completed = await service.completeTurn("turn-self-introduction", {
        sessionId: session.sessionId,
        query,
        answer: "我是 Memmy，可以帮你处理任务。"
      });
      expect(db.db.prepare("SELECT user_text, assistant_text FROM raw_turns WHERE id = ?").get(completed.rawTurnId))
        .toEqual({ user_text: query, assistant_text: "我是 Memmy，可以帮你处理任务。" });
      for (const spy of [complete, completeJson, embed, embedOne]) expect(spy).not.toHaveBeenCalled();
      db.close();
    }
  );

  it("applies turn-start intent gates while creating routed episodes", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "user-intent-gate"
      }
    });

    const chitchat = await service.startTurn({ turnId: "turn-intent-chitchat",
      sessionId: session.sessionId,
      query: "谢谢"
    });
    expect(chitchat.sourceMemoryIds).toEqual([]);
    expect(chitchat.status).toContain("intent:chitchat:retrieval_skipped");

    service.closeSession(session.sessionId);
    const memoryProbeSession = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "user-intent-gate",
        sessionKey: "memory-probe"
      }
    });
    const memoryProbe = await service.startTurn({ turnId: "turn-intent-memory-probe",
      sessionId: memoryProbeSession.sessionId,
      query: "你还记得我们之前讨论过 sqlite migration 吗"
    });

    expect(memoryProbe.status).not.toContain("intent:chitchat:retrieval_skipped");

    service.closeSession(memoryProbeSession.sessionId);
    const unknownSession = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "user-intent-gate",
        sessionKey: "personal-memory-query"
      }
    });
    const unknown = await service.startTurn({
      turnId: "turn-intent-unknown",
      sessionId: unknownSession.sessionId,
      query: "我喜欢吃什么"
    });

    expect(unknown.status).not.toContain("intent:chitchat:retrieval_skipped");
    expect(db.db.prepare("SELECT COUNT(*) AS count FROM episodes").get()).toEqual({ count: 0 });
    expect(db.db.prepare("SELECT COUNT(*) AS count FROM recall_events").get()).toEqual({ count: 3 });
    expect(db.db.prepare(
      "SELECT tool_name, COUNT(*) AS count FROM api_logs GROUP BY tool_name"
    ).all()).toEqual([{ tool_name: "memory_search", count: 3 }]);
    db.close();
  });
});
