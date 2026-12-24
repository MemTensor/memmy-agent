// Only opaque renderer-generated numbers cross the loopback boundaries.
// Keep them separate from user scope, view parameters and request deduplication.
export type SkillTimingSink = (event: "skill.page.desktop", fields: Record<string, string | number | undefined>) => void;

export class SkillPageTiming {
  private forwarded?: number;
  private received?: number;
  private unattributedMs?: number;
  private memoryStatus?: number;
  private attempts = 0;
  private readonly start: number;

  constructor(
    readonly header: string,
    elapsed: number,
    private readonly log: SkillTimingSink = console.info
  ) {
    this.start = performance.now() - elapsed;
  }
  forward() {
    this.attempts++;
    this.forwarded = performance.now();
  }
  receive(response: Response) {
    this.received = performance.now();
    this.memoryStatus = response.status;
    const duration = response.headers?.get?.("x-memmy-panel-ms");
    if (this.forwarded !== undefined && duration && Number.isFinite(Number(duration))) {
      this.unattributedMs = Math.max(0, this.received - this.forwarded - Number(duration));
    }
  }
  elapsed() {
    return performance.now() - this.start;
  }
  finish(op: string, status: number | "cancelled") {
    try {
      const [operationId, requestId] = this.header.split(".");
      this.log("skill.page.desktop", {
        operationId,
        requestId,
        op,
        status,
        attempts: this.attempts,
        memoryStatus: this.memoryStatus,
        forwardedMs: this.forwarded === undefined ? undefined : this.forwarded - this.start,
        receivedMs: this.received === undefined ? undefined : this.received - this.start,
        unattributedMs: this.unattributedMs,
        durationMs: this.elapsed()
      });
    } catch {
      /* Timing output is best effort. */
    }
  }
}
