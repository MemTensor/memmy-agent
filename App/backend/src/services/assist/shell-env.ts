/**
 * Environment variables for assist: fold the PATH of the user's login shell into the environment.
 *
 * <p>When the packaged Memmy is started from the Dock, the process PATH only holds the few default system
 * directories and does not read {@code ~/.zshrc}. npm / node installed by Homebrew, nvm, fnm or volta, and the
 * command lines of every Agent, live in those directories, so a lookup limited to the process PATH finds none
 * of them; {@code npm} itself is a {@code #!/usr/bin/env node} script, and even when found by an absolute path
 * it cannot start without node on PATH. The login shell PATH is therefore read once on first need and cached
 * in-process.</p>
 *
 * <p>The read wraps {@code $PATH} in sentinel markers: rc files often print other things (version banners,
 * first-run wizards), and taking the whole output would treat that noise as PATH. The read has a short
 * timeout, so a stuck command in the rc file falls back to the process PATH instead of holding up the assist.
 * Windows has no such login shell, so it is skipped entirely.</p>
 */
import { execFileSync } from "node:child_process";

import { joinPathList, lookupDirs, splitPathList } from "./executables.js";

/** The sentinel markers wrapping PATH: content printed by rc files never contains them. */
const PATH_MARKER = "__MEMMY_ASSIST_PATH__";

/** Upper bound on reading the login shell: it cannot wait forever when an rc file hangs. */
export const LOGIN_SHELL_TIMEOUT_MS = 5_000;

/** How the login shell is executed: synchronous with a timeout by default, replaceable in tests. */
export type LoginShellRunner = (
  shell: string,
  script: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
) => string | null;

export interface LoginShellPathOptions {
  /** Environment variables used when reading PATH (it needs {@code SHELL} and {@code HOME}). */
  env?: NodeJS.ProcessEnv;
  /** Explicit login shell; defaults to {@code $SHELL}. */
  shell?: string;
  timeoutMs?: number;
  /** Treat it as "could not read": used where the login shell PATH is not needed, and by unit tests so they
   * never run the real user shell. */
  disabled?: boolean;
  /** Replaces the execution method in tests only. */
  run?: LoginShellRunner;
  /** Replaces the platform check in tests only. */
  platform?: NodeJS.Platform;
}

/**
 * Reads the PATH of the user's login shell once; returns null when it cannot be read, and the caller then
 * falls back to the process PATH. Nothing is cached here, caching is {@link loginShellPath}'s job.
 */
export function readLoginShellPath(options: LoginShellPathOptions = {}): string | null {
  // Windows has no `zsh -ilc` equivalent and no habit of appending to PATH from an rc file.
  if ((options.platform ?? process.platform) === "win32") return null;
  if (options.disabled) return null;
  const env = options.env ?? process.env;
  const shell = (options.shell ?? env.SHELL ?? "").trim();
  // Without a login shell there is nothing to guess: the process PATH plus the common directories already
  // covers most install locations.
  if (!shell) return null;
  const script = `printf '${PATH_MARKER}%s${PATH_MARKER}' "$PATH"`;
  const output = (options.run ?? runLoginShell)(shell, script, env, options.timeoutMs ?? LOGIN_SHELL_TIMEOUT_MS);
  if (!output) return null;
  const start = output.indexOf(PATH_MARKER);
  if (start < 0) return null;
  const from = start + PATH_MARKER.length;
  const end = output.indexOf(PATH_MARKER, from);
  if (end < 0) return null;
  const value = output.slice(from, end).trim();
  return value || null;
}

/** Run the login shell synchronously: execFileSync kills the process on timeout, and every failure counts as
 * "could not read". */
function runLoginShell(shell: string, script: string, env: NodeJS.ProcessEnv, timeoutMs: number): string | null {
  try {
    const output = execFileSync(shell, ["-ilc", script], {
      encoding: "utf8",
      timeout: timeoutMs,
      env,
      // stderr carries rc file noise and interactive prompts, which are not needed.
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 1024 * 1024
    });
    return String(output);
  } catch {
    return null;
  }
}

/**
 * In-process cache: the login shell PATH does not change during one run, so the same shell is read only once.
 * Entries are keyed by shell, so a test that injects another environment neither reads the previous entry nor
 * brings the real result in.
 */
const loginShellPathCache = new Map<string, string | null>();

/**
 * The cached login shell PATH. An explicitly injected shell or execution method bypasses the cache, so tests
 * do not leak into each other.
 */
export function loginShellPath(options: LoginShellPathOptions = {}): string | null {
  if (options.disabled) return null;
  if (options.shell !== undefined || options.run !== undefined || options.platform !== undefined) {
    return readLoginShellPath(options);
  }
  const env = options.env ?? process.env;
  const key = `${options.platform ?? process.platform}:${env.SHELL ?? ""}:${options.timeoutMs ?? ""}`;
  if (!loginShellPathCache.has(key)) loginShellPathCache.set(key, readLoginShellPath({ ...options, env }));
  return loginShellPathCache.get(key) ?? null;
}

/** Drop the cache: only used in tests. */
export function resetLoginShellPathCache(): void {
  loginShellPathCache.clear();
}

/**
 * The PATH used to look up commands for assist: the login shell PATH first, then the process PATH, and the
 * common directories last, deduplicated and merged. The login shell comes first because it is the one the user
 * actually works with (the nvm / fnm node lives there).
 *
 * <p>The separator and the common directories are platform-specific: Windows uses `;` and has no login shell
 * ({@link readLoginShellPath} returns null there), leaving only the process PATH and the Windows common
 * directories. The code used to join with `:`, which on Windows turned the whole PATH into one string nothing
 * recognised, worse than not extending it at all.</p>
 */
export function assistSearchPath(
  basePath: string | undefined,
  loginPath: string | null,
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}
): string {
  const platform = options.platform ?? process.platform;
  const dirs: string[] = [];
  const push = (value: string | undefined): void => {
    for (const dir of splitPathList(value, platform)) {
      if (dir && !dirs.includes(dir)) dirs.push(dir);
    }
  };
  push(loginPath ?? undefined);
  push(basePath);
  // Windows common directories depend on variables such as LOCALAPPDATA / ProgramFiles, so pass env down.
  push(joinPathList(lookupDirs(platform, options.env ?? process.env), platform));
  return joinPathList(dirs, platform);
}

/**
 * Reads the value of the process PATH.
 *
 * <p>In a Windows environment block this key is usually spelled `Path`; once the block is copied into a plain
 * object there is no case-insensitive proxy any more, so reading {@code env.PATH} alone really finds nothing
 * and extending PATH would lose the whole original value.</p>
 */
function pathValue(env: NodeJS.ProcessEnv): string | undefined {
  if (env.PATH !== undefined) return env.PATH;
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === "path");
  return key === undefined ? undefined : env[key];
}

/**
 * Environment variables for assist: replace PATH on top of the given env.
 * Command lookup, runnability checks, adapter installs, launching Agents and login commands all use this one.
 */
export function assistEnv(base: NodeJS.ProcessEnv = process.env, options: LoginShellPathOptions = {}): NodeJS.ProcessEnv {
  const loginPath = loginShellPath({ ...options, env: base });
  const platform = options.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = { ...base, PATH: assistSearchPath(pathValue(base), loginPath, { platform, env: base }) };
  // The original `Path` has to be removed: keeping both would put two same-named variables in the child
  // process environment block, and Windows decides which one wins, possibly the unextended copy.
  for (const key of Object.keys(env)) {
    if (key !== "PATH" && key.toLowerCase() === "path") delete env[key];
  }
  return env;
}