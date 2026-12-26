param(
  [Parameter(Mandatory)][string]$SourceDir,
  [Parameter(Mandatory)][string]$TargetDir,
  [switch]$CheckOnly,
  [ValidateRange(0, 60)][int]$GraceSeconds = 5
)

$ErrorActionPreference = 'Stop'
$roots = @($SourceDir, $TargetDir) | ForEach-Object {
  [IO.Path]::GetFullPath($_).TrimEnd('\')
} | Select-Object -Unique

# A 32-bit installer can see an empty Get-Process.Path for a 64-bit Electron.
# CIM also covers detached run-as-node services whose parent is already gone.
function Get-InstalledProcesses {
  $filter = "Name='Memmy.exe' OR Name='memmy-computer-use.exe' OR Name='memmy-computer-history.exe'"
  foreach ($row in @(Get-CimInstance Win32_Process -Filter $filter -OperationTimeoutSec 5 -ErrorAction Stop)) {
    if (-not $row.ExecutablePath -or -not $row.CreationDate) {
      if (Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue) {
        throw "Cannot verify process identity for PID $($row.ProcessId)"
      }
      continue
    }
    $path = [IO.Path]::GetFullPath($row.ExecutablePath)
    foreach ($root in $roots) {
      if ($path -ieq "$root\Memmy.exe" -or
          ($row.Name -ine 'Memmy.exe' -and $path.StartsWith("$root\resources\", [StringComparison]::OrdinalIgnoreCase))) {
        $row
        break
      }
    }
  }
}

function Request-InstalledProcessExit($Row, [switch]$Force) {
  try {
    $process = [Diagnostics.Process]::GetProcessById($Row.ProcessId)
  } catch [ArgumentException] {
    return
  }
  try {
    # Pin the handle and verify start time before acting on a possibly recycled PID.
    $null = $process.Handle
    if ($process.HasExited -or [Math]::Abs(($process.StartTime - $Row.CreationDate).TotalMilliseconds) -ge 1) {
      return
    }
    if ($Force) {
      $process.Kill()
    } else {
      $null = $process.CloseMainWindow()
    }
  } catch {
    if (-not $process.HasExited) { throw }
  } finally {
    $process.Dispose()
  }
}

function Wait-InstalledProcesses([int]$Seconds) {
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    Start-Sleep -Milliseconds 300
    $remaining = @(Get-InstalledProcesses)
    if (-not $remaining.Count) {
      # Catch a child or a service restarted while the old desktop was exiting.
      Start-Sleep -Milliseconds 300
      $remaining = @(Get-InstalledProcesses)
      if (-not $remaining.Count) { return }
    }
  } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
  return $remaining
}

$active = @(Get-InstalledProcesses)
if (-not $active.Count) {
  Start-Sleep -Milliseconds 300
  $active = @(Get-InstalledProcesses)
}
if (-not $active.Count) { return }
if ($CheckOnly) { exit 10 }

foreach ($row in $active) { Request-InstalledProcessExit $row }
$active = @(Wait-InstalledProcesses $GraceSeconds)
if ($active.Count) {
  Write-Output "forcing remaining installed app processes to exit after timeout: $($active.ProcessId -join ',')"
  foreach ($row in $active) { Request-InstalledProcessExit $row -Force }
  $active = @(Wait-InstalledProcesses 10)
  if ($active.Count) { throw "Installed Memmy processes did not exit: $($active.ProcessId -join ',')" }
}
