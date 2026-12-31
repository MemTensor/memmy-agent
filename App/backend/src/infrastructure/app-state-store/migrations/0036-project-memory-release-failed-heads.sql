-- Old clients kept failed linked heads forever without scheduling a retry.
-- Recheck credentials, membership and space availability on the next delivery.
UPDATE project_memory_submissions SET retry_at = 0
WHERE linked_conversation IS NOT NULL AND request IS NOT NULL AND retry_at IS NULL
  AND json_extract(result, '$.status') = 'failed'
  AND json_extract(result, '$.error') IN ('unauthorized', 'forbidden', 'not_found', 'rate_limited');

-- Keep the failure receipt and digest for rejected payloads, but release the queue.
UPDATE project_memory_submissions SET request = NULL
WHERE linked_conversation IS NOT NULL AND request IS NOT NULL AND retry_at IS NULL
  AND json_extract(result, '$.status') = 'failed';
