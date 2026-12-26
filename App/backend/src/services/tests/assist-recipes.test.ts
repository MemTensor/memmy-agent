import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { adaptersDirectory } from "../assist/adapters.js";
import {
  ASSIST_COMMAND_ENV,
  assistAgentName,
  assistAsksForApproval,
  assistRecipe,
  assistRunnable,
  defaultQwenWorkAppDirs,
  qwenWorkEngine,
  qwenWorkEngineCandidates
} from "../assist/recipes.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A PATH directory holding only the given commands: anything else cannot be found. */
function binWith(...commands: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "memmy-assist-bin-"));
  roots.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const command of commands) {
    const file = join(bin, command);
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o755);
  }
  return bin;
}

/**
 * Executor candidates only list agents that can run. The usual directories (Homebrew, ~/.local/bin and so on)
 * are searched too, so this overrides the recipe with command names that cannot exist on this machine and
 * verifies the judgement itself rather than what happens to be installed locally.
 */
describe("assistRunnable", () => {
  /** A temporary home: keeps the adapter directory away from the real ~/.memmy. */
  function tempHome(): string {
    const root = mkdtempSync(join(tmpdir(), "memmy-assist-home-"));
    roots.push(root);
    return root;
  }

  /** Build a home in which the adapters count as installed. */
  function homeWithAdapter(bin: string): string {
    const root = tempHome();
    const binDir = join(adaptersDirectory(root), "node_modules", ".bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, bin), "#!/bin/sh\nexit 0\n");
    chmodSync(join(binDir, bin), 0o755);
    return root;
  }

  it.each([
    { source: "claude_code", adapter: "claude-agent-acp" },
    { source: "codex", adapter: "codex-acp" }
  ])("uses the installed $source adapter without a separate engine", ({ source, adapter }) => {
    const home = homeWithAdapter(adapter);
    const env = { PATH: "", MEMMY_ASSIST_ADAPTERS_DIR: join(home, "bundled") };
    expect(assistRunnable(source, env, { home, platform: "linux", exists: () => false })).toBe(true);
  });

  it.each([
    { commands: ["node", "npm"], claude: false, codex: false },
    { commands: ["claude"], claude: true, codex: false },
    { commands: ["codex"], claude: false, codex: true }
  ])("detects the matching engine with only $commands available and no adapter", ({ commands, claude, codex }) => {
    const home = tempHome();
    const env = { PATH: "/test-bin", MEMMY_ASSIST_ADAPTERS_DIR: join(home, "bundled") };
    const executables = commands.map((command) => `${env.PATH}/${command}`);
    const exists = (file: string) => executables.includes(file);
    expect(assistRunnable("claude_code", env, { home, platform: "linux", exists })).toBe(claude);
    expect(assistRunnable("codex", env, { home, platform: "linux", exists })).toBe(codex);
  });

  it("finds Codex where its Windows installer puts it, without npm or node", () => {
    // The user installed Codex (the official install.ps1 puts it in
    // %LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe),
    // but this machine has no npm / node: this used to return false and the executor list showed Memmy only.
    const env = {
      PATH: "",
      LOCALAPPDATA: "C:\\Users\\q sun\\AppData\\Local",
      APPDATA: "C:\\Users\\q sun\\AppData\\Roaming",
      USERPROFILE: "C:\\Users\\q sun"
    } as NodeJS.ProcessEnv;
    const codex = "C:\\Users\\q sun\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe";
    const exists = (path: string): boolean => path === codex;
    expect(assistRunnable("codex", env, { platform: "win32", exists, home: tempHome() })).toBe(true);
    // Memmy prepares the adapter itself; without an engine it is still unusable and must not be listed out of nowhere.
    expect(assistRunnable("codex", env, { platform: "win32", exists: () => false, home: tempHome() })).toBe(false);
  });

  it("offers Codex when ChatGPT is installed on macOS without a standalone CLI", () => {
    const engine = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
    expect(assistRunnable("codex", { PATH: "/usr/bin:/bin" }, {
      platform: "darwin",
      exists: (path) => path === engine,
      home: tempHome()
    })).toBe(true);
  });

  it("still needs the pi command itself, because its adapter drives pi", () => {
    expect(assistRunnable("pi", { PATH: "/usr/bin:/bin" } as NodeJS.ProcessEnv, { home: tempHome() })).toBe(false);
    expect(assistRunnable("pi", { PATH: binWith("pi") } as NodeJS.ProcessEnv, { home: tempHome() })).toBe(true);
  });

  it("finds QwenWork's engine inside its app bundle", () => {
    // The engine is neither on PATH nor in the usual command directories but inside the app bundle; a PATH lookup
    // would always report it unusable.
    const root = mkdtempSync(join(tmpdir(), "memmy-assist-qwenwork-"));
    roots.push(root);
    const bundle = join(root, "QwenWorkCN.app");
    const bin = join(bundle, "Contents", "Resources", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "qoderclicn"), "#!/bin/sh\n");
    chmodSync(join(bin, "qoderclicn"), 0o755);

    const env = { PATH: binWith() } as NodeJS.ProcessEnv;
    expect(qwenWorkEngine(env, [bundle])).toBe(join(bin, "qoderclicn"));
    expect(assistRunnable("qwenwork", env, { qwenWorkAppDirs: [bundle] })).toBe(true);
    // Without that app bundle, nothing may claim it works.
    expect(assistRunnable("qwenwork", env, { qwenWorkAppDirs: [join(root, "NotThere.app")] })).toBe(false);
  });

  it("checks the agent's own command line for agents with native ACP", () => {
    expect(assistRunnable("cursor", { PATH: binWith("cursor-agent") } as NodeJS.ProcessEnv)).toBe(true);
    expect(assistRunnable("memmy", { PATH: "/usr/bin:/bin" } as NodeJS.ProcessEnv)).toBe(true);
  });

  it("uses the override command when one is set", () => {
    const bin = binWith("pi-from-override-xyz");
    expect(assistRunnable("pi", {
      PATH: bin,
      [ASSIST_COMMAND_ENV("pi")]: "pi-from-override-xyz --acp"
    } as NodeJS.ProcessEnv)).toBe(true);
    expect(assistRunnable("pi", {
      PATH: bin,
      [ASSIST_COMMAND_ENV("pi")]: "pi-missing-command-xyz"
    } as NodeJS.ProcessEnv)).toBe(false);
  });

  it("looks for QwenWork under the user's Programs folder on Windows", () => {
    // The per-user installer puts it in %LOCALAPPDATA%\Programs\QwenWorkCN with the app itself in a version
    // subdirectory;
    // the engine then enumerates one more level of version directories through qwenWorkEngine (see the cases for that
    // function).
    expect(defaultQwenWorkAppDirs("win32", {
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local"
    } as NodeJS.ProcessEnv)).toEqual(["C:\\Users\\alice\\AppData\\Local\\Programs\\QwenWorkCN"]);
    expect(defaultQwenWorkAppDirs("darwin", {})).toContain("/Applications/QwenWorkCN.app");
  });

  it("spells the Windows engine path the way QwenWork lays it out", () => {
    // Version directory names change with upgrades, so the candidates include both the root directory and the
    // per-version subdirectories.
    const root = "C:\\Users\\alice\\AppData\\Local\\Programs\\QwenWorkCN";
    expect(qwenWorkEngineCandidates(root, [])).toEqual([
      `${root}\\resources\\bin\\qoderclicn.exe`
    ]);
    expect(qwenWorkEngineCandidates(root, ["2.0.2", "1.3.2"])).toEqual([
      `${root}\\resources\\bin\\qoderclicn.exe`,
      `${root}\\2.0.2\\resources\\bin\\qoderclicn.exe`,
      `${root}\\1.3.2\\resources\\bin\\qoderclicn.exe`
    ]);
  });

  it("never lists an agent Memmy has no recipe for", () => {
    expect(assistRunnable("added-qoder-82ef827e", { PATH: binWith("qoder") } as NodeJS.ProcessEnv)).toBe(false);
  });

  it("never offers WorkBuddy, even when its old command line is on PATH", () => {
    // WorkBuddy was retired on 2026-11-05: `codebuddy` starts a separately installed CodeBuddy command line, not
    // WorkBuddy itself.
    const env = { PATH: binWith("codebuddy") } as NodeJS.ProcessEnv;
    expect(assistRunnable("workbuddy", env)).toBe(false);
    expect(assistRecipe("workbuddy", env)).toBeNull();
    // Records executed with it before are still shown by name and never expose the identifier.
    expect(assistAgentName("workbuddy")).toBe("WorkBuddy");
  });

  /** A dsh whose --version prints the given version. */
  function dshWithVersion(version: string): string {
    const bin = binWith("dsh");
    writeFileSync(join(bin, "dsh"), `#!/bin/sh\necho "${version}"\n`);
    return bin;
  }

  it("needs a DeepSeek Harness desktop app or a dsh that supports acp", () => {
    const old = { PATH: dshWithVersion("0.1.0-rc.6") } as NodeJS.ProcessEnv;
    // 0.1.x has no acp profile: it must not count as an executor, otherwise the user picks it and always fails.
    expect(assistRunnable("deepseek_harness", old, { appDirs: [] })).toBe(false);

    const fresh = { PATH: dshWithVersion("0.2.1-rc.5") } as NodeJS.ProcessEnv;
    expect(assistRunnable("deepseek_harness", fresh, { appDirs: [] })).toBe(true);
  });

  it("accepts DeepSeek Harness when only its desktop app is installed", () => {
    // Only the desktop build is installed and there is no dsh command line: it still counts as runnable (the entry
    // uses the engine bundled with the desktop build).
    const root = mkdtempSync(join(tmpdir(), "memmy-assist-app-"));
    roots.push(root);
    const bundle = join(root, "DeepSeek Harness.app");
    mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
    mkdirSync(join(bundle, "Contents", "Resources"), { recursive: true });
    writeFileSync(join(bundle, "Contents", "MacOS", "DeepSeek Harness"), "#!/bin/sh\n");
    writeFileSync(join(bundle, "Contents", "Resources", "app.asar"), "fake asar");

    const env = { PATH: binWith() } as NodeJS.ProcessEnv;
    expect(assistRunnable("deepseek_harness", env, { appDirs: [bundle] })).toBe(true);
  });
});

/**
 * Whether an assist run asks for approval and which mode to use: this decides whether a time-limited grant can
 * start the run automatically (see collab-assist-service). The values were confirmed against the adapter sources
 * and the official docs, so they have to change together with the recipes.
 */
describe("assistAsksForApproval", () => {
  it("says yes for the two Agents that ask the client before risky steps", () => {
    expect(assistAsksForApproval("codex")).toBe(true);
    expect(assistAsksForApproval("claude_code")).toBe(true);
  });

  it("says yes for Memmy itself, which checks the same four kinds of operations", () => {
    expect(assistAsksForApproval("memmy")).toBe(true);
  });

  it("says no for the Agents that never ask, and for unknown ones", () => {
    // pi-acp 0.0.34 asks for approval only when an extension popup appears, not when a tool runs.
    expect(assistAsksForApproval("pi")).toBe(false);
    expect(assistAsksForApproval("cursor")).toBe(false);
    expect(assistAsksForApproval("someone-elses-agent")).toBe(false);
  });
});

describe("the mode each recipe asks for", () => {
  it("starts Codex in Auto review and keeps it there when resuming", () => {
    const recipe = assistRecipe("codex", {} as NodeJS.ProcessEnv);
    // A new session enters the agent through an environment variable (Auto review); a resumed run reattaches to the
    // old session, so the mode has to be set again.
    expect(recipe?.env).toEqual({ INITIAL_AGENT_MODE: "agent" });
    expect(recipe?.sessionMode).toEqual({ configId: "mode", value: "agent", fallback: "read-only" });
  });

  it("sets Claude Code to auto and falls back to default when the model cannot", () => {
    const recipe = assistRecipe("claude_code", {} as NodeJS.ProcessEnv);
    expect(recipe?.sessionMode).toEqual({ configId: "mode", value: "auto", fallback: "default" });
  });
});
