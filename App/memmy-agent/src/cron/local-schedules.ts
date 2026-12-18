import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  ScheduleCatalog,
  ScheduleCatalogError,
  ScheduleCatalogStateSchema,
  type ScheduleCatalogState,
  type ScheduleDeliveryRequest,
  type ScheduleExecutor,
  type EnterpriseSchedulePermissionTier,
  type ScheduleTurnObservation
} from "@memmy/local-api-contracts";
type ScheduleIdentity = string;
type LocalScheduleOptions = {
  validate?: (binding: { engineId: string; instanceId: string }) => void;
  recover?: (sessionKey: string, turnId: string) => ScheduleTurnObservation | null;
  refresh?: (source: "desktop" | "tool") => Promise<ScheduleCatalogState["imTargets"]>;
};
function accountDirectory(identity: ScheduleIdentity) {
  return createHash("sha256").update(identity).digest("hex");
}

/** Derived from the persisted completed run and its exact engine-turn link. */
export interface ScheduleCompletion {
  runId: string; scheduleId: string; scheduleName: string;
  sessionId: string; sessionKey: string; turnId: string; finishedAtMs: number;
  replayed: boolean; summary: string | null;
}
/** Pushes a completed run's result to the employee's IM channel; throws when it cannot. */
export type ScheduleDeliverer = (request: ScheduleDeliveryRequest) => Promise<void>;

/** Persists one employee's schedule book and starts due runs on the local engine. */
export class LocalScheduleController {
  readonly #root: string;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #executor: ScheduleExecutor | null;
  readonly #deliver: ScheduleDeliverer | null;
  readonly #notify: () => void;
  readonly #onCompleted?: (owner: ScheduleIdentity, completion: ScheduleCompletion) => boolean | Promise<boolean>;
  readonly #announcedCompletions = new Set<string>();
  readonly #getPermissionTier?: (identity: ScheduleIdentity) => EnterpriseSchedulePermissionTier | null;
  readonly #isReady: (identity: ScheduleIdentity) => boolean;
  readonly #validate?: LocalScheduleOptions["validate"];
  readonly #recover?: LocalScheduleOptions["recover"];
  readonly #refresh?: LocalScheduleOptions["refresh"];
  readonly #books = new Map<string, ScheduleCatalog>();
  readonly #restore = new Map<string, Set<string>>();
  #queue: Promise<void> = Promise.resolve();
  #cancelTimer: (() => void) | null = null;
  #timerGeneration = 0;

  #active: ScheduleIdentity | null = null;
  #schedule: (delayMs: number, run: () => void) => () => void;

  constructor(userDataPath: string, options: {
    getPermissionTier?: (identity: ScheduleIdentity) => EnterpriseSchedulePermissionTier | null;
    /** Production waits for the matching engine and employee configuration. */
    isReady?: (identity: ScheduleIdentity) => boolean;
    validate?: LocalScheduleOptions["validate"];
    recover?: LocalScheduleOptions["recover"];
    refresh?: LocalScheduleOptions["refresh"];
    executor?: ScheduleExecutor | null;
    deliver?: ScheduleDeliverer | null;
    now?: () => Date;
    createId?: () => string;
    notify?: () => void;
    onCompleted?: (owner: ScheduleIdentity, completion: ScheduleCompletion) => boolean | Promise<boolean>;
    schedule?: (delayMs: number, run: () => void) => () => void;
  } = {}) {
    this.#root = path.join(userDataPath, "schedules");
    this.#getPermissionTier = options.getPermissionTier;
    this.#isReady = options.isReady ?? (() => true);
    this.#validate = options.validate;
    this.#recover = options.recover;
    this.#refresh = options.refresh;
    this.#executor = options.executor ?? null;
    this.#deliver = options.deliver ?? null;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#notify = options.notify ?? (() => undefined);
    this.#onCompleted = options.onCompleted;
    this.#schedule = options.schedule ?? ((delayMs, run) => {
      const timer = setTimeout(run, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  }

  async bind(identity: ScheduleIdentity | null, migrate?: (state: ScheduleCatalogState) => ScheduleCatalogState): Promise<void> {
    this.#clearTimer();
    this.#active = identity;
    if (!identity) return;
    const key = accountDirectory(identity);
    if (this.#books.has(key)) { await this.wake(); return; }
    if (migrate) {
      const state = migrate(this.#open(key).getState());
      const next = this.#createBook(state);
      this.#write(key, next.getState());
      this.#books.set(key, next);
    }
    const running = this.#open(key).getState().runs.filter(run => run.status === "running");
    this.#restore.set(key, new Set(running.map(run => run.id)));
    await this.wake();
  }

  async observe(identity: ScheduleIdentity, observation: ScheduleTurnObservation): Promise<void> {
    await this.#reconcile(identity, observation);
  }

  async #reconcile(identity: ScheduleIdentity, observation?: ScheduleTurnObservation): Promise<void> {
    const { deliveries, completions } = await this.#run(identity, async (book) => {
      const newlyCompleted = new Set<string>();
      if (observation && book.observeTurn(observation) && observation.phase === "stop") {
        const link = book.getState().links.find(item => item.sessionId === observation.sessionId && item.turnId === observation.turnId);
        if (link) newlyCompleted.add(link.runId);
      }
      // The gateway persists transcripts separately. Only runs present at bind
      // can be restored, never a dispatch started after the engine became ready.
      const key = accountDirectory(identity);
      const pending = this.#restore.get(key);
      if (pending && this.#canRun(identity)) {
        const state = book.getState();
        for (const run of state.runs) {
          if (!pending.has(run.id) || run.status !== "running" || !run.sessionKey) continue;
          const link = state.links.find(row => row.runId === run.id);
          if (!link) continue;
          const restored = this.#recover?.(run.sessionKey, link.turnId);
          if (restored && restored.sessionId === link.sessionId && restored.turnId === link.turnId) {
            book.observeTurn(restored);
          } else {
            book.observeTurn({ ...link, phase: "interrupted", summary: "The desktop was restarted before the task finished." });
          }
        }
        this.#restore.delete(key);
      }
      // Readiness and restored turns arrive independently of the timer. A due
      // job waits here instead of consuming a failed run during engine startup.
      if (this.#canRun(identity)) await book.tick();
      return { deliveries: book.takeDeliveries(), completions: completedRuns(book.getState(), newlyCompleted) };
    });
    await this.#announce(identity, completions);
    for (const request of deliveries) {
      if (!this.#active || accountDirectory(this.#active) !== accountDirectory(identity)) return;
      let error: string | null = null;
      try {
        if (!this.#deliver) throw new Error("The IM push service is unavailable.");
        await this.#deliver(request);
      } catch (cause) {
        error = cause instanceof Error && cause.message ? cause.message : "IM push failed.";
      }
      await this.#run(identity, (book) => book.settleDelivery(request.runId, error));
    }
  }

  async #announce(identity: ScheduleIdentity, completions: ScheduleCompletion[]): Promise<void> {
    if (!this.#onCompleted) return;
    for (const completion of completions) {
      if (!this.#active || accountDirectory(this.#active) !== accountDirectory(identity)) return;
      const key = JSON.stringify([accountDirectory(identity), completion.runId]);
      if (this.#announcedCompletions.has(key)) continue;
      // Host publication can synchronously enqueue another observation before
      // this callback settles; reserve the run identity before invoking it.
      this.#announcedCompletions.add(key);
      try { if (!await this.#onCompleted(identity, completion)) this.#announcedCompletions.delete(key); }
      catch (error) {
        // Retry the local result link on the next snapshot without dropping
        // the independent IM deliveries already taken from the schedule book.
        this.#announcedCompletions.delete(key);
        console.warn("Scheduled result could not be recorded", error);
      }
      if (this.#announcedCompletions.size > 4096) this.#announcedCompletions.delete(this.#announcedCompletions.values().next().value!);
    }
  }

  snapshot(identity: ScheduleIdentity, page: number) {
    return this.#run(identity, book => {
      const { jobs, revision, capabilities } = book.listJobs();
      const { runs, hasNext } = book.listRuns({ page, pageSize: 100 });
      return { jobs, revision, capabilities, runs, hasNext };
    });
  }

  async importLegacy(
    identity: ScheduleIdentity,
    migrate: (state: ScheduleCatalogState) => string[],
    beforePersist?: (catalog: ScheduleCatalog) => void,
  ): Promise<string[]> {
    return this.#run(identity, book => {
      const state = book.getState();
      const ids = migrate(state);
      if (ids.length) {
        const next = this.#createBook(state);
        beforePersist?.(next);
        const key = accountDirectory(identity);
        this.#write(key, next.getState());
        this.#books.set(key, next);
        this.#arm(identity, next);
        this.#notify();
      }
      return ids;
    });
  }

  listJobs(identity: ScheduleIdentity, query?: string) {
    return this.#run(identity, (book) => book.listJobs(query), "tool");
  }

  listRuns(identity: ScheduleIdentity, input?: { query?: string; scheduleId?: string; page?: number; pageSize?: number }) {
    return this.#run(identity, (book) => book.listRuns(input));
  }

  createJob(identity: ScheduleIdentity, input: unknown, isCurrent: () => boolean = () => true) {
    return this.#run(identity, (book) => { this.#assertCurrent(isCurrent); return book.createJob(input as never); });
  }

  updateJob(identity: ScheduleIdentity, scheduleId: string, input: unknown, isCurrent: () => boolean = () => true) {
    return this.#run(identity, (book) => { this.#assertCurrent(isCurrent); return book.updateJob(scheduleId, input as never); });
  }

  runNow(identity: ScheduleIdentity, scheduleId: string, input: unknown, isCurrent: () => boolean = () => true) {
    return this.#run(identity, (book) => { this.#assertCurrent(isCurrent); return book.runNow(scheduleId, input as never); });
  }

  batch(identity: ScheduleIdentity, input: unknown, isCurrent: () => boolean = () => true) {
    return this.#run(identity, async (book) => {
      this.#assertCurrent(isCurrent);
      const result = book.batch(input as never);
      if ((input as { action?: unknown }).action !== "end") return result;
      // The ended status is authoritative before any cancellation is attempted.
      // Failures can never put the job back on the timer or remove its history.
      const state = book.getState();
      // Persist the lifecycle change before crossing the asynchronous engine boundary.
      // Restarting during a slow or failed stop must never revive future triggers.
      if (book.consumeDirty()) this.#write(accountDirectory(identity), state);
      if (this.#active && accountDirectory(this.#active) === accountDirectory(identity)) this.#arm(identity, book);
      const affected = new Set(result.affectedIds);
      const failures: typeof result.cancellationFailures = [];
      for (const run of state.runs) {
        if (!affected.has(run.scheduleId) || !["triggered", "running"].includes(run.status)) continue;
        try {
          this.#assertCurrent(isCurrent);
          if (!this.#active || accountDirectory(this.#active) !== accountDirectory(identity)) throw new Error("The account has changed. This execution could not be stopped.");
          const link = state.links.find(item => item.runId === run.id);
          if (!link || !run.sessionKey || !this.#executor?.cancel) throw new Error("The current engine cannot stop this execution. Stop it in its conversation.");
          const observation = await this.#executor.cancel({ ...link, sessionKey: run.sessionKey });
          if (observation && observation.sessionId === link.sessionId && observation.turnId === link.turnId) book.observeTurn(observation);
        } catch (error) {
          failures.push({ scheduleId: run.scheduleId, message: error instanceof Error && error.message ? error.message : "This execution could not be stopped." });
        }
      }
      const latest = book.listJobs();
      return { ...result, revision: latest.revision, jobs: latest.jobs.filter(job => affected.has(job.id)), cancellationFailures: failures };
    });
  }

  reportContext(identity: ScheduleIdentity, input: unknown) {
    return this.#run(identity, (book) => {
      book.reportContext(input);
      const authoritative = this.#getPermissionTier?.(identity);
      if (authoritative) book.setPermissionTier(authoritative);
    });
  }

  setPermissionTier(identity: ScheduleIdentity, value: EnterpriseSchedulePermissionTier) {
    return this.#run(identity, (book) => book.setPermissionTier(value));
  }

  dispose(): void {
    this.#clearTimer();
    this.#active = null;
  }

  /** Re-evaluate wall-clock deadlines after system resume without replaying a backlog. */
  wake(): Promise<void> {
    const identity = this.#active;
    if (!identity) return Promise.resolve();
    this.#clearTimer();
    return this.#reconcile(identity);
  }

  #canRun(identity: ScheduleIdentity): boolean {
    return Boolean(this.#active && accountDirectory(this.#active) === accountDirectory(identity) && this.#isReady(identity));
  }

  #assertCurrent(isCurrent: () => boolean): void {
    if (!isCurrent()) throw new Error("The schedule request's employee or turn is no longer active.");
  }

  async #run<T>(identity: ScheduleIdentity, work: (book: ScheduleCatalog) => Promise<T> | T, source: "desktop" | "tool" = "desktop"): Promise<T> {
    const key = accountDirectory(identity);
    const operation = this.#queue.then(async () => {
      // Preference callbacks for an old account may persist its book, but must
      // never reactivate its timer after the main process bound another owner.

      const book = this.#open(key);
      const authoritative = this.#getPermissionTier?.(identity);
      if (authoritative) book.setPermissionTier(authoritative);
      try {
        if (this.#refresh && this.#active === identity) {
          const imTargets = await this.#refresh(source);
          book.reportContext({ permissionTier: authoritative ?? "default", imTargets });
        }
        return await work(book);
      } finally {
        const dirty = book.consumeDirty();
        if (dirty && this.#books.get(key) === book) this.#write(key, book.getState());
        if (book.consumeNotify()) this.#notify();
        if (this.#active && accountDirectory(this.#active) === key && this.#books.get(key) === book && (dirty || !this.#cancelTimer)) this.#arm(identity, book);
      }
    });
    this.#queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  #open(key: string): ScheduleCatalog {
    const cached = this.#books.get(key);
    if (cached) return cached;
    const file = this.#file(key);
    let state: ScheduleCatalogState | undefined;
    try {
      state = ScheduleCatalogStateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new ScheduleCatalogError("invalid", "Local scheduled task records could not be read.");
    }
    const book = this.#createBook(state);
    this.#books.set(key, book);
    return book;
  }

  #createBook(state?: ScheduleCatalogState) {
    const book = new ScheduleCatalog({
      now: this.#now, createId: this.#createId, executor: this.#executor,
      validateEngine: this.#validate,
      ...(state ? { state } : {})
    });
    return book;
  }

  #write(key: string, state: ScheduleCatalogState): void {
    mkdirSync(this.#root, { recursive: true });
    const file = this.#file(key);
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, file);
  }

  #file(key: string): string {
    return path.join(this.#root, `${key}.json`);
  }

  #arm(identity: ScheduleIdentity, book: ScheduleCatalog): void {
    this.#clearTimer();
    if (!this.#canRun(identity)) return;
    const wake = book.nextWakeAt();
    if (!wake) return;
    const delay = Math.min(Math.max(0, wake.getTime() - this.#now().getTime()), 2_147_000_000);
    const generation = this.#timerGeneration;
    this.#cancelTimer = this.#schedule(delay, () => {
      if (generation !== this.#timerGeneration) return;
      // The OS has consumed this timer even when the wall clock is still just
      // before the deadline. Let finally rearm the remaining wait on no-op ticks.
      this.#cancelTimer = null;
      this.#timerGeneration += 1;
      if (!this.#canRun(identity)) return;
      void this.#run(identity, (active) => {
        if (this.#canRun(identity)) return active.tick();
      }).catch(() => undefined);
    });
  }

  #clearTimer(): void {
    this.#timerGeneration += 1;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
  }
}

function completedRuns(state: ScheduleCatalogState, newlyCompleted: Set<string>): ScheduleCompletion[] {
  const links = new Map(state.links.map(link => [link.runId, link]));
  return state.runs.flatMap(run => {
    const link = links.get(run.id);
    const finishedAtMs = run.finishedAt ? Date.parse(run.finishedAt) : NaN;
    if (run.status !== "completed" || !run.sessionKey || !link || !Number.isFinite(finishedAtMs) || finishedAtMs <= 0) return [];
    return [{ runId: run.id, scheduleId: run.scheduleId, scheduleName: run.scheduleName, sessionKey: run.sessionKey,
      sessionId: link.sessionId, turnId: link.turnId, finishedAtMs, summary: run.summary, replayed: !newlyCompleted.has(run.id) }];
  });
}

/** The message a scheduled run pushes to IM. */
export function scheduleDeliveryText(request: ScheduleDeliveryRequest): string {
  const summary = request.summary?.trim();
  return summary ? `Scheduled task “${request.scheduleName}” completed

${summary}` : `Scheduled task “${request.scheduleName}” completed.`;
}
