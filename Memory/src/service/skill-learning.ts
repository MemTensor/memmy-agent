import type { SkillLearningInput, SkillLearningOutput } from "../contracts/memory-runtime.js";
import type { SkillCatalog } from "../storage/skill-catalog.js";
import {
  contentJobs,
  enqueueManual,
  legacyFailure,
  needsDisplayJob,
  retryVersion,
  uncertain
} from "../storage/skill-jobs.js";
import { orderSkillJobs } from "../storage/skill-order.js";
import { DEVICE_MEMORY_OWNER } from "./namespace/memory-owner.js";

const declined = { status: "declined" } as const;

// A user action creates a distinct job. A receipt never reopens the original
// failure or changes the credit protection on any other job.
export function retrySkillLearning(
  catalog: SkillCatalog,
  input: SkillLearningInput,
  userId?: string
): SkillLearningOutput {
  const { repos } = catalog;
  const { db } = repos;
  const { operationId, instance, version, checkOnly } = input;
  if (!checkOnly) catalog.sync();
  return repos.transaction(
    (): SkillLearningOutput => {
      const item = catalog.get(instance);
      if (!item?.visible || (userId && item.owner !== DEVICE_MEMORY_OWNER && item.owner !== userId))
        return declined;
      const content = catalog.content(item);
      const display = catalog.display(instance);
      if (!content || !display || display.current_content_hash !== content.data.hash) return declined;
      const receipt = db
        .prepare("SELECT instance_id,binding FROM skill_display_retries WHERE request_id=?")
        .get(operationId) as { instance_id: string; binding: string } | undefined;
      if (receipt)
        return receipt.instance_id === instance && receipt.binding === version
          ? { status: "accepted" }
          : declined;
      if (!needsDisplayJob(display)) return { status: "ready" };
      if (
        checkOnly ||
        !display.failure_id ||
        !["failed", "credit_uncertain"].includes(display.display_status) ||
        retryVersion(item, display) !== version
      )
        return declined;
      const jobs = contentJobs(repos, item, display);
      const hold = jobs.find(uncertain);
      if (
        jobs.some((j) => ["leased", "queued", "failed"].includes(j.status)) ||
        !(jobs.length
          ? jobs.some((j) => j.id === display.failure_id && j.status === "dead_letter")
          : display.failure_id === legacyFailure(item, display)) ||
        (display.display_status === "credit_uncertain" && !hold)
      )
        return declined;
      const job = enqueueManual(repos, item, display, operationId);
      db.prepare(
        "INSERT INTO skill_display_retries(request_id,instance_id,binding,failure_id,hold_id,job_id,created_at)" +
          " VALUES(?,?,?,?,?,?,?)"
      ).run(operationId, instance, version, display.failure_id, hold?.id ?? null, job, Date.now());
      orderSkillJobs(repos);
      return { status: "accepted" };
    },
    checkOnly ? "deferred" : "immediate"
  );
}
