import type { ApiLogRecord, Repositories, TurnSearchLogKey } from "../../storage/repositories.js";
import { nowIso } from "../../utils/time.js";

type ApiLogRepository = Pick<Repositories["runtime"], "insertApiLog" | "upsertTurnSearchLog">;

export function elapsedApiLogMs(startedAt: number, endedAt = performance.now()): number {
  return Math.max(0, Math.ceil(endedAt - startedAt));
}

export function recordApiLog(
  runtime: ApiLogRepository,
  toolName: ApiLogRecord["toolName"],
  input: unknown,
  output: unknown,
  durationMs: number,
  success: boolean,
  calledAt = nowIso(),
  sourceAgent?: string,
  turnSearch?: TurnSearchLogKey
): void {
  const entry = {
    toolName,
    sourceAgent: sourceAgent?.trim() || undefined,
    inputJson: JSON.stringify(input ?? {}),
    outputJson: JSON.stringify(output ?? {}),
    durationMs: Math.max(0, Math.round(durationMs)),
    success,
    calledAt
  };
  if (turnSearch) runtime.upsertTurnSearchLog(entry, turnSearch);
  else runtime.insertApiLog(entry);
}
