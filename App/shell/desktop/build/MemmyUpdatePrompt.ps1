param(
  [string]$LockPath = "",
  [string]$AppExe = "",
  [string]$LanguagePath = "",
  [ValidateSet('Updating', 'Reopening', 'Missing', 'RecoveryFailed')]
  [string]$Mode = 'Updating'
)

$ErrorActionPreference = 'Continue'

function ConvertTo-PowerShellLiteral([string]$Value) {
  return "'" + $Value.Replace("'", "''") + "'"
}

$PromptMutex = $null

function Enter-MemmyUpdatePromptSingleton {
  try {
    $script:PromptMutex = [System.Threading.Mutex]::new($false, 'Local\MemmyUpdatePrompt')
    return $script:PromptMutex.WaitOne(0)
  } catch {
    return $true
  }
}

function Exit-MemmyUpdatePromptSingleton {
  if ($null -eq $script:PromptMutex) {
    return
  }

  try {
    $script:PromptMutex.ReleaseMutex() | Out-Null
  } catch {
  }

  $script:PromptMutex.Dispose()
  $script:PromptMutex = $null
}

function Resolve-MemmyPromptLanguage {
  if ($LanguagePath -and (Test-Path -LiteralPath $LanguagePath)) {
    $savedLanguage = ([string](Get-Content -LiteralPath $LanguagePath -Raw -ErrorAction SilentlyContinue)).Trim()
    if ($savedLanguage -eq 'zh-CN' -or $savedLanguage -eq 'en-US') {
      return $savedLanguage
    }
  }

  if ((Get-Culture).Name -like 'zh*') {
    return 'zh-CN'
  }
  return 'en-US'
}

# The actual lock is authoritative, including active.lock during a relay.
# A newly spawned Memmy.exe may be a background service, not a new window.
function Test-MemmyUpdatePromptDone {
  return $LockPath -and -not (Test-Path -LiteralPath $LockPath -PathType Container)
}

$chinese = (Resolve-MemmyPromptLanguage) -eq 'zh-CN'
$warning = $Mode -in @('Missing', 'RecoveryFailed')
$promptTitle = if ($warning) { 'Memmy' } elseif ($chinese) { 'Memmy 正在更新' } else { 'Memmy is updating' }
$promptBody = switch ($Mode) {
  'Missing' {
    if ($chinese) { '找不到 Memmy 的启动文件，请重新安装 Memmy。' }
    else { 'Memmy startup files are missing. Please reinstall Memmy.' }
  }
  'RecoveryFailed' {
    if ($chinese) { '无法恢复 Memmy 更新。请稍后重试，若问题持续，请联系支持。' }
    else { 'Memmy could not recover the update. Try again later or contact support.' }
  }
  'Reopening' {
    if ($chinese) { 'Memmy 正在更新，更新成功后将自动打开。' }
    else { 'Memmy will open automatically once the update succeeds.' }
  }
  'Updating' {
    if ($chinese) { 'Memmy 正在更新，请稍后再打开。' }
    else { 'Memmy is updating. Please open Memmy again in a moment.' }
  }
}

if (-not $warning -and (Test-MemmyUpdatePromptDone)) {
  exit 0
}

if (-not (Enter-MemmyUpdatePromptSingleton)) {
  exit 0
}

if ($warning) {
  try {
    Add-Type -AssemblyName PresentationFramework -ErrorAction Stop
    [System.Windows.MessageBox]::Show($promptBody, $promptTitle, 'OK', 'Warning') | Out-Null
  } finally {
    Exit-MemmyUpdatePromptSingleton
  }
  exit 0
}

$messageBoxCommand = @"
Add-Type -AssemblyName PresentationFramework -ErrorAction Stop
[System.Windows.MessageBox]::Show($(ConvertTo-PowerShellLiteral $promptBody), $(ConvertTo-PowerShellLiteral $promptTitle), [System.Windows.MessageBoxButton]::OK, [System.Windows.MessageBoxImage]::Information) | Out-Null
"@
$encodedCommand = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($messageBoxCommand))
$childPowerShell = Join-Path $PSHOME 'powershell.exe'
if (-not (Test-Path -LiteralPath $childPowerShell)) {
  $childPowerShell = 'powershell.exe'
}

try {
  $promptProcess = Start-Process -FilePath $childPowerShell -ArgumentList @(
    '-STA',
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    $encodedCommand
  ) -WindowStyle Hidden -PassThru -ErrorAction Stop

  while (-not $promptProcess.HasExited) {
    if (Test-MemmyUpdatePromptDone) {
      Stop-Process -Id $promptProcess.Id -Force -ErrorAction SilentlyContinue
      exit 0
    }
    Start-Sleep -Milliseconds 500
    $promptProcess.Refresh()
  }
  if ($promptProcess.ExitCode -ne 0) { exit 1 }
} catch {
  exit 1
} finally {
  Exit-MemmyUpdatePromptSingleton
}
