import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  owner: string;
  id: string;
  current_id: string;
  permission_revision: number;
  source: string;
  reason: "invocation_policy" | "policy_unknown" | "source_missing" | "disconnected";
};
const memory = new WeakMap<Database.Database, Map<string, Withdrawal[]>>();
const directory = (db: Database.Database) => db.name + ".skill-withdrawals";

function journalWithdrawals(db: Database.Database, rows: Withdrawal[]) {
  if (!rows.length) return;
  const key = randomUUID();
  if (db.memory) {
    remember(db, key, rows);
    return key;
  }
  try {
    const root = directory(db);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const file = join(root, key);
    writeFileSync(file + ".tmp", JSON.stringify(rows), { flag: "wx", mode: 0o600, flush: true });
    renameSync(file + ".tmp", file);
    return key;
  } catch (error) {
    // Fence this process even if the journal volume is unavailable.
    remember(db, key, rows);
    throw error;
  }
}

function remember(db: Database.Database, key: string, rows: Withdrawal[]) {
  const entries = memory.get(db) ?? new Map<string, Withdrawal[]>();
  entries.set(key, rows);
  memory.set(db, entries);
}

export function acknowledgeWithdrawal(db: Database.Database, key: string) {
  if (!memory.get(db)?.delete(key) && !db.memory) rmSync(join(directory(db), key), { force: true });
}

export function pendingWithdrawals(db: Database.Database): [string, Withdrawal[]][] {
  const entries = Array.from(memory.get(db) ?? []);
  if (db.memory) return entries;
  const root = directory(db);
  let files: string[];
  try {
    files = readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return entries;
    throw error;
  }
  return entries.concat(files
    .filter((key) => /^[a-f0-9-]{36}$/.test(key))
    .flatMap((key) => {
      try {
        const rows: Withdrawal[] = JSON.parse(readFileSync(join(root, key), "utf8"));
        if (!Array.isArray(rows) || !rows.length || rows.some(row =>
          !row?.id || !row.current_id || !row.source || !Number.isSafeInteger(row.permission_revision) ||
          !Object.hasOwn(strength, row.reason))) throw new Error("Invalid skill withdrawal journal");
        for (const row of rows) {
          // Older journals predate the owner column. Derive it only from the original binding.
          row.owner ??= db.prepare("SELECT owner FROM skill_instances WHERE id=? AND current_id=? AND source=?")
            .pluck().get(row.id, row.current_id, row.source) as string ?? "";
        }
        return [[key, rows] as [string, Withdrawal[]]];
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
      }
    }));
}

const eventKey = (r: Withdrawal) => JSON.stringify([r.owner, r.source, r.id, r.current_id, r.permission_revision]);
const strength = { source_missing: 0, invocation_policy: 1, policy_unknown: 2, disconnected: 3 };

// A stronger observation is independently durable. Apply it even when replaying
// the older file first, before hiding the instance advances its revision.
export function withdrawalSnapshot(db: Database.Database, owner?: string, source?: string, observed: Withdrawal[] = []) {
  let pending: ReturnType<typeof pendingWithdrawals>;
  try {
    pending = pendingWithdrawals(db);
  } catch (error) {
    journalWithdrawals(db, observed);
    throw error;
  }
  const previous = pending.filter(([, rows]) =>
    !source || rows.some(row => row.source === source && row.owner === owner));
  const strongest = new Map<string, Withdrawal>();
  function add(row: Withdrawal) {
    const key = eventKey(row);
    const prior = strongest.get(key);
    if (prior && strength[prior.reason] >= strength[row.reason]) return false;
    strongest.set(key, row);
    return true;
  }
  for (const [, rows] of previous) rows.forEach(add);
  const receipt = journalWithdrawals(db, observed.filter(add));
  for (const [, rows] of previous) {
    for (const [index, row] of rows.entries()) rows[index] = strongest.get(eventKey(row))!;
  }
  return { previous, receipt };
}

export function withdrawnIds(db: Database.Database) {
  const pending = pendingWithdrawals(db);
  if (!pending.length) return [];
  const active = db.prepare("SELECT 1 FROM skill_instances WHERE id=? AND current_id=? AND permission_revision=? AND visible=1");
  return [...new Set(pending.flatMap(([, rows]) =>
    rows.filter(r => active.get(r.id, r.current_id, r.permission_revision)).map(r => r.id)))];
}
