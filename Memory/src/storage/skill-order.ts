import type { Repositories } from "./repositories.js";

// The panel and the worker must agree even for tied dates, archived defaults
// and copies of an installation in the same agent.
export const skillCardOrder = "card.updated_at DESC,card.group_id";
export const skillSourceOrder = "i.created_at,i.source,i.id";
export const skillDefaultJoin = `JOIN skill_defaults g ON g.group_id=i.group_id
  JOIN skill_instances card ON card.id=g.instance_id AND card.visible=1`;
export const skillInstanceOrder = `i.owner,(i.id=card.id) DESC,${skillCardOrder},${skillSourceOrder}`;

/** Inside the catalog transaction, permute only the FIFO slots already owned by
 * this user's unclaimed display jobs. Do not change admission, age or deadlines.
 * A delayed job keeps its position for when it becomes runnable again. */
export function orderSkillJobs({ db, runtime }: Repositories) {
  const jobs = db
    .prepare(
      `SELECT j.id, j.enqueue_seq AS seq, i.owner
    FROM evolution_jobs j JOIN skill_instances i ON i.id=json_extract(j.payload_json,'$.instanceId')
      AND j.user_id=i.owner AND j.scope_key='skill:' || i.id
    ${skillDefaultJoin}
    WHERE j.job_type='skill_display' AND j.status IN ('queued','failed')
      AND j.failure_count<j.max_attempts AND i.visible=1 AND j.enqueue_seq>0
      AND NOT EXISTS (SELECT 1 FROM skill_dirty WHERE id=i.current_id)
    ORDER BY ${skillInstanceOrder}`
    )
    .all() as { id: string; seq: number; owner: string }[];
  const moves: { id: string; seq: number }[] = [];
  for (let start = 0; start < jobs.length;) {
    let end = start + 1;
    while (end < jobs.length && jobs[end]!.owner === jobs[start]!.owner) end++;
    const slots = jobs
      .slice(start, end)
      .map((j) => j.seq)
      .sort((a, b) => a - b);
    for (let n = start; n < end; n++) {
      const job = jobs[n]!;
      if (job.seq !== slots[n - start]) moves.push({ id: job.id, seq: slots[n - start]! });
    }
    start = end;
  }
  if (!moves.length) return;
  // SQLite checks the unique index row by row. Negative slots are private to
  // this transaction and never visible to a reader or a concurrent claim.
  const update = db.prepare("UPDATE evolution_jobs SET enqueue_seq=? WHERE id=?");
  for (const move of moves) update.run(-move.seq, move.id);
  for (const move of moves) update.run(move.seq, move.id);
  runtime.scheduling.invalidateOrder();
}
