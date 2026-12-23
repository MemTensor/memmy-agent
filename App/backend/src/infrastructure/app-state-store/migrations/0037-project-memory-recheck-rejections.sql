-- Older clients dropped rejected requests, including images refused by text-only
-- gateways. Only definite rejections can be rebuilt from an authorized transcript.
UPDATE project_memory_submissions SET result = json_set(result, '$.retry_rejected', 1)
WHERE linked_conversation IS NOT NULL AND request IS NULL AND retry_at IS NULL
  AND json_valid(result)
  AND json_extract(result, '$.status') = 'failed'
  AND json_extract(result, '$.error') IN ('invalid_argument', 'unauthorized', 'forbidden', 'not_found', 'rate_limited')
  AND json_extract(result, '$.task_id') IS NULL
  AND coalesce(json_extract(result, '$.requires_review'), 0) = 0;

CREATE INDEX project_memory_recheck_rejections
  ON project_memory_submissions(account, project, linked_conversation)
  WHERE json_valid(result) AND json_extract(result, '$.retry_rejected') = 1;
