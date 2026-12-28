import type { SubagentRecord, SubagentStore } from "./subagent-store.js";

export const MAX_SUBAGENT_WAIT_MS = 60_000;
export const MAX_WAIT_TASK_IDS = 20;

export interface WaitSubagentsArgs {
  task_ids?: string[];
  timeout_ms?: number;
}

/** Durable records are the inbox. Only in-flight deliveries and wakeups live in memory. */
export class SubagentInbox {
  private readonly leased = new Set<string>();
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(
    private readonly store: SubagentStore,
    private readonly publish: (key: string) => void,
  ) {}

  wake(key: string): void {
    for (const finish of this.waiters.get(key) ?? []) finish();
  }

  private untilChange(key: string, remaining: number, signal?: AbortSignal | null): Promise<void> {
    return new Promise(resolve => {
      const listeners = this.waiters.get(key) ?? new Set();
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        listeners.delete(finish);
        if (!listeners.size) this.waiters.delete(key);
        resolve();
      };
      const timer = setTimeout(finish, remaining);
      this.waiters.set(key, listeners);
      listeners.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  // Selection and reservation must be synchronous with respect to parallel tool calls.
  receive(key: string, limit: number, leases: Set<string>): SubagentRecord[] {
    const reports = this.store.list(key)
      .filter(row => row.report && !row.consumed && !this.leased.has(row.taskId))
      .slice(0, Math.max(0, Math.min(3, limit)));
    for (const { taskId } of reports) {
      this.leased.add(taskId);
      leases.add(taskId);
    }
    return reports;
  }

  release(key: string, leases: Set<string>): void {
    for (const id of leases) this.leased.delete(id);
    leases.clear();
    this.wake(key);
  }

  async wait(key: string, turnId: string | null, args: WaitSubagentsArgs, signal?: AbortSignal | null): Promise<string> {
    const { task_ids, timeout_ms = 30_000 } = args;
    if (!Number.isInteger(timeout_ms) || timeout_ms < 0 || timeout_ms > MAX_SUBAGENT_WAIT_MS
      || (task_ids !== undefined && (!Array.isArray(task_ids) || task_ids.length > MAX_WAIT_TASK_IDS
        || task_ids.some(id => typeof id !== "string")))) throw new Error("invalid_wait_subagents_arguments");
    const ids = new Set(task_ids ?? this.store.list(key)
      .filter(row => row.parentTurnId === turnId || (row.report && !row.consumed))
      .map(row => row.taskId));
    const deadline = Date.now() + timeout_ms;
    while (true) {
      if (signal?.aborted) throw new Error("run_ended");
      const selected = [...ids].map(id => {
        const row = this.store.get(id);
        if (!row || row.parentSessionKey !== key) throw new Error("subagent_task_not_owned");
        return row;
      });
      const running: string[] = [], pending: string[] = [], consumed: string[] = [], cancelled: string[] = [];
      const reports = [];
      for (const row of selected) {
        const { taskId, label, state } = row;
        if (row.consumed) consumed.push(taskId);
        else if (state === "running") running.push(taskId);
        else if (state === "cancelled") cancelled.push(taskId);
        else if (this.leased.has(taskId)) pending.push(taskId);
        else if (row.report) reports.push({
          taskId, label, status: state === "complete" ? "stop" : "error", text: row.resultText ?? row.report,
        });
      }
      const remaining = deadline - Date.now();
      if (!reports.length && !cancelled.length && running.length && !pending.length && remaining > 0) {
        await this.untilChange(key, remaining, signal);
        continue;
      }
      const payload = JSON.stringify({
        reports, running_task_ids: running, delivery_pending_task_ids: pending,
        consumed_task_ids: consumed, cancelled_task_ids: cancelled,
        all_finished: !running.length && !pending.length,
        timed_out: !reports.length && running.length > 0 && remaining <= 0,
      });
      // Build the entire response before committing receipt. No await before this point.
      for (const id of [...reports.map(report => report.taskId), ...cancelled]) {
        this.store.update(id, { consumed: true, resultTurnId: turnId });
      }
      if (reports.length || cancelled.length) this.publish(key);
      return payload;
    }
  }
}
