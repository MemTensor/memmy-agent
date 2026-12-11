import { randomUUID } from "node:crypto";

const active = new WeakMap<object, SitModelAttempt>();

export class SitModelAttempt {
  private readonly callId = randomUUID();
  private readonly started = performance.now();
  private attemptStarted = this.started;
  private attempt = 0;

  static forCall(args: { model?: string | null }): SitModelAttempt | undefined {
    if (args.model !== "agent_chat" || !process.env.MEMMY_TEST_PROFILE_ROOT
      || process.env.MEMMY_ENABLE_SIGNED_TEST_PROFILE !== "1") return;
    const trace = new SitModelAttempt();
    active.set(args, trace);
    return trace;
  }

  static current(args: object): SitModelAttempt | undefined {
    return active.get(args);
  }

  start(): void {
    this.attempt++;
    this.attemptStarted = performance.now();
    this.event("attempt_start");
  }

  event(event: string, fields: Record<string, unknown> = {}): void {
    const now = performance.now();
    process.stderr.write(`[sit-model-attempt] ${JSON.stringify({
      at: new Date().toISOString(), callId: this.callId, model: "agent_chat", event,
      attempt: this.attempt, retryCount: this.attempt - 1,
      attemptMs: Math.round(now - this.attemptStarted), callMs: Math.round(now - this.started), ...fields,
    })}\n`);
  }

  error(raw: unknown): void {
    // Node may wrap socket/DNS errors in both an SDK error and an AggregateError.
    const codes = new Set<string>();
    const seen = new Set<object>();
    const visit = (value: unknown): void => {
      if (!value || typeof value !== "object" || seen.has(value) || seen.size >= 16) return;
      seen.add(value);
      const err = value as { code?: unknown; cause?: unknown; errors?: unknown };
      if (typeof err.code === "string" && /^(?:E[A-Z0-9_]+|UND_ERR_[A-Z0-9_]+|ERR_[A-Z0-9_]+|ABORT_ERR)$/.test(err.code)) {
        codes.add(err.code);
      }
      visit(err.cause);
      if (Array.isArray(err.errors)) err.errors.forEach(visit);
    };
    visit(raw);
    const status = (raw as { status?: unknown } | null)?.status;
    this.event("sdk_error", { errorCodes: [...codes], httpStatus: typeof status === "number" ? status : null });
  }
}
