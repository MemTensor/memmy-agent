import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Repositories } from "./repositories.js";
import { retireSkillJobs } from "./skill-jobs.js";
import { normalizeAgentIdKey } from "../utils/agent-source-id.js";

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

const eventKey = (r: Withdrawal) => JSON.stringify([r.owner, r.source, r.id, r.current_id, r.permission_revision, r.recordVersion]);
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
  // Discovery can report one file at a time. Reuse this snapshot until reconciliation
  // takes a fresh one, so observing N restrictions does not reread N journals N times.
  const register = (rows: Withdrawal[]) => journalWithdrawals(db, rows.filter(add));
  const receipt = register(observed);
  for (const [, rows] of previous) {
    for (const [index, row] of rows.entries()) rows[index] = strongest.get(eventKey(row))!;
  }
  return { previous, receipt, register };
}

// A missing file hides its installation without erasing history. Only a new
// policy observation at that installation can withdraw the retained content.
const retainedMissing = `i.visible=0 AND m.deleted_at IS NULL AND m.status!='deleted' AND m.memory_value!=''
  AND (json_extract(m.properties_json,'$.internal_info.archive_reason')='source_missing'
    OR json_extract(m.properties_json,'$.internal_info.source_state')='source_missing')`;
const targetFrom = `FROM skill_instances i JOIN memories m ON m.id=i.current_id AND m.user_id=i.owner
  WHERE i.owner=? AND i.source=? AND json_extract(m.properties_json,'$.internal_info.read_only')=1
    AND (i.visible=1 OR (${retainedMissing}))`;

type Binding = Pick<Withdrawal, "id" | "current_id" | "permission_revision">;

export function withdrawalTargetLookup(db: Database.Database) {
  return db.prepare<[string, string, string], Binding>(
    `SELECT i.id,i.current_id,i.permission_revision ${targetFrom} AND i.installation=?`
  );
}

export function withdrawalTargets(db: Database.Database, owner: string, source: string) {
  return db.prepare(`SELECT i.id,i.current_id,i.permission_revision,i.visible,i.installation,
    json_extract(m.properties_json,'$.internal_info.source_skill_path') AS path,
    json_extract(m.properties_json,'$.internal_info.source_skill_id') AS explicit,
    json_extract(m.properties_json,'$.internal_info.source_raw_content_hash') AS hash
    ${targetFrom}`).all(owner, source) as (Binding & {
      visible: number; installation: string; path: string; explicit: string; hash: string;
    })[];
}

type PendingAccess = { instances: Set<string>; records: Set<string> };

/** The same binding check gates reads and replay, including after write admission.
 * Hiding an already hidden instance does not bump its revision. Once its body
 * is stripped, the cleanup scope committed with it protects outstanding copies. */
export function matchingWithdrawals(db: Database.Database, events: Withdrawal[], access?: PendingAccess): Withdrawal[] {
  if (!events.length) return [];
  // No repository SQL functions here: the panel also reads during migration.
  const rows = db.prepare(`WITH events AS (
      SELECT key AS event_index,json_extract(value,'$.id') id,json_extract(value,'$.current_id') current_id,
        json_extract(value,'$.permission_revision') revision,json_extract(value,'$.source') source,
        json_extract(value,'$.owner') owner,json_extract(value,'$.recordVersion') legacy,
        json_extract(value,'$.reason') reason FROM json_each(?)
    )
    SELECT e.event_index,i.id,${access ? "v.record_id" : "NULL"} AS record_id,NULL AS legacy_source
      FROM events e JOIN skill_instances i ON i.id=e.id AND i.source=e.source AND i.current_id=e.current_id
        AND i.permission_revision=e.revision AND i.owner=e.owner
      JOIN memories m ON m.id=i.current_id AND m.user_id=i.owner
      ${access ? "LEFT JOIN skill_versions v ON v.instance_id=i.id" : ""}
      WHERE e.legacy IS NULL AND (i.visible=1 OR
        (e.reason IN ('invocation_policy','policy_unknown') AND ${retainedMissing}))
    UNION ALL SELECT e.event_index,i.id,NULL,json_extract(m.properties_json,'$.internal_info.source_agent_id')
      FROM events e JOIN memories m ON m.id=e.current_id AND m.user_id=e.owner
      LEFT JOIN skill_instances i ON i.current_id=m.id AND i.owner=e.owner AND i.source=e.source
      WHERE e.legacy IS NOT NULL AND m.version=e.legacy`).all(JSON.stringify(events)) as {
        event_index: number; id: string | null; record_id: string | null; legacy_source: string | null;
      }[];
  const active: Withdrawal[] = [];
  for (const row of rows) {
    const event = events[row.event_index]!;
    if (event.recordVersion !== undefined) {
      if (normalizeAgentIdKey(String(row.legacy_source ?? "")) !== event.source) continue;
      for (const id of event.records ?? []) access?.records.add(id);
    }
    if (!access) active.push(event);
    else {
      if (row.id) access.instances.add(row.id);
      access.records.add(event.current_id);
      if (row.record_id) access.records.add(row.record_id);
    }
  }
  return active;
}

/** Resolve a whole read set with one journal snapshot. Old receipts may survive a crash after commit. */
export function pendingSkillAccess(db: Database.Database) {
  const access = { instances: new Set<string>(), records: new Set<string>() };
  matchingWithdrawals(db, pendingWithdrawals(db).flatMap(([, rows]) => rows), access);
  return access;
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
