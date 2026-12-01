/**
 * Memmy signs in on the user's behalf when an Agent is not logged in.
 *
 * <p>When the Agent the executor picked is not logged in, the worst case is that the requester waits a long
 * time after approving only to see "execution failed". This step takes over: it runs the Agent engine's own
 * login command to open a browser <b>on the executor's computer</b>, and once she has signed in reruns the
 * request with the same arguments. Memmy neither reads nor decrypts any of the App's own tokens — those are
 * injected only when the App launches the engine, and the login result is written by the command line into
 * that Agent's own config directory ({@code ~/.claude}, {@code ~/.codex} and so on), shared with the App.</p>
 *
 * <p>Login commands only get stdout and stderr, never stdin: these commands all finish in the browser, so
 * nothing should require someone to paste into a terminal. Agents verified to genuinely need an interactive
 * terminal have no login command configured here; they only get a "sign in and try again" hint.</p>
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { AssistStep } from "./acp-client.js";
import { adaptersDirectory, installedAdapterPath, adapterFor } from "./adapters.js";
import { ASSIST_COMMAND_ENV, findExecutable, shellLaunch } from "./executables.js";
import { qwenWorkEngine } from "./recipes.js";
import { assistEnv } from "./shell-env.js";

/** How long to wait after opening the login page: past this the login counts as not completed. */
export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

/** Upper bound for the "is it signed in already" check: it only reads state and should not take long. */
const LOGIN_STATUS_TIMEOUT_MS = 5_000;

/**
 * The login command for one Agent: command and arguments. Process exit means the login finished (exit code 0 on
 * success).
 */
export interface AssistLoginCommand {
  command: string;
  args: string[];
  /**
   * Environment variables the login process also needs: `ELECTRON_RUN_AS_NODE` when running an adapter through Memmy's
   * bundled runtime.
   */
  env?: Record<string, string>;
}

/**
 * Overrides the login command for one Agent: `MEMMY_ASSIST_LOGIN_<SOURCE_ID>=…`, with the value split on
 * whitespace into command and arguments. Same idea as {@link ASSIST_COMMAND_ENV}: when the other side ships
 * a renamed command there is no code change.
 */
export function ASSIST_LOGIN_ENV(sourceId: string): string {
  return `MEMMY_ASSIST_LOGIN_${sourceId.toUpperCase().replace(/[^A-Z0-9]/gu, "_")}`;
}

export interface AssistSignInLookupOptions {
  env?: NodeJS.ProcessEnv;
  /** Adapter and assist state directory; defaults to {@code MEMMY_HOME} or {@code ~/.memmy}. */
  home?: string;
  /** An adapter executable that is already prepared; when present no further lookup is needed. */
  adapterExecutable?: string | null;
  /**
   * The adapter package's entry JS: when present it runs on Memmy's own runtime (works on machines without
   * node), using the same adapter copy as execution.
   */
  adapterEntry?: string | null;
  /** QwenWork app bundle locations; injectable in tests. */
  qwenWorkAppDirs?: readonly string[];
}

/**
 * The login command this Agent ships with; returns null when no usable command exists (only a sign-in hint,
 * no sign-in on her behalf).
 *
 * <ul>
 *   <li>Claude Code: the adapter's {@code --cli auth login --claudeai} (arguments forwarded to the CLI the
 *       adapter ships with); without an adapter, {@code claude auth login --claudeai} on PATH. Both write
 *       {@code ~/.claude}.</li>
 *   <li>Codex: the {@code codex login} the adapter installed, falling back to {@code codex login} on PATH.</li>
 *   <li>QwenWork: {@code qoderclicn login} inside the app bundle.</li>
 * </ul>
 */
export function assistLoginCommand(
  sourceId: string,
  options: AssistSignInLookupOptions = {}
): AssistLoginCommand | null {
  const env = options.env ?? process.env;
  const override = env[ASSIST_LOGIN_ENV(sourceId)]?.trim();
  if (override) {
    const [command, ...args] = override.split(/\s+/u);
    return command ? { command, args } : null;
  }
  if (sourceId === "claude_code") {
    const entry = options.adapterEntry ?? null;
    if (entry) {
      return {
        command: process.execPath,
        args: [entry, "--cli", "auth", "login", "--claudeai"],
        env: { ELECTRON_RUN_AS_NODE: "1" }
      };
    }
    const adapter = options.adapterExecutable ?? installedAdapterFor("claude_code", options.home);
    if (adapter) return { command: adapter, args: ["--cli", "auth", "login", "--claudeai"] };
    const cli = findExecutable("claude", env);
    return cli ? { command: cli, args: ["auth", "login", "--claudeai"] } : null;
  }
  if (sourceId === "codex") {
    // The adapter installs codex inside its own node_modules: prefer that copy, which is the same engine used for
    // execution.
    const bundled = bundledCodexExecutable(options.home, env);
    if (bundled) return { command: bundled, args: ["login"] };
    const cli = findExecutable("codex", env);
    return cli ? { command: cli, args: ["login"] } : null;
  }
  if (sourceId === "qwenwork") {
    const engine = qwenWorkEngine(env, options.qwenWorkAppDirs);
    return engine ? { command: engine, args: ["login"] } : null;
  }
  // Other Agents (Cursor, OpenCode, OpenClaw, Hermes, DeepSeek Harness): no sign-in on her behalf, only a hint.
  return null;
}

/** The codex executable the adapter installed: look in .bin first, then fall back to the package's own bin. */
function bundledCodexExecutable(home: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const binDir = join(adaptersDirectory(home), "node_modules", ".bin");
  // On Windows npm installs both `codex.cmd` (a batch file) and an extensionless script of the same name for
  // posix shells; the latter cannot run on Windows, so look for .cmd first. macOS / Linux only ever have the
  // extensionless one.
  const candidates = process.platform === "win32"
    ? [join(binDir, "codex.cmd"), join(binDir, "codex.exe"), join(binDir, "codex")]
    : [join(binDir, "codex")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const installed = installedAdapterFor("codex", home);
  if (installed) {
    const nested = join(
      adaptersDirectory(home), "node_modules", "@openai", "codex", "bin", process.platform === "win32" ? "codex.exe" : "codex.js"
    );
    if (existsSync(nested)) return nested;
  }
  return findExecutable("codex", env);
}

function installedAdapterFor(sourceId: string, home: string | undefined): string | null {
  const adapter = adapterFor(sourceId);
  return adapter ? installedAdapterPath(adapter, home) : null;
}

/**
 * Whether this Agent is signed in right now: only those whose state can be read give an answer, the rest
 * return null (unknown).
 *
 * <p>Codex is not checked: it works with an API key or a custom provider ({@code model_providers} in
 * config.toml), so merely testing whether {@code auth.json} exists would misjudge it.</p>
 */
export async function assistSignedIn(
  sourceId: string,
  options: AssistSignInLookupOptions & { timeoutMs?: number } = {}
): Promise<boolean | null> {
  const env = options.env ?? process.env;
  let command: string | null = null;
  let args: string[] = [];
  if (sourceId === "claude_code") {
    const entry = options.adapterEntry ?? null;
    if (entry) {
      command = process.execPath;
      args = [entry, "--cli", "auth", "status"];
    } else {
      const adapter = options.adapterExecutable ?? installedAdapterFor("claude_code", options.home);
      if (adapter) {
        command = adapter;
        args = ["--cli", "auth", "status"];
      } else {
        command = findExecutable("claude", env);
        args = ["auth", "status"];
      }
    }
  } else if (sourceId === "qwenwork") {
    // status prints `Account: Not logged in` or `Logged in as …`.
    command = qwenWorkEngine(env, options.qwenWorkAppDirs);
    args = ["status"];
  }
  if (!command) return null;
  const output = await runToEnd(command, args, env, options.timeoutMs ?? LOGIN_STATUS_TIMEOUT_MS).catch(() => null);
  if (output === null) return null;
  if (sourceId === "claude_code") {
    try {
      const parsed = JSON.parse(output.trim()) as { loggedIn?: unknown };
      return parsed.loggedIn === true;
    } catch {
      return null;
    }
  }
  // The output looks like `Account: Not logged in` or `Account: user name / email`.
  const account = /^\s*account\s*:\s*(.+)$/imu.exec(output)?.[1]?.trim();
  if (!account) return null;
  return !/not logged in|not signed in|no account|^none$/iu.test(account);
}

export type AssistSignInOutcome = "ok" | "unsupported" | "failed" | "timeout" | "cancelled";

export interface AssistSignInOptions extends AssistSignInLookupOptions {
  sourceId: string;
  /** Name shown in the UI, used to compose "Claude Code is not signed in; the login page is open in your browser…". */
  name: string;
  onStep: (step: AssistStep) => void;
  signal: AbortSignal;
  timeoutMs?: number;
  statusTimeoutMs?: number;
}

/**
 * Sign-ins in progress: when several executions need the same Agent signed in at once, only one browser opens.
 * Requests from different investigations now run concurrently, and two login commands for the same Agent would
 * fight over the same credentials.
 *
 * This sign-in is not tied to any single run's signal: one run being stopped must not mark another run that is
 * still waiting as cancelled. A reference count keeps it alive until the last waiter gives up.
 */
interface SignInBatch {
  promise: Promise<AssistSignInOutcome>;
  controller: AbortController;
  waiters: number;
}
const signingIn = new Map<string, SignInBatch>();

/**
 * Signs in on the user's behalf and waits for it to finish. The caller decides what to say afterwards (the
 * request state is not touched here). Three cases can yield "ok": already signed in (no login page needed),
 * the login process exited cleanly, or the command is unsupported.
 *
 * <p>When the same Agent already has a sign-in waiting, wait for that result instead of opening a second
 * login page.</p>
 */
export async function signIn(options: AssistSignInOptions): Promise<AssistSignInOutcome> {
  if (options.signal.aborted) return "cancelled";
  let batch = signingIn.get(options.sourceId);
  if (!batch) {
    const controller = new AbortController();
    const promise = startSignIn({ ...options, signal: controller.signal })
      .finally(() => signingIn.delete(options.sourceId));
    batch = { promise, controller, waiters: 0 };
    signingIn.set(options.sourceId, batch);
  }
  batch.waiters += 1;
  try {
    // Wait for the shared sign-in result, but stop waiting as soon as this run itself is stopped.
    return await raceAbort(batch.promise, options.signal);
  } finally {
    batch.waiters -= 1;
    // No run is waiting any more: the login page does not need to stay open.
    if (batch.waiters <= 0) batch.controller.abort();
  }
}

/** Wait for an existing sign-in result, returning "cancelled" immediately when the caller itself is stopped. */
function raceAbort(pending: Promise<AssistSignInOutcome>, signal: AbortSignal): Promise<AssistSignInOutcome> {
  return new Promise<AssistSignInOutcome>((resolve) => {
    const onAbort = (): void => resolve("cancelled");
    signal.addEventListener("abort", onAbort, { once: true });
    void pending.then(
      (outcome) => {
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve("failed");
      }
    );
  });
}

async function startSignIn(options: AssistSignInOptions): Promise<AssistSignInOutcome> {
  const env = assistEnv(options.env ?? process.env);
  const signedIn = await assistSignedIn(options.sourceId, {
    ...pickLookup(options),
    env,
    timeoutMs: options.statusTimeoutMs ?? LOGIN_STATUS_TIMEOUT_MS
  }).catch(() => null);
  // A successfully read state is more trustworthy than the current failure: if the CLI says signed in, treat
  // the credentials as present and retry the execution right away.
  if (signedIn === true) return "ok";

  const login = assistLoginCommand(options.sourceId, { ...pickLookup(options), env });
  if (!login) return "unsupported";
  if (options.signal.aborted) return "cancelled";

  // Tell the UI a browser is about to open first: the login page appears at this step and she needs to finish there.
  options.onStep({ text: `${options.name} 没有登录，已在浏览器打开登录页，请在浏览器中完成登录` });
  return await waitForLogin(login, env, options.timeoutMs ?? LOGIN_TIMEOUT_MS, options.signal);
}

/** Pick only the fields used for sign-in lookups; the rest belong to the execution flow. */
function pickLookup(options: AssistSignInLookupOptions): AssistSignInLookupOptions {
  return {
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.adapterExecutable === undefined ? {} : { adapterExecutable: options.adapterExecutable }),
    ...(options.adapterEntry === undefined ? {} : { adapterEntry: options.adapterEntry }),
    ...(options.qwenWorkAppDirs === undefined ? {} : { qwenWorkAppDirs: options.qwenWorkAppDirs })
  };
}

/** Spawn the login command and wait for it to exit; kill the process on timeout or when stopped. */
function waitForLogin(
  login: AssistLoginCommand,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal
): Promise<AssistSignInOutcome> {
  return new Promise<AssistSignInOutcome>((resolve) => {
    if (signal.aborted) {
      resolve("cancelled");
      return;
    }
    // No stdin: sign-in completes in the browser, so Agents that would require someone to paste into a
    // terminal do not get signed in on her behalf here.
    // On Windows the login command is often a `.cmd` (adapters and npm-installed CLIs), which likewise has to
    // go through cmd.exe (see ./executables).
    const launch = shellLaunch(login.command, login.args, { env });
    const child = spawn(launch.command, launch.args, {
      env: { ...env, ...(login.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    });
    let settled = false;
    const settle = (outcome: AssistSignInOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (!child.killed) child.kill("SIGTERM");
      resolve(outcome);
    };
    const timer = setTimeout(() => settle("timeout"), timeoutMs);
    const onAbort = (): void => settle("cancelled");
    signal.addEventListener("abort", onAbort, { once: true });
    // Where the login command's output goes does not matter, but not reading it would stall the child process
    // once the pipe fills up.
    child.stdout?.resume();
    child.stderr?.resume();
    child.on("error", () => settle("failed"));
    child.on("exit", (code) => settle(code === 0 ? "ok" : "failed"));
  });
}

/**
 * Run a read-only command and collect its stdout (used for sign-in status checks).
 *
 * <p>The exit code is ignored: {@code claude auth status} prints JSON and then exits with 1 when not signed in
 * (verified on 0.100.0), so judging by exit code would read it as "status unavailable". Whether the sign-in
 * state can be read is decided by the output; if nothing can be read it counts as unknown.</p>
 */
function runToEnd(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const launch = shellLaunch(command, args, { env });
    const child = spawn(launch.command, launch.args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    });
    let output = "";
    let settled = false;
    const finish = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!child.killed) child.kill("SIGTERM");
      if (error) reject(error);
      else resolve(output);
    };
    const timer = setTimeout(() => finish(new Error("超时")), timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output = `${output}${chunk}`.slice(-4_000);
    });
    child.stderr.resume();
    child.on("error", (error) => finish(error));
    child.on("exit", () => finish(null));
  });
}
