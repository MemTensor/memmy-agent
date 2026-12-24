import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { createCodexSourceAdapter } from "../src/agent-source/adapters/codex/index.js";
import { createCursorSourceAdapter } from "../src/agent-source/adapters/cursor/index.js";
import { createSourceRegistry } from "../src/agent-source/adapters/source-registry.js";
import { createAgentSourceExecutor } from "../src/agent-source/runtime.js";
import { openMemoryAgentSourceScanStore } from "../src/agent-source/scan-store.js";
import { MemoryDb } from "../src/storage/db.js";
import { createMemoryServiceFixture } from "./fixtures/memory-service-fixture.js";

const fixture = createMemoryServiceFixture();
let executor: ReturnType<typeof createAgentSourceExecutor> | undefined;
afterEach(async () => {
  await executor?.dispose();
  executor = undefined;
  vi.unstubAllEnvs();
  await fixture.cleanup();
});

function setup() {
  const initial = fixture.createTestService();
  const { root } = initial;
  let { db, service } = initial;
  const codex = join(root, ".codex");
  const sessionsRoot = join(codex, "sessions");
  const storageRoot = join(root, "cursor-storage");
  const statePath = join(root, "state.json");
  const scanStoreDirectory = join(root, "scans");
  vi.stubEnv("HOME", root);
  vi.stubEnv("USERPROFILE", root);
  const start = () => {
    executor = createAgentSourceExecutor({
      service, statePath, scanStoreDirectory, configPath: join(root, "config.yaml"),
      sourceRegistry: createSourceRegistry([createCodexSourceAdapter({ sessionsRoot }), createCursorSourceAdapter({ storageRoot })]),
      resolveAgentSkillRoot: id => join(root, "." + id)
    });
    return executor;
  };
  const restart = async () => {
    await executor?.dispose();
    await service.stop();
    db.close();
    db = new MemoryDb({ path: join(root, "memory.sqlite") });
    service = fixture.createTestMemoryService({ db });
    return start();
  };
  const open = (jobId: string, sourceId = "all", phase = "failed") => openMemoryAgentSourceScanStore(join(scanStoreDirectory, jobId + ".sqlite"), {
    jobId, sourceId, mode: "incremental", phase, createdAt: "2026-12-01", updatedAt: "2026-12-01"
  });
  const reader = { sourceId: "codex", conversationId: "scan", itemKey: "reader",
    error: `EACCES: permission denied, scandir '${sessionsRoot}'` };
  const memories = () => db.db.prepare("SELECT COUNT(*) FROM memories WHERE memory_layer='L1' AND deleted_at IS NULL").pluck().get();
  return { root, codex, sessionsRoot, storageRoot, statePath, service, start, restart, open, reader, memories };
}

async function run(scan: ReturnType<typeof createAgentSourceExecutor>, sourceId = "all") {
  await scan.startScan({ sourceId, expectedVersion: scan.scanStatus().version });
  await vi.waitFor(() => expect(scan.scanStatus().running).toBe(false), { interval: 10, timeout: 5000 });
  return scan.scanStatus();
}

it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([false, true])(
  "retires only Codex after removal and resumes from its original progress (previous sync: %s)", async previous => {
    const { root, codex, sessionsRoot, storageRoot, statePath, start, open, memories } = setup();
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(storageRoot);
    const folder = join(root, ".cursor", "skills", "sample");
    mkdirSync(folder, { recursive: true });
    const skill = join(folder, "SKILL.md");
    writeFileSync(skill, "---\nname: sample\ndescription: A test skill\n---\nTest instructions.");
    const writeSession = (day: number) => {
      const id = `11111111-1111-4111-8111-11111111111${day}`;
      // Incremental sync only imports turns completed after capture was activated.
      const time = `2099-12-0${day}T10:00:0`;
      const rows = [{ type: "session_meta", timestamp: time + "0Z", payload: { id, cwd: root } },
        { type: "event_msg", timestamp: time + "0Z", payload: { type: "task_started", turn_id: id } },
        ...["user", "assistant"].map((role, i) => ({ type: "response_item", timestamp: time + (i + 1) + "Z",
          payload: { type: "message", role, content: [{ type: i ? "output_text" : "input_text", text: `session ${day} ${role}` }] } })),
        { type: "event_msg", timestamp: time + "3Z", payload: { type: "task_complete", turn_id: id } }];
      writeFileSync(join(sessionsRoot, `rollout-${id}.jsonl`), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    };
    const progress = () => {
      const db = new Database(statePath + ".checkpoints.sqlite", { readonly: true });
      try {
        return { state: JSON.parse(readFileSync(statePath, "utf8")).sources.codex,
          checkpoints: db.prepare("SELECT * FROM conversations WHERE source_id='codex'").all() };
      } finally { db.close(); }
    };
    const scan = start();
    if (previous) {
      writeSession(1);
      expect((await run(scan)).status).toBe("completed");
    }
    const original = previous ? progress() : undefined;
    writeSession(2);
    chmodSync(sessionsRoot, 0);
    let failed;
    try { failed = await run(scan); } finally { chmodSync(sessionsRoot, 0o700); }
    expect(failed.results?.[0]).toMatchObject({ sourceId: "codex", emittedMessages: 0, conversationErrorCount: 1 });
    const saved = progress();
    if (original) expect(saved).toEqual(original);
    expect(saved.checkpoints).toHaveLength(previous ? 1 : 0);
    renameSync(codex, codex + ".away");
    chmodSync(skill, 0);
    const retry = await run(scan);
    expect(retry.attemptId).not.toBe(failed.attemptId);
    expect(retry).toMatchObject({ jobId: failed.jobId, status: "failed",
      results: [{ sourceId: "cursor", errorCount: 1, conversationErrorCount: 0, skills: { reason: "read" } }] });
    expect(retry.error).toMatch(/with 1 import failure/);
    chmodSync(skill, 0o600);
    const clean = await run(scan);
    expect(clean.attemptId).not.toBe(retry.attemptId);
    expect(clean).toMatchObject({ jobId: failed.jobId, status: "completed", error: null });
    const store = await open(failed.jobId!);
    try {
      expect(store.unresolvedSourceIds()).toEqual([]);
      expect(store.unfinishedSourceIds()).toEqual([]);
      expect(store.getSourceState("codex")).toMatchObject({ phase: "done", errorCount: 0 });
    } finally { store.close(); }
    for (let i = 0; i < 2; i++) {
      const next = await run(scan);
      expect(next.jobId).not.toBe(failed.jobId);
      expect(next).toMatchObject({ status: "completed", results: [{ sourceId: "cursor" }] });
    }
    expect(progress()).toEqual(saved);
    renameSync(codex + ".away", codex);
    expect((await run(scan)).status).toBe("completed");
    // Each complete Codex turn includes the two messages and a task_complete record.
    expect(progress().state.messageCount).toBe(saved.state.messageCount + 3);
    expect(memories()).toBe(previous ? 2 : 1);
    expect((await run(scan)).status).toBe("completed");
    expect(memories()).toBe(previous ? 2 : 1);
  }
);

it.each(["failed", "missing"])("preserves staged messages alongside a directory error with %s source state", async phase => {
  const { open, reader, start, restart, sessionsRoot, memories } = setup();
  const store = await open("retry");
  store.saveResult(reader);
  for (const role of ["user", "assistant"] as const) {
    store.stage({ sourceId: "codex", conversationId: "waiting", messageId: role, role, content: "Synthetic " + role,
      createdAt: role === "user" ? "2026-12-01T10:00:00Z" : "2026-12-01T10:01:00Z", workspacePath: null, gitRoot: null, rawMeta: {} });
  }
  if (phase === "failed") store.saveSourceState({ sourceId: "codex", mode: "full", phase, messageCount: 2,
    resultCount: 1, errorCount: 1, updatedAt: "2026-12-01" });
  store.close();
  const scan = start();
  expect((await run(scan)).error).toContain("unfinished unavailable sources: codex");
  expect(memories()).toBe(0);
  mkdirSync(sessionsRoot, { recursive: true }); // Only the scan database still has the messages.
  const restarted = await restart();
  expect(await run(restarted)).toMatchObject({ jobId: "retry", status: "completed" });
  expect(memories()).toBe(1);
  expect((await run(restarted)).status).toBe("completed");
  expect(memories()).toBe(1);
});

it.each(["open", "wrong directory", "legacy", "unknown", "mixed", "single", "interrupted"])(
  "keeps unresolved errors outside an eligible missing-source retry (%s)", async reason => {
    const { start, open, reader } = setup();
    const sourceId = reason === "single" ? "codex" : "all";
    const store = await open("retry", sourceId, reason === "interrupted" ? "ingest" : "failed");
    if (reason === "open") reader.error = reader.error.replace("scandir", "open");
    if (reason === "wrong directory") reader.error = reader.error.replace("sessions", "sessions-other");
    if (reason === "legacy") reader.itemKey = "legacy";
    if (reason === "unknown") reader.error = "EACCES: permission denied";
    store.saveResult(reader);
    if (reason === "interrupted") store.saveSourceState({ sourceId: "codex", mode: "full", phase: "ingest",
      messageCount: 0, resultCount: 1, errorCount: 1, updatedAt: "2026-12-01" });
    if (reason === "mixed") store.saveResult({ sourceId: "codex", conversationId: "other", error: "import failed" });
    store.close();
    const result = await run(start(), sourceId);
    expect(result).toMatchObject({ jobId: "retry", status: "failed" });
    const reopened = await open("retry");
    try { expect(reopened.conversationErrorCount("codex")).toBe(reason === "mixed" ? 2 : 1); }
    finally { reopened.close(); }
  }
);

it("retires a directory error without inventing a missing source phase or success result", async () => {
  const { open, reader, start } = setup();
  const store = await open("retry");
  store.saveResult(reader);
  store.close();
  expect(await run(start())).toMatchObject({ jobId: "retry", status: "completed", results: [] });
  const reopened = await open("retry");
  try {
    expect(reopened.sourceCount()).toBe(0);
    expect(reopened.unresolvedSourceIds()).toEqual([]);
  } finally { reopened.close(); }
});

it("waits for skill reconciliation to succeed before retiring a missing source", async () => {
  const { open, reader, start, service } = setup();
  const store = await open("retry");
  store.saveResult(reader);
  store.close();
  vi.spyOn(service, "reconcileAgentSkills").mockRejectedValueOnce(new Error("write failed"));
  const scan = start();
  expect(await run(scan)).toMatchObject({ status: "failed",
    results: [{ sourceId: "codex", conversationErrorCount: 1, errorCount: 2, skills: { reason: "write" } }] });
  expect(await run(scan)).toMatchObject({ jobId: "retry", status: "completed", results: [] });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps the error while the root is inaccessible", async () => {
  const { open, reader, start, codex } = setup();
  const store = await open("retry");
  store.saveResult(reader);
  store.close();
  mkdirSync(codex, { mode: 0 });
  try {
    const retry = await run(start());
    expect(retry).toMatchObject({ status: "failed", results: [{ sourceId: "codex", errorCount: 2 }] });
  } finally { chmodSync(codex, 0o700); }
});

it("rolls back both writes and retires a missing source only once, without touching other sources", async () => {
  const { open, reader, sessionsRoot } = setup();
  let store = await open("retry");
  store.saveResult(reader);
  store.saveResult({ sourceId: "codex", conversationId: "kept", memoryId: "one" });
  store.saveResult({ sourceId: "cursor", conversationId: "scan", error: "unresolved" });
  store.stage({ sourceId: "cursor", conversationId: "pending", messageId: "1", role: "user", content: "Pending",
    createdAt: "2026-12-01T10:00:00Z", workspacePath: null, gitRoot: null, rawMeta: {} });
  store.saveSourceState({ sourceId: "codex", mode: "incremental", phase: "failed", messageCount: 0,
    errorCount: 1, resultCount: 2, error: "failed", updatedAt: "2026-12-01" });
  const db = new Database(store.path);
  try {
    db.exec("CREATE TRIGGER stop_update BEFORE UPDATE ON scan_source_state BEGIN SELECT RAISE(ABORT, 'rollback'); END");
    expect(() => store.retireMissingSource("codex", [sessionsRoot])).toThrow("rollback");
    store.close();
    store = await open("retry");
    expect(store.getSourceState("codex")).toMatchObject({ phase: "failed", errorCount: 1 });
    expect(store.conversationErrorCount("codex")).toBe(1);
    db.exec("DROP TRIGGER stop_update");
    store.retireMissingSource("codex", [sessionsRoot]);
    expect(store.getSourceState("codex")).toMatchObject({ phase: "done", resultCount: 1, errorCount: 0, error: null });
    expect(db.prepare("SELECT active FROM scan_results WHERE item_key='reader'").get()).toEqual({ active: 0 });
    db.exec("CREATE TRIGGER no_repeat BEFORE UPDATE ON scan_source_state BEGIN SELECT RAISE(ABORT, 'repeated'); END");
    store.retireMissingSource("codex", [sessionsRoot]);
    expect(store.unresolvedSourceIds()).toEqual(["cursor"]);
    expect(store.unfinishedSourceIds()).toEqual(["cursor"]);
    expect(store.count("cursor")).toBe(1);
  } finally { db.close(); store.close(); }
});
