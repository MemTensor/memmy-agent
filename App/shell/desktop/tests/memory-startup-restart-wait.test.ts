import { afterEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStartup } from "../src/main/memory-startup.js";
import { ensureMemoryService, stopManagedChild, type ManagedChild } from "../src/main/runtime-services.js";

const children: ManagedChild[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const child of children.splice(0)) await stopManagedChild(child);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(onRestartRequested?: () => void) {
  const root = await mkdtemp(join(tmpdir(), "memmy-slow-start-"));
  roots.push(root);
  const memoryEntry = join(root, "memory.cjs");
  await writeFile(memoryEntry, "setInterval(() => {}, 60000);");
  const config = {
    memoryDatabasePath: join(root, "test.sqlite"), memoryBaseUrl: "http://127.0.0.1:18960",
    memoryListenHost: "127.0.0.1", memoryListenPort: 18960, memoryToken: "fixture",
    configPath: join(root, "config.yaml"), agentWorkspace: root, agentGatewayBaseUrl: "",
    agentGatewayHealthHost: "", agentGatewayHealthPort: 1, agentGatewayBootstrapSecret: ""
  };
  const startup = new MemoryStartup();
  const start = () => startup.run(() => ensureMemoryService({ memoryEntry, agentEntry: "" }, config, children,
    { appPath: root, appDatabaseFile: "", resourcesPath: root, logDirectory: root, logLevel: "info" },
    true, onRestartRequested, undefined, startup));
  return { config, startup, start };
}

function health(status: string, phase?: string, error?: string) {
  return Response.json({ ok: true, protocolVersion: 1, status, storage: { ready: status === "ready" }, startup: { phase, error } });
}

it("keeps the same child through backup, migration, a joined restart and a transient authentication timeout", async () => {
  const { startup, start } = await fixture();
  vi.useFakeTimers();
  const since = Date.now();
  let probes = 0;
  let attempts = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const elapsed = Date.now() - since;
    if (url.endsWith("/health")) {
      if (probes++ === 0) throw new Error("no listener yet");
      if (elapsed < 202_000) return health("upgrading", "backup.checking");
      if (elapsed < 230_000) return health("upgrading", "migration.starting");
      return health("ready");
    }
    if (!Object.hasOwn(init.headers!, "authorization")) return new Response(null, { status: 401 });
    if (++attempts === 1) throw new DOMException("timed out", "TimeoutError");
    return Response.json({ authenticated: true, authVersion: 1 });
  }));
  const done = start();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(startup.state).toMatchObject({ status: "waiting", phase: "preparing" });
  const child = children[0]!;
  expect(child.process.exitCode).toBeNull();
  const restart = vi.fn(async () => {});
  const joined = startup.run(restart);
  expect(joined).toBe(done);
  await vi.advanceTimersByTimeAsync(0);
  const previous = probes;
  await vi.advanceTimersByTimeAsync(29_999);
  expect(probes).toBe(previous);
  startup.setVisible(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(probes).toBe(previous + 1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(startup.state).toMatchObject({ status: "waiting", phase: "upgrading" });
  await vi.advanceTimersByTimeAsync(35_000);
  await done;
  expect(startup.state).toEqual({ status: "ready" });
  expect(attempts).toBe(2);
  expect(restart).not.toHaveBeenCalled();
  expect(children).toEqual([child]);
  expect(child.process.exitCode).toBeNull();
});

it("adopts the current lock and its start time even without a response or observable writes", async () => {
  const { config, startup, start } = await fixture();
  vi.useFakeTimers();
  const startedAt = Date.now() - 310_000;
  await writeFile(config.memoryDatabasePath + ".server.lock", JSON.stringify({
    pid: process.pid, sqlitePath: config.memoryDatabasePath, port: config.memoryListenPort, startedAt: new Date(startedAt).toISOString()
  }));
  await mkdir(join(roots[0]!, "memory-service"));
  await writeFile(join(roots[0]!, "memory-service", "runtime.json"), JSON.stringify({
    pid: process.pid, sqlitePath: config.memoryDatabasePath, configPath: config.configPath, endpoint: config.memoryBaseUrl,
    status: "upgrading", startupPhase: "migration.starting"
  }));
  let ready = false;
  let probes = 0;
  let adopted!: () => void;
  const firstOwnerProbe = new Promise<void>(resolve => { adopted = resolve; });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (++probes === 2) adopted();
    if (!ready) throw new Error("not responding");
    if (url.endsWith("/health")) return health("ready");
    return Object.hasOwn(init.headers!, "authorization") ? Response.json({ authenticated: true, authVersion: 1 }) : new Response(null, { status: 401 });
  });
  const done = start();
  await firstOwnerProbe;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(startup.state).toMatchObject({ status: "waiting", phase: "upgrading", confirmed: false, startedAt });
  expect(children).toHaveLength(0);
  ready = true;
  startup.setVisible(true);
  await done;
  expect(startup.state.status).toBe("ready");
});

it.each(["disk full", "rejected credential", "process exited"])("preserves a definitive startup failure (%s) for manual retry", async reason => {
  const { startup, start } = await fixture();
  let calls = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (!calls++) throw new Error("no listener");
    if (reason === "disk full") return health("failed", "storage.failed", "SQLITE_FULL");
    if (reason === "process exited") {
      children[0]!.process.kill();
      throw new Error("connection closed");
    }
    return url.endsWith("/health") ? health("ready") : new Response(null, { status: 401 });
  });
  await expect(start()).rejects.toThrow(reason === "disk full" ? /SQLITE_FULL/ : reason === "process exited" ? /exited/ : /authentication/);
  expect(startup.state.status).toBe("failed");
  if (reason === "rejected credential") {
    expect(startup.state).toEqual({
      status: "failed", code: "credential_rejected", error: "Memory authentication rejected the configured credential"
    });
  } else {
    expect(startup.state).not.toHaveProperty("code");
  }
  expect(children).toHaveLength(0);
  const retry = vi.fn(async () => {});
  await startup.run(retry);
  expect(retry).toHaveBeenCalledOnce();
  expect(startup.state.status).toBe("ready");
});

it("reschedules a visible slow check to 30 seconds when the last relevant page is hidden", async () => {
  vi.useFakeTimers();
  const startup = new MemoryStartup();
  startup.observe("preparing", Date.now() - 120_000);
  startup.setVisible(true);
  const probe = vi.fn();
  const done = startup.nextCheck().then(probe);
  await vi.advanceTimersByTimeAsync(3_000);
  startup.setVisible(false);
  await vi.advanceTimersByTimeAsync(26_999);
  expect(probe).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await done;
  expect(probe).toHaveBeenCalledOnce();
});

it("detaches on desktop close without terminating a child preparing storage", async () => {
  const { startup, start } = await fixture();
  vi.useFakeTimers();
  let calls = 0;
  vi.stubGlobal("fetch", async () => {
    if (!calls++) throw new Error("no listener");
    return health("upgrading", "backup.checking");
  });
  const done = start();
  await vi.advanceTimersByTimeAsync(1000);
  expect(startup.state).toMatchObject({ status: "waiting", phase: "preparing" });
  startup.close();
  await expect(done).rejects.toThrow(/stopped observing/);
  expect(children).toHaveLength(1);
  expect(children[0]!.process.exitCode).toBeNull();
});

it("recovers an exited local SideDive Memory process while Desktop stays open", async () => {
  let restart: Promise<void> | undefined;
  const { startup, start } = await fixture(() => { restart = start(); });
  vi.stubEnv("MEMMY_SIDE_DIVE_LOCAL", "1");
  vi.stubEnv("MEMMY_DEV_PROFILE_DIR", roots[0]!);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!children.length) throw new Error("no listener yet");
    if (url.endsWith("/health")) return health("ready");
    return Object.hasOwn(init.headers!, "authorization")
      ? Response.json({ authenticated: true, authVersion: 1 })
      : new Response(null, { status: 401 });
  });
  await start();
  const original = children[0]!;
  await stopManagedChild(original);
  expect(restart).toBeDefined();
  await restart;
  expect(startup.state.status).toBe("ready");
  expect(children).toHaveLength(1);
  expect(children[0]).not.toBe(original);

  const completedRestart = restart;
  startup.close();
  await stopManagedChild(children[0]!);
  expect(restart).toBe(completedRestart);
});
