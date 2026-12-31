// Some account gateways used a generic 40000 envelope. Match only explicit
// billing signals, never an arbitrary 4xx, token limit, or provider quota.
export function creditFailure(code?: string | null, detail?: string | null) {
  const value = [code, detail].join(" ");
  if (/^CREDIT_(?:CALL_IN_PROGRESS|CALL_FINISHED|CALL_INTERRUPTED|USAGE_INVALID|CHECKPOINT_CONFLICT|RECONCILIATION_REQUIRED)$/i.test(code ?? "")) {
    return "CREDIT_CALL_UNCERTAIN";
  }
  if (/\bCREDIT_CALL_UNCERTAIN\b|平台调用结果待核实|扣费状态不确定/i.test(value)) return "CREDIT_CALL_UNCERTAIN";
  if (/\bCREDIT_BALANCE_RESERVED\b|积分暂被其他调用占用/i.test(value)) return "CREDIT_BALANCE_RESERVED";
  if (/\bCREDIT_INSUFFICIENT\b|积分不足/i.test(value)) return "PAUSED_CREDIT";
  return undefined;
}

// Both queues persist the failure count. A reservation conflict consumes
// the same job budget as other attempts, including across service restarts.
export function reservationDelay(code: string, failures: number, maxAttempts: number): number | undefined {
  if (code !== "CREDIT_BALANCE_RESERVED" || failures + 1 >= maxAttempts) return undefined;
  return [30_000, 120_000][failures];
}
