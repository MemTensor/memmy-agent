/**
 * Launch entry points for DeepSeek Harness (DSH below).
 *
 * <p>DSH has two entry points, and the conditions for running ACP differ between them:</p>
 *
 * <ul>
 *   <li>Desktop app: {@code /Applications/DeepSeek Harness.app} bundles a complete dsh (inside app.asar). Its Node
 *   can read asar, so the bundled {@code bin.js} is passed as an argument and the app itself runs as Node
 *   ({@code ELECTRON_RUN_AS_NODE=1}). Every desktop release ships the built-in {@code acp} profile.</li>
 *   <li>Command line: a global {@code dsh} needs 0.2.0 or later to have the {@code acp} profile; earlier versions
 *   exit immediately reporting that the profile does not exist when given {@code --profile acp}.</li>
 * </ul>
 *
 * <p>The model is the trickier part: {@code @deepseek-ai/dsh-acp} inside the {@code acp} profile defaults to
 * {@code deepseek-official / deepseek-v4-flash} and reports "no API key" without an official key. The model the user
 * picked in the desktop app is written to {@code agent-default-model} in
 * {@code ~/.dsh/profiles/desktop/cordis.patch.yml}, and the {@code acp} profile cannot read that patch. So the
 * desktop patch layer is layered on top here, plus a small generated patch that points the acp plugin at the desktop
 * default model — the user installs no CLI and changes no configuration.</p>
 *
 * <p>Credentials are read by dsh itself from {@code ~/.dsh/.credentials.yaml}; Memmy does not touch them.</p>
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { ASSIST_COMMAND_ENV, findExecutable, pathForPlatform, shellLaunch, splitCommandLine } from "./executables.js";

/** Matches the built-in source identifier; the collaboration project's executor records it under this name. */
export const DEEPSEEK_HARNESS_SOURCE_ID = "deepseek_harness";

/** The dsh entry bundled in the desktop app, relative to the asar ({@code Contents/Resources/app.asar} on macOS,
 * {@code resources\app.asar} on Windows). The entry exists there on both platforms, as verified. */
const DESKTOP_DSH_BIN_SEGMENTS = ["dsh", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"] as const;

/** Reading the version must not stall the interface: a slow or hung command line counts as "version unavailable". */
const VERSION_TIMEOUT_MS = 5_000;

export interface DeepSeekHarnessOptions {
  env?: NodeJS.ProcessEnv;
  /** Memmy's own directory: the generated model patch is written under it. Defaults to {@code MEMMY_HOME},
   *  then {@code ~/.memmy}. */
  home?: string;
  /** dsh's home directory. Defaults to {@code DSH_HOME}, then {@code ~/.dsh}. */
  dshHome?: string;
  /** Desktop app locations, searched in order. Defaults to {@code /Applications} and {@code ~/Applications} on
   *  macOS, {@code %LOCALAPPDATA%\Programs} and {@code %ProgramFiles%} on Windows; tests may inject them. */
  appDirs?: readonly string[];
  /** Which platform to search the desktop app on; defaults to the current process. Tests use it to verify the
   *  Windows directory layout. */
  platform?: NodeJS.Platform;
  /** Replaces the existence check for tests only (a Windows `C:\…` cannot be opened on macOS). */
  exists?: (path: string) => boolean;
}

export type DeepSeekHarnessResolution =
  | {
      ok: true;
      /** Where the entry came from: the desktop app, the command line, or an environment override. */
      via: "desktop" | "cli" | "override";
      command: string;
      args: string[];
      /** Environment variables to add (the desktop launch needs {@code ELECTRON_RUN_AS_NODE=1}). */
      env: Record<string, string>;
    }
  | { ok: false; reason: string };

/**
 * The default desktop app locations.
 *
 * <p>macOS uses an {@code .app} bundle; Windows uses a plain directory written by the per-user installer, by default
 * under {@code %LOCALAPPDATA%\Programs\DeepSeek Harness} (verified by measurement), with machine-wide installs
 * landing in {@code %ProgramFiles%}, which is listed as a fallback. The in-package layout differs between the two
 * platforms and is provided by {@link desktopLayout}.</p>
 */
export function defaultHarnessAppDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const path = pathForPlatform(platform);
  if (platform === "win32") {
    const local = env.LOCALAPPDATA?.trim() || path.join(homedir(), "AppData", "Local");
    const directories = [path.join(local, "Programs", "DeepSeek Harness")];
    const programFiles = env.ProgramFiles?.trim();
    if (programFiles) directories.push(path.join(programFiles, "DeepSeek Harness"));
    return directories;
  }
  return ["/Applications/DeepSeek Harness.app", path.join(homedir(), "Applications", "DeepSeek Harness.app")];
}

/** Where "the app itself" and "the asar" sit inside a desktop app directory: the in-package layout differs
 *  between the platforms. */
function desktopLayout(
  bundle: string,
  platform: NodeJS.Platform
): { executable: string; asar: string } {
  const path = pathForPlatform(platform);
  return platform === "win32"
    ? { executable: path.join(bundle, "DeepSeek Harness.exe"), asar: path.join(bundle, "resources", "app.asar") }
    : {
        executable: path.join(bundle, "Contents", "MacOS", "DeepSeek Harness"),
        asar: path.join(bundle, "Contents", "Resources", "app.asar")
      };
}

/**
 * Finds DSH's entry point with no profile-related arguments attached, and explains why when it is not found.
 *
 * <p>Order: environment override, desktop app, then the command line (when its version supports acp). The environment
 * override keeps its previous behavior: the value is split on whitespace into a command and its arguments, and nothing
 * else is appended.</p>
 */
export function resolveDeepSeekHarness(options: DeepSeekHarnessOptions = {}): DeepSeekHarnessResolution {
  const env = options.env ?? process.env;
  const override = env[ASSIST_COMMAND_ENV(DEEPSEEK_HARNESS_SOURCE_ID)]?.trim();
  if (override) {
    const [command, ...args] = splitCommandLine(override);
    if (!command) return { ok: false, reason: "启动命令是空的" };
    return { ok: true, via: "override", command, args, env: {} };
  }

  const desktop = findDesktopHarness(options);
  if (desktop) return { ok: true, via: "desktop", ...desktop };

  const cli = findExecutable("dsh", env);
  if (!cli) {
    return { ok: false, reason: "没有找到 DeepSeek Harness 桌面版，也没有找到 dsh 命令行" };
  }
  if (!supportsAcpProfile(cli, env)) {
    return { ok: false, reason: "dsh 命令行版本太旧：0.2.0 及以上才支持协助要用的 acp 模式" };
  }
  return { ok: true, via: "cli", command: cli, args: [], env: {} };
}

/**
 * The command, arguments and environment variables used for the actual launch: append {@code --profile acp} after the
 * entry, then layer the available model patches on top. Returns the reason when DSH is not found.
 */
export function deepSeekHarnessLaunch(options: DeepSeekHarnessOptions = {}): DeepSeekHarnessResolution {
  const resolved = resolveDeepSeekHarness(options);
  if (!resolved.ok) return resolved;
  // An environment override is written out in full by whoever sets it, so no argument is appended for them
  // (previous behavior preserved).
  if (resolved.via === "override") return resolved;
  return { ...resolved, args: [...resolved.args, "--profile", "acp", ...acpArgs(options)] };
}

/** The dsh bundled in the desktop app: the app itself runs as Node, with the bundled bin.js as the first argument. */
function findDesktopHarness(
  options: DeepSeekHarnessOptions
): { command: string; args: string[]; env: Record<string, string> } | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  for (const appDir of options.appDirs ?? defaultHarnessAppDirs(platform, env)) {
    const bundle = appDir.replace(/[\\/]+$/u, "");
    const { executable, asar } = desktopLayout(bundle, platform);
    // A plain Node always gets false from existsSync inside an asar, so only two facts are checked: the app exists
    // and the asar exists. The in-package path is stable across versions, and handing it to the desktop app's own
    // Node as an argument is enough to read it.
    if (!exists(executable) || !exists(asar)) continue;
    return {
      command: executable,
      args: [pathForPlatform(platform).join(asar, ...DESKTOP_DSH_BIN_SEGMENTS)],
      env: { ELECTRON_RUN_AS_NODE: "1" }
    };
  }
  return null;
}

/**
 * Patches the acp profile layers: the desktop patch layer (which carries the user's model provider configuration) and
 * the model patch Memmy generates. With no desktop patch, no argument is added and DSH uses its own default.
 */
function acpArgs(options: DeepSeekHarnessOptions): string[] {
  const desktopPatch = join(dshHome(options), "profiles", "desktop", "cordis.patch.yml");
  if (!existsSync(desktopPatch)) return [];
  const args = ["--patch", desktopPatch];
  const model = readDefaultModel(desktopPatch);
  const generated = model ? writeAcpModelPatch(options, model) : null;
  if (generated) args.push("--patch", generated);
  return args;
}

/** dsh home directory: respects {@code DSH_HOME}. */
function dshHome(options: DeepSeekHarnessOptions): string {
  const env = options.env ?? process.env;
  return options.dshHome?.trim() || env.DSH_HOME?.trim() || join(homedir(), ".dsh");
}

/** Memmy's own directory: kept alongside the adapters (see ./adapters), so uninstalling Memmy clears it too. */
function memmyHome(options: DeepSeekHarnessOptions): string {
  const env = options.env ?? process.env;
  return options.home?.trim() || env.MEMMY_HOME?.trim() || join(homedir(), ".memmy");
}

export interface DshDefaultModel {
  provider: string;
  model: string;
}

/**
 * Reads the default model from the desktop patch layer: the {@code provider} and {@code model} of
 * {@code agent-default-model}. When it cannot be read (a corrupt file, nothing configured, or a changed format) null
 * is returned and no model patch is generated.
 */
export function readDefaultModel(path: string): DshDefaultModel | null {
  let entries: unknown;
  try {
    // The desktop patch allows `!!js` expressions: parsing them into a string is enough, no evaluation is needed, and
    // warnings must not be written to the log.
    entries = parseYaml(readFileSync(path, "utf8"), { logLevel: "silent" });
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { id?: unknown; config?: unknown };
    if (record.id !== "agent-default-model") continue;
    const config = record.config as { provider?: unknown; model?: unknown } | undefined;
    const provider = typeof config?.provider === "string" ? config.provider.trim() : "";
    const model = typeof config?.model === "string" ? config.model.trim() : "";
    return provider && model ? { provider, model } : null;
  }
  return null;
}

/** Points the acp plugin at the desktop app's default model and writes it into Memmy's own directory; unchanged
 *  content is not rewritten. */
function writeAcpModelPatch(options: DeepSeekHarnessOptions, model: DshDefaultModel): string | null {
  const file = join(memmyHome(options), "assist", "dsh-acp.patch.yml");
  const content = stringifyYaml([
    {
      id: "acp",
      name: "@deepseek-ai/dsh-acp",
      config: { provider: model.provider, model: model.model }
    }
  ]);
  try {
    if (existsSync(file) && readFileSync(file, "utf8") === content) return file;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    return file;
  } catch {
    // If it cannot be written, fall back to DSH's own default model: at least the run starts, and the failure reason
    // then comes from DSH itself.
    return null;
  }
}

/** Cache of version-check results: {@code dsh --version} runs once per executable (keyed by real path and
 *  modification time). */
const VERSION_CACHE = new Map<string, boolean>();

/** Whether this command-line dsh has the {@code acp} profile: built in from 0.2.0 on; an unreadable version
 *  counts as absent. */
function supportsAcpProfile(command: string, env: NodeJS.ProcessEnv): boolean {
  const key = versionCacheKey(command);
  const cached = VERSION_CACHE.get(key);
  if (cached !== undefined) return cached;
  const version = readVersion(command, env);
  const ok = version !== null && versionAtLeast(version, [0, 2, 0]);
  VERSION_CACHE.set(key, ok);
  return ok;
}

function versionCacheKey(command: string): string {
  try {
    const real = realpathSync(command);
    const stat = statSync(real);
    return `${real}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return command;
  }
}

function readVersion(command: string, env: NodeJS.ProcessEnv): number[] | null {
  try {
    // On Windows the command-line dsh may be `dsh.cmd`, and execFile cannot run a batch file directly, so it goes
    // through cmd.exe as well.
    const launch = shellLaunch(command, ["--version"], { env });
    const output = execFileSync(launch.command, launch.args, {
      encoding: "utf8",
      timeout: VERSION_TIMEOUT_MS,
      env,
      stdio: ["ignore", "pipe", "ignore"],
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    });
    const match = /(\d+)\.(\d+)\.(\d+)/u.exec(String(output));
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  } catch {
    return null;
  }
}

function versionAtLeast(version: readonly number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < minimum.length; index += 1) {
    const actual = version[index] ?? 0;
    const required = minimum[index] ?? 0;
    if (actual !== required) return actual > required;
  }
  return true;
}
