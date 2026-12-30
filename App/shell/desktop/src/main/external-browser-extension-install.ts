import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

export type ExternalBrowserName = 'chrome' | 'edge';
export type ExternalBrowserInstallPreparation = {
  status: 'browser-opened' | 'browser-not-found' | 'browser-launch-failed' | 'extension-missing';
  directory: string | null;
};

type LaunchCommand = { executable: string; args: string[]; waitForExit: boolean; browserPath?: string };

/** Opens only the browser's own extensions page; it never changes a browser profile or policy. */
export function externalBrowserExtensionManagerCommand(
  browser: ExternalBrowserName,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): LaunchCommand | null {
  const url = browser === 'chrome' ? 'chrome://extensions' : 'edge://extensions';
  if (platform === 'darwin') {
    return { executable: '/usr/bin/open', args: ['-a', browser === 'chrome' ? 'Google Chrome' : 'Microsoft Edge', url], waitForExit: true };
  }
  if (platform !== 'win32') return null;

  const product = browser === 'chrome' ? ['Google', 'Chrome'] : ['Microsoft', 'Edge'];
  const binary = browser === 'chrome' ? 'chrome.exe' : 'msedge.exe';
  const roots = [environment.PROGRAMFILES, environment['PROGRAMFILES(X86)'], environment.LOCALAPPDATA]
    .filter((value): value is string => Boolean(value));
  const executable = roots.map(root => win32.join(root, ...product, 'Application', binary)).find(fileExists);

  return executable ? { executable: 'powershell.exe', browserPath: executable,
    args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', openWindowsExtensions],
    waitForExit: true } : null;
}

// Chromium filters internal URLs on the Windows command line. UI Automation can
// address the omnibox directly, without typing a URL into the active application.
// The command is constant. Never interpolate a path or a renderer value here.
const openWindowsExtensions = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
$ui = [System.Windows.Automation.AutomationElement]
$value = [System.Windows.Automation.ValuePattern]::Pattern
$window = New-Object System.Windows.Automation.PropertyCondition($ui::ClassNameProperty, 'Chrome_WidgetWin_1')
$address = New-Object System.Windows.Automation.PropertyCondition($ui::ClassNameProperty, 'OmniboxViewViews')
$document = New-Object System.Windows.Automation.PropertyCondition($ui::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
$exe = $env:MEMMY_EXTENSION_BROWSER
$url = if ([IO.Path]::GetFileName($exe) -eq 'msedge.exe') { 'edge://extensions/' } else { 'chrome://extensions/' }

# Only use a new blank window owned by the selected browser.
function Windows { $ui::RootElement.FindAll('Children', $window) }
$old = @(Windows | ForEach-Object { $_.Current.NativeWindowHandle })
Start-Process -FilePath $exe -ArgumentList '--new-window','about:blank'
$until = [DateTime]::UtcNow.AddSeconds(45)
do {
  Start-Sleep -Milliseconds 200
  foreach ($w in (Windows)) {
    if ($old -contains $w.Current.NativeWindowHandle -or $w.Current.Name -notlike 'about:blank*') { continue }
    # Emulated PowerShell on ARM64 can read the process name but not its image path.
    $owner = Get-Process -Id $w.Current.ProcessId -ErrorAction SilentlyContinue
    if ($owner.Name -ne [IO.Path]::GetFileNameWithoutExtension($exe)) { continue }
    if ($owner.Path -and $owner.Path -ne $exe) { continue }
    $bar = $w.FindFirst('Descendants', $address)
    if ($bar -and $bar.GetCurrentPattern($value).Current.Value -eq 'about:blank') { break }
    $bar = $null
  }
} until ($bar -or [DateTime]::UtcNow -gt $until)
if (!$bar) { throw 'Browser window unavailable' }
$bar.SetFocus()
Start-Sleep -Milliseconds 200
if (!$bar.Current.HasKeyboardFocus) { throw 'Browser address bar lost focus' }
$inputValue = $bar.GetCurrentPattern($value)
$inputValue.SetValue($url)
Start-Sleep -Milliseconds 200
if (!$bar.Current.HasKeyboardFocus -or $inputValue.Current.Value.TrimEnd('/') -ne $url.TrimEnd('/')) {
  throw 'Browser address bar changed'
}
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
# Slow browser startup must not consume the navigation timeout.
$until = [DateTime]::UtcNow.AddSeconds(20)
do {
  Start-Sleep -Milliseconds 200
  foreach ($doc in $w.FindAll('Descendants', $document)) {
    if ($doc.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::ValueProperty) -eq $url) { exit 0 }
  }
} until ([DateTime]::UtcNow -gt $until)
throw 'Extensions page did not open'
`;

export async function launchExternalBrowserExtensionManager(
  browser: ExternalBrowserName,
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): Promise<'opened' | 'not-found' | 'failed'> {
  const command = externalBrowserExtensionManagerCommand(browser, platform, environment, fileExists);
  if (!command) return 'not-found';
  return new Promise(resolve => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const timeout = setTimeout(() => {
      child.kill();
      finish('failed');
    }, platform === 'win32' ? 85_000 : 8_000);
    const finish = (result: 'opened' | 'failed') => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
    };
    try {
      child = spawn(command.executable, command.args, { stdio: 'ignore', windowsHide: true,
        env: command.browserPath ? { ...environment, MEMMY_EXTENSION_BROWSER: command.browserPath } : environment,
        detached: !command.waitForExit });
    } catch {
      finish('failed');
      return;
    }
    child.once('error', () => finish('failed'));
    if (command.waitForExit) child.once('close', code => finish(code === 0 ? 'opened' : 'failed'));
    else child.once('spawn', () => { child.unref(); finish('opened'); });
  });
}
