import "../fixtures/isolated-user-home.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryHttpServer } from "../../src/index.js";
import { createAgentSourceExecutor } from "../../src/agent-source/runtime.js";
import { createSourceRegistry } from "../../src/agent-source/adapters/source-registry.js";
import { createSkillTargetRegistry } from "../../src/agent-source/integration/target-registry.js";
import { importedSkillContentHash } from "../../src/storage/imported-skill.js";
import { buildUserMemory } from "../../src/service/user-memory/user-memory.js";
import { MemoryRepository, Repositories } from "../../src/storage/repositories.js";
import { stableHash } from "../../src/utils/id.js";
import { createCapturingEmbedder, createFailingLlm, createMemoryServiceFixture, LEGACY_TEST_CONFIG } from "../fixtures/memory-service-fixture.js";
const fixture = createMemoryServiceFixture();
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); vi.restoreAllMocks(); await fixture.cleanup(); });
const namespace = { source: "claude_code", profileId: "default", userId: "revocation-user" };
const marker = "SYNTHETIC-REVOKED-SKILL-BODY";
const config = { ...LEGACY_TEST_CONFIG, algorithm: { ...LEGACY_TEST_CONFIG.algorithm,
  enableQueryRewrite: false, enableUserMemoryRecall: false,
  retrieval: { ...LEGACY_TEST_CONFIG.algorithm.retrieval, llmFilterEnabled: true,
    llmFilterMinCandidates: 1, llmFilterMaxKeep: 10, skillInjectionMode: "full" as const } } };
type Service = ReturnType<typeof fixture.createTestService>["service"];
type AddMemoryResponse = ReturnType<Service["addMemory"]>;
function skillAddFixture(repos: Repositories, id: string, summary = marker): AddMemoryResponse {
  const item = repos.memories.toListItem(repos.memories.get(id)!);
  return {
    id: item.id,
    kind: item.kind,
    memoryLayer: item.memoryLayer,
    status: item.status,
    title: item.title,
    summary,
    tags: item.tags,
    createdAt: item.createdAt,
    serverTime: item.updatedAt
  };
}
function observation() {
  const content = `---\nname: synthetic-workflow\ndescription: synthetic workflow marker\n---\nPerform ${marker} synthetic workflow marker.`;
  return { sourceSkillId: "synthetic-workflow", sourceSkillPath: "/fixture/synthetic-workflow/SKILL.md", title: "synthetic-workflow", content,
    contentHash: importedSkillContentHash(content), modifiedAt: "2026-11-01T00:00:00.000Z" };
}
function imported(service: Service) { return service.reconcileAgentSkills({ namespace, sourceAgentId: "codex", complete: true, skills: [observation()] }).skills[0]!.memoryId!; }
function revoke(service: Service, id: string, transition: string) {
  if (transition === "delete") service.deleteMemory(id, { namespace });
  else if (transition === "archive") service.archiveMemory(id, { namespace });
  else if (transition === "superseded") service.reconcileAgentSkills({ namespace, sourceAgentId: "codex", complete: true,
    skills: [{ ...observation(), content: observation().content + " New version.", contentHash: importedSkillContentHash(observation().content + " New version.") }] });
  else if (transition === "policy") service.reconcileAgentSkills({ namespace, sourceAgentId: "codex", complete: true, skills: [{ ...observation(), disableModelInvocation: true }] });
  else if (transition === "installed") service.reconcileAgentSkills({ namespace, sourceAgentId: "claude_code", complete: true, skills: [], registrations: [{ sourceSkillId: "plugin:fixture/synthetic-workflow", sourceSkillPath: "/fixture/plugin/SKILL.md", name: "synthetic-workflow" }], registrationsComplete: true });
  else service.reconcileAgentSkills({ namespace, sourceAgentId: "codex", complete: false, connectionState: "disconnected", skills: [] });
}
function gate() {
  let enter!: () => void; let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  return { entered, released, enter: () => enter(), release: () => release() };
}
async function harness(pending?: ReturnType<typeof gate>, skillInjectionMode: "summary" | "full" = "full") {
  const llm = createFailingLlm();
  if (pending) {
    vi.spyOn(llm, "completeJson").mockImplementation(async (_, options) => {
      if (options.operation.includes("filter")) {
        pending.enter();
        await pending.released;
        return { selected: [1] };
      }
      return { queryVecText: "synthetic workflow marker", keywords: ["synthetic", "workflow", "marker"] };
    });
  } else llm.isConfigured = () => false;
  const settings = { ...config, algorithm: { ...config.algorithm, retrieval: { ...config.algorithm.retrieval, skillInjectionMode } } };
  const h = fixture.createTestService({ config: structuredClone(settings), llm, embedder: createCapturingEmbedder([]) });
  const configPath = join(h.root, "config.json"); writeFileSync(configPath, JSON.stringify({ memmyMemory: settings }));
  const executor = createAgentSourceExecutor({ service: h.service, configPath, statePath: join(h.root, "sources.json"), scanStoreDirectory: join(h.root, "scans"), resolveAgentSkillRoot: () => null, sourceRegistry: createSourceRegistry([]), integrationRegistry: createSkillTargetRegistry([]) });
  const server = createMemoryHttpServer({ service: h.service, configPath, agentSourceExecutor: executor, startAgentSourceAutomation: false, workerStartupFallbackMs: 60_000, workerIdlePollMs: 60_000,
    pluginRuntimeAnalytics: { track() {}, async trackAwait() {}, async flush() {} }, memoryAddAnalytics: { trackAddStarted() {}, trackAddSucceeded() {}, trackAddFailed() {} }, auth: { localServiceToken: "fixture-token", allowAnonymous: false } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await executor.dispose(); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("expected loopback server");
  const post = async (path: string, request: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-token" }, body: JSON.stringify(request) });
    expect(response.status).toBe(200); return await response.json() as any;
  };
  const get = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method: "GET", headers: { authorization: "Bearer fixture-token" } });
    expect(response.status).toBe(200); return await response.json() as any;
  };
  return { ...h, post, get };
}
describe("imported Skill asynchronous recall and response copies", () => {
  it.each(["memory.search", "turn.start"].flatMap(operation =>
    (["summary", "debug", "full"] as const).flatMap(mode =>
      ["policy", "disconnect", "same-body"].map(transition => ({ operation, mode, transition }))
    )
  ))("drops the old selection across $transition and regrant during $operation ($mode)", async ({ operation, mode, transition }) => {
    const pending = gate();
    const h = await harness(pending, mode === "full" ? "full" : "summary");
    const id = imported(h.service);
    const session = await h.post("/api/v1/sessions/open", { namespace });
    const path = operation === "memory.search" ? "/api/v1/memory/search" : "/api/v1/turns/start";
    const request = { namespace, sessionId: session.sessionId, adapterId: "fixture", requestId: operation,
      query: "synthetic workflow marker", layers: ["Skill"], verbose: mode === "debug", includeInjectedContext: true };
    const replace = (body: string, allowed: boolean) => {
      const content = observation().content.replace(marker, body);
      return h.service.reconcileAgentSkills({ namespace, sourceAgentId: "codex", complete: true, skills: [{
        ...observation(), content, contentHash: importedSkillContentHash(content), allowImplicitInvocation: allowed
      }] }).skills[0]!.memoryId!;
    };
    const response = h.post(path, request);
    await pending.entered;
    let current: string;
    try {
      if (transition === "disconnect") {
        revoke(h.service, id, "disconnect");
        h.service.reconcileAgentSkills({ namespace, sourceAgentId: "codex", complete: false, connectionState: "connected", skills: [] });
      } else replace(transition === "same-body" ? marker : "INTERMEDIATE-BODY", false);
      current = replace(transition === "same-body" ? marker : "REPLACEMENT-BODY", true);
    } finally {
      pending.release();
    }
    const result = JSON.stringify(await response);
    for (const value of [id, current, marker, "REPLACEMENT-BODY"]) expect(result).not.toContain(value);
    for (const [table, column] of [["api_logs", "output_json"], ["recall_events", "request_json"], ["idempotency_keys", "response_json"]]) {
      expect(h.db.db.prepare(`SELECT count(*) FROM ${table} WHERE ${column} LIKE ?`).pluck().get(`%${marker}%`)).toBe(0);
    }
    const next = await h.post(path, { ...request, requestId: operation + "-next", verbose: true });
    expect(JSON.stringify(next)).toContain(current);
    if (current !== id) expect(JSON.stringify(next)).not.toContain(marker);
  });

  it.each(["extract", "filter"].flatMap(stage =>
    ["delete", "disconnect", "archive", "policy", "installed", "superseded"].map(transition => ({ stage, transition }))
  ))("applies $transition at the right boundary during $stage", async ({ stage, transition }) => {
    const pending = gate();
    const filterInputs: unknown[] = [];
    const llm = { ...createFailingLlm(), async completeJson(messages: unknown, options: { operation: string }) {
      if (options.operation.includes("filter")) filterInputs.push(messages);
      if (options.operation.includes(stage)) { pending.enter(); await pending.released; }
      if (options.operation.includes("filter")) return { selected: [1] };
      return { queryVecText: "synthetic workflow marker", keywords: ["synthetic", "workflow", "marker"] };
    } };
    const { service, db } = fixture.createTestService({ config: structuredClone(config), llm: llm as any, embedder: createCapturingEmbedder([]) });
    const id = imported(service);
    const inventory = vi.spyOn(Repositories.prototype, "listInstalledSkillNamesForAgent");
    const search = () => service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"], includeInjectedContext: true });
    const response = search();
    await pending.entered;
    expect(db.db.inTransaction).toBe(false);
    revoke(service, id, transition);
    pending.release();
    const result = await response;
    expect(inventory).toHaveBeenCalledTimes(1);
    const revoked = transition === "disconnect" || transition === "policy";
    expect(result.hits.some(hit => hit.id === id)).toBe(!revoked);
    expect(result.sourceMemoryIds.includes(id)).toBe(!revoked);
    expect(result.candidateMemoryIds.includes(id)).toBe(!revoked);
    expect(result.injectedContext.markdown.includes(marker)).toBe(!revoked);
    expect(JSON.stringify(result)).not.toContain("New version.");
    if (stage === "extract") {
      expect(JSON.stringify(filterInputs).includes(marker)).toBe(!revoked);
      expect(JSON.stringify(filterInputs)).not.toContain("New version.");
    }
    if (revoked || transition === "delete") {
      expect(JSON.stringify(result).includes(marker)).toBe(!revoked);
      for (const [table, column] of [["api_logs", "output_json"], ["recall_events", "request_json"]]) {
        expect(db.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} LIKE ?`).get(`%${marker}%`)).toEqual({ n: 0 });
      }
    }
    const next = await search();
    expect(next.hits.map(hit => hit.id)).not.toContain(id);
    if (transition === "superseded") expect(next.injectedContext.markdown).toContain("New version.");
    else expect(JSON.stringify(next)).not.toContain(marker);
  });
  it.each(["memory.search", "turn.start"].flatMap(operation => ["delete", "disconnect", "archive", "policy", "superseded"].map(transition => ({ operation, transition }))))("does not replay revoked Skills from public $operation after $transition", async ({ operation, transition }) => {
    const h = await harness(); const id = imported(h.service); const session = await h.post("/api/v1/sessions/open", { namespace });
    const path = operation === "memory.search" ? "/api/v1/memory/search" : "/api/v1/turns/start";
    const request = { namespace, sessionId: session.sessionId, adapterId: "fixture", requestId: operation, query: "synthetic workflow marker", layers: ["Skill"], verbose: true, includeInjectedContext: true };
    expect(JSON.stringify(await h.post(path, request))).toContain(marker); revoke(h.service, id, transition);
    expect(h.db.db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE response_json LIKE ?").get(`%${marker}%`)).toEqual({ n: 0 });
    const retried = await h.post(path, request);
    const hits = operation === "memory.search" ? retried.debug.hits : retried.hits;
    expect(hits.map((hit: { id: string }) => hit.id)).not.toContain(id);
    if (transition !== "superseded") expect(JSON.stringify(retried)).not.toContain(marker);
  });
  it.each(["memory.search", "turn.start"])("builds the installed inventory once through %s delivery and cache writes", async operation => {
    const h = await harness();
    const id = imported(h.service);
    const session = await h.post("/api/v1/sessions/open", { namespace });
    const path = operation === "memory.search" ? "/api/v1/memory/search" : "/api/v1/turns/start";
    const request = { namespace, sessionId: session.sessionId, adapterId: "fixture", requestId: operation,
      query: "synthetic workflow marker", layers: ["Skill"], verbose: true, includeInjectedContext: true };
    const inventory = vi.spyOn(Repositories.prototype, "listInstalledSkillNamesForAgent");
    const resolved = vi.spyOn(MemoryRepository.prototype, "resolvedSkillInstallationsForAgent");
    expect(JSON.stringify(await h.post(path, request))).toContain(marker);
    expect(inventory).toHaveBeenCalledExactlyOnceWith("claude_code");
    expect(resolved).toHaveBeenCalledTimes(1);
    revoke(h.service, id, "installed");
    resolved.mockClear();
    expect(JSON.stringify(await h.post(path, request))).not.toContain(marker);
    expect(resolved).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await h.post(path, { ...request, namespace: { ...namespace, source: "cursor" },
      sessionId: (await h.post("/api/v1/sessions/open", { namespace: { ...namespace, source: "cursor" } })).sessionId,
      requestId: "other-agent" }))).toContain(marker);
    expect(inventory).toHaveBeenLastCalledWith("cursor");
  });

  it("keeps a same-name registration until the next recall when uninstalled during extraction", async () => {
    const pending = gate();
    const llm = createFailingLlm();
    vi.spyOn(llm, "completeJson").mockImplementation(async (_, options) => {
      if (options.operation.includes("filter")) return { selected: [1] };
      pending.enter();
      await pending.released;
      return { keywords: ["synthetic", "workflow"] };
    });
    const { service } = fixture.createTestService({ config: structuredClone(config), llm });
    const id = imported(service);
    revoke(service, id, "installed");
    const search = () => service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"] });
    const response = search();
    await pending.entered;
    service.reconcileAgentSkills({ namespace, sourceAgentId: "claude_code", complete: true,
      skills: [], registrations: [], registrationsComplete: true });
    pending.release();
    expect((await response).hits.map(hit => hit.id)).not.toContain(id);
    expect((await search()).hits.map(hit => hit.id)).toContain(id);
  });

  it("rebuilds the prompt if a queued filter loses access before dispatch", async () => {
    const pending = gate();
    const sent: unknown[] = [];
    const llm = createFailingLlm();
    vi.spyOn(llm, "completeJson").mockImplementation(async (messages, options) => {
      if (!options.operation.includes("filter")) return { keywords: ["synthetic", "workflow"] };
      pending.enter();
      await pending.released;
      options.onInputPrepared?.(messages);
      sent.push(messages);
      return { selected: [1] };
    });
    const { service } = fixture.createTestService({ config: structuredClone(config), llm });
    const id = imported(service);
    const manual = service.addMemory({ namespace, layer: "Skill", title: "Manual fixture",
      content: "synthetic workflow marker MANUAL-KEPT", deferProcessing: true });
    const pendingSearch = service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"] });
    await pending.entered;
    revoke(service, id, "policy");
    pending.release();
    const result = await pendingSearch;
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain(marker);
    expect(result.hits.map(hit => hit.id)).toEqual([manual.id]);
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it("checks authorization again when the event writer is admitted", async () => {
    const { service, db } = fixture.createTestService({ config: structuredClone(config), llm: { ...createFailingLlm(), isConfigured: () => false } });
    const id = imported(service);
    const pending = gate();
    type Write = <T>(run: () => T, signal?: AbortSignal) => Promise<T>;
    const admission = (service as unknown as { retrieval: { deps: { writeTransaction: Write } } }).retrieval.deps;
    const write = admission.writeTransaction;
    vi.spyOn(admission, "writeTransaction").mockImplementation(async (run, signal) => {
      pending.enter();
      await pending.released;
      return write(run, signal);
    });
    const response = service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"] });
    await pending.entered;
    revoke(service, id, "disconnect");
    pending.release();
    const result = await response;
    expect(result.hits).toEqual([]);
    expect(result.candidateMemoryIds).not.toContain(id);
    expect(result.sourceMemoryIds).not.toContain(id);
    expect(JSON.stringify(result)).not.toContain(marker);
    const event = new Repositories(db.db).runtime.getRecallEvent(result.searchEventId);
    expect(event?.candidateMemoryIds).not.toContain(id);
    expect(JSON.stringify(event)).not.toContain(marker);
    expect(db.db.prepare("SELECT 1 FROM api_logs WHERE output_json LIKE ?").get(`%${marker}%`)).toBeUndefined();
  });

  it("scrubs old add summary copies and rejects a late recalled snapshot cache writer", async () => {
    const h = await harness(); const id = imported(h.service); const repos = new Repositories(h.db.db);
    const request = { namespace, adapterId: "fixture", requestId: "late", query: "synthetic workflow marker", layers: ["Skill"] as const };
    const recalled = await h.service.search(request as any);
    const oldSkillAdd = skillAddFixture(repos, id);
    repos.runtime.saveIdempotency("memory.add:fixture:old", "old", { ...oldSkillAdd, details: [{ traceId: id, summary: marker }] });
    const pending = gate(); const result = h.service.idempotent("memory.search", request, request, async () => { pending.enter(); await pending.released; return recalled; });
    await pending.entered; revoke(h.service, id, "delete"); pending.release();
    expect(JSON.stringify(await result)).not.toContain(marker);
    expect(h.db.db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE response_json LIKE ?").get(`%${marker}%`)).toEqual({ n: 0 });
    expect(repos.runtime.getIdempotency("memory.add:fixture:old")?.response).toMatchObject({ id, memoryLayer: "Skill", summary: "" });
  });
  it.each(["disconnect", "policy", "delete", "installed"])("checks %s before a fallback model sees the candidates", async transition => {
    const pending = gate();
    const fallbackInputs: unknown[] = [];
    const primary = { ...createFailingLlm(), async completeJson(_messages: unknown, options: { operation: string }) {
      if (options.operation.includes("filter")) { pending.enter(); await pending.released; throw new Error("synthetic primary failure"); }
      return { queryVecText: "synthetic workflow marker", keywords: ["synthetic", "workflow", "marker"] };
    } };
    const fallback = { ...createFailingLlm(), async completeJson(messages: unknown) { fallbackInputs.push(messages); return { selected: [1] }; } };
    const { service } = fixture.createTestService({ config: structuredClone(config), llm: primary as any, skillLlm: fallback as any, embedder: createCapturingEmbedder([]) });
    const id = imported(service);
    const response = service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"] });
    await pending.entered;
    revoke(service, id, transition);
    pending.release();
    const revoked = transition === "disconnect" || transition === "policy";
    expect((await response).hits.some(hit => hit.id === id)).toBe(!revoked);
    expect(JSON.stringify(fallbackInputs).includes(marker)).toBe(!revoked);
    if (revoked) expect(fallbackInputs).toEqual([]);
  });

  it("validates already-stored and late-written snapshots while preserving unrelated idempotency", async () => {
    const { service, db } = fixture.createTestService({ config: structuredClone(config), llm: { ...createFailingLlm(), isConfigured: () => false } });
    const repos = new Repositories(db.db);
    const id = imported(service);
    const response = await service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"] });
    revoke(service, id, "disconnect");
    // Simulate a snapshot left by an older release, bypassing the repaired writer.
    db.db.prepare("INSERT INTO idempotency_keys (key, request_hash, response_json, created_at) VALUES (?, ?, ?, ?)")
      .run("memory.search:fixture:old", "old", JSON.stringify(response), "2026-11-01T00:00:00Z");
    expect(repos.runtime.getIdempotency("memory.search:fixture:old")).toBeUndefined();
    repos.runtime.saveIdempotency("turn.start:fixture:late", "late", response);
    expect(repos.runtime.getIdempotency("turn.start:fixture:late")).toBeUndefined();
    const manual: AddMemoryResponse = service.addMemory({
      namespace,
      layer: "Skill",
      title: "Manual fixture",
      content: marker,
      deferProcessing: true
    });
    repos.runtime.saveIdempotency("memory.add:fixture:manual", "manual", manual);
    expect(repos.runtime.getIdempotency("memory.add:fixture:manual")?.response).toEqual(manual);
    const nonSkill: AddMemoryResponse = service.addMemory({
      namespace,
      layer: "L1",
      title: "Manual L1 fixture",
      content: marker,
      deferProcessing: true
    });
    repos.runtime.saveIdempotency("memory.add:fixture:l1", "l1", nonSkill);
    expect(repos.runtime.getIdempotency("memory.add:fixture:l1")?.response).toEqual(nonSkill);
    expect(db.db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE response_json LIKE ?").get(`%${id}%`)).toEqual({ n: 0 });
  });

  it("revalidates after the user-memory vector await before sending a later filter prompt", async () => {
    const pending = gate();
    const filterInputs: unknown[] = [];
    const llm = { ...createFailingLlm(), async completeJson(messages: unknown, options: { operation: string }) {
      if (options.operation.includes("filter")) { filterInputs.push(messages); return { selected: [1] }; }
      return { queryVecText: "synthetic workflow marker", keywords: ["synthetic", "workflow", "marker"] };
    } };
    const embedder = { ...createCapturingEmbedder([]), async embedOne() {
      pending.enter();
      await pending.released;
      return [1, 0, 0];
    } };
    const { service, db } = fixture.createTestService({ config: structuredClone(config), llm: llm as any, embedder });
    const id = imported(service);
    const repos = new Repositories(db.db);
    repos.userMemories.insert({ ...buildUserMemory({ id: "fixture-user-memory", sourceTurnId: "fixture-turn", userId: namespace.userId,
      memoryTypes: ["User Preference"], content: "synthetic workflow marker", createdAt: "2026-11-01T00:00:00Z" }), embedding: [1, 0, 0] });
    const response = service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill", "L1"] });
    await pending.entered;
    revoke(service, id, "policy");
    pending.release();
    expect((await response).hits).toEqual([]);
    expect(JSON.stringify(filterInputs)).not.toContain(marker);
  });

  it("repairs already-stored deleted add and recall snapshots at worker startup", async () => {
    const { service, db } = fixture.createTestService({ config: structuredClone(config), llm: { ...createFailingLlm(), isConfigured: () => false } });
    const repos = new Repositories(db.db);
    const legacyAddRequest = {
      namespace,
      adapterId: "fixture",
      requestId: "startup",
      layer: "Skill" as const,
      source: "hermes",
      sourceAgentId: "hermes",
      sourceSkillId: "synthetic-workflow",
      sourceSkillPath: "/fixture/synthetic-workflow/SKILL.md",
      content: `---\nname: synthetic-workflow\ndescription: ${marker} synthetic workflow marker\n---\nPerform ${marker} synthetic workflow marker.`,
      deferProcessing: true
    };
    const legacyAdd: AddMemoryResponse = service.addMemory(legacyAddRequest);
    expect(legacyAdd.memoryLayer).toBe("Skill");
    expect(legacyAdd.summary).toContain(marker);
    const id = legacyAdd.id;
    const response = await service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"] });
    expect(JSON.stringify(response)).toContain(marker);
    const l1Request = {
      namespace,
      adapterId: "fixture",
      requestId: "startup-l1",
      layer: "L1" as const,
      title: "Manual L1 startup control",
      content: "Preserve non-skill add summary across startup",
      deferProcessing: true
    };
    const l1Add: AddMemoryResponse = await service.idempotent("memory.add", l1Request, l1Request, () => service.addMemory(l1Request));
    const l1ReferencingSkill: AddMemoryResponse = service.addMemory({
      namespace,
      layer: "L1",
      title: "Manual L1 referencing deleted skill id",
      content: "Preserve non-skill add response even when referencing skill id",
      tags: [id],
      deferProcessing: true
    });
    revoke(service, id, "delete");
    const legacyAddHash = stableHash({ operation: "memory.add", fingerprint: legacyAddRequest });
    const insert = db.db.prepare("INSERT INTO idempotency_keys (key, request_hash, response_json, created_at) VALUES (?, ?, ?, ?)");
    insert.run("memory.search:fixture:startup", "search", JSON.stringify(response), "2026-11-01T00:00:00Z");
    insert.run("memory.add:fixture:startup", legacyAddHash, JSON.stringify(legacyAdd), "2026-11-01T00:00:00Z");
    insert.run("memory.add:fixture:startup-l1-ref", "l1-ref", JSON.stringify(l1ReferencingSkill), "2026-11-01T00:00:00Z");
    service.reconcileWorkerStartup();
    expect(repos.runtime.getIdempotency("memory.search:fixture:startup")).toBeUndefined();
    expect(db.db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE response_json LIKE ?").get(`%${marker}%`)).toEqual({ n: 0 });
    expect(repos.runtime.getIdempotency("memory.add:fixture:startup")?.response).toEqual({ ...legacyAdd, summary: "" });
    let reranAdd = false;
    const replayed = await service.idempotent("memory.add", legacyAddRequest, legacyAddRequest, () => {
      reranAdd = true;
      return service.addMemory(legacyAddRequest);
    });
    expect(reranAdd).toBe(false);
    expect(replayed).toEqual({ ...legacyAdd, summary: "", duplicate: true });
    expect(repos.runtime.getIdempotency("memory.add:fixture:startup-l1")?.response).toEqual(l1Add);
    expect(repos.runtime.getIdempotency("memory.add:fixture:startup-l1-ref")?.response).toEqual(l1ReferencingSkill);
  });

  it.each(["delete", "disconnect"])("revalidates public turn-start after search completed before %s", async transition => {
    const h = await harness();
    const id = imported(h.service);
    const session = await h.post("/api/v1/sessions/open", { namespace });
    const pending = gate();
    const retrieval = (h.service as unknown as { retrieval: { search: Service["search"] } }).retrieval;
    const search = retrieval.search.bind(retrieval);
    vi.spyOn(retrieval, "search").mockImplementation(async request => {
      const response = await search(request);
      pending.enter();
      await pending.released;
      return response;
    });
    const response = h.post("/api/v1/turns/start", { namespace, sessionId: session.sessionId,
      adapterId: "fixture", requestId: "turn-after-search", query: "synthetic workflow marker", layers: ["Skill"] });
    await pending.entered;
    revoke(h.service, id, transition);
    pending.release();
    expect(JSON.stringify(await response).includes(marker)).toBe(transition === "delete");
    expect(h.db.db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE response_json LIKE ?").get(`%${marker}%`)).toEqual({ n: 0 });
  });

  it("keeps an ordinary manual Skill when an imported filter candidate is revoked", async () => {
    const pending = gate();
    const llm = { ...createFailingLlm(), async completeJson(_messages: unknown, options: { operation: string }) {
      if (options.operation.includes("filter")) { pending.enter(); await pending.released; return { selected: [1, 2] }; }
      return { queryVecText: "synthetic workflow marker", keywords: ["synthetic", "workflow", "marker"] };
    } };
    const { service } = fixture.createTestService({ config: structuredClone(config), llm: llm as any });
    const id = imported(service);
    const manual = await service.addMemory({ namespace, layer: "Skill", title: "Manual fixture", content: "synthetic workflow marker MANUAL-KEPT", deferProcessing: true });
    const response = service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"] });
    await pending.entered;
    revoke(service, id, "disconnect");
    pending.release();
    const result = await response;
    expect(result.hits.map(hit => hit.id)).toContain(manual.id);
    expect(JSON.stringify(result)).not.toContain(marker);
    expect(JSON.stringify(result)).toContain("MANUAL-KEPT");
  });

  it.each(["memory.search", "turn.start"].flatMap(operation =>
    ["delete", "disconnect", "archive", "policy", "installed", "superseded"].map(transition => ({ operation, transition }))
  ))("excludes $transition imported Skills from public recallEvidence after $operation while keeping manual positive controls", async ({ operation, transition }) => {
    const h = await harness();
    const id = imported(h.service);
    const manual = await h.service.addMemory({
      namespace,
      layer: "Skill",
      title: "Manual recall control",
      content: "synthetic workflow marker MANUAL-EVIDENCE-KEPT",
      deferProcessing: true
    });
    const session = await h.post("/api/v1/sessions/open", { namespace });
    const path = operation === "memory.search" ? "/api/v1/memory/search" : "/api/v1/turns/start";
    const recalled = await h.post(path, {
      namespace,
      sessionId: session.sessionId,
      adapterId: "fixture",
      requestId: `evidence-${operation}-${transition}`,
      query: "synthetic workflow marker",
      layers: ["Skill"],
      includeInjectedContext: true
    });
    expect(JSON.stringify(recalled)).toContain(marker);

    const recallRow = h.db.db.prepare("SELECT query_id FROM recall_events ORDER BY created_at DESC LIMIT 1")
      .get() as { query_id: string };
    const beforeEvidence = await h.get(`/api/v1/memory/recalls/${encodeURIComponent(recallRow.query_id)}`);
    expect(beforeEvidence.hits.map((hit: { id: string }) => hit.id)).toContain(id);

    revoke(h.service, id, transition);

    const afterEvidence = await h.get(`/api/v1/memory/recalls/${encodeURIComponent(recallRow.query_id)}`);
    expect(afterEvidence.hits.map((hit: { id: string }) => hit.id)).not.toContain(id);
    expect(afterEvidence.diagnostics.candidateMemoryIds).not.toContain(id);
    expect(afterEvidence.diagnostics.injectedMemoryIds).not.toContain(id);
    expect(afterEvidence.hits.map((hit: { id: string }) => hit.id)).toContain(manual.id);
    if (transition !== "superseded") {
      expect(JSON.stringify(afterEvidence)).not.toContain(marker);
    }
    if (["delete", "disconnect", "policy"].includes(transition)) {
      expect(
        h.db.db.prepare("SELECT COUNT(*) AS n FROM memory_change_log WHERE before_json LIKE ? OR after_json LIKE ?")
          .get(`%${marker}%`, `%${marker}%`)
      ).toEqual({ n: 0 });
      expect(
        h.db.db.prepare("SELECT COUNT(*) AS n FROM recall_events WHERE request_json LIKE ?")
          .get(`%${marker}%`)
      ).toEqual({ n: 0 });
    }
  });

});
