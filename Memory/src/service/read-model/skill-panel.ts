import { retryVersion } from "../../storage/skill-jobs.js";
import { withdrawnIds } from "../../storage/skill-permissions.js";
import { timePanelStage } from "../panel/skill-timing.js";
import type Database from "better-sqlite3";
import { isConnectionSkill } from "@memmy/agent-source-core";
import type { MemoryDetailItem, MemoryStatus, PanelMemoryListItem, RequestEnvelope } from "../../types.js";
import {
  displayFromRow,
  type Instance,
  type Display,
  type SkillCatalog
} from "../../storage/skill-catalog.js";
import { displayRuleVersion, externalDisplayRule, legacyLabel } from "../../algorithm/skill-presentation.js";
import type { PanelReadModel } from "./panel-read.js";
import { readableGuide } from "../../algorithm/skill-display.js";
import { RAW_SOURCE_SQL, EPISODE_SOURCE_SQL } from "../../storage/memory-relations.js";
import { importedSkillSourceState, isImportedSkill } from "../../storage/imported-skill.js";
import { skillCardOrder, skillSourceOrder } from "../../storage/skill-order.js";
import { MemoryServiceError } from "../../utils/error.js";
import { isRecord } from "../../utils/json.js";
import type { MemoryGetResponse } from "./episode.js";

type Filter = RequestEnvelope & {
  sourceAgent?: string;
  excludedSourceAgents?: string[];
  q?: string;
  status?: MemoryStatus;
};
type Row = Instance & Display;
const select = `FROM skill_instances i JOIN skill_display d ON i.id=d.instance_id
  JOIN skill_defaults g ON i.group_id=g.group_id WHERE i.visible=1
    AND NOT EXISTS(SELECT 1 FROM skill_dirty WHERE id=i.current_id)`;
const validRule = "(d.work_rule=" + externalDisplayRule + " OR (d.work_rule=" + displayRuleVersion + " AND d.rule_version=" + displayRuleVersion + "))";
function visibility(db: Database.Database, input: Filter) {
  const params: string[] = [];
  let where = "";
  const hidden = withdrawnIds(db);
  if (hidden.length) {
    where += " AND i.id NOT IN (SELECT value FROM json_each(?))";
    params.push(JSON.stringify(hidden));
  }
  if (input.namespace?.userId) {
    where += " AND i.owner=?";
    params.push(input.namespace.userId);
  }
  return { params, where };
}

// A source and a search term must match the same installation. They select
// which group to show and which copy to open, not which peers count as active.
function match(input: Filter) {
  const params: string[] = [];
  let where = "";
  if (input.sourceAgent === "memmy-agent") where += " AND i.source IN ('memmy','computer_history')";
  else if (input.sourceAgent) {
    where += " AND i.source=?";
    params.push(input.sourceAgent);
  }
  if (input.excludedSourceAgents?.length) {
    where += " AND i.source NOT IN (SELECT value FROM json_each(?))";
    params.push(JSON.stringify(input.excludedSourceAgents));
  }
  if (input.q?.trim()) {
    where += ` AND (instr(lower(i.name),?)>0 OR (${validRule} AND (instr(lower(coalesce(json_extract(d.title,'$."zh-CN"'),'')),?)>0
      OR instr(lower(coalesce(json_extract(d.title,'$."en-US"'),'')),?)>0
      OR instr(lower(coalesce(json_extract(d.description,'$."zh-CN"'),'') || ' ' || coalesce(json_extract(d.description,'$."en-US"'),'')),?)>0)))`;
    params.push(...Array<string>(4).fill(input.q.trim().toLowerCase()));
  }
  return { params, where };
}

// Apply access restrictions before computing the status, and restrict incremental
// reads to the changed groups. All tabs rank the same representative, including
// when that installation is paused. The live action target is chosen separately.
function candidates(
  db: Database.Database,
  input: Filter,
  columns: string,
  subset?: { groups: string[] } | { instances: string[] }
) {
  const scope = visibility(db, input);
  const filter = match(input);
  const params = [...filter.params, ...scope.params];
  let where = scope.where;
  if (subset) {
    const ids = "SELECT value FROM json_each(?)";
    where += "groups" in subset
      ? ` AND i.group_id IN (${ids})`
      : ` AND i.group_id IN (SELECT group_id FROM skill_instances WHERE id IN (${ids}))`;
    params.push(JSON.stringify("groups" in subset ? subset.groups : subset.instances));
  }
  const status = input.status
    ? `, CASE WHEN max(i.status='activated') OVER (PARTITION BY i.group_id) THEN 'activated'
        WHEN min(i.status='archived') OVER (PARTITION BY i.group_id) THEN 'archived'
        ELSE 'resolving' END AS group_status`
    : "";
  let sql = `SELECT ${columns}, (1${filter.where}) AS matched${status} ${select} ${where}`;
  if (input.status) {
    sql = `SELECT * FROM (${sql}) WHERE group_status=?`;
    params.push(input.status);
  }
  return { sql, params };
}

export function skillMembers(db: Database.Database, input: Filter, groups?: string[]) {
  const { sql, params } = candidates(
    db,
    input,
    "i.id,i.updated_at,i.group_id,(i.id=g.instance_id) AS preferred,(i.source='memmy') AS is_memmy",
    groups && { groups }
  );
  return timePanelStage("members", () => db
    .prepare(
      `SELECT id FROM (
    SELECT id,updated_at,group_id,row_number() OVER (PARTITION BY group_id
      ORDER BY preferred DESC,is_memmy DESC,updated_at DESC,id) AS rank
    FROM (${sql}) WHERE matched) card WHERE rank=1 ORDER BY ${skillCardOrder}`
    )
    .pluck()
    .all(...params) as string[]);
}

export function skillPanelRevision(db: Database.Database) {
  return Number(db.prepare("SELECT coalesce(max(seq),0) FROM skill_panel_changes").pluck().get());
}

/** Only inspect groups touched since this view last checked. A new search hit
 * can come from a previously invisible group, or from a secondary source. */
export function skillPanelDelta(db: Database.Database, since: number, input: Filter, ids: string[]) {
  const revision = skillPanelRevision(db);
  if (revision === since) return;
  const changed = db
    .prepare(
      `SELECT DISTINCT i.group_id,c.kind FROM skill_panel_changes c
    JOIN skill_instances i ON i.id=c.instance_id WHERE c.seq>? AND i.visible=1
    AND (? IS NULL OR i.owner=?)`
    )
    .all(since, input.namespace?.userId ?? null, input.namespace?.userId ?? null) as {
    group_id: string;
    kind: string;
  }[];
  const pages = new Set<number>();
  if (revision < since || changed.some((c) => c.kind === "members")) return { revision, rebuild: true, pages };
  if (!changed.length) return { revision, rebuild: false, pages };
  const groups = changed.map((c) => c.group_id);
  const affected = new Set(
    db
      .prepare(
        `SELECT id FROM skill_instances WHERE visible=1
    AND group_id IN (SELECT value FROM json_each(?))`
      )
      .pluck()
      .all(JSON.stringify(groups))
  );
  const matching = input.q?.trim() || input.status ? new Set(skillMembers(db, input, groups)) : undefined;
  let rebuild = false;
  ids.forEach((id, index) => {
    if (!affected.has(id)) return;
    if (matching && !matching.delete(id)) rebuild = true;
    pages.add(1 + Math.floor(index / 20));
  });
  return { revision, rebuild: rebuild || !!matching?.size, pages };
}
export function skillCount(db: Database.Database, input: Filter) {
  const { sql, params } = candidates(db, input, "i.group_id");
  return Number(
    db
      .prepare(`SELECT count(DISTINCT group_id) FROM (${sql}) WHERE matched`)
      .pluck()
      .get(...params)
  );
}
type Choice = Row & { matched: number };
function choices(db: Database.Database, ids: string[], filter: Filter) {
  const { sql, params } = candidates(db, filter, "i.*,d.*", { instances: ids });
  return db
    .prepare(`SELECT * FROM (${sql}) i ORDER BY ${skillSourceOrder}`)
    .all(...params) as Choice[];
}
function visibleCopy(row: Row) {
  const copy = displayFromRow(row);
  // While startup is checking the previous rule, never publish an unchecked purpose.
  if (row.work_rule !== externalDisplayRule &&
      (row.work_rule !== displayRuleVersion || row.rule_version !== displayRuleVersion))
    return { displayTitle: {}, displayDescription: {} } as typeof copy;
  return copy;
}
function fallback(row: Row) {
  return row.fallback_label && !legacyLabel.test(row.fallback_label) ? row.fallback_label : undefined;
}
function option(row: Row) {
  return {
    instance: row.id,
    record: row.current_id,
    contentRevision: row.content_revision,
    permissionRevision: row.permission_revision,
    source: row.source,
    name: row.name,
    status: row.status,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    version: row.source_version,
    pending: row.display_status === "pending" || row.display_status === "compare" ||
      (!row.work_rule && row.display_status === "ready"),
    retryVersion: row.failure_id ? retryVersion(row, row) : undefined,
    setupIssue: ["failed", "credit_uncertain"].includes(row.display_status) ? row.display_status : undefined,
    fallbackLabel: fallback(row),
    ...visibleCopy(row)
  };
}
function summary(row: Row) {
  const copy = visibleCopy(row);
  return {
    id: row.current_id,
    kind: "skill" as const,
    memoryLayer: "Skill" as const,
    status: row.status,
    title: copy.displayTitle["zh-CN"] || copy.displayTitle["en-US"] || fallback(row) || row.source,
    summary: copy.displayDescription["zh-CN"] || copy.displayDescription["en-US"] || "",
    tags: [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.revision
  };
}
export function skillPage(db: Database.Database, ids: string[], input: Filter): PanelMemoryListItem[] {
  if (!ids.length) return [];
  const rows = timePanelStage("pageQuery", () => choices(db, ids, input));
  const scope = visibility(db, input);
  const availableSources = timePanelStage("pageQuery", () => db
    .prepare("SELECT DISTINCT i.source " + select + scope.where)
    .pluck()
    .all(...scope.params));
  return timePanelStage("assembly", () => assembleSkillPage(ids, rows, availableSources));
}
function assembleSkillPage(ids: string[], rows: Choice[], availableSources: unknown[]): PanelMemoryListItem[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const byGroup = new Map<string, Choice[]>();
  for (const row of rows) {
    const members = byGroup.get(row.group_id) ?? [];
    members.push(row);
    byGroup.set(row.group_id, members);
  }
  return ids.flatMap((id) => {
    const row = byId.get(id);
    if (!row?.matched) return [];
    const members = byGroup.get(row.group_id)!;
    const target =
      row.status === "activated"
        ? row
        : members.find((m) => m.matched && m.status === "activated") ??
          members.find((m) => m.matched && m.status === "resolving") ??
          row;
    return [
      {
        ...summary(row),
        metadata: {
          source: row.source,
          instance: row.id,
          openInstance: target.id,
          availableSources,
          choices: members.map(option)
        }
      }
    ];
  });
}

function unavailable(): never {
  throw new MemoryServiceError("not_found", "Skill unavailable");
}

// A direct skill points at episodes. A policy-derived skill can instead point
// at L1 traces. Resolve their live task binding, never a policy title or a
// same-named task. All four projections share the same owner and membership.
const relatedTasks = `
  WITH anchors AS (SELECT DISTINCT value AS id FROM json_each(@anchors)),
  linked AS (
    SELECT id FROM anchors
    UNION
    SELECT e.id FROM anchors a JOIN memories m ON m.id=a.id
    LEFT JOIN raw_turns r ON r.id=${RAW_SOURCE_SQL}
    JOIN episodes e ON e.id=coalesce(r.episode_id,${EPISODE_SOURCE_SQL})
    WHERE m.memory_layer='L1' AND m.user_id=@owner AND m.deleted_at IS NULL AND m.status!='deleted'
      AND (m.session_id IS NULL OR m.session_id=e.session_id)
      AND (${RAW_SOURCE_SQL} IS NULL OR (r.episode_id=e.id AND r.user_id=@owner AND r.session_id=e.session_id
        AND r.deleted_at IS NULL AND r.redacted_at IS NULL))
  )`;
const liveTasks = " FROM episodes WHERE user_id=@owner AND id IN (SELECT id FROM linked)";

function offset(value = "0") {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) return unavailable();
  return n;
}

function resourceId(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return unavailable();
  }
}

// The catalog maintains readability when a version changes. Exclude deleted
// records and lost evidence as well, without loading historical documents.
const history = ` FROM skill_versions v
  LEFT JOIN skill_guide_upgrade g ON g.instance_id=v.instance_id AND g.original_id=v.record_id
  LEFT JOIN memories m ON m.id=v.record_id
  LEFT JOIN raw_turns r ON r.id=${RAW_SOURCE_SQL}
  WHERE v.instance_id=@instance AND v.record_id!=@current AND v.readable=1
    AND (g.original_body IS NOT NULL OR (m.user_id=@owner AND m.memory_layer='Skill'
      AND m.deleted_at IS NULL AND m.status!='deleted'
      AND (${RAW_SOURCE_SQL} IS NULL OR (r.id IS NOT NULL AND r.deleted_at IS NULL AND r.redacted_at IS NULL
        AND (m.session_id IS NULL OR m.session_id=r.session_id)))))`;

/** Panel-only resource keys. Navigation always resolves from the current instance, never a supplied path. */
export function skillPanelResource(
  catalog: SkillCatalog, key: string, request: RequestEnvelope = {}, panel?: Pick<PanelReadModel, "skillTaskConversation">
): MemoryGetResponse {
  const [, requested, part, argument, page] = key.split(":");
  const id =
    requested && part === "detail" && !catalog.get(requested)
      ? (catalog.repos.db
          .prepare("SELECT id FROM skill_instances WHERE current_id=? AND visible=1")
          .pluck()
          .get(requested) as string | undefined)
      : requested;
  if (!id || !part) return unavailable();
  const db = catalog.repos.db;
  const peerRows = choices(db, [id], request);
  const row = peerRows.find((item) => item.id === id);
  if (!row && part === "access" && catalog.get(id)) {
    // Do not return even a title from the withdrawn instance.
    const peer = peerRows[0];
    if (!peer) return unavailable();
    const item: MemoryDetailItem = {
      ...summary(peer),
      body: "",
      sourceMemoryIds: [],
      metadata: { instance: peer.id, choices: peerRows.map(option) }
    };
    return { ...item, item, refs: {}, etag: peer.id + "-" + peer.revision };
  }
  if (!row) return unavailable();
  const metadata: Record<string, unknown> = { instance: id, source: row.source, choices: peerRows.map(option) };
  const result: MemoryDetailItem = { ...summary(row), body: "", metadata, sourceMemoryIds: [] };
  const binding = { instance: id, current: row.current_id, owner: row.owner };
  const content = part === "access" ? undefined : catalog.content(row);
  if (part !== "access" && !content) return unavailable();
  if (part === "history") {
    metadata.history = db
      .prepare("SELECT v.record_id AS id, v.source_version AS label, v.updated_at AS time" +
        history + " ORDER BY v.updated_at DESC,v.record_id")
      .all(binding);
  } else if (part === "version" && argument) {
    const version = resourceId(argument);
    if (!db.prepare("SELECT 1" + history + " AND v.record_id=@version").get({ ...binding, version }))
      return unavailable();
    const saved = db
      .prepare("SELECT original_body FROM skill_guide_upgrade WHERE instance_id=? AND original_id=?")
      .pluck()
      .get(id, version);
    if (typeof saved === "string" && saved.trim()) {
      result.body = saved;
    } else {
      const older = catalog.repos.memories.getWithoutVectors(version);
      if (!older || older.userId !== row.owner || !older.memoryValue.trim() ||
          importedSkillSourceState(older) !== "present" ||
          isConnectionSkill(String(older.properties.internal_info.source_skill_path), older.memoryValue))
        return unavailable();
      result.body = isImportedSkill(older) ? older.memoryValue : readableGuide(older);
    }
    metadata.versionId = version;
  } else if (content && ["detail", "tasks", "task", "conversation"].includes(part)) {
    const internal = content.row?.properties.internal_info;
    const skill = isRecord(internal?.skill) ? internal.skill : {};
    const anchors = internal?.evidence_anchor_ids ?? skill.evidence_anchor_ids;
    const refs = Array.isArray(anchors) ? anchors.filter((v): v is string => typeof v === "string" && !!v) : [];
    const params = { anchors: JSON.stringify(refs), owner: row.owner };
    if (part === "detail" || part === "tasks") {
      metadata.relatedCount = refs.length
        ? db.prepare(relatedTasks + " SELECT count(*)" + liveTasks).pluck().get(params)
        : 0;
    }
    if (part === "detail") {
      result.body = content.row && !content.data.imported ? readableGuide(content.row) : content.body;
      result.version = content.row?.version ?? row.revision;
      metadata.historyCount = db.prepare("SELECT count(*)" + history).pluck().get(binding);
      metadata.contentLanguage = row.content_language;
      metadata.edited = content.data.edited;
      const evidence = internal?.external_evidence_candidate;
      metadata.sourceChanged = isRecord(evidence) && evidence.source_status === "changed";
    } else if (part === "tasks") {
      metadata.tasks = db.prepare(relatedTasks +
        " SELECT id,coalesce(title,'') AS title,opened_at AS time" + liveTasks +
        " ORDER BY opened_at DESC,id DESC LIMIT 5 OFFSET @offset").all({ ...params, offset: offset(argument) });
    } else {
      const taskId = resourceId(argument ?? "");
      const task = db.prepare(relatedTasks + " SELECT id,summary" + liveTasks + " AND id=@taskId")
        .get({ ...params, taskId }) as {id: string; summary: string | null} | undefined;
      if (!task) return unavailable();
      metadata.taskId = task.id;
      if (part === "task") metadata.taskSummary = task.summary ?? "";
      else if (panel) metadata.conversation = panel.skillTaskConversation(task.id, row.owner, offset(page));
      else return unavailable();
    }
  } else if (part !== "access") return unavailable();
  return { ...result, item: result, refs: {}, etag: id + "-" + row.revision };
}
