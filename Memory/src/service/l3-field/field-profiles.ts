import { stat } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { FieldDirectory } from "../../contracts/index.js";
import type { Repositories } from "../../storage/repositories.js";
import { l3UnitKey } from "../../storage/l3-field-repository.js";
import { readGitIdentity } from "./git-identity.js";
import type { L3UnitRecord } from "./types.js";

export function currentIdentity(path: string) {
  if (!isAbsolute(path)) return;
  try {
    if (!statSync(path).isDirectory()) return;
  } catch {
    return;
  }
  const git = readGitIdentity(path);
  if (!git && existsSync(join(path, ".git"))) return;
  return git?.repoRoot === path ? git.identity : "dir:" + path;
}

export async function fieldDirectory(
  repos: Repositories,
  owner: string,
  machine: string,
  path: string
): Promise<FieldDirectory> {
  const local = isAbsolute(path) && !/^[\\/]{2}/.test(path);
  const accessible =
    !path ||
    (local &&
      (await stat(path).then(
        (s) => s.isDirectory(),
        () => false
      )));
  let key: string | undefined;
  if (accessible) {
    const identity = path ? currentIdentity(path) : null;
    if (identity !== undefined)
      key = l3UnitKey({ userId: owner, machineId: machine, kind: path ? "project" : "machine", identity });
  } else if (local) {
    // A detached disk can only show an identity we previously verified here.
    key = repos.db
      .prepare("SELECT unit FROM field_location WHERE owner=? AND machine=? AND path=?")
      .pluck()
      .get(owner, machine, path) as string | undefined;
  }
  const unit = key ? repos.l3Field.getUnit(key) : undefined;
  const text = unit?.profileText?.trim();
  const row: FieldDirectory = { path, accessible, unit: unit?.unitKey, hasProfile: !!text };
  if (!path && text) {
    // Read only the two fields produced by renderMachineProfile. Do not probe on a panel read.
    const system = /^- 系统：(.+)$/m.exec(text)?.[1];
    const shell = /^- shell：(.+)$/m.exec(text)?.[1];
    if (system) row.deviceSummary = [system.replace(/（([^（）]+)）$/, " · $1"), shell].filter(Boolean).join(" · ");
  }
  return row;
}

// Check visible roots on the maintenance worker. Never scan other projects
// from a panel request or infer the identity of a detached volume.
export function* reconcileFieldLocations(repos: Repositories, machine: string, enabled: () => boolean) {
  const { db } = repos;
  const roots = db
    .prepare(
      `SELECT DISTINCT f.owner, d.value path FROM field_scope f JOIN json_each(f.roots) d
    WHERE f.machine=? AND f.revoked=0 AND EXISTS(SELECT 1 FROM field_entry e WHERE e.scope=f.id)`
    )
    .all(machine) as { owner: string; path: string }[];
  const put = db.prepare(
    "INSERT INTO field_location VALUES (?,?,?,?) ON CONFLICT(owner,machine,path) DO UPDATE SET unit=excluded.unit WHERE unit<>excluded.unit"
  );
  const remove = db.prepare("DELETE FROM field_location WHERE owner=? AND machine=? AND path=?");
  let offset = 0;
  while (offset < roots.length && enabled()) {
    yield "read" as const;
    const changes: Array<{ owner: string; path: string; key?: string }> = [];
    const started = performance.now();
    const end = Math.min(offset + 16, roots.length);
    while (offset < end && enabled()) {
      const { owner, path } = roots[offset++]!;
      if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) continue;
      const identity = currentIdentity(path);
      if (identity)
        changes.push({
          owner,
          path,
          key: l3UnitKey({ userId: owner, machineId: machine, kind: "project", identity })
        });
      else if (existsSync(path)) changes.push({ owner, path });
      if (performance.now() - started > 25) break;
    }
    yield;
    if (!enabled()) return;
    repos.transaction(() => {
      for (const { owner, path, key } of changes) {
        if (key && repos.l3Field.getUnit(key)) put.run(owner, machine, path, key);
        else remove.run(owner, machine, path);
      }
    }, "immediate");
  }
}

export function profileState({ db }: Repositories, unit: string) {
  return (
    (db.prepare("SELECT revision,job,state,pending FROM field_profile WHERE unit=?").get(unit) as
      { revision: number; job?: string; state?: string; pending?: string } | undefined) ?? { revision: 0 }
  );
}

export function clearFieldProfile(repos: Repositories, unit: L3UnitRecord) {
  repos.db
    .prepare(
      `INSERT INTO field_profile(unit,revision) VALUES(?,1)
    ON CONFLICT(unit) DO UPDATE SET revision=revision+1,
      state=CASE WHEN state IN ('sent','unknown') THEN state END,
      job=CASE WHEN state='sent' THEN job END,pending=NULL,result=NULL`
    )
    .run(unit.unitKey);
  repos.l3Field.setProfile(unit.unitKey, { text: null, fingerprint: unit.profileFingerprint ?? "" });
  repos.l3Field.refreshSnapshot(unit.unitKey);
}

// A manual refresh must still refer to a readable project and the same checkout.
export function validProfileTarget(repos: Repositories, unit: L3UnitRecord, path: string, scope: string) {
  return (
    currentIdentity(path) === unit.projectIdentity &&
    !!repos.db
      .prepare(
        `SELECT 1 FROM field_scope f
    JOIN json_each(f.roots) d WHERE f.id=? AND f.owner=? AND f.machine=? AND f.revoked=0 AND d.value=?
    AND EXISTS (SELECT 1 FROM field_entry WHERE scope=f.id)`
      )
      .get(scope, unit.userId, unit.machineId, path)
  );
}
