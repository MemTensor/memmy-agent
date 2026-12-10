import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";

const installer = readFileSync(new URL("../build/installer-win-unsigned.nsh", import.meta.url), "utf8");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Exercise the script the installer actually writes, without building or running
// an installer. Expand NSIS strings once so path data never becomes script code.
function installedFile(name: string, installDir: string, launcherDir: string): Buffer {
  const marker = `FileOpen $1 "$0\\${name}" w`;
  const offset = installer.indexOf(marker);
  if (offset < 0) throw new Error(`Missing generated installer file: ${name}`);
  const body = installer.slice(offset + marker.length).split("FileClose $1", 1)[0]!;
  const variables: Record<string, string> = {
    "$": "$", INSTDIR: installDir, "0": launcherDir, "{PRODUCT_FILENAME}": "Memmy",
    "\\r": "\r", "\\n": "\n", "\\t": "\t", '\\"': '"',
  };
  const chunks: Buffer[] = [];
  for (const line of body.split("\n")) {
    const byte = /^\s*FileWriteByte \$1 "(\d+)"\s*$/.exec(line);
    if (byte) chunks.push(Buffer.from([Number(byte[1])]));
    const text = /^\s*FileWriteUTF16LE \$1 "(.*)"\s*$/.exec(line);
    if (text) chunks.push(Buffer.from(text[1]!.replace(/\$(\$|INSTDIR|0|\{PRODUCT_FILENAME\}|\\[rnt"])/g,
      (_match, key: string) => variables[key]!), "utf16le"));
  }
  return Buffer.concat(chunks);
}

const guiProbeSource = `
using System;
using System.IO;
using System.Runtime.InteropServices;

public static class LauncherProbe {
  [StructLayout(LayoutKind.Sequential)]
  private struct StartupInfo {
    public uint Size;
    public IntPtr Reserved, Desktop, Title;
    public uint X, Y, XSize, YSize, XChars, YChars, FillAttribute, Flags;
    public ushort ShowWindow, ReservedSize;
    public IntPtr ReservedData, StdIn, StdOut, StdErr;
  }

  [DllImport("kernel32.dll", EntryPoint = "GetStartupInfoW", ExactSpelling = true)]
  private static extern void GetStartupInfo(out StartupInfo info);
  [DllImport("kernel32.dll")]
  private static extern bool AttachConsole(uint processId);
  [DllImport("kernel32.dll")]
  private static extern bool FreeConsole();
  [DllImport("kernel32.dll")]
  private static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr window);

  public static int InitialShowWindow() {
    StartupInfo info;
    GetStartupInfo(out info);
    return (info.Flags & 1) == 0 ? -1 : info.ShowWindow;
  }

  public static bool ConsoleWindowVisible() {
    return IsWindowVisible(GetConsoleWindow());
  }

  public static void Main() {
    bool attached = AttachConsole(uint.MaxValue);
    if (attached) FreeConsole();
    string result = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "gui-result.txt");
    File.WriteAllLines(result + ".tmp", new[] { Directory.GetCurrentDirectory(), attached.ToString() });
    File.Move(result + ".tmp", result);
  }
}
`;

const guardProbeSource = `
$ErrorActionPreference = 'Stop'
$null = [Reflection.Assembly]::LoadFrom($env:MEMMY_TEST_GUI_PROBE)
$resultPath = $env:MEMMY_TEST_GUARD_RESULT
@{
  showWindow = [LauncherProbe]::InitialShowWindow()
  consoleVisible = [LauncherProbe]::ConsoleWindowVisible()
  workingDirectory = [Environment]::CurrentDirectory
} | ConvertTo-Json -Compress | Set-Content -LiteralPath ($resultPath + '.tmp') -Encoding UTF8
Move-Item -LiteralPath ($resultPath + '.tmp') -Destination $resultPath
`;

async function readLaunchResult(path: string): Promise<string> {
  await expect.poll(() => existsSync(path), { timeout: 10_000 }).toBe(true);
  return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
}

describe.runIf(process.platform === "win32")("installed Windows GUI launch proxy", () => {
  it("starts the GUI without a console and starts the upgrade guard hidden when locked", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "memmy-gui-launcher-")));
    roots.push(root);
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const installDir = join(root, "中文 %USERNAME% $name `tick O'Brien", "Memmy");
    const localAppData = join(root, "Local 中文 %USERNAME%");
    const appData = join(root, "Roaming");
    const launcherDir = join(localAppData, "Memmy", "launcher");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(launcherDir, { recursive: true });

    const guiPath = join(installDir, "Memmy.exe");
    const guiSourcePath = join(root, "LauncherProbe.cs");
    const probePath = join(root, "LauncherProbe.exe");
    const guiResultPath = join(installDir, "gui-result.txt");
    writeFileSync(guiSourcePath, guiProbeSource);
    const compiler = join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
    const compile = spawnSync(compiler, ["/nologo", "/target:winexe", `/out:${probePath}`, guiSourcePath], {
      encoding: "utf8", windowsHide: true, timeout: 15_000,
    });
    expect(compile.error).toBeUndefined();
    expect(compile.status, compile.stderr || compile.stdout).toBe(0);
    copyFileSync(probePath, guiPath);

    const launcherPath = join(launcherDir, "MemmyLauncher.js");
    copyFileSync(new URL("../build/MemmyLauncher.js", import.meta.url), launcherPath);
    writeFileSync(join(launcherDir, "MemmyLauncher.path"), installedFile("MemmyLauncher.path", installDir, launcherDir));
    writeFileSync(join(launcherDir, "MemmyLauncher.ps1"), Buffer.from("\uFEFF" + guardProbeSource, "utf16le"));

    function launch(guardResultPath: string): void {
      const wscript = join(systemRoot, "System32", "wscript.exe");
      const result = spawnSync(wscript, [launcherPath], {
        // Use pipes so WScript starts without the test runner's console.
        encoding: "utf8", windowsHide: true, timeout: 15_000,
        env: { ...process.env, APPDATA: appData, LOCALAPPDATA: localAppData,
          MEMMY_TEST_GUI_PROBE: probePath, MEMMY_TEST_GUARD_RESULT: guardResultPath },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
    }

    const unlockedGuardResult = join(root, "unlocked-guard.json");
    launch(unlockedGuardResult);
    const [workingDirectory, attachedToParentConsole] = (await readLaunchResult(guiResultPath)).trimEnd().split(/\r?\n/);
    expect(realpathSync.native(workingDirectory!)).toBe(installDir);
    expect(attachedToParentConsole).toBe("False");
    rmSync(guiResultPath);

    const lockPaths = [
      join(appData, "Memmy", "prepared-required-update.json.lock"),
      join(installDir, "data", "Memmy", "prepared-required-update.json.lock"),
      join(localAppData, "Memmy", "upgrade-staging", "active.lock"),
    ];
    for (const lockPath of lockPaths) {
      if (lockPath === lockPaths[2]) rmSync(guiPath);
      mkdirSync(lockPath, { recursive: true });
      const guardResultPath = join(dirname(lockPath), "guard-result.json");
      launch(guardResultPath);
      const guard = JSON.parse(await readLaunchResult(guardResultPath));
      expect(guard.showWindow).toBe(0); // STARTF_USESHOWWINDOW + SW_HIDE, before PowerShell runs.
      expect(guard.consoleVisible).toBe(false);
      expect(realpathSync.native(guard.workingDirectory)).toBe(launcherDir);
      rmSync(lockPath, { recursive: true });
    }

    // ShellExecute can start the child after the script returns.
    await delay(250);
    expect(existsSync(guiResultPath)).toBe(false);
    expect(existsSync(unlockedGuardResult)).toBe(false);
  }, 90_000);
});

describe.runIf(process.platform === "win32")("installed PowerShell launch proxy", () => {
  it.each(["中文 Path", "中文 $USERNAME `tick O'Brien"])(
    "preserves literal installation and launcher paths containing %s",
    (pathPart) => {
      // PowerShell expands 8.3 aliases in $PSScriptRoot (e.g. RUNNER~1). Use the
      // same filesystem identity while retaining all special path characters.
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "memmy-installer-launcher-")));
      roots.push(root);
      const installDir = join(root, pathPart, "Program Files", "Memmy");
      const launcherDir = join(root, pathPart, "Local AppData", "Memmy", "launcher");
      mkdirSync(installDir, { recursive: true });
      mkdirSync(launcherDir, { recursive: true });
      writeFileSync(join(installDir, "Memmy.exe"), "fixture: not executed");
      writeFileSync(join(launcherDir, "MemmyLauncher.path"), installedFile("MemmyLauncher.path", installDir, launcherDir));

      // Capture the final launch boundary; never start an app or touch real data.
      const capture = `function Start-Process {
  param([string]$FilePath, [string]$WorkingDirectory)
  @{ appExe = $FilePath; workingDirectory = $WorkingDirectory;
     promptPath = $script:promptPath; recoveryPath = $script:recoveryPath;
     migrationRecoveryPath = $script:migrationRecoveryPath;
     legacyUserDataRoot = $script:legacyUserDataRoot } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $env:MEMMY_INSTALLER_LAUNCH_RESULT -Encoding UTF8
}\r\n`;
      const generated = installedFile("MemmyLauncher.ps1", installDir, launcherDir).toString("utf16le").replace(/^\uFEFF/, "");
      const scriptPath = join(launcherDir, "MemmyLauncher.ps1");
      writeFileSync(scriptPath, Buffer.from("\uFEFF" + capture + generated, "utf16le"));
      const resultPath = join(root, "launch-result.json");
      const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const result = spawnSync(powershell,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath], {
          encoding: "utf8", windowsHide: true, timeout: 30_000,
          env: { ...process.env, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local"),
            MEMMY_INSTALLER_LAUNCH_RESULT: resultPath },
        });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr || result.stdout).toBe(0);
      const launched = JSON.parse(readFileSync(resultPath, "utf8").replace(/^\uFEFF/, ""));
      expect(launched).toEqual({
        appExe: join(installDir, "Memmy.exe"), workingDirectory: installDir,
        promptPath: join(launcherDir, "MemmyUpdatePrompt.ps1"),
        recoveryPath: join(launcherDir, "MemmyWindowsUpgradeRecovery.ps1"),
        migrationRecoveryPath: join(launcherDir, "MemmyWindowsDataMigration.ps1"),
        legacyUserDataRoot: join(installDir, "data", "Memmy"),
      });
    }, 60_000,
  );
});
