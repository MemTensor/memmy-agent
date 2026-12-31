import { sideDiveDiagnostic } from "./diagnostics.js";
import { attachApplication, blocked, type ApplicationResult, MemoryEvidence, queryKey, sensitiveCategory, type PageRef, type RecallRequest, type RecallResult } from "./memory-evidence.js";
import { shortEndpointMs } from "./voice-buffer.js";
import { createHash, randomUUID } from "node:crypto";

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
  dispatchAt?: number;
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

  supersedePages(active: Iterable<number>, query: string) {
    const undo = Array.from(active, id => this.tasks.get(id)?.evidence.supersedePage(query));
    return () => { for (const restore of undo) restore?.(); };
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
  private active = new Map<number, { title?: string; source?: InputSource; submission?: unknown; requestDigest?: string }>();
  private submission?: string;
  private historyId?: string;
  private spoken = false;
  private quietAt?: number;
  private voicePage?: { evidence: MemoryEvidence; query: string; turn: number; assigned?: number };
  private peer = randomUUID();
  private turn = 0;
  private action = false;
  private endedTurn?: number;
  private receipts = new Map<string, { call: string; turn: number; task?: number; start: number; rollback?: () => void }>();
  private submitting = new Map<string, () => void>();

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
      this.task("task_active", id, typeof task.title === "string" ? task.title : undefined, task.submission_id, task.source, task.request);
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

  get acceptsApplication() {
    return this.endedTurn !== this.turn && !this.port.lifetime.aborted;
  }
  get requestScope() {
    return AbortSignal.any([this.checkOwner(), this.input.signal]);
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
      this.switchTo(undefined, "unbound_conflict");
    }
    this.trace("input_conflict", { diskOnly: true, reason: this.taskId != null ? "task_retained" : "unbound" });
  }

  feedback(stage: string, detail: Omit<FeedbackEvent, "stage"> = {}) {
    try { this.port.feedback?.({ peer: this.peer, turn: this.turn, task: this.taskId, stage, ...detail }); }
    catch { /* Presentation must never hold up retrieval or dispatch. */ }
  }

  task(stage: string, id: number, title?: string, submission?: unknown, source?: unknown, request?: unknown) {
    if (this.life.aborted) return;
    this.checkOwner();
    const previous = this.taskId;
    const wasActive = this.active.get(id);
    if (stage === "task_active") {
      const trusted = source === "typed" || source === "spoken_summary" ? source : undefined;
      // Notice changed requests without retaining the typed text or spoken summary.
      const requestDigest = typeof request === "string" ? createHash("sha256").update(request).digest("hex") : undefined;
      if (this.active.size > 1 && wasActive && wasActive.title === title && wasActive.source === trusted &&
          wasActive.submission === submission && wasActive.requestDigest === requestDigest) return;
      this.active.set(id, { title, source: trusted, submission, requestDigest });
      this.endedTurn = undefined;
    } else {
      this.history.retire(id, stage);
      this.active.delete(id);
      // A queued sibling can finish while two other tasks share the display.
      // It never owned their reply stream, even when no unique ID is bound.
      if (!wasActive) return;
      this.feedback(stage, { task: id });
      if (!this.active.size) this.endedTurn = this.turn;
    }
    const current = this.active.size === 1 ? this.active.keys().next().value : undefined;
    if (previous !== current || current == null) {
      const promote = this.submission && this.submission === submission && previous == null && current === id;
      this.taskId = current;
      const next = current == null ? undefined : this.history.take(current, promote ? this.evidence : undefined);
      const page = this.voicePage;
      const bind = previous == null && current === id && source === "spoken_summary" &&
        !this.submission && page?.evidence === this.evidence && page.assigned == null;
      this.submission = undefined;
      if (next !== this.evidence) this.switchTo(next, current == null ? "unbound" : "task_change");
      if (bind) this.voicePage = { ...page, assigned: id };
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
    if (stage === "voice_quiet") this.quietAt = performance.now();
    if (stage === "voice" || stage === "typing") {
      // One short VAD split can occur between "keep writing" and "in this document".
      this.spoken = stage === "voice";
      if (!this.spoken || this.voicePage?.assigned != null || this.voicePage?.turn !== this.turn ||
          this.quietAt == null || performance.now() - this.quietAt > shortEndpointMs) this.voicePage = undefined;
      this.quietAt = undefined;
      this.turn++;
      this.action = false;
      // An unassigned cursor cannot cross a user turn. Rotating just the
      // memory state leaves the application and input authorization alone.
      if (this.active.size > 1) this.rotateEvidence(undefined, "unbound_turn");
    }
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
  trackResult(event: string, call: string, turn: number, origin = { task: this.taskId }) {
    if (this.receipts.size >= 64) this.receipts.delete(this.receipts.keys().next().value!);
    this.receipts.set(event, { call, turn, task: origin.task, start: performance.now(), rollback: this.submitting.get(call) });
  }

  // An explicit inference-input rejection is not a transport failure. Never
  // replay an application or roll back a different call on an ambiguous error.
  limitExceeded(event: unknown) {
    const key = typeof event === "string" ? event : this.receipts.size === 1 ? this.receipts.keys().next().value : undefined;
    const row = key ? this.receipts.get(key) : undefined;
    if (row && key) {
      this.receipts.delete(key);
      row.rollback?.();
    }
    this.trace("limit_exceeded", { diskOnly: true, reason: row ? "rejected" : "unattributed",
      ...(row && { call: row.call, turn: row.turn, task: row.task, elapsedMs: Math.round(performance.now() - row.start) }) });
  }

  accepted(event: unknown) {
    if (typeof event !== "string") return;
    const row = this.receipts.get(event);
    if (!row) return;
    this.receipts.delete(event);
    this.trace("result_accepted", { call: row.call, turn: row.turn, task: row.task,
      elapsedMs: Math.round(performance.now() - row.start) });
  }

  private switchTo(evidence: MemoryEvidence | undefined, reason: string) {
    this.input.abort();
    this.input = new AbortController();
    this.rotateEvidence(evidence, reason);
  }

  private rotateEvidence(evidence: MemoryEvidence | undefined, reason: string) {
    this.voicePage = undefined;
    // No task ID accompanies tool.call. Keep a local, exact-query cursor
    // for a stable active set only, never in a task's resumable history.
    this.evidence = evidence ?? new MemoryEvidence(this.active.size > 1 ? "multi" : "standard");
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
    request: RecallRequest = { query }, placement?: Pick<FeedbackEvent, "anchor" | "display">,
    application?: Promise<ApplicationResult | undefined>) {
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
        const app = application && await application;
        if (this.life.aborted || (application && !app)) return;
        const receipt = blocked(valid() ? reason : "invalidated");
        const sent = await deliver(app ? attachApplication(receipt, app) : receipt);
        trace(sent === false ? "not_sent" : "sent", { metrics: { status: "unavailable" } });
      } catch (error) {
        trace("send_failed");
        throw error;
      }
    };
    if (request.mode === "replace") {
      if (task != null) this.history.retire(task, "correction");
      this.switchTo(task == null ? undefined : this.history.take(task), "correction");
      this.feedback("correction");
    }
    const timeout = AbortSignal.timeout(500);
    const signal = AbortSignal.any([this.life, this.input.signal, owner, timeout]);
    const { inflight, history, revision, evidence } = this;
    const valid = () => !this.life.aborted && !owner.aborted && this.port.lifetime === owner && this.inflight === inflight;
    const key = queryKey(query);
    // A voice task has no typed submission ID. Require the very next call
    // to explicitly request the same page from a single new spoken task.
    if (task != null && this.voicePage) {
      const pending = this.voicePage;
      this.voicePage = undefined;
      if (pending.assigned === task && request.mode === "more" && query === pending.query &&
          evidence.continuePage(pending.evidence, query))
        trace("voice_page_resumed", { diskOnly: true, reason: "same_query" });
    }
    const segmentationRetry = request.mode === "refine" && evidence.canResegment(query);
    const duplicate = request.mode !== "more" && !segmentationRetry && evidence.repeated(query);
    const page = request.mode === "more" ? evidence.page(query) : undefined;
    const execute = page ? page.length > 0 : !duplicate;
    const before = history.slots.size;
    const stats = () => ({ before, concurrent: history.slots.size, peak: history.peak, rejected: history.rejected, revision });
    trace("lookup", { query: application ? undefined : query, metrics: { ...stats(), combined: Number(!!application), inputSource: inputSource ?? "unknown", hasProgress: Number(!!request.progress), mode: request.mode ?? "search",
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
      history.slots.delete(ticket);
    }
    // Keep only the same-query reservation through the join. A slow launch
    // consumes neither a lookup slot nor any of the 500 ms retrieval budget.
    const local = performance.now() - started;
    if (signal.aborted || !valid()) reason = timeout.aborted ? "timeout" : owner.aborted ? "invalidated" : "correction";
    if (!reason && local >= 500) reason = "timeout";
    const localMs = Math.round(local);
    if (application) trace("lookup_ready", { diskOnly: true, reason, metrics: { localMs, executed: Number(execute) } });
    let app: ApplicationResult | undefined;
    try {
      if (application) app = await application;
    } finally { release(); }
    if (this.life.aborted || (application && !app)) {
      trace("cancelled", { reason: this.life.aborted ? "disconnect" : "withdrawn" });
      return;
    }
    if (!valid()) reason = owner.aborted || this.port.lifetime !== owner ? "invalidated" : "correction";
    if (app) trace("combination_ready", { diskOnly: true, reason, metrics: {
      localMs, foreground: Number(!!app.foreground), partial: Number(!!reason !== !app.foreground),
    } });
    Object.assign(metrics, stats(), { admittedAt, executed: Number(execute), mode: request.mode ?? "search" });
    if (segmentationRetry) metrics.segmentationRetry = 1;
    const recheck = !segmentationRetry && !duplicate && evidence.previouslySearched(query) && request.mode !== "more";
    const { result: receipt, out: references, rollback: undoSelection } = reason
      ? { result: app ? attachApplication(blocked(reason), app) : blocked(reason), out: [], rollback: undefined }
      : evidence.select(request, result, metrics, duplicate, app);
    const undoPages = scope === "ambiguous" && !reason && execute && !page
      ? history.supersedePages(this.active.keys(), query) : undefined;
    const rollback = undoPages ? () => { undoSelection?.(); undoPages(); } : undoSelection;
    if (recheck || page?.length) metrics.revalidated = 1;
    metrics.status = receipt.status;
    trace("retrieved", { metrics, reason: reason ?? receipt.reason, references, elapsedMs: localMs });
    sideDiveDiagnostic("memory.realtime", {
      count: references.length, aborted: !!reason, elapsedMs: localMs,
    });
    try {
      if (rollback) this.submitting.set(call, rollback);
      const sent = await deliver(receipt);
      if (sent === false) rollback?.();
      trace(sent === false ? "not_sent" : "sent", { reason, metrics: { status: receipt.status, fresh: receipt.newEvidenceCount, redelivered: metrics.redelivered ?? 0 } });
      if (sent !== false && valid()) {
        if (scope === "temporary" && this.spoken && this.turn === turn && !this.submission)
          this.voicePage = receipt.hasMoreRelevantEvidence && references.length ? { evidence, query, turn } : undefined;
        this.feedback("sent", { call, count: references.length, reason: reason ?? receipt.status });
      }
    } catch (error) {
      rollback?.();
      trace("send_failed");
      throw error;
    } finally {
      this.submitting.delete(call);
    }
  }
}
