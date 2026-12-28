export interface QueryFailures {
  count: number;
  firstAt: number;
  prolonged: boolean;
}

/** Evaluate elapsed time only when a request actually fails. A valid reply clears the streak. */
export function recordQueryFailure(previous: QueryFailures | undefined, now: number): QueryFailures {
  const count = (previous?.count ?? 0) + 1;
  const firstAt = previous?.firstAt ?? now;
  return { count, firstAt, prolonged: count >= 10 && now - firstAt >= 120_000 };
}
