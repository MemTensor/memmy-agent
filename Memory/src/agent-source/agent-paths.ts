import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, posix, resolve, win32 } from "node:path";

type AgentPathApi = Pick<typeof posix, "isAbsolute" | "join" | "normalize" | "resolve">;

interface AgentPathRuntime {
  environment: NodeJS.ProcessEnv;
  homeDirectory: string;
  pathApi: AgentPathApi;
}

export interface ResolveAgentPathOptions {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  environment?: NodeJS.ProcessEnv;
}

export interface CursorDataPaths {
  userDirectory: string;
  workspaceStorageDirectory: string;
  globalStateDbPath: string;
}

export interface ResolveCursorDataPathsOptions extends ResolveAgentPathOptions {
  appDataDirectory?: string;
  xdgConfigDirectory?: string;
}

export function resolveClaudeCodeHomeDirectory(options: ResolveAgentPathOptions = {}): string {
  const runtime = createAgentPathRuntime(options);
  return resolveConfiguredDirectory(
    runtime.environment.CLAUDE_CONFIG_DIR,
    runtime.pathApi.join(runtime.homeDirectory, ".claude"),
    runtime
  );
}

export function resolveClaudeCodeProjectsDirectory(options: ResolveAgentPathOptions = {}): string {
  return createAgentPathRuntime(options).pathApi.join(resolveClaudeCodeHomeDirectory(options), "projects");
}

export function resolveCodexHomeDirectory(options: ResolveAgentPathOptions = {}): string {
  const runtime = createAgentPathRuntime(options);
  return resolveConfiguredDirectory(
    runtime.environment.CODEX_HOME,
    runtime.pathApi.join(runtime.homeDirectory, ".codex"),
    runtime
  );
}

export function resolveCodexSessionsDirectory(options: ResolveAgentPathOptions = {}): string {
  return createAgentPathRuntime(options).pathApi.join(resolveCodexHomeDirectory(options), "sessions");
}

export function resolveOpencodeConfigDirectory(options: ResolveAgentPathOptions = {}): string {
  const runtime = createAgentPathRuntime(options);
  const xdgConfigRoot = resolveConfiguredDirectory(
    runtime.environment.XDG_CONFIG_HOME,
    runtime.pathApi.join(runtime.homeDirectory, ".config"),
    runtime
  );
  return resolveConfiguredDirectory(
    runtime.environment.OPENCODE_CONFIG_DIR,
    runtime.pathApi.join(xdgConfigRoot, "opencode"),
    runtime
  );
}

export function resolveOpencodeDataDirectory(options: ResolveAgentPathOptions = {}): string {
  const runtime = createAgentPathRuntime(options);
  const xdgDataRoot = resolveConfiguredDirectory(
    runtime.environment.XDG_DATA_HOME,
    runtime.pathApi.join(runtime.homeDirectory, ".local", "share"),
    runtime
  );
  return runtime.pathApi.join(xdgDataRoot, "opencode");
}

export function resolveOpencodeDatabasePath(options: ResolveAgentPathOptions = {}): string {
  return createAgentPathRuntime(options).pathApi.join(resolveOpencodeDataDirectory(options), "opencode.db");
}

export function resolveOpenclawStateDirectory(options: ResolveAgentPathOptions = {}): string {
  const runtime = createAgentPathRuntime(options);
  return resolveConfiguredDirectory(
    runtime.environment.OPENCLAW_STATE_DIR,
    runtime.pathApi.join(runtime.homeDirectory, ".openclaw"),
    runtime
  );
}

export function resolveOpenclawConfigPath(
  stateDirectory?: string,
  options: ResolveAgentPathOptions = {}
): string {
  const runtime = createAgentPathRuntime(options);
  return resolveConfiguredDirectory(
    runtime.environment.OPENCLAW_CONFIG_PATH,
    runtime.pathApi.join(stateDirectory ?? resolveOpenclawStateDirectory(options), "openclaw.json"),
    runtime
  );
}

/** Only unconfigured Windows installations have a second default location. */
export function resolveHermesHomeCandidates(options: ResolveAgentPathOptions = {}): [current: string, legacy?: string] {
  const runtime = createAgentPathRuntime(options);
  const configured = runtime.environment.HERMES_HOME;
  if (configured?.trim()) return [resolveConfiguredDirectory(configured, configured, runtime)];
  const legacy = runtime.pathApi.join(runtime.homeDirectory, ".hermes");
  if ((options.platform ?? process.platform) !== "win32") return [legacy];
  const current = runtime.pathApi.join(
    runtime.environment.LOCALAPPDATA?.trim() ||
      runtime.pathApi.join(runtime.homeDirectory, "AppData", "Local"),
    "hermes"
  );
  return [current, legacy];
}

/**
 * Hermes' home directory.
 *
 * <p>The official Windows installer uses {@code %LOCALAPPDATA%\hermes} (the {@code $HermesHome} default in
 * {@code install.ps1}, with the command published under its {@code bin}); macOS and Linux use {@code ~/.hermes}.
 * Looking only under {@code ~/.hermes} is always empty on a Windows machine installed the standard way, so
 * "does this machine have Hermes" is wrongly answered no.</p>
 *
 * <p>On Windows the new location cannot be the only one, though: before the upgrade Memmy itself installed
 * Hermes' skill and hook into {@code ~/.hermes}, and those people still have the components there. So the new
 * location is checked first, and when it is absent while the old one exists, the old one is kept, otherwise the
 * already installed components would suddenly go missing and be treated as not installed and reinstalled. When
 * neither exists, the new location is still returned as a hint. {@code HERMES_HOME} remains the highest
 * priority.</p>
 */
export function resolveHermesHomeDirectory(
  options: ResolveAgentPathOptions & { exists?: (path: string) => boolean } = {}
): string {
  const [current, legacy] = resolveHermesHomeCandidates(options);
  const exists = options.exists ?? existsSync;
  // New location absent, old one present: this machine installed Hermes components before the upgrade, so the old
  // location is kept.
  if (legacy && !exists(current) && exists(legacy)) return legacy;
  return current;
}

export function resolveDeepseekHarnessHomeDirectory(options: ResolveAgentPathOptions = {}): string {
  const runtime = createAgentPathRuntime(options);
  return resolveConfiguredDirectory(
    runtime.environment.DSH_HOME,
    runtime.pathApi.join(runtime.homeDirectory, ".dsh"),
    runtime
  );
}

export function resolveDeepseekHarnessSessionsDirectory(options: ResolveAgentPathOptions = {}): string {
  return createAgentPathRuntime(options).pathApi.join(resolveDeepseekHarnessHomeDirectory(options), "sessions");
}

/** Candidate history roots; explicit DSH_HOME stays exclusive (including test profiles). */
export function resolveDeepseekHarnessSessionDirectories(options: ResolveAgentPathOptions = {}): string[] {
  const runtime = createAgentPathRuntime(options);
  const cli = resolveDeepseekHarnessSessionsDirectory(options);
  if (runtime.environment.DSH_HOME?.trim()) return [cli];
  const platform = options.platform ?? process.platform;
  let config: string;
  if (platform === "win32") {
    config = resolveConfiguredDirectory(runtime.environment.APPDATA, runtime.pathApi.join(runtime.homeDirectory, "AppData", "Roaming"), runtime);
  } else if (platform === "darwin") {
    config = runtime.pathApi.join(runtime.homeDirectory, "Library", "Application Support");
  } else {
    config = resolveConfiguredDirectory(runtime.environment.XDG_CONFIG_HOME, runtime.pathApi.join(runtime.homeDirectory, ".config"), runtime);
  }
  return [...new Set([cli, runtime.pathApi.join(config, "dsh-desktop", "harness", "sessions")])];
}

export function resolveWorkbuddyHomeDirectory(options: ResolveAgentPathOptions = {}): string {
  const runtime = createAgentPathRuntime(options);
  return resolveConfiguredDirectory(
    runtime.environment.WORKBUDDY_CONFIG_DIR?.trim() ||
      runtime.environment.CODEBUDDY_CONFIG_DIR?.trim(),
    runtime.pathApi.join(runtime.homeDirectory, ".workbuddy"),
    runtime
  );
}

export function resolveWorkbuddyProjectsDirectory(options: ResolveAgentPathOptions = {}): string {
  return createAgentPathRuntime(options).pathApi.join(resolveWorkbuddyHomeDirectory(options), "projects");
}

export function resolvePiAgentDirectory(options: ResolveAgentPathOptions = {}): string {
  const runtime = createAgentPathRuntime(options);
  return resolveConfiguredDirectory(
    runtime.environment.PI_CODING_AGENT_DIR,
    runtime.pathApi.join(runtime.homeDirectory, ".pi", "agent"),
    runtime
  );
}

export function resolvePiSessionsDirectory(options: ResolveAgentPathOptions = {}): string {
  return createAgentPathRuntime(options).pathApi.join(resolvePiAgentDirectory(options), "sessions");
}

export function resolveQwenworkHomeDirectory(options: ResolveAgentPathOptions = {}): string {
  const runtime = createAgentPathRuntime(options);
  return resolveConfiguredDirectory(
    runtime.environment.QWENWORK_CONFIG_DIR,
    runtime.pathApi.join(runtime.homeDirectory, ".qwenworkcn"),
    runtime
  );
}

export function resolveQwenworkProjectsDirectory(options: ResolveAgentPathOptions = {}): string {
  return createAgentPathRuntime(options).pathApi.join(resolveQwenworkHomeDirectory(options), "projects");
}

export function resolveCursorDataPaths(options: ResolveCursorDataPathsOptions = {}): CursorDataPaths {
  const runtime = createAgentPathRuntime(options);
  const platform = options.platform ?? process.platform;
  const userDirectory = platform === "win32"
    ? runtime.pathApi.join(
        options.appDataDirectory?.trim() ||
          runtime.environment.APPDATA?.trim() ||
          runtime.pathApi.join(runtime.homeDirectory, "AppData", "Roaming"),
        "Cursor",
        "User"
      )
    : platform === "darwin"
      ? runtime.pathApi.join(runtime.homeDirectory, "Library", "Application Support", "Cursor", "User")
      : runtime.pathApi.join(
          options.xdgConfigDirectory?.trim() ||
            runtime.environment.XDG_CONFIG_HOME?.trim() ||
            runtime.pathApi.join(runtime.homeDirectory, ".config"),
          "Cursor",
          "User"
        );

  return {
    userDirectory,
    workspaceStorageDirectory: runtime.pathApi.join(userDirectory, "workspaceStorage"),
    globalStateDbPath: runtime.pathApi.join(userDirectory, "globalStorage", "state.vscdb")
  };
}

export function resolveAgentPath(value: string): string {
  return resolveAgentPathWithRuntime(value, {
    environment: process.env,
    homeDirectory: homedir(),
    pathApi: { isAbsolute, join, normalize, resolve }
  });
}

function createAgentPathRuntime(options: ResolveAgentPathOptions = {}): AgentPathRuntime {
  const platform = options.platform ?? process.platform;
  return {
    environment: options.environment ?? process.env,
    homeDirectory: options.homeDirectory ?? homedir(),
    pathApi: platform === "win32" ? win32 : posix
  };
}

function resolveConfiguredDirectory(
  value: string | undefined,
  fallback: string,
  runtime: AgentPathRuntime
): string {
  return value?.trim() ? resolveAgentPathWithRuntime(value.trim(), runtime) : fallback;
}

function resolveAgentPathWithRuntime(value: string, runtime: AgentPathRuntime): string {
  const expanded = value === "~"
    ? runtime.homeDirectory
    : value.startsWith("~/") || value.startsWith("~\\")
      ? runtime.pathApi.join(runtime.homeDirectory, value.slice(2))
      : value;
  return runtime.pathApi.isAbsolute(expanded)
    ? runtime.pathApi.normalize(expanded)
    : runtime.pathApi.resolve(expanded);
}
