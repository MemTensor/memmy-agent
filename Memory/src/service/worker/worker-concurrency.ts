import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { RESOURCE_CLASSES, type ResourceClass } from "./job-policy-registry.js";
import { observeWorker, type AdmissionRejectReason, type WorkerObserver } from "./worker-observability.js";

export interface WorkerConcurrencyOptions {
  maxActiveJobs?: number;
  resourceLimits?: Partial<Readonly<Record<ResourceClass, number>>>;
  localModelConcurrency?: number;
  cloudModelConcurrency?: number;
  cloudRetrievalConcurrency?: number;
  embeddingRequestConcurrency?: number;
  embeddingRetrievalConcurrency?: number;
  embeddingBatchSize?: number;
}
export interface WorkerConcurrencyLimits {
  readonly maxActiveJobs: number;
  readonly maxBackgroundJobs: number;
  readonly interactiveReservedSlots: number;
  readonly resourceLimits: Readonly<Record<ResourceClass, number>>;
  readonly localModelConcurrency: number;
  readonly cloudModelConcurrency: number;
  readonly cloudRetrievalConcurrency: number;
  readonly embeddingRequestConcurrency: number;
  readonly embeddingRetrievalConcurrency: number;
  readonly embeddingBatchSize: number;
}
export interface ProviderRequirement {
  key: string;
  limit: number;
  local?: boolean;
  /** Shared identity for checking the local cap across model capabilities. */
  physicalKey?: string;
}
const cloudEmbeddingKey = (key: string) => `${key}:embedding`;
type ModelPool = "ordinary" | "retrieval";
/** Opaque, process-local keys used only to wake the waiters of a changed capacity. */
export function workerCapacityKey(kind: "global" | "background" | "resource" | "scope" | "embedding_request" | "provider", key?: string): string {
  return JSON.stringify([kind, key ?? null]);
}
export interface WorkerRequirements {
  resourceClass: ResourceClass;
  providers: readonly ProviderRequirement[];
  scopeKeys: readonly string[];
  embedding?: boolean;
  /** Persisted scheduling lane; only interactive may use the reserved slot. */
  queueLane?: string;
  foreground?: boolean;
}
export interface WorkerPermit {
  release(): void;
  run<T>(operation: () => T): T;
}
export interface PreparedWorkerExecution {
  providers: readonly ProviderRequirement[];
  embedding?: boolean;
  /** Opaque fingerprint of the entire model snapshot; never log credentials. */
  batchKey?: string;
  run<T>(operation: () => T): T;
}
export interface WorkerProviderDescriptor {
  readonly providers: readonly ProviderRequirement[];
  readonly local: boolean;
}
interface ReservationGroup {
  modelPool: ModelPool;
  providers: readonly ProviderRequirement[];
  embedding: boolean;
  resourceClass: ResourceClass;
  members: number;
  logicalJobs: number;
  activeRequests: number;
  serial: Map<string, Promise<unknown>>;
}
interface PermitState {
  requirements: WorkerRequirements;
  logicalJobs: number;
  released: boolean;
  group: ReservationGroup;
}
const defaults: WorkerConcurrencyLimits = Object.freeze({
  maxActiveJobs: 4, maxBackgroundJobs: 3, interactiveReservedSlots: 1,
  resourceLimits: Object.freeze({ summary: 4, embedding: 4, evolution_llm: 4, database: 1, scan: 1 }),
  localModelConcurrency: 1, cloudModelConcurrency: 2, cloudRetrievalConcurrency: 2,
  embeddingRequestConcurrency: 2, embeddingRetrievalConcurrency: 2, embeddingBatchSize: 16
});
function positive(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 1024) {
    throw new RangeError(`${name} must be an integer between 1 and 1024`);
  }
  return Number(value);
}
export function resolveWorkerConcurrencyOptions(
  options: WorkerConcurrencyOptions = {}, env: Readonly<Record<string, string | undefined>> = process.env
): WorkerConcurrencyLimits {
  const number = (key: Exclude<keyof WorkerConcurrencyOptions, "resourceLimits">, name: string) => {
    const raw = options[key] ?? (env[name] === undefined ? defaults[key] : Number(env[name]));
    return positive(raw, key);
  };
  let resources: unknown = options.resourceLimits;
  if (resources === undefined && env.MEMMY_WORKER_RESOURCE_LIMITS !== undefined) {
    try { resources = JSON.parse(env.MEMMY_WORKER_RESOURCE_LIMITS); }
    catch { throw new TypeError("MEMMY_WORKER_RESOURCE_LIMITS must be a JSON object"); }
  }
  if (resources !== undefined && (!resources || typeof resources !== "object" || Array.isArray(resources))) {
    throw new TypeError("resourceLimits must be an object");
  }
  const resourceLimits = { ...defaults.resourceLimits };
  for (const [key, value] of Object.entries(resources ?? {})) {
    if (!(RESOURCE_CLASSES as readonly string[]).includes(key)) throw new TypeError(`Unknown resource class: ${key}`);
    resourceLimits[key as ResourceClass] = positive(value, `resourceLimits.${key}`);
  }
  const maxActiveJobs = number("maxActiveJobs", "MEMMY_WORKER_MAX_ACTIVE_JOBS");
  // A single-slot configuration must still permit background progress.
  const interactiveReservedSlots = maxActiveJobs > 1 ? 1 : 0;
  return Object.freeze({
    maxActiveJobs, interactiveReservedSlots, maxBackgroundJobs: maxActiveJobs - interactiveReservedSlots,
    resourceLimits: Object.freeze(resourceLimits),
    localModelConcurrency: number("localModelConcurrency", "MEMMY_WORKER_LOCAL_MODEL_CONCURRENCY"),
    cloudModelConcurrency: number("cloudModelConcurrency", "MEMMY_WORKER_CLOUD_MODEL_CONCURRENCY"),
    cloudRetrievalConcurrency: number("cloudRetrievalConcurrency", "MEMMY_WORKER_CLOUD_RETRIEVAL_CONCURRENCY"),
    embeddingRequestConcurrency: number("embeddingRequestConcurrency", "MEMMY_WORKER_EMBEDDING_REQUEST_CONCURRENCY"),
    embeddingRetrievalConcurrency: number("embeddingRetrievalConcurrency", "MEMMY_WORKER_EMBEDDING_RETRIEVAL_CONCURRENCY"),
    embeddingBatchSize: number("embeddingBatchSize", "MEMMY_WORKER_EMBEDDING_BATCH_SIZE")
  });
}

/** Provider identity omits credentials, query parameters, headers and user text. */
export function providerDescriptor(config: {
  provider?: string; sourceProvider?: string; endpoint?: string; model?: string; mode?: string;
  actualModelContext?: { source?: string };
}, limits: Pick<WorkerConcurrencyLimits, "localModelConcurrency" | "cloudModelConcurrency"> = defaults,
  capability: "llm" | "embedding" = "llm"): WorkerProviderDescriptor {
  const source = (config.sourceProvider || config.provider || "unknown").trim().toLowerCase();
  const defaultEndpoints: Readonly<Record<string, string>> = {
    openai_compatible: "https://api.openai.com/v1", openai_responses: "https://api.openai.com/v1", gemini: "https://generativelanguage.googleapis.com/v1beta",
    anthropic: "https://api.anthropic.com/v1/messages", cohere: "https://api.cohere.com/v2/embed",
    voyage: "https://api.voyageai.com/v1/embeddings", mistral: "https://api.mistral.ai/v1/embeddings"
  };
  let endpoint = (config.endpoint || defaultEndpoints[config.provider ?? ""] || "").trim().replace(/\/+$/, "");
  // Mirror HttpLlmClient's actual URL construction before deriving the root:
  // a bare Anthropic base and its default /v1/messages endpoint send to the
  // same place, while an explicit /v1 base actually sends /v1/v1/messages.
  if (config.provider === "anthropic" && !endpoint.endsWith("/v1/messages")) endpoint += "/v1/messages";
  let hostname = "";
  if (endpoint) {
    try {
      const url = new URL(endpoint);
      hostname = url.hostname.toLowerCase();
      if (hostname === "localhost" || hostname === "[::1]" || /^127\./.test(hostname)) url.hostname = "localhost";
      url.username = ""; url.password = ""; url.search = ""; url.hash = "";
      if (config.provider === "openai_compatible") url.pathname = url.pathname.replace(/\/(?:chat\/completions|embeddings)\/?$/, "");
      if (config.provider === "openai_responses") url.pathname = url.pathname.replace(/\/responses\/?$/, "");
      // Native Mistral embeddings share the API service with compatible chat.
      // Keep the host and preceding base path so independent proxies stay separate.
      if (config.provider === "mistral") url.pathname = url.pathname.replace(/\/embeddings\/?$/, "");
      if (config.provider === "anthropic") url.pathname = url.pathname.replace(/\/messages\/?$/, "");
      endpoint = url.toString().replace(/\/+$/, "");
    } catch { throw new TypeError("Invalid model provider endpoint"); }
  }
  const local = config.actualModelContext?.source !== "account" && (config.mode === "local"
    || ["local", "local_only", "lmstudio", "lm_studio", "ollama"].includes(source)
    || hostname === "localhost" || hostname === "[::1]" || hostname === "::1" || /^127\./.test(hostname));
  const limit = local ? limits.localModelConcurrency : limits.cloudModelConcurrency;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const root = `provider:${hash(endpoint || source)}`;
  const requirement = (key: string): ProviderRequirement => Object.freeze(
    !local && capability === "embedding" ? { key: cloudEmbeddingKey(key), limit, physicalKey: key }
      : { key, limit, ...(local ? { local } : {}) }
  );
  return Object.freeze({ local, providers: Object.freeze([
    requirement(root),
    requirement(`${root}:model:${hash(config.model ?? "default")}`)
  ]) });
}

/** Unlike bounded audit hashes, batching identity must include every config byte. */
export function workerModelBatchKey(configs: readonly unknown[]): string {
  const serialized = JSON.stringify(configs, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, (value as Record<string, unknown>)[key]]));
  });
  return createHash("sha256").update(serialized).digest("hex");
}

/** In-process admission only: failed acquisition never holds any partial permit. */
export class WorkerConcurrencyController {
  readonly limits: WorkerConcurrencyLimits;
  private activeJobs = 0;
  private backgroundActiveJobs = 0;
  private foregroundActiveJobs = 0;
  private readonly resources = new Map<ResourceClass, number>();
  private readonly providers = new Map<string, Map<ReservationGroup, ProviderRequirement>>();
  private readonly scopes = new Set<string>();
  private readonly embeddingRequests: Record<ModelPool, number> = { ordinary: 0, retrieval: 0 };
  private readonly states = new WeakMap<WorkerPermit, PermitState>();
  private readonly context = new AsyncLocalStorage<PermitState | undefined>();
  private readonly waiters = new Set<() => void>();
  private readonly foregroundWaiters = new Set<() => void>();
  private readonly listeners = new Set<(resources: readonly string[]) => void>();
  private readonly groups = new Set<ReservationGroup>();
  private readonly observers = new Set<WorkerObserver>();
  private closing = false;
  private closed?: Promise<void>;
  private resolveClosed?: () => void;

  constructor(options: WorkerConcurrencyOptions = {}, env: Readonly<Record<string, string | undefined>> = process.env) {
    this.limits = resolveWorkerConcurrencyOptions(options, env);
  }
  availableJobs(foreground = false): number {
    // Older interactive work can also occupy the reserved slot. One live turn
    // can still enter when none is running and every ordinary slot is full.
    const extra = foreground && this.foregroundActiveJobs === 0 &&
      this.activeJobs === this.limits.maxActiveJobs ? 1 : 0;
    return Math.max(0, this.limits.maxActiveJobs + extra - this.activeJobs);
  }
  observe(observer: WorkerObserver): () => void {
    this.observers.add(observer);
    this.observeConcurrency();
    return () => { this.observers.delete(observer); };
  }
  hasActivePermit(): boolean {
    const state = this.context.getStore();
    return state !== undefined && !state.released;
  }
  hasActiveWorkerPermit(): boolean {
    const state = this.context.getStore();
    return state !== undefined && !state.released && state.logicalJobs > 0;
  }
  /** Only a new router business boundary may discard a completed foreground
   * request's inherited ALS. Released worker permits remain fenced, including
   * their late callbacks; an active foreground reservation is never discarded. */
  runNewForegroundTask<T>(operation: () => T): T {
    const state = this.context.getStore();
    return state?.released && state.logicalJobs === 0
      ? this.context.run(undefined, operation)
      : operation();
  }
  close(): Promise<void> {
    if (this.closed) return this.closed;
    this.closing = true;
    this.closed = new Promise<void>(resolve => { this.resolveClosed = resolve; });
    this.notifyReleased();
    return this.closed;
  }
  subscribe(listener: (resources: readonly string[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  snapshot() {
    return {
      activeJobs: this.activeJobs, availableJobs: this.availableJobs(),
      backgroundActiveJobs: this.backgroundActiveJobs, maxBackgroundJobs: this.limits.maxBackgroundJobs,
      interactiveReservedSlots: this.limits.interactiveReservedSlots,
      resources: Object.fromEntries(this.resources),
      providers: Object.fromEntries([...this.providers].map(([key, groups]) => [key, groups.size])),
      scopeKeys: [...this.scopes], embeddingRequests: this.embeddingRequests.ordinary + this.embeddingRequests.retrieval
    };
  }
  tryAcquire(requirements: WorkerRequirements, logicalJobs = 1, shareWith?: WorkerPermit,
    onBlocked?: (resource: string) => void): WorkerPermit | undefined {
    positive(logicalJobs, "logicalJobs");
    return this.acquire(requirements, logicalJobs, shareWith, onBlocked);
  }
  private acquire(input: WorkerRequirements, logicalJobs: number, shareWith?: WorkerPermit,
    onBlocked?: (resource: string) => void, modelPool: ModelPool = "ordinary"): WorkerPermit | undefined {
    const reject = (reason: AdmissionRejectReason, resource?: string): undefined => {
      if (resource) onBlocked?.(resource);
      for (const observer of this.observers) observeWorker(observer, { type: "admission_rejected", reason });
      return undefined;
    };
    if (this.closing) return reject("closing");
    if (!(RESOURCE_CLASSES as readonly string[]).includes(input.resourceClass)) throw new TypeError("Unknown resource class");
    const providerMap = new Map<string, ProviderRequirement>();
    for (const provider of input.providers) {
      if (!provider.key?.trim()) throw new TypeError("Provider key is required");
      const limit = positive(provider.limit, "provider limit");
      const existing = providerMap.get(provider.key);
      const local = provider.local || existing?.local;
      const physicalKey = provider.physicalKey ?? existing?.physicalKey;
      providerMap.set(provider.key, {
        key: provider.key, limit: Math.min(existing?.limit ?? limit, limit),
        ...(local ? { local } : {}), ...(physicalKey ? { physicalKey } : {})
      });
    }
    const providers = [...providerMap.values()].sort((a, b) => a.key.localeCompare(b.key));
    const scopeKeys = [...new Set(input.scopeKeys)];
    if (scopeKeys.some(key => typeof key !== "string" || !key.trim())) throw new TypeError("Scope keys must be nonempty strings");
    const requirements: WorkerRequirements = { resourceClass: input.resourceClass, providers, scopeKeys, embedding: input.embedding === true, queueLane: input.queueLane };
    const parent = shareWith ? this.states.get(shareWith) : undefined;
    if (shareWith && (!parent || parent.released || parent.group.resourceClass !== "embedding" || input.resourceClass !== "embedding"
      || !parent.group.embedding || !input.embedding || JSON.stringify(parent.group.providers) !== JSON.stringify(providers))) return reject("share_invalid");
    if (input.resourceClass === "embedding" && input.embedding &&
      logicalJobs + (parent?.group.logicalJobs ?? 0) > this.limits.embeddingBatchSize) return reject("batch");
    if (logicalJobs > this.availableJobs(input.foreground)) return reject("global", workerCapacityKey("global"));
    // Charge every logical member independently, including shared embedding batches.
    // Missing/unknown lanes do not gain interactive privilege; foreground calls charge zero.
    const backgroundJobs = input.queueLane === "interactive" ? 0 : logicalJobs;
    const foregroundJobs = input.foreground ? logicalJobs : 0;
    if (this.backgroundActiveJobs + backgroundJobs > this.limits.maxBackgroundJobs) return reject("background", workerCapacityKey("background"));
    const extra = input.foreground && (providers.length > 0 || requirements.embedding) ? 1 : 0;
    if ((this.resources.get(input.resourceClass) ?? 0) + logicalJobs > this.limits.resourceLimits[input.resourceClass] + extra) return reject("resource", workerCapacityKey("resource", input.resourceClass));
    const heldScope = scopeKeys.find(key => this.scopes.has(key));
    if (heldScope) return reject("scope", workerCapacityKey("scope", heldScope));
    if (!parent) {
      const embeddingLimit = modelPool === "retrieval" ? this.limits.embeddingRetrievalConcurrency : this.limits.embeddingRequestConcurrency;
      if (requirements.embedding && this.embeddingRequests[modelPool] >= embeddingLimit + extra) return reject("embedding_request", workerCapacityKey("embedding_request"));
      for (const provider of providers) {
        const physicalKey = provider.physicalKey ?? provider.key;
        const active = [...this.providers.get(provider.key) ?? []];
        const localLimits = [...this.providers.get(physicalKey)?.values() ?? []]
          .filter(requirement => requirement.local).map(requirement => requirement.limit);
        if (provider.local) localLimits.push(provider.limit);
        if (localLimits.length > 0) {
          // A local model shares its physical endpoint with both capabilities.
          const physicalGroups = new Set([
            ...this.providers.get(physicalKey)?.keys() ?? [],
            ...this.providers.get(cloudEmbeddingKey(physicalKey))?.keys() ?? []
          ]);
          if (physicalGroups.size >= Math.min(...localLimits)) {
            return reject("provider", workerCapacityKey("provider", physicalKey));
          }
          continue;
        }
        const samePool = active.filter(([group]) => group.modelPool === modelPool);
        if (samePool.length >= Math.min(provider.limit, ...samePool.map(([, requirement]) => requirement.limit)) + extra) {
          return reject("provider", workerCapacityKey("provider", provider.key));
        }
      }
    }
    const group: ReservationGroup = parent?.group ?? { modelPool, providers, embedding: requirements.embedding === true,
      resourceClass: input.resourceClass, members: 0, logicalJobs: 0, activeRequests: 0, serial: new Map() };
    if (!parent) {
      this.groups.add(group);
      for (const provider of providers) {
        const active = this.providers.get(provider.key) ?? new Map<ReservationGroup, ProviderRequirement>();
        active.set(group, provider); this.providers.set(provider.key, active);
      }
      if (group.embedding) this.embeddingRequests[modelPool]++;
    }
    group.members++;
    group.logicalJobs += logicalJobs;
    this.activeJobs += logicalJobs;
    this.backgroundActiveJobs += backgroundJobs;
    this.foregroundActiveJobs += foregroundJobs;
    this.resources.set(input.resourceClass, (this.resources.get(input.resourceClass) ?? 0) + logicalJobs);
    for (const key of scopeKeys) this.scopes.add(key);
    const state: PermitState = { requirements, logicalJobs, released: false, group };
    const permit: WorkerPermit = {
      run: operation => { if (state.released) throw new Error("Worker permit already released"); return this.context.run(state, operation); },
      release: () => {
        if (state.released) return;
        state.released = true;
        group.logicalJobs -= logicalJobs;
        this.activeJobs -= logicalJobs;
        this.backgroundActiveJobs -= backgroundJobs;
        this.foregroundActiveJobs -= foregroundJobs;
        const count = (this.resources.get(input.resourceClass) ?? 0) - logicalJobs;
        if (count) this.resources.set(input.resourceClass, count); else this.resources.delete(input.resourceClass);
        for (const key of scopeKeys) this.scopes.delete(key);
        group.members--;
        const freed = scopeKeys.map(key => workerCapacityKey("scope", key));
        if (logicalJobs > 0) freed.push(workerCapacityKey("global"), workerCapacityKey("resource", input.resourceClass));
        if (backgroundJobs > 0) freed.push(workerCapacityKey("background"));
        this.notifyReleased([...freed, ...this.releaseGroupIfIdle(group)]);
      }
    };
    this.states.set(permit, state);
    this.observeConcurrency();
    return permit;
  }

  private observeConcurrency(): void {
    if (this.observers.size === 0) return;
    const state = {
      activeJobs: this.activeJobs, maxActiveJobs: this.limits.maxActiveJobs,
      backgroundActiveJobs: this.backgroundActiveJobs, maxBackgroundJobs: this.limits.maxBackgroundJobs,
      interactiveReservedSlots: this.limits.interactiveReservedSlots,
      resources: Object.fromEntries(this.resources), resourceLimits: this.limits.resourceLimits,
      providers: [...this.providers].map(([key, groups]) => {
        const local = [...groups.values()].filter(provider => provider.local);
        const limit = local.length ? Math.min(...local.map(provider => provider.limit))
          : this.limits.cloudRetrievalConcurrency + Math.min(this.limits.cloudModelConcurrency,
            ...[...groups].filter(([group]) => group.modelPool === "ordinary").map(([, provider]) => provider.limit));
        return { key, active: groups.size, limit };
      }),
      embeddingRequests: this.embeddingRequests.ordinary + this.embeddingRequests.retrieval,
      embeddingRequestLimit: this.limits.embeddingRequestConcurrency + this.limits.embeddingRetrievalConcurrency
    };
    for (const observer of this.observers) observeWorker(observer, { type: "concurrency", state });
  }

  private releaseGroupIfIdle(group: ReservationGroup): string[] {
    if (group.members || group.activeRequests || !this.groups.delete(group)) return [];
    for (const provider of group.providers) {
      const active = this.providers.get(provider.key)!;
      active.delete(group); if (active.size === 0) this.providers.delete(provider.key);
    }
    if (group.embedding) this.embeddingRequests[group.modelPool]--;
    return [...group.providers.flatMap(provider => [provider.key, ...(provider.physicalKey ? [provider.physicalKey] : [])]
      .map(key => workerCapacityKey("provider", key))),
      ...(group.embedding && group.modelPool === "ordinary" ? [workerCapacityKey("embedding_request")] : [])];
  }

  private notifyReleased(resources: readonly string[] = []): void {
    // Reserve newly freed capacity for foreground requests before notifying ordinary
    // requests or workers that may immediately compete for that same slot.
    for (const admit of this.foregroundWaiters) admit();
    this.observeConcurrency();
    for (const wake of this.waiters) wake();
    this.waiters.clear();
    for (const listener of this.listeners) {
      try { listener(resources); } catch { /* Observers cannot prevent resource release. */ }
    }
    if (this.closing && this.activeJobs === 0 && this.groups.size === 0) this.resolveClosed?.();
  }

  private waitForForegroundPermit(requirements: WorkerRequirements, signal?: AbortSignal): Promise<WorkerPermit> {
    return new Promise((resolve, reject) => {
      const detach = () => {
        const pending = this.foregroundWaiters.delete(admit);
        signal?.removeEventListener("abort", abort);
        return pending;
      };
      const abort = () => {
        detach();
        reject(signal?.reason);
      };
      const admit = () => {
        if (this.closing) {
          detach();
          reject(new Error("Model request admission is closed"));
          return;
        }
        const permit = this.acquire(requirements, 0);
        if (permit) {
          if (detach()) resolve(permit);
          else permit.release();
        }
      };
      this.foregroundWaiters.add(admit);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else admit();
    });
  }

  /** Reserve once per task; serialize internal calls using the shared group, never acquire our own slot twice. */
  async runRequest<T>(
    descriptor: WorkerProviderDescriptor, operation: () => Promise<T>, embedding = false,
    retrievalSignal?: AbortSignal,
    { foreground, admissionSignal }: { foreground?: boolean; admissionSignal?: AbortSignal } = {}
  ): Promise<T> {
    const signal = retrievalSignal && admissionSignal
      ? AbortSignal.any([retrievalSignal, admissionSignal])
      : retrievalSignal ?? admissionSignal;
    signal?.throwIfAborted();
    const state = this.context.getStore();
    if (state) {
      const owned = new Map(state.group.providers.map(provider => [provider.key, provider]));
      if (state.released || descriptor.providers.some(provider => !owned.has(provider.key)) || (embedding && !state.group.embedding)) {
        throw new Error("Model provider request was not admitted by the worker permit");
      }
      const keys = descriptor.providers.map(({ key, physicalKey }) =>
        physicalKey && owned.get(physicalKey)?.local ? physicalKey : key);
      if (embedding) keys.push("embedding-request");
      const previous = [...new Set(keys.map(key => state.group.serial.get(key)).filter(Boolean))];
      const request = Promise.all(previous.map(promise => promise!.catch(() => {}))).then(async () => {
        signal?.throwIfAborted();
        if (state.released) throw new Error("Worker permit released before model request started");
        state.group.activeRequests++;
        try { return await operation(); }
        finally {
          state.group.activeRequests--;
          if (state.group.members === 0) {
            this.notifyReleased(this.releaseGroupIfIdle(state.group));
          }
        }
      });
      const settled = request.then(() => {}, () => {});
      for (const key of keys) state.group.serial.set(key, settled);
      try { return await request; }
      finally { for (const key of keys) if (state.group.serial.get(key) === settled) state.group.serial.delete(key); }
    }
    // Foreground operations share provider/request caps but consume no background job slots.
    const providers = retrievalSignal && !descriptor.local
      ? descriptor.providers.map(provider => ({ ...provider, limit: this.limits.cloudRetrievalConcurrency }))
      : descriptor.providers;
    // Interactive retrieval has its own pool. Only ordinary live-turn work
    // needs priority and the extra cloud slot beside background jobs.
    const requirements: WorkerRequirements = {
      resourceClass: embedding ? "embedding" : "summary", providers, scopeKeys: [], embedding,
      foreground: foreground && !retrievalSignal
    };
    if (requirements.foreground) {
      const permit = await this.waitForForegroundPermit(requirements, signal);
      try {
        signal?.throwIfAborted();
        return await permit.run(operation);
      } finally { permit.release(); }
    }
    for (;;) {
      signal?.throwIfAborted();
      if (this.closing) throw new Error("Model request admission is closed");
      const permit = this.acquire(requirements, 0, undefined, undefined, retrievalSignal ? "retrieval" : "ordinary");
      if (permit) {
        try {
          signal?.throwIfAborted();
          return await permit.run(operation);
        } finally { permit.release(); }
      }
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.waiters.delete(wake);
          reject(signal?.reason);
        };
        this.waiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    }
  }
}
