import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Repositories } from "./repositories.js";
import { retireSkillJobs } from "./skill-jobs.js";

export function hideSkill(repos: Repositories, id: string) {
  const { db } = repos;
  const instance = db
    .prepare("SELECT id FROM skill_instances WHERE current_id=? AND visible=1")
    .pluck()
    .get(id);
  if (typeof instance !== "string") return;
  retireSkillJobs(repos, instance);
  db.prepare(
    "DELETE FROM skill_versions WHERE record_id IN (SELECT original_id FROM skill_guide_upgrade JOIN skill_instances i ON instance_id=i.id WHERE i.current_id=?)"
  ).run(id);
  db.prepare(
    "DELETE FROM skill_guide_upgrade WHERE instance_id IN (SELECT id FROM skill_instances WHERE current_id=?)"
  ).run(id);
  db.prepare(
    "DELETE FROM skill_display_baseline WHERE instance_id IN (SELECT id FROM skill_instances WHERE current_id=?)"
  ).run(id);
  db.prepare(
    "UPDATE skill_instances SET visible=0,revision=revision+1,permission_revision=permission_revision+1 WHERE current_id=? AND visible=1"
  ).run(id);
  db.prepare(
    "UPDATE skill_display SET lease=NULL,due=NULL WHERE instance_id IN (SELECT id FROM skill_instances WHERE current_id=?)"
  ).run(id);
}

// The main database may be write-locked or roll back a per-file savepoint.
// Journal only identity and observed policy, never paths, source text or model data.
// The old permission revision fences replay after a commit followed by a crash.
export type Withdrawal = {
  id: string;
  owner?: string;
  /** Legacy rows can precede their projection. Fence by the actual record. */
  recordVersion?: number;
  records?: string[];
  current_id: string;
  permission_revision: number;
  source: string;
  reason: "invocation_policy" | "policy_unknown" | "source_missing" | "disconnected";
};
const memory = new WeakMap<Database.Database, Map<string, Withdrawal[]>>();
const directory = (db: Database.Database) => db.name + ".skill-withdrawals";

export function journalWithdrawals(db: Database.Database, rows: Withdrawal[]) {
  if (!rows.length) return;
  const key = randomUUID();
  // Retain the restriction even if creating/flushing the journal fails.
  {
    const entries = memory.get(db) ?? new Map<string, Withdrawal[]>();
    entries.set(key, rows);
    memory.set(db, entries);
  }
  if (!db.memory) {
    const root = directory(db);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const file = join(root, key);
    writeFileSync(file + ".tmp", JSON.stringify(rows), { flag: "wx", mode: 0o600, flush: true });
    renameSync(file + ".tmp", file);
    memory.get(db)?.delete(key);
  }
  return key;
}

export function acknowledgeWithdrawal(db: Database.Database, key: string) {
  memory.get(db)?.delete(key);
  if (!db.memory && existsSync(directory(db))) rmSync(join(directory(db), key), { force: true });
}

export function pendingWithdrawals(db: Database.Database): [string, Withdrawal[]][] {
  const local = Array.from(memory.get(db) ?? []);
  if (db.memory) return local;
  const root = directory(db);
  if (!existsSync(root)) return local;
  return local.concat(
    readdirSync(root)
      .filter((key) => /^[a-f0-9-]{36}$/.test(key))
      .flatMap((key) => {
        try {
          const rows: Withdrawal[] = JSON.parse(readFileSync(join(root, key), "utf8"));
          return [[key, rows] as [string, Withdrawal[]]];
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw e;
        }
      })
  );
}
/** Resolve a whole read set with one journal snapshot. Old receipts may survive a crash after commit. */
export function pendingSkillAccess(db: Database.Database) {
  const events = pendingWithdrawals(db).flatMap(([, rows]) => rows);
  const instances = new Set<string>(),
    records = new Set<string>();
  if (events.length) {
    const rows = db
      .prepare(
        `WITH events AS (
        SELECT json_extract(value,'$.id') id,json_extract(value,'$.current_id') current_id,
          json_extract(value,'$.permission_revision') revision,json_extract(value,'$.source') source,
          json_extract(value,'$.owner') owner,json_extract(value,'$.recordVersion') legacy
        FROM json_each(?)
      ) SELECT i.id,i.current_id,v.record_id FROM events e JOIN skill_instances i
        ON i.id=e.id AND i.source=e.source AND i.current_id=e.current_id AND i.permission_revision=e.revision
          AND (e.owner IS NULL OR i.owner=e.owner)
        LEFT JOIN skill_versions v ON v.instance_id=i.id
      UNION ALL SELECT i.id,m.id,NULL FROM events e JOIN memories m ON m.id=e.current_id AND m.user_id=e.owner
        LEFT JOIN skill_instances i ON i.current_id=m.id WHERE e.legacy IS NOT NULL AND m.version=e.legacy`
      )
      .all(JSON.stringify(events)) as { id: string | null; current_id: string; record_id: string | null }[];
    const legacy = new Map(events.filter((e) => e.recordVersion).map((e) => [e.current_id, e.records]));
    for (const row of rows) {
      for (const id of legacy.get(row.current_id) ?? []) records.add(id);
      if (row.id) instances.add(row.id);
      records.add(row.current_id);
      if (row.record_id) records.add(row.record_id);
    }
  }
  return { instances, records };
}

export function withdrawnIds(db: Database.Database) {
  return [...pendingSkillAccess(db).instances];
}

/** Distinguishes revoke → restore with identical file bytes from uninterrupted access. */
export function skillRevision(db: Database.Database, id: string, permissionOnly = false): string {
  const row = db
    .prepare(
      `SELECT i.owner,i.id,i.current_id,i.permission_revision,i.content_revision
    FROM skill_versions v JOIN skill_instances i ON i.id=v.instance_id WHERE v.record_id=?`
    )
    .get(id);
  if (permissionOnly && row) {
    const { owner, id, permission_revision } = row as { owner: string; id: string; permission_revision: number };
    return JSON.stringify([owner, id, permission_revision]);
  }
  return JSON.stringify(row ?? null);
}
