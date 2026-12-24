import type Database from "better-sqlite3";
import type { Repositories } from "./repositories.js";
import type { MemoryRow } from "../types.js";
import { pendingSkillAccess } from "./skill-permissions.js";
import { importedSkillSourceIdentity, isImportedSkill, hasRestrictedImportedSkillContent } from "./imported-skill.js";
import { normalizeAgentIdKey } from "../utils/agent-source-id.js";
import type { ScanMetrics, SkillSteps } from "../service/import/skill-sync.js";

export const cleanupPrefix = "agent-skill-cleanup:";
type Scope = {
  owner: string;
  source: string;
  record: string;
  instance?: string;
  revision?: number;
  version: number;
  done: boolean;
};

function scope(repos: Repositories, row: MemoryRow, done: boolean): Scope {
  const source = normalizeAgentIdKey(String(row.properties.internal_info.source_agent_id));
  const identity = repos.db
    .prepare(
      `SELECT id AS instance,permission_revision AS revision FROM skill_instances
    WHERE owner=? AND source=? AND (current_id=? OR installation=? OR id=(SELECT instance_id FROM skill_versions WHERE record_id=?))
    ORDER BY current_id=? DESC LIMIT 1`
    )
    .get(row.userId, source, row.id, importedSkillSourceIdentity(row), row.id, row.id) as
    Pick<Scope, "instance" | "revision"> | undefined;
  return { owner: row.userId, source, record: row.id, ...identity, version: row.version, done };
}

/** Called in the same savepoint as the withdrawal. New identities have no prior copies. */
export function restrictCopies(repos: Repositories, row: MemoryRow, at: string, fresh = false) {
  const key = cleanupPrefix + row.id;
  const prior = repos.runtime.getKv(key)?.value as Scope | undefined;
  const current = scope(repos, row, fresh);
  if (prior && JSON.stringify({ ...prior, done: fresh }) === JSON.stringify(current)) return;
  repos.runtime.setKv(key, current, at);
}

export function releaseCopies(repos: Repositories, id: string) {
  const key = cleanupPrefix + id;
  const prior = repos.runtime.getKv(key)?.value as Scope | undefined;
  if (!prior) return;
  if (!prior.done) throw new Error("Skill history cleanup pending");
  repos.db.prepare("DELETE FROM runtime_kv WHERE key=?").run(key);
}

export function protectedRecords(db: Database.Database, includeLegacy = false) {
  const { records } = pendingSkillAccess(db);
  const rows = db
    .prepare("SELECT key FROM runtime_kv WHERE key GLOB ?")
    .pluck()
    .all(cleanupPrefix + "*") as string[];
  for (const key of rows) records.add(key.slice(cleanupPrefix.length));
  if (includeLegacy) {
    const restricted = db
      .prepare(
        `SELECT id FROM memories WHERE memory_layer='Skill'
      AND json_extract(properties_json,'$.internal_info.read_only')=1
      AND (memory_value='' OR json_extract(properties_json,'$.internal_info.archive_reason') IN ('invocation_policy','disconnected','policy_unknown')
        OR json_extract(properties_json,'$.internal_info.source_state') IN ('invocation_policy','disconnected','policy_unknown','scan_pending')
        OR json_extract(properties_json,'$.internal_info.frontmatter_error') IS NOT NULL
        OR json_extract(properties_json,'$.internal_info.policy_error') IS NOT NULL
        OR json_extract(properties_json,'$.internal_info.invocation.disable_model_invocation')=1
        OR json_extract(properties_json,'$.internal_info.invocation.allow_implicit_invocation')=0)`
      )
      .pluck()
      .all() as string[];
    for (const id of restricted) records.add(id);
  }
  return records;
}

type Row = Record<string, unknown>;
function record(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function json(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
function targeted(value: unknown, ids: ReadonlySet<string>): boolean {
  return typeof value === "string" && ids.has(value);
}
function references(value: unknown, ids: ReadonlySet<string>): boolean {
  return (
    record(value) &&
    ([value.id, value.targetId, value.refId, value.traceId, value.spanId].some((id) => targeted(id, ids)) ||
      [value.memoryIds, value.memberMemoryIds].some(
        (list) => Array.isArray(list) && list.some((id) => targeted(id, ids))
      ))
  );
}

export function protectPayload<T>(value: T, ids: ReadonlySet<string>, target?: unknown): T {
  if (!ids.size || (!targeted(target, ids) && !references(value, ids))) return value;
  return redactSkillBody(value);
}

export function protectRequest<T>(request: T, ids: ReadonlySet<string>): T {
  if (!ids.size || !record(request) || !record(request.recallEvidence)) return request;
  const evidence = request.recallEvidence;
  const sanitized = { ...evidence };
  for (const key of ["hits", "sections"]) {
    const values = evidence[key];
    if (Array.isArray(values)) sanitized[key] = values.map((value) => protectPayload(value, ids));
  }
  return { ...request, recallEvidence: sanitized };
}

export function protectApi<T extends { inputJson: string; outputJson: string; toolName: string }>(
  input: T,
  ids: ReadonlySet<string>
): T {
  if (!ids.size) return input;
  const output = json(input.outputJson);
  if (!record(output)) return input;
  if (
    input.toolName === "memory_add" &&
    Array.isArray(output.details) &&
    output.details.some((d) => references(d, ids))
  ) {
    output.details = output.details.map((detail) => protectPayload(detail, ids));
    return { ...input, inputJson: redactSkillBodyJson(input.inputJson)!, outputJson: JSON.stringify(output) };
  }
  if (input.toolName !== "memory_search") return input;
  let changed = false;
  for (const key of ["candidates", "filtered", "droppedByLlm"]) {
    const list = output[key];
    if (Array.isArray(list))
      output[key] = list.map((item) => {
        if (!references(item, ids)) return item;
        changed = true;
        return redactSkillBody(item);
      });
  }
  return changed ? { ...input, outputJson: JSON.stringify(output) } : input;
}

const columns = {
  memory_change_log: ["memory_id", "entity_id", "before_json", "after_json"],
  audit_logs: ["target_id", "before_json", "after_json", "meta_json"],
  api_logs: ["tool_name", "input_json", "output_json"],
  recall_events: ["request_json"],
  idempotency_keys: ["key", "response_json"]
} as const;
type Table = keyof typeof columns;

function containsId(value: unknown, ids: ReadonlySet<string>): boolean {
  if (targeted(value, ids)) return true;
  return !!value && typeof value === "object" && Object.values(value).some((child) => containsId(child, ids));
}

/** Shared by export and physical cleanup. null invalidates a read cache, never a prior write. */
export function protectCopy(table: string, row: Row, ids: ReadonlySet<string>): Row | null {
  if (!ids.size) return row;
  switch (table) {
    case "memory_change_log":
    case "audit_logs": {
      const direct = [row.memory_id, row.entity_id, row.target_id].some((id) => targeted(id, ids));
      if (!direct && ![row.before_json, row.after_json, row.meta_json].some((raw) => references(json(raw), ids)))
        return row;
      const next = { ...row };
      for (const key of ["before_json", "after_json", "meta_json"]) {
        if (typeof row[key] === "string") next[key] = redactSkillBodyJson(row[key]);
      }
      return next;
    }
    case "api_logs": {
      const safe = protectApi(
        { toolName: String(row.tool_name), inputJson: String(row.input_json), outputJson: String(row.output_json) },
        ids
      );
      return { ...row, input_json: safe.inputJson, output_json: safe.outputJson };
    }
    case "recall_events": {
      const request = json(row.request_json);
      const safe = protectRequest(request, ids);
      return safe === request || JSON.stringify(request) === JSON.stringify(safe)
        ? row
        : { ...row, request_json: JSON.stringify(safe) };
    }
    case "idempotency_keys": {
      const key = String(row.key);
      if (!containsId(json(row.response_json), ids)) return row;
      if (/^(memory\.search|turn\.start):/.test(key)) return null;
      if (key.startsWith("memory.add:"))
        return { ...row, response_json: redactSkillBodyJson(String(row.response_json)) };
      return row;
    }
    case "embedding_retry_queue":
      return targeted(row.target_id, ids) ? null : row;
    default:
      return row;
  }
}

/** Re-check the exact version and installation in the same transaction as each page.
 * One join for the entire group avoids acquiring and walking each skill's history separately. */
function guardCleanup(db: Database.Database, tasks: Scope[]) {
  const targets = JSON.stringify(tasks);
  const verify = db
    .prepare(
      `SELECT count(*) FROM json_each(?) task
    JOIN runtime_kv k ON k.key=? || json_extract(task.value,'$.record') AND k.value_json=task.value
    JOIN memories m ON m.id=json_extract(task.value,'$.record')
      AND m.version=json_extract(task.value,'$.version') AND m.user_id=json_extract(task.value,'$.owner')
      AND memmy_imported_skill_agent_id(json_extract(m.properties_json,'$.internal_info.source_agent_id'))=json_extract(task.value,'$.source')
    LEFT JOIN skill_instances i ON i.id=json_extract(task.value,'$.instance')
    WHERE json_extract(task.value,'$.instance') IS NULL
       OR (i.owner=m.user_id AND i.source=json_extract(task.value,'$.source')
           AND i.permission_revision=json_extract(task.value,'$.revision'))`
    )
    .pluck();
  return () => {
    if (verify.get(targets, cleanupPrefix) !== tasks.length) throw new Error("Skill cleanup scope changed");
  };
}

/** Keyset pages, one pass per table for every affected installation in this source. */
export function* cleanSkillCopies(
  repos: Repositories,
  owner: string,
  source: string,
  metrics: ScanMetrics
): SkillSteps<void> {
  const { db } = repos;
  const pending = (
    db
      .prepare(
        `SELECT value_json FROM runtime_kv WHERE key GLOB ?
    AND json_extract(value_json,'$.done')=0 AND json_extract(value_json,'$.owner')=? AND json_extract(value_json,'$.source')=?`
      )
      .pluck()
      .all(cleanupPrefix + "*", owner, source) as string[]
  ).map((raw) => JSON.parse(raw) as Scope);
  if (!pending.length) return;
  const tasks: Scope[] = [];
  for (let offset = 0; offset < pending.length; offset += 50) {
    const batch = pending.slice(offset, offset + 50);
    const stale: Scope[] = [];
    for (const item of batch) {
      const row = repos.memories.getWithoutVectors(item.record);
      if (!row || row.userId !== owner || !isImportedSkill(row) || !hasRestrictedImportedSkillContent(row)) continue;
      const current = scope(repos, row, false);
      if (current.source !== source) continue;
      if (JSON.stringify(current) !== JSON.stringify(item)) stale.push(current);
      tasks.push(current);
    }
    if (stale.length) {
      // An interrupted cleanup can outlive a projection or a restricted metadata edit.
      // Refresh only after rechecking that the original row is still restricted.
      yield {
        phase: "history",
        write() {
          for (const item of stale) {
            const row = repos.memories.getWithoutVectors(item.record);
            if (
              !row ||
              !hasRestrictedImportedSkillContent(row) ||
              JSON.stringify(scope(repos, row, false)) !== JSON.stringify(item)
            )
              throw new Error("Skill cleanup target changed");
            restrictCopies(repos, row, new Date().toISOString());
          }
        }
      };
    } else yield;
  }
  if (!tasks.length) return;
  metrics.pending += tasks.length;
  const ids = new Set(tasks.map((item) => item.record));
  const verify = guardCleanup(db, tasks);
  const started = Date.now();
  for (const table of Object.keys(columns) as Table[]) {
    const fields = columns[table];
    const select = db.prepare(
      `SELECT rowid AS cursor,${fields.join(",")} FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 100`
    );
    let cursor = 0;
    for (;;) {
      const rows = select.all(cursor) as (Row & { cursor: number })[];
      if (!rows.length) break;
      metrics.historyRead += rows.length;
      const changes: Array<() => boolean> = [];
      const page = Date.now();
      let end = cursor;
      for (const row of rows) {
        end = row.cursor;
        const next = protectCopy(table, row, ids);
        const changed = fields.filter((field) => next?.[field] !== row[field]);
        if (changed.length) {
          const statement = next
            ? `UPDATE ${table} SET ${changed.map((key) => key + "=?").join(",")}`
            : `DELETE FROM ${table}`;
          const predicate = fields.map((key) => key + " IS ?").join(" AND ");
          const values = next ? changed.map((key) => next[key]) : [];
          changes.push(
            () =>
              db
                .prepare(statement + " WHERE rowid=? AND " + predicate)
                .run(...values, row.cursor, ...fields.map((key) => row[key])).changes === 1
          );
        }
        if (Date.now() - page >= 35) break;
      }
      if (changes.length) {
        let retry = false;
        yield {
          phase: "history",
          write() {
            verify();
            retry = false;
            for (const apply of changes) {
              if (apply()) metrics.historyChanged++;
              else retry = true;
            }
          }
        };
        if (retry) continue;
      } else yield;
      cursor = end;
    }
  }
  for (let offset = 0; offset < tasks.length; offset += 50) {
    const batch = tasks.slice(offset, offset + 50);
    const verifyBatch = guardCleanup(db, batch);
    yield {
      phase: "history",
      write() {
        verifyBatch();
        for (const item of batch) repos.runtime.setKv(cleanupPrefix + item.record, { ...item, done: true });
      }
    };
  }
  metrics.cleaned += tasks.length;
  metrics.pending -= tasks.length;
  metrics.historyMs += Date.now() - started;
}

const SKILL_BODY_KEYS = new Set([
  "memoryValue",
  "memory_value",
  "invocation_guide",
  "invocationGuide",
  "procedure_json",
  "procedureJson",
  "content",
  "snippet",
  "spanGoal",
  "span_goal",
  "sourceText",
  "source_text",
  "summary",
  "description",
  "skill_description",
  "blurb",
  "retrievalBlurb",
  "retrieval_previous",
  "steps",
  "trigger"
]);

/** Blanks every skill-body field of a value, at any depth. */
export function redactSkillBody<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => redactSkillBody(item)) as T;
  if (!record(value)) return value;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    next[key] = SKILL_BODY_KEYS.has(key) ? (typeof child === "string" ? "" : null) : redactSkillBody(child);
  }
  return next as T;
}

export function redactSkillBodyJson(json: string | null): string | null {
  if (json === null) return null;
  try {
    return JSON.stringify(redactSkillBody(JSON.parse(json) as unknown));
  } catch {
    return json;
  }
}
