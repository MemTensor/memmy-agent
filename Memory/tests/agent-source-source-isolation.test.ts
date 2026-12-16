import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryServiceError } from "../src/utils/error.js";
import { createSourceRegistry } from "../src/agent-source/adapters/source-registry.js";
import type { ScanOptions, SourceAdapter } from "../src/agent-source/adapters/types.js";
import { createAgentSourceExecutor } from "../src/agent-source/runtime.js";
import * as scanStore from "../src/agent-source/scan-store.js";
import { openSourceCheckpoints } from "../src/agent-source/source-checkpoints.js";
import { createMemoryServiceFixture } from "./fixtures/memory-service-fixture.js";

const memory = createMemoryServiceFixture();
afterEach(async () => { vi.restoreAllMocks(); await memory.cleanup(); });

function source(sourceId: string, scan: SourceAdapter["scan"]): SourceAdapter {
  return { descriptor: { sourceId, displayName: sourceId, builtin: true, dataPath: "/fixture" },
    detect: async () => true, scan };
}

function setup(sources: SourceAdapter[]) {
  const { root, db, service } = memory.createTestService();
  const statePath = join(root, "agent-sources.json");
  const executor = createAgentSourceExecutor({
    service, statePath, configPath: join(root, "config.yaml"),
    sourceRegistry: createSourceRegistry(sources), resolveAgentSkillRoot: () => null
  });
  return { executor, statePath, db };
}

it.each(["detect", "stage", "stage conflict", "prepare", "ingest"])("isolates a %s failure and retries from each source's saved progress", async phase => {
  const scans = new Map<string, ScanOptions>();
  const failure = new Error(`failed during ${phase}`);
  let fail = false;
  let day = 1;
  const open = scanStore.openMemoryAgentSourceScanStore;
  vi.spyOn(scanStore, "openMemoryAgentSourceScanStore").mockImplementation(async (...args) => {
    const store = await open(...args);
    const read = store.messages;
    vi.spyOn(store, "messages").mockImplementation((sourceId, ...params) => {
      if (fail && sourceId === "broken" && store.getSourceState(sourceId)?.phase === phase) throw failure;
      return read(sourceId, ...params);
    });
    return store;
  });
  const sources = ["broken", "healthy"].map(sourceId => source(sourceId, async function* (options) {
    scans.set(sourceId, options);
    if (fail && sourceId === "broken" && phase === "stage") throw failure;
    if (fail && sourceId === "broken" && phase === "stage conflict") throw new MemoryServiceError("conflict", failure.message);
    const conversationId = `${sourceId}-${day}`;
    for (const role of ["user", "assistant"] as const) {
      yield { sourceId, conversationId, role, messageId: `${conversationId}-${role}`, content: `${role} ${conversationId}`,
        createdAt: new Date(Date.UTC(2026, 8, day, 0, role === "user" ? 0 : 1)).toISOString(),
        workspacePath: null, gitRoot: null, rawMeta: {} };
    }
  }));
  sources[0]!.detect = async () => {
    if (fail && phase === "detect") throw failure;
    return true;
  };
  const { executor, statePath, db } = setup(sources);
  const state = () => JSON.parse(readFileSync(statePath, "utf8")).sources;
  const run = async (mode?: "full") => {
    scans.clear();
    await executor.startScan({ sourceId: "all", mode });
    await vi.waitFor(() => expect(executor.scanStatus().running).toBe(false), { timeout: 10000 });
    return executor.scanStatus();
  };
  try {
    expect((await run()).error).toBeNull();
    const previous = state();
    day = 2;
    fail = true;
    const failed = await run("full");
    expect(failed.error).toContain(failure.message);
    expect(failed.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: "broken", errorCount: 1 }),
      expect.objectContaining({ sourceId: "healthy", errorCount: 0 })
    ]));
    const saved = state();
    expect(saved.broken).toMatchObject({ lastScannedAt: previous.broken.lastScannedAt, latestSeenAt: previous.broken.latestSeenAt });
    expect(saved.healthy.latestSeenAt).toBe("2026-09-02T00:01:00.000Z");
    const checkpoints = openSourceCheckpoints(`${statePath}.checkpoints.sqlite`);
    try {
      expect(checkpoints.getCheckpoint("broken", "broken-1")).not.toBeNull();
      expect(checkpoints.getCheckpoint("broken", "broken-2")).toBeNull();
      expect(checkpoints.getCheckpoint("healthy", "healthy-2")).not.toBeNull();
    } finally { checkpoints.close(); }

    const explicit = await run("full");
    expect(explicit).toMatchObject({ jobId: failed.jobId, error: expect.stringContaining(failure.message) });
    if (phase !== "detect") expect(scans.get("broken")?.fullHistory).toBe(true);
    expect(scans.get("healthy")?.fullHistory).toBe(true);
    fail = false;
    expect(await run()).toMatchObject({ jobId: failed.jobId, error: null });
    expect(scans.get("broken")).toMatchObject({ fullHistory: false, since: previous.broken.latestSeenAt });
    expect(scans.get("healthy")).toMatchObject({ fullHistory: false, since: saved.healthy.latestSeenAt });
    expect(state().broken.latestSeenAt).toBe(saved.healthy.latestSeenAt);
    expect(db.db.prepare("SELECT COUNT(*) AS count FROM memories").get()).toEqual({ count: 4 });
  } finally { await executor.dispose(); }
});

it("stops later sources when the user cancels during staging", async () => {
  let reading = false;
  const next = vi.fn(async function* () {});
  const { executor } = setup([source("first", async function* ({ signal }) {
    reading = true;
    await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }), source("second", next)]);
  try {
    await executor.startScan({ sourceId: "all" });
    await vi.waitFor(() => expect(reading).toBe(true));
    await executor.cancelScan();
    expect(executor.scanStatus()).toMatchObject({ status: "cancelled", error: null });
    expect(next).not.toHaveBeenCalled();
  } finally { await executor.dispose(); }
});
