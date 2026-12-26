# The Run entry has no switches. Only a user opening a shortcut requests feedback.
param([switch]$Shortcut)

$ErrorActionPreference = 'Stop'
$promptPath = Join-Path $PSScriptRoot 'MemmyUpdatePrompt.ps1'
$recoveryPath = Join-Path $PSScriptRoot 'MemmyWindowsUpgradeRecovery.ps1'
$migrationRecoveryPath = Join-Path $PSScriptRoot 'MemmyWindowsDataMigration.ps1'
$userDataRoot = Join-Path $env:APPDATA 'Memmy'
$languagePath = Join-Path $userDataRoot 'update-prompt-language.txt'
$localRoot = Join-Path $env:LOCALAPPDATA 'Memmy'
$relayLockPath = Join-Path $localRoot 'upgrade-staging\active.lock'
$pathFile = Join-Path $PSScriptRoot 'MemmyLauncher.path'
$appExe = if (Test-Path -LiteralPath $pathFile -PathType Leaf) {
  [IO.File]::ReadAllText($pathFile, [Text.Encoding]::Unicode).Trim()
}
$locks = @($relayLockPath, (Join-Path $userDataRoot 'prepared-required-update.json.lock'))
if ($appExe) {
  $installDir = Split-Path -Parent $appExe
  $legacyUserDataRoot = Join-Path $installDir 'data\Memmy'
  $locks += Join-Path $legacyUserDataRoot 'prepared-required-update.json.lock'
  if (-not (Test-Path -LiteralPath $languagePath -PathType Leaf)) {
    $languagePath = Join-Path $legacyUserDataRoot 'update-prompt-language.txt'
  }
}

function Show-LaunchStatus([string]$Mode, [string]$LockPath = '') {
  if ($Shortcut) {
    & $promptPath -Mode $Mode -LockPath $LockPath -LanguagePath $languagePath
    if (-not $?) { exit 1 }
  }
  exit 0
}

function Invoke-LaunchRecovery([string]$LockPath) {
  if (-not $appExe -or -not (Test-Path -LiteralPath $recoveryPath -PathType Leaf)) { return 3 }
  & $recoveryPath `
    -InstallDir $installDir -LockPath $LockPath -LogPath (Join-Path $localRoot 'upgrade-logs\windows-upgrade.log') `
    -DirectMigrationStatePath (Join-Path $localRoot 'data-migration\state.json') `
    -DirectMigrationScriptPath $migrationRecoveryPath `
    -DirectMigrationLogPath (Join-Path $localRoot 'upgrade-logs\data-migration.log') | Out-Null
  return $LASTEXITCODE
}

# Recovery may clear a stale lock. A relay takes precedence over the temporary
# prepared lock while it owns the installation directory.
foreach ($lock in $locks) {
  if (-not (Test-Path -LiteralPath $lock -PathType Container)) { continue }
  $status = Invoke-LaunchRecovery $lock
  if ($status -notin @(0, 2)) { Show-LaunchStatus 'RecoveryFailed' }
  if (-not (Test-Path -LiteralPath $lock -PathType Container)) { continue }
  if (-not $Shortcut) { exit 0 }

  # Only the owner of this specific install can offer a reopen. Claim once,
  # without creating a lock or leaving a request for the next installation.
  foreach ($owner in $locks) {
    $offer = Join-Path $owner 'reopen-on-click'
    $request = Join-Path $owner 'reopen-requested'
    if ([IO.File]::Exists($offer)) {
      try { [IO.File]::Move($offer, $request) } catch [IO.IOException] {
        # A concurrent shortcut or the finishing installer won the race.
      }
    }
    if ([IO.File]::Exists($request)) { Show-LaunchStatus 'Reopening' $owner }
  }
  Show-LaunchStatus 'Updating' $lock
}

if (-not $appExe -or -not (Test-Path -LiteralPath $appExe -PathType Leaf)) {
  Show-LaunchStatus 'Missing'
}
$source = if ($Shortcut) { '--memmy-shortcut' } else { '--memmy-login' }
Start-Process -FilePath $appExe -WorkingDirectory $installDir -ArgumentList $source
