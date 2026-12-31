import { setImmediate, setTimeout } from "node:timers/promises";
import type { AgentSkillReconcileResult } from "./agent-skill-library.js";
import type { Repositories } from "../../storage/repositories.js";
import { isBusy } from "../../storage/fts-maintenance.js";
import type { PanelWriteCoordinator } from "../panel/write-coordinator.js";

export type SkillBatch = { phase: "prepare" | "permissions" | "skills" | "history" | "catalog"; write(): void };
export type SkillSteps<T> = Generator<SkillBatch | void, T>;
export type SkillScanControl = {
  signal?: AbortSignal;
  checkpoint?(): Promise<void>;
  validate?(): void;
  committed?(items: AgentSkillReconcileResult["skills"]): void;
  failedPhase?(phase: string): void;
  progress?(current: number, total: number): void;
  jobId?: string;
  attemptId?: string;
};

export function scanMetrics() {
  return {
    phase: "prepare",
    batches: 0,
    writes: 0,
    rows: 0,
    conflicts: 0,
    backoffMs: 0,
    phaseMs: {} as Record<string, number>,
    transactionMs: 0,
    heldMs: 0,
    longestSyncMs: 0,
    lastCommit: 0,
    restrictions: 0,
    replayed: 0,
    pending: 0,
    cleaned: 0,
    skipped: 0,
    historyRead: 0,
    historyChanged: 0,
    historyMs: 0
  };
}
export type ScanMetrics = ReturnType<typeof scanMetrics>;

export function shortWrite<T>(repos: Repositories, work: () => T): T {
  const { db } = repos;
  const previous = Number(db.pragma("busy_timeout", { simple: true }));
  db.pragma("busy_timeout = 50");
  try {
    return repos.transaction(work, "immediate");
  } finally {
    db.pragma("busy_timeout = " + previous);
  }
}

/** Compatibility for direct in-process calls. HTTP and scans use the yielding driver. */
export function runSkillSteps<T>(repos: Repositories, steps: SkillSteps<T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (next.value) shortWrite(repos, next.value.write);
  }
}

// The generator publishes results only when resumed after a successful COMMIT.
// Waiting, yielding, file I/O and history parsing never hold admission or a transaction.
export async function runScanSteps<T>(
  repos: Repositories,
  writes: PanelWriteCoordinator,
  steps: SkillSteps<T>,
  control: SkillScanControl,
  metrics: ScanMetrics
): Promise<T> {
  const { signal } = control;
  const checkpoint = async () => {
    signal?.throwIfAborted();
    await control.checkpoint?.();
    signal?.throwIfAborted();
  };
  const changes = repos.db.prepare("SELECT total_changes()").pluck();
  const measure = (start: number) => {
    metrics.longestSyncMs = Math.max(metrics.longestSyncMs, Date.now() - start);
  };
  for (;;) {
    await checkpoint();
    const start = Date.now();
    const next = steps.next();
    measure(start);
    if (next.done) return next.value;
    metrics.batches++;
    const batch = next.value;
    if (batch) {
      metrics.phase = batch.phase;
      const deadline = Date.now() + 6000;
      for (let attempt = 0; ; attempt++) {
        await checkpoint();
        const release = await writes.acquire(
          signal ? AbortSignal.any([signal, AbortSignal.timeout(1500)]) : AbortSignal.timeout(1500)
        );
        const before = Date.now();
        try {
          signal?.throwIfAborted();
          // Admission may have waited behind a panel operation while the scan was paused.
          control.validate?.();
          const count = Number(changes.get());
          metrics.writes++;
          let acquired = before;
          shortWrite(repos, () => {
            acquired = Date.now();
            batch.write();
          });
          metrics.heldMs += Date.now() - acquired;
          metrics.rows += Number(changes.get()) - count;
          metrics.lastCommit = Date.now();
          break;
        } catch (error) {
          if (!isBusy(error)) throw error;
          metrics.conflicts++;
          if (attempt >= 16 || Date.now() >= deadline) throw error;
        } finally {
          release();
          metrics.phaseMs[batch.phase] = (metrics.phaseMs[batch.phase] ?? 0) + Date.now() - before;
          metrics.transactionMs += Date.now() - before;
          measure(before);
        }
        const delay = Math.min(25 * 2 ** attempt, 400);
        metrics.backoffMs += delay;
        await setTimeout(delay, undefined, { signal });
      }
    }
    await setImmediate(undefined, { signal });
  }
}
