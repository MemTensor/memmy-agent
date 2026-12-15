import { afterEach, describe, expect, it } from "vitest";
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
