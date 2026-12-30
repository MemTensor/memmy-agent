import { join } from "node:path";
import { MemoryTrace } from "./memory-trace.js";
import type { RealtimeMemoryPort, RecallEvent } from "./realtime-memory.js";

// One owner per open Codex panel, across microphone peers and typed turns.
// A diagnostic viewer may come and go without owning this session or its lease.
export class MemorySession {
  private readonly trace: MemoryTrace;
  readonly directory: string;
  private readonly life = new AbortController();
  private observer?: () => void;
  private notification?: NodeJS.Immediate;
  private heartbeat?: NodeJS.Timeout;
  readonly port: RealtimeMemoryPort;

  constructor(source: RealtimeMemoryPort, userData: string, session: string) {
    this.directory = join(userData, "logs");
    this.trace = new MemoryTrace(this.directory, session);
    this.port = {
      get lifetime() { return source.lifetime; },
      recall: (query, signal, report, recheck, inputSource) => source.recall(query, signal, report, recheck, inputSource),
      trace: event => this.record(event),
    };
    this.record({ stage: "open" });
    let owner = source.lifetime;
    const invalidated = () => {
      this.record({ stage: "invalidated" });
      this.port.feedback?.({ stage: "invalidated" });
      owner = source.lifetime;
      if (!owner.aborted) owner.addEventListener("abort", invalidated, { once: true, signal: this.life.signal });
    };
    owner.addEventListener("abort", invalidated, { once: true, signal: this.life.signal });
    const poll = async () => {
      if (this.life.signal.aborted) return;
      try {
        const index = await source.prepare?.(this.life.signal);
        if (index) this.record({ stage: "index", index });
        else this.record({ stage: "prepare_unavailable" });
      } catch {
        this.record({ stage: "prepare_failed" });
      }
      if (!this.life.signal.aborted) {
        this.heartbeat = setTimeout(poll, this.trace.view.index?.state === "loading" ? 350 : 2000);
        this.heartbeat.unref();
      }
    };
    void poll();
  }

  private record(event: RecallEvent) {
    if (this.life.signal.aborted) return;
    this.trace.record(event);
    if (event.diskOnly) return;
    if (event.stage === "prepare_failed" || event.stage === "prepare_unavailable") this.trace.view.index = undefined;
    // Keep snapshot serialization out of the tool response path. Multiple
    // events in the same tick are all retained in the next snapshot.
    if (!this.observer || this.notification) return;
    this.notification = setImmediate(() => {
      this.notification = undefined;
      try {
        this.observer?.();
      } catch {
        this.trace.record({ stage: "debug_publish_failed", diskOnly: true });
      }
    });
  }

  get view() { return this.trace.view; }

  observe(listener: () => void) {
    this.observer = listener;
    return () => { if (this.observer === listener) this.detach(); };
  }

  private detach() {
    this.observer = undefined;
    clearImmediate(this.notification);
    this.notification = undefined;
  }

  openFailed() { this.record({ stage: "panel_open_failed" }); }

  visual(stage: string, reason: string, metrics: Record<string, number>) {
    if (!this.life.signal.aborted) this.trace.visual(stage, reason, metrics);
  }

  overlay(source: "marks" | "reply" | "clarification") {
    if (!this.life.signal.aborted) this.trace.overlay(source);
  }

  close() {
    if (this.life.signal.aborted) return;
    this.detach();
    this.record({ stage: "close" });
    this.life.abort();
    clearTimeout(this.heartbeat);
    this.port.feedback = undefined;
    this.trace.close();
  }
}
