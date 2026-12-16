param(
  [Parameter(Mandatory=$true)][ValidateSet('chrome','edge')][string]$Browser,
  [Parameter(Mandatory=$true)][string]$Executable
)
$ErrorActionPreference = 'Stop'
$name = if ($Browser -eq 'edge') { 'msedge' } else { 'chrome' }
$url = if ($Browser -eq 'edge') { 'edge://extensions/' } else { 'chrome://extensions/' }
if (-not (Test-Path -LiteralPath $Executable) -or [IO.Path]::GetFileNameWithoutExtension($Executable) -ne $name) {
  throw 'Invalid browser executable'
}

# Chromium ignores internal URLs passed by another process on Windows. Navigate
# the selected browser's omnibox only after confirming it owns the foreground.
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class MemmyExtensionManagerInput {
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {
    public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; public uint padding1, padding2;
  }
  [StructLayout(LayoutKind.Sequential)] public struct KEYINPUT { public uint type; public KEYBDINPUT ki; }
  [DllImport("user32.dll", EntryPoint="SendInput", SetLastError=true)] private static extern uint SendKeyInput(uint count, KEYINPUT[] inputs, int size);
  [DllImport("user32.dll")] private static extern uint MapVirtualKey(uint code, uint kind);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  private const uint KEYUP=2, UNICODE=4;
  private static KEYINPUT Key(ushort vk, ushort scan, uint flags) {
    var item=new KEYINPUT(); item.type=1; item.ki.wVk=vk; item.ki.wScan=scan; item.ki.dwFlags=flags; return item;
  }
  private static bool Send(List<KEYINPUT> inputs) {
    return SendKeyInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(KEYINPUT))) == inputs.Count;
  }
  public static bool CtrlL() {
    var ctrl=(ushort)0x11; var l=(ushort)0x4c;
    return Send(new List<KEYINPUT>{Key(ctrl,(ushort)MapVirtualKey(ctrl,0),0),Key(l,(ushort)MapVirtualKey(l,0),0),
      Key(l,(ushort)MapVirtualKey(l,0),KEYUP),Key(ctrl,(ushort)MapVirtualKey(ctrl,0),KEYUP)});
  }
  public static bool TypeText(string value) {
    var inputs=new List<KEYINPUT>();
    foreach(char c in value){inputs.Add(Key(0,c,UNICODE));inputs.Add(Key(0,c,UNICODE|KEYUP));}
    return Send(inputs);
  }
  public static bool Enter() {
    var key=(ushort)0x0d; var scan=(ushort)MapVirtualKey(key,0);
    return Send(new List<KEYINPUT>{Key(key,scan,0),Key(key,scan,KEYUP)});
  }
}
"@

function VisibleBrowser {
  Get-Process -Name $name -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } |
    Sort-Object StartTime -Descending | Select-Object -First 1
}
$process = VisibleBrowser
if (-not $process) {
  Start-Process -FilePath $Executable | Out-Null
  for ($attempt=0; $attempt -lt 60 -and -not $process; $attempt++) {
    Start-Sleep -Milliseconds 100
    $process = VisibleBrowser
  }
}
if (-not $process) { throw 'Browser window did not open' }
$shell = New-Object -ComObject WScript.Shell
if (-not $shell.AppActivate($process.Id)) { throw 'Could not activate browser' }
Start-Sleep -Milliseconds 200
function Assert-BrowserForeground {
  [uint32]$foregroundProcessId = 0
  [void][MemmyExtensionManagerInput]::GetWindowThreadProcessId(
    [MemmyExtensionManagerInput]::GetForegroundWindow(), [ref]$foregroundProcessId)
  if (-not $foregroundProcessId -or (Get-Process -Id $foregroundProcessId -ErrorAction SilentlyContinue).ProcessName -ne $name) {
    throw 'Browser lost foreground before navigation'
  }
}
Assert-BrowserForeground
if (-not [MemmyExtensionManagerInput]::CtrlL()) { throw 'Could not focus browser address bar' }
Start-Sleep -Milliseconds 100
Assert-BrowserForeground
if (-not [MemmyExtensionManagerInput]::TypeText($url)) { throw 'Could not type extensions page' }
Start-Sleep -Milliseconds 100
Assert-BrowserForeground
if (-not [MemmyExtensionManagerInput]::Enter()) { throw 'Could not open extensions page' }
