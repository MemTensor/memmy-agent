import { creditFailure } from "../model/credit-failure.js";
import { recordedOwner } from "@memmy/agent-source-core";
import { legacyGuideFields } from "../algorithm/legacy-skill-guide.js";
import {
  completeDisplay,
  correctionVersion,
  displayRuleVersion,
  storedPresentation,
  type Presentation,
  type DisplayInput
} from "../algorithm/skill-presentation.js";
import type { MemoryRow } from "../types.js";
import { stableHash } from "../utils/id.js";
import type { EvolutionJobRecord, Repositories } from "./repositories.js";
import type { Display, Instance } from "./skill-catalog.js";

const attemptsLimit = 3;
const scope = (id: string) => "skill:" + id;
type SkillJob = "skill_display" | "skill_guide_upgrade";

export function binding(instance: Instance, display: Display) {
  return {
    instanceId: instance.id,
    contentRevision: instance.content_revision,
    permissionRevision: instance.permission_revision,
    contentHash: display.current_content_hash,
    schemaVersion: display.schema_version
  };
}

export function matchesSkillJob(job: EvolutionJobRecord, instance: Instance, display: Display) {
  return (
    instance.visible &&
    instance.owner === job.userId &&
    job.targetMemoryId === (instance.source === recordedOwner ? undefined : instance.current_id) &&
    Object.entries(binding(instance, display)).every(([key, value]) => job.payload[key] === value)
  );
}

// A leased predecessor keeps its lease until it observes the new binding. It
// cannot commit its result or consume a retry belonging to its replacement.
export function retireSkillJobs(repos: Repositories, instanceId: string, keepGuide = "", keepDisplay = "") {
  repos.db
    .prepare(
      `UPDATE evolution_jobs SET status='dead_letter', blocked_reason='superseded',
    updated_at=?, payload_json=json_remove(payload_json,'$.modelSteps')
    WHERE scope_key=? AND job_type IN ('skill_display','skill_guide_upgrade')
    AND status IN ('queued','failed') AND blocked_reason IS NOT 'credit_uncertain' AND id NOT IN (?,?)
    AND json_extract(payload_json,'$.uncertainCharge') IS NOT 1
    AND json_extract(payload_json,'$.displayDispatch') IS NULL
    AND coalesce(last_error,'') NOT LIKE '%CREDIT_CALL_UNCERTAIN%'
    AND coalesce(last_error,'') NOT LIKE '%平台调用结果待核实%'
    AND coalesce(last_error,'') NOT LIKE '%扣费状态不确定%'`
    )
    .run(new Date().toISOString(), scope(instanceId), keepGuide, keepDisplay);
}

// The public columns may still include the previous copy. Only this generation's
// verified fields may count towards completion after a substantial edit.
export function displayGeneration(display: Display) {
  if (!display.generation_json) return;
  const value = JSON.parse(display.generation_json) as {
    hash: string; rule: number; original: Presentation; fields: Presentation;
  };
  if (value.hash === display.current_content_hash && value.rule === display.work_rule) return value;
}

function displayJobStatus(display: Display) {
  if (display.display_status === "compare") return "compare";
  if (displayGeneration(display) || !completeDisplay(storedPresentation(display))) return "pending";
  // Reverting to a failed edit restores its failure but not its generation.
  // The complete copy still belongs to the last successful baseline.
  if (
    (display.display_status === "failed" || display.display_status === "credit_uncertain") &&
    display.display_source_hash && display.display_source_hash !== display.current_content_hash
  ) return "compare";
  return "ready";
}

export function needsDisplayJob(display: Display) {
  return displayJobStatus(display) !== "ready";
}

// A charge belongs to the installation and effective content, not a particular
// permission, display rule or lease. Keep historic evidence after a replacement.
export function contentJobs(repos: Repositories, item: Instance, display: Display, guideHash?: string) {
  const kind = guideHash ? "skill_guide_upgrade" : "skill_display";
  const ids = repos.db
    .prepare(
      "SELECT id FROM evolution_jobs WHERE job_type=? AND scope_key=? AND user_id=? " +
        "AND json_extract(payload_json,'$.instanceId')=? AND json_extract(payload_json,?)=? ORDER BY rowid DESC"
    )
    .pluck()
    .all(kind, scope(item.id), item.owner, item.id, guideHash ? "$.guideHash" : "$.contentHash",
      guideHash ?? display.current_content_hash) as string[];
  return ids.map((id) => repos.runtime.getJob(id)!);
}

function hasDispatchResponse(job: EvolutionJobRecord) {
  const { dispatchStep, modelSteps } = job.payload;
  return typeof dispatchStep === "string" && !!modelSteps && typeof modelSteps === "object" &&
    Object.hasOwn(modelSteps, dispatchStep);
}

export function uncertain(job: EvolutionJobRecord) {
  return (
    job.blockedReason === "credit_uncertain" ||
    job.payload.uncertainCharge === true ||
    (!!job.payload.displayDispatch &&
      !hasDispatchResponse(job) &&
      (job.status !== "leased" || job.payload.displayDispatch !== job.leaseToken)) ||
    creditFailure(job.blockedReason, job.lastError) === "CREDIT_CALL_UNCERTAIN"
  );
}

export function matchesRetryReceipt(repos: Repositories, job: EvolutionJobRecord, hold?: EvolutionJobRecord) {
  const key = job.payload.manualRequest;
  if (!key) return !hold;
  return (
    typeof key === "string" &&
    !!repos.db
      .prepare(
        "SELECT 1 FROM skill_display_retries WHERE request_id=? AND instance_id=? AND job_id=?" +
          " AND hold_id IS ?"
      )
      .get(key, job.payload.instanceId, job.id, hold?.id ?? null)
  );
}

export function currentRule(job: EvolutionJobRecord, display: Display) {
  return (job.payload.ruleVersion ?? displayRuleVersion) === display.work_rule;
}

function failed(repos: Repositories, id: string, job: EvolutionJobRecord) {
  repos.db
    .prepare("UPDATE skill_display SET display_status=?,failure_id=? WHERE instance_id=?")
    .run(uncertain(job) ? "credit_uncertain" : "failed", job.id, id);
}

export function settleDisplay(repos: Repositories, job: EvolutionJobRecord) {
  if (job.jobType !== "skill_display" || typeof job.payload.instanceId !== "string") return;
  const id = job.payload.instanceId;
  const item = repos.db.prepare("SELECT * FROM skill_instances WHERE id=?").get(id) as Instance | undefined;
  const display = repos.db.prepare("SELECT * FROM skill_display WHERE instance_id=?").get(id) as
    Display | undefined;
  if (
    !item ||
    !display ||
    display.display_status === "ready" ||
    !matchesSkillJob(job, item, display) ||
    !currentRule(job, display) ||
    job.status !== "dead_letter"
  )
    return;
  const newest = contentJobs(repos, item, display).find((j) => j.blockedReason !== "superseded");
  if (newest?.id === job.id) failed(repos, id, job);
}

function legacyValidation(job: EvolutionJobRecord) {
  if (
    job.status !== "dead_letter" ||
    job.payload.correctionVersion ||
    job.blockedReason ||
    (job.failureCount ?? job.attempts) < job.maxAttempts ||
    !job.lastError?.startsWith("Invalid skill display [")
  )
    return false;
  return /"field":"display(?:Title|Description)","locale":"(?:zh-CN|en-US)","reason":"(?:length|format|language|placeholder|missing|empty|type|truncated|same_as_title|examples|retrieval)"/.test(
    job.lastError
  );
}

export function legacyFailure(item: Instance, display: Display) {
  if (display.attempts < attemptsLimit) return undefined;
  return "legacy:" + stableHash([item.id, display.current_content_hash, display.attempts]);
}

export function retryVersion(item: Instance, display: Display) {
  return stableHash([
    item.owner,
    item.current_id,
    binding(item, display),
    display.work_rule,
    display.failure_id
  ]);
}

export function enqueueManual(repos: Repositories, item: Instance, display: Display, requestId: string) {
  const key = stableHash(["skill_display", requestId, retryVersion(item, display)]);
  const at = new Date().toISOString();
  const job = repos.runtime.enqueueJobInTransaction({
    id: "job_" + key,
    jobType: "skill_display",
    userId: item.owner,
    targetMemoryId: item.source === recordedOwner ? undefined : item.current_id,
    scopeKey: scope(item.id),
    dedupeKey: "skill_display:" + key,
    status: "queued",
    attempts: 0,
    maxAttempts: 1,
    payload: {
      ...binding(item, display),
      ruleVersion: display.work_rule,
      correctionVersion,
      manualRequest: requestId,
      previousFailure: display.failure_id,
      runAfter: at,
      ...(display.attempts ? { legacyFailures: display.attempts } : {})
    },
    createdAt: at,
    updatedAt: at
  });
  repos.db
    .prepare(
      "UPDATE skill_display SET display_status=?,failure_id=NULL,attempts=0 WHERE instance_id=?"
    )
    .run(displayJobStatus(display), item.id);
  return job.id;
}

/** Runs in the catalog transaction. A deterministic ID also finds terminal jobs
 * (active dedupe alone would restart exhausted/uncertain work on each scan). */
export function planSkillJobs(
  repos: Repositories,
  item: Instance,
  display: Display,
  data: DisplayInput,
  row?: MemoryRow,
  editedNow = false
) {
  const { db, runtime } = repos;
  const now = Date.now();
  const at = new Date(now).toISOString();
  const targetMemoryId = item.source === recordedOwner ? undefined : item.current_id;
  const identity = binding(item, display);
  let wake = false;
  function ensure(jobType: SkillJob, due: number, failures = 0, wait = false, guideHash?: string) {
    let key = stableHash([jobType, item.owner, targetMemoryId, identity, guideHash]);
    let current: EvolutionJobRecord | undefined;
    let repairOf: EvolutionJobRecord | undefined;
    const jobs = contentJobs(repos, item, display, guideHash);
    // A process may have died after sending an account request but before
    // recording its result. Keep the task and all available billing evidence.
    for (const previous of jobs) {
      if (!uncertain(previous) || !["queued", "failed"].includes(previous.status)) continue;
      db.prepare(
        "UPDATE evolution_jobs SET status='dead_letter',blocked_reason='credit_uncertain',updated_at=? " +
          "WHERE id=? AND status IN ('queued','failed')"
      ).run(at, previous.id);
      previous.status = "dead_letter";
      previous.blockedReason = "credit_uncertain";
    }
    const hold = jobs.find(uncertain);
    const relevant = jobs.filter((j) => j.blockedReason !== "superseded");
    if (jobType === "skill_guide_upgrade") {
      if (hold) return hold;
      const leased = relevant.find(j => j.status === "leased");
      if (leased) return leased;
    } else {
      const active = relevant.find(
        (j) =>
          ["queued", "failed", "leased"].includes(j.status) &&
          matchesSkillJob(j, item, display) &&
          currentRule(j, display)
      );
      if (hold && (!active || !matchesRetryReceipt(repos, active, hold))) {
        const latest = relevant[0]?.status === "dead_letter" ? relevant[0] : hold;
        failed(repos, item.id, latest);
        return latest;
      }
      // A pre-upgrade or pre-withdrawal lease has not reported its charge yet.
      // Settlement rechecks eligibility once that lease has finished.
      const leased = relevant.find((j) => j.status === "leased");
      if (leased && leased.id !== active?.id) return leased;
      current = active;
      if (!current) {
        const previous = relevant[0];
        if (previous?.status === "dead_letter") {
          if (!legacyValidation(previous) || relevant.some((j) => j.payload.repairOf)) {
            failed(repos, item.id, previous);
            return previous;
          }
          repairOf = previous;
          key = stableHash([item.owner, item.id, identity.contentHash, "field-repair", correctionVersion]);
          const history = previous.lastError!.slice("Invalid skill display ".length);
          if (history.endsWith("]"))
            db.prepare("UPDATE skill_display SET issues_json=? WHERE instance_id=? AND json_valid(?)").run(
              history,
              item.id,
              history
            );
        } else if (
          previous?.status === "succeeded" &&
          matchesSkillJob(previous, item, display) &&
          currentRule(previous, display) &&
          !display.repair_pending
        ) {
          return previous;
        } else {
          if (display.work_rule !== displayRuleVersion)
            key = stableHash([key, "external", display.work_rule]);
          if (display.repair_pending) key = stableHash([key, "display-repair", display.work_rule]);
          // An unclaimed legacy job may be upgraded in place. Preserve its deadline,
          // configuration block, counters and scheduling slot.
          const queued = relevant.find(
            (j) => matchesSkillJob(j, item, display) && ["queued", "failed"].includes(j.status)
          );
          if (queued && !queued.payload.modelSteps) {
            db.prepare(
              "UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.ruleVersion',?,'$.correctionVersion',?) WHERE id=?"
            ).run(display.work_rule, correctionVersion, queued.id);
            current = runtime.getJob(queued.id);
          } else if (queued) failures = queued.failureCount ?? queued.attempts;
        }
      }
      if (display.display_status !== "compare") {
        db.prepare(
          "UPDATE skill_display SET display_status='pending',failure_id=NULL WHERE instance_id=? AND display_status!='pending'"
        ).run(item.id);
      }
    }
    const id = "job_" + key;
    current ??= runtime.getJob(id);
    const runAfter = new Date(due).toISOString();
    if (!current) {
      wake = true;
      return runtime.enqueueJobInTransaction({
        id,
        jobType,
        userId: item.owner,
        targetMemoryId,
        scopeKey: scope(item.id),
        dedupeKey: jobType + ":" + key,
        payload: {
          ...identity,
          ...(guideHash
            ? { guideHash }
            : {
                ruleVersion: display.work_rule,
                correctionVersion,
                ...(repairOf ? { repairOf: repairOf.id } : {})
              }),
          runAfter
        },
        status: "queued",
        blockedReason: wait ? "dependency" : null,
        attempts: failures,
        failureCount: failures,
        maxAttempts: repairOf ? 1 : attemptsLimit,
        createdAt: at,
        updatedAt: at
      });
    }
    if (!wait && current.blockedReason === "dependency") {
      db.prepare(
        "UPDATE evolution_jobs SET blocked_reason=NULL,updated_at=? WHERE id=? AND blocked_reason='dependency'"
      ).run(at, current.id);
      wake = true;
    }
    // A save that normalizes to the same text extends the debounce, never the retry budget.
    if (
      editedNow &&
      jobType === "skill_display" &&
      current.status === "queued" &&
      !current.blockedReason &&
      !current.attempts &&
      !current.failureCount
    ) {
      db.prepare(
        "UPDATE evolution_jobs SET payload_json=json_set(payload_json,'$.runAfter',?),updated_at=? WHERE id=?"
      ).run(runAfter, at, current.id);
      wake = true;
    }
    return current;
  }

  const legacy = db
    .prepare(
      "SELECT due,original_body IS NOT NULL AS done,source_hash FROM skill_guide_upgrade WHERE instance_id=?"
    )
    .get(item.id) as { due: number | null; done: number; source_hash: string } | undefined;
  // An old empty row without a deadline records an already attempted, abandoned upgrade.
  const needsGuide =
    row &&
    item.source === "memmy" &&
    !legacy?.done &&
    (!legacy || legacy.due !== null || legacy.source_hash !== row.contentHash) &&
    legacyGuideFields(row);
  const guide = needsGuide
    ? ensure(
        "skill_guide_upgrade",
        Math.max(legacy?.due ?? now, display.lease ? (display.due ?? now) : 0),
        0,
        false,
        row.contentHash ?? stableHash(row.memoryValue)
      )
    : undefined;
  const wait = !!guide && guide.status !== "dead_letter" && guide.status !== "succeeded";
  // Pre-queue installs can have only an exhausted counter, without a job id.
  // They require a user action, never a fresh automatic retry budget.
  const exhausted = display.attempts >= attemptsLimit && !contentJobs(repos, item, display).length;
  const fill =
    needsDisplayJob(display) && !exhausted
      ? ensure("skill_display", display.due ?? now + (data.edited ? 60_000 : 0), display.attempts, wait)
      : undefined;
  if (exhausted && display.display_status !== "ready")
    db.prepare("UPDATE skill_display SET display_status='failed',failure_id=? WHERE instance_id=?").run(
      legacyFailure(item, display),
      item.id
    );
  retireSkillJobs(repos, item.id, guide?.id, fill?.id);
  // No second timer or claim. Transfer legacy progress and its deadline exactly once.
  if (display.due !== null || display.lease || (fill && display.attempts)) {
    db.prepare("UPDATE skill_display SET due=NULL,lease=NULL,attempts=? WHERE instance_id=?").run(
      fill ? 0 : display.attempts,
      item.id
    );
  }
  if (legacy && !legacy.done && legacy.due !== null)
    db.prepare("DELETE FROM skill_guide_upgrade WHERE instance_id=? AND original_body IS NULL").run(item.id);
  return wake;
}
