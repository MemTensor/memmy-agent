import type { DatabaseSync } from "node:sqlite";
import type { MemoryApiLog, PanelLogsInput, PanelLogsOutput } from "@memmy/local-api-contracts";

// The Memory service owns ordinary positive SQLite ids. Reserve a disjoint, safe integer range for desktop logs.
const PROJECT_IDS = 2 ** 50;
const UNKNOWN_TIME = "1970-01-01T00:00:00.000Z";
type Call = {
  account: string; operation: string; source: string; conversation: string; projects: string[];
  tool: "memory_add" | "memory_search"; status: "accepted" | "success" | "unknown" | "failed" | "partial";
  count: number; started: number;
};

export function recordProjectCall(db: DatabaseSync, call: Call) {
  // A retry/receipt lookup updates the existing entry. Logging can never turn a successful add into a retry.
  try {
    const result = db.prepare(`INSERT INTO project_memory_activity
      (account,operation,source,tool,conversation,projects,status,count,duration,called_at) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(account,operation) DO UPDATE SET projects=excluded.projects,status=excluded.status,count=excluded.count,
      duration=excluded.duration,called_at=excluded.called_at RETURNING id`)
      .get(call.account, call.operation, call.source, call.tool, call.conversation, JSON.stringify(call.projects), call.status, call.count,
        Math.max(0, Date.now() - call.started), new Date(call.started).toISOString());
    if (Number(result?.id) % 100 === 0) {
      db.prepare(`DELETE FROM project_memory_activity WHERE id IN (SELECT id FROM project_memory_activity
        WHERE account=? ORDER BY called_at DESC,id DESC LIMIT -1 OFFSET 10000)`).run(call.account);
    }
  } catch {
    console.warn("Could not record project memory call metadata");
  }
}

type Row = Record<string, unknown>;
function log(row: Row): MemoryApiLog {
  const sourceAgent = String(row.source);
  return {
    id: PROJECT_IDS + Number(row.id), toolName: row.tool as Call["tool"], sourceAgent, detailAvailable: true,
    inputJson: JSON.stringify({ source: "project_memory", sourceAgent, sessionId: row.conversation, projectIds: JSON.parse(String(row.projects)) }),
    outputJson: JSON.stringify({ projectCall: true, status: row.status, count: row.count, historical: !row.called_at }),
    durationMs: Number(row.duration), success: row.status === "accepted" || row.status === "success",
    calledAt: String(row.called_at ?? UNKNOWN_TIME)
  };
}

type FetchLogs = (input: PanelLogsInput) => Promise<PanelLogsOutput>;
const compare = (a: MemoryApiLog, b: MemoryApiLog) => b.calledAt.localeCompare(a.calledAt) || b.id - a.id;

export class ProjectActivity {
  constructor(private db: DatabaseSync, private current: () => string | null) {}

  detail(id: number) {
    if (id <= PROJECT_IDS) return;
    const row = this.db.prepare("SELECT * FROM project_memory_activity WHERE id=? AND account=?").get(id - PROJECT_IDS, this.current());
    if (!row) throw Object.assign(new Error("Project memory log unavailable"), { code: "not_found" });
    return { log: log(row), serverTime: new Date().toISOString() };
  }

  async list(input: PanelLogsInput, read: FetchLogs, panel = true): Promise<PanelLogsOutput> {
    const account = this.current();
    if (!account || input.skillId) return read(input);
    const where = ["account=?", "tool IN (SELECT value FROM json_each(?))"];
    const args: (string | number)[] = [account, JSON.stringify(input.tools?.length ? input.tools : ["memory_add", "memory_search"])];
    if (input.sourceAgent) {
      where.push("source=? COLLATE NOCASE");
      args.push(input.sourceAgent);
    }
    if (input.excludedSourceAgents?.length) {
      where.push("source COLLATE NOCASE NOT IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(input.excludedSourceAgents));
    }
    if (input.q?.trim()) {
      where.push("instr(lower(source || ' ' || conversation || ' ' || projects || ' ' || tool || ' project_memory ' || status),lower(?))>0");
      args.push(input.q.trim());
    }
    const count = () => Number(this.db.prepare("SELECT count(*) AS n FROM project_memory_activity WHERE " + where.join(" AND ")).get(...args)?.n);
    const totalProject = count();
    if (!totalProject) return read(input);
    if (input.cursor) {
      // Use the same (calledAt, id) cursor as the Memory panel.
      let cursor;
      try { cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString()); }
      catch { return read(input); }
      if (typeof cursor?.at !== "string" || !Number.isSafeInteger(cursor.id) || cursor.skillId !== undefined) return read(input);
      where.push("(coalesce(called_at,?),id)<(?,?)");
      args.push(UNKNOWN_TIME, cursor.at, cursor.id - PROJECT_IDS);
    }
    const offset = input.offset ?? 0;
    const limit = panel ? Math.min(input.limit ?? 20, 20) : input.limit ?? 50;
    const select = this.db.prepare(`SELECT * FROM project_memory_activity WHERE ${where.join(" AND ")}
      ORDER BY called_at DESC,id DESC LIMIT ? OFFSET ?`);
    // Partition the skipped prefix of two sorted lists. Deep pages only need logarithmically many probes.
    let lo = 0, hi = Math.min(offset, input.cursor ? count() : totalProject);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const project = select.get(...args, 1, mid);
      const other = (await read({ ...input, offset: offset - mid - 1, limit: 1 })).logs[0];
      if (project && (!other || compare(log(project), other) < 0)) lo = mid + 1;
      else hi = mid;
    }
    const page = await read({ ...input, offset: offset - lo, limit });
    if (this.current() !== account) throw Object.assign(new Error("Account changed"), { code: "unauthorized" });
    const merged = [...page.logs, ...select.all(...args, limit + 1, lo).map(log)].sort(compare);
    const logs = merged.slice(0, limit);
    const last = logs.at(-1);
    const more = merged.length > limit || !!page.nextCursor || (!input.cursor && page.total + totalProject > offset + limit);
    return { ...page, logs, limit, offset, total: page.total + totalProject,
      nextOffset: more ? offset + logs.length : undefined,
      nextCursor: panel && more && last ? Buffer.from(JSON.stringify({ at: last.calledAt, id: last.id })).toString("base64url") : undefined };
  }
}
