import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryHttpServer, type MemoryService } from "../src/index.js";
import { closeMemoryHttpServer } from "../src/server/http.js";
import type { AgentSourceExecutor } from "../src/agent-source/runtime.js";

import { RuntimeRepository } from "../src/storage/repositories.js";
import { WorkerRunner } from "../src/service/worker/worker-runner.js";
import { createMemoryServiceFixture } from "./fixtures/memory-service-fixture.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all((await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
  })))));
});

describe("Memory HTTP startup", () => {
  it("reads SideDive progress without preparing the index or deferring worker claims", async () => {
    const service = stubService(() => undefined);
    const prepare = vi.fn();
    service.prepareSideDive = prepare;
    service.sideDiveIndexStatus = () => ({ state: "building", percent: 64, remainingSeconds: 200 });
    const capture = vi.spyOn(service, "setCapturePendingListener");
    const run = vi.spyOn(service, "runWorkerOnce");
    const server = createMemoryHttpServer({ service, auth: { localServiceToken: "test" }, workerStartupFallbackMs: 60000 });
    const url = await listen(server) + "/api/v1/memory/side-dive/index-status";
    try {
      expect((await fetch(url)).ok).toBe(false);
      for (let i = 0; i < 3; i++) {
        const reply = await fetch(url, { headers: { authorization: "Bearer test" } });
        expect(await reply.json()).toEqual({ state: "building", percent: 64, remainingSeconds: 200 });
      }
      expect(prepare).not.toHaveBeenCalled();
      capture.mock.calls[0]![0]!();
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    } finally { await closeMemoryHttpServer(server); }
  });

  it("defers automatic worker claims across SideDive heartbeats and resumes after the last one expires", async () => {
    const service = stubService(() => undefined);
    service.prepareSideDive = () => ({ state: "ready", total: 0, indexed: 0, skipped: 0, warmMs: 0, restored: 0, persistent: true });
    const run = vi.spyOn(service, "runWorkerOnce");
    const capture = vi.spyOn(service, "setCapturePendingListener");
    const server = createMemoryHttpServer({ service, auth: { localServiceToken: "test" }, workerStartupFallbackMs: 60000 });
    const base = await listen(server);
    const pulse = async () => {
      const reply = await fetch(base + "/api/v1/memory/side-dive/prepare",
        { method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" }, body: "{}" });
      expect(await reply.json()).toMatchObject({ state: "ready" });
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      await pulse();
      capture.mock.calls[0]![0]!();
      await vi.advanceTimersByTimeAsync(5000);
      await pulse();
      await vi.advanceTimersByTimeAsync(7999);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await closeMemoryHttpServer(server);
    }
  });

  it("waits for an active worker and Agent source cleanup before completing shutdown", async () => {
    let finishWorker!: () => void;
    let finishSources!: () => void;
    const worker = new Promise<void>((done) => { finishWorker = done; });
    const sources = new Promise<void>((done) => { finishSources = done; });
    const service = stubService(() => undefined);
    const runWorkerOnce = vi.fn(async () => {
      await worker;
      return workerResult(1);
    });
    service.runWorkerOnce = runWorkerOnce;
    const dispose = vi.fn(() => sources);
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      workerStartupFallbackMs: 0,
      agentSourceExecutor: { dispose } as unknown as AgentSourceExecutor,
    });
    servers.push(server);
    await listen(server);
    await waitFor(() => runWorkerOnce.mock.calls.length === 1);
    let closed = false;
    try {
      const closing = closeMemoryHttpServer(server).then(() => { closed = true; });
      await new Promise((done) => setTimeout(done, 10));
      expect(closed).toBe(false);
      expect(dispose).toHaveBeenCalledOnce();
      finishWorker();
      await new Promise((done) => setTimeout(done, 10));
      expect(closed).toBe(false);
      expect(runWorkerOnce).toHaveBeenCalledOnce();
      finishSources();
      await closing;
      expect(closed).toBe(true);
    } finally {
      finishWorker();
      finishSources();
    }
  });

  it.each(["retry", "permanent"] as const)("shares queue recovery before manual and automatic claims (%s)", async (failure) => {
    const fixture = createMemoryServiceFixture();
    const { service } = fixture.createTestService();
    const recover = vi.spyOn(RuntimeRepository.prototype, "requeueLeasedJobsAfterRestart");
    const injected = () => { throw new Error("synthetic queue recovery error"); };
    if (failure === "permanent") recover.mockImplementation(injected);
    else recover.mockImplementationOnce(injected);
    const claims = vi.spyOn(WorkerRunner.prototype, "runWorkerOnce");
    const startup = vi.spyOn(service, "reconcileWorkerStartupInBackground");
    const server = createMemoryHttpServer({ service, auth: { localServiceToken: "test" }, workerStartupFallbackMs: 0 });
    try {
      const base = await listen(server);
      const headers = { authorization: "Bearer test", "content-type": "application/json" };
      const runs = await Promise.all([1, 2].map(() => fetch(base + "/api/v1/worker/run", { method: "POST", headers, body: "{}" })));
      expect(startup).toHaveBeenCalledOnce();
      expect(recover).toHaveBeenCalledTimes(failure === "permanent" ? 3 : 2);
      if (failure === "permanent") {
        expect(runs.map(r => r.status)).toEqual([500, 500]);
        expect(claims).not.toHaveBeenCalled();
      } else {
        expect(runs.map(r => r.status)).toEqual([200, 200]);
        expect(recover.mock.invocationCallOrder.at(-1)!).toBeLessThan(claims.mock.invocationCallOrder[0]!);
      }
      expect((await fetch(base + "/api/v1/health")).status).toBe(200);
      expect((await fetch(base + "/api/v1/auth/check", { headers })).status).toBe(200);
      expect((await fetch(base + "/api/v1/auth/check", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    } finally {
      await closeMemoryHttpServer(server);
      vi.restoreAllMocks();
      await fixture.cleanup();
    }
  });

  it("serves health before startup reconciliation begins", async () => {
    let reconciliations = 0;
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service: stubService(() => {
        reconciliations += 1;
      }),
      workerStartupFallbackMs: 1_000,
      workerPostHealthDelayMs: 250
    });
    servers.push(server);
    const baseUrl = await listen(server);

    const response = await fetch(`${baseUrl}/api/v1/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
    expect(reconciliations).toBe(0);
    await waitFor(() => reconciliations === 1);
  });

  it("starts the worker after a fallback delay when no health probe arrives", async () => {
    let reconciliations = 0;
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service: stubService(() => {
        reconciliations += 1;
      }),
      workerStartupFallbackMs: 20,
      workerPostHealthDelayMs: 0
    });
    servers.push(server);
    await listen(server);

    expect(reconciliations).toBe(0);
    await waitFor(() => reconciliations === 1);
  });

  it("yields to the event loop between startup worker batches", async () => {
    let runs = 0;
    let timerFired = false;
    let timerObservedBeforeSecondRun = false;
    const limits: number[] = [];
    const service = stubService(() => undefined);
    service.runWorkerOnce = async (limit) => {
      limits.push(limit ?? 100);
      runs += 1;
      if (runs === 1) {
        setTimeout(() => {
          timerFired = true;
        }, 0);
        return workerResult(1);
      }
      timerObservedBeforeSecondRun = timerFired;
      return workerResult(0);
    };
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      workerStartupFallbackMs: 0,
      workerPostHealthDelayMs: 0
    });
    servers.push(server);
    await listen(server);

    await waitFor(() => runs >= 2);
    expect(timerObservedBeforeSecondRun).toBe(true);
    expect(limits).toEqual([4, 4]);
  });

  it("does not start the worker when budget reconcile settles before drain", async () => {
    let reconciliations = 0;
    const service = stubService(() => {
      reconciliations += 1;
    });
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      workerStartupFallbackMs: 80,
      workerPostHealthDelayMs: 80
    });
    servers.push(server);

    service.settleBudgetReconcile();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconciliations).toBe(0);

    const baseUrl = await listen(server);
    service.settleBudgetReconcile();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconciliations).toBe(0);

    const response = await fetch(`${baseUrl}/api/v1/health`);
    expect(response.status).toBe(200);
    service.settleBudgetReconcile();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconciliations).toBe(0);

    await waitFor(() => reconciliations === 1);
  });

  it("reschedules an already started idle worker when budget reconcile settles", async () => {
    let runs = 0;
    const service = stubService(() => undefined);
    service.nextWorkerRunAt = () => undefined;
    service.runWorkerOnce = async () => {
      runs += 1;
      return workerResult(0);
    };
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      workerStartupFallbackMs: 0,
      workerPostHealthDelayMs: 0
    });
    servers.push(server);
    await listen(server);
    await waitFor(() => runs === 1);

    service.nextWorkerRunAt = () => Date.now() + 10;
    service.settleBudgetReconcile();
    await waitFor(() => runs === 2);
  });

  it("replaces a later midnight wake with the earlier budget retry", async () => {
    let runs = 0;
    const laterWakeAt = Date.now() + 60_000;
    const service = stubService(() => undefined);
    service.nextWorkerRunAt = () => laterWakeAt;
    service.runWorkerOnce = async () => {
      runs += 1;
      return workerResult(0);
    };
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      workerStartupFallbackMs: 0,
      workerPostHealthDelayMs: 0
    });
    servers.push(server);
    await listen(server);
    await waitFor(() => runs === 1);

    service.nextWorkerRunAt = () => Date.now() + 10;
    service.settleBudgetReconcile();
    await waitFor(() => runs === 2, 500);
  });

  it("does not start the worker when persist recovers before drain", async () => {
    let reconciliations = 0;
    const service = stubService(() => {
      reconciliations += 1;
    });
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      workerStartupFallbackMs: 80,
      workerPostHealthDelayMs: 80
    });
    servers.push(server);

    service.settlePersistRecovered();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconciliations).toBe(0);

    const baseUrl = await listen(server);
    service.settlePersistRecovered();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconciliations).toBe(0);

    const response = await fetch(`${baseUrl}/api/v1/health`);
    expect(response.status).toBe(200);
    service.settlePersistRecovered();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconciliations).toBe(0);

    await waitFor(() => reconciliations === 1);
  });

  it("drains an already started idle worker when persist recovers without a timed job", async () => {
    let runs = 0;
    const service = stubService(() => undefined);
    service.nextWorkerRunAt = () => undefined;
    service.runWorkerOnce = async () => {
      runs += 1;
      return workerResult(0);
    };
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      workerStartupFallbackMs: 0,
      workerPostHealthDelayMs: 0
    });
    servers.push(server);
    await listen(server);
    await waitFor(() => runs === 1);

    service.settlePersistRecovered();
    await waitFor(() => runs === 2);
  });

  it("does not start the worker after dispose when persist recovers", async () => {
    let reconciliations = 0;
    const service = stubService(() => {
      reconciliations += 1;
    });
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      workerStartupFallbackMs: 0,
      workerPostHealthDelayMs: 0
    });
    await listen(server);
    await waitFor(() => reconciliations === 1);
    await closeMemoryHttpServer(server);
    service.settlePersistRecovered();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconciliations).toBe(1);
  });

  it("does not start the worker after dispose when budget reconcile settles", async () => {
    let reconciliations = 0;
    const service = stubService(() => {
      reconciliations += 1;
    });
    const server = createMemoryHttpServer({
      auth: { allowAnonymous: true },
      service,
      workerStartupFallbackMs: 0,
      workerPostHealthDelayMs: 0
    });
    await listen(server);
    await waitFor(() => reconciliations === 1);
    await closeMemoryHttpServer(server);
    service.settleBudgetReconcile();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconciliations).toBe(1);
  });
});

function stubService(reconcile: () => void): StartupServiceStub {
  let listener: (() => void) | undefined;
  let persistListener: (() => void) | undefined;
  return {
    health() {
      return { ok: true };
    },
    reconcileWorkerStartupInBackground: async () => reconcile(),
    notifyWorkerWorkAvailable() {},
    async runWorkerOnce() {
      return workerResult(0);
    },
    nextWorkerRunAt() {
      return undefined;
    },
    setAppBudgetReconcileListener(next?: () => void) {
      listener = next;
    },
    setWorkerStartupBarrier: () => undefined,
    setCapturePendingListener: () => undefined,
    setPersistRecoveredListener(next?: () => void) {
      persistListener = next;
    },
    settleBudgetReconcile() {
      listener?.();
    },
    settlePersistRecovered() {
      persistListener?.();
    }
  } as unknown as StartupServiceStub;
}

type StartupServiceStub = MemoryService & {
  settleBudgetReconcile(): void;
  settlePersistRecovered(): void;
};

function workerResult(leased: number): Awaited<ReturnType<MemoryService["runWorkerOnce"]>> {
  return {
    leased,
    succeeded: 0,
    failed: 0,
    jobs: leased > 0
      ? [{ jobId: "startup-job", jobType: "embedding", status: "succeeded" }]
      : [],
    embeddingRetries: {
      leased: 0,
      succeeded: 0,
      failed: 0,
      items: []
    },
    changeSeq: 0,
    syncCursor: "0",
    serverTime: new Date().toISOString()
  };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected TCP address");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
