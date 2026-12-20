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
import { importedSkillSourceState } from "../../storage/imported-skill.js";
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
function match(db: Database.Database, input: Filter) {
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
  if (input.sourceAgent === "memmy-agent") where += " AND i.source IN ('memmy','computer_history')";
  else if (input.sourceAgent) {
    where += " AND i.source=?";
    params.push(input.sourceAgent);
  }
  if (input.excludedSourceAgents?.length) {
    where += " AND i.source NOT IN (SELECT value FROM json_each(?))";
    params.push(JSON.stringify(input.excludedSourceAgents));
  }
  if (input.status) {
    where += " AND i.status=?";
    params.push(input.status);
  }
  if (input.q?.trim()) {
    where += ` AND (instr(lower(i.name),?)>0 OR (${validRule} AND (instr(lower(coalesce(json_extract(d.title,'$."zh-CN"'),'')),?)>0
      OR instr(lower(coalesce(json_extract(d.title,'$."en-US"'),'')),?)>0
      OR instr(lower(coalesce(json_extract(d.description,'$."zh-CN"'),'') || ' ' || coalesce(json_extract(d.description,'$."en-US"'),'')),?)>0)))`;
    params.push(...Array<string>(4).fill(input.q.trim().toLowerCase()));
  }
  return { params, where };
}

export function skillMembers(db: Database.Database, input: Filter, groups?: string[]) {
  const { params, where } = match(db, input);
  const subset = groups ? " AND i.group_id IN (SELECT value FROM json_each(?))" : "";
  if (groups) params.push(JSON.stringify(groups));
  return timePanelStage("members", () => db
    .prepare(
      `SELECT id FROM (
    SELECT i.id,i.updated_at,i.group_id,row_number() OVER (PARTITION BY i.group_id
      ORDER BY (i.id=g.instance_id) DESC, (i.source='memmy') DESC, i.updated_at DESC, i.id) AS rank
    ${select} ${where} ${subset}) card WHERE rank=1 ORDER BY ${skillCardOrder}`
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
  const { params, where } = match(db, input);
  return Number(
    db
      .prepare("SELECT count(DISTINCT i.group_id) " + select + where)
      .pluck()
      .get(...params)
  );
}
function choices(db: Database.Database, ids: string[], filter: Filter) {
  const { params, where } = match(db, filter);
  return db
    .prepare(
      `SELECT i.*,d.* ${select} ${where}
    AND i.group_id IN (SELECT group_id FROM skill_instances WHERE id IN (SELECT value FROM json_each(?)))
    ORDER BY ${skillSourceOrder}`
    )
    .all(...params, JSON.stringify(ids)) as Row[];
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
  const scope = match(db, { namespace: input.namespace });
  const availableSources = timePanelStage("pageQuery", () => db
    .prepare("SELECT DISTINCT i.source " + select + scope.where)
    .pluck()
    .all(...scope.params));
  return timePanelStage("assembly", () => assembleSkillPage(ids, rows, availableSources));
}
function assembleSkillPage(ids: string[], rows: Row[], availableSources: unknown[]): PanelMemoryListItem[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const byGroup = new Map<string, Row[]>();
  for (const row of rows) {
    const members = byGroup.get(row.group_id) ?? [];
    members.push(row);
    byGroup.set(row.group_id, members);
  }
  return ids.flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    return [
      {
        ...summary(row),
        metadata: {
          source: row.source,
          instance: row.id,
          availableSources,
          choices: byGroup.get(row.group_id)!.map(option)
        }
      }
    ];
  });
}

function unavailable(): never {
  throw new MemoryServiceError("not_found", "Skill unavailable");
}

/** Panel-only resource keys. Navigation always resolves from the current instance, never a supplied path. */
export function skillPanelResource(catalog: SkillCatalog, key: string): MemoryGetResponse {
  const [, requested, part, version] = key.split(":");
  const id =
    requested && part === "detail" && !catalog.get(requested)
      ? (catalog.repos.db
          .prepare("SELECT id FROM skill_instances WHERE current_id=? AND visible=1")
          .pluck()
          .get(requested) as string | undefined)
      : requested;
  if (!id || !part) return unavailable();
  const db = catalog.repos.db;
  const peerRows = choices(db, [id], {});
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
  const history = " FROM skill_versions WHERE instance_id=? AND record_id!=? AND readable=1";
  if (part === "history") {
    metadata.history = db
      .prepare(
        "SELECT record_id AS id, source_version AS label, updated_at AS time" +
          history +
          " ORDER BY updated_at DESC,record_id"
      )
      .all(id, row.current_id);
  } else if (part === "version" && version) {
    if (!db.prepare("SELECT 1" + history + " AND record_id=?").get(id, row.current_id, version))
      return unavailable();
    const saved = db
      .prepare("SELECT original_body FROM skill_guide_upgrade WHERE instance_id=? AND original_id=?")
      .pluck()
      .get(id, version);
    if (typeof saved === "string" && saved.trim()) {
      result.body = saved;
      return { ...result, item: result, refs: {}, etag: version };
    }
    const older = catalog.repos.memories.getWithoutVectors(version);
    if (
      !older ||
      older.userId !== row.owner ||
      !older.memoryValue.trim() ||
      importedSkillSourceState(older) !== "present" ||
      isConnectionSkill(String(older.properties.internal_info.source_skill_path), older.memoryValue) ||
      !catalog.repos.memories.visibleEvidenceIds([version], true).has(version)
    )
      return unavailable();
    result.body = older.memoryValue;
  } else if (part === "detail") {
    const content = catalog.content(row);
    if (!content) return unavailable();
    result.body = content.body;
    result.version = content.row?.version ?? row.revision;
    metadata.historyCount = db
      .prepare("SELECT count(*)" + history)
      .pluck()
      .get(id, row.current_id);
    metadata.trigger = content.data.triggerContext;
    metadata.contentLanguage = row.content_language;
    metadata.edited = content.data.edited;
    const internal = content.row?.properties.internal_info;
    const evidence = internal?.external_evidence_candidate;
    metadata.sourceChanged = isRecord(evidence) && evidence.source_status === "changed";
    if (row.source === "memmy" && Array.isArray(internal?.evidence_anchor_ids)) {
      const related = internal.evidence_anchor_ids.slice(0, 10).flatMap((id) => {
        if (typeof id !== "string") return [];
        const episode = catalog.repos.runtime.getEpisode(id);
        if (!episode || episode.userId !== row.owner) return [];
        return [{ title: episode.title, summary: episode.summary }];
      });
      if (related.length) metadata.related = related;
    }
    const refs = internal?.source_policy_ids;
    if (!metadata.related && row.source === "memmy" && Array.isArray(refs)) {
      const related = catalog.repos.memories
        .getManyForDisplay(refs.filter((ref): ref is string => typeof ref === "string"))
        .filter(
          (ref) =>
            ref.memoryLayer === "L2" &&
            ref.userId === row.owner &&
            catalog.repos.memories.visibleEvidenceIds([ref.id], true).has(ref.id)
        );
      result.sourceMemoryIds = related.map((item) => item.id);
      metadata.related = related.map((item) => ({ title: item.info.title, summary: item.info.summary }));
    }
  } else if (part !== "access") return unavailable();
  return { ...result, item: result, refs: {}, etag: id + "-" + row.revision };
}
