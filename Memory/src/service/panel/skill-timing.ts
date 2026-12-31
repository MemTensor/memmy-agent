import { AsyncLocalStorage } from "node:async_hooks";
import { createMemoryLogger } from "../../logging/logger.js";
import { isRecord } from "../../utils/json.js";

type Stage = "catalog" | "view" | "members" | "readerQueue" | "readerWait" | "pageQuery" | "assembly";
type Durations = Partial<Record<Stage, number>>;
const context = new AsyncLocalStorage<Durations>();
const logger = createMemoryLogger("panel");

export function timePanelStage<T>(stage: Stage, run: () => T): T {
  const active = context.getStore();
  if (!active) return run();
  const start = performance.now();
  try {
    return run();
  } finally {
    active[stage] = (active[stage] ?? 0) + performance.now() - start;
  }
}

export function skillHttpTiming(header: unknown, body: unknown, start: number) {
  if (
    typeof header !== "string" ||
    !/^[a-f0-9]{16}\.[a-f0-9]{16}$/.test(header) ||
    !isRecord(body) ||
    !isRecord(body.filter) ||
    body.filter.layer !== "Skill" ||
    !(body.op === "create" || body.op === "page" || body.op === "check")
  )
    return;
  const [operationId, requestId] = header.split(".");
  const op = body.op;
  const times: Durations = {};
  const receivedMs = performance.now() - start;
  return {
    run: <T>(work: () => T) => context.run(times, work),
    finish(status: number | "cancelled") {
      try {
        logger.info("skill.page.memory", {
          operationId,
          requestId,
          op,
          status,
          receivedMs,
          catalogMs: times.catalog ?? "skipped",
          viewMs: times.view ?? "skipped",
          membersMs: times.members ?? "skipped",
          readerQueueMs: times.readerQueue ?? "skipped",
          readerWaitMs: times.readerWait ?? "skipped",
          pageQueryMs: times.pageQuery ?? "skipped",
          assemblyMs: times.assembly ?? "skipped",
          durationMs: performance.now() - start
        });
      } catch {
        /* Optional local diagnostics. */
      }
    }
  };
}

// Capture the caller's context at enqueue. The worker message listener can outlive many requests.
export function panelReaderTiming() {
  const active = context.getStore();
  if (!active) return;
  const queued = performance.now();
  let sent = queued;
  return {
    dispatch() {
      sent = performance.now();
      active.readerQueue = (active.readerQueue ?? 0) + sent - queued;
    },
    receive(stages?: Durations) {
      // Transport, thread startup and service-side waiting are distinct from query time.
      const measured = Object.values(stages ?? {}).reduce((sum, value) => sum + value, 0);
      active.readerWait = (active.readerWait ?? 0) + Math.max(0, performance.now() - sent - measured);
      for (const key of ["members", "pageQuery", "assembly"] as const) {
        if (stages?.[key] !== undefined) active[key] = (active[key] ?? 0) + stages[key];
      }
    }
  };
}

export function timedReaderWork<T>(stages: Durations | undefined, work: () => T) {
  return stages ? context.run(stages, work) : work();
}
