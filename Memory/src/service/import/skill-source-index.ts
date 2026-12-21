import type { Repositories } from "../../storage/repositories.js";
import type { MemoryRow } from "../../types.js";
import { importedSkillSourceIdentity } from "../../storage/imported-skill.js";
import type { SkillSteps } from "./skill-sync.js";

type Entry = {
  id: string;
  identity: string;
  path: string | null;
  explicit: string | null;
  plugin: number;
  legacy: number;
  cursor: number;
  restricted: number;
  review: number;
  empty: number;
  version: number;
  created: string;
};

/** Only source identities live for the duration of a scan. Never hydrate vectors to diff installations. */
export class SkillSourceIndex {
  readonly groups = new Map<string, Entry[]>();
  readonly paths = new Map<string, Entry[]>();
  readonly legacy = new Set<string>();
  constructor(
    private repos: Repositories,
    readonly source: string,
    readonly owner: string
  ) {}

  *load(): SkillSteps<void> {
    const page = this.repos.db.prepare(`SELECT m.rowid cursor,m.id,m.created_at created,m.version,
      coalesce(nullif(json_extract(properties_json,'$.internal_info.source_skill_id'),''),
        nullif(json_extract(properties_json,'$.internal_info.source_skill_path'),''),
        nullif(json_extract(properties_json,'$.internal_info.source_skill_key'),''),m.id) identity,
      json_extract(properties_json,'$.internal_info.source_skill_path') path,
      json_extract(properties_json,'$.internal_info.source_skill_id') explicit,
      json_extract(properties_json,'$.internal_info.source_kind')='plugin' plugin,
      memmy_is_imported_skill(properties_json,info_json,tags_json,memory_key)=0 legacy,
      (json_extract(properties_json,'$.internal_info.source_kind') IS NOT 'file'
       OR json_extract(properties_json,'$.internal_info.source_review_required')=1
       OR (json_extract(properties_json,'$.internal_info.superseded_by_skill_id') IS NULL AND status='archived'
           AND EXISTS(SELECT 1 FROM memory_change_log h WHERE h.memory_id=m.id
             AND h.change_type IN ('legacy_manual_supersession_repaired','read_only_skill_superseded')))
       OR (json_extract(properties_json,'$.internal_info.superseded_by_skill_id') IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM memories other WHERE other.id=json_extract(m.properties_json,'$.internal_info.superseded_by_skill_id')
           AND json_extract(other.properties_json,'$.internal_info.source_kind')='file'))) review,
      memory_value='' empty,
      (deleted_at IS NULL AND status!='deleted' AND
        (json_extract(properties_json,'$.internal_info.archive_reason') IN ('policy_unknown','invocation_policy','disconnected','scan_pending')
        OR json_extract(properties_json,'$.internal_info.source_state') IN ('policy_unknown','invocation_policy','disconnected','scan_pending')
        OR json_extract(properties_json,'$.internal_info.frontmatter_error') IS NOT NULL
        OR json_extract(properties_json,'$.internal_info.policy_error') IS NOT NULL
        OR json_extract(properties_json,'$.internal_info.invocation.disable_model_invocation')=1
        OR json_extract(properties_json,'$.internal_info.invocation.allow_implicit_invocation')=0)) restricted
      FROM memories m WHERE m.memory_layer='Skill' AND m.user_id=? AND m.rowid>?
       AND json_extract(properties_json,'$.internal_info.read_only')=1
       AND memmy_imported_skill_agent_id(json_extract(properties_json,'$.internal_info.source_agent_id'))=?
       ORDER BY m.rowid LIMIT 200`);
    let cursor = 0;
    this.groups.clear();
    this.paths.clear();
    this.legacy.clear();
    for (;;) {
      const rows = page.all(this.owner, cursor, this.source) as Entry[];
      for (const row of rows) {
        if (row.legacy || (row.review && !row.plugin)) this.legacy.add(row.identity);
        if (row.legacy) continue;
        this.add(row);
      }
      if (rows.length < 200) break;
      cursor = rows.at(-1)!.cursor;
      yield;
    }
  }

  private add(entry: Entry) {
    const group = this.groups.get(entry.identity) ?? [];
    group.push(entry);
    this.groups.set(entry.identity, group);
    if (entry.path) {
      const same = this.paths.get(entry.path) ?? [];
      same.push(entry);
      this.paths.set(entry.path, same);
    }
  }

  related(identity: string, path: string): Entry[] {
    const matches = this.paths.get(path) ?? [];
    const ids = new Set(matches.flatMap((entry) => (entry.explicit ? [entry.explicit] : [])));
    const keys = new Set([identity]);
    if (!ids.size || (ids.size === 1 && ids.has(identity))) {
      for (const row of matches) if (!row.explicit) keys.add(row.identity);
    }
    return [...keys].flatMap((key) => this.groups.get(key) ?? []);
  }

  versions(identity: string, path = "") {
    const ids = this.related(identity, path)
      .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id))
      .map((row) => row.id);
    return this.repos.memories
      .getManyWithoutVectors(ids, { includeDeleted: true })
      .filter(
        (row) =>
          row.userId === this.owner &&
          (importedSkillSourceIdentity(row) === identity ||
            (path &&
              !row.properties.internal_info.source_skill_id &&
              row.properties.internal_info.source_skill_path === path))
      );
  }

  committed(row: MemoryRow) {
    const identity = importedSkillSourceIdentity(row);
    const internal = row.properties.internal_info;
    const path = String(internal.source_skill_path ?? "");
    const existing = this.related(identity, path).find((entry) => entry.id === row.id);
    if (existing && existing.identity === identity && existing.path === path) return;
    if (existing) {
      const group = this.groups.get(existing.identity)!.filter((entry) => entry.id !== row.id);
      if (group.length) this.groups.set(existing.identity, group);
      else this.groups.delete(existing.identity);
      if (existing.path)
        this.paths.set(
          existing.path,
          this.paths.get(existing.path)!.filter((entry) => entry.id !== row.id)
        );
    }
    this.add({
      id: row.id,
      identity,
      path,
      explicit: identity,
      created: row.createdAt,
      version: row.version,
      plugin: 0,
      legacy: 0,
      review: 0,
      cursor: 0,
      restricted: 0,
      empty: row.memoryValue ? 0 : 1
    });
  }
}
