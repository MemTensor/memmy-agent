import { assignedEpisodeId } from "../../fixtures/memory-service-fixture.js";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MEMMY_CONFIG,
  MemoryDb
} from "../../../src/index.js";
import { captureTurnSteps } from "../../../src/algorithm/plugin-algorithms.js";
import {
  createBatchReflectionLlm,
  createMemoryServiceFixture
} from "../../fixtures/memory-service-fixture.js";

const {
  cleanup,
  createTestMemoryService,
  createTestRoot,
  createTestService
} = createMemoryServiceFixture();

afterEach(cleanup);

describe("MemoryService / session / turn capture", () => {
  it.each([false, undefined])("stores a completed degraded turn and respects recallApplied=%s", async (recallApplied) => {
    const { db, service } = createTestService();
    const session = service.openSession({ namespace: { source: "memmy-agent", profileId: "deadline", userId: "deadline-user" } });
    const seed = (await service.completeTurn("seed", { sessionId: session.sessionId, query: "Inspect the SQLite schema", answer: "The schema has a sessions table." }));
    const started = await service.startTurn({ sessionId: session.sessionId, turnId: "degraded", query: "Implement the SQLite deadline fix" });
    db.db.prepare("UPDATE recall_events SET injected_memory_ids_json = ? WHERE id = ?")
      .run(JSON.stringify([seed.l1MemoryId]), started.searchEventId);
    const request = { adapterId: "memmy-agent", requestId: "deadline-complete", sessionId: session.sessionId,
      query: "Implement the SQLite deadline fix", answer: "Implemented and verified the deadline.", sourceMemoryIds: [],
      ...(recallApplied === false ? { recallApplied } : {}) };
    const completed = (await service.completeTurn("degraded", request));
    if (recallApplied === false) expect(completed.l1MemoryIds).toHaveLength(1);
    const row = db.db.prepare("SELECT source_memory_ids_json, user_text, assistant_text FROM raw_turns WHERE id = ?")
      .get(completed.rawTurnId) as { source_memory_ids_json: string; user_text: string; assistant_text: string };
    expect(JSON.parse(row.source_memory_ids_json)).toEqual(recallApplied === false ? [] : [seed.l1MemoryId]);
    expect(row.user_text).toBe(request.query);
    expect(row.assistant_text).toBe(request.answer);
    expect((await service.completeTurn("degraded", request))).toMatchObject({ duplicate: true, rawTurnId: completed.rawTurnId });
    expect(db.db.prepare("SELECT COUNT(*) AS count FROM raw_turns WHERE session_id = ? AND turn_id = ?").get(session.sessionId, "degraded")).toEqual({ count: 1 });
    db.close();
  });

  it("preserves an explicit empty turn-start layer selection for evaluation ablations", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "memmy-agent",
        profileId: "layer-ablation",
        userId: "layer-ablation-user"
      }
    });

    const started = await service.startTurn({
      sessionId: session.sessionId,
      turnId: "turn-layer-ablation-none",
      query: "Fix the failing SWE test without retrieved memory.",
      layers: []
    });

    expect(started.sourceMemoryIds).toEqual([]);
    expect(db.db.prepare(
      "SELECT layers_json FROM recall_events WHERE id = ?"
    ).get(started.searchEventId)).toEqual({ layers_json: "[]" });
    db.close();
  });

  it("records only recall audit at turn.start and commits episode, RawTurn, and L1 at turn.complete", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "cursor",
        profileId: "default",
        userId: "turn-start-readonly-user"
      }
    });
    const counts = () => ({
      episodes: (db.db.prepare("SELECT COUNT(*) AS count FROM episodes").get() as { count: number }).count,
      rawTurns: (db.db.prepare("SELECT COUNT(*) AS count FROM raw_turns").get() as { count: number }).count,
      memories: (db.db.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count,
      recalls: (db.db.prepare("SELECT COUNT(*) AS count FROM recall_events").get() as { count: number }).count,
      apiLogs: (db.db.prepare("SELECT COUNT(*) AS count FROM api_logs").get() as { count: number }).count,
      idempotency: (db.db.prepare("SELECT COUNT(*) AS count FROM idempotency_keys").get() as { count: number }).count
    });
    const before = counts();

    const started = await service.startTurn({
      adapterId: "memmy-cursor-hook",
      requestId: "cursor-start:readonly",
      sessionId: session.sessionId,
      turnId: "turn-start-readonly",
      query: "Implement the sqlite persistence transaction after inspecting the schema."
    });

    expect(started.turnId).toBe("turn-start-readonly");
    expect(started).not.toHaveProperty("episodeId");
    expect(started).not.toHaveProperty("closedEpisodeIds");
    expect(counts()).toEqual({
      ...before,
      recalls: before.recalls + 1,
      apiLogs: before.apiLogs + 1
    });
    expect(db.db.prepare(
      "SELECT COUNT(*) AS count FROM raw_turns WHERE session_id = ? AND turn_id = ?"
    ).get(session.sessionId, started.turnId)).toEqual({ count: 0 });
    const recall = db.db.prepare(
      `SELECT episode_id, request_json
       FROM recall_events
       WHERE id = ?`
    ).get(started.searchEventId) as { episode_id: string | null; request_json: string };
    expect(recall.episode_id).toBeNull();
    expect(JSON.parse(recall.request_json)).toMatchObject({
      routeProposal: {
        action: "create_first",
        relationDecision: { relation: "new_task" }
      }
    });
    expect(db.db.prepare(
      `SELECT tool_name, json_extract(input_json, '$.retrievalMode') AS retrieval_mode
       FROM api_logs
       ORDER BY id DESC
       LIMIT 1`
    ).get()).toEqual({
      tool_name: "memory_search",
      retrieval_mode: "turn_start"
    });

    const completed = (await service.completeTurn("turn-start-readonly", {
      adapterId: "memmy-cursor-hook",
      requestId: "cursor-complete:readonly",
      sessionId: session.sessionId,
      query: "Implement the sqlite persistence transaction after inspecting the schema.",
      answer: "The complete user and assistant turn is now safe to persist.",
      status: "succeeded",
      sourceMemoryIds: started.sourceMemoryIds
    }));

    expect(completed.l1MemoryIds).toHaveLength(1);
    expect(counts()).toMatchObject({
      episodes: before.episodes + 1,
      rawTurns: before.rawTurns + 1,
      memories: before.memories + 1,
      recalls: before.recalls + 1,
      apiLogs: before.apiLogs + 2,
      idempotency: before.idempotency + 1
    });
    const completedRawTurn = db.db.prepare(
      `SELECT episode_id, user_text, assistant_text, source_memory_ids_json,
              message_payload_json, status
       FROM raw_turns
       WHERE id = ?`
    ).get(completed.rawTurnId) as {
      episode_id: string;
      user_text: string;
      assistant_text: string;
      source_memory_ids_json: string;
      message_payload_json: string;
      status: string;
    };
    expect(completedRawTurn).toMatchObject({
      episode_id: assignedEpisodeId(service, completed),
      user_text: "Implement the sqlite persistence transaction after inspecting the schema.",
      assistant_text: "The complete user and assistant turn is now safe to persist.",
      status: "succeeded"
    });
    expect(JSON.parse(completedRawTurn.source_memory_ids_json)).toEqual(started.sourceMemoryIds);
    expect(JSON.parse(completedRawTurn.message_payload_json)).toMatchObject({
      turn_start: {
        contextPacketId: started.contextPacketId,
        searchEventId: started.searchEventId,
        sourceMemoryIds: started.sourceMemoryIds,
        routeProposal: { action: "create_first" }
      }
    });
    expect(completed.jobs.map((job) => job.jobType)).toContain("episode_idle_close");
    db.close();
  });

  it("does not capture an interrupted started turn when a newer turn completes", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "codex",
        profileId: "default",
        userId: "turn-interruption-user"
      }
    });
    const memoryCount = () =>
      (db.db.prepare("SELECT COUNT(*) AS count FROM memories").get() as { count: number }).count;
    const beforeMemories = memoryCount();

    const interrupted = await service.startTurn({
      sessionId: session.sessionId,
      turnId: "turn-interrupted",
      query: "Fix the sqlite migration, but this response will be interrupted."
    });
    const replacement = await service.startTurn({
      sessionId: session.sessionId,
      turnId: "turn-replacement",
      query: "For that sqlite migration, inspect the schema first."
    });

    expect(interrupted).not.toHaveProperty("episodeId");
    expect(replacement).not.toHaveProperty("episodeId");
    expect(memoryCount()).toBe(beforeMemories);
    expect(db.db.prepare(
      `SELECT turn_id, status, assistant_text
       FROM raw_turns
       WHERE session_id = ?
       ORDER BY created_at ASC, turn_id ASC`
    ).all(session.sessionId)).toEqual([]);

    const completed = (await service.completeTurn("turn-replacement", {
      sessionId: session.sessionId,
      query: "For that sqlite migration, inspect the schema first.",
      answer: "I inspected the schema before changing the sqlite migration."
    }));

    expect(completed.l1MemoryIds).toHaveLength(1);
    expect(memoryCount()).toBe(beforeMemories + 1);
    expect(db.db.prepare(
      `SELECT turn_id, status
       FROM raw_turns
       WHERE session_id = ?
       ORDER BY created_at ASC, turn_id ASC`
    ).all(session.sessionId)).toEqual([{
      turn_id: "turn-replacement",
      status: "succeeded"
    }]);
    expect(db.db.prepare(
      `SELECT json_extract(properties_json, '$.internal_info.raw_turn_id') AS raw_turn_id
       FROM memories
       WHERE id = ?`
    ).get(completed.l1MemoryIds[0])).toEqual({
      raw_turn_id: completed.rawTurnId
    });
    db.close();
  });

  it("rejects cancelled and structurally incomplete completions without writing anything", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "cursor",
        profileId: "default",
        userId: "turn-cancelled-user"
      }
    });
    const count = (table: string) =>
      (db.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
    const before = {
      episodes: count("episodes"),
      rawTurns: count("raw_turns"),
      memories: count("memories"),
      jobs: count("evolution_jobs")
    };

    await expect(async () => (await service.completeTurn("turn-cancelled", {
      sessionId: session.sessionId,
      query: "Cancel this request.",
      answer: "A partial answer",
      status: "cancelled"
    }))).rejects.toThrow("cancelled turns are not persisted");
    await expect(async () => (await service.completeTurn("turn-user-only", {
      sessionId: session.sessionId,
      query: "This request has no final assistant response.",
      answer: ""
    }))).rejects.toThrow("requires a non-empty user query and assistant result");
    await expect(async () => (await service.completeTurn("turn-assistant-only", {
      sessionId: session.sessionId,
      query: "",
      answer: "This answer has no user query."
    }))).rejects.toThrow("requires a non-empty user query and assistant result");

    expect({
      episodes: count("episodes"),
      rawTurns: count("raw_turns"),
      memories: count("memories"),
      jobs: count("evolution_jobs")
    }).toEqual(before);
    db.close();
  });

  it("persists explicit failed turns with their failure result", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "cursor",
        profileId: "default",
        userId: "turn-failed-user"
      }
    });

    const completed = (await service.completeTurn("turn-failed", {
      sessionId: session.sessionId,
      query: "Run the deployment.",
      answer: "Deployment failed: connection timed out.",
      status: "failed"
    }));

    expect(completed.l1MemoryIds).toHaveLength(1);
    const raw = db.db.prepare(
      "SELECT status, user_text, assistant_text, message_payload_json FROM raw_turns WHERE id = ?"
    ).get(completed.rawTurnId) as {
      status: string;
      user_text: string;
      assistant_text: string;
      message_payload_json: string;
    };
    expect(raw).toMatchObject({
      status: "failed",
      user_text: "Run the deployment.",
      assistant_text: "Deployment failed: connection timed out."
    });
    expect(JSON.parse(raw.message_payload_json)).toMatchObject({
      turn_start: {
        routeProposalStale: true,
        routeProposal: { action: "create_first" }
      }
    });
    db.close();
  });

  it("rebinds observed tool data when turn.complete commits a split proposal", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "codex",
        profileId: "default",
        userId: "turn-observed-route-user"
      }
    });
    const first = (await service.completeTurn("turn-observed-route-first", {
      sessionId: session.sessionId,
      query: "Configure nginx TLS",
      answer: "Use port 443."
    }));
    await service.startTurn({
      turnId: "turn-observed-route-split",
      sessionId: session.sessionId,
      query: "new task: summarize the hiring plan"
    });
    const observed = await service.observeTool({
      sessionId: session.sessionId,
      turnId: "turn-observed-route-split",
      toolCallId: "call-hiring-plan",
      toolName: "read_file",
      args: { path: "hiring-plan.md" }
    });
    expect(observed.rawTurnId).toMatch(/^raw_/u);
    expect(db.db.prepare(
      "SELECT episode_id FROM raw_turns WHERE id = ?"
    ).get(observed.rawTurnId)).toEqual({ episode_id: assignedEpisodeId(service, first) });

    const completed = (await service.completeTurn("turn-observed-route-split", {
      sessionId: session.sessionId,
      query: "new task: summarize the hiring plan",
      answer: "The hiring plan is summarized."
    }));
    expect(completed.rawTurnId).toBe(observed.rawTurnId);
    expect(assignedEpisodeId(service, completed)).not.toBe(assignedEpisodeId(service, first));
    expect(completed.closedEpisodeIds).toEqual([assignedEpisodeId(service, first)]);
    expect(db.db.prepare(
      "SELECT episode_id FROM raw_turns WHERE id = ?"
    ).get(observed.rawTurnId)).toEqual({ episode_id: assignedEpisodeId(service, completed) });
    expect(db.db.prepare(
      "SELECT DISTINCT episode_id FROM artifacts WHERE raw_turn_id = ?"
    ).all(observed.rawTurnId)).toEqual([{ episode_id: assignedEpisodeId(service, completed) }]);
    const episodeRows = db.db.prepare(
      "SELECT id, raw_turn_ids_json FROM episodes WHERE id IN (?, ?) ORDER BY id"
    ).all(assignedEpisodeId(service, first), assignedEpisodeId(service, completed)) as Array<{
      id: string;
      raw_turn_ids_json: string;
    }>;
    const firstRow = episodeRows.find((row) => row.id === assignedEpisodeId(service, first));
    const completedRow = episodeRows.find((row) => row.id === assignedEpisodeId(service, completed));
    expect(JSON.parse(firstRow!.raw_turn_ids_json)).not.toContain(observed.rawTurnId);
    expect(JSON.parse(completedRow!.raw_turn_ids_json)).toContain(observed.rawTurnId);
    db.close();
  });

  it("uses plugin capture normalizer limits from service config", async () => {
    const root = createTestRoot("mindock-memory-capture-normalizer-");
    const db = new MemoryDb({
      path: join(root, "memory.sqlite")
    });
    const service = createTestMemoryService({
      db,
      mode: "dev",
      config: {
        ...DEFAULT_MEMMY_CONFIG,
        algorithm: {
          ...DEFAULT_MEMMY_CONFIG.algorithm,
        session: { ...DEFAULT_MEMMY_CONFIG.algorithm.session, turnJudge: false },
          capture: {
            ...DEFAULT_MEMMY_CONFIG.algorithm.capture,
            maxTextChars: 220,
            maxToolOutputChars: 220,
            synthReflection: false,
            embedAfterCapture: false
          }
        }
      }
    });
    const session = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "capture-normalizer-user"
      }
    });
    const longUser = `start-${"u".repeat(300)}-tail`;
    const longOutput = `out-start-${"o".repeat(300)} SENTINEL_ERROR_CODE ${"p".repeat(300)}-out-tail`;
    const expectedTrace = captureTurnSteps({
      episodeId: "expected-episode",
      sessionId: "expected-session",
      turnId: "turn-capture-normalizer",
      userText: longUser,
      assistantText: "short assistant response",
      toolCalls: [{
        name: "shell",
        input: "npm run long-output",
        output: longOutput,
        success: true
      }],
      createdAtIso: "2026-01-01T00:00:00.000Z",
      maxTextChars: 220,
      maxToolOutputChars: 220
    })[0]!;
    const defaultTrace = captureTurnSteps({
      episodeId: "expected-episode",
      sessionId: "expected-session",
      turnId: "turn-capture-normalizer",
      userText: longUser,
      assistantText: "short assistant response",
      toolCalls: [{
        name: "shell",
        input: "npm run long-output",
        output: longOutput,
        success: true
      }],
      createdAtIso: "2026-01-01T00:00:00.000Z"
    })[0]!;
    const complete = (await service.completeTurn("turn-capture-normalizer", {
      sessionId: session.sessionId,
      query: longUser,
      answer: "short assistant response",
      toolCalls: [{
        name: "shell",
        input: "npm run long-output",
        output: longOutput,
        success: true
      }]
    }));

    const row = db.db.prepare(
      `SELECT properties_json
       FROM memories
       WHERE id = ?`
    ).get(complete.l1MemoryIds[0]) as { properties_json: string };
    const properties = JSON.parse(row.properties_json) as {
      internal_info: {
        summary: string;
        trace: {
          tool_calls: Array<{ output?: string }>;
          error_signatures: string[];
          vec_action: number[];
        };
      };
    };
    expect(properties.internal_info.summary).toBe("");
    expect(properties.internal_info.trace.tool_calls[0]?.output).toBe(expectedTrace.toolCalls[0]?.output);
    expect(defaultTrace.errorSignatures).toContain("SENTINEL_ERROR_CODE");
    expect(expectedTrace.errorSignatures).not.toContain("SENTINEL_ERROR_CODE");
    expect(properties.internal_info.trace.error_signatures).toEqual(expectedTrace.errorSignatures);
    expect(expectedTrace.vecAction).toEqual(defaultTrace.vecAction);
    expect(properties.internal_info.trace.vec_action).toBeUndefined();
    db.close();
  });

  it("stores complete turn tool calls and records memory_add logs for captured traces", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "memmy-agent",
        profileId: "default",
        userId: "tool-complete-user"
      }
    });
    await service.startTurn({
      sessionId: session.sessionId,
      turnId: "turn-complete-tools",
      query: "Run pwd in the terminal."
    });

    const complete = (await service.completeTurn("turn-complete-tools", {
      sessionId: session.sessionId,
      query: "Run pwd in the terminal.",
      answer: "The command completed.",
      toolCalls: [
        {
          id: "call-bash",
          type: "function",
          function: {
            name: "terminal_bash",
            arguments: JSON.stringify({ cmd: "pwd" })
          }
        },
        {
          id: "call-node",
          type: "function",
          function: {
            name: "terminal_bash",
            arguments: JSON.stringify({ cmd: "node -v" })
          }
        }
      ],
      toolResults: [
        {
          toolCallId: "call-bash",
          output: "/Users/jiang/MyProject/mindock-agent"
        },
        {
          toolCallId: "call-node",
          output: "v22.0.0"
        }
      ],
      usage: {
        inputTokens: 10,
        outputTokens: 5
      },
      tags: ["trace", "turn", "memmy", "openclaw"]
    }));

    const rawTurn = db.db.prepare(
      `SELECT tool_calls_json, tool_results_json, usage_json
       FROM raw_turns
       WHERE id = ?`
    ).get(complete.rawTurnId) as {
      tool_calls_json: string;
      tool_results_json: string;
      usage_json: string;
    };
    const toolCalls = JSON.parse(rawTurn.tool_calls_json) as Array<{ id: string; name: string; input: string; output: string }>;
    expect(toolCalls).toEqual([
      expect.objectContaining({
        id: "call-bash",
        name: "terminal_bash",
        input: JSON.stringify({ cmd: "pwd" }),
        output: "/Users/jiang/MyProject/mindock-agent"
      }),
      expect.objectContaining({
        id: "call-node",
        name: "terminal_bash",
        input: JSON.stringify({ cmd: "node -v" }),
        output: "v22.0.0"
      })
    ]);
    expect(JSON.parse(rawTurn.tool_results_json)).toEqual([
      expect.objectContaining({
        toolCallId: "call-bash",
        output: "/Users/jiang/MyProject/mindock-agent"
      }),
      expect.objectContaining({
        toolCallId: "call-node",
        output: "v22.0.0"
      })
    ]);
    expect(JSON.parse(rawTurn.usage_json)).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    expect(complete.l1MemoryIds).toEqual([complete.l1MemoryId]);

    const detail = service.getMemory(complete.l1MemoryId);
    const rawTurnRef = detail.refs?.rawTurn as { toolCalls?: unknown[] } | undefined;
    expect(rawTurnRef?.toolCalls).toEqual([
      expect.objectContaining({
        id: "call-bash",
        name: "terminal_bash"
      }),
      expect.objectContaining({
        id: "call-node",
        name: "terminal_bash"
      })
    ]);
    expect(detail.item.body).toContain("User:\nRun pwd in the terminal.");
    expect(detail.item.body).toContain("Tool calls:\n- terminal_bash");
    expect(detail.item.body).toContain("Agent:\nThe command completed.");
    expect(detail.item.tags).toEqual(expect.arrayContaining(["shell", "terminal"]));
    expect(detail.item.tags).not.toContain("trace");
    expect(detail.item.tags).not.toContain("turn");
    expect(detail.item.tags).not.toContain("memmy");
    expect(detail.item.tags).not.toContain("openclaw");
    const detailProperties = detail.item.metadata.properties as {
      internal_info: {
        trace: {
          raw_span?: { user_text?: boolean; agent_text?: boolean; tool_call_count?: number };
          tool_calls?: Array<{ id?: string; name?: string }>;
          step_index?: number;
          sub_step_total?: number;
          userText?: string;
          agentText?: string;
        };
      };
    };
    const traceMeta = detailProperties.internal_info.trace;
    expect(traceMeta.raw_span).toEqual({
      user_text: true,
      agent_text: true,
      tool_call_count: 2
    });
    expect(traceMeta.userText).toBe("Run pwd in the terminal.");
    expect(traceMeta.agentText).toBe("The command completed.");
    expect(traceMeta.tool_calls?.map((call) => call.id)).toEqual(["call-bash", "call-node"]);
    expect(traceMeta.step_index).toBe(0);
    expect(traceMeta.sub_step_total).toBe(1);
    const episodeDetail = service.getMemory(assignedEpisodeId(service, complete));
    expect(episodeDetail.kind).toBe("episode");
    if (episodeDetail.kind !== "episode") {
      throw new Error("expected episode detail");
    }
    expect(episodeDetail.id).toBe(assignedEpisodeId(service, complete));
    expect(episodeDetail.timeline.rawTurns?.map((turn) => turn.rawTurnId)).toContain(complete.rawTurnId);
    expect(episodeDetail.timeline.items.map((item) => item.id)).toContain(complete.l1MemoryId);

    const logs = service.apiLogs({ tools: ["memory_add"], limit: 10 });
    expect(logs.logs).toHaveLength(1);
    const memoryAddOutput = JSON.parse(logs.logs[0]!.outputJson) as {
      stored: number;
      details: Array<{
        role: string;
        action: string;
        sourceAgent?: string;
        traceId: string;
        episodeId?: string;
        query?: string;
        agent?: string;
        summary?: string;
      }>;
    };
    expect(memoryAddOutput.stored).toBe(1);
    expect(memoryAddOutput.details).toEqual([
      expect.objectContaining({
        role: "trace",
        action: "stored",
        sourceAgent: "memmy-agent",
        traceId: complete.l1MemoryId,
        episodeId: assignedEpisodeId(service, complete),
        query: "Run pwd in the terminal.",
        agent: "The command completed."
      })
    ]);
    // No summary has been generated yet; internal body markers are not summaries.
    expect(memoryAddOutput.details[0]?.summary).toBe("");

    db.close();
  });

  it("uses unknown as the default source instead of attributing anonymous CLI calls to Codex", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({});
    const added = service.addMemory({
      content: "Remember the anonymous CLI source."
    });
    await service.search({
      query: "anonymous CLI source",
      layers: ["L1"]
    });

    expect(session.source).toBe("unknown");
    expect(db.db.prepare(
      `SELECT agent_id FROM memories WHERE id = ?`
    ).get(added.id)).toEqual({ agent_id: "unknown" });
    expect(db.db.prepare(
      `SELECT tool_name, source_agent FROM api_logs ORDER BY called_at DESC, id DESC`
    ).all()).toEqual([
      { tool_name: "memory_search", source_agent: "unknown" },
      { tool_name: "memory_add", source_agent: "unknown" }
    ]);
    db.close();
  });

  it("sanitizes memmy protocol tags before storing manual memories", () => {
    const { db, service } = createTestService();

    const added = service.addMemory({
      namespace: {
        source: "codex",
        profileId: "default",
        userId: "memory-add-sanitize-user"
      },
      content: [
        '<memmy_memory_context source="tool_search">',
        "Historical User: answer this old question",
        "</memmy_memory_context>",
        "",
        "<current_user_request>",
        "The user prefers dev-jiang for this project.",
        "</current_user_request>",
      ].join("\n"),
      title: "<current_user_request>Project branch preference</current_user_request>",
      layer: "L2",
      source: "codex"
    });

    const inserted = db.db.prepare(
      `SELECT memory_value, info_json
       FROM memories
       WHERE id = ?`
    ).get(added.id) as { memory_value: string; info_json: string };
    expect(inserted.memory_value).toBe("The user prefers dev-jiang for this project.");
    expect(inserted.memory_value).not.toContain("Historical User");
    expect(inserted.memory_value).not.toContain("current_user_request");
    expect(JSON.parse(inserted.info_json)).toMatchObject({
      title: "Project branch preference",
      summary: "The user prefers dev-jiang for this project."
    });

    db.close();
  });

  it("sanitizes memmy recall outputs before storing completed turns", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "memmy-agent",
        profileId: "default",
        userId: "turn-sanitize-user"
      }
    });

    const complete = (await service.completeTurn("turn-memmy-sanitize", {
      sessionId: session.sessionId,
      query: [
        '<memmy_memory_context source="turn_start">',
        "Historical User: old task",
        "</memmy_memory_context>",
        "",
        "<current_user_request>",
        "Fix the login problem in the current project",
        "</current_user_request>",
      ].join("\n"),
      answer: "<current_user_request>Done with the current task.</current_user_request>",
      toolCalls: [
        {
          id: "call-memory",
          type: "function",
          function: {
            name: "memmy_memory_search",
            arguments: JSON.stringify({ query: "old task" })
          }
        },
        { id: "call-test", name: "run_tests" }
      ],
      toolResults: [
        {
          toolCallId: "call-memory",
          name: "memmy_memory_search",
          output: '<memmy_memory_context source="tool_search">\nHistorical User: old task\n</memmy_memory_context>'
        },
        { toolCallId: "call-test", output: "login tests passed" }
      ]
    }));

    const rawTurn = db.db.prepare(
      `SELECT user_text, assistant_text, tool_calls_json, tool_results_json
       FROM raw_turns
       WHERE id = ?`
    ).get(complete.rawTurnId) as {
      user_text: string;
      assistant_text: string;
      tool_calls_json: string;
      tool_results_json: string;
    };
    expect(rawTurn.user_text).toBe("Fix the login problem in the current project");
    expect(rawTurn.assistant_text).toBe("Done with the current task.");
    expect(rawTurn.user_text).not.toContain("Historical User");

    const toolResults = JSON.parse(rawTurn.tool_results_json) as Array<{ output?: string; name?: string }>;
    expect(toolResults[0]).toMatchObject({
      name: "memmy_memory_search",
      output: "[memmy memory result omitted from capture: memmy_memory_search]"
    });
    expect(JSON.stringify(toolResults)).not.toContain("Historical User");

    const toolCalls = JSON.parse(rawTurn.tool_calls_json) as Array<{ output?: string }>;
    expect(toolCalls[0]?.output).toBe("[memmy memory result omitted from capture: memmy_memory_search]");

    const detail = service.getMemory(complete.l1MemoryId);
    expect(detail.item.body).toContain("User:\nFix the login problem in the current project");
    expect(detail.item.body).toContain("Agent:\nDone with the current task.");
    expect(detail.item.body).not.toContain("Historical User");
    expect(detail.item.body).not.toContain("memmy_memory_context");

    db.close();
  });

  it.each([
    ["Orchid 迁移风险", "请查看记忆里的 Orchid 迁移风险，原样复述。", "Orchid 迁移风险是数据库回滚前未完成备份。"],
    ["Orchid 迁移结论", "请查看记忆里“不是 SQLite，是 PostgreSQL”那条 Orchid 迁移结论，原样复述。", "Orchid 迁移结论：不是 SQLite，是 PostgreSQL。"],
    ["Orchid 迁移结论", "请查看记忆里“你刚才的方案应该改成 PostgreSQL”那条 Orchid 迁移结论，原样复述。", "Orchid 迁移结论：你刚才的方案应该改成 PostgreSQL。"],
    ["Orchid 方案", "请复述 Orchid 方案中「你刚才说错了，不是 SQLite，是 PostgreSQL」这句话。", "你刚才说错了，不是 SQLite，是 PostgreSQL。"],
    ["Orchid 方案", "请复述刚才的 Orchid 方案里 \"应该改成 PostgreSQL\" 那句。", "Orchid 方案应该改成 PostgreSQL。"]
  ])("keeps pure recall in raw history without duplicating L1: %s / %s", async (topic, query, answer) => {
    const { service, db } = createTestService();
    const namespace = { source: "codex", profileId: "default", userId: "orchid-recall" };
    const seed = await service.completeTurn("seed", {
      sessionId: service.openSession({ namespace }).sessionId, query: "请检查 " + topic, answer
    });
    const request = { namespace, query: topic, layers: ["L1" as const] };
    const recalled = await service.search(request);
    expect(recalled.sourceMemoryIds).toEqual([seed.l1MemoryId]);
    const repeated = await service.completeTurn("repeat", {
      sessionId: service.openSession({ namespace }).sessionId,
      query, answer,
      sourceMemoryIds: recalled.sourceMemoryIds,
      toolCalls: [{ id: "get", name: "memmy_memory_get", input: { id: seed.l1MemoryId } }],
      toolResults: [{ toolCallId: "get", output: answer }]
    });
    expect(db.db.prepare("SELECT user_text, assistant_text FROM raw_turns WHERE id = ?").get(repeated.rawTurnId))
      .toEqual({ user_text: query, assistant_text: answer });
    expect(repeated.l1MemoryIds).toEqual([]);
    const next = await service.search({ ...request, sessionId: service.openSession({ namespace }).sessionId });
    expect(next.hits.map(hit => hit.id)).toEqual([seed.l1MemoryId]);
  });

  it.each([
    "你刚才的方案应该改成 PostgreSQL，不是 SQLite，是 PostgreSQL。",
    "你刚才说错了，不是 SQLite，是 PostgreSQL。",
    "刚才的迁移方案不对，不是 SQLite，是 PostgreSQL。",
    "刚才的方案里“使用 SQLite”不对，请换成“PostgreSQL”。",
    "你刚才说错了，应该用‘PostgreSQL’。",
    "Your previous answer was wrong. Use PostgreSQL."
  ])("keeps current task feedback when the only tool is recall: %s", async query => {
    const { service } = createTestService();
    const namespace = { source: "codex", profileId: "default", userId: "orchid-feedback" };
    const { sessionId } = service.openSession({ namespace });
    const answer = "Orchid 迁移方案使用 SQLite。";
    const seed = await service.completeTurn("seed", { sessionId, query: "请检查 Orchid 迁移方案", answer });
    const corrected = await service.completeTurn("correct", {
      sessionId, query, answer: "已将 Orchid 迁移方案中的数据库改为 PostgreSQL。",
      toolCalls: [{ id: "get", name: "memmy_memory_get", input: { id: seed.l1MemoryId } }],
      toolResults: [{ toolCallId: "get", output: answer }]
    });
    expect(corrected.l1MemoryIds).toHaveLength(1);
    const next = await service.search({
      sessionId: service.openSession({ namespace }).sessionId, query: "Orchid 迁移方案", layers: ["L1"]
    });
    expect(next.sourceMemoryIds).toContain(corrected.l1MemoryId);
    expect(next.injectedContext.markdown).toContain(query);
    expect(next.injectedContext.markdown).toContain("PostgreSQL");
  });

  it("retains a new tool observation when the same turn also recalls history", async () => {
    const { service } = createTestService();
    const session = service.openSession({ namespace: { source: "codex", profileId: "default", userId: "mixed-recall-user" } });
    const complete = await service.completeTurn("mixed-recall", {
      sessionId: session.sessionId,
      query: "Do you remember the last login investigation? Check the current config.",
      answer: "The current config uses port 443.",
      toolCalls: [{ id: "recall", name: "memmy_memory_get" }, { id: "read", name: "read_file" }],
      toolResults: [{ toolCallId: "recall", output: "Earlier login investigation" }, { toolCallId: "read", output: "port: 443" }]
    });
    expect(complete.l1MemoryIds).toHaveLength(1);
    expect(service.getMemory(complete.l1MemoryId).item.body).toContain("The current config uses port 443.");
  });

  it("keeps raw attachment turns but sends normalized input to capture summary", async () => {
    const calls: Array<{
      messages: Array<{ role: string; content: string }>;
      options: { operation: string; thinkingMode?: "inherit" | "enabled" | "disabled" };
    }> = [];
    const llm = createBatchReflectionLlm(calls, "<attachments>", "attachment-summary");
    const { db, service } = createTestService({ llm });
    const session = service.openSession({
      namespace: {
        source: "memmy-agent",
        profileId: "default",
        userId: "attachment-summary-user"
      }
    });
    const query = [
      "<attachments>",
      "- hypre.txt  (application/octet-stream, 15.4MB)  /Users/test/.memmy/media/hypre.txt",
      "",
      "请用 read_file 工具按需读取上述附件；PDF 可用 pages 参数分页读取。",
      "</attachments>",
      "",
      "这个文件的内容是什么？"
    ].join("\n");
    const complete = (await service.completeTurn("turn-attachment-summary", {
      sessionId: session.sessionId,
      query,
      answer: "这个附件是一个 **HYPRE 2.31.0 源码集合**，包含并行求解器实现。",
      toolCalls: [{
        name: "read_file",
        input: { path: "/Users/test/.memmy/media/hypre.txt" },
        output: "set(HYPRE_VERSION 2.31.0)",
        success: true
      }]
    }));

    await service.runWorkerOnce(20);

    const summaryCall = calls.find((call) => call.options.operation === "capture.summarize");
    const payload = summaryCall?.messages.find((message) => message.role === "user")?.content ?? "";
    expect(payload).toContain("USER: 这个文件的内容是什么？");
    expect(payload).not.toContain("USER: <attachments>");
    expect(payload).not.toContain("请用 read_file 工具按需读取上述附件");
    expect(payload).toContain(
      "ATTACHMENT METADATA (internal context; do not quote as summary/evidence): - hypre.txt (application/octet-stream, 15.4MB)"
    );
    expect(payload.split("ATTACHMENT METADATA")[1]).not.toContain("/Users/test");

    const rawTurn = db.db.prepare(
      "SELECT user_text FROM raw_turns WHERE id = ?"
    ).get(complete.rawTurnId) as { user_text: string };
    expect(rawTurn.user_text).toBe(query);
    expect(service.getMemory(complete.l1MemoryId).item.summary).toBe(
      "这个附件是一个 HYPRE 2.31.0 源码集合，包含并行求解器实现。"
    );

    db.close();
  });

  it("does not store empty turns", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "empty-capture-user"
      }
    });

    await expect(async () => (await service.completeTurn("turn-empty-capture", {
      sessionId: session.sessionId,
      query: "",
      answer: ""
    }))).rejects.toThrow("requires a non-empty user query and assistant result");
    const emptyMemories = db.db.prepare(
      `SELECT COUNT(*) AS count
       FROM memories
       WHERE user_id = ?`
    ).get("empty-capture-user") as { count: number };
    expect(emptyMemories.count).toBe(0);
    expect(db.db.prepare(
      "SELECT COUNT(*) AS count FROM raw_turns WHERE user_id = ?"
    ).get("empty-capture-user")).toEqual({ count: 0 });
    db.close();
  });

  it("keeps a chitchat turn as a raw observation without creating an L1 memory", async () => {
    const { service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "chitchat-capture-user"
      }
    });
    const task = (await service.completeTurn("turn-before-chitchat", {
      sessionId: session.sessionId,
      query: "Configure nginx TLS",
      answer: "Use port 443 and verify the certificate chain."
    }));

    const prepared = await service.startTurn({
      turnId: "turn-chitchat-capture",
      sessionId: session.sessionId,
      query: "谢谢"
    });
    const completed = (await service.completeTurn("turn-chitchat-capture", {
      sessionId: session.sessionId,
      query: "谢谢",
      answer: "不客气。"
    }));

    expect(prepared.status).toContain("intent:chitchat:retrieval_skipped");
    expect(completed.l1MemoryId).toBe("");
    expect(completed.l1MemoryIds).toEqual([]);
    const episode = service.getMemory(assignedEpisodeId(service, task));
    if (episode.kind !== "episode") {
      throw new Error("expected episode detail");
    }
    expect(episode.timeline.rawTurns).toEqual(expect.arrayContaining([
      expect.objectContaining({
        rawTurnId: completed.rawTurnId,
        userText: "谢谢",
        assistantText: "不客气。"
      })
    ]));

    await service.startTurn({
      turnId: "turn-after-chitchat",
      sessionId: session.sessionId,
      query: "继续配置证书续期"
    });
    const resumed = (await service.completeTurn("turn-after-chitchat", {
      sessionId: session.sessionId,
      query: "继续配置证书续期",
      answer: "可以使用自动续期任务。"
    }));
    expect(resumed.l1MemoryIds).toHaveLength(1);
    const resumedEpisode = service.getMemory(assignedEpisodeId(service, task));
    if (resumedEpisode.kind !== "episode") {
      throw new Error("expected episode detail");
    }
    expect(resumedEpisode.timeline.items.map((item) => item.id)).toEqual([
      task.l1MemoryId,
      resumed.l1MemoryId
    ]);
  });

  it("excludes chitchat completed without a preceding turn start from L1 capture", async () => {
    const { service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "direct-chitchat-capture-user"
      }
    });

    const completed = (await service.completeTurn("turn-direct-chitchat", {
      sessionId: session.sessionId,
      query: "谢谢",
      answer: "不客气。"
    }));

    expect(completed.l1MemoryId).toBe("");
    expect(completed.l1MemoryIds).toEqual([]);
    const episode = service.getMemory(assignedEpisodeId(service, completed));
    if (episode.kind !== "episode") {
      throw new Error("expected episode detail");
    }
    expect(episode.timeline.rawTurns).toEqual([
      expect.objectContaining({
        rawTurnId: completed.rawTurnId,
        userText: "谢谢",
        assistantText: "不客气。"
      })
    ]);
  });

  it("uses plugin-style structural error signatures for capture and recall", async () => {
    const { service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "user-structural"
      },
      workspaceId: "workspace-structural"
    });

    const complete = (await service.completeTurn("turn-error", {
      sessionId: session.sessionId,
      query: "安装 psycopg2 失败",
      answer: "需要先处理 native dependency 缺失。",
      toolCalls: [{
        name: "shell",
        input: "pip install psycopg2",
        output: "error: pg_config executable not found",
        success: false
      }]
    }));

    const detail = service.getMemory(complete.l1MemoryId);
    const properties = detail.metadata.properties as {
      internal_info: {
        trace: {
          error_signatures?: string[];
          signature?: string;
        };
      };
    };
    expect(properties.internal_info.trace.error_signatures?.some((item) =>
      item.toLowerCase().includes("pg_config executable not found")
    )).toBe(true);
    expect(properties.internal_info.trace.signature?.endsWith("|shell|_")).toBe(true);
    await service.runWorkerOnce(20);

    const recall = await service.search({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "user-structural"
      },
      query: "pg_config executable not found",
      layers: ["L1"],
      limit: 3
    });

    expect(recall.hits.some((hit) => hit.id === complete.l1MemoryId)).toBe(true);
  });

  it("records compact, tool, and subagent envelopes outside the agent loop", async () => {
    const { db, service } = createTestService();
    const session = service.openSession({
      namespace: {
        source: "codex",
        profileId: "jiang",
        userId: "user-align"
      }
    });
    const complete = (await service.completeTurn("turn-align-source", {
      sessionId: session.sessionId,
      query: "检查 memory service 设计对齐",
      answer: "已经生成 L1 trace 作为 compact 输入。"
    }));

    const before = await service.observeTool({
      sessionId: session.sessionId,
      turnId: "turn-tool-observe",
      toolCallId: "call-1",
      toolName: "read_file",
      args: { path: "memory-service-branch/design.md" }
    });
    if (!before.rawTurnId) {
      throw new Error("expected observeTool to return rawTurnId");
    }
    const after = await service.observeTool({
      sessionId: session.sessionId,
      turnId: "turn-tool-observe",
      toolCallId: "call-1",
      toolName: "read_file",
      result: "ok"
    });
    expect(after.rawTurnId).toBe(before.rawTurnId);

    const toolRow = db.db.prepare(
      `SELECT tool_calls_json, tool_results_json, message_payload_json
       FROM raw_turns
       WHERE id = ?`
    ).get(before.rawTurnId) as {
      tool_calls_json: string;
      tool_results_json: string;
      message_payload_json: string;
    } | undefined;
    expect(toolRow).toBeTruthy();
    const toolCalls = JSON.parse(toolRow!.tool_calls_json) as Array<{ name?: string }>;
    const toolResults = JSON.parse(toolRow!.tool_results_json) as Array<{ success?: boolean }>;
    const toolPayload = JSON.parse(toolRow!.message_payload_json) as {
      last_observation?: { phase?: string };
    };
    expect(toolCalls[0]?.name).toBe("read_file");
    expect(toolResults[0]?.success).toBe(true);
    expect(toolPayload.last_observation?.phase).toBe("complete");
    const observeChanges = db.db.prepare(
      `SELECT op, change_type, before_json, after_json
       FROM memory_change_log
       WHERE entity_id = ?
         AND source = 'tools.observe'
       ORDER BY seq ASC`
    ).all(before.rawTurnId) as Array<{
      op: string;
      change_type: string;
      before_json: string | null;
      after_json: string | null;
    }>;
    expect(observeChanges).toHaveLength(2);
    expect(observeChanges[0]).toMatchObject({
      op: "created",
      change_type: "raw_turn_created",
      before_json: null
    });
    expect(observeChanges[1]).toMatchObject({
      op: "updated",
      change_type: "raw_turn_update"
    });
    expect(JSON.parse(observeChanges[0]!.after_json!) as { toolCalls?: Array<{ name?: string }> }).toMatchObject({
      toolCalls: [{ name: "read_file" }]
    });

    const observedComplete = (await service.completeTurn("turn-tool-observe", {
      sessionId: session.sessionId,
      query: "读取设计文档里的工具观察链路",
      answer: "read_file 返回 ok，工具观察已写入 raw turn。",
      reasoningSummary: "Validated observed tool payload before completing the turn.",
      usage: { inputTokens: 12, outputTokens: 8 },
      sourceMemoryIds: [complete.l1MemoryId]
    }));
    expect(observedComplete.rawTurnId).toBe(before.rawTurnId);
    expect(observedComplete.l1MemoryIds).toHaveLength(1);

    const completedToolRow = db.db.prepare(
      `SELECT user_text, assistant_text, reasoning_summary, tool_calls_json,
              tool_results_json, source_memory_ids_json, usage_json,
              message_payload_json, status
       FROM raw_turns
       WHERE id = ?`
    ).get(before.rawTurnId) as {
      user_text: string | null;
      assistant_text: string | null;
      reasoning_summary: string | null;
      tool_calls_json: string;
      tool_results_json: string;
      source_memory_ids_json: string;
      usage_json: string;
      message_payload_json: string;
      status: string;
    };
    expect(completedToolRow.user_text).toBe("读取设计文档里的工具观察链路");
    expect(completedToolRow.assistant_text).toBe("read_file 返回 ok，工具观察已写入 raw turn。");
    expect(completedToolRow.reasoning_summary).toContain("Validated observed tool payload");
    expect(JSON.parse(completedToolRow.tool_calls_json)).toHaveLength(1);
    expect(JSON.parse(completedToolRow.tool_results_json)).toHaveLength(1);
    expect(JSON.parse(completedToolRow.source_memory_ids_json)).toEqual([complete.l1MemoryId]);
    expect(JSON.parse(completedToolRow.usage_json)).toMatchObject({ inputTokens: 12, outputTokens: 8 });
    expect(JSON.parse(completedToolRow.message_payload_json)).toMatchObject({
      last_observation: { phase: "complete" },
      turn_complete: {
        source_memory_ids: [complete.l1MemoryId]
      }
    });
    expect(completedToolRow.status).toBe("succeeded");

    const observedTrace = db.db.prepare(
      `SELECT memory_value, properties_json
       FROM memories
       WHERE id = ?`
    ).get(observedComplete.l1MemoryIds[0]) as {
      memory_value: string;
      properties_json: string;
    };
    expect(observedTrace.memory_value).toContain("Tool calls:");
    expect(observedTrace.memory_value).toContain("read_file");
    const observedTraceInternal = (JSON.parse(observedTrace.properties_json) as {
      internal_info: {
        source_memory_ids?: string[];
        trace?: {
          tool_calls?: Array<{ name?: string }>;
        };
      };
    }).internal_info;
    expect(observedTraceInternal.source_memory_ids).toEqual([complete.l1MemoryId]);
    expect(observedTraceInternal.trace?.tool_calls?.[0]?.name).toBe("read_file");

    const observedL1MemoryId = observedComplete.l1MemoryIds[0];
    if (!observedL1MemoryId) {
      throw new Error("expected observed complete to create an L1 memory");
    }
    const observedDetail = service.getMemory(observedL1MemoryId) as {
      refs?: {
        rawTurn?: {
          reasoningSummary?: string;
        };
      };
    };
    expect(observedDetail.refs?.rawTurn?.reasoningSummary).toContain("Validated observed tool payload");

    const compact = (await service.compactSession(session.sessionId, {
      summary: "compact summary for design alignment",
      sourceMemoryIds: [complete.l1MemoryId],
      sourceTurnIds: [complete.turnId],
      tokenEstimate: 64
    }));
    if (!compact.rawTurnId || !compact.l1MemoryId) {
      throw new Error("expected compactSession to create raw turn and L1 memory");
    }
    const compactRow = db.db.prepare(
      `SELECT assistant_text, message_payload_json
       FROM raw_turns
       WHERE id = ?`
    ).get(compact.rawTurnId) as {
      assistant_text: string;
      message_payload_json: string;
    } | undefined;
    expect(compactRow?.assistant_text).toBe("compact summary for design alignment");
    const compactPayload = JSON.parse(compactRow!.message_payload_json) as {
      compact?: {
        contextPacketId?: string;
        sourceMemoryIds?: string[];
        tokenEstimate?: number;
      };
    };
    expect(compactPayload.compact?.contextPacketId).toBe(compact.contextPacketId);
    expect(compactPayload.compact?.sourceMemoryIds).toEqual([complete.l1MemoryId]);
    expect(compactPayload.compact?.tokenEstimate).toBe(64);

    const compactDetail = service.getMemory(compact.l1MemoryId);
    const refs = compactDetail.metadata.refs as {
      rawTurn?: {
        rawTurnId?: string;
        assistantText?: string;
      };
    };
    expect(refs.rawTurn?.rawTurnId).toBe(compact.rawTurnId);
    expect(refs.rawTurn?.assistantText).toBe("compact summary for design alignment");
    const compactTraceRow = db.db.prepare(
      `SELECT memory_value, properties_json
       FROM memories
       WHERE id = ?`
    ).get(compact.l1MemoryId) as { memory_value: string; properties_json: string };
    const compactTrace = (JSON.parse(compactTraceRow.properties_json) as {
      internal_info: { trace: { priority?: number } };
    }).internal_info.trace;
    expect(compactTraceRow.memory_value).toContain("Priority: 0.5");
    expect(compactTrace.priority).toBe(0.5);

    expect(compact.changeSeq).toBeGreaterThan(0);
    expect(compact.syncCursor).toMatch(/^cur_/);
    const compactLatestChange = db.db.prepare(
      `SELECT seq, kind, op, source
       FROM memory_change_log
       WHERE namespace_id = (
         SELECT namespace_id
         FROM memory_change_log
         WHERE entity_id = ?
         ORDER BY seq ASC
         LIMIT 1
       )
       ORDER BY seq DESC
       LIMIT 1`
    ).get(compact.rawTurnId) as { seq: number; kind: string; op: string; source: string };
    expect(compact.changeSeq).toBe(compactLatestChange.seq);
    expect(compactLatestChange).toMatchObject({
      kind: "job",
      op: "queued",
      source: "worker.evolution_jobs"
    });
    const compactL3Job = db.db.prepare(
      `SELECT target_memory_id, payload_json
       FROM evolution_jobs
       WHERE job_type = 'l3_abstraction'
         AND json_extract(payload_json, '$.rawTurnId') = ?`
    ).get(compact.rawTurnId) as { target_memory_id: string | null; payload_json: string } | undefined;
    expect(compactL3Job).toBeUndefined();

    const compactWithoutL1 = (await service.compactSession(session.sessionId, {
      summary: "compact summary without l1 materialization",
      createL1: false
    }));
    expect(compactWithoutL1.l1MemoryId).toBeUndefined();
    expect(compactWithoutL1.rawTurnId).toMatch(/^raw_/);
    expect(compactWithoutL1.rawTurnId).not.toBe(compact.rawTurnId);
    expect(compactWithoutL1.changeSeq).toBeGreaterThan(compact.changeSeq!);
    expect(compactWithoutL1.syncCursor).toMatch(/^cur_/);
    const compactWithoutL1LatestChange = db.db.prepare(
      `SELECT MAX(seq) AS seq
       FROM memory_change_log
       WHERE namespace_id = (
         SELECT namespace_id
         FROM memory_change_log
         WHERE entity_id = ?
         ORDER BY seq ASC
         LIMIT 1
       )`
    ).get(compactWithoutL1.rawTurnId) as { seq: number };
    expect(compactWithoutL1.changeSeq).toBe(compactWithoutL1LatestChange.seq);

    const start = (await service.subagentStart({
      sessionId: session.sessionId,
      subagentId: "researcher",
      task: "summarize memory-service-branch design",
      metadata: { source: "memory-service-branch" }
    }));
    expect(start.rawTurnId).toMatch(/^raw_/);
    expect(start.changeSeq).toBeGreaterThan(0);
    expect(start.syncCursor.startsWith("cur_")).toBe(true);
    const subagentStartChange = db.db.prepare(
      `SELECT kind, op, source
       FROM memory_change_log
       WHERE entity_id = ?
       ORDER BY seq DESC
       LIMIT 1`
    ).get(start.rawTurnId) as { kind: string; op: string; source: string };
    expect(subagentStartChange).toEqual({
      kind: "raw_turn",
      op: "created",
      source: "subagent.start"
    });
    const secondStart = (await service.subagentStart({
      sessionId: session.sessionId,
      subagentId: "researcher",
      task: "run a second alignment scan",
      metadata: { source: "memory-service-branch" }
    }));
    expect(secondStart.rawTurnId).toMatch(/^raw_/);
    expect(secondStart.rawTurnId).not.toBe(start.rawTurnId);
    expect(secondStart.changeSeq).toBeGreaterThan(start.changeSeq);
    const subagentComplete = (await service.subagentComplete({
      sessionId: session.sessionId,
      subagentId: "researcher",
      result: "subagent completed alignment scan",
      summary: "alignment scan done",
      metadata: { source: "memory-service-branch" }
    }));
    expect(subagentComplete.changeSeq).toBeGreaterThan(start.changeSeq);
    expect(subagentComplete.syncCursor.startsWith("cur_")).toBe(true);
    const subagentRow = db.db.prepare(
      `SELECT message_payload_json
       FROM raw_turns
       WHERE id = ?`
    ).get(subagentComplete.rawTurnId) as { message_payload_json: string } | undefined;
    const subagentPayload = JSON.parse(subagentRow!.message_payload_json) as {
      subagentComplete?: { metadata?: Record<string, unknown>; summary?: string };
    };
    expect(subagentPayload.subagentComplete?.metadata).toMatchObject({ source: "memory-service-branch" });
    expect(subagentPayload.subagentComplete?.summary).toBe("alignment scan done");
    const subagentCompleteChange = db.db.prepare(
      `SELECT kind, op, source
       FROM memory_change_log
       WHERE entity_id = ?
         AND source = 'subagent.complete'
       ORDER BY seq DESC
       LIMIT 1`
    ).get(subagentComplete.rawTurnId) as { kind: string; op: string; source: string };
    expect(subagentCompleteChange).toEqual({
      kind: "raw_turn",
      op: "updated",
      source: "subagent.complete"
    });

    const auditCount = db.db.prepare(
      `SELECT COUNT(*) AS count
       FROM audit_logs
       WHERE session_id = ?`
    ).get(session.sessionId) as { count: number };
    expect(auditCount.count).toBeGreaterThanOrEqual(2);
    db.close();
  });
});
