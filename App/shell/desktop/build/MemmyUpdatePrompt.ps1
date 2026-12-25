param(
  [string]$LockPath = "",
  [string]$AppExe = "",
  [string]$LanguagePath = "",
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

# The actual lock is authoritative, including active.lock during a relay.
# A newly spawned Memmy.exe may be a background service, not a new window.
function Test-MemmyUpdatePromptDone {
  return -not $LockPath -or -not (Test-Path -LiteralPath $LockPath -PathType Container -ErrorAction SilentlyContinue)
}

$chinese = (Resolve-MemmyPromptLanguage) -eq 'zh-CN'
$warning = $Mode -in @('Missing', 'RecoveryFailed')
$promptTitle = if ($warning) { 'Memmy' } elseif ($chinese) { 'Memmy 正在安装更新' } else { 'Memmy is installing an update' }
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
    if ($chinese) { '完成后会自动打开 Memmy' }
    else { 'Memmy will reopen when the update is complete.' }
  }
  'Updating' {
    if ($chinese) { '请在更新完成后重新打开 Memmy' }
    else { 'Please open Memmy again after the update.' }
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

$timer = $null
try {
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
      <Border Canvas.Left="56" Canvas.Top="187" Background="#7B7064" Width="276" Height="12" Padding="0,1,1,1">
        <UniformGrid Name="Track" Rows="1" Columns="16"/>
      </Border>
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

  # The visual is indeterminate. Only the installer's lock controls its lifetime.
  $script:frame = 0
  $timer = [Windows.Threading.DispatcherTimer]::new()
  $timer.Interval = [TimeSpan]::FromMilliseconds(160)
  $timer.Add_Tick({
    if (Test-MemmyUpdatePromptDone) {
      $timer.Stop()
      $window.Close()
      return
    }
    if ([Windows.SystemParameters]::ClientAreaAnimation) {
      $track.Children[$script:frame].Background = $neutral
      $track.Children[(($script:frame + 4) % 16)].Background = $accent
      $script:frame = ($script:frame + 1) % 16
    }
  })
  if (-not (Test-MemmyUpdatePromptDone)) {
    $timer.Start()
    [void]$window.ShowDialog()
  }
} finally {
  if ($null -ne $timer) { $timer.Stop() }
  Exit-MemmyUpdatePromptSingleton
}
