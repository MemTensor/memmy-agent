import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * A lock file is written before the HTTP listener binds, so a lock younger than
 * this is never treated as stale, even when the health probe fails.
 */
export const SERVICE_LOCK_MIN_AGE_MS = 2_000;
export const SERVICE_LOCK_PROBE_TIMEOUT_MS = 1_000;
export const SERVICE_LOCK_REPROBE_DELAY_MS = 250;
export const SERVICE_LOCK_REPROBE_ATTEMPTS = 2;
/** runtime.json is removed on shutdown; an old one is a crash remnant, not proof of a live owner. */
export const SERVICE_RUNTIME_STATE_MAX_AGE_MS = 3_000;

/** Fully validated shape: parseServiceLockRecord discards any field with the wrong type. */
export interface ServiceLockRecord {
    pid?: number;
    host?: string;
    port?: number;
    serviceHome?: string;
    serviceVersion?: string;
    protocolVersion?: number;
    startedAt?: string;
}

export type ServiceLockOwnership = "ours" | "other" | "gone";
export type ServiceLockReason =
    | "missing-lock"
    | "dead-pid"
    | "live-service"
    | "incompatible-protocol"
    | "runtime-state"
    | "startup-window"
    | "lock-replaced"
    | "pid-reused"
    | "unresponsive-owner"
    | "unprobeable";

export interface ServiceLockVerdict {
    ownership: ServiceLockOwnership;
    reason: ServiceLockReason;
    /** Exact file contents observed during inspection, for compare-before-unlink. */
    lockRaw?: string;
    pid?: number;
    endpoint?: string;
    observedProtocolVersion?: unknown;
}

export interface ServiceLockInspection {
    lockPath: string;
    expectedProtocolVersion: number;
    /** Directory containing runtime.json, used to detect the shutdown window. */
    serviceHome?: string;
    /** Absolute epoch deadline; probe timeouts and reprobe sleeps are capped by the remaining budget. */
    deadlineMs?: number;
    request?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
}

export type ServiceLockProbeResult =
    | { status: "ours" }
    | { status: "incompatible"; protocolVersion: number }
    | { status: "foreign" }
    | { status: "timeout" }
    | { status: "unreachable" };

/** State of the lock file relative to the exact contents we started inspecting. */
export type ServiceLockFileState = "same" | "missing" | "replaced";

/** Type guard at the process boundary: EPERM means the process exists but belongs
 * to another user; ESRCH means it is gone. */
export function isProcessAlive(pid: unknown): boolean {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return isNodeError(error) && error.code === "EPERM";
    }
}

/** Bracket IPv6 literals so `::1` produces a valid authority instead of `http://::1:18960`.
 * The lock file is untrusted input: probe only loopback hosts on valid ports,
 * matching loopbackEndpoint in the runtime installer. */
export function serviceLockEndpoint(host?: string, port?: number): string | undefined {
    if (!host || port === undefined || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) return undefined;
    const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `http://${authority}:${port}`;
}

function optionalInteger(value: unknown): number | undefined {
    return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The lock file is untrusted on-disk JSON, so validate it once instead of casting to a shape. */
export function parseServiceLockRecord(raw: string): ServiceLockRecord | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const source = parsed as Record<string, unknown>;
    return {
        pid: optionalInteger(source.pid),
        host: optionalString(source.host),
        port: optionalInteger(source.port),
        serviceHome: optionalString(source.serviceHome),
        serviceVersion: optionalString(source.serviceVersion),
        protocolVersion: optionalInteger(source.protocolVersion),
        startedAt: optionalString(source.startedAt)
    };
}

export function readServiceLock(lockPath: string): { raw?: string; record?: ServiceLockRecord } {
    try {
        const raw = readFileSync(lockPath, "utf8");
        return { raw, record: parseServiceLockRecord(raw) };
    } catch {
        return {};
    }
}

/** Re-check after every await: the owner may have released or replaced the lock
 * while a health probe was in flight. */
export function classifyLockFile(lockPath: string, lockRaw: string | undefined): ServiceLockFileState {
    const { raw } = readServiceLock(lockPath);
    if (raw === undefined) return "missing";
    return raw === lockRaw ? "same" : "replaced";
}

export function serviceLockAgeMs(lockPath: string): number | undefined {
    try {
        return Math.max(0, Date.now() - statSync(lockPath).mtimeMs);
    } catch {
        return undefined;
    }
}

export async function probeServiceLockOwner(
    endpoint: string,
    expectedProtocolVersion: number,
    request: typeof fetch = fetch,
    timeoutMs: number = SERVICE_LOCK_PROBE_TIMEOUT_MS
): Promise<ServiceLockProbeResult> {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
        const response = await request(`${endpoint}/api/v1/health`, { signal });
        if (!response.ok) return { status: "unreachable" };
        const health = await response.json() as unknown;
        if (typeof health !== "object" || health === null || Array.isArray(health)) return { status: "foreign" };
        const protocolVersion = (health as Record<string, unknown>).protocolVersion;
        // An unrelated (or older) web service can answer on the same port. Only a
        // numeric protocolVersion proves the responder is a Memory build.
        if (typeof protocolVersion !== "number") return { status: "foreign" };
        if (protocolVersion === expectedProtocolVersion) return { status: "ours" };
        // A responding service with a different protocol version is another
        // Memory build, never a stale lock. Callers must fail, not delete.
        return { status: "incompatible", protocolVersion };
    } catch (error) {
        // A blocked event loop is not evidence of a stale lock: timeouts are
        // kept separate from ECONNREFUSED so callers never delete a live owner.
        if (signal.aborted || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) {
            return { status: "timeout" };
        }
        return { status: "unreachable" };
    }
}

/**
 * The HTTP server closes before the locks are released during shutdown, and the
 * runtime state file is removed only afterwards. A recent matching runtime.json
 * therefore proves the lock owner is still our service even when health is down.
 */
export function hasMatchingRuntimeState(serviceHome: string | undefined, pid: number): boolean {
    if (!serviceHome) return false;
    const statePath = join(serviceHome, "runtime.json");
    try {
        const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
        // mtime can be a fraction of a millisecond in the future on some filesystems.
        const age = Math.max(0, Date.now() - statSync(statePath).mtimeMs);
        return state.pid === pid && age < SERVICE_RUNTIME_STATE_MAX_AGE_MS;
    } catch {
        return false;
    }
}

/**
 * Classify a service.lock owner as ours / other / gone without ever treating a
 * single failed probe as proof that the lock may be deleted:
 * - ours: keep the lock (live service, startup window, shutdown window, unverifiable);
 * - other: only "pid-reused" is deletable, after two negative probes, a minimum
 *   lock age and an unchanged lock file; "incompatible-protocol" and
 *   "lock-replaced" are never deletable;
 * - gone: no owner recorded, or the pid no longer exists.
 */
export async function inspectServiceLockOwner(input: ServiceLockInspection): Promise<ServiceLockVerdict> {
    const { lockPath, expectedProtocolVersion } = input;
    const request = input.request ?? fetch;
    const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms)));
    const { raw: lockRaw, record } = readServiceLock(lockPath);
    if (!record) {
        // A missing file is stale. A present but unparsable one may be a lock
        // whose "wx" create completed before its JSON payload was written.
        if (lockRaw !== undefined) {
            const age = serviceLockAgeMs(lockPath);
            if (age !== undefined && age < SERVICE_LOCK_MIN_AGE_MS) {
                return { lockRaw, ownership: "ours", reason: "startup-window" };
            }
        }
        return { ownership: "gone", reason: "missing-lock", lockRaw };
    }
    const pid = record.pid !== undefined && record.pid > 0 ? record.pid : undefined;
    const base = { lockRaw, pid };
    if (!pid || !isProcessAlive(pid)) return { ...base, ownership: "gone", reason: "dead-pid" };
    // Legacy locks without host/port cannot be verified. Keep them (old behaviour)
    // rather than deleting a possibly valid lock.
    const endpoint = serviceLockEndpoint(record.host, record.port);
    // The lock records the protocol version of its owner. A mismatch means a
    // different Memory build owns the storage; fail loudly instead of probing
    // (or worse, deleting) that live service's lock.
    if (record.protocolVersion !== undefined && record.protocolVersion !== expectedProtocolVersion) {
        return { ...base, ownership: "other", reason: "incompatible-protocol", endpoint, observedProtocolVersion: record.protocolVersion };
    }
    if (!endpoint) return { ...base, ownership: "ours", reason: "unprobeable" };
    const remainingMs = (): number | undefined =>
        input.deadlineMs === undefined ? undefined : Math.max(0, input.deadlineMs - Date.now());
    const unresponsive = (): ServiceLockVerdict =>
        ({ ...base, ownership: "ours", reason: "unresponsive-owner", endpoint });
    // undefined means the budget ran out before the probe could start. Never
    // turn an exhausted budget into "pid-reused".
    const probe = async (): Promise<ServiceLockProbeResult | undefined> => {
        const remaining = remainingMs();
        if (remaining === 0) return undefined;
        const timeoutMs = remaining === undefined
            ? SERVICE_LOCK_PROBE_TIMEOUT_MS
            : Math.min(SERVICE_LOCK_PROBE_TIMEOUT_MS, remaining);
        return probeServiceLockOwner(endpoint, expectedProtocolVersion, request, timeoutMs);
    };
    // The lock can be released or replaced while a probe (up to 1 s) is in flight.
    // Check its exact contents after every await before interpreting any result.
    const fileChanged = (): ServiceLockVerdict | undefined => {
        const state = classifyLockFile(lockPath, lockRaw);
        if (state === "missing") return { ...base, ownership: "gone", reason: "missing-lock", endpoint };
        if (state === "replaced") return { ...base, ownership: "other", reason: "lock-replaced", endpoint };
        return undefined;
    };

    const first = await probe();
    const changedAfterFirst = fileChanged();
    if (changedAfterFirst) return changedAfterFirst;
    if (!first) return unresponsive();
    if (first.status === "ours") return { ...base, ownership: "ours", reason: "live-service", endpoint };
    if (first.status === "incompatible") {
        return { ...base, ownership: "other", reason: "incompatible-protocol", endpoint, observedProtocolVersion: first.protocolVersion };
    }
    if (first.status === "foreign") return { ...base, ownership: "ours", reason: "unprobeable", endpoint };
    // A slow or blocked owner is still an owner; stop probing instead of risking deletion.
    if (first.status === "timeout") return unresponsive();
    // Health is down. While the owner is shutting down its HTTP server but still
    // owns the storage, runtime.json still names the same pid: keep waiting.
    if (hasMatchingRuntimeState(input.serviceHome, pid)) {
        return { ...base, ownership: "ours", reason: "runtime-state", endpoint };
    }
    for (let attempt = 0; attempt < SERVICE_LOCK_REPROBE_ATTEMPTS; attempt += 1) {
        const remaining = remainingMs();
        if (remaining === 0) return unresponsive();
        await sleep(remaining === undefined
            ? SERVICE_LOCK_REPROBE_DELAY_MS
            : Math.min(SERVICE_LOCK_REPROBE_DELAY_MS, remaining));
        const changedAfterSleep = fileChanged();
        if (changedAfterSleep) return changedAfterSleep;
        const again = await probe();
        const changedAfterReprobe = fileChanged();
        if (changedAfterReprobe) return changedAfterReprobe;
        if (!again) return unresponsive();
        if (again.status === "ours") return { ...base, ownership: "ours", reason: "live-service", endpoint };
        if (again.status === "incompatible") {
            return { ...base, ownership: "other", reason: "incompatible-protocol", endpoint, observedProtocolVersion: again.protocolVersion };
        }
        if (again.status === "foreign") return { ...base, ownership: "ours", reason: "unprobeable", endpoint };
        if (again.status === "timeout") return unresponsive();
        const age = serviceLockAgeMs(lockPath);
        if (age === undefined) {
            const changedAfterStat = fileChanged();
            if (changedAfterStat) return changedAfterStat;
        }
        if (age === undefined || age < SERVICE_LOCK_MIN_AGE_MS) {
            return { ...base, ownership: "ours", reason: "startup-window", endpoint };
        }
    }
    return { ...base, ownership: "other", reason: "pid-reused", endpoint };
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
    return error instanceof Error && "code" in error;
}
