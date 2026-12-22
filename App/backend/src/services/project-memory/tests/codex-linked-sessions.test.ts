import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createCodexSourceAdapter } from "@memmy/agent-source-readers/adapters/codex/adapter";
import { createSourceRegistry } from "@memmy/agent-source-readers/adapters/source-registry";
import { createLocalSessionReader } from "../../../adapters/outbound/agent-source/session-reference/local-session-reader.js";
import { createAppStateStore } from "../../../infrastructure/app-state-store/index.js";
import { LinkedProjectMemory } from "../linked-sessions.js";
import { ProjectMemoryService } from "../service.js";

it("syncs only current Codex group members and independently selected IDs, including moves between queue and send", async () => {
  const root = mkdtempSync(join(tmpdir(), "memmy-codex-members-"));
  const sessionsRoot = join(root, "sessions");
  mkdirSync(sessionsRoot);
  const store = createAppStateStore({ databasePath: join(root, "app.sqlite") });
  const index = new DatabaseSync(join(root, "state_5.sqlite"));
  try {
    index.exec(`
      CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, position INTEGER);
      CREATE TABLE project_roots(project_id TEXT, position INTEGER, path TEXT);
      CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, cwd TEXT, project_id TEXT, updated_at INTEGER, rollout_path TEXT);
      INSERT INTO projects VALUES ('A','Alpha',1), ('B','Beta',2);
      INSERT INTO project_roots VALUES ('A',0,'/A'), ('B',0,'/B');
    `);
    let tick = 1_795_514_529;
    function write(id: string, turns = 1) {
      const cwd = "/" + id[0]!.toUpperCase();
      const file = join(sessionsRoot, `rollout-${id}.jsonl`);
      const records: unknown[] = [{ type: "session_meta", payload: { id, cwd } }];
      for (let n = 1; n <= turns; n++) {
        const turn_id = "t" + n;
        const timestamp = new Date((tick + n) * 1000).toISOString();
        records.push(
          { timestamp, type: "turn_context", payload: { turn_id, cwd } },
          { timestamp, type: "response_item", payload: { type: "message", role: "user", content: [{ text: "Q" + n }] } },
          { timestamp, type: "response_item", payload: { type: "message", role: "assistant", content: [{ text: "A" + n }] } },
          { timestamp, type: "event_msg", payload: { type: "task_complete", turn_id } }
        );
      }
      writeFileSync(file, records.map(row => JSON.stringify(row)).join("\n") + "\n");
      index.prepare(`INSERT INTO threads VALUES(?,?,?,NULL,?,?)
        ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at`).run(id, id, cwd, ++tick, file);
    }
    const move = (id: string, project: string) => index.prepare("UPDATE threads SET project_id=? WHERE id=?").run(project, id);
    for (const id of ["a1", "a2", "b1", "b2"]) write(id);

    // Only b2 fits in the picker. Older sessions in the linked project are still eligible.
    const reader = createLocalSessionReader({
      registry: createSourceRegistry([createCodexSourceAdapter({ sessionsRoot })]), sessionsPerSource: 1
    });
    const writes: string[] = [];
    const memory = new ProjectMemoryService(store.db, () => ({ id: "account", credential: "test" }), {
      async projectMemory(_credential, _method, path, body) {
        expect(path).toBe("add");
        writes.push(`${body!.project_ids}/${body!.conversation_id}`);
        return { task_id: "accepted-" + writes.length };
      }
    });
    const linked = new LinkedProjectMemory({
      db: store.db, memory, reader,
      collab: {
        listLocalSessions: input => reader.available(input),
        getLinks: async project => project === "whole"
          ? { groups: [{ sourceId: "codex", groupId: "A", excluded: [] }], sessions: [] }
          : { groups: [], sessions: [{ sourceId: "codex", conversationId: "a1" }] }
      },
      getCollabAccount: () => ({ accountId: "account", credential: "test" }),
      agentAccess: async () => ({ granted: true, disabledAgents: [] })
    });
    const deliver = async () => {
      await memory.retryPending();
      return writes.splice(0).sort();
    };
    await linked.save("whole");
    await linked.save("individual");
    await linked.sync();
    expect(await deliver()).toEqual(["individual/codex:a1", "whole/codex:a1", "whole/codex:a2"]);

    // Move one conversation into A. Its original folder becomes a secondary root.
    index.exec("INSERT INTO project_roots VALUES ('A',1,'/B')");
    move("b1", "A");
    await linked.sync();
    expect(await deliver()).toEqual(["whole/codex:b1"]);

    move("a1", "B");
    move("b1", "B");
    write("a1", 2);
    write("b1", 2);
    write("b2", 2);
    write("a3");
    await linked.sync();
    expect(await deliver()).toEqual(["individual/codex:a1", "whole/codex:a3"]);

    write("a2", 2);
    await linked.sync();
    move("a2", "B");
    expect(await deliver()).toEqual([]);
    move("a2", "A");
    await linked.sync();
    expect(await deliver()).toEqual(["whole/codex:a2"]);
    await linked.sync();
    expect(await deliver()).toEqual([]);
  } finally {
    index.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
