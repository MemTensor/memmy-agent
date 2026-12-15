import { createHash } from "node:crypto";
import "./fixtures/isolated-user-home.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withUnrestrictedScanPermit } from "./fixtures/scan-admission-fixture.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { setImmediate as yieldToIO, setTimeout as waitForIO } from "node:timers/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentSourceExecutor,
  createBuiltinSourceRegistry
} from "../src/agent-source/runtime.js";
import type { ScanOptions, SourceAdapter } from "../src/agent-source/adapters/types.js";
import { createAntigravitySourceAdapter } from "../src/agent-source/adapters/antigravity/index.js";
import { readSessionFile } from "../src/agent-source/adapters/session-file-io.js";
import * as scanStoreModule from "../src/agent-source/scan-store.js";
import { openSourceCheckpoints } from "../src/agent-source/source-checkpoints.js";
import { createSourceRegistry } from "../src/agent-source/adapters/source-registry.js";
import { createCursorSkillTarget } from "../src/agent-source/integration/cursor/index.js";
import { createCodexSkillTarget } from "../src/agent-source/integration/codex/index.js";
import { createSkillTargetRegistry } from "../src/agent-source/integration/target-registry.js";
import type { SkillTarget } from "../src/agent-source/integration/types.js";
import type { MemoryService } from "../src/service/memory-service.js";
import { configWithMemoryGates, createCapturingEmbedder, createFailingLlm, createMemoryServiceFixture } from "./fixtures/memory-service-fixture.js";
import { Repositories } from "../src/storage/repositories.js";
import { readAgentSkillInventory } from "@memmy/agent-source-core";

const roots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("standalone Agent source executor", () => {
  it("keeps nested same-basename plugin identities distinct and upgrades old aliases on complete scans", async () => {
    const root = tempRoot();
    const agentRoot = join(root, ".codex");
    for (const [group, name] of [["group-a", "alpha-one"], ["group-b", "alpha-two"]]) {
      const directory = join(agentRoot, "plugins/cache/review-market/multi/1.0/skills", group!, "same-folder");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "SKILL.md"), `---\nname: ${name}\n---\nPlugin instructions remain local.`);
    }
    const pluginConfigPath = join(agentRoot, "config.toml");
    writeFileSync(pluginConfigPath, '[plugins."multi@review-market"]\nenabled = true\n');
    const configPath = join(root, "config.yaml");
    writeFileSync(configPath, JSON.stringify({ memmyMemory: { agentAccess: {
      autoScanKnownAgents: false, autoInjectSkill: false, watchFileChanges: false, scanPermission: "scan_only"
    } } }));
    const fixture = createMemoryServiceFixture();
    const { service, db } = fixture.createTestService({ llm: { ...createFailingLlm(), isConfigured: () => false } });
    const repos = new Repositories(db.db);
    service.reconcileAgentSkills({ sourceAgentId: "codex", complete: false, skills: [], registrations: [{
      sourceSkillId: "plugin:multi@review-market/same-folder", sourceSkillPath: "/old/plugin/SKILL.md", name: "old-alias"
    }], registrationsComplete: true });
    const executor = createAgentSourceExecutor({ service, configPath, statePath: join(root, "sources.json"), resolveAgentSkillRoot: () => agentRoot,
      sourceRegistry: createSourceRegistry([{ descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: agentRoot }, detect: async () => true, async *scan() {} }]),
      integrationRegistry: createSkillTargetRegistry([createCodexSkillTarget({ rootDirectory: agentRoot, memmyConfigPath: configPath, trustHooks: async () => {} })]) });
    try {
      await executor.mutateConnection("codex", "plugin", "POST");
      await executor.startScan({ sourceId: "codex" });
      await vi.waitFor(() => expect(executor.scanStatus().running).toBe(false));
      const inventory = repos.runtime.getKv("agent-skill-installations:codex")?.value as { registrations: Array<{ sourceSkillId: string }> };
      expect(inventory.registrations.map(entry => entry.sourceSkillId)).toEqual([
        "plugin:multi@review-market/group-a/same-folder", "plugin:multi@review-market/group-b/same-folder"
      ]);
      expect([...repos.listInstalledSkillNamesForAgent("codex")].sort()).toContain("alpha-one");
      expect([...repos.listInstalledSkillNamesForAgent("codex")].sort()).toContain("alpha-two");
      const namespace = { source: "codex", profileId: "default", userId: "nested-plugin-user" };
      const ids = ["alpha-one", "alpha-two"].map(name => {
        const content = `---\nname: ${name}\n---\nSynthetic workflow marker.`;
        return service.reconcileAgentSkills({ namespace, sourceAgentId: "hermes", complete: false, skills: [{
          sourceSkillId: name, sourceSkillPath: `/fixture/hermes/${name}/SKILL.md`, title: name, content,
          contentHash: createHash("sha256").update(content).digest("hex"), modifiedAt: "2026-11-01T00:00:00Z"
        }] }).skills[0]!.memoryId!;
      });
      expect((await service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"] })).hits.map(hit => hit.id)).not.toEqual(expect.arrayContaining(ids));
      expect((await service.search({ namespace, query: "synthetic workflow marker", layers: ["Skill"] })).hits).toEqual([]);
      writeFileSync(pluginConfigPath, "[invalid");
      await executor.startScan({ sourceId: "codex" });
      await vi.waitFor(() => expect(executor.scanStatus().running).toBe(false));
      expect(repos.runtime.getKv("agent-skill-installations:codex")?.value).toMatchObject({ registrations: inventory.registrations });
      expect(repos.memories.listImportedSkillsForSource("codex").filter(memory => memory.properties.internal_info.source_kind === "plugin").every(memory => memory.memoryValue === "")).toBe(true);
    } finally { await executor.dispose(); await fixture.cleanup(); }
  });

  it("isolates default shared skills and installation identity before starting the runtime", async () => {
    expect(homedir().startsWith(`${tmpdir()}/`)).toBe(true);
    expect(process.env.MEMMY_HOME).toBe(join(homedir(), ".memmy"));
    const sharedPath = join(homedir(), ".agents", "skills", "runtime-isolated-shared", "SKILL.md");
    mkdirSync(join(sharedPath, ".."), { recursive: true });
    writeFileSync(sharedPath, "---\nname: runtime-isolated-shared\ndescription: Runtime fixture only.\n---\nSynthetic shared instructions.\n");
    const root = tempRoot();
    const agentRoot = join(root, ".codex");
    mkdirSync(agentRoot, { recursive: true });
    const configPath = join(root, "config.yaml");
    writeFileSync(configPath, JSON.stringify({ memmyMemory: { agentAccess: {
      autoScanKnownAgents: false, autoInjectSkill: false, watchFileChanges: false, scanPermission: "scan_only"
    } } }));
    const fixture = createMemoryServiceFixture();
    const { db, service } = fixture.createTestService({ llm: createFailingLlm(), embedder: createCapturingEmbedder([]) });
    const executor = createAgentSourceExecutor({
      service, configPath, statePath: join(root, "sources.json"), resolveAgentSkillRoot: () => agentRoot,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: agentRoot },
        detect: async () => true, async *scan() {}
      }]),
      integrationRegistry: createSkillTargetRegistry([createCodexSkillTarget({
        rootDirectory: agentRoot, memmyConfigPath: configPath, trustHooks: async () => {}
      })])
    });
    try {
      await executor.mutateConnection("codex", "plugin", "POST");
      await executor.startScan({ sourceId: "codex" });
      await vi.waitFor(() => expect(executor.scanStatus().running).toBe(false));
      expect(executor.scanStatus().error).toBeNull();
      expect(db.db.prepare("SELECT COUNT(*) AS count FROM memories WHERE json_extract(properties_json, '$.internal_info.source_skill_path') = ?")
        .get(sharedPath)).toMatchObject({ count: 1 });
      expect(existsSync(join(homedir(), ".memmy", "installation-id"))).toBe(true);
    } finally {
      await executor.dispose();
      await fixture.cleanup();
    }
  });

  it("can remove a connection after the source sessions directory disappears", async () => {
    const root = tempRoot();
    const uninstallPlugin = vi.fn(async () => {});
    const executor = createAgentSourceExecutor({
      service: { reconcileAgentSkills: fakeReconcile() } as unknown as MemoryService,
      configPath: join(root, "config.yaml"), statePath: join(root, "state.json"),
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: root },
        detect: async () => false, async *scan() {}
      }]),
      integrationRegistry: createSkillTargetRegistry([{
        targetId: "codex", displayName: "Codex", async resolveRootDirectory() { return root; },
        async install() {}, async uninstall() {}, async isInstalled() { return false; }, uninstallPlugin
      }])
    });
    try {
      await expect(executor.mutateConnection("codex", "plugin", "POST")).rejects.toThrow("not installed");
      await executor.mutateConnection("codex", "plugin", "DELETE");
      expect(uninstallPlugin).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(join(root, "state.json"), "utf8")).sources.codex)
        .toMatchObject({ status: "not_connected", autoInjectSuppressed: true });
    } finally { await executor.dispose(); }
  });
  it.each([[false, true], [true, true], [false, false]])("refreshes installed OpenCode with auto injection disabled, removal=%s, storedState=%s", async (removed, storedState) => {
    const root = tempRoot();
    const configPath = join(root, "config.yaml");
    const statePath = join(root, "agent-sources.json");
    writeFileSync(configPath, JSON.stringify({ memmyMemory: { agentAccess: {
      autoScanKnownAgents: false, watchFileChanges: false, autoInjectSkill: false
    } } }));
    writeFileSync(statePath, JSON.stringify({ version: 2, sources: storedState ? { opencode: {
      status: "plugin_installed", autoInjectSuppressed: removed, messageCount: 0, lastScannedAt: null, latestSeenAt: null
    } } : {} }));
    const installPlugin = vi.fn(async () => {});
    const isInstalledHookCurrent = vi.fn(async () => installPlugin.mock.calls.length > 0);
    const target: SkillTarget = {
      targetId: "opencode", displayName: "OpenCode", async resolveRootDirectory() { return root; },
      async install() {}, async uninstall() {}, async isInstalled() { return true; },
      installPlugin, isInstalledHookCurrent
    };
    const executor = createAgentSourceExecutor({
      service: {} as MemoryService, configPath, statePath, initialScanDelayMs: 0, scheduledScanIntervalMs: 10,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "opencode", displayName: "OpenCode", builtin: true, dataPath: root },
        detect: async () => true, async *scan() {}
      }]),
      integrationRegistry: createSkillTargetRegistry([target])
    });
    try {
      executor.startAutomation();
      if (!removed) await vi.waitFor(() => expect(isInstalledHookCurrent.mock.calls.length).toBeGreaterThan(1));
      else await new Promise(resolve => setTimeout(resolve, 60));
      expect(installPlugin).toHaveBeenCalledTimes(removed ? 0 : 1);
    } finally { await executor.dispose(); }
  });

  it("preserves explicit OpenCode removal suppression when clearing memory", async () => {
    const root = tempRoot();
    const configPath = join(root, "config.yaml");
    const statePath = join(root, "agent-sources.json");
    writeFileSync(configPath, JSON.stringify({ memmyMemory: { agentAccess: {
      autoScanKnownAgents: false, watchFileChanges: false, autoInjectSkill: true
    } } }));
    writeFileSync(statePath, JSON.stringify({ version: 2, sources: { opencode: {
      status: "not_connected", autoInjectSuppressed: true, messageCount: 4, lastScannedAt: null, latestSeenAt: null
    } } }));
    const installPlugin = vi.fn(async () => {});
    const detect = vi.fn(async () => true);
    const executor = createAgentSourceExecutor({
      service: { clearAllData: vi.fn(() => ({ ok: true })) } as unknown as MemoryService,
      configPath, statePath, initialScanDelayMs: 0, scheduledScanIntervalMs: 10,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "opencode", displayName: "OpenCode", builtin: true, dataPath: root },
        detect, async *scan() {}
      }]),
      integrationRegistry: createSkillTargetRegistry([{
        targetId: "opencode", displayName: "OpenCode", async resolveRootDirectory() { return root; },
        async install() {}, async uninstall() {}, async isInstalled() { return false; }, installPlugin
      }])
    });
    try {
      await executor.clearAllData();
      expect(JSON.parse(readFileSync(statePath, "utf8")).sources.opencode).toMatchObject({
        status: "not_connected", autoInjectSuppressed: true, messageCount: 0
      });
      executor.startAutomation();
      await vi.waitFor(() => expect(detect).toHaveBeenCalled());
      await waitForIO(20);
      expect(installPlugin).not.toHaveBeenCalled();
    } finally { await executor.dispose(); }
  });

  it("does not refresh OpenCode after clearing begins during freshness lookup", async () => {
    const root = tempRoot();
    const configPath = join(root, "config.yaml");
    const statePath = join(root, "agent-sources.json");
    writeFileSync(configPath, JSON.stringify({ memmyMemory: { agentAccess: {
      autoScanKnownAgents: false, watchFileChanges: false, autoInjectSkill: false
    } } }));
    writeFileSync(statePath, JSON.stringify({ version: 2, sources: { opencode: {
      status: "plugin_installed", messageCount: 0, lastScannedAt: null, latestSeenAt: null
    } } }));
    let finishLookup!: (current: boolean) => void;
    const freshness = new Promise<boolean>((resolve) => { finishLookup = resolve; });
    const isInstalledHookCurrent = vi.fn(() => freshness);
    const installPlugin = vi.fn(async () => {});
    const executor = createAgentSourceExecutor({
      service: { clearAllData: vi.fn(() => ({ ok: true })) } as unknown as MemoryService,
      configPath, statePath, initialScanDelayMs: 0, scheduledScanIntervalMs: 10,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "opencode", displayName: "OpenCode", builtin: true, dataPath: root },
        detect: async () => true, async *scan() {}
      }]),
      integrationRegistry: createSkillTargetRegistry([{
        targetId: "opencode", displayName: "OpenCode", async resolveRootDirectory() { return root; },
        async install() {}, async uninstall() {}, async isInstalled() { return true; },
        installPlugin, isInstalledHookCurrent
      }])
    });
    try {
      executor.startAutomation();
      await vi.waitFor(() => expect(isInstalledHookCurrent).toHaveBeenCalledOnce());
      const clearing = executor.clearAllData();
      finishLookup(false);
      await clearing;
      expect(installPlugin).not.toHaveBeenCalled();
    } finally { finishLookup(true); await executor.dispose(); }
  });

  it("waits for cancellation to release its writer before allowing a replacement", async () => {
    const root = tempRoot();
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const first = new Promise<void>((done) => { finishFirst = done; });
    const second = new Promise<void>((done) => { finishSecond = done; });
    const detect = vi.fn()
      .mockImplementationOnce(async () => { await first; return true; })
      .mockImplementationOnce(async () => { await second; return true; });
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,} as MemoryService,
      configPath: join(root, "config.yaml"),
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "fixture-agent", displayName: "Fixture Agent", builtin: true, dataPath: root },
        detect,
        async *scan() { yield fixtureMessage("user", "disposal", "2026-08-28T01:00:00.000Z"); },
      }]),
    });
    try {
      await executor.startScan({ sourceId: "fixture-agent" });
      await vi.waitFor(() => expect(detect).toHaveBeenCalledTimes(1));
      const cancellation = executor.cancelScan();
      let secondCancellationSettled = false;
      const repeatedCancellation = executor.cancelScan().then(result => {
        secondCancellationSettled = true;
        return result;
      });
      await Promise.resolve();
      expect(secondCancellationSettled).toBe(false);
      await expect(executor.startScan({ sourceId: "fixture-agent" })).rejects.toThrow("Canceling");
      finishFirst();
      await cancellation;
      expect((await repeatedCancellation).outcome).toBe("applied");
      await executor.startScan({ sourceId: "fixture-agent" });
      await vi.waitFor(() => expect(detect).toHaveBeenCalledTimes(2));
      let completed = false;
      const disposal = Promise.resolve(executor.dispose()).then(() => { completed = true; });
      expect(completed).toBe(false);
      finishSecond();
      await disposal;
    } finally {
      finishFirst();
      finishSecond();
      await executor.dispose();
    }
  });

  it("waits for an aborted scan to release its store before disposal completes", async () => {
    const root = tempRoot();
    let finishDetection!: () => void;
    const detection = new Promise<void>((done) => { finishDetection = done; });
    const detect = vi.fn(async () => { await detection; return true; });
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "fixture-agent", displayName: "Fixture Agent", builtin: true, dataPath: root },
      detect,
      async *scan() { yield fixtureMessage("user", "disposal", "2026-08-28T01:00:00.000Z"); },
    };
    const addMemory = vi.fn();
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, addMemory } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      sourceRegistry: createSourceRegistry([adapter]),
    });
    try {
      await executor.startScan({ sourceId: "fixture-agent", mode: "full" });
      await vi.waitFor(() => expect(detect).toHaveBeenCalledOnce());
      let completed = false;
      const disposal = Promise.resolve(executor.dispose()).then(() => { completed = true; });
      await new Promise((done) => setTimeout(done, 10));
      expect(completed).toBe(false);
      finishDetection();
      await disposal;
      expect(addMemory).not.toHaveBeenCalled();
      await expect(executor.startScan({ sourceId: "fixture-agent" })).rejects.toThrow("shutting down");
    } finally {
      finishDetection();
      await executor.dispose();
    }
  });

  it("waits for automation and prevents a scan from starting after disposal", async () => {
    const root = tempRoot();
    const configPath = join(root, "config.yaml");
    writeFileSync(configPath, JSON.stringify({ memmyMemory: {
      agentAccess: { autoScanKnownAgents: true, watchFileChanges: true, autoInjectSkill: true },
    } }));
    let finishDetection!: () => void;
    const detection = new Promise<void>((done) => { finishDetection = done; });
    const detect = vi.fn(async () => { await detection; return true; });
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,} as MemoryService,
      configPath,
      initialScanDelayMs: 0,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "fixture-agent", displayName: "Fixture Agent", builtin: true, dataPath: root },
        detect,
        async *scan() { yield fixtureMessage("user", "disposal", "2026-08-28T01:00:00.000Z"); },
      }]),
    });
    try {
      executor.startAutomation();
      await vi.waitFor(() => expect(detect).toHaveBeenCalledOnce());
      let completed = false;
      const disposal = Promise.resolve(executor.dispose()).then(() => { completed = true; });
      await new Promise((done) => setTimeout(done, 10));
      expect(completed).toBe(false);
      finishDetection();
      await disposal;
      expect(executor.scanStatus().jobId).toBeNull();
    } finally {
      finishDetection();
      await executor.dispose();
    }
  });

  it("owns the complete built-in source registry without a Desktop bridge", () => {
    expect(createBuiltinSourceRegistry().list().map((source) => source.descriptor.sourceId)).toEqual([
      "cursor",
      "claude_code",
      "codex",
      "antigravity",
      "opencode",
      "openclaw",
      "hermes",
      "deepseek_harness",
      "workbuddy",
      "pi",
      "qwenwork"
    ]);
  });

  it("scans, imports, persists progress, and deduplicates without Memmy Desktop", async () => {
    const root = tempRoot();
    const addMemory = vi.fn()
      .mockReturnValueOnce({ id: "memory-1", duplicate: false })
      .mockReturnValue({ id: "memory-1", duplicate: true });
    const enqueuePendingImportSummaries = vi.fn();
    const scheduleWorker = vi.fn();
    const retryFailedMemoryProcessingOnScan = vi.fn(() => false);
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit, addMemory, enqueuePendingImportSummaries, retryFailedMemoryProcessingOnScan } as unknown as MemoryService;
    const adapter: SourceAdapter = {
      descriptor: {
        sourceId: "fixture-agent",
        displayName: "Fixture Agent",
        builtin: true,
        dataPath: join(root, "history")
      },
      detect: async () => true,
      async *scan() {
        yield {
          messageId: "user-1",
          sourceId: "fixture-agent",
          conversationId: "conversation-1",
          role: "user",
          content: "Remember this",
          createdAt: "2026-08-28T01:00:00.000Z",
          workspacePath: null,
          gitRoot: null,
          rawMeta: {}
        };
        yield {
          messageId: "assistant-1",
          sourceId: "fixture-agent",
          conversationId: "conversation-1",
          role: "assistant",
          content: "Done",
          createdAt: "2026-08-28T01:01:00.000Z",
          workspacePath: null,
          gitRoot: null,
          rawMeta: {}
        };
      }
    };
    const statePath = join(root, "agent-sources.json");
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath,
      sourceRegistry: createSourceRegistry([adapter]),
      scheduleWorker
    });

    expect(await executor.list()).toMatchObject({
      executorAvailable: true,
      sources: [{ sourceId: "fixture-agent", available: true, messageCount: 0 }]
    });

    await executor.startScan({ sourceId: "fixture-agent", mode: "full" });
    await waitForScan(executor);
    expect(addMemory).toHaveBeenCalledTimes(1);
    expect(retryFailedMemoryProcessingOnScan).not.toHaveBeenCalled();
    expect(addMemory).toHaveBeenCalledWith(expect.objectContaining({
      adapterId: "agent-source:fixture-agent",
      source: "fixture-agent",
      deferProcessing: true
    }));
    expect(enqueuePendingImportSummaries).toHaveBeenCalledWith(1_000, ["memory-1"]);
    expect(scheduleWorker).toHaveBeenCalledTimes(1);
    expect((await executor.list()).sources[0]).toMatchObject({ messageCount: 2 });

    await executor.startScan({ sourceId: "fixture-agent", mode: "full" });
    await waitForScan(executor);
    expect(addMemory).toHaveBeenCalledTimes(2);
    expect(executor.scanStatus().error).toBeNull();
    expect(retryFailedMemoryProcessingOnScan).toHaveBeenCalledOnce();
    expect(retryFailedMemoryProcessingOnScan).toHaveBeenCalledWith("memory-1", {
      source: "fixture-agent", namespace: { source: "fixture-agent", profileId: "default" }
    });
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({
      version: 2,
      sources: {
        "fixture-agent": {
          messageCount: 2,
          latestSeenAt: "2026-08-28T01:01:00.000Z",
        }
      }
    });
  });

  it("clears import checkpoints so ordinary single-source and all-source scans reimport deleted history", async () => {
    const root = tempRoot();
    const statePath = join(root, "agent-sources.json");
    const checkpointPath = `${statePath}.checkpoints.sqlite`;
    const scanStoreDirectory = join(root, "agent-source-scans");
    writeFileSync(statePath, JSON.stringify({ version: 2, legacyRecoveryChecked: true, sources: {
      alpha: { status: "plugin_installed", messageCount: 4, lastScannedAt: "2026-08-27T01:00:00.000Z", latestSeenAt: "2026-08-27T01:00:00.000Z", contentHash: "old-hash" }
    } }));
    let imported: Array<{ sourceId: string; memoryId: string }> = [];
    let sequence = 0;
    const addMemory = vi.fn((input: { source: string }) => {
      const memoryId = `memory-${++sequence}`;
      imported.push({ sourceId: input.source, memoryId });
      return { id: memoryId, duplicate: false };
    });
    const clearMemory = vi.fn(() => {
      const memories = imported.length;
      imported = [];
      return { ok: true as const, cleared: { memories }, clearedAt: new Date().toISOString(), serverTime: new Date().toISOString() };
    });
    const enqueuePendingImportSummaries = vi.fn();
    const scanOptions: Array<{ sourceId: string; options: Parameters<SourceAdapter["scan"]>[0] }> = [];
    const createAdapter = (sourceId: string): SourceAdapter => ({
      descriptor: { sourceId, displayName: sourceId, builtin: true, dataPath: join(root, sourceId) },
      detect: async () => true,
      async *scan(options) {
        scanOptions.push({ sourceId, options });
        yield* completeTurn(`${sourceId}-conversation`, "2026-08-28T01:00:00.000Z").map((message) => ({
          ...message,
          sourceId,
          content: `${sourceId}: ${message.content}`
        }));
      }
    });
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, addMemory, clearAllData: clearMemory, enqueuePendingImportSummaries } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      statePath,
      scanStoreDirectory,
      sourceRegistry: createSourceRegistry([createAdapter("alpha"), createAdapter("beta")])
    });

    try {
      await executor.startScan({ sourceId: "alpha", mode: "full" });
      await waitForScan(executor);
      expect(addMemory).toHaveBeenCalledTimes(1);
      expect(scanOptions[0]?.options).toMatchObject({ fullHistory: true, order: "source_default" });
      expect(scanOptions[0]?.options.since).toBeUndefined();
      expect(existsSync(checkpointPath)).toBe(true);
      expect(readdirSync(scanStoreDirectory).some((name) => name.endsWith(".sqlite"))).toBe(true);

      await executor.clearAllData();
      expect(clearMemory).toHaveBeenCalledOnce();
      expect(imported).toEqual([]);
      expect(executor.scanStatus()).toMatchObject({ running: false, status: "idle", progress: null });
      expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({
        version: 2,
        legacyRecoveryChecked: true,
        sources: { alpha: { status: "plugin_installed", messageCount: 0, lastScannedAt: null, latestSeenAt: null } }
      });
      expect(JSON.parse(readFileSync(statePath, "utf8")).sources.alpha).not.toHaveProperty("recoveryPending");
      expect(existsSync(checkpointPath)).toBe(false);
      expect(readdirSync(scanStoreDirectory)).toEqual(["state-generation.json"]);

      await executor.startScan({ sourceId: "alpha" });
      await waitForScan(executor);
      expect(addMemory).toHaveBeenCalledTimes(2);
      expect(scanOptions[1]?.options).toMatchObject({ fullHistory: true, order: "recent_first" });
      expect(scanOptions[1]?.options.since).toBeUndefined();

      await executor.clearAllData();
      scanOptions.length = 0;
      await executor.startScan({ sourceId: "all" });
      await waitForScan(executor);
      expect(scanOptions.map(({ sourceId }) => sourceId)).toEqual(["alpha", "beta"]);
      expect(addMemory).toHaveBeenCalledTimes(4);
      expect(scanOptions.map(({ sourceId, options }) => ({ sourceId, fullHistory: options.fullHistory, since: options.since }))).toEqual([
        { sourceId: "alpha", fullHistory: true, since: undefined },
        { sourceId: "beta", fullHistory: true, since: undefined }
      ]);
    } finally {
      await executor.dispose();
    }
  });

  it.each(["ENOENT", "EACCES"])("rolls back a partial file on %s without carrying the error into another job", async code => {
    const fixture = createMemoryServiceFixture();
    const { root, service, db } = fixture.createTestService();
    const path = join(root, "older.jsonl");
    const statePath = join(root, "state.json");
    const scanStoreDirectory = join(root, "scans");
    const initial = completeTurn("seed", "2026-08-28T01:00:00Z");
    const newer = completeTurn("newer", "2026-08-30T01:00:00Z");
    const latest = completeTurn("latest", "2026-08-31T01:00:00Z");
    const older = completeTurn("older", "2026-08-25T01:00:00Z");
    const sourceId = "fixture-agent";
    let step: "seed" | "fail" | "missing" | "restored" = "seed";
    const seen: ScanOptions[] = [];
    const adapter: SourceAdapter = {
      ...createFixtureAdapter(root),
      async *scan(options) {
        seen.push(options);
        if (step === "seed") {
          yield* initial;
          return;
        }
        if (step === "missing") {
          yield* completeTurn("next", "2026-09-01T01:00:00Z");
          return;
        }
        for (const messages of [newer, older, latest]) {
          const broken = messages === older;
          const filename = broken ? path : join(root, `${messages[0]!.conversationId}.jsonl`);
          const input = (async function* () {
            yield* messages;
            if (broken && step === "fail") {
              for (let i = 0; i < 120; i++) {
                yield { ...older[1]!, role: "tool" as const, messageId: `partial-${i}` };
              }
              throw Object.assign(new Error("injected read failure"), { code, path });
            }
          })();
          yield* readSessionFile(filename, options, input);
        }
      }
    };
    const create = () => createAgentSourceExecutor({
      service, statePath, scanStoreDirectory, configPath: join(root, "config.yaml"),
      sourceRegistry: createSourceRegistry([adapter]), resolveAgentSkillRoot: () => null
    });
    let executor = create();
    const state = () => JSON.parse(readFileSync(statePath, "utf8")).sources[sourceId];
    const memoryIds = () => db.db.prepare("SELECT id FROM memories ORDER BY id").all();
    try {
      await executor.startScan({ sourceId, mode: "full" });
      await waitForScan(executor);
      const previous = state();
      const seed = memoryIds();
      expect(seed).toHaveLength(1);

      step = "fail";
      const failed = await executor.startScan({ sourceId, mode: "full" });
      await waitForScan(executor);
      expect(executor.scanStatus().results).toEqual([expect.objectContaining({ sourceId, errorCount: 1, emittedMessages: 4 })]);
      expect(executor.scanStatus().error).toContain(code);
      expect(state()).toMatchObject({ latestSeenAt: previous.latestSeenAt, lastScannedAt: previous.lastScannedAt });
      expect(memoryIds()).toHaveLength(3);
      const checkpointDb = openSourceCheckpoints(`${statePath}.checkpoints.sqlite`);
      try {
        expect(checkpointDb.getCheckpoint(sourceId, "older")).toBeNull();
        expect(checkpointDb.getCheckpoint(sourceId, "latest")).toBeNull();
      } finally { checkpointDb.close(); }

      // A fresh job only reports files that actually failed during that scan.
      step = "missing";
      await executor.dispose();
      executor = create();
      await executor.startScan({ sourceId: "all" });
      await waitForScan(executor);
      expect(executor.scanStatus().error).toBeNull();
      const advanced = state().latestSeenAt;
      expect(advanced).toBe("2026-09-01T01:01:00.000Z");
      expect(memoryIds()).toHaveLength(4);

      // Reusing the failed job honors the newer checkpoint. Only a full scan includes the older file.
      step = "restored";
      const retried = await executor.startScan({ sourceId });
      expect(retried.jobId).toBe(failed.jobId);
      await waitForScan(executor);
      expect(seen.at(-1)).toMatchObject({ since: advanced, fullHistory: false });
      expect(executor.scanStatus().error).toBeNull();
      expect(state().latestSeenAt).toBe(advanced);
      expect(memoryIds()).toHaveLength(4);

      await executor.startScan({ sourceId, mode: "full" });
      await waitForScan(executor);
      expect(executor.scanStatus().error).toBeNull();
      expect(memoryIds()).toHaveLength(5);
      expect(state().latestSeenAt).toBe(latest[1]!.createdAt);
      expect(state().messageCount).toBe(10);
      const refreshed = memoryIds();
      await executor.startScan({ sourceId });
      await waitForScan(executor);
      expect(executor.scanStatus().error).toBeNull();
      expect(memoryIds()).toEqual(refreshed);
    } finally {
      await executor.dispose();
      await fixture.cleanup();
    }
  });

  it("retries only eligible turns and skips an unchanged conversation after a file read failure", async () => {
    const root = tempRoot();
    const path = join(root, "chat.jsonl");
    const old = completeTurn("chat", "2026-08-28T09:00:00Z");
    const recent = completeTurn("chat", "2026-08-28T11:00:00Z")
      .map(message => ({ ...message, messageId: `new-${message.messageId}` }));
    let step: "seed" | "fail" | "retry" = "seed";
    const adapter: SourceAdapter = {
      ...createFixtureAdapter(root),
      async *scan(options) {
        if (step === "seed") {
          yield* completeTurn("seed", "2026-08-28T10:00:00Z");
          return;
        }
        const input = (async function* () {
          yield* old;
          if (step === "fail") throw Object.assign(new Error("unreadable"), { code: "EACCES", path });
          yield* recent;
        })();
        yield* readSessionFile(path, options, input);
      }
    };
    const addMemory = vi.fn(() => ({ id: "memory", duplicate: false }));
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, addMemory, enqueuePendingImportSummaries: vi.fn() } as unknown as MemoryService,
      statePath: join(root, "state.json"), configPath: join(root, "config.yaml"),
      sourceRegistry: createSourceRegistry([adapter]), resolveAgentSkillRoot: () => null
    });
    const run = async () => {
      await executor.startScan({ sourceId: adapter.descriptor.sourceId });
      await waitForScan(executor);
      return executor.scanStatus().error;
    };
    try {
      expect(await run()).toBeNull();
      addMemory.mockClear();
      for (let attempt = 0; attempt < 2; attempt++) {
        step = "fail";
        expect(await run()).toContain("EACCES");
        step = "retry";
        expect(await run()).toBeNull();
        expect(addMemory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ createdAt: recent[0]!.createdAt }));
      }
    } finally {
      await executor.dispose();
    }
  });

  it("retries an Antigravity fallback from the saved boundary without enabling historical backfill", async () => {
    const fixture = createMemoryServiceFixture();
    const { root, service, db } = fixture.createTestService();
    db.db.prepare("UPDATE runtime_kv SET value_json = ? WHERE key = 'source_turn_capture_activated_at'")
      .run(JSON.stringify("2026-12-01T09:00:00Z"));
    const app = join(root, "antigravity");
    const statePath = join(root, "state.json");
    const sourceId = "antigravity";
    const fallback = join(app, "brain/recover/.system_generated/logs/transcript.jsonl");
    const canonical = join(app, "brain/recover/.system_generated/logs/transcript_full.jsonl");
    const writeTranscript = (path: string, startedAt: string, endedAt: string) => {
      const rows = [
        { type: "USER_INPUT", source: "USER_EXPLICIT", step_index: 1, created_at: startedAt, content: "Synthetic question" },
        { type: "PLANNER_RESPONSE", source: "MODEL", step_index: 2, created_at: endedAt, content: "Synthetic answer", status: "DONE" }
      ];
      writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    };
    const seed = join(app, "brain/seed/.system_generated/logs");
    mkdirSync(seed, { recursive: true });
    mkdirSync(join(app, "brain/recover/.system_generated/logs"), { recursive: true });
    writeTranscript(join(seed, "transcript_full.jsonl"), "2026-12-01T10:00:00Z", "2026-12-01T10:00:01Z");
    const real = createAntigravitySourceAdapter(app);
    const adapter: SourceAdapter = {
      ...real,
      scan(options) {
        return real.scan({ ...options, onProgress(progress) {
          options.onProgress?.(progress);
          if (progress.phase === "read" && progress.message === fallback) rmSync(fallback);
        } });
      }
    };
    const executor = createAgentSourceExecutor({
      service, statePath, configPath: join(root, "config.yaml"),
      sourceRegistry: createSourceRegistry([adapter]), resolveAgentSkillRoot: () => null
    });
    const run = async (mode?: "full") => {
      await executor.startScan({ sourceId, mode });
      await waitForScan(executor);
      return executor.scanStatus();
    };
    const checkpoints = () => {
      const db = openSourceCheckpoints(`${statePath}.checkpoints.sqlite`);
      try {
        return { recovered: db.getCheckpoint(sourceId, "recover"), count: db.messageCount(sourceId) };
      } finally {
        db.close();
      }
    };
    const previousWatermark = "2026-12-01T10:00:01.000Z";
    const state = () => JSON.parse(readFileSync(statePath, "utf8")).sources[sourceId];
    try {
      expect((await run("full")).error).toBeNull();
      expect(state().latestSeenAt).toBe(previousWatermark);
      writeTranscript(fallback, "2026-12-01T11:00:00Z", "2026-12-01T11:00:01Z");
      expect((await run("full")).error).toContain(fallback);
      expect(checkpoints().recovered).toBeNull();
      expect(state().latestSeenAt).toBe(previousWatermark);

      writeTranscript(canonical, "2026-12-01T11:00:00Z", "2026-12-01T11:00:01Z");
      const capture = vi.spyOn(service, "completeSourceTurn").mockRejectedValueOnce(new Error("capture failed"));
      expect((await run()).error).toContain("capture failed");
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0]![0]).not.toHaveProperty("captureLegacyHistory");
      expect(checkpoints().recovered).toBeNull();
      expect(state().latestSeenAt).toBe(previousWatermark);
      capture.mockRestore();

      expect((await run()).error).toBeNull();
      expect(checkpoints()).toMatchObject({
        count: 4, recovered: { lastCreatedAt: "2026-12-01T11:00:01.000Z" }
      });
      expect(state().latestSeenAt).toBe("2026-12-01T11:00:01.000Z");
      expect((await run("full")).error).toBeNull();
      expect(checkpoints().count).toBe(4);
    } finally {
      await executor.dispose();
      await fixture.cleanup();
    }
  });

  it("keeps restored history within the initial subset budget and allows a later full scan", async () => {
    const root = tempRoot();
    const statePath = join(root, "state.json");
    const sourceId = "fixture-agent";
    const path = join(root, "session.jsonl");
    const startAt = Date.parse("2026-12-01T00:00:00Z");
    const turns = Array.from({ length: 1002 }, (_, index) => {
      const messages = completeTurn("restored", new Date(startAt + index * 120_000).toISOString());
      return messages.map(message => ({ ...message, messageId: `${index}-${message.messageId}` }));
    });
    let unreadable = true;
    const adapter: SourceAdapter = {
      ...createFixtureAdapter(root),
      async *scan(options) {
        const input = (async function* () {
          if (unreadable) throw Object.assign(new Error("read failed"), { code: "ENOENT", path });
          for (const turn of turns) yield* turn;
        })();
        yield* readSessionFile(path, options, input);
      }
    };
    const addMemory = vi.fn(() => ({ id: "memory", duplicate: false }));
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, addMemory, enqueuePendingImportSummaries: vi.fn() } as unknown as MemoryService,
      statePath, configPath: join(root, "config.yaml"), sourceRegistry: createSourceRegistry([adapter]), resolveAgentSkillRoot: () => null
    });
    const run = async (mode: "initial_subset" | "full") => {
      await executor.startScan({ sourceId, mode });
      await waitForScan(executor);
      return executor.scanStatus();
    };
    try {
      expect((await run("initial_subset")).error).toContain(path);
      expect(addMemory).not.toHaveBeenCalled();
      unreadable = false;
      expect((await run("initial_subset")).error).toBeNull();
      expect(addMemory).toHaveBeenCalledTimes(1000);
      addMemory.mockClear();
      expect((await run("full")).error).toBeNull();
      expect(addMemory).toHaveBeenCalledTimes(1002);
    } finally {
      await executor.dispose();
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    ["pi", "PI_CODING_AGENT_DIR", "sessions"],
    ["codex", "CODEX_HOME", "sessions"],
    ["qwenwork", "QWENWORK_CONFIG_DIR", "projects"],
    ["hermes", "HERMES_HOME", "sessions"]
  ] as const)("stops reading when %s loses access to the session root", async (sourceId, variable, directory) => {
    const root = tempRoot();
    vi.stubEnv(variable, root);
    const sessions = join(root, directory);
    mkdirSync(sessions);
    for (const id of [1, 2, 3]) writeFileSync(join(sessions, `rollout-${id}.jsonl`), "{}\n");
    const failed = vi.fn();
    const reads: number[] = [];
    const input = createBuiltinSourceRegistry().require(sourceId).scan({
      sessionFiles: { begin: vi.fn(), finish: vi.fn(), failed },
      onProgress(progress) {
        if (progress.phase !== "read") return;
        reads.push(progress.current);
        if (progress.current === 1) chmodSync(sessions, 0o000);
      }
    });
    try {
      await expect(input[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: "EACCES", path: sessions });
      expect(reads).toEqual([0, 1]);
      expect(failed).not.toHaveBeenCalled();
    } finally {
      chmodSync(sessions, 0o700);
    }
  });

  it.each(["detect", "reader", "prepare", "ingest"] as const)("isolates a source failure during %s while other sources publish their progress", async phase => {
    const fixture = createMemoryServiceFixture();
    const { root, service, db } = fixture.createTestService();
    const statePath = join(root, "state.json");
    const messages = (sourceId: string, updated: boolean) => completeTurn(`${sourceId}-${updated}`,
      updated ? "2026-08-30T01:00:00Z" : "2026-08-28T01:00:00Z");
    let fail = false;
    let updated = false;
    const received = new Map<string, ScanOptions>();
    const failure = new Error(`injected ${phase} failure`);
    const open = scanStoreModule.openMemoryAgentSourceScanStore;
    vi.spyOn(scanStoreModule, "openMemoryAgentSourceScanStore").mockImplementation(async (...args) => {
      const store = await open(...args);
      const read = store.messages;
      vi.spyOn(store, "messages").mockImplementation((sourceId, ...params) => {
        if (fail && sourceId === "broken" && store.getSourceState(sourceId)?.phase === phase) throw failure;
        return read(sourceId, ...params);
      });
      return store;
    });
    const makeSource = (sourceId: string): SourceAdapter => ({
      descriptor: { ...createFixtureAdapter(root).descriptor, sourceId },
      async detect() {
        if (sourceId === "broken" && fail && phase === "detect") throw failure;
        return true;
      },
      async *scan(options) {
        received.set(sourceId, options);
        yield* messages(sourceId, updated);
        if (sourceId === "broken" && fail && phase === "reader") throw failure;
      }
    });
    const executor = createAgentSourceExecutor({
      service, statePath, configPath: join(root, "config.yaml"), resolveAgentSkillRoot: () => null,
      sourceRegistry: createSourceRegistry([makeSource("broken"), makeSource("healthy")])
    });
    const scan = async (mode?: "full") => {
      const job = await executor.startScan({ sourceId: "all", mode });
      await waitForScan(executor);
      return job;
    };
    const state = () => JSON.parse(readFileSync(statePath, "utf8")).sources;
    const memoryIds = () => db.db.prepare("SELECT id FROM memories ORDER BY id").all();
    try {
      await scan("full");
      const previous = state();
      expect(memoryIds()).toHaveLength(2);
      fail = true;
      updated = true;
      const failed = await scan("full");
      expect(executor.scanStatus().error).toContain(failure.message);
      expect(executor.scanStatus().results).toEqual(expect.arrayContaining([
        expect.objectContaining({ sourceId: "broken", errorCount: 1 }),
        expect.objectContaining({ sourceId: "healthy", errorCount: 0 })
      ]));
      const afterFailure = state();
      expect(afterFailure.broken).toEqual(previous.broken);
      expect(afterFailure.healthy.latestSeenAt).toBe(messages("healthy", true)[1]!.createdAt);
      expect(memoryIds()).toHaveLength(3);
      const checkpoints = openSourceCheckpoints(`${statePath}.checkpoints.sqlite`);
      try {
        expect(checkpoints.getCheckpoint("broken", "broken-false")).not.toBeNull();
        expect(checkpoints.getCheckpoint("broken", "broken-true")).toBeNull();
        expect(checkpoints.getCheckpoint("healthy", "healthy-true")).not.toBeNull();
      } finally { checkpoints.close(); }

      // Repeating an explicitly requested full scan still runs both sources in full.
      expect((await scan("full")).jobId).toBe(failed.jobId);
      expect(received.get("healthy")).toMatchObject({ fullHistory: true });
      expect(memoryIds()).toHaveLength(3);

      fail = false;
      const retried = await scan();
      expect(retried.jobId).toBe(failed.jobId);
      expect(executor.scanStatus().error).toBeNull();
      expect(received.get("broken")).toMatchObject({ since: previous.broken.latestSeenAt, fullHistory: false });
      expect(received.get("healthy")).toMatchObject({ since: afterFailure.healthy.latestSeenAt, fullHistory: false });
      expect(memoryIds()).toHaveLength(4);
    } finally {
      vi.restoreAllMocks();
      await executor.dispose();
      await fixture.cleanup();
    }
  });

  it("stops an active scan and rejects new scans until clearing has removed its writers", async () => {
    const root = tempRoot();
    let releaseDetection!: () => void;
    let markDetectionStarted!: () => void;
    const detectionStarted = new Promise<void>((resolve) => { markDetectionStarted = resolve; });
    const blockedDetection = new Promise<void>((resolve) => { releaseDetection = resolve; });
    let firstDetection = true;
    const scan = vi.fn(async function* (options: Parameters<SourceAdapter["scan"]>[0]) {
      yield* completeTurn("fixture-agent-conversation", "2026-08-28T01:00:00.000Z");
      void options;
    });
    const addMemory = vi.fn(() => ({ id: "memory-after-clear", duplicate: false }));
    const cleared = { ok: true as const, cleared: { memories: 1 }, clearedAt: "2026-08-28T01:00:00.000Z", serverTime: "2026-08-28T01:00:00.000Z" };
    let finishClear!: (result: typeof cleared) => void;
    const clearingMemory = new Promise<typeof cleared>((resolve) => { finishClear = resolve; });
    const clearMemory = vi.fn(() => clearingMemory);
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, addMemory, clearAllData: clearMemory } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "fixture-agent", displayName: "Fixture Agent", builtin: true, dataPath: root },
        async detect() {
          if (firstDetection) {
            firstDetection = false;
            markDetectionStarted();
            await blockedDetection;
          }
          return true;
        },
        scan
      }])
    });

    try {
      await executor.startScan({ sourceId: "fixture-agent", mode: "full" });
      await detectionStarted;
      const clearing = executor.clearAllData();
      await expect(executor.startScan({ sourceId: "fixture-agent" })).rejects.toThrow("Clearing Memory data");
      expect(clearMemory).not.toHaveBeenCalled();
      releaseDetection();
      await vi.waitFor(() => expect(clearMemory).toHaveBeenCalledOnce());
      await expect(executor.startScan({ sourceId: "fixture-agent" })).rejects.toThrow("Clearing Memory data");
      finishClear(cleared);
      await clearing;
      expect(clearMemory).toHaveBeenCalledOnce();
      expect(scan).not.toHaveBeenCalled();
      expect(addMemory).not.toHaveBeenCalled();
      expect(executor.scanStatus()).toMatchObject({ running: false, status: "idle", progress: null });

      await executor.startScan({ sourceId: "fixture-agent" });
      await waitForScan(executor);
      expect(scan).toHaveBeenCalledOnce();
      expect(addMemory).toHaveBeenCalledOnce();
    } finally {
      releaseDetection();
      finishClear(cleared);
      await executor.dispose();
    }
  });

  it("uses an injected Agent Skill root without reading the developer home", async () => {
    const root = tempRoot();
    const skillRoot = join(root, "isolated-agent-root");
    mkdirSync(join(skillRoot, "skills", "release-check"), { recursive: true });
    writeFileSync(
      join(skillRoot, "skills", "release-check", "SKILL.md"),
      "---\nname: release-check\nversion: 1.0.0\n---\nVerify release evidence.\n",
      "utf8"
    );
    const addMemory = vi.fn(() => ({ id: "trace-memory" }));
    const reconcileAgentSkills = fakeReconcile();
    const resolveAgentSkillRoot = vi.fn(() => skillRoot);
    const adapter: SourceAdapter = {
      descriptor: {
        sourceId: "cursor",
        displayName: "Cursor",
        builtin: true,
        dataPath: join(root, "history")
      },
      detect: async () => true,
      async *scan() {
        yield fixtureMessage("user", "user-isolated", "2026-08-28T01:00:00.000Z");
        yield fixtureMessage("assistant", "assistant-isolated", "2026-08-28T01:01:00.000Z");
      }
    };
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,
        addMemory,
        agentSkillsDisconnected: () => false,
        reconcileAgentSkills,
        enqueuePendingImportSummaries: vi.fn()
      } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([adapter]),
      resolveAgentSkillRoot
    });

    await executor.startScan({ sourceId: "cursor", mode: "full" });
    await waitForScan(executor);

    expect(resolveAgentSkillRoot).toHaveBeenCalledWith("cursor");
    expect(addMemory).toHaveBeenCalledTimes(1);
    expect(reconcileAgentSkills).toHaveBeenCalledWith(expect.objectContaining({
      sourceAgentId: "cursor",
      complete: true,
      skills: [expect.objectContaining({
        sourceSkillId: "release-check",
        version: "1.0.0",
        sourceSkillPath: join(skillRoot, "skills", "release-check", "SKILL.md")
      })]
    }));
  });

  it("pauses and resumes the active standalone scan without creating a second job", async () => {
    const root = tempRoot();
    let releaseSecondMessage: (() => void) | undefined;
    const secondMessageReady = new Promise<void>((resolve) => {
      releaseSecondMessage = resolve;
    });
    const addMemory = vi.fn(() => ({ id: "memory-paused" }));
    const adapter: SourceAdapter = {
      descriptor: {
        sourceId: "fixture-agent",
        displayName: "Fixture Agent",
        builtin: true,
        dataPath: join(root, "history")
      },
      detect: async () => true,
      async *scan(options) {
        options.onProgress?.({ sourceId: "fixture-agent", phase: "scan", current: 1, total: 2 });
        yield fixtureMessage("user", "user-paused", "2026-08-28T01:00:00.000Z");
        await secondMessageReady;
        options.onProgress?.({ sourceId: "fixture-agent", phase: "scan", current: 2, total: 2 });
        yield fixtureMessage("assistant", "assistant-paused", "2026-08-28T01:01:00.000Z");
      }
    };
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,
        addMemory,
        enqueuePendingImportSummaries: vi.fn()
      } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([adapter])
    });

    const started = await executor.startScan({ sourceId: "fixture-agent" });
    await waitForProgress(executor);
    await executor.pauseScan();
    expect(executor.scanStatus()).toMatchObject({
      running: false,
      jobId: started.jobId,
      progress: { sourceId: "fixture-agent", phase: "stopped", current: 1, total: 2 }
    });

    const resumed = await executor.startScan({ sourceId: "fixture-agent" });
    expect(resumed.jobId).toBe(started.jobId);
    expect(executor.scanStatus().running).toBe(true);
    releaseSecondMessage?.();
    await waitForScan(executor);
    expect(executor.scanStatus()).toMatchObject({
      running: false,
      jobId: started.jobId,
      progress: { phase: "done" },
      error: null
    });
    expect(addMemory).toHaveBeenCalledTimes(1);
  });

  it("cancels a paused standalone scan and clears its progress", async () => {
    const root = tempRoot();
    const adapter: SourceAdapter = {
      descriptor: {
        sourceId: "fixture-agent",
        displayName: "Fixture Agent",
        builtin: true,
        dataPath: join(root, "history")
      },
      detect: async () => true,
      async *scan(options) {
        options.onProgress?.({ sourceId: "fixture-agent", phase: "scan", current: 1, total: 2 });
        yield fixtureMessage("user", "user-canceled", "2026-08-28T01:00:00.000Z");
        if (options.signal?.aborted) throw options.signal.reason;
        await new Promise<void>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
        });
      }
    };
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,
        addMemory: vi.fn(),
        enqueuePendingImportSummaries: vi.fn()
      } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([adapter])
    });

    await executor.startScan({ sourceId: "fixture-agent" });
    await waitForProgress(executor);
    await executor.pauseScan();
    await executor.cancelScan();
    expect(executor.scanStatus()).toMatchObject({
      running: false, status: "cancelled", jobId: expect.any(String), attemptId: expect.any(String),
      version: { generation: expect.any(Number), sequence: expect.any(Number) }, progress: null,
      completedAt: null, error: null
    });
  });

  it("owns startup and recurring scans in the Memory process", async () => {
    // Keep deadline control separate from adapter/filesystem I/O and scan checkpoints.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const root = tempRoot();
    const configPath = join(root, "config.yaml");
    writeFileSync(configPath, [
      "memmyMemory:",
      "  agentAccess:",
      "    autoScanKnownAgents: true",
      "    watchFileChanges: true",
      "    autoInjectSkill: false",
      ""
    ].join("\n"));
    let sequence = 0;
    const io = [0, 1].map(() => {
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const ready = new Promise<void>((resolve) => { release = resolve; });
      return { started, ready, entered: () => entered(), release: () => release() };
    });
    const adapter: SourceAdapter = {
      descriptor: {
        sourceId: "fixture-agent",
        displayName: "Fixture Agent",
        builtin: true,
        dataPath: join(root, "history")
      },
      // Adapter I/O can span multiple event-loop turns without advancing scan deadlines.
      detect: () => new Promise<boolean>((resolve) => {
        setImmediate(() => setImmediate(() => resolve(true)));
      }),
      async *scan() {
        sequence += 1;
        const pending = io[sequence - 1];
        pending?.entered();
        await pending?.ready;
        yield {
          messageId: `user-${sequence}`,
          sourceId: "fixture-agent",
          conversationId: `conversation-${sequence}`,
          role: "user",
          content: `Remember ${sequence}`,
          createdAt: `2026-08-28T01:0${sequence}:00.000Z`,
          workspacePath: null,
          gitRoot: null,
          rawMeta: {}
        };
        yield {
          messageId: `assistant-${sequence}`,
          sourceId: "fixture-agent",
          conversationId: `conversation-${sequence}`,
          role: "assistant",
          content: "Done",
          createdAt: `2026-08-28T01:0${sequence}:30.000Z`,
          workspacePath: null,
          gitRoot: null,
          rawMeta: {}
        };
      }
    };
    const addMemory = vi.fn(() => ({ id: `memory-${sequence}` }));
    const enqueuePendingImportSummaries = vi.fn();
    const scheduleWorker = vi.fn();
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, addMemory, enqueuePendingImportSummaries } as unknown as MemoryService,
      configPath,
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([adapter]),
      initialScanDelayMs: 10,
      scheduledScanIntervalMs: 100,
      scheduleWorker
    });

    let pendingCompletion: Promise<void> | undefined;
    let sentinel: number | ReturnType<typeof setTimeout> | undefined;
    try {
      const beforeStartup = executor.scanStatus().jobId;
      executor.startAutomation();
      await vi.advanceTimersByTimeAsync(9);
      expect(sequence).toBe(0);
      expect(executor.scanStatus().jobId).toBe(beforeStartup);
      expect(addMemory).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await io[0]!.started;
      const deadlineElapsed = vi.fn();
      sentinel = setTimeout(deadlineElapsed, 1);
      pendingCompletion = waitForAutomaticScanCompletion(executor, beforeStartup);
      void pendingCompletion.catch(() => {});
      await yieldToIO();
      await yieldToIO();
      expect(deadlineElapsed).not.toHaveBeenCalled();
      expect(addMemory).not.toHaveBeenCalled();
      clearTimeout(sentinel);
      sentinel = undefined;
      io[0]!.release();
      await pendingCompletion;
      pendingCompletion = undefined;



      expect(executor.scanStatus()).toMatchObject({ running: false, error: null, progress: { phase: "done" } });

      expect(addMemory).toHaveBeenCalledTimes(1);
      expect(enqueuePendingImportSummaries).toHaveBeenLastCalledWith(1_000, ["memory-1"]);
      expect(scheduleWorker).toHaveBeenCalledTimes(1);

      const beforeRecurring = executor.scanStatus().jobId;
      await vi.advanceTimersByTimeAsync(99);
      expect(sequence).toBe(1);
      expect(executor.scanStatus().jobId).toBe(beforeRecurring);
      expect(addMemory).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await io[1]!.started;
      expect(addMemory).toHaveBeenCalledTimes(1);
      pendingCompletion = waitForAutomaticScanCompletion(executor, beforeRecurring);
      void pendingCompletion.catch(() => {});
      io[1]!.release();
      await pendingCompletion;
      pendingCompletion = undefined;



      expect(executor.scanStatus()).toMatchObject({ running: false, error: null, progress: { phase: "done" } });

      expect(addMemory).toHaveBeenCalledTimes(2);
      expect(enqueuePendingImportSummaries).toHaveBeenLastCalledWith(1_000, ["memory-2"]);
      expect(scheduleWorker).toHaveBeenCalledTimes(2);
    } finally {
      if (sentinel !== undefined) clearTimeout(sentinel);
      for (const pending of io) pending.release();
      await pendingCompletion?.catch(() => {});
      await executor.dispose();
    }
  });

  it("emits memory_desktop add analytics for standalone scan writes", async () => {
    const events: Array<{ name: string; payload: Record<string, unknown> }> = [];
    const root = tempRoot();
    const addMemory = vi.fn(() => ({ id: "memory-1", duplicate: false }));
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,
        addMemory,
        enqueuePendingImportSummaries: vi.fn()
      } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([createFixtureAdapter(root)]),
      memoryAddAnalytics: createAddAnalyticsRecorder(events)
    });

    await executor.startScan({ sourceId: "fixture-agent", mode: "initial_subset" });
    await waitForScan(executor);
    expect(executor.scanStatus().error).toBeNull();

    expect(addMemory).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.name)).toEqual(["started", "succeeded"]);
    expect(events[0]?.payload).toMatchObject({
      adapterId: "agent-source:fixture-agent",
      conversationId: "conversation-1",
      scanMode: "initial_subset"
    });
    expect(events[1]?.payload).toMatchObject({
      adapterId: "agent-source:fixture-agent",
      conversationId: "conversation-1",
      scanMode: "initial_subset",
      storedCount: 1
    });
    expect(typeof events[0]?.payload.turnId).toBe("string");
    expect(typeof events[1]?.payload.durationMs).toBe("number");
    await executor.dispose();
  });

  it("emits add_failed analytics when a standalone scan write throws", async () => {
    const events: Array<{ name: string; payload: Record<string, unknown> }> = [];
    const root = tempRoot();
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,
        addMemory: vi.fn(() => {
          throw new Error("write failed");
        }),
        enqueuePendingImportSummaries: vi.fn()
      } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([createFixtureAdapter(root)]),
      memoryAddAnalytics: createAddAnalyticsRecorder(events)
    });

    await executor.startScan({ sourceId: "fixture-agent", mode: "incremental" });
    await waitForScan(executor);

    expect(events.map((event) => event.name)).toEqual(["started", "failed"]);
    expect(events[1]?.payload).toMatchObject({
      adapterId: "agent-source:fixture-agent",
      conversationId: "conversation-1",
      scanMode: "incremental"
    });
    expect(events[1]?.payload.error).toBeInstanceOf(Error);
    await executor.dispose();
  });

  it("does not emit add analytics when a standalone scan write is a duplicate", async () => {
    const events: Array<{ name: string; payload: Record<string, unknown> }> = [];
    const root = tempRoot();
    const addMemory = vi.fn(() => ({ id: "memory-1", duplicate: true }));
    const retryFailedMemoryProcessingOnScan = vi.fn(() => false);
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,
        addMemory,
        retryFailedMemoryProcessingOnScan,
        enqueuePendingImportSummaries: vi.fn()
      } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([createFixtureAdapter(root)]),
      memoryAddAnalytics: createAddAnalyticsRecorder(events)
    });

    await executor.startScan({ sourceId: "fixture-agent", mode: "full" });
    await waitForScan(executor);

    expect(addMemory).toHaveBeenCalledTimes(1);
    expect(executor.scanStatus().error).toBeNull();
    expect(retryFailedMemoryProcessingOnScan).toHaveBeenCalledWith("memory-1", {
      source: "fixture-agent", namespace: { source: "fixture-agent", profileId: "default" }
    });
    expect(events).toEqual([]);
    await executor.dispose();
  });

  it("does not emit add analytics for unselected older standalone scan turns", async () => {
    const events: Array<{ name: string; payload: Record<string, unknown> }> = [];
    const root = tempRoot();
    const addMemory = vi.fn(() => ({ id: "memory-1", duplicate: false }));
    const turns = [
      completeTurn("conversation-old", "2026-08-28T01:00:00.000Z"),
      completeTurn("conversation-new", "2026-08-28T02:00:00.000Z")
    ];
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,
        addMemory,
        enqueuePendingImportSummaries: vi.fn()
      } as unknown as MemoryService,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([createFixtureAdapter(root, turns)]),
      memoryAddAnalytics: createAddAnalyticsRecorder(events)
    });

    await executor.startScan({ sourceId: "fixture-agent", mode: "incremental" });
    await waitForScan(executor);
    expect(events.filter((event) => event.name === "started")).toHaveLength(2);
    events.length = 0;

    await executor.startScan({ sourceId: "fixture-agent", mode: "incremental" });
    await waitForScan(executor);

    expect(events).toEqual([]);
    expect(addMemory).toHaveBeenCalledTimes(2);
    turns.push(completeTurn("conversation-latest", "2026-08-28T03:00:00.000Z"));
    await executor.startScan({ sourceId: "fixture-agent", mode: "incremental" });
    await waitForScan(executor);
    expect(events.map((event) => event.payload.conversationId)).toEqual([
      "conversation-latest",
      "conversation-latest"
    ]);
    await executor.dispose();
  });

  it("imports skills from a discovered Agent into the same Memory service", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    const skillPath = join(codexRoot, "skills", "sample", "SKILL.md");
    mkdirSync(join(skillPath, ".."), { recursive: true });
    writeFileSync(skillPath, "---\nname: sample-skill\nversion: 1\n---\n\nUse the sample procedure.\n");
    vi.stubEnv("CODEX_HOME", codexRoot);
    const reconcileAgentSkills = fakeReconcile();
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit,
      agentSkillsDisconnected: () => false,
      reconcileAgentSkills,
      enqueuePendingImportSummaries: vi.fn()
    } as unknown as MemoryService;
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
      detect: async () => true,
      async *scan() {}
    };
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([adapter])
    });

    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);

    expect(reconcileAgentSkills).toHaveBeenCalledWith(expect.objectContaining({
      sourceAgentId: "codex",
      complete: true,
      disconnected: false,
      skills: [expect.objectContaining({ sourceSkillId: "sample", sourceSkillPath: skillPath, title: "sample-skill", version: "1" })]
    }));
  });

  it("requires an explicit connection event after an App disconnect", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    mkdirSync(join(codexRoot, "skills", "sample"), { recursive: true });
    writeFileSync(join(codexRoot, "skills", "sample", "SKILL.md"), "---\nname: sample-skill\n---\n\nBody\n");
    vi.stubEnv("CODEX_HOME", codexRoot);
    const reconcileAgentSkills = fakeReconcile();
    // A physical reinstall may be automatic and cannot authorize sharing.
    let connectionState: "connected" | "disconnected" = "disconnected";
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit,
      agentSkillConnectionState: () => connectionState,
      agentSkillsDisconnected: (sourceId: string) => sourceId === "codex",
      reconcileAgentSkills,
      enqueuePendingImportSummaries: vi.fn()
    } as unknown as MemoryService;
    let installed = false;
    const integrationRegistry = createSkillTargetRegistry([{
      targetId: "codex", displayName: "Codex", async resolveRootDirectory() { return codexRoot; },
      async install() {}, async uninstall() {}, async isInstalled() { return installed; }
    }]);
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      integrationRegistry,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
        detect: async () => true,
        async *scan() {}
      }])
    });

    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);
    expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({ sourceAgentId: "codex", disconnected: true }));

    installed = true;
    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);
    expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({ sourceAgentId: "codex", disconnected: true }));

    connectionState = "connected";
    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);
    expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({ sourceAgentId: "codex", disconnected: false }));
    await executor.dispose();
  });

  it("shares the skills again when an Agent disconnected here is connected from the desktop App", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    mkdirSync(join(codexRoot, "skills", "sample"), { recursive: true });
    writeFileSync(join(codexRoot, "skills", "sample", "SKILL.md"), "---\nname: sample-skill\n---\n\nBody\n");
    vi.stubEnv("CODEX_HOME", codexRoot);
    const statePath = join(root, "agent-sources.json");
    // Disconnected through Memory; the App later installs the integration again.
    writeFileSync(statePath, JSON.stringify({ version: 2, sources: { codex: {
      status: "not_connected", autoInjectSuppressed: true, messageCount: 0, lastScannedAt: null, latestSeenAt: null
    } } }));
    const reconcileAgentSkills = fakeReconcile();
    let connectionState: "connected" | "disconnected" = "disconnected";
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit,
      agentSkillConnectionState: () => connectionState,
      agentSkillsDisconnected: () => true,
      reconcileAgentSkills,
      enqueuePendingImportSummaries: vi.fn()
    } as unknown as MemoryService;
    let installed = false;
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath,
      integrationRegistry: createSkillTargetRegistry([{
        targetId: "codex", displayName: "Codex", async resolveRootDirectory() { return codexRoot; },
        async install() {}, async uninstall() {}, async isInstalled() { return installed; }
      }]),
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
        detect: async () => true,
        async *scan() {}
      }])
    });

    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);
    expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({ disconnected: true }));

    installed = true;
    connectionState = "connected";
    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);
    expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({ disconnected: false }));
    await executor.dispose();
  });

  it.each(["policy", "frontmatter"])("reports unknown %s while retaining the installation identity", async (kind) => {
    const root = tempRoot();
    const agentRoot = join(root, ".claude");
    const skillPath = join(agentRoot, "skills", "private-skill", "SKILL.md");
    mkdirSync(join(skillPath, "..", "agents"), { recursive: true });
    writeFileSync(skillPath, kind === "frontmatter"
      ? "---\nname: private-skill\ndisable-model-invocation: true\nBody without closing frontmatter\n"
      : "---\nname: private-skill\n---\nBody\n");
    if (kind === "policy") writeFileSync(join(skillPath, "..", "agents", "openai.yaml"), "policy: [unclosed\n");
    const reconcileAgentSkills = fakeReconcile();
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, agentSkillsDisconnected: () => false,
        reconcileAgentSkills } as unknown as MemoryService,
      configPath: join(root, "config.yaml"), statePath: join(root, "state.json"),
      resolveAgentSkillRoot: () => agentRoot,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "claude_code", displayName: "Claude Code", builtin: true, dataPath: agentRoot },
        detect: async () => false, async *scan() {}
      }])
    });
    try {
      await executor.startScan({ sourceId: "claude_code" });
      await waitForScan(executor);
      expect(executor.scanStatus().error).toContain("1 import failure");
      expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({
        complete: true,
        skills: [expect.objectContaining({ sourceSkillId: "private-skill", [`${kind}Error`]: expect.any(String) })]
      }));
    } finally { await executor.dispose(); }
  });

  it.each(["colon", "policy", "frontmatter"])("archives a deleted sibling and releases its installation after %s metadata scanning", async (kind) => {
    const fixture = createMemoryServiceFixture();
    const { root, db, service } = fixture.createTestService();
    const rootsByAgent = { hermes: join(root, "hermes"), claude_code: join(root, "claude") };
    const siblingDir = join(rootsByAgent.hermes, "skills", "deploy-helper");
    const problemDir = join(rootsByAgent.hermes, "skills", "issue");
    const copyDir = join(rootsByAgent.claude_code, "skills", "deploy-helper");
    for (const dir of [siblingDir, problemDir, copyDir]) mkdirSync(dir, { recursive: true });
    const siblingBody = "---\nname: deploy-helper\ndescription: sqlite deployment verification\n---\nVerify sqlite deployment.\n";
    writeFileSync(join(siblingDir, "SKILL.md"), siblingBody);
    writeFileSync(join(copyDir, "SKILL.md"), siblingBody);
    writeFileSync(join(problemDir, "SKILL.md"), kind === "colon"
      ? "---\nname: custom-issue\ndescription: Use when: diagnosing sqlite locks\n---\nBody\n"
      : "---\nname: custom-issue\ndescription: procedure\n---\nBody\n");
    const executor = createAgentSourceExecutor({
      service, configPath: join(root, "config.yaml"), statePath: join(root, "agent-sources.json"),
      resolveAgentSkillRoot: (id) => rootsByAgent[id as keyof typeof rootsByAgent] ?? null,
      sourceRegistry: createSourceRegistry(Object.entries(rootsByAgent).map(([sourceId, dataPath]) => ({
        descriptor: { sourceId, dataPath, displayName: sourceId, builtin: true },
        detect: async () => false, async *scan() {}
      })))
    });
    try {
      await executor.startScan({ sourceId: "all" });
      await waitForScan(executor);
      if (kind === "policy") {
        mkdirSync(join(problemDir, "agents"), { recursive: true });
        writeFileSync(join(problemDir, "agents", "openai.yaml"), "policy: [unclosed\n");
      } else if (kind === "frontmatter") {
        writeFileSync(join(problemDir, "SKILL.md"), "---\nname: custom-issue\ndisable-model-invocation: true\nBody without closing block\n");
      }
      rmSync(siblingDir, { recursive: true });
      const inventory = await readAgentSkillInventory(join(rootsByAgent.hermes, "skills"));
      await executor.startScan({ sourceId: "hermes" });
      await waitForScan(executor);
      const repos = new Repositories(db.db);
      const memories = repos.memories.listImportedSkillsForSource("hermes");
      const removed = memories.find((memory) => memory.properties.internal_info.source_skill_id === "deploy-helper");
      expect(removed).toMatchObject({ status: "archived", properties: { internal_info: { archive_reason: "source_missing" } } });
      expect(inventory.complete).toBe(true);
      expect([...repos.listInstalledSkillNamesForAgent("hermes")]).toEqual(["custom-issue"]);
      const current = memories.filter((memory) => memory.properties.internal_info.source_skill_id === "issue")
        .find((memory) => memory.properties.internal_info.source_content_hash === inventory.items[0]!.contentHash)!;
      if (kind === "colon") {
        expect(executor.scanStatus().error).toBeNull();
        expect(inventory.errors).toEqual([]);
        expect(current).toMatchObject({ status: "activated" });
        expect(current.memoryValue).toContain("Use when: diagnosing sqlite locks");
      } else {
        expect(executor.scanStatus().error).toContain("1 import failure");
        expect(inventory.errors).toHaveLength(1);
        expect(current).toMatchObject({ status: "archived", memoryValue: "", properties: { internal_info: { archive_reason: "policy_unknown" } } });
      }
      const session = service.openSession({ namespace: { source: "hermes", userId: removed!.userId, profileId: "default" } });
      const recalled = await service.search({ sessionId: session.sessionId, query: "sqlite deployment verification", layers: ["Skill"], limit: 5 });
      expect(recalled.hits).toEqual(expect.arrayContaining([expect.objectContaining({ sourceAgentId: "claude_code", sourceSkillId: "deploy-helper" })]));
      expect(recalled.hits.some((hit) => hit.id === removed!.id)).toBe(false);
    } finally { await executor.dispose(); await fixture.cleanup(); }
  });

  it("uses a basename for unnamed nested and shared skills", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    const nested = join(codexRoot, "skills", ".system", "review-helper", "SKILL.md");
    const shared = join(homedir(), ".agents", "skills", ".system", "shared-review", "SKILL.md");
    for (const path of [nested, shared]) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "Review the changed files.\n");
    }
    const reconcileAgentSkills = fakeReconcile();
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, agentSkillsDisconnected: () => false,
        reconcileAgentSkills } as unknown as MemoryService,
      configPath: join(root, "config.yaml"), statePath: join(root, "state.json"),
      resolveAgentSkillRoot: () => codexRoot,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
        detect: async () => false, async *scan() {}
      }])
    });
    try {
      await executor.startScan({ sourceId: "codex" });
      await waitForScan(executor);
      expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({ skills: [
        expect.objectContaining({ sourceSkillId: ".system/review-helper", title: "review-helper" }),
        expect.objectContaining({ sourceSkillId: "shared:agents/.system/shared-review", title: "shared-review" })
      ] }));
    } finally { await executor.dispose(); }
  });

  it.each(["skill", "plugin"] as const)("publishes explicit %s connection changes but excludes auto injection", async (kind) => {
    const root = tempRoot();
    const reconcileAgentSkills = fakeReconcile();
    const executor = createAgentSourceExecutor({
      service: { reconcileAgentSkills } as unknown as MemoryService,
      configPath: join(root, "config.yaml"), statePath: join(root, "state.json"),
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: root },
        detect: async () => true, async *scan() {}
      }]),
      integrationRegistry: createSkillTargetRegistry([{
        targetId: "codex", displayName: "Codex", resolveRootDirectory: async () => root,
        async install() {}, async installPlugin() {}, async uninstall() {}, async uninstallPlugin() {},
        isInstalled: async () => true
      }])
    });
    try {
      await executor.mutateConnection("codex", kind, "POST", "auto_inject");
      expect(reconcileAgentSkills).not.toHaveBeenCalled();
      await executor.mutateConnection("codex", kind, "POST");
      expect(reconcileAgentSkills).toHaveBeenLastCalledWith({ sourceAgentId: "codex", complete: false,
        connectionEventId: expect.any(String), connectionState: "connected", connectionKind: kind, disconnected: false, skills: [] });
      await executor.mutateConnection("codex", kind, "DELETE");
      expect(reconcileAgentSkills).toHaveBeenLastCalledWith({ sourceAgentId: "codex", complete: false,
        connectionState: "disconnected", connectionKind: kind, disconnected: true, skills: [] });
    } finally { await executor.dispose(); }
  });

  it("reconciles an empty inventory after the Agent root disappears", async () => {
    const root = tempRoot();
    const agentRoot = join(root, ".claude");
    mkdirSync(join(agentRoot, "skills", "sample"), { recursive: true });
    writeFileSync(join(agentRoot, "skills", "sample", "SKILL.md"), "---\nname: sample\n---\nBody\n");
    const reconcileAgentSkills = fakeReconcile();
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, agentSkillsDisconnected: () => false,
        reconcileAgentSkills } as unknown as MemoryService,
      configPath: join(root, "config.yaml"), statePath: join(root, "state.json"),
      resolveAgentSkillRoot: () => agentRoot,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "claude_code", displayName: "Claude Code", builtin: true, dataPath: agentRoot },
        detect: async () => false, async *scan() {}
      }])
    });
    try {
      await executor.startScan({ sourceId: "all" });
      await waitForScan(executor);
      expect(reconcileAgentSkills).toHaveBeenCalledTimes(1);
      rmSync(agentRoot, { recursive: true });
      await executor.startScan({ sourceId: "all" });
      await waitForScan(executor);
      expect(executor.scanStatus().error).toBeNull();
      expect(reconcileAgentSkills).toHaveBeenCalledTimes(2);
      expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({
        complete: true, skills: [], registrations: [], registrationsComplete: true
      }));
    } finally { await executor.dispose(); }
  });

  it("keeps a source incomplete when its root is inaccessible", async () => {
    if (process.getuid?.() === 0) return;
    const root = tempRoot();
    const parent = join(root, "private");
    const agentRoot = join(parent, ".claude");
    mkdirSync(agentRoot, { recursive: true });
    const reconcileAgentSkills = fakeReconcile();
    const executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit, agentSkillsDisconnected: () => false,
        reconcileAgentSkills } as unknown as MemoryService,
      configPath: join(root, "config.yaml"), statePath: join(root, "state.json"),
      resolveAgentSkillRoot: () => agentRoot,
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "claude_code", displayName: "Claude Code", builtin: true, dataPath: agentRoot },
        detect: async () => false, async *scan() {}
      }])
    });
    chmodSync(parent, 0o000);
    try {
      await executor.startScan({ sourceId: "all" });
      await waitForScan(executor);
      expect(executor.scanStatus().error).toContain("EACCES");
      expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({
        complete: false, skills: [], registrations: [], registrationsComplete: false
      }));
    } finally { chmodSync(parent, 0o755); await executor.dispose(); }
  });

  it.each(["skill", "plugin"] as const)("connects and disconnects %s integrations while memory capture is disabled", async (kind) => {
    const fixture = createMemoryServiceFixture();
    const { root, service } = fixture.createTestService({ config: configWithMemoryGates({ enableMemoryAdd: false }) });
    const executor = createAgentSourceExecutor({
      service, configPath: join(root, "config.yaml"), statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: root },
        detect: async () => true, async *scan() {}
      }]),
      integrationRegistry: createSkillTargetRegistry([{
        targetId: "codex", displayName: "Codex", resolveRootDirectory: async () => root,
        async install() {}, async installPlugin() {}, async uninstall() {}, async uninstallPlugin() {},
        isInstalled: async () => true
      }])
    });
    try {
      await expect(executor.mutateConnection("codex", kind, "POST")).resolves.toMatchObject({ ok: true });
      expect(service.agentSkillConnectionState("codex")).toBe("connected");
      await expect(executor.mutateConnection("codex", kind, "DELETE")).resolves.toMatchObject({ ok: true });
      expect(service.agentSkillConnectionState("codex")).toBe("disconnected");
      const invalidRequest = { sourceAgentId: "codex", complete: false, connectionState: "connected" } as Parameters<MemoryService["reconcileAgentSkills"]>[0];
      expect(() => service.reconcileAgentSkills(invalidRequest)).toThrow("requires skills");
    } finally { await executor.dispose(); await fixture.cleanup(); }
  });

  it.each(["POST", "DELETE"] as const)("reports a failed %s notification and allows an explicit retry", async (method) => {
    const root = tempRoot();
    const reconcileAgentSkills = fakeReconcile();
    reconcileAgentSkills.mockImplementationOnce(() => { throw new Error("connection notification unavailable"); });
    const executor = createAgentSourceExecutor({
      service: { reconcileAgentSkills } as unknown as MemoryService,
      configPath: join(root, "config.yaml"), statePath: join(root, "state.json"),
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: root },
        detect: async () => true, async *scan() {}
      }]),
      integrationRegistry: createSkillTargetRegistry([{
        targetId: "codex", displayName: "Codex", resolveRootDirectory: async () => root,
        async install() {}, async uninstall() {}, isInstalled: async () => true
      }])
    });
    try {
      await expect(executor.mutateConnection("codex", "skill", method)).rejects.toThrow("connection notification unavailable");
      await expect(executor.mutateConnection("codex", "skill", method)).resolves.toMatchObject({ ok: true });
      expect(reconcileAgentSkills).toHaveBeenLastCalledWith(expect.objectContaining({
        connectionState: method === "POST" ? "connected" : "disconnected"
      }));
    } finally { await executor.dispose(); }
  });

  it("imports symlinked skill directories with multi-line frontmatter like the App importer", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    const sharedSkill = join(root, "shared", "memory-systems");
    mkdirSync(sharedSkill, { recursive: true });
    writeFileSync(join(sharedSkill, "SKILL.md"), "---\nname: memory-systems\ndescription: >\n  Design memory\n  for agents.\n---\n\nBody\n");
    mkdirSync(join(codexRoot, "skills"), { recursive: true });
    symlinkSync(sharedSkill, join(codexRoot, "skills", "memory-systems"), "junction");
    vi.stubEnv("CODEX_HOME", codexRoot);
    const reconcileAgentSkills = fakeReconcile();
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit, agentSkillsDisconnected: () => false, reconcileAgentSkills, enqueuePendingImportSummaries: vi.fn() } as unknown as MemoryService;
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
      detect: async () => true,
      async *scan() {}
    };
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([adapter])
    });

    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);

    expect(reconcileAgentSkills).toHaveBeenCalledWith(expect.objectContaining({
      skills: [expect.objectContaining({ sourceSkillId: "memory-systems", title: "memory-systems", description: "Design memory for agents." })]
    }));
    await executor.dispose();
  });

  it("reports a retried skill-only Agent as done once its skills import", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    mkdirSync(join(codexRoot, "skills", "sample"), { recursive: true });
    writeFileSync(join(codexRoot, "skills", "sample", "SKILL.md"), "---\nname: sample-skill\n---\n\nBody\n");
    vi.stubEnv("CODEX_HOME", codexRoot);
    let fail = true;
    const reconcileAgentSkills = fakeReconcile(() => fail ? "failed" : "created");
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit, agentSkillsDisconnected: () => false, reconcileAgentSkills, enqueuePendingImportSummaries: vi.fn() } as unknown as MemoryService;
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([{
        descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
        detect: async () => false,
        async *scan() {}
      }])
    });

    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);
    expect(executor.scanStatus().error).toContain("skill import failed");

    fail = false;
    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);
    expect(executor.scanStatus().error).toBeFalsy();
    await executor.dispose();
  });

  it("imports skills of an Agent that has no conversation data yet", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    const skillPath = join(codexRoot, "skills", "sample", "SKILL.md");
    mkdirSync(join(skillPath, ".."), { recursive: true });
    writeFileSync(skillPath, "---\nname: sample-skill\n---\n\nBody\n");
    vi.stubEnv("CODEX_HOME", codexRoot);
    const reconcileAgentSkills = fakeReconcile();
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit, agentSkillsDisconnected: () => false, reconcileAgentSkills, enqueuePendingImportSummaries: vi.fn() } as unknown as MemoryService;
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
      detect: async () => false,
      async *scan() {}
    };
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([adapter])
    });

    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);

    expect(executor.scanStatus().error).toBeFalsy();
    expect(reconcileAgentSkills).toHaveBeenCalledWith(expect.objectContaining({
      skills: [expect.objectContaining({ sourceSkillId: "sample" })]
    }));
    await executor.dispose();
  });

  it("leaves shared skills alone while the Agent that loads them is not installed", async () => {
    const root = tempRoot();
    const sharedSkill = join(homedir(), ".agents", "skills", "sample", "SKILL.md");
    mkdirSync(join(sharedSkill, ".."), { recursive: true });
    writeFileSync(sharedSkill, "---\nname: sample-skill\n---\n\nBody\n");
    vi.stubEnv("CODEX_HOME", join(root, ".codex"));
    const reconcileAgentSkills = fakeReconcile();
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit, agentSkillsDisconnected: () => false, reconcileAgentSkills, enqueuePendingImportSummaries: vi.fn() } as unknown as MemoryService;
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: join(root, ".codex") },
      detect: async () => false,
      async *scan() {}
    };
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([adapter])
    });

    await executor.startScan({ sourceId: "codex" });
    await waitForScan(executor);

    expect(reconcileAgentSkills).toHaveBeenCalledWith(expect.objectContaining({
      complete: true, skills: [], registrations: [], registrationsComplete: true
    }));
    await executor.dispose();
  });

  it("reports a failed skill import without holding back the conversation watermark", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    const skillPath = join(codexRoot, "skills", "failing-skill", "SKILL.md");
    mkdirSync(join(skillPath, ".."), { recursive: true });
    writeFileSync(skillPath, "---\nname: failing-skill\n---\n\nBody\n");
    vi.stubEnv("CODEX_HOME", codexRoot);
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit,
      agentSkillsDisconnected: () => false,
      reconcileAgentSkills: fakeReconcile(() => "failed"),
      enqueuePendingImportSummaries: vi.fn()
    } as unknown as MemoryService;
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
      detect: async () => true,
      async *scan() {}
    };
    const statePath = join(root, "agent-sources.json");
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath,
      sourceRegistry: createSourceRegistry([adapter])
    });

    await executor.startScan({ sourceId: "codex", mode: "incremental" });
    await waitForScan(executor);

    const state = JSON.parse(readFileSync(statePath, "utf8")) as { sources: Record<string, { lastScannedAt: string | null }> };
    expect(state.sources.codex?.lastScannedAt).toEqual(expect.any(String));
    expect(executor.scanStatus().error).toContain("skill:failing-skill: skill import failed");
    await executor.dispose();
  });

  it("emits add analytics only when a scanned skill is newly stored", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    for (const sourceSkillId of ["deleted-skill", "duplicate-skill", "failing-skill", "fresh-skill"]) {
      const skillPath = join(codexRoot, "skills", sourceSkillId, "SKILL.md");
      mkdirSync(join(skillPath, ".."), { recursive: true });
      writeFileSync(skillPath, `---\nname: ${sourceSkillId}\nversion: 1\n---\n\n${sourceSkillId}\n`);
    }
    vi.stubEnv("CODEX_HOME", codexRoot);
    const events: Array<{ name: string; payload: Record<string, unknown> }> = [];
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit,
      agentSkillsDisconnected: () => false,
      reconcileAgentSkills: fakeReconcile((sourceSkillId) => ({
        "duplicate-skill": "unchanged" as const,
        "deleted-skill": "deleted_by_user" as const,
        "failing-skill": "failed" as const
      })[sourceSkillId] ?? "created"),
      enqueuePendingImportSummaries: vi.fn()
    } as unknown as MemoryService;
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
      detect: async () => true,
      async *scan() {}
    };
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      statePath: join(root, "agent-sources.json"),
      sourceRegistry: createSourceRegistry([adapter]),
      memoryAddAnalytics: {
        trackAddStarted(input) { events.push({ name: "started", payload: { ...input } }); },
        trackAddSucceeded(input) { events.push({ name: "succeeded", payload: { ...input } }); },
        trackAddFailed(input) { events.push({ name: "failed", payload: { ...input } }); }
      }
    });

    await executor.startScan({ sourceId: "codex", mode: "incremental" });
    await waitForScan(executor);

    expect(events.map((event) => event.name)).toEqual(["started", "failed", "started", "succeeded"]);
    expect(events[1]?.payload).toMatchObject({
      adapterId: "agent-source:codex",
      conversationId: "skill:failing-skill",
      layer: "Skill",
      scanMode: "incremental"
    });
    expect(events[3]?.payload).toMatchObject({
      adapterId: "agent-source:codex",
      conversationId: "skill:fresh-skill",
      layer: "Skill",
      scanMode: "incremental",
      storedCount: 1
    });
    await executor.dispose();
  });

  it("installs and removes a real Cursor Hook without Memmy Desktop", async () => {
    const root = tempRoot();
    const cursorRoot = join(root, ".cursor");
    mkdirSync(cursorRoot, { recursive: true });
    const configPath = join(root, "config.yaml");
    const statePath = join(root, "agent-sources.json");
    writeFileSync(configPath, "memmyMemory:\n  storage:\n    endpoint: http://127.0.0.1:18960\n");
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "cursor", displayName: "Cursor", builtin: true, dataPath: cursorRoot },
      detect: async () => true,
      async *scan() {}
    };
    const service = { withAgentSourceScanPermit: withUnrestrictedScanPermit,
      addMemory: vi.fn(),
      reconcileAgentSkills: fakeReconcile(),
      enqueuePendingImportSummaries: vi.fn()
    } as unknown as MemoryService;
    const executor = createAgentSourceExecutor({
      service,
      configPath,
      statePath,
      sourceRegistry: createSourceRegistry([adapter]),
      integrationRegistry: createSkillTargetRegistry([
        createCursorSkillTarget({ rootDirectory: cursorRoot, memmyConfigPath: configPath })
      ])
    });

    await executor.mutateConnection("cursor", "plugin", "POST");
    expect(readFileSync(join(cursorRoot, "hooks.json"), "utf8")).toContain("memmy-resume-hook.mjs");
    expect(readFileSync(join(cursorRoot, "hooks", "memmy-resume-hook.mjs"), "utf8")).toContain("const SOURCE = \"cursor\"");
    expect((await executor.list()).sources[0]?.status).toBe("plugin_installed");

    await executor.mutateConnection("cursor", "plugin", "DELETE");
    expect(readFileSync(join(cursorRoot, "hooks.json"), "utf8")).not.toContain("memmy-resume-hook.mjs");
    expect((await executor.list()).sources[0]?.status).toBe("not_connected");
    expect(JSON.parse(readFileSync(statePath, "utf8")).sources.cursor.autoInjectSuppressed).toBe(true);

    // Reverse acceptance in a fresh process: stored removal must suppress
    // automatic installation and leave no command for a new native event.
    const hookSettings = readFileSync(join(cursorRoot, "hooks.json"), "utf8");
    const moduleUrl = (relative: string) => new URL(relative, import.meta.url).href;
    const childScript = `
      import { readFileSync } from "node:fs";
      import { createAgentSourceExecutor } from ${JSON.stringify(moduleUrl("../src/agent-source/runtime.ts"))};
      import { createSourceRegistry } from ${JSON.stringify(moduleUrl("../src/agent-source/adapters/source-registry.ts"))};
      import { createCursorSkillTarget } from ${JSON.stringify(moduleUrl("../src/agent-source/integration/cursor/index.ts"))};
      import { createSkillTargetRegistry } from ${JSON.stringify(moduleUrl("../src/agent-source/integration/target-registry.ts"))};
      let writes = 0;
      const executor = createAgentSourceExecutor({
        service: { addMemory() { writes += 1; }, completeSourceTurn() { writes += 1; } },
        configPath: ${JSON.stringify(configPath)}, statePath: ${JSON.stringify(statePath)},
        initialScanDelayMs: 0, scheduledScanIntervalMs: 10,
        sourceRegistry: createSourceRegistry([{ descriptor: { sourceId: "cursor", displayName: "Cursor", builtin: true, dataPath: ${JSON.stringify(cursorRoot)} }, detect: async () => true, async *scan() {} }]),
        integrationRegistry: createSkillTargetRegistry([createCursorSkillTarget({ rootDirectory: ${JSON.stringify(cursorRoot)}, memmyConfigPath: ${JSON.stringify(configPath)} })])
      });
      executor.startAutomation();
      await new Promise(resolve => setTimeout(resolve, 100));
      const settings = JSON.parse(readFileSync(${JSON.stringify(join(cursorRoot, "hooks.json"))}, "utf8"));
      const commands = Object.values(settings.hooks ?? {}).flat().filter(entry => String(entry.command ?? "").includes("memmy-resume-hook"));
      const status = (await executor.list()).sources[0]?.status;
      await executor.dispose();
      console.log(JSON.stringify({ writes, hookCommands: commands.length, status }));
    `;
    const fresh = spawnSync(process.execPath, ["--import", fileURLToPath(new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url)),
      "--input-type=module", "--eval", childScript], {
      env: { ...process.env, MEMMY_HOME: root, MEMMY_MEMORY_HOME: join(root, "memory-service") },
      encoding: "utf8", timeout: 10_000
    });
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(JSON.parse(fresh.stdout.trim().split("\n").at(-1)!)).toEqual({ writes: 0, hookCommands: 0, status: "not_connected" });
    expect(readFileSync(join(cursorRoot, "hooks.json"), "utf8")).toBe(hookSettings);

    await expect(executor.mutateConnection("cursor", "plugin", "POST", "auto_inject")).rejects.toThrow("blocked by disconnection");
    expect(JSON.parse(readFileSync(statePath, "utf8")).sources.cursor.autoInjectSuppressed).toBe(true);
    await executor.mutateConnection("cursor", "plugin", "DELETE");
    await executor.mutateConnection("cursor", "plugin", "POST", "manual");
    expect(JSON.parse(readFileSync(statePath, "utf8")).sources.cursor.autoInjectSuppressed).toBeUndefined();
  });

  it("removes a hook when manual uninstall races with standalone auto injection", async () => {
    const root = tempRoot();
    const codexRoot = join(root, ".codex");
    mkdirSync(codexRoot, { recursive: true });
    const configPath = join(root, "config.yaml");
    const statePath = join(root, "agent-sources.json");
    writeFileSync(configPath, JSON.stringify({ memmyMemory: {
      agentAccess: { autoScanKnownAgents: true, watchFileChanges: false, autoInjectSkill: true },
    } }));
    let executor!: ReturnType<typeof createAgentSourceExecutor>;
    let autoInstallFinished = false;
    let hookPresent = false;
    const target: SkillTarget = {
      targetId: "codex",
      displayName: "Codex",
      async resolveRootDirectory() { return codexRoot; },
      async install() {},
      async uninstall() {},
      async isInstalled() { return hookPresent; },
      async installPlugin() {
        await executor.mutateConnection("codex", "plugin", "DELETE");
        hookPresent = true;
        autoInstallFinished = true;
      },
      async uninstallPlugin() { hookPresent = false; },
    };
    const adapter: SourceAdapter = {
      descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: codexRoot },
      detect: async () => true,
      async *scan() {},
    };
    executor = createAgentSourceExecutor({
      service: { withAgentSourceScanPermit: withUnrestrictedScanPermit,
        agentSkillsDisconnected: () => false, reconcileAgentSkills: fakeReconcile() } as unknown as MemoryService,
      configPath,
      statePath,
      initialScanDelayMs: 0,
      resolveAgentSkillRoot: () => codexRoot,
      sourceRegistry: createSourceRegistry([adapter]),
      integrationRegistry: createSkillTargetRegistry([target]),
    });

    try {
      executor.startAutomation();
      await vi.waitFor(() => expect(autoInstallFinished).toBe(true));
      await vi.waitFor(() => expect(hookPresent).toBe(false));
      expect((await executor.list()).sources[0]?.status).toBe("not_connected");
      expect(JSON.parse(readFileSync(statePath, "utf8")).sources.codex.autoInjectSuppressed).toBe(true);
    } finally {
      await executor.dispose();
    }
  });
});

async function waitForScan(executor: ReturnType<typeof createAgentSourceExecutor>): Promise<void> {
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    if (!executor.scanStatus().running) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("scan did not complete");
}

async function waitForProgress(executor: ReturnType<typeof createAgentSourceExecutor>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (executor.scanStatus().progress) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("scan did not report progress");
}

function createAddAnalyticsRecorder(
  events: Array<{ name: string; payload: Record<string, unknown> }>
) {
  return {
    trackAddStarted(input: Record<string, unknown>) {
      events.push({ name: "started", payload: input });
    },
    trackAddSucceeded(input: Record<string, unknown>) {
      events.push({ name: "succeeded", payload: input });
    },
    trackAddFailed(input: Record<string, unknown>) {
      events.push({ name: "failed", payload: input });
    }
  };
}

function completeTurn(conversationId: string, createdAt: string) {
  const assistantAt = new Date(Date.parse(createdAt) + 60_000).toISOString();
  return [
    {
      messageId: `${conversationId}-user`,
      sourceId: "fixture-agent",
      conversationId,
      role: "user" as const,
      content: "Remember this",
      createdAt,
      workspacePath: null,
      gitRoot: null,
      rawMeta: {}
    },
    {
      messageId: `${conversationId}-assistant`,
      sourceId: "fixture-agent",
      conversationId,
      role: "assistant" as const,
      content: "Done",
      createdAt: assistantAt,
      workspacePath: null,
      gitRoot: null,
      rawMeta: {}
    }
  ];
}

function createFixtureAdapter(
  root: string,
  turns: Array<ReturnType<typeof completeTurn>> = [completeTurn("conversation-1", "2026-08-28T01:00:00.000Z")]
): SourceAdapter {
  return {
    descriptor: {
      sourceId: "fixture-agent",
      displayName: "Fixture Agent",
      builtin: true,
      dataPath: join(root, "history")
    },
    detect: async () => true,
    async *scan() {
      for (const turn of turns) {
        yield* turn;
      }
    }
  };
}

function fixtureMessage(
  role: "user" | "assistant",
  messageId: string,
  createdAt: string
) {
  return {
    messageId,
    sourceId: "fixture-agent",
    conversationId: "conversation-paused",
    role,
    content: role === "user" ? "Remember this" : "Done",
    createdAt,
    workspacePath: null,
    gitRoot: null,
    rawMeta: {}
  } as const;
}

async function waitForAutomaticScanCompletion(
  executor: ReturnType<typeof createAgentSourceExecutor>,
  previousJobId: string | null
): Promise<void> {
  const deadline = performance.now() + 2_000;
  for (;;) {
    if (performance.now() >= deadline) throw new Error("automatic scan did not complete before the I/O deadline");
    const status = executor.scanStatus();
    if (status.jobId !== previousJobId && status.completedAt !== null && !status.running) {
      expect(status.error).toBeNull();
      return;
    }



    if (performance.now() >= deadline) throw new Error("automatic scan did not complete before the I/O deadline");

    await yieldToIO();
  }
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "memmy-agent-source-runtime-"));
  roots.push(root);
  return root;
}

/** A stand-in for MemoryService.reconcileAgentSkills that stores every scanned skill. */
function fakeReconcile(outcome: (sourceSkillId: string) => "created" | "updated" | "unchanged" | "deleted_by_user" | "failed" = () => "created") {
  return vi.fn((input: { sourceAgentId: string; skills: Array<{ sourceSkillId: string }> }) => ({
    sourceAgentId: input.sourceAgentId,
    skills: input.skills.map((skill) => {
      const result = outcome(skill.sourceSkillId);
      if (result === "failed") return { sourceSkillId: skill.sourceSkillId, outcome: result, error: "skill import failed" };
      return { sourceSkillId: skill.sourceSkillId, outcome: result, ...(result === "deleted_by_user" ? {} : { memoryId: `${skill.sourceSkillId}-memory` }) };
    }),
    archived: 0,
    registrations: 0,
    serverTime: "2026-08-28T01:00:00.000Z"
  }));
}
