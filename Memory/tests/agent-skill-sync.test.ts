import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import * as sourceCore from "@memmy/agent-source-core";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createMemoryServiceFixture } from "./fixtures/memory-service-fixture.js";
import { Repositories } from "../src/storage/repositories.js";
import { MemoryDb } from "../src/storage/db.js";
import { SkillRecall } from "../src/service/retrieval/skill-recall.js";
import * as scanStore from "../src/agent-source/scan-store.js";
import { createAgentSourceExecutor } from "../src/agent-source/runtime.js";
import { createSourceRegistry } from "../src/agent-source/adapters/source-registry.js";
import { listenMemoryHttpServer, closeMemoryHttpServer } from "../src/server/http.js";
import { importedSkillContentHash } from "../src/storage/imported-skill.js";
import { PanelLogReader } from "../src/storage/panel-log-read.js";
import { journalWithdrawals, pendingSkillAccess, pendingWithdrawals } from "../src/storage/skill-permissions.js";
import { cleanupPrefix } from "../src/storage/skill-copies.js";
import type { AgentSkillReconcileSkill } from "../src/service/import/agent-skill-library.js";

const fixture = createMemoryServiceFixture();
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fixture.cleanup();
});

function skill(n: number): AgentSkillReconcileSkill {
  const title = "external-" + n;
  const content = "---\nname: " + title + "\ndescription: Review a report\n---\nPRIVATE_BODY_" + n + "_";
  return {
    title,
    sourceSkillId: title,
    sourceSkillPath: "/fixture/" + title + "/SKILL.md",
    content,
    contentHash: importedSkillContentHash(content),
    modifiedAt: "2026-01-01T00:00:00.000Z"
  };
}
const source = { sourceAgentId: "codex", complete: true };
const blocked = (s: AgentSkillReconcileSkill) => ({ ...s, allowImplicitInvocation: false });

it("S01/S02 checks 420 files, merges 30 restrictions per page and never acquires an unchanged write", async () => {
  const {
    service,
    db: { db }
  } = fixture.createTestService();
  const input = Array.from({ length: 420 }, (_, n) => skill(n));
  const scan = (skills: AgentSkillReconcileSkill[]) =>
    service.reconcileAgentSkills({ ...source, skills, scanControl: {} });
  const version = () => db.prepare("SELECT total_changes()").pluck().get();
  const readOnly = async (skills: AgentSkillReconcileSkill[]) => {
    const before = version();
    db.pragma("query_only=ON");
    try {
      const repeat = await scan(skills);
      expect(repeat.skills.filter((item) => item.outcome !== "unchanged")).toEqual([]);
      expect(version()).toBe(before);
    } finally {
      db.pragma("query_only=OFF");
    }
  };
  await readOnly([]);
  const initial = await scan(input);
  expect(initial.skills.filter((item) => item.outcome === "created")).toHaveLength(420);
  await readOnly(input);
  const hits = initial.skills.slice(0, 31).map((item, n) => ({ refId: item.memoryId, content: input[n]!.content }));
  const log = db.prepare(
    "INSERT INTO api_logs(tool_name,input_json,output_json,duration_ms,success,called_at) VALUES ('memory_search','{}',?,0,1,'today')"
  );
  db.transaction(() => {
    for (let n = 0; n < 10000; n++) log.run(n % 400 === 0 ? JSON.stringify({ candidates: hits }) : "{}");
  })();
  const mixed = input.map((item, n) => (n < 30 ? blocked(item) : item));
  await scan(mixed);
  const output = String(db.prepare("SELECT output_json FROM api_logs WHERE output_json!='{}' LIMIT 1").pluck().get());
  expect(output).toContain("PRIVATE_BODY_30_");
  expect(output).not.toContain("PRIVATE_BODY_29_");
  expect(
    db
      .prepare("SELECT count(*) FROM runtime_kv WHERE key GLOB ? AND json_extract(value_json,'$.done')=1")
      .pluck()
      .get(cleanupPrefix + "*")
  ).toBe(30);
  await readOnly(mixed);
}, 30000);

it("S05/S06 fences pending access before commit and after a same-body regrant", async () => {
  const {
    service,
    db: { db }
  } = fixture.createTestService();
  const repos = new Repositories(db);
  const [a, b] = [skill(0), skill(1)];
  const request = { ...source, skills: [a!, b!] };
  const result = service.reconcileAgentSkills(request);
  const [first, other] = result.skills.map((item) => repos.memories.getWithoutVectors(item.memoryId!)!);
  const recall = new SkillRecall(repos);
  recall.remember([first!, other!]);
  recall.revalidate();
  const key = "memory.search:pending";
  repos.runtime.saveIdempotency(key, "hash", { hits: [{ id: first!.id, content: first!.memoryValue }] });
  expect(repos.runtime.getIdempotency(key)).toBeDefined();
  db.pragma("query_only=ON");
  try {
    expect(() => service.reconcileAgentSkills({ ...source, skills: [blocked(a!), b!] })).toThrow();
    recall.revalidate();
    expect(recall.allowed(first!.id)).toBe(false);
    expect(recall.allowed(other!.id)).toBe(true);
    expect(repos.isImportedSkillEligibleForEmbedding(first!)).toBe(false);
    expect(repos.isImportedSkillEligibleForRecall(first!, "hermes")).toBe(false);
    expect(repos.runtime.getIdempotency(key)).toBeUndefined();
    expect(JSON.stringify(repos.runtime.listChanges())).not.toContain("PRIVATE_BODY_0_");
    expect(JSON.stringify(repos.runtime.exportBundleTables(true))).not.toContain("PRIVATE_BODY_0_");
  } finally {
    db.pragma("query_only=OFF");
  }
  service.reconcileAgentSkills(request);
  expect(repos.runtime.getIdempotency(key)).toBeUndefined();
  expect(pendingSkillAccess(db).records.size).toBe(0);
  expect(repos.isImportedSkillEligibleForEmbedding(repos.memories.get(first!.id)!)).toBe(true);
  recall.revalidate();
  expect(recall.allowed(first!.id)).toBe(false);
});

it("deduplicates discovery across attempts and replays a later disconnect before a grant", async () => {
  const { service, db: { db } } = fixture.createTestService();
  const repos = new Repositories(db);
  const skills = [skill(11), skill(12)];
  const result = service.reconcileAgentSkills({ ...source, skills });
  const ids = result.skills.map((item) => item.memoryId!);
  for (let attempt = 0; attempt < 2; attempt++) {
    const observe = service.skillRestrictionObserver(source.sourceAgentId);
    skills.forEach((file) => observe(blocked(file)));
  }
  expect(pendingWithdrawals(db).flatMap(([, rows]) => rows)).toHaveLength(2);
  expect(pendingSkillAccess(db).records).toEqual(new Set(ids));

  db.pragma("query_only=ON");
  try {
    expect(() => service.reconcileAgentSkills({
      ...source, complete: false, disconnected: true, skills: []
    })).toThrow(/readonly/i);
  } finally {
    db.pragma("query_only=OFF");
  }
  await service.reconcileAgentSkills({ ...source, skills, scanControl: {} });
  expect(service.agentSkillsDisconnected(source.sourceAgentId)).toBe(true);
  expect(pendingWithdrawals(db)).toHaveLength(0);
  for (const id of ids) {
    expect(db.prepare("SELECT visible,permission_revision FROM skill_instances WHERE current_id=?").get(id))
      .toEqual({ visible: 0, permission_revision: 2 });
    expect(repos.runtime.getKv(cleanupPrefix + id)?.value).toMatchObject({ done: true, revision: 2 });
  }
});

it.each(["discovery", "inventory", "user archive"])(
  "protects a missing installation restored with a restriction during %s and replays once on restart",
  async (entry) => {
    const { service, db: { db } } = fixture.createTestService();
    const repos = new Repositories(db);
    const item = skill(8);
    const scan = (skills: AgentSkillReconcileSkill[]) => service.reconcileAgentSkills({ ...source, skills });
    const old = scan([item]).skills[0]!.memoryId!;
    const content = item.content + " Second version";
    const file = { ...item, content, contentHash: importedSkillContentHash(content) };
    const id = scan([file]).skills[0]!.memoryId!;
    expect(id).not.toBe(old);
    if (entry === "user archive") service.archiveMemory(id, {});
    const copy = service.reconcileAgentSkills({ ...source, sourceAgentId: "cursor", skills: [file] }).skills[0]!.memoryId!;
    scan([]);
    const marker = "PRIVATE_BODY_8_";
    const log = repos.runtime.insertApiLog({
      toolName: "memory_search", inputJson: "{}", outputJson: JSON.stringify({ candidates: [{ refId: old, content: item.content }] }),
      durationMs: 0, success: true, calledAt: new Date().toISOString()
    });
    const detail = () => JSON.stringify(new PanelLogReader(db).detail(log.id));
    const observe = service.skillRestrictionObserver(source.sourceAgentId);
    observe(file);
    observe(blocked({ ...file, sourceSkillId: "copy", sourceSkillPath: "/another/SKILL.md" }));
    expect(pendingWithdrawals(db)).toHaveLength(0);
    expect(detail()).toContain(marker);
    const restricted = entry === "user archive" ? { ...file, policyError: "unreadable" } : blocked(file);
    db.pragma("query_only=ON");
    try {
      if (entry !== "inventory") {
        observe(restricted);
        expect(pendingSkillAccess(db).records).toEqual(new Set([old, id]));
      }
      expect(() => scan([restricted])).toThrow(/readonly/i);
      expect(pendingSkillAccess(db).records).toEqual(new Set([old, id]));
      expect(detail()).not.toContain(marker);
    } finally {
      db.pragma("query_only=OFF");
    }
    const receipts = pendingWithdrawals(db).flatMap(([, rows]) => rows);
    expect(receipts).toHaveLength(1);
    expect(JSON.stringify(receipts)).not.toContain(file.sourceSkillPath);
    expect(JSON.stringify(receipts)).not.toContain(marker);
    const path = db.name;
    await service.stop();
    db.close();
    const reopened = new MemoryDb({ path });
    expect(pendingSkillAccess(reopened.db).records).toEqual(new Set([old, id]));
    const next = fixture.createTestMemoryService({ db: reopened });
    const live = new Repositories(reopened.db);
    expect(pendingWithdrawals(reopened.db)).toHaveLength(0);
    for (const record of [old, id]) {
      expect(live.memories.getWithoutVectors(record)?.memoryValue).toBe("");
      expect(live.runtime.getKv(cleanupPrefix + record)?.value).toMatchObject({ done: false });
    }
    expect(live.memories.getWithoutVectors(copy)?.memoryValue).toContain(marker);
    if (entry === "user archive") {
      expect(live.memories.getWithoutVectors(id)?.properties.internal_info).toMatchObject({
        archive_reason: "user", source_state: "policy_unknown"
      });
    }
    // A crash after commit can leave the original receipt at the same permission revision.
    journalWithdrawals(reopened.db, receipts);
    expect(pendingSkillAccess(reopened.db).records.size).toBe(0);
    expect(JSON.stringify(live.runtime.listApiLogs())).not.toContain(marker);
    next.reconcileAgentSkills({ ...source, skills: [file] });
    expect(live.memories.getWithoutVectors(id)?.memoryValue).toContain(marker);
    journalWithdrawals(reopened.db, receipts);
    expect(pendingSkillAccess(reopened.db).records.size).toBe(0);
    next.reconcileAgentSkills({ ...source, skills: [blocked(file)] });
    expect(live.memories.getWithoutVectors(id)?.memoryValue).toBe("");
  }
);

it("limits automatic replay to 64 withdrawals and leaves history cleanup to a scan", async () => {
  const { service, db: { db } } = fixture.createTestService();
  const skills = Array.from({ length: 65 }, (_, n) => skill(n));
  service.reconcileAgentSkills({ ...source, skills });
  const pendingHistory = () => db.prepare(
    "SELECT count(*) FROM runtime_kv WHERE key GLOB ? AND json_extract(value_json,'$.done')=0"
  ).pluck().get(cleanupPrefix + "*");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    db.pragma("query_only=ON");
    expect(() => service.reconcileAgentSkills({ ...source, skills: skills.map(blocked) })).toThrow(/readonly/i);
    db.pragma("query_only=OFF");
    vi.advanceTimersByTime(250);
    expect(pendingHistory()).toBe(64);
    expect(pendingSkillAccess(db).instances.size).toBe(1);
    vi.advanceTimersByTime(250);
    expect(pendingWithdrawals(db)).toHaveLength(0);
    expect(pendingHistory()).toBe(65);
  } finally {
    db.pragma("query_only=OFF");
    vi.useRealTimers();
  }
  await service.reconcileAgentSkills({ ...source, skills: skills.map(blocked), scanControl: {} });
  expect(pendingHistory()).toBe(0);
  expect(db.prepare("SELECT count(*) FROM skill_instances WHERE visible=0 AND permission_revision=2").pluck().get())
    .toBe(65);
});

it("S08/S09 persists cleanup across interruption, old snapshots and repeated withdrawals", async () => {
  const {
    service,
    db: { db }
  } = fixture.createTestService();
  const repos = new Repositories(db);
  const item = skill(0);
  const scan = (allowed: boolean) =>
    service.reconcileAgentSkills({ ...source, skills: [allowed ? item : blocked(item)] });
  const id = scan(true).skills[0]!.memoryId!;
  const revision = () =>
    db.prepare("SELECT permission_revision FROM skill_instances WHERE current_id=?").pluck().get(id);
  db.exec(
    "CREATE TEMP TRIGGER fail_clean BEFORE UPDATE ON memory_change_log BEGIN SELECT RAISE(ABORT,'interrupted'); END"
  );
  expect(() => scan(false)).toThrow("interrupted");
  expect(repos.runtime.getKv(cleanupPrefix + id)?.value).toMatchObject({ done: false });
  expect(revision()).toBe(2);
  db.exec("DROP TRIGGER fail_clean");
  scan(true);
  expect(revision()).toBe(3);
  scan(false);
  expect(repos.runtime.getKv(cleanupPrefix + id)?.value).toMatchObject({ done: true, revision: 4 });
  db.prepare("DELETE FROM runtime_kv WHERE key=?").run(cleanupPrefix + id);
  db.prepare("UPDATE memory_change_log SET after_json=? WHERE memory_id=?").run(
    JSON.stringify({ content: item.content }),
    id
  );
  scan(false);
  expect(revision()).toBe(4);
  expect(db.prepare("SELECT 1 FROM memory_change_log WHERE after_json LIKE '%PRIVATE_BODY%'").get()).toBeUndefined();
});

it.each([500, 3000, 5500, 7200])(
  "S03/S07 serves HTTP controls while a separate process holds a write lock for %i ms",
  async (hold) => {
    const {
      root,
      service,
      db: { db }
    } = fixture.createTestService();
    const name = skill(0);
    const folder = join(root, "skills", name.title);
    mkdirSync(join(folder, "agents"), { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), name.content);
    writeFileSync(join(folder, "agents", "openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
    const id = service.reconcileAgentSkills({ ...source, skills: [name] }).skills[0]!.memoryId!;
    const repos = new Repositories(db);
    if (hold >= 5500) {
      service.reconcileAgentSkills({ ...source, skills: [] });
      repos.runtime.insertApiLog({
        toolName: "memory_search", inputJson: "{}", outputJson: JSON.stringify({ candidates: [{ refId: id, content: name.content }] }),
        durationMs: 0, success: true, calledAt: new Date().toISOString()
      });
      expect(JSON.stringify(repos.runtime.exportBundleTables(true))).toContain("PRIVATE_BODY_0_");
    }
    const checkCopies = () => {
      expect(JSON.stringify(repos.runtime.listChanges())).not.toContain("PRIVATE_BODY_0_");
      expect(JSON.stringify(repos.runtime.listApiLogs())).not.toContain("PRIVATE_BODY_0_");
      expect(JSON.stringify(repos.runtime.exportBundleTables(true))).not.toContain("PRIVATE_BODY_0_");
    };
    vi.stubEnv("HOME", root);
    const executor = createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      resolveAgentSkillRoot: () => root,
      sourceRegistry: createSourceRegistry([
        {
          descriptor: { sourceId: "codex", displayName: "Codex", builtin: true, dataPath: root },
          detect: async () => false,
          async *scan() {}
        }
      ])
    });
    const { server, url } = await listenMemoryHttpServer({
      service,
      agentSourceExecutor: executor,
      auth: { allowAnonymous: true },
      host: "127.0.0.1",
      port: 0,
      workerStartupFallbackMs: 60000,
      workerPostHealthDelayMs: 60000
    });
    const child = spawn(
      process.execPath,
      [
        "-e",
        'const db=new (require("node:sqlite").DatabaseSync)(process.argv[1]);db.exec("BEGIN IMMEDIATE");console.log("locked");setTimeout(()=>{db.exec("ROLLBACK");db.close()},Number(process.argv[2]))',
        db.name,
        String(hold)
      ],
      { stdio: ["ignore", "pipe", "inherit"] }
    );
    const exited = once(child, "exit");
    const max: Record<string, number> = {};
    const call = async (path: string, payload?: unknown) => {
      const start = performance.now();
      const response = await fetch(url + "/api/v1/" + path, {
        signal: AbortSignal.timeout(2000),
        headers: { "x-memmy-viewer": "1", "content-type": "application/json" },
        ...(payload ? { method: "POST", body: JSON.stringify(payload) } : {})
      });
      const body = await response.json();
      expect(response.ok, JSON.stringify(body)).toBe(true);
      const duration = performance.now() - start;
      max[path] = Math.max(max[path] ?? 0, Math.ceil(duration));
      expect(duration).toBeLessThan(2000);
      return body;
    };
    const scan = "agent-sources/scan";
    const request = { sourceId: "codex", mode: "full" };
    const probe = async () => {
      await call("health");
      await call(scan + "/status");
      await delay(25);
    };
    try {
      await once(child.stdout, "data");
      await call(scan, request);
      await vi.waitFor(() => expect(pendingSkillAccess(db).records.has(id)).toBe(true), { timeout: 1800, interval: 5 });
      // Pause immediately on observing the journal, even for the shortest lock.
      await Promise.all([call(scan + "/stop", {}), probe()]);
      expect(executor.scanStatus().status).toBe("paused");
      checkCopies();
      await probe();
      if (hold === 5500) {
        await call(scan + "/cancel", {});
        expect(executor.scanStatus().status).toBe("cancelled");
        expect(pendingSkillAccess(db).records.has(id)).toBe(true);
      } else {
        await call(scan, request);
        expect(executor.scanStatus().running).toBe(true);
      }
      while (child.exitCode === null) await probe();
      await exited;
      checkCopies();
      if (hold === 7200) {
        expect(executor.scanStatus()).toMatchObject({
          status: "failed",
          results: [{ sourceId: "codex", skills: { failed: 1, reason: "busy" } }]
        });
        expect(pendingSkillAccess(db).records.has(id)).toBe(true);
      }
      if (hold >= 5500) await call(scan, request);
      await vi.waitFor(() => expect(executor.scanStatus().running).toBe(false), { timeout: 3500 });
      expect(executor.scanStatus().error).toBeNull();
      expect(db.prepare("SELECT memory_value FROM memories WHERE id=?").pluck().get(id)).toBe("");
      expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
      process.stdout.write("skill-sync.http-max-ms " + hold + " " + JSON.stringify(max) + "\n");
    } finally {
      if (child.exitCode === null) child.kill();
      await executor.dispose();
      await closeMemoryHttpServer(server);
    }
  },
  20000
);

it("S04/S10 rechecks user operations committed between skill batches", async () => {
  const {
    service,
    db: { db }
  } = fixture.createTestService();
  const skills = Array.from({ length: 110 }, (_, n) => skill(n));
  const created = service.reconcileAgentSkills({ ...source, skills });
  const archived = created.skills[100]!.memoryId!;
  const deleted = created.skills[101]!.memoryId!;
  let acted = false;
  const newer = skills.map((row) => ({
    ...row,
    content: row.content + "\nupdated",
    contentHash: importedSkillContentHash(row.content + "\nupdated")
  }));
  const result = await service.reconcileAgentSkills({
    ...source,
    skills: newer,
    scanControl: {
      progress(current) {
        if (!current || acted) return;
        acted = true;
        expect(db.inTransaction).toBe(false);
        service.archiveMemory(archived, {});
        service.deleteMemory(deleted, {});
        service.panelItems({ layer: "Skill", sourceAgent: "codex" });
      }
    }
  });
  expect(acted).toBe(true);
  expect(result.skills[101]?.outcome).toBe("deleted_by_user");
  expect(
    new Repositories(db).memories.get(result.skills[100]!.memoryId!)?.properties.internal_info.archive_reason
  ).toBe("user");
}, 15000);

it("S11 retains the successful source and restores a skill-only interrupted scan as paused", async () => {
  const {
    root,
    service,
    db: { db }
  } = fixture.createTestService();
  vi.stubEnv("HOME", root);
  const sources = ["hermes", "cursor"];
  for (const sourceId of sources) mkdirSync(join(root, sourceId, "skills"), { recursive: true });
  for (let n = 0; n < 120; n++) {
    const dir = join(root, "cursor", "skills", "external-" + n);
    mkdirSync(dir);
    writeFileSync(join(dir, "SKILL.md"), n === 2 ? "---\nname: unclosed" : skill(n).content);
  }
  const registry = createSourceRegistry(
    sources.map((sourceId) => ({
      descriptor: { sourceId, displayName: sourceId, builtin: true, dataPath: join(root, sourceId) },
      detect: async () => sourceId === "hermes",
      async *scan() {
        for (const role of ["user", "assistant"] as const)
          yield {
            sourceId,
            role,
            messageId: role,
            conversationId: "test-conversation",
            content: "Save this test conversation. " + role,
            createdAt: role === "user" ? "2026-01-01T00:00:00.000Z" : "2026-01-01T00:01:00.000Z",
            workspacePath: null,
            gitRoot: null,
            rawMeta: {}
          };
      }
    }))
  );
  const executor = () =>
    createAgentSourceExecutor({
      service,
      configPath: join(root, "config.yaml"),
      sourceRegistry: registry,
      resolveAgentSkillRoot: (id) => join(root, id)
    });
  let running = executor();
  const request = { sourceId: "all", mode: "full" };
  const messages = () => db.prepare("SELECT COUNT(*) FROM memories WHERE memory_layer='L1'").pluck().get();
  try {
    await running.startScan(request);
    await vi.waitFor(() => expect(running.scanStatus().progress?.phase).toBe("skills"), { interval: 3, timeout: 4000 });
    await running.pauseScan();
    const saved = messages();
    expect(Number(saved)).toBeGreaterThan(0);
    await running.dispose();
    running = executor();
    expect(running.scanStatus()).toMatchObject({
      status: "paused",
      progress: { sourceId: "cursor", phase: "stopped", pausedPhase: "skills" }
    });
    await running.startScan(request);
    await vi.waitFor(() => expect(running.scanStatus().running).toBe(false), { timeout: 6000 });
    const status = running.scanStatus();
    expect(status.results?.find((r) => r.sourceId === "hermes")).toMatchObject({
      conversationErrorCount: 0,
      errorCount: 0
    });
    expect(status.results?.find((r) => r.sourceId === "cursor")).toMatchObject({
      emittedMessages: 0,
      errorCount: 1,
      skills: { format: 1, checked: 120, imported: 119 }
    });
    expect(messages()).toBe(saved);
  } finally {
    await running.dispose();
  }
}, 15000);

it("enters skill discovery before a slow first read and stays there while reconciling an empty directory", async () => {
  const { root, service, db: { db } } = fixture.createTestService();
  vi.stubEnv("HOME", root);
  const sourceId = "codex";
  const folder = join(root, "skills", skill(1).title);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), skill(1).content);
  const executor = createAgentSourceExecutor({
    service,
    configPath: join(root, "config.yaml"),
    resolveAgentSkillRoot: () => root,
    sourceRegistry: createSourceRegistry([{
      descriptor: { sourceId, displayName: "Codex", builtin: true, dataPath: root },
      detect: async () => true,
      async *scan() {
        for (const role of ["user", "assistant"] as const) yield {
          sourceId, role, messageId: role, conversationId: "session", content: "Message " + role,
          createdAt: role === "user" ? "2026-01-01T00:00:00Z" : "2026-01-01T00:01:00Z",
          workspacePath: null, gitRoot: null, rawMeta: {}
        };
      }
    }])
  });
  const request = { sourceId, mode: "full" as const };
  const finish = () => vi.waitFor(() => expect(executor.scanStatus().running).toBe(false), { timeout: 8000 });
  const finding = { sourceId, phase: "finding_skills", current: 0, total: 0 };
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await executor.startScan(request);
    await finish();
    expect(executor.scanStatus().results?.[0]).toMatchObject({ emittedMessages: 2, skills: { imported: 1 } });
    unlinkSync(join(folder, "SKILL.md"));
    const read = sourceCore.readAgentSkillInventory;
    let beforeRead;
    vi.spyOn(sourceCore, "readAgentSkillInventory").mockImplementationOnce(async (...args) => {
      beforeRead = executor.scanStatus().progress;
      const lock = spawn(process.execPath, ["-e",
        'const db=new (require("node:sqlite").DatabaseSync)(process.argv[1]);db.exec("BEGIN IMMEDIATE");console.log("locked");setTimeout(()=>db.close(),3000)',
        db.name
      ], { stdio: ["ignore", "pipe", "inherit"] });
      child = lock;
      await once(lock.stdout, "data");
      return read(...args);
    });
    await executor.startScan(request);
    await vi.waitFor(() => expect(pendingWithdrawals(db)).toHaveLength(1), { timeout: 2500 });
    expect(beforeRead).toMatchObject(finding);
    for (let n = 0; n < 4; n++) {
      await delay(400);
      expect(executor.scanStatus().progress).toMatchObject(finding);
    }
    await finish();
    expect(executor.scanStatus()).toMatchObject({ status: "completed", results: [{ skills: { checked: 0 } }] });
  } finally {
    if (child?.exitCode === null) child.kill();
    await executor.dispose();
  }
}, 15000);

it("keeps the 5,727-message scan responsive as it advances through 420 on-disk skills", async () => {
  const { root, service } = fixture.createTestService();
  vi.stubEnv("HOME", root);
  const sourceId = "codex";
  for (let n = 0; n < 420; n++) {
    const dir = join(root, "skills", skill(n).title);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), n < 30 ? "---\nname: unclosed" : skill(n).content);
  }
  const open = scanStore.openMemoryAgentSourceScanStore;
  const phases: Array<{ phase: string; current: number; total: number }> = [];
  vi.spyOn(scanStore, "openMemoryAgentSourceScanStore").mockImplementation(async (...args) => {
    const store = await open(...args);
    const save = store.saveProgress;
    store.saveProgress = (value) => {
      phases.push(JSON.parse(value));
      save(value);
    };
    return store;
  });
  const executor = createAgentSourceExecutor({
    service,
    configPath: join(root, "config.yaml"),
    resolveAgentSkillRoot: () => root,
    sourceRegistry: createSourceRegistry([
      {
        descriptor: { sourceId, displayName: "Codex", builtin: true, dataPath: root },
        detect: async () => true,
        async *scan() {
          for (let m = 0; m < 5727; m++)
            yield {
              sourceId,
              role: m % 37 === 0 ? ("user" as const) : ("assistant" as const),
              messageId: String(m),
              conversationId: "example-" + Math.floor(m / 37),
              content: "Synthetic conversation message " + m,
              createdAt: new Date(Date.UTC(2026, 1, 1, 0, 0, m)).toISOString(),
              workspacePath: null,
              gitRoot: null,
              rawMeta: {}
            };
        }
      }
    ])
  });
  const { server, url } = await listenMemoryHttpServer({
    service,
    agentSourceExecutor: executor,
    auth: { allowAnonymous: true },
    host: "127.0.0.1",
    port: 0,
    workerStartupFallbackMs: 60000,
    workerPostHealthDelayMs: 60000
  });
  const max: Record<string, number> = {};
  try {
    await executor.startScan({ sourceId, mode: "full" });
    do {
      for (const path of ["health", "agent-sources/scan/status"]) {
        const start = performance.now();
        const res = await fetch(url + "/api/v1/" + path, {
          signal: AbortSignal.timeout(2000),
          headers: { "x-memmy-viewer": "1" }
        });
        expect(res.ok).toBe(true);
        await res.json();
        max[path] = Math.max(max[path] ?? 0, Math.ceil(performance.now() - start));
        expect(max[path]).toBeLessThan(2000);
      }
      await delay(25);
    } while (executor.scanStatus().running);
    const status = executor.scanStatus();
    expect(status.results?.[0]).toMatchObject({
      sourceId,
      emittedMessages: 5727,
      conversationErrorCount: 0,
      errorCount: 30,
      skills: { format: 30, checked: 420, imported: 390 }
    });
    const phasesSeen = [...new Set(phases.map((p) => p.phase))];
    expect(phasesSeen).toEqual(["scan", "prepare", "add", "saving_messages", "finding_skills", "skills", "finalizing"]);
    expect(phases.find((p) => p.phase === "saving_messages")).toMatchObject({ current: 5727, total: 5727 });
    expect(phases.some((p) => p.phase === "skills" && p.total === 420 && p.current > 0 && p.current < 420)).toBe(true);
    process.stdout.write("skill-sync.large-http-max-ms " + JSON.stringify(max) + "\n");
  } finally {
    await executor.dispose();
    await closeMemoryHttpServer(server);
  }
}, 30000);

it("fences projected log summaries while the database still has the old permission, then discards the stale receipt", () => {
  const {
    service,
    db: { db }
  } = fixture.createTestService();
  const repos = new Repositories(db);
  const item = skill(7);
  const run = (file: AgentSkillReconcileSkill) => service.reconcileAgentSkills({ ...source, skills: [file] });
  const id = run(item).skills[0]!.memoryId!;
  const identity = db
    .prepare("SELECT id,current_id,permission_revision,owner,source FROM skill_instances WHERE current_id=?")
    .get(id) as {
    id: string;
    current_id: string;
    permission_revision: number;
    owner: string;
    source: string;
  };
  const log = repos.runtime.insertApiLog({
    toolName: "memory_add",
    inputJson: JSON.stringify({ content: item.content }),
    outputJson: JSON.stringify({ details: [{ traceId: id, content: item.content }] }),
    durationMs: 0,
    success: true,
    calledAt: new Date().toISOString()
  });
  const reader = new PanelLogReader(db);
  expect(JSON.stringify(reader.list({}).logs)).toContain("PRIVATE_BODY_7_");
  const withdrawal = { ...identity, reason: "invocation_policy" as const };
  journalWithdrawals(db, [withdrawal]);
  expect(JSON.stringify(reader.list({}).logs)).not.toContain("PRIVATE_BODY_7_");
  expect(JSON.stringify(reader.detail(log.id))).not.toContain("PRIVATE_BODY_7_");
  run(blocked(item));
  journalWithdrawals(db, [withdrawal]);
  run(item);
  expect(pendingSkillAccess(db).records.size).toBe(0);
  expect(db.prepare("SELECT permission_revision FROM skill_instances WHERE id=?").pluck().get(identity.id)).toBe(3);
  expect(JSON.stringify(repos.runtime.listApiLogs())).not.toContain("PRIVATE_BODY_7_");
});

it("does not scan a history table on first observing a restricted installation", async () => {
  const {
    service,
    db: { db }
  } = fixture.createTestService();
  const original = db.prepare.bind(db);
  const pages: string[] = [];
  const spy = vi.spyOn(db, "prepare").mockImplementation((statement: string) => {
    if (/FROM (api_logs|recall_events|audit_logs|memory_change_log|idempotency_keys) WHERE rowid>/i.test(statement))
      pages.push(statement);
    return original(statement);
  });
  try {
    const result = await service.reconcileAgentSkills({ ...source, skills: [blocked(skill(51))], scanControl: {} });
    expect(result.skills[0]!.memoryId).toBeTruthy();
    expect(pages).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

it("S08 stops between history pages without releasing protection or continuing in the background", async () => {
  const {
    service,
    db: { db }
  } = fixture.createTestService();
  const repos = new Repositories(db);
  const file = skill(52);
  const id = service.reconcileAgentSkills({ ...source, skills: [file] }).skills[0]!.memoryId!;
  const output = JSON.stringify({ candidates: [{ refId: id, content: file.content }] });
  const add = db.prepare(
    "INSERT INTO api_logs(tool_name,input_json,output_json,duration_ms,success,called_at) VALUES ('memory_search','{}',?,0,1,'today')"
  );
  db.transaction(() => {
    for (let i = 0; i < 275; i++) add.run(output);
  })();
  const remaining = () =>
    Number(db.prepare("SELECT count(*) FROM api_logs WHERE instr(output_json,'PRIVATE_BODY_52_')>0").pluck().get());
  const stop = new AbortController();
  await expect(
    service.reconcileAgentSkills({
      ...source,
      skills: [blocked(file)],
      scanControl: {
        signal: stop.signal,
        async checkpoint() {
          if (remaining() < 275) stop.abort(new Error("stop after first page"));
        }
      }
    })
  ).rejects.toThrow("stop after first page");
  const outstanding = remaining();
  expect(outstanding).toBeGreaterThan(0);
  expect(outstanding).toBeLessThan(275);
  expect(repos.runtime.getKv(cleanupPrefix + id)?.value).toMatchObject({ done: false, revision: 2 });
  expect(JSON.stringify(repos.runtime.listApiLogs({ limit: 275 }))).not.toContain("PRIVATE_BODY_52_");
  await delay(300);
  expect(remaining()).toBe(outstanding);
  await service.reconcileAgentSkills({ ...source, skills: [file], scanControl: {} });
  expect(remaining()).toBe(0);
  expect(repos.memories.getWithoutVectors(id)?.memoryValue).toContain("PRIVATE_BODY_52_");
  add.run(output);
  await service.reconcileAgentSkills({ ...source, skills: [blocked(file)], scanControl: {} });
  expect(remaining()).toBe(0);
  expect(repos.runtime.getKv(cleanupPrefix + id)?.value).toMatchObject({ done: true, revision: 4 });
});
