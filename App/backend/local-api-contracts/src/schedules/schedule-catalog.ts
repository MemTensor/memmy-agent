import { formatLocalTimestamp, getSystemTimeZone } from "../time-format.js";
import { z } from "zod";
import { CronExpressionParser } from "cron-parser";
import {
  ScheduleTimestampSchema,
  EnterpriseScheduleBatchInputSchema,
  EnterpriseScheduleBatchResultSchema,
  EnterpriseScheduleCreateInputSchema,
  EnterpriseScheduleImTargetSchema,
  EnterpriseScheduleJobSchema,
  EnterpriseScheduleJobsResponseSchema,
  EnterpriseScheduleMutationResultSchema,
  EnterpriseScheduleRunArtifactSchema,
  EnterpriseScheduleRunNowInputSchema,
  EnterpriseScheduleRunNowResultSchema,
  EnterpriseScheduleRunSchema,
  EnterpriseScheduleRuntimeContextSchema,
  EnterpriseScheduleRunsResponseSchema,
  EnterpriseScheduleUpdateInputSchema,
  type EnterpriseScheduleAttachment,
  type EnterpriseScheduleBatchInput,
  type EnterpriseScheduleBatchResult,
  type EnterpriseScheduleCreateInput,
  type EnterpriseScheduleDefinition,
  type EnterpriseScheduleDelivery,
  type EnterpriseScheduleJob,
  type EnterpriseScheduleJobsResponse,
  type EnterpriseScheduleMutationResult,
  type EnterpriseSchedulePermissionTier,
  type EnterpriseScheduleRule,
  type EnterpriseScheduleRun,
  type EnterpriseScheduleRunNowInput,
  type EnterpriseScheduleRunNowResult,
  type EnterpriseScheduleRunsResponse,
  type EnterpriseScheduleSource,
  type EnterpriseScheduleUpdateInput
} from "./schedules.js";

type ScheduleEngineBinding = Pick<EnterpriseScheduleDefinition, "instanceId" | "engineId">;
type ValidateScheduleEngine = (binding: ScheduleEngineBinding, mode: "new" | "saved") => void;

/** What the desktop operator asks the engine to run. Permission is the employee global tier at fire time. */
export interface ScheduleExecutionRequest {
  scheduleId: string;
  runId: string;
  instanceId: string;
  engineId: string;
  projectId: string | null;
  prompt: string;
  attachments: EnterpriseScheduleAttachment[];
  modelMode: "auto" | "manual";
  model: string | null;
  modelPresetId: string | null;
  permissionTier: EnterpriseSchedulePermissionTier;
  delivery: EnterpriseScheduleDelivery;
  scheduledAt?: string | null;
  timeZone?: string;
  ordinal?: number | null;
  maxRuns?: number | null;
}

export interface ScheduleExecutionHandle {
  sessionId: string;
  turnId: string;
  sessionKey: string;
}

export interface ScheduleExecutor {
  start(request: ScheduleExecutionRequest): Promise<ScheduleExecutionHandle>;
  /** Cancel this exact execution. Null means the stop was accepted and its terminal event is still pending. */
  cancel?(handle: ScheduleExecutionHandle): Promise<ScheduleTurnObservation | null>;
}

/** A completed run whose summary still has to be pushed to the employee's IM channel. */
export interface ScheduleDeliveryRequest {
  runId: string;
  scheduleId: string;
  scheduleName: string;
  channel: string;
  summary: string | null;
}

export class ScheduleCatalogError extends Error {
  readonly code: "not_found" | "version_conflict" | "idempotency_conflict" | "running" | "engine_unavailable" | "model_selection_unavailable" | "invalid";

  constructor(code: ScheduleCatalogError["code"], message: string) {
    super(message);
    this.name = "ScheduleCatalogError";
    this.code = code;
  }
}

const StoredJobSchema = EnterpriseScheduleJobSchema.safeExtend({
  anchorAt: ScheduleTimestampSchema
}).strict();
type StoredJob = z.infer<typeof StoredJobSchema>;

const IdempotencySchema = z.object({
  key: z.string().uuid(),
  kind: z.enum(["create", "update", "run", "batch"]),
  fingerprint: z.string().min(1),
  result: z.unknown()
}).strict();

export const ScheduleCatalogStateSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  permissionTier: z.enum(["default", "full_access"]),
  imTargets: z.array(EnterpriseScheduleImTargetSchema),
  jobs: z.array(StoredJobSchema),
  runs: z.array(EnterpriseScheduleRunSchema),
  links: z.array(z.object({ runId: z.string().min(1), sessionId: z.string().min(1), turnId: z.string().min(1) }).strict()),
  idempotency: z.array(IdempotencySchema).max(100)
}).strict();
export type ScheduleCatalogState = z.infer<typeof ScheduleCatalogStateSchema>;

export interface ScheduleTurnObservation {
  sessionId: string;
  turnId: string;
  phase: "accepted" | "running" | "stop" | "cancel" | "error" | "denied" | "interrupted";
  summary: string | null;
  /** Files the turn actually wrote. Only a successful stop stores them. */
  artifacts?: EnterpriseScheduleRun["artifacts"];
}

export function emptyScheduleCatalogState(): ScheduleCatalogState {
  return {
    version: 1,
    revision: 0,
    permissionTier: "default",
    imTargets: [],
    jobs: [],
    runs: [],
    links: [],
    idempotency: []
  };
}

/** Employee-owned schedule book. Callers must not overlap method calls on one instance. */
export class ScheduleCatalog {
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #executor: ScheduleExecutor | null;
  readonly #validateEngine?: ValidateScheduleEngine;
  #state: ScheduleCatalogState;
  /** In memory only: runs that finished before a restart are not pushed late. */
  #deliveries: ScheduleDeliveryRequest[] = [];
  #dirty = false;
  #notify = false;

  constructor(options: {
    now?: () => Date;
    createId?: () => string;
    executor?: ScheduleExecutor | null;
    state?: ScheduleCatalogState;
    validateEngine?: ValidateScheduleEngine;
  } = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? (() => {
      const cryptoRef = globalThis.crypto;
      if (!cryptoRef?.randomUUID) throw new ScheduleCatalogError("invalid", "缺少可用的任务标识生成器。");
      return cryptoRef.randomUUID();
    });
    this.#executor = options.executor ?? null;
    this.#validateEngine = options.validateEngine;
    this.#state = ScheduleCatalogStateSchema.parse(options.state ?? emptyScheduleCatalogState());
    // Older books have no persistent total. Only executions accepted by the
    // executor have startedAt; failed admission and manual runs are excluded.
    let migrated = false;
    for (const job of this.#state.jobs) {
      const started = this.#state.runs.filter(run => run.scheduleId === job.id && run.trigger === "scheduled" && run.startedAt);
      if (job.scheduledRunCount === undefined) { job.scheduledRunCount = started.length; migrated = true; }
      if (job.lastScheduledStartAt === undefined) {
        job.lastScheduledStartAt = started.map(run => run.startedAt!).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
        migrated = true;
      }
      if (job.maxRuns === undefined) { job.maxRuns = null; migrated = true; }
      // A previously ended book predates automatic completion: preserve its
      // explicit, permanent stop instead of inferring that it may resume.
      if (job.status === "ended" && !job.endReason) { job.endReason = "manual"; migrated = true; }
      if (job.status !== "ended" && this.#limitReached(job)) {
        if (job.nextRunAt) { job.nextRunAt = null; migrated = true; }
        if (!this.#isRunning(job)) { job.status = "ended"; job.endReason = "limit"; migrated = true; }
      } else if (job.status === "active" && !job.nextRunAt && !this.#isRunning(job)) {
        this.#end(job, "schedule"); migrated = true;
      }
    }
    if (migrated) this.#revise(false);
  }

  getState(): ScheduleCatalogState {
    return structuredClone(this.#state);
  }

  consumeDirty(): boolean {
    const dirty = this.#dirty;
    this.#dirty = false;
    return dirty;
  }

  consumeNotify(): boolean {
    const notify = this.#notify;
    this.#notify = false;
    return notify;
  }

  nextWakeAt(): Date | null {
    let soonest: number | null = null;
    for (const job of this.#state.jobs) {
      if (job.status !== "active" || !job.nextRunAt) continue;
      const at = new Date(job.nextRunAt).getTime();
      if (soonest === null || at < soonest) soonest = at;
    }
    return soonest === null ? null : new Date(soonest);
  }

  /** Main-process preference synchronization must not erase configured IM targets. */
  setPermissionTier(value: EnterpriseSchedulePermissionTier): void {
    const parsed = EnterpriseScheduleRuntimeContextSchema.parse({ permissionTier: value, imTargets: this.#state.imTargets });
    if (this.#state.permissionTier === parsed.permissionTier) return;
    this.#state.permissionTier = parsed.permissionTier;
    this.#revise(true);
  }

  reportContext(input: unknown): void {
    const parsed = EnterpriseScheduleRuntimeContextSchema.parse(input);
    if (
      this.#state.permissionTier === parsed.permissionTier
      && JSON.stringify(this.#state.imTargets) === JSON.stringify(parsed.imTargets)
    ) return;
    this.#state.permissionTier = parsed.permissionTier;
    this.#state.imTargets = parsed.imTargets;
    this.#revise(true);
  }

  listJobs(query?: string): EnterpriseScheduleJobsResponse {
    const jobs = this.#state.jobs.filter((job) => matches(query, [job.name, job.prompt, job.projectId])).map(publishJob);
    return EnterpriseScheduleJobsResponseSchema.parse({
      revision: this.#state.revision,
      jobs,
      capabilities: capabilitiesFromTargets(this.#state.imTargets),
      serverTime: formatLocalTimestamp(this.#now(), getSystemTimeZone())
    });
  }

  listRuns(input: { query?: string; scheduleId?: string; page?: number; pageSize?: number } = {}): EnterpriseScheduleRunsResponse {
    const pageSize = Math.min(100, Math.max(1, input.pageSize ?? 50));
    const page = Math.max(1, input.page ?? 1);
    const matched = this.#state.runs.filter((run) => (
      (!input.scheduleId || run.scheduleId === input.scheduleId)
      && matches(input.query, [run.scheduleName, run.summary, run.errorMessage])
    ));
    const start = (page - 1) * pageSize;
    return EnterpriseScheduleRunsResponseSchema.parse({
      runs: matched.slice(start, start + pageSize),
      page,
      pageSize,
      total: matched.length,
      hasNext: start + pageSize < matched.length,
      serverTime: formatLocalTimestamp(this.#now(), getSystemTimeZone())
    });
  }

  createJob(input: EnterpriseScheduleCreateInput): EnterpriseScheduleMutationResult {
    const parsed = EnterpriseScheduleCreateInputSchema.parse(input);
    const replay = this.#replay("create", parsed.idempotencyKey, parsed);
    if (replay) return EnterpriseScheduleMutationResultSchema.parse(replay);
    const now = this.#now();
    const { source, idempotencyKey: _key, ...definition } = parsed;
    this.#validateEngine?.(definition, "new");
    const job = this.#materialize(this.#createId(), definition, source ?? desktopSource(), now, now, 1, formatLocalTimestamp(now, definition.timeZone));
    this.#state.jobs.unshift(job);
    this.#revise(true);
    const result = { revision: this.#state.revision, job: publishJob(job) };
    this.#remember("create", parsed.idempotencyKey, parsed, result);
    return EnterpriseScheduleMutationResultSchema.parse(result);
  }

  updateJob(scheduleId: string, input: EnterpriseScheduleUpdateInput): EnterpriseScheduleMutationResult {
    const parsed = EnterpriseScheduleUpdateInputSchema.parse(input);
    const replay = this.#replay("update", parsed.idempotencyKey, { scheduleId, ...parsed });
    if (replay) return EnterpriseScheduleMutationResultSchema.parse(replay);
    const current = this.#require(scheduleId);
    this.#expectVersion(current, parsed.expectedVersion);
    this.#expectIdle(current);
    if (current.status === "ended" && current.endReason !== "limit" && current.endReason !== "schedule") this.#expectNotEnded(current);
    const now = this.#now();
    const { expectedVersion: _version, idempotencyKey: _key, ...submitted } = parsed;
    const retained = current.instanceId === submitted.instanceId && current.engineId === submitted.engineId;
    this.#validateEngine?.(submitted, retained ? "saved" : "new");
    // Legacy callers omit the new field; omission must not silently remove a
    // configured limit. Explicit null is the employee's choice to remove it.
    const definition = { ...submitted, maxRuns: submitted.maxRuns === undefined ? current.maxRuns ?? null : submitted.maxRuns };
    const sameRule = current.rule.kind === "at" && definition.rule.kind === "at"
      ? Date.parse(current.rule.at) === Date.parse(definition.rule.at)
      : JSON.stringify(current.rule) === JSON.stringify(definition.rule);
    const ruleChanged = !sameRule
      || current.timeZone !== definition.timeZone
      || current.activeFrom !== definition.activeFrom
      || current.activeUntil !== definition.activeUntil;
    const anchor = ruleChanged ? formatLocalTimestamp(now, definition.timeZone) : current.anchorAt;
    const job = this.#materialize(current.id, definition, current.source, new Date(current.createdAt), now, current.version + 1, anchor);
    job.scheduledRunCount = current.scheduledRunCount ?? 0;
    job.lastScheduledStartAt = current.lastScheduledStartAt ?? null;
    job.status = current.status === "paused" ? "paused" : "active";
    job.endReason = null;
    if (this.#limitReached(job)) this.#end(job, "limit");
    else if (job.status === "paused") job.nextRunAt = null;
    else {
      job.nextRunAt = this.#next(job, now);
      if (!job.nextRunAt) this.#end(job, "schedule");
    }
    this.#replace(job);
    this.#revise(true);
    const result = { revision: this.#state.revision, job: publishJob(job) };
    this.#remember("update", parsed.idempotencyKey, { scheduleId, ...parsed }, result);
    return EnterpriseScheduleMutationResultSchema.parse(result);
  }

  async runNow(scheduleId: string, input: EnterpriseScheduleRunNowInput): Promise<EnterpriseScheduleRunNowResult> {
    const parsed = EnterpriseScheduleRunNowInputSchema.parse(input);
    const replay = this.#replay("run", parsed.idempotencyKey, { scheduleId, ...parsed });
    if (replay) return EnterpriseScheduleRunNowResultSchema.parse(replay);
    const job = this.#require(scheduleId);
    this.#expectVersion(job, parsed.expectedVersion);
    this.#expectIdle(job);
    this.#expectNotEnded(job);
    const run = await this.#start(job, "manual");
    const result = { revision: this.#state.revision, job: publishJob(this.#require(scheduleId)), run };
    this.#remember("run", parsed.idempotencyKey, { scheduleId, ...parsed }, result);
    return EnterpriseScheduleRunNowResultSchema.parse(result);
  }

  batch(input: EnterpriseScheduleBatchInput): EnterpriseScheduleBatchResult {
    const parsed = EnterpriseScheduleBatchInputSchema.parse(input);
    const replay = this.#replay("batch", parsed.idempotencyKey, parsed);
    if (replay) return EnterpriseScheduleBatchResultSchema.parse(replay);
    const jobs = parsed.jobs.map((item) => {
      const job = this.#require(item.id);
      this.#expectVersion(job, item.expectedVersion);
      if (parsed.action === "delete") this.#expectIdle(job);
      if (parsed.action === "pause" || parsed.action === "resume") this.#expectNotEnded(job);
      if (parsed.action === "resume") this.#validateEngine?.(job, "saved");
      return job;
    });
    const now = this.#now();
    const affectedIds = jobs.map((job) => job.id);
    if (parsed.action === "delete") {
      const ids = new Set(affectedIds);
      this.#state.runs = this.#state.runs.filter((run) => !ids.has(run.scheduleId));
      const live = new Set(this.#state.runs.map((run) => run.id));
      this.#state.links = this.#state.links.filter((link) => live.has(link.runId));
      this.#state.jobs = this.#state.jobs.filter((job) => !ids.has(job.id));
    } else {
      for (const job of jobs) {
        job.status = parsed.action === "end" ? "ended" : parsed.action === "pause" ? "paused" : this.#isRunning(job) ? "running" : "active";
        job.endReason = parsed.action === "end" ? "manual" : null;
        job.version += 1;
        job.updatedAt = formatLocalTimestamp(now, job.timeZone);
        job.nextRunAt = job.status === "active" || job.status === "running" ? this.#next(job, now) : null;
        if (parsed.action === "resume" && this.#limitReached(job)) this.#end(job, "limit");
        else if (parsed.action === "resume" && !job.nextRunAt && !this.#isRunning(job)) this.#end(job, "schedule");
      }
    }
    this.#revise(true);
    const result = {
      revision: this.#state.revision,
      affectedIds,
      jobs: this.#state.jobs.filter((job) => affectedIds.includes(job.id)).map(publishJob),
      retainedRunIds: parsed.action === "end" ? this.#state.runs.filter((run) => affectedIds.includes(run.scheduleId)).map((run) => run.id) : [],
      cancellationFailures: []
    };
    this.#remember("batch", parsed.idempotencyKey, parsed, result);
    return EnterpriseScheduleBatchResultSchema.parse(result);
  }

  async tick(): Promise<void> {
    const now = this.#now();
    const due = this.#state.jobs.filter((job) => job.status === "active" && job.nextRunAt !== null && new Date(job.nextRunAt).getTime() <= now.getTime());
    for (const job of due) {
      if (this.#limitReached(job)) { this.#end(job, "limit"); this.#revise(true); continue; }
      const period = scheduleIntervalMs(job.rule);
      if (period && job.lastScheduledStartAt && now.getTime() < Date.parse(job.lastScheduledStartAt) + period) {
        job.nextRunAt = this.#next(job, now);
        this.#revise(true);
        continue;
      }
      if (this.#isRunning(job)) this.#skipOverlap(job, now);
      else await this.#start(job, "scheduled");
    }
  }

  observeTurn(input: ScheduleTurnObservation): boolean {
    const link = this.#state.links.find((item) => item.sessionId === input.sessionId && item.turnId === input.turnId);
    if (!link) return false;
    const run = this.#state.runs.find((item) => item.id === link.runId);
    const job = run ? this.#state.jobs.find((item) => item.id === run.scheduleId) : undefined;
    if (!run || !job || terminal(run.status)) return false;
    if (input.phase === "accepted" || input.phase === "running") {
      if (run.status === "running") return false;
      run.status = "running";
      run.startedAt ??= formatLocalTimestamp(this.#now(), job.timeZone);
      this.#revise(true);
      return true;
    }
    const finishedAt = formatLocalTimestamp(this.#now(), job.timeZone);
    if (input.phase === "stop") {
      run.status = "completed";
      run.summary = input.summary;
      run.artifacts = acceptedArtifacts(input.artifacts);
      run.finishedAt = finishedAt;
      if (run.deliveryStatus === "pending") {
        if (job.delivery.enabled && job.delivery.channel) {
          this.#deliveries.push({ runId: run.id, scheduleId: job.id, scheduleName: job.name, channel: job.delivery.channel, summary: input.summary });
        } else {
          run.deliveryStatus = "not_requested";
        }
      }
    } else if (input.phase === "cancel") {
      run.status = "cancelled";
      run.finishedAt = finishedAt;
      if (run.deliveryStatus === "pending") run.deliveryStatus = "not_requested";
    } else {
      run.status = "failed";
      run.errorCode = input.phase;
      run.errorMessage = input.summary?.trim() || "引擎执行没有完成。";
      run.finishedAt = finishedAt;
      if (run.deliveryStatus === "pending") run.deliveryStatus = "not_requested";
    }
    this.#release(job, run);
    this.#revise(true);
    return true;
  }

  /** Hands out the pushes queued by completed runs; each is returned once. */
  takeDeliveries(): ScheduleDeliveryRequest[] {
    return this.#deliveries.splice(0);
  }

  /** Records the push outcome. A null error means the summary reached the channel. */
  settleDelivery(runId: string, error: string | null): void {
    const run = this.#state.runs.find((item) => item.id === runId);
    if (!run || run.deliveryStatus !== "pending") return;
    run.deliveryStatus = error ? "failed" : "delivered";
    run.deliveryError = error;
    this.#revise(true);
  }

  async #start(job: StoredJob, trigger: EnterpriseScheduleRun["trigger"]): Promise<EnterpriseScheduleRun> {
    const now = this.#now();
    const run: EnterpriseScheduleRun = {
      id: this.#createId(),
      scheduleId: job.id,
      scheduleName: job.name,
      status: "triggered",
      trigger,
      triggeredAt: formatLocalTimestamp(now, job.timeZone),
      scheduledAt: trigger === "scheduled" && job.nextRunAt ? formatLocalTimestamp(new Date(job.nextRunAt), job.timeZone) : null,
      ordinal: null,
      startedAt: null,
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
      artifacts: [],
      sessionKey: null,
      engineRunId: null,
      summary: null,
      deliveryStatus: this.#deliveryStatus(job)
    };
    // A manual execution of a paused job must not turn recurring scheduling back on.
    if (job.status !== "paused") job.status = "running";
    job.runningCount = 1;
    job.updatedAt = formatLocalTimestamp(now, job.timeZone);
    if (job.status === "paused") job.nextRunAt = null;
    else if (trigger === "scheduled") job.nextRunAt = job.rule.kind === "once" || job.rule.kind === "at" ? null : this.#next(job, now);
    this.#state.runs.unshift(run);
    this.#revise(true);
    if (!this.#executor) {
      this.#fail(run, job, "engine_unavailable", "引擎尚未连接，定时任务没有执行。");
      return run;
    }
    try {
      const handle = await this.#executor.start({
        scheduleId: job.id,
        runId: run.id,
        instanceId: job.instanceId,
        engineId: job.engineId,
        projectId: job.projectId,
        prompt: job.prompt,
        attachments: job.attachments,
        modelMode: job.modelMode,
        model: job.model,
        modelPresetId: job.modelPresetId,
        permissionTier: this.#state.permissionTier,
        delivery: job.delivery,
        scheduledAt: run.scheduledAt ?? null,
        timeZone: job.timeZone,
        ordinal: trigger === "scheduled" ? (job.scheduledRunCount ?? 0) + 1 : null,
        maxRuns: job.maxRuns ?? null
      });
      run.status = "running";
      run.startedAt = formatLocalTimestamp(this.#now(), job.timeZone);
      if (trigger === "scheduled") {
        job.scheduledRunCount = (job.scheduledRunCount ?? 0) + 1;
        job.lastScheduledStartAt = run.startedAt;
        run.ordinal = job.scheduledRunCount;
        // Interval rules continue one period after the accepted actual start.
        // Calendar rules keep their named clock times and time zone.
        job.nextRunAt = this.#limitReached(job) || job.rule.kind === "once" || job.rule.kind === "at" ? null : this.#next(job, this.#now());
      }
      run.sessionKey = handle.sessionKey;
      run.engineRunId = handle.turnId;
      this.#state.links.push({ runId: run.id, sessionId: handle.sessionId, turnId: handle.turnId });
      this.#revise(true);
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : "定时任务执行失败。";
      const code = error instanceof ScheduleCatalogError ? error.code : "execution_failed";
      this.#fail(run, job, code, message);
    }
    return run;
  }

  #fail(run: EnterpriseScheduleRun, job: StoredJob, code: string, message: string): void {
    run.status = "failed";
    run.errorCode = code;
    run.errorMessage = message;
    run.finishedAt = formatLocalTimestamp(this.#now(), job.timeZone);
    if (run.deliveryStatus === "pending") run.deliveryStatus = "not_requested";
    this.#release(job, run);
    this.#revise(true);
  }

  #skipOverlap(job: StoredJob, now: Date): void {
    this.#state.runs.unshift({
      id: this.#createId(),
      scheduleId: job.id,
      scheduleName: job.name,
      status: "skipped",
      scheduledAt: job.nextRunAt ? formatLocalTimestamp(new Date(job.nextRunAt), job.timeZone) : null,
      trigger: "scheduled",
      triggeredAt: formatLocalTimestamp(now, job.timeZone),
      startedAt: null,
      finishedAt: formatLocalTimestamp(now, job.timeZone),
      errorCode: "overlap",
      errorMessage: "上一次执行尚未结束。",
      artifacts: [],
      sessionKey: null,
      engineRunId: null,
      summary: null,
      deliveryStatus: "not_requested"
    });
    job.nextRunAt = (job.rule.kind === "once" || job.rule.kind === "at") ? null : this.#next(job, now);
    job.updatedAt = formatLocalTimestamp(now, job.timeZone);
    this.#revise(true);
  }

  #release(job: StoredJob, run: EnterpriseScheduleRun): void {
    job.runningCount = 0;
    const now = this.#now();
    if (job.status === "ended") job.nextRunAt = null;
    else if (this.#limitReached(job)) this.#end(job, "limit");
    else if (job.status === "paused") job.nextRunAt = null;
    else if (job.rule.kind === "once" || job.rule.kind === "at") {
      // A manual trial does not consume the configured automatic one-time run.
      if (run.trigger === "scheduled" || !job.nextRunAt) this.#end(job, "schedule");
      else job.status = "active";
    } else {
      job.status = "active";
      // Coalesce periods missed while this run was active instead of replaying
      // an expired slot. The clock keeps calendar rules separate from intervals.
      job.nextRunAt = this.#next(job, now);
      if (!job.nextRunAt) this.#end(job, "schedule");
    }
    job.updatedAt = formatLocalTimestamp(now, job.timeZone);
  }

  #limitReached(job: StoredJob): boolean {
    return job.maxRuns != null && (job.scheduledRunCount ?? 0) >= job.maxRuns;
  }

  #end(job: StoredJob, reason: "limit" | "schedule"): void {
    job.status = "ended";
    job.endReason = reason;
    job.nextRunAt = null;
  }

  #deliveryStatus(job: StoredJob): EnterpriseScheduleRun["deliveryStatus"] {
    if (!job.delivery.enabled || !job.delivery.channel) return "not_requested";
    return this.#state.imTargets.some((target) => target.channel === job.delivery.channel) ? "pending" : "channel_unavailable";
  }

  #materialize(
    id: string,
    definition: EnterpriseScheduleDefinition,
    source: EnterpriseScheduleSource,
    createdAt: Date,
    updatedAt: Date,
    version: number,
    anchorAt: string
  ): StoredJob {
    const anchor = new Date(anchorAt);
    const rule = definition.rule.kind === "at"
      ? { ...definition.rule, at: formatLocalTimestamp(new Date(definition.rule.at), definition.timeZone) }
      : definition.rule;
    const job = StoredJobSchema.parse({
      ...definition,
      rule,
      maxRuns: definition.maxRuns ?? null,
      scheduledRunCount: 0,
      lastScheduledStartAt: null,
      endReason: null,
      id,
      version,
      status: "active",
      runningCount: 0,
      nextRunAt: nextScheduleRunAt({
        rule,
        timeZone: definition.timeZone,
        activeFrom: (definition.rule.kind === "once" || definition.rule.kind === "at") ? null : definition.activeFrom,
        activeUntil: (definition.rule.kind === "once" || definition.rule.kind === "at") ? null : definition.activeUntil,
        after: updatedAt,
        anchor
      }),
      source,
      createdAt: formatLocalTimestamp(createdAt, definition.timeZone),
      updatedAt: formatLocalTimestamp(updatedAt, definition.timeZone),
      anchorAt
    });
    if (!job.nextRunAt) this.#end(job, "schedule");
    return job;
  }

  #next(job: StoredJob, after: Date): string | null {
    if (this.#limitReached(job)) return null;
    return nextScheduleRunAt({
      rule: job.rule,
      timeZone: job.timeZone,
      activeFrom: (job.rule.kind === "once" || job.rule.kind === "at") ? null : job.activeFrom,
      activeUntil: (job.rule.kind === "once" || job.rule.kind === "at") ? null : job.activeUntil,
      after,
      anchor: new Date(job.anchorAt),
      lastScheduledStartAt: job.lastScheduledStartAt
    });
  }

  #require(scheduleId: string): StoredJob {
    const job = this.#state.jobs.find((item) => item.id === scheduleId);
    if (!job) throw new ScheduleCatalogError("not_found", "定时任务不存在。");
    return job;
  }

  #replace(job: StoredJob): void {
    this.#state.jobs = this.#state.jobs.map((item) => item.id === job.id ? job : item);
  }

  #expectVersion(job: StoredJob, expected: number): void {
    if (job.version !== expected) throw new ScheduleCatalogError("version_conflict", "定时任务已被更新，请刷新后重试。");
  }

  #expectNotEnded(job: StoredJob): void {
    if (job.status === "ended") throw new ScheduleCatalogError("invalid", "定时任务已结束，无法恢复或再次执行。请新建定时任务。");
  }

  #expectIdle(job: StoredJob): void {
    if (this.#isRunning(job)) throw new ScheduleCatalogError("running", "任务正在执行，请结束后再操作。");
  }

  #isRunning(job: StoredJob): boolean {
    return job.status === "running" || job.runningCount > 0;
  }

  #replay(kind: "create" | "update" | "run" | "batch", key: string, payload: unknown): unknown | null {
    const found = this.#state.idempotency.find((item) => item.key === key);
    if (!found) return null;
    if (found.kind !== kind || found.fingerprint !== JSON.stringify(payload)) {
      throw new ScheduleCatalogError("idempotency_conflict", "重复提交的内容和上一次不一致。");
    }
    return found.result;
  }

  #remember(kind: "create" | "update" | "run" | "batch", key: string, payload: unknown, result: unknown): void {
    this.#state.idempotency.push({ key, kind, fingerprint: JSON.stringify(payload), result });
    if (this.#state.idempotency.length > 100) this.#state.idempotency.splice(0, this.#state.idempotency.length - 100);
  }

  #revise(notify: boolean): void {
    this.#state.revision += 1;
    this.#dirty = true;
    if (notify) this.#notify = true;
  }
}

export function nextScheduleRunAt(input: {
  rule: EnterpriseScheduleRule;
  timeZone: string;
  activeFrom: string | null;
  activeUntil: string | null;
  after: Date;
  anchor: Date;
  lastScheduledStartAt?: string | null;
}): string | null {
  const period = scheduleIntervalMs(input.rule);
  const lastStart = input.lastScheduledStartAt ? Date.parse(input.lastScheduledStartAt) : NaN;
  // Elapsed intervals are based on the last accepted automatic start, not a
  // wall-clock grid. Otherwise even normal IPC latency would skip a whole
  // period. A newer explicit rule edit establishes a fresh initial anchor.
  const anchor = period && Number.isFinite(lastStart)
    ? new Date(Math.max(input.anchor.getTime(), lastStart)) : input.anchor;
  const after = input.after;
  // Memmy 1.2.4's tool accepts seconds, a five-field expression, or an exact
  // timestamp. Preserve those values in the same employee book used by the UI.
  if (input.rule.kind === "at") {
    const at = new Date(input.rule.at);
    return at.getTime() > after.getTime() ? formatLocalTimestamp(at, input.timeZone) : null;
  }
  if (input.rule.kind === "cron") {
    try {
      const cronAfter = input.activeFrom ? new Date(Math.max(after.getTime(), zonedLocalToUtc(input.activeFrom, "00:00", input.timeZone).getTime() - 1)) : after;
      const next = CronExpressionParser.parse(input.rule.expression, { currentDate: cronAfter, tz: input.timeZone }).next().toDate();
      return input.activeUntil && localDate(zonedParts(next, input.timeZone)) > input.activeUntil ? null : formatLocalTimestamp(next, input.timeZone);
    } catch { return null; }
  }
  if (input.rule.kind === "every") {
    const step = input.rule.everySeconds * 1000;
    const lower = input.activeFrom ? Math.max(after.getTime(), zonedLocalToUtc(input.activeFrom, "00:00", input.timeZone).getTime() - 1) : after.getTime();
    const index = Math.max(1, Math.floor((lower - anchor.getTime()) / step) + 1);
    const next = new Date(anchor.getTime() + index * step);
    if (!Number.isFinite(next.getTime())) return null;
    return input.activeUntil && localDate(zonedParts(next, input.timeZone)) > input.activeUntil ? null : formatLocalTimestamp(next, input.timeZone);
  }
  const from = input.rule.kind === "once" ? null : input.activeFrom;
  const until = input.rule.kind === "once" ? null : input.activeUntil;
  const next = input.rule.kind === "interval"
    ? nextInterval(input.rule, input.timeZone, from, until, after, anchor)
    : input.rule.kind === "once"
      ? nextOnce(input.rule, input.timeZone, after)
      : input.rule.kind === "monthly"
        ? nextMonthly(input.rule, input.timeZone, from, until, after)
        : nextClock(input.rule, input.timeZone, from, until, after);
  return next ? formatLocalTimestamp(next, input.timeZone) : null;
}

const WEEKDAY_INDEX: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function publishJob(job: StoredJob): EnterpriseScheduleJob {
  return { ...job };
}

/** Only interval rules use elapsed-time periods; calendar rules keep their named clock times. */
function scheduleIntervalMs(rule: EnterpriseScheduleRule): number | null {
  return rule.kind === "every" ? rule.everySeconds * 1000 : rule.kind === "interval" ? rule.everyHours * 3_600_000 : null;
}

function desktopSource(): EnterpriseScheduleSource {
  return { kind: "desktop", channel: null, actorLabel: null };
}

function capabilitiesFromTargets(targets: ScheduleCatalogState["imTargets"]): EnterpriseScheduleJobsResponse["capabilities"] {
  if (targets.length === 1) {
    const target = targets[0]!;
    return { imBound: true, imChannel: target.channel, imRecipientLabel: target.recipientLabel, imTargets: targets };
  }
  if (targets.length > 1) return { imBound: true, imChannel: null, imRecipientLabel: null, imTargets: targets };
  return { imBound: false, imChannel: null, imRecipientLabel: null, imTargets: [] };
}

function matches(query: string | undefined, values: Array<string | null>): boolean {
  const needle = query?.trim().toLowerCase();
  if (!needle) return true;
  return values.some((value) => value?.toLowerCase().includes(needle));
}

function acceptedArtifacts(value: EnterpriseScheduleRun["artifacts"] | undefined): EnterpriseScheduleRun["artifacts"] {
  if (!value?.length) return [];
  const seen = new Set<string>();
  const accepted: EnterpriseScheduleRun["artifacts"] = [];
  for (const item of value) {
    const parsed = EnterpriseScheduleRunArtifactSchema.safeParse(item);
    if (!parsed.success || seen.has(parsed.data.url)) continue;
    seen.add(parsed.data.url);
    accepted.push(parsed.data);
  }
  return accepted;
}

function terminal(status: EnterpriseScheduleRun["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "skipped";
}

function nextOnce(rule: Extract<EnterpriseScheduleRule, { kind: "once" }>, timeZone: string, after: Date): Date | null {
  const candidate = zonedLocalToUtc(rule.date, rule.time, timeZone);
  return candidate.getTime() > after.getTime() ? candidate : null;
}

function nextClock(
  rule: Extract<EnterpriseScheduleRule, { kind: "daily" | "weekly" }>,
  timeZone: string,
  from: string | null,
  until: string | null,
  after: Date
): Date | null {
  let date = localDate(zonedParts(after, timeZone));
  if (from && date < from) date = from;
  for (let step = 0; step < 800; step += 1) {
    if (until && date > until) return null;
    const weekday = zonedParts(zonedLocalToUtc(date, "12:00", timeZone), timeZone).weekday;
    const allowed = rule.kind === "daily" || rule.weekdays.includes(weekday);
    const candidate = zonedLocalToUtc(date, rule.time, timeZone);
    if (allowed && candidate.getTime() > after.getTime()) return candidate;
    date = addCalendarDays(date, 1);
  }
  return null;
}

function nextMonthly(
  rule: Extract<EnterpriseScheduleRule, { kind: "monthly" }>,
  timeZone: string,
  from: string | null,
  until: string | null,
  after: Date
): Date | null {
  const start = zonedParts(after, timeZone);
  let year = start.year;
  let month = start.month;
  if (from) {
    const [fromYear, fromMonth] = from.split("-").map(Number);
    if ((fromYear ?? year) > year || ((fromYear ?? year) === year && (fromMonth ?? month) > month)) {
      year = fromYear ?? year;
      month = fromMonth ?? month;
    }
  }
  for (let step = 0; step < 240; step += 1) {
    if (rule.day <= daysInMonth(year, month)) {
      const date = `${year}-${pad(month)}-${pad(rule.day)}`;
      if (until && date > until) return null;
      const candidate = zonedLocalToUtc(date, rule.time, timeZone);
      if ((!from || date >= from) && candidate.getTime() > after.getTime()) return candidate;
    } else if (until && `${year}-${pad(month)}-01` > until) return null;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return null;
}

function nextInterval(
  rule: Extract<EnterpriseScheduleRule, { kind: "interval" }>,
  timeZone: string,
  from: string | null,
  until: string | null,
  after: Date,
  anchor: Date
): Date | null {
  const stepMs = rule.everyHours * 3_600_000;
  let index = after.getTime() < anchor.getTime() ? 0 : Math.floor((after.getTime() - anchor.getTime()) / stepMs) + 1;
  for (let step = 0; step < 10_000; step += 1) {
    const instant = new Date(anchor.getTime() + index * stepMs);
    index += 1;
    const parts = zonedParts(instant, timeZone);
    const date = localDate(parts);
    if (until && date > until) return null;
    if (instant.getTime() <= after.getTime()) continue;
    if (!rule.weekdays.includes(parts.weekday)) continue;
    if (from && date < from) continue;
    return instant;
  }
  return null;
}

function localDate(parts: { year: number; month: number; day: number }): string {
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
}

function addCalendarDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (day ?? 1) + days)).toISOString().slice(0, 10);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function zonedParts(instant: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const hour = Number(read("hour"));
  return {
    year: Number(read("year")),
    month: Number(read("month")),
    day: Number(read("day")),
    hour: hour === 24 ? 0 : hour,
    minute: Number(read("minute")),
    second: Number(read("second")),
    weekday: WEEKDAY_INDEX[read("weekday")] ?? 1
  };
}

function zonedLocalToUtc(date: string, time: string, timeZone: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  let utc = Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1, hour ?? 0, minute ?? 0, 0);
  const offset = zoneOffsetMs(new Date(utc), timeZone);
  utc -= offset;
  const corrected = zoneOffsetMs(new Date(utc), timeZone);
  if (corrected !== offset) utc -= corrected - offset;
  return new Date(utc);
}

function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = zonedParts(instant, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - instant.getTime();
}
