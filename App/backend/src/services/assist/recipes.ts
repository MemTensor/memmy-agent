/**
 * Launch recipes for the built-in Agents.
 *
 * <p>Most built-in Agents speak ACP (Agent Client Protocol): six natively, and the other three (Claude Code,
 * Codex, Pi) have ready-made adapters. A recipe only describes which program to run, with which arguments, and
 * whether extra environment variables are needed; all protocol interaction lives in {@link ./acp-client}.</p>
 *
 * <p>Half of these programs' entry points come from the engine bundled with the desktop app or from hidden
 * flags, and may change when the other side ships an update; every recipe can therefore be overridden by
 * environment variable (see {@link ASSIST_COMMAND_ENV}) so a fix never needs a code change.</p>
 */
import { readdirSync } from "node:fs";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, type posix } from "node:path";

import { adapterFor, bundledAdapterPath, installedAdapterPath } from "./adapters.js";
import type { DeepSeekHarnessOptions } from "./deepseek-harness.js";
import { DEEPSEEK_HARNESS_SOURCE_ID, resolveDeepSeekHarness } from "./deepseek-harness.js";
import { ASSIST_COMMAND_ENV, findExecutable, pathForPlatform, splitCommandLine } from "./executables.js";

// Command lookup and the override environment variables live in ./executables: deepseek-harness needs them too, and
// keeping them here would create a circular dependency.
export { ASSIST_COMMAND_ENV, findExecutable } from "./executables.js";

/** How one executor gets launched: command, arguments, and extra environment variables. */
export interface AssistRecipe {
  /**
   * sourceId of the built-in source, matching the identifier used by the collaboration project's "use the collaboration
   * project from other Agents".
   */
  sourceId: string;
  /** Name shown in the UI. */
  name: string;
  command: string;
  args: readonly string[];
  /** Environment variables to add: some Agents need them to read their own config. */
  env?: Readonly<Record<string, string>>;
  /** When the working directory cannot be set directly (the CLI pins it), tell the Agent through ACP's cwd instead. */
  cwdHint?: string;
  /**
   * ACP session options to set once the session is created (configId → value or display name); see sessionConfig in
   * {@link ./acp-client}.
   */
  sessionConfig?: Readonly<Record<string, string>>;
  /**
   * Which mode to put it in for assist execution (see sessionMode in {@link ./acp-client}): the point is to make
   * the Agent's own "approve for me" take effect instead of inheriting her usual setting, where approval may be
   * turned off.
   */
  sessionMode?: Readonly<{ configId: string; value: string; fallback?: string }>;
  /**
   * Whether it asks for approval on dangerous operations during assist execution (ACP's
   * {@code session/request_permission}). Agents with a false value have no "approve for me" layer, so a request
   * can only be auto-executed after she has reviewed it.
   */
  asksForApproval: boolean;
}

/**
 * ACP entry points of the built-in Agents, indexed by the built-in source's sourceId.
 *
 * <p>When no recipe is found it is not guessed at but reported to both sides as a failure ("Wang Yu's Cursor
 * did not start"), so someone can switch Agents or go fix it.</p>
 */
const RECIPES: readonly AssistRecipe[] = [
  // These three need adapters to translate ACP into their own interfaces; Memmy installs the adapters itself
  // once authorized (see ./adapters).
  // The Claude Code adapter has a mode option: set it to auto for assist execution (Auto review, asking approval
  // for risky operations); when the model does not support auto the adapter falls back to acceptEdits (changes
  // are no longer asked about), so read the current value back after setting it and switch to default if it is
  // not auto.
  {
    sourceId: "claude_code",
    name: "Claude Code",
    command: "claude-agent-acp",
    args: [],
    sessionMode: { configId: "mode", value: "auto", fallback: "default" },
    asksForApproval: true
  },
  // Codex's mode comes from an environment variable: agent = Auto review (asks approval only for operations
  // judged risky, writable workspace, sandbox without network).
  // A continuation sets it again as well: what session/load reconnects to is her original session, so the mode
  // has to follow the assist run.
  {
    sourceId: "codex",
    name: "Codex",
    command: "codex-acp",
    args: [],
    // A new session enters Auto review via INITIAL_AGENT_MODE; a continuation reconnects to her original session,
    // which does not bring the mode along, so set it again here.
    env: { INITIAL_AGENT_MODE: "agent" },
    sessionMode: { configId: "mode", value: "agent", fallback: "read-only" },
    asksForApproval: true
  },
  // Cursor's ACP entry point is a hidden flag: it does not show in help but works directly.
  // The model is always Auto (the ACP value is `default[]`): the CLI stores its model choice in
  // ~/.cursor/cli-config.json, which is a separate copy from the IDE setting, and Cursor's own models are metered
  // separately from other models, so the model picked in the CLI may happen to have no quota left (measured on
  // 2026-11-05: with Other Models exhausted, kimi-k3 only answered "Upgrade your plan to continue" while Auto
  // was fine).
  {
    sourceId: "cursor",
    name: "Cursor",
    command: "cursor-agent",
    args: ["acp"],
    sessionConfig: { model: "default[]" },
    asksForApproval: false
  },
  { sourceId: "opencode", name: "OpenCode", command: "opencode", args: ["acp"], asksForApproval: false },
  // OpenClaw's CLI pins its working directory, so ACP's cwd specifies it instead.
  { sourceId: "openclaw", name: "OpenClaw", command: "openclaw", args: ["acp"], cwdHint: "acp", asksForApproval: false },
  { sourceId: "hermes", name: "Hermes", command: "hermes", args: ["acp"], asksForApproval: false },
  // WorkBuddy does not support assist execution for now (retired 2026-11-05): the former recipe `codebuddy --acp`
  // launched a separately installed CodeBuddy CLI whose account and quota belong to it, not to WorkBuddy;
  // WorkBuddy's own engine is launched by the desktop app with internal arguments and the account, and has no
  // response when spoken to over ACP alone. It will be added back once there is a stable way to invoke it.
  // QwenWork uses the Qoder engine inside the desktop bundle, and ACP is likewise a hidden flag.
  // The engine is not on PATH but inside the app bundle (see {@link qwenWorkEngine}), which supplies its absolute
  // path when it cannot be found.
  { sourceId: "qwenwork", name: "QwenWork", command: "qoderclicn", args: ["--acp"], asksForApproval: false },
  // DeepSeek Harness's one-shot mode cannot continue, so assists always go through ACP. The real entry point and
  // arguments are resolved by ./deepseek-harness: the engine bundled with the desktop build first, then a dsh CLI
  // version new enough, with the desktop build's model patch layered on.
  {
    sourceId: DEEPSEEK_HARNESS_SOURCE_ID,
    name: "DeepSeek Harness",
    command: "dsh",
    args: ["--profile", "acp"],
    asksForApproval: false
  },
  // The Pi adapter only asks for approval on extension popups and never on tool execution: assist execution needs her
  // to review before deciding (verified pi-acp 0.0.34 on 2026-11-13).
  { sourceId: "pi", name: "Pi", command: "pi-acp", args: [], asksForApproval: false }
];

/**
 * Memmy itself does not use ACP as an executor: it creates a Memmy task under the project (see {@link ./memmy-runner}).
 */
export const MEMMY_SOURCE_ID = "memmy";

export interface AssistAgentRecipe extends AssistRecipe {
  /** The command actually to run; the overridden value when an environment variable override applies. */
  resolved: string;
}

/**
 * Get the recipe for one Agent. When the command cannot be found, check the environment variable override first,
 * then look once in the usual directories; when neither works, return the recipe itself (command still at its
 * original value) and let the caller turn "not installed" into a failure reason both sides can read.
 */
export function assistRecipe(sourceId: string, env: NodeJS.ProcessEnv = process.env): AssistAgentRecipe | null {
  const base = RECIPES.find((recipe) => recipe.sourceId === sourceId);
  if (!base) return null;
  const override = env[ASSIST_COMMAND_ENV(sourceId)]?.trim();
  if (override) {
    // Paths containing spaces must be quoted (the default Windows install location has spaces), or they get split at
    // the space.
    const [command, ...args] = splitCommandLine(override);
    if (command) return { ...base, resolved: command, args };
  }
  return { ...base, resolved: base.command };
}

/**
 * Agents on this computer that can execute: only those with a recipe and that can run; the UI uses this to indicate
 * availability.
 */
export function availableAssistAgents(
  env: NodeJS.ProcessEnv = process.env,
  options: AssistRunnableOptions = {}
): AssistAgentRecipe[] {
  return RECIPES.map((recipe) => assistRecipe(recipe.sourceId, env))
    .filter((recipe): recipe is AssistAgentRecipe => recipe !== null && assistRunnable(recipe.sourceId, env, options));
}

/**
 * Among the Agents that join ACP through an adapter, the one whose own body CLI is a prerequisite for running:
 * the Pi adapter drives the {@code pi} body, so installing it without the body present still does not run.
 *
 * <p>Claude Code and Codex are not listed here: their adapters carry the engine themselves (the adapter depends
 * on the claude / codex executable packages), and people who only installed the Claude App or Codex App (engine
 * inside the app bundle) have no {@code claude} / {@code codex} on the command line, so judging by the body CLI
 * would wrongly mark them unavailable. Those two count as "adapter installed, or installable on the spot".</p>
 */
const BODY_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  pi: "pi"
});

/**
 * For those two Agents that go through an adapter, what really decides "can it run" is the engine: Claude Code's
 * engine is {@code claude} and Codex's is {@code codex}. The adapter itself is prepared by Memmy (bundled or
 * installed on the spot) and does not depend on this computer having npm / node.
 */
const ADAPTER_ENGINE_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  claude_code: "claude",
  codex: "codex"
});

/** Locations tests can inject when deciding whether it can run; normal runs use the default locations. */
export interface AssistRunnableOptions extends Pick<DeepSeekHarnessOptions, "appDirs" | "dshHome"> {
  /** Adapter and assist state directory; defaults to {@code MEMMY_HOME} or {@code ~/.memmy}. */
  home?: string;
  /** QwenWork app bundle locations, looked up in order; injectable in tests. */
  qwenWorkAppDirs?: readonly string[];
  /**
   * Which platform to look commands up for; defaults to the current process, and tests use it to verify Windows install
   * locations.
   */
  platform?: NodeJS.Platform;
  /**
   * Replaces the "does the file exist" check in tests only (Windows `C:\…` paths cannot be opened on other platforms).
   */
  exists?: (path: string) => boolean;
}

/**
 * Default locations of the QwenWork desktop app bundle.
 *
 * <p>On macOS it is a {@code .app} bundle; on Windows it is a plain directory produced by the per-user installer,
 * {@code %LOCALAPPDATA%\Programs\QwenWorkCN}, with the app itself inside a version subdirectory (shaped like
 * {@code QwenWorkCN\2.0.2\QwenWorkCN.exe}), so this level is only the root and the actual engine lookup
 * enumerates one more level of version directories (see {@link qwenWorkEngine}).</p>
 */
export function defaultQwenWorkAppDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (platform === "win32") {
    const path = pathForPlatform("win32");
    const local = env.LOCALAPPDATA?.trim() || path.join(homedir(), "AppData", "Local");
    return [path.join(local, "Programs", "QwenWorkCN")];
  }
  return ["/Applications/QwenWorkCN.app", join(homedir(), "Applications", "QwenWorkCN.app")];
}

/** Engine location inside the macOS app bundle: {@code Contents/Resources/bin/qoderclicn}. */
const QWENWORK_ENGINE_MACOS = join("Contents", "Resources", "bin", "qoderclicn");

/** Engine location inside the Windows app directory: {@code resources\bin\qoderclicn.exe}. */
const QWENWORK_ENGINE_WINDOWS = ["resources", "bin", "qoderclicn.exe"];

/**
 * How many version directory levels to descend at most under a Windows app root: normally just one, with a little slack
 * rather than a hard-coded guess.
 */
const QWENWORK_WINDOWS_MAX_DEPTH = 2;

/**
 * QwenWork's engine: this program is neither on PATH nor in the usual command directories, only inside the app
 * bundle. Returns null when it cannot be found, and the caller turns "not installed" into a failure reason both
 * sides can read.
 *
 * <p>On Windows there is one more step: the app itself lives in a version subdirectory (whose name changes after
 * an upgrade), so enumerate one level down from the root to find the level holding
 * {@code resources\bin\qoderclicn.exe}. Paths are not guessed by sorting version numbers, so an upgrade needs no
 * code change.</p>
 */
export function qwenWorkEngine(
  env: NodeJS.ProcessEnv = process.env,
  appDirs: readonly string[] = defaultQwenWorkAppDirs(),
  options: Pick<AssistRunnableOptions, "platform" | "exists"> = {}
): string | null {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const onPath = findExecutable("qoderclicn", env, {
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.exists === undefined ? {} : { exists: options.exists })
  });
  if (onPath) return onPath;
  const path = pathForPlatform(platform);
  for (const appDir of appDirs) {
    const root = appDir.replace(/[\\/]+$/u, "");
    if (platform !== "win32") {
      const engine = path.join(root, QWENWORK_ENGINE_MACOS);
      if (findExecutable(engine, env)) return engine;
      continue;
    }
    // Windows: check both the root itself and the version subdirectories below it.
    const candidates = qwenWorkEngineCandidates(root, findQwenWorkVersionDirectories(root, exists));
    for (const engine of candidates) {
      if (exists(engine)) return engine;
    }
  }
  return null;
}

/**
 * Version subdirectory names under the app root; when unreadable (directory missing, permission denied) an empty list
 * is returned instead of a guess.
 */
function findQwenWorkVersionDirectories(root: string, exists: (path: string) => boolean): string[] {
  if (!exists(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .slice(0, QWENWORK_WINDOWS_MAX_DEPTH * 16);
  } catch {
    return [];
  }
}

/**
 * Engine paths to try inside one QwenWork app root on Windows: the root itself first, then each version
 * subdirectory.
 *
 * <p>Extracted as its own function so it can be tested: real directory enumeration cannot read `C:\…` on macOS,
 * and this path construction is exactly the easiest place to get wrong.</p>
 */
export function qwenWorkEngineCandidates(root: string, versionDirectories: readonly string[] = []): string[] {
  const path = pathForPlatform("win32");
  const base = root.replace(/[\\/]+$/u, "");
  return [
    path.join(base, ...QWENWORK_ENGINE_WINDOWS),
    ...versionDirectories.map((version) => path.join(base, version, ...QWENWORK_ENGINE_WINDOWS))
  ];
}

/**
 * Whether this Agent can run on this computer: with an environment variable override, check the overridden command;
 * adapter-based Agents check the adapter (installed, or installable on the spot given npm and node; Pi additionally
 * checks the body CLI); QwenWork checks the engine inside the app bundle; DeepSeek Harness checks the desktop build
 * or a new-enough command line; everything else checks the recipe's own command. Agents without a recipe (Agents the
 * user added themselves) can never be launched by Memmy.
 *
 * <p>Sign-in state is not considered here: an Agent that is not signed in gets signed in by Memmy on her behalf at
 * execution time (see ./login), and dropping it from the candidates would hide it from someone who is only one
 * sign-in away.</p>
 */
/** Pass the lookup conditions tests inject to {@link findExecutable}. */
function lookupOptions(options: AssistRunnableOptions): { platform?: NodeJS.Platform; exists?: (path: string) => boolean } {
  return {
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.exists === undefined ? {} : { exists: options.exists })
  };
}

export function assistRunnable(
  sourceId: string,
  env: NodeJS.ProcessEnv = process.env,
  options: AssistRunnableOptions = {}
): boolean {
  if (sourceId === MEMMY_SOURCE_ID) return true;
  const recipe = assistRecipe(sourceId, env);
  if (!recipe) return false;
  if (env[ASSIST_COMMAND_ENV(sourceId)]?.trim()) return findExecutable(recipe.resolved, env, lookupOptions(options)) !== null;
  // DeepSeek Harness's entry point is more than one command on PATH: a runnable engine bundled with the desktop build
  // is enough (see ./deepseek-harness).
  if (sourceId === DEEPSEEK_HARNESS_SOURCE_ID) return resolveDeepSeekHarness({ ...options, env }).ok;
  if (sourceId === "qwenwork") {
    // Pass platform and the existence check down: otherwise qwenWorkEngine reads process.platform, and Windows paths
    // can never be exercised in tests.
    const appDirs = options.qwenWorkAppDirs
      ?? defaultQwenWorkAppDirs(options.platform ?? process.platform, env);
    return qwenWorkEngine(env, appDirs, options) !== null;
  }
  const body = BODY_COMMANDS[sourceId];
  if (body) return findExecutable(body, env, lookupOptions(options)) !== null;
  const adapter = adapterFor(sourceId);
  if (adapter) {
    // The copy bundled in the installer (or one installed earlier): no network needed and no waiting for the first
    // execution.
    if (bundledAdapterPath(adapter, env) !== null) return true;
    if (installedAdapterPath(adapter, options.home) !== null) return true;
    // Memmy prepares the adapter itself and does not need the other side's npm / node (see adapterLaunch in
    // ./adapters). What matters is whether the engine exists: it uses the copy already installed on this computer,
    // without which it genuinely cannot run.
    const engine = ADAPTER_ENGINE_COMMANDS[sourceId];
    if (engine) return findExecutable(engine, env, lookupOptions(options)) !== null;
    return false;
  }
  return findExecutable(recipe.command, env, lookupOptions(options)) !== null;
}

/**
 * Known Agent names: a failure reason has to say which Agent could not start. Retired ones keep their names because old
 * records still display by name.
 */
const RETIRED_NAMES: Readonly<Record<string, string>> = Object.freeze({ workbuddy: "WorkBuddy" });

/**
 * Whether this executor asks for approval on dangerous operations during assist execution. Memmy itself goes
 * through the check described in section five, which amounts to yes; Agents without a recipe or that are retired
 * (Agents the user added themselves) all count as no.
 */
export function assistAsksForApproval(sourceId: string): boolean {
  if (sourceId === MEMMY_SOURCE_ID) return true;
  return RECIPES.find((recipe) => recipe.sourceId === sourceId)?.asksForApproval === true;
}

export function assistAgentName(sourceId: string): string {
  if (sourceId === MEMMY_SOURCE_ID) return "Memmy";
  return RECIPES.find((recipe) => recipe.sourceId === sourceId)?.name ?? RETIRED_NAMES[sourceId] ?? sourceId;
}