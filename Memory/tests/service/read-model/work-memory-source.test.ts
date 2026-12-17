import { afterEach, describe, expect, it } from "vitest";
import { panelSourceDistribution, panelSourceForMemory } from "../../../src/service/read-model/panel.js";
import { Repositories } from "../../../src/storage/repositories.js";
import type { MemoryRow } from "../../../src/types.js";
import { createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";

const { cleanup, createTestService } = createMemoryServiceFixture();
afterEach(cleanup);

function workMemory(id: string, sessionId?: string, overrides: Partial<MemoryRow> = {}): MemoryRow {
  const at = "2026-11-06T12:11:46.000Z";
  return {
    id, sessionId, userId: "local-user", timeline: at, memoryType: "LongTermMemory",
    status: "activated", visibility: "private", memoryLayer: "L1", tags: ["work_memory"],
    memoryValue: `补单要求 ${id}：必须核对客户原始消息。`, info: {},
    properties: { internal_info: { memory_layer: "L1", memory_kind: "work_memory",
      work_topic: `补单要求 ${id}`, requirement: "必须核对客户原始消息。", reason: "确保数量准确。" } },
    createdAt: at, updatedAt: at, version: 1, ...overrides
  };
}

describe("legacy Work Memory source compatibility", () => {
  it("recovers the owning session source consistently in lists, details and statistics without rewriting records", () => {
    const { db, service } = createTestService();
    const repos = new Repositories(db.db);
    const sources = ["memmy", "codex", "manual_team"];
    const memories = sources.map((source, index) => {
      const session = service.openSession({ namespace: { source, profileId: "default", userId: "local-user" } });
      return repos.memories.insert(workMemory(`memory_legacy_${index}`, session.sessionId));
    });
    const before = db.db.prepare("SELECT * FROM memories ORDER BY id").all();

    expect(Object.fromEntries(service.panelItems({ layer: "L1" }).items.map((item) => [item.id, item.metadata?.source])))
      .toEqual(Object.fromEntries(memories.map((memory, index) => [memory.id, sources[index]])));
    for (const [index, memory] of memories.entries()) {
      expect(service.getMemory(memory.id).item.metadata.source).toBe(sources[index]);
      expect(service.panelItems({ layer: "L1", sourceAgent: sources[index] }).items.map((item) => item.id)).toEqual([memory.id]);
    }
    expect(Object.fromEntries(service.panelOverviewSummary().sourceDistribution.map((item) => [item.source, item.count])))
      .toEqual({ memmy: 1, codex: 1, manual_team: 1 });
    expect(db.db.prepare("SELECT * FROM memories ORDER BY id").all()).toEqual(before);
  });

  it("keeps an internal-looking session Agent in Other across browse, search and statistics", async () => {
    const { db, service } = createTestService();
    const repos = new Repositories(db.db);
    const session = service.openSession({ namespace: { source: "memory-agent", profileId: "default", userId: "local-user" } });
    const memory = repos.memories.insert(workMemory("legacy_custom", session.sessionId));
    expect(service.getMemory(memory.id).item.metadata.source).toBe("memory-agent");
    for (const q of [undefined, "补单"]) {
      const other = { layer: "L1" as const, excludedSourceAgents: ["memmy-agent", "codex", "cursor", "claude_code"], q };
      const memmy = { layer: "L1" as const, sourceAgent: "memmy-agent", q };
      expect(service.panelItems(other).items.map(item => item.id)).toEqual([memory.id]);
      expect(service.panelItems(memmy).total).toBe(0);
      const browse = await service.browsePanel({ op: "create", filter: other }, {});
      expect("items" in browse && browse.items).toMatchObject([{ id: memory.id, metadata: { source: "memory-agent" } }]);
      const excluded = await service.browsePanel({ op: "create", filter: memmy }, {});
      expect("items" in excluded && excluded.items).toEqual([]);
    }
    const expected = [{ source: "memory-agent", count: 1, percentage: 100 }];
    expect(service.panelOverviewSummary().sourceDistribution).toEqual(expected);
    expect(panelSourceDistribution(repos.memories.listStats())).toEqual(expected);
  });

  it("leaves the existing internal-source grouping of ordinary traces unchanged", () => {
    const { db, service } = createTestService();
    const trace = workMemory("ordinary", undefined, { agentId: "memory-agent" });
    trace.properties.internal_info.memory_kind = "trace";
    new Repositories(db.db).memories.insert(trace);
    expect(service.panelOverviewSummary().sourceDistribution).toEqual([{ source: "memmy", count: 1, percentage: 100 }]);
  });

  it("preserves explicit provenance and existing host identifiers before falling back to the session", () => {
    const { db, service } = createTestService();
    const repos = new Repositories(db.db);
    const session = service.openSession({ namespace: { source: "opencode", profileId: "default", userId: "local-user" } });
    const fixtures = [
      { memory: workMemory("memory_explicit", session.sessionId, { info: { source: "cursor" }, agentId: "codex" }), source: "cursor" },
      { memory: workMemory("memory_internal", session.sessionId), source: "codex" },
      { memory: workMemory("memory_agent", session.sessionId, { agentId: "claude-code" }), source: "claude-code" },
      { memory: workMemory("memory_app", session.sessionId, { appId: "hermes" }), source: "hermes" },
      { memory: workMemory("memory_host", "codex-legacy"), source: "codex" },
      { memory: workMemory("memory_worker", session.sessionId, { info: { source: "worker.work_memory_extract" } }), source: "opencode" },
      { memory: workMemory("memory_unknown_explicit", session.sessionId, { info: { source: "unknown" } }), source: "unknown" },
      { memory: workMemory("memory_worker_no_session", undefined, { info: { source: "worker.work_memory_extract" } }), source: "memmy" },
    ];
    fixtures[1]!.memory.properties.internal_info.source = "codex";
    for (const { memory } of fixtures) repos.memories.insert(memory);

    const listed = service.panelItems({ layer: "L1" }).items;
    expect(Object.fromEntries(listed.map((item) => [item.id, item.metadata?.source])))
      .toEqual(Object.fromEntries(fixtures.map(({ memory, source }) => [memory.id, source])));
    for (const { memory, source } of fixtures) {
      expect(service.getMemory(memory.id).item.metadata.source).toBe(source);
      expect(service.panelItems({ layer: "L1", sourceAgent: source }).items.map((item) => item.id)).toContain(memory.id);
    }
    for (const source of ["cursor", "codex", "claude-code", "hermes", "unknown"]) {
      expect(service.panelItems({ layer: "L1", sourceAgent: source }).items.map((item) => item.id).sort())
        .toEqual(fixtures.filter((fixture) => fixture.source === source).map((fixture) => fixture.memory.id).sort());
    }
    expect(Object.fromEntries(service.panelOverviewSummary().sourceDistribution.map((item) => [item.source, item.count])))
      .toEqual({ cursor: 1, codex: 2, "claude-code": 1, hermes: 1, opencode: 1, unknown: 1, memmy: 1 });
  });

  it("does not infer a default or borrow another user's session source", () => {
    const { db, service } = createTestService();
    const repos = new Repositories(db.db);
    const other = service.openSession({ namespace: { source: "memmy", profileId: "default", userId: "other-user" } });
    const own = service.openSession({ namespace: { source: "cursor", profileId: "default", userId: "local-user" } });
    // New sessions share the device owner. Simulate an actual legacy row with a different owner.
    db.db.prepare("UPDATE sessions SET user_id = ? WHERE id = ?").run("other-user", other.sessionId);
    const fixtures = [workMemory("memory_wrong_user", other.sessionId), workMemory("memory_no_session"), workMemory("memory_missing_session", "session_missing")];
    for (const memory of fixtures) repos.memories.insert(memory);
    const trace = workMemory("trace_not_work", own.sessionId);
    trace.properties.internal_info.memory_kind = "trace";
    repos.memories.insert(trace);

    expect(service.panelItems({ layer: "L1" }).items.every((item) => item.metadata?.source === "unknown")).toBe(true);
    expect(service.panelItems({ layer: "L1", sourceAgent: "memmy-agent" }).total).toBe(0);
    expect(service.panelItems({ layer: "L1", sourceAgent: "cursor" }).total).toBe(0);
    expect(service.panelItems({ layer: "L1", excludedSourceAgents: ["memmy-agent", "cursor"] }).total).toBe(4);
    for (const q of [undefined, "补单"]) {
      const unknown = service.panelItems({ layer: "L1", sourceAgent: "unknown", q, limit: 1 });
      // Memmy already includes ordinary traces without a source in this filter.
      expect(unknown).toMatchObject({ total: 4, totalPages: 4, hasNext: true });
      expect(unknown.items.every((item) => item.metadata?.source === "unknown")).toBe(true);
      expect(service.panelItems({ layer: "L1", excludedSourceAgents: ["unknown"], q }).items.map((item) => item.id))
        .toEqual([]);
    }
    for (const memory of fixtures) expect(service.getMemory(memory.id).item.metadata.source).toBe("unknown");
    expect(service.panelOverviewSummary().sourceDistribution).toEqual([{ source: "unknown", count: 4, percentage: 100 }]);
    expect(panelSourceForMemory(fixtures[0]!, { id: other.sessionId, userId: "other-user", source: "memmy" })).toBe("unknown");
    expect(panelSourceForMemory(fixtures[0]!, { id: own.sessionId, userId: "local-user", source: "cursor" })).toBe("unknown");
  });

  it("normalizes derived source labels consistently at every Work Memory fallback level", () => {
    const { db, service } = createTestService();
    const repos = new Repositories(db.db);
    const session = service.openSession({ namespace: { source: "manual-team", profileId: "default", userId: "local-user" } });
    const fixtures = [
      workMemory("memory_manual_info", undefined, { info: { source: "manual-team" } }),
      workMemory("memory_manual_internal"),
      workMemory("memory_manual_agent", undefined, { agentId: "manual-team" }),
      workMemory("memory_manual_app", undefined, { appId: "manual-team" }),
      workMemory("memory_manual_session", session.sessionId),
    ];
    fixtures[1]!.properties.internal_info.source = "manual-team";
    for (const memory of fixtures) repos.memories.insert(memory);
    expect(service.panelItems({ layer: "L1" }).items.every((item) => item.metadata?.source === "manual")).toBe(true);
    for (const memory of fixtures) expect(service.getMemory(memory.id).item.metadata.source).toBe("manual");
    for (const q of [undefined, "补单"]) {
      expect(service.panelItems({ layer: "L1", sourceAgent: "manual", q, limit: 2 }))
        .toMatchObject({ total: 5, totalPages: 3, hasNext: true });
      expect(service.panelItems({ layer: "L1", excludedSourceAgents: ["manual"], q }).total).toBe(0);
    }
    expect(service.panelOverviewSummary().sourceDistribution).toEqual([{ source: "manual", count: 5, percentage: 100 }]);
  });

  it("filters recovered and explicit sources before search counts, pagination and exclusions", () => {
    const { db, service } = createTestService();
    const repos = new Repositories(db.db);
    const sessions = ["memmy", "cursor"].map((source) => service.openSession({ namespace: { source, profileId: "default", userId: "local-user" } }));
    const memmy = Array.from({ length: 5 }, (_, index) => workMemory(`memory_memmy_${index}`, sessions[0]!.sessionId));
    const cursor = Array.from({ length: 3 }, (_, index) => workMemory(`memory_cursor_${index}`, sessions[1]!.sessionId));
    const unknown = [workMemory("memory_unattributed_1"), workMemory("memory_unattributed_2")];
    for (const memory of [...memmy, ...cursor, ...unknown]) repos.memories.insert(memory);

    for (const q of [undefined, "补单"]) {
      const pages = [1, 2, 3].map((page) => service.panelItems({ layer: "L1", sourceAgent: "memmy-agent", q, limit: 2, page }));
      expect(pages.map(({ total, totalPages }) => ({ total, totalPages })))
        .toEqual(Array.from({ length: 3 }, () => ({ total: 5, totalPages: 3 })));
      expect(pages.flatMap(({ items }) => items.map((item) => item.id)).sort()).toEqual(memmy.map((memory) => memory.id).sort());
      const others = service.panelItems({ layer: "L1", excludedSourceAgents: ["memmy-agent"], q, limit: 2 });
      expect(others).toMatchObject({ total: 5, totalPages: 3, hasNext: true });
      expect(others.items.every((item) => item.metadata?.source !== "memmy")).toBe(true);
      expect(service.panelItems({ layer: "L1", sourceAgent: "cursor", q, limit: 2 })).toMatchObject({ total: 3, totalPages: 2 });
    }
  });
});
