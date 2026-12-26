/**
 * Locating executables, plus the environment-variable override for launch commands.
 *
 * <p>This sits in its own layer to avoid a circular dependency: {@link ./recipes} uses it to decide whether an agent
 * can run, while {@link ./deepseek-harness} both finds its own entry point and gets called by recipes.</p>
 *
 * <p>Platform differences are concentrated here: macOS and Linux split PATH on `:` and the command is the file
 * itself; Windows splits PATH on `;`, writes suffix-less command names on PATH, while what can actually be executed is
 * `name.cmd` / `name.exe`, and `.cmd` cannot be spawned from Node directly. Each of these has its own function below so
 * callers never have to think about the platform.</p>
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/**
 * Overrides an agent's launch command: `MEMMY_ASSIST_COMMAND_<SOURCE_ID>=…`, with the value split on whitespace into
 * a command and its arguments. Meant for temporary handling of paths that moved after an upgrade on the other side,
 * without touching code.
 */
export function ASSIST_COMMAND_ENV(sourceId: string): string {
  return `MEMMY_ASSIST_COMMAND_${sourceId.toUpperCase().replace(/[^A-Z0-9]/gu, "_")}`;
}

/**
 * Returns the `node:path` implementation for a platform.
 *
 * <p>The imported `delimiter` / `isAbsolute` / `join` cannot be used directly: those follow the semantics of the
 * **current process** platform, so a test that injects `platform: "win32"` while running on macOS still gets `/` and
 * `:`, and cannot exercise Windows behavior.</p>
 */
export function pathForPlatform(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/**
 * Reads an environment variable: Windows variable names are case-insensitive, while the test objects injected here are
 * plain objects, so both spellings are accepted.
 *
 * <p>Windows environment blocks usually write {@code Path}, and copying with `{...process.env}` yields a plain object
 * with no case-insensitive proxy, so reading only {@code env.PATH} really fails and PATH is lost.</p>
 */
function rawEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct) return direct;
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** Same as above with the value trimmed: directory lists and single values (ComSpec, PATHEXT) use this one. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return rawEnvValue(env, name)?.trim() || undefined;
}

/** Common locations on macOS and Linux: PATH, Homebrew, and the global bins of the various package managers. */
const POSIX_LOOKUP_DIRS: readonly string[] = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  posix.join(homedir(), ".local", "bin"),
  posix.join(homedir(), ".bun", "bin"),
  posix.join(homedir(), ".cargo", "bin"),
  posix.join(homedir(), ".npm-global", "bin")
];

/**
 * Kept for the legacy export: the lookup directories on macOS and Linux.
 * Use {@link lookupDirs} to get directories per platform; Windows has its own list.
 */
export const LOOKUP_DIRS: readonly string[] = POSIX_LOOKUP_DIRS;

/**
 * Each agent's own install locations: the command line is neither on PATH nor in the directory above.
 *
 * <p>Kept separate from the "common directories" of {@link lookupDirs}: those are single directory levels, whereas
 * these are specific subdirectories of one app. Only agents recognized by the protocol need them, so they stay out of
 * the generic lookup and no command search has to walk a trail of nonexistent paths.</p>
 *
 * <p>Codex on Windows comes from the {@code $defaultVisibleBinDir} of the official installer script `install.ps1`
 * ({@code %LOCALAPPDATA%\Programs\OpenAI\Codex\bin}, verified by downloading the actual script), which also adds that
 * directory to the user PATH; but the PATH of the Memmy process is a snapshot from startup, so installing Codex is
 * invisible until Memmy restarts, hence the explicit lookup. The installer's own extraction layout is
 * {@code %USERPROFILE%\.codex\packages\standalone\{releases,current}} (same script), where a `bin\codex.exe` also
 * sits when no shim was installed.</p>
 *
 * <p>Cursor's CLI is installed by its own script to {@code %LOCALAPPDATA%\cursor-agent} (Windows) and
 * {@code ~/.local/bin} (macOS); the {@code resources\app\bin} inside the IDE package only holds editor entry points
 * and no {@code cursor-agent}. Claude Code's native installer puts `claude` in `~/.local/bin` (already among the
 * common directories), while npm and older versions also use `~/.claude/local`.</p>
 *
 * <p>Codex has a third source: the engine bundled in the ChatGPT desktop app (the website download and the Store
 * channel are the same MSIX package). It is not on PATH and not at any of those installer locations; see
 * {@link desktopBundledEngine}.</p>
 */
export function agentDirectories(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (platform === "win32") {
    const path = pathForPlatform("win32");
    const local = envValue(env, "LOCALAPPDATA") ?? path.join(homedir(), "AppData", "Local");
    const profile = envValue(env, "USERPROFILE") ?? homedir();
    return [
      // Where the official Codex Windows installer puts its shim (install.ps1's $defaultVisibleBinDir).
      path.join(local, "Programs", "OpenAI", "Codex", "bin"),
      // Without a shim, the installer leaves the real codex.exe in its own current directory.
      path.join(profile, ".codex", "packages", "standalone", "current", "bin"),
      // The ChatGPT desktop app relocates its bundled engine here at startup (not always present on the Store build;
      // see desktopBundledEngine).
      path.join(local, "OpenAI", "Codex", "bin"),
      path.join(local, "OpenAI", "ChatGPT", "bin"),
      // Non-Store standalone installers put Electron resources under the App directory, with the engine in resources.
      path.join(local, "Programs", "ChatGPT", "resources"),
      path.join(local, "Programs", "Codex", "resources"),
      // Cursor's standalone CLI: the official install script (cursor.com/install) installs it here, with
      // cursor-agent.cmd / cursor-agent.ps1 / agent.cmd and versions\<version>\node.exe inside.
      // The resources\app\bin inside the IDE package only holds entry points such as cursor.cmd and code.cmd
      // and no cursor-agent, so it cannot be the only source (working on macOS was a lucky hit on ~/.local/bin).
      path.join(local, "cursor-agent"),
      // Hermes' official Windows installer publishes its command to %LOCALAPPDATA%\hermes\bin and adds it to the
      // user PATH; Memmy's PATH is a snapshot from startup, so it is unreadable after install until a restart, and
      // the directory is therefore listed explicitly.
      path.join(local, "hermes", "bin")
    ];
  }
  const home = envValue(env, "HOME") ?? homedir();
  return [
    posix.join(home, ".claude", "local"),
    // Cursor's standalone CLI (the official install script drops it in ~/.local/bin; a spare location is listed here).
    posix.join(home, ".local", "bin"),
    // Hermes' uv / curl installers land in ~/.local/bin (already among the common directories); a spare location is
    // listed here as well.
    posix.join(home, ".hermes", "bin")
  ];
}

/**
 * Lookup directories on Windows.
 *
 * <p>Windows has no single location like `/usr/bin`: per-user installers put programs under
 * `%LOCALAPPDATA%\Programs`, the global npm puts its `.cmd` files in `%APPDATA%\npm`, and winget and Store apps have
 * their entry points in `WindowsApps`. The levels below a program name vary per app (`Cursor\resources\app\bin`, for
 * example); those are specific app locations and live in {@link agentDirectories}, while this list stops at the
 * directory level. When something is installed at none of them, the caller reports the failure rather than
 * guessing.</p>
 */
function windowsLookupDirs(env: NodeJS.ProcessEnv): string[] {
  const path = pathForPlatform("win32");
  const local = envValue(env, "LOCALAPPDATA") ?? path.join(homedir(), "AppData", "Local");
  const roaming = envValue(env, "APPDATA") ?? path.join(homedir(), "AppData", "Roaming");
  const profile = envValue(env, "USERPROFILE") ?? homedir();
  const dirs = [
    // Where per-user installers (Cursor, VS Code, the various Electron apps) install by default.
    path.join(local, "Programs"),
    // Command entry points for winget and Microsoft Store apps.
    path.join(local, "Microsoft", "WindowsApps"),
    // The global npm bin: on Windows npm installs commands as `.cmd` files here.
    path.join(roaming, "npm"),
    // Global bins of other package managers, mirroring that macOS list.
    path.join(local, "pnpm"),
    path.join(profile, ".bun", "bin"),
    path.join(profile, ".cargo", "bin"),
    path.join(profile, ".local", "bin")
  ];
  for (const name of ["ProgramFiles", "ProgramFiles(x86)"]) {
    const value = envValue(env, name);
    if (value) dirs.push(value);
  }
  return dirs;
}

/** Returns the common directories per platform: Windows gets only its own list, everything else keeps the
 *  original one. */
export function lookupDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  return platform === "win32" ? windowsLookupDirs(env) : [...POSIX_LOOKUP_DIRS];
}

/**
 * Splits a directory list such as PATH for a platform.
 *
 * <p>POSIX directory names may contain spaces, so only empty entries are dropped and nothing is trimmed; Windows PATH
 * often carries stray spaces and wrapping quotes (legacy values from the registry), and paths assembled without
 * stripping them cannot be opened.</p>
 */
export function splitPathList(value: string | undefined, platform: NodeJS.Platform = process.platform): string[] {
  const parts = (value ?? "").split(pathForPlatform(platform).delimiter);
  if (platform !== "win32") return parts.filter(Boolean);
  return parts
    .map((dir) => dir.trim().replace(/^"(.*)"$/u, "$1").trim())
    .filter(Boolean);
}

/** Joins a directory list per platform. */
export function joinPathList(dirs: readonly string[], platform: NodeJS.Platform = process.platform): string {
  return dirs.join(pathForPlatform(platform).delimiter);
}

/** The `PATHEXT` default on Windows: used when the environment variable is missing. */
const DEFAULT_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"];

/** The suffixes this machine can execute directly. */
function pathextList(env: NodeJS.ProcessEnv): string[] {
  const raw = envValue(env, "PATHEXT");
  const list = (raw ? raw.split(";") : []).map((ext) => ext.trim()).filter(Boolean);
  return list.length > 0 ? list : DEFAULT_PATHEXT;
}

/**
 * The file names to try for one candidate path: on Windows the command name carries no suffix, and what actually exists
 * is `name.cmd` / `name.exe`.
 *
 * <p>The order has to match cmd's own: try suffixes from {@code PATHEXT} first and the suffix-less original name only
 * at the end. It cannot be the other way round — npm's bin-links (`cmd-shim`) write three files for every command:
 * a suffix-less sh script, `.cmd` and `.ps1`. The suffix-less one is for posix shells and spawning it on Windows
 * gives ENOENT, so trying it first selects a file that exists but cannot run, which surfaces in the interface as "this
 * agent is not installed yet" (this was observed in practice).</p>
 *
 * <p>Both the original and lower-case suffixes are tried: `PATHEXT` is conventionally upper case while npm installs
 * files as lower-case `npm.cmd`; the Windows filesystem is case-insensitive so both spellings hit, and running tests
 * on other platforms will not treat a case mismatch as "not found".</p>
 */
function candidatesFor(full: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform !== "win32") return [full];
  const names: string[] = [];
  for (const ext of pathextList(env)) {
    names.push(`${full}${ext}`);
    const lower = ext.toLowerCase();
    if (lower !== ext) names.push(`${full}${lower}`);
  }
  // The original name goes last: it is only usable when it really is a PE executable, which is rare; what is far more
  // common is the sh script npm writes, and it must not get ahead of `.cmd`.
  names.push(full);
  return names;
}

/**
 * Engines bundled in a desktop app: agents installed as apps keep the engine inside their own package, and it is not on
 * the command line at all.
 *
 * <p>Codex is the typical case. The ChatGPT desktop app (the website download and the Store channel are the same MSIX
 * package) keeps the engine at {@code <package directory>\app\resources\codex.exe}. The package directory sits under
 * WindowsApps, whose directory itself cannot be enumerated (ACL denial), while exact paths can be read and executed;
 * the package full name carries a version and changes with automatic app updates, so it is looked up live from the
 * registry's installed package repository instead of hard-coding a version.
 *
 * <p>A machine may also hold runtime packages such as {@code OpenAI.CodexPrimaryRuntime…} that contain no engine, so
 * everything is decided by whether that file exists, never by guessing from the package name.</p>
 */
const DESKTOP_BUNDLED_PACKAGES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  codex: ["OpenAI.Codex", "OpenAI.ChatGPT"]
});

/** Registry repository of installed Windows packages (AppX/MSIX): readable by ordinary users. */
const WINDOWS_PACKAGE_REPOSITORY =
  "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";

/** Cache lifetime for a hit: the package directory only changes when the app is upgraded, so nothing justifies
 *  starting a reg.exe for every lookup. */
const MSIX_CACHE_TTL_MS = 5 * 60_000;
/** Cache lifetime for a miss: the user may be installing the desktop app right now, and it should be recognized as
 *  soon as it is installed, not five minutes later. */
const MSIX_MISS_TTL_MS = 30_000;
const msixEngineCache = new Map<string, { at: number; path: string | null }>();

/** Clears the desktop engine cache: only used in tests. */
export function resetDesktopEngineCache(): void {
  msixEngineCache.clear();
}

/** Reads the output of one registry command; replaced in tests only. */
export type RegistryReader = (args: readonly string[], env: NodeJS.ProcessEnv) => string | null;

/** Runs reg.exe and returns its output; anything unreadable (no such package, registry locked by policy) counts as
 *  nothing. */
export function readRegistry(args: readonly string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const win = pathForPlatform("win32");
  const root = envValue(env, "SystemRoot") ?? envValue(env, "windir") ?? "C:\\Windows";
  try {
    return execFileSync(win.join(root, "System32", "reg.exe"), [...args], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
      env
    });
  } catch {
    return null;
  }
}

/**
 * Where the desktop app's bundled engine is; returns null when the platform is not Windows or when there is no desktop
 * app for this command.
 */
function desktopBundledEngine(
  command: string,
  env: NodeJS.ProcessEnv,
  options: FindExecutableOptions
): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return null;
  const prefixes = DESKTOP_BUNDLED_PACKAGES[command];
  if (!prefixes) return null;
  const exists = options.exists ?? existsSync;
  const key = `${platform}:${command}`;
  const cached = msixEngineCache.get(key);
  // Use the cached path while it still exists; when it is gone (app upgrade, uninstall, another user) look it up again.
  if (cached) {
    const ttl = cached.path === null ? MSIX_MISS_TTL_MS : MSIX_CACHE_TTL_MS;
    if (Date.now() - cached.at < ttl && (cached.path === null || exists(cached.path))) {
      return cached.path;
    }
  }
  const found = findMsixEngine(command, prefixes, env, exists, options.readRegistry ?? readRegistry);
  msixEngineCache.set(key, { at: Date.now(), path: found });
  return found;
}

function findMsixEngine(
  command: string,
  prefixes: readonly string[],
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
  read: RegistryReader
): string | null {
  const win = pathForPlatform("win32");
  const names = new Set<string>();
  for (const prefix of prefixes) {
    const output = read(["query", WINDOWS_PACKAGE_REPOSITORY, "/f", prefix, "/k"], env);
    for (const line of (output ?? "").split(/\r?\n/u)) {
      // Each line is a package key: `HKEY_CURRENT_USER\…\Packages\<package full name>`.
      const name = /\\Packages\\([^\\]+?)\s*$/u.exec(line.trim())?.[1];
      if (name) names.add(name);
    }
  }
  if (!names.size) return null;
  const programFiles = envValue(env, "ProgramFiles");
  // When several versions coexist, use the newest one (an older package may survive an app upgrade).
  for (const name of [...names].sort((left, right) => comparePackageVersion(right, left))) {
    const roots = [
      // Almost all installs live under WindowsApps on the system drive.
      programFiles ? win.join(programFiles, "WindowsApps", name) : null,
      // When it is installed on another drive, or when WindowsApps has been redirected, trust the actual location
      // recorded in the registry.
      readPackageRoot(name, env, read)
    ];
    for (const root of roots) {
      if (!root) continue;
      const candidate = win.join(root, "app", "resources", `${command}.exe`);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function readPackageRoot(name: string, env: NodeJS.ProcessEnv, read: RegistryReader): string | null {
  const output = read(["query", `${WINDOWS_PACKAGE_REPOSITORY}\\${name}`, "/v", "PackageRootFolder"], env);
  const value = /PackageRootFolder\s+REG_[A-Z_]+\s+([^\r\n]+)/u.exec(output ?? "")?.[1]?.trim();
  return value || null;
}

/** The version segment in a package full name: the second underscore-separated part of
 *  `name_26.1120.6357.0_arch__hash`. */
function packageVersion(name: string): number[] {
  return (name.split("_")[1] ?? "").split(".").map((part) => Number(part) || 0);
}

function comparePackageVersion(left: string, right: string): number {
  const a = packageVersion(left);
  const b = packageVersion(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export interface FindExecutableOptions {
  platform?: NodeJS.Platform;
  /**
   * Replaces the existence check in tests only. Windows paths (`C:\…`) cannot be opened on other platforms, so
   * without injection the PATHEXT branch cannot be exercised anywhere else.
   */
  exists?: (path: string) => boolean;
  /** Replaces the registry query in tests only (the desktop app's bundled engine is looked up in the installed
   *  package repository). */
  readRegistry?: RegistryReader;
}

/** Prefer the CLI inside the macOS desktop app so assist uses the engine the app updates. */
function macDesktopCodex(env: NodeJS.ProcessEnv, options: FindExecutableOptions): string | undefined {
  const userApplications = posix.join(envValue(env, "HOME") ?? homedir(), "Applications");
  const bundles = [
    "/Applications/ChatGPT.app",
    posix.join(userApplications, "ChatGPT.app"),
    "/Applications/Codex.app",
    posix.join(userApplications, "Codex.app")
  ];
  const executable = ["Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"];
  return bundles.map((bundle) => posix.join(bundle, ...executable)).find(options.exists ?? isExecutableFile);
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds an executable in PATH and the common directories; returns null when nothing matches.
 *
 * <p>`command` can be a command name (`cursor-agent`) or a path (an engine inside an app bundle). A path is only
 * tested for existence and never resolved through PATH — the engines referenced by recipes live inside app bundles,
 * which only absolute paths can express. On macOS, a Codex command prefers the desktop app's engine.</p>
 */
export function findExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  options: FindExecutableOptions = {}
): string | null {
  const platform = options.platform ?? process.platform;
  const path = pathForPlatform(platform);
  const exists = options.exists ?? existsSync;
  // An absolute path (including Windows `C:\…` and `\\server\share`) is only tested for existence.
  if (path.isAbsolute(command)) return exists(command) ? command : null;
  // Relative forms with a directory (`./bin/tool`) also go to the filesystem: the original implementation treated them
  // as paths, and that must not change into a PATH lookup.
  if (/[\\/]/u.test(command)) return exists(command) ? command : null;
  if (platform === "darwin" && command === "codex") {
    const desktopEngine = macDesktopCodex(env, options);
    if (desktopEngine) return desktopEngine;
  }
  // The whole PATH is not sanitized: POSIX directory names may contain spaces, and the splitting step handles the
  // platform differences.
  const dirs = [
    ...splitPathList(rawEnvValue(env, "PATH"), platform),
    ...lookupDirs(platform, env),
    // The agent's own install locations: reached only when the command is not found on PATH (Codex's Windows
    // installer, Cursor's in-package CLI).
    ...agentDirectories(platform, env)
  ];
  for (const dir of dirs) {
    const full = path.join(dir, command);
    for (const candidate of candidatesFor(full, platform, env)) {
      if (exists(candidate)) return candidate;
    }
  }
  // The desktop app's bundled engine is checked last (Codex inside the ChatGPT desktop app): it costs a registry query,
  // which is only worth spending when the earlier places all came up empty.
  return desktopBundledEngine(command, env, options);
}

/**
 * Splits a command line into a command and its arguments: whitespace-separated, but a quoted section counts as one
 * part.
 *
 * <p>The value of the environment override (`MEMMY_ASSIST_COMMAND_<SOURCE_ID>`) is split by this. Windows default
 * install paths contain spaces (`C:\Program Files\…`), and splitting on whitespace alone would cut the command down
 * to `C:\Program`, making the override fail exactly in the situations that need it. Both single and double quotes
 * are recognized and the quotes themselves are dropped; without quotes the result is identical to plain whitespace
 * splitting.</p>
 */
export function splitCommandLine(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const character of value) {
    if (quote) {
      if (character === quote) quote = null;
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (/\s/u.test(character)) {
      if (started) {
        parts.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += character;
    started = true;
  }
  if (started) parts.push(current);
  return parts;
}

/** How one command actually looks when handed to a child process. */
export interface AssistLaunchSpec {
  command: string;
  args: string[];
  /** The quotes inside the command string are already handled and must be passed verbatim to cmd.exe
   *  (see {@link shellLaunch}). */
  windowsVerbatimArguments?: boolean;
}

export interface ShellLaunchOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /**
   * On Windows, route the command through cmd.exe even without a `.cmd` / `.bat` suffix: npm-installed command line
   * programs appear on PATH with a suffix-less name and only cmd's PATHEXT can resolve them.
   */
  always?: boolean;
  /** Replaces the existence check in tests only (Windows paths like `C:\…` cannot be opened on other platforms). */
  exists?: (path: string) => boolean;
}

/** Script suffixes that only the command interpreter can run. */
const WIN_SHELL_SCRIPT = /\.(?:cmd|bat)$/iu;

/** Quoting inside cmd: wrap the whole segment in quotes and write an inner `"` as `\"`, otherwise a directory with
 *  spaces gets split at the space. */
function winShellQuote(value: string): string {
  return `"${value.replace(/"/gu, '\\"')}"`;
}

/**
 * Turns one command into what the child process will actually execute.
 *
 * <p>Command line programs installed by npm on Windows are all `.cmd` (a batch script), and spawning them from Node
 * directly gives ENOENT. They are handed to `cmd.exe /d /s /c` instead: the command string quotes itself, so spaces in
 * arguments and the `@` or `^` in package names are not split apart, and the quoting passes through verbatim.
 * `shell: true` is not used because Node would join the command and arguments into a single line, breaking arguments
 * whenever a directory contains spaces (`C:\Users\Q Sun\…`).</p>
 *
 * <p>Anything but Windows is returned unchanged, so macOS and Linux behavior stays the same.</p>
 */
export function shellLaunch(
  command: string,
  args: readonly string[],
  options: ShellLaunchOptions = {}
): AssistLaunchSpec {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { command, args: [...args] };
  // A suffix-less command on Windows is not necessarily an executable: npm writes a suffix-less sh script for every
  // bin, while the real entry in the same directory is `name.cmd`. When given a suffix-less path, check for a
  // same-named `.cmd` first and switch to it when present.
  const resolvedCommand = extendWithShellShim(command, options);
  if (!options.always && !WIN_SHELL_SCRIPT.test(resolvedCommand)) return { command: resolvedCommand, args: [...args] };
  const env = options.env ?? process.env;
  const line = [resolvedCommand, ...args].map(winShellQuote).join(" ");
  return {
    command: envValue(env, "ComSpec") ?? "cmd.exe",
    // After `/s`, cmd strips the outermost pair of quotes and what remains is exactly the quoted command.
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true
  };
}

/** Switches a suffix-less command to a same-named `.cmd` when one sits beside it: only that one can be executed by
 *  cmd.exe. */
function extendWithShellShim(command: string, options: ShellLaunchOptions): string {
  // `.cmd` / `.bat` are already batch files and other suffixed names (`.exe`, `.js`) are left alone: only a name whose
  // last segment has no extension can be an npm-written sh script.
  if (WIN_SHELL_SCRIPT.test(command)) return command;
  // Windows paths use backslashes, but callers may pass forward slashes (relative forms) or a mix, so both separators
  // count as boundaries.
  const base = command.slice(Math.max(command.lastIndexOf("\\"), command.lastIndexOf("/")) + 1);
  // A name starting with a dot (`.bin`) is not an extension and still counts as suffix-less.
  if (base.includes(".") && !base.startsWith(".")) return command;
  const exists = options.exists ?? existsSync;
  const shim = `${command}.cmd`;
  return exists(shim) ? shim : command;
}
