import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { createMockProjectGateway } from "../../scripts/mock-project-memory-gateway.mjs";
import { createHttpCloudClient } from "../../App/backend/src/adapters/outbound/cloud-client/http-cloud-client.js";
import { createHttpMemoryClient } from "../../App/backend/src/adapters/outbound/memory-client/http-memory-client.js";
import { createCollabService } from "../../App/backend/src/services/collab-service.js";
import { registerProjectMemoryRoutes } from "../../App/backend/src/adapters/inbound/local-api/routes/project-memory.js";
import { createAppStateStore } from "../../App/backend/src/infrastructure/app-state-store/index.js";
import { ProjectMemoryService } from "../../App/backend/src/services/project-memory/service.js";
import { LinkedProjectMemory } from "../../App/backend/src/services/project-memory/linked-sessions.js";
import { projectMemoryTestApp } from "../../App/backend/src/tests/project-memory-app.js";
import { completeSourceTurn, openRuntimeSession, startRuntimeTurn } from "../../Memory/src/agent-source/integration/workspace-bridge/runtime.js";
import { listenMemoryHttpServer, closeMemoryHttpServer } from "../../Memory/src/server/http.js";
import { DesktopProjectMemory } from "../../Memory/src/server/project-memory.js";
import { runCommand } from "../../Memory/src/cli/commands.js";
import { RETRIEVAL_FILTER_PROMPT } from "../../Memory/src/algorithm/plugin-algorithms.js";
import type { LlmClient, LlmCompletionOptions, LlmMessage } from "../../Memory/src/model/types.js";
import { createMemoryServiceFixture, LEGACY_TEST_CONFIG } from "../../Memory/tests/fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
afterEach(async () => { vi.unstubAllEnvs(); await fixture.cleanup(); });

it("connects Memmy task choices to the real Memory session IDs over local HTTP", async () => {
  const { service, root } = fixture.createTestService({ config: LEGACY_TEST_CONFIG });
  const { url, server } = await listenMemoryHttpServer({ service, apiKey: "memory-test", port: 0, startAgentSourceAutomation: false });
  const state = createAppStateStore({ databasePath: join(root, "desktop.db") });
  try {
    const local = createHttpMemoryClient({ baseUrl: url, token: "memory-test", timeoutMs: 3000, maxRetries: 0 });
    const namespace = { source: "memmy-agent", profileId: "default", sessionKey: "websocket:chat-1" };
    const first = service.openSession({ namespace });
    service.closeSession(first.sessionId, { namespace });
    const second = service.openSession({ namespace });
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(await local.desktopTaskId!(first.sessionId)).toBe("chat-1");
    expect(await local.desktopTaskId!(second.sessionId)).toBe("chat-1");
    const board = vi.fn(async () => Response.json({ code: 0, data: {} }));
    const collab = createCollabService({
      getAccount: () => ({ accountId: "a", credential: "test-only" }),
      cloudBaseUrl: "https://cloud.test.invalid", projectsDir: join(root, "projects"),
      localSessions: null, agentSessionsDir: join(root, "tasks"), fetcher: board
    });
    await collab.bindLocalProject("A", "local");
    await collab.setTaskSharing("A", "chat-1", true, "project_info");
    const projectMemory = vi.fn(async () => ({ task_id: "accepted" }));
    const account = { id: "a", credential: "test-only" };
    const memory = new ProjectMemoryService(state.db, () => account, { projectMemory });
    memory.setTaskAccess(async (project, _, session) => {
      const id = await local.desktopTaskId!(session.conversation_id);
      const choice = await collab.getTaskSharing(project, id!);
      return choice.shared || choice.shareMode === "project_info";
    });
    memory.scope.replace("a", "A", [], [root]);
    const session = { source: namespace.source, conversation_id: second.sessionId, cwd: root };
    memory.scope.open("a", session);
    const capture = (turn_id: string) => {
      memory.scope.projects("a", session, turn_id, true);
      return memory.add(account, { ...session, turn_id, submission_id: turn_id, messages: [{ role: "user", content: "one" }] });
    };
    await capture("1");
    expect(projectMemory).toHaveBeenCalledWith("test-only", "POST", "add", expect.objectContaining({
      conversation_id: `memmy-agent:${second.sessionId}`
    }));
    await collab.setTaskSharing("A", "chat-1", false);
    expect(await capture("2")).toEqual({ submissions: [] });
    expect(projectMemory).toHaveBeenCalledTimes(1);
    expect(board).not.toHaveBeenCalled();
  } finally {
    state.close();
    await closeMemoryHttpServer(server);
  }
});

it.each(["turns/start", "memory/search"])("starts local and project recall in parallel for %s", async endpoint => {
  const { service } = fixture.createTestService({ config: LEGACY_TEST_CONFIG });
  const projects = new DesktopProjectMemory();
  let release!: () => void;
  const running = new Promise<void>(resolve => { release = resolve; });
  const remote = vi.spyOn(projects, "call").mockImplementation(async path => {
    if (path !== "search") return {};
    await running;
    return { project_mem: { topics: [], decisions: [], experiences: [], timelines: [], episodes: [],
      messages: [{ project_id: "A", conversation_id: "conv", message_id: "m1", content: "restored-v1", relativity: 1 }] } };
  });
  const { url, server } = await listenMemoryHttpServer({ service, projectMemory: projects, apiKey: "memory-test", port: 0, startAgentSourceAutomation: false });
  const post = (path: string, body: object) => fetch(`${url}/api/v1/${path}`, {
    method: "POST", headers: { authorization: "Bearer memory-test", "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  try {
    const opened = await post("sessions/open", { source: "memmy-agent", sessionId: "parallel" });
    const { sessionId } = await opened.json();
    const startTurn = service.startTurn.bind(service);
    const search = service.search.bind(service);
    const local = endpoint === "turns/start"
      ? vi.spyOn(service, "startTurn").mockImplementationOnce(async request => { await running; return startTurn(request); })
      : vi.spyOn(service, "search").mockImplementationOnce(async request => { await running; return search(request); });
    const pending = post(endpoint, { source: "memmy-agent", sessionId, query: "restored-v1",
      ...(endpoint === "memory/search" ? { turnId: "active-turn" } : {}) });
    try {
      await vi.waitFor(() => {
        expect(local).toHaveBeenCalledTimes(1);
        expect(remote).toHaveBeenCalledWith("search", expect.objectContaining({ turn_id: expect.any(String) }));
      });
    } finally {
      release();
    }
    const response = await pending;
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(200);
    expect(endpoint === "turns/start" ? data.injectedContext.markdown : data.injectedContext).toContain("restored-v1");
  } finally {
    await closeMemoryHttpServer(server);
  }
});

it.each(["turns/start", "memory/search"])("ranks eight local and five project candidates once before taking five for %s", async endpoint => {
  const query = "pytest fixture compatibility. " + "Implementation background. ".repeat(20) + "Check the current package export rule.";
  const rankingCalls: string[] = [];
  let projectsAvailable = true;
  let keepFew = false;
  const llm: LlmClient = {
    config: { ...LEGACY_TEST_CONFIG.summary, provider: "host", model: "joint-recall-test" },
    isConfigured: () => true,
    status: () => ({ provider: "host", model: "joint-recall-test", configured: true, remote: false }),
    complete: async () => "{}",
    async completeJson<T extends Record<string, unknown>>(messages: LlmMessage[], { operation }: LlmCompletionOptions) {
      if (operation === "retrieval.retrieval.query.extract.v3") {
        return { queryVecText: query, keywords: ["pytest", "fixture"] } as T;
      }
      if (operation !== `retrieval.${RETRIEVAL_FILTER_PROMPT.id}.v${RETRIEVAL_FILTER_PROMPT.version}`) return {} as T;
      const prompt = messages.at(-1)!.content;
      rankingCalls.push(prompt);
      const projects = [...prompt.matchAll(/^(\d+)\. \[PROJECT /gm)].map(match => Number(match[1]));
      const locals = [...prompt.matchAll(/^(\d+)\. \[LOCAL /gm)].map(match => Number(match[1]));
      if (!projects.length) return { ranked: [1] } as T;
      expect(projects).toHaveLength(5);
      expect(locals).toHaveLength(8);
      return { ranked: keepFew ? [projects[1], locals[6]] :
        [locals[6], locals[0], projects[4], projects[1], projects[2], locals[1]] } as T;
    }
  };
  const { db, service } = fixture.createTestService({
    llm,
    config: {
      ...LEGACY_TEST_CONFIG,
      algorithm: {
        ...LEGACY_TEST_CONFIG.algorithm, enableQueryRewrite: false,
        retrieval: { ...LEGACY_TEST_CONFIG.algorithm.retrieval, relativeThresholdFloor: 0, minRecallScore: 0, smartSeed: false }
      }
    }
  });
  const namespace = { source: "memmy-agent", profileId: "joint-recall", userId: "joint-recall" };
  for (const subject of ["logging", "tokens", "paths", "database", "encoding", "output", "signals", "runtime", "settings", "plugins"]) {
    service.addMemory({ namespace, layer: "L2", title: `Pytest fixture ${subject}`, content: `Pytest fixture compatibility for ${subject}.` });
  }
  await service.runWorkerOnce(50);
  const projectRows = (prefix: string) => Array.from({ length: 5 }, (_, i) => ({
    project_id: "A", id: `${prefix}_${i}`, content: `Project ${prefix} evidence ${i}.`,
    sources: [{ user_ids: ["author-internal"], conversation_id: "conversation-internal" }]
  }));
  const projects = new DesktopProjectMemory();
  const remote = vi.spyOn(projects, "call").mockImplementation(async path => path === "search" && projectsAvailable
    ? { project_mem: { topics: projectRows("topic"), decisions: projectRows("decision") } } : {});
  const { url, server } = await listenMemoryHttpServer({ service, projectMemory: projects, apiKey: "memory-test", port: 0, startAgentSourceAutomation: false });
  const post = async (path: string, body: object) => {
    const response = await fetch(`${url}/api/v1/${path}`, {
      method: "POST", headers: { authorization: "Bearer memory-test", "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    const output = await response.json();
    expect(response.status, JSON.stringify(output)).toBe(200);
    return output;
  };
  try {
    const { sessionId } = await post("sessions/open", { source: namespace.source, namespace, sessionId: "joint" });
    const request = { source: namespace.source, namespace, sessionId, turnId: "joint-turn", adapterId: "joint-test",
      requestId: "rank-top-five", query, limit: 5, layers: ["L2"], verbose: true };
    const result = await post(endpoint, request);
    const data = endpoint === "turns/start" ? result : result.debug;
    expect(remote).toHaveBeenCalledWith("search", expect.objectContaining(
      endpoint === "turns/start" ? { limit: 8, include_index: true } : { limit: 5 }
    ));
    expect(rankingCalls).toHaveLength(1);
    expect(rankingCalls[0]).not.toContain("Project decision evidence");
    expect(rankingCalls[0]).toContain("Project topic evidence 4.");
    expect(rankingCalls[0]).toContain("Check the current package export rule.");
    expect(rankingCalls[0]).not.toMatch(/(?:id: (?:topic_|policy_)|sources:|user_ids|conversation-internal|author-internal)/);
    expect(data.projectMemory.selectedIds).toEqual([
      expect.stringMatching(/^memory-policy_/), expect.stringMatching(/^memory-policy_/), "topic_4",
      "topic_1", "topic_2"
    ]);
    expect(data.projectMemory.blocks[1]).toContain("Pytest fixture");
    expect(data.projectMemory.blocks[2]).toContain("id: topic_4");
    expect(data.projectMemory.blocks[2]).toContain("Project topic evidence 4.");
    expect(data.projectMemory.blocks[2]).not.toMatch(/author-internal|conversation-internal/);
    const markdown = endpoint === "turns/start" ? result.injectedContext.markdown : result.injectedContext;
    expect(data.projectMemory.header).toMatch(/^# Recalled historical evidence\n\n/);
    expect(markdown).toBe([data.projectMemory.header, ...data.projectMemory.blocks, data.projectMemory.followUp].join("\n\n"));
    expect(data.projectMemory.followUp).toContain("memmy_memory_get(id)");
    expect(data.sourceMemoryIds).toHaveLength(2);
    expect(db.db.prepare("SELECT injected_memory_ids_json FROM recall_events WHERE id=?").get(data.searchEventId)?.injected_memory_ids_json)
      .toBe(JSON.stringify(data.sourceMemoryIds));

    const same = await post(endpoint, request);
    expect((endpoint === "turns/start" ? same : same.debug).projectMemory.selectedIds).toEqual(data.projectMemory.selectedIds);
    expect(rankingCalls).toHaveLength(1);

    const nextTurn = await post(endpoint, { ...request, turnId: "next-joint-turn", requestId: "rank-next-turn" });
    expect((endpoint === "turns/start" ? nextTurn : nextTurn.debug).projectMemory.selectedIds).toEqual(data.projectMemory.selectedIds);
    expect(remote).toHaveBeenCalledWith("search", expect.objectContaining({ turn_id: "next-joint-turn" }));
    expect(rankingCalls).toHaveLength(1);

    keepFew = true;
    const fewer = await post(endpoint, { ...request, query: query + " cases", requestId: "rank-fewer" });
    expect((endpoint === "turns/start" ? fewer : fewer.debug).projectMemory.selectedIds).toHaveLength(2);
    expect(rankingCalls).toHaveLength(2);

    projectsAvailable = false;
    const replay = await post(endpoint, request);
    const replayData = endpoint === "turns/start" ? replay : replay.debug;
    expect(replayData.searchEventId).toBe(data.searchEventId);
    expect(replayData.projectMemory).toBeUndefined();
    expect(replayData.hits).toHaveLength(1);
    expect(rankingCalls).toHaveLength(3);
    expect(rankingCalls[2]).not.toContain("[PROJECT ");
    expect(rankingCalls[2]).not.toContain("memory.add:");
  } finally {
    await closeMemoryHttpServer(server);
  }
});

it("writes evaluation messages locally and to the configured project without a desktop or directory binding", async () => {
  const gateway = createMockProjectGateway();
  const submissions: Array<{ project_ids: string[]; submission_id: string; messages: Array<{ role: string; content: string }> }> = [];
  let dropFirstReceipt = true;
  let overTokenLimit = false;
  gateway.addHook("preHandler", async (request, reply) => {
    expect(request.headers.authorization).toBe("Bearer evaluation-token");
    submissions.push(request.body as typeof submissions[number]);
    if (overTokenLimit) return reply.code(413).send({ code: 40305, message: "Input token limit exceeded" });
  });
  gateway.addHook("onSend", async (_request, reply, payload) => {
    if (!dropFirstReceipt) return payload;
    dropFirstReceipt = false;
    reply.code(503);
    return JSON.stringify({ code: 503, message: "Receipt temporarily unavailable" });
  });
  const gatewayUrl = await gateway.listen({ host: "127.0.0.1", port: 0 });
  const { service, root, db } = fixture.createTestService({ config: {
    ...LEGACY_TEST_CONFIG,
    projectMemory: { evaluationDualWrite: true, gatewayUrl, projectId: "evaluation-project" }
  } });
  vi.stubEnv("MEMMY_PROJECT_MEMORY_GATEWAY_TOKEN", "evaluation-token");
  vi.stubEnv("MEMMY_RUNTIME_CONFIG_PATH", join(root, "unavailable-desktop.json"));
  const { url, server } = await listenMemoryHttpServer({ service, apiKey: "evaluation-local-test", port: 0, startAgentSourceAutomation: false });
  const post = (path: string, body: object) => fetch(`${url}/api/v1/${path}`, {
    method: "POST", headers: { authorization: "Bearer evaluation-local-test", "content-type": "application/json" }, body: JSON.stringify(body)
  });
  try {
    const source = "memmy-agent";
    const session = await post("sessions/open", { source, sessionId: "evaluation" });
    const { sessionId } = await session.json();
    const turn = { source, sessionId, query: "What is the evaluation result?", answer: "Passed." };
    const missingReceipt = await post("turns/turn-1/complete", turn);
    expect(missingReceipt.status).toBe(500);
    expect((await missingReceipt.json()).error.message).toContain("Local memory was saved");
    expect(db.db.prepare("SELECT count(*) AS count FROM raw_turns WHERE session_id=? AND turn_id=?")
      .get(sessionId, "turn-1")?.count).toBe(1);

    const retried = await post("turns/turn-1/complete", turn);
    const stored = await retried.json();
    expect(retried.status, JSON.stringify(stored)).toBe(200);
    expect(stored.l1MemoryId).toBeTruthy();
    expect(stored.projectMemory.submissions).toEqual([expect.objectContaining({
      project_id: "evaluation-project", task_id: expect.any(String)
    })]);
    expect(submissions).toHaveLength(2);
    expect(submissions[0]).toEqual(submissions[1]);
    expect(submissions[0]).toMatchObject({ project_ids: ["evaluation-project"], messages: [
      { role: "user", content: turn.query }, { role: "assistant", content: turn.answer }
    ] });

    const add = { source, sessionId, content: "A single evaluation message", adapterId: "evaluation", requestId: "message-1" };
    const direct = await post("memory/add", add);
    const directMemory = await direct.json();
    expect(direct.status, JSON.stringify(directMemory)).toBe(200);
    expect(directMemory.memoryLayer).toBe("L1");
    expect(directMemory.projectMemory.submissions[0].task_id).toBeTruthy();
    expect((await (await post("memory/add", add)).json()).projectMemory).toEqual(directMemory.projectMemory);
    expect(submissions[2]).toEqual(submissions[3]);
    expect(submissions[2]!.messages).toMatchObject([{ role: "user", content: add.content }]);
    const cancelled = await post("turns/cancelled/complete", { ...turn, status: "cancelled" });
    expect(cancelled.status).toBe(400);
    expect(submissions).toHaveLength(4);

    const namespace = { source: "codex", profileId: "default", sessionKey: "native-evaluation" };
    const nativeSession = await post("sessions/open", { source: "codex", namespace });
    const native = await post("source-turns/complete", {
      source: "codex", namespace, sessionId: (await nativeSession.json()).sessionId, channel: "hook",
      query: "A native evaluation question", answer: "A native evaluation answer",
      sourceTurn: { ...namespace, conversationId: namespace.sessionKey, turnId: "native-turn",
        startedAt: "2099-01-01T10:00:00.000Z", completedAt: "2099-01-01T10:01:00.000Z",
        sequence: 1, completionEvidence: "final_answer:native-turn" }
    });
    const nativeResult = await native.json();
    expect(native.status, JSON.stringify(nativeResult)).toBe(200);
    expect(nativeResult.status).toBe("stored");
    expect(nativeResult.projectMemory.submissions[0].project_id).toBe("evaluation-project");
    expect(submissions).toHaveLength(5);

    const embedded = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const picture = await post("turns/embedded/complete", {
      ...turn, query: `Check ${embedded} here`, projectImages: ["data:image/jpeg;base64,/9j/AAAA"]
    });
    expect(picture.status).toBe(200);
    expect(submissions[5]!.messages[0]!.content).toEqual([
      { type: "text", text: "Check [image 1] here" }, { type: "image_url", image_url: { url: embedded } }
    ]);

    overTokenLimit = true;
    const rejected = await post("turns/too-long/complete", turn);
    expect(rejected.status).toBe(413);
    expect((await rejected.json()).error).toMatchObject({ code: "invalid_argument", message: expect.stringContaining("40305") });
    expect(submissions).toHaveLength(7);
  } finally {
    await closeMemoryHttpServer(server);
    await gateway.close();
  }
});

it("keeps a Codex hook's native identity through Memory v2, including exclusions and subsequent linked scans", async () => {
  const { service, root } = fixture.createTestService({ config: LEGACY_TEST_CONFIG });
  const state = createAppStateStore({ databasePath: join(root, "desktop.db") });
  const gateway = vi.fn(async (_token, _method, path, body) => {
    if (path === "add") return { task_id: "received" };
    if (path === "index") return { projects: [{ project_id: "space", topics: [] }] };
    return { project_mem: { topics: [{ project_id: "space", id: "topic_linked", topic_summary: "HTTP 409" }] } };
  });
  const memory = new ProjectMemoryService(state.db, () => ({ id: "test", credential: "test-only" }), { projectMemory: gateway });
  const linked = new LinkedProjectMemory({
    db: state.db, memory, getCollabAccount: () => ({ accountId: "test", credential: "test-only" }),
    agentAccess: async () => ({ granted: true, disabledAgents: [] }),
    reader: { codexAssignment: () => ({ groupId: "B" }), available: vi.fn(), read: vi.fn(), readMany: vi.fn() },
    collab: { getLinks: async () => ({ groups: [{ sourceId: "codex", groupId: "B", excluded: ["private"] }], sessions: [] }),
      listLocalSessions: vi.fn() }
  });
  const desktop = projectMemoryTestApp(memory);
  const baseUrl = await desktop.listen({ host: "127.0.0.1", port: 0 });
  const config = join(root, "desktop-runtime.json");
  writeFileSync(config, JSON.stringify({ baseUrl, localToken: "local" }));
  vi.stubEnv("MEMMY_RUNTIME_CONFIG_PATH", config);
  const { url, server } = await listenMemoryHttpServer({ service, apiKey: "memory-test", port: 0, startAgentSourceAutomation: false });
  try {
    const workspaceRoot = join(root, "Local_Cloud_Co");
    mkdirSync(workspaceRoot);
    memory.scope.replace("test", "space", [], [join(root, "memos项目协作")]);
    await linked.save("space");
    const configUrl = pathToFileURL(join(root, "hook-config.json"));
    writeFileSync(configUrl, JSON.stringify({ memmy_config_path: join(root, "missing.yaml"), endpoint: url,
      token: "memory-test", workspaceHostId: "a".repeat(64) }));
    for (const conversationId of ["private", "new"]) {
      const session = await openRuntimeSession({ configUrl, source: "codex", adapterId: "memmy-codex-hook",
        sessionKey: "codex-memory-" + conversationId, workspaceRoot, transition: "allow_legacy_rollover" });
      expect(session?.protocol).toBe("v2");
      const query = "HTTP 409", answer = "Check status before retry.";
      const turnId = "native-" + conversationId;
      const start = await startRuntimeTurn(session!, "recall-" + conversationId, query);
      const result = await completeSourceTurn({ configUrl, sessionId: session!.sessionId, recallTurnId: String(start.turnId),
        turn: { source: "codex", profileId: "default", conversationId, turnId, query, answer, status: "succeeded",
          toolCalls: [], toolResults: [], startedAt: "2099-01-01T10:00:00.000Z", completedAt: "2099-01-01T10:01:00.000Z",
          sequence: 1, completionEvidence: "final_answer:" + turnId } });
      if (conversationId === "private") {
        expect(gateway).not.toHaveBeenCalled();
        continue;
      }
      expect(start.projectMemory).toMatchObject({ selectedIds: expect.arrayContaining(["topic_linked"]) });
      expect(result.projectMemory).toMatchObject({ submissions: [{ task_id: "received" }] });
      await memory.queueLinkedTurns("space", "test-only", { source: "codex", conversation_id: conversationId },
        [{ id: turnId, messages: [{ role: "user", content: query }, { role: "assistant", content: answer }] }], "B");
      await memory.retryPending();
      for (const path of ["search", "add"]) {
        const requests = gateway.mock.calls.filter(call => call[2] === path);
        expect(requests).toHaveLength(1);
        expect(requests[0]![3]).toMatchObject({ conversation_id: "codex:new", project_ids: ["space"] });
      }
    }

    // The CLI has only CODEX_THREAD_ID, not the Memory v2 session id. Both spaces link B,
    // and a different folder binding at the CLI's cwd must not override the launch folder.
    await linked.save("second");
    memory.scope.replace("test", "wrong-folder", [], [process.cwd()]);
    const cli = (command: string, ...args: string[]) => runCommand({
      argv: [command, "HTTP 409", ...args, "--url", url, "--token", "memory-test"]
    });
    gateway.mockClear();
    vi.stubEnv("CODEX_THREAD_ID", "private");
    await cli("search", "--source", "codex");
    await cli("add", "--source", "codex");
    expect(gateway).not.toHaveBeenCalled();
    vi.stubEnv("CODEX_THREAD_ID", "new");
    await cli("search");
    const added = await cli("add");
    expect(gateway.mock.calls.filter(call => call[2] === "search").map(call => call[3].project_ids))
      .toEqual([["second", "space"]]);
    expect(gateway.mock.calls.filter(call => call[2] === "add").map(call => call[3].project_ids).sort())
      .toEqual([["second"], ["space"]]);
    expect(added).toMatchObject({ projectMemory: { submissions: [{ project_id: "second" }, { project_id: "space" }] } });
  } finally {
    await closeMemoryHttpServer(server);
    await desktop.close();
    state.close();
  }
}, 30000);

it("captures a Memmy turn, recalls it from Codex, and routes a native completion to both projects", async () => {
  const { service, root } = fixture.createTestService({
    config: LEGACY_TEST_CONFIG,
    configLoader: () => ({ config: { ...LEGACY_TEST_CONFIG, algorithm: { ...LEGACY_TEST_CONFIG.algorithm, enableMemoryAdd: false } } })
  });
  const state = createAppStateStore({ databasePath: join(root, "desktop.db") });
  const mock = createMockProjectGateway();
  const writes: unknown[] = [];
  const searches: unknown[] = [];
  mock.addHook("preHandler", async request => {
    if (request.url === "/api/memmy/project-memory/add") writes.push(request.body);
    if (request.url === "/api/memmy/project-memory/search") searches.push(request.body);
  });
  const gateway = await mock.listen({ host: "127.0.0.1", port: 0 });
  vi.stubEnv("MEMMY_PROJECT_MEMORY_GATEWAY_URL", gateway);
  const desktop = Fastify();
  const projectMemory = new ProjectMemoryService(state.db, () => ({ id: "test", credential: "test-only" }), createHttpCloudClient({ baseUrl: gateway }));
  registerProjectMemoryRoutes(desktop, { services: { projectMemory } as never, authenticateRuntimeToken: async (req, res) => {
    if (req.headers["x-memmy-local-token"] !== "local-test") await res.code(401).send({});
  } });
  const desktopUrl = await desktop.listen({ host: "127.0.0.1", port: 0 });
  const config = join(root, "desktop-runtime.json");
  writeFileSync(config, JSON.stringify({ baseUrl: desktopUrl, localToken: "local-test" }));
  vi.stubEnv("MEMMY_RUNTIME_CONFIG_PATH", config);
  const { url, server } = await listenMemoryHttpServer({ service, apiKey: "memory-test", port: 0, startAgentSourceAutomation: false });
  const post = async (endpoint: string, body: object) => {
    const res = await fetch(url + "/api/v1/" + endpoint, { method: "POST",
      headers: { authorization: "Bearer memory-test", "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json();
    expect(res.status, JSON.stringify(data)).toBe(200);
    return data;
  };
  try {
    vi.stubEnv("MEMMY_AGENT_DATA_DIR", root);
    const bound = join(root, "repo", "api"), sibling = join(root, "repo", "api-old"), onlyA = join(root, "repo", "a-only");
    mkdirSync(join(bound, "src"), { recursive: true });
    mkdirSync(onlyA, { recursive: true });
    const hookConfig = join(root, "hook-config.json");
    writeFileSync(hookConfig, JSON.stringify({ memmy_config_path: join(root, "missing.yaml"), endpoint: url, token: "memory-test", workspaceHostId: "a".repeat(64) }));
    mkdirSync(join(root, "webui"), { recursive: true });
    writeFileSync(join(root, "webui/projects.json"), JSON.stringify({ projects: [{ id: "workspace-1", root_path: bound, state: "active" }] }));
    for (const project_id of ["A","B"]) {
      const res = await fetch(desktopUrl + "/api/project-memory/bindings", { method: "PUT",
        headers: { "x-memmy-local-token": "local-test", "content-type": "application/json" },
        body: JSON.stringify({ project_id, workspace_ids: project_id === "A" ? ["workspace-1"] : [], folder_paths: project_id === "B" ? [bound] : [onlyA] }) });
      expect(res.status).toBe(200);
    }
    const source = "memmy-agent", query = "Which response means duplicate share?", answer = "HTTP 409";
    const memmy = await post("sessions/open", { source, sessionId: "memmy-1", workspaceId: "workspace-1" });
    const turn = { source, sessionId: memmy.sessionId, turnId: "turn-1", query };
    expect((await post("turns/start", turn)).projectImagesEnabled).toBe(true);
    const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const stored = await post("turns/turn-1/complete", { ...turn, answer, projectImages: [image],
      toolCalls: [{ id: "call-1", name: "rollback", input: { version: "v1" } }], toolResults: [{ toolCallId: "call-1", output: "restored-v1" }] });
    expect(stored.projectMemory.submissions.map(x => x.project_id)).toEqual(["A","B"]);
    expect(writes).toHaveLength(2);
    for (const write of writes) expect(write).toMatchObject({ messages: expect.arrayContaining([
      expect.objectContaining({ role: "user", content: [{ type: "text", text: query }, { type: "image_url", image_url: { url: image } }] })
    ]) });
    expect(JSON.stringify(service.storedTurnForProjectMemory(stored.rawTurnId))).not.toContain("data:image");
    const taskId = stored.projectMemory.submissions[0].task_id;
    const status = await fetch(desktopUrl + "/api/project-memory/status/" + encodeURIComponent(taskId), {
      headers: { "x-memmy-local-token": "local-test" },
    });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      task_id: taskId, status: "completed",
      memory_views: { project: { memory_ids: [expect.stringMatching(/^topic_/)], open_episode_messages: 0 } },
    });

    const codex = await post("sessions/open", { source: "codex", sessionId: "codex-2", namespace: { source: "codex", profileId: "default", sessionKey: "codex-2" }, workspacePath: join(bound, "src") });
    const input = { source: "codex", sessionId: codex.sessionId, turnId: "hook-turn", query: "409" };
    const recall = await post("turns/start", input);
    expect(recall.injectedContext.markdown).toContain("HTTP 409");
    expect(recall.projectMemory.selectedIds.filter(id => id.startsWith("topic_")).length).toBeGreaterThanOrEqual(2);
    expect((await post("memory/search", input)).injectedContext).toContain("HTTP 409");
    expect((await post("project-memory/item", { ...input, memory_id: recall.projectMemory.selectedIds.find(id => id.startsWith("topic_")) })).content.topic_summary).toBe(answer);
    const openedA = await post("sessions/open", { source: "codex", sessionId: "codex-only-a", workspacePath: onlyA });
    const inputA = { ...input, sessionId: openedA.sessionId, turnId: "message-turn" };
    await post("turns/start", inputA);
    const toolSearch = await post("memory/search", { ...inputA, query: "restored-v1", verbose: true });
    expect(toolSearch.injectedContext).toContain("restored-v1");
    const messageId = toolSearch.debug.projectMemory.selectedIds.find(id => /^[a-f0-9]{32}$/.test(id));
    expect(messageId).toBeDefined();
    const sourceConversation = "memmy-agent:memmy-1";
    expect(state.db.prepare("SELECT origin FROM project_memory_references WHERE project=? AND memory=? AND kind='message'")
      .get("A", messageId)?.origin).toBe(sourceConversation);
    expect(await post("project-memory/item", { ...inputA, memory_id: messageId }))
      .toMatchObject({ kind: "message", memory_id: messageId, content: "restored-v1" });

    // A turn recorded by an older client can still open its scoped window reference.
    const windowId = "w-" + messageId;
    state.db.prepare("INSERT INTO project_memory_references(account,source,conversation,turn,project,memory,origin,kind) VALUES(?,?,?,?,?,?,?,?)")
      .run("test", input.source, input.sessionId, input.turnId, "A", windowId, sourceConversation, "window");
    const detail = await post("project-memory/item", { ...input, project_id: "A", memory_id: windowId });
    expect(detail.kind).toBe("window");
    expect(detail.content.content).toContain("rollback");
    expect(detail.content.content).toContain("restored-v1");
    expect(detail.content.source_refs.map(ref => ref.source_path)).toEqual([
      "/tool_calls/0/function/arguments", "/content"
    ]);
    const inputSource = detail.content.source_refs[0];
    const inputPage = await post("project-memory/item", {
      ...input, project_id: "A", memory_id: windowId,
      source_read: { message_id: inputSource.message_id, source_path: inputSource.source_path, limit: 64 }
    });
    expect(inputPage.kind).toBe("source");
    expect(inputPage.content.content).toBe('{"version":"v1"}');

    const startTurn = vi.spyOn(service, "startTurn").mockRejectedValueOnce(new Error("local recall unavailable"));
    try {
      const implicitTurn = await post("turns/start", { source: inputA.source, sessionId: inputA.sessionId, query: "restored-v1" });
      expect(implicitTurn.turnId).toMatch(/^turn_/);
      expect(implicitTurn.status).toContain("local_unavailable");
      expect(implicitTurn.injectedContext.markdown).toContain("restored-v1");
      expect(implicitTurn.projectMemory.selectedIds).toContain(messageId);
    } finally {
      startTurn.mockRestore();
    }

    const native = await post("source-turns/complete", { ...input, query: "HTTP 409 retry timing", answer: "Check status before retry.",
      recallTurnId: "hook-turn", channel: "hook", namespace: { source: "codex", profileId: "default", sessionKey: "codex-2" },
      sourceTurn: { source: "codex", profileId: "default", conversationId: "codex-2", turnId: "native-turn",
        startedAt: "2099-01-01T10:00:00.000Z", completedAt: "2099-01-01T10:01:00.000Z", sequence: 1, completionEvidence: "final_answer:native-turn" } });
    expect(native.projectMemory.submissions.map(x => x.project_id)).toEqual(["A","B"]);
    for (const [sessionId, meta, boundProjects] of [
      ["sibling", { launchFolder: sibling, workspaceRoots: [bound, sibling] }, []],
      ["editor", { launchFolder: null, workspaceRoots: [sibling, join(bound, "src"), bound] }, ["A", "B"]],
      ["unknown", { launchFolder: null }, []],
      ["first-prompt", { launchFolder: null }, ["A", "B"]],
    ] as const) {
      const namespace = { source: "cursor", profileId: "default", userId: "__memmy_device_memory__", sessionKey: sessionId };
      const opened = await openRuntimeSession({
        source: "cursor", configUrl: pathToFileURL(hookConfig), sessionKey: sessionId, workspaceRoot: bound,
        launchFolder: meta.launchFolder, workspaceRoots: "workspaceRoots" in meta ? [...meta.workspaceRoots] : undefined,
        transition: "allow_legacy_rollover"
      });
      expect(opened?.protocol).toBe("v2");
      const start = { source: "cursor", namespace: { ...namespace, projectId: opened!.projectId },
        sessionId: opened!.sessionId, turnId: "turn-" + sessionId, query: "409",
        contextHints: sessionId === "first-prompt" ? { workspaceDir: bound } : undefined };
      const recalled = await post("turns/start", start);
      expect(!!recalled.projectImagesEnabled).toBe(boundProjects.length > 0);
      const selected: string[] = recalled.projectMemory?.selectedIds ?? [];
      const projectForTopic = state.db.prepare("SELECT project FROM project_memory_references WHERE account=? AND source=? AND conversation=? AND turn=? AND memory=?");
      expect([...new Set(selected.filter(id => id.startsWith("topic_")).map(id =>
        projectForTopic.get("test", start.source, start.sessionId, start.turnId, id)?.project))].sort()).toEqual(boundProjects);
      const completed = await post("turns/" + start.turnId + "/complete", { ...start, answer: "Recorded " + sessionId });
      expect(completed.projectMemory.submissions.map(s => s.project_id)).toEqual(boundProjects);
    }
    const raw = image.split(",")[1]!;
    const other = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    const embedded = { ...turn, turnId: "inline-image",
      query: `<memmy_project_quote>data:image/jpeg;base64,/9j/AAAA</memmy_project_quote>比较${image}和${other}，再看${raw}` };
    const cleanQuery = "比较[image 1]和[image 2]，再看[image 1]";
    writes.length = 0;
    searches.length = 0;
    expect((await post("turns/start", embedded)).projectImagesEnabled).toBe(true);
    expect(searches[0]).toMatchObject({ query: cleanQuery });
    const completed = await post("turns/inline-image/complete", { ...embedded, answer, projectImages: [other, image] });
    expect(service.storedTurnForProjectMemory(completed.rawTurnId).userText).toBe(cleanQuery);
    expect(writes).toHaveLength(2);
    for (const write of writes) expect(write).toMatchObject({ messages: expect.arrayContaining([
      expect.objectContaining({ role: "user", content: [
        { type: "text", text: cleanQuery }, { type: "image_url", image_url: { url: image } },
        { type: "image_url", image_url: { url: other } }
      ] })
    ]) });
    const readOnly = { ...turn, turnId: "readonly" };
    await post("turns/start", readOnly);
    service.reloadConfig({ restartFailedProcessing: false });
    expect((await post("turns/readonly/complete", { ...readOnly, answer })).projectMemory).toBeUndefined();
  } finally {
    await closeMemoryHttpServer(server); await desktop.close(); await mock.close(); state.close();
  }
}, 30000);

it("routes CLI add and get by workspace, gives a registered session priority, and retries the cloud write", async () => {
  const { service, root } = fixture.createTestService({ config: LEGACY_TEST_CONFIG });
  const state = createAppStateStore({ databasePath: join(root, "desktop.db") });
  const gateway = Fastify();
  const desktop = Fastify();
  const submissions: Record<string, unknown>[] = [];
  const reads: string[] = [];
  let offline = false;
  gateway.post("/api/memmy/project-memory/add", (request, reply) => {
    submissions.push(request.body as Record<string, unknown>);
    if (offline) return reply.code(503).send({ code: 503, message: "offline" });
    return { code: 0, data: { task_id: `task-${submissions.length}`, status: "running" } };
  });
  gateway.get("/api/memmy/project-memory/submissions/:id", () => ({ code: 0, data: { status: "not_accepted" } }));
  gateway.get("/api/memmy/project-memory/items/:id", request => {
    const { id } = request.params as { id: string };
    const { project_id } = request.query as { project_id: string };
    reads.push(project_id);
    const kind = id.includes("_") ? id.split("_")[0] : "episode";
    return { code: 0, data: { project_id, memory_id: id, kind, content: { topic_summary: "Project detail" } } };
  });
  const gatewayUrl = await gateway.listen({ host: "127.0.0.1", port: 0 });
  vi.stubEnv("MEMMY_PROJECT_MEMORY_GATEWAY_URL", gatewayUrl);
  const projects = new ProjectMemoryService(state.db, () => ({ id: "account", credential: "test-only" }),
    createHttpCloudClient({ baseUrl: gatewayUrl }));
  registerProjectMemoryRoutes(desktop, { services: { projectMemory: projects } as never,
    async authenticateRuntimeToken(req, reply) {
      if (req.headers["x-memmy-local-token"] !== "local-test") await reply.code(401).send();
    }
  });
  const desktopUrl = await desktop.listen({ host: "127.0.0.1", port: 0 });
  const config = join(root, "desktop-runtime.json");
  writeFileSync(config, JSON.stringify({ baseUrl: desktopUrl, localToken: "local-test" }));
  vi.stubEnv("MEMMY_RUNTIME_CONFIG_PATH", config);
  const { url, server } = await listenMemoryHttpServer({ service, apiKey: "memory-test", port: 0, startAgentSourceAutomation: false });
  const cli = (...argv: string[]) => runCommand({
    argv: [...argv, "--url", url, "--token", "memory-test", "--user-id", "cli-test"]
  });
  try {
    const bound = join(root, "repository");
    const sibling = join(root, "repository-old");
    mkdirSync(bound);
    mkdirSync(sibling);
    projects.scope.replace("account", "project-a", [], [bound]);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(bound);
    try {
      expect(await cli("add", "A fact saved from the working directory")).toMatchObject({
        memoryLayer: "L1", id: expect.any(String),
        projectMemory: { submissions: [expect.objectContaining({ project_id: "project-a", task_id: "task-1" })] }
      });
    } finally {
      cwd.mockRestore();
    }
    expect(submissions[0]).toMatchObject({
      project_ids: ["project-a"],
      messages: [{ role: "user", content: "A fact saved from the working directory" }]
    });
    expect(submissions[0]).not.toHaveProperty("cwd");

    const localOnly = await cli("add", "A fact from an unbound directory", "--workspace-path", sibling) as { id: string };
    expect(localOnly).toMatchObject({ memoryLayer: "L1", id: expect.any(String) });
    expect(localOnly).not.toHaveProperty("projectMemory");
    const open = (name: string, workspace: string) => cli("session", "open", "--source", "codex",
      "--session-id", name, "--workspace-path", workspace) as Promise<{ sessionId: string }>;
    const outside = await open("outside", sibling);
    const outsideResult = await cli("add", "Use the unbound session workspace", "--session-id", outside.sessionId,
      "--workspace-path", bound);
    expect(outsideResult).not.toHaveProperty("projectMemory");
    expect(submissions).toHaveLength(1);

    const inside = await open("inside", bound);
    offline = true;
    const saved = await cli("add", "Use the bound session workspace", "--session-id", inside.sessionId,
      "--workspace-path", sibling);
    expect(saved).toMatchObject({ id: expect.any(String), memoryLayer: "L1",
      projectMemory: { submissions: [expect.objectContaining({ status: "acceptance_unknown" })] } });
    expect(submissions[1]).toMatchObject({ source: "codex", conversation_id: `codex:${inside.sessionId}` });
    expect(state.db.prepare("SELECT count(*) AS count FROM project_memory_submissions WHERE request IS NOT NULL").get()?.count).toBe(1);
    offline = false;
    state.db.exec("UPDATE project_memory_submissions SET retry_at=0 WHERE request IS NOT NULL");
    await projects.retryPending();
    expect(submissions).toHaveLength(3);
    expect(submissions[2]).toEqual(submissions[1]);
    expect(state.db.prepare("SELECT count(*) AS count FROM project_memory_submissions WHERE request IS NOT NULL").get()?.count).toBe(0);

    expect(await cli("get", localOnly.id, "--workspace-path", bound)).toContain("A fact from an unbound directory");
    expect(reads).toEqual([]);
    const localGet = vi.spyOn(service, "getMemory");
    const detail = { project_id: "project-a", memory_id: "topic_1", kind: "topic", content: { topic_summary: "Project detail" } };
    const boundCwd = vi.spyOn(process, "cwd").mockReturnValue(bound);
    try {
      for (const kind of ["topic", "decision", "experience", "timeline"]) {
        const id = `${kind}_1`;
        expect(await cli("get", id)).toEqual({ ...detail, memory_id: id, kind });
      }
    } finally {
      boundCwd.mockRestore();
    }
    expect(await cli("get", "project:project-a:topic_1", "--session-id", inside.sessionId, "--workspace-path", sibling)).toEqual(detail);
    await expect(cli("get", "topic_1", "--workspace-path", sibling)).rejects.toThrow("Project memory unavailable");
    await expect(cli("get", "topic_1", "--session-id", outside.sessionId, "--workspace-path", bound)).rejects.toThrow("Project memory unavailable");
    await expect(cli("get", "project:other:topic_1", "--workspace-path", bound)).rejects.toThrow("Project memory unavailable");
    expect(localGet).not.toHaveBeenCalled();
    expect(reads).toEqual(Array(5).fill("project-a"));

    await expect(cli("get", "memory_missing", "--workspace-path", bound)).rejects.toThrow("memory not found");
    expect(localGet).toHaveBeenCalledOnce();
    expect(reads).toHaveLength(5);
    const episodeId = "9f9a1916-ec2d-42ee-8c01-c8b5c3626b55";
    expect(await cli("get", episodeId, "--workspace-path", bound)).toEqual({ ...detail, memory_id: episodeId, kind: "episode" });
    expect(reads).toEqual(Array(6).fill("project-a"));
    localGet.mockRestore();
  } finally {
    await closeMemoryHttpServer(server);
    await desktop.close();
    await gateway.close();
    state.close();
  }
}, 30000);
