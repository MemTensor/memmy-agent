/**
 * The executor's runtime component (ACP adapter): installed on demand so users never have to do it themselves.
 *
 * <p>Six built-in agents support ACP natively (Cursor, OpenCode, OpenClaw, Hermes, QwenWork and DeepSeek Harness),
 * so their own programs can be launched directly. The other three — Claude Code, Codex and Pi — need an adapter
 * layer that translates ACP into their own interfaces. Adapters are not shipped with the installer: after
 * authorization Memmy installs them itself under {@code ~/.memmy/assist/adapters}, reuses the one it installed,
 * and owns the upgrade path.</p>
 *
 * <p>An install failure must never be silent: the other side clicking allow and then waiting forever is the worst
 * outcome. The failure reason is delivered back to both sides as the failure of this run, and it names which
 * agent's runtime component was not ready.</p>
 */
import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants as fsConstants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { findExecutable, shellLaunch } from "./executables.js";
import { installPackages, type PackageRequest } from "./npm-install.js";

/** An agent that needs an adapter: its npm package, the executable name to run, and the minimum usable version. */
export interface AssistAdapter {
  sourceId: string;
  /** Name shown in the interface; failure reasons have to say which agent it was. */
  name: string;
  /** Package name with version (`@scope/name@1.2.3`): the single string handed to the system npm. */
  package: string;
  /** Package name alone: used to build the install directory and find the in-package entry. */
  packageName: string;
  /** Executable name the package provides; once installed it is looked up in node_modules/.bin. */
  bin: string;
  /** The JS actually run from inside the package: executed by the runtime Memmy already ships, so no node install
   *  is required. */
  entry: string;
  /** Which packages this adapter's own code needs; the engine itself is not here
   *  (see {@link ADAPTER_ENGINE_PACKAGES}). */
  packages: readonly PackageRequest[];
  /** Packages provided by an agent already installed on this machine: kept out of Memmy's directory to avoid
   *  downloading hundreds of MB. */
  enginePackages: readonly string[];
}

/**
 * Only the three agents that lack native ACP support need an adapter; the others use their own entry directly.
 *
 * <p>An empty {@code packages} means this entry does not yet use the npm-free install path (the dependency tree
 * against the upstream version has not been verified), so it keeps using the system npm while still preferring a
 * bundled copy when one exists.</p>
 */
export const ASSIST_ADAPTERS: readonly AssistAdapter[] = [
  {
    sourceId: "claude_code",
    name: "Claude Code",
    package: "@agentclientprotocol/claude-agent-acp@^0.100.0",
    packageName: "@agentclientprotocol/claude-agent-acp",
    // After the rename the package ships two executable names; the recipe uses the new one.
    bin: "claude-agent-acp",
    entry: "dist/index.js",
    packages: [],
    enginePackages: []
  },
  {
    sourceId: "codex",
    name: "Codex",
    package: "@agentclientprotocol/codex-acp@^2.12.0",
    packageName: "@agentclientprotocol/codex-acp",
    bin: "codex-acp",
    entry: "dist/index.js",
    // The adapter's own code is only a few MB; `@openai/codex` (the engine, whose Windows archive unpacks to
    // 450–523 MB) comes from the copy already on this machine, pointed to by CODEX_PATH at run time, so it is never
    // downloaded. That local copy can be the CLI, or the engine bundled in the ChatGPT desktop app (see
    // desktopBundledEngine in ./executables).
    //
    // Version pinned to 2.12.0: it declares an engine dependency of `@openai/codex@^0.171.0`, the same app-server
    // protocol line as the 0.171.0 measured in the desktop app; 2.7.0 was written against 0.166, where the handshake
    // passes but later methods may not line up.
    packages: [{ name: "@agentclientprotocol/codex-acp", version: "2.12.0" }],
    enginePackages: ["@openai/codex"]
  },
  {
    sourceId: "pi",
    name: "Pi",
    package: "pi-acp@^0.0.34",
    packageName: "pi-acp",
    bin: "pi-acp",
    entry: "dist/index.js",
    packages: [],
    enginePackages: []
  }
];

/** Install timeout: npm goes over the network and a cold start can be slow, but a run must never hang on it. */
const INSTALL_TIMEOUT_MS = 180_000;

export interface AdapterInstallResult {
  /** Absolute path of the installed (or already present) executable; null when the install did not succeed. */
  executable: string | null;
  /** Whether an install actually ran this time. */
  installed: boolean;
  /** Why it was not installed; shown to both sides as is. */
  failure?: string;
  /** The adapter package's own entry (run with Memmy's runtime rather than the system node). */
  entry?: string | null;
}

/**
 * The copy Memmy can prepare itself: pre-bundled in the installer (`<resources>/assist-adapters`), or pointed
 * elsewhere through an environment variable for testing and troubleshooting.
 */
export function bundledAdaptersDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MEMMY_ASSIST_ADAPTERS_DIR?.trim();
  if (override) return override;
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  return resources ? join(resources, "assist-adapters") : "";
}

/** Package entry inside the bundled directory: adapters are shipped with the installer, so the first run needs no
 *  network. */
export function bundledAdapterPath(adapter: AssistAdapter, env: NodeJS.ProcessEnv = process.env): string | null {
  const root = bundledAdaptersDirectory(env);
  if (!root) return null;
  return packageEntry(join(root, "node_modules"), adapter);
}

/** The entry JS inside an adapter package: `node_modules/<package>/<entry>`. */
function packageEntry(nodeModules: string, adapter: AssistAdapter): string | null {
  const candidate = join(nodeModules, adapter.packageName, adapter.entry);
  return existsSync(candidate) ? candidate : null;
}

/** Where adapters are installed: alongside the assist's local state, so uninstalling Memmy clears it too. */
export function adaptersDirectory(home = process.env.MEMMY_HOME?.trim() || join(homedir(), ".memmy")): string {
  return join(home, "assist", "adapters");
}

export function adapterFor(sourceId: string): AssistAdapter | null {
  return ASSIST_ADAPTERS.find((adapter) => adapter.sourceId === sourceId) ?? null;
}

/**
 * An adapter that is already installed: the file in node_modules/.bin must exist and be executable to count.
 *
 * <p>Existing does not mean runnable: `.bin` holds a symlink to the package's `dist/index.js`, and npm only sets the
 * executable bit on that target in some cases. The same package with the same npm (10.9.8) came out as `-rwxr-xr-x`
 * in a clean directory, but as `-rw-r--r--` in a directory holding a stale `package-lock.json` (where `npm install`
 * considers itself up to date and rewrites nothing); spawning that symlink then fails with EACCES, surfacing as "this
 * agent cannot be started". So the executable bit is restored here: when that works the adapter is used as is, and
 * only when it cannot be restored (a read-only filesystem, for example) is the install treated as missing so it gets
 * reinstalled.</p>
 */
export function installedAdapterPath(adapter: AssistAdapter, home?: string): string | null {
  const binDir = join(adaptersDirectory(home), "node_modules", ".bin");
  // On Windows npm installs a `name.cmd` wrapper plus a same-named script for posix shells; the latter cannot run
  // on Windows, so `.cmd` is looked up first. macOS and Linux have a single plain file, which is used as is.
  const names = process.platform === "win32"
    ? [`${adapter.bin}.cmd`, `${adapter.bin}.exe`, adapter.bin]
    : [adapter.bin];
  for (const name of names) {
    const candidate = join(binDir, name);
    if (existsSync(candidate) && ensureExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Ensures this executable can be run: follow the symlink to the real file and restore the executable bit when it is
 * missing. Returns whether it is usable — Windows has no executable bit, so it counts as usable right away.
 */
function ensureExecutable(path: string): boolean {
  if (process.platform === "win32") return true;
  try {
    const target = realpathSync(path);
    if ((statSync(target).mode & 0o111) === 0) chmodSync(target, 0o755);
    accessSync(target, fsConstants.X_OK);
    return true;
  } catch {
    // Could not be restored (read-only filesystem, no permission, broken symlink): treat it as not installed
    // and let a reinstall handle it.
    return false;
  }
}

/**
 * Adapters currently being installed: a single install requested by several concurrent runs happens once.
 * Troubleshooting requests now run concurrently, and when two people happen to pick the same agent, two npm
 * installs writing into the same node_modules would corrupt each other, so they are merged per directory and
 * package.
 */
const installing = new Map<string, Promise<AdapterInstallResult>>();

/**
 * Which adapter copy this agent can use right now: the bundled one comes first (no download), then the previously
 * installed one. Returns the absolute path of the in-package entry, or null when neither exists.
 */
export function adapterEntryPath(
  adapter: AssistAdapter,
  options: { home?: string; env?: NodeJS.ProcessEnv } = {}
): string | null {
  const env = options.env ?? process.env;
  const bundled = bundledAdapterPath(adapter, env);
  if (bundled) return bundled;
  return packageEntry(join(adaptersDirectory(options.home), "node_modules"), adapter);
}

/**
 * The command used to launch the adapter: Memmy's own runtime executes the in-package entry, so node does not have
 * to exist on this machine.
 *
 * <p>With `ELECTRON_RUN_AS_NODE=1` the packaged Memmy executable is a complete Node, the same approach the Memory
 * runtime already takes (`App/shell/desktop/src/main/runtime-services.ts`). Only the `.bin` script written by older
 * installs (which has no in-package entry) is executed directly.</p>
 */
export interface AdapterLaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export function adapterLaunch(
  adapter: AssistAdapter,
  options: { home?: string; env?: NodeJS.ProcessEnv } = {}
): AdapterLaunchSpec | null {
  const entry = adapterEntryPath(adapter, options);
  if (entry) {
    return { command: process.execPath, args: [entry], env: { ELECTRON_RUN_AS_NODE: "1" } };
  }
  const executable = installedAdapterPath(adapter, options.home);
  return executable ? { command: executable, args: [] } : null;
}

/**
 * Makes sure this agent's adapter is usable: the bundled copy, the installed copy, or an install run now.
 * Only agents that need an adapter get here; native ACP agents return null to signal that nothing is needed.
 */
export async function ensureAdapter(
  sourceId: string,
  options: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    onInstalling?: () => void;
    onProgress?: (message: string) => void;
    /** Test injection: supply a fetch that fails so the "cannot install" branch is exercised without network access. */
    fetch?: typeof fetch;
    registry?: string;
  } = {}
): Promise<AdapterInstallResult | null> {
  const adapter = adapterFor(sourceId);
  if (!adapter) return null;
  const env = options.env ?? process.env;
  // A previously installed copy (including older installs that only have `.bin`) is used directly, with no install run.
  const installed = installedAdapterPath(adapter, options.home);
  const entry = adapterEntryPath(adapter, { env, ...(options.home === undefined ? {} : { home: options.home }) });
  if (installed || entry) {
    return { executable: installed ?? entry, installed: false, entry };
  }

  const directory = adaptersDirectory(options.home);

  const key = `${directory}:${adapter.package}`;
  let installation = installing.get(key);
  if (!installation) {
    // Tell the interface what is happening now: an install can take a dozen seconds, and a silent wait reads as a
    // freeze. Say it once, only when an install really starts: the other runs waiting on the same install need no
    // repeated notice.
    options.onInstalling?.();
    installation = runInstall(adapter, directory, env, options)
      .finally(() => installing.delete(key));
    installing.set(key, installation);
  }
  return await installation;
}

/** Runs one install for real: the npm-free path first, falling back to the system npm on failure, then checks again
 *  whether the entry exists. */
async function runInstall(
  adapter: AssistAdapter,
  directory: string,
  env: NodeJS.ProcessEnv,
  options: {
    home?: string;
    onProgress?: (message: string) => void;
    fetch?: typeof fetch;
    registry?: string;
  }
): Promise<AdapterInstallResult> {
  const failures: string[] = [];
  if (adapter.packages.length) {
    try {
      await installPackages({
        root: directory,
        packages: adapter.packages,
        // Skip the engine only when this machine really has a copy: users without the Codex CLI who rely on the
        // ChatGPT desktop app can already run with the engine inside it (see desktopBundledEngine in ./executables),
        // and anyone with neither must not be left with "this machine has no npm", so the engine is installed too.
        skip: enginePackagesPresent(adapter, env),
        signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.registry ? { registry: options.registry } : {}),
        ...(options.onProgress
          ? { onInstalled: (name, version) => options.onProgress?.(`准备 ${adapter.name} 的运行组件：${name}@${version}`) }
          : {})
      });
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  const entry = adapterEntryPath(adapter, { env, ...(options.home === undefined ? {} : { home: options.home }) });
  if (entry) {
    return { executable: installedAdapterPath(adapter, options.home) ?? entry, installed: true, entry };
  }
  // The npm-free path failed (a proxy requirement on the other side, for example): retry with the system npm
  // when one exists, the same path as before.
  const npmFailure = await runNpmInstall(adapter, directory, env);
  const executable = installedAdapterPath(adapter, options.home);
  const entryAfterNpm = adapterEntryPath(adapter, { env, ...(options.home === undefined ? {} : { home: options.home }) });
  if (executable || entryAfterNpm) {
    return { executable: executable ?? entryAfterNpm, installed: true, entry: entryAfterNpm };
  }
  const reason = [npmFailure, ...failures].filter((item): item is string => Boolean(item)).join("；");
  return {
    executable: null,
    installed: true,
    entry: null,
    failure: reason || `没能准备好 ${adapter.name} 的运行组件`
  };
}

/**
 * `npm install --prefix <directory> <package>`: installs into Memmy's own directory and leaves the user's global npm
 * alone.
 * When npm is missing (the packaged app ships no Node) the reason is one people can read directly.
 *
 * <p>On Windows npm is `npm.cmd`, which Node cannot spawn directly, so {@link shellLaunch} hands it to cmd.exe; when
 * it cannot be resolved the bare command name goes to cmd so it looks it up with its own PATH and PATHEXT. macOS and
 * Linux keep the direct spawn, unchanged.</p>
 */
function runNpmInstall(adapter: AssistAdapter, directory: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    const args = [
      "install",
      "--prefix", directory,
      "--no-audit", "--no-fund", "--loglevel=error",
      adapter.package
    ];
    const npm = process.platform === "win32" ? findExecutable("npm", env) : null;
    const launch = shellLaunch(npm ?? "npm", args, { always: process.platform === "win32", env });
    const child = spawn(launch.command, launch.args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-1_000);
    });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve(`准备 ${adapter.name} 的运行组件超时`);
    }, INSTALL_TIMEOUT_MS);

    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(error.code === "ENOENT"
        ? `这台电脑没有 npm，装不了 ${adapter.name} 的运行组件`
        : `装 ${adapter.name} 的运行组件失败：${error.message}`);
    });

    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(null);
      else resolve(`装 ${adapter.name} 的运行组件失败：${lastLine(stderr) || `npm 退出码 ${code}`}`);
    });
  });
}

/**
 * How many of these engine packages this machine already has.
 *
 * <p>The adapter does not bundle engines (unpacked they run to hundreds of MB) and uses the local copy by default.
 * That local copy is not necessarily on the command line: the Codex engine may also live in the ChatGPT desktop app
 * (see desktopBundledEngine in ./executables). With neither present it must not be skipped, because skipping amounts
 * to telling the user to install the CLI themselves, which most people never do.</p>
 */
function enginePackagesPresent(adapter: AssistAdapter, env: NodeJS.ProcessEnv): string[] {
  if (!adapter.enginePackages.length) return [];
  const command = ENGINE_PACKAGE_COMMANDS[adapter.sourceId];
  if (!command) return [...adapter.enginePackages];
  return findExecutable(command, env) ? [...adapter.enginePackages] : [];
}

/** Command name for the engine package: when this copy is found, there is no need to download the engine. */
const ENGINE_PACKAGE_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  codex: "codex"
});

function lastLine(value: string): string {
  const lines = value.trim().split("\n");
  return lines[lines.length - 1]?.trim() ?? "";
}
