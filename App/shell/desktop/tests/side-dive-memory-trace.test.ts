import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryTrace, publicRow } from "../src/main/side-dive/memory-trace.js";
import { RealtimeMemory, type RecallEvent } from "../src/main/side-dive/realtime-memory.js";

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("SideDive memory diagnostics", () => {
  it("logs a lookup and the actual send separately without logging references, credentials or raw call IDs", async () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-test-"));
    roots.push(root);
    const trace = new MemoryTrace(root, "session");
    const signal = new AbortController().signal;
    const lookup = new RealtimeMemory({
      lifetime: signal, trace: event => trace.record(event),
      async recall(_q, _s, report) {
        report?.({ local: 3, dim: 384, queryMs: 4, error: "forbidden", fallback: "invalid response with content",
          hit1Id: "trace_example", hit1Source: "codex", hit1CreatedAt: "2026-12-24T00:00:00.000Z",
          hit1Start: 350, hit1End: 367, hit1Length: 512 });
        return ["private reference"];
      },
    }, signal);
    let release!: () => void;
    const send = new Promise<void>(resolve => { release = resolve; });
    const work = lookup.lookup("兰亭 周报", () => send, "sensitive-id");
    await vi.waitFor(() => expect(trace.view.events.at(-1)?.stage).toBe("retrieved"));
    expect(trace.view.events.at(-1)?.references).toEqual(["private reference"]);
    expect(JSON.stringify(trace.view.events.map(publicRow))).not.toContain("private reference");
    expect(JSON.stringify(trace.view.events)).not.toContain("trace_example");
    release();
    await work;
    expect(trace.view.events.at(-1)?.stage).toBe("sent");
    trace.record({ stage: "lookup", query: "password = supersecret" });
    trace.record({ stage: "invalidated" });
    expect(trace.view.events.map(e => e.stage)).toEqual(["invalidated"]);
    trace.close();
    const path = join(root, "side-dive-memory.jsonl");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    const data = readFileSync(path, "utf8");
    expect(data).not.toMatch(/supersecret|sensitive-id|forbidden|invalid response|private reference/);
    const rows = data.trim().split("\n").map(line => JSON.parse(line));
    expect(rows.map(row => row.stage)).toEqual(["lookup", "retrieved", "sent", "lookup", "invalidated"]);
    expect(rows[0].query).toBe("兰亭 周报");
    expect(rows[1]).toMatchObject({ provider: "local", metrics: { local: 3, dim: 384, queryMs: 4 }, count: 1 });
    expect(rows[1].hits).toEqual([{ id: "trace_example", source: "codex", createdAt: "2026-12-24T00:00:00.000Z",
      start: 350, end: 367, length: 512 }]);
    expect(rows[2].call).toBe(rows[0].call);
  });

  it("distinguishes a failed submission, a stale connection and a service failure", async () => {
    const events: RecallEvent[] = [];
    const signal = new AbortController().signal;
    const recall = vi.fn().mockResolvedValueOnce(["example"]).mockResolvedValueOnce([]).mockRejectedValue(new Error("private"));
    const lookup = new RealtimeMemory({ lifetime: signal, trace: e => events.push(e), recall }, signal);
    await expect(lookup.lookup("demo", async () => { throw Error("offline"); })).rejects.toThrow("offline");
    expect(events.at(-1)?.stage).toBe("send_failed");
    await lookup.lookup("demo", async () => false as const);
    expect(events.at(-1)?.stage).toBe("not_sent");
    await lookup.lookup("demo", async () => {});
    expect(events.at(-1)).toMatchObject({ stage: "sent", reason: "service_error" });
  });
});
