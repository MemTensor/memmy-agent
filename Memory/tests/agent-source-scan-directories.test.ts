import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeepseekHarnessSourceAdapter } from "../src/agent-source/adapters/deepseek-harness/index.js";
import { createHermesSourceAdapter } from "../src/agent-source/adapters/hermes/index.js";
import * as agentPaths from "../src/agent-source/agent-paths.js";
import { createAgentSourceExecutor, createBuiltinSourceRegistry } from "../src/agent-source/runtime.js";
import { openMemoryAgentSourceScanStore } from "../src/agent-source/scan-store.js";
import { createMemoryServiceFixture } from "./fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
let executor: ReturnType<typeof createAgentSourceExecutor> | undefined;

afterEach(async () => {
  await executor?.dispose();
  executor = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fixture.cleanup();
});

function isolateHome(root: string) {
  const home = join(root, "test home");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  expect(homedir()).toBe(home);
  for (const key of ["APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CLAUDE_CONFIG_DIR",
    "CODEX_HOME", "OPENCODE_CONFIG_DIR", "OPENCLAW_STATE_DIR", "HERMES_HOME", "DSH_HOME",
    "WORKBUDDY_CONFIG_DIR", "CODEBUDDY_CONFIG_DIR", "PI_CODING_AGENT_DIR", "QWENWORK_CONFIG_DIR"]) {
    vi.stubEnv(key, undefined);
  }
  return home;
}

const targets: Array<[sourceId: string, directory: (home: string) => string]> = [
  ["cursor", () => agentPaths.resolveCursorDataPaths().workspaceStorageDirectory],
  ["claude_code", home => join(home, ".claude", "projects")],
  ["codex", home => join(home, ".codex", "sessions")],
  ["antigravity", home => join(home, ".gemini", "antigravity", "brain")],
  ["openclaw", home => join(home, ".openclaw")],
  ["hermes", () => join(agentPaths.resolveHermesHomeDirectory(), "sessions")],
  ["deepseek_harness", home => join(home, ".dsh", "sessions")],
  ["deepseek_harness", () => agentPaths.resolveDeepseekHarnessSessionDirectories()[1]!],
  ["workbuddy", home => join(home, ".workbuddy", "projects")],
  ["pi", home => join(home, ".pi", "agent", "sessions")],
  ["qwenwork", home => join(home, ".qwenworkcn", "projects")]
];

it("covers every built-in, including both DeepSeek installations and database-only OpenCode", () => {
  const home = isolateHome(fixture.createTestRoot());
  const registry = createBuiltinSourceRegistry();
  const directories = Object.fromEntries(registry.list().map(a => [a.descriptor.sourceId, a.scanDirectories]));
  const expected: Record<string, string[]> = { opencode: [] };
  for (const [id, directory] of targets) (expected[id] ??= []).push(directory(home));
  expect(directories).toStrictEqual(expected);
  expect(registry.require("hermes").descriptor.dataPath).toBe(agentPaths.resolveHermesHomeDirectory());
  expect(registry.require("antigravity").descriptor.dataPath).toBe(join(home, ".gemini", "antigravity"));
  expect(registry.require("deepseek_harness").descriptor.dataPath).toBe(join(home, ".dsh", "sessions"));
});

it("honours configured locations and keeps an explicit DeepSeek profile exclusive", async () => {
  const home = isolateHome(fixture.createTestRoot());
  const custom = join(home, "other profile");
  for (const key of ["HERMES_HOME", "DSH_HOME", "CODEX_HOME", "PI_CODING_AGENT_DIR", "CLAUDE_CONFIG_DIR",
    "WORKBUDDY_CONFIG_DIR", "QWENWORK_CONFIG_DIR", "OPENCLAW_STATE_DIR"]) vi.stubEnv(key, custom);
  const registry = createBuiltinSourceRegistry();
  for (const id of ["hermes", "deepseek_harness", "codex", "pi"]) {
    expect(registry.require(id).scanDirectories).toEqual([join(custom, "sessions")]);
  }
  for (const id of ["claude_code", "workbuddy", "qwenwork"]) {
    expect(registry.require(id).scanDirectories).toEqual([join(custom, "projects")]);
  }
  expect(registry.require("openclaw").scanDirectories).toEqual([custom]);
  expect(await registry.require("hermes").getRetirableScanDirectories!()).toEqual([join(custom, "sessions")]);
  expect(await registry.require("deepseek_harness").getRetirableScanDirectories!()).toEqual([join(custom, "sessions")]);
  vi.stubEnv("DSH_HOME", undefined);
  expect(createDeepseekHarnessSourceAdapter({ sessionsRoot: home }).scanDirectories).toEqual([home]);
});

function setup() {
  const { root, service } = fixture.createTestService();
  const home = isolateHome(root);
  const registry = createBuiltinSourceRegistry();
  const statePath = join(root, "state.json");
  const scanStoreDirectory = join(root, "scans");
  const start = (sourceRegistry = registry) => {
    const scan = createAgentSourceExecutor({
      service, statePath, scanStoreDirectory, sourceRegistry, configPath: join(root, "config.yaml")
    });
    executor = scan;
    return async () => {
      await scan.startScan({ sourceId: "all", expectedVersion: scan.scanStatus().version });
      await vi.waitFor(() => expect(scan.scanStatus().running).toBe(false), { interval: 10, timeout: 5000 });
      return scan.scanStatus();
    };
  };
  const open = (jobId: string) => openMemoryAgentSourceScanStore(join(scanStoreDirectory, jobId + ".sqlite"), {
    jobId, sourceId: "all", phase: "failed", mode: "incremental", createdAt: "2026-12-01", updatedAt: "2026-12-01"
  });
  return { root, home, registry, statePath, start, open };
}

async function savePriorFailure(open: ReturnType<typeof setup>["open"], sourceId: string, directory: string) {
  const store = await open("prior");
  try {
    store.saveResult({ sourceId, conversationId: "scan", itemKey: "reader", error: `EACCES: permission denied, scandir '${directory}'` });
    store.saveSourceState({ sourceId, mode: "full", phase: "failed", messageCount: 0, resultCount: 1,
      errorCount: 1, updatedAt: "2026-12-01" });
  } finally { store.close(); }
}

it.each(targets)("recognizes a persisted directory failure for %s on startup (#%#)", async (sourceId, resolveDirectory) => {
  const { home, start, open } = setup();
  await savePriorFailure(open, sourceId, resolveDirectory(home));
  const run = start();
  expect(await run()).toMatchObject({ jobId: "prior", status: "completed", results: [], error: null });
  const saved = await open("prior");
  try {
    expect(saved.unresolvedSourceIds()).toEqual([]);
    expect(saved.getSourceState(sourceId)).toMatchObject({ phase: "done", errorCount: 0 });
  } finally { saved.close(); }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(targets)(
  "stops retrying the real %s directory after removal, without clearing another source (#%#)", async (sourceId, resolveDirectory) => {
    const { root, home, registry, start, statePath, open } = setup();
    const directory = resolveDirectory(home);
    mkdirSync(directory, { recursive: true });
    if (sourceId === "antigravity") mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    if (sourceId === "cursor") mkdirSync(join(home, ".cursor"), { recursive: true });
    const progress = () => JSON.parse(readFileSync(statePath, "utf8")).sources[sourceId];
    const run = start();
    expect((await run()).status).toBe("completed");
    const before = progress();
    expect(before.lastScannedAt).toBeTruthy();
    chmodSync(directory, 0);
    const first = await run().finally(() => chmodSync(directory, 0o700));
    expect(first.status).toBe("failed");
    const store = await open(first.jobId!);
    try {
      expect(store.count(sourceId)).toBe(0);
      expect(store.errorDetails(sourceId)).toContainEqual({ conversationId: "scan", reason: expect.stringContaining(`scandir '${directory}'`) });
    } finally { store.close(); }
    expect(progress()).toEqual(before);
    // Keep the scanner and its state outside the isolated home. Only the target is installed so far.
    renameSync(home, join(root, "removed"));
    expect(await registry.require(sourceId).detect()).toBe(false);
    const other = sourceId === "cursor" ? "codex" : "cursor";
    const folder = join(home, "." + other, "skills", "sample");
    mkdirSync(folder, { recursive: true });
    mkdirSync(registry.require(other).descriptor.dataPath, { recursive: true });
    const skill = join(folder, "SKILL.md");
    writeFileSync(skill, "---\nname: sample\ndescription: Example\n---\nTest", { mode: 0 });
    const retry = await run().finally(() => chmodSync(skill, 0o600));
    expect(retry.attemptId).not.toBe(first.attemptId);
    expect(retry).toMatchObject({ jobId: first.jobId, status: "failed", results: [{ sourceId: other, skills: { reason: "read" } }] });
    expect(await run()).toMatchObject({ jobId: first.jobId, status: "completed", error: null });
    for (let i = 0; i < 2; i++) {
      const next = await run();
      expect(next.jobId).not.toBe(first.jobId);
      expect(next).toMatchObject({ status: "completed", results: [{ sourceId: other }] });
    }
    expect(progress()).toEqual(before);
    renameSync(home, join(root, "other"));
    renameSync(join(root, "removed"), home);
    for (let i = 0; i < 2; i++) {
      expect(await run()).toMatchObject({ status: "completed", results: [{ sourceId, emittedMessages: 0 }] });
    }
  }
);

// Exercise the Windows path selection rules against isolated native directories on any host.
function windowsHermes(home: string) {
  const homeDirectory = "C:\\Users\\test";
  const options = { platform: "win32" as const, homeDirectory, environment: { LOCALAPPDATA: "C:\\Users\\LocalData" } };
  const local = (path: string) => join(home, ...win32.relative(homeDirectory, path).split("\\"));
  const resolve = agentPaths.resolveHermesHomeDirectory;
  const [current, legacy] = agentPaths.resolveHermesHomeCandidates(options);
  const roots = { current: local(current), legacy: local(legacy!) };
  vi.spyOn(agentPaths, "resolveHermesHomeCandidates").mockReturnValue([roots.current, roots.legacy]);
  vi.spyOn(agentPaths, "resolveHermesHomeDirectory").mockImplementation(() =>
    local(resolve({ ...options, exists: path => existsSync(local(path)) })));
  return roots;
}

it("does not expand an injected Hermes profile or retire a still-present Windows root", async () => {
  const home = isolateHome(fixture.createTestRoot());
  const { legacy, current } = windowsHermes(home);
  const pinned = createHermesSourceAdapter({ rootDirectory: current });
  expect(await pinned.getRetirableScanDirectories!()).toEqual([join(current, "sessions")]);
  const adapter = createHermesSourceAdapter();
  mkdirSync(legacy, { recursive: true });
  expect(await adapter.getRetirableScanDirectories!()).toEqual([]);
  renameSync(legacy, legacy + ".removed");
  writeFileSync(dirname(current), "not a directory");
  expect(await adapter.getRetirableScanDirectories!()).toEqual([]);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["legacy", "current"] as const)(
  "keeps the Windows Hermes error if the %s location cannot be inspected", async location => {
    const home = isolateHome(fixture.createTestRoot());
    const roots = windowsHermes(home);
    const adapter = createHermesSourceAdapter();
    const parent = dirname(roots[location]);
    mkdirSync(parent, { recursive: true });
    chmodSync(parent, 0);
    try {
      expect(await adapter.getRetirableScanDirectories!()).toEqual([]);
    } finally { chmodSync(parent, 0o700); }
  }
);

it("retires a persisted Windows Hermes legacy error without adding a second live scan path", async () => {
  const { home, open, start } = setup();
  const { legacy, current } = windowsHermes(home);
  await savePriorFailure(open, "hermes", join(legacy, "sessions"));
  const registry = createBuiltinSourceRegistry();
  expect(registry.require("hermes").scanDirectories).toEqual([join(current, "sessions")]);
  const run = start(registry);
  expect(await run()).toMatchObject({ jobId: "prior", status: "completed", results: [] });
  const saved = await open("prior");
  try {
    expect(saved.getSourceState("hermes")).toMatchObject({ phase: "done", errorCount: 0 });
    expect(saved.unresolvedSourceIds()).toEqual([]);
  } finally { saved.close(); }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "reopens a failed Windows Hermes job after the default changes, retaining only Cursor's error", async () => {
    const { root, home, start, statePath } = setup();
    const { legacy, current } = windowsHermes(home);
    const sessions = join(legacy, "sessions");
    mkdirSync(sessions, { recursive: true });
    const initial = createBuiltinSourceRegistry();
    expect(initial.require("hermes").descriptor.dataPath).toBe(legacy);
    const run = start(initial);
    expect((await run()).status).toBe("completed");
    const progress = () => JSON.parse(readFileSync(statePath, "utf8")).sources.hermes;
    const before = progress();
    chmodSync(sessions, 0);
    const failed = await run().finally(() => chmodSync(sessions, 0o700));
    expect(failed).toMatchObject({ status: "failed", results: [{ sourceId: "hermes", conversationErrorCount: 1 }] });
    await executor!.dispose();
    renameSync(legacy, join(root, "removed"));
    const restarted = createBuiltinSourceRegistry();
    expect(restarted.require("hermes").descriptor.dataPath).toBe(current);
    const skill = join(home, ".cursor", "skills", "sample", "SKILL.md");
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, "---\nname: sample\ndescription: Test\n---\nTest", { mode: 0 });
    const retry = start(restarted);
    const remaining = await retry().finally(() => chmodSync(skill, 0o600));
    expect(remaining).toMatchObject({ jobId: failed.jobId, status: "failed",
      results: [{ sourceId: "cursor", skills: { reason: "read" } }] });
    expect(await retry()).toMatchObject({ jobId: failed.jobId, status: "completed" });
    for (let i = 0; i < 2; i++) {
      const next = await retry();
      expect(next.status).toBe("completed");
      expect(next.jobId).not.toBe(failed.jobId);
    }
    expect(progress()).toEqual(before);
  }
);

it("keeps a prior desktop-only DeepSeek failure until its installation disappears", async () => {
  const { root, start, open } = setup();
  const desktop = agentPaths.resolveDeepseekHarnessSessionDirectories()[1]!;
  const harness = dirname(desktop);
  mkdirSync(harness, { recursive: true });
  await savePriorFailure(open, "deepseek_harness", desktop);
  const run = start();
  for (let i = 0; i < 3; i++) {
    expect(await run()).toMatchObject({ jobId: "prior", status: "failed",
      results: [{ sourceId: "deepseek_harness", errorCount: 1 }] });
  }
  const store = await open("prior");
  try {
    expect(store.getSourceState("deepseek_harness")).toMatchObject({ phase: "failed", errorCount: 1 });
    expect(store.conversationErrorCount("deepseek_harness")).toBe(1);
  } finally { store.close(); }
  renameSync(dirname(harness), join(root, "removed"));
  expect(await run()).toMatchObject({ jobId: "prior", status: "completed", results: [] });
});

it("rechecks a desktop root restored while the directory probe is paused", async () => {
  const { registry, start, open } = setup();
  const desktop = agentPaths.resolveDeepseekHarnessSessionDirectories()[1]!;
  await savePriorFailure(open, "deepseek_harness", desktop);
  const adapter = registry.require("deepseek_harness");
  const probe = adapter.getRetirableScanDirectories!;
  adapter.getRetirableScanDirectories = async () => {
    const directories = await probe();
    adapter.getRetirableScanDirectories = probe;
    await executor!.pauseScan();
    return directories;
  };
  const run = start();
  expect(await run()).toMatchObject({ jobId: "prior", status: "paused" });
  mkdirSync(dirname(desktop), { recursive: true });
  expect(await run()).toMatchObject({ jobId: "prior", status: "failed",
    results: [{ sourceId: "deepseek_harness", errorCount: 1 }] });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "retains a real DeepSeek desktop error across missing sessions and denied parent access until recovery", async () => {
    const { root, start, open } = setup();
    const desktop = agentPaths.resolveDeepseekHarnessSessionDirectories()[1]!;
    mkdirSync(desktop, { recursive: true });
    const run = start();
    chmodSync(desktop, 0);
    const first = await run().finally(() => chmodSync(desktop, 0o700));
    expect(first.status).toBe("failed");
    const moved = join(root, "moved");
    renameSync(desktop, moved);
    expect(await run()).toMatchObject({ jobId: first.jobId, status: "failed",
      results: [{ sourceId: "deepseek_harness", errorCount: 1 }] });
    chmodSync(dirname(desktop), 0);
    const denied = await run().finally(() => chmodSync(dirname(desktop), 0o700));
    expect(denied).toMatchObject({ jobId: first.jobId, status: "failed" });
    const store = await open(first.jobId!);
    try {
      expect(store.errorDetails("deepseek_harness")).toContainEqual({
        conversationId: "scan", reason: expect.stringContaining(`scandir '${desktop}'`)
      });
    } finally { store.close(); }
    renameSync(moved, desktop);
    expect(await run()).toMatchObject({ jobId: first.jobId, status: "completed", error: null });
  }
);

it("does not retire OpenCode database errors after the database disappears", async () => {
  const { root, registry, start, open } = setup();
  const db = registry.require("opencode").descriptor.dataPath;
  mkdirSync(dirname(db), { recursive: true });
  writeFileSync(db, "not a SQLite database");
  const run = start();
  const failed = await run();
  expect(failed.status).toBe("failed");
  renameSync(db, join(root, "removed.db"));
  expect(await run()).toMatchObject({ jobId: failed.jobId, status: "failed", results: [{ sourceId: "opencode", errorCount: 1 }] });
  const store = await open(failed.jobId!);
  try {
    expect(store.conversationErrorCount("opencode")).toBe(1);
    expect(store.unfinishedSourceIds()).toContain("opencode");
  } finally { store.close(); }
});

it("rejects descriptor-only paths, arbitrary subdirectories and inactive DeepSeek profiles", async () => {
  const root = fixture.createTestRoot();
  const home = isolateHome(root);
  const desktop = agentPaths.resolveDeepseekHarnessSessionDirectories()[1]!;
  vi.stubEnv("DSH_HOME", join(home, "custom"));
  const registry = createBuiltinSourceRegistry();
  const store = await openMemoryAgentSourceScanStore(join(root, "prior.sqlite"), {
    jobId: "prior", sourceId: "all", phase: "failed", mode: "incremental", createdAt: "2026-12-01", updatedAt: "2026-12-01"
  });
  try {
    for (const { descriptor: { sourceId, dataPath }, scanDirectories } of registry.list()) {
      const directory = sourceId === "deepseek_harness" ? desktop
        : scanDirectories?.includes(dataPath) ? join(dataPath, "unexpected") : dataPath;
      store.saveResult({ sourceId, conversationId: "scan", itemKey: "reader", error: `EACCES: permission denied, scandir '${directory}'` });
      store.retireMissingSource(sourceId, scanDirectories ?? []);
      expect(store.conversationErrorCount(sourceId), sourceId).toBe(1);
    }
  } finally { store.close(); }
});
