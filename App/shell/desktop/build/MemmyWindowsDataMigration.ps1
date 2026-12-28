param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("Prepare", "Complete", "Rollback", "Recover", "RequireRecovery")]
  [string]$Mode,

  [Parameter(Mandatory = $true)]
  [string]$SourceDataPath,

  [ValidateSet(
    "current-install-authority",
    "relay-backup-authority",
    "persisted-install-authority",
    "untrusted-residual"
  )]
  [string]$SourceAuthority = "untrusted-residual",

  [string]$SourceInstallDir = "",

  [string]$SourceGeneration = "",

  [string]$SourceInstalledVersion = "",

  [string]$InstallationRecordPath = "",

  [string]$LegacyRuntimeHomePath = "",

  [string]$AllowedRememberedRuntimeHomePath = "",

  [Parameter(Mandatory = $true)]
  [string]$TargetUserDataPath,

  [Parameter(Mandatory = $true)]
  [string]$TargetRuntimeHomePath,

  [Parameter(Mandatory = $true)]
  [string]$PointerPath,

  [Parameter(Mandatory = $true)]
  [string]$StatePath,

  [Parameter(Mandatory = $true)]
  [string]$LockPath,

  [Parameter(Mandatory = $true)]
  [string]$LogPath,

  [Parameter(Mandatory = $true)]
  [ValidateSet("relay", "installer")]
  [string]$Owner,

  [int]$InstallerPid = 0,

  [string]$InstallerPath = "",

  [string]$InstallerInstallDir = "",

  [string]$TargetInstallDir = "",

  [switch]$AcquireLock
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version 2.0
$migrationTimer = [Diagnostics.Stopwatch]::StartNew()
$lockAcquiredHere = $false
$ownershipDenied = $false
$effectiveSourceDataPath = $SourceDataPath
$effectiveSourceAuthority = $SourceAuthority
$effectiveSourceInstallDir = $SourceInstallDir
$effectiveSourceGeneration = $SourceGeneration
$effectiveSourceInstalledVersion = $SourceInstalledVersion
$effectiveTargetInstallDir = if ($TargetInstallDir) {
  $TargetInstallDir
} elseif ($InstallerInstallDir) {
  $InstallerInstallDir
} elseif ($SourceInstallDir) {
  $SourceInstallDir
} else {
  Split-Path -Parent $SourceDataPath
}
$verifiedExternalRuntimeHomePath = ""

function Invoke-MemmyRuntimeOwnershipGuard([string]$Path) {
  # Profiles and temporary test layouts are private; only the canonical shared drive root is guarded.
  if ($Path -notmatch '^[A-BD-Za-bd-z]:[\\/]MemmyData[\\/]\.memmy(?:[\\/]|\.migration-backup-|$)') { return }
  try {
    $ownershipScript = Join-Path $PSScriptRoot 'MemmyWindowsRuntimeOwnership.ps1'
    if (-not (Test-Path -LiteralPath $ownershipScript -PathType Leaf)) { throw 'Packaged Windows ownership helper is missing' }
    . $ownershipScript -LibraryOnly
    Assert-MemmySharedRuntimeOwnership $Path | Out-Null
  } catch {
    throw ('MEMMY_WINDOWS_DATA_OWNERSHIP: Choose C: for a per-user installation, or use a separate drive. Another folder on this same drive cannot isolate Memmy data. ' + $_.Exception.Message)
  }
}

function Ensure-ParentDirectory {
  param([Parameter(Mandatory = $true)][string]$Path)

  $parent = Split-Path -Parent $Path
  if ($parent -and -not (Test-Path -LiteralPath $parent -PathType Container)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
}

function Write-MigrationLog {
  param([Parameter(Mandatory = $true)][string]$Message)

  try {
    Ensure-ParentDirectory -Path $LogPath
    $line = "{0} {1}" -f ([DateTime]::UtcNow.ToString("o")), $Message
    Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
  }
  catch {}
}

# Log only phase metadata. A failed log write must never change transaction output.
function Write-MigrationTiming([Diagnostics.Stopwatch]$Timer, [string]$Stage, [string]$Result = "ok", [string]$Details = "") {
  Write-MigrationLog -Message "timing pid=$PID owner=$Owner mode=$Mode stage=$Stage result=$Result elapsedMs=$($Timer.ElapsedMilliseconds) $Details"
  $Timer.Restart()
}

function Get-NormalizedPath {
  param([Parameter(Mandatory = $true)][string]$Path)

  return [System.IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
}

function Test-SamePath {
  param(
    [Parameter(Mandatory = $true)][string]$Left,
    [Parameter(Mandatory = $true)][string]$Right
  )

  return [string]::Equals(
    (Get-NormalizedPath -Path $Left),
    (Get-NormalizedPath -Path $Right),
    [System.StringComparison]::OrdinalIgnoreCase
  )
}

function Test-SameOrDescendantPath {
  param(
    [Parameter(Mandatory = $true)][string]$Candidate,
    [Parameter(Mandatory = $true)][string]$Parent
  )

  $normalizedCandidate = Get-NormalizedPath -Path $Candidate
  $normalizedParent = Get-NormalizedPath -Path $Parent
  if (Test-SamePath -Left $normalizedCandidate -Right $normalizedParent) { return $true }
  return $normalizedCandidate.StartsWith(
    "$($normalizedParent.TrimEnd('\'))\",
    [System.StringComparison]::OrdinalIgnoreCase
  )
}

function Get-CanonicalExternalRuntimeHomePath {
  param([Parameter(Mandatory = $true)][string]$InstallDir)

  $installRoot = [System.IO.Path]::GetPathRoot((Get-NormalizedPath -Path $InstallDir))
  if (-not $installRoot) {
    throw "The source installation has no canonical runtime drive."
  }
  if (Test-SamePath -Left $installRoot -Right 'C:\') {
    $legacyHome = if ($LegacyRuntimeHomePath) {
      $LegacyRuntimeHomePath
    } else {
      Join-Path $env:USERPROFILE '.memmy'
    }
    return Get-NormalizedPath -Path $legacyHome
  }
  return Get-NormalizedPath -Path (Join-Path $installRoot 'MemmyData\.memmy')
}

function Assert-NoReparsePath {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Description
  )

  Invoke-MemmyRuntimeOwnershipGuard $Path

  $currentPath = Get-NormalizedPath -Path $Path
  while (-not (Test-Path -LiteralPath $currentPath)) {
    $parentPath = [System.IO.Path]::GetDirectoryName($currentPath)
    if (-not $parentPath -or (Test-SamePath -Left $parentPath -Right $currentPath)) {
      throw "$Description has no existing trusted ancestor"
    }
    $currentPath = $parentPath
  }

  while ($currentPath) {
    $item = Get-Item -LiteralPath $currentPath -Force -ErrorAction Stop
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "$Description crosses a reparse point: $($item.FullName)"
    }
    if ($item -is [System.IO.FileInfo]) {
      $currentPath = $item.DirectoryName
    }
    elseif ($item.Parent) {
      $currentPath = $item.Parent.FullName
    }
    else {
      $currentPath = $null
    }
  }
}

function Read-DataRootPointer {
  param([Parameter(Mandatory = $true)][string]$Path)

  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    return $null
  }

  try {
    $bytes = [System.IO.File]::ReadAllBytes($Path)
    if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xff -and $bytes[1] -eq 0xfe) {
      $value = [System.Text.Encoding]::Unicode.GetString($bytes, 2, $bytes.Length - 2)
    }
    else {
      $value = [System.Text.Encoding]::UTF8.GetString($bytes)
    }
    $value = $value.Trim([char]0xfeff).Trim()
    if ($value -and [System.IO.Path]::IsPathRooted($value)) {
      $normalizedValue = Get-NormalizedPath -Path $value
      $runtimeRoot = [System.IO.Path]::GetPathRoot($normalizedValue)
      $canonicalDriveRuntimeHome = if ($runtimeRoot) {
        Join-Path $runtimeRoot "MemmyData\.memmy"
      } else {
        ""
      }
      if (($LegacyRuntimeHomePath -and (Test-SamePath -Left $normalizedValue -Right $LegacyRuntimeHomePath)) -or
          (Test-SamePath -Left $normalizedValue -Right $TargetRuntimeHomePath) -or
          ($canonicalDriveRuntimeHome -and (Test-SamePath -Left $normalizedValue -Right $canonicalDriveRuntimeHome)) -or
          ($AllowedRememberedRuntimeHomePath -and
            (Test-SamePath -Left $normalizedValue -Right $AllowedRememberedRuntimeHomePath)) -or
          ($verifiedExternalRuntimeHomePath -and
            (Test-SamePath -Left $normalizedValue -Right $verifiedExternalRuntimeHomePath))) {
        Invoke-MemmyRuntimeOwnershipGuard $normalizedValue
        return $normalizedValue
      }
      Write-MigrationLog -Message "Ignoring data-root pointer outside a supported Memmy runtime root: $normalizedValue"
    }
  }
  catch {
    if ($_.Exception.Message -like 'MEMMY_WINDOWS_DATA_OWNERSHIP:*') { throw }
    Write-MigrationLog -Message ("Ignoring unreadable data-root pointer: {0}" -f $_.Exception.Message)
  }
  return $null
}

function Resolve-TrustedInstallDataPath {
  if ($effectiveSourceAuthority -eq "untrusted-residual") {
    Write-MigrationLog -Message "Install data source is not externally trusted; it cannot replace persistent targets: $effectiveSourceDataPath"
    return $null
  }
  if (-not $effectiveSourceInstallDir -or -not [System.IO.Path]::IsPathRooted($effectiveSourceInstallDir)) {
    throw "A trusted install source requires an absolute source installation directory."
  }

  $normalizedSourceDataPath = Get-NormalizedPath -Path $effectiveSourceDataPath
  $normalizedSourceInstallDir = Get-NormalizedPath -Path $effectiveSourceInstallDir
  if ($effectiveSourceAuthority -eq "current-install-authority") {
    $expectedSourceDataPath = Get-NormalizedPath -Path (Join-Path $normalizedSourceInstallDir "data")
    if (-not (Test-SamePath -Left $normalizedSourceDataPath -Right $expectedSourceDataPath)) {
      throw "Install source data is outside the exact installation directory."
    }
    return $normalizedSourceDataPath
  }

  if ($effectiveSourceAuthority -eq "relay-backup-authority") {
    if ($Owner -ne "relay") {
      throw "Relay backup authority requires relay ownership."
    }
    if (-not [string]::Equals(
        (Split-Path -Leaf $normalizedSourceDataPath),
        "data-backup",
        [System.StringComparison]::OrdinalIgnoreCase
      )) {
      throw "Relay source data must be the validated data-backup directory."
    }
    $backupRoot = Split-Path -Parent $normalizedSourceDataPath
    $backupParent = Split-Path -Parent $backupRoot
    $expectedBackupParent = "$normalizedSourceInstallDir.memmy-upgrade-backup"
    if (-not (Test-SamePath -Left $backupParent -Right $expectedBackupParent) -or
        -not (Split-Path -Leaf $backupRoot)) {
      throw "Relay source data is outside the validated installation backup directory."
    }
    return $normalizedSourceDataPath
  }

  if (-not $effectiveSourceGeneration) {
    throw "A persisted install authority requires a recorded source generation."
  }
  $expectedPersistedDataPath = Get-NormalizedPath -Path (Join-Path $normalizedSourceInstallDir "data")
  $failedBackupRoot = Split-Path -Parent $normalizedSourceDataPath
  $failedBackupParent = Split-Path -Parent $failedBackupRoot
  $expectedFailedBackupParent = Get-NormalizedPath -Path "$normalizedSourceInstallDir.memmy-migration-failed"
  $isValidatedFailedBackup = [string]::Equals(
      (Split-Path -Leaf $normalizedSourceDataPath),
      "data-backup",
      [System.StringComparison]::OrdinalIgnoreCase
    ) -and
    (Test-SamePath -Left $failedBackupParent -Right $expectedFailedBackupParent) -and
    (Split-Path -Leaf $failedBackupRoot) -match '^[0-9]{14}-[a-f0-9]{32}$'
  if (-not (Test-SamePath -Left $normalizedSourceDataPath -Right $expectedPersistedDataPath) -and
      -not $isValidatedFailedBackup) {
    throw "Persisted source data does not match its recorded installation directory."
  }
  return $normalizedSourceDataPath
}

function Resolve-SourceGeneration {
  if ($effectiveSourceGeneration) {
    return $effectiveSourceGeneration.Trim()
  }
  if ($effectiveSourceAuthority -eq "untrusted-residual") {
    return $null
  }
  return "legacy-install:$((Get-NormalizedPath -Path $effectiveSourceInstallDir).ToLowerInvariant())"
}

function Test-CompleteInstallUserData {
  param([Parameter(Mandatory = $true)][string]$Path)

  $databasePath = Join-Path $Path "app.sqlite"
  if (-not (Test-Path -LiteralPath $databasePath -PathType Leaf)) {
    return $false
  }
  try {
    $file = Get-Item -LiteralPath $databasePath -ErrorAction Stop
    if ($file.Length -lt 512) {
      Write-MigrationLog -Message "Ignoring incomplete install account database: $databasePath"
      return $false
    }
    $stream = [System.IO.File]::Open(
      $databasePath,
      [System.IO.FileMode]::Open,
      [System.IO.FileAccess]::Read,
      [System.IO.FileShare]::ReadWrite
    )
    try {
      $header = New-Object byte[] 100
      if ($stream.Read($header, 0, $header.Length) -ne $header.Length) {
        return $false
      }
      $expectedHeader = [System.Text.Encoding]::ASCII.GetBytes("SQLite format 3`0")
      for ($index = 0; $index -lt $expectedHeader.Length; $index++) {
        if ($header[$index] -ne $expectedHeader[$index]) {
          Write-MigrationLog -Message "Ignoring install account database with an invalid SQLite header: $databasePath"
          return $false
        }
      }
      $pageSize = ([int]$header[16] -shl 8) -bor [int]$header[17]
      if ($pageSize -eq 1) { $pageSize = 65536 }
      if ($pageSize -lt 512 -or $pageSize -gt 65536 -or
          (($pageSize -band ($pageSize - 1)) -ne 0) -or
          (($file.Length % $pageSize) -ne 0)) {
        Write-MigrationLog -Message "Ignoring install account database with an invalid SQLite page layout: $databasePath"
        return $false
      }
      return $true
    }
    finally {
      $stream.Dispose()
    }
  }
  catch {
    Write-MigrationLog -Message "Ignoring unreadable install account database '$databasePath': $($_.Exception.Message)"
    return $false
  }
}

function Test-CompleteInstallRuntimeData {
  param([Parameter(Mandatory = $true)][string]$Path)

  Invoke-MemmyRuntimeOwnershipGuard $Path
  $configPath = Join-Path $Path "config.yaml"
  if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    return $false
  }
  try {
    $bytes = [System.IO.File]::ReadAllBytes($configPath)
    if ($bytes.Length -eq 0) {
      Write-MigrationLog -Message "Ignoring empty install runtime config: $configPath"
      return $false
    }
    $strictUtf8 = New-Object System.Text.UTF8Encoding($false, $true)
    $contents = $strictUtf8.GetString($bytes).Trim([char]0xfeff).Trim()
    if (-not $contents -or $contents.IndexOf([char]0) -ge 0) {
      Write-MigrationLog -Message "Ignoring incomplete install runtime config: $configPath"
      return $false
    }
    return $true
  }
  catch {
    Write-MigrationLog -Message "Ignoring unreadable install runtime config '$configPath': $($_.Exception.Message)"
    return $false
  }
}

function Read-InstallationRecord {
  if (-not $InstallationRecordPath -or
      -not (Test-Path -LiteralPath $InstallationRecordPath -PathType Leaf)) {
    return $null
  }
  try {
    $record = Get-Content -LiteralPath $InstallationRecordPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([int]$record.schemaVersion -ne 1 -or
        -not $record.installDir -or
        -not [System.IO.Path]::IsPathRooted([string]$record.installDir) -or
        @("external-v1", "install-local-v1") -notcontains [string]$record.dataLayoutGeneration) {
      Write-MigrationLog -Message "Ignoring an invalid installation data-layout record: $InstallationRecordPath"
      return $null
    }
    return $record
  }
  catch {
    Write-MigrationLog -Message "Ignoring an unreadable installation data-layout record: $($_.Exception.Message)"
    return $null
  }
}

function Test-IsKnownInstallLocalVersion {
  if (-not $effectiveSourceInstalledVersion) { return $false }
  $match = [Regex]::Match($effectiveSourceInstalledVersion.Trim(), '^(?<version>[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)')
  if (-not $match.Success) { return $false }
  try {
    $parsed = [Version]$match.Groups['version'].Value
  }
  catch {
    return $false
  }
  return $parsed -ge [Version]'1.0.6' -and $parsed -lt [Version]'1.1.0'
}

function Test-CompatibleRecordedVersion {
  param(
    [Parameter(Mandatory = $true)][string]$RecordedVersion,
    [Parameter(Mandatory = $true)][string]$InstalledVersion
  )

  $recordedMatch = [Regex]::Match($RecordedVersion.Trim(), '^(?<version>[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:[-+][0-9A-Za-z.-]+)?$')
  $installedMatch = [Regex]::Match($InstalledVersion.Trim(), '^(?<version>[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:[-+][0-9A-Za-z.-]+)?(?:\s.*)?$')
  if (-not $recordedMatch.Success -or -not $installedMatch.Success) { return $false }
  try {
    return ([Version]$recordedMatch.Groups['version'].Value) -eq
      ([Version]$installedMatch.Groups['version'].Value)
  }
  catch {
    return $false
  }
}

function Resolve-EffectiveInstallSource {
  $record = Read-InstallationRecord
  if ($effectiveSourceAuthority -eq "untrusted-residual" -and
      $null -ne $record -and
      [string]$record.dataLayoutGeneration -eq "install-local-v1") {
    $recordedInstallDir = Get-NormalizedPath -Path ([string]$record.installDir)
    $script:effectiveSourceInstallDir = $recordedInstallDir
    $script:effectiveSourceDataPath = if (
      $record.PSObject.Properties.Name -contains "sourceDataPath" -and $record.sourceDataPath
    ) {
      Get-NormalizedPath -Path ([string]$record.sourceDataPath)
    } else {
      Get-NormalizedPath -Path (Join-Path $recordedInstallDir "data")
    }
    $script:effectiveSourceAuthority = "persisted-install-authority"
    $script:effectiveSourceGeneration = if (
      $record.PSObject.Properties.Name -contains "sourceGeneration" -and $record.sourceGeneration
    ) {
      [string]$record.sourceGeneration
    } else {
      "legacy-install:$($recordedInstallDir.ToLowerInvariant())"
    }
    Write-MigrationLog -Message "Using the persisted trusted install-local source: $effectiveSourceDataPath"
  }
  elseif (@("current-install-authority", "relay-backup-authority") -contains $effectiveSourceAuthority -and
      $null -ne $record -and
      [string]$record.dataLayoutGeneration -eq "external-v1" -and
      (Test-SamePath -Left ([string]$record.installDir) -Right $effectiveSourceInstallDir)) {
    if (@("current-install-authority", "relay-backup-authority") -contains $effectiveSourceAuthority -and
        (Test-IsKnownInstallLocalVersion)) {
      Write-MigrationLog -Message "Installed version $effectiveSourceInstalledVersion uses the install-local layout; it remains authoritative despite an earlier external marker."
    }
    else {
      try {
        if (-not $record.userDataPath -or -not $record.runtimeHomePath -or -not $record.appVersion -or
            -not [System.IO.Path]::IsPathRooted([string]$record.userDataPath) -or
            -not [System.IO.Path]::IsPathRooted([string]$record.runtimeHomePath)) {
          throw "The external-v1 record is missing absolute data paths."
        }
        if (-not $effectiveSourceInstalledVersion -or
            -not (Test-CompatibleRecordedVersion `
              -RecordedVersion ([string]$record.appVersion) `
              -InstalledVersion $effectiveSourceInstalledVersion)) {
          throw "The external-v1 record does not match the installed application version."
        }
        $recordedExternalUserDataPath = Get-NormalizedPath -Path ([string]$record.userDataPath)
        $recordedExternalRuntimeHomePath = Get-NormalizedPath -Path ([string]$record.runtimeHomePath)
        $expectedExternalRuntimeHomePath = Get-CanonicalExternalRuntimeHomePath -InstallDir $effectiveSourceInstallDir
        if (-not (Test-SamePath -Left $recordedExternalUserDataPath -Right $TargetUserDataPath) -or
            -not (Test-SamePath -Left $recordedExternalRuntimeHomePath -Right $expectedExternalRuntimeHomePath) -or
            (Test-SameOrDescendantPath -Candidate $recordedExternalRuntimeHomePath -Parent $effectiveSourceInstallDir) -or
            -not (Test-Path -LiteralPath $recordedExternalRuntimeHomePath -PathType Container)) {
          throw "The external-v1 record does not identify the trusted current data layout."
        }
        Assert-NoReparsePath -Path $recordedExternalRuntimeHomePath -Description 'recorded external runtimeHomePath'
        Invoke-MemmyRuntimeOwnershipGuard $recordedExternalRuntimeHomePath
        $script:verifiedExternalRuntimeHomePath = $recordedExternalRuntimeHomePath
        Write-MigrationLog -Message "Using the verified external-v1 runtime source for relocation: $verifiedExternalRuntimeHomePath"
      }
      catch {
        if ($_.Exception.Message -like 'MEMMY_WINDOWS_DATA_OWNERSHIP:*') { throw }
        Write-MigrationLog -Message "Ignoring an invalid external-v1 runtime source: $($_.Exception.Message)"
        $script:verifiedExternalRuntimeHomePath = ""
      }
      Write-MigrationLog -Message "Install is already verified on the external layout; install-local residual data cannot replace targets."
      $script:effectiveSourceAuthority = "untrusted-residual"
      $script:effectiveSourceGeneration = ""
    }
  }
}

function Record-TrustedInstallLocalGeneration {
  if ($Owner -ne "installer" -or
      -not $InstallationRecordPath -or
      @("current-install-authority", "persisted-install-authority") -notcontains $effectiveSourceAuthority) {
    return
  }
  $userDataPath = Join-Path $effectiveSourceDataPath "Memmy"
  $runtimePath = Join-Path $effectiveSourceDataPath ".memmy"
  if (-not (Test-CompleteInstallUserData -Path $userDataPath) -and
      -not (Test-CompleteInstallRuntimeData -Path $runtimePath)) {
    return
  }
  Write-JsonFileAtomically -Path $InstallationRecordPath -Value ([ordered]@{
    schemaVersion = 1
    dataLayoutGeneration = "install-local-v1"
    installDir = (Get-NormalizedPath -Path $effectiveSourceInstallDir)
    sourceDataPath = (Get-NormalizedPath -Path $effectiveSourceDataPath)
    sourceGeneration = (Resolve-SourceGeneration)
    sourceAppVersion = $effectiveSourceInstalledVersion
    recordedAt = [DateTime]::UtcNow.ToString("o")
  })
}

function Preserve-FailedDirectMigrationSource {
  if ($Mode -ne "Prepare" -or
      $Owner -ne "installer" -or
      -not $InstallationRecordPath -or
      @("current-install-authority", "persisted-install-authority") -notcontains $effectiveSourceAuthority -or
      -not (Test-Path -LiteralPath $effectiveSourceDataPath -PathType Container)) {
    return
  }

  $backupToken = "{0}-{1}" -f [DateTime]::UtcNow.ToString("yyyyMMddHHmmss"), ([Guid]::NewGuid().ToString("N"))
  $backupRoot = Join-Path "$effectiveSourceInstallDir.memmy-migration-failed" $backupToken
  $backupPath = Join-Path $backupRoot "data-backup"
  try {
    New-Item -ItemType Directory -Path $backupPath -Force -ErrorAction Stop | Out-Null
    Copy-DirectoryContents -Source $effectiveSourceDataPath -Destination $backupPath
    $sourceFingerprint = Get-DirectoryFingerprint -Path $effectiveSourceDataPath
    $backupFingerprint = Get-DirectoryFingerprint -Path $backupPath
    if ($sourceFingerprint.FileCount -ne $backupFingerprint.FileCount -or
        $sourceFingerprint.TotalBytes -ne $backupFingerprint.TotalBytes) {
      throw "Unmigrated source preservation verification failed."
    }
    Write-JsonFileAtomically -Path $InstallationRecordPath -Value ([ordered]@{
      schemaVersion = 1
      dataLayoutGeneration = "install-local-v1"
      installDir = (Get-NormalizedPath -Path $effectiveSourceInstallDir)
      sourceDataPath = (Get-NormalizedPath -Path $backupPath)
      sourceGeneration = (Resolve-SourceGeneration)
      sourceAppVersion = $effectiveSourceInstalledVersion
      migrationFailed = $true
      recordedAt = [DateTime]::UtcNow.ToString("o")
    })
    Write-MigrationLog -Message "Preserved unmigrated install data for manual or automatic retry at $backupPath"
  }
  catch {
    if (Test-Path -LiteralPath $backupRoot) {
      Remove-Item -LiteralPath $backupRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-MigrationLog -Message "Unable to preserve an additional unmigrated install-data copy; the original source was left untouched: $($_.Exception.Message)"
  }
}

function Open-CriticalFilesForMigration {
  param([Parameter(Mandatory = $true)][string]$RootPath)

  if (-not (Test-Path -LiteralPath $RootPath -PathType Container)) {
    return @()
  }

  $streams = [Collections.Generic.List[IO.FileStream]]::new()
  $criticalFiles = Get-ChildItem -LiteralPath $RootPath -Recurse -Force -File -ErrorAction Stop |
    Where-Object { $_.Name -match '(?i)(\.sqlite(?:-wal|-shm)?|\.db(?:-wal|-shm)?)$' }
  try {
    foreach ($file in $criticalFiles) {
      try {
        $streams.Add([System.IO.File]::Open(
          $file.FullName,
          [System.IO.FileMode]::Open,
          [System.IO.FileAccess]::Read,
          [System.IO.FileShare]::Read
        ))
      }
      catch {
        throw "Data file is still in use: $($file.FullName)"
      }
    }
    return $streams.ToArray()
  }
  catch {
    foreach ($stream in $streams) { $stream.Dispose() }
    throw
  }
}

function Get-DirectoryFingerprint {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [string[]]$ExcludeTopLevelNames = @()
  )

  # Keep the independent post-copy scans. Accumulate counts per subtree
  # without rebuilding an array of all preceding files on Windows PowerShell.
  $fileCount = [Int64]0
  $totalBytes = [Int64]0
  foreach ($item in (Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop)) {
    if ($ExcludeTopLevelNames -contains $item.Name) { continue }
    if (-not $item.PSIsContainer) {
      $fileCount++
      $totalBytes += $item.Length
      continue
    }
    foreach ($file in (Get-ChildItem -LiteralPath $item.FullName -Recurse -Force -File -ErrorAction Stop)) {
      $fileCount++
      $totalBytes += $file.Length
    }
  }
  return [PSCustomObject]@{
    FileCount = $fileCount
    TotalBytes = $totalBytes
  }
}

function Test-DirectoryContainsData {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [string[]]$ExcludeTopLevelNames = @()
  )

  if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
    return $false
  }
  foreach ($item in @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop)) {
    if ($ExcludeTopLevelNames -contains $item.Name) { continue }
    if (-not $item.PSIsContainer) { return $true }
    if ($null -ne (Get-ChildItem -LiteralPath $item.FullName -Recurse -Force -File -ErrorAction Stop |
        Select-Object -First 1)) {
      return $true
    }
  }
  return $false
}

function Copy-DirectoryContents {
  param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [string[]]$ExcludeTopLevelNames = @()
  )

  New-Item -ItemType Directory -Path $Destination -Force | Out-Null
  foreach ($item in @(Get-ChildItem -LiteralPath $Source -Force -ErrorAction Stop)) {
    if ($ExcludeTopLevelNames -contains $item.Name) { continue }
    Copy-Item -LiteralPath $item.FullName -Destination $Destination -Recurse -Force -ErrorAction Stop
  }
}

function Replace-TextOrdinalIgnoreCase {
  param(
    [Parameter(Mandatory = $true)][string]$Text,
    [Parameter(Mandatory = $true)][string]$Search,
    [Parameter(Mandatory = $true)][string]$Replacement
  )

  if (-not $Search) { return $Text }
  $builder = New-Object System.Text.StringBuilder
  $offset = 0
  while ($true) {
    $index = $Text.IndexOf($Search, $offset, [System.StringComparison]::OrdinalIgnoreCase)
    if ($index -lt 0) { break }
    [void]$builder.Append($Text.Substring($offset, $index - $offset))
    [void]$builder.Append($Replacement)
    $offset = $index + $Search.Length
  }
  [void]$builder.Append($Text.Substring($offset))
  return $builder.ToString()
}

function Update-StagedRuntimeConfigDefaults {
  param(
    [Parameter(Mandatory = $true)][string]$StagingPath,
    [Parameter(Mandatory = $true)][string]$SourceRuntimeHomePath,
    [Parameter(Mandatory = $true)][string]$TargetRuntimeHomePath
  )

  $configPath = Join-Path $StagingPath "config.yaml"
  if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { return $false }

  $sourceWorkspacePath = Join-Path $SourceRuntimeHomePath "workspace"
  $targetWorkspacePath = Join-Path $TargetRuntimeHomePath "workspace"
  $sourceMemoryDatabasePath = Join-Path $SourceRuntimeHomePath "memory-service\memory.sqlite"
  $targetMemoryDatabasePath = Join-Path $TargetRuntimeHomePath "memory-service\memory.sqlite"
  $original = [System.IO.File]::ReadAllText($configPath, [System.Text.Encoding]::UTF8)
  $updated = $original
  foreach ($replacement in @(
      @($sourceWorkspacePath, $targetWorkspacePath),
      @($sourceWorkspacePath.Replace('\', '/'), $targetWorkspacePath.Replace('\', '/')),
      @($sourceWorkspacePath.Replace('\', '\\'), $targetWorkspacePath.Replace('\', '\\')),
      @($sourceMemoryDatabasePath, $targetMemoryDatabasePath),
      @($sourceMemoryDatabasePath.Replace('\', '/'), $targetMemoryDatabasePath.Replace('\', '/')),
      @($sourceMemoryDatabasePath.Replace('\', '\\'), $targetMemoryDatabasePath.Replace('\', '\\'))
    )) {
    $updated = Replace-TextOrdinalIgnoreCase `
      -Text $updated `
      -Search ([string]$replacement[0]) `
      -Replacement ([string]$replacement[1])
  }
  if ([string]::Equals($original, $updated, [System.StringComparison]::Ordinal)) { return $false }

  $temporaryPath = "$configPath.rebase-$([Guid]::NewGuid().ToString('N')).tmp"
  try {
    [System.IO.File]::WriteAllText(
      $temporaryPath,
      $updated,
      (New-Object System.Text.UTF8Encoding($false))
    )
    Move-Item -LiteralPath $temporaryPath -Destination $configPath -Force -ErrorAction Stop
  }
  finally {
    if (Test-Path -LiteralPath $temporaryPath) {
      Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
    }
  }
  return $true
}

# Read up to the first LF and leave the stream at the original line ending.
# StreamReader would buffer part of the history and lose the exact byte offset.
function Read-SessionHeader([IO.FileStream]$Stream, [byte[]]$Buffer) {
  $header = [IO.MemoryStream]::new()
  try {
    while (($count = $Stream.Read($Buffer, 0, $Buffer.Length)) -gt 0) {
      $lf = [Array]::IndexOf($Buffer, [byte]10, 0, $count)
      if ($lf -lt 0) {
        $header.Write($Buffer, 0, $count)
        continue
      }
      $header.Write($Buffer, 0, $lf)
      $length = $header.Length
      if ($length -gt 0 -and $header.GetBuffer()[$length - 1] -eq 13) { $length-- }
      $Stream.Position = $length
      break
    }
    return [Text.Encoding]::UTF8.GetString($header.GetBuffer(), 0, $Stream.Position).TrimStart([char]0xfeff)
  }
  finally {
    $header.Dispose()
  }
}

function Update-StagedStandaloneSessionBindings {
  param(
    [Parameter(Mandatory = $true)][string]$StagingPath,
    [Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]]$SourceRuntimeHomePaths,
    [Parameter(Mandatory = $true)][string]$TargetRuntimeHomePath
  )

  $sessionsPath = Join-Path $StagingPath "workspace\sessions"
  if (-not $SourceRuntimeHomePaths.Count -or -not (Test-Path -LiteralPath $sessionsPath -PathType Container)) { return 0 }
  $sourceWorkspaces = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($homePath in $SourceRuntimeHomePaths) {
    [void]$sourceWorkspaces.Add((Get-NormalizedPath -Path (Join-Path $homePath "workspace")))
  }
  $targetWorkspacePath = Join-Path $TargetRuntimeHomePath "workspace"
  $updatedCount = 0
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $buffer = New-Object byte[] 8192

  foreach ($sessionFile in @(Get-ChildItem -LiteralPath $sessionsPath -Filter "*.jsonl" -File -Recurse -ErrorAction Stop)) {
    $temporaryPath = $null
    $sourceStream = [IO.File]::OpenRead($sessionFile.FullName)
    try {
      $firstLine = Read-SessionHeader $sourceStream $buffer
      if (-not $firstLine) { continue }
      try {
        $record = $firstLine | ConvertFrom-Json -ErrorAction Stop
      }
      catch {
        # Older runtime builds can leave plain-text or otherwise non-session JSONL
        # files in this directory. They are user data, so preserve them verbatim.
        continue
      }
      if ($null -eq $record) { continue }
      $metadataProperty = $record.PSObject.Properties["metadata"]
      $keyProperty = $record.PSObject.Properties["key"]
      if ($null -eq $metadataProperty -or $null -eq $metadataProperty.Value -or
          $null -eq $keyProperty -or -not ([string]$keyProperty.Value).StartsWith("websocket:", [System.StringComparison]::Ordinal)) {
        continue
      }
      $metadata = $metadataProperty.Value
      $webuiProperty = $metadata.PSObject.Properties["webui"]
      $projectProperty = $metadata.PSObject.Properties["webuiProjectId"]
      $workspaceProperty = $metadata.PSObject.Properties["webuiWorkspaceCwd"]
      if ($null -eq $webuiProperty -or $webuiProperty.Value -ne $true -or
          $null -eq $projectProperty -or $null -ne $projectProperty.Value -or
          $null -eq $workspaceProperty -or -not ($workspaceProperty.Value -is [string])) {
        continue
      }
      $workspace = Get-NormalizedPath -Path $workspaceProperty.Value
      if (-not $sourceWorkspaces.Contains($workspace)) { continue }

      $workspaceProperty.Value = $targetWorkspacePath
      $updatedFirstLineBytes = $utf8.GetBytes(($record | ConvertTo-Json -Compress -Depth 100))
      $temporaryPath = "$($sessionFile.FullName).rebase-$([Guid]::NewGuid().ToString('N')).tmp"
      $outputStream = [IO.File]::Open($temporaryPath, [IO.FileMode]::CreateNew)
      try {
        $outputStream.Write($updatedFirstLineBytes, 0, $updatedFirstLineBytes.Length)
        $sourceStream.CopyTo($outputStream)
      }
      finally {
        $outputStream.Dispose()
      }
      $sourceStream.Dispose()
      Move-Item -LiteralPath $temporaryPath -Destination $sessionFile.FullName -Force -ErrorAction Stop
      $updatedCount++
    }
    finally {
      $sourceStream.Dispose()
      if ($temporaryPath -and (Test-Path -LiteralPath $temporaryPath)) {
        Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue
      }
    }
  }
  return $updatedCount
}

function Update-StagedMemoryRuntimePointer {
  param(
    [Parameter(Mandatory = $true)][string]$StagingPath,
    [Parameter(Mandatory = $true)][string]$SourceRuntimeHomePath,
    [Parameter(Mandatory = $true)][string]$TargetRuntimeHomePath,
    [string]$SourceInstallDir = "",
    [string]$TargetInstallDir = ""
  )

  $pointerPath = Join-Path $StagingPath "memory-service\current.json"
  if (-not (Test-Path -LiteralPath $pointerPath -PathType Leaf)) { return $false }
  Assert-NoReparsePath -Path $pointerPath -Description 'staged Memory runtime pointer'
  $pointer = [System.IO.File]::ReadAllText($pointerPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json -ErrorAction Stop
  $runtimeProperty = $pointer.PSObject.Properties["runtimeDir"]
  $entryProperty = $pointer.PSObject.Properties["entrypoint"]
  if ($null -eq $runtimeProperty -or $null -eq $entryProperty -or
      -not ($runtimeProperty.Value -is [string]) -or -not ($entryProperty.Value -is [string]) -or
      -not [System.IO.Path]::IsPathRooted($runtimeProperty.Value) -or
      -not [System.IO.Path]::IsPathRooted($entryProperty.Value)) { return $false }

  $sourceHome = Get-NormalizedPath -Path $SourceRuntimeHomePath
  $sourceRuntimeRoot = Join-Path $sourceHome "memory-service\runtime"
  $runtimeDirectory = Get-NormalizedPath -Path $runtimeProperty.Value
  # An independently installed runtime outside the copied home belongs to its
  # own installer. Rebase only immutable builds that this transaction copied.
  if (-not $runtimeDirectory.StartsWith("$sourceRuntimeRoot\", [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
  $expectedEntry = Join-Path $runtimeDirectory "dist\src\server\index.js"
  if (-not (Test-SamePath -Left $entryProperty.Value -Right $expectedEntry)) {
    throw "Installed Memory runtime entrypoint does not match its migrated runtime directory"
  }
  $relativeRuntimeDirectory = $runtimeDirectory.Substring($sourceHome.Length + 1)
  $stagedRuntimeDirectory = Join-Path $StagingPath $relativeRuntimeDirectory
  $stagedEntry = Join-Path $stagedRuntimeDirectory "dist\src\server\index.js"
  Assert-NoReparsePath -Path $stagedEntry -Description 'staged Memory runtime entrypoint'
  if (-not (Test-Path -LiteralPath $stagedEntry -PathType Leaf)) {
    throw "Migrated Memory runtime entrypoint is missing from the staged copy"
  }
  $targetRuntimeDirectory = Join-Path (Get-NormalizedPath -Path $TargetRuntimeHomePath) $relativeRuntimeDirectory
  $runtimeProperty.Value = $targetRuntimeDirectory
  $entryProperty.Value = Join-Path $targetRuntimeDirectory "dist\src\server\index.js"
  $executableProperty = $pointer.PSObject.Properties["runtimeExecutable"]
  if ($null -ne $executableProperty -and $executableProperty.Value -is [string] -and
      [System.IO.Path]::IsPathRooted($executableProperty.Value) -and
      $SourceInstallDir -and $TargetInstallDir -and
      [System.IO.Path]::IsPathRooted($SourceInstallDir) -and [System.IO.Path]::IsPathRooted($TargetInstallDir) -and
      (Test-SamePath -Left $executableProperty.Value -Right (Join-Path $SourceInstallDir "Memmy.exe"))) {
    # The trusted installer context identifies a relocated Desktop executable;
    # standalone Node executables retain their original ownership and path.
    $executableProperty.Value = Join-Path (Get-NormalizedPath -Path $TargetInstallDir) "Memmy.exe"
  }
  $temporaryPath = "$pointerPath.rebase-$([Guid]::NewGuid().ToString('N')).tmp"
  try {
    [System.IO.File]::WriteAllText($temporaryPath, ($pointer | ConvertTo-Json -Compress -Depth 100), (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $temporaryPath -Destination $pointerPath -Force -ErrorAction Stop
  }
  finally {
    if (Test-Path -LiteralPath $temporaryPath) { Remove-Item -LiteralPath $temporaryPath -Force -ErrorAction SilentlyContinue }
  }
  return $true
}

function Update-StagedRuntimePaths {
  param(
    [Parameter(Mandatory = $true)][string]$StagingPath,
    [Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]]$SourceRuntimeHomePaths,
    [Parameter(Mandatory = $true)][string]$TargetRuntimeHomePath
  )

  $configUpdated = $false
  $memoryPointerUpdated = $false
  $processedSourcePaths = @()
  foreach ($sourceRuntimeHomePath in @($SourceRuntimeHomePaths | Where-Object { $_ })) {
    if (Test-SamePath -Left $sourceRuntimeHomePath -Right $TargetRuntimeHomePath) { continue }
    if (@($processedSourcePaths | Where-Object { Test-SamePath -Left $_ -Right $sourceRuntimeHomePath }).Count -gt 0) {
      continue
    }
    $processedSourcePaths += $sourceRuntimeHomePath
    if (Update-StagedRuntimeConfigDefaults `
        -StagingPath $StagingPath `
        -SourceRuntimeHomePath $sourceRuntimeHomePath `
        -TargetRuntimeHomePath $TargetRuntimeHomePath) {
      $configUpdated = $true
    }
    if (Update-StagedMemoryRuntimePointer `
        -StagingPath $StagingPath `
        -SourceRuntimeHomePath $sourceRuntimeHomePath `
        -TargetRuntimeHomePath $TargetRuntimeHomePath `
        -SourceInstallDir $effectiveSourceInstallDir `
        -TargetInstallDir $effectiveTargetInstallDir) {
      $memoryPointerUpdated = $true
    }
  }
  # Match every trusted alias during one traversal of the staged sessions.
  $sessionCount = Update-StagedStandaloneSessionBindings `
    -StagingPath $StagingPath `
    -SourceRuntimeHomePaths $processedSourcePaths `
    -TargetRuntimeHomePath $TargetRuntimeHomePath
  Write-MigrationLog -Message "Rebased staged runtime defaults config=$configUpdated standaloneSessions=$sessionCount memoryPointer=$memoryPointerUpdated sources=$($processedSourcePaths -join ';') target=$TargetRuntimeHomePath"
}

function Invoke-TransactionalDirectoryCopy {
  param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [string[]]$ExcludeTopLevelNames = @(),
    [Parameter(Mandatory = $true)][AllowEmptyCollection()][object[]]$PreviouslyPreparedCopies,
    [Parameter(Mandatory = $true)][bool]$PreviousPointerExisted,
    [AllowNull()][string]$PreviousPointerBytesBase64,
    [AllowEmptyCollection()][object[]]$DeferredCleanupStates = @(),
    [string[]]$RuntimeSourceHomePaths = @(),
    [string]$RuntimeTargetHomePath = ""
  )

  if (Test-SamePath -Left $Source -Right $Destination) {
    Write-MigrationLog -Message "Source already equals target: $Destination"
    return $null
  }

  Assert-NoReparsePath -Path $Destination -Description 'migration destination'
  $category = if ($RuntimeTargetHomePath) { "runtime" } else { "account" }
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $criticalFileStreams = @(Open-CriticalFilesForMigration -RootPath $Source)
  $stagingPath = $null
  $backupPath = $null
  $journalUpdated = $false
  try {
    Write-MigrationTiming $timer "$category-lock" -Details "handles=$($criticalFileStreams.Count)"
    $destinationParent = Split-Path -Parent $Destination
    if (-not (Test-Path -LiteralPath $destinationParent -PathType Container)) {
      New-Item -ItemType Directory -Path $destinationParent -Force | Out-Null
    }
    Assert-NoReparsePath -Path $Destination -Description 'migration destination'

    $token = [Guid]::NewGuid().ToString("N")
    $stagingPath = "$Destination.migrating-$token"
    Copy-DirectoryContents -Source $Source -Destination $stagingPath -ExcludeTopLevelNames $ExcludeTopLevelNames
    Write-MigrationTiming $timer "$category-copy"
    Assert-NoReparsePath -Path $Destination -Description 'migration destination'
    Assert-NoReparsePath -Path $stagingPath -Description 'migration staging path'
    $sourceFingerprint = Get-DirectoryFingerprint -Path $Source -ExcludeTopLevelNames $ExcludeTopLevelNames
    Write-MigrationTiming $timer "$category-source-scan" -Details "files=$($sourceFingerprint.FileCount) bytes=$($sourceFingerprint.TotalBytes)"
    $stagingFingerprint = Get-DirectoryFingerprint -Path $stagingPath
    if ($sourceFingerprint.FileCount -ne $stagingFingerprint.FileCount -or
        $sourceFingerprint.TotalBytes -ne $stagingFingerprint.TotalBytes) {
      Write-MigrationTiming $timer "$category-verify" "failed"
      throw "Copied data verification failed for $Source"
    }
    Write-MigrationTiming $timer "$category-verify"
    if ($RuntimeSourceHomePaths.Count -gt 0 -and $RuntimeTargetHomePath) {
      Update-StagedRuntimePaths `
        -StagingPath $stagingPath `
        -SourceRuntimeHomePaths $RuntimeSourceHomePaths `
        -TargetRuntimeHomePath $RuntimeTargetHomePath
      Write-MigrationTiming $timer "$category-rebase"
    }

    $destinationExisted = Test-Path -LiteralPath $Destination
    $backupPath = if ($destinationExisted) { "$Destination.migration-backup-$token" } else { $null }
    $copyRecord = [PSCustomObject]@{
      SourcePath = $Source
      DestinationPath = $Destination
      BackupPath = $backupPath
      StagingPath = $stagingPath
    }
    # Write-ahead: startup can safely roll back whether termination occurs before the
    # destination move, between the two moves, or after the replacement.
    Write-PreparedRollbackJournal `
      -Copies @($PreviouslyPreparedCopies + $copyRecord) `
      -PreviousPointerExisted $PreviousPointerExisted `
      -PreviousPointerBytesBase64 $PreviousPointerBytesBase64 `
      -DeferredCleanupStates $DeferredCleanupStates
    $journalUpdated = $true

    Assert-NoReparsePath -Path $Destination -Description 'migration destination'
    Assert-NoReparsePath -Path $stagingPath -Description 'migration staging path'
    if ($destinationExisted) {
      Move-Item -LiteralPath $Destination -Destination $backupPath -Force -ErrorAction Stop
    }
    Move-Item -LiteralPath $stagingPath -Destination $Destination -Force -ErrorAction Stop
    Write-MigrationTiming $timer "$category-journal-and-swap"
    Write-MigrationLog -Message "Prepared data copy: $Source -> $Destination"
    return $copyRecord
  }
  catch {
    $copyFailure = $_
    try {
      if ($stagingPath -and (Test-Path -LiteralPath $stagingPath)) {
        Remove-Item -LiteralPath $stagingPath -Recurse -Force -ErrorAction Stop
      }
      if ($backupPath -and (Test-Path -LiteralPath $backupPath)) {
        if (Test-Path -LiteralPath $Destination) {
          Remove-Item -LiteralPath $Destination -Recurse -Force -ErrorAction Stop
        }
        Move-Item -LiteralPath $backupPath -Destination $Destination -Force -ErrorAction Stop
      }
      if ($journalUpdated) {
        if ($PreviouslyPreparedCopies.Count -gt 0) {
          Write-PreparedRollbackJournal `
            -Copies $PreviouslyPreparedCopies `
            -PreviousPointerExisted $PreviousPointerExisted `
            -PreviousPointerBytesBase64 $PreviousPointerBytesBase64 `
            -DeferredCleanupStates $DeferredCleanupStates
        }
        elseif (Test-Path -LiteralPath $StatePath -PathType Leaf) {
          Remove-Item -LiteralPath $StatePath -Force -ErrorAction Stop
        }
      }
    }
    catch {
      throw "Transactional copy failed and its original target could not be restored. Original data remains at '$backupPath'. Copy error: $($copyFailure.Exception.Message). Restore error: $($_.Exception.Message)"
    }
    throw $copyFailure
  }
  finally {
    foreach ($stream in $criticalFileStreams) {
      $stream.Dispose()
    }
  }
}

function Write-UnicodeFileAtomically {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Value
  )

  Ensure-ParentDirectory -Path $Path
  $temporaryPath = "$Path.tmp-$([Guid]::NewGuid().ToString('N'))"
  $preamble = [System.Text.Encoding]::Unicode.GetPreamble()
  $contents = [System.Text.Encoding]::Unicode.GetBytes($Value)
  $bytes = New-Object byte[] ($preamble.Length + $contents.Length)
  [Array]::Copy($preamble, 0, $bytes, 0, $preamble.Length)
  [Array]::Copy($contents, 0, $bytes, $preamble.Length, $contents.Length)
  [System.IO.File]::WriteAllBytes($temporaryPath, $bytes)
  Move-Item -LiteralPath $temporaryPath -Destination $Path -Force
}

function Write-JsonFileAtomically {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][object]$Value
  )

  Ensure-ParentDirectory -Path $Path
  $temporaryPath = "$Path.tmp-$([Guid]::NewGuid().ToString('N'))"
  $json = $Value | ConvertTo-Json -Depth 8
  [System.IO.File]::WriteAllText(
    $temporaryPath,
    $json,
    (New-Object System.Text.UTF8Encoding($false))
  )
  Move-Item -LiteralPath $temporaryPath -Destination $Path -Force
}

function Write-BytesFileAtomically {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][AllowEmptyCollection()][byte[]]$Value
  )

  Ensure-ParentDirectory -Path $Path
  $temporaryPath = "$Path.tmp-$([Guid]::NewGuid().ToString('N'))"
  [System.IO.File]::WriteAllBytes($temporaryPath, $Value)
  Move-Item -LiteralPath $temporaryPath -Destination $Path -Force
}

function Write-PreparedRollbackJournal {
  param(
    [Parameter(Mandatory = $true)][AllowEmptyCollection()][object[]]$Copies,
    [Parameter(Mandatory = $true)][bool]$PreviousPointerExisted,
    [AllowNull()][string]$PreviousPointerBytesBase64,
    [AllowEmptyCollection()][object[]]$DeferredCleanupStates = @()
  )

  $backupPaths = @($Copies | ForEach-Object { $_.BackupPath } | Where-Object { $_ })
  Write-JsonFileAtomically -Path $StatePath -Value ([ordered]@{
    schemaVersion = 2
    phase = "recovery-required"
    owner = $Owner
    sourceAuthority = $effectiveSourceAuthority
    sourceGeneration = (Resolve-SourceGeneration)
    sourceAppVersion = $effectiveSourceInstalledVersion
    sourceInstallDir = if ($effectiveSourceInstallDir) { Get-NormalizedPath -Path $effectiveSourceInstallDir } else { $null }
    sourceDataPath = (Get-NormalizedPath -Path $effectiveSourceDataPath)
    targetUserDataPath = (Get-NormalizedPath -Path $TargetUserDataPath)
    targetRuntimeHomePath = (Get-NormalizedPath -Path $TargetRuntimeHomePath)
    targetInstallDir = (Get-NormalizedPath -Path $effectiveTargetInstallDir)
    pointerPath = (Get-NormalizedPath -Path $PointerPath)
    backupPaths = @($backupPaths)
    preparedCopies = @($Copies)
    previousPointerExisted = $PreviousPointerExisted
    previousPointerBytesBase64 = $PreviousPointerBytesBase64
    deferredCleanupStates = @($DeferredCleanupStates)
    journalOnly = $true
    createdAt = [DateTime]::UtcNow.ToString("o")
  })
}

function Restore-PreparedCopy {
  param([Parameter(Mandatory = $true)]$Copy)

  $destinationPath = [string]$Copy.DestinationPath
  $backupPath = if ($Copy.BackupPath) { [string]$Copy.BackupPath } else { $null }
  $stagingPath = if ($Copy.PSObject.Properties["StagingPath"] -and $Copy.StagingPath) { [string]$Copy.StagingPath } else { $null }
  if ($stagingPath -and (Test-Path -LiteralPath $stagingPath)) {
    Remove-Item -LiteralPath $stagingPath -Recurse -Force -ErrorAction Stop
  }
  if ($backupPath) {
    if (Test-Path -LiteralPath $backupPath) {
      if (Test-Path -LiteralPath $destinationPath) {
        Remove-Item -LiteralPath $destinationPath -Recurse -Force -ErrorAction Stop
      }
      Move-Item -LiteralPath $backupPath -Destination $destinationPath -Force -ErrorAction Stop
    }
    elseif (-not (Test-Path -LiteralPath $destinationPath)) {
      throw "Prepared migration backup and destination are both missing: $backupPath"
    }
    return
  }

  if (Test-Path -LiteralPath $destinationPath) {
    Remove-Item -LiteralPath $destinationPath -Recurse -Force -ErrorAction Stop
  }
}

function Undo-PreparedCopies {
  param([Parameter(Mandatory = $true)][AllowEmptyCollection()][object[]]$Copies)

  $copiesInReverse = @($Copies)
  [Array]::Reverse($copiesInReverse)
  foreach ($copy in $copiesInReverse) {
    if ($null -eq $copy) {
      continue
    }
    Restore-PreparedCopy -Copy $copy
  }
}

function Rollback-PreparedMigration {
  if (-not (Test-Path -LiteralPath $StatePath -PathType Leaf)) {
    throw "Migration state is missing: $StatePath"
  }

  $state = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
  if (@("prepared", "recovery-required", "prepared-for-retry", "awaiting-app-verification", "app-verified") -notcontains [string]$state.phase) {
    throw "Migration phase cannot be rolled back: $($state.phase)"
  }
  if (-not (Test-SamePath -Left $state.targetUserDataPath -Right $TargetUserDataPath) -or
      -not (Test-SamePath -Left $state.targetRuntimeHomePath -Right $TargetRuntimeHomePath)) {
    throw "Migration state target does not match the requested target."
  }

  $copies = @()
  $preparedCopiesProperty = $state.PSObject.Properties["preparedCopies"]
  if ($null -ne $preparedCopiesProperty) {
    $copies = @($preparedCopiesProperty.Value)
  }
  else {
    foreach ($backupPath in @($state.backupPaths)) {
      if (-not $backupPath) { continue }
      foreach ($targetPath in @($state.targetUserDataPath, $state.targetRuntimeHomePath)) {
        $prefix = "$(Get-NormalizedPath -Path ([string]$targetPath)).migration-backup-"
        $normalizedBackupPath = Get-NormalizedPath -Path ([string]$backupPath)
        if ($normalizedBackupPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
          $copies += [PSCustomObject]@{
            DestinationPath = Get-NormalizedPath -Path ([string]$targetPath)
            BackupPath = $normalizedBackupPath
          }
          break
        }
      }
    }
  }

  $validatedCopies = @()
  $validatedDestinationKeys = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($copy in $copies) {
    if ($null -eq $copy -or -not $copy.DestinationPath) { continue }
    $destinationPath = Get-NormalizedPath -Path ([string]$copy.DestinationPath)
    if (-not (Test-SamePath -Left $destinationPath -Right $TargetUserDataPath) -and
        -not (Test-SamePath -Left $destinationPath -Right $TargetRuntimeHomePath)) {
      throw "Prepared copy destination is outside the requested migration targets: $destinationPath"
    }
    if (-not $validatedDestinationKeys.Add($destinationPath)) {
      throw "Prepared migration state contains a duplicate destination: $destinationPath"
    }
    $backupPath = if ($copy.BackupPath) { Get-NormalizedPath -Path ([string]$copy.BackupPath) } else { $null }
    if ($backupPath) {
      $prefix = "$destinationPath.migration-backup-"
      if (-not $backupPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) -or
          $backupPath.Substring($prefix.Length) -notmatch '^[a-f0-9]{32}$') {
        throw "Prepared copy backup is outside the validated migration backup path: $backupPath"
      }
    }
    $stagingPath = if ($copy.PSObject.Properties["StagingPath"] -and $copy.StagingPath) {
      Get-NormalizedPath -Path ([string]$copy.StagingPath)
    } else {
      $null
    }
    if ($stagingPath) {
      $stagingPrefix = "$destinationPath.migrating-"
      if (-not $stagingPath.StartsWith($stagingPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
          $stagingPath.Substring($stagingPrefix.Length) -notmatch '^[a-f0-9]{32}$') {
        throw "Prepared copy staging path is outside the validated migration staging path: $stagingPath"
      }
    }
    $validatedCopies += [PSCustomObject]@{
      DestinationPath = $destinationPath
      BackupPath = $backupPath
      StagingPath = $stagingPath
    }
  }

  $copiesInReverse = @($validatedCopies)
  [Array]::Reverse($copiesInReverse)
  foreach ($copy in $copiesInReverse) {
    Restore-PreparedCopy -Copy $copy
  }

  $pointerExistedProperty = $state.PSObject.Properties["previousPointerExisted"]
  if ($null -ne $pointerExistedProperty) {
    if ([bool]$pointerExistedProperty.Value) {
      $pointerBytesProperty = $state.PSObject.Properties["previousPointerBytesBase64"]
      if ($null -eq $pointerBytesProperty) {
        throw "Previous data-root pointer contents are unavailable."
      }
      $pointerBytes = [Convert]::FromBase64String([string]$pointerBytesProperty.Value)
      Write-BytesFileAtomically -Path $PointerPath -Value $pointerBytes
    }
    elseif (Test-Path -LiteralPath $PointerPath) {
      Remove-Item -LiteralPath $PointerPath -Force -ErrorAction Stop
    }
  }

  Remove-Item -LiteralPath $StatePath -Force -ErrorAction Stop
  Write-MigrationLog -Message "Prepared migration rolled back."
}

function Resume-PreservedMigrationForRetry {
  if (-not (Test-Path -LiteralPath $StatePath -PathType Leaf)) {
    return $false
  }

  $state = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
  if (@("prepared-for-retry", "app-verified") -notcontains [string]$state.phase) {
    return $false
  }
  $statePointerPath = if ($state.PSObject.Properties.Name -contains "pointerPath") { [string]$state.pointerPath } else { $PointerPath }
  if (-not (Test-SamePath -Left $state.targetUserDataPath -Right $TargetUserDataPath) -or
      -not (Test-SamePath -Left $state.targetRuntimeHomePath -Right $TargetRuntimeHomePath) -or
      -not (Test-SamePath -Left $statePointerPath -Right $PointerPath)) {
    return $false
  }

  $currentTrustedDataPath = Resolve-TrustedInstallDataPath
  if ($currentTrustedDataPath -and (
      (Test-CompleteInstallUserData -Path (Join-Path $currentTrustedDataPath "Memmy")) -or
      (Test-CompleteInstallRuntimeData -Path (Join-Path $currentTrustedDataPath ".memmy"))
    )) {
    Write-MigrationLog -Message "A current trusted install source supersedes the preserved migration state; rolling the preserved target back before preparing it."
    Rollback-PreparedMigration
    return $false
  }

  $statePreparedCopies = if ($state.PSObject.Properties.Name -contains "preparedCopies") { @($state.preparedCopies) } else { @() }
  foreach ($copy in $statePreparedCopies) {
    if ($null -ne $copy -and $copy.DestinationPath -and
        -not (Test-Path -LiteralPath ([string]$copy.DestinationPath))) {
      throw "Preserved migration destination is missing: $($copy.DestinationPath)"
    }
  }
  $stateAccountAuthority = if ($state.PSObject.Properties.Name -contains "accountSourceAuthority") { [string]$state.accountSourceAuthority } else { "target-existing" }
  $stateRuntimeAuthority = if ($state.PSObject.Properties.Name -contains "runtimeSourceAuthority") { [string]$state.runtimeSourceAuthority } else { "target-existing" }
  if ($stateAccountAuthority -and
      @("target-existing", "current-install-authority", "relay-backup-authority", "persisted-install-authority") -notcontains $stateAccountAuthority) {
    throw "Preserved migration account authority is invalid."
  }
  if ($stateRuntimeAuthority -and
      @("target-existing", "legacy-home-fallback", "current-install-authority", "relay-backup-authority", "persisted-install-authority", "persisted-external-authority") -notcontains $stateRuntimeAuthority) {
    throw "Preserved migration runtime authority is invalid."
  }
  if ($stateAccountAuthority -ne "target-existing" -and
      -not (Test-CompleteInstallUserData -Path $TargetUserDataPath)) {
    throw "Preserved migrated account destination is incomplete."
  }
  if ($stateRuntimeAuthority -ne "target-existing" -and
      -not (Test-CompleteInstallRuntimeData -Path $TargetRuntimeHomePath)) {
    throw "Preserved migrated runtime destination is incomplete."
  }

  Write-UnicodeFileAtomically -Path $PointerPath -Value "$TargetRuntimeHomePath`r`n"
  Write-MigrationLog -Message "Reusing preserved migration data without deleting its rollback artifacts."
  return $true
}

function Recover-PreparedMigration {
  if (-not (Test-Path -LiteralPath $StatePath -PathType Leaf)) {
    throw "Migration state is missing: $StatePath"
  }

  $state = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
  $phase = [string]$state.phase
  if (@("prepared-for-retry", "awaiting-app-verification", "app-verified") -contains $phase) {
    Write-MigrationLog -Message "Migration recovery is already safe in phase $phase."
    return
  }
  if (@("prepared", "recovery-required") -notcontains $phase) {
    throw "Only a prepared migration can be recovered."
  }
  if (-not (Test-SamePath -Left $state.sourceDataPath -Right $SourceDataPath) -or
      -not (Test-SamePath -Left $state.targetUserDataPath -Right $TargetUserDataPath) -or
      -not (Test-SamePath -Left $state.targetRuntimeHomePath -Right $TargetRuntimeHomePath) -or
      -not (Test-SamePath -Left $state.pointerPath -Right $PointerPath)) {
    throw "Migration recovery paths do not match the prepared state."
  }

  $preparedCopies = @($state.preparedCopies | Where-Object { $null -ne $_ })
  if ($preparedCopies.Count -eq 0) {
    Rollback-PreparedMigration
    return
  }

  $missingPreparedSource = $false
  foreach ($copy in $preparedCopies) {
    $sourcePaths = @()
    if ($copy.PSObject.Properties["SourcePaths"]) {
      $sourcePaths = @($copy.SourcePaths | Where-Object { $_ })
    }
    elseif ($copy.SourcePath) {
      $sourcePaths = @([string]$copy.SourcePath)
    }
    if ($sourcePaths.Count -eq 0) {
      $missingPreparedSource = $true
      break
    }
    foreach ($preparedSourcePath in $sourcePaths) {
      if (-not (Test-DirectoryContainsData -Path ([string]$preparedSourcePath) -ExcludeTopLevelNames @("updates"))) {
        $missingPreparedSource = $true
        break
      }
    }
    if ($missingPreparedSource) { break }
  }

  if (-not $missingPreparedSource) {
    Rollback-PreparedMigration
    return
  }

  $state.phase = "prepared-for-retry"
  $state | Add-Member -NotePropertyName recoveredAt -NotePropertyValue ([DateTime]::UtcNow.ToString("o")) -Force
  Write-JsonFileAtomically -Path $StatePath -Value $state
  Write-MigrationLog -Message "Old source is unavailable; preserved prepared data for an installation retry."
}

function Read-VerifiedPreviousMigrationForCarryForward {
  if (-not (Test-Path -LiteralPath $StatePath -PathType Leaf)) {
    return $null
  }

  $previousState = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]$previousState.phase -ne "app-verified") {
    throw "A previous data migration still requires app verification. Open Memmy successfully before installing again."
  }
  if (-not $previousState.targetUserDataPath -or
      -not $previousState.targetRuntimeHomePath -or
      -not (Test-SamePath -Left ([string]$previousState.targetUserDataPath) -Right $TargetUserDataPath)) {
    throw "Verified migration cleanup targets do not match the current trusted data layout. Open the existing Memmy again before changing its installation drive."
  }

  $rememberedRuntimeHomePath = Read-DataRootPointer -Path $PointerPath
  $previousRuntimeTargetIsTrusted =
    (Test-SamePath -Left ([string]$previousState.targetRuntimeHomePath) -Right $TargetRuntimeHomePath) -or
    ($rememberedRuntimeHomePath -and
      (Test-SamePath -Left ([string]$previousState.targetRuntimeHomePath) -Right $rememberedRuntimeHomePath))
  if (-not $previousRuntimeTargetIsTrusted) {
    throw "Verified migration cleanup targets do not match the current trusted data layout. Open the existing Memmy again before changing its installation drive."
  }

  Write-MigrationLog -Message "Carrying the previously verified migration rollback artifacts into the next migration transaction."
  return $previousState
}

try {
  Invoke-MemmyRuntimeOwnershipGuard $TargetRuntimeHomePath
  if ($AcquireLock) {
    Ensure-ParentDirectory -Path $LockPath
    New-Item -ItemType Directory -Path $LockPath -ErrorAction Stop | Out-Null
    $lockAcquiredHere = $true
    if ($Owner -eq "installer") {
      if ($InstallerPid -le 0 -or
          -not $InstallerPath -or -not [System.IO.Path]::IsPathRooted($InstallerPath) -or
          -not $InstallerInstallDir -or -not [System.IO.Path]::IsPathRooted($InstallerInstallDir)) {
        throw "Direct installer identity is required before migration can acquire the update lock."
      }
      Write-JsonFileAtomically -Path (Join-Path $LockPath "state.json") -Value ([ordered]@{
        schemaVersion = 3
        owner = "installer"
        phase = "direct-migration-running"
        installerPid = $InstallerPid
        installerPath = (Get-NormalizedPath -Path $InstallerPath)
        installDir = (Get-NormalizedPath -Path $InstallerInstallDir)
        targetUserDataPath = (Get-NormalizedPath -Path $TargetUserDataPath)
        targetRuntimeHomePath = (Get-NormalizedPath -Path $TargetRuntimeHomePath)
        createdAt = [DateTime]::UtcNow.ToString("o")
      })
    }
  }
  if (-not (Test-Path -LiteralPath $LockPath -PathType Container)) {
    throw "Unified update lock is not held: $LockPath"
  }

  if ($Mode -eq "Prepare") {
    if (-not $effectiveTargetInstallDir -or -not [System.IO.Path]::IsPathRooted($effectiveTargetInstallDir)) {
      throw "A target installation directory is required for migration."
    }
    Assert-NoReparsePath -Path $effectiveTargetInstallDir -Description 'target installDir'
    Assert-NoReparsePath -Path $TargetUserDataPath -Description 'target userDataPath'
    Assert-NoReparsePath -Path $TargetRuntimeHomePath -Description 'target runtimeHomePath'
    Resolve-EffectiveInstallSource
    if (Resume-PreservedMigrationForRetry) {
      Write-MigrationLog -Message "Migration preparation resumed."
    }
    else {
      $preparedCopies = @()
      $preparedStateWritten = $false
      $previousPointerExisted = $false
      $previousPointerBytesBase64 = $null
      [object[]]$deferredCleanupStates = @()
      try {
        $previousVerifiedState = Read-VerifiedPreviousMigrationForCarryForward
        $previousPointerExisted = Test-Path -LiteralPath $PointerPath -PathType Leaf
        $previousPointerBytesBase64 = if ($previousPointerExisted) {
          [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($PointerPath))
        } else {
          $null
        }
        $deferredCleanupStates = if ($null -ne $previousVerifiedState) {
          ,$previousVerifiedState
        } else {
          @()
        }
        $rememberedRuntimeHomePath = Read-DataRootPointer -Path $PointerPath
        $trustedInstallDataPath = Resolve-TrustedInstallDataPath
        $resolvedSourceGeneration = Resolve-SourceGeneration
        Record-TrustedInstallLocalGeneration
        $installUserDataPath = if ($trustedInstallDataPath) {
          Join-Path $trustedInstallDataPath "Memmy"
        } else {
          $null
        }
        $installRuntimeHomePath = if ($trustedInstallDataPath) {
          Join-Path $trustedInstallDataPath ".memmy"
        } else {
          $null
        }
        $userDataExcludedNames = @(
          "updates",
          "data-root.txt",
          "prepared-required-update.json",
          "prepared-required-update.json.lock",
          "prepared-required-update.json.prompt",
          "prepared-required-update.json.attempt"
        )

        $targetUserDataHadData = Test-DirectoryContainsData `
          -Path $TargetUserDataPath `
          -ExcludeTopLevelNames $userDataExcludedNames
        $accountSourcePath = if ($installUserDataPath -and
            (Test-CompleteInstallUserData -Path $installUserDataPath)) {
          Get-NormalizedPath -Path $installUserDataPath
        } else {
          $null
        }
        $accountSourceAuthority = if ($accountSourcePath) { $effectiveSourceAuthority } else { "target-existing" }
        if ($accountSourcePath) {
          $copy = Invoke-TransactionalDirectoryCopy `
            -Source $accountSourcePath `
            -Destination $TargetUserDataPath `
            -ExcludeTopLevelNames $userDataExcludedNames `
            -PreviouslyPreparedCopies $preparedCopies `
            -PreviousPointerExisted $previousPointerExisted `
            -PreviousPointerBytesBase64 $previousPointerBytesBase64 `
            -DeferredCleanupStates $deferredCleanupStates
          if ($null -ne $copy) {
            $preparedCopies += $copy
            $preparedStateWritten = $true
          }
          Write-MigrationLog -Message "Trusted install account data selected over target: $accountSourcePath"
        }
        elseif ($targetUserDataHadData) {
          Write-MigrationLog -Message "No higher-authority account source exists; target user data retained."
        }
        elseif (-not (Test-Path -LiteralPath $TargetUserDataPath -PathType Container)) {
          Assert-NoReparsePath -Path $TargetUserDataPath -Description 'target userDataPath'
          New-Item -ItemType Directory -Path $TargetUserDataPath -Force | Out-Null
        }

        $targetRuntimeHadData = Test-DirectoryContainsData `
          -Path $TargetRuntimeHomePath `
          -ExcludeTopLevelNames @("updates")
        $runtimeSourcePath = if ($installRuntimeHomePath -and
            (Test-CompleteInstallRuntimeData -Path $installRuntimeHomePath)) {
          Get-NormalizedPath -Path $installRuntimeHomePath
        } else {
          $null
        }
        $runtimeSourceAuthority = if ($runtimeSourcePath) { $effectiveSourceAuthority } else { "target-existing" }
        if (-not $runtimeSourcePath -and -not $targetRuntimeHadData) {
          foreach ($candidate in @($verifiedExternalRuntimeHomePath, $rememberedRuntimeHomePath, $LegacyRuntimeHomePath)) {
            if ($candidate -and
                -not (Test-SamePath -Left $candidate -Right $TargetRuntimeHomePath) -and
                (Test-DirectoryContainsData -Path $candidate -ExcludeTopLevelNames @("updates"))) {
              $runtimeSourcePath = Get-NormalizedPath -Path $candidate
              $runtimeSourceAuthority = if ($verifiedExternalRuntimeHomePath -and
                (Test-SamePath -Left $candidate -Right $verifiedExternalRuntimeHomePath)) {
                "persisted-external-authority"
              } else {
                "legacy-home-fallback"
              }
              break
            }
          }
        }

        if ($runtimeSourcePath) {
          $runtimeRebaseSourceHomePaths = @($runtimeSourcePath)
          if ($installRuntimeHomePath -and (Test-SamePath -Left $runtimeSourcePath -Right $installRuntimeHomePath)) {
            $runtimeRebaseSourceHomePaths += Join-Path $effectiveSourceInstallDir "data\.memmy"
          }
          if ($LegacyRuntimeHomePath) {
            $runtimeRebaseSourceHomePaths += $LegacyRuntimeHomePath
          }
          if ($rememberedRuntimeHomePath) {
            $runtimeRebaseSourceHomePaths += $rememberedRuntimeHomePath
          }
          $copy = Invoke-TransactionalDirectoryCopy `
            -Source $runtimeSourcePath `
            -Destination $TargetRuntimeHomePath `
            -ExcludeTopLevelNames @("updates") `
            -PreviouslyPreparedCopies $preparedCopies `
            -PreviousPointerExisted $previousPointerExisted `
            -PreviousPointerBytesBase64 $previousPointerBytesBase64 `
            -DeferredCleanupStates $deferredCleanupStates `
            -RuntimeSourceHomePaths $runtimeRebaseSourceHomePaths `
            -RuntimeTargetHomePath $TargetRuntimeHomePath
          if ($null -ne $copy) {
            $preparedCopies += $copy
            $preparedStateWritten = $true
          }
          Write-MigrationLog -Message "Runtime data selected authority=$runtimeSourceAuthority source=$runtimeSourcePath"
        }
        elseif ($targetRuntimeHadData) {
          Write-MigrationLog -Message "No higher-authority runtime source exists; target runtime data retained: $TargetRuntimeHomePath"
        }
        elseif (-not (Test-Path -LiteralPath $TargetRuntimeHomePath -PathType Container)) {
          Assert-NoReparsePath -Path $TargetRuntimeHomePath -Description 'target runtimeHomePath'
          New-Item -ItemType Directory -Path $TargetRuntimeHomePath -Force | Out-Null
        }

        $runtimeSourcePaths = if ($runtimeSourcePath) { @($runtimeSourcePath) } else { @() }
        $backupPaths = @($preparedCopies | ForEach-Object { $_.BackupPath } | Where-Object { $_ })
        $state = [ordered]@{
          schemaVersion = 2
          phase = "prepared"
          owner = $Owner
          sourceAuthority = $effectiveSourceAuthority
          sourceGeneration = $resolvedSourceGeneration
          sourceAppVersion = $effectiveSourceInstalledVersion
          sourceInstallDir = if ($effectiveSourceInstallDir) { Get-NormalizedPath -Path $effectiveSourceInstallDir } else { $null }
          sourceDataPath = (Get-NormalizedPath -Path $effectiveSourceDataPath)
          accountSourcePath = $accountSourcePath
          accountSourceAuthority = $accountSourceAuthority
          runtimeSourcePath = $runtimeSourcePath
          runtimeSourcePaths = @($runtimeSourcePaths)
          runtimeSourceAuthority = $runtimeSourceAuthority
          categorySourcesShareGeneration = [bool]($accountSourcePath -and
            $runtimeSourcePath -and
            $runtimeSourceAuthority -eq $effectiveSourceAuthority)
          targetUserDataHadData = $targetUserDataHadData
          targetRuntimeHadData = $targetRuntimeHadData
          targetUserDataPath = (Get-NormalizedPath -Path $TargetUserDataPath)
          targetRuntimeHomePath = (Get-NormalizedPath -Path $TargetRuntimeHomePath)
          targetInstallDir = (Get-NormalizedPath -Path $effectiveTargetInstallDir)
          pointerPath = (Get-NormalizedPath -Path $PointerPath)
          backupPaths = @($backupPaths)
          preparedCopies = @($preparedCopies)
          previousPointerExisted = $previousPointerExisted
          previousPointerBytesBase64 = $previousPointerBytesBase64
          deferredCleanupStates = $deferredCleanupStates
          createdAt = [DateTime]::UtcNow.ToString("o")
        }
        Assert-NoReparsePath -Path $StatePath -Description 'migration state path'
        Write-JsonFileAtomically -Path $StatePath -Value $state
        $preparedStateWritten = $true
        Assert-NoReparsePath -Path $PointerPath -Description 'runtime pointer path'
        Write-UnicodeFileAtomically -Path $PointerPath -Value "$TargetRuntimeHomePath`r`n"
        Write-MigrationLog -Message "Migration preparation completed."
      }
      catch {
        $prepareFailure = $_
        if ($prepareFailure.Exception.Message -like '*MEMMY_WINDOWS_DATA_OWNERSHIP:*') { throw $prepareFailure }
        if ($preparedCopies.Count -gt 0 -and -not $preparedStateWritten) {
          try {
            Write-PreparedRollbackJournal `
              -Copies $preparedCopies `
              -PreviousPointerExisted $previousPointerExisted `
              -PreviousPointerBytesBase64 $previousPointerBytesBase64 `
              -DeferredCleanupStates $deferredCleanupStates
            $preparedStateWritten = $true
          }
          catch {
            Write-MigrationLog -Message "Unable to persist the emergency rollback journal: $($_.Exception.Message)"
          }
        }
        try {
          Undo-PreparedCopies -Copies $preparedCopies
          if ($preparedStateWritten -and (Test-Path -LiteralPath $StatePath)) {
            Remove-Item -LiteralPath $StatePath -Force -ErrorAction SilentlyContinue
          }
        }
        catch {
          throw "Migration preparation failed and rollback requires recovery from '$StatePath'. Prepare error: $($prepareFailure.Exception.Message). Rollback error: $($_.Exception.Message)"
        }
        throw $prepareFailure
      }
    }
  }
  elseif ($Mode -eq "Complete") {
    if (-not (Test-Path -LiteralPath $StatePath -PathType Leaf)) {
      throw "Migration state is missing: $StatePath"
    }
    $state = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not (Test-SamePath -Left $state.targetUserDataPath -Right $TargetUserDataPath) -or
        -not (Test-SamePath -Left $state.targetRuntimeHomePath -Right $TargetRuntimeHomePath)) {
      throw "Migration state target does not match the requested target."
    }

    foreach ($markerName in @(
      "prepared-required-update.json",
      "prepared-required-update.json.lock",
      "prepared-required-update.json.prompt",
      "prepared-required-update.json.attempt"
    )) {
      $markerPath = Join-Path $TargetUserDataPath $markerName
      # The desktop helper releases its own lock after verifying the installed
      # version. Keep the user's reopen request until that check completes.
      if ($markerName -eq 'prepared-required-update.json.lock' -and
          ([IO.File]::Exists((Join-Path $markerPath 'reopen-on-click')) -or
           [IO.File]::Exists((Join-Path $markerPath 'reopen-requested')))) {
        continue
      }
      if (Test-Path -LiteralPath $markerPath) {
        Remove-Item -LiteralPath $markerPath -Recurse -Force -ErrorAction Stop
      }
    }
    $legacyUpdatesPath = Join-Path $TargetUserDataPath "updates"
    if (Test-Path -LiteralPath $legacyUpdatesPath) {
      Remove-Item -LiteralPath $legacyUpdatesPath -Recurse -Force -ErrorAction Stop
    }

    $state.phase = "awaiting-app-verification"
    $state | Add-Member -NotePropertyName completedAt -NotePropertyValue ([DateTime]::UtcNow.ToString("o")) -Force
    Write-JsonFileAtomically -Path $StatePath -Value $state
    Write-MigrationLog -Message "Migration completion recorded; source and backups retained for app verification."
  }
  elseif ($Mode -eq "Rollback") {
    Rollback-PreparedMigration
  }
  elseif ($Mode -eq "Recover") {
    Recover-PreparedMigration
  }
  else {
    if (-not (Test-Path -LiteralPath $StatePath -PathType Leaf)) {
      throw "Migration state is missing: $StatePath"
    }
    $state = Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not (Test-SamePath -Left $state.targetUserDataPath -Right $TargetUserDataPath) -or
        -not (Test-SamePath -Left $state.targetRuntimeHomePath -Right $TargetRuntimeHomePath)) {
      throw "Migration state target does not match the requested target."
    }
    if (@("prepared", "recovery-required") -notcontains [string]$state.phase) {
      throw "Only a prepared migration can require startup recovery."
    }
    $state.phase = "recovery-required"
    $state | Add-Member -NotePropertyName recoveryRequiredAt -NotePropertyValue ([DateTime]::UtcNow.ToString("o")) -Force
    Write-JsonFileAtomically -Path $StatePath -Value $state
    Write-MigrationLog -Message "Migration marked as requiring startup rollback."
  }
  Write-MigrationTiming $migrationTimer "total"
  exit 0
}
catch {
  $migrationError = $_
  $ownershipDenied = $migrationError.Exception.Message -like '*MEMMY_WINDOWS_DATA_OWNERSHIP:*'
  if ($ownershipDenied) {
    # Refuse before generic source preservation, rollback, or lock cleanup.
    [Console]::Error.WriteLine($migrationError.Exception.Message)
    exit 5
  }
  try {
    Preserve-FailedDirectMigrationSource
  }
  catch {}
  if ($lockAcquiredHere -and (Test-Path -LiteralPath $LockPath)) {
    Remove-Item -LiteralPath $LockPath -Recurse -Force -ErrorAction SilentlyContinue
  }
  try {
    Write-MigrationLog -Message ("Migration failed: {0}" -f $_.Exception.Message)
  }
  catch {}
  Write-MigrationTiming $migrationTimer "total" "failed"
  Write-Error $migrationError.Exception.Message
  exit 5
}
