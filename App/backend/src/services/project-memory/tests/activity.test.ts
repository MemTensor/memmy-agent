import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PanelLogsOutputSchema, PanelLogDetailOutputSchema, type MemoryApiLog, type PanelLogsInput } from "@memmy/local-api-contracts";
import { createPanelService } from "../../panel-service.js";
import { ProjectActivity, recordProjectCall } from "../activity.js";

const migration = readFileSync(new URL("../../../infrastructure/app-state-store/migrations/0039-project-memory-activity.sql", import.meta.url), "utf8");
let db: DatabaseSync, account: string | null, activity: ProjectActivity;
const at = Date.parse("2026-12-24T00:00:00.000Z");
const empty = async (page: PanelLogsInput) => ({
  logs: [], total: 0, limit: page.limit ?? 20, offset: page.offset ?? 0, serverTime: new Date(at).toISOString()
});
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE project_memory_submissions(account TEXT,submission TEXT,linked_conversation TEXT,result TEXT,project TEXT)");
  account = "alice";
  activity = new ProjectActivity(db, () => account);
});
afterEach(() => db.close());

it("surfaces historical receipts in desktop log APIs without replaying them or guessing their original time", async () => {
  const insert = db.prepare("INSERT INTO project_memory_submissions VALUES(?,?,?,?,'space-a')");
  insert.run("alice", "s1", "codex:1", JSON.stringify({ task_id: "task", status: "queued" }));
  insert.run("alice", "s2", "codex:2", JSON.stringify({ status: "failed" }));
  insert.run("alice", "s3", "codex:3", JSON.stringify({ status: "acceptance_unknown" }));
  insert.run("alice", "s4", null, JSON.stringify({ task_id: "task2" }));
  insert.run("bob", "s5", "codex:5", JSON.stringify({ status: "completed" }));
  db.exec(migration);
  const memoryClient = { panelLogs: vi.fn(empty), memoryApiLogs: vi.fn(empty), panelLogDetail: vi.fn() };
  const panel = createPanelService({ memoryClient: memoryClient as never, getUserId: () => "local", projectActivity: activity });
  const page = PanelLogsOutputSchema.parse(await panel.logs({ sourceAgent: "codex" }, {} as never));
  expect(page.total).toBe(1);
  const log = page.logs[0]!;
  expect(JSON.parse(log.outputJson)).toMatchObject({ historical: true, status: "accepted" });
  expect(JSON.parse(log.inputJson).sessionId).toBe("codex:1");
  expect(JSON.parse(log.inputJson).projectIds).toEqual(["space-a"]);
  expect(PanelLogDetailOutputSchema.parse(await panel.logDetail(log.id, {} as never)).log).toEqual(log);
  expect((await panel.memoryApiLogs({ tools: ["memory_add"] }, {} as never)).logs).toEqual([log]);
  expect((await panel.logs({ excludedSourceAgents: ["codex"] }, {} as never)).total).toBe(0);
  expect((await panel.logs({ tools: ["memory_search"] }, {} as never)).total).toBe(0);
  expect((await panel.logs({ skillId: "s" }, {} as never)).total).toBe(0);
  expect((await panel.logs({ q: "CODEX:1" }, {} as never)).total).toBe(1);
  account = "bob";
  expect((await panel.logs({}, {} as never)).logs[0]?.inputJson).toContain("codex:5");
  await expect(panel.logDetail(log.id, {} as never)).rejects.toMatchObject({ code: "not_found" });
  expect(memoryClient.panelLogDetail).not.toHaveBeenCalled();
  account = null;
  expect((await panel.logs({}, {} as never)).total).toBe(0);
});

it("merges ordinary calls and account-scoped project calls before pagination, keeping a single row on retry", async () => {
  db.exec(migration);
  const local: MemoryApiLog[] = [];
  for (let i = 1; i <= 45; i++) {
    const started = at + i * 1000;
    if (i % 3) {
      local.unshift({ id: i, toolName: "memory_search", inputJson: "{}", outputJson: "{}",
        calledAt: new Date(started).toISOString(), durationMs: 1, success: true });
    } else {
      for (const status of ["unknown", "accepted"] as const) {
        recordProjectCall(db, { account: "alice", operation: "add:" + i, tool: "memory_add",
          source: "codex", conversation: "codex:" + i, projects: ["space-a"], started, count: 1, status });
      }
    }
  }
  const read = async (input: PanelLogsInput) => {
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 20;
    const cursor = input.cursor ? JSON.parse(Buffer.from(input.cursor, "base64url").toString()) : null;
    const matches = local.filter(row => !cursor || row.calledAt < cursor.at || row.calledAt === cursor.at && row.id < cursor.id);
    const logs = matches.slice(offset, offset + limit);
    return { ...await empty(input), logs, total: local.length, nextCursor: offset + limit < matches.length ? "more" : undefined };
  };
  const first = await activity.list({}, read);
  const second = await activity.list({ offset: 20 }, read);
  const last = await activity.list({ offset: 40 }, read);
  expect(first.total).toBe(45);
  expect((await activity.list({ cursor: first.nextCursor }, read)).logs).toEqual(second.logs);
  expect((await activity.list({ cursor: second.nextCursor }, read)).logs).toEqual(last.logs);
  expect(last.nextOffset).toBeUndefined();
  const logs = [...first.logs, ...second.logs, ...last.logs];
  expect(logs.map(l => (Date.parse(l.calledAt) - at) / 1000)).toEqual(Array.from({ length: 45 }, (_, i) => 45 - i));
  expect(logs.every(l => l.success)).toBe(true);
  expect((await activity.list({ offset: 100 }, read)).logs).toEqual([]);
  await expect(activity.list({}, async page => { account = "bob"; return read(page); })).rejects.toMatchObject({ code: "unauthorized" });
});
