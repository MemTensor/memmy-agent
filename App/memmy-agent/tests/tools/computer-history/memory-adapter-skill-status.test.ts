import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { HistoryMemoryAdapter } from "../../../src/tools/computer-history/memory-adapter.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const ids = ["first-10min-summary", "second-10min-summary"];
const revision = "2026-10-13T03:50:00.000Z";
const group = { id: "group", revision, sourceRecordIds: ids,
  actions: ids.flatMap((sourceRecordId) => [
    { sourceRecordId, text: "Edit the release note" }, { sourceRecordId, text: "Save the release note" },
  ]) };
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "history-skill-status-"));
  roots.push(root);
  return { root, historyDirectory: root, userId: () => "fixture-user",
    listEvidence: () => ids.map((id) => ({ id, title: "Release notes", content: "Edited release notes",
      revision, startedAt: revision, endedAt: revision, applications: [] })),
    post: async (payload: { sourceRecordId: string }) => ({ id: `memory-${payload.sourceRecordId}` }),
  };
}
function mockService(response: () => Response) {
  vi.stubEnv("MEMMY_MEMORY_URL", "http://127.0.0.1:18960");
  vi.stubEnv("MEMMY_MEMORY_TOKEN", "fixture-token");
  return vi.stubGlobal("fetch", vi.fn(async () => response()));
}

test("HTTP pending retains the Skill group through restart and expired raw events", async () => {
  const input = fixture();
  let enabled = false;
  let ready = false;
  const linked: string[] = [];
  let successfulCalls = 0;
  mockService(() => {
    if (!ready) return Response.json({ status: "pending", reason: "source_memory_processing" });
    successfulCalls++;
    return Response.json({ status: "active", id: "skill-recovered" });
  });
  const first = new HistoryMemoryAdapter({ ...input, enabled: () => enabled, listSkillGroups: () => [group] });
  enabled = true;
  await first.flushNow();
  expect(first.status()).toMatchObject({ error: null, skillError: null });
  const waiting = JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8"));
  expect(waiting.pendingSkillGroups.group).toEqual(group);
  expect(waiting.skillGroups).toEqual({});
  await first.close();

  ready = true;
  const resumed = new HistoryMemoryAdapter({ ...input, enabled: () => enabled, listSkillGroups: () => [],
    onSkillCandidate: (_group, id) => { if (id) linked.push(id); } });
  await resumed.flushNow();
  await resumed.flushNow();
  expect(linked).toEqual(["skill-recovered"]);
  expect(successfulCalls).toBe(1);
  expect(JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8")).pendingSkillGroups).toEqual({});
  await resumed.close();
});

test.each([
  "source meaningful memory requires retry",
  "source summary model is not configured",
  "evolution model is not configured",
  "Skill evolution is disabled",
  "source meaningful memory is still processing or requires retry",
])("keeps actionable service failure visible: %s", async (message) => {
  const input = fixture();
  let enabled = false;
  mockService(() => Response.json({ error: { code: "conflict", message } }, { status: 409 }));
  const adapter = new HistoryMemoryAdapter({ ...input, enabled: () => enabled, listSkillGroups: () => [group] });
  enabled = true;
  await adapter.flushNow();
  await adapter.flushNow();
  expect(fetch).toHaveBeenCalledOnce();
  expect(adapter.status()).toMatchObject({ error: null,
    skillError: `local Memory Skill suggestion failed (409): ${message}` });
  expect(JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8")).pendingSkillGroups.group).toEqual(group);
  await adapter.close();
});

test.each([409, 500])("keeps unknown HTTP %s failures without exposing upstream content", async (status) => {
  const input = fixture();
  let enabled = false;
  mockService(() => Response.json({ error: { code: "conflict", message: "PRIVATE_SOURCE_SENTINEL" } }, { status }));
  const adapter = new HistoryMemoryAdapter({ ...input, enabled: () => enabled, listSkillGroups: () => [group] });
  enabled = true;
  await adapter.flushNow();
  await adapter.flushNow();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(adapter.status().skillError).toBe(`local Memory Skill suggestion failed (${status})`);
  await adapter.close();
});

test("one pending group does not clear another group's actual failure", async () => {
  const input = fixture();
  let enabled = false;
  const adapter = new HistoryMemoryAdapter({ ...input, enabled: () => enabled,
    listSkillGroups: () => [group, { ...group, id: "failed-group" }],
    suggest: async (payload) => {
      if (payload.groupId === "group") return { status: "pending" };
      throw new Error("model unavailable");
    } });
  enabled = true;
  await adapter.flushNow();
  expect(adapter.status().skillError).toBe("model unavailable");
  enabled = false;
  adapter.revokeAll();
  await adapter.flushNow();
  expect(JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8")).pendingSkillGroups).toEqual({});
  await adapter.close();
});

test("failed source suggestions wait durably across refreshes and restart, then recover after source retry", async () => {
  const input = fixture();
  let enabled = false;
  let now = Date.parse(revision);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const message = "local Memory Skill suggestion failed (409): source meaningful memory requires retry";
  let recovered = false;
  const suggest = vi.fn(async () => {
    if (!recovered) throw new Error(message);
    return { status: "active" as const, id: "skill-after-source-retry" };
  });
  const first = new HistoryMemoryAdapter({ ...input, enabled: () => enabled, listSkillGroups: () => [group], suggest });
  enabled = true;
  await first.flushNow();
  await first.flushNow();
  const initial = JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8"));
  expect(initial.skillRetries.group.nextAttemptAt - now).toBe(60_000);
  now += 20_000;
  await first.flushNow();
  expect(suggest).toHaveBeenCalledTimes(1);
  expect(first.status().skillError).toBe(message);
  await first.close();

  const resumed = new HistoryMemoryAdapter({ ...input, enabled: () => enabled, listSkillGroups: () => [], suggest });
  await resumed.flushNow();
  expect(suggest).toHaveBeenCalledTimes(1);
  expect(resumed.status().skillError).toBe(message);
  // The Memory status API cannot expose a manual extraction retry. Probe with
  // bounded backoff rather than either flooding 409s or abandoning the group.
  for (const wait of [60_000, 120_000, 240_000, 480_000, 600_000]) {
    const state = JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8"));
    now = state.skillRetries.group.nextAttemptAt - 1;
    const calls = suggest.mock.calls.length;
    await resumed.flushNow();
    expect(suggest).toHaveBeenCalledTimes(calls);
    now += 1;
    await resumed.flushNow();
    expect(suggest).toHaveBeenCalledTimes(calls + 1);
    const next = JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8"));
    expect(next.skillRetries.group.nextAttemptAt - now).toBe(Math.min(wait * 2, 600_000));
  }
  recovered = true;
  const waiting = JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8"));
  now = waiting.skillRetries.group.nextAttemptAt;
  await resumed.flushNow();
  expect(resumed.status().skillError).toBeNull();
  const completed = JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8"));
  expect(completed.skillGroups.group.skillId).toBe("skill-after-source-retry");
  expect(completed.pendingSkillGroups).toEqual({});
  expect(completed.skillRetries).toEqual({});
  await resumed.close();
});

test("new source revisions retry immediately while unrelated groups and revocation remain independent", async () => {
  const input = fixture();
  let enabled = false;
  let sourceRevision = revision;
  let sourceRecovered = false;
  const suggest = vi.fn(async ({ groupId }: { groupId: string }) => {
    if (groupId === group.id && !sourceRecovered) {
      throw new Error("local Memory Skill suggestion failed (409): source meaningful memory requires retry");
    }
    return { status: "active" as const, id: `skill-${groupId}` };
  });
  const adapter = new HistoryMemoryAdapter({ ...input, enabled: () => enabled,
    listEvidence: () => input.listEvidence().map((entry) => ({ ...entry, revision: sourceRevision })),
    listSkillGroups: () => [group, { ...group, id: "independent-group" }], suggest });
  enabled = true;
  await adapter.flushNow();
  await adapter.flushNow();
  expect(suggest.mock.calls.map(([payload]) => payload.groupId)).toEqual([group.id, "independent-group"]);
  sourceRevision = "2026-10-13T04:00:00.000Z";
  sourceRecovered = true;
  await adapter.flushNow();
  expect(suggest.mock.calls.map(([payload]) => payload.groupId)).toEqual([group.id, "independent-group", group.id]);
  expect(adapter.status().skillError).toBeNull();
  enabled = false;
  adapter.revokeAll();
  await adapter.flushNow();
  const revoked = JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8"));
  expect(revoked.skillRetries).toEqual({});
  expect(revoked.pendingSkillGroups).toEqual({});
  await adapter.close();
});

test("a future persisted wait cannot postpone source recovery beyond ten minutes", async () => {
  const input = fixture();
  let now = Date.parse(revision);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  writeFileSync(path.join(input.root, "memory-sync-state.json"), JSON.stringify({
    synced: Object.fromEntries(ids.map((id) => [id, revision])), deleted: {},
    memoryIds: Object.fromEntries(ids.map((id) => [id, `memory-${id}`])),
    pendingSkillGroups: { group }, skillRetries: { group: {
      revision, sourceRevisions: JSON.stringify(ids.map((id) => [id, revision])), attempts: 5,
      nextAttemptAt: now + 365 * 24 * 60 * 60_000,
      error: "local Memory Skill suggestion failed (409): source meaningful memory requires retry",
    } },
  }));
  const suggest = vi.fn(async () => ({ status: "active" as const, id: "recovered" }));
  const adapter = new HistoryMemoryAdapter({ ...input, enabled: () => true, listSkillGroups: () => [], suggest });
  await adapter.flushNow();
  expect(suggest).not.toHaveBeenCalled();
  now += 600_000;
  await adapter.flushNow();
  expect(suggest).toHaveBeenCalledOnce();
  expect(adapter.status().skillError).toBeNull();
  await adapter.close();
});

test("a new group revision bypasses the wait and a pending result clears only the retry", async () => {
  const input = fixture();
  let enabled = false;
  let current = group;
  const suggest = vi.fn(async () => ({ status: "pending" as const }))
    .mockRejectedValueOnce(new Error("local Memory Skill suggestion failed (409): Skill evolution is disabled"));
  const adapter = new HistoryMemoryAdapter({ ...input, enabled: () => enabled, listSkillGroups: () => [current], suggest });
  enabled = true;
  await adapter.flushNow();
  current = { ...group, revision: "2026-10-13T04:00:00.000Z" };
  await adapter.flushNow();
  expect(suggest).toHaveBeenCalledTimes(2);
  const waiting = JSON.parse(readFileSync(path.join(input.root, "memory-sync-state.json"), "utf8"));
  expect(waiting.pendingSkillGroups.group).toEqual(current);
  expect(waiting.skillRetries).toEqual({});
  await adapter.flushNow();
  expect(suggest).toHaveBeenCalledTimes(3);
  await adapter.close();
});

test.each(["pending", "active", "candidate", "skipped"] as const)(
  "a late %s response after pausing sync clears only the previous Skill backoff", async (status) => {
    const input = fixture();
    const file = path.join(input.root, "memory-sync-state.json");
    const previous = { revision: "old", skillId: "prior-skill", sourceRecordIds: ids };
    writeFileSync(file, JSON.stringify({ synced: {}, deleted: {}, skillGroups: { group: previous } }));
    const state = () => JSON.parse(readFileSync(file, "utf8"));
    let enabled = false;
    let now = Date.parse(revision);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let pauseDuringSuggestion = false;
    const suggest = vi.fn(async () => {
      if (!pauseDuringSuggestion) {
        throw new Error("local Memory Skill suggestion failed (409): source meaningful memory requires retry");
      }
      enabled = false;
      return { status, ...(status === "active" || status === "candidate" ? { id: "new-skill" } : {}) };
    });
    const linked = vi.fn();
    const adapter = new HistoryMemoryAdapter({ ...input, enabled: () => enabled,
      listSkillGroups: () => [group], suggest, onSkillCandidate: linked });
    try {
      enabled = true;
      for (const [index, minutes] of [1, 2, 4, 8].entries()) {
        await adapter.flushNow();
        now += minutes * 60_000;
        expect(state().skillRetries.group).toMatchObject({ attempts: index + 1, nextAttemptAt: now });
      }

      // Pausing without a response must preserve the retry, even once it is due.
      const retry = state().skillRetries.group;
      enabled = false;
      await adapter.flushNow();
      expect(suggest).toHaveBeenCalledTimes(4);
      expect(state().skillRetries.group).toEqual(retry);

      enabled = true;
      pauseDuringSuggestion = true;
      await adapter.flushNow();
      expect(suggest).toHaveBeenCalledTimes(5);
      const paused = state();
      expect(paused.pendingSkillGroups.group).toEqual(group);
      expect(paused.skillGroups.group).toEqual(previous);
      expect(linked).not.toHaveBeenCalled();
      expect(paused.skillRetries.group).toBeUndefined();

      enabled = true;
      pauseDuringSuggestion = false;
      await adapter.flushNow();
      expect(suggest).toHaveBeenCalledTimes(6);
      expect(state().skillRetries.group).toMatchObject({ attempts: 1, nextAttemptAt: now + 60_000 });
    } finally {
      await adapter.close();
    }
  });
