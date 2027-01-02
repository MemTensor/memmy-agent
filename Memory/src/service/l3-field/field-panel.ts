import { FieldPanelOutputSchema } from "../../contracts/index.js";
import type {
  FieldPanelInput,
  FieldPanelOutput,
  FieldView,
  FieldRef,
  FieldCard,
  FieldEvidence,
  FieldDirectory
} from "../../contracts/index.js";
import type { Repositories } from "../../storage/repositories.js";
import { MemoryServiceError } from "../../utils/error.js";
import { storedTraceSummary } from "../read-model/display-fields.js";
import { DEVICE_MEMORY_OWNER } from "../namespace/memory-owner.js";
import type { PanelReadModel } from "../read-model/panel-read.js";
import type { ProjectEnvironmentService } from "../project-environment/project-environment-service.js";
import { entryJoin, liveIntro, readable } from "./field-generation.js";
import { fieldId } from "./native-sources.js";
import { fieldSourceJoin, fieldSourceMatches } from "./field-ownership.js";
import { metadata } from "./field-index.js";
import { COPY_VERSION, INTRO_VERSION } from "./field-copy.js";
import { fieldDirectory, clearFieldProfile, profileState } from "./field-profiles.js";

interface PanelDeps {
  repos: Repositories;
  machine: string;
  tasks: Pick<PanelReadModel, "skillTaskConversation">;
  projects: Pick<ProjectEnvironmentService, "requestL3UnitProfile" | "canRequestL3UnitProfile">;
  probe: (unit: string) => Promise<void>;
  enabled: () => boolean;
}
type ScopeRow = {
  id: string;
  name: string;
  kind: FieldView["kind"];
  roots: string;
  owner: string;
  historical: number;
  agent: string | null;
};
type Entry = {
  id: string;
  kind: FieldRef["kind"];
  version: string;
  copy: number;
  at: string;
  sources: string;
  scope: string;
};
// A validated language stays published while the other one is being repaired.
// Only the live entry grants visibility. A saved card can outlive its assignment.
const cardJoin = `LEFT JOIN field_request r ON r.target=i.id AND r.fingerprint=e.fingerprint||?
  AND r.owner=f.owner AND r.op='card' AND r.state IN ('repair','queued','sent','done','failed','unknown')
  AND r.result IS NOT NULL`;
function unavailable(): never {
  throw new MemoryServiceError("not_found", "Field record is unavailable");
}

export class FieldPanel {
  private readonly repos: Repositories;
  private readonly machine: string;
  constructor(private readonly deps: PanelDeps) {
    this.repos = deps.repos;
    this.machine = deps.machine;
  }
  private scopes(id?: string, language?: "zh" | "en") {
    const db = this.repos.db;
    const rows = db
      .prepare(
        `SELECT id,name,kind,roots,owner,historical,agent FROM field_scope f
      WHERE f.machine=? AND f.revoked=0 AND (? IS NULL OR f.id=?)`
      )
      .all(this.machine, id ?? null, id ?? null) as ScopeRow[];
    const device = fieldId("machine", DEVICE_MEMORY_OWNER, this.machine);
    if ((!id || id === device) && !rows.some((r) => r.kind === "machine"))
      rows.push({
        id: device,
        owner: DEVICE_MEMORY_OWNER,
        kind: "machine",
        roots: "[]",
        historical: 0,
        name: "",
        agent: null
      });
    const grouped = new Map<string, Entry[]>();
    // Catalog and access checks only need membership. Parse titles once per project open.
    const title = language === "en" ? "$.values[2]" : "$.values[0]";
    const entries = db
      .prepare(
        `SELECT i.id,i.kind,e.fingerprint version,r.result IS NOT NULL copy,
      max(i.evidence_at,i.last_confirmed_at) at,e.sources,f.id scope FROM ${entryJoin}
      ${cardJoin}
      WHERE f.machine=? AND u.machine_id=f.machine AND ${readable()} AND (? IS NULL OR f.id=?)
      ORDER BY CASE WHEN ? IS NOT NULL THEN json_extract(r.result, ?) IS NOT NULL END DESC, at DESC, i.id ASC`
      )
      .all(COPY_VERSION, this.machine, id ?? null, id ?? null, language ?? null, title) as Entry[];
    for (const e of entries) {
      if (!grouped.has(e.scope)) grouped.set(e.scope, []);
      grouped.get(e.scope)!.push(e);
    }
    return rows
      .flatMap((row) => {
        const list = grouped.get(row.id) ?? [];
        if (!list.length && row.kind !== "machine") return [];
        const sources = new Set<string>(),
          agents = new Set<string>();
        if (row.agent) agents.add(row.agent);
        let latest = "";
        for (const entry of list) {
          for (const key of JSON.parse(entry.sources) as string[]) {
            sources.add(key);
            agents.add(JSON.parse(key)[0]);
          }
          if (entry.at > latest) latest = entry.at;
        }
        if (row.kind === "workspace")
          for (const source of db
            .prepare("SELECT DISTINCT agent FROM field_source WHERE scope=? AND basis='workspace'")
            .all(row.id) as { agent: string }[])
            agents.add(source.agent);
        const result = db
          .prepare("SELECT result,evidence FROM field_request WHERE target=? AND version=? AND op='intro' AND result IS NOT NULL")
          .get(row.id, INTRO_VERSION) as { result: string; evidence: string } | undefined;
        const view: FieldView = {
          id: row.id,
          kind: row.kind,
          roots: JSON.parse(row.roots),
          name: row.name,
          historical: !!row.historical,
          agents: [...agents].sort(),
          latest,
          count: list.length,
          conversations: sources.size,
          intro:
            result && liveIntro(this.repos, row.id, JSON.parse(result.evidence))
              ? JSON.parse(result.result)
              : undefined
        };
        const refs = list.map(({ id, kind, version, copy }) => ({ id, kind, version, copy: !!copy }));
        return [{ view, refs, owner: row.owner }];
      })
      .sort((a, b) => b.view.latest.localeCompare(a.view.latest) || a.view.id.localeCompare(b.view.id));
  }

  private catalog(reference?: string): FieldPanelOutput {
    const projects = this.scopes().map((row) => row.view);
    const { db } = this.repos;
    const tally = db
      .prepare(
        `SELECT count(*) generated,coalesce(sum(i.status='active'),0) active,
      count(e.scope) assigned FROM l3_items i JOIN l3_units u ON i.unit_key=u.unit_key
      LEFT JOIN field_entry e ON e.item=i.id WHERE u.machine_id=?`
      )
      .get(this.machine) as { generated: number; active: number; assigned: number };
    const reasons = db
      .prepare(
        `SELECT coalesce(e.reason,'pending') reason,count(*) n FROM l3_items i
      JOIN l3_units u ON u.unit_key=i.unit_key LEFT JOIN field_entry e ON e.item=i.id WHERE u.machine_id=?
      AND i.status='active' AND e.scope IS NULL GROUP BY reason`
      )
      .all(this.machine) as { reason: string; n: number }[];
    const target = reference
      ? (db
          .prepare(
            `SELECT f.id scope,i.id item FROM ${entryJoin} WHERE ${readable()}
       AND f.machine=? AND (s.id=? OR i.id=?) ORDER BY i.evidence_at DESC,i.id LIMIT 1`
          )
          .get(this.machine, reference, reference) as FieldPanelOutput["target"])
      : undefined;
    return {
      projects,
      target,
      ready: metadata(this.repos, "ready") === "1" || !this.deps.enabled(),
      upgrade: metadata(this.repos, "cohort") === "upgrade",
      guideKey: fieldId("guide", this.machine),
      stats: {
        ...tally,
        displayed: projects.reduce((sum, p) => sum + p.count, 0),
        reasons: Object.fromEntries(reasons.map((r) => [r.reason, r.n]))
      }
    };
  }

  private evidence(id: string, owner: string): FieldEvidence[] {
    const item = this.repos.l3Field.getItem(id);
    if (!item) return [];
    const sources = this.repos.db
      .prepare(
        `SELECT DISTINCT m.id,coalesce(f.agent,s.source,'') agent,m.timeline at,
       e.id task,r.id turn FROM ${fieldSourceJoin}
       LEFT JOIN field_scope p ON p.id=f.scope
       LEFT JOIN episodes e ON e.id=r.episode_id AND e.user_id=m.user_id AND e.session_id=r.session_id
       WHERE ${fieldSourceMatches} AND m.status='activated' AND m.deleted_at IS NULL
       AND coalesce(p.revoked,0)=0 AND coalesce(f.basis,'')!='revoked' AND r.redacted_at IS NULL AND r.deleted_at IS NULL
       ORDER BY at DESC,m.id`
      )
      .all({ ids: JSON.stringify(item.evidence.l1MemoryIds), owner, batch: item.batchId ?? null }) as FieldEvidence[];
    return sources.flatMap((row) => {
      const memory = this.repos.memories.getWithoutVectors(row.id);
      const summary = memory && storedTraceSummary(memory);
      return summary
        ? [{ ...row, summary, task: row.task ?? undefined, turn: row.task ? row.turn : undefined }]
        : [];
    });
  }

  private card(scope: string, ref: FieldRef): FieldCard | undefined {
    const row = this.repos.db
      .prepare(
        `SELECT i.content raw,r.result,f.owner FROM ${entryJoin}
      ${cardJoin}
      WHERE f.id=? AND f.machine=? AND u.machine_id=f.machine AND i.id=? AND i.kind=? AND e.fingerprint=? AND ${readable()}`
      )
      .get(COPY_VERSION, scope, this.machine, ref.id, ref.kind, ref.version) as
      { raw: string; result?: string; owner: string } | undefined;
    if (!row) return;
    const values = ref.copy && row.result ? JSON.parse(row.result).values : undefined;
    return { ...ref, raw: row.raw, values, evidence: this.evidence(ref.id, row.owner) };
  }

  private directories(owner: string, view: FieldView): Promise<FieldDirectory[]> {
    return Promise.all(
      (view.kind === "machine" ? [""] : view.roots).map((path) =>
        fieldDirectory(this.repos, owner, this.machine, path)
      )
    );
  }

  async run(input: FieldPanelInput): Promise<FieldPanelOutput> {
    if (input.op === "catalog") return this.catalog(input.reference);
    const scope = input.scope;
    if (input.op === "page") return { cards: input.refs.flatMap((ref) => this.card(scope, ref) ?? []) };
    const selected = this.scopes(scope)[0];
    if (!selected) {
      if (input.op === "delete") return { ok: false };
      return unavailable();
    }
    const { view, owner } = selected;
    if (input.op === "delete")
      return this.repos.transaction(() => {
        if (!this.card(scope, input.ref)) return { ok: false };
        return { ok: this.repos.l3Field.forgetItem(input.ref.id, owner) };
      }, "immediate");
    if (input.op === "task") {
      const source = this.card(scope, input.ref)?.evidence.find((e) => e.id === input.memory);
      if (!source?.task) return unavailable();
      // The evidence join verifies that the task and its source share an owner.
      const taskOwner = this.repos.memories.getWithoutVectors(source.id)?.userId;
      if (!taskOwner) return unavailable();
      return FieldPanelOutputSchema.parse(this.deps.tasks.skillTaskConversation(source.task, taskOwner, input.offset));
    }
    const directories = await this.directories(owner, view);
    const current = this.scopes(scope, input.op === "open" ? input.language ?? "zh" : undefined)[0];
    if (!current || JSON.stringify(current.view.roots) !== JSON.stringify(view.roots)) return unavailable();
    if (input.op === "open") {
      for (const row of directories) {
        if (!row.unit) continue;
        const status = profileState(this.repos, row.unit);
        row.revision = status.revision;
        row.generating = ["queued", "sent", "received"].includes(status.state ?? "");
        row.canGenerate = row.accessible && this.deps.enabled() &&
          (view.kind === "machine" || this.deps.projects.canRequestL3UnitProfile(row.unit, status));
      }
      return { current: current.view, refs: current.refs, directories };
    }
    // Accept older clients without a path only when the checkout is unambiguous.
    const matches = directories.filter((d) => d.unit === input.unit && (input.path === undefined || d.path === input.path));
    const directory = matches.length === 1 ? matches[0] : undefined;
    const unit = this.repos.l3Field.getUnit(input.unit);
    if (!directory || !unit || unit.userId !== owner || unit.machineId !== this.machine) return unavailable();
    const state = profileState(this.repos, input.unit);
    if (input.op === "clear" || input.op === "refresh") {
      if (state.revision !== input.revision) return { ok: false };
      if (input.op === "clear") {
        return this.repos.transaction(() => {
          if (profileState(this.repos, input.unit).revision !== input.revision) return { ok: false };
          clearFieldProfile(this.repos, unit);
          return { ok: true };
        }, "immediate");
      }
      if (!directory.accessible || !this.deps.enabled()) return { ok: false };
      if (unit.kind === "machine") {
        await this.deps.probe(unit.unitKey);
        return { ok: true };
      }
      return {
        ok: this.repos.transaction(
          () =>
            this.deps.projects.requestL3UnitProfile({
              userId: owner,
              unitKey: unit.unitKey,
              checkoutRoot: directory.path,
              manual: { scope, revision: input.revision }
            }),
          "immediate"
        )
      };
    }
    const shared =
      unit.kind === "machine"
        ? []
        : this.scopes()
            .filter(
              (s) =>
                s.view.kind !== "machine" &&
                s.owner === owner &&
                s.view.roots.some(
                  (path) =>
                    path === directory.path ||
                    this.repos.db
                      .prepare("SELECT 1 FROM field_location WHERE owner=? AND machine=? AND path=? AND unit=?")
                      .get(owner, this.machine, path, unit.unitKey)
                )
            )
            .map((s) => s.view.name);
    return {
      profile: {
        unit: input.unit,
        path: directory.path,
        accessible: directory.accessible,
        text: unit.profileText,
        revision: state.revision,
        shared,
        state: state.state ?? undefined
      }
    };
  }
}
