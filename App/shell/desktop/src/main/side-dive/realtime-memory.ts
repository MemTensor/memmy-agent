import { sideDiveDiagnostic } from "./diagnostics.js";
import { randomUUID } from "node:crypto";

export type IndexStatus = { state: string; total: number; indexed: number; skipped: number; warmMs: number; restored?: number; persistent?: boolean };
export interface RecallEvent {
  stage: string;
  peer?: string;
  call?: string;
  turn?: number;
  query?: string;
  reason?: string;
  references?: string[];
  elapsedMs?: number;
  metrics?: Record<string, string | number>;
  index?: IndexStatus;
}

export interface RealtimeMemoryPort {
  readonly lifetime: AbortSignal;
  recall(query: string, signal: AbortSignal, report?: (metrics: Record<string, string | number>) => void): Promise<string[]>;
  prepare?(signal: AbortSignal): Promise<IndexStatus>;
  trace?(event: RecallEvent): void;
}

export function recallQuery(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 1 ||
      !("query" in args) || typeof args.query !== "string" || args.query.length > 256) return;
  const text = args.query.trim();
  if (text.length >= 2 && !/[\u0000-\u001f]/.test(text)) return text;
}

// One instance per WebRTC peer. Never cache a reference across inputs.
export class RealtimeMemory {
  private input = new AbortController();
  private calls = 0;
  private pending = 0;
  private peer = randomUUID();
  private turn = 0;
  private action = false;

  constructor(private port: RealtimeMemoryPort, private life: AbortSignal) {}

  trace(stage: string, detail: Omit<RecallEvent, "stage"> = {}) {
    if (stage === "voice" || stage === "typing") { this.turn++; this.action = false; }
    if (stage === "first_action") {
      if (this.action) return;
      this.action = true;
    }
    try { this.port.trace?.({ stage, peer: this.peer, turn: this.turn, ...detail }); }
    catch { /* A diagnostics failure cannot break tool delivery. */ }
  }

  reset() {
    this.input.abort();
    this.input = new AbortController();
    this.calls = 0;
  }

  async lookup(query: string, deliver: (reference: string | null) => Promise<void | false>, call: string = randomUUID()) {
    if (this.life.aborted) return;
    const started = performance.now();
    const turn = this.turn;
    const trace = (stage: string, detail: Partial<RecallEvent> = {}) =>
      this.trace(stage, { call, turn, elapsedMs: Math.round(performance.now() - started), ...detail });
    trace("lookup", { query });
    const timeout = AbortSignal.timeout(500);
    const owner = this.port.lifetime;
    const signal = AbortSignal.any([this.life, this.input.signal, owner, timeout]);
    if (this.pending >= 2 || ++this.calls > 6 || signal.aborted) {
      trace("rejected", { reason: signal.aborted ? "invalidated" : "rate_limit" });
      return deliver(null);
    }
    this.pending++;
    let cancel!: () => void;
    const stopped = new Promise<never[]>((resolve) => {
      cancel = () => resolve([]);
      signal.addEventListener("abort", cancel, { once: true });
    });
    let result: string[] = [];
    let metrics: RecallEvent["metrics"];
    let reason: string | undefined;
    try {
      result = await Promise.race([this.port.recall(query, signal, value => { metrics = value; }), stopped]);
    } catch (error) {
      reason = error instanceof Error && /timeout|timed out/i.test(error.name + error.message) ? "timeout" : "service_error";
    } finally {
      signal.removeEventListener("abort", cancel);
      this.pending--;
    }
    if (this.life.aborted) { trace("cancelled", { reason: "disconnect" }); return; }
    if (signal.aborted) reason = timeout.aborted ? "timeout" : owner.aborted ? "invalidated" : "correction";
    const references = signal.aborted ? [] : result.slice(0, 2);
    trace("retrieved", { metrics, reason, references });
    sideDiveDiagnostic("memory.realtime", {
      count: references.length, aborted: signal.aborted, elapsedMs: Math.round(performance.now() - started),
    });
    try {
      const sent = await deliver(references.length ? references.join("\n") : null);
      trace(sent === false ? "not_sent" : "sent", { reason });
    } catch (error) {
      trace("send_failed");
      throw error;
    }
  }
}
