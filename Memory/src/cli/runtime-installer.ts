import { ensureLocalMemoryToken } from "../config/local-token.js";
import { loadCliMemoryConfig } from "./config.js";
import { probeMemoryAuthentication } from "./auth-probe.js";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { chmod, copyFile, cp, mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { loadMemmyConfig } from "../config/index.js";
import { MEMORY_PROTOCOL_VERSION, MEMORY_SERVICE_VERSION } from "../version.js";
import { inspectServiceLockOwner } from "../server/service-lock-ownership.js";

const DEFAULT_RELEASES_URL = "https://github.com/MemTensor/memmy-agent/releases";
const INSTALL_LOCK_TIMEOUT_MS = 15_000;
/** Time allowed for a new lock file to record its owner before it counts as abandoned. */
const INSTALL_LOCK_WRITE_GRACE_MS = 2_000;
const SERVICE_STOP_TIMEOUT_MS = 5_000;
export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 120_000;
const SEMANTIC_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface RuntimeBuildIdentity { buildId?: string; schemaVersion?: number; }
export interface RuntimeAssetDescriptor extends RuntimeBuildIdentity { name: string; sha256: string; size?: number; url?: string; }
export interface MemoryReleaseManifest {
  version: string;
  protocolVersion: number;
  assets: Record<string, RuntimeAssetDescriptor>;
}

export interface MemoryRuntimeInstallOptions {
  home?: string;
  configPath?: string;
  version?: string;
  latest?: boolean;
  dryRun?: boolean;
  runtimeAsset?: string;
  /** An unpacked, platform-specific runtime bundled with Memmy Desktop. */
  runtimeDirectory?: string;
  runtimeSha256?: string;
  releaseManifest?: string;
  releaseBaseUrl?: string;
  nodeExecutable?: string;
  /** Do not create/start an OS service; an existing legacy Windows task is repaired in place. */
  skipServiceRegistration?: boolean;
  skipHealthCheck?: boolean;
  /** Maximum time to wait for the newly activated service to report its version. */
  healthCheckTimeoutMs?: number;
  endpoint?: string;
  token?: string;
  agents?: string[];
  /** Desktop uses a newer compatible installation instead of replacing it with its bundled copy. */
  preferInstalledCompatible?: boolean;
}

export interface InstalledRuntimePointer extends RuntimeBuildIdentity {
  version: string;
  protocolVersion: number;
  target: string;
  runtimeDir: string;
  entrypoint: string;
  runtimeExecutable?: string;
  configPath?: string;
  activatedAt: string;
}

export async function installMemoryRuntime(options: MemoryRuntimeInstallOptions = {}): Promise<Record<string, unknown>> {
  const healthCheckTimeoutMs = resolveHealthCheckTimeoutMs(options.healthCheckTimeoutMs);
  const home = resolveHome(options.home ?? "~/.memmy");
  const serviceHome = join(home, "memory-service");
  const runtimeRoot = join(serviceHome, "runtime");
  const target = runtimeTarget(process.platform, process.arch);
  const manifest = await resolveReleaseManifest(options, target);
  const descriptor = manifest.assets[target];
  if (!descriptor) throw new Error(`Memory release ${manifest.version} does not support ${target}`);
  if (manifest.protocolVersion !== MEMORY_PROTOCOL_VERSION) {
    throw new Error(`Memory protocol ${manifest.protocolVersion} is incompatible with installer protocol ${MEMORY_PROTOCOL_VERSION}`);
  }
  const currentPath = join(serviceHome, "current.json");
  const installationPath = join(serviceHome, "installation.json");
  const identity = parseBuildIdentity(descriptor);
  // Keep builds immutable so replacing same-version code never overwrites an
  // active process or destroys the previous runtime needed for recovery.
  const runtimeDir = identity.buildId
    ? join(runtimeRoot, manifest.version, target, identity.buildId)
    : join(runtimeRoot, manifest.version, target);
  const pointer: InstalledRuntimePointer = {
    ...identity,
    version: manifest.version,
    protocolVersion: manifest.protocolVersion,
    target,
    runtimeDir,
    entrypoint: join(runtimeDir, "dist", "src", "server", "index.js"),
    runtimeExecutable: options.nodeExecutable ?? process.execPath,
    configPath: resolveHome(options.configPath ?? join(home, "config.yaml")),
    activatedAt: new Date().toISOString()
  };
  const launcher = launcherPaths(home);
  if (options.dryRun) {
    const previous = await currentInstalledRuntime(home);
    if (previous && compareVersions(manifest.version, previous.version) < 0) {
      if (options.preferInstalledCompatible) return { ok: true, reused: true, dryRun: true, ...previous };
      throw new Error(`refusing to downgrade Memory from ${previous.version} to ${manifest.version}`);
    }
    return { ok: true, dryRun: true, home, serviceHome, target, manifest, pointer, launcher };
  }

  await mkdir(runtimeRoot, { recursive: true });
  const installLock = await acquireInstallLock(join(serviceHome, "install.lock"));
  let stagedPath: string | undefined;
  let installedRuntimeCreated = false;
  try {
    // Decide after acquiring the lock: a concurrent installer may have changed
    // the pointer while this installer was resolving its release.
    const previous = await currentInstalledRuntime(home);
    pointer.configPath = resolveHome(options.configPath ?? previous?.configPath ?? join(home, "config.yaml"));
    await ensureLocalMemoryToken(pointer.configPath, !options.skipServiceRegistration, options);
    const versionComparison = previous ? compareVersions(manifest.version, previous.version) : 1;
    if (previous && options.preferInstalledCompatible && previous.protocolVersion === MEMORY_PROTOCOL_VERSION
      && (versionComparison < 0 || (versionComparison === 0
        && (!identity.buildId || identity.buildId === previous.buildId)
        && existsSync(previous.entrypoint)))) {
      // Reuse still rewrites launchers and awaits activation. Keep the install
      // lock until it settles so another installer cannot switch its pointer.
      return await reuseInstalledRuntime(previous, home, serviceHome, options, healthCheckTimeoutMs);
    }
    if (previous && versionComparison < 0) {
      throw new Error(`refusing to downgrade Memory from ${previous.version} to ${manifest.version}`);
    }
    if (previous?.schemaVersion && identity.schemaVersion && identity.schemaVersion < previous.schemaVersion) {
      throw new Error(`refusing to downgrade Memory schema from ${previous.schemaVersion} to ${identity.schemaVersion}`);
    }
    if (!existsSync(pointer.entrypoint)) {
      stagedPath = join(runtimeRoot, `.staging-${process.pid}-${Date.now()}`);
      await mkdir(stagedPath, { recursive: true });
      const unpacked = join(stagedPath, "unpacked");
      if (options.runtimeDirectory) {
        await cp(resolveHome(options.runtimeDirectory), unpacked, { recursive: true });
      } else {
        const archivePath = join(stagedPath, descriptor.name);
        await obtainRuntimeAsset(options, manifest, descriptor, archivePath);
        const digest = await sha256File(archivePath);
        if (digest !== descriptor.sha256.toLowerCase()) {
          throw new Error(`checksum mismatch for ${descriptor.name}: expected ${descriptor.sha256}, received ${digest}`);
        }
        await mkdir(unpacked, { recursive: true });
        extractTarGzip(archivePath, unpacked);
      }
      await validateRuntime(unpacked, manifest.version, target, manifest.protocolVersion, identity);
      await mkdir(dirname(runtimeDir), { recursive: true });
      await rm(runtimeDir, { recursive: true, force: true });
      await rename(unpacked, runtimeDir);
      installedRuntimeCreated = true;
    } else {
      await validateRuntime(runtimeDir, manifest.version, target, manifest.protocolVersion, identity);
    }

    const switching = !previous || previous.runtimeDir !== runtimeDir;
    const repairLegacyTask = Boolean(options.skipServiceRegistration && previous && isLegacyWindowsTask(home));
    let previousAuthenticated = false;
    if (previous && !options.skipServiceRegistration && !options.skipHealthCheck) {
      // A generic activation timeout may roll back only to a runtime proven safe before stopping it.
      const previousConfig = previous.configPath ?? join(home, "config.yaml");
      const previousEndpoint = loadMemmyConfig(previousConfig, {}).config.storage.endpoint;
      if (previousEndpoint) {
        previousAuthenticated = await waitForRuntimeHealth(previousEndpoint, previous.version, 1_000, previous.buildId, previousConfig)
          .then(() => true, () => false);
      }
    }
    if (!options.skipServiceRegistration || repairLegacyTask) {
      // End an already running .cmd task as well as any surviving legacy service.
      if (process.platform === "win32") await stopInstalledMemoryService(home);
      else if (previous) stopUserService();
    }
    if (switching || !options.skipServiceRegistration || repairLegacyTask) {
      const previousState = runtimeStateDirectory(home, previous);
      await waitForServiceOwnerExit(previousState, previous?.protocolVersion);
      const nextState = runtimeStateDirectory(home, pointer);
      if (nextState !== previousState) await waitForServiceOwnerExit(nextState, pointer.protocolVersion);
    }
    await writeJsonAtomic(currentPath, pointer);
    await writeStableLauncher(home, serviceHome, pointer.runtimeExecutable!);
    if (!options.skipServiceRegistration) registerAndStartUserService(home, serviceHome);
    else if (repairLegacyTask) tryRepairLegacyWindowsTaskRegistration(home, serviceHome);

    if (!options.skipHealthCheck) {
      try {
        await waitForRuntimeHealth(
          options.endpoint ?? loadMemmyConfig(pointer.configPath, {}).config.storage.endpoint ?? "http://127.0.0.1:18960",
          manifest.version,
          healthCheckTimeoutMs,
          identity.buildId,
          pointer.configPath,
          options.token
        );
      } catch (error) {
        if (!options.skipServiceRegistration) {
          if (process.platform === "win32") await stopInstalledMemoryService(home);
          else stopUserService();
        }
        if (error instanceof MemoryAuthenticationError) {
          // Do not reactivate an unverified older runtime after an auth failure.
          throw error;
        }
        if (previous && identity.schemaVersion && (!previous.schemaVersion || previous.schemaVersion < identity.schemaVersion)) {
          // The failed process may already have committed its DB migration.
          // Keep the new pointer; rolling back code could strand that database.
          throw new Error(`Memory activation failed; kept the runtime supporting schema ${identity.schemaVersion} to avoid a schema downgrade`, { cause: error });
        } else if (previous) {
          // A custom config switch must not restore a tokenless previous launcher.
          await ensureLocalMemoryToken(previous.configPath ?? join(home, "config.yaml"), !options.skipServiceRegistration);
          await writeJsonAtomic(currentPath, previous);
          await writeStableLauncher(home, serviceHome, previous.runtimeExecutable ?? process.execPath);
          if (previousAuthenticated) registerAndStartUserService(home, serviceHome);
        } else {
          await cleanupFailedFirstInstall({
            currentPath,
            installationPath,
            launcher,
            runtimeDir,
            runtimeCreated: installedRuntimeCreated,
            serviceHome,
            unregisterService: !options.skipServiceRegistration
          });
        }
        throw error;
      }
    }

    await writeJsonAtomic(installationPath, {
      ...identity,
      serviceVersion: manifest.version,
      protocolVersion: manifest.protocolVersion,
      target,
      installedAt: new Date().toISOString(),
      agents: options.agents ?? await installedAgents(home),
      releaseSource: options.releaseBaseUrl ?? DEFAULT_RELEASES_URL
    });
    return { ok: true, upgraded: Boolean(previous), previousVersion: previous?.version, ...pointer, launcher };
  } finally {
    if (stagedPath) await rm(stagedPath, { recursive: true, force: true });
    await installLock.release();
  }
}

export async function currentInstalledRuntime(home = "~/.memmy"): Promise<InstalledRuntimePointer | undefined> {
  return readJsonFile<InstalledRuntimePointer>(join(resolveHome(home), "memory-service", "current.json"));
}

export async function installedAgents(home = "~/.memmy"): Promise<string[]> {
  const installation = await readJsonFile<Record<string, unknown>>(
    join(resolveHome(home), "memory-service", "installation.json")
  );
  return Array.isArray(installation?.agents)
    ? installation.agents.filter((agent): agent is string => typeof agent === "string" && agent.length > 0)
    : [];
}

export async function startInstalledMemoryService(home = "~/.memmy"): Promise<Record<string, unknown>> {
  const resolvedHome = resolveHome(home);
  const serviceHome = join(resolvedHome, "memory-service");
  const installLock = await acquireInstallLock(join(serviceHome, "install.lock"));
  try {
    const pointer = await currentInstalledRuntime(resolvedHome);
    if (!pointer) throw new Error("Memory is not installed");
    await validateRuntime(pointer.runtimeDir, pointer.version, pointer.target, pointer.protocolVersion, pointer);
    await ensureLocalMemoryToken(pointer.configPath ?? join(resolvedHome, "config.yaml"), true);
    if (process.platform === "win32") await stopInstalledMemoryService(resolvedHome);
    else stopUserService();
    await waitForServiceOwnerExit(runtimeStateDirectory(resolvedHome, pointer), pointer.protocolVersion);
    await writeStableLauncher(resolvedHome, serviceHome, pointer.runtimeExecutable ?? process.execPath);
    registerAndStartUserService(resolvedHome, serviceHome);
    return { ok: true, action: "start", ...pointer };
  } finally {
    await installLock.release();
  }
}

/** Repair only this installation's legacy login task, leaving startup to Desktop. */
export async function repairInstalledWindowsMemoryService(home = "~/.memmy"): Promise<Record<string, unknown>> {
  const resolvedHome = resolveHome(home);
  if (process.platform !== "win32" || !(await currentInstalledRuntime(resolvedHome))) {
    return { ok: true, repaired: false };
  }
  const serviceHome = join(resolvedHome, "memory-service");
  const installLock = await acquireInstallLock(join(serviceHome, "install.lock"));
  try {
    if (!isLegacyWindowsTask(resolvedHome)) return { ok: true, repaired: false };
    const pointer = await currentInstalledRuntime(resolvedHome);
    if (!pointer) throw new Error("Memory is not installed");
    await validateRuntime(pointer.runtimeDir, pointer.version, pointer.target, pointer.protocolVersion, pointer);
    await stopInstalledMemoryService(resolvedHome);
    await writeStableLauncher(resolvedHome, serviceHome, pointer.runtimeExecutable ?? process.execPath);
    registerAndStartUserService(resolvedHome, serviceHome, false);
    return { ok: true, repaired: true };
  } finally {
    await installLock.release();
  }
}

export interface UserServiceRestartCommand {
  command: string;
  args: string[];
}

export function userServiceRestartCommand(
  platform: NodeJS.Platform = process.platform,
  uid = process.getuid?.() ?? 0
): UserServiceRestartCommand {
  if (platform === "darwin") {
    return {
      command: "launchctl",
      args: ["kickstart", "-k", `gui/${uid}/com.memtensor.memmy-memory`]
    };
  }
  if (platform === "linux") {
    return {
      command: "systemctl",
      args: ["--user", "restart", "memmy-memory.service"]
    };
  }
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "Start-Sleep -Milliseconds 250; schtasks.exe /End /TN 'Memmy Memory Service' | Out-Null; Start-Sleep -Seconds 1; schtasks.exe /Run /TN 'Memmy Memory Service' | Out-Null"
      ]
    };
  }
  throw new Error(`unsupported platform: ${platform}`);
}

export function restartInstalledMemoryService(): Promise<void> {
  const restart = userServiceRestartCommand();
  return new Promise((resolveRestart, rejectRestart) => {
    const child = spawn(restart.command, restart.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    child.once("error", rejectRestart);
    child.once("spawn", () => {
      child.unref();
      resolveRestart();
    });
  });
}

export interface StopInstalledMemoryServiceDependencies {
  stopUserService?: () => void;
  fetch?: typeof fetch;
}

interface MemoryRuntimeState {
  pid?: number;
  endpoint?: string;
  configPath?: string;
}

export async function stopInstalledMemoryService(
  home = "~/.memmy",
  dependencies: StopInstalledMemoryServiceDependencies = {}
): Promise<Record<string, unknown>> {
  const resolvedHome = resolveHome(home);
  const runtimeState = await readJsonFile<MemoryRuntimeState>(
    join(runtimeStateDirectory(resolvedHome, await currentInstalledRuntime(resolvedHome)), "runtime.json")
  );
  (dependencies.stopUserService ?? stopUserService)();

  if (!runtimeState?.endpoint) {
    return { ok: true, action: "stop" };
  }

  const endpoint = loopbackEndpoint(runtimeState.endpoint);
  const configPath = runtimeState.configPath ?? join(resolvedHome, "config.yaml");
  const token = loadCliMemoryConfig(configPath, endpoint).config.token;
  const request = dependencies.fetch ?? fetch;
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const probe = await probeMemoryRuntime(endpoint, request);
  if (probe === "unexpected") {
    throw new Error(`refusing to stop an unexpected service at ${endpoint}`);
  }
  if (probe === "memory") {
    let shutdownError: unknown;
    try {
      const response = await request(`${endpoint}/api/v1/admin/shutdown`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headers
        },
        body: "{}",
        signal: AbortSignal.timeout(1_000)
      });
      if (!response.ok) {
        throw new Error(`Memory shutdown request failed with HTTP ${response.status}`);
      }
    } catch (error) {
      shutdownError = error;
    }
    const stopped = await waitForMemoryRuntimeStop(endpoint, request);
    if (!stopped) {
      throw shutdownError instanceof Error
        ? shutdownError
        : new Error(`Memory service did not stop at ${endpoint}`);
    }
  }
  return { ok: true, action: "stop", ...(runtimeState.pid ? { pid: runtimeState.pid } : {}) };
}

async function probeMemoryRuntime(
  endpoint: string,
  request: typeof fetch
): Promise<"stopped" | "memory" | "unexpected"> {
  try {
    const response = await request(`${endpoint}/api/v1/health`, {
      signal: AbortSignal.timeout(1_000)
    });
    if (!response.ok) return "unexpected";
    const health = await response.json() as Record<string, unknown>;
    return health.protocolVersion === MEMORY_PROTOCOL_VERSION ? "memory" : "unexpected";
  } catch {
    return "stopped";
  }
}

async function waitForMemoryRuntimeStop(
  endpoint: string,
  request: typeof fetch
): Promise<boolean> {
  const deadline = Date.now() + SERVICE_STOP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await probeMemoryRuntime(endpoint, request) === "stopped") return true;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  return false;
}

function runtimeStateDirectory(home: string, pointer?: InstalledRuntimePointer): string {
  return join(pointer?.configPath ? dirname(pointer.configPath) : home, "memory-service");
}

async function waitForServiceOwnerExit(serviceHome: string, expectedProtocolVersion = MEMORY_PROTOCOL_VERSION): Promise<void> {
  const deadline = Date.now() + SERVICE_STOP_TIMEOUT_MS;
  const lockPath = join(serviceHome, "service.lock");
  let observedProtocolVersion: unknown;
  let incompatibleEndpoint: string | undefined;
  while (true) {
    const verdict = await inspectServiceLockOwner({
      lockPath,
      serviceHome,
      expectedProtocolVersion,
      deadlineMs: deadline
    });
    if (verdict.reason === "incompatible-protocol") {
      // The old service was asked to stop just before this wait. Give it the same
      // bounded deadline as every other "ours" verdict instead of failing in 0 ms.
      observedProtocolVersion = verdict.observedProtocolVersion;
      incompatibleEndpoint = verdict.endpoint;
    } else if (verdict.ownership === "gone" || verdict.reason === "pid-reused") {
      // A pid reused by an unrelated process leaves a stale lock: the owner is gone.
      return;
    }
    // "ours" covers a live service, the window before the HTTP listener binds, and
    // the shutdown window where HTTP is already closed but the lock is still held.
    // "lock-replaced" means another installer wrote a new lock while we probed.
    // None of these may be treated as an exit.
    if (Date.now() >= deadline) {
      if (observedProtocolVersion !== undefined) {
        const location = incompatibleEndpoint ? ` at ${incompatibleEndpoint}` : "";
        throw new Error(`Memory service${location} runs protocol ${String(observedProtocolVersion)}, expected ${expectedProtocolVersion}; stop it before activating another runtime`);
      }
      throw new Error("Memory service still owns its storage; stop it before activating another runtime");
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
}

function loopbackEndpoint(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error(`Memory runtime endpoint must be loopback HTTP: ${value}`);
  }
  return url.href.replace(/\/$/, "");
}

async function reuseInstalledRuntime(
  pointer: InstalledRuntimePointer,
  home: string,
  serviceHome: string,
  options: MemoryRuntimeInstallOptions,
  healthCheckTimeoutMs: number
): Promise<Record<string, unknown>> {
  if (options.dryRun) return { ok: true, reused: true, dryRun: true, ...pointer };
  await validateRuntime(pointer.runtimeDir, pointer.version, pointer.target, pointer.protocolVersion, pointer);
  const configPath = resolveHome(options.configPath ?? pointer.configPath ?? join(home, "config.yaml"));
  // A registered service may still hold a tokenless pre-upgrade config in memory.
  // Reuse its code only after a normal service-manager restart, never an anonymous fallback.
  if (!options.skipServiceRegistration && process.platform !== "win32") {
    stopUserService();
  }
  const repairLegacyTask = Boolean(options.skipServiceRegistration && isLegacyWindowsTask(home));
  if (process.platform === "win32" && (!options.skipServiceRegistration || repairLegacyTask)) await stopInstalledMemoryService(home);
  if (!options.skipServiceRegistration || repairLegacyTask) {
    await waitForServiceOwnerExit(runtimeStateDirectory(home, pointer), pointer.protocolVersion);
    if (configPath !== (pointer.configPath ?? join(home, "config.yaml"))) {
      await waitForServiceOwnerExit(join(dirname(configPath), "memory-service"), pointer.protocolVersion);
    }
  }
  if (pointer.configPath !== configPath) {
    pointer = { ...pointer, configPath };
    await writeJsonAtomic(join(serviceHome, "current.json"), pointer);
  }
  await writeStableLauncher(home, serviceHome, pointer.runtimeExecutable ?? options.nodeExecutable ?? process.execPath);
  if (!options.skipServiceRegistration) registerAndStartUserService(home, serviceHome);
  else if (repairLegacyTask) tryRepairLegacyWindowsTaskRegistration(home, serviceHome);
  if (!options.skipHealthCheck) {
    try {
      await waitForRuntimeHealth(
        options.endpoint ?? loadMemmyConfig(configPath, {}).config.storage.endpoint ?? "http://127.0.0.1:18960",
        pointer.version,
        healthCheckTimeoutMs,
        pointer.buildId,
        configPath,
        options.token
      );
    } catch (error) {
      if (error instanceof MemoryAuthenticationError && !options.skipServiceRegistration) {
        if (process.platform === "win32") await stopInstalledMemoryService(home);
        else stopUserService();
      }
      throw error;
    }
  }
  return { ok: true, reused: true, ...pointer };
}

async function resolveReleaseManifest(
  options: MemoryRuntimeInstallOptions,
  target: string
): Promise<MemoryReleaseManifest> {
  if (options.dryRun && !options.runtimeAsset && !options.releaseManifest) {
    const version = options.version ?? MEMORY_SERVICE_VERSION;
    return {
      version,
      protocolVersion: MEMORY_PROTOCOL_VERSION,
      assets: {
        [target]: {
          name: `memmy-memory-runtime-${version}-${target}.tar.gz`,
          sha256: "0".repeat(64)
        }
      }
    };
  }
  if (options.runtimeAsset) {
    const path = resolveHome(options.runtimeAsset);
    const sha256 = options.runtimeSha256 ?? await sha256File(path);
    const result = spawnSync("tar", ["-xOf", path, "./memory-runtime.json"], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`Cannot read Memory runtime metadata: ${result.stderr}`);
    const identity = parseBuildIdentity(JSON.parse(result.stdout) as Record<string, unknown>);
    return {
      version: options.version ?? MEMORY_SERVICE_VERSION,
      protocolVersion: MEMORY_PROTOCOL_VERSION,
      assets: { [target]: { ...identity, name: basename(path), sha256, url: pathToFileURL(path).href } }
    };
  }
  if (options.runtimeDirectory) {
    const path = resolveHome(options.runtimeDirectory);
    const metadata = await readJsonFile<Record<string, unknown>>(join(path, "memory-runtime.json"));
    const packageJson = await readJsonFile<Record<string, unknown>>(join(path, "package.json"));
    const version = options.version
      ?? (typeof metadata?.version === "string" ? metadata.version : undefined)
      ?? (typeof packageJson?.version === "string" ? packageJson.version : undefined)
      ?? MEMORY_SERVICE_VERSION;
    const packagedTarget = typeof metadata?.target === "string" ? metadata.target : target;
    const protocolVersion = typeof metadata?.protocolVersion === "number"
      ? metadata.protocolVersion
      : MEMORY_PROTOCOL_VERSION;
    return {
      version,
      protocolVersion,
      assets: {
        [packagedTarget]: {
          ...parseBuildIdentity(metadata ?? {}),
          name: basename(path),
          sha256: "0".repeat(64),
          url: pathToFileURL(path).href
        }
      }
    };
  }
  const releaseBase = (options.releaseBaseUrl ?? DEFAULT_RELEASES_URL).replace(/\/$/, "");
  const version = options.latest ? undefined : options.version ?? MEMORY_SERVICE_VERSION;
  const manifestUrl = options.releaseManifest
    ? sourceUrl(options.releaseManifest)
    : version
      ? `${releaseBase}/download/memory-v${version}/memory-release.json`
      : `${releaseBase}/latest/download/memory-release.json`;
  const parsed = JSON.parse(await readSourceText(manifestUrl)) as unknown;
  const manifest = parseReleaseManifest(parsed);
  if (options.version && manifest.version !== options.version) {
    throw new Error(`release manifest version ${manifest.version} does not match requested ${options.version}`);
  }
  return manifest;
}

function parseReleaseManifest(value: unknown): MemoryReleaseManifest {
  if (!isRecord(value) || !validVersion(value.version) || !Number.isInteger(value.protocolVersion) || !isRecord(value.assets)) {
    throw new Error("Memory release manifest is invalid");
  }
  const assets: Record<string, RuntimeAssetDescriptor> = {};
  for (const [target, asset] of Object.entries(value.assets)) {
    if (!isRecord(asset) || typeof asset.name !== "string" || !asset.name || typeof asset.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(asset.sha256)) {
      throw new Error(`Memory release asset is invalid: ${target}`);
    }
    assets[target] = { ...parseBuildIdentity(asset), name: asset.name, sha256: asset.sha256.toLowerCase(), ...(typeof asset.size === "number" ? { size: asset.size } : {}), ...(typeof asset.url === "string" ? { url: asset.url } : {}) };
  }
  return { version: value.version, protocolVersion: value.protocolVersion as number, assets };
}

async function obtainRuntimeAsset(
  options: MemoryRuntimeInstallOptions,
  manifest: MemoryReleaseManifest,
  descriptor: RuntimeAssetDescriptor,
  destination: string
): Promise<void> {
  if (options.runtimeAsset) {
    await copyFile(resolveHome(options.runtimeAsset), destination);
    return;
  }
  let source: string;
  if (descriptor.url) {
    source = sourceUrl(descriptor.url);
  } else if (options.releaseManifest && sourceUrl(options.releaseManifest).startsWith("file:")) {
    source = new URL(descriptor.name, sourceUrl(options.releaseManifest)).href;
  } else {
    const releaseBase = (options.releaseBaseUrl ?? DEFAULT_RELEASES_URL).replace(/\/$/, "");
    source = options.latest
      ? `${releaseBase}/latest/download/${descriptor.name}`
      : `${releaseBase}/download/memory-v${manifest.version}/${descriptor.name}`;
  }
  await downloadSource(source, destination);
}

async function downloadSource(source: string, destination: string): Promise<void> {
  if (source.startsWith("file:")) {
    await copyFile(fileURLToPath(source), destination);
    return;
  }
  const response = await fetch(source, { redirect: "follow", headers: { "user-agent": `memmy-memory/${MEMORY_SERVICE_VERSION}` } });
  if (!response.ok || !response.body) throw new Error(`failed to download ${source}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  await writeFile(destination, bytes, { mode: 0o600 });
}

async function readSourceText(source: string): Promise<string> {
  if (source.startsWith("file:")) return readFile(fileURLToPath(source), "utf8");
  const response = await fetch(source, { redirect: "follow", headers: { "user-agent": `memmy-memory/${MEMORY_SERVICE_VERSION}` } });
  if (!response.ok) throw new Error(`failed to download ${source}: HTTP ${response.status}`);
  return response.text();
}

function sourceUrl(value: string): string {
  if (/^https?:\/\//.test(value) || value.startsWith("file:")) return value;
  return pathToFileURL(resolveHome(value)).href;
}

function parseBuildIdentity(value: { buildId?: unknown; schemaVersion?: unknown }): RuntimeBuildIdentity {
  if (value.buildId !== undefined && (typeof value.buildId !== "string" || !/^[a-f0-9]{64}$/.test(value.buildId))) {
    throw new Error("Memory runtime buildId must be a SHA-256 digest");
  }
  if (value.schemaVersion !== undefined && (!Number.isSafeInteger(value.schemaVersion) || Number(value.schemaVersion) < 1)) {
    throw new Error("Memory runtime schemaVersion must be a positive integer");
  }
  return {
    ...(typeof value.buildId === "string" ? { buildId: value.buildId } : {}),
    ...(typeof value.schemaVersion === "number" ? { schemaVersion: value.schemaVersion } : {})
  };
}

async function validateRuntime(path: string, version: string, target: string, protocolVersion: number, identity: RuntimeBuildIdentity = {}): Promise<void> {
  const manifest = await readJsonFile<Record<string, unknown>>(join(path, "memory-runtime.json"));
  if (!manifest || manifest.version !== version || manifest.target !== target || manifest.protocolVersion !== protocolVersion
    || (identity.buildId && manifest.buildId !== identity.buildId)
    || (identity.schemaVersion && manifest.schemaVersion !== identity.schemaVersion)) {
    throw new Error(`Memory runtime metadata is invalid for ${version}-${target}`);
  }
  const entrypoint = join(path, "dist", "src", "server", "index.js");
  if (!existsSync(entrypoint)) throw new Error(`Memory runtime entrypoint is missing: ${entrypoint}`);
}

function extractTarGzip(archivePath: string, destination: string): void {
  const result = spawnSync("tar", ["-xzf", archivePath, "-C", destination], { stdio: "pipe" });
  if (result.status !== 0) {
    throw new Error(`failed to extract Memory runtime: ${result.stderr?.toString().trim() || "tar failed"}`);
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolveHash, rejectHash) => {
    const input = createReadStream(path);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("end", resolveHash);
    input.on("error", rejectHash);
  });
  return hash.digest("hex");
}
function launcherPaths(home: string): { command: string; script: string; hidden?: string } {
  const bin = join(home, "bin");
  return process.platform === "win32"
    ? { command: join(bin, "memmy-memory-service.cmd"), script: join(bin, "memmy-memory-service.cjs"), hidden: join(bin, "memmy-memory-service.js") }
    : { command: join(bin, "memmy-memory-service"), script: join(bin, "memmy-memory-service.cjs") };
}

async function writeStableLauncher(home: string, serviceHome: string, nodeExecutable: string): Promise<void> {
  const paths = launcherPaths(home);
  await mkdir(dirname(paths.script), { recursive: true });
  const script = [
    "\"use strict\";",
    "const { readFileSync, mkdirSync, openSync, closeSync, appendFileSync } = require(\"node:fs\");",
    "const { spawn } = require(\"node:child_process\");",
    "const path = require(\"node:path\");",
    "const windows = process.platform === \"win32\";",
    "const hostPid = process.ppid;",
    "let hostWatch = null; let stopTimer = null; let finished = false; let hostEnded = false; let stoppingChild = false;",
    `const logs = ${JSON.stringify(join(serviceHome, "logs"))};`,
    "function clearSupervision() {",
    "  finished = true;",
    "  if (hostWatch) { clearInterval(hostWatch); hostWatch = null; }",
    "  if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }",
    "}",
    "function fail(error) {",
    "  clearSupervision();",
    "  if (windows) appendFileSync(path.join(logs, \"service-error.log\"), String(error.stack || error.message || error) + \"\\n\");",
    "  else console.error(error);",
    "  process.exit(1);",
    "}",
    "try {",
    "if (windows) mkdirSync(logs, { recursive: true });",
    `const pointer = JSON.parse(readFileSync(${JSON.stringify(join(serviceHome, "current.json"))}, "utf8"));`,
    `const env = { ...process.env, MEMMY_HOME: ${JSON.stringify(home)}, MEMMY_CONFIG: pointer.configPath || ${JSON.stringify(join(home, "config.yaml"))}, MEMMY_EMBEDDING_MODEL_ROOT: path.join(pointer.runtimeDir, "embedding-models") };`,
    "delete env.MEMMY_MEMORY_TOKEN;",
    "delete env.MEMORY_SERVICE_TOKEN;",
    "const handles = [];",
    "let child;",
    "try {",
    "  if (windows) for (const file of [\"service.log\", \"service-error.log\"]) handles.push(openSync(path.join(logs, file), \"a\"));",
    "  child = spawn(process.execPath, [pointer.entrypoint, ...process.argv.slice(2)], { stdio: windows ? [\"ignore\", ...handles] : \"inherit\", windowsHide: true, env });",
    "} finally { for (const handle of handles) closeSync(handle); }",
    "child.once(\"error\", fail);",
    "child.once(\"exit\", (code, signal) => { clearSupervision(); if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });",
    // Task Scheduler can end WScript without terminating Node descendants.
    // Allow CLI stop's subsequent HTTP shutdown to drain storage before stopping
    // this launcher's own child; never search for or kill a process by name/PID.
    "if (windows) {",
    "  hostWatch = setInterval(() => {",
    "    if (finished || hostEnded) return;",
    "    try { process.kill(hostPid, 0); } catch (error) {",
    "      if (error.code !== \"ESRCH\") return;",
    "      hostEnded = true; clearInterval(hostWatch); hostWatch = null;",
    "      stopTimer = setTimeout(() => {",
    "        stopTimer = null;",
    "        if (finished || stoppingChild) return;",
    "        stoppingChild = true;",
    "        try { child.kill(); } catch (error) { fail(error); }",
    `      }, ${SERVICE_STOP_TIMEOUT_MS});`,
    "      stopTimer.unref();",
    "    }",
    "  }, 500);",
    "  hostWatch.unref();",
    "}",
    "} catch (error) { fail(error); }",
    ""
  ].join("\n");
  await writeFile(paths.script, script, { encoding: "utf8", mode: 0o700 });
  if (process.platform === "win32") {
    await writeFile(paths.command, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${nodeExecutable}" "${paths.script}" %*\r\n`, "utf8");
    // WScript is a GUI-subsystem host. Wait for Node so the scheduled task owns
    // the entire service lifetime, rather than leaving an untracked child behind.
    const hiddenScript = [
      'var shell = new ActiveXObject("WScript.Shell");',
      'var environment = shell.Environment("Process");',
      'environment.Item("ELECTRON_RUN_AS_NODE") = "1";',
      `WScript.Quit(shell.Run(${JSON.stringify(`"${nodeExecutable}" "${paths.script}"`)}, 0, true));`,
      ""
    ].join("\r\n").replace(/[^\x00-\x7f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    await writeFile(paths.hidden!, hiddenScript, "utf8");
  } else {
    await writeFile(paths.command, `#!/bin/sh\nexec env ELECTRON_RUN_AS_NODE=1 ${shellQuote(nodeExecutable)} ${shellQuote(paths.script)} "$@"\n`, { encoding: "utf8", mode: 0o700 });
    await chmod(paths.command, 0o700);
  }
}

function isLegacyWindowsTask(home: string): boolean {
  if (process.platform !== "win32") return false;
  // COM returns Unicode paths. Encode stdout as ASCII rather than depending on
  // schtasks' console code page when a Windows home contains non-ASCII names.
  const query = [
    "$ErrorActionPreference = 'Stop'",
    "$scheduler = New-Object -ComObject Schedule.Service",
    "$scheduler.Connect()",
    "$actions = $scheduler.GetFolder('\\').GetTask('Memmy Memory Service').Definition.Actions",
    "if ($actions.Count -ne 1) { exit 2 }",
    "$action = $actions.Item(1)",
    "if ($action.Type -ne 0) { exit 2 }",
    "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$action.Path))"
  ].join("; ");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], {
    encoding: "utf8", windowsHide: true, timeout: 10_000
  });
  if (result.status !== 0) return false;
  const encoded = result.stdout.trim();
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
  const command = Buffer.from(encoded, "base64").toString("utf8");
  // Do not rewrite a task belonging to another home or an already hidden host.
  const normalize = (value: string) => value.replace(/^"|"$/g, "").replace(/\//g, "\\").toLowerCase();
  return normalize(command) === normalize(launcherPaths(home).command);
}

function tryRepairLegacyWindowsTaskRegistration(home: string, serviceHome: string): void {
  try {
    registerAndStartUserService(home, serviceHome, false);
  } catch (error) {
    // Desktop explicitly owns startup when registration was skipped. A task
    // ACL must not invalidate its installed runtime or prevent child startup.
    console.warn("Optional Windows Memory task update failed: " + (error instanceof Error ? error.message : String(error)));
  }
}

function registerAndStartUserService(home: string, serviceHome: string, start = true): void {
  const launcher = launcherPaths(home).command;
  const logs = join(serviceHome, "logs");
  mkdirSyncForLifecycle(logs);
  if (process.platform === "darwin") {
    const plistPath = join(homedir(), "Library", "LaunchAgents", "com.memtensor.memmy-memory.plist");
    mkdirSyncForLifecycle(dirname(plistPath));
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.memtensor.memmy-memory</string>
<key>ProgramArguments</key><array><string>${xmlEscape(launcher)}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${xmlEscape(join(logs, "service.log"))}</string>
<key>StandardErrorPath</key><string>${xmlEscape(join(logs, "service-error.log"))}</string>
</dict></plist>\n`;
    writeFileSyncForLifecycle(plistPath, plist);
    runLifecycle("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/com.memtensor.memmy-memory`], true);
    runLifecycle("launchctl", ["bootstrap", `gui/${process.getuid?.() ?? 0}`, plistPath]);
    runLifecycle("launchctl", ["enable", `gui/${process.getuid?.() ?? 0}/com.memtensor.memmy-memory`]);
    runLifecycle("launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? 0}/com.memtensor.memmy-memory`]);
    return;
  }
  if (process.platform === "linux") {
    const unitPath = join(homedir(), ".config", "systemd", "user", "memmy-memory.service");
    mkdirSyncForLifecycle(dirname(unitPath));
    writeFileSyncForLifecycle(unitPath, `[Unit]\nDescription=Memmy Memory Service\nAfter=network.target\nStartLimitIntervalSec=60s\nStartLimitBurst=5\n\n[Service]\nType=simple\nExecStart=${systemdEscape(launcher)}\nRestart=on-failure\nRestartSec=2\nStandardOutput=append:${join(logs, "service.log")}\nStandardError=append:${join(logs, "service-error.log")}\n\n[Install]\nWantedBy=default.target\n`);
    runLifecycle("systemctl", ["--user", "daemon-reload"]);
    runLifecycle("systemctl", ["--user", "enable", "--now", "memmy-memory.service"]);
    return;
  }
  if (process.platform === "win32") {
    const taskPath = join(serviceHome, "service-task.xml");
    const host = join(process.env.SystemRoot || "C:\\Windows", "System32", "wscript.exe");
    const args = `/B /Nologo /E:JScript "${launcherPaths(home).hidden!}"`;
    // schtasks imports XML as Unicode; its declaration must match the UTF-16
    // bytes, including a BOM so non-ASCII installation paths stay intact.
    writeFileSyncForLifecycle(taskPath, `\uFEFF<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
<Principals><Principal id="User"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>
<Actions Context="User"><Exec><Command>${xmlEscape(host)}</Command><Arguments>${xmlEscape(args)}</Arguments></Exec></Actions>
</Task>\n`, "utf16le");
    runLifecycle("schtasks", ["/Create", "/TN", "Memmy Memory Service", "/XML", taskPath, "/F"]);
    if (start) runLifecycle("schtasks", ["/Run", "/TN", "Memmy Memory Service"]);
    return;
  }
  throw new Error(`unsupported platform: ${process.platform}`);
}

function stopUserService(): void {
  if (process.platform === "darwin") {
    runLifecycle("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/com.memtensor.memmy-memory`], true);
  } else if (process.platform === "linux") {
    runLifecycle("systemctl", ["--user", "stop", "memmy-memory.service"], true);
  } else if (process.platform === "win32") {
    runLifecycle("schtasks", ["/End", "/TN", "Memmy Memory Service"], true);
  }
}

function runLifecycle(command: string, args: string[], allowFailure = false): void {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr?.trim() || result.stdout?.trim() || result.error?.message || "unknown error"}`);
  }
}

class MemoryAuthenticationError extends Error {}

async function waitForRuntimeHealth(
  endpoint: string,
  expectedVersion: string,
  timeoutMs: number,
  expectedBuildId?: string,
  configPath?: string,
  explicitToken?: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "service did not respond";
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const requestTimeoutMs = Math.max(1, Math.min(1_000, remainingMs));
    try {
      const response = await fetch(`${endpoint.replace(/\/$/, "")}/api/v1/health`, { signal: AbortSignal.timeout(requestTimeoutMs) });
      if (response.ok) {
        const health = await response.json() as Record<string, unknown>;
        if (
          health.ok === true
          && health.protocolVersion === MEMORY_PROTOCOL_VERSION
          && (health.serviceVersion === expectedVersion || health.version === expectedVersion)
          && (!expectedBuildId || health.buildId === expectedBuildId)
          && health.status !== "starting" && health.status !== "upgrading"
        ) {
          const token = explicitToken || loadCliMemoryConfig(configPath, endpoint).config.token || "";
          const authentication = await probeMemoryAuthentication(endpoint, token).catch((cause) => {
            throw new MemoryAuthenticationError("Memory activation rejected: service authentication could not be verified", { cause });
          });
          if (authentication === "authenticated") return;
          if (authentication !== "starting") throw new MemoryAuthenticationError(`Memory activation rejected: service authentication is ${authentication}`);
          lastError = "service is still starting";
        } else if (health.protocolVersion !== MEMORY_PROTOCOL_VERSION) {
          lastError = `service reported protocol ${String(health.protocolVersion)}`;
        } else {
          lastError = `service reported version ${String(health.serviceVersion ?? health.version)}, build ${String(health.buildId)}`;
        }
      } else {
        lastError = `health returned HTTP ${response.status}`;
      }
    } catch (error) {
      if (error instanceof MemoryAuthenticationError) throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
    const delayMs = Math.min(250, Math.max(0, deadline - Date.now()));
    if (delayMs <= 0) break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
  }
  throw new Error(`Memory ${expectedVersion} failed its activation health check: ${lastError}`);
}

async function cleanupFailedFirstInstall(input: {
  currentPath: string;
  installationPath: string;
  launcher: { command: string; script: string; hidden?: string };
  runtimeDir: string;
  runtimeCreated: boolean;
  serviceHome: string;
  unregisterService: boolean;
}): Promise<void> {
  if (input.unregisterService) {
    await removeUserServiceRegistration();
  }
  await Promise.all([
    rm(input.currentPath, { force: true }).catch(() => undefined),
    rm(input.launcher.command, { force: true }).catch(() => undefined),
    rm(input.launcher.script, { force: true }).catch(() => undefined),
    ...(input.launcher.hidden ? [rm(input.launcher.hidden, { force: true }).catch(() => undefined)] : []),
    rm(join(input.serviceHome, "service-task.xml"), { force: true }).catch(() => undefined),
    rm(input.installationPath, { force: true }).catch(() => undefined),
    rm(join(input.serviceHome, "runtime.json"), { force: true }).catch(() => undefined),
    ...(input.runtimeCreated
      ? [rm(input.runtimeDir, { recursive: true, force: true }).catch(() => undefined)]
      : [])
  ]);
}

async function removeUserServiceRegistration(): Promise<void> {
  if (process.platform === "darwin") {
    runLifecycle("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/com.memtensor.memmy-memory`], true);
    await rm(join(homedir(), "Library", "LaunchAgents", "com.memtensor.memmy-memory.plist"), { force: true }).catch(() => undefined);
    return;
  }
  if (process.platform === "linux") {
    runLifecycle("systemctl", ["--user", "disable", "--now", "memmy-memory.service"], true);
    await rm(join(homedir(), ".config", "systemd", "user", "memmy-memory.service"), { force: true }).catch(() => undefined);
    runLifecycle("systemctl", ["--user", "daemon-reload"], true);
    return;
  }
  if (process.platform === "win32") {
    runLifecycle("schtasks", ["/End", "/TN", "Memmy Memory Service"], true);
    runLifecycle("schtasks", ["/Delete", "/TN", "Memmy Memory Service", "/F"], true);
  }
}

function resolveHealthCheckTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_HEALTH_CHECK_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("healthCheckTimeoutMs must be a positive integer");
  }
  return value;
}
async function acquireInstallLock(path: string): Promise<{ release(): Promise<void> }> {
  await mkdir(dirname(path), { recursive: true });
  const startedAt = Date.now();
  let reclaimed = false;
  for (;;) {
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`, "utf8");
      return { async release() { await handle.close(); await unlink(path).catch(() => undefined); } };
    } catch (error) {
      if (!isNodeError(error) || error.code !== "EEXIST") throw error;
      // An installer that crashed or was killed never runs release(), so its
      // lock file outlives it and would otherwise block every later install.
      // Reclaim it once per call when its owner is gone; a live owner still
      // gets the full wait so concurrent installers stay serialized.
      if (!reclaimed && !(await isInstallLockHeldByLiveOwner(path))) {
        reclaimed = true;
        await unlink(path).catch((unlinkError: unknown) => {
          if (!isNodeError(unlinkError) || unlinkError.code !== "ENOENT") throw unlinkError;
        });
        continue;
      }
      if (Date.now() - startedAt > INSTALL_LOCK_TIMEOUT_MS) throw new Error(`timed out waiting for installer lock: ${path}`);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
  }
}

/**
 * Reports whether an existing installer lock still belongs to a running process.
 *
 * A lock whose pid cannot be read counts as abandoned once it is older than the
 * write grace period: interrupted writes can leave the file empty, and holding
 * the install back on an unreadable lock strands the runtime with no recovery.
 * @param path Path of the lock file to inspect.
 * @returns Whether the recorded owner process is still alive.
 */
async function isInstallLockHeldByLiveOwner(path: string): Promise<boolean> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    // The owner released the lock while it was being inspected.
    if (isNodeError(error) && error.code === "ENOENT") return false;
    throw error;
  }
  const pid = Number.parseInt(contents.trim(), 10);
  if (Number.isInteger(pid) && pid > 0) {
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM means the pid is live but owned by another user.
      return isNodeError(error) && error.code === "EPERM";
    }
  }
  // The pid is missing or unreadable. Between open() and writeFile() the lock
  // exists with no owner recorded, so treat it as live until it is old enough
  // that the writing process must have failed.
  const age = await installLockAgeMs(path);
  return age !== undefined && age < INSTALL_LOCK_WRITE_GRACE_MS;
}

async function installLockAgeMs(path: string): Promise<number | undefined> {
  try {
    return Date.now() - (await stat(path)).mtimeMs;
  } catch (error) {
    // A vanished lock is released, not abandoned.
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) { if (isNodeError(error) && error.code === "ENOENT") return undefined; throw error; }
}

export function runtimeTarget(platform: NodeJS.Platform, arch: string): string {
  const platformName = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : undefined;
  const archName = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : undefined;
  if (!platformName || !archName) throw new Error(`unsupported platform: ${platform}-${arch}`);
  return `${platformName}-${archName}`;
}

/** Use the same character ordering as Desktop without relaxing manifest validation. */
export function compareVersions(left: string, right: string): number {
  if (!validVersion(left)) throw new Error(`invalid semantic version: ${left}`);
  if (!validVersion(right)) throw new Error(`invalid semantic version: ${right}`);
  return left === right ? 0 : left < right ? -1 : 1;
}

function validVersion(value: unknown): value is string { return typeof value === "string" && SEMANTIC_VERSION_PATTERN.test(value); }
function resolveHome(value: string): string { return resolve(value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value); }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function isNodeError(error: unknown): error is NodeJS.ErrnoException { return error instanceof Error && "code" in error; }
function shellQuote(value: string): string { return "'" + value.replace(/'/g, "'\\''") + "'"; }
function systemdEscape(value: string): string { return value.replace(/([\\"\s])/g, "\\$1"); }
function xmlEscape(value: string): string { return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function mkdirSyncForLifecycle(path: string): void { mkdirSync(path, { recursive: true }); }
function writeFileSyncForLifecycle(path: string, value: string, encoding: "utf8" | "utf16le" = "utf8"): void { writeFileSync(path, value, { encoding, mode: 0o600 }); }
