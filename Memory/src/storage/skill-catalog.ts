import { hideSkill, withdrawnIds } from "./skill-permissions.js";
import { displayGeneration, planSkillJobs, retireSkillJobs } from "./skill-jobs.js";
import { orderSkillJobs, skillDefaultJoin, skillInstanceOrder } from "./skill-order.js";
import { savedSkillLanguage, localizeGuide } from "../algorithm/skill-display.js";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isConnectionSkill,
  readOwnedFile,
  readRecordedEntry,
  recordedHash,
  recordedOwner,
  recordedSession,
  type RecordedEntry
} from "@memmy/agent-source-core";
import type { Repositories } from "./repositories.js";
import type { MemoryRow } from "../types.js";
import { isRecord } from "../utils/json.js";
import { normalizeAgentIdKey } from "../utils/agent-source-id.js";
import { DEVICE_MEMORY_OWNER } from "../service/namespace/memory-owner.js";
import { isHistoryEvidenceSkill } from "../service/evidence/history-skill-policy.js";
import {
  importedSkillSourceIdentity,
  importedSkillArchiveReason,
  importedSkillSourceState,
  isImportedSkill,
  normalizeSkillName
} from "./imported-skill.js";
import {
  completeDisplay,
  displayInput,
  displayRuleVersion,
  externalDisplayRule,
  legacyLabel,
  temporaryObject,
  extractedDisplay,
  mergeDisplay,
  storedPresentation,
  text,
  validPresentation,
  type DisplayInput
} from "../algorithm/skill-presentation.js";

export interface Instance {
  id: string;
  current_id: string;
  group_id: string;
  name: string;
  status: MemoryRow["status"];
  owner: string;
  source: string;
  installation: string;
  visible: number;
  revision: number;
  content_revision: number;
  permission_revision: number;
  updated_at: string;
  created_at: string;
  source_version: string | null;
  content_language: string | null;
}
export interface Display {
  schema_version: number;
  rule_version: number;
  work_rule: number;
  issues_json: string | null;
  generation_json: string | null;
  failure_id: string | null;
  repair_pending: number;
  fallback_label: string | null;
  current_content_hash: string;
  display_source_hash: string | null;
  display_source: string;
  generated_at: number | null;
  display_status: string;
  title: string;
  description: string;
  due: number | null;
  attempts: number;
  lease: string | null;
}
export const displayFromRow = storedPresentation;

export function eligibleSkill(memory: MemoryRow) {
  const internal = memory.properties.internal_info;
  const origin = internal.external_evidence_candidate;
  if (
    memory.memoryLayer !== "Skill" ||
    memory.deletedAt ||
    memory.status === "deleted" ||
    internal.source_kind === "plugin" ||
    !memory.memoryValue.trim() ||
    internal.source_review_required === true ||
    (isRecord(origin) && origin.source_status === "deleted")
  )
    return false;
  if (!isImportedSkill(memory)) return true;
  const reason = importedSkillArchiveReason(memory);
  return (
    (!reason || reason === "user") &&
    !internal.superseded_by_skill_id &&
    importedSkillSourceState(memory) === "present" &&
    !isConnectionSkill(
      String(internal.source_skill_path ?? importedSkillSourceIdentity(memory)),
      memory.memoryValue
    )
  );
}

export function skillSource(row: MemoryRow) {
  if (isHistoryEvidenceSkill(row)) return "computer_history";
  const internal = row.properties.internal_info;
  if (isImportedSkill(row)) return normalizeAgentIdKey(String(internal.source_agent_id ?? row.agentId ?? "other"));
  return (internal.generated_by_memory_base && !internal.external_evidence_candidate) ||
    !row.agentId ||
    row.agentId === "memmy-agent"
    ? "memmy"
    : normalizeAgentIdKey(row.agentId);
}
function nameGroup(owner: string, name: string) {
  return JSON.stringify([owner, "name", normalizeSkillName(name)]);
}
function versionLabel(value: unknown) {
  const label = text(value);
  return !label || /^[a-f\d]{16,}$/i.test(label) ? null : label;
}

/** This projection only processes changed records. Documents never enter the panel cache. */
export class SkillCatalog {
  private get db() {
    return this.repos.db;
  }
  recovered = false;
  private orderChanged = false;
  private recorded = new Map<string, RecordedEntry>();
  private signatures = new Map<string, string>();
  constructor(
    readonly repos: Repositories,
    readonly appDatabase?: string,
    private readonly wakeWorker?: () => void,
    private readonly local = true
  ) {}

  get(id: string) {
    return this.db.prepare("SELECT * FROM skill_instances WHERE id=?").get(id) as Instance | undefined;
  }
  display(id: string) {
    return this.db.prepare("SELECT * FROM skill_display WHERE instance_id=?").get(id) as Display | undefined;
  }
  private registration(id: string, owner: string, source: string, installation: string) {
    const previous = this.db
      .prepare("SELECT i.* FROM skill_versions v JOIN skill_instances i ON i.id=v.instance_id WHERE v.record_id=?")
      .get(id) as Instance | undefined;
    if (previous && previous.owner === owner && previous.source === source) return previous;
    if (previous) this.remove(id);
    return this.db
      .prepare("SELECT * FROM skill_instances WHERE owner=? AND source=? AND installation=?")
      .get(owner, source, installation) as Instance | undefined;
  }
  private retire(id: string) {
    const instance = this.db.prepare("SELECT id FROM skill_instances WHERE current_id=?").pluck().get(id);
    if (typeof instance === "string") {
      retireSkillJobs(this.repos, instance);
      this.orderChanged = true;
    }
  }
  private remove(id: string) {
    this.retire(id);
    this.db.prepare("DELETE FROM skill_instances WHERE current_id=?").run(id);
    this.db.prepare("DELETE FROM skill_versions WHERE record_id=?").run(id);
  }
  private hide(id: string) {
    hideSkill(this.repos, id);
    this.orderChanged = true;
  }
  // Recheck unfinished projections, including those written by the pre-queue build.
  // No transaction spans a yield, a comparison worker or an LLM call.
  *recover(pageSize: number) {
    if (!this.local) return;
    // A superseded import can precede its current record by several pages.
    // Leave history dirty until every live installation has an identity.
    const page = this.db.prepare("SELECT id FROM skill_dirty WHERE id>? ORDER BY id LIMIT ?").pluck();
    let cursor = "";
    for (;;) {
      const ids = page.all(cursor, pageSize) as string[];
      if (!ids.length) break;
      this.sync({ livePage: ids });
      cursor = ids[ids.length - 1]!;
      yield;
    }
    while (this.sync({ limit: pageSize })) yield;
    this.repos.transaction(() => this.defaults());
    // Take a lightweight ordered worklist after all groups have a default.
    // Recheck each identity and its permissions in the individual batch.
    const pending = this.db
      .prepare(
        `SELECT i.id FROM skill_instances i ${skillDefaultJoin}
        LEFT JOIN skill_display d ON d.instance_id=i.id
        LEFT JOIN skill_guide_upgrade u ON u.instance_id=i.id
        WHERE i.visible=1 AND (d.instance_id IS NULL OR d.display_status!='ready'
          OR d.work_rule=0 OR d.due IS NOT NULL OR d.lease IS NOT NULL OR u.due IS NOT NULL)
        ORDER BY ${skillInstanceOrder}`
      )
      .pluck()
      .all() as string[];
    for (let offset = 0; offset < pending.length; offset += pageSize) {
      const ids = pending.slice(offset, offset + pageSize);
      this.repos.transaction(() => {
        for (const id of ids) this.reconcileJobs(id);
      });
      yield;
    }
    // Once per rule revision, check the original input even for complete, model-labelled
    // projections. Older versions could mix retrieved prose and generated translations.
    const ready = this.db.prepare(`SELECT i.id,d.title,d.description,d.rule_version FROM skill_instances i
      JOIN skill_display d ON i.id=d.instance_id WHERE i.visible=1 AND i.id>?
      AND d.display_status='ready' ORDER BY i.id LIMIT ?`);
    cursor = "";
    for (;;) {
      const rows = ready.all(cursor, pageSize) as {
        id: string;
        title: string;
        description: string;
        rule_version: number;
      }[];
      if (!rows.length) break;
      const broken = rows.filter(
        (r) => r.rule_version < displayRuleVersion || !completeDisplay(storedPresentation(r))
      );
      if (broken.length)
        this.repos.transaction(() => {
          for (const row of broken) this.reconcileJobs(row.id);
        });
      cursor = rows[rows.length - 1]!.id;
      yield;
    }
    // HTTP manual, scan and background admissions share the startup barrier.
    // Include unclaimed jobs from the previous build before releasing it.
    this.repos.transaction(() => orderSkillJobs(this.repos));
    this.recovered = true;
  }
  reconcileJobs(id: string) {
    const item = this.get(id);
    if (!this.local || !item?.visible || withdrawnIds(this.db).includes(id)) return;
    const current = this.content(item);
    if (!current) {
      this.hide(item.current_id);
      return;
    }
    const display = this.display(id);
    if (!display || display.current_content_hash !== current.data.hash) {
      if (current.row) this.acceptMemory(current.row);
      else this.put(item, current.data, item);
      return;
    }
    this.updateDisplay(item, current.data, item, display, true);
    this.plan(item, this.display(id)!, current.data, current.row);
  }
  private wakePending = false;
  private plan(item: Instance, display: Display, data: DisplayInput, row?: MemoryRow, editedNow = false) {
    if (!this.local || !planSkillJobs(this.repos, item, display, data, row, editedNow)) return;
    this.orderChanged = true;
    if (this.wakePending || !this.wakeWorker) return;
    // Nested catalog transactions commit synchronously. Coalesce all notifications
    // from one producer before rearming the existing idle/continuous worker.
    this.wakePending = true;
    queueMicrotask(() => {
      this.wakePending = false;
      this.wakeWorker?.();
    });
  }
  sync(options: { limit?: number; editedId?: string; livePage?: string[] } = {}) {
    const dirty =
      options.livePage ??
      (this.db
        .prepare("SELECT id FROM skill_dirty LIMIT ?")
        .pluck()
        .all(options.limit ?? -1) as string[]);
    const recordings = this.recordingChanges();
    if (!dirty.length && !recordings) return false;
    this.repos.transaction(() => {
      const visible = this.repos.memories.visibleEvidenceIds(dirty, true);
      const histories: MemoryRow[] = [];
      for (const id of dirty) {
        const row = this.repos.memories.getWithoutVectors(id);
        if (!row || row.status === "deleted" || row.memoryLayer !== "Skill") this.remove(id);
        else if (
          importedSkillArchiveReason(row) === "superseded" ||
          row.properties.internal_info.superseded_by_skill_id
        ) {
          if (options.livePage) continue;
          histories.push(row);
        } else if (!visible.has(id) || !eligibleSkill(row)) this.hide(id);
        else this.acceptMemory(row, options.editedId === row.id);
        this.db.prepare("DELETE FROM skill_dirty WHERE id=?").run(id);
      }
      for (const row of histories) {
        const internal = row.properties.internal_info;
        const source = skillSource(row);
        const instance = this.registration(row.id, row.userId, source, importedSkillSourceIdentity(row));
        if (!instance || instance.current_id === row.id) {
          this.hide(row.id);
          continue;
        }
        const readable =
          visible.has(row.id) &&
          row.memoryValue.trim() &&
          importedSkillSourceState(row) === "present" &&
          !isConnectionSkill(String(internal.source_skill_path ?? ""), row.memoryValue);
        this.recordVersion(
          instance.id,
          row.id,
          readable ? 1 : 0,
          versionLabel(internal.source_skill_version),
          text(internal.source_modified_at, row.createdAt)
        );
      }
      if (recordings) this.syncRecordings(recordings);
      if (!options.livePage) {
        this.defaults();
        if (this.local && !options.limit && this.orderChanged) orderSkillJobs(this.repos);
      }
    });
    this.orderChanged = false;
    if (recordings) {
      this.signatures = recordings.next;
      this.recorded = recordings.records;
    }
    return true;
  }
  // Name grouping is independent of the installation identity. Only a complete,
  // byte-identical file can link two different directory-derived names.
  private regroupCopies() {
    const names = this.db
      .prepare(
        "SELECT i.owner,i.name,d.copy_key FROM skill_derived_names d JOIN skill_instances i ON i.id=d.instance_id WHERE i.visible=1"
      )
      .all() as { owner: string; name: string; copy_key: string }[];
    const aliases = new Map<string, string>(),
      copies = new Map<string, string>();
    const canonical = (name: string) => {
      while (aliases.has(name)) name = aliases.get(name)!;
      return name;
    };
    for (const row of names) {
      const key = JSON.stringify([row.owner, row.copy_key]);
      const group = canonical(nameGroup(row.owner, row.name));
      const other = canonical(copies.get(key) ?? group);
      if (other !== group) aliases.set(group > other ? group : other, group > other ? other : group);
      copies.set(key, group);
    }
    if (
      !aliases.size &&
      !this.db.prepare("SELECT 1 FROM skill_instances WHERE json_extract(group_id,'$[1]')='copy' LIMIT 1").get()
    )
      return;
    const items = this.db
      .prepare("SELECT id,owner,name,group_id FROM skill_instances WHERE visible=1")
      .all() as Instance[];
    const update = this.db.prepare("UPDATE skill_instances SET group_id=? WHERE id=?");
    const members = new Set(Array.from(aliases.values(), canonical));
    for (const item of items) {
      const base = canonical(nameGroup(item.owner, item.name));
      const group = members.has(base) ? JSON.stringify([item.owner, "copy", base]) : base;
      if (group !== item.group_id) update.run(group, item.id);
    }
  }
  private defaults() {
    this.regroupCopies();
    // Preserve a user's valid representative across a rename or a confirmed copy.
    this.db.exec(
      "INSERT OR IGNORE INTO skill_defaults SELECT i.group_id,i.id FROM skill_instances i JOIN skill_defaults d ON i.id=d.instance_id WHERE i.visible=1 AND d.group_id!=i.group_id ORDER BY i.id"
    );
    this.db.exec(`DELETE FROM skill_defaults WHERE NOT EXISTS (SELECT 1 FROM skill_instances i
      WHERE i.id=skill_defaults.instance_id AND i.group_id=skill_defaults.group_id AND i.visible=1);
      INSERT OR IGNORE INTO skill_defaults(group_id,instance_id)
      SELECT group_id,id FROM skill_instances WHERE visible=1
      ORDER BY (source='memmy') DESC, updated_at DESC, id`);
  }
  private recordVersion(instance: string, id: string, readable: number, version: string | null, at: string) {
    this.db
      .prepare(
        `INSERT INTO skill_versions VALUES(?,?,?,?,?) ON CONFLICT(record_id) DO UPDATE SET
      readable=excluded.readable, source_version=excluded.source_version, updated_at=excluded.updated_at
      WHERE instance_id=excluded.instance_id`
      )
      .run(id, instance, readable, version, at);
  }
  private acceptMemory(row: MemoryRow, editedNow = false) {
    const source = skillSource(row);
    const internal = row.properties.internal_info;
    const external = isImportedSkill(row);
    const installation = external ? importedSkillSourceIdentity(row) : row.id;
    const prev = this.registration(row.id, row.userId, source, installation);
    const input = displayInput(row.memoryValue, row);
    const name = input.name || text(internal.title, row.info.title, input.title);
    const key = normalizeSkillName(name);
    if (!key) {
      this.hide(row.id);
      return;
    }
    const fromDirectory = external && internal.name_declared === false;
    // Do not temporarily split a copy group on a statistics-only refresh.
    const group = prev?.name === name ? prev.group_id : nameGroup(row.userId, name);
    const id = prev?.id ?? randomUUID();
    const version = versionLabel(internal.source_skill_version);
    this.put(
      {
        id,
        current_id: row.id,
        group_id: group,
        owner: row.userId,
        source,
        name,
        installation,
        status: row.status,
        visible: 1,
        created_at: prev?.created_at ?? row.createdAt,
        updated_at: text(internal.source_modified_at, row.updatedAt),
        source_version: version,
        content_language: external
          ? input.language
          : text(internal.contentLanguage, savedSkillLanguage(row), prev?.content_language, input.language) ||
            null,
        revision: (prev?.revision ?? 0) + 1
      },
      input,
      prev,
      row,
      editedNow
    );
    if (fromDirectory)
      this.db
        .prepare("INSERT OR REPLACE INTO skill_derived_names VALUES(?,?)")
        .run(id, recordedHash(row.memoryValue));
    else this.db.prepare("DELETE FROM skill_derived_names WHERE instance_id=?").run(id);
    this.recordVersion(id, row.id, 1, version, text(internal.source_modified_at, row.createdAt));
  }
  private put(
    next: Omit<Instance, "content_revision" | "permission_revision">,
    data: DisplayInput,
    previous?: Instance,
    row?: MemoryRow,
    editedNow = false
  ) {
    const old = this.display(next.id);
    const same = old?.current_content_hash === data.hash;
    const item = {
      ...next,
      content_revision:
        (previous?.content_revision ?? 0) + Number(!same || previous?.current_id !== next.current_id),
      permission_revision: (previous?.permission_revision ?? 0) + Number(!previous?.visible)
    };
    if (same && previous) item.updated_at = previous.updated_at;
    if (
      !previous?.visible ||
      !same ||
      previous.group_id !== item.group_id ||
      previous.current_id !== item.current_id
    )
      this.orderChanged = true;
    this.db
      .prepare(
        `INSERT INTO skill_instances(id,owner,source,installation,current_id,group_id,name,status,visible,revision,
      created_at,updated_at,content_language,source_version,content_revision,permission_revision) VALUES(@id,@owner,@source,@installation,@current_id,@group_id,@name,
      @status,@visible,@revision,@created_at,@updated_at,@content_language,@source_version,@content_revision,@permission_revision)
      ON CONFLICT(id) DO UPDATE SET current_id=excluded.current_id,installation=excluded.installation,
      group_id=excluded.group_id,name=excluded.name,status=excluded.status,visible=1,revision=excluded.revision,
      content_revision=excluded.content_revision,permission_revision=excluded.permission_revision,
      updated_at=excluded.updated_at,content_language=excluded.content_language,source_version=excluded.source_version`
      )
      .run(item);
    this.updateDisplay(item, data, previous, old, same);
    this.plan(item, this.display(item.id)!, data, row, editedNow);
  }
  private updateDisplay(
    item: Instance,
    data: DisplayInput,
    previous: Instance | undefined,
    old: Display | undefined,
    same: boolean
  ) {
    const rule = data.imported ? externalDisplayRule : displayRuleVersion;
    const upgrade =
      data.imported &&
      old &&
      (old.work_rule !== rule || (old.display_status === "ready" && old.rule_version !== rule));
    if (upgrade) {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO skill_display_legacy SELECT instance_id,display_source_hash,rule_version," +
            "title,description,display_source,generated_at FROM skill_display WHERE instance_id=?"
        )
        .run(item.id);
    }
    const native = !data.imported && completeDisplay(data.native);
    const reusable = !upgrade && old?.display_source_hash === data.hash;
    const generation = old && displayGeneration(old);
    if (same && generation?.rule === rule) return;
    // A second edit compares against the last successful copy, never partial
    // fields from a discarded generation.
    const saved = old && !upgrade ? generation?.original ?? storedPresentation(old, data.retrieval) : undefined;
    const manual = data.edited && !reusable && !!old?.display_source_hash && saved && completeDisplay(saved);
    // Never replace the successful comparison baseline for a previously accepted small edit.
    if (manual && same && previous?.visible) {
      if (old.rule_version < displayRuleVersion || !old.work_rule)
        this.db
          .prepare("UPDATE skill_display SET rule_version=?,work_rule=1 WHERE instance_id=?")
          .run(displayRuleVersion, item.id);
      return;
    }
    const retained =
      saved && (reusable || (same && (!old?.display_source_hash || old.issues_json))) ? saved : undefined;
    const copy = manual
      ? saved
      : native
        ? data.native
        : retained
          ? validPresentation(mergeDisplay(extractedDisplay(data), retained, data.native))
          : extractedDisplay(data);
    const ready = !manual && completeDisplay(copy);
    const legacyDefect =
      same &&
      old &&
      old.rule_version < displayRuleVersion &&
      old.display_status === "ready" &&
      retained &&
      !completeDisplay(retained);
    const repair = Number(!ready && !!(legacyDefect || (same && old?.repair_pending)));
    const status = ready
      ? "ready"
      : manual
        ? "compare"
        : same && old && ["failed", "credit_uncertain"].includes(old.display_status)
          ? old.display_status
          : "pending";
    const source = data.imported
      ? ready || (old?.issues_json && same && !upgrade)
        ? "model"
        : "pending"
      : native
        ? "native"
        : manual || reusable || repair
          ? old!.display_source
          : "rules";
    const title = JSON.stringify(copy.displayTitle),
      description = JSON.stringify(copy.displayDescription);
    const unchanged =
      old && old.title === title && old.description === description && old.display_source === source;
    if (
      unchanged &&
      same &&
      previous?.visible &&
      old.display_status === status &&
      (!ready || reusable) &&
      old.work_rule === rule &&
      (!ready || old.rule_version === rule) &&
      !legacyLabel.test(old.fallback_label ?? "")
    )
      return;
    const fallback = Object.keys(copy.displayTitle).length ? null : temporaryObject(data) || null;
    this.db
      .prepare(
        `INSERT INTO skill_display(instance_id,title,description,current_content_hash,display_source_hash,display_source,
      display_status,schema_version,generated_at,rule_version,repair_pending,fallback_label,work_rule) VALUES(?,?,?,?,?,?,?,1,?,?,?,?,?)
      ON CONFLICT(instance_id) DO UPDATE SET title=excluded.title,description=excluded.description,current_content_hash=excluded.current_content_hash,
      display_source_hash=excluded.display_source_hash,display_source=excluded.display_source,display_status=excluded.display_status,
      generated_at=excluded.generated_at,rule_version=excluded.rule_version,repair_pending=excluded.repair_pending,fallback_label=excluded.fallback_label,
      work_rule=excluded.work_rule,generation_json=NULL,
      issues_json=CASE WHEN @keep AND skill_display.work_rule=excluded.work_rule THEN skill_display.issues_json END,
      failure_id=CASE WHEN @keep THEN skill_display.failure_id END,
      due=CASE WHEN @keep THEN skill_display.due END,
      attempts=CASE WHEN @keep THEN skill_display.attempts ELSE 0 END,
      lease=CASE WHEN @keep THEN skill_display.lease END`
      )
      .run(
        item.id,
        title,
        description,
        data.hash,
        ready
          ? data.hash
          : manual || (!upgrade && same && old?.issues_json)
            ? old!.display_source_hash
            : null,
        source,
        status,
        ready && !unchanged ? Date.now() : (old?.generated_at ?? null),
        data.imported && !ready ? 0 : rule,
        repair,
        fallback,
        rule,
        { keep: Number(same && !ready) }
      );
    if (ready && item.source === "computer_history" && (!reusable || !previous?.visible))
      this.baseline(item.id, data);
  }
  baseline(id: string, data: DisplayInput) {
    const b = data.baseline;
    this.db
      .prepare("INSERT OR REPLACE INTO skill_display_baseline VALUES(?,1,?,?,?,?)")
      .run(id, b.title, b.description, b.triggerContext, b.body);
  }
  private recordingChanges() {
    if (!this.appDatabase) return;
    const dataPath = join(dirname(this.appDatabase), "plugin-data");
    let root = dataPath;
    try {
      root = realpathSync.native(dataPath);
    } catch {
      /* Registry not initialized yet. */
    }
    const path = join(root, recordedOwner, ".generated-skills.json");
    const stamp = (file: string) => {
      try {
        const s = lstatSync(file);
        return [s.ino, s.size, s.mtimeMs, s.ctimeMs, realpathSync.native(file)].join("/");
      } catch {
        return "missing";
      }
    };
    const signature = stamp(path);
    if (signature === "missing" && this.signatures.get("registry") === "missing") return;
    let records = this.recorded;
    if (signature !== this.signatures.get("registry")) {
      try {
        const raw: RecordedEntry[] = JSON.parse(readOwnedFile(path, 8_000_000).toString());
        records = new Map(
          raw
            .filter(
              (row) =>
                row.instanceId &&
                recordedSession.test(row.instanceId) &&
                typeof row.directory === "string" &&
                typeof row.name === "string" &&
                row.directory === join(root, recordedOwner, "generated-skills", row.name) &&
                /^[a-z0-9][a-z0-9-]{0,63}$/.test(row.name)
            )
            .map((row) => [row.instanceId!, row])
        );
        if (
          new Set(raw.map((row) => row.name)).size !== raw.length ||
          new Set(raw.map((row) => row.instanceId)).size !== raw.length
        )
          records = new Map();
      } catch {
        records = new Map();
      }
    }
    const next = new Map<string, string>([["registry", signature]]);
    for (const [id, entry] of records) {
      const files = [
        ...Object.keys(entry.files ?? {})
          .filter((k) => !k.includes(".."))
          .map((key) => join(entry.directory, key)),
        ...Object.keys(entry.checks ?? {})
          .filter((k) => !k.includes(".."))
          .flatMap((key) => [
            join(root, recordedOwner, key),
            join(root, recordedOwner, dirname(key), "session.json")
          ])
      ];
      next.set(id, JSON.stringify([entry, files.map(stamp)]));
    }
    if (
      next.size !== this.signatures.size ||
      [...next].some(([key, value]) => this.signatures.get(key) !== value)
    ) {
      return { records, next, root };
    }
  }
  private syncRecordings({ records, next, root }: NonNullable<ReturnType<SkillCatalog["recordingChanges"]>>) {
    for (const id of this.db
      .prepare("SELECT id FROM skill_instances WHERE source='teach-mode'")
      .pluck()
      .all() as string[]) {
      if (records.has(id)) continue;
      let removed = false;
      try {
        removed = readOwnedFile(join(root, recordedOwner, ".removed-skills", id), 8).toString() === "true";
      } catch {
        /* A missing or unreadable registry is not evidence of deletion. */
      }
      if (removed) this.remove(id);
      else this.hide(id);
    }
    for (const [id, entry] of records) {
      const previous = this.get(id);
      if (previous && previous.source !== recordedOwner) continue;
      if (entry.deleting) {
        this.remove(id);
        continue;
      }
      if (previous && this.signatures.get(id) === next.get(id)) continue;
      let result;
      try {
        result = readRecordedEntry(root, entry);
      } catch {
        this.hide(id);
        continue;
      }
      const installation = JSON.stringify([entry.name, result.sessionId, result.draftSha256, result.eventsSha256]);
      if (previous && previous.installation !== installation) {
        this.hide(id);
        continue;
      }
      const data = displayInput(result.body);
      this.put(
        {
          id,
          owner: DEVICE_MEMORY_OWNER,
          source: recordedOwner,
          installation,
          current_id: id,
          name: entry.name,
          group_id: nameGroup(DEVICE_MEMORY_OWNER, entry.name),
          status: entry.archived ? "archived" : "activated",
          visible: 1,
          revision: (previous?.revision ?? 0) + 1,
          created_at: previous?.created_at ?? result.updatedAt,
          updated_at: result.updatedAt,
          source_version: null,
          content_language: data.language
        },
        data,
        previous
      );
    }
  }
  content(item: Instance) {
    if (!item.visible || withdrawnIds(this.db).includes(item.id)) return;
    if (item.source === recordedOwner && this.appDatabase) {
      const entry = this.recorded.get(item.id);
      if (entry && !entry.deleting) {
        try {
          const { body } = readRecordedEntry(join(dirname(this.appDatabase), "plugin-data"), entry);
          return { body, data: displayInput(body), row: undefined };
        } catch {
          return;
        }
      }
      return;
    }
    const row = this.repos.memories.getWithoutVectors(item.current_id);
    if (
      row &&
      row.userId === item.owner &&
      eligibleSkill(row) &&
      this.repos.memories.visibleEvidenceIds([row.id], true).has(row.id)
    ) {
      const data = displayInput(row.memoryValue, row);
      const body =
        !data.edited && !isImportedSkill(row) && row.properties.internal_info.generated_by_memory_base
          ? localizeGuide(row.memoryValue, item.content_language ?? undefined)
          : row.memoryValue;
      return { body, data, row };
    }
  }
}
