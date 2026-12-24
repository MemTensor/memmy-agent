import "../../fixtures/isolated-user-home.js";
import { channel } from "node:diagnostics_channel";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLlmClient } from "../../../src/model/llm.js";
import { interactiveModelSignal, withInteractiveModelRequest } from "../../../src/model/request-scope.js";
import { Repositories, MemoryRepository } from "../../../src/storage/repositories.js";
import { buildUserMemory } from "../../../src/service/user-memory/user-memory.js";
import { configWithMemoryGates, createFailingLlm, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";

const { createTestService, cleanup } = createMemoryServiceFixture();
afterEach(async () => { vi.restoreAllMocks(); await cleanup(); });
const namespace = { source: "cursor", profileId: "default", userId: "fixture-user" };
const query = "debug a failing sqlite migration AB-12";
const request = { namespace, query, layers: ["Skill" as const] };
type Service = ReturnType<typeof createTestService>["service"];
function seed(service: Service) {
  return service.addMemory({ namespace, layer: "Skill", title: "migration", content: query, deferProcessing: true }).id;
}

describe("query extraction scheduling", () => {
  it.each(["search", "turn_start"])("sends the HTTP extraction before local preparation for %s", async mode => {
    const events: string[] = [];
    let allowResponse!: () => void;
    const prepared = new Promise<void>(resolve => { allowResponse = resolve; });
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      const { operation } = JSON.parse(body);
      if (operation.includes("extract")) {
        await prepared;
        events.push("responded");
      }
      res.end(JSON.stringify({ text: JSON.stringify({ queryVecText: query, keywords: ["sqlite"] }) }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("loopback unavailable");
    const endpoint = "http://127.0.0.1:" + addr.port + "/extract";
    const sent = channel("undici:client:sendHeaders");
    const onSend = (message: unknown) => {
      if ((message as { request: { path: string } }).request.path === "/extract") events.push("sent");
    };
    sent.subscribe(onSend);
    try {
      const config = configWithMemoryGates({ enableQueryRewrite: false });
      config.algorithm.session = { ...config.algorithm.session, turnJudge: true };
      config.algorithm.retrieval = { ...config.algorithm.retrieval, llmFilterEnabled: false };
      const llm = createLlmClient({ ...createFailingLlm().config, endpoint });
      const { service } = createTestService({ config, llm });
      const session = service.openSession({ namespace });
      seed(service);
      const { exists, list } = MemoryRepository.prototype;
      const inventory = Repositories.prototype.listInstalledSkillNamesForAgent;
      vi.spyOn(MemoryRepository.prototype, "exists").mockImplementation(function(this: MemoryRepository, filter) {
        events.push("exists");
        return exists.call(this, filter);
      });
      vi.spyOn(MemoryRepository.prototype, "list").mockImplementation(function(this: MemoryRepository, ...args) {
        if (args[0]?.memoryLayer === "L2" && args[1] === 1000) events.push("L2");
        return list.apply(this, args);
      });
      vi.spyOn(Repositories.prototype, "listInstalledSkillNamesForAgent").mockImplementation(function(this: Repositories, id) {
        const names = inventory.call(this, id);
        events.push("inventory");
        allowResponse();
        return names;
      });
      if (mode === "search") await service.search(request);
      else await service.startTurn({ ...request, sessionId: session.sessionId });
      expect(events).toEqual(["sent", "exists", "L2", "inventory", "responded"]);
    } finally {
      allowResponse();
      sent.unsubscribe(onSend);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("avoids extraction and inventory for empty, disallowed and skipped scopes", async () => {
    const llm = createFailingLlm();
    const complete = vi.spyOn(llm, "completeJson");
    const inventory = vi.spyOn(Repositories.prototype, "listInstalledSkillNamesForAgent");
    const { service } = createTestService({ llm, config: configWithMemoryGates({ enableQueryRewrite: true }) });
    expect((await service.search(request)).hits).toEqual([]);
    seed(service);
    await service.search({ ...request, layers: [] });
    await expect(service.startTurn({ ...request, sessionId: "unknown-session" })).rejects.toThrow();
    await expect(service.search({ ...request, episodeId: "unknown-episode" })).rejects.toThrow();
    const disabled = createTestService({ llm, config: configWithMemoryGates({ enableMemorySearch: false }) });
    seed(disabled.service);
    await disabled.service.search(request);
    expect(complete).not.toHaveBeenCalled();
    expect(inventory).not.toHaveBeenCalled();
  });

  it("extracts once with just User Memory and no Skill inventory", async () => {
    const llm = createFailingLlm();
    const complete = vi.spyOn(llm, "completeJson");
    const inventory = vi.spyOn(Repositories.prototype, "listInstalledSkillNamesForAgent");
    const { service, db } = createTestService({ llm, config: configWithMemoryGates({ enableUserMemoryRecall: true }) });
    const repos = new Repositories(db.db);
    repos.userMemories.insert(buildUserMemory({
      id: "user_memory_query_fixture", userId: namespace.userId, sourceTurnId: "raw-seed",
      memoryTypes: ["User Preference"], content: query, createdAt: "2026-10-01T00:00:00.000Z"
    }));
    const exists = vi.spyOn(MemoryRepository.prototype, "exists");
    const result = await service.search({ namespace, query, layers: ["L1"] });
    expect(result.hits.map(hit => hit.id)).toContain("user_memory_query_fixture");
    expect(complete.mock.calls.filter(([, opts]) => opts.operation.includes("extract"))).toHaveLength(1);
    expect(exists).toHaveBeenCalledOnce();
    expect(inventory).not.toHaveBeenCalled();
  });

  it("cancels only unused extraction and consumes a late failure", async () => {
    const llm = createFailingLlm();
    let reject!: (error: Error) => void;
    let task: AbortSignal | undefined;
    const complete = vi.spyOn(llm, "completeJson").mockImplementation(() => {
      task = interactiveModelSignal();
      return new Promise((_, fail) => { reject = fail; });
    });
    const { service, db } = createTestService({ llm, config: configWithMemoryGates({ enableQueryRewrite: true }) });
    seed(service);
    await withInteractiveModelRequest(async () => {
      const response = await service.search({ ...request, tags: ["absent-tag"] });
      expect(task?.aborted).toBe(true);
      expect(interactiveModelSignal()?.aborted).toBe(false);
      expect(response.hits).toEqual([]);
      expect(new Repositories(db.db).runtime.getRecallEvent(response.searchEventId)).toBeDefined();
      reject(new Error("CREDIT_INSUFFICIENT"));
    });
    expect(complete).toHaveBeenCalledOnce();
  });

  it("releases the WAL reader and never records a late extraction after client cancellation", async () => {
    const llm = createFailingLlm();
    let resolve!: (output: Record<string, unknown>) => void;
    let enter!: () => void;
    const started = new Promise<void>(ready => { enter = ready; });
    const complete = vi.spyOn(llm, "completeJson").mockImplementation(() => {
      enter();
      return new Promise(done => { resolve = done; });
    });
    const { service, db } = createTestService({ llm });
    seed(service);
    const caller = new AbortController();
    const response = withInteractiveModelRequest(() => service.search(request), { signal: caller.signal });
    await started;
    caller.abort(new Error("client disconnected"));
    await expect(response).rejects.toThrow("client disconnected");
    expect(db.db.pragma("wal_checkpoint(TRUNCATE)")).toMatchObject([{ busy: 0 }]);
    resolve({ keywords: ["sqlite"] });
    await new Promise(done => setImmediate(done));
    expect(complete).toHaveBeenCalledOnce();
    expect(new Repositories(db.db).runtime.listRecallEvents()).toHaveLength(0);
  });

  it("uses one inventory and the original version for all rewrites despite a new Skill and a content edit", async () => {
    const config = configWithMemoryGates({ enableQueryRewrite: true });
    config.algorithm.retrieval = { ...config.algorithm.retrieval, llmFilterEnabled: false };
    const llm = createFailingLlm();
    let resume!: () => void;
    let enter!: () => void;
    const started = new Promise<void>(ready => { enter = ready; });
    const blocked = new Promise<void>(ready => { resume = ready; });
    const calls = vi.spyOn(llm, "completeJson").mockImplementation(async (_, options) => {
      if (options.operation.includes("rewrite")) return { queries: [query, "debug sqlite", "migration"] };
      enter();
      await blocked;
      return { keywords: ["sqlite"] };
    });
    const { service, db } = createTestService({ config, llm });
    const original = seed(service);
    const inventory = vi.spyOn(Repositories.prototype, "listInstalledSkillNamesForAgent");
    const response = service.search(request);
    await started;
    const added = service.addMemory({ namespace, layer: "Skill", title: "another migration",
      content: query + " Added later.", deferProcessing: true }).id;
    const repo = new Repositories(db.db).memories;
    const old = repo.get(original)!;
    repo.update({ ...old, memoryValue: query + " Edited later.", updatedAt: new Date().toISOString() });
    resume();
    const result = await response;
    expect(calls.mock.calls.filter(([, options]) => options.operation.includes("rewrite"))).toHaveLength(1);
    expect(inventory).toHaveBeenCalledOnce();
    expect(result.candidateMemoryIds).toContain(original);
    expect(result.candidateMemoryIds).not.toContain(added);
    expect(JSON.stringify(result.hits)).not.toContain("Edited later");
    const next = await service.search(request);
    expect(next.candidateMemoryIds).toContain(added);
    expect(JSON.stringify(next.hits)).toContain("Edited later");
    expect(inventory).toHaveBeenCalledTimes(2);
  });

  it.each(["empty", "no_model", "failure", "credit"])("retains %s handling for a confirmed candidate", async mode => {
    const llm = createFailingLlm();
    const complete = vi.spyOn(llm, "completeJson");
    if (mode === "no_model") llm.isConfigured = () => false;
    if (mode === "empty") complete.mockResolvedValue({});
    if (mode === "credit") complete.mockRejectedValue(new Error("CREDIT_INSUFFICIENT"));
    const config = configWithMemoryGates({ enableQueryRewrite: false });
    config.algorithm.retrieval = { ...config.algorithm.retrieval, llmFilterEnabled: false };
    const { service } = createTestService({ llm, config });
    const id = seed(service);
    if (mode === "credit") await expect(service.search(request)).rejects.toThrow("CREDIT_INSUFFICIENT");
    else expect((await service.search(request)).hits.map(hit => hit.id)).toContain(id);
    expect(complete).toHaveBeenCalledTimes(mode === "no_model" ? 0 : 1);
  });
});
