/**
 * Actually run one assist request on the executor side: first make sure this Agent's runtime components are in place,
 * then hand it to the ACP client.
 *
 * <p>Six Agents support ACP natively and their own programs are launched directly; Claude Code, Codex and Pi need an
 * adapter layer, which {@link ./adapters} installs into Memmy's own directory on demand after authorization — the
 * user never has to install anything first.</p>
 *
 * <p>A failed launch, a component that could not be installed, and an exit mid-run all become one reason both sides
 * can read directly (for example "could not prepare the Claude Code runtime components"), which the layer above
 * delivers back as FAILED instead of leaving the request stuck in "running".</p>
 *
 * <p>Not being signed in no longer fails outright: Memmy first opens a browser on her computer with this Agent engine's
 * own login command (see ./login), and reruns with the same arguments once she has signed in — one retry only.</p>
 */
import { execFile } from "node:child_process";

import { ACP_TIMEOUT_MS, AcpError, runAcpAgent, type AcpRunOptions } from "./acp-client.js";
import { adapterFor, adapterLaunch, ensureAdapter } from "./adapters.js";
import { DEEPSEEK_HARNESS_SOURCE_ID, deepSeekHarnessLaunch } from "./deepseek-harness.js";
import { shellLaunch } from "./executables.js";
import { signIn, type AssistSignInOutcome } from "./login.js";
import { MEMMY_SOURCE_ID, assistAgentName, assistRecipe, findExecutable, qwenWorkEngine } from "./recipes.js";
import { assistEnv } from "./shell-env.js";
import type { AssistRunner } from "../collab-assist-service.js";

/**
 * Dispatch by executor: when Memmy itself was picked, create a Memmy task under the project (see ./memmy-runner);
 * other Agents go through ACP.
 */
export function createAssistRunner(runners: { acp: AssistRunner; memmy: AssistRunner }): AssistRunner {
  return {
    run: (input) => (input.agent === MEMMY_SOURCE_ID ? runners.memmy : runners.acp).run(input)
  };
}

export interface AcpAssistRunnerOptions {
  env?: NodeJS.ProcessEnv;
  /** Per-request upper bound; defaults to 30 minutes. */
  timeoutMs?: number;
  /** Local state directory, ~/.memmy by default; adapters are installed under it too. */
  home?: string;
  /** QwenWork app bundle locations; injectable in tests. */
  qwenWorkAppDirs?: readonly string[];
  /** Upper bound for waiting for sign-in to finish; defaults to 5 minutes. */
  loginTimeoutMs?: number;
}

/** What command, arguments and environment one run needs: only settled once the adapter is installed. */
interface AssistLaunch {
  command: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  sessionConfig?: Readonly<Record<string, string>>;
  sessionMode?: Readonly<{ configId: string; value: string; fallback?: string }>;
}

export function createAcpAssistRunner(options: AcpAssistRunnerOptions = {}): AssistRunner {
  // Per-run upper bound: the product default of 30 minutes when unset, matching Memmy's own execution side.
  // After parallelization this cannot be dropped: a stuck request no longer blocks others, but it still has to end
  // itself.
  const timeoutMs = options.timeoutMs ?? ACP_TIMEOUT_MS;
  /**
   * Environment variables for assists: the packaged Memmy process has only the system default directories on PATH, so
   * the user's login shell copy has to be added (see ./shell-env); otherwise npm, node and every Agent's CLI installed
   * through Homebrew / nvm cannot be found. Read only on the first real execution: one read starts a login shell and
   * should not slow down startup.
   */
  let prepared: NodeJS.ProcessEnv | null = null;
  const assistEnvironment = (): NodeJS.ProcessEnv => (prepared ??= options.env ?? assistEnv());
  return {
    async run(input) {
      const name = assistAgentName(input.agent);
      const env = assistEnvironment();

      // Agents that need an adapter: install it on the spot when missing. The installation shows up as a progress step
      // so the UI is not left silent.
      const adapter = await ensureAdapter(input.agent, {
        ...(options.home === undefined ? {} : { home: options.home }),
        env,
        onInstalling: () => input.onStep({ text: `准备 ${name} 的运行组件` })
      }).catch(() => null);
      if (adapter && !adapter.executable) {
        throw new AcpError(adapter.failure ?? `没能准备好 ${name} 的运行组件`, "unavailable");
      }

      const recipe = assistRecipe(input.agent, env);
      if (!recipe) {
        // Unknown executor: either a manually added Agent (Memmy neither reads its records nor drives it) or one that
        // was removed.
        throw new AcpError(`${name} 不能由 Memmy 在这台电脑上启动`, "unavailable");
      }

      const launch = (): AssistLaunch => {
        // DeepSeek Harness's entry point and environment variables are resolved separately: the engine bundled with the
        // desktop build comes first, and the model patch is layered onto the arguments.
        if (input.agent === DEEPSEEK_HARNESS_SOURCE_ID) {
          const resolved = deepSeekHarnessLaunch({
            env,
            ...(options.home === undefined ? {} : { home: options.home })
          });
          if (!resolved.ok) throw new AcpError(`${name} 未启动：${resolved.reason}`, "unavailable");
          return { command: resolved.command, args: resolved.args, env: resolved.env };
        }
        // The adapter runs its package entry on its own runtime (see adapterLaunch in ./adapters): it works on
        // machines without node. The engine path is passed to the adapter separately so it uses the copy installed
        // here.
        const adapterSpec = adapterFor(input.agent)
          ? adapterLaunch(adapterFor(input.agent)!, { env, ...(options.home === undefined ? {} : { home: options.home }) })
          : null;
        const engine = input.agent === "qwenwork" ? qwenWorkEngine(env, options.qwenWorkAppDirs) : null;
        const engineEnv = agentEngineEnv(input.agent, env);
        // The adapter carries only the translation layer and the engine comes from this machine: say so clearly when
        // the engine is missing, rather than letting the adapter require an engine package it does not ship (which
        // surfaces as a module-not-found message the other side cannot interpret).
        if (adapterSpec && input.agent === "codex" && !engineEnv.CODEX_PATH) {
          throw new AcpError(`${name} 未启动：这台电脑上没有找到 Codex，先安装 Codex 再试`, "unavailable");
        }
        const command = adapterSpec?.command ?? engine ?? findExecutable(recipe.resolved, env);
        if (!command) {
          throw new AcpError(
            input.agent === "qwenwork"
              ? `${name} 未启动：没有找到它的引擎，确认 QwenWork 装在这台电脑上`
              : `${name} 未启动：没有找到 ${recipe.resolved}`,
            "unavailable"
          );
        }
        return {
          command,
          args: [...(adapterSpec?.args ?? []), ...recipe.args],
          ...(adapterSpec?.env || recipe.env || Object.keys(engineEnv).length
            ? { env: { ...(recipe.env ?? {}), ...(adapterSpec?.env ?? {}), ...engineEnv } }
            : {}),
          ...(recipe.sessionConfig ? { sessionConfig: recipe.sessionConfig } : {}),
          ...(recipe.sessionMode ? { sessionMode: recipe.sessionMode } : {})
        };
      };

      const current = launch();
      // The Agent inherits the corrected PATH so its tools can find node, git and other commands.
      const runtimeEnv = mergedEnv(env, current.env);
      const codexExecutable = input.agent === "codex" ? current.env?.CODEX_PATH : undefined;
      if (codexExecutable && !input.signal.aborted) logCodexEngine(codexExecutable, input.cwd, runtimeEnv, input.signal);
      const runOnce = () => runAcpAgent({
        command: current.command,
        args: current.args,
        cwd: input.cwd,
        env: runtimeEnv,
        prompt: input.prompt,
        agentName: name,
        ...(current.sessionConfig ? { sessionConfig: current.sessionConfig } : {}),
        ...(current.sessionMode ? { sessionMode: { ...current.sessionMode } } : {}),
        // Whether this run started automatically (deny) or after she approved it (allow): when unavailable it is
        // treated as denied.
        approval: input.approval ?? "deny",
        ...(input.onSkipped ? { onSkipped: input.onSkipped } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        onStep: input.onStep,
        ...(input.onTranscript ? { onTranscript: input.onTranscript } : {}),
        onSession: input.onSession,
        signal: input.signal,
        timeoutMs
      });

      try {
        return await runOnce();
      } catch (error) {
        if (!(error instanceof AcpError) || error.kind !== "unauthenticated") throw error;
        // Not signed in: start this Agent's own sign-in on her behalf first, then rerun once after it finishes — one
        // retry only.
        const outcome: AssistSignInOutcome = await signIn({
          sourceId: input.agent,
          name,
          env,
          signal: input.signal,
          onStep: input.onStep,
          ...(options.home === undefined ? {} : { home: options.home }),
          ...(options.qwenWorkAppDirs === undefined ? {} : { qwenWorkAppDirs: options.qwenWorkAppDirs }),
          ...(adapter?.executable ? { adapterExecutable: adapter.executable } : {}),
          ...(adapter?.entry ? { adapterEntry: adapter.entry } : {}),
          ...(codexExecutable ? { codexExecutable } : {}),
          ...(options.loginTimeoutMs === undefined ? {} : { timeoutMs: options.loginTimeoutMs })
        });
        if (outcome === "cancelled") throw new AcpError("执行已停止", "cancelled");
        if (outcome !== "ok") throw new AcpError(signInFailure(name, outcome), "unauthenticated");
        return await runOnce();
      }
    }
  };
}

/**
 * The engine path to pass to the adapter: the adapter does not bundle the engine itself and uses the copy installed on
 * this machine.
 *
 * <p>The Codex adapter reads `CODEX_PATH` (see codex-acp's dist: `process.env["CODEX_PATH"]` takes precedence, and
 * only when absent does it look for `@openai/codex` among its own dependencies). This points at the `codex` installed
 * here, which on Windows is the copy the official installer places in `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`
 * (see agentDirectories in ./executables). When none is found nothing is passed, and the adapter reports its own
 * reason.</p>
 */
function agentEngineEnv(sourceId: string, env: NodeJS.ProcessEnv): Record<string, string> {
  if (sourceId !== "codex") return {};
  const engine = findExecutable("codex", env);
  return engine ? { CODEX_PATH: engine } : {};
}

/** Record the selected binary and its CLI version in the local log without delaying ACP startup. */
function logCodexEngine(executable: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): void {
  const launch = shellLaunch(executable, ["--version"], { env });
  execFile(launch.command, launch.args, {
    cwd,
    env,
    signal,
    encoding: "utf8",
    maxBuffer: 4_096,
    timeout: 2_000,
    windowsHide: true,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
  }, (error, stdout) => {
    const version = error ? null : /^codex(?:-cli)?\s+(\d+\.\d+\.\d+[\w.+-]*)/mu.exec(stdout)?.[1];
    console.info("Codex assist engine", JSON.stringify({ executable, version: version ?? "unknown" }));
  });
}

/**
 * Environment variables for execution: the corrected PATH plus the variables the recipe itself wants (all values are
 * definite strings).
 */
function mergedEnv(
  base: NodeJS.ProcessEnv,
  extra?: Readonly<Record<string, string>>
): NonNullable<AcpRunOptions["env"]> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === "string") merged[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) merged[key] = value;
  return merged;
}

/** The reason shown to both sides when sign-in fails: state plainly what did not happen, without metaphors. */
function signInFailure(name: string, outcome: Exclude<AssistSignInOutcome, "ok" | "cancelled">): string {
  // No login command can be run on her behalf: all that is left is to ask her to sign in once on her own computer.
  if (outcome === "unsupported") return `${name} 没有登录，在这台电脑上登录后再试`;
  if (outcome === "timeout") return `${name} 的登录页长时间没有完成，完成登录后再试`;
  return `${name} 的登录没有完成，完成登录后再试`;
}
