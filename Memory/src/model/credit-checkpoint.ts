import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isRecord } from "../utils/json.js";

interface CheckpointStore {
  recovery?: unknown;
  read: (key: string) => unknown;
  save: (key: string, value: unknown) => void;
  remove: (key: string) => void;
}

// A rejected output will be deleted. Keep only the original billing references across
// eviction, retry and restart. A missing reference must never turn recovery into a paid call.
export function recoveryReferences(steps: unknown, workMemory = false) {
  const calls: Record<string, string> = {};
  let extraction: string | undefined;
  for (const [key, result] of Object.entries(isRecord(steps) ? steps : {})) {
    if (!/^[a-f0-9]{64}_\d+$/.test(key) || !isRecord(result) || typeof result.callId !== "string" ||
        !/^call_[a-f0-9]{32}$/.test(result.callId)) continue;
    calls[key] = result.callId;
    // Work memory always starts with extraction. The server independently checks the old template and QA.
    if (workMemory && Array.isArray(result.choices)) extraction ??= result.callId;
  }
  return { calls, extraction };
}

function recoveryForStep(recovery: unknown, key: string, operation?: string) {
  if (recovery === undefined) return undefined;
  const refs = isRecord(recovery) ? recovery : {};
  const exact = isRecord(refs.calls) ? refs.calls[key] : undefined;
  if (typeof exact === "string") return { callId: exact, stage: "exact" };
  const stage = operation === "capture.work_memory_extract" ? "extract"
    : operation === "capture.work_memory_merge" ? "merge"
    : operation === "embedding.query" ? "query" : undefined;
  return { callId: stage && typeof refs.extraction === "string" ? refs.extraction : undefined, stage };
}

interface Steps {
  store: CheckpointStore;
  occurrences: Map<string, number>;
  outputs: WeakMap<object, string>;
  rejected: WeakMap<Error, string>;
  replayed: WeakSet<object>;
  responseKey?: string;
  activity: { saved: boolean };
}
const current = new AsyncLocalStorage<Steps>();

/** Old versions could persist a rejected output even on the last remaining attempt. */
export class InvalidCachedOutputError extends Error {}

/** Keep the original error and only evict a rejected response if it actually failed the job.
 * A successful fallback, repair or later credit pause still needs the exact earlier call sequence. */
export async function withCreditCheckpoints<T>(store: CheckpointStore, run: () => Promise<T>): Promise<T> {
  const steps: Steps = {
    store, occurrences: new Map(), outputs: new WeakMap(), rejected: new WeakMap(),
    replayed: new WeakSet(), activity: { saved: false }
  };
  try {
    return await current.run(steps, run);
  } catch (error) {
    const key = error instanceof Error && steps.rejected.get(error);
    if (key) {
      store.remove(key);
      // A replay alone must not exhaust the retry budget. Removal guarantees progress.
      if (!steps.activity.saved) throw new InvalidCachedOutputError(error.message, { cause: error });
    }
    throw error;
  }
}

/** Scope this to model calls and parsing only, never to storage or other downstream work.
 * Parallel calls have independent response keys. A repair supersedes the rejected candidate. */
export async function trackModelOutput<T>(run: () => Promise<T>): Promise<T> {
  const parent = current.getStore();
  if (!parent) return run();
  const call: Steps = { ...parent, responseKey: undefined };
  try {
    const result = await current.run(call, run);
    if (call.responseKey && result && typeof result === "object") {
      call.outputs.set(result, call.responseKey);
    }
    return result;
  } catch (error) {
    if (call.responseKey && error instanceof Error) call.rejected.set(error, call.responseKey);
    throw error;
  }
}

export function rejectModelOutput(output: object, error: unknown): never {
  const steps = current.getStore();
  const key = steps?.outputs.get(output);
  if (steps && key && error instanceof Error) steps.rejected.set(error, key);
  throw error;
}

export function validateModelOutput<T>(output: object, validate: () => T): T {
  try {
    const result = validate();
    const steps = current.getStore();
    const key = steps?.outputs.get(output);
    if (steps && key && result && typeof result === "object") steps.outputs.set(result, key);
    return result;
  } catch (error) {
    rejectModelOutput(output, error);
  }
}

/** Accounting is a local side effect. A sink failure does not invalidate a paid response. */
export function recordFreshUsage(response: unknown, record: () => void): void {
  const steps = current.getStore();
  if (response && typeof response === "object" && steps?.replayed.has(response)) return;
  try {
    record();
  } catch (error) {
    if (steps) steps.responseKey = undefined;
    throw error;
  }
}

export function creditCheckpoint(operation: string | undefined, body: unknown) {
  const steps = current.getStore();
  if (!steps) return undefined;
  const identity = body && typeof body === "object" && !Array.isArray(body) ? { ...body } as Record<string, unknown> : body;
  if (identity && typeof identity === "object" && !Array.isArray(identity)) {
    for (const field of ["model", "callId", "resumeToken"]) delete (identity as Record<string, unknown>)[field];
  }
  const hash = createHash("sha256").update(JSON.stringify([operation, identity])).digest("hex");
  const occurrence = steps.occurrences.get(hash) ?? 0;
  steps.occurrences.set(hash, occurrence + 1);
  const key = `${hash}_${occurrence}`;
  steps.responseKey = undefined;
  return {
    recovery: recoveryForStep(steps.store.recovery, key, operation),
    read() {
      const value = steps.store.read(key);
      if (value !== undefined) {
        steps.responseKey = key;
        if (value && typeof value === "object") steps.replayed.add(value);
      }
      return value;
    },
    save(value: unknown) {
      steps.store.save(key, value);
      steps.activity.saved = true;
      steps.responseKey = key;
    }
  };
}

export async function accountHasCredits(config: { endpoint?: string; apiKey?: string; extraHeaders?: Record<string, string> }): Promise<boolean> {
  if (!config.endpoint) return false;
  const url = new URL(config.endpoint);
  if (!/\/agentExternal(?:\/v1)?\/?$/.test(url.pathname)) return false;
  url.pathname = url.pathname.replace(/\/agentExternal(?:\/v1)?\/?$/, "/credits/v1/summary");
  url.search = ""; url.hash = "";
  try {
    const response = await fetch(url, { headers: { ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}), ...config.extraHeaders }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return false;
    const body = await response.json() as { code?: unknown; data?: { account?: { spendable?: unknown } } };
    const value = body.data?.account?.spendable;
    return body.code === 0 && typeof value === "string" && /^\d+(?:\.\d{1,2})?$/.test(value) && Number(value) > 0;
  } catch { return false; }
}
