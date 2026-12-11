import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LOOKUP_DIRS,
  findExecutable,
  joinPathList,
  lookupDirs,
  resetDesktopEngineCache,
  shellLaunch,
  splitCommandLine,
  splitPathList
} from "../assist/executables.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A PATH directory holding only the given commands. */
function binWith(...commands: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "memmy-assist-exec-"));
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

/** A set of "files that exist": Windows paths cannot be opened on other platforms, so injection replaces the filesystem. */
function existsIn(files: readonly string[]): (path: string) => boolean {
  const set = new Set(files);
  return (path) => set.has(path);
}

describe("findExecutable", () => {
  const macEnvironment = { HOME: "/Users/example user", PATH: "/opt/homebrew/bin" };
  const standaloneCodex = "/opt/homebrew/bin/codex";
  const bundledCodex = "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

  it.each([
    "/Applications/ChatGPT.app",
    "/Users/example user/Applications/ChatGPT.app",
    "/Applications/Codex.app"
  ])("prefers Codex inside %s to the standalone CLI on macOS", (bundle) => {
    const engine = posix.join(bundle, bundledCodex);
    expect(findExecutable("codex", macEnvironment, {
      platform: "darwin",
      exists: existsIn([engine, standaloneCodex])
    })).toBe(engine);
  });

  it("uses the standalone CLI when the macOS app's engine is missing", () => {
    expect(findExecutable("codex", macEnvironment, {
      platform: "darwin",
      exists: existsIn(["/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", standaloneCodex])
    })).toBe(standaloneCodex);
  });

  it("looks through the PATH directories and the usual places", () => {
    // The command name carries no directory, so it can only be found on PATH and in the usual directories.
    const bin = binWith("memmy-only-here");
    expect(findExecutable("memmy-only-here", { PATH: bin } as NodeJS.ProcessEnv)).toBe(join(bin, "memmy-only-here"));
  });

  it("takes a path as a path instead of joining it to every PATH directory", () => {
    const bin = binWith("memmy-by-path");
    const file = join(bin, "memmy-by-path");
    // An absolute path only has its existence checked; joining it onto another directory produces a path that does not
    // exist.
    expect(findExecutable(file, { PATH: "/nonexistent" } as NodeJS.ProcessEnv)).toBe(file);
    expect(findExecutable(join(bin, "missing"), { PATH: "/nonexistent" } as NodeJS.ProcessEnv)).toBeNull();
    // A relative form that carries a directory is treated as a path and never looked up on PATH.
    expect(findExecutable("./bin/memmy-by-path", { PATH: bin } as NodeJS.ProcessEnv)).toBeNull();
  });

  it("returns null when nothing matches", () => {
    expect(findExecutable("memmy-nowhere", { PATH: binWith() } as NodeJS.ProcessEnv, {
      // The usual directories may hold something with the same name; only the injected copy counts here.
      exists: () => false
    })).toBeNull();
  });

  it("splits PATH with semicolons on Windows and finds the .cmd behind the command name", () => {
    // On Windows PATH is separated by `;`, the command name carries no suffix, and the actual file is `.cmd`.
    const exists = existsIn(["C:\\tools\\cursor-agent.cmd"]);
    const found = findExecutable(
      "cursor-agent",
      { PATH: "C:\\Windows;C:\\tools", PATHEXT: ".COM;.EXE;.BAT;.CMD" } as NodeJS.ProcessEnv,
      { platform: "win32", exists }
    );
    expect(found).toBe("C:\\tools\\cursor-agent.cmd");
  });

  it("does not split a Windows PATH with colons", () => {
    // Splitting on `:` joins the two parts into a directory that does not exist: this case guards the spot where only
    // the separator was changed.
    const exists = existsIn(["C:\\tools\\cursor-agent.cmd"]);
    expect(findExecutable(
      "cursor-agent",
      { PATH: "C:\\Windows:C:\\tools" } as NodeJS.ProcessEnv,
      { platform: "win32", exists }
    )).toBeNull();
  });

  it("falls back to the default PATHEXT when the environment has none", () => {
    // A packaged environment may have no PATHEXT, and the four default suffixes still have to match.
    const exists = existsIn(["C:\\Windows\\npm.EXE"]);
    expect(findExecutable("npm", { PATH: "C:\\Windows" } as NodeJS.ProcessEnv, {
      platform: "win32",
      exists
    })).toBe("C:\\Windows\\npm.EXE");
  });

  it("honours a custom PATHEXT", () => {
    const exists = existsIn(["C:\\tools\\my-tool.ps1"]);
    expect(findExecutable("my-tool", { PATH: "C:\\tools", PATHEXT: ".PS1" } as NodeJS.ProcessEnv, {
      platform: "win32",
      exists
    })).toBe("C:\\tools\\my-tool.ps1");
  });

  it("only looks at PATHEXT on Windows", () => {
    // On macOS and Linux the command is the file name itself, so no suffix should be appended.
    const bin = binWith("memmy-no-suffix");
    const exists = existsIn([join(bin, "memmy-no-suffix.cmd")]);
    expect(findExecutable("memmy-no-suffix", { PATH: bin, PATHEXT: ".CMD" } as NodeJS.ProcessEnv, { exists })).toBeNull();
  });

  it("treats a Windows absolute path as a path", () => {
    const exists = existsIn(["C:\\Program Files\\App\\engine.exe"]);
    expect(findExecutable("C:\\Program Files\\App\\engine.exe", {} as NodeJS.ProcessEnv, {
      platform: "win32",
      exists
    })).toBe("C:\\Program Files\\App\\engine.exe");
  });

  it("reads the environment block's `Path` spelling", () => {
    // The Windows environment block spells it `Path`; `{...process.env}` copied into a plain object has no
    // case-insensitive proxy, so reading only env.PATH really finds nothing.
    const exists = existsIn(["C:\\tools\\opencode.cmd"]);
    expect(findExecutable("opencode", { Path: "C:\\tools" } as NodeJS.ProcessEnv, {
      platform: "win32",
      exists
    })).toBe("C:\\tools\\opencode.cmd");
  });

  it("prefers the .cmd over the extensionless sh shim npm writes beside it", () => {
    // npm's bin-links writes three files per command on Windows: an extensionless sh script, `.cmd` and `.ps1`.
    // The extensionless one is for a posix shell and spawn fails with ENOENT, so trying it first selects a file that
    // exists but cannot run.
    const exists = existsIn(["C:\\tools\\opencode", "C:\\tools\\opencode.cmd"]);
    expect(findExecutable("opencode", { PATH: "C:\\tools", PATHEXT: ".COM;.EXE;.BAT;.CMD" } as NodeJS.ProcessEnv, {
      platform: "win32",
      exists
    })).toBe("C:\\tools\\opencode.cmd");
  });

  it("still falls back to an extensionless file when no suffixed one exists", () => {
    // A genuine PE executable still has to be recognised: the extensionless candidate is only ordered last, not
    // removed.
    const exists = existsIn(["C:\\tools\\native-tool"]);
    expect(findExecutable("native-tool", { PATH: "C:\\tools", PATHEXT: ".EXE" } as NodeJS.ProcessEnv, {
      platform: "win32",
      exists
    })).toBe("C:\\tools\\native-tool");
  });

  it("also looks in the Windows usual places", () => {
    const env = {
      PATH: "",
      APPDATA: "C:\\Users\\q sun\\AppData\\Roaming"
    } as NodeJS.ProcessEnv;
    const exists = existsIn(["C:\\Users\\q sun\\AppData\\Roaming\\npm\\pi-acp.cmd"]);
    expect(findExecutable("pi-acp", env, { platform: "win32", exists }))
      .toBe("C:\\Users\\q sun\\AppData\\Roaming\\npm\\pi-acp.cmd");
  });
});

describe("splitPathList / joinPathList", () => {
  it("keeps POSIX directories as they are", () => {
    // Directory names may contain spaces, and nothing is trimmed on posix.
    expect(splitPathList("/usr/bin:/Users/a b/bin::/bin")).toEqual(["/usr/bin", "/Users/a b/bin", "/bin"]);
    expect(joinPathList(["/usr/bin", "/bin"])).toBe("/usr/bin:/bin");
  });

  it("strips the stray spaces and quotes Windows PATH entries often carry", () => {
    expect(splitPathList(' C:\\Windows ; "C:\\Program Files\\App";;C:\\tools ', "win32"))
      .toEqual(["C:\\Windows", "C:\\Program Files\\App", "C:\\tools"]);
    expect(joinPathList(["C:\\Windows", "C:\\tools"], "win32")).toBe("C:\\Windows;C:\\tools");
  });
});

describe("lookupDirs", () => {
  it("gives the Windows places on Windows", () => {
    const dirs = lookupDirs("win32", {
      LOCALAPPDATA: "C:\\Users\\q sun\\AppData\\Local",
      APPDATA: "C:\\Users\\q sun\\AppData\\Roaming",
      USERPROFILE: "C:\\Users\\q sun",
      ProgramFiles: "C:\\Program Files"
    } as NodeJS.ProcessEnv);
    expect(dirs).toContain("C:\\Users\\q sun\\AppData\\Local\\Programs");
    expect(dirs).toContain("C:\\Users\\q sun\\AppData\\Local\\Microsoft\\WindowsApps");
    expect(dirs).toContain("C:\\Users\\q sun\\AppData\\Roaming\\npm");
    expect(dirs).toContain("C:\\Program Files");
    // macOS directories are meaningless on Windows.
    expect(dirs).not.toContain("/opt/homebrew/bin");
  });

  it("keeps the macOS / Linux places elsewhere", () => {
    const dirs = lookupDirs("darwin");
    expect(dirs).toContain("/opt/homebrew/bin");
    expect(LOOKUP_DIRS).toContain("/usr/local/bin");
  });
});

describe("shellLaunch", () => {
  it("starts normally on macOS / Linux", () => {
    const spec = shellLaunch("/opt/homebrew/bin/cursor-agent", ["acp"], { platform: "darwin" });
    expect(spec).toEqual({ command: "/opt/homebrew/bin/cursor-agent", args: ["acp"] });
  });

  it("leaves an .exe alone on Windows", () => {
    const spec = shellLaunch("C:\\tools\\agent.exe", ["acp"], { platform: "win32" });
    expect(spec).toEqual({ command: "C:\\tools\\agent.exe", args: ["acp"] });
  });

  it("hands a .cmd to cmd.exe and quotes every part of the command line", () => {
    // `.cmd` is a batch script and Node cannot spawn it directly, and a directory with spaces must not be split at the
    // space.
    const spec = shellLaunch(
      "C:\\Users\\q sun\\AppData\\Roaming\\npm\\npm.cmd",
      ["install", "--prefix", "C:\\Users\\q sun\\.memmy\\assist\\adapters", "pkg@^1.0.0"],
      { platform: "win32", env: { ComSpec: "C:\\Windows\\system32\\cmd.exe" } as NodeJS.ProcessEnv }
    );
    expect(spec.command).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(spec.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    // Wrap the whole command in one more pair of quotes: cmd's `/s` strips the outermost pair and what remains is the
    // properly quoted command.
    expect(spec.args[3]).toBe(
      '""C:\\Users\\q sun\\AppData\\Roaming\\npm\\npm.cmd" "install" "--prefix" '
      + '"C:\\Users\\q sun\\.memmy\\assist\\adapters" "pkg@^1.0.0""'
    );
    expect(spec.windowsVerbatimArguments).toBe(true);
  });

  it("switches an extensionless command to the .cmd beside it", () => {
    // Resolving to the extensionless path and spawning it directly fails with ENOENT on Windows; a `.cmd` of the same
    // name next to it is used instead.
    const spec = shellLaunch("C:\\tools\\opencode", ["acp"], {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\system32\\cmd.exe" } as NodeJS.ProcessEnv,
      exists: (path) => path === "C:\\tools\\opencode.cmd"
    });
    expect(spec.command).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(spec.args[3]).toContain("opencode.cmd");
  });

  it("hands a bare command to cmd.exe when the caller asks for it", () => {
    // Command-line tools installed by npm appear on PATH without a suffix, and cmd's own PATHEXT resolves them.
    const spec = shellLaunch("npm", ["install"], { platform: "win32", always: true, env: {} as NodeJS.ProcessEnv });
    expect(spec.command).toBe("cmd.exe");
    expect(spec.args).toEqual(["/d", "/s", "/c", '""npm" "install""']);
  });

  it("does not wrap a bare command on Windows unless asked", () => {
    expect(shellLaunch("agent", [], { platform: "win32" })).toEqual({ command: "agent", args: [] });
  });
});

describe("desktop app engines on Windows", () => {
  /**
   * Lookup of installed packages in the registry: a real install runs `reg query <registry> /f <name prefix> /k`
   * and then `reg query <registry>\<package> /v PackageRootFolder` for each package.
   */
  const REPOSITORY = "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
  const HIVE = "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";

  function registryReader(packages: readonly string[], roots: Record<string, string>) {
    const queries: string[] = [];
    const readRegistry = (args: readonly string[]): string | null => {
      queries.push(args.join(" "));
      if (args[0] === "query" && args[1] === REPOSITORY && args[2] === "/f") {
        const matched = packages.filter((name) => name.startsWith(args[3]!));
        return matched.length ? matched.map((name) => `${HIVE}\\${name}`).join("\r\n") : null;
      }
      if (args[0] === "query" && args[2] === "/v" && args[3] === "PackageRootFolder") {
        const root = roots[args[1]!.slice(REPOSITORY.length + 1)];
        return root ? `    PackageRootFolder    REG_SZ    ${root}\r\n` : null;
      }
      return null;
    };
    return { readRegistry, queries };
  }

  /** Only the listed paths count as existing: real Windows paths cannot be opened on macOS, so they have to be injected. */
  function onlyThese(paths: readonly string[]) {
    const present = new Set(paths.map((path) => path.toLowerCase()));
    return (candidate: string) => present.has(candidate.toLowerCase());
  }

  const WINDOWS_ENV = {
    ProgramFiles: "C:\\Program Files",
    LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local",
    USERPROFILE: "C:\\Users\\someone",
    PATH: "C:\\Windows\\System32",
    PATHEXT: ".COM;.EXE;.BAT;.CMD"
  } as NodeJS.ProcessEnv;

  afterEach(() => {
    resetDesktopEngineCache();
  });

  it("finds the engine inside the ChatGPT desktop package", () => {
    // The website download and the Store channel are the same MSIX package; the directory cannot be enumerated but an
    // exact path can be executed.
    const name = "OpenAI.Codex_26.1120.6357.0_arm64__2p2nqsd0c76g0";
    const root = `C:\\Program Files\\WindowsApps\\${name}`;
    const engine = `${root}\\app\\resources\\codex.exe`;
    const { readRegistry } = registryReader([name], { [name]: root });

    expect(findExecutable("codex", WINDOWS_ENV, {
      platform: "win32",
      exists: onlyThese([engine]),
      readRegistry
    })).toBe(engine);
  });

  it("skips a package that has no engine and keeps looking", () => {
    // The same machine also has runtime packages such as CodexPrimaryRuntime that contain no engine, and that one has
    // a higher version.
    const runtime = "OpenAI.CodexPrimaryRuntime.v26-1123-915-0_26.1123.915.0_arm64__3k8sg7r9htsxt";
    const app = "OpenAI.Codex_26.1120.6357.0_arm64__2p2nqsd0c76g0";
    const runtimeRoot = `C:\\Program Files\\WindowsApps\\${runtime}`;
    const appRoot = `C:\\Program Files\\WindowsApps\\${app}`;
    const engine = `${appRoot}\\app\\resources\\codex.exe`;
    const { readRegistry } = registryReader([runtime, app], { [runtime]: runtimeRoot, [app]: appRoot });

    expect(findExecutable("codex", WINDOWS_ENV, {
      platform: "win32",
      exists: onlyThese([engine]),
      readRegistry
    })).toBe(engine);
  });

  it("prefers the newest package when an old version is still installed", () => {
    const older = "OpenAI.Codex_26.1000.1.0_arm64__aaaaaaaaaaaaaaaa";
    const newer = "OpenAI.Codex_26.2000.1.0_arm64__bbbbbbbbbbbbbbbb";
    const roots = {
      [older]: `C:\\Program Files\\WindowsApps\\${older}`,
      [newer]: `C:\\Program Files\\WindowsApps\\${newer}`
    };
    const { readRegistry } = registryReader([older, newer], roots);

    expect(findExecutable("codex", WINDOWS_ENV, {
      platform: "win32",
      exists: onlyThese([
        `${roots[older]}\\app\\resources\\codex.exe`,
        `${roots[newer]}\\app\\resources\\codex.exe`
      ]),
      readRegistry
    })).toBe(`${roots[newer]}\\app\\resources\\codex.exe`);
  });

  it("uses the registry-recorded location when the package is not on the system drive", () => {
    const name = "OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0";
    const root = `D:\\WindowsApps\\${name}`;
    const engine = `${root}\\app\\resources\\codex.exe`;
    const { readRegistry } = registryReader([name], { [name]: root });

    expect(findExecutable("codex", WINDOWS_ENV, {
      platform: "win32",
      exists: onlyThese([engine]),
      readRegistry
    })).toBe(engine);
  });

  it("does not touch the registry on other platforms", () => {
    let queried = false;
    const readRegistry = () => {
      queried = true;
      return null;
    };
    expect(findExecutable("codex", { PATH: "/usr/bin" } as NodeJS.ProcessEnv, {
      platform: "darwin",
      exists: () => false,
      readRegistry
    })).toBeNull();
    expect(queried).toBe(false);
  });

  it("queries the registry once while the answer stands", () => {
    const name = "OpenAI.Codex_26.1120.6357.0_arm64__2p2nqsd0c76g0";
    const root = `C:\\Program Files\\WindowsApps\\${name}`;
    const engine = `${root}\\app\\resources\\codex.exe`;
    const { readRegistry, queries } = registryReader([name], { [name]: root });
    const options = { platform: "win32" as const, exists: onlyThese([engine]), readRegistry };

    expect(findExecutable("codex", WINDOWS_ENV, options)).toBe(engine);
    const afterFirst = queries.length;
    expect(findExecutable("codex", WINDOWS_ENV, options)).toBe(engine);
    // The second call hits the cache directly: the assist panel asks whether it can be used on every refresh and must
    // not start a reg.exe each time.
    expect(queries.length).toBe(afterFirst);
  });

  it("looks again once the cached engine is gone", () => {
    // After an app update the package directory is renamed and the old path disappears: a path that no longer exists
    // must not be returned forever.
    const oldName = "OpenAI.Codex_26.1120.6357.0_arm64__2p2nqsd0c76g0";
    const newName = "OpenAI.Codex_26.3000.1.0_arm64__cccccccccccccccc";
    const oldEngine = `C:\\Program Files\\WindowsApps\\${oldName}\\app\\resources\\codex.exe`;
    const newEngine = `C:\\Program Files\\WindowsApps\\${newName}\\app\\resources\\codex.exe`;

    const first = registryReader([oldName], { [oldName]: `C:\\Program Files\\WindowsApps\\${oldName}` });
    expect(findExecutable("codex", WINDOWS_ENV, {
      platform: "win32",
      exists: onlyThese([oldEngine]),
      readRegistry: first.readRegistry
    })).toBe(oldEngine);

    const second = registryReader([newName], { [newName]: `C:\\Program Files\\WindowsApps\\${newName}` });
    expect(findExecutable("codex", WINDOWS_ENV, {
      platform: "win32",
      exists: onlyThese([newEngine]),
      readRegistry: second.readRegistry
    })).toBe(newEngine);
  });
});

describe("splitCommandLine", () => {
  it("keeps a quoted Windows path in one piece", () => {
    // That is how the override value is used: the default Windows install path contains a space, and splitting on
    // whitespace cuts the command to `C:\Program`.
    expect(splitCommandLine('"C:\\Program Files\\WindowsApps\\OpenAI.Codex\\codex.exe" app-server'))
      .toEqual(["C:\\Program Files\\WindowsApps\\OpenAI.Codex\\codex.exe", "app-server"]);
  });

  it("accepts single quotes and drops them", () => {
    expect(splitCommandLine("'/opt/my agents/codex' --profile acp"))
      .toEqual(["/opt/my agents/codex", "--profile", "acp"]);
  });

  it("splits plain values exactly like splitting on whitespace", () => {
    expect(splitCommandLine("  codex   app-server  ")).toEqual(["codex", "app-server"]);
    expect(splitCommandLine("codex")).toEqual(["codex"]);
    expect(splitCommandLine("   ")).toEqual([]);
  });
});
