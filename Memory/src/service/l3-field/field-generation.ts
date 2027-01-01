import type { Repositories, EvolutionJobRecord } from "../../storage/repositories.js";
import { newId, stableHash } from "../../utils/id.js";
import { assertCurrentJobLease } from "../../storage/job-lease-context.js";
import { assertAccountSendAllowed } from "../../model/account-gate.js";
import { withModelSendGuard } from "../../model/request-scope.js";
import { fieldSnapshot, fieldTaskJoin, fieldTaskVisible } from "./field-ownership.js";
import {
  cardSource,
  continueCards,
  readCardDispatch,
  recordCardDispatch,
  recoverUnsentCards
} from "./field-card-work.js";
import { metadata, setMetadata } from "./field-index.js";
import { modelCreditFailure, ModelHttpError } from "../../model/http.js";
import type { LlmClient } from "../../model/types.js";
import {
  COPY_VERSION,
  INTRO_VERSION,
  CARD_PROMPT,
  INTRO_PROMPT,
  introRepairPrompt,
  type Intro,
  REPAIR_VERSION,
  repairPrompt,
  protectFact,
  unsafe,
  parseResponse,
  cardSchema,
  missingLanguage,
  validatedCard,
  type Card,
  checkIntro
} from "./field-copy.js";

const minute = 60000;
const displayPause = "display-pause-until";

// A single provider backs the display lane. Stop taking new batches on transport
// failures. For credit and configuration problems the worker holds the queued job.
function pauseDisplay(repos: Repositories) {
  setMetadata(repos, displayPause, String(Date.now() + 10 * minute));
}
export function settleFieldWork(repos: Repositories, job: EvolutionJobRecord) {
  if (job.status === "dead_letter") {
    repos.db
      .prepare(
        `UPDATE field_request SET state=CASE WHEN state='sent' THEN 'unknown' ELSE 'failed' END
      WHERE job=? AND state IN ('queued','sent')`
      )
      .run(job.id);
    pauseDisplay(repos);
  }
}
type Task = { id: string; thread: string; title: string; summary: string | null; turns: number; at: string };
export function sampleTasks(rows: Task[]) {
  const ordered = rows.slice().sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  const chosen: Task[] = [];
  const seen = new Set<string>();
  function take(t: Task) {
    if (!seen.has(t.thread)) {
      seen.add(t.thread);
      chosen.push(t);
    }
  }
  for (const t of ordered) {
    take(t);
    if (chosen.length === 2) break;
  }
  const other = ordered.filter((t) => !seen.has(t.thread));
  if (other.length) {
    const start = Date.parse(other.at(-1)!.at),
      width = Math.max(1, (Date.parse(other[0]!.at) - start + 1) / 4);
    const groups = Array.from({ length: 4 }, () => [] as Task[]);
    for (const row of other) groups[Math.min(3, Math.floor((Date.parse(row.at) - start) / width))]?.push(row);
    for (const group of groups.reverse()) {
      const top = group.sort((a, b) => b.turns - a.turns).find((t) => !seen.has(t.thread));
      if (top) take(top);
    }
  }
  const rich = new Set(
    chosen
      .filter((t) => t.summary)
      .sort((a, b) => b.turns - a.turns)
      .slice(0, 2)
      .map((t) => t.id)
  );
  return chosen.map((t) => ({
    id: t.id,
    title: t.title.slice(0, 200),
    summary: rich.has(t.id) ? t.summary?.slice(0, 350) : undefined
  }));
}
export function introduction({ db }: Repositories, scope: string) {
  const name = db
    .prepare("SELECT name FROM field_scope WHERE id=? AND kind!='machine' AND revoked=0")
    .pluck()
    .get(scope) as string | undefined;
  if (!name) return;
  const rows = db
    .prepare(
      `SELECT e.id, f.agent||':'||f.native thread,e.title,e.summary,e.turn_count turns,e.opened_at at
    FROM ${fieldTaskJoin}
    WHERE f.scope=? AND ${fieldTaskVisible} AND trim(e.title)!='' AND e.turn_count>0
    `
    )
    .all(scope) as Task[];
  const tasks = sampleTasks(rows.filter((t) => !unsafe(t.title + (t.summary ?? ""))));
  if (!tasks.length || unsafe(name)) return;
  return { name, tasks };
}
export function liveIntro({ db }: Repositories, scope: string, ids: string[]) {
  return (
    ids.length > 0 &&
    ids.every((id) =>
      db
        .prepare(
          `SELECT 1 FROM ${fieldTaskJoin} WHERE e.id=? AND f.scope=? AND ${fieldTaskVisible}`
        )
        .get(id, scope)
    )
  );
}
interface Work {
  target: string;
  fingerprint: string;
  owner: string;
  scope: string;
  op: "card" | "intro";
  version: string;
  first_ms: number;
  changed_ms: number;
  due_ms: number;
  sent_ms: number | null;
  attempts: number;
  state: string;
  result: string | null;
  evidence: string | null;
  job: string | null;
  resume_group: string | null;
}
export function readable(scopeAlias = "f") {
  return `i.status='active' AND ${fieldSnapshot}
    AND ${scopeAlias}.revoked=0 AND ${scopeAlias}.owner=u.user_id AND ${scopeAlias}.machine=u.machine_id`;
}
export const entryJoin = `field_entry e JOIN field_scope f ON f.id=e.scope JOIN l3_items i ON i.id=e.item
  JOIN l3_units u ON u.unit_key=i.unit_key JOIN memories s ON s.id=u.snapshot_memory_id`;
export function planCards(repos: Repositories, now: number, flush = false) {
  const { db } = repos;
  db.prepare(
    `INSERT OR IGNORE INTO field_request(target,fingerprint,owner,scope,op,version,first_ms,changed_ms,due_ms,state)
      SELECT i.id,e.fingerprint||?,u.user_id,f.id,'card',?,?,?,?, 'pending' FROM ${entryJoin}
      WHERE ${readable()}`
  ).run(COPY_VERSION, COPY_VERSION, now, now, flush ? now : now + 10 * minute);
  db.prepare(
    `UPDATE field_request AS r SET scope=(SELECT scope FROM field_entry WHERE item=r.target)
      WHERE op='card' AND EXISTS(SELECT 1 FROM field_entry WHERE item=r.target AND scope!=r.scope)`
  ).run();
}

// Publication is independent of the repair job. Withdraw both languages
// together when their source goes away, without renewing an uncertain call.
function withdrawIntro(db: Repositories["db"], scope: string, keep = "") {
  db.prepare(`UPDATE field_request SET result=NULL, job=NULL,
    state=CASE WHEN state IN ('unknown','failed') THEN state WHEN state='sent' THEN 'unknown' ELSE 'expired' END
    WHERE target=? AND op='intro' AND result IS NOT NULL AND fingerprint<>?`).run(scope, keep);
}

function introDue(history: Work[], published: boolean, first: number, changed: number) {
  if (!history.length) return changed;
  const lastSent = history.reduce((last, row) => Math.max(last, row.sent_ms ?? 0), 0);
  return Math.max(
    lastSent ? lastSent + (published ? 72 : 1) * 60 * minute : 0,
    Math.min(first + 30 * minute, changed + 5 * minute)
  );
}

export function planIntro(repos: Repositories, scope: string, owner: string, now: number) {
  const { db } = repos;
  const history = db
    .prepare("SELECT * FROM field_request WHERE target=? AND op='intro' ORDER BY changed_ms DESC")
    .all(scope) as Work[];
  const current = history.find((row) => row.result !== null);
  const input = introduction(repos, scope);
  const fingerprint = stableHash([INTRO_VERSION, input]);
  const valid = !!current && liveIntro(repos, scope, JSON.parse(current.evidence!));
  if (current && !valid) withdrawIntro(db, scope);
  const pending = history.find((r) => !r.result && (r.state === "pending" || r.state === "queued"));
  if (pending && pending.fingerprint !== fingerprint) {
    // A reactivated introduction still owns its original send history. Never
    // delete that budget if its sources move again during the debounce window.
    if (pending.attempts === 0)
      db.prepare(`DELETE FROM field_request WHERE target=? AND fingerprint=? AND attempts=0
        AND state IN ('pending','queued')`).run(scope, pending.fingerprint);
    else
      db.prepare(`UPDATE field_request SET state='expired', job=NULL WHERE target=? AND fingerprint=?
        AND state IN ('pending','queued') AND result IS NULL`).run(scope, pending.fingerprint);
  }
  if (!input) return;
  const existing = history.find((r) => r.fingerprint === fingerprint);
  // A withdrawn source may already be outside the next sample. Keep the original
  // debounce window and send history, but drop the longer publication cooldown.
  if (!valid && existing?.state === "pending") {
    const due = introDue(history, false, existing.first_ms, existing.changed_ms);
    if (due < existing.due_ms)
      db.prepare(`UPDATE field_request SET due_ms=? WHERE target=? AND fingerprint=?
        AND state='pending' AND due_ms=?`).run(due, scope, fingerprint, existing.due_ms);
    return;
  }
  if (existing && (existing.state !== "expired" || existing.result !== null || existing.attempts >= 2)) return;
  const first = pending?.first_ms ?? now;
  const due = introDue(history, valid, first, now);
  db.prepare(
    `INSERT INTO field_request(target,fingerprint,owner,scope,op,version,first_ms,changed_ms,due_ms,evidence,state)
    VALUES(?,?,?,?,'intro',?,?,?,?,?,'pending')
    ON CONFLICT(target,fingerprint) DO UPDATE SET first_ms=excluded.first_ms,changed_ms=excluded.changed_ms,
      due_ms=excluded.due_ms,evidence=excluded.evidence,state='pending',job=NULL
    WHERE op='intro' AND owner=excluded.owner AND scope=excluded.scope AND version=excluded.version
      AND state='expired' AND result IS NULL AND attempts<2`
  ).run(
    scope,
    fingerprint,
    owner,
    scope,
    INTRO_VERSION,
    first,
    now,
    due,
    JSON.stringify(input.tasks.map((t) => t.id))
  );
}

export function* planFieldWork(repos: Repositories, enabled: () => boolean, now = Date.now()) {
  if (!enabled()) return;
  // The first completed upgrade scan is a closed batch. Persist the deadline
  // with its checkpoint so a restart cannot delay the tail or flush later edits.
  repos.transaction(() => {
    const flush =
      metadata(repos, "cohort") === "upgrade" &&
      metadata(repos, "ready") === "1" &&
      !metadata(repos, "initial-cards-planned");
    planCards(repos, now, flush);
    recoverUnsentCards(repos);
    if (flush) setMetadata(repos, "initial-cards-planned", "1");
  }, "immediate");
  const scopes = repos.db
    .prepare(`SELECT DISTINCT f.id,f.owner FROM ${entryJoin} WHERE ${readable()} AND f.kind!='machine'`)
    .all() as { id: string; owner: string }[];
  for (const { id, owner } of scopes) {
    yield;
    if (!enabled()) return;
    planIntro(repos, id, owner, now);
  }
}

// Materialise at most one display job at a time. An unavailable provider therefore
// cannot turn a large backlog into thousands of failed leases.
export function enqueueFieldWork(repos: Repositories, now = Date.now()) {
  const { db } = repos;
  return repos.transaction(() => {
    if (Number(metadata(repos, displayPause)) > now) return;
    if (
      db
        .prepare(
          "SELECT 1 FROM evolution_jobs WHERE job_type='field_display' AND status IN ('queued','leased','failed') LIMIT 1"
        )
        .get()
    )
      return;
    // An index update can precede the next planning pass. Group cards by
    // the live entry even in the completion callback of an interrupted job.
    const ready = db
      .prepare(
        `SELECT * FROM (
         SELECT r.*, f.id AS live_scope FROM ${entryJoin}
         JOIN field_request r ON r.target=e.item AND r.owner=f.owner
         WHERE r.op='card' AND r.state IN ('pending','repair')
           AND r.version=? AND r.fingerprint=e.fingerprint||r.version AND ${readable()}
         UNION ALL
         SELECT r.*, r.scope AS live_scope FROM field_request r
         WHERE r.op='intro' AND r.state IN ('pending','repair')
           AND EXISTS (SELECT 1 FROM ${entryJoin} WHERE e.scope=r.scope AND f.owner=r.owner AND ${readable()})
       ) ORDER BY resume_group IS NULL, first_ms, target`
      )
      .all(COPY_VERSION) as (Work & { live_scope: string })[];
    const groups = new Map<string, Work[]>();
    for (const r of ready) {
      r.scope = r.live_scope;
      const key = r.state === "repair" || r.op === "intro"
        ? JSON.stringify([r.target, r.fingerprint])
        : JSON.stringify(["cards", r.scope, r.resume_group]);
      const group = groups.get(key) ?? [];
      group.push(r);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const first = group[0]!;
      const due =
        first.op === "intro" || first.state === "repair" || first.due_ms === first.first_ms
          ? first.due_ms
          : Math.min(first.first_ms + 30 * minute, group.at(-1)!.due_ms);
      if (!first.resume_group && group.length < 4 && now < due) continue;
      const batch = group.slice(0, 4);
      const at = new Date(now).toISOString();
      const job = repos.runtime.enqueueJobInTransaction({
        id: newId("job"),
        jobType: "field_display",
        userId: first.owner,
        status: "queued",
        scopeKey: first.scope,
        dedupeKey: "field:" + stableHash(batch.map((r) => [r.target, r.fingerprint, r.attempts])),
        payload: { source: "l3.field.display", repair: first.state === "repair" },
        attempts: 0,
        maxAttempts: 2,
        createdAt: at,
        updatedAt: at
      });
      for (const r of batch)
        db.prepare(`UPDATE field_request SET state='queued',job=?,scope=?,resume_group=NULL
          WHERE target=? AND fingerprint=?`).run(job.id, r.scope, r.target, r.fingerprint);
      return job.id;
    }
  }, "immediate");
}

function currentIntro(repos: Repositories, r: Work) {
  const exists = repos.db.prepare(`SELECT 1 FROM ${entryJoin}
    JOIN field_request req ON req.scope=e.scope AND req.owner=f.owner
    WHERE req.op='intro' AND req.target=? AND req.scope=? AND req.owner=? AND req.fingerprint=?
      AND req.version=? AND req.job=? AND req.state=? AND req.attempts=? AND ${readable()} LIMIT 1`)
    .get(r.target, r.scope, r.owner, r.fingerprint, INTRO_VERSION, r.job, r.state, r.attempts);
  if (!exists) return;
  const input = introduction(repos, r.scope);
  return stableHash([INTRO_VERSION, input]) === r.fingerprint ? input : undefined;
}

export async function generateFieldWork(
  repos: Repositories,
  job: EvolutionJobRecord,
  llm: LlmClient,
  enabled: () => boolean,
  shutdown?: AbortSignal
) {
  const { db } = repos;
  const batch = db
    .prepare("SELECT * FROM field_request WHERE job=? AND owner=? AND state IN ('queued','sent') ORDER BY target")
    .all(job.id, job.userId) as Work[];
  if (!batch.length) return;
  const repair = job.payload.repair === true;
  const cards = batch[0]!.op === "card";
  const recovering = batch.some(row => row.state === "sent");
  const receipt = cards && recovering ? readCardDispatch(job, batch) : undefined;
  // Never build a replacement for an ambiguous dispatch. Old jobs without a
  // slot map can only replay an exact HTTP checkpoint via the old request hash.
  const missingStep = !Object.keys(job.payload.modelSteps ?? {}).length;
  const brokenMapping = cards && job.payload.fieldDispatch !== undefined && !receipt;
  if (recovering && (missingStep || brokenMapping)) {
    db.prepare("UPDATE field_request SET state='unknown' WHERE job=? AND owner=? AND state='sent'").run(job.id, job.userId);
    pauseDisplay(repos);
    return;
  }
  const canSend = () => !shutdown?.aborted && enabled();
  const update = (r: Work, state: string, result?: unknown) => {
    // Transport errors must not erase a validated language from the first pass.
    const stored = state === "expired" ? null : result ? JSON.stringify(result) : r.result;
    db
      .prepare(`UPDATE field_request SET state=?,result=? WHERE job=? AND target=? AND fingerprint=?
        AND owner=? AND op=? AND version=? AND state=? AND attempts=?`)
      .run(state, stored, job.id, r.target, r.fingerprint, r.owner, r.op, r.version, r.state, r.attempts);
  };
  const expire = (row: Work) => {
    // A newer sample cancels the repair. Only losing the original evidence
    // invalidates the language that readers can already see.
    const published =
      row.op === "intro" && row.result && row.evidence && liveIntro(repos, row.scope, JSON.parse(row.evidence));
    update(row, published ? "done" : "expired");
  };
  // Release only the unissued job. Its request keeps the original deadline,
  // accepted language and attempt count, including on a paused repair.
  const releaseUnsent = (rows: Work[], reason: "paused" | "stale") => {
    if (cards) return continueCards(repos, rows, repair);
    repos.transaction(() => {
      assertCurrentJobLease();
      for (const row of rows) {
        if (reason !== "paused" || shutdown?.aborted || row.state !== "queued" || !currentIntro(repos, row)) {
          expire(row);
          continue;
        }
        db.prepare(`UPDATE field_request SET state=?,job=NULL
          WHERE op='intro' AND target=? AND fingerprint=? AND owner=? AND job=? AND state='queued' AND attempts=?`)
          .run(repair ? "repair" : "pending", row.target, row.fingerprint, row.owner, row.job, row.attempts);
      }
    }, "immediate");
  };
  if (!canSend()) {
    if (!recovering && !shutdown?.aborted) return releaseUnsent(batch, "paused");
    throw new Error("Field display temporarily unavailable");
  }
  if (!receipt && !llm.isConfigured()) throw new Error("Field display temporarily unavailable");
  const inputs: Record<string, ReturnType<typeof protectFact>> = {};
  const accepted: Work[] = [];
  let intro: ReturnType<typeof introduction>;
  for (const [i, row] of batch.entries()) {
    const source = cards ? cardSource(repos, row) : undefined;
    if (cards && row.state === "queued" && source?.scope === null) {
      continueCards(repos, [row], repair);
      continue;
    }
    const input = cards ? source?.content : currentIntro(repos, row);
    if (!input || (repair && cards && row.attempts < 1)) {
      expire(row);
      continue;
    }
    if (unsafe(JSON.stringify(input)) || (row.attempts >= 2 && row.state !== "sent")) {
      update(row, "failed");
      continue;
    }
    if (typeof input === "string") {
      const fact = protectFact(input);
      if (repair) fact.form = "T";
      const index = receipt ? receipt.positions[i]! : accepted.length;
      inputs["ABCD"[index]!] = fact;
    } else intro = input;
    accepted.push(row);
  }
  if (!accepted.length) return;
  const keys = Object.keys(inputs);
  // Repairs are queued one item at a time. The persisted pair is local only,
  // including after worker restarts and credit-checkpoint replays.
  const saved = repair && accepted[0]!.result ? JSON.parse(accepted[0]!.result) : undefined;
  const previous: { values: Card; form: string } | undefined = intro ? undefined : saved;
  const savedIntro: Intro | undefined = intro ? saved : undefined;
  const missing = savedIntro ? (savedIntro.zh ? "en" : "zh") : undefined;
  const language = missingLanguage(previous?.values);
  const messages = [
    {
      role: "system" as const,
      content: missing ? introRepairPrompt(missing) : intro ? INTRO_PROMPT : repair ? repairPrompt(language) : CARD_PROMPT
    },
    { role: "user" as const, content: JSON.stringify(savedIntro ? { ...intro, accepted: savedIntro } : intro ?? inputs) }
  ];
  // The HTTP guard runs after model admission, which may have taken much
  // longer than preparing the prompt. Re-read the entire group in one claim.
  const dispatchBlock = () => {
    if (!canSend()) return "paused";
    if (!cards) return accepted.every(row => currentIntro(repos, row)) ? undefined : "stale";
    const scopes = accepted.map(row => cardSource(repos, row)?.scope);
    return scopes[0] && scopes.every(scope => scope === scopes[0]) ? undefined : "stale";
  };
  if (cards && !recovering && dispatchBlock()) return continueCards(repos, accepted, repair);
  let sent = false;
  // The flag can change again before the rejected promise reaches catch.
  let blocked: ReturnType<typeof dispatchBlock>;
  // Pausing new calls does not invalidate a reply to an authorised request.
  // Check the same live request and sources at checkpoint and publication.
  const acceptsReply = (row: Work) =>
    row.state === "sent" && !shutdown?.aborted && !!(cards ? cardSource(repos, row) : currentIntro(repos, row));
  const claim = (account?: boolean, step?: string) => {
    repos.transaction(() => {
      assertCurrentJobLease();
      if (sent || recovering) throw new Error("CREDIT_CALL_UNCERTAIN");
      blocked = dispatchBlock();
      if (blocked) throw new Error("Stale field request");
      // Another request may have paused this account since the worker took the job.
      if (account) assertAccountSendAllowed();
      if (cards && step) recordCardDispatch(repos, job, accepted, step, llm.config?.provider);
      const mark = db.prepare(`UPDATE field_request SET state='sent',attempts=attempts+1,sent_ms=?
        WHERE target=? AND fingerprint=? AND owner=? AND job=? AND state='queued' AND attempts=? AND attempts<2`);
      for (const row of accepted) {
        if (!mark.run(Date.now(), row.target, row.fingerprint, row.owner, job.id, row.attempts).changes)
          throw new Error("Field request lost its claim");
      }
    }, "immediate");
    sent = true;
    for (const row of accepted) {
      row.state = "sent";
      row.attempts++;
    }
  };
  let raw: string;
  try {
    raw = receipt?.raw ?? await withModelSendGuard(
      claim,
      () =>
        llm.complete(messages, {
          operation: intro ? "field.intro" : "field.card",
          temperature: 0.1,
          thinkingMode: "disabled",
          maxRetries: 0,
          timeoutMs: 60000,
          jsonMode: true,
          maxTokens: intro ? 450 : 3000,
          jsonSchema: missing ? {
            type: "object",
            additionalProperties: false,
            required: [missing],
            properties: { [missing]: { type: "string" } }
          } : intro ? undefined : cardSchema(keys, language),
          onInputPrepared: (actual) => {
            if (actual.some((v, i) => v.content !== messages[i]?.content)) throw new Error("Field input too long");
          }
        }),
      () => (sent || recovering) ? accepted.some(acceptsReply) : !dispatchBlock()
    );
    // Test and offline providers may not use the HTTP dispatch guard.
    if (!sent && !recovering) claim();
  } catch (error) {
    const credit = modelCreditFailure(error);
    const rejected =
      (credit && credit !== "CREDIT_CALL_UNCERTAIN") ||
      (error instanceof ModelHttpError && [401, 403, 429].includes(error.httpStatus));
    const uncertain = sent || recovering;
    // A concurrent pause must not turn an input limit or credit rejection into a fresh request.
    if (!uncertain && !rejected && !(error instanceof Error && /input too long/i.test(error.message))) {
      const reason = blocked ?? dispatchBlock();
      if (reason && !credit) return releaseUnsent(accepted, reason);
      throw error;
    }
    // An explicit rejection can go back through the shared credit gate.
    // Preserve the attempt already marked by claim() and never reopen a repair.
    if (!recovering && rejected && accepted.every(r => r.attempts === (sent ? 1 : 0))) {
      db.prepare("UPDATE field_request SET state='queued' WHERE job=? AND state='sent'").run(job.id);
      throw error;
    }
    for (const r of accepted) update(r, uncertain && !rejected ? "unknown" : "failed");
    if (uncertain || rejected) pauseDisplay(repos);
    if (credit) throw error;
    return;
  }
  const parsed = parseResponse(raw, receipt?.keys ?? keys);
  const persist = () =>
    repos.transaction(() => {
      assertCurrentJobLease();
      for (const [i, row] of accepted.entries()) {
        if (!acceptsReply(row)) {
          expire(row);
          continue;
        }
        if (intro) {
          const brief = checkIntro(raw, savedIntro);
          if (brief) withdrawIntro(db, row.target, row.fingerprint);
          const partial = brief && (!brief.zh || !brief.en);
          const needsRepair = partial && !repair && row.attempts === 1;
          update(row, needsRepair ? "repair" : brief ? "done" : "failed", brief);
          continue;
        }
        const key = keys[i]!;
        const input = inputs[key]!;
        const values = validatedCard(input, parsed[key], previous?.values);
        const needsRepair = !repair && row.attempts === 1 && (!values || !!missingLanguage(values));
        const result = values && {
          form: previous?.form ?? input.form,
          values,
          ...(repair && { repair: { version: REPAIR_VERSION, target: language ?? "both", form: input.form } })
        };
        update(row, needsRepair ? "repair" : values ? "done" : "failed", result);
        if (needsRepair)
          db.prepare("UPDATE field_request SET due_ms=0 WHERE job=? AND target=?").run(job.id, row.target);
      }
    }, "immediate");
  try {
    persist();
  } catch (error) {
    if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
    // A concurrent metadata commit may briefly hold the writer. Only retry the
    // local transaction, never the model call that provided its input.
    await new Promise((resolve) => setTimeout(resolve, 100));
    persist();
  }
}
