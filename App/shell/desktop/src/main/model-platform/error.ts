// Provider bodies, tickets and protocol fragments are never user-facing.
export class ModelError extends Error {
  constructor(
    readonly reason: "format" | "connection" | "authorization" | "invalid_request" | "throttled" | "limit" | "timeout" | "size" | "history",
    readonly notStarted = false,
  ) {
    super(reason);
  }
}

// Private model relay codes carry a category only. A failed transport
// without an explicit refusal still follows the ordinary reconnect path.
export function realtimeRejection(code: number) {
  if (code === 4401 || code === 4403) return new ModelError("authorization");
  if (code === 4402) return new ModelError("limit");
  if (code === 4429) return new ModelError("throttled");
}

// Direct Omni connections do not pass through the relay that emits 4429.
// 1007 alone is ambiguous. Keep the provider text local to this classification.
export function omniRejection(code: number, reason?: Buffer) {
  if (code === 4400) return new ModelError("invalid_request");
  if (code !== 1007 || !reason?.length) return realtimeRejection(code);
  const message = reason.toString("utf8");
  if (/requests rate limit exceeded/i.test(message) &&
      !/quota|credit|budget|payment|permission|forbidden|auth|api[-_ ]?key/i.test(message))
    return new ModelError("throttled");
}
