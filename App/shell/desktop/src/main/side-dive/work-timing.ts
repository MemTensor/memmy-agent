import type { TraceRow } from "./memory-trace.js";

type Work = {
  requested?: number; first?: number; operation?: string; input?: number; foreground?: number;
  last?: number; longest?: number; count: number; uncertain: number;
};
type Turn = { start?: number; total: Work; tasks: Map<number, Work> };

const create = (): Work => ({ count: 0, uncertain: 0 });
const operations = new Set(["open_app", "click", "drag", "scroll", "key", "hotkey", "type"]);

function update(work: Work, row: TraceRow, dispatchAt?: number) {
  if (row.stage === "open_app_requested") work.requested ??= row.at;
  if (row.stage !== "dispatch_observed" || dispatchAt == null || !operations.has(row.reason ?? "")) return;
  if (row.metrics?.status === "uncertain") work.uncertain++;
  if (row.metrics?.status !== "sent") return;
  if (work.first == null) {
    work.first = dispatchAt;
    work.operation = row.reason;
  }
  if (row.reason === "type") work.input ??= dispatchAt;
  if (row.reason === "open_app") work.foreground ??= row.at;
  if (work.last != null) work.longest = Math.max(work.longest ?? 0, dispatchAt - work.last);
  work.last = dispatchAt;
  work.count++;
}

function elapsed(work: Work, now: number, start?: number) {
  const since = (at?: number) => start == null || at == null ? undefined : at - start;
  return {
    confirmed: work.count, uncertain: work.uncertain, firstOperation: work.operation,
    firstDispatchMs: since(work.first), firstInputMs: since(work.input),
    firstAppRequestMs: since(work.requested), firstForegroundMs: since(work.foreground),
    longestGapMs: work.last == null ? undefined : Math.max(work.longest ?? 0, now - work.last),
  };
}

// A turn may split into several tasks or outlive the next speech onset.
// Preserve pre-endpoint actions and score only confirmed physical dispatch.
// Target relevance still requires review against the task in the test run.
export class WorkTiming {
  private turns = new Map<string, Turn>();

  record(row: TraceRow, task?: number, quiet?: number, dispatchAt?: number) {
    const { peer, turn, stage } = row;
    if (stage === "invalidated") this.turns.clear();
    if (!peer || turn == null) return;
    const key = peer + "/" + turn;
    if (stage === "voice" || stage === "typing") {
      if (this.turns.size >= 16) this.turns.delete(this.turns.keys().next().value!);
      this.turns.set(key, { total: create(), tasks: new Map(), start: stage === "typing" ? row.at : undefined });
      return;
    }
    const state = this.turns.get(key);
    if (!state || !["voice_quiet", "open_app_requested", "dispatch_observed", "task_done", "task_removed",
      "task_finished", "peer_error", "peer_closed"].includes(stage)) return;
    if (quiet != null) state.start = quiet;
    update(state.total, row, dispatchAt);
    if (task != null) {
      if (!state.tasks.has(task) && state.tasks.size < 32) state.tasks.set(task, create());
      const sub = state.tasks.get(task);
      if (sub) update(sub, row, dispatchAt);
    }
    const summary = (id: number, work: Work) => ({ task: id, ...elapsed(work, row.at, state.start) });
    const current = task != null && state.tasks.get(task);
    return { ...elapsed(state.total, row.at, state.start),
      ...(quiet != null ? { tasks: [...state.tasks].map(([id, w]) => summary(id, w)) }
        : current && task != null ? { subtask: summary(task, current) } : {}) };
  }
}
