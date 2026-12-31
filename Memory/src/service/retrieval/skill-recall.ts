import { pendingSkillAccess } from "../../storage/skill-permissions.js";
import { openRecallReader } from "../../storage/db.js";
import { isImportedSkill } from "../../storage/imported-skill.js";
import { pendingRecallIds, recallRevision } from "../../storage/recall-index.js";
import { Repositories } from "../../storage/repositories.js";
import type { MemoryRow, RecallHit } from "../../types.js";

export function matchesRecallVersion(prior: MemoryRow, current?: MemoryRow): boolean {
  if (!current || current.deletedAt || (current.status !== "activated" && current.status !== "resolving")) return false;
  return prior.version === current.version && prior.userId === current.userId && prior.memoryLayer === current.memoryLayer
    && prior.memoryKey === current.memoryKey && prior.memoryValue === current.memoryValue
    && JSON.stringify([prior.properties, prior.info, prior.tags]) === JSON.stringify([current.properties, current.info, current.tags]);
}

/**
 * One foreground recall, including turn routing and the idempotency writer.
 * The read view supplies versions. Only the live connection can grant access.
 */
export class SkillRecall {
  private reader?: Repositories;
  private readonly inventories = new Map<string, ReadonlySet<string>>();
  private readonly permissions = new Map<string, string>();
  private readonly versions = new Map<string, MemoryRow>();
  // Include ordinary candidates in the publication check across model waits.
  // Only Skills use the pinned body and installation policy below.
  private readonly candidates = new Set<string>();
  private readonly selected = new Map<string, MemoryRow>();
  private revision?: string;
  private readonly denied = new Set<string>();
  private readonly changed = new Set<string>();
  eventId?: string;

  constructor(private readonly live: Repositories) {}

  get repos(): Repositories {
    return this.reader ?? this.live;
  }

  pin(): void {
    const reader = openRecallReader(this.live.db);
    if (!reader) return;
    try {
      this.reader = new Repositories(reader);
    } catch (error) {
      reader.close();
      throw error;
    }
  }

  closeReader(): void {
    this.reader?.db.close();
    this.reader = undefined;
  }

  dispose(): void {
    this.closeReader();
    // Late provider callbacks can retain the async context after cancellation.
    this.inventories.clear();
    this.versions.clear();
    this.permissions.clear();
    this.candidates.clear();
    this.selected.clear();
    this.denied.clear();
    this.changed.clear();
    this.eventId = undefined;
  }

  installed(agent?: string): ReadonlySet<string> {
    if (!agent) return new Set();
    let names = this.inventories.get(agent);
    if (!names) {
      names = this.repos.listInstalledSkillNamesForAgent(agent);
      this.inventories.set(agent, names);
    }
    return names;
  }

  remember(rows: readonly MemoryRow[]): void {
    for (const row of rows) {
      if (this.candidates.has(row.id)) continue;
      this.candidates.add(row.id);
      if (row.memoryLayer === "Skill") {
        this.versions.set(row.id, row);
        if (isImportedSkill(row)) this.permissions.set(row.id, this.repos.skillRevision(row.id,true));
      }
      this.revision = undefined;
    }
  }

  get(id: string): MemoryRow | undefined {
    return this.versions.get(id);
  }

  // If event persistence or turn routing yields, rebuild from approved bodies
  // only. A more recent version has never been through this request's filter.
  rememberSelection(rows: readonly MemoryRow[]): void {
    this.selected.clear();
    for (const row of rows) this.selected.set(row.id, row);
  }

  selection(): MemoryRow[] {
    return [...this.selected.values()].filter(row => this.allowed(row.id));
  }

  /** Only reuse decisions until the next commit (including another connection). */
  revalidate(): void {
    if (!this.candidates.size) return;
    // Journal updates are deliberately outside SQLite. Revocation is sticky for this request.
    if (this.versions.size) {
      for (const id of pendingSkillAccess(this.live.db).records) {
        if (this.versions.has(id)) { this.denied.add(id); this.changed.add(id); }
      }
    }
    const revision = recallRevision(this.live.db);
    if (revision === this.revision) return;
    for (const id of pendingRecallIds(this.live.db, [...this.candidates])) {
      this.denied.add(id);
      this.changed.add(id);
    }
    const ordinary = [...this.selected.values()].filter(row => row.memoryLayer !== "Skill");
    const current = this.live.memories.getManyWithoutVectors(
      [...this.versions.keys(), ...ordinary.map(row => row.id)], { includeDeleted: true });
    const byId = new Map(current.map(row => [row.id, row]));
    for (const row of ordinary) {
      if (!matchesRecallVersion(row, byId.get(row.id))) {
        this.denied.add(row.id);
        this.changed.add(row.id);
      }
    }
    const connections = new Map<string, boolean>();
    for (const [id, original] of this.versions) {
      const row = byId.get(id);
      if (!this.live.isSkillSnapshotAuthorized(original, row, connections)) this.denied.add(id);
      // Supersession can strip the old body. Its installation still records an
      // intervening withdrawal even when the successor is already authorized.
      const prior = this.permissions.get(id);
      if (prior && prior !== "null" && row && row.version !== original.version &&
          !(row.deletedAt && row.properties.internal_info.deleted_current === true)) {
        const permission = this.live.skillRevision(id, true);
        if (permission !== "null" && permission !== prior) this.denied.add(id);
      }
      // Do not write back a stale or already scrubbed body to logs or a replay cache.
      if (!row || row.deletedAt || row.status !== original.status || row.version !== original.version
        || row.memoryValue !== original.memoryValue || this.denied.has(id)) this.changed.add(id);
    }
    this.revision = revision;
  }

  allowed(id: string): boolean {
    return !this.denied.has(id);
  }

  mayPersist(id: string): boolean {
    return !this.changed.has(id);
  }

  get cacheable(): boolean {
    return this.changed.size === 0;
  }

  filter(hits: RecallHit[]): RecallHit[] {
    this.revalidate();
    return hits.filter(hit => (hit.memoryLayer !== "Skill" || this.versions.has(hit.id))
      && this.allowed(hit.id) && (hit.memberMemoryIds ?? []).every(id => this.allowed(id))
      && (hit.members ?? []).every(member => this.allowed(member.id)));
  }

  /** A response supplied from outside this recall has no in-flight snapshot. */
  checkExisting(row: MemoryRow, agent?: string): boolean {
    return !isImportedSkill(row) || this.live.isImportedSkillEligibleForRecall(row, agent, this.installed(agent));
  }
}
