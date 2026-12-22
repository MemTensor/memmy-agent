import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireSqliteServerLock, acquireUserServiceLock, assertLoopbackBindHost } from "../src/server/index.js";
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

  it("reprobes a slow health endpoint instead of deleting its lock", async () => {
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
});
