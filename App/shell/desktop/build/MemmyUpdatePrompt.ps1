param(
  [string]$LockPath = "",
  [string]$AppExe = "",
  [string]$LanguagePath = "",
  [string]$TargetVersion = "",
  [ValidateSet('Updating', 'Reopening', 'Missing', 'RecoveryFailed')]
  [string]$Mode = 'Updating'
)

$ErrorActionPreference = 'Stop'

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

# A compatibility upgrade transfers ownership to active.lock. The first
# installer exiting in that case does not indicate completion or failure.
function Test-MemmyUpdatePromptDone {
  if (-not $LockPath) { return $true }
  if (Test-Path -LiteralPath $LockPath -PathType Container -ErrorAction SilentlyContinue) { return $false }
  $relay = Join-Path $env:LOCALAPPDATA 'Memmy\upgrade-staging\active.lock'
  return -not [IO.File]::Exists((Join-Path $relay 'state.json'))
}

$chinese = (Resolve-MemmyPromptLanguage) -eq 'zh-CN'
$promptTitle = if ($chinese) { 'Memmy 正在安装更新' } else { 'Memmy is installing an update' }
$promptBody = switch ($Mode) {
  'Missing' {
    if ($chinese) { '找不到 Memmy 的启动文件，请重新安装 Memmy。' }
    else { 'Memmy startup files are missing. Please reinstall Memmy.' }
  }
  'Reopening' {
    if ($chinese) { '完成后会自动打开 Memmy' }
    else { 'Memmy will reopen when the update is complete.' }
  }
  'Updating' {
    if ($chinese) { '请在更新完成后重新打开 Memmy' }
    else { 'Please open Memmy again after the update.' }
  }
}

if (-not (Enter-MemmyUpdatePromptSingleton)) {
  # Recovery may have kept active.lock and its original progress window.
  if ($Mode -eq 'RecoveryFailed') {
    try {
      $signal = [Threading.EventWaitHandle]::OpenExisting('Local\MemmyUpdateFailed')
      try { [void]$signal.Set() } finally { $signal.Dispose() }
    } catch { }
  }
  exit 0
}

if ($Mode -eq 'Missing') {
  try {
    Add-Type -AssemblyName PresentationFramework -ErrorAction Stop
    [System.Windows.MessageBox]::Show($promptBody, 'Memmy', 'OK', 'Warning') | Out-Null
  } finally {
    Exit-MemmyUpdatePromptSingleton
  }
  exit 0
}

# Both the desktop and shortcut launcher run this independent process in STA.
# Load into memory so Setup can replace the launcher directory during the update.
function Read-PromptImage([string]$Name) {
  $stream = [IO.MemoryStream]::new([IO.File]::ReadAllBytes((Join-Path $PSScriptRoot $Name)))
  try {
    $image = [System.Windows.Media.Imaging.BitmapFrame]::Create($stream,
      [System.Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat,
      [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad)
    $image.Freeze()
    return $image
  } finally { $stream.Dispose() }
}

# A shortcut can claim the installer's reopen offer while a silent update runs.
# Only an install that will actually reopen should wait for the new app.
function Open-MemmyWindowRequest {
  if ($Mode -ne 'Reopening') { return }
  $version = $TargetVersion
  if (-not $version -and $LockPath) {
    try {
      $owner = [IO.File]::ReadAllText((Join-Path $LockPath 'reopen-requested')) | ConvertFrom-Json
      $version = $owner.targetVersion
    } catch { }
  }
  if (-not $version) { return }
  $root = Join-Path $env:LOCALAPPDATA 'Memmy\update-window'
  $token = [Guid]::NewGuid().ToString('N')
  $script:resultPath = Join-Path $root "$token.result"
  $script:splashPath = Join-Path $root "$token.splash"
  try {
    [void][IO.Directory]::CreateDirectory($root)
    $payload = @{token=$token; targetVersion=$version} | ConvertTo-Json -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($payload)
    # DeleteOnClose prevents a crashed window from capturing a later normal launch.
    $script:request = [IO.FileStream]::new((Join-Path $root 'active.json'),
      [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, ([IO.FileShare]::Read -bor [IO.FileShare]::Delete),
      4096, [IO.FileOptions]::DeleteOnClose)
    $script:request.Write($bytes, 0, $bytes.Length)
    $script:request.Flush()
  } catch {
    Close-MemmyWindowRequest
  }
}

function Close-MemmyWindowRequest {
  if ($null -ne $script:request) {
    $script:request.Dispose()
    $script:request = $null
    Remove-Item -LiteralPath $script:resultPath,$script:splashPath -Force -ErrorAction SilentlyContinue
  }
}

function Show-MemmyUpdateFailure {
  if ($null -ne $timer) { $timer.Stop() }
  Close-MemmyWindowRequest
  $window.Title = if ($chinese) { '更新未完成' } else { 'Update incomplete' }
  $window.FindName('Artwork').Visibility = 'Collapsed'
  $window.FindName('Progress').Visibility = 'Collapsed'
  $headline = $window.FindName('Headline')
  $headline.Text = $window.Title
  [Windows.Controls.Canvas]::SetTop($headline, 39)
  $detail = $window.FindName('Detail')
  $detail.Text = if ($chinese) { '请手动退出重启，再次尝试安装更新' } else { 'Quit and reopen Memmy, then try the update again.' }
  [Windows.Controls.Canvas]::SetTop($detail, 75)
  if ($window.IsVisible) { $window.Top += ($window.Height - 132) / 2 }
  $window.Height = 132
  $button = $window.FindName('Dismiss')
  $button.Visibility = 'Visible'
  $button.Add_Click({ $window.Close() })
  $closeLabel = if ($chinese) { '关闭' } else { 'Close' }
  [Windows.Automation.AutomationProperties]::SetName($button, $closeLabel)
  if ($window.IsLoaded -and -not $window.IsVisible) {
    $window.Top = [Windows.SystemParameters]::WorkArea.Top + ([Windows.SystemParameters]::WorkArea.Height - $window.Height) / 2
    $window.Show()
  }
}

$timer = $null
$failure = $null
$script:request = $null
$readyWait = [Diagnostics.Stopwatch]::new()
try {
  # Only the singleton prompt owns this session-local event. It disappears
  # with the window, so no failure marker can leak into a later installation.
  $failure = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::ManualReset, 'Local\MemmyUpdateFailed')
  if ($Mode -ne 'RecoveryFailed' -and (Test-MemmyUpdatePromptDone) -and -not $failure.WaitOne(0)) { return }
  Open-MemmyWindowRequest
  Add-Type -AssemblyName PresentationFramework
  $markup = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
    Width="390" Height="222" WindowStartupLocation="CenterScreen" WindowStyle="None"
    ResizeMode="NoResize" Topmost="True" ShowActivated="False" AllowsTransparency="True"
    Background="Transparent" UseLayoutRounding="True" SnapsToDevicePixels="True"
    FontFamily="Segoe UI, Microsoft YaHei UI">
  <Border Background="#FBF7F1" CornerRadius="12" BorderBrush="#ADA79F" BorderThickness="1">
    <Canvas>
      <Image Name="Artwork" Canvas.Left="29" Canvas.Top="26" Width="330" Height="91"
          Stretch="Uniform" RenderOptions.BitmapScalingMode="HighQuality"/>
      <TextBlock Name="Headline" Canvas.Left="17" Canvas.Top="133" Width="354" LineHeight="27"
          TextAlignment="Center" FontSize="19" FontWeight="SemiBold" Foreground="#261E18"/>
      <TextBlock Name="Detail" Canvas.Left="17" Canvas.Top="162" Width="354" LineHeight="20"
          TextAlignment="Center" FontSize="13" Foreground="#62584F"/>
      <Border Name="Progress" Canvas.Left="56" Canvas.Top="187" Background="#7B7064" Width="276" Height="12" Padding="0,1,1,1">
        <UniformGrid Name="Track" Rows="1" Columns="16"/>
      </Border>
      <Button Name="Dismiss" Canvas.Right="11" Canvas.Top="8" Width="24" Height="24"
          Visibility="Collapsed" Background="Transparent" BorderThickness="0" IsCancel="True"
          Padding="0" Foreground="#62584F" FontFamily="Segoe UI" FontSize="20" Content="×"/>
    </Canvas>
  </Border>
</Window>
'@
  $window = [Windows.Markup.XamlReader]::Parse($markup)
  $window.Title = $promptTitle
  $window.FindName('Headline').Text = $promptTitle
  $window.FindName('Detail').Text = $promptBody
  $window.Add_MouseLeftButtonDown({ $window.DragMove() })
  try { $window.Icon = Read-PromptImage 'Memmy.ico' } catch {}
  if ($Mode -eq 'RecoveryFailed') { [void]$failure.Set() }
  try { $window.FindName('Artwork').Source = Read-PromptImage 'update-window-artwork.png' } catch {}

  $track = $window.FindName('Track')
  $accent = [Windows.Media.Brush]'#A4CDA0'
  $neutral = [Windows.Media.Brush]'#F4EAD6'
  for ($i = 0; $i -lt 16; $i++) {
    $cell = [Windows.Controls.Border]::new()
    $cell.Margin = [Windows.Thickness]::new(1, 0, 0, 0)
    $cell.Background = if ($i -lt 4) { $accent } else { $neutral }
    [void]$track.Children.Add($cell)
  }

  # The installer signals failure before releasing its lock. Always read
  # the event last, even when the entire operation finished during WPF startup.
  $script:frame = 0
  $timer = [Windows.Threading.DispatcherTimer]::new()
  $timer.Interval = [TimeSpan]::FromMilliseconds(160)
  $timer.Add_Tick({
    $done = Test-MemmyUpdatePromptDone
    if ($failure.WaitOne(0)) {
      Show-MemmyUpdateFailure
      return
    }
    if ($done -and $null -ne $script:request) {
      if (-not $readyWait.IsRunning) { $readyWait.Start() }
      if ([IO.File]::Exists($script:splashPath)) {
        $window.Hide()
        # Acknowledge only once the splash can appear without a second window.
        Remove-Item -LiteralPath $script:splashPath -Force -ErrorAction SilentlyContinue
      }
      $result = ''
      if ([IO.File]::Exists($script:resultPath)) {
        try { $result = [IO.File]::ReadAllText($script:resultPath) } catch { }
      }
      if ($result -eq 'failed' -or ($result -ne 'ready' -and $readyWait.Elapsed.TotalSeconds -ge 120)) {
        Show-MemmyUpdateFailure
        return
      }
      $done = $result -eq 'ready'
    }
    if ($done) {
      $timer.Stop()
      $window.Close()
      return
    }
    if ($window.IsVisible -and [Windows.SystemParameters]::ClientAreaAnimation) {
      $track.Children[$script:frame].Background = $neutral
      $track.Children[(($script:frame + 4) % 16)].Background = $accent
      $script:frame = ($script:frame + 1) % 16
    }
  })
  $done = Test-MemmyUpdatePromptDone
  if ($failure.WaitOne(0)) {
    Show-MemmyUpdateFailure
    [void]$window.ShowDialog()
  } elseif (-not $done -or $null -ne $script:request) {
    # ShowDialog returns on Hide. Keep the observer alive until the replacement
    # reports its main window ready or a failure needs to be presented.
    $dispatcherFrame = [Windows.Threading.DispatcherFrame]::new()
    $window.Add_Closed({ $dispatcherFrame.Continue = $false })
    $timer.Start()
    $window.Show()
    [Windows.Threading.Dispatcher]::PushFrame($dispatcherFrame)
  }
} finally {
  if ($null -ne $timer) { $timer.Stop() }
  Close-MemmyWindowRequest
  if ($null -ne $failure) { $failure.Dispose() }
  Exit-MemmyUpdatePromptSingleton
}
