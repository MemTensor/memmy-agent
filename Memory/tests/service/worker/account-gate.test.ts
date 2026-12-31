import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountModelPausedError, AccountModelGate } from "../../../src/model/account-gate.js";
import { createEmbedder } from "../../../src/model/embedder.js";
import { withCreditCheckpoints } from "../../../src/model/credit-checkpoint.js";
import { postJsonWithRetry } from "../../../src/model/http.js";
import { MemoryDb } from "../../../src/storage/db.js";
import { Repositories } from "../../../src/storage/repositories.js";
import { accountRuntimeConfig, byokRuntimeConfig, createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";
import { classifyProcessingError } from "../../../src/service/worker/job-handlers.js";

const fixture = createMemoryServiceFixture();
const risk = "待结算风险额度已达上限，请稍后重试";
const meter = "CREDIT_METER_UNAVAILABLE";
const deny = () => Response.json({ error: { memmy_code: meter, message: risk } }, { status: 503 });
const ok = () => Response.json({ choices: [{ message: { content: "ok" } }] });
const messages = [{ role: "user" as const, content: "private prompt" }];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await fixture.cleanup();
});

describe("Memory platform account admission", () => {
  it("distinguishes all nine meter failures across account error envelopes", async () => {
    const { db } = fixture.createTestService();
    const repos = new Repositories(db.db);
    const gate = new AccountModelGate(repos, () => {});
    const variants = [risk, "计量服务繁忙，请稍后重试", "单次调用超过计量风险上限，请缩短输入或输出长度",
      "输入已超过单次计量风险预算，请缩短上下文", "单次调用已达到计量风险上限，请稍后继续",
      "语音调用达到计量风险上限，请稍后继续", "积分额度暂时不可用，请稍后重试",
      "调用记录暂时不可用", "模型计量暂时不可用，请稍后重试"];
    let index = 0;
    for (const message of variants) {
      for (const body of [{ code: meter, message }, { error: { code: meter, message } },
        { memmy_code: meter.toLowerCase(), code: 50000, message }, { error: { code: "error", memmy_code: meter, message } }]) {
        const config = accountRuntimeConfig();
        const actualModelContext = { ...config.summary.actualModelContext!, ownerAccountId: "test-" + index++ };
        config.summary = { ...config.summary, actualModelContext };
        const send = vi.fn(async () => Response.json(body, { status: 503 }));
        vi.stubGlobal("fetch", send);
        const error = await gate.run(config.summary, () => postJsonWithRetry({
          provider: "openai_compatible", url: "https://fixture.invalid", body: {}, timeoutMs: 1000, maxRetries: 3,
          actualModelContext
        })).catch(error => error);
        expect(classifyProcessingError(error)).toEqual({
          code: message === risk ? "credit_risk_limit" : [variants[2], variants[3]].includes(message)
            ? "model_input_too_long" : "CREDIT_CALL_UNCERTAIN", retryAction: "none"
        });
        expect(gate.admission(config).held.has("summary")).toBe(message === risk);
        expect(send).toHaveBeenCalledOnce();
      }
    }
  });

  it("persists the risk hold, admits one probe per 10 minutes and isolates other accounts and BYOK", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const config = accountRuntimeConfig();
    const first = fixture.createTestService({ config });
    let outcome: () => Promise<Response> = async () => deny();
    const send = vi.fn(() => outcome());
    vi.stubGlobal("fetch", send);
    const options = { operation: "test" };
    await expect(first.service["llm"].complete(messages, options)).rejects.toMatchObject({ errorCode: meter, httpStatus: 503 });
    await expect(first.service["skillLlm"].complete(messages, options)).rejects.toBeInstanceOf(AccountModelPausedError);
    const path = first.db.path;
    await first.service.stop();
    first.db.close();
    const db = new MemoryDb({ path });
    const service = fixture.createTestMemoryService({ db, config, mode: "dev", embedder: createEmbedder(config.embedding) });
    const gate = service["accountGate"];
    const other = accountRuntimeConfig();
    other.summary = { ...other.summary, actualModelContext: { ...other.summary.actualModelContext!, ownerAccountId: "other" } };
    expect(gate.admission(other).held.has("summary")).toBe(false);
    expect(gate.admission(byokRuntimeConfig()).held.size).toBe(0);
    expect(JSON.stringify(service["repos"].runtime.listKv("memory.account_gate."))).not.toMatch(/acct-test|cloud-uuid|private prompt/);
    vi.setSystemTime(Date.now() + 599_999);
    await expect(service["embedder"].embedOne("new")).rejects.toBeInstanceOf(AccountModelPausedError);
    expect(send).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 1);
    let release!: (response: Response) => void;
    outcome = () => new Promise(resolve => { release = resolve; });
    const probe = service["llm"].complete(messages, options).catch(error => error);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await expect(service["skillLlm"].complete(messages, options)).rejects.toBeInstanceOf(AccountModelPausedError);
    release(deny());
    expect(await probe).toMatchObject({ errorCode: meter });
    outcome = async () => ok();
    vi.setSystemTime(Date.now() + 599_999);
    await expect(service["llm"].complete(messages, options)).rejects.toBeInstanceOf(AccountModelPausedError);
    vi.setSystemTime(Date.now() + 1);
    await expect(service["llm"].complete(messages, options)).resolves.toBe("ok");
    await expect(service["skillLlm"].complete(messages, options)).resolves.toBe("ok");
    expect(send).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["text", {}],
    ["text", { choices: [{ message: { content: " " } }] }],
    ["vector", {}],
    ["vector", { data: [{ embedding: [] }] }],
    ["vector", { data: [{ embedding: [1, null] }] }],
    ["vector", { data: [{ embedding: [1] }, { embedding: [2] }] }]
  ] as const)("keeps the hold and skips the checkpoint for an invalid %s probe (%j)", async (kind, result) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const config = accountRuntimeConfig();
    const { service } = fixture.createTestService({ config, embedder: createEmbedder(config.embedding) });
    const send = vi.fn(async () => ok()).mockResolvedValueOnce(deny()).mockResolvedValueOnce(Response.json(result));
    vi.stubGlobal("fetch", send);
    const text = () => service["llm"].complete(messages, { operation: "test" });
    await expect(text()).rejects.toMatchObject({ errorCode: meter });
    vi.setSystemTime(Date.now() + 600_000);
    const save = vi.fn();
    await expect(withCreditCheckpoints(() => undefined, save, async () =>
      kind === "text" ? text() : service["embedder"].embedOne("probe")
    )).rejects.toMatchObject({ errorCode: "CREDIT_CALL_UNCERTAIN" });
    expect(save).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 599_999);
    await expect(text()).rejects.toBeInstanceOf(AccountModelPausedError);
    expect(send).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 1);
    await expect(text()).resolves.toBe("ok");
    await expect(text()).resolves.toBe("ok");
  });

  it("keeps a login hold across different role headers and only releases after a credential change", () => {
    const config = accountRuntimeConfig();
    const { service } = fixture.createTestService({ config });
    const gate = service["accountGate"];
    gate.begin(config.summary)(false, "login");
    config.embedding.extraHeaders = { "x-model": "embedding" };
    expect(() => gate.begin(config.embedding)).toThrow(AccountModelPausedError);
    config.embedding.apiKey = "renewed";
    gate.begin(config.embedding)(true);
    expect(gate.admission(config).held.size).toBe(0);
  });

  it.each(["login", "balance"] as const)("keeps the 10-minute floor when a risk probe fails with %s", async reason => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const config = accountRuntimeConfig();
    const { service } = fixture.createTestService({ config });
    const gate = service["accountGate"];
    const check = vi.fn(async () => Response.json({ code: 0, data: { account: { spendable: "20.00" } } }));
    vi.stubGlobal("fetch", check);
    gate.begin(config.summary)(false, "risk");
    vi.setSystemTime(Date.now() + 600_000);
    const finish = gate.begin(config.summary);
    vi.setSystemTime(Date.now() + 5_000);
    finish(false, reason);
    for (const role of ["summary", "evolution", "embedding"] as const) config[role].apiKey = "new";
    vi.setSystemTime(Date.now() + 599_999);
    await gate.checkBalances(config);
    expect(check).not.toHaveBeenCalled();
    expect(gate.admission(config).wakeAt).toBe(Date.now() + 1);
    expect(() => gate.begin(config.embedding)).toThrow(AccountModelPausedError);
    vi.setSystemTime(Date.now() + 1);
    await gate.checkBalances(config);
    gate.begin(config.embedding)(true);
    expect(gate.admission(config).held.size).toBe(0);
  });

  it.each(["same", "renew", "other", "byok"])("uses the effective login without a reload notification (%s)", async mode => {
    const initial = accountRuntimeConfig();
    let current = initial;
    const { service, db } = fixture.createTestService({ config: initial, configLoader: () => ({ config: current }) });
    const runtime = new Repositories(db.db).runtime;
    const runner = service["workerRunner"];
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, options) => {
      calls.push(options.headers.authorization);
      return calls.length === 1 ? Response.json({ message: "Not logged in" }, { status: 401 }) : ok();
    }));
    runner["deps"].jobHandlers.processJob = async () => { await service["llm"].complete(messages, { operation: "test" }); };
    const at = new Date().toISOString();
    runtime.enqueueJob({ id: "task", jobType: "episode_title", userId: "local", status: "queued",
      payload: {}, maxAttempts: 3, attempts: 0, createdAt: at, updatedAt: at });
    await service.runWorkerOnce(1);
    expect(calls).toHaveLength(1);
    current = mode === "byok" ? byokRuntimeConfig() : accountRuntimeConfig();
    if (mode === "renew" || mode === "other") current.summary.apiKey = "renewed";
    if (mode === "other") current.summary.actualModelContext = { ...current.summary.actualModelContext!, ownerAccountId: "new" };
    service.nextWorkerRunAt();
    const result = await service.runWorkerOnce(1);
    expect(result.leased).toBe(mode === "same" ? 0 : 1);
    expect(calls).toHaveLength(mode === "same" ? 1 : 2);
    if (mode === "renew" || mode === "other") expect(calls[1]).toBe("Bearer renewed");
    if (mode !== "same") expect(runtime.getJob("task")?.status).toBe("succeeded");
    if (mode === "other" || mode === "byok") expect(service["accountGate"].admission(initial).held.has("summary")).toBe(true);
  });

  it.each(["login", "risk", "balance"])("prevents new leases and repeated sends during %s", async kind => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const config = accountRuntimeConfig();
    const { service, db } = fixture.createTestService({ config });
    const runtime = new Repositories(db.db).runtime;
    const runner = service["workerRunner"];
    let funded = false;
    let sends = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      if (String(url).endsWith("/credits/v1/summary")) return Response.json({ code: 0, data: { account: { spendable: funded ? "20.00" : "1.00" } } });
      sends++;
      if (funded) return ok();
      if (kind === "login") return Response.json({ message: "Not logged in" }, { status: 401 });
      if (kind === "risk") return deny();
      return Response.json({ code: "CREDIT_INSUFFICIENT", message: "insufficient" }, { status: 422 });
    }));
    runner["deps"].jobHandlers.processJob = async () => { await service["llm"].complete(messages, { operation: "test" }); };
    const add = (id: number) => runtime.enqueueJob({ id: "job-" + id, jobType: "episode_title", userId: "local",
      status: "queued", payload: {}, maxAttempts: 3, attempts: 0,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    for (let i = 0; i < 35; i++) add(i);
    await service.runWorkerOnce(35);
    expect(sends).toBeGreaterThan(0);
    expect(sends).toBeLessThan(35);
    const initial = sends;
    // One positive balance can fund a probe. Repeating that same value cannot.
    vi.setSystemTime(Date.now() + 30_000);
    await service.runWorkerOnce(35);
    add(36);
    runtime.enqueueEmbeddingRetry({ id: "vector", targetKind: "trace", targetId: "target", vectorField: "vec_summary", sourceText: "v" });
    expect(sends).toBe(initial + (kind === "balance" ? 1 : 0));
    const paused = sends;
    for (let i = 0; i < 9; i++) {
      vi.setSystemTime(Date.now() + 30_000);
      expect((await service.runWorkerOnce(35)).leased).toBe(0);
      expect((await runner.runEmbeddingRetryOnce(1)).leased).toBe(0);
    }
    expect(sends).toBe(paused);
    expect(runtime.getJob("job-36")?.leaseCount).toBe(0);
    expect(runtime.getEmbeddingRetry("vector")?.leaseCount).toBe(0);
    funded = true;
    if (kind === "login") {
      for (const role of ["summary", "evolution", "embedding"] as const) service["config"][role].apiKey = "changed";
    }
    vi.setSystemTime(Date.now() + 300_000);
    await service.runWorkerOnce(35);
    expect(sends).toBeGreaterThan(paused);
    expect(service["accountGate"].admission(service["config"]).held.size).toBe(0);
  });
});
