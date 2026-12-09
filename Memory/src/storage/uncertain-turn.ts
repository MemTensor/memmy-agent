import type Database from "better-sqlite3";

export const UNCERTAIN_CALL = "CREDIT_CALL_UNCERTAIN";

// Called in the same transaction as the lease-checked failure (or the backfill).
// A revised turn must never inherit an earlier generation's uncertain result.
export function releaseUncertainTurn(db: Database.Database, jobId: string): void {
  db.prepare(`UPDATE raw_turns AS r SET message_payload_json = CASE j.job_type
      WHEN 'episode_assignment' THEN json_set(r.message_payload_json, '$.episode_assignment.status', 'credit_uncertain')
      ELSE json_set(r.message_payload_json, '$.episode_assignment.judgmentError', 'CREDIT_CALL_UNCERTAIN') END
    FROM evolution_jobs j WHERE j.id=? AND j.status='dead_letter'
      AND r.id=json_extract(j.payload_json,'$.rawTurnId') AND r.session_id=j.session_id
      AND r.deleted_at IS NULL AND r.redacted_at IS NULL
      AND json_extract(r.message_payload_json,'$.episode_assignment.status') IN ('pending','selected')
      AND ((j.job_type='episode_assignment' AND json_extract(r.message_payload_json,'$.episode_assignment.selection') IS NULL
        AND json_extract(j.payload_json,'$.generation')=json_extract(r.message_payload_json,'$.episode_assignment.generation'))
      OR (j.job_type='trace_summary' AND json_extract(j.payload_json,'$.turnJudge')=1
        AND json_extract(r.message_payload_json,'$.episode_assignment.turnJudge')=1
        AND json_extract(r.message_payload_json,'$.episode_assignment.judgment') IS NULL
        AND EXISTS (SELECT 1 FROM memories m WHERE m.id=j.target_memory_id AND m.deleted_at IS NULL
          AND m.content_hash=json_extract(j.payload_json,'$.contentHash')
          AND NOT EXISTS (SELECT 1 FROM evolution_jobs newer WHERE newer.target_memory_id=m.id
            AND newer.job_type='trace_summary' AND newer.rowid>j.rowid))))`).run(jobId);
}

export function backfillUncertainTurns(db: Database.Database): void {
  // 1.2.801 stored only the local HTTP error message for assignments. For
  // summaries it also persisted a structured error on the processing record.
  const rows = db.prepare(`SELECT j.id FROM evolution_jobs j WHERE j.status='dead_letter' AND j.blocked_reason IS NULL AND (
    (j.job_type='episode_assignment' AND j.last_error='平台调用结果待核实，已停止自动重试') OR
    (j.job_type='trace_summary' AND json_extract(j.payload_json,'$.turnJudge')=1
      AND j.last_error='平台调用结果待核实；请先核对消费明细，再手动重试未完成步骤。'
      AND EXISTS (SELECT 1 FROM memory_processing_state p WHERE p.memory_id=j.target_memory_id
        AND p.state='failed' AND p.error_code='CREDIT_CALL_UNCERTAIN')))`).all() as { id: string }[];
  for (const row of rows) {
    db.prepare("UPDATE evolution_jobs SET blocked_reason=? WHERE id=?").run(UNCERTAIN_CALL, row.id);
    releaseUncertainTurn(db, row.id);
  }
}
