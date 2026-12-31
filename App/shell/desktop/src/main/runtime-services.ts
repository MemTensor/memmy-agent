import type { DesktopMemoryStartupState } from "@memmy/desktop-interface";
import { MemoryCredentialRejectedError, MemoryStartup } from "./memory-startup.js";
import { probeMemoryAuthentication } from "./memory-auth.js";
import { bindScreenCaptureIpc, type ScreenCaptureHandler } from './desktop-screen-capture.js';
import { bindComputerUseWindowCaptureIpc } from './computer-use-window-capture.js';
import { bindComputerUseOnboardingIpc, type ComputerUseOnboarding } from './computer-use-onboarding.js';
import { mutateRuntimeConfig } from "@memmy/migrations";
import type { EmbeddedExecutorEventSink } from './embedded-browser-driver.js';
import { resolveMemoryConnection, sameHttpOrigin } from "@memmy/local-api-contracts";
import { PERSONAL_TOOLS_READY, PERSONAL_TOOLS_SYNC, PERSONAL_TOOLS_APPLIED, type PersonalToolConfig } from "@memmy/local-api-contracts";
import { BROWSER_PROFILE_CLEAR_REQUEST, BROWSER_ACCESS_RESULT, BROWSER_DOWNLOAD_RESULT, BROWSER_CAPABILITY_RESULT, EMBEDDED_BROWSER_EVENT, EMBEDDED_BROWSER_RESULT, NATIVE_APP_ACCESS_RESULT,
  isBrowserAccessRequest, isBrowserDownloadRequest, isBrowserCapabilityRequest, isBrowserProfileClearResult, isComputerUseSurfaceAction, isComputerUseSurfaceMessage, isNativeAppAccessRequest, type AgentGatewayStartupIssue,
  type BrowserCapabilityRequest,
  type NativeAppAccessRequest, type NativeAppAccessDecision,
  isEmbeddedBrowserRequest, isEmbeddedBrowserCancel, type EmbeddedBrowserRequest,
  type ComputerUseSurfaceAction, type ComputerUseSurfaceMessage } from "@memmy/local-api-contracts";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import YAML from "yaml";
import { createRotatingWriter, type RotatingWriter } from "./rotating-log-file.js";
import type { LogLevel } from "./log-level.js";
import { compareVersionSegments } from "./version-compare.js";

const LOCAL_HOST = "127.0.0.1";
const DEFAULT_MEMORY_URL = "http://127.0.0.1:18960";
const SUPPORTED_MEMORY_PROTOCOL_VERSION = 1;
const DEFAULT_AGENT_GATEWAY_HEALTH_PORT = 18970;
const DEFAULT_AGENT_WEBSOCKET_PORT = 18980;
const STARTUP_TIMEOUT_MS = 30_000;
// MCP discovery is serial: HTTP probe (3s), discovery (15s), failed cleanup (2s).
// Keep the bootstrap deadline outside that work instead of killing a healthy child at 30s.
const MCP_SERVER_STARTUP_BUDGET_MS = 20_000;
const MEMORY_STARTUP_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 250;
const HTTP_TIMEOUT_MS = 1_000;
const STOP_MANAGED_CHILD_GRACE_MS = 1_000;
const MEMORY_STOP_COMMAND_TIMEOUT_MS = 10_000;
const MEMORY_RESTART_STOP_TIMEOUT_MS = 10_000;
const PROCESS_QUERY_TIMEOUT_MS = 10_000;
const MEMORY_SERVER_ENTRY_SUFFIX = "/dist/src/server/index.js";
// Elapsed-time columns and lock timestamps are second-granular on some systems.
const STALE_LOCK_TOLERANCE_MS = 5_000;

type RuntimeEnv = Record<string, string | undefined>;
type ConfigRecord = Record<string, unknown>;

export interface ManagedRuntimeServices {
  memory: {
    baseUrl: string;
    token: string;
    databasePath: string;
    configPath: string;
    ready: Promise<void>;
    startup?: MemoryStartup;
  };
  agentGateway: {
    baseUrl: string;
    bootstrapSecret: string;
    configPath: string;
    workspace: string;
    startupIssue?: AgentGatewayStartupIssue;
  };
  /** Waits for a usable Agent gateway, or a repairable configuration issue. */
  startAgentGateway(): Promise<AgentGatewayStartupIssue | null>;
  /** Health-checked readiness, including recovery after a failed first start. */
  agentGatewayReady?: Promise<void>;
  /** Read live ownership after startup/recovery; never exposed in renderer bootstrap. */
  isAgentGatewayExternal(): boolean;
  /** Starts browser preparation once, independently of the first window. */
  startBrowserPreparation(): PackagedBrowserPreparation | null;
  syncPersonalTools(): Promise<void>;
  restartMemory(): Promise<void>;
  sendComputerUseSurfaceAction(action: ComputerUseSurfaceAction): boolean;
  clearBrowserData(): Promise<void>;
  close(options?: { stopMemory?: boolean }): Promise<void>;
  terminateSync(options?: { stopMemory?: boolean }): void;
}

export interface StartPackagedRuntimeServicesOptions {
  appPath: string;
  appDatabaseFile: string;
  resourcesPath: string;
  logDirectory: string;
  logLevel: LogLevel;
}

export interface StartManagedRuntimeServicesOptions extends StartPackagedRuntimeServicesOptions {
  readPersonalTools?: () => PersonalToolConfig[];
  onMemoryStartup?: (state: DesktopMemoryStartupState) => void;
  /** Privacy-safe progress for startup diagnostics; never contains runtime paths or config values. */
  onStartupStage?: (stage: "migration-start" | "migration-ready" | "config-ready" | "data-ready" | "skills-ready" | "gateway-start" | "gateway-recovery" | "gateway-settled", elapsedMs: number) => void;
  /** Publish lifecycle handles before the caller starts/waits for the Agent. Defaults to false. */
  deferAgentGatewayStartup?: boolean;
  /** Let the first window load before preparing Playwright's browser. Defaults to false. */
  deferBrowserPreparation?: boolean;
  captureScreen?: ScreenCaptureHandler;
  captureComputerUseWindow?: (target: string, width: number, height: number, options: { pid?: number }) => Promise<string | null>;
  computerUseOnboarding?: ComputerUseOnboarding;
  onComputerUseSurface?: (message: ComputerUseSurfaceMessage, sendAction: (action: ComputerUseSurfaceAction) => void) => void;
  onComputerUseSurfaceStop?: () => void;
  handleEmbeddedBrowserRequest?: (request: EmbeddedBrowserRequest,
    isCurrentChild: () => boolean, emitEvent: EmbeddedExecutorEventSink) => Promise<unknown>;
  approveBrowserAccess?: (origin: string, url: string) => Promise<'allow-once' | 'allow-always' | 'deny'>;
  approveBrowserCapability?: (request: BrowserCapabilityRequest) => Promise<boolean>;
  approveNativeAppAccess?: (request: NativeAppAccessRequest) => Promise<NativeAppAccessDecision>;
  chooseBrowserDownload?: (name: string, url: string) => Promise<string | null>;
  runtimeEntries?: RuntimeEntryPaths;
  runtimeExecutable?: string;
  platform?: NodeJS.Platform;
  /** Runs after migrations/config preparation and before any managed child starts. */
  beforeStartServices?: (input: { databasePath: string; configPath: string }) => Promise<void>;
  /** Unpacked Memory runtime shipped as an offline Desktop resource. */
  offlineMemoryRuntimeDirectory?: string;
}

export type PackagedRuntimeServices = ManagedRuntimeServices;

export interface PreparePackagedRuntimeConfigOptions {
  env?: RuntimeEnv;
  secretFactory?: () => string;
  fillMissingAgentSecret?: boolean;
  writeConfig?: boolean;
  ensureDirectories?: boolean;
}

export interface RuntimeEntryPaths {
  memoryEntry: string;
  agentEntry: string;
}

export interface PackagedRuntimeConfig {
  configPath: string;
  appDatabaseFile?: string;
  agentWorkspace: string;
  memoryDatabasePath: string;
  memoryBaseUrl: string;
  /** An override for another origin can be probed, but cannot take over this installation. */
  externalMemoryOrigin?: boolean;
  memoryToken: string;
  memoryListenHost: string;
  memoryListenPort: number;
  agentGatewayBaseUrl: string;
  agentGatewayHealthHost: string;
  agentGatewayHealthPort: number;
  agentGatewayBootstrapSecret: string;
}

export interface ManagedChild {
  name: string;
  process: ChildProcess;
  stdoutTail: string[];
  stderrTail: string[];
  exitDescription: string | null;
  startupError?: string;
  logWriter: RotatingWriter | null;
  persistOnDesktopExit?: boolean;
}

export interface PackagedBrowserPreparation {
  completion: Promise<boolean>;
  stop(): void;
}

interface ServiceLogOptions {
  logFilePath: string;
  logLevel: LogLevel;
  ipc?: boolean;
  executablePath?: string;
  persistOnDesktopExit?: boolean;
}

const DAEMON_LOG_MAX_SIZE = 5 * 1024 * 1024;

const DAEMON_LOG_MAX_FILES = 5;
const AGENT_GATEWAY_RESTART_DELAYS_MS = [250, 1_000, 2_000, 5_000, 10_000] as const;
const AGENT_GATEWAY_STABLE_MS = 30_000;
const DESKTOP_MANAGED_MEMORY_ENV = "MEMMY_DESKTOP_MANAGED_MEMORY";
const MEMORY_RESTART_IPC_TYPE = "memmy-memory:restart";
const DESKTOP_MANAGED_GATEWAY_ENV = "MEMMY_DESKTOP_MANAGED_GATEWAY";
const BROWSER_PREPARATION_ATTEMPT_ID_ENV = "MEMMY_BROWSER_PREPARATION_ATTEMPT_ID";
const MANAGED_RESTART_IPC_TYPE = "memmy-agent:restart";
const MIGRATIONS_READY_CONFIG_ENV = "MEMMY_MIGRATIONS_READY_CONFIG";
const MIGRATIONS_READY_WORKSPACE_ENV = "MEMMY_MIGRATIONS_READY_WORKSPACE";
const MIGRATIONS_READY_SESSION_DAG_ENV = "MEMMY_MIGRATIONS_READY_SESSION_DAG";
const MIGRATIONS_READY_APP_DATABASE_ENV = "MEMMY_MIGRATIONS_READY_APP_DATABASE";
const APP_DATABASE_ENV = "MEMMY_APP_DATABASE";

function sessionDagMigrationTarget(
  agentWorkspace: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = env.MEMMY_AGENT_SESSION_DAG_DIR;
  return resolve(
    override && override.trim()
      ? override
      : join(dirname(agentWorkspace), "session-dag")
  );
}

interface DesktopManagedRestartNotice {
  type: typeof MANAGED_RESTART_IPC_TYPE;
  channel: string;
  chatId: string;
  startedAt: string;
  metadata: Record<string, unknown>;
}

type HttpProbeResult = "ready" | "starting" | "unreachable" | "unexpected";

export interface MemoryServerLock {
  pid: number;
  host?: string;
  port?: number;
  sqlitePath?: string;
  startedAt?: number;
}

export async function startManagedRuntimeServices(
  options: StartManagedRuntimeServicesOptions
): Promise<ManagedRuntimeServices> {
  const startupStartedAt = Date.now();
  const reportStartupStage = (stage: Parameters<NonNullable<StartManagedRuntimeServicesOptions["onStartupStage"]>>[0]): void => {
    try { options.onStartupStage?.(stage, Date.now() - startupStartedAt); }
    catch { /* Diagnostics cannot interrupt startup. */ }
  };
  const entries = resolveRuntimeEntryPaths(options);
  const migrationTargets = await resolvePackagedRuntimeMigrationTargets();
  const memmyConfigPreexisting = existsSync(migrationTargets.configPath);
  reportStartupStage("migration-start");
  await runPackagedMigrationCommand({
    agentEntry: entries.agentEntry,
    configPath: migrationTargets.configPath,
    agentWorkspace: migrationTargets.agentWorkspace,
    appDatabaseFile: options.appDatabaseFile,
    logDirectory: options.logDirectory,
    logLevel: options.logLevel,
    runtimeExecutable: options.runtimeExecutable
  });
  reportStartupStage("migration-ready");
  const runtimeConfig = await preparePackagedRuntimeConfig();
  reportStartupStage("config-ready");
  runtimeConfig.appDatabaseFile = options.appDatabaseFile;
  await options.beforeStartServices?.({
    databasePath: options.appDatabaseFile,
    configPath: runtimeConfig.configPath
  });
  reportStartupStage("data-ready");
  const browserPreparationAttemptId = randomUUID();
  const children: ManagedChild[] = [];
  const gatewaySupervisor = new AgentGatewaySupervisor(
    entries,
    runtimeConfig,
    children,
    options,
    {},
    browserPreparationAttemptId
  );
  let memoryRestart: Promise<void> | null = null;
  const memoryStartup = new MemoryStartup(runtimeConfig.externalMemoryOrigin ? undefined : options.onMemoryStartup);
  let browserPreparation: PackagedBrowserPreparation | null = null;
  let closing = false;
  let stopMemoryOnClose = false;
  const agentGateway: ManagedRuntimeServices["agentGateway"] = {
    baseUrl: runtimeConfig.agentGatewayBaseUrl,
    bootstrapSecret: runtimeConfig.agentGatewayBootstrapSecret,
    configPath: runtimeConfig.configPath,
    workspace: runtimeConfig.agentWorkspace
  };

  function startBrowserPreparation(): PackagedBrowserPreparation | null {
    if (closing) return null;
    browserPreparation ??= startPackagedBrowserPreparation(
      entries,
      runtimeConfig,
      options,
      spawn,
      browserPreparationAttemptId
    );
    return browserPreparation;
  }

  function stopBrowserPreparation(): void {
    browserPreparation?.stop();
  }

  const startAgentGateway = createAgentGatewayStarter(gatewaySupervisor, agentGateway, {
    isClosing: () => closing,
    onStart: () => reportStartupStage("gateway-start"),
    onRecovery: () => reportStartupStage("gateway-recovery"),
    onSettled: () => reportStartupStage("gateway-settled")
  });

  async function restartMemoryRuntime(): Promise<void> {
    if (closing) throw new Error("Memmy is shutting down");
    const retry = memoryStartup.state.status === "failed" && !runtimeConfig.externalMemoryOrigin;
    memoryRestart ??= memoryStartup.run(() => retry
      ? ensureMemoryService(entries, runtimeConfig, children, options, true, requestMemoryRestart, () => closing, memoryStartup)
      : restartManagedMemoryService(entries, runtimeConfig, children, options, requestMemoryRestart, memoryStartup)
    ).finally(() => { memoryRestart = null; });
    await memoryRestart;
  }
  function requestMemoryRestart(): void {
    void restartMemoryRuntime().catch((error) => {
      console.warn(`Memory service restart request failed: ${errorMessage(error)}`);
    });
  }

  try {
    await syncBundledAgentSkills({
      agentEntry: entries.agentEntry,
      agentWorkspace: runtimeConfig.agentWorkspace
    });
    reportStartupStage("skills-ready");
    if (!options.deferBrowserPreparation) startBrowserPreparation();
    const memoryReady = memoryStartup.run(() => ensureMemoryService(
      entries,
      runtimeConfig,
      children,
      options,
      memmyConfigPreexisting,
      requestMemoryRestart,
      () => closing,
      memoryStartup
    ));
    void memoryReady
      .catch((error) => {
        console.warn(`Memory service unavailable during desktop startup: ${errorMessage(error)}`);
      })
      .finally(() => {
        // Closing can race the asynchronous installer/health wait. If a
        // detached child is materialized after the first cleanup pass, run
        // the same policy once more when startup settles.
        if (closing) {
          void stopManagedChildrenForDesktopExit(children, stopMemoryOnClose).catch((error) => {
            console.warn(`Memory child cleanup after startup close failed: ${errorMessage(error)}`);
          });
        }
      });
    // dev-start has already stopped the previous owner. If a service manager
    // raced us, do not continue with a healthy but unrelated Memory build.
    if (options.runtimeEntries && !options.offlineMemoryRuntimeDirectory &&
        process.env.MEMMY_DEV_REQUIRE_FRESH_MEMORY === "1" && !runtimeConfig.externalMemoryOrigin) {
      await verifyDevelopmentMemory(memoryReady, entries.memoryEntry, runtimeConfig, children);
    }
    if (!options.deferAgentGatewayStartup) await startAgentGateway();

    return {
      memory: {
        baseUrl: runtimeConfig.memoryBaseUrl,
        token: runtimeConfig.memoryToken,
        databasePath: runtimeConfig.memoryDatabasePath,
        configPath: runtimeConfig.configPath,
        startup: runtimeConfig.externalMemoryOrigin ? undefined : memoryStartup,
        ready: memoryReady
      },
      agentGateway,
      agentGatewayReady: gatewaySupervisor.ready,
      startAgentGateway,
      syncPersonalTools: () => gatewaySupervisor.syncPersonalTools(),
      isAgentGatewayExternal: () => gatewaySupervisor.ownership === "external",
      startBrowserPreparation,
      async restartMemory() {
        await restartMemoryRuntime();
      },
      sendComputerUseSurfaceAction(action) {
        return gatewaySupervisor.sendSurfaceAction(action);
      },
      async clearBrowserData() {
        await gatewaySupervisor.clearBrowserData();
      },
      async close(closeOptions = {}) {
        closing = true;
        memoryStartup.close();
        stopMemoryOnClose = closeOptions.stopMemory === true;
        stopBrowserPreparation();
        await memoryRestart?.catch(() => undefined);
        await gatewaySupervisor.close();
        if (closeOptions.stopMemory && options.offlineMemoryRuntimeDirectory) {
          try {
            await runBundledMemoryCli(
              options.offlineMemoryRuntimeDirectory,
              runtimeConfig,
              options,
              ["stop", "--home", dirname(runtimeConfig.configPath)],
              MEMORY_STOP_COMMAND_TIMEOUT_MS
            );
          } catch (error) {
            // A failed service-manager command must not prevent cleanup of a
            // Desktop-owned child or turn an intentional quit into a
            // rejected close promise.
            console.warn(`Failed to stop bundled Memory during Desktop close: ${errorMessage(error)}`);
          }
        }
        await stopManagedChildrenForDesktopExit(children, closeOptions.stopMemory === true);
      },
      terminateSync(terminateOptions = {}) {
        closing = true;
        memoryStartup.close();
        stopMemoryOnClose = terminateOptions.stopMemory === true;
        stopBrowserPreparation();
        if (terminateOptions.stopMemory && options.offlineMemoryRuntimeDirectory) {
          runBundledMemoryCliSync(
            options.offlineMemoryRuntimeDirectory,
            runtimeConfig,
            options,
            ["stop", "--home", dirname(runtimeConfig.configPath)]
          );
        }
        gatewaySupervisor.terminateSync();
        terminateManagedChildrenForDesktopExit(children, terminateOptions.stopMemory === true);
      }
    };
  } catch (error) {
    closing = true;
    memoryStartup.close();
    stopMemoryOnClose = true;
    stopBrowserPreparation();
    await gatewaySupervisor.close();
    await stopManagedChildren(children);
    throw error;
  }
}

export async function verifyDevelopmentMemory(
  ready: Promise<void>,
  entry: string,
  config: Pick<PackagedRuntimeConfig, "configPath" | "memoryBaseUrl">,
  children: ManagedChild[]
): Promise<void> {
  await ready;
  const child = children.find(item => item.name === "memory")?.process;
  if (!child?.pid || child.spawnargs[1] !== entry || child.exitCode !== null || child.signalCode !== null) {
    throw new Error("[dev-start] Expected a fresh Memory child from this checkout. Check for a restarted background service.");
  }
  const file = join(dirname(config.configPath), "memory-service", "runtime.json");
  const state: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isRecord(state) || state.pid !== child.pid || state.status !== "ready" ||
      typeof state.endpoint !== "string" || !sameHttpOrigin(state.endpoint, config.memoryBaseUrl)) {
    throw new Error("[dev-start] Running Memory does not match the development process. Check the Memory listener and retry.");
  }
  console.info(`[dev-start] Verified Memory pid ${child.pid} from ${entry}`);
}

export async function startPackagedRuntimeServices(
  options: StartPackagedRuntimeServicesOptions
): Promise<PackagedRuntimeServices> {
  return startManagedRuntimeServices(options);
}

export async function preparePackagedRuntimeConfig(
  options: PreparePackagedRuntimeConfigOptions = {}
): Promise<PackagedRuntimeConfig> {
  const env = options.env ?? process.env;
  const testPortBase = env.MEMMY_TEST_PROFILE_ROOT ? Number(env.MEMMY_TEST_PORT_BASE) : null;
  if (testPortBase !== null && (!Number.isInteger(testPortBase) || testPortBase < 30000 || testPortBase > 59997)) {
    throw new Error('Invalid isolated test profile port base');
  }
  const shouldWriteConfig = options.writeConfig ?? true;
  const shouldEnsureDirectories = options.ensureDirectories ?? true;
  const shouldFillMissingAgentSecret = options.fillMissingAgentSecret ?? true;
  const memmyHome = resolvePath(env.MEMMY_HOME ?? "~/.memmy");
  const configPath = resolvePath(env.MEMMY_CONFIG ?? join(memmyHome, "config.yaml"));
  const secretFactory = options.secretFactory ?? createPersistentSecret;
  const defaultWorkspace = join(memmyHome, "workspace");
  const applyRuntimeDefaults = (config: ConfigRecord): ConfigRecord => {
    // Existing configs are handled once by the runtime-config migration.
    if (!existsSync(configPath)) {
      config.tools = {
        mcpServers: {
          memmy_computer_use: {
            type: "stdio",
            command: "open-computer-use",
            args: ["mcp"]
          }
        }
      };
    }
    const memmyMemory = ensureRecord(config, "memmyMemory");
    const storage = ensureRecord(memmyMemory, "storage");
    const channels = ensureRecord(config, "channels");
    const websocket = ensureRecord(channels, "websocket");
    const gateway = ensureRecord(config, "gateway");
    const heartbeat = ensureRecord(gateway, "heartbeat");
    const agents = ensureRecord(config, "agents");
    const defaults = ensureRecord(agents, "defaults");
    if (!Object.prototype.hasOwnProperty.call(config, "fileMemory")) {
      config.fileMemory = { enabled: false };
    } else if (
      isRecord(config.fileMemory) &&
      !Object.prototype.hasOwnProperty.call(config.fileMemory, "enabled")
    ) {
      config.fileMemory.enabled = false;
    }
    const agentWorkspace = resolvePath(
      env.MEMMY_AGENT_WORKSPACE ?? stringValue(defaults.workspace) ?? defaultWorkspace
    );
    const memoryDatabasePath = resolvePath(
      env.MEMMY_MEMORY_DB ??
        env.MEMORY_SERVICE_DB ??
        stringValue(storage.sqlitePath) ??
        join(memmyHome, "memory-service", "memory.sqlite")
    );
    setMissing(storage, "mode", "local");
    setMissing(storage, "backend", "sqlite");
    setMissing(storage, "sqlitePath", memoryDatabasePath);
    const legacyEndpoint = stringValue(memmyMemory.endpoint);
    setMissing(storage, "endpoint", legacyEndpoint ?? DEFAULT_MEMORY_URL);
    const fileEndpoint = stringValue(storage.endpoint) ?? DEFAULT_MEMORY_URL;
    const legacyToken = stringValue(memmyMemory.token);
    if (legacyToken && (!legacyEndpoint || sameHttpOrigin(fileEndpoint, legacyEndpoint))) {
      setMissing(storage, "token", legacyToken);
    }
    const connection = resolveMemoryConnection(fileEndpoint, stringValue(storage.token), env);
    const memoryUrl = parseHttpUrl(connection.endpoint, "Memory endpoint");
    // The unified scan API requires a local principal. Persist the credential
    // before starting either client or server so legacy tokenless installations
    // and Hooks reading the shared config use the same token on the next start.
    // Remote services and explicit credentials remain owned by their operator.
    if (shouldWriteConfig && storage.mode === "local" && storage.backend === "sqlite"
      && ["127.0.0.1", "localhost", "::1"].includes(listenHostFromUrl(memoryUrl))
      && sameHttpOrigin(connection.endpoint, fileEndpoint) && !connection.token) {
      storage.token = secretFactory();
    }
    setMissing(websocket, "host", LOCAL_HOST);
    setMissing(websocket, "port", DEFAULT_AGENT_WEBSOCKET_PORT);
    if (shouldFillMissingAgentSecret && !stringValue(websocket.tokenIssueSecret) && !stringValue(websocket.token)) {
      websocket.tokenIssueSecret = secretFactory();
    }
    setMissing(websocket, "tokenTtlS", 86_400);
    setMissing(websocket, "websocketRequiresToken", true);
    setMissing(websocket, "allowFrom", ["*"]);
    websocket.enabled = true;
    setMissing(gateway, "host", LOCAL_HOST);
    setMissing(gateway, "port", DEFAULT_AGENT_GATEWAY_HEALTH_PORT);
    setMissing(heartbeat, "enabled", false);
    setMissing(defaults, "workspace", agentWorkspace);
    if (testPortBase !== null) {
      // A test instance must never discover or join the user's local services.
      storage.sqlitePath = memoryDatabasePath;
      storage.endpoint = `http://${LOCAL_HOST}:${testPortBase}`;
      websocket.host = LOCAL_HOST;
      websocket.port = testPortBase + 2;
      gateway.host = LOCAL_HOST;
      gateway.port = testPortBase + 1;
      defaults.workspace = agentWorkspace;
    }
    return config;
  };
  const config = shouldWriteConfig
    ? (await mutateRuntimeConfig(configPath, applyRuntimeDefaults)).value
    : applyRuntimeDefaults(await readConfig(configPath));
  const storage = ensureRecord(ensureRecord(config, "memmyMemory"), "storage");
  const websocket = ensureRecord(ensureRecord(config, "channels"), "websocket");
  const gateway = ensureRecord(config, "gateway");
  const defaults = ensureRecord(ensureRecord(config, "agents"), "defaults");
  const agentWorkspace = resolvePath(
    env.MEMMY_AGENT_WORKSPACE ?? stringValue(defaults.workspace) ?? defaultWorkspace
  );
  const memoryDatabasePath = resolvePath(
    env.MEMMY_MEMORY_DB ??
      env.MEMORY_SERVICE_DB ??
      stringValue(storage.sqlitePath) ??
      join(memmyHome, "memory-service", "memory.sqlite")
  );
  if (shouldEnsureDirectories) {
    await Promise.all([
      mkdir(agentWorkspace, { recursive: true }),
      mkdir(dirname(memoryDatabasePath), { recursive: true })
    ]);
  }

  const fileEndpoint = stringValue(storage.endpoint) ?? DEFAULT_MEMORY_URL;
  const connection = resolveMemoryConnection(fileEndpoint, stringValue(storage.token), env);
  const memoryUrl = parseHttpUrl(connection.endpoint, "Memory endpoint");
  const agentWebsocketHost = stringValue(websocket.host) ?? LOCAL_HOST;
  const agentWebsocketPort = numberValue(websocket.port) ?? DEFAULT_AGENT_WEBSOCKET_PORT;
  const gatewayHealthHost = stringValue(gateway.host) ?? LOCAL_HOST;
  const gatewayHealthPort = numberValue(gateway.port) ?? DEFAULT_AGENT_GATEWAY_HEALTH_PORT;
  const agentGatewayBootstrapSecret = stringValue(websocket.tokenIssueSecret) ?? stringValue(websocket.token) ?? "";

  return {
    configPath,
    agentWorkspace,
    memoryDatabasePath,
    memoryBaseUrl: normalizeBaseUrl(memoryUrl),
    externalMemoryOrigin: !sameHttpOrigin(connection.endpoint, fileEndpoint),
    memoryToken: connection.token ?? "",
    memoryListenHost: listenHostFromUrl(memoryUrl),
    memoryListenPort: listenPortFromUrl(memoryUrl),
    agentGatewayBaseUrl: `http://${clientHost(agentWebsocketHost)}:${agentWebsocketPort}`,
    agentGatewayHealthHost: gatewayHealthHost,
    agentGatewayHealthPort: gatewayHealthPort,
    agentGatewayBootstrapSecret
  };
}

export async function resolvePackagedRuntimeMigrationTargets(
  env: RuntimeEnv = process.env
): Promise<{ configPath: string; agentWorkspace?: string }> {
  const memmyHome = resolvePath(env.MEMMY_HOME ?? "~/.memmy");
  const configPath = resolvePath(env.MEMMY_CONFIG ?? join(memmyHome, "config.yaml"));
  const explicitWorkspace = stringValue(env.MEMMY_AGENT_WORKSPACE);
  if (!explicitWorkspace) return { configPath };
  const agentWorkspace = resolvePath(explicitWorkspace);
  await mkdir(agentWorkspace, { recursive: true });
  return { configPath, agentWorkspace: await realpath(agentWorkspace) };
}

export async function runPackagedMigrationCommand(options: {
  agentEntry: string;
  configPath: string;
  agentWorkspace?: string;
  appDatabaseFile: string;
  logDirectory: string;
  logLevel: LogLevel;
  runtimeExecutable?: string;
  spawnProcess?: typeof spawn;
  timeoutMs?: number;
}): Promise<void> {
  const logWriter = createRotatingWriter({
    filePath: join(options.logDirectory, "migration.log"),
    maxSize: DAEMON_LOG_MAX_SIZE,
    maxFiles: DAEMON_LOG_MAX_FILES
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    NODE_ENV: process.env.NODE_ENV ?? "production",
    MEMMY_LOG_LEVEL: options.logLevel
  };
  delete env[MIGRATIONS_READY_CONFIG_ENV];
  delete env[MIGRATIONS_READY_WORKSPACE_ENV];
  delete env[MIGRATIONS_READY_SESSION_DAG_ENV];
  delete env[MIGRATIONS_READY_APP_DATABASE_ENV];

  let child: ChildProcess;
  try {
    const migrationArgs = [
      options.agentEntry,
      "migrate",
      "--config",
      options.configPath,
      ...(options.agentWorkspace ? ["--workspace", options.agentWorkspace] : []),
      "--app-database",
      options.appDatabaseFile
    ];
    child = (options.spawnProcess ?? spawn)(
      options.runtimeExecutable ?? process.execPath,
      migrationArgs,
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        shell: false
      }
    );
  } catch (error) {
    logWriter.close();
    throw new Error(`Migration command failed to start: ${String(error)}`);
  }

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => logWriter.write(String(chunk)));
  child.stderr?.on("data", (chunk) => logWriter.write(String(chunk)));

  try {
    await new Promise<void>((resolveCommand, rejectCommand) => {
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) rejectCommand(error);
        else resolveCommand();
      };
      const timeout = setTimeout(() => {
        terminateProcessTreeSync(child);
        finish(new Error(`Migration command timed out after ${options.timeoutMs ?? STARTUP_TIMEOUT_MS}ms`));
      }, options.timeoutMs ?? STARTUP_TIMEOUT_MS);
      timeout.unref?.();
      child.once("error", (error) => finish(
        new Error(`Migration command failed: ${error.message}`)
      ));
      child.once("close", (code, signal) => {
        if (code === 0) {
          finish();
          return;
        }
        finish(new Error(
          `Migration command exited with ${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`}`
        ));
      });
    });
  } finally {
    logWriter.close();
  }
}

export async function resolveAgentGatewayRuntimeConfig(): Promise<{
  baseUrl: string;
  bootstrapSecret: string;
}> {
  const runtimeConfig = await preparePackagedRuntimeConfig({
    ensureDirectories: false,
    fillMissingAgentSecret: false,
    secretFactory: () => "",
    writeConfig: false
  });
  return {
    baseUrl: runtimeConfig.agentGatewayBaseUrl,
    bootstrapSecret: runtimeConfig.agentGatewayBootstrapSecret
  };
}

export async function syncBundledAgentSkills(options: {
  agentEntry: string;
  agentWorkspace: string;
}): Promise<void> {
  const bundledSkillsDirectory = join(dirname(options.agentEntry), "skills");
  const workspaceSkillsDirectory = join(options.agentWorkspace, "skills");

  await copyDirectoryContents(bundledSkillsDirectory, workspaceSkillsDirectory);
}

type DesktopBrowserPreparationState = {
  status: "preparing" | "ready" | "unavailable";
  attemptId: string;
  updatedAt?: string;
  startedAt?: string;
  lastProgressAt?: string;
  progressPercent?: number;
  error?: string;
};

function browserPreparationStatePath(configPath: string): string {
  return join(
    dirname(configPath),
    "mcp",
    "playwright",
    "browser-preparation-state.json"
  );
}

function writeDesktopBrowserPreparationState(
  configPath: string,
  state: Omit<DesktopBrowserPreparationState, "updatedAt">
): void {
  const statePath = browserPreparationStatePath(configPath);
  const temporaryPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(
      temporaryPath,
      `${JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      "utf8"
    );
    renameSync(temporaryPath, statePath);
  } catch {
    // The browser preparation child also publishes state when it starts.
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function readDesktopBrowserPreparationState(
  configPath: string
): DesktopBrowserPreparationState | null {
  try {
    const parsed = JSON.parse(
      readFileSync(browserPreparationStatePath(configPath), "utf8")
    ) as DesktopBrowserPreparationState;
    if (!parsed || typeof parsed !== "object") return null;
    if (!["preparing", "ready", "unavailable"].includes(parsed.status)) return null;
    if (typeof parsed.attemptId !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function preparePackagedBrowser(
  entries: RuntimeEntryPaths,
  runtimeConfig: PackagedRuntimeConfig,
  options: StartManagedRuntimeServicesOptions,
  spawnProcess: typeof spawn = spawn
): Promise<boolean> {
  return startPackagedBrowserPreparation(
    entries,
    runtimeConfig,
    options,
    spawnProcess
  ).completion;
}

export function startPackagedBrowserPreparation(
  entries: RuntimeEntryPaths,
  runtimeConfig: PackagedRuntimeConfig,
  options: StartManagedRuntimeServicesOptions,
  spawnProcess: typeof spawn = spawn,
  attemptId: string = randomUUID()
): PackagedBrowserPreparation {
  const logWriter = createRotatingWriter({
    filePath: join(options.logDirectory, "browser-prepare.log"),
    maxSize: DAEMON_LOG_MAX_SIZE,
    maxFiles: DAEMON_LOG_MAX_FILES
  });
  let resolveCompletion: (ready: boolean) => void = () => undefined;
  const completion = new Promise<boolean>((resolvePrepare) => {
    resolveCompletion = resolvePrepare;
  });
  let child: ChildProcess | null = null;
  let settled = false;
  const finish = (ready: boolean): void => {
    if (settled) return;
    settled = true;
    logWriter.close();
    resolveCompletion(ready);
  };
  const stop = (): void => {
    if (settled) return;
    if (child) terminateProcessTreeSync(child);
    finish(false);
  };
  const preparation = { completion, stop };
  const startedAt = new Date().toISOString();
  writeDesktopBrowserPreparationState(runtimeConfig.configPath, {
    status: "preparing",
    attemptId,
    startedAt,
    lastProgressAt: startedAt,
    progressPercent: 0
  });

  if (!existsSync(entries.agentEntry)) {
    logWriter.write(`Missing browser prepare runtime entry: ${entries.agentEntry}\n`);
    finish(false);
    return preparation;
  }

  try {
    child = spawnProcess(
      options.runtimeExecutable ?? process.execPath,
      [entries.agentEntry, "internal", "browser-prepare"],
      {
        env: {
          ...process.env,
          MEMMY_CONFIG: runtimeConfig.configPath,
          MEMMY_AGENT_DATA_DIR: dirname(runtimeConfig.configPath),
          MEMMY_AGENT_WORKSPACE: runtimeConfig.agentWorkspace,
          [BROWSER_PREPARATION_ATTEMPT_ID_ENV]: attemptId,
          ELECTRON_RUN_AS_NODE: "1",
          NODE_ENV: process.env.NODE_ENV ?? "production"
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        shell: false
      }
    );
  } catch (error) {
    logWriter.write(`Browser prepare failed to start: ${String(error)}\n`);
    writeDesktopBrowserPreparationState(runtimeConfig.configPath, {
      status: "unavailable",
      attemptId,
      error: `Browser prepare failed to start: ${String(error)}`
    });
    finish(false);
    return preparation;
  }
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => logWriter.write(String(chunk)));
  child.stderr?.on("data", (chunk) => logWriter.write(String(chunk)));
  child.once("error", (error) => {
    logWriter.write(`Browser prepare failed: ${error.message}\n`);
    writeDesktopBrowserPreparationState(runtimeConfig.configPath, {
      status: "unavailable",
      attemptId,
      error: `Browser prepare failed: ${error.message}`
    });
    finish(false);
  });
  child.once("exit", (code, signal) => {
    if (code !== 0) {
      logWriter.write(
        `Browser prepare unavailable: ${signal ? `signal ${signal}` : `code ${String(code)}`}\n`
      );
      const state = readDesktopBrowserPreparationState(runtimeConfig.configPath);
      if (state?.attemptId === attemptId && state.status === "preparing") {
        writeDesktopBrowserPreparationState(runtimeConfig.configPath, {
          status: "unavailable",
          attemptId,
          error: `Browser prepare unavailable: ${signal ? `signal ${signal}` : `code ${String(code)}`}`
        });
      }
    }
    finish(code === 0);
  });
  return preparation;
}

async function copyDirectoryContents(sourceDirectory: string, targetDirectory: string): Promise<void> {
  await mkdir(targetDirectory, { recursive: true });

  const entries = await readdir(sourceDirectory, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = join(sourceDirectory, entry.name);
    const targetPath = join(targetDirectory, entry.name);

    if (entry.isDirectory()) {
      await copyDirectoryContents(sourcePath, targetPath);
      continue;
    }

    if (entry.isFile()) {
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, await readFile(sourcePath));
    }
  }
}

export async function ensureMemoryService(
  entries: RuntimeEntryPaths,
  runtimeConfig: PackagedRuntimeConfig,
  children: ManagedChild[],
  options: StartManagedRuntimeServicesOptions,
  memmyConfigPreexisting = true,
  onRestartRequested?: () => void,
  shouldStop?: () => boolean,
  startup = new MemoryStartup()
): Promise<void> {
  if (shouldStop?.()) return;
  if (!runtimeConfig.memoryToken) throw new Error("Memory authentication requires a credential for the selected endpoint");
  const healthUrl = `${runtimeConfig.memoryBaseUrl}/api/v1/health`;
  const healthHeaders = {};
  let probe = await probeMemoryService(healthUrl, healthHeaders, runtimeConfig.externalMemoryOrigin ? undefined : startup);
  if (runtimeConfig.externalMemoryOrigin) {
    if (probe === "starting") await waitForCompatibleMemoryService(healthUrl, healthHeaders, MEMORY_STARTUP_TIMEOUT_MS);
    else if (probe !== "ready") throw new Error(`Overridden Memory endpoint is ${probe}: ${healthUrl}`);
    if (await probeMemoryAuthentication(runtimeConfig.memoryBaseUrl, runtimeConfig.memoryToken) !== "authenticated") {
      throw new Error("Overridden Memory endpoint rejected authentication");
    }
    return;
  }
  if ((options.platform ?? process.platform) === "win32"
    && options.offlineMemoryRuntimeDirectory
    && hasPreviousMemoryRuntimeMarker(runtimeConfig.configPath)
    && await desktopOwnsMemoryInstallation(runtimeConfig.configPath, options.runtimeExecutable)
    && (probe === "ready" || probe === "unreachable")) {
    const lock = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
    if (lock) {
      // A legacy scheduled service may still be migrating its database. Wait
      // before repairing the launcher, because repair ends that scheduled task.
      await adoptMemoryOwner(
        runtimeConfig,
        await memoryVerificationEntry(runtimeConfig, entries),
        lock,
        options.runtimeExecutable,
        startup
      );
      const remainingLock = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
      if (remainingLock && remainingLock.pid !== lock.pid) {
        throw new Error("Memory database ownership changed before launcher repair");
      }
    }
    if (shouldStop?.()) return;
    // Repair before the healthy-service early return; newer Desktop installs
    // deliberately skip OS registration and otherwise leave old .cmd tasks intact.
    try {
      await runBundledMemoryCli(
        options.offlineMemoryRuntimeDirectory,
        runtimeConfig,
        options,
        ["service", "repair-launcher", "--home", dirname(runtimeConfig.configPath)],
        MEMORY_STARTUP_TIMEOUT_MS
      );
    } catch (error) {
      // A readable legacy task may still deny updates to a non-elevated
      // Desktop. Repair is optional; recheck identity and locks below because
      // it may have stopped the old service before registration failed.
      console.warn("Windows Memory launcher repair failed: " + errorMessage(error));
    }
    if (shouldStop?.()) return;
    probe = await probeMemoryService(healthUrl, healthHeaders);
  }
  if (probe === "ready" || (probe === "starting" && !readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath))) {
    const lock = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
    const authentication = await waitForManagedMemory(runtimeConfig, startup, { lock, initialProbe: probe });
    if (!(await stopOlderBundledMemoryRuntime(runtimeConfig, options, shouldStop))) {
      if (authentication === "authenticated") return;
      const lock = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
      await replaceLegacyMemoryOwner(runtimeConfig, await memoryVerificationEntry(runtimeConfig, entries), lock, options.runtimeExecutable);
    }
  }
  if (probe === "incompatible") {
    throw new Error(`Memory protocol at ${healthUrl} is incompatible with Desktop protocol ${SUPPORTED_MEMORY_PROTOCOL_VERSION}; upgrade Desktop or Memory`);
  }
  if (probe === "unexpected") {
    throw new Error(`Memory endpoint is occupied by an unexpected service: ${healthUrl}`);
  }

  if (options.offlineMemoryRuntimeDirectory) {
    const existingLock = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
    if (existingLock) {
      // Never switch the stable pointer while an older service still owns
      // the database. It may be in migrations before its HTTP endpoint is
      // available; let that owner finish before activating a new runtime.
      const existingReady = await adoptMemoryOwner(
        runtimeConfig,
        await memoryVerificationEntry(runtimeConfig, entries),
        existingLock,
        options.runtimeExecutable,
        startup
      );
      if (existingReady && !(await stopOlderBundledMemoryRuntime(runtimeConfig, options, shouldStop))) return;
    }
    if (shouldStop?.()) return;
    await installBundledMemoryRuntime(
      options.offlineMemoryRuntimeDirectory,
      runtimeConfig,
      options,
      memmyConfigPreexisting
    );
    if (shouldStop?.()) return;
    const installed = await readInstalledMemoryRuntime(runtimeConfig.configPath);
    await startManagedMemoryService(
      installed?.entrypoint ?? entries.memoryEntry,
      installed?.runtimeDir ?? options.offlineMemoryRuntimeDirectory,
      installed?.runtimeExecutable,
      runtimeConfig,
      children,
      options,
      onRestartRequested,
      shouldStop,
      startup
    );
    return;
  }

  await startManagedMemoryService(
    entries.memoryEntry,
    undefined,
    undefined,
    runtimeConfig,
    children,
    options,
    onRestartRequested,
    shouldStop,
    startup
  );
}

// Windows can retain an old run-as-node child even after current.json has
// advanced. Reconstruct only the immutable entry created by runtime-installer.
function survivingWindowsMemoryEntry(
  serviceHome: string,
  installedVersion: string,
  installed: ConfigRecord,
  running: ConfigRecord
): string | undefined {
  const version = parseMemoryVersion(running.serviceVersion);
  const target = installed.target;
  if (!version || (target !== "windows-x64" && target !== "windows-arm64")) return undefined;
  const build = running.buildId;
  if (build !== undefined && (typeof build !== "string" || !/^[a-f0-9]{64}$/.test(build))) return undefined;
  const difference = compareVersionSegments(version, installedVersion);
  if (difference > 0) return undefined;
  if (difference === 0 && (build === installed.buildId
    || typeof installed.buildId !== "string" || !/^[a-f0-9]{64}$/.test(installed.buildId))) return undefined;
  return join(serviceHome, "runtime", version, target, build ?? "", "dist/src/server/index.js");
}

/** Replace a Desktop-owned runtime when its version or build changes, after migrations finish. */
async function stopOlderBundledMemoryRuntime(
  runtimeConfig: PackagedRuntimeConfig,
  options: StartManagedRuntimeServicesOptions,
  shouldStop?: () => boolean
): Promise<boolean> {
  if (!options.offlineMemoryRuntimeDirectory || shouldStop?.()) return false;
  const serviceHome = join(dirname(runtimeConfig.configPath), "memory-service");
  let bundled: Record<string, unknown>;
  let installed: Record<string, unknown>;
  let running: Record<string, unknown>;
  try {
    [bundled, installed, running] = await Promise.all([
      readFile(join(options.offlineMemoryRuntimeDirectory, "memory-runtime.json"), "utf8"),
      readFile(join(serviceHome, "current.json"), "utf8"),
      readFile(join(serviceHome, "runtime.json"), "utf8")
    ]).then((values) => values.map((value) => JSON.parse(value) as Record<string, unknown>) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]);
  } catch {
    return false;
  }
  if (!isRecord(bundled) || !isRecord(installed) || !isRecord(running)) return false;
  const bundledVersion = parseMemoryVersion(bundled.version);
  const installedVersion = parseMemoryVersion(installed.version);
  if (!bundledVersion || !installedVersion) return false;
  // Match the installer's character ordering; identical versions require a changed build.
  const difference = compareVersionSegments(bundledVersion, installedVersion);
  const changedBuild = typeof bundled.buildId === "string" && /^[a-f0-9]{64}$/.test(bundled.buildId)
    && bundled.buildId !== installed.buildId;
  const survivor = (options.platform ?? process.platform) === "win32"
    ? survivingWindowsMemoryEntry(serviceHome, installedVersion, installed, running)
    : undefined;
  if (difference < 0 || (difference === 0 && !changedBuild && !survivor)
    || (typeof bundled.schemaVersion === "number" && typeof installed.schemaVersion === "number"
      && bundled.schemaVersion < installed.schemaVersion)
    || (survivor && typeof bundled.schemaVersion === "number" && typeof running.supportedSchemaVersion === "number"
      && bundled.schemaVersion < running.supportedSchemaVersion)
    || bundled.protocolVersion !== SUPPORTED_MEMORY_PROTOCOL_VERSION
    || installed.protocolVersion !== SUPPORTED_MEMORY_PROTOCOL_VERSION) return false;

  // The standalone CLI records its own Node executable. Sharing a home or a
  // compatible HTTP endpoint alone does not give Desktop ownership of it.
  if (typeof installed.runtimeExecutable !== "string"
    || resolve(installed.runtimeExecutable) !== resolve(options.runtimeExecutable ?? process.execPath)
    || typeof installed.runtimeDir !== "string" || typeof installed.entrypoint !== "string") return false;
  const runtimeRelative = relative(join(serviceHome, "runtime"), installed.runtimeDir);
  if (!runtimeRelative || runtimeRelative.startsWith("..") || isAbsolute(runtimeRelative)
    || resolve(installed.entrypoint) !== resolve(installed.runtimeDir, "dist/src/server/index.js")) return false;
  const lock = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
  if (!lock || lock.pid === process.pid || running.pid !== lock.pid
    || typeof running.configPath !== "string" || resolve(running.configPath) !== resolve(runtimeConfig.configPath)
    || typeof running.sqlitePath !== "string" || resolve(running.sqlitePath) !== resolve(runtimeConfig.memoryDatabasePath)
    || running.endpoint !== runtimeConfig.memoryBaseUrl
    || (!survivor && running.serviceVersion !== installed.version)
    || running.protocolVersion !== SUPPORTED_MEMORY_PROTOCOL_VERSION
    || !isPackagedMemoryServiceProcess(lock.pid, survivor ?? installed.entrypoint, serviceHome, options.runtimeExecutable)) return false;

  const healthUrl = `${runtimeConfig.memoryBaseUrl}/api/v1/health`;
  const healthHeaders = {};
  let health: unknown;
  try {
    const response = await fetch(healthUrl, { headers: healthHeaders, cache: "no-store", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (response.ok) health = await response.json();
  } catch {
    // A transient failure cannot establish who is listening on this port.
  }
  if (!isRecord(health) || health.ok !== true || health.protocolVersion !== SUPPORTED_MEMORY_PROTOCOL_VERSION
    || health.serviceVersion !== running.serviceVersion || (survivor && health.buildId !== running.buildId)) {
    if (survivor) throw new Error("Memory endpoint ownership changed while checking the previous Windows runtime");
    return false;
  }
  if (shouldStop?.()) return false;
  if (survivor) {
    // The registered launcher now points elsewhere. Only ask the verified live
    // service to release its database via the authenticated shutdown endpoint.
    console.warn(`Replacing previous Windows Memory service (pid ${lock.pid}, version ${running.serviceVersion})`);
  } else {
    await stopPreviouslyRegisteredMemoryService(options.offlineMemoryRuntimeDirectory, runtimeConfig, options);
  }
  const remainingLock = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
  if (remainingLock && (remainingLock.pid !== lock.pid || remainingLock.startedAt !== lock.startedAt)) {
    throw new Error("Memory database ownership changed during bundled runtime upgrade");
  }
  // The survivor was just verified above. Only the CLI stop can change the endpoint here.
  const probe = survivor ? "ready" : await probeMemoryService(healthUrl, healthHeaders);
  if (probe === "ready" && remainingLock?.pid === lock.pid) {
    await requestMemoryServiceShutdown({ baseUrl: runtimeConfig.memoryBaseUrl, token: runtimeConfig.memoryToken });
  } else if (probe !== "unreachable") {
    throw new Error("Memory endpoint ownership changed during bundled runtime upgrade");
  }
  await waitForHttpServiceStop(healthUrl, healthHeaders, MEMORY_RESTART_STOP_TIMEOUT_MS);
  // HTTP can stop accepting connections before storage and workers have
  // closed. Never switch current.json or kill an owner still releasing data.
  if (!(await waitForProcessExit(lock.pid, MEMORY_RESTART_STOP_TIMEOUT_MS))
    || readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath)) {
    throw new Error("Memory database owner did not exit before bundled runtime upgrade");
  }
  return true;
}

function parseMemoryVersion(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  if (!match) return undefined;
  const numericIdentifiers = [...match.slice(1, 4), ...(match[4]?.split(".").filter((part) => /^\d+$/.test(part)) ?? [])];
  return numericIdentifiers.every((part) => Number.isSafeInteger(Number(part))) ? value : undefined;
}

function hasPreviousMemoryRuntimeMarker(configPath: string): boolean {
  const serviceHome = join(dirname(configPath), "memory-service");
  return existsSync(join(serviceHome, "current.json"))
    || existsSync(join(serviceHome, "runtime.json"));
}

/**
 * Stop the service-manager instance left by an older packaged Desktop before
 * taking ownership of the bundled runtime in this process. The registration
 * itself is retained for the next login, preserving standalone persistence;
 * the installer command is deliberately best effort so a stale registration
 * can never make Desktop startup fail.
 */
async function stopPreviouslyRegisteredMemoryService(
  runtimeDirectory: string,
  runtimeConfig: PackagedRuntimeConfig,
  options: StartManagedRuntimeServicesOptions
): Promise<boolean> {
  try {
    await runBundledMemoryCli(
      runtimeDirectory,
      runtimeConfig,
      options,
      ["stop", "--home", dirname(runtimeConfig.configPath)],
      MEMORY_STOP_COMMAND_TIMEOUT_MS
    );
    return true;
  } catch (error) {
    console.warn("Failed to stop a previously registered Memory service: " + errorMessage(error));
    return false;
  }
}

async function installBundledMemoryRuntime(
  runtimeDirectory: string,
  runtimeConfig: PackagedRuntimeConfig,
  options: StartManagedRuntimeServicesOptions,
  memmyConfigPreexisting: boolean
): Promise<void> {
  const cliEntry = join(runtimeDirectory, "dist", "src", "cli", "index.js");
  if (!existsSync(cliEntry)) {
    throw new Error(`Bundled Memory installer is missing: ${cliEntry}`);
  }
  const executable = options.runtimeExecutable ?? process.execPath;
  await runBundledMemoryCli(
    runtimeDirectory,
    runtimeConfig,
    options,
    bundledMemoryInstallArguments(runtimeDirectory, runtimeConfig, memmyConfigPreexisting, executable)
  );
}

export function bundledMemoryInstallArguments(
  runtimeDirectory: string,
  runtimeConfig: PackagedRuntimeConfig,
  memmyConfigPreexisting: boolean,
  nodeExecutable: string
): string[] {
  // Packaged Desktop owns this child process. Registering a per-user OS
  // service here makes signed, non-elevated installs fail on Windows
  // (schtasks) and races the direct process on macOS (launchd KeepAlive).
  return [
    "install",
    "--service-only",
    "--runtime-directory", runtimeDirectory,
    "--home", dirname(runtimeConfig.configPath),
    "--config", runtimeConfig.configPath,
    "--db", runtimeConfig.memoryDatabasePath,
    "--endpoint", runtimeConfig.memoryBaseUrl,
    "--memmy-config-preexisting", String(memmyConfigPreexisting),
    "--node-executable", nodeExecutable,
    "--non-interactive",
    // Desktop has prepared its config. Legacy plugin import needs a separate
    // explicit CLI install so config selection or old data cannot block startup.
    "--skip-legacy-migration",
    "--use-compatible-installed",
    "--skip-service-registration",
    "--skip-health-check",
    "--health-check-timeout-ms", String(MEMORY_STARTUP_TIMEOUT_MS)
  ];
}

interface InstalledMemoryRuntime {
  entrypoint: string;
  runtimeDir?: string;
  runtimeExecutable?: string;
}

async function readInstalledMemoryRuntime(configPath: string): Promise<InstalledMemoryRuntime | undefined> {
  try {
    const serviceHome = join(dirname(configPath), "memory-service");
    const value = JSON.parse(
      await readFile(join(serviceHome, "current.json"), "utf8")
    ) as Record<string, unknown>;
    if (typeof value.entrypoint !== "string" || !existsSync(value.entrypoint)) return undefined;
    const runtimeDir = typeof value.runtimeDir === "string" && value.runtimeDir.trim().length > 0
      ? value.runtimeDir
      : undefined;
    const runtimeExecutable = typeof value.runtimeExecutable === "string"
      && value.runtimeExecutable.trim().length > 0
      && existsSync(value.runtimeExecutable)
      ? resolve(value.runtimeExecutable)
      : undefined;
    return {
      entrypoint: value.entrypoint,
      runtimeDir,
      ...(runtimeExecutable ? { runtimeExecutable } : {})
    };
  } catch {
    return undefined;
  }
}

async function startManagedMemoryService(
  entry: string,
  runtimeDir: string | undefined,
  runtimeExecutable: string | undefined,
  runtimeConfig: PackagedRuntimeConfig,
  children: ManagedChild[],
  options: StartManagedRuntimeServicesOptions,
  onRestartRequested?: () => void,
  shouldStop?: () => boolean,
  startup = new MemoryStartup()
): Promise<void> {
  if (shouldStop?.()) return;
  // Recheck the owner after installation, before spawning a child.
  const existingLock = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
  if (existingLock && await adoptMemoryOwner(runtimeConfig, entry, existingLock, options.runtimeExecutable, startup)) {
    return;
  }
  if (shouldStop?.()) return;

  const memoryChild = spawnNodeService("memory", entry, [
    "--config",
    runtimeConfig.configPath,
    "--host",
    runtimeConfig.memoryListenHost,
    "--port",
    String(runtimeConfig.memoryListenPort),
    "--db",
    runtimeConfig.memoryDatabasePath
  ], {
    MEMMY_CONFIG: runtimeConfig.configPath,
    MEMMY_MEMORY_URL: runtimeConfig.memoryBaseUrl,
    MEMMY_MEMORY_TOKEN: runtimeConfig.memoryToken,
    MEMMY_MEMORY_DB: runtimeConfig.memoryDatabasePath,
    MEMMY_APP_DATABASE: options.appDatabaseFile,
    MEMMY_EMBEDDING_MODEL_ROOT: join(runtimeDir ?? options.resourcesPath, "embedding-models"),
    MEMORY_SERVICE_URL: runtimeConfig.memoryBaseUrl,
    MEMORY_SERVICE_TOKEN: runtimeConfig.memoryToken,
    MEMORY_SERVICE_DB: runtimeConfig.memoryDatabasePath,
    ...(onRestartRequested ? { [DESKTOP_MANAGED_MEMORY_ENV]: "1" } : {})
  }, {
    logFilePath: join(options.logDirectory, "memory.log"),
    logLevel: options.logLevel,
    ipc: Boolean(onRestartRequested),
    executablePath: runtimeExecutable ?? options.runtimeExecutable,
    persistOnDesktopExit: !process.env.MEMMY_TEST_PROFILE_ROOT
  });
  if (onRestartRequested) {
    memoryChild.process.on("message", (message) => {
      if (!isRecord(message)) return;
      if (message.type === MEMORY_RESTART_IPC_TYPE) onRestartRequested();
      if (message.type === "memmy-memory:startup-failed" && typeof message.error === "string") {
        memoryChild.startupError = message.error;
        startup.recheck();
      }
    });
  }
  const onExit = () => startup.recheck();
  memoryChild.process.once("exit", onExit);
  children.push(memoryChild);
  try {
    const authentication = await waitForManagedMemory(runtimeConfig, startup, { child: memoryChild });
    if (authentication !== "authenticated") {
      throw new Error("Memory started without the expected authentication; update the runtime or check its credential configuration");
    }
  } catch (error) {
    // Closing a window detaches the observer. The exit policy owns process cleanup.
    if (startup.closed) throw error;
    const lockOwner = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
    await stopManagedChild(memoryChild).catch(() => undefined);
    removeManagedChild(children, memoryChild);
    if (!lockOwner || lockOwner.pid === memoryChild.process.pid) throw error;
    const authentication = await waitForManagedMemory(runtimeConfig, startup, { lock: lockOwner });
    if (authentication !== "authenticated") throw new Error("Existing Memory service authentication could not be verified");
  } finally {
    memoryChild.process.off("exit", onExit);
  }
}

async function runBundledMemoryCli(
  runtimeDirectory: string,
  runtimeConfig: PackagedRuntimeConfig,
  options: StartManagedRuntimeServicesOptions,
  commandArgs: string[],
  timeoutMs?: number
): Promise<void> {
  const cliEntry = join(runtimeDirectory, "dist", "src", "cli", "index.js");
  if (!existsSync(cliEntry)) throw new Error(`Bundled Memory CLI is missing: ${cliEntry}`);
  const executable = options.runtimeExecutable ?? process.execPath;
  const args = [cliEntry, ...commandArgs];
  await new Promise<void>((resolveInstall, rejectInstall) => {
    const child = spawn(executable, args, {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        NODE_ENV: process.env.NODE_ENV ?? "production",
        MEMMY_CLI_ANALYTICS_SKIP: "1",
        MEMMY_CONFIG: runtimeConfig.configPath
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let output = "";
    const append = (chunk: unknown) => { output = `${output}${String(chunk)}`.slice(-4_000); };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (error) rejectInstall(error);
      else resolveInstall();
    };
    child.once("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
    child.once("exit", (code, signal) => {
      if (code === 0) finish();
      else finish(new Error(`Bundled Memory command failed (${signal ? `signal ${signal}` : `code ${String(code)}`}): ${output.trim()}`));
    });
    if (timeoutMs !== undefined) {
      const timer = setTimeout(() => {
        finish(new Error("Bundled Memory command timed out after " + timeoutMs + "ms"));
        try { child.kill(); } catch { /* the process may already have exited */ }
      }, timeoutMs);
      timeout = timer;
      if (settled) clearTimeout(timer);
    }
  });
}

function runBundledMemoryCliSync(
  runtimeDirectory: string,
  runtimeConfig: PackagedRuntimeConfig,
  options: StartManagedRuntimeServicesOptions,
  commandArgs: string[]
): void {
  const cliEntry = join(runtimeDirectory, "dist", "src", "cli", "index.js");
  if (!existsSync(cliEntry)) return;
  try {
    execFileSync(options.runtimeExecutable ?? process.execPath, [cliEntry, ...commandArgs], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        NODE_ENV: process.env.NODE_ENV ?? "production",
        MEMMY_CLI_ANALYTICS_SKIP: "1",
        MEMMY_CONFIG: runtimeConfig.configPath
      },
      stdio: "ignore",
      timeout: 6_000,
      windowsHide: true
    });
  } catch (error) {
    console.warn(`Failed to stop the Memory service during forced Desktop shutdown: ${errorMessage(error)}`);
  }
}

async function stopManagedMemoryChild(
  child: ManagedChild,
  healthUrl: string,
  healthHeaders: Record<string, string>,
  runtimeConfig: PackagedRuntimeConfig
): Promise<void> {
  try {
    if (await probeMemoryService(healthUrl, healthHeaders) === "ready") {
      await requestMemoryServiceShutdown({
        baseUrl: runtimeConfig.memoryBaseUrl,
        token: runtimeConfig.memoryToken
      });
      await waitForHttpServiceStop(healthUrl, healthHeaders, MEMORY_RESTART_STOP_TIMEOUT_MS);
      if (isManagedChildRunning(child)) {
        await stopManagedChild(child);
      }
      return;
    }
  } catch (error) {
    console.warn("Graceful Memory shutdown failed; falling back to process stop: " + errorMessage(error));
  }
  await stopManagedChild(child);
}

async function restartManagedMemoryService(
  entries: RuntimeEntryPaths,
  runtimeConfig: PackagedRuntimeConfig,
  children: ManagedChild[],
  options: StartManagedRuntimeServicesOptions,
  onRestartRequested: (() => void) | undefined,
  startup: MemoryStartup
): Promise<void> {
  if (runtimeConfig.externalMemoryOrigin) {
    return restartExternalMemoryService({ baseUrl: runtimeConfig.memoryBaseUrl, token: runtimeConfig.memoryToken });
  }
  const healthUrl = `${runtimeConfig.memoryBaseUrl}/api/v1/health`;
  const healthHeaders = {};
  const managedMemory = children.filter((child) => child.name === "memory" && isManagedChildRunning(child));
  const installed = options.offlineMemoryRuntimeDirectory
    ? await readInstalledMemoryRuntime(runtimeConfig.configPath)
    : undefined;
  let managerStopAttempted = false;

  const owner = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
  const initialProbe = await probeMemoryService(healthUrl, healthHeaders, startup);
  if (initialProbe === "incompatible" || initialProbe === "unexpected") {
    throw new Error("Memory endpoint is " + initialProbe + ": " + healthUrl);
  }
  if (initialProbe === "starting" || (initialProbe === "unreachable" && (owner || managedMemory.length))) {
    const authentication = await waitForManagedMemory(runtimeConfig, startup, { lock: owner, child: managedMemory[0], initialProbe });
    if (authentication !== "authenticated") throw new Error("Memory authentication could not be verified");
    return;
  }
  if (managedMemory.length > 0) {
    await Promise.all(managedMemory.map((child) => stopManagedMemoryChild(
      child,
      healthUrl,
      healthHeaders,
      runtimeConfig
    )));
  } else {
    // Inspect the endpoint and sqlite lock before touching launchd/schtasks.
    // A live lock can represent a legitimate migration that has not exposed
    // HTTP yet; stopping it first would make the next process race the same DB.
    let probe = await probeHttpService(healthUrl, healthHeaders);
    if (probe === "unexpected") {
      throw new Error(`Memory endpoint is occupied by an unexpected service: ${healthUrl}`);
    }
    if (options.offlineMemoryRuntimeDirectory && hasPreviousMemoryRuntimeMarker(runtimeConfig.configPath)) {
      managerStopAttempted = await stopPreviouslyRegisteredMemoryService(
        options.offlineMemoryRuntimeDirectory,
        runtimeConfig,
        options
      );
      // The CLI stop command normally shuts the endpoint down itself. Reprobe
      // because an already-running KeepAlive manager may have restarted it.
      probe = await probeHttpService(healthUrl, healthHeaders);
      if (probe === "unexpected") {
        throw new Error(`Memory endpoint is occupied by an unexpected service: ${healthUrl}`);
      }
    }
    if (probe === "ready") {
      try {
        await requestMemoryServiceShutdown({
          baseUrl: runtimeConfig.memoryBaseUrl,
          token: runtimeConfig.memoryToken
        });
      } catch (error) {
        console.warn("Memory service shutdown request failed during restart: " + errorMessage(error));
        const lockAfterFailure = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
        if (lockAfterFailure) {
          await stopLockedMemoryService(
            runtimeConfig,
            installed?.entrypoint ?? entries.memoryEntry
          );
        }
      }
    } else if (probe === "unreachable") {
      const lockAfterProbe = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
      if (lockAfterProbe) {
        const authentication = await waitForManagedMemory(runtimeConfig, startup, { lock: lockAfterProbe });
        if (authentication !== "authenticated") throw new Error("Memory authentication could not be verified");
        return;
      }
    }
  }

  removeManagedChildrenByName(children, "memory");
  try {
    await waitForHttpServiceStop(
      healthUrl,
      healthHeaders,
      options.offlineMemoryRuntimeDirectory ? MEMORY_RESTART_STOP_TIMEOUT_MS : undefined
    );
  } catch (error) {
    // launchd KeepAlive can legitimately bring the standalone service back
    // before the stop poll observes a gap. A compatible endpoint is already
    // a valid restart result; ensureMemoryService will reuse it.
    if (!options.offlineMemoryRuntimeDirectory || !managerStopAttempted || (await probeMemoryService(healthUrl, healthHeaders)) !== "ready") {
      throw error;
    }
  }
  await ensureMemoryService(entries, runtimeConfig, children, options, true, onRestartRequested, () => startup.closed, startup);
}

export async function restartExternalMemoryService(input: {
  baseUrl: string;
  token: string;
}): Promise<void> {
  const baseUrl = normalizeBaseUrl(parseHttpUrl(input.baseUrl, "Memory service URL"));
  const healthUrl = `${baseUrl}/api/v1/health`;
  const healthHeaders = {};
  const probe = await probeHttpService(healthUrl, healthHeaders);
  if (probe !== "ready") {
    throw new Error(probe === "unexpected"
      ? `Memory endpoint returned an unexpected response: ${healthUrl}`
      : `Memory service is not running: ${healthUrl}`);
  }

  if (await probeMemoryAuthentication(baseUrl, input.token) !== "authenticated") {
    throw new Error("Memory endpoint rejected authentication before restart");
  }
  await requestMemoryServiceShutdown(input);
  await waitForHttpServiceStop(healthUrl, healthHeaders);
  await waitForCompatibleMemoryService(healthUrl, healthHeaders, MEMORY_STARTUP_TIMEOUT_MS);
  if (await probeMemoryAuthentication(baseUrl, input.token) !== "authenticated") {
    throw new Error("Restarted Memory service authentication could not be verified");
  }
}

async function requestMemoryServiceShutdown(input: { baseUrl: string; token: string }): Promise<void> {
  const baseUrl = normalizeBaseUrl(parseHttpUrl(input.baseUrl, "Memory service URL"));
  const response = await fetch(`${baseUrl}/api/v1/admin/shutdown`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "content-type": "application/json",
      ...memoryAuthHeaders(input.token)
    },
    body: "{}",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
  });
  if (!response.ok) {
    const body = (await response.text()).trim();
    throw new Error(`Memory restart request failed with HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
  }
}

export interface AgentGatewaySupervisorDependencies {
  probeHttpService?: typeof probeHttpService;
  spawnNodeService?: typeof spawnNodeService;
  waitForHttpService?: typeof waitForHttpService;
  stopManagedChild?: typeof stopManagedChild;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

/** Shares one explicitly requested startup, including while the first attempt is in flight. */
export function createAgentGatewayStarter(
  supervisor: Pick<AgentGatewaySupervisor, "ensureStarted" | "startRecovery" | "waitForReady">,
  agentGateway: { startupIssue?: AgentGatewayStartupIssue },
  lifecycle: {
    isClosing: () => boolean;
    onStart?: () => void;
    onRecovery?: () => void;
    onSettled?: () => void;
  }
): () => Promise<AgentGatewayStartupIssue | null> {
  let startup: Promise<AgentGatewayStartupIssue | null> | null = null;
  return () => {
    if (lifecycle.isClosing()) return Promise.resolve(null);
    if (startup) return startup;
    lifecycle.onStart?.();
    startup = startAgentGatewayWithRecovery(supervisor, lifecycle.onRecovery).then((issue) => {
      lifecycle.onSettled?.();
      if (lifecycle.isClosing()) return null;
      if (issue) agentGateway.startupIssue = issue;
      return issue;
    });
    return startup;
  };
}

export async function startAgentGatewayWithRecovery(
  supervisor: Pick<AgentGatewaySupervisor, "ensureStarted" | "startRecovery" | "waitForReady">,
  onRecovery?: () => void
): Promise<AgentGatewayStartupIssue | null> {
  try {
    await supervisor.ensureStarted();
    return null;
  } catch (error) {
    console.warn(`Agent gateway unavailable during desktop startup: ${errorMessage(error)}`);
    supervisor.startRecovery();
    const issue = classifyAgentGatewayStartupIssue(error);
    if (issue) return issue;
    onRecovery?.();
    return supervisor.waitForReady();
  }
}

/** A reused gateway must load the bridge URL/token written by this Desktop instance. */
export async function waitForExternalAgentMcpConfig(options: {
  reload: () => Promise<{ ok: boolean; message: string; requires_restart: boolean }>;
  isCanceled: () => boolean;
}): Promise<boolean> {
  let failure = "MCP configuration was not accepted";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (options.isCanceled()) return false;
    try {
      const outcome = await waitForStartupWorkWhileActive(Promise.resolve().then(options.reload), options.isCanceled);
      if (!outcome) return false;
      const result = outcome.value;
      if (result.ok && !result.requires_restart) return true;
      failure = result.message || (result.requires_restart ? "Agent gateway requires a restart" : failure);
    } catch (error) {
      if (options.isCanceled()) return false;
      failure = errorMessage(error);
    }
    if (attempt < 3) {
      if (!await waitForStartupWorkWhileActive(sleep(attempt * 1_000), options.isCanceled)) return false;
    }
  }
  throw new Error(`Existing Agent gateway could not load the current local MCP bridge after 3 attempts: ${failure}. Stop the external gateway and reopen Memmy to start a new managed gateway.`);
}

function waitForStartupWorkWhileActive<T>(work: Promise<T>, isCanceled: () => boolean): Promise<{ value: T } | null> {
  return new Promise((resolveWork, rejectWork) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (value: { value: T } | null, failed = false, error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (failed) rejectWork(error);
      else resolveWork(value);
    };
    const checkCancellation = () => {
      if (settled) return;
      if (isCanceled()) { finish(null); return; }
      timer = setTimeout(checkCancellation, 100);
      timer.unref?.();
    };
    // Keep handlers attached after cancellation so a late timeout/rejection is consumed.
    work.then(value => finish(isCanceled() ? null : { value }), error => {
      if (isCanceled()) finish(null);
      else finish(null, true, error);
    });
    checkCancellation();
  });
}

export function resolveAgentGatewayStartupTimeout(config: unknown): number {
  const tools = isRecord(config) && isRecord(config.tools) ? config.tools : {};
  const servers = isRecord(tools.mcpServers) ? tools.mcpServers : {};
  return STARTUP_TIMEOUT_MS + Object.keys(servers).length * MCP_SERVER_STARTUP_BUDGET_MS;
}

function readAgentGatewayStartupTimeout(configPath: string): number {
  try {
    return resolveAgentGatewayStartupTimeout(YAML.parse(readFileSync(configPath, "utf8")));
  } catch {
    // Config rejection is reported by the Agent and exposes the repair entrypoint.
    return STARTUP_TIMEOUT_MS;
  }
}

function classifyAgentGatewayStartupIssue(error: unknown): AgentGatewayStartupIssue | null {
  const message = errorMessage(error);
  return /failed to load config[\s\S]*\b(providers|modelPresets|modelAssignments|agents\.defaults)\b/i.test(message)
    ? "model_config_invalid"
    : null;
}

export class AgentGatewaySupervisor {
  readonly ready: Promise<void>;
  private reportReady!: () => void;
  ownership: "external" | "owned" | null = null;
  ownedChild: ManagedChild | null = null;
  childGeneration = 0;
  startPromise: Promise<void> | null = null;
  stopping = false;
  restartTimer: ReturnType<typeof setTimeout> | null = null;
  restartAttempt = 0;
  stableTimer: ReturnType<typeof setTimeout> | null = null;
  pendingRestartNotice: { childGeneration: number; notice: DesktopManagedRestartNotice } | null = null;
  hasReachedReady = false;

  private replacementNotice: DesktopManagedRestartNotice | null = null;
  private readonly readyWaiters = new Set<(issue: AgentGatewayStartupIssue | null) => void>();
  private repairableStartupIssue: AgentGatewayStartupIssue | null = null;
  private readonly bootstrapUrl: string;
  private readonly bootstrapHeaders: Record<string, string>;
  private readonly dependencies: Required<AgentGatewaySupervisorDependencies>;

  constructor(
    private readonly entries: RuntimeEntryPaths,
    private readonly runtimeConfig: PackagedRuntimeConfig,
    private readonly children: ManagedChild[],
    private readonly options: StartManagedRuntimeServicesOptions,
    dependencies: AgentGatewaySupervisorDependencies = {},
    private readonly browserPreparationAttemptId: string =
      process.env[BROWSER_PREPARATION_ATTEMPT_ID_ENV]?.trim() || ""
  ) {
    this.ready = new Promise(resolve => { this.reportReady = resolve; });
    this.bootstrapUrl = `${runtimeConfig.agentGatewayBaseUrl}/webui/bootstrap`;
    this.bootstrapHeaders = runtimeConfig.agentGatewayBootstrapSecret
      ? { "x-memmy-agent-auth": runtimeConfig.agentGatewayBootstrapSecret }
      : {};
    this.dependencies = {
      probeHttpService: dependencies.probeHttpService ?? probeHttpService,
      spawnNodeService: dependencies.spawnNodeService ?? spawnNodeService,
      waitForHttpService: dependencies.waitForHttpService ?? waitForHttpService,
      stopManagedChild: dependencies.stopManagedChild ?? stopManagedChild,
      setTimer: dependencies.setTimer ?? setTimeout,
      clearTimer: dependencies.clearTimer ?? clearTimeout
    };
  }

  ensureStarted(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.ensureStartedOnce().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  /** Initial failures keep startup pending across replacement attempts; quit releases waiters. */
  waitForReady(): Promise<AgentGatewayStartupIssue | null> {
    if (this.stopping || this.hasReachedReady) return Promise.resolve(null);
    if (this.repairableStartupIssue) return Promise.resolve(this.repairableStartupIssue);
    return new Promise((resolveReady) => { this.readyWaiters.add(resolveReady); });
  }

  private resolveReadyWaiters(issue: AgentGatewayStartupIssue | null = null): void {
    for (const resolveReady of this.readyWaiters) resolveReady(issue);
    this.readyWaiters.clear();
  }

  private markReady(): void {
    if (this.stopping) return;
    this.hasReachedReady = true;
    this.reportReady();
    this.repairableStartupIssue = null;
    this.resolveReadyWaiters();
  }

  /** Keep credentials on the owned child IPC channel, never in renderer or gateway HTTP responses. */
  async syncPersonalTools(): Promise<void> {
    const child = this.ownedChild;
    if (this.stopping || !child?.process.connected) return;
    const requestId = randomUUID();
    let tools: PersonalToolConfig[] = [];
    try {
      tools = this.options.readPersonalTools?.() ?? [];
    } catch {
      console.warn("Personal tool config unavailable, clearing Agent tools");
    }
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        child.process.off("message", receive);
        child.process.off("exit", finish);
        resolve();
      };
      const receive = (message: unknown) => {
        if (message && typeof message === "object" && "type" in message && message.type === PERSONAL_TOOLS_APPLIED
          && "requestId" in message && message.requestId === requestId) finish();
      };
      const timer = setTimeout(() => {
        console.warn("Personal tool update was not acknowledged by the Agent");
        finish();
      }, 8_000);
      child.process.on("message", receive);
      child.process.once("exit", finish);
      try {
        child.process.send({ type: PERSONAL_TOOLS_SYNC, requestId, tools }, error => { if (error) finish(); });
      } catch { finish(); }
    });
  }

  sendSurfaceAction(action: ComputerUseSurfaceAction): boolean {
    if (this.stopping || !isComputerUseSurfaceAction(action)) return false;
    const child = this.ownedChild;
    if (!child?.process.connected) return false;
    try {
      child.process.send(action, () => undefined);
      return true;
    } catch {
      return false;
    }
  }

  clearBrowserData(): Promise<void> {
    const child = this.ownedChild;
    if (this.stopping || !child?.process.connected) {
      return Promise.reject(new Error('Managed browser service is unavailable'));
    }
    const requestId = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        child.process.removeListener('message', onMessage);
        child.process.removeListener('exit', onExit);
      };
      const onMessage = (message: unknown) => {
        if (!isBrowserProfileClearResult(message) || message.requestId !== requestId) return;
        cleanup();
        if (message.ok) resolve();
        else reject(new Error(message.error || 'Browser data could not be cleared'));
      };
      const onExit = () => { cleanup(); reject(new Error('Managed browser service stopped')); };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Browser data clearing timed out'));
      }, 60_000);
      timeout.unref?.();
      child.process.on('message', onMessage);
      child.process.once('exit', onExit);
      try {
        child.process.send({ type: BROWSER_PROFILE_CLEAR_REQUEST, requestId }, error => {
          if (error) { cleanup(); reject(error); }
        });
      } catch (error) { cleanup(); reject(error); }
    });
  }

  startRecovery(): void {
    if (this.stopping || this.hasReachedReady) return;
    this.scheduleReplacement();
  }

  async close(): Promise<void> {
    this.stopping = true;
    this.resolveReadyWaiters();
    this.clearTimers();
    const child = this.ownedChild;
    this.ownedChild = null;
    if (child) {
      await this.dependencies.stopManagedChild(child).catch(() => undefined);
      this.removeChild(child);
      child.logWriter?.close();
    }
  }

  terminateSync(): void {
    this.stopping = true;
    this.resolveReadyWaiters();
    this.clearTimers();
    const child = this.ownedChild;
    this.ownedChild = null;
    if (child) {
      terminateManagedChildrenSync([child]);
      this.removeChild(child);
      child.logWriter?.close();
    }
  }

  private async ensureStartedOnce(): Promise<void> {
    if (this.stopping || this.ownership === "external" || (this.ownership === "owned" && this.ownedChild)) {
      return;
    }
    const probe = await this.dependencies.probeHttpService(this.bootstrapUrl, this.bootstrapHeaders);
    if (this.stopping) return;
    if (probe === "ready") {
      this.ownership = "external";
      this.markReady();
      return;
    }
    if (probe === "starting") {
      throw new Error("Agent gateway is still initializing");
    }
    if (probe === "unexpected") {
      throw new Error(`Agent gateway endpoint is occupied by an unexpected service: ${this.bootstrapUrl}`);
    }
    await this.spawnOwnedGateway(true);
  }

  private async spawnOwnedGateway(initialStartup: boolean): Promise<void> {
    if (this.stopping) return;
    const generation = this.childGeneration + 1;
    this.childGeneration = generation;
    const notice = this.replacementNotice;
    const child = this.dependencies.spawnNodeService("agent-gateway", this.entries.agentEntry, [
      "gateway",
      "--config",
      this.runtimeConfig.configPath,
      "--workspace",
      this.runtimeConfig.agentWorkspace,
      "--host",
      this.runtimeConfig.agentGatewayHealthHost,
      "--port",
      String(this.runtimeConfig.agentGatewayHealthPort)
    ], {
      MEMMY_CONFIG: this.runtimeConfig.configPath,
      MEMMY_AGENT_DATA_DIR: dirname(this.runtimeConfig.configPath),
      MEMMY_AGENT_WORKSPACE: this.runtimeConfig.agentWorkspace,
      MEMMY_MEMORY_URL: this.runtimeConfig.memoryBaseUrl,
      MEMMY_MEMORY_TOKEN: this.runtimeConfig.memoryToken,
      ...(existsSync(join(this.options.resourcesPath, "native", "sqlcipher", "libsqlcipher.dylib"))
        ? { MEMMY_SQLCIPHER_LIBRARY: join(this.options.resourcesPath, "native", "sqlcipher", "libsqlcipher.dylib") }
        : {}),
      MEMORY_SERVICE_URL: this.runtimeConfig.memoryBaseUrl,
      MEMORY_SERVICE_TOKEN: this.runtimeConfig.memoryToken,
      [MIGRATIONS_READY_CONFIG_ENV]: this.runtimeConfig.configPath,
      [MIGRATIONS_READY_WORKSPACE_ENV]: this.runtimeConfig.agentWorkspace,
      [MIGRATIONS_READY_SESSION_DAG_ENV]: sessionDagMigrationTarget(
        this.runtimeConfig.agentWorkspace
      ),
      ...(this.runtimeConfig.appDatabaseFile
        ? {
            [APP_DATABASE_ENV]: this.runtimeConfig.appDatabaseFile,
            [MIGRATIONS_READY_APP_DATABASE_ENV]: this.runtimeConfig.appDatabaseFile
          }
        : {}),
      [DESKTOP_MANAGED_GATEWAY_ENV]: "1",
      ...(this.browserPreparationAttemptId
        ? { [BROWSER_PREPARATION_ATTEMPT_ID_ENV]: this.browserPreparationAttemptId }
        : {}),
      ...(notice ? restartNoticeEnv(notice) : {})
    }, {
      logFilePath: join(this.options.logDirectory, "agent-gateway.log"),
      logLevel: this.options.logLevel,
      ipc: true,
      executablePath: this.options.runtimeExecutable
    });
    this.ownership = "owned";
    this.ownedChild = child;
    this.children.push(child);
    this.bindOwnedChild(child, generation);

    try {
      await this.dependencies.waitForHttpService("agent-gateway", this.bootstrapUrl, child, this.bootstrapHeaders,
        readAgentGatewayStartupTimeout(this.runtimeConfig.configPath), () => this.stopping);
      if (this.stopping || this.ownedChild !== child || this.childGeneration !== generation) return;
      this.markReady();
      this.replacementNotice = null;
      this.startStableTimer(child, generation);
    } catch (error) {
      if (this.ownedChild === child) {
        await this.dependencies.stopManagedChild(child).catch(() => undefined);
        if (this.ownedChild === child) {
          this.ownedChild = null;
          this.removeChild(child);
          child.logWriter?.close();
        }
      }
      if (this.stopping) return;
      if (initialStartup) throw error;
      const issue = classifyAgentGatewayStartupIssue(error);
      if (issue) {
        this.repairableStartupIssue = issue;
        this.resolveReadyWaiters(issue);
      }
      // stopManagedChild can settle on exit before close; retry without relying
      // on that later callback or on a previous generation having reached ready.
      this.scheduleReplacement();
    }
  }

  private bindOwnedChild(child: ManagedChild, generation: number): void {
    bindComputerUseOnboardingIpc(child.process,
      () => !this.stopping && this.ownedChild === child && this.childGeneration === generation
        && this.pendingRestartNotice?.childGeneration !== generation,
      this.options.computerUseOnboarding);
    bindScreenCaptureIpc(child.process,
      () => !this.stopping && this.ownedChild === child && this.childGeneration === generation
        && this.pendingRestartNotice?.childGeneration !== generation,
      this.options.captureScreen);
    bindComputerUseWindowCaptureIpc(child.process,
      () => !this.stopping && this.ownedChild === child && this.childGeneration === generation
        && this.pendingRestartNotice?.childGeneration !== generation,
      this.options.captureComputerUseWindow);
    let closed = false;
    const pendingEmbeddedRequests = new Map<string, AbortController>();
    child.process.on("message", (message) => {
      if (this.stopping
        || this.ownedChild !== child
        || this.childGeneration !== generation
        || this.pendingRestartNotice?.childGeneration === generation) {
        return;
      }
      if (message && typeof message === "object" && "type" in message && message.type === PERSONAL_TOOLS_READY) {
        void this.syncPersonalTools();
        return;
      }
      if (isComputerUseSurfaceMessage(message)) {
        this.options.onComputerUseSurface?.(message, action => {
          if (!isComputerUseSurfaceAction(action) || !child.process.connected
              || this.ownedChild !== child || this.childGeneration !== generation) return;
          try { child.process.send(action, () => undefined); } catch { /* Child exited. */ }
        });
        return;
      }
      if (isEmbeddedBrowserCancel(message)) {
        pendingEmbeddedRequests.get(message.requestId)?.abort();
        return;
      }
      if (isEmbeddedBrowserRequest(message)) {
        if (pendingEmbeddedRequests.has(message.requestId)) return;
        const controller = new AbortController();
        pendingEmbeddedRequests.set(message.requestId, controller);
        const childIsCurrent = () => !this.stopping && child.process.connected
          && this.ownedChild === child && this.childGeneration === generation
          && this.pendingRestartNotice?.childGeneration !== generation;
        const isCurrentChild = () => childIsCurrent() && !controller.signal.aborted;
        const tabId = message.tabId;
        const emitEvent: EmbeddedExecutorEventSink = event => {
          if (tabId === undefined || !childIsCurrent()) return;
          child.process.send({ type: EMBEDDED_BROWSER_EVENT, tabId, ...event }, () => undefined);
        };
        void Promise.resolve(this.options.handleEmbeddedBrowserRequest?.(message, isCurrentChild, emitEvent) ?? null)
          .then(result => {
            if (isCurrentChild()) {
              child.process.send({ type: EMBEDDED_BROWSER_RESULT, requestId: message.requestId,
                ok: true, result }, () => undefined);
            }
          }).catch(error => {
            if (isCurrentChild()) {
              child.process.send({ type: EMBEDDED_BROWSER_RESULT, requestId: message.requestId,
                ok: false, error: String(error instanceof Error ? error.message : error).slice(0, 500) }, () => undefined);
            }
          }).finally(() => { pendingEmbeddedRequests.delete(message.requestId); });
        return;
      }
      if (isBrowserAccessRequest(message)) {
        void Promise.resolve(this.options.approveBrowserAccess?.(message.origin, message.url) ?? 'deny')
          .then(decision => {
            if (!child.process.connected || this.ownedChild !== child || this.childGeneration !== generation) return;
            child.process.send({ type: BROWSER_ACCESS_RESULT, requestId: message.requestId, decision }, () => undefined);
          }).catch(() => {
            if (child.process.connected) child.process.send({ type: BROWSER_ACCESS_RESULT,
              requestId: message.requestId, decision: 'deny' }, () => undefined);
          });
        return;
      }
      if (isBrowserCapabilityRequest(message)) {
        void Promise.resolve(this.options.approveBrowserCapability?.(message) ?? false)
          .then(approved => {
            if (!child.process.connected || this.ownedChild !== child || this.childGeneration !== generation) return;
            child.process.send({ type: BROWSER_CAPABILITY_RESULT, requestId: message.requestId,
              approved: approved === true }, () => undefined);
          }).catch(() => {
            if (child.process.connected && this.ownedChild === child && this.childGeneration === generation) {
              child.process.send({ type: BROWSER_CAPABILITY_RESULT, requestId: message.requestId,
                approved: false }, () => undefined);
            }
          });
        return;
      }
      if (isNativeAppAccessRequest(message)) {
        void Promise.resolve(this.options.approveNativeAppAccess?.(message) ?? 'deny')
          .then(decision => {
            if (!child.process.connected || this.ownedChild !== child || this.childGeneration !== generation) return;
            const safeDecision = decision === 'allow-once' || decision === 'allow-always' ? decision : 'deny';
            child.process.send({ type: NATIVE_APP_ACCESS_RESULT, requestId: message.requestId,
              decision: safeDecision }, () => undefined);
          }).catch(() => {
            if (child.process.connected && this.ownedChild === child && this.childGeneration === generation) {
              child.process.send({ type: NATIVE_APP_ACCESS_RESULT, requestId: message.requestId,
                decision: 'deny' }, () => undefined);
            }
          });
        return;
      }
      if (isBrowserDownloadRequest(message)) {
        void Promise.resolve(this.options.chooseBrowserDownload?.(message.name, message.url) ?? null)
          .then(filePath => {
            if (!child.process.connected || this.ownedChild !== child || this.childGeneration !== generation) return;
            child.process.send({ type: BROWSER_DOWNLOAD_RESULT, requestId: message.requestId, filePath }, () => undefined);
          }).catch(() => {
            if (child.process.connected) child.process.send({ type: BROWSER_DOWNLOAD_RESULT,
              requestId: message.requestId, filePath: null }, () => undefined);
          });
        return;
      }
      const notice = parseDesktopManagedRestartNotice(message);
      if (notice) {
        this.pendingRestartNotice = { childGeneration: generation, notice };
      }
    });
    child.process.once("error", (error) => {
      if (this.ownedChild !== child || this.childGeneration !== generation) return;
      const exitDescription = `error ${error.message}`;
      if (isManagedChildRunning(child)) {
        void this.dependencies.stopManagedChild(child)
          .catch(() => undefined)
          .finally(() => {
            child.exitDescription ??= exitDescription;
          });
      } else {
        child.exitDescription ??= exitDescription;
      }
    });
    child.process.once("close", (code, signal) => {
      if (closed) return;
      closed = true;
      if (this.ownedChild === child && this.childGeneration === generation) {
        this.options.onComputerUseSurfaceStop?.();
      }
      child.exitDescription = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      this.handleOwnedChildClose(child, generation, code);
    });
  }

  private handleOwnedChildClose(child: ManagedChild, generation: number, code: number | null): void {
    this.removeChild(child);
    child.logWriter?.close();
    if (this.ownedChild !== child || this.childGeneration !== generation) return;
    this.ownedChild = null;
    this.clearStableTimer();
    if (this.stopping || !this.hasReachedReady) return;

    const pending = this.pendingRestartNotice?.childGeneration === generation
      ? this.pendingRestartNotice.notice
      : null;
    this.pendingRestartNotice = null;
    if (code === 75 && pending) {
      this.replacementNotice = pending;
      this.restartAttempt = 1;
      this.scheduleReplacement(250);
      return;
    }
    if (pending) {
      this.replacementNotice = null;
    }
    this.scheduleReplacement();
  }

  private scheduleReplacement(delayOverride?: number): void {
    if (this.stopping || this.restartTimer) return;
    const delay = delayOverride ?? (
      AGENT_GATEWAY_RESTART_DELAYS_MS[this.restartAttempt]
      ?? AGENT_GATEWAY_RESTART_DELAYS_MS[AGENT_GATEWAY_RESTART_DELAYS_MS.length - 1]
      ?? 10_000
    );
    if (delayOverride === undefined) this.restartAttempt += 1;
    this.restartTimer = this.dependencies.setTimer(() => {
      this.restartTimer = null;
      void this.startReplacement();
    }, delay);
    this.restartTimer.unref?.();
  }

  private async startReplacement(): Promise<void> {
    if (this.stopping) return;
    const probe = await this.dependencies.probeHttpService(this.bootstrapUrl, this.bootstrapHeaders);
    if (this.stopping) return;
    if (probe === "ready") {
      this.ownership = "external";
      this.pendingRestartNotice = null;
      this.replacementNotice = null;
      this.markReady();
      return;
    }
    if (probe === "starting" || probe === "unexpected") {
      this.scheduleReplacement();
      return;
    }
    try {
      await this.spawnOwnedGateway(false);
      if (!this.hasReachedReady) {
        this.scheduleReplacement();
      }
    } catch {
      this.scheduleReplacement();
    }
  }

  private startStableTimer(child: ManagedChild, generation: number): void {
    this.clearStableTimer();
    this.stableTimer = this.dependencies.setTimer(() => {
      this.stableTimer = null;
      if (!this.stopping && this.ownedChild === child && this.childGeneration === generation) {
        this.restartAttempt = 0;
      }
    }, AGENT_GATEWAY_STABLE_MS);
    this.stableTimer.unref?.();
  }

  private clearStableTimer(): void {
    if (!this.stableTimer) return;
    this.dependencies.clearTimer(this.stableTimer);
    this.stableTimer = null;
  }

  private clearTimers(): void {
    if (this.restartTimer) {
      this.dependencies.clearTimer(this.restartTimer);
      this.restartTimer = null;
    }
    this.clearStableTimer();
  }

  private removeChild(child: ManagedChild): void {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
  }
}

export function resolveDevelopmentRuntimeEntryPaths(mainDirectory: string): RuntimeEntryPaths {
  const repoRoot = resolve(mainDirectory, "../../../../..");
  return {
    memoryEntry: join(repoRoot, "Memory", "dist", "src", "server", "index.js"),
    agentEntry: join(repoRoot, "App", "memmy-agent", "dist", "main.js")
  };
}

export function resolveDevelopmentRuntimeExecutable(
  env: NodeJS.ProcessEnv = process.env
): string {
  return env.MEMMY_RUNTIME_NODE_PATH?.trim()
    || env.npm_node_execpath?.trim()
    || "node";
}

export function resolveRuntimeEntryPaths(options: StartManagedRuntimeServicesOptions): RuntimeEntryPaths {
  if (options.runtimeEntries) {
    return { ...options.runtimeEntries };
  }
  return {
    memoryEntry: options.offlineMemoryRuntimeDirectory
      ? join(options.offlineMemoryRuntimeDirectory, "dist/src/server/index.js")
      : join(options.appPath, "dist/runtime/memory/dist/src/server/index.js"),
    agentEntry: join(options.appPath, "dist/runtime/memmy-agent/dist/main.js")
  };
}

export function spawnNodeService(
  name: string,
  entry: string,
  args: string[],
  env: Record<string, string>,
  logOptions: ServiceLogOptions
): ManagedChild {
  if (!existsSync(entry)) {
    throw new Error(`Missing ${name} runtime entry: ${entry}`);
  }

  const childEnv: Record<string, string> = {
    ...process.env,
    ...env,
    MEMMY_LOG_LEVEL: logOptions.logLevel,
    ELECTRON_RUN_AS_NODE: "1",
    NODE_ENV: process.env.NODE_ENV ?? "production"
  };
  const persistOnDesktopExit = logOptions.persistOnDesktopExit === true;
  let logFileDescriptor: number | undefined;
  if (persistOnDesktopExit) {
    mkdirSync(dirname(logOptions.logFilePath), { recursive: true });
    logFileDescriptor = openSync(logOptions.logFilePath, "a", 0o600);
  }
  let child: ChildProcess;
  try {
    child = spawn(logOptions.executablePath ?? process.execPath, [entry, ...args], {
      env: childEnv,
      stdio: persistOnDesktopExit
        ? logOptions.ipc
          ? ["ignore", logFileDescriptor!, logFileDescriptor!, "ipc"]
          : ["ignore", logFileDescriptor!, logFileDescriptor!]
        : logOptions.ipc
          ? ["ignore", "pipe", "pipe", "ipc"]
          : ["ignore", "pipe", "pipe"],
      detached: persistOnDesktopExit,
      windowsHide: true
    });
  } finally {
    if (logFileDescriptor !== undefined) closeSync(logFileDescriptor);
  }
  const logWriter = persistOnDesktopExit
    ? null
    : createRotatingWriter({
      filePath: logOptions.logFilePath,
      maxSize: DAEMON_LOG_MAX_SIZE,
      maxFiles: DAEMON_LOG_MAX_FILES
    });
  const managed: ManagedChild = {
    name,
    process: child,
    stdoutTail: [],
    stderrTail: [],
    exitDescription: null,
    logWriter,
    persistOnDesktopExit
  };

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    const text = String(chunk);
    appendTail(managed.stdoutTail, text);
    logWriter?.write(text);
  });
  child.stderr?.on("data", (chunk) => {
    const text = String(chunk);
    appendTail(managed.stderrTail, text);
    logWriter?.write(text);
  });
  child.once("error", (error) => {
    managed.exitDescription ??= "error " + errorMessage(error);
    logWriter?.write(managed.exitDescription + "\n");
    managed.logWriter?.close();
  });
  child.once("exit", (code, signal) => {
    managed.exitDescription ??= signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
    managed.logWriter?.close();
  });
  if (persistOnDesktopExit) {
    child.unref();
    child.channel?.unref();
  }

  return managed;
}

async function probeHttpService(url: string, headers: Record<string, string> = {}): Promise<HttpProbeResult> {
  try {
    const response = await fetch(url, {
      cache: "no-store",
      headers,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    if (response.ok) return "ready";
    if (response.status === 503 && url.endsWith("/webui/bootstrap")) {
      const body = await response.text();
      if (body.trim() === "agent_runtime_initializing") return "starting";
    }
    return "unexpected";
  } catch {
    return "unreachable";
  }
}

type MemoryProbe = HttpProbeResult | "incompatible";

async function probeMemoryService(url: string, headers: Record<string, string> = {}, startup?: MemoryStartup): Promise<MemoryProbe> {
  let body: unknown;
  try {
    const response = await fetch(url, { cache: "no-store", headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (response.status === 503 || response.status === 504) return "unreachable";
    if (!response.ok) return "unexpected";
    body = await response.json().catch(error => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
  } catch {
    startup?.observe();
    return "unreachable";
  }
  if (!isRecord(body) || typeof body.ok !== "boolean") return "unexpected";
  if (body.protocolVersion !== SUPPORTED_MEMORY_PROTOCOL_VERSION) return "incompatible";
  const details = isRecord(body.startup) ? body.startup : {};
  if (body.status === "failed") throw new Error(stringValue(details.error) || "Memory storage preparation failed");
  if (body.status === "starting" || body.status === "upgrading" || (isRecord(body.storage) && body.storage.ready === false)) {
    const phase = stringValue(details.phase);
    const migrating = phase === "migration.starting" && body.status === "upgrading";
    const preparing = /^(database|storage|backup|schema|sqlite_vec|migration)\./u.test(phase ?? "");
    startup?.observe(migrating ? "upgrading" : preparing ? "preparing" : phase ? "starting" : undefined);
    return "starting";
  }
  if ((body.storage !== undefined || startup) && (!isRecord(body.storage) || body.storage.ready !== true)) return "unexpected";
  return "ready";
}

async function waitForManagedMemory(
  config: PackagedRuntimeConfig,
  startup: MemoryStartup,
  owner: { child?: ManagedChild; lock?: MemoryServerLock | null; initialProbe?: MemoryProbe }
) {
  const { child, lock } = owner;
  const url = config.memoryBaseUrl + "/api/v1/health";
  let probe = owner.initialProbe;
  function checkOwner(): boolean {
    startup.throwIfClosed();
    if (child?.startupError) throw new Error(child.startupError);
    if (child?.exitDescription) throw new Error("Memory exited during startup (" + child.exitDescription + ")");
    const current = (lock || child) ? readLiveMemoryServerLock(config.memoryDatabasePath) : null;
    if (child && current && current.pid !== child.process.pid) throw new Error("Another process acquired the Memory database");
    if (lock && ((!current && !isProcessAlive(lock.pid)) ||
      (current && (current.pid !== lock.pid || current.startedAt !== lock.startedAt)))) {
      throw new Error("Memory database owner changed or exited during startup (pid " + lock.pid + ")");
    }
    return !lock || Boolean(current);
  }
  if (lock) {
    if (lock.port && lock.port !== config.memoryListenPort) throw new Error("Memory database owner is listening on a different port");
    if (probe !== "ready") {
      // This file is atomically replaced by Memory. A previous PID's state belongs to another attempt.
      const record = await readFile(join(dirname(config.configPath), "memory-service", "runtime.json"), "utf8")
        .then(raw => JSON.parse(raw) as unknown).catch(() => null);
      if (isRecord(record) && record.pid === lock.pid && record.endpoint === config.memoryBaseUrl &&
        record.sqlitePath === config.memoryDatabasePath && record.configPath === config.configPath &&
        (record.status === "starting" || record.status === "upgrading")) {
        if (record.startupPhase === "storage.preparing") startup.observe("preparing");
        if (record.startupPhase === "migration.starting") startup.observe("upgrading");
      }
      startup.observe(undefined, lock.startedAt);
    }
  }
  for (;;) {
    if (!checkOwner()) {
      startup.observe();
      await startup.nextCheck();
      probe = undefined;
      continue;
    }
    probe ??= await probeMemoryService(url, {}, startup);
    if (probe === "incompatible" || probe === "unexpected") throw new Error("Memory endpoint is " + probe + ": " + url);
    if (probe === "ready") {
      startup.observe("authenticating");
      // A transport error or a 503 leaves authentication undecided. Explicit rejection is terminal.
      const auth = await probeMemoryAuthentication(config.memoryBaseUrl, config.memoryToken).catch(() => "starting" as const);
      const sameOwner = checkOwner();
      if (sameOwner && auth === "mismatch") throw new MemoryCredentialRejectedError();
      if (sameOwner && auth !== "starting") return auth;
      startup.observe();
    } else if (probe === "unreachable") {
      startup.observe();
    }
    await startup.nextCheck();
    probe = undefined;
  }
}

async function waitForCompatibleMemoryService(url: string, headers: Record<string, string>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastProbe: MemoryProbe = "unreachable";
  while (Date.now() < deadline) {
    lastProbe = await probeMemoryService(url, headers);
    if (lastProbe === "ready") return;
    if (lastProbe === "incompatible") {
      throw new Error(`Memory protocol at ${url} is incompatible with Desktop protocol ${SUPPORTED_MEMORY_PROTOCOL_VERSION}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error("Memory did not become compatible at " + url + " (" + lastProbe + ")");
}

async function waitForHttpServiceStop(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = STARTUP_TIMEOUT_MS
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeHttpService(url, headers) === "unreachable") {
      return;
    }
    await sleep(50);
  }
  throw new Error(`Memory service did not stop at ${url}`);
}

async function waitForHttpServiceReady(
  name: string,
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = STARTUP_TIMEOUT_MS
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastProbe: HttpProbeResult = "unreachable";
  while (Date.now() < deadline) {
    lastProbe = await probeHttpService(url, headers);
    if (lastProbe === "ready") {
      return;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`${name} did not restart at ${url} (last probe: ${lastProbe})`);
}

export function readLiveMemoryServerLock(databasePath: string): MemoryServerLock | null {
  const lockPath = `${resolve(databasePath)}.server.lock`;
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    if (typeof parsed.sqlitePath === "string" && resolve(parsed.sqlitePath) !== resolve(databasePath)) {
      return null;
    }
    if (!isProcessAlive(parsed.pid)) {
      return null;
    }
    return {
      pid: parsed.pid,
      ...(typeof parsed.startedAt === "string" && Number.isFinite(Date.parse(parsed.startedAt))
        ? { startedAt: Date.parse(parsed.startedAt) } : {}),
      ...(typeof parsed.host === "string" ? { host: parsed.host } : {}),
      ...(typeof parsed.port === "number" ? { port: parsed.port } : {}),
      ...(typeof parsed.sqlitePath === "string" ? { sqlitePath: parsed.sqlitePath } : {})
    };
  } catch {
    return null;
  }
}

async function adoptMemoryOwner(
  runtimeConfig: PackagedRuntimeConfig,
  memoryEntry: string,
  lock: MemoryServerLock,
  desktopExecutable: string | undefined,
  startup: MemoryStartup
): Promise<boolean> {
  const identity = readProcessIdentity(lock.pid);
  if (identity && !matchesMemoryServiceCommandLine(identity.commandLine, memoryEntry, join(dirname(runtimeConfig.configPath), "memory-service"))
    && removeStaleMemoryServerLock(runtimeConfig.memoryDatabasePath, lock, identity)) return false;
  const authentication = await waitForManagedMemory(runtimeConfig, startup, { lock });
  if (authentication === "authenticated") return true;
  await replaceLegacyMemoryOwner(runtimeConfig, memoryEntry, lock, desktopExecutable);
  return false;
}

async function desktopOwnsMemoryInstallation(configPath: string, desktopExecutable = process.execPath): Promise<boolean> {
  const pointer = join(dirname(configPath), "memory-service", "current.json");
  if (!existsSync(pointer)) return true; // Direct Desktop child; caller must verify its bundled entry and live lock.
  const installed = await readInstalledMemoryRuntime(configPath);
  return installed?.runtimeExecutable === resolve(desktopExecutable);
}

async function replaceLegacyMemoryOwner(
  runtimeConfig: PackagedRuntimeConfig,
  memoryEntry: string,
  lock: MemoryServerLock | null | undefined,
  desktopExecutable: string | undefined
): Promise<void> {
  const serviceHome = join(dirname(runtimeConfig.configPath), "memory-service");
  const state = await readFile(join(serviceHome, "runtime.json"), "utf8")
    .then((text) => JSON.parse(text) as unknown).catch(() => undefined);
  if (!lock || lock.pid === process.pid || !isRecord(state) || state.pid !== lock.pid
    || state.endpoint !== runtimeConfig.memoryBaseUrl
    || typeof state.configPath !== "string" || resolve(state.configPath) !== resolve(runtimeConfig.configPath)
    || typeof state.sqlitePath !== "string" || resolve(state.sqlitePath) !== resolve(runtimeConfig.memoryDatabasePath)
    || !(await desktopOwnsMemoryInstallation(runtimeConfig.configPath, desktopExecutable))
    || !isPackagedMemoryServiceProcess(lock.pid, memoryEntry, serviceHome, desktopExecutable)) {
    throw new Error("Memory authentication is unverified; refusing to restart an unverified owner. Upgrade that service with its own installer");
  }
  // Graceful shutdown only after verifying ownership, readiness and the same DB lock.
  const current = readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath);
  if (current?.pid !== lock.pid) throw new Error("Memory ownership changed before authentication upgrade");
  await requestMemoryServiceShutdown({ baseUrl: runtimeConfig.memoryBaseUrl, token: runtimeConfig.memoryToken });
  await waitForHttpServiceStop(`${runtimeConfig.memoryBaseUrl}/api/v1/health`, {}, MEMORY_RESTART_STOP_TIMEOUT_MS);
  if (!(await waitForProcessExit(lock.pid, MEMORY_RESTART_STOP_TIMEOUT_MS))
    || readLiveMemoryServerLock(runtimeConfig.memoryDatabasePath)) {
    throw new Error("Memory owner has not released its database after authentication upgrade");
  }
}

async function memoryVerificationEntry(
  runtimeConfig: PackagedRuntimeConfig,
  entries: RuntimeEntryPaths
): Promise<string> {
  return (await readInstalledMemoryRuntime(runtimeConfig.configPath))?.entrypoint ?? entries.memoryEntry;
}

async function stopLockedMemoryService(
  runtimeConfig: PackagedRuntimeConfig,
  memoryEntry: string
): Promise<void> {
  const databasePath = runtimeConfig.memoryDatabasePath;
  const lock = readLiveMemoryServerLock(databasePath);
  if (!lock) return;
  if (lock.pid === process.pid) {
    throw new Error("Memory server lock unexpectedly belongs to the desktop process");
  }
  const identity = readProcessIdentity(lock.pid);
  const serviceHome = join(dirname(runtimeConfig.configPath), "memory-service");
  if (!identity || !matchesMemoryServiceCommandLine(identity.commandLine, memoryEntry, serviceHome)) {
    if (removeStaleMemoryServerLock(databasePath, lock, identity)) return;
    throw new Error(`Refusing to stop unverified process pid ${lock.pid} from the Memory server lock`);
  }

  terminateProcessByPid(lock.pid, false);
  if (await waitForProcessExit(lock.pid, STOP_MANAGED_CHILD_GRACE_MS)) return;
  terminateProcessByPid(lock.pid, true);
  if (!(await waitForProcessExit(lock.pid, STOP_MANAGED_CHILD_GRACE_MS))) {
    throw new Error(`Memory service pid ${lock.pid} did not exit`);
  }
}

function isPackagedMemoryServiceProcess(
  pid: number,
  memoryEntry: string,
  serviceHome: string,
  desktopExecutable = process.execPath
): boolean {
  const identity = readProcessIdentity(pid);
  if (!identity) return false;
  const command = normalizeProcessPath(identity.commandLine.trimStart());
  const executable = normalizeProcessPath(resolve(desktopExecutable));
  return (command.startsWith(executable + " ") || command.startsWith(`"${executable}" `))
    && matchesMemoryServiceCommandLine(identity.commandLine, memoryEntry, serviceHome, true);
}

/**
 * Recognizes a Memory server started from this home, including runtimes an
 * earlier Desktop activated. An upgrade rewrites the installed pointer before
 * the previous runtime releases the database, so the surviving lock owner is
 * expected to run an entry the active pointer no longer names.
 */
export function matchesMemoryServiceCommandLine(
  commandLine: string,
  memoryEntry: string,
  serviceHome: string,
  exactEntryOnly = false
): boolean {
  const command = normalizeProcessPath(commandLine);
  const entry = normalizeProcessPath(resolve(memoryEntry));
  if (exactEntryOnly) {
    // A path prefix such as index.js.bak is not the server we intend to stop.
    const padded = ` ${command} `;
    return padded.includes(` ${entry} `) || padded.includes(` "${entry}" `);
  }
  if (command.includes(entry)) return true;
  const entryIndex = command.indexOf(MEMORY_SERVER_ENTRY_SUFFIX);
  const installedRoot = `${normalizeProcessPath(resolve(serviceHome, "runtime"))}/`;
  if (entryIndex > 0 && command.lastIndexOf(installedRoot, entryIndex) >= 0) return true;
  return command.includes(`/memory-runtime${MEMORY_SERVER_ENTRY_SUFFIX}`)
    || command.includes(`/dist/runtime/memory${MEMORY_SERVER_ENTRY_SUFFIX}`);
}

function normalizeProcessPath(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

interface ProcessIdentity {
  commandLine: string;
  startedAtMs?: number;
}

function readProcessIdentity(pid: number): ProcessIdentity | undefined {
  try {
    return process.platform === "win32" ? readWindowsProcessIdentity(pid) : readPosixProcessIdentity(pid);
  } catch {
    return undefined;
  }
}

/**
 * Win32_Process holds Unicode paths, so the payload is transported as base64
 * instead of through the console code page, which corrupts non-ASCII home
 * directories on localized Windows installs.
 */
function readWindowsProcessIdentity(pid: number): ProcessIdentity | undefined {
  const query = [
    "$ErrorActionPreference = 'Stop'",
    `$process = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"`,
    "if (-not $process) { exit 2 }",
    "$created = if ($process.CreationDate) { $process.CreationDate.ToUniversalTime().ToString('o') } else { '' }",
    "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($created + '|' + [string]$process.CommandLine))"
  ].join("; ");
  const encoded = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], {
    encoding: "utf8",
    windowsHide: true,
    timeout: PROCESS_QUERY_TIMEOUT_MS
  }).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return undefined;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const separator = decoded.indexOf("|");
  if (separator < 0) return undefined;
  const startedAtMs = Date.parse(decoded.slice(0, separator));
  return {
    commandLine: decoded.slice(separator + 1),
    ...(Number.isFinite(startedAtMs) ? { startedAtMs } : {})
  };
}

function readPosixProcessIdentity(pid: number): ProcessIdentity | undefined {
  const output = execFileSync("ps", ["-p", String(pid), "-o", "etime=,command="], {
    encoding: "utf8",
    timeout: PROCESS_QUERY_TIMEOUT_MS
  });
  const parsed = /^\s*(\S+)\s+([\s\S]*)$/.exec(output);
  if (!parsed) return undefined;
  const elapsedMs = parseElapsedSeconds(parsed[1]!);
  return {
    commandLine: parsed[2]!,
    ...(elapsedMs === undefined ? {} : { startedAtMs: Date.now() - elapsedMs * 1_000 })
  };
}

/** Parses a `ps` time column, formatted as `[[dd-]hh:]mm:ss[.ff]`. */
function parseElapsedSeconds(value: string): number | undefined {
  const parsed = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value);
  if (!parsed) return undefined;
  const part = (group: string | undefined): number => (group ? Number(group) : 0);
  return part(parsed[1]) * 86_400 + part(parsed[2]) * 3_600 + part(parsed[3]) * 60 + part(parsed[4]);
}

/**
 * Drops a lock whose pid the operating system has already reassigned. Only a
 * process that is demonstrably not a Memory server and that started after the
 * lock was written qualifies, so a live owner is never disowned.
 */
function removeStaleMemoryServerLock(
  databasePath: string,
  lock: MemoryServerLock,
  identity: ProcessIdentity | undefined
): boolean {
  if (identity?.startedAtMs === undefined) return false;
  if (normalizeProcessPath(identity.commandLine).includes(MEMORY_SERVER_ENTRY_SUFFIX)) return false;
  const lockPath = `${resolve(databasePath)}.server.lock`;
  try {
    if (identity.startedAtMs <= statSync(lockPath).mtimeMs + STALE_LOCK_TOLERANCE_MS) return false;
    rmSync(lockPath, { force: true });
  } catch {
    return false;
  }
  console.warn(`Removed a Memory server lock left for reused pid ${lock.pid}`);
  return true;
}

function terminateProcessByPid(pid: number, force: boolean): void {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", [...(force ? ["/F"] : []), "/T", "/PID", String(pid)], { stdio: "ignore" });
    } else {
      process.kill(pid, force ? "SIGKILL" : "SIGTERM");
    }
  } catch {
    // The process may already have exited.
  }
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(50);
  }
  return !isProcessAlive(pid);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === "EPERM";
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function waitForHttpService(
  name: string,
  url: string,
  child: ManagedChild,
  headers: Record<string, string> = {},
  timeoutMs = STARTUP_TIMEOUT_MS,
  isCanceled: () => boolean = () => false
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    if (isCanceled()) throw new Error(`${name} startup was canceled`);
    if (child.exitDescription) {
      throw new Error(`${name} exited before it became ready (${child.exitDescription}). ${formatChildTail(child)}`);
    }

    try {
      const response = await fetch(url, {
        cache: "no-store",
        headers,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      });
      if (response.ok) {
        return;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }

    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error(`${name} did not become ready at ${url}: ${errorMessage(lastError)}. ${formatChildTail(child)}`);
}

async function stopManagedChildren(children: ManagedChild[]): Promise<void> {
  await Promise.allSettled([...children].reverse().map((child) => stopManagedChild(child)));
}

export async function stopManagedChildrenForDesktopExit(
  children: ManagedChild[],
  stopMemory: boolean
): Promise<void> {
  await stopManagedChildren(children.filter((child) => stopMemory || !child.persistOnDesktopExit));
}

function isManagedChildRunning(child: ManagedChild): boolean {
  return !child.exitDescription && child.process.exitCode === null && child.process.signalCode === null;
}

function removeManagedChildrenByName(children: ManagedChild[], name: string): void {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    if (children[index]?.name === name) {
      children.splice(index, 1);
    }
  }
}

function removeManagedChild(children: ManagedChild[], child: ManagedChild): void {
  const index = children.indexOf(child);
  if (index >= 0) children.splice(index, 1);
}

function memoryAuthHeaders(token: string): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/**
 * Synchronously, best-effort terminates all child service processes.
 *
 * On Windows, child.kill does not take down the whole process tree, so we use
 * `taskkill /T` to kill the descendants as well, ensuring memory / agent-gateway
 * release their fixed ports; other platforms use SIGKILL. All failures are ignored.
 *
 * @param children List of managed child processes.
 */
function terminateManagedChildrenSync(children: ManagedChild[]): void {
  for (const child of children) {
    terminateProcessTreeSync(child.process);
  }
}

export function terminateManagedChildrenForDesktopExit(
  children: ManagedChild[],
  stopMemory: boolean
): void {
  terminateManagedChildrenSync(children.filter((child) => stopMemory || !child.persistOnDesktopExit));
}

function terminateProcessTreeSync(child: ChildProcess): void {
  if (child.exitCode != null || child.signalCode != null) return;
  const pid = child.pid;
  if (process.platform === "win32" && pid !== undefined) {
    try {
      execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
      return;
    } catch {
      // Fall through to the direct-child fallback if taskkill cannot inspect the process tree.
    }
  }
  if (process.platform !== "win32" && pid !== undefined) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall through if the detached process group has already exited.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // The process may already have exited or we may lack permission; ignore.
  }
}

export async function stopManagedChild(child: ManagedChild): Promise<void> {
  if (child.exitDescription || child.process.exitCode !== null || child.process.signalCode !== null) {
    return;
  }

  // Windows: child.kill only terminates the direct child; if memory / agent-gateway spawned a
  // worker (grandchild), it survives, keeps holding the fixed service ports and locking
  // Memmy.exe, causing EADDRINUSE on the next launch and blocking silent updates from installing.
  // Use taskkill /T to kill the entire process tree.
  if (process.platform === "win32") {
    const pid = child.process.pid;
    if (pid !== undefined) {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
      } catch {
        // The process may already have exited or we may lack permission; ignore.
      }
    }
    await waitForManagedChildExit(child, STOP_MANAGED_CHILD_GRACE_MS);
    return;
  }

  child.process.kill();
  if (await waitForManagedChildExit(child, STOP_MANAGED_CHILD_GRACE_MS)) return;
  child.process.kill("SIGKILL");
  await waitForManagedChildExit(child, STOP_MANAGED_CHILD_GRACE_MS);
}

async function waitForManagedChildExit(child: ManagedChild, timeoutMs: number): Promise<boolean> {
  if (!isManagedChildRunning(child)) return true;
  return new Promise<boolean>((resolveExit) => {
    const onExit = () => {
      clearTimeout(timer);
      resolveExit(true);
    };
    const timer = setTimeout(() => {
      child.process.off("exit", onExit);
      resolveExit(!isManagedChildRunning(child));
    }, timeoutMs);
    child.process.once("exit", onExit);
  });
}

async function readConfig(configPath: string): Promise<ConfigRecord> {
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = raw.trim() ? YAML.parse(raw) : {};
    return isRecord(parsed) ? parsed : {};
  } catch (error) {
    if (isMissingFileError(error)) {
      return {};
    }
    throw error;
  }
}

function ensureRecord(parent: ConfigRecord, key: string): ConfigRecord {
  const value = parent[key];
  if (isRecord(value)) {
    return value;
  }
  const next: ConfigRecord = {};
  parent[key] = next;
  return next;
}

function setMissing(record: ConfigRecord, key: string, value: unknown): boolean {
  if (record[key] !== undefined && record[key] !== null) {
    return false;
  }
  record[key] = value;
  return true;
}

function isRecord(value: unknown): value is ConfigRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDesktopManagedRestartNotice(value: unknown): DesktopManagedRestartNotice | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.some((key) => !["type", "channel", "chatId", "startedAt", "metadata"].includes(key))) return null;
  if (value.type !== MANAGED_RESTART_IPC_TYPE) return null;
  if (typeof value.channel !== "string" || value.channel.trim().length === 0 || value.channel.length > 64) return null;
  if (typeof value.chatId !== "string" || value.chatId.length > 256) return null;
  if (typeof value.startedAt !== "string" || value.startedAt.trim().length === 0 || value.startedAt.length > 32 || !Number.isFinite(Number(value.startedAt))) return null;
  if (!isPlainObject(value.metadata)) return null;
  let metadataJson: string;
  try {
    metadataJson = JSON.stringify(value.metadata);
  } catch {
    return null;
  }
  if (typeof metadataJson !== "string") return null;
  if (Buffer.byteLength(metadataJson, "utf8") > 16 * 1024) return null;
  const metadata = JSON.parse(metadataJson) as unknown;
  if (!isPlainObject(metadata)) return null;
  return {
    type: MANAGED_RESTART_IPC_TYPE,
    channel: value.channel,
    chatId: value.chatId,
    startedAt: value.startedAt,
    metadata
  };
}

function restartNoticeEnv(notice: DesktopManagedRestartNotice): Record<string, string> {
  return {
    MEMMY_AGENT_RESTART_NOTIFY_CHANNEL: notice.channel,
    MEMMY_AGENT_RESTART_NOTIFY_CHAT_ID: notice.chatId,
    MEMMY_AGENT_RESTART_STARTED_AT: notice.startedAt,
    ...(Object.keys(notice.metadata).length > 0
      ? { MEMMY_AGENT_RESTART_NOTIFY_METADATA: JSON.stringify(notice.metadata) }
      : {})
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resolvePath(path: string): string {
  return resolve(expandHome(path));
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function parseHttpUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${label} must use http or https: ${value}`);
  }
  return url;
}

function normalizeBaseUrl(url: URL): string {
  return url.toString().replace(/\/+$/, "");
}

function listenHostFromUrl(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function listenPortFromUrl(url: URL): number {
  if (url.port) {
    return Number(url.port);
  }
  return url.protocol === "https:" ? 443 : 80;
}

function clientHost(host: string): string {
  if (host === "0.0.0.0" || host === "::") {
    return LOCAL_HOST;
  }
  return host;
}

function createPersistentSecret(): string {
  return randomBytes(32).toString("base64url");
}

function appendTail(target: string[], value: string): void {
  target.push(value);
  while (target.length > 20) {
    target.shift();
  }
}

function formatChildTail(child: ManagedChild): string {
  const stderr = child.stderrTail.join("").trim();
  const stdout = child.stdoutTail.join("").trim();
  return [
    stderr ? `stderr: ${stderr}` : "",
    stdout ? `stdout: ${stdout}` : ""
  ].filter(Boolean).join(" ");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}
