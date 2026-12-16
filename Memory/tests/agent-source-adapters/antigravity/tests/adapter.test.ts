import fs, { mkdirSync, writeFileSync } from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { createAntigravitySourceAdapter } from "../../../../src/agent-source/adapters/antigravity/index.js";
import { createSourceRegistry } from "../../../../src/agent-source/adapters/source-registry.js";
import { createAgentSourceExecutor } from "../../../../src/agent-source/runtime.js";
import { createMemoryServiceFixture } from "../../../fixtures/memory-service-fixture.js";

it.each(["stat denied", "read denied", "lost mid-read"])("isolates one Antigravity transcript (%s) and preserves the correct retry mode", async failure => {
  const fixture = createMemoryServiceFixture();
  const { root, db, service } = fixture.createTestService();
  const write = (id: string, turns: number, start: number, name = "transcript_full.jsonl") => {
    const logs = join(root, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const rows = Array.from({ length: turns * 2 }, (_, i) => JSON.stringify({
      step_index: i, created_at: new Date(Date.UTC(2026, 9, 1, 0, 0, start + i)).toISOString(),
      type: i % 2 ? "PLANNER_RESPONSE" : "USER_INPUT", source: i % 2 ? "MODEL" : "USER_EXPLICIT",
      status: "DONE", content: `Synthetic Antigravity message ${id} ${i}`
    }));
    const path = join(logs, name);
    writeFileSync(path, rows.join("\n") + "\n");
    return path;
  };
  write("a", 1, 0, "transcript.jsonl");
  const file = write("b", 4, 10);
  write("c", 1, 20);
  const statePath = join(root, "state.json");
  const scan = createAgentSourceExecutor({
    service, statePath, configPath: join(root, "config.yaml"), scanStoreDirectory: join(root, "jobs"),
    sourceRegistry: createSourceRegistry([createAntigravitySourceAdapter(root)]), resolveAgentSkillRoot: () => null
  });
  const run = async (mode?: "full") => {
    await scan.startScan({ sourceId: "antigravity", mode });
    await vi.waitFor(() => expect(scan.scanStatus().running).toBe(false));
    expect(scan.scanStatus().error).toBeNull();
    return db.db.prepare("SELECT conversation_id AS id, COUNT(*) AS n FROM source_turn_captures GROUP BY conversation_id ORDER BY id").all();
  };
  try {
    if (failure === "stat denied") {
      const stat = promises.stat;
      vi.spyOn(promises, "stat").mockImplementation(async (path, options) => {
        if (path === file) throw Object.assign(new Error("stat denied"), { code: "EACCES", path });
        return stat(path, options);
      });
    } else {
      const createStream = fs.createReadStream;
      vi.spyOn(fs, "createReadStream").mockImplementation((path, options) => {
        if (path !== file) return createStream(path, options);
        let reads = 0;
        return createStream(path, { fs: {
          open: fs.open, close: fs.close,
          read(fd, buffer, offset, length, position, callback) {
            if (reads++ === 0) return fs.read(fd, buffer, offset, length, position, callback);
            callback(Object.assign(new Error(failure), { code: failure === "read denied" ? "EPERM" : "ENOENT" }), 0, buffer);
          }
        } });
      });
    }
    syncBuiltinESMExports();
    expect(await run("full")).toEqual([{ id: "a", n: 1 }, { id: "c", n: 1 }]);
    expect(scan.scanStatus().results?.[0]?.emittedMessages).toBe(4);
    const checkpoints = new Database(statePath + ".checkpoints.sqlite", { readonly: true });
    try {
      expect(checkpoints.prepare("SELECT 1 FROM conversations WHERE conversation_id='b'").get()).toBeUndefined();
    } finally {
      checkpoints.close();
    }
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    const restored = await run();
    const all = [{ id: "a", n: 1 }, { id: "b", n: 4 }, { id: "c", n: 1 }];
    if (failure === "lost mid-read") {
      expect(restored).toEqual(all);
    } else {
      expect(restored).toEqual([{ id: "a", n: 1 }, { id: "c", n: 1 }]);
      expect(await run("full")).toEqual(all);
    }
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await scan.dispose();
    await fixture.cleanup();
  }
});
