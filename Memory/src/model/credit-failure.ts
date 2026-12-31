// Some account gateways used a generic 40000 envelope. Match only explicit
// billing signals, never an arbitrary 4xx, token limit, or provider quota.
export function creditFailure(code?: string | null, detail?: string | null) {
  const value = [code, detail].join(" ");
  if (/\bCREDIT_CALL_UNCERTAIN\b|平台调用结果待核实|扣费状态不确定/i.test(value)) return "CREDIT_CALL_UNCERTAIN";
  if (/\bCREDIT_BALANCE_RESERVED\b|积分暂被其他调用占用/i.test(value)) return "CREDIT_BALANCE_RESERVED";
  if (/\bCREDIT_INSUFFICIENT\b|积分不足/i.test(value)) return "PAUSED_CREDIT";
  return undefined;
}
