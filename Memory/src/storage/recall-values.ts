import type Database from "better-sqlite3";
import { visit } from "jsonc-parser";
import { OBSERVATION_MEMORY_SCHEMA_VERSION } from "../service/observation-memory-state.js";
import { isRecord, parseJson } from "../utils/json.js";

// Only follow known storage paths. A business object (e.g. info.order) can
// legitimately have its own value, status, source, input or signature.
const provenance = new Set([
  "memory_id", "turn_id", "raw_turn_id", "episode_id", "project_id", "profile_id", "session_id",
  "user_id", "agent_id", "app_id", "conversation_id", "workspace_id", "tool_call_id", "tenant_id", "namespace_key",
  "source", "source_memory_ids", "source_raw_turn_id", "source_trace_id", "source_trace_ids", "source_feedback_ids",
  "source_episode_ids", "source_repair_ids", "native_origin_v1", "legacy_import",
  "capture_origin", "memory_kind", "memory_layer", "memory_type", "status", "ts", "time_zone",
  "created_at", "updated_at", "deleted_at", "observed_at", "step_index", "sub_step_total", "raw_span",
  "scope_key", "policy_eligible", "evidence_status", "evidence_status_scope", "assistant_evidence_status"
]);
const computation = new Set([
  "alpha", "priority", "value", "reward", "r_human", "r_task", "reward_reason", "unit_version",
  "schema_version", "plugin_algorithm", "hash", "content_hash",
  "trajectory_hash", "signature", "embedding", "embedding_model", "embedding_provider", "embedding_dim",
  "vec_summary", "vec_action", "agent_thinking", "reflection", "reflection_source", "reflection_reason",
  "reflection_scored_at", "summary_deferred_until_reflection", "usable"
]);
const internalOnly = new Set(["capture_decision", "span_replacement", "span_generated_content_hash"]);
const spanOnly = new Set(["span_index", "tool_call_start", "tool_call_end", "derived"]);
const toolFields = new Set([
  "id", "call_id", "tool_call_id", "status", "success", "started_at", "ended_at", "duration_ms",
  "input", "output", "thinking_before"
]);
const systemTags = new Set([
  "trace", "compact", "summary", "derived", "span", "big-turn", "work_memory", "agent-source",
  "manual", "legacy-chunk", "external-evidence"
]);

type Scope = "properties" | "info" | "internal" | "trace" | "span" | "tool" | "claim" | "tags" | "business";

function childScope(scope: Scope, name: string): Scope | undefined {
  if (scope === "business" || scope === "tags") return "business";
  // Older traces and tool payloads use both camelCase and snake_case.
  const key = name.replace(/[A-Z]/g, letter => "_" + letter.toLowerCase());
  if (scope === "tool") return toolFields.has(key) ? undefined : "business";
  if (key === "tags") return "tags";
  if (scope === "properties") {
    if (key === "info") return "info";
    if (key === "internal_info") return "internal";
    if (key === "memory_type" || key === "status") return;
    return "business";
  }
  if (provenance.has(key)) return;
  if (scope === "info") return key === "r_human" ? undefined : "business";
  if (scope === "claim") return key === "source_role" || key === "key" ? undefined : "business";
  if (computation.has(key)) return;
  if (scope === "internal") {
    if (internalOnly.has(key)) return;
    if (key === "trace" || key === "span") return key;
    if (key === "claims") return "claim";
  }
  if (scope === "trace" && key === "key") return;
  if (scope === "span" && spanOnly.has(key)) return;
  if (key === "tool_calls") return "tool";
  return "business";
}

// JSON.parse rounds large unquoted order numbers. Quote number tokens on
// affected rows before decoding, without touching digits inside strings.
function decode(text: unknown): unknown {
  if (typeof text !== "string") return;
  if (!/(?:^|[\[,:])\s*-?(?:[\d.]{16}|[\d.]+[eE])/.test(text)) return parseJson(text, undefined);
  let start = 0;
  let result = "";
  visit(text, {
    onLiteralValue(value, offset, length) {
      if (typeof value !== "number") return;
      result += text.slice(start, offset) + '"' + text.slice(offset, offset + length) + '"';
      start = offset + length;
    }
  });
  return parseJson(result + text.slice(start), undefined);
}

function collect(value: unknown, scope: Scope, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collect(item, scope, out);
  } else if (isRecord(value)) {
    // Import and reward updates also mirror their score pair into info.
    const scores = scope === "info" && Object.hasOwn(value, "value") && Object.hasOwn(value, "priority");
    for (const key of Object.keys(value)) {
      if (scores && (key === "value" || key === "priority")) continue;
      const child = childScope(scope, key);
      if (child) collect(value[key], child, out);
    }
  } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const text = String(value);
    if (text && !(scope === "tags" && systemTags.has(text.trim().toLowerCase()))) out.push(text);
  }
}

export function recallValues(infoJson: unknown, propertiesJson: unknown, tagsJson: unknown) {
  const info: string[] = [];
  const properties: string[] = [];
  const tags: string[] = [];
  const props = decode(propertiesJson);
  // If the discriminator cannot be read, never expose raw History by guessing.
  if (!isRecord(props)) return {info, properties, tags};
  const internal = props.internal_info ?? props.internalInfo;
  const data = decode(infoJson);
  if (isRecord(internal) && (internal.memory_kind ?? internal.memoryKind) === "observed_activity") {
    for (const key of ["title", "summary"]) {
      if (isRecord(data) && typeof data[key] === "string") info.push(data[key]);
      if (typeof internal[key] === "string") properties.push(internal[key]);
    }
  } else {
    collect(data, "info", info);
    collect(props, "properties", properties);
    collect(decode(tagsJson), "tags", tags);
  }
  return {info, properties, tags};
}

// A pending/skipped History row still carries the raw screen text in its
// body. Restrict that body to the same processed generation as retrieval.
export function recallBodyVisibleSql(slim = false): string {
  const kind = slim ? "shortlist.kind" : "json_extract(memories.properties_json, '$.internal_info.memory_kind')";
  return `(${kind} IS NOT 'observed_activity' OR (
    json_extract(memories.properties_json, '$.internal_info.observation_memory.schema_version') = ${OBSERVATION_MEMORY_SCHEMA_VERSION}
    AND json_extract(memories.properties_json, '$.internal_info.observation_memory.status') = 'processed'))`;
}

type Values = ReturnType<typeof recallValues>;

/** Owned by one search. Compare inputs too: a maintenance update can keep the version. */
export class RecallValueCache {
  private readonly rows = new Map<string, {info: string; props: string; tags: string; values: Values}>();
  private size = 0;
  parsed = 0;
  rejected = 0;

  read(id: string, info: string, props: string, tags: string): Values {
    const entry = this.rows.get(id);
    if (entry && entry.info === info && entry.props === props && entry.tags === tags) return entry.values;
    const values = recallValues(info, props, tags);
    this.parsed++;
    // Bound the lifetime and space of raw inputs, including large tool traces.
    const length = info.length + props.length + tags.length;
    if (length <= 1_048_576) {
      if (this.size + length > 2_097_152 || this.rows.size >= 1024) {
        this.rows.clear();
        this.size = 0;
      }
      this.rows.set(id, {info, props, tags, values});
      this.size += length;
    }
    return values;
  }
}

// A negative raw test is safe for literal substrings. Escaped scalars and
// decimals that may stringify differently must reach the canonical decoder.
function rawMatcher(terms: readonly string[]): (raw: string) => boolean {
  if (!terms.length) return () => false;
  if (terms.some(term => term.includes("\0") || term.length > 128)) return () => true;
  const literal = new RegExp(terms.map(t => t.replace(/[.*+?^$()|[\]\\]/g, "\\$&")).join("|"), "i");
  const escaped = terms.some(t => /[\x00-\x1f"\\/]/.test(t));
  // A substring of a JS number can contain at most one decimal point.
  const numeric = terms.some(t => /^[0-9e.+-]+$/i.test(t) && t.indexOf(".") === t.lastIndexOf("."));
  return raw => literal.test(raw) || raw.includes("\\u") || (escaped && raw.includes("\\")) ||
    (numeric && /(?:^|[:,\[])\s*-?\d+[.eE]/.test(raw));
}

interface ValueScan {
  tags?: (raw: string) => boolean;
  json: (raw: string) => boolean;
  cache: RecallValueCache;
}

// SQLite calls the generator synchronously. Install the compiled tests only
// for the duration of this statement and restore a nested caller on exit.
const scans = new WeakMap<Database.Database, ValueScan>();

export function withRecallValueScan<T>(
  db: Database.Database, terms: string[], jsonTerms: string[], includeTags: boolean,
  cache: RecallValueCache, run: () => T
): T {
  const previous = scans.get(db);
  scans.set(db, {tags: includeTags ? rawMatcher(terms) : undefined, json: rawMatcher(jsonTerms), cache});
  try {
    return run();
  } finally {
    if (previous) scans.set(db, previous);
    else scans.delete(db);
  }
}

export function registerRecallValues(db: Database.Database): void {
  db.table("memmy_recall_values", {
    directOnly: true,
    columns: ["text_value", "is_tag"],
    parameters: ["memory_id", "info_input", "properties_input", "tags_input"],
    *rows(id, info, properties, tags) {
      const scan = scans.get(db);
      if (!scan || typeof id !== "string" || typeof info !== "string" ||
        typeof properties !== "string" || typeof tags !== "string") return;
      if (!scan.tags?.(tags) && !scan.json(info) && !scan.json(properties)) {
        scan.cache.rejected++;
        return;
      }
      const values = scan.cache.read(id, info, properties, tags);
      if (scan.tags) for (const text of values.tags) yield [text, 1];
      for (const text of values.info) yield [text, 0];
      for (const text of values.properties) yield [text, 0];
    }
  });
}
