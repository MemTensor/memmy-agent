import { afterEach, describe, expect, it } from "vitest";
import { readTurnProvenance } from "../../../src/service/read-model/memory-provenance.js";
import type { RawTurnRecord } from "../../../src/storage/repositories.js";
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
    const exact = read([...eight, eight[0]!, "relative.txt", "/invalid\npath", "/" + "x".repeat(2048)]);
    expect(exact.toolTargetPaths).toEqual(eight);
    expect(exact.toolTargetPathsOmitted).toBeFalsy();
    const overflow = read(["/" + "x".repeat(1595), "/too-long", "/ok"]);
    expect(overflow.toolTargetPaths).toEqual(["/" + "x".repeat(1595), "/ok"]);
    expect(overflow.toolTargetPathsOmitted).toBe(true);
  });

  it.each(["redact", "delete"] as const)("removes omitted target notices and paths after %s", async mode => {
    const { service } = createTestService();
    const namespace = { source: "codex", profileId: "default", userId: "target-limit" };
    const paths = Array.from({ length: 9 }, (_, i) => `/project-${i + 1}/annual.txt`);
    const completed = await service.completeTurn("report", {
      sessionId: service.openSession({ namespace }).sessionId, query: "Inspect the Orchid migration report",
      answer: "The Orchid migration report contains completed checks.",
      toolCalls: paths.map((path, i) => ({ id: String(i), name: "read_file", input: { path } })),
      toolResults: paths.map((_, i) => ({ toolCallId: String(i), output: "checked" }))
    });
    const request = { sessionId: service.openSession({ namespace }).sessionId, query: "Orchid migration report", layers: ["L1" as const] };
    const { injectedContext } = await service.search(request);
    expect(injectedContext.markdown).toContain("/project-8/annual.txt");
    expect(injectedContext.markdown).not.toContain("/project-9/annual.txt");
    expect(injectedContext.markdown.match(/Additional historical targets omitted/g)).toHaveLength(1);
    expect(injectedContext.sections.find(section => section.memoryIds.includes(completed.l1MemoryId))?.content)
      .toContain("Additional historical targets omitted");
    service.redactRawTurn(completed.rawTurnId, { namespace, mode });
    const after = await service.search(request);
    expect(JSON.stringify(after.injectedContext)).not.toMatch(/annual\.txt|Additional historical targets omitted/);
  });

  it("presents the original workspace in detail and recall and removes paths after redaction", async () => {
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

    service.redactRawTurn(completed.rawTurnId, { namespace });
    expect(service.getMemory(completed.l1MemoryId, { namespace }).refs).toMatchObject({
      sourceWorkspace: "", toolTargetPaths: []
    });
    expect((await service.search(request)).injectedContext.markdown).not.toContain("/original/project-A");
  });
});
