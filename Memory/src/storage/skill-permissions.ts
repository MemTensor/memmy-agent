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
  if (db.memory) {
    const entries = memory.get(db) ?? new Map<string, Withdrawal[]>();
    entries.set(key, rows);
    memory.set(db, entries);
  } else {
    const root = directory(db);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const file = join(root, key);
    writeFileSync(file + ".tmp", JSON.stringify(rows), { flag: "wx", mode: 0o600, flush: true });
    renameSync(file + ".tmp", file);
  }
  return key;
}

export function acknowledgeWithdrawal(db: Database.Database, key: string) {
  if (db.memory) memory.get(db)?.delete(key);
  else rmSync(join(directory(db), key), { force: true });
}

export function pendingWithdrawals(db: Database.Database): [string, Withdrawal[]][] {
  if (db.memory) return Array.from(memory.get(db) ?? []);
  const root = directory(db);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((key) => /^[a-f0-9-]{36}$/.test(key))
    .flatMap((key) => {
      try {
        const rows: Withdrawal[] = JSON.parse(readFileSync(join(root, key), "utf8"));
        return [[key, rows] as [string, Withdrawal[]]];
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
      }
    });
}
export function withdrawnIds(db: Database.Database) {
  return pendingWithdrawals(db).flatMap(([, rows]) => rows.map((r) => r.id));
}
