import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireSqliteServerLock, acquireUserServiceLock, assertLoopbackBindHost, markRuntimeStateStopping } from "../src/server/index.js";
import {
  SERVICE_LOCK_REPROBE_DELAY_MS,
  inspectServiceLockOwner,
  probeServiceLockOwner
} from "../src/server/service-lock-ownership.js";
import { MEMORY_PROTOCOL_VERSION } from "../src/version.js";

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("Memory server sqlite lock", () => {
  it("removes exit handlers when locks are released across repeated restarts", () => {
    const root = mkdtempSync(join(tmpdir(), "memmy-memory-server-restart-lock-"));
    roots.push(root);
    const listeners = process.listenerCount("exit");
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const lock = acquireSqliteServerLock({ sqlitePath: join(root, "memory.sqlite"), host: "127.0.0.1", port: 18960 });
      lock?.release();
    }
    expect(process.listenerCount("exit")).toBe(listeners);
  });

  it("allows only loopback bind hosts", () => {
    expect(() => assertLoopbackBindHost("127.0.0.1")).not.toThrow();
    expect(() => assertLoopbackBindHost("::1")).not.toThrow();
    expect(() => assertLoopbackBindHost("localhost")).not.toThrow();
    expect(() => assertLoopbackBindHost("0.0.0.0")).toThrow("loopback address");
  });

  it("rejects a second live server for the same sqlite path", () => {
    const root = mkdtempSync(join(tmpdir(), "mindock-memory-server-lock-"));
    roots.push(root);
    const sqlitePath = join(root, "memory.sqlite");
    const first = acquireSqliteServerLock({
      sqlitePath,
      host: "127.0.0.1",
      port: 18960
    });

    expect(() => acquireSqliteServerLock({
      sqlitePath,
      host: "127.0.0.1",
      port: 18991
    })).toThrow(/already served by pid/);

    first?.release();
    const second = acquireSqliteServerLock({
      sqlitePath,
      host: "127.0.0.1",
      port: 18991
    });
    second?.release();
  });

  it("replaces stale sqlite lock files", () => {
    const root = mkdtempSync(join(tmpdir(), "mindock-memory-server-stale-lock-"));
    roots.push(root);
    const sqlitePath = join(root, "memory.sqlite");
    const lockPath = `${sqlitePath}.server.lock`;
    writeFileSync(lockPath, JSON.stringify({
      pid: 0,
      host: "127.0.0.1",
      port: 18960
    }), "utf8");

    const lock = acquireSqliteServerLock({
      sqlitePath,
      host: "127.0.0.1",
      port: 18991
    });
    const payload = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; port: number };

    expect(payload.pid).toBe(process.pid);
    expect(payload.port).toBe(18991);
    lock?.release();
  });
});

function serviceHomeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "memmy-service-lock-ownership-"));
  roots.push(root);
  return join(root, "memory-service");
}

function writeServiceLock(
  serviceHome: string,
  record: Record<string, unknown>,
  ageMs = 10_000
): string {
  mkdirSync(serviceHome);
  const lockPath = join(serviceHome, "service.lock");
  writeFileSync(lockPath, `${JSON.stringify(record)}\n`, "utf8");
  const past = new Date(Date.now() - ageMs);
  utimesSync(lockPath, past, past);
  return lockPath;
}

function health(protocolVersion: unknown = MEMORY_PROTOCOL_VERSION): Response {
  return new Response(JSON.stringify({ ok: true, protocolVersion }), { status: 200 });
}

function unreachableFetch(): Promise<Response> {
  return Promise.reject(new Error("ECONNREFUSED"));
}

describe("Memory service.lock ownership", () => {
  const base = { host: "127.0.0.1", port: 18991 };

  it("clears a stale lock whose pid was reused by an unrelated process", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base, protocolVersion: MEMORY_PROTOCOL_VERSION });
    vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    const lock = await acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 });
    const payload = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    expect(payload.pid).toBe(process.pid);
    expect(payload.port).toBe(18960);
    expect(payload.protocolVersion).toBe(MEMORY_PROTOCOL_VERSION);
    lock.release();
  });

  it("does not treat EPERM as proof that the lock belongs to a live Memory service", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: 424242, ...base });
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    const lock = await acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 });
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid });
    lock.release();
  });

  it("keeps the lock when the live service answers health", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base });
    const before = readFileSync(lockPath, "utf8");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => health());

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/already served by pid/);
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  it("never deletes a lock when the responding service uses another protocol version", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base });
    const before = readFileSync(lockPath, "utf8");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => health(999));

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/runs protocol 999/);
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  it("fails explicitly when the lock file itself records an incompatible protocol version", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base, protocolVersion: 999 });
    const before = readFileSync(lockPath, "utf8");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => health());

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/runs protocol 999/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  it("brackets IPv6 lock hosts before probing", async () => {
    const serviceHome = serviceHomeRoot();
    writeServiceLock(serviceHome, { pid: process.pid, host: "::1", port: 18991 });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => health());

    await expect(acquireUserServiceLock({ serviceHome, host: "::1", port: 18960 }))
      .rejects.toThrow(/already served by pid/);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe("http://[::1]:18991/api/v1/health");
  });

  it("keeps a lock that was replaced by another owner while the probe awaited", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base });
    const replacement = `${JSON.stringify({ pid: process.pid, ...base, generation: "new" })}\n`;
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        writeFileSync(lockPath, replacement, "utf8");
        return unreachableFetch();
      }
      return health();
    });

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/already served by pid/);
    expect(readFileSync(lockPath, "utf8")).toBe(replacement);
  });

  // Connection refused is retried; a probe timeout is not (see the timeout cases below).
  it("reprobes a temporarily unreachable health endpoint instead of deleting its lock", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base });
    const before = readFileSync(lockPath, "utf8");
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      if (calls < 3) return unreachableFetch();
      return health();
    });

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/already served by pid/);
    expect(fetchSpy.mock.calls.length).toBe(3);
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  it("does not delete a freshly written lock before its HTTP listener binds", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base }, 0);
    vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/startup-window/);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("keeps the lock during shutdown when runtime.json still names the same pid", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base });
    writeFileSync(join(serviceHome, "runtime.json"), JSON.stringify({ pid: process.pid, protocolVersion: MEMORY_PROTOCOL_VERSION, status: "ready" }));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/runtime-state/);
    expect(fetchSpy.mock.calls.length).toBe(1);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("still protects the shutdown window when runtime.json is within 3 seconds", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base });
    const statePath = join(serviceHome, "runtime.json");
    writeFileSync(statePath, JSON.stringify({ pid: process.pid, protocolVersion: MEMORY_PROTOCOL_VERSION, status: "ready" }));
    const stale = new Date(Date.now() - 2_000);
    utimesSync(statePath, stale, stale);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/runtime-state/);
    expect(fetchSpy.mock.calls.length).toBe(1);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("stops blocking on a runtime.json older than 3 seconds", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base });
    const statePath = join(serviceHome, "runtime.json");
    writeFileSync(statePath, JSON.stringify({ pid: process.pid, protocolVersion: MEMORY_PROTOCOL_VERSION, status: "ready" }));
    const stale = new Date(Date.now() - 4_000);
    utimesSync(statePath, stale, stale);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    const lock = await acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 });
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid, port: 18960 });
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    lock.release();
  });

  it("clears a lock whose payload is not an object", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, [1, 2, 3] as unknown as Record<string, unknown>);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => health());

    const lock = await acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 });
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid });
    lock.release();
  });

  it("treats malformed lock fields as missing without building a probe URL", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, host: "127.0.0.1", port: "18991" });
    const before = readFileSync(lockPath, "utf8");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => health());

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/already served by pid/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  // A long-running service writes runtime.json only at startup, so its shutdown
  // window is signalled by a fresh "stopping" state written in the finally block.
  it("protects a long-running shutdown after an hour-old lock when stopping is marked", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base, protocolVersion: MEMORY_PROTOCOL_VERSION }, 3_600_000);
    writeFileSync(join(serviceHome, "runtime.json"), JSON.stringify({ pid: process.pid, protocolVersion: MEMORY_PROTOCOL_VERSION, status: "stopping" }));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/runtime-state/);
    expect(fetchSpy.mock.calls.length).toBe(1);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("lets a leftover stopping marker expire after 3 seconds", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base, protocolVersion: MEMORY_PROTOCOL_VERSION }, 3_600_000);
    const statePath = join(serviceHome, "runtime.json");
    writeFileSync(statePath, JSON.stringify({ pid: process.pid, protocolVersion: MEMORY_PROTOCOL_VERSION, status: "stopping" }));
    const stale = new Date(Date.now() - 4_000);
    utimesSync(statePath, stale, stale);
    vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    const lock = await acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 });
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid, port: 18960 });
    lock.release();
  });

  it.each([
    ["non-object JSON", "[1, 2]"],
    ["missing protocolVersion", '{"ok":true}'],
    ["string protocolVersion", '{"ok":true,"protocolVersion":"1"}']
  ])("keeps the lock for a foreign health response (%s)", async (_label, body) => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(body, { status: 200 }));

    const error = await acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 })
      .then(() => undefined, (reason: unknown) => reason as Error);
    expect(error?.message).toMatch(/already served by pid/);
    expect(error?.message).toMatch(/unprobeable/);
    expect(error?.message).not.toContain("runs protocol undefined");
    expect(existsSync(lockPath)).toBe(true);
  });

  it("names the incompatible protocol version without an undefined endpoint", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, protocolVersion: 999 });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => health());

    const error = await acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 })
      .then(() => undefined, (reason: unknown) => reason as Error);
    expect(error?.message).toContain("runs protocol 999");
    expect(error?.message).not.toContain("at undefined");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(lockPath)).toBe(true);
  });
});

describe("Memory service.lock changes during reprobes", () => {
  const base = { host: "127.0.0.1", port: 18991 };
  const noDelay = async () => {};

  it("reports gone/missing-lock when the owner removes its lock during a reprobe", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base }, 3_600_000);
    let calls = 0;
    const verdict = await inspectServiceLockOwner({
      lockPath,
      serviceHome,
      expectedProtocolVersion: MEMORY_PROTOCOL_VERSION,
      request: async () => {
        calls += 1;
        if (calls === 2) rmSync(lockPath);
        return unreachableFetch();
      },
      sleep: noDelay
    });
    expect(verdict).toMatchObject({ ownership: "gone", reason: "missing-lock" });
  });

  it("reclaims a lock that disappears while a reprobe is in flight", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base }, 3_600_000);
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      if (calls === 2) rmSync(lockPath);
      return unreachableFetch();
    });

    const lock = await acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 });
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid, port: 18960 });
    lock.release();
  });

  it("reports lock-replaced when another owner writes during a reprobe", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base }, 3_600_000);
    const replacement = `${JSON.stringify({ pid: process.pid, ...base, generation: "new" })}\n`;
    let calls = 0;
    const verdict = await inspectServiceLockOwner({
      lockPath,
      serviceHome,
      expectedProtocolVersion: MEMORY_PROTOCOL_VERSION,
      request: async () => {
        calls += 1;
        if (calls === 2) writeFileSync(lockPath, replacement, "utf8");
        return unreachableFetch();
      },
      sleep: noDelay
    });
    expect(verdict).toMatchObject({ ownership: "other", reason: "lock-replaced" });
    expect(readFileSync(lockPath, "utf8")).toBe(replacement);
  });

  it("never unlinks a replacement written while a reprobe is in flight", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base }, 3_600_000);
    const replacement = `${JSON.stringify({ pid: process.pid, ...base, generation: "new" })}\n`;
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      if (calls === 2) writeFileSync(lockPath, replacement, "utf8");
      return unreachableFetch();
    });

    await expect(acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 }))
      .rejects.toThrow(/already served by pid/);
    expect(readFileSync(lockPath, "utf8")).toBe(replacement);
  });
});

describe("markRuntimeStateStopping", () => {
  it("keeps every identity field while marking a shutdown", () => {
    const serviceHome = serviceHomeRoot();
    mkdirSync(serviceHome, { recursive: true });
    const statePath = join(serviceHome, "runtime.json");
    const state = {
      pid: process.pid,
      endpoint: "http://127.0.0.1:18960",
      configPath: "/tmp/config.yaml",
      sqlitePath: "/tmp/memory.sqlite",
      serviceVersion: "2.1.3",
      protocolVersion: MEMORY_PROTOCOL_VERSION,
      startedAt: "2026-01-01T00:00:00.000Z",
      status: "ready",
      startupPhase: "ready"
    };
    writeFileSync(statePath, JSON.stringify(state));
    const stale = new Date(Date.now() - 3_600_000);
    utimesSync(statePath, stale, stale);

    markRuntimeStateStopping(serviceHome);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual({ ...state, status: "stopping" });
    expect(statSync(statePath).mtimeMs).toBeGreaterThan(Date.now() - 3_000);
  });

  it("leaves another process's runtime state untouched", () => {
    const serviceHome = serviceHomeRoot();
    mkdirSync(serviceHome, { recursive: true });
    const statePath = join(serviceHome, "runtime.json");
    const state = { pid: process.pid + 1, status: "ready" };
    writeFileSync(statePath, JSON.stringify(state));

    markRuntimeStateStopping(serviceHome);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual(state);
  });

  it("does not throw when runtime.json is missing", () => {
    const serviceHome = serviceHomeRoot();
    expect(() => markRuntimeStateStopping(serviceHome)).not.toThrow();
    expect(existsSync(join(serviceHome, "runtime.json"))).toBe(false);
  });
});

describe("service.lock hardening edge cases", () => {
  const base = { host: "127.0.0.1", port: 18991 };
  const acquire = (serviceHome: string) =>
    acquireUserServiceLock({ serviceHome, host: "127.0.0.1", port: 18960 });

  it("keeps a freshly created 0-byte lock instead of deleting it", async () => {
    const serviceHome = serviceHomeRoot();
    mkdirSync(serviceHome, { recursive: true });
    const lockPath = join(serviceHome, "service.lock");
    writeFileSync(lockPath, "", "utf8");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    const error = await acquire(serviceHome).then(() => undefined, (reason: unknown) => reason as Error);
    expect(error?.message).toMatch(/startup-window/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(lockPath)).toBe(true);
  });

  it("clears a half-written lock that is older than the minimum age", async () => {
    const serviceHome = serviceHomeRoot();
    mkdirSync(serviceHome, { recursive: true });
    const lockPath = join(serviceHome, "service.lock");
    writeFileSync(lockPath, '{"pid": ', "utf8");
    const stale = new Date(Date.now() - 10_000);
    utimesSync(lockPath, stale, stale);
    vi.spyOn(globalThis, "fetch").mockImplementation(unreachableFetch);

    const lock = await acquire(serviceHome);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid });
    lock.release();
  });

  it.each<[string, Record<string, unknown>]>([
    ["non-loopback host", { pid: process.pid, host: "192.168.1.10", port: 18991 }],
    ["port above 65535", { pid: process.pid, host: "127.0.0.1", port: 70000 }],
    ["crafted authority", { pid: process.pid, host: "127.0.0.1@evil.example", port: 18991 }]
  ])("does not probe a lock with a %s", async (_label, record) => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, record, 3_600_000);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => health());

    const error = await acquire(serviceHome).then(() => undefined, (reason: unknown) => reason as Error);
    expect(error?.message).toMatch(/unprobeable/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(lockPath)).toBe(true);
  });

  it("removes the empty lock file when writing it fails", async () => {
    const serviceHome = serviceHomeRoot();
    mkdirSync(serviceHome, { recursive: true });
    const lockPath = join(serviceHome, "service.lock");
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return {
        ...actual,
        writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
          if (typeof args[0] === "number") throw new Error("ENOSPC");
          return actual.writeFileSync(...args);
        }
      };
    });
    try {
      vi.resetModules();
      const { acquireUserServiceLock: acquireWithFailingWrite } = await import("../src/server/index.js");
      await expect(acquireWithFailingWrite({ serviceHome, host: "127.0.0.1", port: 18960 })).rejects.toThrow("ENOSPC");
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      vi.doUnmock("node:fs");
    }
  });

  it("includes the last verdict reason in the fallback error", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base });
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, ...base, generation: calls })}\n`, "utf8");
      return unreachableFetch();
    });

    const error = await acquire(serviceHome).then(() => undefined, (reason: unknown) => reason as Error);
    expect(error?.message).toContain("failed to acquire Memory service lock");
    expect(error?.message).toContain("(lock-replaced)");
  });

  it("classifies an aborted health request as a timeout instead of unreachable", async () => {
    const result = await probeServiceLockOwner(
      "http://127.0.0.1:18960",
      MEMORY_PROTOCOL_VERSION,
      async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); },
      10
    );
    expect(result).toEqual({ status: "timeout" });
  });

  it("does not delete a lock whose owner only times out", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base }, 3_600_000);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    });

    const error = await acquire(serviceHome).then(() => undefined, (reason: unknown) => reason as Error);
    expect(error?.message).toMatch(/unresponsive-owner/);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("keeps the lock without reprobing when a probe times out", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base }, 3_600_000);
    let calls = 0;
    const sleepSpy = vi.fn(async () => {});
    const verdict = await inspectServiceLockOwner({
      lockPath,
      serviceHome,
      expectedProtocolVersion: MEMORY_PROTOCOL_VERSION,
      request: async () => {
        calls += 1;
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      },
      sleep: sleepSpy
    });
    expect(verdict).toMatchObject({ ownership: "ours", reason: "unresponsive-owner" });
    expect(calls).toBe(1);
    expect(sleepSpy).not.toHaveBeenCalled();
    expect(existsSync(lockPath)).toBe(true);
  });

  it("stays inside the deadline budget and keeps the lock when it runs out", async () => {
    const serviceHome = serviceHomeRoot();
    const lockPath = writeServiceLock(serviceHome, { pid: process.pid, ...base }, 3_600_000);
    const budgetMs = 300;
    const sleeps: number[] = [];
    const started = Date.now();
    const verdict = await inspectServiceLockOwner({
      lockPath,
      serviceHome,
      expectedProtocolVersion: MEMORY_PROTOCOL_VERSION,
      deadlineMs: started + budgetMs,
      request: async () => unreachableFetch(),
      sleep: async (ms) => {
        sleeps.push(ms);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
      }
    });

    expect(verdict).toMatchObject({ ownership: "ours", reason: "unresponsive-owner" });
    expect(Date.now() - started).toBeLessThan(budgetMs + 300);
    expect(sleeps.length).toBeGreaterThan(0);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(SERVICE_LOCK_REPROBE_DELAY_MS);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(budgetMs);
    expect(existsSync(lockPath)).toBe(true);
  });
});
