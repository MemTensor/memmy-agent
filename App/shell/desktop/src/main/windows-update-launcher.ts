import type { ChildProcess } from "node:child_process";
import { lstatSync } from "node:fs";

/**
 * Creates the PowerShell script that launches the Windows update helper hidden.
 *
 * Windows Script Host can be absent on machines where the optional VBScript
 * feature was removed, so the update helper must not go through a .vbs launcher.
 *
 * @param command The helper launch command and arguments.
 * @returns The PowerShell script content.
 */
const createWindowsUpdateLauncherScript = (command: string[]): string => {
  const executable = command[0];
  if (!executable) throw new Error("Windows update helper command requires an executable");
  // Start-Process joins string[] without adding quotes. Build the Windows command
  // line ourselves, then embed it as one literal PowerShell string.
  const argumentList = command.slice(1).map(quoteWindowsArgument).join(" ");
  const argumentAssignment = command.length > 1
    ? `\n  $startArguments['ArgumentList'] = '${escapePowerShellString(argumentList)}'`
    : "";
  return `$ErrorActionPreference = 'Stop'
$launcherPath = $PSCommandPath
$exitCode = 0
try {
  $startArguments = @{ FilePath = '${escapePowerShellString(executable)}'; WindowStyle = 'Hidden'; ErrorAction = 'Stop' }${argumentAssignment}
  Start-Process @startArguments
} catch {
  $message = "Failed to start Memmy Windows update helper: $($_.Exception.Message)"
  Add-Content -LiteralPath ($launcherPath + '.log') -Value $message -Encoding UTF8 -ErrorAction SilentlyContinue
  [Console]::Error.WriteLine($message)
  $exitCode = 1
} finally {
  Remove-Item -LiteralPath $launcherPath -Force -ErrorAction SilentlyContinue
}
exit $exitCode
`;
};

/**
 * Creates a Windows PowerShell compatible launcher file.
 *
 * Windows PowerShell 5 decodes a BOM-less script with the active system code page,
 * corrupting non-ASCII update paths before the helper starts.
 */
export const createWindowsUpdateLauncherFile = (command: string[]): Buffer => {
  const script = createWindowsUpdateLauncherScript(command);
  return Buffer.from(`\uFEFF${script}`, "utf16le");
};

/** Wait for both the launcher exit and the ready file created by this attempt’s install helper. */
export const waitForWindowsUpdateLauncher = (
  child: Pick<ChildProcess, "once" | "removeListener" | "kill">,
  readyPath: string,
  timeoutMs = 10_000
): Promise<void> => new Promise((resolve, reject) => {
  let launcherExited = false;
  let readyPoll: NodeJS.Timeout | undefined;
  const finish = (error?: Error) => {
    clearInterval(readyPoll);
    clearTimeout(timer);
    child.removeListener("error", onError);
    child.removeListener("close", onClose);
    if (error) reject(error); else resolve();
  };
  const checkReady = (): boolean => {
    try {
      if (!lstatSync(readyPath, { throwIfNoEntry: false })?.isFile()) return false;
      finish();
    } catch (error) {
      finish(error as Error);
    }
    return true;
  };
  const onError = (error: Error) => finish(error);
  const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
    if (code !== 0) {
      finish(new Error(`Windows update launcher exited with code ${code ?? "unknown"}${signal ? ` (${signal})` : ""}`));
      return;
    }
    launcherExited = true;
    if (!checkReady()) readyPoll = setInterval(checkReady, 100);
  };
  const timer = setTimeout(() => {
    if (launcherExited && checkReady()) return;
    finish(new Error(launcherExited
      ? "Windows update helper timed out before acknowledging the handoff"
      : "Windows update launcher timed out before starting the helper"));
    if (!launcherExited) {
      try { child.kill(); } catch { /* The launcher may have exited at the deadline. */ }
    }
  }, timeoutMs);
  child.once("error", onError);
  child.once("close", onClose);
});

/** Preserve quotes, empty values, and backslashes before quotes or the closing quote. */
const quoteWindowsArgument = (value: string): string => {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;
};

const escapePowerShellString = (value: string): string => {
  return value.replaceAll("'", "''");
};
