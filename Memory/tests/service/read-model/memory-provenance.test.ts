import { afterEach, describe, expect, it, vi } from "vitest";
import { readMemoryProvenance, readTurnProvenance, renderSourceProvenance } from "../../../src/service/read-model/memory-provenance.js";
import type { MemoryRow } from "../../../src/types.js";
import type { RawTurnRecord, SessionRecord } from "../../../src/storage/repositories.js";
import { createMemoryServiceFixture } from "../../fixtures/memory-service-fixture.js";

const { cleanup, createTestService } = createMemoryServiceFixture();
afterEach(cleanup);

describe("stored memory provenance", () => {
  it("keeps valid targets and paired outputs when the session lookup fails", () => {
    const raw: RawTurnRecord = {
      id: "raw-source", sessionId: "session-source", turnId: "turn-source", userId: "owner",
      status: "succeeded", usage: {}, sourceMemoryIds: [], createdAt: "2026-06-01T00:00:00.000Z",
      toolCalls: [
        { id: "file", name: "read_file", input: { path: "/project-A/report.txt", cwd: "./relative" } },
        { id: "recall", name: "mcp_memmy_memory_memmy_memory_search", input: { path: "/recalled-target" } },
        { id: "missing", name: "read_file", input: { path: "shortened/.../file.txt" }, output: "unpaired" }
      ],
      toolResults: [
        { call_id: "recall", output: "old result" },
        { call_id: "other", output: "unrelated result" },
        { call_id: "file", output: "report available" }
      ]
    };
    const runtime = {
      getRawTurn: () => raw,
      getSession: () => { throw new Error("source lookup unavailable"); }
    };
    expect(readTurnProvenance(runtime, raw)).toEqual({
      sourceWorkspace: "", toolTargetPaths: ["/project-A/report.txt"],
      toolResults: [{ callId: "file", callIndex: 0, output: "report available" }]
    });
    expect(readTurnProvenance(runtime, { ...raw, redactedAt: raw.createdAt })).toEqual({
      sourceWorkspace: "", toolTargetPaths: [], toolResults: []
    });
  });

  it("retains the recorded workspace and valid paths when results cannot be paired", () => {
    const session: SessionRecord = {
      id: "session", userId: "owner", source: "codex", profileId: "default", status: "closed",
      openedAt: "", updatedAt: "", workspacePath: "./short", meta: { workspace_uri: "file:///project-A" }
    };
    const runtime = { getSession: () => session, getRawTurn: () => undefined };
    const raw: RawTurnRecord = {
      id: "raw", sessionId: session.id, turnId: "turn", userId: session.userId,
      status: "succeeded", usage: {}, sourceMemoryIds: [], createdAt: "",
      toolCalls: [{ name: "read_file", id: "a", input: { path: "/project-A/report", cwd: 123 } }],
      toolResults: [{ call_id: "a", output: "first" }, { call_id: "a", output: "second" }]
    };
    const expected = { sourceWorkspace: "file:///project-A", toolTargetPaths: ["/project-A/report"], toolResults: [] };
    expect(readTurnProvenance(runtime, raw)).toEqual(expected);
    expect(readTurnProvenance(runtime, { ...raw, toolResults: null as unknown as unknown[] })).toEqual(expected);
    session.meta.workspace_uri = "not a URI";
    const empty = readTurnProvenance(runtime, { ...raw, toolCalls: [], toolResults: [] });
    expect(empty).toEqual({ sourceWorkspace: "", toolTargetPaths: [], toolResults: [] });
    expect(renderSourceProvenance(empty)).toBe("");
  });

  it("uses stored trace paths only when the trace has no raw turn reference", () => {
    const memory: MemoryRow = {
      id: "trace", memoryLayer: "L1", userId: "owner", sessionId: "session", info: {}, tags: [],
      timeline: "", memoryType: "LongTermMemory", status: "activated", visibility: "private",
      memoryValue: "saved summary", version: 1, createdAt: "", updatedAt: "",
      properties: { internal_info: { memory_layer: "L1", trace: {
        tool_calls: [{ name: "read_file", input: { file_path: "/project-A/report" }, output: "not paired" }]
      } } }
    };
    const runtime = { getRawTurn: () => { throw new Error("unavailable"); } };
    expect(readMemoryProvenance(runtime, memory)).toEqual({
      sourceWorkspace: "", toolTargetPaths: ["/project-A/report"], toolResults: []
    });
    memory.properties.internal_info.source_raw_turn_id = "raw";
    expect(readMemoryProvenance(runtime, memory)).toEqual({ sourceWorkspace: "", toolTargetPaths: [], toolResults: [] });
    const raw: RawTurnRecord = {
      id: "raw", sessionId: "session", userId: "owner", turnId: "t", createdAt: "",
      status: "succeeded", usage: {}, sourceMemoryIds: [],
      toolCalls: [{ name: "read_file", input: { path: "/restricted/report" } }], toolResults: ["restricted data"]
    };
    expect(readMemoryProvenance({ getRawTurn: () => raw }, memory, () => false))
      .toEqual({ sourceWorkspace: "", toolTargetPaths: [], toolResults: [] });
  });

  it("counts only distinct valid targets and keeps later paths that still fit", () => {
    const read = (paths: string[]) => {
      const raw: RawTurnRecord = {
        id: "raw", sessionId: "session", turnId: "turn", userId: "owner",
        status: "succeeded", usage: {}, sourceMemoryIds: [], createdAt: "2026-06-01T00:00:00.000Z",
        toolCalls: [
          ...paths.map(path => ({ name: "read_file", input: { path } })),
          { name: "memmy_memory_get", input: { path: "/recalled" } }
        ],
        toolResults: []
      };
      return readTurnProvenance({ getRawTurn: () => raw }, raw);
    };
    const eight = Array.from({ length: 8 }, (_, index) => "/" + String(index).repeat(199));
    const exact = read([...eight, eight[0]!, "relative.txt", "/" + "x".repeat(2048)]);
    expect(exact.toolTargetPaths).toEqual(eight);
    expect(exact.toolTargetPathsOmitted).toBeFalsy();
    const overflow = read(["/" + "x".repeat(1595), "/too-long", "/ok"]);
    expect(overflow.toolTargetPaths).toEqual(["/" + "x".repeat(1595), "/ok"]);
    expect(overflow.toolTargetPathsOmitted).toBe(true);
  });

  it("uses the recorded session across historical local owner IDs but rejects another session", async () => {
    const { service, db } = createTestService();
    const namespace = { source: "codex", profileId: "default", userId: "reader" };
    const original = service.openSession({ namespace, workspacePath: "/historical" });
    const current = service.openSession({ namespace, workspacePath: "/current" });
    const turn = await service.completeTurn("historical-uid", {
      sessionId: original.sessionId, query: "Inspect the Orchid report", answer: "Orchid report complete",
      toolCalls: [{ name: "read_file", input: { path: "/historical/report" } }]
    });
    db.db.prepare("UPDATE raw_turns SET user_id = 'historical' WHERE id = ?").run(turn.rawTurnId);
    const expected = { sourceWorkspace: "/historical", toolTargetPaths: ["/historical/report"] };
    expect(service.getMemory(turn.l1MemoryId, { namespace }).refs).toMatchObject(expected);
    expect(service.getPanelMemory(turn.l1MemoryId, { namespace }).refs).toMatchObject(expected);
    const request = { sessionId: current.sessionId, query: "Orchid report", layers: ["L1" as const] };
    const recalled = await service.search(request);
    expect(recalled.injectedContext.markdown).toContain('[path1]: "/historical"');
    expect(recalled.injectedContext.markdown).toContain('[path2]: "/historical/report"');
    db.db.prepare("UPDATE raw_turns SET session_id = ? WHERE id = ?").run(current.sessionId, turn.rawTurnId);
    expect(service.getMemory(turn.l1MemoryId, { namespace }).refs).toMatchObject({
      sourceWorkspace: "", toolTargetPaths: [], rawTurn: undefined
    });
  });

  it("checks cloud access to the memory and its source before injecting stored paths", async () => {
    const { service } = createTestService({ mode: "cloud" });
    const namespace = { source: "codex", profileId: "default", userId: "reader" };
    const original = service.openSession({ namespace, workspacePath: "/restricted" });
    const turn = await service.completeTurn("cloud-source", {
      sessionId: original.sessionId, query: "Inspect the Orchid report", answer: "Orchid report complete",
      toolCalls: [{ name: "read_file", input: { path: "/restricted/report" } }]
    });
    const request = { namespace, query: "Orchid report", layers: ["L1" as const] };
    const access = service["nonlocalReadAccess"](namespace);
    vi.spyOn(service["retrieval"]["deps"], "nonlocalReadAccess").mockReturnValue(access);
    const raw = vi.spyOn(access, "rawTurn").mockImplementation(() => { throw new Error("access lookup failed"); });
    const denied = await service.search(request);
    expect(denied.sourceMemoryIds).toContain(turn.l1MemoryId);
    expect(raw).toHaveBeenCalled();
    expect(denied.injectedContext.markdown).not.toContain("/restricted");
    raw.mockRestore();
    expect((await service.search(request)).injectedContext.markdown).toContain("/restricted/report");
    vi.spyOn(access, "memory").mockReturnValue(false);
    expect((await service.search(request)).injectedContext.markdown).not.toContain("/restricted");
  });

  it.each(["redact", "delete"] as const)("limits span details and hides span and info-only sources on lookup failure or %s", async mode => {
    const { service } = createTestService();
    const namespace = { source: "codex", profileId: "default", userId: "reader" };
    const session = service.openSession({ namespace, workspacePath: "/recorded" });
    const turn = await service.completeTurn("old-source", {
      sessionId: session.sessionId, query: "Check both files", answer: "Both files checked",
      toolCalls: ["first", "second"].map(id => ({ id, name: "read_file", input: { path: "/recorded/" + id } }))
    });
    const { runtime, memories } = service["repos"];
    const base = memories.getForDisplay(turn.l1MemoryId)!;
    const span = memories.insert({ ...base, id: "span_source", info: {}, properties: { internal_info: {
      memory_layer: "L1", memory_kind: "span", span: { raw_turn_id: turn.rawTurnId, tool_call_start: 1, tool_call_end: 1 }
    } } });
    const legacy = memories.insert({ ...base, id: "trace_legacy", info: { raw_turn_id: turn.rawTurnId },
      properties: { internal_info: { memory_layer: "L1", memory_kind: "trace", trace: {
        tool_calls: [{ name: "read_file", input: { path: "/stale" } }]
      } } }
    });
    const detail = () => service.getMemory(span.id, { namespace });
    expect(detail().refs).toMatchObject({ sourceWorkspace: "/recorded", toolTargetPaths: ["/recorded/second"] });
    expect(detail().item.metadata.spanDetail).toMatchObject({ toolCalls: [{ id: "second" }] });
    expect(service.getMemory(legacy.id, { namespace }).refs).toMatchObject({
      sourceWorkspace: "/recorded", toolTargetPaths: ["/recorded/first", "/recorded/second"]
    });
    const hidden = { sourceWorkspace: "", toolTargetPaths: [] };
    const lookup = vi.spyOn(runtime, "getRawTurn").mockImplementation(() => { throw new Error("source unavailable"); });
    expect(detail().refs).toMatchObject(hidden);
    expect(detail().item.metadata.spanDetail).toMatchObject({ toolCalls: [] });
    expect(service.getMemory(legacy.id, { namespace }).refs).toMatchObject(hidden);
    expect(service.getMemory(turn.l1MemoryId, { namespace }, false).refs).toMatchObject(hidden);
    lookup.mockRestore();
    service.redactRawTurn(turn.rawTurnId, { namespace, mode });
    expect(detail().refs).toMatchObject(hidden);
    expect(detail().item.metadata.spanDetail).toMatchObject({ toolCalls: [] });
    expect(service.getMemory(legacy.id, { namespace }).refs).toMatchObject(hidden);
  });

  it.each(["redact", "delete"] as const)("shows recorded paths across workspaces until %s", async mode => {
    const { service } = createTestService();
    const namespace = { source: "codex", profileId: "default", userId: "provenance-reader" };
    const original = service.openSession({ namespace, workspacePath: "/original/project-A" });
    const current = service.openSession({ namespace, workspacePath: "/current/project-B" });
    const completed = await service.completeTurn("original-report", {
      sessionId: original.sessionId, query: "Inspect the Orchid migration report",
      answer: "The Orchid migration report contains three completed checks.",
      toolCalls: [{ id: "read", name: "read_file", input: { path: "/original/project-A/report.txt" } }],
      toolResults: [{ toolCallId: "read", output: "three completed checks" }]
    });
    expect(service.getMemory(completed.l1MemoryId, { namespace }).refs).toMatchObject({
      sourceWorkspace: "/original/project-A", toolTargetPaths: ["/original/project-A/report.txt"]
    });

    const request = { sessionId: current.sessionId, query: "Orchid migration report", layers: ["L1" as const] };
    const recalled = await service.search(request);
    expect(recalled.sourceMemoryIds).toContain(completed.l1MemoryId);
    expect(recalled.injectedContext.markdown).toContain('[path1]: "/original/project-A"');
    expect(recalled.injectedContext.markdown).toContain('[path2]: "/original/project-A/report.txt"');
    expect(recalled.injectedContext.markdown).toContain("Source workspace: [path1]");
    expect(recalled.injectedContext.markdown).toContain("Historical tool targets: [path2]");
    expect(recalled.injectedContext.markdown).not.toContain("Additional historical targets omitted");
    expect(recalled.injectedContext.markdown).not.toContain("/current/project-B");

    service.redactRawTurn(completed.rawTurnId, { namespace, mode });
    expect(service.getMemory(completed.l1MemoryId, { namespace }).refs).toMatchObject({
      sourceWorkspace: "", toolTargetPaths: []
    });
    expect((await service.search(request)).injectedContext.markdown).not.toContain("/original/project-A");
  });
});
