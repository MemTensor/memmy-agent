import { sideDiveDiagnostic } from "./diagnostics.js";
import { blocked, MemoryEvidence, queryKey, sensitiveCategory, type PageRef, type RecallRequest, type RecallResult } from "./memory-evidence.js";
import { randomUUID } from "node:crypto";

export type IndexStatus = { state: string; total: number; indexed: number; skipped: number; warmMs: number; restored?: number; persistent?: boolean;
    model?: string; dim?: number; modelReady?: boolean; pending?: number; failed?: number; scanning?: boolean;
    generation?: number; retries?: number; entities?: number; prebuilt?: number; segments?: number; eligibleSegments?: number };
export interface RecallEvent {
  stage: string;
  diskOnly?: boolean;
  peer?: string;
  task?: number;
  scope?: "task" | "temporary" | "ambiguous";
  call?: string;
  turn?: number;
  query?: string;
  reason?: string;
  references?: string[];
  elapsedMs?: number;
  metrics?: Record<string, string | number>;
  index?: IndexStatus;
}

export type FeedbackEvent = Pick<RecallEvent, "peer" | "turn" | "stage" | "reason" | "call"> & {
  progress?: string; task?: number; count?: number; title?: string;
  anchor?: [number, number]; display?: number;
};
type InputSource = "typed" | "spoken_summary";
export interface RealtimeMemoryPort {
  feedback?(event: FeedbackEvent): void;
  readonly lifetime: AbortSignal;
  recall(query: string, signal: AbortSignal, report?: (metrics: Record<string, string | number>) => void, recheck?: PageRef[], inputSource?: InputSource): Promise<string[]>;
  prepare?(signal: AbortSignal): Promise<IndexStatus>;
  trace?(event: RecallEvent): void;
}

export function recallQuery(args: unknown): string | undefined {
  return recallRequest(args)?.query;
}

export function recallRequest(args: unknown): RecallRequest | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(k => !["query", "progress", "mode", "progressAnchor"].includes(k)) ||
      !("query" in args) || typeof args.query !== "string" || args.query.length > 256) return;
  const text = args.query.trim();
  if (text.length < 2 || /[\u0000-\u001f]/.test(args.query) || !queryKey(text)) return;
  const mode = "mode" in args ? args.mode : "search";
  if (mode !== "more" && mode !== "refine" && mode !== "search" && mode !== "replace") return;
  const progress = "progress" in args && typeof args.progress === "string" ? args.progress.trim() || undefined : undefined;
  const hint = "progressAnchor" in args ? args.progressAnchor : undefined;
  const parts = progress && typeof hint === "string" && hint.length <= 32 && /^\s*(\d{1,6})\s*,\s*(\d{1,6})\s*$/u.exec(hint);
  return { query: text, mode, progress, ...(parts && { progressAnchor: [Number(parts[1]), Number(parts[2])] as [number, number] }) };
}

type RecordState = { evidence: MemoryEvidence; expires: number };

// Lives for one listening lease. A history snapshot is trusted only after
// NativeStream.created verifies the session, history and revision.
export class RecallHistory {
  readonly slots = new Set<symbol>();
  peak = 0;
  rejected = 0;
  private tasks = new Map<number, RecordState>();
  private owner?: AbortSignal;
  private id?: string;

  bind(owner: AbortSignal, history?: string, resume = true) {
    if (!resume || this.owner !== owner || (history && history !== this.id)) {
      this.tasks.clear();
      this.id = history;
      this.owner = owner;
    }
  }

  take(id: number, initial?: MemoryEvidence) {
    const now = performance.now();
    for (const [key, row] of this.tasks) if (row.expires <= now) this.tasks.delete(key);
    const evidence = this.tasks.get(id)?.evidence ?? initial ?? new MemoryEvidence();
    this.tasks.delete(id);
    if (this.tasks.size >= 16) this.tasks.delete(this.tasks.keys().next().value!);
    this.tasks.set(id, { evidence, expires: Infinity });
    return evidence;
  }

  retire(id: number, stage: string) {
    const row = this.tasks.get(id);
    if (!row) return;
    if (stage === "task_done" || stage === "task_queued")
      row.expires = Math.min(row.expires, performance.now() + (stage === "task_done" ? 30_000 : 300_000));
    else this.tasks.delete(id);
  }

  reconcile(ids: Set<number>) {
    for (const id of this.tasks.keys()) if (!ids.has(id)) this.tasks.delete(id);
  }

  clear() { this.tasks.clear(); }
}

export class RealtimeMemory {
  private input = new AbortController();
  private evidence = new MemoryEvidence();
  private inflight = new Map<string, symbol>();
  private revision = 0;
  private owner?: AbortSignal;
  private taskId?: number;
  private active = new Map<number, { title?: string; source?: InputSource }>();
  private submission?: string;
  private historyId?: string;
  private peer = randomUUID();
  private turn = 0;
  private action = false;
  private receipts = new Map<string, { call: string; turn: number; task?: number; start: number }>();

  constructor(private port: RealtimeMemoryPort, private life: AbortSignal, private history = new RecallHistory()) {}

  restore(historyId: string, continuing: boolean, tasks: Record<string, unknown>[]) {
    this.historyId = historyId;
    this.owner = this.port.lifetime;
    this.history.bind(this.owner, historyId, continuing);
    if (!continuing) {
      this.feedback("new_history");
      return;
    }
    this.history.reconcile(new Set(tasks.filter(task => !task.hidden).map(task => Number(task.id))));
    this.feedback("resuming");
    for (const task of tasks) {
      if (task.hidden || task.state !== "active") {
        this.history.retire(Number(task.id), task.state === "queued" ? "task_queued" : "task_done");
        continue;
      }
      const id = Number(task.id);
      this.task("task_active", id, typeof task.title === "string" ? task.title : undefined, task.submission_id, task.source);
      this.trace("task_active", { diskOnly: true, reason: "resume", metrics: { taskId: id } });
    }
  }

  typed(submission?: string) {
    this.finish();
    this.submission = submission;
  }

  finish() {
    for (const id of this.active.keys()) this.history.retire(id, "task_done");
    this.active.clear();
    this.taskId = this.submission = undefined;
    this.switchTo(new MemoryEvidence(), "finished");
  }

  get currentTurn() { return this.turn; }
  get currentTask() { return this.taskId; }
  get pendingCount() { return this.inflight.size; }

  // A physical conflict does not end a task. Keep the bound evidence,
  // pages and in-flight results. Unassigned evidence must not be promoted
  // to a different task after a conflict.
  inputConflict() {
    this.checkOwner();
    if (this.taskId == null) {
      this.submission = undefined;
      this.switchTo(new MemoryEvidence(), "unbound_conflict");
    }
    this.trace("input_conflict", { diskOnly: true, reason: this.taskId != null ? "task_retained" : "unbound" });
  }

  feedback(stage: string, detail: Omit<FeedbackEvent, "stage"> = {}) {
    try { this.port.feedback?.({ peer: this.peer, turn: this.turn, task: this.taskId, stage, ...detail }); }
    catch { /* Presentation must never hold up retrieval or dispatch. */ }
  }

  task(stage: string, id: number, title?: string, submission?: unknown, source?: unknown) {
    if (this.life.aborted) return;
    this.checkOwner();
    const previous = this.taskId;
    const wasActive = this.active.has(id);
    if (stage === "task_active") {
      const trusted = source === "typed" || source === "spoken_summary" ? source : undefined;
      this.active.set(id, { title, source: trusted });
    } else {
      this.history.retire(id, stage);
      this.active.delete(id);
      this.feedback(stage, { task: id });
      if (!wasActive) return;
    }
    const current = this.active.size === 1 ? this.active.keys().next().value : undefined;
    if (previous !== current || current == null) {
      const promote = this.submission && this.submission === submission && previous == null && current === id;
      this.submission = undefined;
      this.taskId = current;
      const next = current == null ? new MemoryEvidence() : this.history.take(current, promote ? this.evidence : undefined);
      if (next !== this.evidence) this.switchTo(next, current == null ? "unbound" : "task_change");
      if (this.active.size > 1) this.feedback("ambiguous");
    }
    if (current != null) this.feedback("task_active", { title: this.active.get(current)?.title, reason: "assigned" });
  }

  private checkOwner() {
    const owner = this.port.lifetime;
    this.history.bind(owner, this.historyId);
    if (this.owner && this.owner !== owner) this.reset("invalidated");
    this.owner = owner;
    return owner;
  }

  trace(stage: string, detail: Omit<RecallEvent, "stage"> = {}) {
    if (stage === "voice" || stage === "typing") { this.turn++; this.action = false; }
    if (stage === "first_action") {
      if (this.action) return;
      this.action = true;
    }
    if (["voice", "voice_quiet", "typing", "first_action", "task_finished", "peer_closed", "peer_error",
      "action_dispatched", "registering", "open_app_requested"].includes(stage))
      this.feedback(stage, { reason: detail.reason });
    try { this.port.trace?.({ stage, peer: this.peer, turn: this.turn, task: this.taskId, ...detail }); }
    catch { /* A diagnostics failure cannot break tool delivery. */ }
  }

  // ACKs are independent of the next input. Preserve the originating turn,
  // including when a correction reaches us before the ACK. Never retain text.
  trackResult(event: string, call: string, turn: number) {
    if (this.receipts.size >= 64) this.receipts.delete(this.receipts.keys().next().value!);
    this.receipts.set(event, { call, turn, task: this.taskId, start: performance.now() });
  }

  accepted(event: unknown) {
    if (typeof event !== "string") return;
    const row = this.receipts.get(event);
    if (!row) return;
    this.receipts.delete(event);
    this.trace("result_accepted", { call: row.call, turn: row.turn, task: row.task,
      elapsedMs: Math.round(performance.now() - row.start) });
  }

  private switchTo(evidence: MemoryEvidence, reason: string) {
    this.input.abort();
    this.input = new AbortController();
    this.evidence = evidence;
    this.evidence.connect(this.peer);
    this.inflight = new Map();
    this.revision++;
    this.trace("scope_changed", { diskOnly: true, reason });
  }

  reset(reason = "correction") {
    this.history.clear();
    this.taskId = this.submission = undefined;
    this.active.clear();
    this.switchTo(new MemoryEvidence(), reason);
  }

  async lookup(query: string, deliver: (result: RecallResult) => Promise<void | false>, call: string = randomUUID(),
    request: RecallRequest = { query }, placement?: Pick<FeedbackEvent, "anchor" | "display">) {
    if (this.life.aborted) return;
    const started = performance.now();
    const turn = this.turn;
    const owner = this.checkOwner();
    const task = this.taskId;
    const inputSource = task == null ? undefined : this.active.get(task)?.source;
    const scope = task != null ? "task" : this.active.size > 1 ? "ambiguous" : "temporary";
    const trace = (stage: string, detail: Partial<RecallEvent> = {}) =>
      this.trace(stage, { call, turn, scope, task, elapsedMs: Math.round(performance.now() - started), ...detail });
    const reject = async (reason: string) => {
      try {
        const sent = await deliver(blocked(reason));
        trace(sent === false ? "not_sent" : "sent", { metrics: { status: "unavailable" } });
      } catch (error) {
        trace("send_failed");
        throw error;
      }
    };
    if (request.mode === "replace") {
      if (task != null) this.history.retire(task, "correction");
      this.switchTo(task == null ? new MemoryEvidence() : this.history.take(task), "correction");
      this.feedback("correction");
    }
    const timeout = AbortSignal.timeout(500);
    const signal = AbortSignal.any([this.life, this.input.signal, owner, timeout]);
    const { inflight, history, revision } = this;
    const evidence = scope === "ambiguous" ? new MemoryEvidence() : this.evidence;
    const valid = () => !this.life.aborted && !owner.aborted && this.port.lifetime === owner && this.inflight === inflight;
    const key = queryKey(query);
    const segmentationRetry = request.mode === "refine" && evidence.canResegment(query);
    const duplicate = request.mode !== "more" && !segmentationRetry && evidence.repeated(query);
    const page = request.mode === "more" ? evidence.page(query) : undefined;
    const execute = page ? page.length > 0 : !duplicate;
    const before = history.slots.size;
    const stats = () => ({ before, concurrent: history.slots.size, peak: history.peak, rejected: history.rejected, revision });
    trace("lookup", { query, metrics: { ...stats(), inputSource: inputSource ?? "unknown", hasProgress: Number(!!request.progress), mode: request.mode ?? "search",
      segmentationRetry: Number(segmentationRetry) } });
    if (!valid() || signal.aborted) {
      trace("rejected", { reason: "invalidated", metrics: stats() });
      return reject("invalidated");
    }
    // A valid call can carry a useful message even when no I/O is needed.
    const progress = request.progress?.trim() || undefined;
    if (progress) {
      const category = sensitiveCategory(progress);
      trace("progress_received", { diskOnly: true, reason: category, metrics: { sensitive: Number(category !== "none") } });
    }
    this.feedback("lookup", { call, progress, ...placement });
    if (inflight.has(key) || (execute && before >= 4)) {
      const reason = inflight.has(key) ? "duplicate" : "rate_limit";
      if (reason === "rate_limit") history.rejected++;
      trace("rejected", { reason, metrics: stats() });
      return reject(reason);
    }
    const ticket = Symbol();
    const release = () => {
      history.slots.delete(ticket);
      if (inflight.get(key) === ticket) inflight.delete(key);
    };
    if (execute) {
      inflight.set(key, ticket);
      history.slots.add(ticket);
      history.peak = Math.max(history.peak, history.slots.size);
    }
    const admittedAt = history.slots.size;
    let cancel!: () => void;
    const stopped = new Promise<never[]>((resolve) => {
      cancel = () => { release(); resolve([]); };
      signal.addEventListener("abort", cancel, { once: true });
    });
    let result: string[] = [];
    let metrics: NonNullable<RecallEvent["metrics"]> = {};
    let reason: string | undefined;
    try {
      if (execute) {
        result = await Promise.race([this.port.recall(query, signal, value => { metrics = { ...value }; }, page, inputSource), stopped]);
      }
    } catch (error) {
      reason = error instanceof Error && /timeout|timed out/i.test(error.name + error.message) ? "timeout" : "service_error";
    } finally {
      signal.removeEventListener("abort", cancel);
      release();
    }
    if (this.life.aborted) { trace("cancelled", { reason: "disconnect" }); return; }
    if (signal.aborted || !valid()) reason = timeout.aborted ? "timeout" : owner.aborted ? "invalidated" : "correction";
    if (!reason && performance.now() - started >= 500) reason = "timeout";
    Object.assign(metrics, stats(), { admittedAt, executed: Number(execute), mode: request.mode ?? "search" });
    if (segmentationRetry) metrics.segmentationRetry = 1;
    const recheck = !segmentationRetry && !duplicate && evidence.previouslySearched(query) && request.mode !== "more";
    const { result: receipt, out: references, rollback } = reason ? { result: blocked(reason), out: [], rollback: undefined }
      : evidence.select(request, result, metrics, duplicate);
    if (recheck || page?.length) metrics.revalidated = 1;
    metrics.status = receipt.status;
    trace("retrieved", { metrics, reason, references });
    sideDiveDiagnostic("memory.realtime", {
      count: references.length, aborted: signal.aborted, elapsedMs: Math.round(performance.now() - started),
    });
    try {
      const sent = await deliver(receipt);
      if (sent === false) rollback?.();
      trace(sent === false ? "not_sent" : "sent", { reason, metrics: { status: receipt.status, fresh: receipt.newEvidenceCount, redelivered: metrics.redelivered ?? 0 } });
      if (sent !== false && valid()) {
        this.feedback("sent", { call, count: references.length, reason: reason ?? receipt.status });
      }
    } catch (error) {
      rollback?.();
      trace("send_failed");
      throw error;
    }
  }
}
