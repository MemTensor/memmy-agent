import { recordedOwner } from "@memmy/agent-source-core";
import { legacyGuideFields } from "../algorithm/legacy-skill-guide.js";
import type { DisplayInput } from "../algorithm/skill-presentation.js";
import type { MemoryRow } from "../types.js";
import { stableHash } from "../utils/id.js";
import type { EvolutionJobRecord, Repositories } from "./repositories.js";
import type { Display, Instance } from "./skill-catalog.js";

const attemptsLimit = 3;
const scope = (id: string) => "skill:" + id;
type SkillJob = "skill_display" | "skill_guide_upgrade";

function binding(instance: Instance, display: Display) {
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
    AND status IN ('queued','failed') AND id NOT IN (?,?)`
    )
    .run(new Date().toISOString(), scope(instanceId), keepGuide, keepDisplay);
}

export function producerOwnsDisplay(item: Instance, data: DisplayInput) {
  return (
    !!item.content_language &&
    !data.edited &&
    data.fromCurrentProducer &&
    (item.source === "memmy" || item.source === "computer_history")
  );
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
    const key = stableHash([jobType, item.owner, targetMemoryId, identity, guideHash]);
    const id = "job_" + key;
    const current = runtime.getJob(id);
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
        payload: { ...identity, ...(guideHash ? { guideHash } : {}), runAfter },
        status: "queued",
        blockedReason: wait ? "dependency" : null,
        attempts: failures,
        failureCount: failures,
        maxAttempts: attemptsLimit,
        createdAt: at,
        updatedAt: at
      });
    }
    if (!wait && current.blockedReason === "dependency") {
      db.prepare(
        "UPDATE evolution_jobs SET blocked_reason=NULL,updated_at=? WHERE id=? AND blocked_reason='dependency'"
      ).run(at, id);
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
      ).run(runAfter, at, id);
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
  const fill =
    display.display_status !== "ready" && !producerOwnsDisplay(item, data) && display.attempts < attemptsLimit
      ? ensure("skill_display", display.due ?? now + (data.edited ? 60_000 : 0), display.attempts, wait)
      : undefined;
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
