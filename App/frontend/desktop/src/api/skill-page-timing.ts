import type { PanelBrowseInput } from "@memmy/local-api-contracts";

type Action =
  | "initial"
  | "firstPageChange"
  | "page"
  | "repeat"
  | "search"
  | "filter"
  | "refresh"
  | "retry"
  | "check"
  | "prefetch"
  | "update";
type Outcome = "completed" | "cancelled" | "superseded" | "failed";
export type QueueStage = "browse" | "create" | "http";
type RequestTiming = {
  requestId: string;
  op: PanelBrowseInput["op"];
  queueMs: number;
  responseMs?: number;
  status?: number;
  unattributedMs?: number;
  parsedMs?: number;
  result?: "ok" | "cancelled" | "failed";
};

function nonce() {
  try {
    return crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  } catch {
    return "";
  }
}
function ms(start: number) {
  return Math.round((performance.now() - start) * 10) / 10;
}

// Each queue execution has one span. Subscribers share that span (including retries),
// without sharing abort signals or including diagnostics in the request key.
export class SkillRequestSpan {
  private readonly enqueued = performance.now();
  private readonly children: SkillRequestSpan[] = [];
  private readonly calls: RequestTiming[] = [];
  private reused = false;
  private queueWaitMs?: number;
  cached = false;
  recovered = false;
  constructor(
    readonly operationId: string,
    private readonly queue?: QueueStage
  ) {}

  dispatched() {
    this.queueWaitMs ??= ms(this.enqueued);
  }

  child(queue: QueueStage, shared?: SkillRequestSpan) {
    const span = shared ?? new SkillRequestSpan(this.operationId, queue);
    this.children.push(span);
    if (shared) this.reused = true;
    return span;
  }

  snapshot(): SpanSnapshot {
    const children = this.children.map((child) => child.snapshot());
    return {
      reused: this.reused || children.some((c) => c.reused),
      cached: this.cached || children.some((c) => c.cached),
      recovered: this.recovered || children.some((c) => c.recovered),
      queues: [
        ...(this.queue
          ? [
              {
                stage: this.queue,
                waitMs: this.queueWaitMs ?? ms(this.enqueued),
                dispatched: this.queueWaitMs !== undefined
              }
            ]
          : []),
        ...children.flatMap((c) => c.queues)
      ],
      requests: [...this.calls, ...children.flatMap((c) => c.requests)]
    };
  }

  async send<T>(
    op: PanelBrowseInput["op"],
    signal: AbortSignal,
    run: (header: string, received: (response: Response) => void) => Promise<T>
  ) {
    const start = performance.now();
    const requestId = nonce();
    const timing: RequestTiming = { requestId, op, queueMs: this.queueWaitMs ?? ms(this.enqueued) };
    this.calls.push(timing);
    try {
      const data = await run(
        this.operationId && requestId ? this.operationId + "." + requestId : "",
        (response) => {
          timing.status = response.status;
          timing.responseMs = ms(start);
          const value = response.headers?.get?.("x-memmy-panel-ms");
          if (value && Number.isFinite(Number(value))) {
            // The round trip includes transport and time before handler entry. Neither is SQL time.
            timing.unattributedMs = Math.max(0, timing.responseMs - Number(value));
          }
        }
      );
      timing.result = "ok";
      return data;
    } catch (error) {
      timing.result = signal.aborted ? "cancelled" : "failed";
      throw error;
    } finally {
      timing.parsedMs = ms(start);
    }
  }
}
type SpanSnapshot = {
  queues: { stage: QueueStage; waitMs: number; dispatched: boolean }[];
  reused: boolean;
  cached: boolean;
  recovered: boolean;
  requests: RequestTiming[];
};

export class SkillPageTiming extends SkillRequestSpan {
  private readonly started = performance.now();
  private submittedMs?: number;
  private dataMs?: number;
  private commitMs?: number;
  private done = false;
  private frame?: number;

  constructor(
    private action: Action,
    readonly from: number,
    readonly target: number
  ) {
    super(nonce());
  }
  submit() {
    this.submittedMs ??= ms(this.started);
  }
  received() {
    this.dataMs = ms(this.started);
  }

  committed(page: number) {
    if (this.done) return;
    this.commitMs = ms(this.started);
    if (typeof requestAnimationFrame !== "function") return this.end("completed", page);
    // The second frame is an observable upper estimate, not a browser paint timestamp.
    this.frame = requestAnimationFrame(() => {
      this.frame = requestAnimationFrame(() => this.end("completed", page, true));
    });
  }

  end(result: Outcome, page?: number, painted = false) {
    if (this.done) return;
    this.done = true;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    try {
      const spans = this.snapshot();
      const durationMs = ms(this.started);
      console.info("skill.page.renderer", {
        operationId: this.operationId,
        action: this.action,
        from: this.from,
        target: this.target,
        finalPage: page,
        result:
          spans.recovered && (result === "completed" || result === "failed")
            ? result === "completed"
              ? "recovered"
              : "recoveryFailed"
            : result,
        submittedMs: this.submittedMs,
        dataMs: this.dataMs,
        commitMs: this.commitMs,
        approximatePaintMs: painted ? durationMs : undefined,
        durationMs,
        ...spans
      });
    } catch {
      /* A diagnostic sink must never fail a panel read. */
    }
  }
}
