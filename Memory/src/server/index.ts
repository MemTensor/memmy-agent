#!/usr/bin/env node
import { DEFAULT_MEMORY_URL, resolveMemoryConnection, sameHttpOrigin } from "@memmy/agent-source-core/memory-connection";
import { randomBytes } from "node:crypto";
import { mutateMemoryConfig } from "../config/writer.js";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import { createStorageBackend, type StorageBackend } from "../storage/backend.js";
import { loadMemmyConfig } from "../config/index.js";
import { createMemoryLogger, memoryErrorFields } from "../logging/logger.js";
import { MemoryService } from "../service/memory-service.js";
import { closeMemoryHttpServer, createMemoryHttpServer } from "./http.js";
import { loadCloudServiceEnv } from "../cli/load-env.js";
import { requestMemoryServiceRestart } from "./service-restart.js";
import { MEMORY_PROTOCOL_VERSION, MEMORY_SERVICE_VERSION } from "../version.js";
import { SCHEMA_VERSION } from "../storage/schema.js";
import { defaultDatabasePath } from "../storage/db.js";
import { MEMORY_RUNTIME_BUILD_ID } from "../runtime-build.js";
import { listenMemoryStartupHttpServer, type MemoryStartupHttpServer, type MemoryStartupState } from "./startup-http.js";
import { prepareSqliteStorage } from "./storage-startup.js";
import { inspectServiceLockOwner, isProcessAlive, readServiceLock, type ServiceLockVerdict } from "./service-lock-ownership.js";

const logger = createMemoryLogger("server");

export async function main(argv = process.argv.slice(2)): Promise<void> {
    if (argv.includes("--version")) {
        process.stdout.write(`${MEMORY_SERVICE_VERSION}\n`);
        return;
    }
    if (argv.includes("--help") || argv.includes("-h")) {
        process.stdout.write(SERVER_USAGE);
        return;
    }
    loadCloudServiceEnv();
    let shuttingDown = false;
    let stopService: (() => void) | undefined;
    const shutdown = () => {
        shuttingDown = true;
        stopService?.();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    try {
        while (!shuttingDown) {
            const restart = await runMemoryService(argv, {
                shutdown,
                setStopService(stop) {
                    stopService = stop;
                    if (shuttingDown) stop();
                }
            });
            if (!restart) break;
        }
    } finally {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
    }
}

async function runMemoryService(argv: string[], lifecycle: {
    shutdown(): void;
    setStopService(stop: () => void): void;
}): Promise<boolean> {
    const startupStartedAt = Date.now();
    const startupStage = (phase: string): void => logger.info("service.startup_stage", {
        phase,
        elapsedMs: Date.now() - startupStartedAt
    });
    const options = parseServeArgs(argv);
    const { config, path: configPath } = loadMemmyConfig(options.configPath);
    const host = options.host ?? process.env.MEMMY_MEMORY_HOST ?? process.env.MEMORY_SERVICE_HOST ?? "127.0.0.1";
    assertLoopbackBindHost(host);
    const port = options.port ??
        numberEnv("MEMMY_MEMORY_PORT") ??
        numberEnv("MEMORY_SERVICE_PORT") ??
        18960;
    const sqlitePath = options.dbPath ?? config.storage.sqlitePath ?? defaultDatabasePath();
    const serviceHome = resolve(dirname(configPath), "memory-service");
    logger.info("service.starting", {
        serviceVersion: MEMORY_SERVICE_VERSION,
        supportedSchemaVersion: SCHEMA_VERSION,
        buildId: MEMORY_RUNTIME_BUILD_ID,
        host,
        port,
        mode: config.storage.mode,
        storageBackend: config.storage.backend,
        sqlitePath,
        configPath
    });
    const serviceLock = await acquireUserServiceLock({ serviceHome, host, port });
    startupStage("service_lock.acquired");
    let sqliteLock: SqliteServerLock | undefined;
    let backend: StorageBackend | undefined;
    let service: MemoryService | undefined;
    let serviceServer: Server | undefined;
    let startupServer: MemoryStartupHttpServer | undefined;
    let requestShutdown!: () => void;
    let restartRequested = false;
    const startupController = new AbortController();
    const startupState: MemoryStartupState = {
        status: "starting",
        phase: "service_lock.acquired",
        startedAt: startupStartedAt,
        targetSchemaVersion: SCHEMA_VERSION
    };
    let settleShutdown!: () => void;
    const shutdownRequested = new Promise<void>((resolveShutdown) => {
        settleShutdown = resolveShutdown;
    });
    requestShutdown = () => {
        startupController.abort(new Error("Memory startup was cancelled"));
        settleShutdown();
    };
    lifecycle.setStopService(requestShutdown);

    try {
        const listenOrigin = `http://${host === "::1" ? "[::1]" : host}:${port}`;
        const credential = listenerCredential(configPath, listenOrigin);
        sqliteLock = config.storage.backend === "openmem-cloud-rest"
            ? undefined
            : acquireSqliteServerLock({ sqlitePath, host, port });
        startupStage("sqlite_lock.acquired");
        startupState.phase = "http.listening";
        startupStage("http.listening");
        startupServer = await listenMemoryStartupHttpServer({
            host,
            port,
            mode: config.storage.mode,
            storageBackend: config.storage.backend,
            localServiceToken: credential.token,
            state: () => startupState,
            onShutdownRequested: lifecycle.shutdown
        });
        const { url } = startupServer;
        startupStage("http.ready");
        if (credential.initializeFrom) {
            await initializeListenerConfig(configPath, url, credential.token, credential.initializeFrom);
        }
        if (config.storage.backend === "sqlite") {
            config.storage.endpoint = url;
            config.storage.token = credential.token;
        }
        const runtimeIdentity = {
            pid: process.pid,
            endpoint: url,
            serviceVersion: MEMORY_SERVICE_VERSION,
            buildId: MEMORY_RUNTIME_BUILD_ID,
            supportedSchemaVersion: SCHEMA_VERSION,
            protocolVersion: MEMORY_PROTOCOL_VERSION,
            configPath,
            sqlitePath,
            startedAt: new Date(startupStartedAt).toISOString()
        };
        // Preserve the last observed phase for a Desktop that reopens while HTTP is unresponsive.
        const recordPhase = (phase: string) => writeRuntimeState(serviceHome, {
            ...runtimeIdentity, status: startupState.status, startupPhase: phase
        });
        recordPhase(config.storage.backend === "openmem-cloud-rest" ? startupState.phase : "storage.preparing");

        if (config.storage.backend !== "openmem-cloud-rest") {
            startupState.phase = "storage.preparing";
            startupStage("storage.preparing");
            try {
                await prepareSqliteStorage({
                    sqlitePath,
                    signal: startupController.signal,
                    onStage: (stage) => {
                        startupState.phase = stage.phase;
                        startupState.currentSchemaVersion = stage.currentSchemaVersion ?? startupState.currentSchemaVersion;
                        if ((stage.currentSchemaVersion ?? 0) > 0 && (stage.currentSchemaVersion ?? SCHEMA_VERSION) < SCHEMA_VERSION) {
                            startupState.status = "upgrading";
                        }
                        if (startupState.status === "upgrading" && stage.phase === "migration.starting") {
                            try { recordPhase(stage.phase); }
                            catch (error) { logger.warn("runtime_state.phase_write_failed", memoryErrorFields(error)); }
                        }
                    }
                });
            } catch (error) {
                if (startupController.signal.aborted) return false;
                startupState.status = "failed";
                startupState.phase = "storage.failed";
                startupState.error = error instanceof Error ? error.message : String(error);
                // The startup HTTP server closes immediately on failure. Deliver the cause to its supervising Desktop.
                if (process.connected && process.send) {
                    process.send({ type: "memmy-memory:startup-failed", error: startupState.error }, () => {});
                }
                throw error;
            }
        }

        startupState.phase = "storage.opening";
        startupStage("storage.opening");
        backend = createStorageBackend({
            mode: config.storage.mode,
            backend: config.storage.backend,
            sqlitePath,
            endpoint: config.storage.endpoint,
            token: config.storage.token,
            skipMigrations: config.storage.backend !== "openmem-cloud-rest"
        });
        startupStage("storage.ready");
        startupStage("service.constructing");
        service = new MemoryService({
            backend,
            startupSignal: startupController.signal,
            mode: config.storage.mode,
            configPath,
            config
        });
        startupStage("service.ready");
        service.setViewerEndpoint(url);
        serviceServer = createMemoryHttpServer({
            service,
            timeZone: config.timeZone,
            onShutdownRequested: lifecycle.shutdown,
            onRestartRequested: () => requestMemoryServiceRestart({
                restartLocal: () => {
                    restartRequested = true;
                    requestShutdown();
                }
            }),
            auth: { localServiceToken: credential.token },
            configPath,
            startAgentSourceAutomation: true
        });
        startupServer.activate(serviceServer);
        startupState.phase = "ready";
        service.startPanelWarmup();
        writeRuntimeState(serviceHome, { ...runtimeIdentity, status: "ready" });

        logger.info("service.listening", {
            url,
            mode: config.storage.mode,
            storageBackend: config.storage.backend
        });
        await shutdownRequested;
    } finally {
        // The HTTP listener closes before the locks are released. Refresh runtime.json
        // first so hasMatchingRuntimeState can protect this shutdown window even
        // after the service has been running for hours.
        markRuntimeStateStopping(serviceHome);
        await startupServer?.close();
        if (serviceServer) await closeMemoryHttpServer(serviceServer);
        if (service) {
            await service.stop();
        }
        backend?.close();
        removeRuntimeState(serviceHome);
        sqliteLock?.release();
        serviceLock.release();
    }
    return restartRequested;
}

const SERVER_USAGE = `Usage: memmy-memory [options]

Start the local Memory HTTP service.

Options:
  --config <path>       Configuration file (default: ~/.memmy/config.yaml)
  --db <path>           SQLite database path
  --sqlite-path <path>  Alias for --db
  --host <host>         Loopback listen address (default: 127.0.0.1)
  --port <port>         Listen port (default: 18960)
  -h, --help            Show this help message
  --version             Show the service version
`;

export interface SqliteServerLock {
    path: string;
    release(): void;
}

export async function acquireUserServiceLock(input: {
    serviceHome: string;
    host: string;
    port: number;
}): Promise<SqliteServerLock> {
    const serviceHome = resolve(input.serviceHome);
    mkdirSync(serviceHome, { recursive: true });
    const lockPath = join(serviceHome, "service.lock");
    const payload = {
        pid: process.pid,
        host: input.host,
        port: input.port,
        serviceHome,
        serviceVersion: MEMORY_SERVICE_VERSION,
        protocolVersion: MEMORY_PROTOCOL_VERSION,
        startedAt: new Date().toISOString()
    };
    let lastVerdict: ServiceLockVerdict | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            return createLockFile(lockPath, payload);
        } catch (error) {
            if (!isNodeError(error) || error.code !== "EEXIST") throw error;
            lastVerdict = await inspectServiceLockOwner({
                lockPath,
                serviceHome,
                expectedProtocolVersion: MEMORY_PROTOCOL_VERSION
            });
            const verdict = lastVerdict;
            if (verdict.reason === "incompatible-protocol") {
                throw new Error(
                    `Memory service${verdict.endpoint ? ` at ${verdict.endpoint}` : ""} ` +
                    `runs protocol ${String(verdict.observedProtocolVersion)}, ` +
                    `expected ${MEMORY_PROTOCOL_VERSION}. Stop that service before starting another Memory server. Lock: ${lockPath}`
                );
            }
            if (verdict.ownership === "ours") {
                throw new Error(
                    `Memory service is already served by pid ${verdict.pid}` +
                    `${verdict.endpoint ? ` at ${verdict.endpoint}` : ""} (${verdict.reason}). ` +
                    `Stop that process before starting another Memory server. Lock: ${lockPath}`
                );
            }
            // The lock was replaced while the probe awaited: never unlink a new owner's lock.
            if (verdict.reason === "lock-replaced") continue;
            // Best-effort content recheck by path, not by inode: a replacement
            // between this read and unlink is still a narrow race, but renaming
            // the lock away would make service.lock vanish and let a third
            // concurrent starter acquire it.
            if (readServiceLock(lockPath).raw !== verdict.lockRaw) continue;
            try {
                unlinkSync(lockPath);
            } catch (unlinkError) {
                if (!isNodeError(unlinkError) || unlinkError.code !== "ENOENT") throw unlinkError;
            }
        }
    }
    throw new Error(
        `failed to acquire Memory service lock: ${lockPath}` +
        `${lastVerdict ? ` (${lastVerdict.reason})` : ""}`
    );
}

export function acquireSqliteServerLock(input: {
    sqlitePath?: string;
    host: string;
    port: number;
}): SqliteServerLock | undefined {
    if (!input.sqlitePath) return undefined;
    const sqlitePath = resolve(input.sqlitePath);
    const lockPath = `${sqlitePath}.server.lock`;
    mkdirSync(dirname(lockPath), { recursive: true });
    return acquireLockFile(lockPath, {
        pid: process.pid,
        host: input.host,
        port: input.port,
        sqlitePath,
        startedAt: new Date().toISOString()
    });
}

function createLockFile(lockPath: string, payload: Record<string, unknown>): SqliteServerLock {
    const fd = openSync(lockPath, "wx");
    try {
        writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    } catch (error) {
        closeSync(fd);
        try {
            unlinkSync(lockPath);
        } catch {
            // Best effort: a leftover 0-byte lock is handled on the next startup.
        }
        throw error;
    }
    closeSync(fd);
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        process.off("exit", release);
        try {
            unlinkSync(lockPath);
        } catch {
            // Stale lock cleanup is handled on the next startup.
        }
    };
    process.once("exit", release);
    return { path: lockPath, release };
}

function acquireLockFile(lockPath: string, payload: Record<string, unknown>): SqliteServerLock {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            return createLockFile(lockPath, payload);
        } catch (error) {
            if (!isNodeError(error) || error.code !== "EEXIST") {
                throw error;
            }
            const existing = readServerLock(lockPath);
            if (!existing || !isProcessAlive(existing.pid)) {
                try {
                    unlinkSync(lockPath);
                } catch (unlinkError) {
                    if (!isNodeError(unlinkError) || unlinkError.code !== "ENOENT") {
                        throw unlinkError;
                    }
                }
                continue;
            }
            throw new Error(
                `Memory service is already served by pid ${existing.pid}` +
                `${existing.host && existing.port ? ` at ${existing.host}:${existing.port}` : ""}. ` +
                `Stop that process before starting another Memory server. Lock: ${lockPath}`
            );
        }
    }
    throw new Error(`failed to acquire Memory sqlite server lock: ${lockPath}`);
}

function writeRuntimeState(serviceHome: string, state: Record<string, unknown>): void {
    mkdirSync(serviceHome, { recursive: true });
    const path = join(serviceHome, "runtime.json");
    const temporaryPath = `${path}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, path);
}

/**
 * Mark the shutdown window in runtime.json without losing any identity field:
 * Desktop validates pid / configPath / sqlitePath / endpoint / serviceVersion /
 * protocolVersion from this file. A fresh mtime plus a matching pid is the signal
 * hasMatchingRuntimeState uses to keep a shutting-down owner's lock.
 */
export function markRuntimeStateStopping(serviceHome: string): void {
    const path = join(serviceHome, "runtime.json");
    try {
        const state = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
        if (state.pid !== process.pid) return;
        writeRuntimeState(serviceHome, { ...state, status: "stopping" });
    } catch (error) {
        logger.warn("runtime_state.stopping_write_failed", { path, ...memoryErrorFields(error) });
    }
}

function removeRuntimeState(serviceHome: string): void {
    const path = join(serviceHome, "runtime.json");
    try {
        const state = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown };
        if (state.pid === process.pid) unlinkSync(path);
    } catch (error) {
        if (!isNodeError(error) || error.code !== "ENOENT") {
            logger.warn("runtime_state.remove_failed", { path, ...memoryErrorFields(error) });
        }
    }
}

function readServerLock(lockPath: string): { pid?: unknown; host?: unknown; port?: unknown } | undefined {
    try {
        return JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown; host?: unknown; port?: unknown };
    } catch {
        return undefined;
    }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
    return error instanceof Error && "code" in error;
}

function parseServeArgs(argv: string[]): {
    configPath?: string;
    dbPath?: string;
    host?: string;
    port?: number;
} {
    const result: {
        configPath?: string;
        dbPath?: string;
        host?: string;
        port?: number;
    } = {};

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === "--config") {
            result.configPath = valueAfter(argv, index, arg);
            index += 1;
        } else if (arg?.startsWith("--config=")) {
            result.configPath = arg.slice("--config=".length);
        } else if (arg === "--db" || arg === "--sqlite-path") {
            result.dbPath = valueAfter(argv, index, arg);
            index += 1;
        } else if (arg?.startsWith("--db=")) {
            result.dbPath = arg.slice("--db=".length);
        } else if (arg?.startsWith("--sqlite-path=")) {
            result.dbPath = arg.slice("--sqlite-path=".length);
        } else if (arg === "--host") {
            result.host = valueAfter(argv, index, arg);
            index += 1;
        } else if (arg?.startsWith("--host=")) {
            result.host = arg.slice("--host=".length);
        } else if (arg === "--port") {
            result.port = parsePort(valueAfter(argv, index, arg));
            index += 1;
        } else if (arg?.startsWith("--port=")) {
            result.port = parsePort(arg.slice("--port=".length));
        }
    }

    return result;
}

function valueAfter(argv: string[], index: number, option: string): string {
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
        throw new Error(`${option} requires a value`);
    }
    return value;
}

function parsePort(value: string): number {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`invalid port: ${value}`);
    }
    return port;
}

function numberEnv(name: string): number | undefined {
    const value = process.env[name];
    if (!value) return undefined;
    return parsePort(value);
}

export function assertLoopbackBindHost(host: string): void {
    if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
        throw new Error(`Memory service must listen on a loopback address, received: ${host}`);
    }
}

function listenerCredential(configPath: string, listenOrigin: string): { token: string; initializeFrom?: string } {
    const { config } = loadMemmyConfig(configPath, {});
    const { storage } = config;
    const fileOrigin = storage.endpoint ?? DEFAULT_MEMORY_URL;
    const { token } = resolveMemoryConnection(fileOrigin, storage.token, process.env, listenOrigin);
    // A shell override for B must neither reuse nor rewrite A's saved connection.
    if (token) return { token };
    if (storage.token || process.env.MEMMY_MEMORY_TOKEN?.trim() || process.env.MEMORY_SERVICE_TOKEN?.trim()) {
        throw new Error("Memory requires a credential for the listen endpoint; the configured token belongs to another origin");
    }
    if (storage.mode !== "local" || storage.backend !== "sqlite") {
        throw new Error("Memory service requires a configured storage token for non-local storage");
    }
    return { token: randomBytes(32).toString("hex"), initializeFrom: fileOrigin };
}

export async function initializeListenerConfig(configPath: string, endpoint: string, token: string, expectedOrigin: string): Promise<void> {
    await mutateMemoryConfig(configPath, (root) => {
        const memmyMemory = mutableRecord(root.memmyMemory);
        const storage = mutableRecord(memmyMemory.storage);
        // Check the effective on-disk connection under the writer lock. Legacy
        // configs may use top-level fields or environment substitutions.
        const saved = loadMemmyConfig(configPath, {}).config.storage;
        if (saved.token || !sameHttpOrigin(saved.endpoint ?? DEFAULT_MEMORY_URL, expectedOrigin)) {
            throw new Error("Memory connection changed while starting");
        }
        storage.token = token;
        storage.endpoint = endpoint;
        memmyMemory.storage = storage;
        root.memmyMemory = memmyMemory;
    });
}

function mutableRecord(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? { ...(value as Record<string, unknown>) }
        : {};
}

export function isDirectRun(argvPath = process.argv[1], modulePath = fileURLToPath(import.meta.url)): boolean {
    return argvPath !== undefined && realpathOrSelf(argvPath) === realpathOrSelf(modulePath);
}

function realpathOrSelf(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return path;
    }
}

if (isDirectRun()) {
    main().catch((error) => {
        logger.error("service.fatal", memoryErrorFields(error));
        process.exitCode = 1;
    });
}
