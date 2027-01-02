import { sha256Hex } from "../../contracts/index.js";
import { checkpointCompletionText } from "../../model/completion-text.js";
import { assertCurrentJobLease } from "../../storage/job-lease-context.js";
import type { EvolutionJobRecord, Repositories } from "../../storage/repositories.js";
import { stableHash } from "../../utils/id.js";
import { COPY_VERSION } from "./field-copy.js";
import { metadata, setMetadata } from "./field-index.js";
import { fieldSnapshot } from "./field-ownership.js";

export interface FieldRow {
  target: string;
  fingerprint: string;
  owner: string;
  scope: string;
  op: "card" | "intro";
  job: string | null;
  attempts: number;
  state: string;
  result: string | null;
}

type CardSource = { content: string; scope: string | null };

// A missing scope can be a temporary display restriction. It never permits a new
// send, but a response to an already authorised request can still be kept locally.
// Bind the device to the original job, not to the mutable request scope.
export function cardSource({ db }: Repositories, row: FieldRow): CardSource | undefined {
  const source = db
    .prepare(
      `
    SELECT i.content, e.scope FROM field_request r
    JOIN evolution_jobs j ON j.id=r.job AND j.user_id=r.owner AND j.job_type='field_display'
    JOIN field_scope origin ON origin.id=j.scope_key AND origin.owner=r.owner
    JOIN field_entry e ON e.item=r.target
    JOIN l3_items i ON i.id=e.item
    JOIN l3_units u ON u.unit_key=i.unit_key AND u.user_id=r.owner AND u.machine_id=origin.machine
    JOIN memories s ON s.id=u.snapshot_memory_id
    LEFT JOIN field_scope f ON f.id=e.scope
    WHERE r.target=? AND r.fingerprint=? AND r.owner=? AND r.job=? AND r.op='card'
      AND r.state=? AND r.attempts=? AND r.version=? AND r.fingerprint=e.fingerprint||r.version
      AND i.status='active' AND ${fieldSnapshot}
      AND ((f.revoked=0 AND f.owner=u.user_id AND f.machine=u.machine_id)
        OR (e.scope IS NULL AND e.reason IN ('projectless','unknown','conflict','outside_workspace')
          AND origin.revoked=0))
  `
    )
    .get(row.target, row.fingerprint, row.owner, row.job, row.state, row.attempts, COPY_VERSION) as
    | CardSource
    | undefined;
  if (source && sha256Hex(source.content) + COPY_VERSION === row.fingerprint) return source;
}

// Only rows still owned by the unissued job can move. A continuation is a closed
// set: split it by today's scope, never absorb a new fact or restart its debounce.
export function continueCards(repos: Repositories, rows: FieldRow[], repair: boolean) {
  repos.transaction(() => {
    assertCurrentJobLease();
    const release = repos.db.prepare(`UPDATE field_request
      SET state=?, job=NULL, scope=coalesce(?,scope), resume_group=?, result=CASE WHEN ? THEN result END
      WHERE target=? AND fingerprint=? AND owner=? AND job=? AND op='card' AND state='queued'
        AND attempts=?`);
    for (const row of rows) {
      const source = cardSource(repos, row);
      const next = source ? (repair ? "repair" : "pending") : "expired";
      const group = source && !repair ? stableHash([row.job, source.scope]) : null;
      release.run(
        next,
        source?.scope ?? null,
        group,
        Number(!!source),
        row.target,
        row.fingerprint,
        row.owner,
        row.job,
        row.attempts
      );
    }
  }, "immediate");
}

// Older builds expired an entire prepared batch. Only a closed, unsent first
// request is recoverable. Never infer non-delivery from the absence of text.
export function recoverUnsentCards(repos: Repositories) {
  // v1 ran before cards outside a workspace could wait for their folder to return.
  const marker = "recovered-unsent-cards-v2";
  if (metadata(repos, marker)) return;
  const rows = repos.db
    .prepare(
      `
    SELECT r.* FROM field_request r JOIN evolution_jobs j ON j.id=r.job
    WHERE r.op='card' AND r.version=? AND r.state='expired'
      AND r.attempts=0 AND r.sent_ms IS NULL AND r.result IS NULL
      AND j.status='succeeded' AND j.job_type='field_display' AND j.user_id=r.owner
      AND json_extract(j.payload_json,'$.repair')=0
      AND json_type(j.payload_json,'$.fieldDispatch') IS NULL
      AND json_type(j.payload_json,'$.modelSteps') IS NULL
  `
    )
    .all(COPY_VERSION) as FieldRow[];
  const resume = repos.db.prepare(`UPDATE field_request SET state='pending', job=NULL, resume_group=?
    WHERE target=? AND fingerprint=? AND state='expired'`);
  for (const row of rows) {
    const source = cardSource(repos, row);
    if (source) resume.run(stableHash([row.job, source.scope]), row.target, row.fingerprint);
  }
  setMetadata(repos, marker, "1");
}

function slot(row: FieldRow, position: number) {
  const identity = [row.owner, row.job, row.target, row.fingerprint, position];
  // An intro repair also sends the accepted language. Bind it to that exact text
  // while preserving the existing slot hashes of in-flight card batches.
  return stableHash(row.op === "intro" ? [...identity, row.result] : identity);
}

// Persist just the ordered slot identities next to the worker's existing HTTP
// checkpoint. No prompts, paths or second copy of the response are needed.
export function recordFieldDispatch(
  { db }: Repositories,
  job: EvolutionJobRecord,
  rows: FieldRow[],
  step: string,
  provider: string
) {
  const dispatch = { step, provider, slots: rows.map(slot), repair: job.payload.repair === true };
  const result = db
    .prepare(
      `UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.fieldDispatch',json(?))
    WHERE id=? AND user_id=? AND job_type='field_display' AND lease_token IS ?`
    )
    .run(JSON.stringify(dispatch), job.id, job.userId, job.leaseToken ?? null);
  if (!result.changes) throw new Error("Field dispatch lost its job lease");
}

export function readFieldDispatch(job: EvolutionJobRecord, rows: FieldRow[]) {
  const dispatch = job.payload.fieldDispatch as
    | { step: string; provider: string; slots: string[]; repair: boolean }
    | undefined;
  const steps = job.payload.modelSteps as Record<string, unknown> | undefined;
  if (!dispatch || !steps || typeof dispatch.step !== "string" || typeof dispatch.provider !== "string" ||
      !Object.hasOwn(steps, dispatch.step) || dispatch.repair !== (job.payload.repair === true))
    return;
  const { slots } = dispatch;
  const intro = rows.find((row) => row.op === "intro");
  if (intro && (rows.length !== 1 || intro.target !== intro.scope || intro.scope !== job.scopeKey)) return;
  if (
    !Array.isArray(slots) ||
    slots.length > 4 ||
    new Set(slots).size !== slots.length ||
    ((intro || dispatch.repair) && slots.length !== 1) ||
    rows.some((r) => r.state !== "sent")
  )
    return;
  const positions = rows.map((r) => slots.findIndex((id, i) => id === slot(r, i)));
  if (positions.includes(-1)) return;
  const raw = checkpointCompletionText(dispatch.provider, steps[dispatch.step]);
  if (raw === undefined) return;
  return { raw, positions, keys: "ABCD".slice(0, slots.length).split("") };
}
