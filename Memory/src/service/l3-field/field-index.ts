import { sha256Hex } from "../../contracts/index.js";
import { isStrictL3WorldModelV2Memory, type Repositories } from "../../storage/repositories.js";
import { reconcileFieldLocations } from "./field-profiles.js";
import { isPathWithin } from "./project-resolver.js";
import { fieldSnapshot, fieldSourceJoin, fieldSourceMatches } from "./field-ownership.js";
import { fieldId, NativeSources, type FieldOrigin, type FieldScope } from "./native-sources.js";
import type { L3FieldEnvironment } from "./session-units.js";
import type { L3UserProject } from "./types.js";

interface Source {
  scope: string | null;
  basis: string;
  agent: string;
  native: string;
  roots: string;
  session: string;
}
type Decision = { scope?: string; reason?: string };

export function decideScope(prior: string | undefined, sources: Array<string | null | undefined>): Decision {
  // null is an explicit opt-out. undefined means more metadata may arrive.
  const known = new Set(sources.filter((v): v is string => !!v));
  if (prior && known.has(prior)) return { scope: prior };
  if (known.size > 1) return { reason: "conflict" };
  if (!known.size) {
    if (sources.length && sources.every((v) => v === null)) return { reason: "projectless" };
    return prior ? { scope: prior } : { reason: "unknown" };
  }
  if (prior && sources.some((id) => !id)) return { scope: prior, reason: "pending_move" };
  return { scope: [...known][0] };
}

export function metadata(repos: Repositories, key: string) {
  return repos.db.prepare("SELECT value FROM field_metadata WHERE key=?").pluck().get(key) as string | undefined;
}
export function setMetadata(repos: Repositories, key: string, value: string) {
  repos.db
    .prepare(
      "INSERT INTO field_metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value"
    )
    .run(key, value);
}

function saveScope({ db }: Repositories, p: FieldScope) {
  // OpenCode reports just one session's directories, never the full project.
  const roots = p.agent === "opencode" && p.kind === "project" ? "field_scope.roots" : "excluded.roots";
  db.prepare(
    `INSERT INTO field_scope(id,owner,machine,kind,name,roots,native,agent,historical,revoked)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,roots=${roots},
    historical=excluded.historical,revoked=excluded.revoked WHERE name<>excluded.name OR roots<>${roots}
    OR historical<>excluded.historical OR revoked<>excluded.revoked`
  ).run(
    p.id,
    p.owner,
    p.machine,
    p.kind,
    p.name,
    JSON.stringify(p.roots),
    p.native ?? null,
    p.agent ?? null,
    Number(!!p.historical),
    Number(!!p.revoked)
  );
}

function saveSource(repos: Repositories, session: string, o: FieldOrigin, observed?: string) {
  if (o.scope) saveScope(repos, o.scope);
  repos.db
    .prepare(
      `INSERT INTO field_source(session,agent,native,parent,title,cwd,scope,basis,roots,workspace,observed)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session) DO UPDATE SET
      agent=excluded.agent,native=excluded.native,parent=excluded.parent,title=excluded.title,
      cwd=coalesce(cwd,excluded.cwd),scope=excluded.scope,basis=excluded.basis,roots=excluded.roots,workspace=excluded.workspace,observed=excluded.observed
    WHERE (excluded.basis!='unknown' OR basis='unknown') AND
     (agent,native,parent,title,cwd,scope,basis,roots,workspace,observed) IS NOT
     (excluded.agent,excluded.native,excluded.parent,excluded.title,coalesce(cwd,excluded.cwd),excluded.scope,excluded.basis,excluded.roots,excluded.workspace,excluded.observed)`
    )
    .run(
      session,
      o.agent,
      o.native,
      o.parent ?? null,
      o.title?.slice(0, 512) ?? null,
      o.cwd ?? null,
      o.scope?.id ?? null,
      o.basis,
      JSON.stringify(o.scope?.roots ?? []),
      o.workspace ?? null,
      observed ?? null
    );
}

// Rebuild from current memberships, including cached sources. This repairs
// earlier last-writer-wins rows and removes directories from the old workspace.
function* reconcileOpenCodeRoots({ db }: Repositories, machine: string, enabled: () => boolean) {
  const scopes = db.prepare(`SELECT id,roots FROM field_scope
    WHERE machine=? AND agent='opencode' AND kind='project' AND id>? ORDER BY id LIMIT 32`);
  const roots = db.prepare(`SELECT d.value FROM field_source s JOIN json_each(s.roots) d
    WHERE s.scope=? AND s.agent='opencode' AND s.basis='direct'
    GROUP BY d.value ORDER BY min(d.key), d.value`).pluck();
  const update = db.prepare("UPDATE field_scope SET roots=? WHERE id=? AND roots=?");
  let cursor = "";
  while (enabled()) {
    yield "read" as const;
    const rows = scopes.all(machine, cursor) as { id: string; roots: string }[];
    const changes: Array<{ id: string; roots: string; combined: string }> = [];
    for (const row of rows) {
      if (!enabled()) return;
      const combined = JSON.stringify(roots.all(row.id));
      if (combined !== row.roots) changes.push({ ...row, combined });
      cursor = row.id;
    }
    yield;
    if (!enabled()) return;
    if (changes.length) db.transaction(() => {
      for (const row of changes) update.run(row.combined, row.id, row.roots);
    }).immediate();
    if (rows.length < 32) return;
  }
}

export function indexFieldItem(repos: Repositories, id: string) {
  const item = repos.l3Field.getItem(id);
  if (!item || item.status !== "active") return;
  const unit = repos.l3Field.getUnit(item.unitKey);
  if (!unit) return;
  const { db } = repos;
  const prior = db.prepare("SELECT prior FROM field_entry WHERE item=?").pluck().get(id) as string | undefined;
  const sources = db
    .prepare(
      `SELECT DISTINCT f.session,f.agent,f.native,f.scope,f.basis,f.roots
       FROM ${fieldSourceJoin} WHERE ${fieldSourceMatches}`
    )
    .all({ ids: JSON.stringify(item.evidence.l1MemoryIds), owner: unit.userId, batch: item.batchId ?? null }) as Source[];
  let decision: Decision;
  if (unit.kind === "machine") {
    const machine = unit.machineId,
      owner = unit.userId;
    const scope = fieldId("machine", owner, machine);
    saveScope(repos, { id: scope, kind: "machine", owner, machine, roots: [], name: "" });
    decision = { scope };
  } else if (sources.some((s) => s.basis === "revoked")) {
    decision = { reason: "revoked" };
    // Invalidate outstanding replies even if access returns before the HTTP
    // call completes. A temporary absence of project membership is different.
    db.prepare(
      `UPDATE field_request SET state='unknown',job=NULL
       WHERE target=? AND owner=? AND op='card' AND state='sent'`
    ).run(id, unit.userId);
  } else if (
    sources.some(
      (s) =>
        s.basis === "workspace" &&
        unit.checkoutRoot &&
        !(JSON.parse(s.roots) as string[]).some(
          (root) => isPathWithin(root, unit.checkoutRoot!) || isPathWithin(unit.checkoutRoot!, root)
        )
    )
  ) {
    decision = { reason: "outside_workspace" };
  } else {
    decision = decideScope(
      prior,
      sources.map((s) => (s.basis === "none" ? null : (s.scope ?? undefined)))
    );
  }
  const identity = JSON.stringify(
    [...new Set(sources.filter((s) => s.native).map((s) => JSON.stringify([s.agent, s.native])))].sort()
  );
  const next = decision.scope ?? (decision.reason === "projectless" ? null : (prior ?? null));
  db.prepare(
    `INSERT INTO field_entry(item,scope,prior,reason,sources,fingerprint) VALUES(?,?,?,?,?,?)
    ON CONFLICT(item) DO UPDATE SET scope=excluded.scope,prior=excluded.prior,reason=excluded.reason,
    sources=excluded.sources,fingerprint=excluded.fingerprint
    WHERE (scope,prior,reason,sources,fingerprint) IS NOT
    (excluded.scope,excluded.prior,excluded.reason,excluded.sources,excluded.fingerprint)`
  ).run(id, decision.scope ?? null, next, decision.reason ?? null, identity, sha256Hex(item.content));
}

// Re-read the underlying row in the short write transaction. An older scan
// cannot resurrect an item or attach a session that has since been replaced.
export function* rebuildFieldIndex(
  repos: Repositories,
  env: L3FieldEnvironment,
  enabled: () => boolean,
  adapter?: Pick<NativeSources, "resolve" | "close"> & Partial<Pick<NativeSources, "revision">>
) {
  const { db } = repos;
  const registry = (owner: string): L3UserProject[] =>
    JSON.parse(
      (db.prepare("SELECT projects FROM field_registry WHERE owner=?").pluck().get(owner) as string) ?? "[]"
    );
  const reader = adapter ?? new NativeSources(env, registry);
  const chunk = 32;
  if (!enabled()) return;
  if (!metadata(repos, "cohort"))
    setMetadata(
      repos,
      "cohort",
      db.prepare("SELECT 1 FROM memories WHERE memory_layer='L3' AND status='activated' LIMIT 1").get()
        ? "upgrade"
        : "new"
    );
  try {
    let cursor = Number(metadata(repos, "sessions") ?? 0);
    for (;;) {
      if (!enabled()) return;
      // The coordinator releases its writer slot before we touch any external store.
      yield "read" as const;
      const rows = db
        .prepare(
          `SELECT s.rowid,s.id,s.source,s.updated_at,f.observed,f.basis
        FROM sessions s LEFT JOIN field_source f ON f.session=s.id
        WHERE s.rowid>? ORDER BY s.rowid LIMIT ?`
        )
        .all(cursor, chunk) as {
        rowid: number;
        id: string;
        source: string;
        updated_at: string;
        observed?: string;
        basis?: string;
      }[];
      const changes: Array<{ row: (typeof rows)[number]; origin: FieldOrigin; observed?: string }> = [];
      const started = performance.now();
      for (const row of rows) {
        if (!enabled()) return;
        cursor = row.rowid;
        const revision = reader.revision?.(row.source);
        const observed = revision && row.updated_at + ":" + revision;
        if (observed && row.observed === observed && row.basis !== "unknown") continue;
        const session = repos.runtime.getSession(row.id);
        if (session) changes.push({ row, origin: reader.resolve(session), observed });
        if (performance.now() - started > 25) break;
      }
      yield;
      if (!enabled()) return;
      if (!rows.length) break;
      if (!changes.length && metadata(repos, "ready")) continue;
      // Take the short writer reservation before rechecking sessions. A deferred
      // read followed by a write can lose its WAL snapshot to a live turn.
      repos.transaction(() => {
        for (const { row, origin, observed } of changes) {
          if (db.prepare("SELECT 1 FROM sessions WHERE id=? AND updated_at=?").get(row.id, row.updated_at))
            saveSource(repos, row.id, origin, observed);
        }
        if (!metadata(repos, "ready")) setMetadata(repos, "sessions", String(cursor));
      }, "immediate");
    }
    if (!enabled()) return;
    setMetadata(repos, "sessions", "0");
    const registered = db.prepare("SELECT owner,projects FROM field_registry").all() as {
      owner: string;
      projects: string;
    }[];
    for (const row of registered) {
      const projects = JSON.parse(row.projects) as L3UserProject[];
      if (!projects.some((p) => !p.id))
        db.prepare(
          `UPDATE field_scope SET historical=1 WHERE owner=? AND agent IN ('memmy-agent','memmy')
        AND historical=0 AND native NOT IN (SELECT json_extract(value,'$.id') FROM json_each(?))`
        ).run(row.owner, row.projects);
    }
    let after = Number(metadata(repos, "items") ?? 0);
    for (;;) {
      if (!enabled()) return;
      const rows = db
        .prepare("SELECT rowid,id FROM l3_items WHERE rowid>? AND status='active' ORDER BY rowid LIMIT ?")
        .all(after, chunk) as { id: string; rowid: number }[];
      if (!rows.length) break;
      after = rows.at(-1)!.rowid;
      repos.transaction(() => {
        for (const row of rows) indexFieldItem(repos, row.id);
        if (!metadata(repos, "ready")) setMetadata(repos, "items", String(after));
      }, "immediate");
      yield;
    }
    if (!enabled()) return;
    setMetadata(repos, "items", "0");
    yield* reconcileOpenCodeRoots(repos, env.machineId, enabled);
    yield* reconcileFieldLocations(repos, env.machineId, enabled);
    if (!enabled()) return;
    setMetadata(repos, "ready", "1");
    // Require a real schema-3 snapshot on this host before retiring old generated rows.
    if (
      metadata(repos, "archived") ||
      !db
        .prepare(
          `SELECT 1 FROM l3_units u JOIN memories s ON s.id=u.snapshot_memory_id
      WHERE u.machine_id=? AND ${fieldSnapshot} LIMIT 1`
        )
        .get(env.machineId)
    )
      return;
    let legacy = Number(metadata(repos, "legacy") ?? 0);
    while (enabled()) {
      const old = db
        .prepare(
          `SELECT rowid,id FROM memories WHERE memory_layer='L3' AND status='activated' AND deleted_at IS NULL
        AND rowid>? AND json_extract(properties_json,'$.internal_info.source')='worker.l3_world_model.v1'
        ORDER BY rowid LIMIT ?`
        )
        .all(legacy, chunk) as { id: string; rowid: number }[];
      if (!old.length) {
        setMetadata(repos, "archived", "1");
        break;
      }
      legacy = old.at(-1)!.rowid;
      repos.transaction(() => {
        for (const r of old) {
          const memory = repos.memories.get(r.id);
          if (memory && isStrictL3WorldModelV2Memory(memory)) repos.memories.archive(r.id);
        }
        setMetadata(repos, "legacy", String(legacy));
      }, "immediate");
      yield;
    }
  } finally {
    reader.close();
  }
}
