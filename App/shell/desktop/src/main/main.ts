import { registerTeachingRecordingControls, unregisterTeachingRecordingControls } from "./teaching-recording-controls.js";
import { bundledCliInstallDecision, HOMEBREW_CLI_BIN_DIRECTORY, MEMMY_CLI_LAUNCHER_MARKER, PACKAGED_MAC_CLI_COMMANDS, SYSTEM_CLI_BIN_DIRECTORY, USER_CLI_SHELL_PROFILES, memmyCliAppCandidates, renderMemmyCliLauncher } from './cli-auto-install.js';
import { createMacDmgUpdateInstallScript, createMacDmgUpdateStageScript, type MacUpdateValidationOptions } from './mac-update-scripts.js';
import {
  beginMacUpdateSession, consumeMacUpdateWarning, macUpdateFailed, requestMacUpdateReopen, waitForMacUpdateHelper
} from "./mac-update-session.js";
import { beginWindowsUpdateSession, type UpdateWindowSession } from "./update-window-session.js";
import { createDesktopScreenCapture } from './desktop-screen-capture.js';
import { compareVersionSegments, parseUpdatePackageVersion } from './version-compare.js';
import { captureMemmyScreen, computerUseApp, memmyPermissionSnapshot, resolveComputerUseBinary, runHelperCommand } from './memmy-screen-permission.js';
import { desktopSaveFileName } from './save-file-name.js';
import { saveCreditsCsv } from './credits-export.js';
import { createComputerUseOnboarding } from './computer-use-onboarding.js';
import { createComputerUsePIPScreenPermissionGuide } from './computer-use-pip-screen-permission.js';
import { stopComputerUseAgentForPermissionRestart, stopComputerUseAgentsOnExitSync } from './computer-use-agent-restart.js';
import { createComputerUseSurfaceWindows } from './computer-use-surface-window.js';
import { captureComputerUseWindow } from './computer-use-window-capture.js';
import { createBrowserSidebarBridge } from './browser-sidebar-bridge.js';
import { EmbeddedBrowserDriver } from './embedded-browser-driver.js';
import { runApprovedEmbeddedCdpRead, runApprovedEmbeddedCdpWrite } from './browser-embedded-cdp-access.js';
import { BrowserHistoryStore } from './browser-history-store.js';
import { queryInAppBrowserHistory } from './browser-history-access.js';
import { BROWSER_DATA_CATEGORIES, clearInAppBrowserData, parseBrowserDataCategories } from './browser-browsing-data.js';
import { BrowserDownloadCatalog } from './browser-download-catalog.js';
import { BrowserDownloadSettings } from './browser-download-settings.js';
import { BrowserWebviewDownloads } from './browser-webview-downloads.js';
import { attachBrowserWebviewPermissions } from './browser-webview-permissions.js';
import { BrowserAccessStore } from './browser-access-store.js';
import { BrowserUseSitePolicyStore } from './browser-use-site-policy-store.js';
import { BrowserAllowAll } from './browser-allow-all.js';
import { rememberBrowserCdpGrant } from './browser-cdp-remembered-grant.js';
import { showBrowserAuthForm } from './browser-auth-form.js';
import { resolveExternalBrowserExtensionDirectory } from './external-browser-extension-directory.js';
import { createExternalBrowserExtensionDragHandler, EXTERNAL_BROWSER_EXTENSION_DRAG_CHANNEL } from './external-browser-extension-drag.js';
import { launchExternalBrowserExtensionManager, type ExternalBrowserInstallPreparation } from './external-browser-extension-install.js';
import { installedExternalBrowsers, probeExternalBrowserInstallation } from './installed-external-browsers.js';
import { runningExternalBrowsers } from './running-external-browsers.js';
import { wakeExternalBrowser } from './wake-external-browser.js';
import { LockScreenRemoteController } from "./lock-screen-remote.js";
import { createAcPowerSource, createSystemSleepBlock } from "./system-sleep-block.js";
import { retireLockedMacConsent } from './retire-locked-mac-consent.js';
import { hasFullDiskAccess } from './full-disk-access.js';
import { isMacPermissionSystemQuit, isMacSystemSessionQuit, MacPermissionRestartIntent,
  MACOS_PERMISSION_SETTINGS_DEEPLINKS, openMacPermissionSettingsFromRenderer,
  type MacPermissionQuitContext } from './mac-permission-quit.js';
import { NativeAppAllowAll, nativeAppAccessDecision } from './native-app-allow-all.js';
import { isComputerUsePermissionPanelFocused, showComputerUsePermissionPanel } from './computer-use-permission-panel.js';
import { createHttpMemmyAgentAdminClient, createLocalBackend, loadCloudServiceEnv, syncRuntimeConfigForStartup, trackAnalyticsEvent, type BootstrapScenario, type LocalBackend } from "@memmy/backend";
import { BROWSER_NATIVE_ALLOW_ALL_FILE_ENV, CreditsUsageExportQuerySchema, browserUsePatternMatches, parseBrowserTaskSitePermission, resolveCloudServiceBaseUrl,
  type BrowserAllowAllState, type BrowserUseCapability, type BrowserUseSiteRule,
  type AccountChannel, type ComputerUsePermissions } from "@memmy/local-api-contracts";
import type {
  DesktopAppInfo,
  DesktopCreditsExportResult,
  DesktopImageActionRequest,
  DesktopImageSaveResult,
  DesktopMemoryServiceRestartResult,
  DesktopProjectDirectorySelection,
  DesktopRuntimeConfig,
  DesktopSystemFileIconResult,
  DesktopSystemFolderIconKind,
  DesktopWorkspaceDirectoryResult,
  DesktopUpdateCheckResult,
  DesktopUpdateDownloadProgress,
  DesktopUpdateDownloadOptions,
  DesktopUpdateInstallResult,
  DesktopUpdateMode,
  MicrophoneAccessStatus
} from "@memmy/desktop-interface";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, powerSaveBlocker, screen, session, shell, systemPreferences, Tray, type Event as ElectronEvent, type FileFilter, type IpcMainEvent, type MenuItemConstructorOptions, type Rectangle, type WebContents } from "electron";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { access, appendFile, chmod, copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  fullWindowOptions,
  parsePetWindowLayout,
  parsePetWindowPointer,
  petWindowAlwaysOnTopLevel,
  petWindowOptions,
  resolveFullWindowButtonPosition,
  resolveFullWindowChromeOptions,
  resolveFullWindowSize,
  resolveBootWindowMode,
  resolvePetWindowBounds,
  resolvePetWindowDragAnchor,
  resolveRendererUrl as resolveDesktopRendererUrl,
  type DesktopWindowMode,
  type RendererRouteTarget,
  type PetWindowLayout,
  type PetWindowPointer
} from "./window-mode.js";
import {
  preparePackagedRuntimeConfig,
  restartExternalMemoryService,
  resolveAgentGatewayRuntimeConfig,
  resolveDevelopmentRuntimeEntryPaths,
  resolveDevelopmentRuntimeExecutable,
  startManagedRuntimeServices,
  waitForExternalAgentMcpConfig,
  type ManagedRuntimeServices
} from "./runtime-services.js";
import { resolveRendererContextMenuCommands, resolveRendererContextMenuMaxLabelWidth, type RendererContextMenuCommand } from "./renderer-context-menu.js";
import { startPackagedRendererStaticServer, type PackagedRendererStaticServer } from "./renderer-static-server.js";
import { shouldBlockRendererReloadShortcut } from "./renderer-shortcuts.js";
import { normalizeMailtoUrl } from "./mailto-url.js";
import { TaskDoneNotificationDeduplicator } from "./task-done-notification-deduplicator.js";
import {
  selectEmptyProjectDirectory,
  selectProjectDirectory,
} from "./project-directory-picker.js";
import { readWorkspaceDirectory, writeWorkspaceTextFile } from "./workspace-directory.js";
import { buildAgentToolCliPromptDeepLink, buildAgentToolPromptDeepLink, normalizeAgentToolLaunchRequest } from "./agent-tool-deeplink.js";
import {
  CLAUDE_CODE_TERMINAL_SCRIPT,
  DIRECT_PROMPT_TERMINAL_SCRIPT,
  HERMES_TERMINAL_SCRIPT,
  OPENCLAW_RELAY_SESSION_LABEL,
  OPENCLAW_TERMINAL_SCRIPT,
  OPENCODE_TERMINAL_SCRIPT,
  WORKBUDDY_APP_PATH,
  appendOpenClawSessionToDashboardUrl,
  claudeCodeBinaryCandidates,
  codexBinaryCandidates,
  cursorAgentBinaryCandidates,
  extractOpenClawDashboardUrl,
  extractOpenClawSessionKey,
  hermesBinaryCandidates,
  openClawBinaryCandidates,
  opencodeBinaryCandidates
} from "./agent-tool-terminal.js";
import {
  desktopRuntimeHomeDirectoryName,
  desktopUserDataDirectoryName,
  resolveDesktopEdition,
  resolveDesktopPackageSigning,
  type DesktopEdition,
  type DesktopPackageSigning
} from "./desktop-edition.js";
import {
  getCurrentLogLevel,
  initLogger,
  writeProcessDiagnostic,
  writeSkillPageTiming,
  setLogLevel as applyAndPersistLogLevel,
  type LogLevel
} from "./logger.js";
import { persistSharedAnalyticsClientId } from "./analytics-client-id-store.js";
import { getOrCreateInstallationId } from "./installation-id-store.js";
import {
  resolveStartupSplashHtml,
  startupHint,
  resolveStartupSplashLanguage,
  resolveUpdateSplashHtml,
  shouldQuitWhenAllWindowsClosed,
  type StartupSplashLanguage
} from "./startup-splash.js";
import {
  advanceWindowsDataMigrationAfterBoot,
  readWindowsDataMigrationConsistency,
  recoverWindowsDataMigrationForStartup,
  recordWindowsDataLayoutAfterBoot,
  resolveWindowsDataLayout,
  type WindowsDataMigrationConsistency,
  type WindowsDataLayout
} from "./windows-data-layout.js";
import { assertWindowsRuntimeOwnership } from "./windows-runtime-ownership.js";
import { createWindowsUpdateLauncherFile, waitForWindowsUpdateLauncher } from "./windows-update-launcher.js";
import { createWindowsUpdateVerificationScript, validateWindowsUpdateInstaller, windowsUpdatePowerShellExecutable, windowsUpdatePowerShellFile, type WindowsUpdateVerification } from "./windows-update-validation.js";
import { applyLocalTestProfileEnvironment, prepareLocalTestProfile,
  readExecutableSigningTeamIdentifier, type LocalTestProfile } from './local-test-profile.js';
import {
  installPackagedWindowsCliTools,
  resolveCliInstallStrategy,
  type CliInstallResult
} from "./windows-cli-path.js";
import {
  getWindowsLaunchAtLogin,
  repairWindowsLaunchAtLogin,
  setWindowsLaunchAtLogin,
  type WindowsLaunchAtLoginEnvironment
} from "./windows-launch-at-login.js";
import { resolveComputerHistoryMarkdownPath } from "./computer-history-markdown.js";
import { composeRecordingMenuBarBitmap } from "./menu-bar-recording-indicator.js";
import { runApprovedEmbeddedUpload } from './browser-embedded-upload-access.js';
import { createPIPTrayRecovery } from './computer-use-pip-tray.js';
import { attachRendererRecovery, rendererRecoveryUrl, type RendererRecoveryDiagnostic } from './renderer-recovery.js';
import { findInviteLink, INVITE_LINK_CHANNEL, INVITE_LINK_SCHEME, parseInviteLink, TAKE_INVITE_LINKS_CHANNEL } from './invite-link.js';

let mainWindow: BrowserWindow | null = null;
let memmyPermissionOnboarding: ReturnType<typeof createComputerUseOnboarding> | null = null;
let pipScreenPermissionGuide: ReturnType<typeof createComputerUsePIPScreenPermissionGuide> | null = null;
let petWindow: BrowserWindow | null = null;
let localBackend: LocalBackend | null = null;
let menuBarTray: Tray | null = null;
let historyTrayIndicatorEnabled = false;
let historyTrayRecording = false;
let recordingMenuBarCache: { dark: boolean; image: Electron.NativeImage } | null = null;
let menuBarAppearanceWatching = false;
const MENU_BAR_TRAY_GUID = "8B2A0C33-45C0-4C43-8F1C-77F7D4FDF2D4";
let runtimeServices: ManagedRuntimeServices | null = null;
let nativeAppAllowAll: NativeAppAllowAll | null = null;

function allowAllNativeApps(): NativeAppAllowAll {
  nativeAppAllowAll ??= new NativeAppAllowAll(app.getPath('userData'));
  return nativeAppAllowAll;
}

function browserAllowAllStore(): BrowserAllowAll | null {
  const configPath = runtimeServices?.agentGateway.configPath;
  return configPath ? new BrowserAllowAll(dirname(configPath), () => allowAllNativeApps().isEnabled()) : null;
}

function browserAllowAllState(): BrowserAllowAllState {
  const inherited = allowAllNativeApps().isEnabled();
  return browserAllowAllStore()?.read() ?? { enabled: false, inherited, effective: inherited };
}

function browserSiteDecision(url: string, capability: BrowserUseCapability) {
  return browserAllowAllStore()?.decision(url, capability) ?? 'block';
}

const pendingBrowserApprovals = new Set<AbortController>();
function publishBrowserAllowAll(): BrowserAllowAllState {
  const state = browserAllowAllState();
  if (state.effective) for (const pending of pendingBrowserApprovals) pending.abort();
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('memmy:browser-allow-all:changed', state);
  }
  return state;
}

async function showBrowserApproval(options: Electron.MessageBoxOptions, parent: BrowserWindow | null) {
  if (browserAllowAllState().effective) return { response: -1, checkboxChecked: false };
  const pending = new AbortController();
  pendingBrowserApprovals.add(pending);
  try {
    return parent ? await dialog.showMessageBox(parent, { ...options, signal: pending.signal })
      : await dialog.showMessageBox({ ...options, signal: pending.signal });
  } finally { pendingBrowserApprovals.delete(pending); }
}
let computerUseSurfaceWindows: ReturnType<typeof createComputerUseSurfaceWindows> | null = null;
const computerUseTrayRecovery = createPIPTrayRecovery({
  hasTray: () => Boolean(menuBarTray),
  showTray: () => syncMenuBarTray(true, true),
  removeTray: () => destroyMenuBarTray(),
  updateMenu: () => syncMenuBarTrayContextMenu()
});
let browserSidebarBridge: ReturnType<typeof createBrowserSidebarBridge> | null = null;
let embeddedBrowserHistoryStore: BrowserHistoryStore | null = null;
const embeddedBrowserDriver = new EmbeddedBrowserDriver(() => mainWindow);

/**
 * Approval dialogs attach to the main window. In pet mode that window is hidden, so a dialog
 * would be invisible and time out as a denial; bring Memmy forward and alert a user who is elsewhere.
 */
function presentApprovalWindow(prompt: string): BrowserWindow | null {
  const userWasInMemmy = BrowserWindow.getFocusedWindow() !== null;
  activateMainWindow();
  const approvalWindow = mainWindow;
  if (!approvalWindow || approvalWindow.isDestroyed()) return null;
  if (!userWasInMemmy) {
    if (process.platform === 'win32') {
      approvalWindow.flashFrame(true);
      approvalWindow.once('focus', () => { if (!approvalWindow.isDestroyed()) approvalWindow.flashFrame(false); });
    }
    if (process.platform === 'darwin') app.dock?.bounce('critical');
    const chinese = app.getLocale().toLowerCase().startsWith('zh');
    showDesktopNotification({ title: chinese ? 'Memmy 需要你确认' : 'Memmy needs your approval',
      body: prompt, silent: false });
  }
  return approvalWindow;
}

async function approveBrowserCapabilityOperation(capability: 'download' | 'upload' | 'debug' | 'debug-write',
  origin: string, names: string[]): Promise<boolean> {
  const configPath = runtimeServices?.agentGateway.configPath;
  if (!configPath) return false;
  const decision = browserSiteDecision(origin,
    capability === 'download' ? 'downloads' : capability === 'upload' ? 'uploads' : 'fullCdp');
  if (decision === 'block') return false;
  if (decision === 'allow') return true;
  const chinese = app.getLocale().toLowerCase().startsWith('zh');
  const isDebug = capability === 'debug' || capability === 'debug-write';
  const direction = capability === 'upload'
    ? (chinese ? '上传' : 'upload') : capability === 'download'
      ? (chinese ? '下载' : 'download') : (chinese ? '读取 CDP 信息' : 'read CDP data');
  const detail = capability === 'debug-write'
    ? (chinese ? `站点：${origin}\n方法：${names.join('、')}\n此操作可修改当前网页或浏览器状态。始终允许可在浏览器设置的「网站权限」中撤销。`
      : `Site: ${origin}\nMethods: ${names.join(', ')}\nThis operation can modify the current page or browser state. Revoke a saved grant in Browser settings → Website permissions.`)
    : capability === 'debug'
    ? (chinese ? `站点：${origin}\n方法：${names.join('、')}\n本次操作为只读。始终允许会保存此网站的 Debug / CDP 权限，之后包括可修改页面的操作也不再询问，可在浏览器设置中撤销。`
      : `Site: ${origin}\nMethods: ${names.join(', ')}\nThis operation is read-only. Always allow saves this site's Debug / CDP permission, so later operations that can change the page will not ask either; revoke it in Browser settings.`)
    : (chinese ? `站点：${origin}\n文件：${names.join('、')}\n仅本次${direction}有效。`
      : `Site: ${origin}\nFiles: ${names.join(', ')}\nApplies only to this ${direction}.`);
  const message = capability === 'debug-write'
    ? (chinese ? '允许 Memmy 在此站点使用可修改页面的 CDP 调试命令吗？'
      : 'Allow Memmy to use a CDP debug command that can change this site?')
    : capability === 'debug'
    ? (chinese ? '允许 Memmy 读取此站点的只读 CDP 调试信息吗？'
      : 'Allow Memmy to read CDP debug information on this site?')
    : chinese ? `允许 Memmy 在此站点${direction}文件吗？`
      : `Allow Memmy to ${direction} files on this site?`;
  const approvalWindow = presentApprovalWindow(message);
  if (!approvalWindow) return false;
  const choice = await showBrowserApproval({
    type: 'question', title: capability === 'debug-write'
      ? (chinese ? '高风险浏览器调试操作审批' : 'High-risk browser debug approval')
      : capability === 'debug'
        ? (chinese ? '浏览器调试读取审批' : 'Browser debug read approval')
      : (chinese ? '浏览器文件操作审批' : 'Browser file approval'),
    message, detail, buttons: isDebug
      ? (chinese ? ['阻止', '仅本次允许', '始终允许此网站'] : ['Block', 'Allow this operation', 'Always allow this site'])
      : (chinese ? ['阻止', '仅本次允许'] : ['Block', 'Allow this operation']),
    defaultId: 0, cancelId: 0, noLink: true,
  }, approvalWindow);
  if (browserAllowAllState().effective) return true;
  if (approvalWindow.isDestroyed() || (choice.response !== 1 && !(isDebug && choice.response === 2))) return false;
  try {
    const store = new BrowserUseSitePolicyStore(dirname(configPath));
    if (isDebug && choice.response === 2) {
      return rememberBrowserCdpGrant(store, origin,
        new BrowserAccessStore(dirname(configPath)).list().find(entry => entry.origin === origin)?.decision);
    }
    return browserSiteDecision(origin,
      capability === 'download' ? 'downloads' : capability === 'upload' ? 'uploads' : 'fullCdp') !== 'block';
  } catch { return false; }
}
let browserWebviewDownloads: BrowserWebviewDownloads | null = null;
let disposeBrowserWebviewPermissions: (() => void) | null = null;
let runtimeConfig: DesktopRuntimeConfig | null = null;
let memoryServiceControl: { baseUrl: string; token: string } | null = null;
let memoryServiceRestart: Promise<DesktopMemoryServiceRestartResult> | null = null;
let packagedRendererServer: PackagedRendererStaticServer | null = null;
let packagedRendererBaseUrl: string | null = null;
let windowsDataLayout: WindowsDataLayout | null = null;
let updateWindowSession: UpdateWindowSession | null = null;
const rendererReadyWebContentsIds = new Set<number>();
const rendererReadyWaiters = new Map<number, (verified: boolean) => void>();
const rendererRecoveries = new Map<number, ReturnType<typeof attachRendererRecovery>>();
let queuedPetWindowClose: ReturnType<typeof setTimeout> | null = null;
let petWindowCloseActivateSuppressionTimer: ReturnType<typeof setTimeout> | null = null;
let latestPetWindowLayout: PetWindowLayout | null = null;
let petMascotScreenAnchor: { x: number; y: number } | null = null;
let latestPetWindowBounds: Rectangle | null = null;
let isPetWindowReadyToShow = false;
let activePetWindowDrag: ActivePetWindowDrag | null = null;
let cancelPendingPetModeAfterFullScreenExit: (() => void) | null = null;
let pendingMainWindowAction: PendingMainWindowAction | null = null;
let nextMainWindowActionId = 0;
let isReplayingMainWindowAction = false;
let isQuitting = false;
let isQuitCleanupInProgress = false;
let isQuitCleanupComplete = false;
let stopMemoryServiceForCurrentQuit = false;
let quitCleanupForceExitTimer: ReturnType<typeof setTimeout> | null = null;
let areIpcHandlersRegistered = false;
let lockScreenRemote: LockScreenRemoteController | undefined;
let isBootReady = false;
let bootStage = "pending";
let bootStartedAt = 0;
let isStartupFailureReported = false;
let analyticsClientId: string | null = null;
let analyticsAppEnv: "dev" | "prod" | null = null;
let analyticsAppEdition: "cn" | "intl" | null = null;
let requiredUpdateBackgroundFirstCheckTimer: ReturnType<typeof setTimeout> | null = null;
let requiredUpdateBackgroundCheckTimer: ReturnType<typeof setTimeout> | null = null;
let isRequiredUpdateBackgroundCheckRunning = false;
let preparedManagedBackgroundUpdateVersion: string | null = null;
let localTestProfile: LocalTestProfile | null = null;
let updateInstallForceExitTimer: ReturnType<typeof setTimeout> | null = null;
let isManagedUpdateInstallerRunning = false;
let shouldSuppressActivateAfterPetWindowClose = false;
const programmaticPetWindowCloses = new WeakSet<BrowserWindow>();

type MainWindowUserAction = "close" | "minimize";
type MainWindowActionResolution = "close" | "hide" | "minimize" | "pet" | "quit";
type ElectronMediaAccessStatus = "not-determined" | "granted" | "denied" | "restricted" | "unknown";
const PET_WINDOW_DRAG_FRAME_MS = 1000 / 60;
const PET_WINDOW_CLOSE_ACTIVATE_SUPPRESSION_MS = 500;
const PET_FULLSCREEN_EXIT_CHECK_MS = 50;
const PET_FULLSCREEN_EXIT_TIMEOUT_MS = 2500;
loadCloudServiceEnv({
  manifestPath: app.isPackaged ? join(import.meta.dirname, "desktop-edition.json") : undefined,
});
const UPDATE_MANIFEST_BASE_URL = resolveCloudServiceBaseUrl(process.env.MEMMY_CLOUD_SERVICE);
const UPDATE_MANIFEST_PATH = "/api/memmy/desktop/latest";
const DEFAULT_UPDATE_MANIFEST_URL = `${UPDATE_MANIFEST_BASE_URL}${UPDATE_MANIFEST_PATH}`;
const UPDATE_INSTALL_QUIT_DELAY_MS = 300;
const WINDOWS_UPDATE_INSTALL_QUIT_DELAY_MS = 1200;
const UPDATE_INSTALL_FORCE_EXIT_DELAY_MS = 10000;
const WINDOWS_UPDATE_INSTALL_FORCE_EXIT_DELAY_MS = 4000;
const WINDOWS_UPDATE_INSTALL_PROCESS_POLL_MS = 250;
const WINDOWS_PREPARED_UPDATE_RELAUNCH_DELAY_MS = 500;
const APP_QUIT_CLEANUP_FORCE_EXIT_DELAY_MS = 5000;
const WINDOWS_UPDATE_HANDOFF_QUIT_DEADLINE_MS = 120_000;
const APP_QUIT_ANALYTICS_GRACE_MS = 150;
const SINGLE_INSTANCE_LOCK_RETRY_INTERVAL_MS = 500;
const SINGLE_INSTANCE_LOCK_WAIT_DEADLINE_MS = 10000;
const SECOND_INSTANCE_ACTIVATE_DEBOUNCE_MS = 3000;
const MACOS_STALE_REOPEN_QUIT_GRACE_MS = 20000;
const MAIN_WINDOW_ROUTE_TARGET_CHANNEL = "memmy:route-target-request";
const UPDATE_DOWNLOAD_PROGRESS_CHANNEL = "memmy:update-download-progress";
const PREPARED_REQUIRED_UPDATE_FILE = "prepared-required-update.json";
const WINDOWS_UPDATE_PROMPT_LANGUAGE_FILE = "update-prompt-language.txt";
const WINDOWS_APP_USER_MODEL_ID = "cn.memtensor.memmy";
const REQUIRED_UPDATE_BACKGROUND_FIRST_CHECK_DELAY_MS = 60 * 1000;
// Background update check interval: defaults to 5 minutes; can be overridden via the
// MEMMY_UPDATE_CHECK_INTERVAL_MIN env var (set a small value during testing without changing code).
const REQUIRED_UPDATE_BACKGROUND_CHECK_INTERVAL_MS =
  Math.max(1, Number(process.env.MEMMY_UPDATE_CHECK_INTERVAL_MIN) || 5) * 60 * 1000;
// Jitter ratio: the actual interval is randomized within [base, base×(1+ratio)] so that not every
// client hits the server at the exact same moment when a release ships (thundering herd).
const REQUIRED_UPDATE_BACKGROUND_CHECK_JITTER_RATIO = 0.2;
// How long after boot to run the fallback cleanup of the updates directory, avoiding the startup peak.
const UPDATES_PRUNE_STARTUP_DELAY_MS = 10 * 1000;
// Opening/restoring the full window may fire show/focus/activate in quick succession; the
// auto-inject check only needs to run once within a short window.
const AGENT_SOURCE_AUTO_INJECT_TRIGGER_DEBOUNCE_MS = 10 * 1000;

let agentSourceAutoInjectInFlight = false;
let lastAgentSourceAutoInjectTriggeredAt = 0;
const updatePackageDownloadLocks = new Map<string, Promise<void>>();
const updatePackagePreparationLocks = new Map<string, Promise<void>>();

/**
 * Computes one background update check interval with jitter applied.
 *
 * @returns The base interval plus a random offset in [0, base×jitterRatio), in milliseconds.
 */
function resolveRequiredUpdateCheckIntervalMs(): number {
  const jitter = REQUIRED_UPDATE_BACKGROUND_CHECK_INTERVAL_MS * REQUIRED_UPDATE_BACKGROUND_CHECK_JITTER_RATIO * Math.random();
  return REQUIRED_UPDATE_BACKGROUND_CHECK_INTERVAL_MS + jitter;
}

interface ActivePetWindowDrag {
  pointer: PetWindowPointer;
  intervalId: ReturnType<typeof setInterval>;
}

interface PendingMainWindowAction {
  id: string;
  action: MainWindowUserAction;
  targetWindow: BrowserWindow;
}

interface PreparedRequiredUpdate {
  filePath: string;
  preparedAt: string;
  downloadUrl?: string;
  latestVersion?: string;
  showUpdatePrompt?: boolean;
  manualRetryOnly?: boolean;
}

interface BackgroundUpdateInstallOptions {
  quitCurrentApp: boolean;
  openAfterInstall: boolean;
  expectedVersion?: string;
  showUpdatePrompt?: boolean;
}

type WindowsUpdatePromptLanguage = "zh-CN" | "en-US";

interface MemoryDatabaseExportResult {
  canceled: boolean;
  exportPath?: string;
  bytes?: number;
}

/**
 * Successful result of a diagnostics report export.
 *
 * Field meanings:
 * - canceled: always false, indicating the user chose a save path.
 * - exportPath: the absolute path the diagnostics report was finally written to.
 * - bytes: the number of bytes written to the file.
 */
interface DiagnosticsReportExportSuccess {
  canceled: false;
  exportPath: string;
  bytes: number;
}

/**
 * Result of a diagnostics report export.
 *
 * Field meanings:
 * - canceled: true means the user canceled the save; false means the export succeeded.
 * - exportPath: the report path on a successful export.
 * - bytes: the report size on a successful export.
 */
type DiagnosticsReportExportResult = { canceled: true } | DiagnosticsReportExportSuccess;

configureAppIdentity();

/**
 * Starts the loopback renderer server used by packaged builds.
 */
async function startPackagedRendererServerIfNeeded(): Promise<void> {
  if (!app.isPackaged || packagedRendererServer) {
    return;
  }

  const rendererRoot = join(import.meta.dirname, "../renderer");
  packagedRendererServer = await startPackagedRendererStaticServer({ rootDirectory: rendererRoot });
  packagedRendererBaseUrl = packagedRendererServer.baseUrl;
}

/**
 * Stops the packaged renderer static server.
 */
async function stopPackagedRendererServer(): Promise<void> {
  const server = packagedRendererServer;
  packagedRendererServer = null;
  packagedRendererBaseUrl = null;
  await server?.close();
}

/**
 * Boots the main desktop flow.
 * @returns Resolves once the local API, IPC, and main window are all initialized.
 */
async function boot(): Promise<void> {
  try {
    bootStartedAt = Date.now();
    bootStage = "initializing";
    process.env.MEMMY_APP_EDITION = resolveCurrentDesktopEdition();
    initLogger();
    forceLightWindowChrome();
    await writePackagedStartupLog("boot:start");
    if (await installPreparedRequiredUpdateBeforeBoot()) {
      await writePackagedStartupLog("boot:prepared-required-update-started");
      return;
    }

    if (isQuitting) return;
    bootStage = "cli";
    showSplashWindow();
    registerIpcHandlers();
    await installBundledCliIfNeeded();
    if (isQuitting) return;
    setBootStage("renderer-server");
    await startPackagedRendererServerIfNeeded();
    if (isQuitting) {
      await stopPackagedRendererServer();
      return;
    }
    setBootStage("data-migration");
    let windowsMigrationConsistency: WindowsDataMigrationConsistency | undefined;
    if (windowsDataLayout) {
      try {
        windowsMigrationConsistency = await readWindowsDataMigrationConsistency(windowsDataLayout);
      } catch (error) {
        const recovery = await recoverWindowsDataMigrationForStartup(
          windowsDataLayout,
          `migration state could not be read: ${formatStartupError(error)}`
        );
        await writePackagedStartupLog(`boot:data-migration-state-failed-open:${JSON.stringify(recovery)}`);
      }
    }
    if (isQuitting) return;
    setBootStage("runtime-services");
    if (process.platform === 'darwin') pipScreenPermissionGuide = createComputerUsePIPScreenPermissionGuide({
      whenIdle: () => memmyPermissionOnboarding?.whenIdle() ?? Promise.resolve(null),
      guide: readGranted => guideMemmySystemPermission('screenRecording', readGranted),
      isQuitting: () => isQuitting,
      reportError: error => console.warn('[computer-use] Native PiP screen permission guide failed:', error),
    });
    computerUseSurfaceWindows = createComputerUseSurfaceWindows(process.platform, {
      onVisibilityChanged: () => computerUseTrayRecovery.visibilityChanged(
        computerUseSurfaceWindows?.hasHiddenActive() ?? false),
      onScreenRecordingPermissionRequired: request => pipScreenPermissionGuide?.request(request),
    });
    embeddedBrowserHistoryStore = new BrowserHistoryStore(join(app.getPath('userData'), 'in-app-browser-history.json'));
    embeddedBrowserDriver.setHistoryStore(embeddedBrowserHistoryStore);
    browserSidebarBridge = createBrowserSidebarBridge(
      () => mainWindow,
      action => runtimeServices?.sendComputerUseSurfaceAction(action) ?? false,
      embeddedBrowserHistoryStore,
      false,
    );
    const appDatabaseFile = join(app.getPath("userData"), "app.sqlite");
    // Read the existing parent choice live, including after an upgrade or a settings change.
    process.env[BROWSER_NATIVE_ALLOW_ALL_FILE_ENV] = allowAllNativeApps().filePath;
    runtimeServices = await startManagedRuntimeServices({
      // Publish the service handles before waiting so quit can cancel gateway startup.
      // The first window is created only after the gateway can accept tasks.
      deferAgentGatewayStartup: true,
      readPersonalTools: () => localBackend?.getPersonalToolConfigs() ?? [],
      deferBrowserPreparation: process.platform === "win32",
      onMemoryStartup: (state) => {
        if (state.status === "failed" && state.code === "credential_rejected") {
          writeProcessDiagnostic(state.error);
        }
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("memmy:memory-startup", state);
      },
      onStartupStage: (stage, elapsedMs) => {
        setBootStage(`runtime-services:${stage}`);
        void writePackagedStartupLog(`boot:runtime-stage:${JSON.stringify({ stage, elapsedMs })}`);
      },
      ...(process.platform === 'win32' ? { captureComputerUseWindow } : {}),
      onComputerUseSurface: (message, sendAction) => {
        computerUseSurfaceWindows?.update(message, sendAction);
        browserSidebarBridge?.update(message, sendAction);
      },
      onComputerUseSurfaceStop: () => {
        computerUseSurfaceWindows?.closeAll();
        browserSidebarBridge?.clear();
      },
      handleEmbeddedBrowserRequest: async (request, isCurrentChild, emitEvent) => {
        if (request.command === 'externalBrowserState') {
          if (!isCurrentChild()) throw new Error('Browser operation belongs to a finished turn');
          const installation = probeExternalBrowserInstallation();
          const runningBrowsers = await runningExternalBrowsers();
          if (!isCurrentChild()) throw new Error('Browser operation belongs to a finished turn');
          return { installation, runningBrowsers };
        }
        if (request.command === 'recoverExternalBrowser') {
          if (!isCurrentChild()) throw new Error('Browser operation belongs to a finished turn');
          const browser = request.args.browser;
          if (browser !== 'chrome' && browser !== 'edge') throw new Error('Invalid external browser');
          const running = await runningExternalBrowsers();
          if (!isCurrentChild()) throw new Error('Browser operation belongs to a finished turn');
          const installation = probeExternalBrowserInstallation()[browser];
          // Protected browser metadata is optional evidence. macOS can deny it
          // after a clean install even though the extension is enabled. Only
          // explicit negative facts block this user-requested, URL-free wake.
          if (installation.installed === false || installation.enabled === false || !running?.includes(browser)) return 'unavailable';
          const recovery = await wakeExternalBrowser(browser);
          if (!isCurrentChild()) throw new Error('Browser operation belongs to a finished turn');
          return recovery;
        }
        if (request.command === 'setSitePermission') {
          const choice = parseBrowserTaskSitePermission(request.args);
          if (!choice || !Number.isSafeInteger(request.tabId) || !isCurrentChild()
            || embeddedBrowserDriver.uploadOrigin(request.tabId!) !== choice.origin
            || (choice.allow && (browserSiteDecision(choice.origin, 'access') === 'block'
              || browserAllowAllStore()?.siteRuleDecision(choice.origin, 'access') === 'block'))) {
            throw new Error('Browser permission target is no longer current');
          }
          // An Agent choice must never become one of the user's saved site permissions.
          embeddedBrowserDriver.taskSitePermissions.set(request.tabId!, choice.origin, choice.permission,
            choice.allow, isCurrentChild);
          return { status: choice.allow ? 'granted' : 'revoked', origin: choice.origin,
            permission: choice.permission, allowed: choice.allow, lasts: 'task' };
        }
        if (request.command === 'endSitePermissions') {
          embeddedBrowserDriver.taskSitePermissions.end(request.tabId!);
          return { ended: true };
        }
        if (request.command === 'authRequest') {
          if (!mainWindow || mainWindow.isDestroyed() || !Number.isSafeInteger(request.tabId))
            return { status: 'unavailable' };
          const configPath = runtimeServices?.agentGateway.configPath;
          if (!configPath) return { status: 'unavailable' };
          const isAllowed = () => {
            return isCurrentChild() && browserSiteDecision(String(request.args.origin ?? ''), 'access') !== 'block';
          };
          return embeddedBrowserDriver.requestAuth(request.tabId!, request.args,
            auth => showBrowserAuthForm(mainWindow!, auth, isAllowed), isAllowed);
        }
        if (request.command === 'upload') {
          const workspace = runtimeServices?.agentGateway.workspace;
          if (!workspace) throw new Error('Browser upload workspace is unavailable');
          return runApprovedEmbeddedUpload(request, workspace, embeddedBrowserDriver,
            (site, names) => approveBrowserCapabilityOperation('upload', site, names), isCurrentChild);
        }
        if (request.command === 'setDownloadDestination') {
          if (!browserWebviewDownloads || !Number.isSafeInteger(request.tabId))
            throw new Error('Browser download service is unavailable');
          return embeddedBrowserDriver.setDownloadDestination(request.tabId!, request.args,
            (tabId, filePath, destinationId, isCurrent) => browserWebviewDownloads!.setDestination(tabId, filePath, destinationId, isCurrent),
            isCurrentChild);
        }
        if (request.command === 'waitDownloadDestination') {
          if (!browserWebviewDownloads || !Number.isSafeInteger(request.tabId))
            throw new Error('Browser download service is unavailable');
          return browserWebviewDownloads.waitDestination(request.tabId!,
            String(request.args.destinationId ?? ''), isCurrentChild);
        }
        if (['playwrightStart', 'playwrightCdp', 'playwrightEnd'].includes(request.command)) {
          const configPath = runtimeServices?.agentGateway.configPath;
          if (!configPath) throw new Error('Browser page policy is unavailable');
          const approvedOrigin = String(request.args.approvedOrigin ?? '');
          const approvedPage = { origin: approvedOrigin, isCurrentChild, isAllowed: () => {
            return isCurrentChild() && browserSiteDecision(approvedOrigin, 'access') !== 'block';
          } };
          if (request.command === 'playwrightStart' && request.args.uploadPaths !== undefined) {
            const workspace = runtimeServices?.agentGateway.workspace;
            if (!workspace) throw new Error('Browser upload workspace is unavailable');
            return runApprovedEmbeddedUpload({ ...request, command: 'upload',
              args: { ...request.args, paths: request.args.uploadPaths } }, workspace, {
              uploadOrigin: tabId => embeddedBrowserDriver.uploadOrigin(tabId),
              handle: (_uploadRequest, approval) => embeddedBrowserDriver.handle(request, approval, approvedPage, isCurrentChild, emitEvent),
            }, (site, names) => approveBrowserCapabilityOperation('upload', site, names), isCurrentChild);
          }
          return embeddedBrowserDriver.handle(request, undefined, approvedPage, isCurrentChild, emitEvent);
        }
        if (request.command === 'cdpCall' || request.command === 'cdpEvents'
          || request.command === 'cdpWrite') {
          const configPath = runtimeServices?.agentGateway.configPath;
          if (!configPath) throw new Error('Browser CDP policy is unavailable');
          const isAllowed = (site: string) => {
            return browserSiteDecision(site, 'access') !== 'block'
              && browserSiteDecision(site, 'fullCdp') !== 'block';
          };
          const run = request.command === 'cdpWrite'
            ? runApprovedEmbeddedCdpWrite : runApprovedEmbeddedCdpRead;
          return run(request, embeddedBrowserDriver,
            (site, method) => approveBrowserCapabilityOperation(
              request.command === 'cdpWrite' ? 'debug-write' : 'debug', site, [method]),
            isCurrentChild, isAllowed);
        }
        if (request.command !== 'queryHistory') {
          return embeddedBrowserDriver.handle(request, undefined, undefined, isCurrentChild);
        }
        if (!embeddedBrowserHistoryStore) throw new Error('In-app browser history is unavailable');
        return queryInAppBrowserHistory(embeddedBrowserHistoryStore, request, async query => {
          if (browserAllowAllState().effective) return true;
          const chinese = app.getLocale().toLowerCase().startsWith('zh');
          const message = chinese ? '允许 Memmy 读取内置浏览器历史吗？' : 'Allow Memmy to read in-app browser history?';
          const approvalWindow = presentApprovalWindow(message);
          if (!approvalWindow) return false;
          const choice = await showBrowserApproval({
            type: 'question', title: chinese ? '浏览历史访问审批' : 'Browser history access', message,
            detail: chinese
              ? `关键词：${query.keyword}\n时间：${new Date(query.from).toISOString()} 至 ${new Date(query.to).toISOString()}\n最多 ${query.limit} 条。仅本次查询有效。`
              : `Keyword: ${query.keyword}\nTime: ${new Date(query.from).toISOString()} to ${new Date(query.to).toISOString()}\nUp to ${query.limit} entries. This approval applies only to this query.`,
            buttons: chinese ? ['仅本次允许', '阻止'] : ['Allow this query', 'Block'],
            defaultId: 1, cancelId: 1, noLink: true,
          }, approvalWindow);
          return browserAllowAllState().effective || (!approvalWindow.isDestroyed() && choice.response === 0);
        });
      },
      approveBrowserAccess: async (origin, url) => {
        const configPath = runtimeServices?.agentGateway.configPath;
        if (!configPath) return 'deny';
        if (browserAllowAllState().effective) return 'allow-always';
        const store = new BrowserAccessStore(dirname(configPath));
        let policyRules: BrowserUseSiteRule[];
        try { policyRules = new BrowserUseSitePolicyStore(dirname(configPath)).list(); }
        catch { return 'deny'; }
        const policy = browserSiteDecision(url, 'access');
        if (policy === 'block') return 'deny';
        if (policy === 'allow') return 'allow-always';
        const matched = policyRules.some(rule => browserUsePatternMatches(rule.pattern, url));
        const remembered = matched ? null : store.list().find(entry => entry.origin === origin)?.decision;
        if (remembered === 'allow') return 'allow-always';
        if (remembered === 'deny') return 'deny';
        const chinese = app.getLocale().toLowerCase().startsWith('zh');
        const options = { type: 'question' as const, title: chinese ? 'Agent 网站访问权限' : 'Agent website access',
          message: chinese ? `允许 Agent 读取和操作 ${origin} 的网页吗？` : `Allow the Agent to read and interact with pages at ${origin}?`,
          detail: chinese
            ? `允许本次会话：在当前聊天与标签连接有效期间使用。\n始终允许此网站：记住这个网站的网页访问授权。\n允许对所有网站操作：允许内置浏览器和外部浏览器读取和操作网页、上传下载文件及查询内置浏览器历史，可在「网站权限」中关闭。网站设备权限仍单独管理。\n\n当前页面：${url}`
            : `Allow this session: applies while this chat and tab connection remain active.\nAlways allow this site: remembers access to this website.\nAllow operations on all websites: allows page reading and actions, file uploads and downloads, and in-app history across the in-app and external browsers. Turn it off in Website permissions. Website device permissions remain separate.\n\nCurrent page: ${url}`,
          buttons: matched ? (chinese ? ['允许本次会话', '允许对所有网站操作', '阻止'] : ['Allow this session', 'Allow operations on all websites', 'Block'])
            : (chinese ? ['允许本次会话', '始终允许此网站', '允许对所有网站操作', '阻止'] : ['Allow this session', 'Always allow this site', 'Allow operations on all websites', 'Block']),
          defaultId: 0, cancelId: matched ? 2 : 3, noLink: true };
        const approvalWindow = presentApprovalWindow(options.message);
        const choice = await showBrowserApproval(options, approvalWindow);
        if (browserAllowAllState().effective) return 'allow-always';
        if (choice.response === (matched ? 1 : 2)) {
          browserAllowAllStore()!.setEnabled(true);
          publishBrowserAllowAll();
          return 'allow-always';
        }
        let currentRules: BrowserUseSiteRule[];
        try { currentRules = new BrowserUseSitePolicyStore(dirname(configPath)).list(); }
        catch { return 'deny'; }
        if (browserSiteDecision(url, 'access') === 'block') return 'deny';
        const currentlyMatched = currentRules.some(rule => browserUsePatternMatches(rule.pattern, url));
        if (!matched && !currentlyMatched && choice.response === 1) { store.set(origin, 'allow'); return 'allow-always'; }
        if (!matched && currentlyMatched && choice.response === 1) return 'allow-once';
        return choice.response === 0 ? 'allow-once' : 'deny';
      },
      approveBrowserCapability: async ({ capability, origin, names }) =>
        approveBrowserCapabilityOperation(capability, origin, names),
      approveNativeAppAccess: async ({ platform, appId, displayName }) => {
        const decision = nativeAppAccessDecision({
          platform, appId, displayName, hostPlatform: process.platform, allowAll: allowAllNativeApps().isEnabled(),
        });
        if (decision !== 'ask') return decision;
        const chinese = app.getLocale().toLowerCase().startsWith('zh');
        const options = { type: 'question' as const,
          title: chinese ? '应用操控审批' : 'App control approval',
          message: chinese ? `允许 Memmy 操作「${displayName}」吗？` : `Allow Memmy to control “${displayName}”?`,
          detail: chinese ? `应用标识：${appId}\n允许一次只对当前这条消息有效。始终允许会把这个应用放进设置列表，之后不再询问。具体操作以你的任务要求为准。`
            : `App ID: ${appId}\nAllow once applies only to the current message. Always allow adds this app to Settings, and Memmy will not ask again. The actions follow the task you requested.`,
          buttons: chinese ? ['允许一次', '始终允许', '阻止'] : ['Allow once', 'Always allow', 'Block'],
          defaultId: 2, cancelId: 2, noLink: true };
        const approvalWindow = presentApprovalWindow(options.message);
        const choice = approvalWindow
          ? await dialog.showMessageBox(approvalWindow, options) : await dialog.showMessageBox(options);
        return choice.response === 0 ? 'allow-once' : choice.response === 1 ? 'allow-always' : 'deny';
      },
      chooseBrowserDownload: async (name) => {
        const configPath = runtimeServices?.agentGateway.configPath;
        if (!configPath) return null;
        const settings = new BrowserDownloadSettings(dirname(configPath));
        const options = { title: app.getLocale().toLowerCase().startsWith('zh') ? '保存浏览器下载文件' : 'Save browser download',
          defaultPath: join(settings.read().directory ?? app.getPath('downloads'), name) };
        const selected = mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
        if (selected.canceled || !selected.filePath) return null;
        settings.remember(dirname(selected.filePath));
        return selected.filePath;
      },
      ...(process.platform === 'darwin' ? {
        captureScreen: createDesktopScreenCapture({
          getDisplays: () => screen.getAllDisplays(),
          getPrimaryDisplay: () => screen.getPrimaryDisplay(),
          capture: async (displayId, signal) => {
            const binary = await resolveComputerUseBinary(app.isPackaged, process.resourcesPath, process.env.MEMMY_DEV_COMPUTER_USE_BINARY);
            return captureMemmyScreen(binary, displayId, signal, {
              run: runHelperCommand,
            });
          },
          guide: async () => { await guideMemmySystemPermission('screenRecording'); },
        }),
        computerUseOnboarding: (memmyPermissionOnboarding = createComputerUseOnboarding({
        target: () => {
          if (!isComputerUsePermissionPanelFocused() && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized() || !mainWindow.isFocused())) return null;
          try {
            const plist = join(dirname(dirname(app.getPath('exe'))), 'Info.plist');
            const appId = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', plist], { encoding: 'utf8', timeout: 2000 }).trim();
            return { app: appId, pid: process.pid };
          } catch { return null; }
        },
        showPanel: (state, act) => {
          if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Memmy window unavailable');
          return showComputerUsePermissionPanel(mainWindow, state, act);
        },
        openSettings: url => shell.openExternal(url),
        permissionGuideStarted: () => {
          const token = macPermissionRestartIntent.begin();
          return approved => macPermissionRestartIntent.finish(token, approved);
        },
        copyPath: value => clipboard.writeText(value),
        reportError: error => console.warn('[computer-use] Permission guide failed:', error),
      })),
      } : {}),
      appPath: app.getAppPath(),
      appDatabaseFile,
      resourcesPath: process.resourcesPath,
      logDirectory: app.getPath("logs"),
      logLevel: getCurrentLogLevel(),
      beforeStartServices: async ({ databasePath, configPath }) => {
        const syncOptions = {
          databasePath,
          memmyConfigPath: configPath,
          accountChannel: resolveCurrentDesktopAccountChannel()
        };
        try {
          await syncRuntimeConfigForStartup({
            ...syncOptions,
            ...(windowsMigrationConsistency ? { migrationConsistency: windowsMigrationConsistency } : {})
          });
        } catch (error) {
          if (!windowsDataLayout || !isWindowsDataMigrationConsistencyError(error)) throw error;
          const recovery = await recoverWindowsDataMigrationForStartup(
            windowsDataLayout,
            formatStartupError(error)
          );
          windowsMigrationConsistency = undefined;
          await writePackagedStartupLog(`boot:data-migration-consistency-failed-open:${JSON.stringify(recovery)}`);
          await syncRuntimeConfigForStartup(syncOptions);
        }
      },
      runtimeEntries: app.isPackaged
        ? undefined
        : resolveDevelopmentRuntimeEntryPaths(import.meta.dirname),
      runtimeExecutable: app.isPackaged
        ? undefined
        : resolveDevelopmentRuntimeExecutable(),
      offlineMemoryRuntimeDirectory: app.isPackaged
        ? join(process.resourcesPath, "memory-runtime")
        : undefined
    });
    if (isQuitting) {
      await runtimeServices.close({ stopMemory: stopMemoryServiceForCurrentQuit });
      runtimeServices = null;
      return;
    }
    const embeddedBrowserSession = session.fromPartition('persist:memmy-browser');
    const browserDataDirectory = dirname(runtimeServices.agentGateway.configPath);
    browserWebviewDownloads = new BrowserWebviewDownloads(embeddedBrowserSession, browserDataDirectory);
    disposeBrowserWebviewPermissions = attachBrowserWebviewPermissions(embeddedBrowserSession, browserDataDirectory,
      embeddedBrowserDriver.taskSitePermissions);
    setBootStage("local-api");
    void writePackagedStartupLog(`boot:stage:${JSON.stringify({ stage: bootStage, elapsedMs: Date.now() - bootStartedAt })}`);
    runtimeConfig = await startLocalApi(runtimeServices);
    if (isQuitting) {
      await localBackend?.close();
      localBackend = null;
      return;
    }
    // The local API writes its current MCP bridge URL/token before the Agent reads config.
    const gatewayStartupIssue = await runtimeServices.startAgentGateway();
    if (isQuitting) return;
    if (gatewayStartupIssue && runtimeConfig.agentGateway) {
      runtimeConfig.agentGateway.startupIssue = gatewayStartupIssue;
    }
    if (!gatewayStartupIssue && runtimeServices.isAgentGatewayExternal()) {
      setBootStage("runtime-services:external-mcp");
      void writePackagedStartupLog(`boot:stage:${JSON.stringify({ stage: bootStage, elapsedMs: Date.now() - bootStartedAt })}`);
      const gatewayAdmin = createHttpMemmyAgentAdminClient({
        baseUrl: runtimeServices.agentGateway.baseUrl,
        bootstrapSecret: runtimeServices.agentGateway.bootstrapSecret
      });
      if (!await waitForExternalAgentMcpConfig({
        reload: () => gatewayAdmin.reloadMcpConfig(),
        isCanceled: () => isQuitting
      }) || isQuitting) return;
    }
    setBootStage("renderer");
    void writePackagedStartupLog(`boot:stage:${JSON.stringify({ stage: bootStage, elapsedMs: Date.now() - bootStartedAt })}`);
    const initialWindow = createInitialWindow();
    watchStartupRenderer(initialWindow);
    if (process.platform === "win32" && runtimeServices) {
      startWindowsBrowserPreparationAfterFirstWindow(initialWindow, runtimeServices);
    }
    isBootReady = true;
    triggerAgentSourceAutoInject("boot");
    if (process.platform === "darwin") {
      syncMenuBarTray(resolveMenuBarIconEnabled());
    }
    setDevelopmentDockIcon();
    const rendererVerified = !windowsDataLayout || await waitForInitialRendererVerification(initialWindow);
    if (isQuitting || isStartupFailureReported) return;
    await writePackagedStartupLog(rendererVerified ? "boot:ready" : "boot:ready-data-migration-verification-deferred");
    if (windowsDataLayout && rendererVerified) {
      await recordWindowsDataLayoutAfterBoot(
        windowsDataLayout,
        resolveDesktopAppVersion()
      ).catch(async (error: unknown) => {
        console.warn("Windows data layout record deferred:", error);
        await writePackagedStartupLog(`boot:data-layout-record-deferred\n${formatStartupError(error)}`);
      });
      await advanceWindowsDataMigrationAfterBoot(
        windowsDataLayout,
        [join(homedir(), ".memmy")]
      ).catch(async (error: unknown) => {
        console.warn("Windows data migration cleanup deferred:", error);
        await writePackagedStartupLog(`boot:data-migration-cleanup-deferred\n${formatStartupError(error)}`);
      });
    }
    startRequiredUpdateBackgroundChecks();
    // Fallback cleanup of leftover packages in the updates directory: deferred and async, to avoid
    // the startup peak and not block the window from showing.
    setTimeout(() => {
      void pruneUpdatesDirectory();
      void pruneWindowsLegacyUpdateCaches();
    }, UPDATES_PRUNE_STARTUP_DELAY_MS);
  } catch (error) {
    // Report first; before-quit owns runtime cleanup and its force-exit deadline.
    await handleStartupFailure(error);
  }
}

/**
 * Configures the app name and user data directory.
 * @returns Nothing.
 */
function configureAppIdentity(): void {
  localTestProfile = prepareLocalTestProfile({
    requestedRoot: process.env.MEMMY_TEST_PROFILE_ROOT,
    manifest: readCurrentDesktopEditionManifest(),
    platform: process.platform,
    isPackaged: app.isPackaged,
    env: process.env,
    signedTeamIdentifier: process.env.MEMMY_TEST_PROFILE_ROOT && process.env.MEMMY_ENABLE_SIGNED_TEST_PROFILE === '1'
      ? readExecutableSigningTeamIdentifier(app.getPath('exe')) : null,
  });
  app.setName("Memmy");
  if (localTestProfile) {
    applyLocalTestProfileEnvironment(localTestProfile, process.env);
    app.setPath('home', localTestProfile.home);
    app.setPath('appData', localTestProfile.appData);
  }
  const edition = resolveCurrentDesktopEdition();
  windowsDataLayout = resolveWindowsDataLayout({
    platform: process.platform,
    isPackaged: app.isPackaged,
    isWindowsStore: Boolean((process as NodeJS.Process & { windowsStore?: boolean }).windowsStore),
    executablePath: process.execPath,
    appDataPath: app.getPath("appData"),
    localAppDataPath: process.env.LOCALAPPDATA?.trim() ?? "",
    homeDirectory: homedir()
  });
  if (windowsDataLayout) {
    try { assertWindowsRuntimeOwnership(windowsDataLayout.runtimeHomePath); }
    catch (error) {
      dialog.showErrorBox("Memmy 数据目录 / Data directory", error instanceof Error ? error.message : String(error));
      app.exit(1);
      throw error;
    }
  }
  // 开发态并排跑两个实例（例如一个账号当发起方、另一个当执行方）时，各自的 userData 必须分开：
  // Electron 的单实例锁挂在 userData 上，共用一个目录的话第二个进程只会把第一个窗口拉到前台。
  // 只认开发态的这个开关，打包后的应用仍然用固定的数据目录。
  const devProfile = app.isPackaged ? null : process.env.MEMMY_DEV_PROFILE_DIR?.trim() || null;
  const userDataPath = devProfile
    ? join(devProfile, "userData")
    : windowsDataLayout?.userDataPath ?? resolveDesktopUserDataPath(edition);
  const memmyHome = windowsDataLayout?.runtimeHomePath ?? resolveDesktopRuntimeHomePath(edition);
  if (process.platform === "win32") {
    app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
  }
  app.setPath("userData", userDataPath);
  if (devProfile) {
    // 会话、日志、临时目录一并放进这个 profile：两个实例互不干扰。
    app.setPath("sessionData", join(devProfile, "sessionData"));
    app.setPath("logs", join(devProfile, "logs"));
    app.setPath("temp", join(devProfile, "temp"));
    app.setPath("crashDumps", join(devProfile, "crashDumps"));
  }
  if (localTestProfile) {
    if (resolve(userDataPath) !== localTestProfile.userData || resolve(memmyHome) !== localTestProfile.runtimeHome) {
      throw new Error('Isolated test profile path validation failed');
    }
    app.setPath('sessionData', localTestProfile.sessionData);
    app.setPath('logs', localTestProfile.logs);
    app.setPath('temp', localTestProfile.temp);
    app.setPath('crashDumps', localTestProfile.crashDumps);
    app.setPath('downloads', localTestProfile.downloads);
    app.setPath('documents', localTestProfile.documents);
  }
  if (app.isPackaged) {
    process.env.MEMMY_HOME = memmyHome;
    process.env.MEMMY_CONFIG = join(memmyHome, "config.yaml");
    if (process.platform === "win32") {
      const memoryDatabasePath = join(memmyHome, "memory-service", "memory.sqlite");
      process.env.MEMMY_MEMORY_DB = memoryDatabasePath;
      process.env.MEMORY_SERVICE_DB = memoryDatabasePath;
    }
  } else {
    process.env.MEMMY_HOME ??= memmyHome;
    process.env.MEMMY_CONFIG ??= join(memmyHome, "config.yaml");
  }
}

function resolveDesktopUserDataPath(edition: DesktopEdition): string {
  return join(app.getPath("appData"), desktopUserDataDirectoryName(edition));
}

function resolveDesktopRuntimeHomePath(edition: DesktopEdition): string {
  return join(homedir(), desktopRuntimeHomeDirectoryName(edition));
}

/**
 * Reads the edition identity written at packaging time.
 * @returns The desktop package edition identity.
 */
function resolveCurrentDesktopEdition(): DesktopEdition {
  return resolveDesktopEdition(readCurrentDesktopEditionManifest(), process.env.MEMMY_ACCOUNT_CHANNEL);
}

function resolveCurrentDesktopAccountChannel(): AccountChannel {
  return resolveCurrentDesktopEdition() === "intl" ? "email" : "phone";
}

/**
 * Reads the signing identity written at packaging time.
 * @returns The desktop package signing identity.
 */
function resolveCurrentDesktopPackageSigning(): DesktopPackageSigning {
  return resolveDesktopPackageSigning(readCurrentDesktopEditionManifest(), process.env.MEMMY_PACKAGE_SIGNING);
}

function resolveCurrentDesktopPlatformType(): string {
  return `${process.platform}-${process.arch}-${resolveCurrentDesktopEdition()}-${resolveCurrentDesktopPackageSigning()}`;
}

function readCurrentDesktopEditionManifest(): string | null {
  const manifestPath = join(import.meta.dirname, "desktop-edition.json");
  return existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
}

/**
 * Installs the bundled CLI into the user's PATH.
 *
 * On macOS the command is a small script, not a symlink to the running bundle. Opening Memmy from
 * the disk image still installs it: the script uses that copy while the image is mounted, then
 * `/Applications` after the person drags Memmy there. A symlink would become "command not found"
 * as soon as the image is ejected.
 *
 * @returns Resolves once installation completes.
 */
async function installBundledCliIfNeeded(): Promise<void> {
  if (!app.isPackaged || localTestProfile) {
    return;
  }
  if (process.platform === "darwin") {
    await installPackagedMacCliLaunchers();
    return;
  }
  if (resolveCliInstallStrategy(
    process.platform,
    app.isPackaged,
    Boolean((process as NodeJS.Process & { windowsStore?: boolean }).windowsStore)
  ) === "packaged-windows") {
    await installPackagedWindowsCliOnBoot();
    return;
  }

  const bundlePath = resolveCurrentAppBundlePath();
  const decision = bundledCliInstallDecision(bundlePath);
  if (decision !== "install") {
    await writePackagedStartupLog(`boot:cli-skipped:${decision}:${bundlePath}`);
    return;
  }

  const cliDirectory = join(process.resourcesPath, "cli");
  const commands = [
    ["memmy-memory", join(cliDirectory, "memmy-memory")],
    ["memmy", join(cliDirectory, "memmy")],
    ["memmy-project", join(cliDirectory, "memmy-project")]
  ] as const;
  const installed: string[] = [];
  const skipped: string[] = [];

  try {
    const binDirectory = await resolveCliInstallDirectory();
    await mkdir(binDirectory, { recursive: true });
    for (const [name, source] of commands) {
      try {
        await access(source);
        const userLink = await installSymlink(source, join(binDirectory, name));
        const systemLink = await installSystemBinSymlink(source, name);
        installed.push(`${name}:${userLink}${systemLink === "skipped" ? "" : `+${systemLink}`}`);
      } catch (error) {
        skipped.push(`${name}:${formatStartupError(error)}`);
      }
    }
    await ensureUserPathIncludes(binDirectory);
    await writePackagedStartupLog(`boot:cli-installed:${installed.join(",") || "none"};skipped:${skipped.join("|") || "none"}`);
  } catch (error) {
    console.warn("Memmy CLI auto-install skipped:", error);
    await writePackagedStartupLog(`boot:cli-failed\n${formatStartupError(error)}`);
  }
}

async function installPackagedWindowsCliOnBoot(): Promise<void> {
  try {
    const result = await installPackagedWindowsCliTools(process.resourcesPath);
    await writePackagedStartupLog(`boot:cli-installed:windows:${result.binDirectory};pathUpdated:${result.pathUpdated}`);
  } catch (error) {
    console.warn("Memmy CLI auto-install skipped:", error);
    await writePackagedStartupLog(`boot:cli-failed:windows\n${formatStartupError(error)}`);
  }
}

async function installPackagedMacCliLaunchers(): Promise<void> {
  const bundlePath = resolveCurrentAppBundlePath();
  const decision = bundledCliInstallDecision(bundlePath);
  try {
    const outcome = await installPackagedMacCliCommands([...PACKAGED_MAC_CLI_COMMANDS], bundlePath);
    let profiles = "unchanged";
    try {
      const profilePaths = await ensureDirectoryOnUserPath(
        outcome.binDirectory,
        "# Memmy CLI PATH",
        'export PATH="$HOME/.local/bin:$PATH"'
      );
      profiles = profilePaths.join(",") || "unchanged";
    } catch (error) {
      profiles = `failed:${formatStartupError(error)}`;
    }
    const installed = outcome.installed.map((entry) => entry.name).join(",") || "none";
    await writePackagedStartupLog(`boot:cli-installed:${decision}:${bundlePath}:${installed};skipped:${outcome.skipped.join("|") || "none"};profiles:${profiles}`);
  } catch (error) {
    console.warn("Memmy CLI auto-install skipped:", error);
    await writePackagedStartupLog(`boot:cli-failed:${decision}:${bundlePath}\n${formatStartupError(error)}`);
  }
}

/**
 * Installs Mac CLI commands as scripts under ~/.local/bin.
 *
 * The script looks up Memmy.app when it runs. A symlink to the copy that is open now would break
 * after the person ejects the disk image, or after macOS deletes a translocated copy, and zsh then
 * reports "command not found".
 */
async function installPackagedMacCliCommands(
  names: readonly string[],
  bundlePath = resolveCurrentAppBundlePath()
): Promise<CliInstallResult & { skipped: string[] }> {
  const appPaths = memmyCliAppCandidates(bundlePath, homedir());
  const binDirectory = join(homedir(), ".local", "bin");
  await mkdir(binDirectory, { recursive: true });
  const installed: CliInstallResult["installed"] = [];
  const skipped: string[] = [];

  for (const name of names) {
    try {
      const target = join(binDirectory, name);
      const wrote = await writeUserCliLauncher(target, renderMemmyCliLauncher(name, appPaths));
      if (wrote === "installed") {
        const source = target;
        await installSystemBinSymlink(source, name);
        await installBinDirectorySymlink(HOMEBREW_CLI_BIN_DIRECTORY, source, name);
      }
      installed.push({ name, source: target, target });
    } catch (error) {
      skipped.push(`${name}:${formatStartupError(error)}`);
    }
  }

  if (installed.length === 0 && skipped.length > 0) {
    throw new Error(skipped.join("\n"));
  }

  return {
    ok: true,
    binDirectory,
    installed,
    pathUpdated: false,
    profilePaths: [],
    skipped
  };
}

async function writeUserCliLauncher(target: string, contents: string): Promise<"installed" | "kept-file"> {
  try {
    const current = await lstat(target);
    if (!current.isSymbolicLink()) {
      if (!current.isFile()) return "kept-file";
      const text = await readFile(target, "utf8");
      if (!text.includes(MEMMY_CLI_LAUNCHER_MARKER)) return "kept-file";
    }
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }

  const temporary = join(dirname(target), `.${basename(target)}.${process.pid}.tmp`);
  try {
    await writeFile(temporary, contents, { mode: 0o755 });
    await chmod(temporary, 0o755);
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  return "installed";
}

async function installCliTools(): Promise<CliInstallResult> {
  if (resolveCliInstallStrategy(
    process.platform,
    app.isPackaged,
    Boolean((process as NodeJS.Process & { windowsStore?: boolean }).windowsStore)
  ) === "packaged-windows") {
    return installPackagedWindowsCliTools(process.resourcesPath);
  }

  if (app.isPackaged && process.platform === "darwin") {
    const outcome = await installPackagedMacCliCommands([...PACKAGED_MAC_CLI_COMMANDS]);
    const { skipped, ...result } = outcome;
    if (skipped.length > 0) {
      throw new Error(skipped.join("\n"));
    }
    const profilePaths = await ensureDirectoryOnUserPath(
      result.binDirectory,
      "# Memmy CLI PATH",
      'export PATH="$HOME/.local/bin:$PATH"'
    );
    return {
      ...result,
      pathUpdated: profilePaths.length > 0,
      profilePaths
    };
  }

  const binDirectory = join(homedir(), ".local", "bin");
  const entries = resolveCliToolEntries();
  await mkdir(binDirectory, { recursive: true });

  const installed: CliInstallResult["installed"] = [];
  for (const entry of entries) {
    await access(entry.source, fsConstants.R_OK);
    await chmod(entry.source, 0o755).catch(() => undefined);

    const target = join(binDirectory, entry.name);
    await replaceCliSymlink(entry.source, target);
    installed.push({ ...entry, target });
  }

  const profilePaths = await ensureDirectoryOnUserPath(binDirectory, "# Memmy CLI PATH", 'export PATH="$HOME/.local/bin:$PATH"');
  return {
    ok: true,
    binDirectory,
    installed,
    pathUpdated: profilePaths.length > 0,
    profilePaths
  };
}

function resolveCliToolEntries(): Array<{ name: string; source: string }> {
  if (app.isPackaged) {
    const cliDirectory = join(process.resourcesPath, "cli");
    return [
      { name: "memmy-memory", source: join(cliDirectory, "memmy-memory") },
      { name: "memmy-project", source: join(cliDirectory, "memmy-project") }
    ];
  }

  const rootDirectory = resolveDevelopmentRoot();
  const memoryCli = join(rootDirectory, "Memory", "dist", "src", "cli", "index.js");
  const projectCli = join(rootDirectory, "App", "backend", "dist", "src", "cli", "memmy-project.js");
  return [
    { name: "memmy-memory", source: memoryCli },
    { name: "memmy-project", source: projectCli }
  ];
}

function resolveDevelopmentRoot(): string {
  const candidates = [
    process.cwd(),
    resolve(process.cwd(), "../../.."),
    app.getAppPath(),
    resolve(app.getAppPath(), "../../.."),
    resolve(app.getAppPath(), "../../../.."),
    resolve(app.getAppPath(), "../../../../..")
  ];

  for (const candidate of candidates) {
    if (existsSync(join(candidate, "Memory", "dist", "src", "cli", "index.js"))) {
      return candidate;
    }
  }

  return resolve(process.cwd(), "../../..");
}

async function replaceCliSymlink(source: string, target: string): Promise<void> {
  try {
    const current = await lstat(target);
    if (!current.isSymbolicLink()) {
      throw new Error(`${target} already exists and is not a symlink`);
    }
    await unlink(target);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }

  await symlink(source, target);
}

/**
 * Determines whether the current packaged app is already installed under /Applications.
 *
 * @returns True when it is installed.
 */
function isInstalledApplicationsApp(): boolean {
  return resolveCurrentAppBundlePath().startsWith("/Applications/");
}

/**
 * Path of the currently running macOS `.app` bundle.
 *
 * @returns The current app bundle path.
 */
function resolveCurrentAppBundlePath(): string {
  return dirname(dirname(dirname(process.execPath)));
}

/**
 * Resolves the CLI install directory.
 *
 * Defaults to the user-level ~/.local/bin to avoid touching system directory permissions.
 *
 * @returns The CLI install directory.
 */
async function resolveCliInstallDirectory(): Promise<string> {
  return join(homedir(), ".local", "bin");
}

/**
 * Creates or refreshes a CLI symlink.
 *
 * @param source The bundled CLI launcher.
 * @param target The command path under the user's PATH.
 * @returns Resolves once done.
 */
async function installSymlink(source: string, target: string): Promise<"installed" | "kept-file"> {
  try {
    const stat = await lstat(target);
    if (!stat.isSymbolicLink()) {
      return "kept-file";
    }
    await unlink(target);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }

  await symlink(source, target);
  return "installed";
}

async function ensureUserPathIncludes(binDirectory: string): Promise<void> {
  if (binDirectory !== join(homedir(), ".local", "bin")) {
    return;
  }

  const marker = "# Memmy CLI PATH";
  const line = 'export PATH="$HOME/.local/bin:$PATH"';
  await Promise.all(USER_CLI_SHELL_PROFILES.map((name) => (
    ensureShellProfileIncludesPath(join(homedir(), name), marker, line)
  )));
}

/**
 * Links one command into /usr/local/bin when that directory is writable. It is already on the
 * PATH of a Dock-launched app, which never reads ~/.zshrc.
 */
async function installSystemBinSymlink(source: string, name: string): Promise<"installed" | "kept-file" | "skipped"> {
  return installBinDirectorySymlink(SYSTEM_CLI_BIN_DIRECTORY, source, name);
}

/** Links one command into a directory that is already on PATH, when that directory is writable. */
async function installBinDirectorySymlink(
  directory: string,
  source: string,
  name: string
): Promise<"installed" | "kept-file" | "skipped"> {
  try {
    await access(directory, fsConstants.W_OK);
  } catch {
    return "skipped";
  }
  return installSymlink(source, join(directory, name));
}

async function ensureDirectoryOnUserPath(binDirectory: string, marker: string, line: string): Promise<string[]> {
  if (binDirectory !== join(homedir(), ".local", "bin")) {
    return [];
  }

  const profilePaths = USER_CLI_SHELL_PROFILES.map((name) => join(homedir(), name));
  const results = await Promise.all(profilePaths.map(async (profilePath) => ({
    profilePath,
    changed: await ensureShellProfileIncludesPath(profilePath, marker, line)
  })));
  return results.filter((result) => result.changed).map((result) => result.profilePath);
}

/**
 * Ensures the shell profile includes the Memmy CLI PATH.
 *
 * @param profilePath The shell profile path.
 * @param marker The Memmy CLI PATH marker.
 * @param line The PATH export statement.
 * @returns Resolves once done.
 */
async function ensureShellProfileIncludesPath(profilePath: string, marker: string, line: string): Promise<boolean> {
  let content = "";

  try {
    content = await readFile(profilePath, "utf8");
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }

  if (content.includes(marker) || content.includes(line)) {
    return false;
  }

  await appendFile(profilePath, `${content.endsWith("\n") || content.length === 0 ? "" : "\n"}\n${marker}\n${line}\n`, "utf8");
  return true;
}

/**
 * Determines whether a Node file error means the path does not exist.
 *
 * @param error The caught error.
 * @returns True when it is ENOENT.
 */
function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function startupLogPath(): string {
  return join(app.getPath("userData"), "startup.log");
}

async function writePackagedStartupLog(message: string): Promise<void> {
  if (!app.isPackaged) {
    return;
  }

  try {
    const logPath = startupLogPath();
    await mkdir(dirname(logPath), { recursive: true });
    await appendFile(logPath, `[${new Date().toISOString()}] ${message}\n`, "utf8");
  } catch {
    // Startup diagnostics must never block the app from opening.
  }
}

function formatStartupError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
}

function showPackagedStartupError(error: unknown): void {
  if (!app.isPackaged) {
    return;
  }

  const message = formatStartupError(error);
  const truncatedMessage = message.length > 4000 ? `${message.slice(0, 4000)}\n...` : message;
  dialog.showErrorBox(
    "Memmy 启动失败",
    `${truncatedMessage}\n\n启动日志：${startupLogPath()}`
  );
}

/**
 * Starts the local API backend.
 * @returns The runtime config the main process stores and exposes to the renderer.
 */
async function startLocalApi(services: ManagedRuntimeServices | null): Promise<DesktopRuntimeConfig> {
  const databasePath = join(app.getPath("userData"), "app.sqlite");
  let memoryControl: { baseUrl: string; token: string };
  if (services) {
    process.env.MEMMY_CONFIG ??= services.memory.configPath;
    process.env.MEMMY_MEMORY_LAYER_URL = services.memory.baseUrl;
    process.env.MEMMY_MEMORY_LAYER_TOKEN = services.memory.token;
    process.env.MEMMY_MEMORY_DB_PATH = services.memory.databasePath;
    memoryControl = {
      baseUrl: services.memory.baseUrl,
      token: services.memory.token
    };
  } else {
    const memoryRuntime = await preparePackagedRuntimeConfig({
      ensureDirectories: false,
      fillMissingAgentSecret: false,
      secretFactory: () => "",
      writeConfig: false
    });
    process.env.MEMMY_CONFIG ??= memoryRuntime.configPath;
    process.env.MEMMY_MEMORY_LAYER_URL ??= memoryRuntime.memoryBaseUrl;
    process.env.MEMMY_MEMORY_LAYER_TOKEN ??= memoryRuntime.memoryToken;
    process.env.MEMMY_MEMORY_DB_PATH ??= memoryRuntime.memoryDatabasePath;
    memoryControl = {
      baseUrl: memoryRuntime.memoryBaseUrl,
      token: memoryRuntime.memoryToken
    };
  }
  memoryServiceControl = memoryControl;
  const desktopInstallFingerprint = app.isPackaged ? await resolveDesktopInstallFingerprint() : undefined;
  const desktopVersion = resolveDesktopAppVersion();
  // A long outage can produce many retries. Record each interruption kind once per launch.
  const reportedMemoryReads = new Set<string>();
  localBackend = await createLocalBackend({
    desktopVersion: desktopVersion === process.versions.electron ? undefined : desktopVersion,
    // databasePath: the desktop-side local SQLite database path.
    databasePath,
    // bootstrapScenario: overrides the first-launch state during development/debugging.
    bootstrapScenario: getBootstrapScenario(),
    desktopInstallFingerprint,
    accountChannel: resolveCurrentDesktopAccountChannel(),
    memmyAgentAdminClient: services
      ? createHttpMemmyAgentAdminClient({
          baseUrl: services.agentGateway.baseUrl,
          bootstrapSecret: services.agentGateway.bootstrapSecret
        })
      : undefined,
    memmyConfigPath: process.env.MEMMY_CONFIG,
    bundledPluginDirectory: process.env.MEMMY_BUNDLED_PLUGINS_DIR
      ?? (app.isPackaged ? join(process.resourcesPath, "bundled-plugins") : undefined),
    memoryBaseUrl: memoryControl.baseUrl,
    memoryReady: services?.memory.ready,
    onSkillPageTiming: writeSkillPageTiming,
    onMemoryReadInterrupted(event) {
      const key = `${event.operation}:${event.reason}`;
      if (reportedMemoryReads.has(key)) return;
      reportedMemoryReads.add(key);
      void writePackagedStartupLog(`boot:memory-read:${JSON.stringify(event)}`);
    },
    agentGatewayReady: services?.agentGatewayReady,
    personalToolsChanged: () => services?.syncPersonalTools() ?? Promise.resolve(),
    skipAgentMcpReload: Boolean(services),
    runtimeConfigPath: process.env.MEMMY_HOME ? join(process.env.MEMMY_HOME, "runtime.json") : undefined
  });
  const agentGateway: NonNullable<DesktopRuntimeConfig["agentGateway"]> =
    services?.agentGateway ?? await resolveAgentGatewayRuntimeConfig();
  const agentGatewayConfig: NonNullable<DesktopRuntimeConfig["agentGateway"]> = {
    baseUrl: agentGateway.baseUrl
  };
  if (agentGateway.bootstrapSecret) {
    agentGatewayConfig.bootstrapSecret = agentGateway.bootstrapSecret;
  }
  if (agentGateway.startupIssue) {
    agentGatewayConfig.startupIssue = agentGateway.startupIssue;
  }

  return {
    ...localBackend.runtimeConfig,
    memory: {
      baseUrl: memoryControl.baseUrl
    },
    agentGateway: agentGatewayConfig
  };
}

async function restartMemoryService(): Promise<DesktopMemoryServiceRestartResult> {
  if (memoryServiceRestart) {
    return memoryServiceRestart;
  }

  const control = memoryServiceControl;
  if (!control) {
    throw new Error("Memory service runtime is not ready");
  }

  const operation = (async (): Promise<DesktopMemoryServiceRestartResult> => {
    if (runtimeServices) {
      await runtimeServices.restartMemory();
    } else {
      await restartExternalMemoryService(control);
    }
    return {
      ok: true,
      baseUrl: control.baseUrl
    };
  })();
  memoryServiceRestart = operation;
  try {
    return await operation;
  } finally {
    if (memoryServiceRestart === operation) {
      memoryServiceRestart = null;
    }
  }
}

function resolveShowItemInFolderPath(filePath: string): string | null {
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  const target = isAbsolute(trimmed)
    ? resolve(trimmed)
    : (() => {
        const [rootName, ...relativeParts] = trimmed.split(/[\\/]+/).filter(Boolean);
        const root = rootName === "文稿" || rootName === "Documents"
          ? app.getPath("documents")
          : rootName === "下载" || rootName === "Downloads"
            ? app.getPath("downloads")
            : rootName === "桌面" || rootName === "Desktop"
              ? app.getPath("desktop")
              : join(homedir(), rootName ?? "");
        return join(root, ...relativeParts);
      })();

  let existingTarget = target;
  while (!existsSync(existingTarget)) {
    const parent = dirname(existingTarget);
    if (parent === existingTarget) return null;
    existingTarget = parent;
  }
  return existingTarget;
}

/**
 * Registers the IPC handlers the renderer uses to read the runtime config.
 * @returns Nothing.
 */
async function guideMemmySystemPermission(permission: "accessibility" | "inputMonitoring" | "screenRecording",
  readHostScreenGranted?: () => boolean): Promise<boolean> {
  const onboarding = memmyPermissionOnboarding;
  const binary = await resolveComputerUseBinary(app.isPackaged, process.resourcesPath, process.env.MEMMY_DEV_COMPUTER_USE_BINARY);
  const helper = binary ? computerUseApp(binary) : null;
  if (!onboarding || !helper || !binary) return false;
  const reason = permission === "screenRecording" ? "screenCaptureUnavailable" : permission;
  // Read flags while Settings retains focus so enabling a switch can finish
  // this guide without requiring the user to close it first.
  const readPermissions = async (): Promise<ComputerUsePermissions> => {
    if (permission === 'screenRecording' && readHostScreenGranted) {
      try { return { accessibility: 'unknown', screenRecording: readHostScreenGranted() ? 'granted' : 'required' }; }
      catch { return { accessibility: 'unknown', screenRecording: 'unknown', failure: 'unavailable' }; }
    }
    return memmyPermissionSnapshot((await runHelperCommand(binary, ["__memmy-history", "--permissions"])).stdout);
  };
  return onboarding.guide(reason, helper, {
    signal: AbortSignal.timeout(120_000),
    canContinue: false,
    check: readPermissions,
    observe: readPermissions,
  });
}

function registerIpcHandlers(): void {
  registerTeachingRecordingControls(() => mainWindow, () => runtimeConfig);
  if (areIpcHandlersRegistered) {
    return;
  }

  areIpcHandlersRegistered = true;
  try { retireLockedMacConsent(app.getPath('userData')); }
  catch { console.warn('[computer-use] Could not remove retired lock-screen consent'); }

  ipcMain.on("memmy:renderer-ready", (event) => {
    const senderId = event.sender.id;
    rendererReadyWebContentsIds.add(senderId);
    if (updateWindowSession && mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
      confirmUpdateWindow(mainWindow);
    }
    rendererReadyWaiters.get(senderId)?.(true);
    rendererRecoveries.get(senderId)?.markReady();
    // 界面已能收邀请：把启动前排队的那几条发出去。
    flushPendingInviteCodes(event.sender);
  });
  ipcMain.handle(TAKE_INVITE_LINKS_CHANNEL, (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return [];
    return pendingInviteCodes.splice(0);
  });
  ipcMain.on('memmy:browser:select-tab', (event, tabId: unknown) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
      || (tabId !== null && (!Number.isSafeInteger(tabId) || (tabId as number) <= 0))) return;
    try { embeddedBrowserDriver.selectTab(tabId as number | null, mainWindow); }
    catch { /* A closing tab can race the renderer selection change. */ }
  });
  ipcMain.handle('memmy:browser:copy-tab-mention', (event, tabId: unknown) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
      || !Number.isSafeInteger(tabId) || (tabId as number) <= 0) throw new Error('Browser tab is unavailable');
    clipboard.writeText(embeddedBrowserDriver.tabMention(tabId as number, mainWindow));
  });

  ipcMain.handle("memmy:get-runtime-config", () => {
    if (!runtimeConfig) {
      throw new Error("Memmy runtime config is not ready");
    }

    return runtimeConfig;
  });

  ipcMain.handle("memmy:get-app-info", () => getDesktopAppInfo());
  ipcMain.handle("memmy:get-installation-id", () => getOrCreateInstallationId());

  ipcMain.handle("memmy:check-for-updates", async () => checkForUpdates());

  ipcMain.handle("memmy:download-update", async (event, update: DesktopUpdateCheckResult, options?: DesktopUpdateDownloadOptions) => downloadUpdate(update, options, event.sender));
  ipcMain.handle("memmy:open-update-installer", async (_event, filePath: string) => openUpdateInstaller(filePath));

  ipcMain.handle("memmy:openExternal", async (event, url: string) => {
    if (process.platform === "darwin" && typeof url === "string"
      && await openMacPermissionSettingsFromRenderer(url,
        Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents),
        value => shell.openExternal(value), macPermissionRestartIntent)) return;
    await openExternalUrl(url);
  });
  ipcMain.handle("memmy:browser-clear-data", async (event, requestedCategories: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error("Invalid browser data request");
    const categories = requestedCategories === undefined
      ? [...BROWSER_DATA_CATEGORIES] : parseBrowserDataCategories(requestedCategories);
    if (!categories) throw new Error('Invalid browser data categories');
    const browserSession = session.fromPartition("persist:memmy-browser");
    const configPath = runtimeServices?.agentGateway.configPath;
    await clearInAppBrowserData(browserSession, embeddedBrowserHistoryStore,
      configPath ? new BrowserDownloadCatalog(dirname(configPath), 'webview') : null, categories);
  });
  ipcMain.handle('memmy:browser:user-navigation', (event, tabId: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow
      || !mainWindow || !Number.isSafeInteger(tabId) || (tabId as number) <= 0) {
      throw new Error('Invalid browser navigation source');
    }
    embeddedBrowserDriver.markUserNavigation(tabId as number, mainWindow);
  });
  ipcMain.handle('memmy:browser-extension:reveal', async event => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser extension request');
    const directory = resolveExternalBrowserExtensionDirectory(process.resourcesPath);
    if (!directory) return false;
    // Reveal the folder itself so it can be dragged onto the extensions page.
    // Opening its contents makes users pick files rather than the extension folder.
    shell.showItemInFolder(directory);
    return true;
  });
  ipcMain.handle('memmy:browser-extension:directory', event => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser extension request');
    return resolveExternalBrowserExtensionDirectory(process.resourcesPath);
  });
  ipcMain.on(EXTERNAL_BROWSER_EXTENSION_DRAG_CHANNEL, createExternalBrowserExtensionDragHandler(
    () => mainWindow,
    () => resolveExternalBrowserExtensionDirectory(process.resourcesPath),
    () => {
      const stagedIcon = join(import.meta.dirname, 'browser-extension-drag-icon.png');
      const developmentIcon = resolve(import.meta.dirname, '../../build/icon.png');
      return nativeImage.createFromPath(existsSync(stagedIcon) ? stagedIcon : developmentIcon)
        .resize({ width: 64, height: 64 });
    },
  ));
  ipcMain.handle('memmy:browser-extension:prepare', async (event, browser: unknown, revealFolder: unknown = true): Promise<ExternalBrowserInstallPreparation> => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow || (browser !== 'chrome' && browser !== 'edge')
      || typeof revealFolder !== 'boolean') {
      throw new Error('Invalid browser extension request');
    }
    const directory = resolveExternalBrowserExtensionDirectory(process.resourcesPath);
    if (!directory) return { status: 'extension-missing', directory: null };
    const result = await launchExternalBrowserExtensionManager(browser);
    if (revealFolder) shell.showItemInFolder(directory);
    return { status: result === 'opened' ? 'browser-opened'
      : result === 'not-found' ? 'browser-not-found' : 'browser-launch-failed', directory };
  });
  ipcMain.handle('memmy:browser-extension:installed', event => {
    if (!mainWindow || BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser extension request');
    return installedExternalBrowsers();
  });
  ipcMain.handle('memmy:browser-extension:installation', event => {
    if (!mainWindow || BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser extension request');
    return probeExternalBrowserInstallation();
  });
  ipcMain.handle('memmy:browser-extension:running', event => {
    if (!mainWindow || BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser extension request');
    return runningExternalBrowsers();
  });
  ipcMain.handle('memmy:computer-use:allow-all-apps:get', event => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid computer use request');
    return allowAllNativeApps().isEnabled();
  });
  ipcMain.handle('memmy:computer-use:allow-all-apps:set', (event, enabled: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow || typeof enabled !== 'boolean') {
      throw new Error('Invalid computer use request');
    }
    const result = allowAllNativeApps().setEnabled(enabled);
    publishBrowserAllowAll();
    return result;
  });
  ipcMain.handle('memmy:browser-allow-all:get', event => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser approval request');
    return browserAllowAllState();
  });
  ipcMain.handle('memmy:browser-allow-all:set', (event, enabled: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow || typeof enabled !== 'boolean')
      throw new Error('Invalid browser approval request');
    const store = browserAllowAllStore();
    if (!store) throw new Error('Browser service is unavailable');
    store.setEnabled(enabled);
    return publishBrowserAllowAll();
  });
  ipcMain.handle('memmy:browser-downloads:settings', event => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser downloads request');
    const configPath = runtimeServices?.agentGateway.configPath;
    if (!configPath) throw new Error('Browser service is unavailable');
    return new BrowserDownloadSettings(dirname(configPath)).read();
  });
  ipcMain.handle('memmy:browser-downloads:choose-directory', async event => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow || !mainWindow) throw new Error('Invalid browser downloads request');
    const configPath = runtimeServices?.agentGateway.configPath;
    if (!configPath) throw new Error('Browser service is unavailable');
    const settings = new BrowserDownloadSettings(dirname(configPath));
    const selected = await dialog.showOpenDialog(mainWindow, {
      title: app.getLocale().toLowerCase().startsWith('zh') ? '选择浏览器下载位置' : 'Choose browser download location',
      properties: ['openDirectory', 'createDirectory'],
      ...(settings.read().directory ? { defaultPath: settings.read().directory! } : {}),
    });
    return selected.canceled || !selected.filePaths[0] ? settings.read() : settings.select(selected.filePaths[0]);
  });
  ipcMain.handle('memmy:browser-downloads:default-directory', event => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser downloads request');
    const configPath = runtimeServices?.agentGateway.configPath;
    if (!configPath) throw new Error('Browser service is unavailable');
    return new BrowserDownloadSettings(dirname(configPath)).select(null);
  });
  ipcMain.handle('memmy:browser-downloads:ask-before', (event, enabled: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow || typeof enabled !== 'boolean')
      throw new Error('Invalid browser downloads request');
    const configPath = runtimeServices?.agentGateway.configPath;
    if (!configPath) throw new Error('Browser service is unavailable');
    return new BrowserDownloadSettings(dirname(configPath)).setAskBeforeDownload(enabled);
  });
  ipcMain.handle('memmy:browser-access:list', event => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser access request');
    const configPath = runtimeServices?.agentGateway.configPath;
    return configPath ? new BrowserAccessStore(dirname(configPath)).list() : [];
  });
  ipcMain.handle('memmy:browser-access:set', (event, origin: unknown, decision: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser access request');
    const configPath = runtimeServices?.agentGateway.configPath;
    if (!configPath || typeof origin !== 'string' || !['allow', 'deny', 'ask'].includes(String(decision)))
      throw new Error('Invalid browser access request');
    return new BrowserAccessStore(dirname(configPath)).set(origin, decision as 'allow' | 'deny' | 'ask');
  });
  ipcMain.handle('memmy:browser-use-site-policy:list', event => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser policy request');
    const configPath = runtimeServices?.agentGateway.configPath;
    return configPath ? new BrowserUseSitePolicyStore(dirname(configPath)).list() : [];
  });
  ipcMain.handle('memmy:browser-use-site-policy:upsert', (event, rule: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser policy request');
    const configPath = runtimeServices?.agentGateway.configPath;
    if (!configPath || !rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error('Invalid browser policy request');
    return new BrowserUseSitePolicyStore(dirname(configPath)).upsert(rule as BrowserUseSiteRule);
  });
  ipcMain.handle('memmy:browser-use-site-policy:remove', (event, pattern: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) throw new Error('Invalid browser policy request');
    const configPath = runtimeServices?.agentGateway.configPath;
    if (!configPath || typeof pattern !== 'string') throw new Error('Invalid browser policy request');
    return new BrowserUseSitePolicyStore(dirname(configPath)).remove(pattern);
  });

  ipcMain.handle("memmy:get-computer-history-permission-session", () => computerHistoryPermissionSessionId);

  ipcMain.handle("memmy:guide-memmy-permission", async (event, permission: unknown) => {
    if (!mainWindow || mainWindow.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== mainWindow) return false;
    if (permission !== "accessibility" && permission !== "inputMonitoring" && permission !== "screenRecording") return false;
    return guideMemmySystemPermission(permission);
  });

  ipcMain.handle("memmy:restart-for-computer-history-permissions", async () => {
    if (process.platform !== "darwin") throw new Error("Computer History permissions require macOS");
    await stopComputerUseAgentForPermissionRestart(app.isPackaged, process.resourcesPath,
      process.env.MEMMY_DEV_COMPUTER_USE_BINARY).catch(error => {
        // The normal quit path retries native cleanup and has a synchronous exit fallback.
        console.warn("Failed to stop the native Computer Use agent before permission restart:", error);
      });
    shouldRelaunchAfterQuitCleanup = true;
    // Let IPC finish, then reuse the normal recording/service shutdown path.
    setImmediate(() => app.quit());
  });

  ipcMain.handle("memmy:open-computer-history-markdown", async (_event, filePath: string) => {
    await openComputerHistoryMarkdown(filePath);
  });

  ipcMain.handle("memmy:openAgentTool", async (_event, sourceId: string, prompt: string) => openAgentTool(sourceId, prompt));

  ipcMain.handle("memmy:openMailto", async (_event, mailtoUrl: string) => {
    await openMailtoUrl(mailtoUrl);
  });

  ipcMain.handle("memmy:copy-image-to-clipboard", async (event, request: DesktopImageActionRequest) => {
    await copyDesktopImageToClipboard(request, event.sender.getURL());
  });

  ipcMain.handle("memmy:save-image", async (event, request: DesktopImageActionRequest) => (
    saveDesktopImage(request, event.sender.getURL(), BrowserWindow.fromWebContents(event.sender))
  ));

  ipcMain.handle("memmy:get-system-file-icon", async (_event, filePath: string): Promise<DesktopSystemFileIconResult> => {
    if (typeof filePath !== "string" || !isAbsolute(filePath) || !existsSync(filePath)) {
      return null;
    }
    try {
      const icon = await app.getFileIcon(filePath, { size: "large" });
      return icon.isEmpty() ? null : icon.toDataURL();
    } catch {
      return null;
    }
  });

  ipcMain.handle("memmy:get-system-folder-icon", async (_event, kind: DesktopSystemFolderIconKind): Promise<DesktopSystemFileIconResult> => {
    // Generic "folder" used to call getFileIcon(temp) and could SIGTRAP under load; skip it.
    const pathName = kind === "documents"
      ? "documents"
      : kind === "downloads"
        ? "downloads"
        : kind === "desktop"
          ? "desktop"
          : null;
    if (!pathName) return null;
    try {
      const folderPath = app.getPath(pathName);
      if (!existsSync(folderPath)) return null;
      const icon = await app.getFileIcon(folderPath, { size: "normal" });
      return icon.isEmpty() ? null : icon.toDataURL();
    } catch {
      return null;
    }
  });

  ipcMain.handle("memmy:show-item-in-folder", async (_event, filePath: string): Promise<void> => {
    if (typeof filePath !== "string") return;
    const target = resolveShowItemInFolderPath(filePath);
    if (target) shell.showItemInFolder(target);
  });

  ipcMain.handle("memmy:save-file", async (event, request: DesktopImageActionRequest) => (
    saveDesktopFile(request, event.sender.getURL(), BrowserWindow.fromWebContents(event.sender))
  ));

  let activeCreditsExport: { id: string; controller: AbortController } | undefined;
  ipcMain.handle("memmy:save-credits-export", async (event, id: unknown, input: unknown): Promise<DesktopCreditsExportResult> => {
    const owner = mainWindow;
    const runtime = runtimeConfig;
    const query = CreditsUsageExportQuerySchema.safeParse(input);
    if (!owner || owner.isDestroyed() || event.sender !== owner.webContents || event.senderFrame !== event.sender.mainFrame
      || !runtime || typeof id !== "string" || !/^[a-f\d-]{36}$/i.test(id) || !query.success
      || (query.data.domain !== "agent" && query.data.domain !== "memory") || !query.data.from || !query.data.to) {
      return { status: "failed", code: "EXPORT_FAILED" };
    }
    activeCreditsExport?.controller.abort();
    const controller = new AbortController();
    activeCreditsExport = { id, controller };
    const abort = () => controller.abort();
    event.sender.once("destroyed", abort);
    event.sender.once("did-start-navigation", abort);
    event.sender.once("render-process-gone", abort);
    try {
      const selected = await dialog.showSaveDialog(owner, {
        defaultPath: `memmy-usage-${query.data.domain}.csv`,
        filters: [{ name: "CSV", extensions: ["csv"] }]
      });
      if (selected.canceled || !selected.filePath || controller.signal.aborted) return { status: "cancelled" };
      return await saveCreditsCsv(runtime, query.data, selected.filePath, controller.signal);
    } finally {
      event.sender.removeListener("destroyed", abort);
      event.sender.removeListener("did-start-navigation", abort);
      event.sender.removeListener("render-process-gone", abort);
      if (activeCreditsExport?.controller === controller) activeCreditsExport = undefined;
    }
  });
  ipcMain.on("memmy:cancel-credits-export", (event, id: unknown) => {
    if (mainWindow?.webContents === event.sender && event.senderFrame === event.sender.mainFrame && activeCreditsExport?.id === id) {
      activeCreditsExport?.controller.abort();
    }
  });

  ipcMain.handle("memmy:notify-task-done", (_event, payload: { title: string; body: string; silent: boolean; deliveryId?: string }) => {
    showTaskDoneNotification(payload);
  });
  ipcMain.handle("memmy:notify-update-available", (_event, payload: { title: string; body: string; silent: boolean }) => {
    showUpdateAvailableNotification(payload);
  });

  ipcMain.handle("memmy:export-memory-database", async (event) => exportMemoryDatabase(BrowserWindow.fromWebContents(event.sender)));

  ipcMain.handle("memmy:install-cli-tools", async () => installCliTools());

  ipcMain.handle("memmy:watch-memory-startup", (event, visible: boolean) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return null;
    const startup = runtimeServices?.memory.startup;
    startup?.setVisible(visible === true);
    return startup?.state ?? null;
  });
  ipcMain.handle("memmy:restart-memory-service", async () => restartMemoryService());

  ipcMain.handle("memmy:open-logs-directory", async () => {
    await openLogsDirectory();
  });

  ipcMain.handle("memmy:export-diagnostics-report", async (event) => exportDiagnosticsReport(BrowserWindow.fromWebContents(event.sender)));

  ipcMain.handle("memmy:get-log-level", () => getCurrentLogLevel());

  ipcMain.handle("memmy:set-log-level", (_event, level: LogLevel) => {
    applyAndPersistLogLevel(level);
  });

  const remote = new LockScreenRemoteController(
    app.getPath("userData"),
    powerSaveBlocker,
    createSystemSleepBlock(process.platform, {
      power: createAcPowerSource(powerMonitor),
      report: (error) => console.warn("[lock-screen-remote] Could not block system sleep", error),
      onBattery: () => console.info("[lock-screen-remote] Windows system sleep request suspended on battery"),
      onReady: () => console.info("[lock-screen-remote] Windows system sleep request active")
    })
  );
  lockScreenRemote = remote;
  try { remote.apply(); }
  catch (error) { console.warn("[lock-screen-remote] Could not restore power preference", error); }
  ipcMain.handle("memmy:lock-screen-remote:get", () => remote.apply());
  ipcMain.handle("memmy:lock-screen-remote:set", (event, enabled: unknown) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
      || event.senderFrame !== event.sender.mainFrame || typeof enabled !== "boolean") {
      throw new Error("Invalid lock-screen remote request");
    }
    return remote.set(enabled);
  });

  ipcMain.handle("memmy:get-launch-at-login", () => (
    getWindowsLaunchAtLogin(app, currentWindowsLaunchAtLoginEnvironment())
  ));

  ipcMain.handle("memmy:set-launch-at-login", (_event, enabled: boolean) => (
    setWindowsLaunchAtLogin(app, currentWindowsLaunchAtLoginEnvironment(), Boolean(enabled))
  ));

  ipcMain.handle("memmy:get-microphone-access-status", () => getMicrophoneAccessStatus());

  ipcMain.handle("memmy:get-full-disk-access-status", () => hasFullDiskAccess());

  ipcMain.handle("memmy:request-microphone-access", async () => requestMicrophoneAccess());

  ipcMain.handle(
    "memmy:select-project-directory",
    async (event): Promise<DesktopProjectDirectorySelection> => (
      selectProjectDirectory(BrowserWindow.fromWebContents(event.sender))
    ),
  );

  ipcMain.handle(
    "memmy:select-empty-project-directory",
    async (event): Promise<DesktopProjectDirectorySelection> => (
      selectEmptyProjectDirectory(BrowserWindow.fromWebContents(event.sender))
    ),
  );

  ipcMain.handle(
    "memmy:read-workspace-directory",
    async (event, rootPath: string, relativePath = ""): Promise<DesktopWorkspaceDirectoryResult> => {
      if (!mainWindow || BrowserWindow.fromWebContents(event.sender) !== mainWindow) {
        throw new Error("workspace files are only available to the main window");
      }
      return readWorkspaceDirectory(rootPath, relativePath, { agentHomePath: agentWorkspaceDirectory() });
    },
  );

  ipcMain.handle(
    "memmy:write-workspace-file",
    async (event, rootPath: string, filePath: string, contents: string): Promise<void> => {
      if (!mainWindow || BrowserWindow.fromWebContents(event.sender) !== mainWindow) {
        throw new Error("workspace files are only available to the main window");
      }
      await writeWorkspaceTextFile(rootPath, filePath, contents, { agentHomePath: agentWorkspaceDirectory() });
    },
  );

  ipcMain.handle("memmy:set-pet-window", (_event, enabled: boolean, target?: RendererRouteTarget | null) => {
    setPetWindowMode(Boolean(enabled), parseRendererRouteTarget(target));
  });

  ipcMain.handle("memmy:hide-pet-window", () => {
    hidePetWindowToBackground();
  });

  ipcMain.handle("memmy:set-menu-bar-icon", (_event, enabled: boolean) => {
    const normalizedEnabled = Boolean(enabled);
    syncMenuBarTray(normalizedEnabled);
    return { enabled: normalizedEnabled };
  });
  ipcMain.on("memmy:set-computer-history-tray-indicator", handleComputerHistoryTrayIndicator);

  ipcMain.handle("memmy:complete-main-window-action", (event, rawResponse: unknown) => {
    const response = parseMainWindowActionResponse(rawResponse);
    if (!response || !pendingMainWindowAction || response.id !== pendingMainWindowAction.id) {
      return;
    }

    if (BrowserWindow.fromWebContents(event.sender) !== pendingMainWindowAction.targetWindow) {
      return;
    }

    applyMainWindowActionResolution(pendingMainWindowAction, response.resolution);
  });

  ipcMain.handle("memmy:get-main-window-fullscreen", (event) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow || targetWindow.isDestroyed()) {
      return { isFullScreen: false };
    }

    return { isFullScreen: isWindowFullScreenLike(targetWindow) };
  });

  ipcMain.on("memmy:move-pet-window", handleMovePetWindow);
  ipcMain.on("memmy:start-pet-window-drag", handleStartPetWindowDrag);
  ipcMain.on("memmy:stop-pet-window-drag", handleStopPetWindowDrag);
  ipcMain.on("memmy:update-pet-window-layout", handleUpdatePetWindowLayout);
  ipcMain.on("memmy:analytics-client-id", handleAnalyticsClientId);
}

/**
 * Reads the desktop app's own info for display on the About page.
 *
 * @returns The current Electron app info.
 */
function getDesktopAppInfo(): DesktopAppInfo {
  const updateManifestUrl = resolveUpdateManifestUrl();
  return {
    name: app.getName(),
    version: resolveDesktopAppVersion(),
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    isWindowsStore: Boolean((process as NodeJS.Process & { windowsStore?: boolean }).windowsStore),
    ...(updateManifestUrl ? { updateManifestUrl } : {})
  };
}

/**
 * Resolves the Memmy desktop app version.
 *
 * In development mode, Electron may resolve app.getVersion() to Electron's own
 * version, so we fall back to reading the desktop workspace package.json.
 *
 * @returns The Memmy desktop app version.
 */
function resolveDesktopAppVersion(): string {
  const electronAppVersion = app.getVersion();
  if (electronAppVersion && electronAppVersion !== process.versions.electron) {
    return electronAppVersion;
  }

  return resolveDesktopPackageVersion() ?? electronAppVersion;
}

/**
 * Generates an install fingerprint for the packaged app.
 *
 * @returns A stable fingerprint composed of version, platform, arch, executable path, mtime, and ctime.
 */
async function resolveDesktopInstallFingerprint(): Promise<string> {
  const version = resolveDesktopAppVersion();
  try {
    const executableStat = await stat(process.execPath);
    return [
      version,
      process.platform,
      process.arch,
      process.execPath,
      Math.trunc(executableStat.mtimeMs),
      Math.trunc(executableStat.ctimeMs)
    ].join("|");
  } catch {
    return [version, process.platform, process.arch, process.execPath].join("|");
  }
}

/**
 * Reads the version number from the desktop workspace package.json.
 *
 * @returns The package.json version; null if reading fails.
 */
function resolveDesktopPackageVersion(): string | null {
  const packagePaths = [
    join(process.cwd(), "package.json"),
    join(app.getAppPath(), "package.json"),
    resolve(app.getAppPath(), "../package.json"),
    resolve(app.getAppPath(), "../../package.json")
  ];

  for (const packagePath of packagePaths) {
    try {
      const packageJson = JSON.parse(readFileSync(packagePath, "utf8")) as unknown;
      const version = readManifestString(packageJson, "version");
      if (version) {
        return version;
      }
    } catch {
      // Continue trying the next development/package candidate.
    }
  }

  return null;
}

/**
 * Checks the remote manifest for a newer version for the current platform.
 *
 * @returns The software update check result.
 */
async function checkForUpdates(): Promise<DesktopUpdateCheckResult> {
  const currentVersion = resolveDesktopAppVersion();
  if (localTestProfile) return { status: "not-configured", currentVersion };
  const manifestUrl = resolveUpdateManifestUrl();
  if (!manifestUrl) {
    return { status: "not-configured", currentVersion };
  }

  const response = await fetch(manifestUrl, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`update manifest request failed: ${response.status}`);
  }

  const manifest = readUpdateEnvelopeManifest(await response.json() as unknown);
  const latestVersion = readManifestString(manifest, "version");
  if (!latestVersion) {
    throw new Error("update manifest missing version");
  }

  if (compareVersionSegments(latestVersion, currentVersion) <= 0) {
    return { status: "latest", currentVersion, latestVersion };
  }

  const downloadUrl = resolveUpdateDownloadUrl(manifest);
  const minSupportedVersion = readManifestString(manifest, "minSupportedVersion");
  const updateMode = readUpdateMode(manifest);
  const force = updateMode === "force" || Boolean(minSupportedVersion && compareVersionSegments(currentVersion, minSupportedVersion) < 0);
  const releaseNotes = readManifestString(manifest, "releaseNotes");
  const publishedAt = readManifestString(manifest, "publishedAt");
  const preparedUpdatePath = downloadUrl ? await resolvePreparedUpdatePackagePath(downloadUrl, latestVersion) : null;
  return {
    status: "available",
    currentVersion,
    latestVersion,
    ...(minSupportedVersion ? { minSupportedVersion } : {}),
    ...(updateMode ? { updateMode } : {}),
    ...(force ? { force } : {}),
    ...(downloadUrl ? { downloadUrl } : {}),
    ...(preparedUpdatePath ? { preparedUpdatePath } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
    ...(publishedAt ? { publishedAt } : {})
  };
}

/**
 * Installs an already-prepared required update during the boot phase.
 *
 * No remote check or download happens here, to avoid leaving the user with no
 * window for a long time after opening the app. The remote check runs in the
 * background after the window is created; if the update package is already
 * downloaded, the next launch installs it directly from local disk.
 *
 * @returns True when a background update install has been started.
 */
async function installPreparedRequiredUpdateBeforeBoot(): Promise<boolean> {
  if (!shouldManageRequiredUpdates()) {
    return false;
  }
  if (process.platform === "win32") {
    if (await waitForWindowsPreparedRequiredUpdateBeforeBoot()) return true;
    updateWindowSession = await beginWindowsUpdateSession(process.env.LOCALAPPDATA, resolveDesktopAppVersion());
    return false;
  }

  const marker = resolvePreparedRequiredUpdatePath();
  const lock = resolvePreparedRequiredUpdateLockPath();
  // Handle the replacement before reading the old prepared marker or starting migrations.
  updateWindowSession = await beginMacUpdateSession(process.argv, lock, resolveDesktopAppVersion());
  if (updateWindowSession) return false;
  const installerPid = await requestMacUpdateReopen(lock);
  if (installerPid) {
    // A user relaunched during a silent install. The existing helper owns the reopen.
    showUpdateInstallSplashWindow(undefined, installerPid);
    await writePackagedStartupLog("boot:mac-update-reopen-requested");
    app.exit(0);
    return true;
  }
  if (await consumeMacUpdateWarning(marker)) {
    showDeferredMacUpdateFailure();
  }

  try {
    const preparedUpdate = await readPreparedRequiredUpdate();
    if (!preparedUpdate) {
      // The update marker was deleted by the helper (install succeeded); clean up the leftover attempt marker and boot normally.
      await clearPreparedRequiredUpdateAttempt();
      return false;
    }

    if (await macUpdateFailed(marker, preparedUpdate.filePath)) {
      await writePackagedStartupLog("boot:mac-update-awaiting-manual-retry");
      return false;
    }
    const targetVersion = preparedUpdate.latestVersion ?? "unknown";
    const attemptedVersion = await readPreparedRequiredUpdateAttempt();
    if (attemptedVersion !== null && attemptedVersion === targetVersion) {
      // We already tried installing this same version last time, yet the update marker is still
      // present — meaning the install did not succeed. Do not hand it to the installer again
      // (otherwise we get stuck in a "hand off but never open a window" loop); clean up the marker
      // and boot normally. The background check will re-prepare this update later and retry on the
      // next restart.
      await writePackagedStartupLog(`boot:prepared-required-update install-not-completed, boot normally ${targetVersion}`);
      await clearPreparedRequiredUpdate();
      await clearPreparedRequiredUpdateAttempt();
      return false;
    }

    const safeFilePath = resolveDownloadedUpdatePath(preparedUpdate.filePath);
    await access(safeFilePath, fsConstants.R_OK);
    await stageMacDmgUpdatePackageOrDiscard(safeFilePath);
    hideMacDockForPreparedUpdateInstall();
    await writePackagedStartupLog(`boot:prepared-required-update ${targetVersion}`);
    if (existsSync(resolvePreparedRequiredUpdateLockPath())) {
      showUpdateInstallSplashWindow(targetVersion);
      await writePackagedStartupLog(`boot:prepared-required-update waiting-for-lock ${targetVersion}`);
      await waitForPreparedRequiredUpdateLock();
      if (!(await readPreparedRequiredUpdate()) && await reopenInstalledAppAfterPreparedUpdate()) {
        await clearPreparedRequiredUpdateAttempt();
        return true;
      }
    }
    // Record the target version of this attempt; if this install still fails, the next launch uses
    // it to self-heal and open a window normally.
    await writePreparedRequiredUpdateAttempt(targetVersion);
    const installResult = await openBackgroundUpdateInstaller(safeFilePath, {
      quitCurrentApp: true, openAfterInstall: true, expectedVersion: preparedUpdate.latestVersion
    });
    return Boolean(installResult.willQuit);
  } catch (error) {
    console.warn("prepared required app update skipped:", error);
    closeSplashWindow();
    await clearPreparedRequiredUpdate();
    await clearPreparedRequiredUpdateAttempt();
    await writePackagedStartupLog(`boot:prepared-required-update skipped\n${formatStartupError(error)}`);
    return false;
  }
}

/**
 * Hands off an already prepared managed update before boot on Windows.
 *
 * A shortcut can initiate a prepared install before the first window exists.
 * Keep login launches silent and preserve the prior policy for other callers.
 *
 * @returns True when the background update install has been started and the current boot exits.
 */
async function waitForWindowsPreparedRequiredUpdateBeforeBoot(): Promise<boolean> {
  const lockPath = resolvePreparedRequiredUpdateLockPath();
  const fromShortcut = process.argv.includes("--memmy-shortcut");
  const fromLogin = process.argv.includes("--memmy-login");
  let preparedUpdate: PreparedRequiredUpdate | null = null;

  try {
    if (existsSync(lockPath)) {
      await writePackagedStartupLog("boot:prepared-required-update waiting-for-lock win32");
      if (!fromLogin && (fromShortcut || existsSync(resolveWindowsUpdatePromptMarkerPath()))) {
        // The lock may have appeared after the launcher's fast path check.
        await rename(join(lockPath, "reopen-on-click"), join(lockPath, "reopen-requested")).catch(() => undefined);
        await showWindowsUpdateInProgressMessage(existsSync(join(lockPath, "reopen-requested")));
      }
      app.exit(0);
      return true;
    }

    preparedUpdate = await readPreparedRequiredUpdate();
    if (!preparedUpdate || preparedUpdate.manualRetryOnly) {
      await clearPreparedRequiredUpdateAttempt();
      return false;
    }

    const targetVersion = preparedUpdate.latestVersion ?? "unknown";
    const attemptedVersion = await readPreparedRequiredUpdateAttempt();
    if (attemptedVersion !== null && attemptedVersion === targetVersion) {
      await writePackagedStartupLog(`boot:prepared-required-update install-not-completed, boot normally win32 ${targetVersion}`);
      await clearPreparedRequiredUpdate();
      await clearPreparedRequiredUpdateAttempt();
      return false;
    }

    const safeFilePath = resolveDownloadedUpdatePath(preparedUpdate.filePath);
    await access(safeFilePath, fsConstants.R_OK);
    await writePackagedStartupLog(`boot:prepared-required-update win32 ${targetVersion}`);
    await writePreparedRequiredUpdateAttempt(targetVersion);
    const showUpdatePrompt = !fromLogin && (fromShortcut || preparedUpdate.showUpdatePrompt === true);
    const installResult = await openBackgroundUpdateInstaller(safeFilePath, {
      quitCurrentApp: true,
      openAfterInstall: !fromLogin,
      expectedVersion: preparedUpdate.latestVersion,
      showUpdatePrompt
    });
    if (showUpdatePrompt && await waitForPreparedRequiredUpdateLockStart()) {
      await showWindowsUpdateInProgressMessage(true, preparedUpdate.latestVersion);
    }
    return Boolean(installResult.willQuit);
  } catch (error) {
    console.warn("windows prepared update wait skipped:", error);
    await writePackagedStartupLog(`boot:prepared-required-update wait skipped win32\n${formatStartupError(error)}`);
    const retryUpdate = error instanceof WindowsUpdateHandoffError ? preparedUpdate : null;
    try {
      if (retryUpdate) {
        await keepWindowsUpdateForManualRetry(retryUpdate);
      } else {
        await clearPreparedRequiredUpdate();
      }
      await clearPreparedRequiredUpdateAttempt();
    } catch (recoveryError) {
      await writePackagedStartupLog(`boot:prepared-required-update recovery failed win32\n${formatStartupError(recoveryError)}`);
    }
    if (retryUpdate) {
      void showWindowsUpdateRetryMessage().catch((promptError) => {
        void writePackagedStartupLog(`windows-update-retry-prompt failed: ${String(promptError)}`);
      });
    }
    return false;
  }
}

/** Keep the verified package for the Settings action without retrying on every quit and launch. */
async function keepWindowsUpdateForManualRetry(prepared: PreparedRequiredUpdate): Promise<void> {
  const marker = resolvePreparedRequiredUpdatePath();
  const temporaryPath = `${marker}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, JSON.stringify({ ...prepared, manualRetryOnly: true }, null, 2), { flag: "wx" });
    await rename(temporaryPath, marker);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function showWindowsUpdateRetryMessage(): Promise<void> {
  const chinese = resolveWindowsUpdatePromptLanguageFromAppSettings() === "zh-CN";
  await dialog.showMessageBox({
    type: "warning",
    title: "Memmy",
    message: chinese ? "无法启动更新安装程序" : "The update installer could not start",
    detail: chinese
      ? "安装包已保留。请打开「设置」里的「关于」，点击「重启安装」重试。"
      : "The downloaded update is saved. To retry, open Settings → About and select “Restart to install”.",
    buttons: [chinese ? "知道了" : "OK"]
  });
}

/**
 * A shortcut click during a silent installation obtains the target version
 * from the installer's reopen offer.
 *
 * @param reopening Whether this install will reopen Memmy on success.
 * @returns True when the auto-dismissable prompt has been started successfully.
 */
async function showWindowsUpdateInProgressMessage(reopening = false, targetVersion?: string): Promise<boolean> {
  if (process.platform !== "win32") {
    return false;
  }

  const promptScriptPath = resolveInstalledWindowsUpdatePromptScriptPath();
  const powerShellPath = resolveWindowsPowerShellPath();
  if (!promptScriptPath || !powerShellPath) {
    return false;
  }

  try {
    const languagePath = await ensureWindowsUpdatePromptLanguageFile();
    return await startWindowsUpdatePromptProcess(powerShellPath, promptScriptPath, languagePath, reopening, targetVersion);
  } catch (error) {
    // The installer still owns the update if the progress prompt cannot be shown.
    await writePackagedStartupLog(`windows-update-prompt-failed:${String(error)}`);
    return false;
  }
}

/**
 * Starts the Windows update prompt script.
 *
 * @param powerShellPath The system PowerShell path.
 * @param promptScriptPath The prompt script path.
 * @param languagePath The language file path.
 * @param reopening Whether the prompt should announce automatic reopening.
 * @returns True when the script starts successfully or exits quickly with a normal code.
 */
async function startWindowsUpdatePromptProcess(powerShellPath: string, promptScriptPath: string, languagePath: string, reopening: boolean, targetVersion?: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const promptProcess = spawn(powerShellPath, [
      "-STA",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-WindowStyle",
      "Hidden",
      "-File",
      promptScriptPath,
      "-Mode",
      reopening ? "Reopening" : "Updating",
      "-LockPath",
      resolvePreparedRequiredUpdateLockPath(),
      "-AppExe",
      process.execPath,
      "-LanguagePath",
      languagePath,
      ...(reopening && targetVersion ? ["-TargetVersion", targetVersion] : [])
    ], {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });

    const startupTimer = setTimeout(() => {
      cleanup();
      promptProcess.unref();
      resolvePromise(true);
    }, 1000);

    const cleanup = () => {
      clearTimeout(startupTimer);
      promptProcess.removeAllListeners("error");
      promptProcess.removeAllListeners("exit");
    };

    promptProcess.once("error", (error) => {
      void writePackagedStartupLog(`windows-update-prompt-failed:${String(error)}`);
      cleanup();
      resolvePromise(false);
    });
    promptProcess.once("exit", (code) => {
      cleanup();
      resolvePromise(code === 0);
    });
  });
}

/**
 * Path of the Windows update prompt language file.
 *
 * @returns The prompt language file under userData.
 */
function resolveWindowsUpdatePromptLanguagePath(): string {
  return join(app.getPath("userData"), WINDOWS_UPDATE_PROMPT_LANGUAGE_FILE);
}

/**
 * Path of the Windows update prompt script placed by the installer.
 *
 * @returns The installed script path, or null when it does not exist.
 */
function resolveInstalledWindowsUpdatePromptScriptPath(): string | null {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    return null;
  }

  const scriptPath = join(localAppData, "Memmy", "launcher", "MemmyUpdatePrompt.ps1");
  return existsSync(scriptPath) ? scriptPath : null;
}

/**
 * System path of Windows PowerShell.
 *
 * @returns The absolute path when PowerShell exists.
 */
function resolveWindowsPowerShellPath(): string | null {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) {
    return null;
  }

  const powerShellPath = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(powerShellPath) ? powerShellPath : null;
}

/**
 * Writes the Windows update prompt language.
 *
 * @param language The prompt language.
 * @returns The language file path.
 */
async function writeWindowsUpdatePromptLanguage(language: WindowsUpdatePromptLanguage): Promise<string> {
  const languagePath = resolveWindowsUpdatePromptLanguagePath();
  await mkdir(dirname(languagePath), { recursive: true });
  await writeFile(languagePath, language, "utf8");
  return languagePath;
}

/**
 * Ensures the Windows update prompt language file exists.
 *
 * @returns The language file path.
 */
async function ensureWindowsUpdatePromptLanguageFile(): Promise<string> {
  const languagePath = resolveWindowsUpdatePromptLanguagePath();
  if (!existsSync(languagePath)) {
    await writeWindowsUpdatePromptLanguage(resolveDefaultDesktopDisplayLanguage());
  }
  return languagePath;
}

/**
 * Resolves the Windows update prompt language from the app settings.
 *
 * @returns The app's current display language.
 */
function resolveWindowsUpdatePromptLanguageFromAppSettings(): WindowsUpdatePromptLanguage {
  try {
    const language = localBackend?.getAppSettings().language;
    if (language === "zh-CN" || language === "en-US") {
      return language;
    }
  } catch (error) {
    void writePackagedStartupLog(`windows-update-prompt-language-failed:${String(error)}`);
  }

  return resolveDefaultDesktopDisplayLanguage();
}

/**
 * Display language used before the app settings are available.
 *
 * @returns The default display language of the current edition.
 */
function resolveDefaultDesktopDisplayLanguage(): StartupSplashLanguage {
  return resolveCurrentDesktopEdition() === "intl" ? "en-US" : "zh-CN";
}

/**
 * Starts the background checks for required updates.
 *
 * @returns Nothing.
 */
function startRequiredUpdateBackgroundChecks(): void {
  if (!shouldManageRequiredUpdates() || requiredUpdateBackgroundFirstCheckTimer || requiredUpdateBackgroundCheckTimer) {
    return;
  }

  requiredUpdateBackgroundFirstCheckTimer = setTimeout(() => {
    requiredUpdateBackgroundFirstCheckTimer = null;
    void prepareRequiredUpdateAfterBoot();
    scheduleNextRequiredUpdateCheck();
  }, REQUIRED_UPDATE_BACKGROUND_FIRST_CHECK_DELAY_MS);
}

/**
 * Schedules the next background update check.
 *
 * Uses a recursive setTimeout rather than setInterval so each interval can carry its own jitter,
 * avoiding all clients running on the exact same cadence.
 *
 * @returns Nothing.
 */
function scheduleNextRequiredUpdateCheck(): void {
  requiredUpdateBackgroundCheckTimer = setTimeout(() => {
    void prepareRequiredUpdateAfterBoot();
    scheduleNextRequiredUpdateCheck();
  }, resolveRequiredUpdateCheckIntervalMs());
}

/**
 * Prepares required updates in the background after boot completes.
 *
 * @returns Resolves once preparation is done; failures are only logged and do not affect the current session.
 */
async function prepareRequiredUpdateAfterBoot(): Promise<void> {
  if (!shouldManageRequiredUpdates()) {
    return;
  }
  if (isRequiredUpdateBackgroundCheckRunning) {
    return;
  }

  isRequiredUpdateBackgroundCheckRunning = true;
  try {
    const update = await checkForUpdates();
    if (update.status !== "available" || !update.downloadUrl || !isManagedBackgroundUpdate(update)) {
      return;
    }

    const targetVersion = update.latestVersion ?? update.currentVersion;
    if (preparedManagedBackgroundUpdateVersion === targetVersion) {
      await writePackagedStartupLog(`boot:managed-update already-prepared ${targetVersion}`);
      return;
    }

    if (await hasPreparedRequiredUpdate(update)) {
      preparedManagedBackgroundUpdateVersion = targetVersion;
      await writePackagedStartupLog(`boot:managed-update already-recorded ${targetVersion}`);
      return;
    }

    await writePackagedStartupLog(`boot:managed-update prepare ${update.currentVersion}->${targetVersion}`);
    const reusablePreparedFilePath = await resolvePreparedUpdatePackagePath(update.downloadUrl, update.latestVersion);
    const preparedFilePath = reusablePreparedFilePath ?? (await downloadUpdate(update, { openInstaller: false })).filePath;
    if (reusablePreparedFilePath) {
      await stageMacDmgUpdatePackageOrDiscard(preparedFilePath);
    }
    await writePreparedRequiredUpdate(update, preparedFilePath);
    preparedManagedBackgroundUpdateVersion = targetVersion;
    await writePackagedStartupLog(`boot:managed-update prepared ${targetVersion}`);
  } catch (error) {
    preparedManagedBackgroundUpdateVersion = null;
    console.warn("required app update preparation skipped:", error);
    await writePackagedStartupLog(`boot:managed-update prepare skipped\n${formatStartupError(error)}`);
  } finally {
    isRequiredUpdateBackgroundCheckRunning = false;
  }
}

/**
 * Installs an already-prepared managed update on normal quit.
 *
 * The background check only downloads and writes the marker; the replacement happens on quit,
 * ensuring the next manual open is the new version. The install-before-boot path remains as a
 * fallback for cases where a hard kill or abnormal exit never reached before-quit.
 *
 * @returns Nothing.
 */
async function installPreparedRequiredUpdateOnQuit(): Promise<void> {
  // Only instances that truly finished booting install on quit: this avoids a second instance that
  // was blocked by the single-instance lock (and never started) mistakenly triggering an install,
  // and avoids a repeat install by an instance that exited early during boot (e.g. one that already
  // handed off the install in the boot phase).
  if (!isBootReady || !shouldManageRequiredUpdates() || isManagedUpdateInstallerRunning) {
    return;
  }

  try {
    const preparedUpdate = await readPreparedRequiredUpdate();
    if (!preparedUpdate || (process.platform === "win32" && preparedUpdate.manualRetryOnly)) return;
    if (process.platform === "darwin"
        && (updateWindowSession || await macUpdateFailed(resolvePreparedRequiredUpdatePath(), preparedUpdate.filePath))) {
      return;
    }

    const safeFilePath = resolveDownloadedUpdatePath(preparedUpdate.filePath);
    await access(safeFilePath, fsConstants.R_OK);
    await stageMacDmgUpdatePackageOrDiscard(safeFilePath);
    await writePackagedStartupLog(`quit:prepared-required-update ${preparedUpdate.latestVersion ?? "unknown"}`);
    const installOptions: BackgroundUpdateInstallOptions = {
      quitCurrentApp: false,
      // Remain closed unless the user requests a reopen during this install.
      openAfterInstall: false,
      showUpdatePrompt: preparedUpdate.showUpdatePrompt === true
    };
    if (process.platform === "win32") {
      installOptions.expectedVersion = preparedUpdate.latestVersion;
      // Signature verification and the helper handshake can outlast ordinary quit cleanup.
      armQuitCleanupForceExitTimer(WINDOWS_UPDATE_HANDOFF_QUIT_DEADLINE_MS);
      try {
        await openBackgroundUpdateInstaller(safeFilePath, installOptions);
      } finally {
        armQuitCleanupForceExitTimer();
      }
      return;
    }
    await openBackgroundUpdateInstaller(safeFilePath, { ...installOptions, expectedVersion: preparedUpdate.latestVersion });
  } catch (error) {
    console.warn("prepared required app update on quit skipped:", error);
    if (isMissingFileError(error)) {
      await clearPreparedRequiredUpdate().catch(() => undefined);
    }
    await writePackagedStartupLog(`quit:prepared-required-update skipped\n${formatStartupError(error)}`);
  }
}

/**
 * Hides the Dock icon during the boot fallback install, reducing the flicker of the old version
 * appearing and then exiting.
 *
 * @returns Nothing.
 */
function hideMacDockForPreparedUpdateInstall(): void {
  if (process.platform === "darwin") {
    app.dock?.hide();
  }
}

/**
 * Determines whether the current platform supports managed required updates.
 *
 * @returns True when it is a packaged app and the current platform supports background install.
 */
function shouldManageRequiredUpdates(): boolean {
  if (!app.isPackaged || localTestProfile) {
    return false;
  }

  if (process.platform === "darwin") {
    return isInstalledApplicationsApp();
  }

  return process.platform === "win32";
}

/**
 * Determines whether the target update has already been downloaded and recorded.
 *
 * @param update The update check result.
 * @returns True when the local prepared record is still valid.
 */
async function hasPreparedRequiredUpdate(update: DesktopUpdateCheckResult): Promise<boolean> {
  const preparedUpdate = await readPreparedRequiredUpdate();
  if (!preparedUpdate) {
    return false;
  }

  if (preparedUpdate.latestVersion !== update.latestVersion || preparedUpdate.downloadUrl !== update.downloadUrl) {
    return false;
  }

  try {
    const safeFilePath = resolveDownloadedUpdatePath(preparedUpdate.filePath);
    await access(safeFilePath, fsConstants.R_OK);
    await stageMacDmgUpdatePackageOrDiscard(safeFilePath);
    return true;
  } catch {
    await clearPreparedRequiredUpdate();
    return false;
  }
}

/**
 * Reads the prepared required update record.
 *
 * @returns The prepared record; null when it is missing or malformed.
 */
async function readPreparedRequiredUpdate(): Promise<PreparedRequiredUpdate | null> {
  try {
    const raw = await readFile(resolvePreparedRequiredUpdatePath(), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return isPreparedRequiredUpdate(parsed) ? parsed : null;
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Writes the prepared required update record.
 *
 * @param update The update check result.
 * @param filePath The path of the downloaded installer package.
 * @returns Resolves once the write completes.
 */
async function writePreparedRequiredUpdate(update: DesktopUpdateCheckResult, filePath: string): Promise<void> {
  const safeFilePath = resolveDownloadedUpdatePath(filePath);
  const preparedUpdate: PreparedRequiredUpdate = {
    filePath: safeFilePath,
    preparedAt: new Date().toISOString(),
    showUpdatePrompt: shouldShowWindowsUpdatePromptForPreparedUpdate(update),
    ...(update.downloadUrl ? { downloadUrl: update.downloadUrl } : {}),
    ...(update.latestVersion ? { latestVersion: update.latestVersion } : {})
  };
  const markerPath = resolvePreparedRequiredUpdatePath();
  await mkdir(dirname(markerPath), { recursive: true });
  await writeFile(markerPath, JSON.stringify(preparedUpdate, null, 2), "utf8");
}

/**
 * Clears the prepared required update record.
 *
 * @returns Resolves once cleanup completes.
 */
async function clearPreparedRequiredUpdate(): Promise<void> {
  try {
    await unlink(resolvePreparedRequiredUpdatePath());
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  } finally {
    if (process.platform === "win32") {
      await clearWindowsUpdatePromptMarker().catch(() => undefined);
    }
  }
}

/**
 * The path of the "install attempted" target-version marker.
 *
 * Kept alongside the update marker: if the install succeeds, the helper deletes the update marker;
 * the next launch uses this marker to judge whether the previous install actually succeeded,
 * avoiding repeatedly handing off to the installer on failure and locking the app into a "hand off
 * but never open a window" loop.
 *
 * @returns The attempt marker file path.
 */
function resolvePreparedRequiredUpdateAttemptPath(): string {
  return `${resolvePreparedRequiredUpdatePath()}.attempt`;
}

/**
 * Reads the target version of the last install attempt.
 *
 * @returns The target version number; null when it does not exist.
 */
async function readPreparedRequiredUpdateAttempt(): Promise<string | null> {
  try {
    const version = (await readFile(resolvePreparedRequiredUpdateAttemptPath(), "utf8")).trim();
    return version.length > 0 ? version : null;
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Records the target version of the current install attempt.
 *
 * @param version The target version number.
 * @returns Resolves once the write completes.
 */
async function writePreparedRequiredUpdateAttempt(version: string): Promise<void> {
  const attemptPath = resolvePreparedRequiredUpdateAttemptPath();
  await mkdir(dirname(attemptPath), { recursive: true });
  await writeFile(attemptPath, version, "utf8");
}

/**
 * Clears the "install attempted" marker.
 *
 * @returns Resolves once cleanup completes.
 */
async function clearPreparedRequiredUpdateAttempt(): Promise<void> {
  try {
    await unlink(resolvePreparedRequiredUpdateAttemptPath());
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
}

/**
 * Determines whether an unknown value is a valid prepared required update record.
 *
 * @param value The value to check.
 * @returns True when it is a valid record.
 */
function isPreparedRequiredUpdate(value: unknown): value is PreparedRequiredUpdate {
  if (!isRecord(value)) {
    return false;
  }

  return typeof value.filePath === "string"
    && value.filePath.trim().length > 0
    && typeof value.preparedAt === "string"
    && value.preparedAt.trim().length > 0
    && (value.downloadUrl === undefined || typeof value.downloadUrl === "string")
    && (value.latestVersion === undefined || typeof value.latestVersion === "string")
    && (value.manualRetryOnly === undefined || typeof value.manualRetryOnly === "boolean")
    && (value.showUpdatePrompt === undefined || typeof value.showUpdatePrompt === "boolean");
}

/**
 * Determines whether a prepared Windows update should prompt the user the next time they click the icon.
 *
 * @param update Update check result.
 * @returns True for a normal silent update; forced updates exit without any UI.
 */
function shouldShowWindowsUpdatePromptForPreparedUpdate(update: DesktopUpdateCheckResult): boolean {
  return update.updateMode === "silent" && !isRequiredUpdate(update);
}

/**
 * The local record path for a prepared required update.
 *
 * @returns The marker file path under userData.
 */
function resolvePreparedRequiredUpdatePath(): string {
  return join(app.getPath("userData"), PREPARED_REQUIRED_UPDATE_FILE);
}

/**
 * The mutex lock path for the background update helper.
 *
 * @returns The lock directory path next to the marker file.
 */
function resolvePreparedRequiredUpdateLockPath(): string {
  const relayLockPath = resolveWindowsUpgradeRelayLockPath();
  if (relayLockPath && existsSync(relayLockPath)) {
    return relayLockPath;
  }
  return `${resolvePreparedRequiredUpdatePath()}.lock`;
}

/**
 * Resolves the install-independent lock held by the Windows legacy-upgrade relay.
 *
 * The relay moves the old install-local data directory out of the way, so the legacy marker lock
 * temporarily disappears. New Windows builds prefer this external lock while preserving the old
 * marker lock as a fallback for updates that do not need the relay.
 *
 * @returns The relay lock path on Windows, or null when it cannot be resolved.
 */
function resolveWindowsUpgradeRelayLockPath(): string | null {
  if (process.platform !== "win32") return null;
  const localAppData = process.env.LOCALAPPDATA?.trim();
  return localAppData ? join(localAppData, "Memmy", "upgrade-staging", "active.lock") : null;
}

/**
 * Path of the Windows silent-update prompt marker.
 *
 * Only the after-quit silent install writes this marker; a restart update triggered by the user
 * starts its own progress window and does not need a marker for later launches.
 *
 * @returns The prompt marker file path.
 */
function resolveWindowsUpdatePromptMarkerPath(): string {
  return `${resolvePreparedRequiredUpdatePath()}.prompt`;
}

/**
 * Writes the Windows silent-update prompt marker.
 *
 * @returns Resolves once the write completes.
 */
async function writeWindowsUpdatePromptMarker(): Promise<void> {
  const promptMarkerPath = resolveWindowsUpdatePromptMarkerPath();
  await mkdir(dirname(promptMarkerPath), { recursive: true });
  await writeFile(promptMarkerPath, new Date().toISOString(), "utf8");
}

/**
 * Clears the Windows silent-update prompt marker.
 *
 * @returns Resolves once the cleanup completes.
 */
async function clearWindowsUpdatePromptMarker(): Promise<void> {
  try {
    await unlink(resolveWindowsUpdatePromptMarkerPath());
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
}

/**
 * Waits for an existing background update helper to finish.
 *
 * @returns Resolves once the lock is released or the wait times out.
 */
async function waitForPreparedRequiredUpdateLock(): Promise<void> {
  const lockPath = resolvePreparedRequiredUpdateLockPath();
  for (let index = 0; index < 600; index += 1) {
    if (!existsSync(lockPath)) {
      return;
    }
    await delay(200);
  }
}

/**
 * Waits for the just-started background update helper to create its lock.
 *
 * @returns True when the lock appears; false on timeout.
 */
async function waitForPreparedRequiredUpdateLockStart(): Promise<boolean> {
  const lockPath = resolvePreparedRequiredUpdateLockPath();
  for (let index = 0; index < 20; index += 1) {
    if (existsSync(lockPath)) {
      return true;
    }
    await delay(100);
  }
  return false;
}

/**
 * When the background update has been completed by the previous exit, opens the newly installed app
 * and exits the current old process.
 *
 * @returns Resolves once the new version of the app has been opened.
 */
async function reopenInstalledAppAfterPreparedUpdate(): Promise<boolean> {
  if (process.platform === "win32") {
    await writePackagedStartupLog(`boot:prepared-required-update reopen ${process.execPath}`);
    await delay(WINDOWS_PREPARED_UPDATE_RELAUNCH_DELAY_MS);
    const opener = spawn(process.execPath, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: false
    });
    opener.unref();
    setTimeout(() => {
      app.exit(0);
    }, 100);
    return true;
  }

  if (process.platform === "darwin") {
    const destinationAppPath = resolveMacUpdateDestinationAppPath();
    if (!destinationAppPath) {
      return false;
    }

    await writePackagedStartupLog(`boot:prepared-required-update reopen ${destinationAppPath}`);
    await new Promise<void>((resolve, reject) => {
      const opener = spawn("/usr/bin/open", ["-n", destinationAppPath], { stdio: "ignore" });
      opener.once("error", reject);
      opener.once("close", code => code === 0 ? resolve() : reject(new Error(`Memmy open failed (${code})`)));
    });
    setTimeout(() => {
      app.exit(0);
    }, 100);
    return true;
  }

  return false;
}

/**
 * Promise-based delay.
 *
 * @param milliseconds The delay in milliseconds.
 * @returns Resolves once the delay elapses.
 */
async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, milliseconds);
  });
}

/**
 * Determines whether the update result is a required update.
 *
 * @param update The update check result.
 * @returns True when the current version must be updated.
 */
function isRequiredUpdate(update: DesktopUpdateCheckResult): boolean {
  return update.force === true || update.updateMode === "force";
}

/**
 * Determines whether the update should be prepared in the background by the main process.
 *
 * @param update The update check result.
 * @returns True for a silent update or a forced update.
 */
function isManagedBackgroundUpdate(update: DesktopUpdateCheckResult): boolean {
  return update.updateMode === "silent" || isRequiredUpdate(update);
}

/**
 * Resolves whether the target update already has a locally downloaded package.
 *
 * @param downloadUrl The installer package download URL.
 * @param latestVersion The target version.
 * @returns The downloaded installer package path; null when it does not exist.
 */
async function resolvePreparedUpdatePackagePath(downloadUrl: string, latestVersion: string | undefined): Promise<string | null> {
  try {
    const filePath = resolveDownloadedUpdatePath(join(resolveUpdatesDirectory(), resolveUpdatePackageFileName(downloadUrl, latestVersion)));
    await access(filePath, fsConstants.R_OK);
    return filePath;
  } catch {
    return null;
  }
}

/**
 * Downloads the update installer package and hands it to the system to open.
 *
 * @param update The update check result.
 * @returns The installer package's local path and open state.
 */
async function downloadUpdate(
  update: DesktopUpdateCheckResult,
  options: DesktopUpdateDownloadOptions = {},
  progressTarget?: WebContents
): Promise<DesktopUpdateInstallResult> {
  if (localTestProfile) throw new Error('Updates are disabled in the isolated test profile');
  if (update.status !== "available" || !update.downloadUrl) {
    throw new Error("no update package is available");
  }

  const downloadUrl = normalizeHttpUrl(update.downloadUrl);
  const updatesDirectory = resolveUpdatesDirectory();
  await mkdir(updatesDirectory, { recursive: true });
  const filePath = join(updatesDirectory, resolveUpdatePackageFileName(downloadUrl, update.latestVersion));
  await downloadUpdatePackageWithLock(downloadUrl, filePath, progressTarget);
  try {
    await validateWindowsDownloadedUpdate(filePath, update.latestVersion);
  } catch (error) {
    await removeFileIfExists(filePath).catch(() => undefined);
    throw error;
  }
  await stageMacDmgUpdatePackageOrDiscard(filePath, update.latestVersion);

  if (options.openInstaller === false) {
    await writePreparedRequiredUpdate(update, filePath);
    return { filePath, opened: false };
  }

  if (isRequiredUpdate(update)) {
    return openBackgroundUpdateInstaller(filePath);
  }

  return openUpdateInstaller(filePath);
}

async function downloadUpdatePackageWithLock(
  downloadUrl: string,
  filePath: string,
  progressTarget?: WebContents
): Promise<void> {
  const downloadKey = `${downloadUrl}\n${filePath}`;
  const existingDownload = updatePackageDownloadLocks.get(downloadKey);
  if (existingDownload) {
    await existingDownload;
    await emitCompletedUpdateDownloadProgress(downloadUrl, filePath, progressTarget);
    return;
  }

  const downloadTask = (async () => {
    const response = await fetch(downloadUrl, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`update package download failed: ${response.status}`);
    }

    await downloadUpdatePackageToFile(response, filePath, downloadUrl, progressTarget);
  })();

  updatePackageDownloadLocks.set(downloadKey, downloadTask);
  try {
    await downloadTask;
  } finally {
    if (updatePackageDownloadLocks.get(downloadKey) === downloadTask) {
      updatePackageDownloadLocks.delete(downloadKey);
    }
  }
}

async function downloadUpdatePackageToFile(
  response: Response,
  filePath: string,
  downloadUrl: string,
  progressTarget?: WebContents
): Promise<void> {
  const temporaryFilePath = `${filePath}.${process.pid}.${Date.now()}.download`;
  const totalBytes = readDownloadContentLength(response.headers);
  let transferredBytes = 0;
  let downloadCompleted = false;
  let lastPublishedAt = 0;
  let lastPublishedPercent: number | null = null;

  const publishProgress = (force = false) => {
    const currentProgress = createUpdateDownloadProgress(downloadUrl, filePath, transferredBytes, totalBytes);
    const progress = !downloadCompleted && currentProgress.percent === 100
      ? { ...currentProgress, percent: 99 }
      : currentProgress;
    const now = Date.now();
    if (!force && now - lastPublishedAt < 100 && progress.percent === lastPublishedPercent) {
      return;
    }

    lastPublishedAt = now;
    lastPublishedPercent = progress.percent;
    emitUpdateDownloadProgress(progressTarget, progress);
  };

  await removeFileIfExists(temporaryFilePath);
  publishProgress(true);

  try {
    if (!response.body) {
      const buffer = Buffer.from(await response.arrayBuffer());
      transferredBytes = buffer.byteLength;
      await writeFile(temporaryFilePath, buffer);
    } else {
      const reader = response.body.getReader();
      const fileHandle = await open(temporaryFilePath, "w");
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (!value) {
            continue;
          }

          await fileHandle.write(value);
          transferredBytes += value.byteLength;
          publishProgress();
        }
      } finally {
        reader.releaseLock();
        await fileHandle.close().catch(() => undefined);
      }
    }

    const downloadedPackage = await stat(temporaryFilePath);
    if (downloadedPackage.size <= 0) {
      throw new Error("update package download is empty");
    }
    if (downloadedPackage.size !== transferredBytes) {
      throw new Error(`update package write incomplete: ${downloadedPackage.size}/${transferredBytes}`);
    }
    if (totalBytes !== null && downloadedPackage.size !== totalBytes) {
      throw new Error(`update package download incomplete: ${downloadedPackage.size}/${totalBytes}`);
    }

    await removeFileIfExists(filePath);
    await rename(temporaryFilePath, filePath);
    downloadCompleted = true;
    publishProgress(true);
  } catch (error) {
    await removeFileIfExists(temporaryFilePath).catch(() => undefined);
    throw error;
  }
}

function readDownloadContentLength(headers: Headers): number | null {
  const contentEncoding = headers.get("content-encoding")?.trim().toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") {
    return null;
  }

  const value = headers.get("content-length");
  if (!value) {
    return null;
  }

  const bytes = Number.parseInt(value, 10);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

function createUpdateDownloadProgress(
  downloadUrl: string,
  filePath: string,
  transferredBytes: number,
  totalBytes: number | null
): DesktopUpdateDownloadProgress {
  const safeTransferredBytes = Math.max(0, Math.round(transferredBytes));
  const safeTotalBytes = totalBytes && totalBytes > 0 ? Math.round(totalBytes) : null;
  return {
    downloadUrl,
    filePath,
    transferredBytes: safeTransferredBytes,
    totalBytes: safeTotalBytes,
    percent: safeTotalBytes
      ? Math.min(100, Math.max(0, Math.round((safeTransferredBytes / safeTotalBytes) * 100)))
      : null
  };
}

function emitUpdateDownloadProgress(
  progressTarget: WebContents | undefined,
  progress: DesktopUpdateDownloadProgress
): void {
  if (!progressTarget || progressTarget.isDestroyed()) {
    return;
  }

  progressTarget.send(UPDATE_DOWNLOAD_PROGRESS_CHANNEL, progress);
}

async function emitCompletedUpdateDownloadProgress(
  downloadUrl: string,
  filePath: string,
  progressTarget?: WebContents
): Promise<void> {
  if (!progressTarget || progressTarget.isDestroyed()) {
    return;
  }

  const downloadedPackage = await stat(filePath);
  emitUpdateDownloadProgress(progressTarget, createUpdateDownloadProgress(downloadUrl, filePath, downloadedPackage.size, downloadedPackage.size));
}

async function removeFileIfExists(filePath: string): Promise<void> {
  await unlink(filePath).catch((error: unknown) => {
    if (!isMissingFileError(error)) {
      throw error;
    }
  });
}

/**
 * Opens an update installer package already downloaded to this machine.
 *
 * @param filePath The installer package path returned by the main process download.
 * @returns The installer package's local path and open state.
 */
async function openUpdateInstaller(filePath: string): Promise<DesktopUpdateInstallResult> {
  if (localTestProfile) throw new Error('Updates are disabled in the isolated test profile');
  const safeFilePath = resolveDownloadedUpdatePath(filePath);
  await validateWindowsDownloadedUpdate(safeFilePath);
  if (shouldInstallMacDmgUpdateInBackground(safeFilePath)) {
    const result = await installMacDmgUpdateInBackground(safeFilePath);
    if (!result.background) {
      await clearPreparedRequiredUpdate().catch(() => undefined);
    }
    return result;
  }

  if (shouldInstallWindowsUpdateInBackground(safeFilePath)) {
    return installWindowsUpdateInBackground(safeFilePath, {
      quitCurrentApp: true,
      openAfterInstall: true,
      startInstallWindow: true
    });
  }

  const openError = await shell.openPath(safeFilePath);
  if (openError) {
    throw new Error(openError);
  }

  const willQuit = shouldQuitForManualUpdateInstall(safeFilePath);
  if (willQuit) {
    scheduleQuitForManualUpdateInstall();
  }

  await clearPreparedRequiredUpdate().catch(() => undefined);
  return { filePath: safeFilePath, opened: true, willQuit };
}

/**
 * Opens the background update installer during the boot phase.
 *
 * @param filePath The update package path downloaded by the main process.
 * @returns The installer launch result.
 */
async function openBackgroundUpdateInstaller(
  filePath: string,
  options: BackgroundUpdateInstallOptions = { quitCurrentApp: true, openAfterInstall: true }
): Promise<DesktopUpdateInstallResult> {
  const safeFilePath = resolveDownloadedUpdatePath(filePath);
  if (shouldInstallMacDmgUpdateInBackground(safeFilePath)) {
    return installMacDmgUpdateInBackground(safeFilePath, options);
  }

  if (shouldInstallWindowsUpdateInBackground(safeFilePath)) {
    return installWindowsUpdateInBackground(safeFilePath, options);
  }

  return openUpdateInstaller(safeFilePath);
}

/**
 * Determines whether a macOS DMG update can use background replacement.
 *
 * First-time installs still keep the standard DMG drag-and-drop window; only in-app upgrades of an
 * app already running under `/Applications` use background replacement.
 *
 * @param filePath The path of the downloaded update installer package.
 * @returns True when it can be installed in the background.
 */
function shouldInstallMacDmgUpdateInBackground(filePath: string): boolean {
  return process.platform === "darwin"
    && filePath.toLowerCase().endsWith(".dmg")
    && app.isPackaged
    && resolveMacUpdateDestinationAppPath() !== null;
}

/**
 * Determines whether a Windows installer package can use silent background installation.
 *
 * @param filePath The path of the downloaded update installer package.
 * @returns True when it can be installed in the background.
 */
function shouldInstallWindowsUpdateInBackground(filePath: string): boolean {
  return process.platform === "win32" && filePath.toLowerCase().endsWith(".exe") && app.isPackaged;
}

/** Signed installed apps retain their publisher; only a packaged unsigned marker permits local tests. */
async function validateWindowsDownloadedUpdate(filePath: string, expectedVersion?: string): Promise<WindowsUpdateVerification | undefined> {
  if (process.platform !== "win32" || !app.isPackaged) return undefined;
  if (!filePath.toLowerCase().endsWith(".exe")) throw new Error("Windows updates require a Memmy executable installer");
  return validateWindowsUpdateInstaller({
    installerPath: filePath,
    currentExecutable: process.execPath,
    currentVersion: resolveDesktopAppVersion(),
    expectedVersion,
    packagedManifest: readCurrentDesktopEditionManifest(),
  });
}

/** Keep automatic updates on the installed architecture and signing identity. */
function macUpdateValidationOptions(expectedVersion?: string): MacUpdateValidationOptions {
  if (process.arch !== "arm64" && process.arch !== "x64") {
    throw new Error("Unsupported macOS update architecture");
  }
  const details = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=4", resolveCurrentAppBundlePath()], {
    encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"]
  });
  let allowUnsigned = false;
  try {
    allowUnsigned = (JSON.parse(readCurrentDesktopEditionManifest() ?? "{}") as { signing?: unknown }).signing === "unsigned";
  } catch { /* Missing or malformed markers must use release signing policy. */ }
  if ((details.error || details.status !== 0) && !allowUnsigned) {
    throw new Error("Cannot verify the current macOS app signing identity");
  }
  const teamIdentifier = details.stderr.match(/^TeamIdentifier=([A-Z0-9]+)$/mu)?.[1] ?? null;
  if (!teamIdentifier && !allowUnsigned) throw new Error("Signed macOS app has no signing team identifier");
  return { architecture: process.arch, teamIdentifier, allowUnsigned, currentVersion: resolveDesktopAppVersion(), expectedVersion };
}

/**
 * Installs a macOS DMG update in the background.
 *
 * The main process cannot reliably replace its own bundle while running, so we launch a temporary
 * helper. If the app was pre-expanded during the download phase, the helper just waits for the old
 * app to exit, then quickly replaces it and reopens as needed. When there is no staged app, the
 * fallback path of mounting the DMG, copying, and replacing is kept.
 *
 * @param filePath The path of the downloaded DMG.
 * @returns The background install launch result.
 */
async function installMacDmgUpdateInBackground(
  filePath: string,
  options: BackgroundUpdateInstallOptions = { quitCurrentApp: true, openAfterInstall: true }
): Promise<DesktopUpdateInstallResult> {
  const updatesDirectory = resolveUpdatesDirectory();
  await mkdir(updatesDirectory, { recursive: true });
  const destinationAppPath = resolveMacUpdateDestinationAppPath();
  if (!destinationAppPath) {
    throw new Error("Cannot resolve installed Memmy.app path for background update");
  }
  const token = randomUUID();
  const helperPath = join(updatesDirectory, `install-mac-update-${token}.zsh`);
  const logPath = join(updatesDirectory, "mac-update-install.log");
  const markerPath = resolvePreparedRequiredUpdatePath();
  const stagedAppPath = resolveStagedMacUpdateAppPath(filePath);
  const stagedReadyPath = resolveStagedMacUpdateReadyPath(filePath);
  const stagedAppArg = existsSync(stagedAppPath) && existsSync(stagedReadyPath) ? stagedAppPath : "";
  const stagedReadyArg = stagedAppArg ? stagedReadyPath : "";
  await writeFile(helperPath, createMacDmgUpdateInstallScript(macUpdateValidationOptions(options.expectedVersion)), { mode: 0o700 });
  await chmod(helperPath, 0o700).catch(() => undefined);

  const helper = spawn("/bin/zsh", [helperPath, filePath, destinationAppPath, logPath, String(process.pid), options.openAfterInstall ? "1" : "0",
    markerPath, stagedAppArg, stagedReadyArg, token, resolveDefaultDesktopDisplayLanguage()
  ], {
    detached: true,
    stdio: "ignore"
  });
  try {
    await waitForMacUpdateHelper(helper, `${markerPath}.lock`, token);
  } catch (error) {
    if (!options.openAfterInstall) {
      await writePackagedStartupLog(`quit:prepared-required-update lock-start-timeout-or-failure ${formatStartupError(error)}`);
    }
    throw error;
  }
  helper.unref();
  isManagedUpdateInstallerRunning = true;
  if (options.openAfterInstall && helper.pid) {
    showUpdateInstallSplashWindow(options.expectedVersion, helper.pid);
  }
  if (options.quitCurrentApp) {
    scheduleQuitForManualUpdateInstall();
  }
  return { filePath, opened: false, willQuit: options.quitCurrentApp, background: true };
}

/**
 * Resolves the app bundle path that a macOS background update should replace.
 *
 * An unsigned test build may, due to App Translocation, have a current execution path that is not
 * under `/Applications`; but as long as the user has already drag-installed `/Applications/Memmy.app`,
 * that official install location should still be the one replaced.
 *
 * @returns The app path that can be replaced in the background; null when the install location cannot be confirmed.
 */
function resolveMacUpdateDestinationAppPath(): string | null {
  if (process.platform !== "darwin") {
    return null;
  }

  const currentAppPath = resolveCurrentAppBundlePath();
  if (currentAppPath.startsWith("/Applications/")) {
    return currentAppPath;
  }

  const installedMemmyAppPath = "/Applications/Memmy.app";
  if (existsSync(installedMemmyAppPath)) {
    return installedMemmyAppPath;
  }

  const applicationsAppPath = join("/Applications", basename(currentAppPath));
  return existsSync(applicationsAppPath) ? applicationsAppPath : null;
}


/**
 * Pre-expands the app bundle inside the macOS DMG, reducing the blank window time during the actual
 * exit-and-replace.
 *
 * @param filePath The path of the downloaded DMG.
 * @returns Resolves once pre-expansion completes.
 */
async function stageMacDmgUpdatePackage(filePath: string, expectedVersion?: string): Promise<void> {
  if (!shouldInstallMacDmgUpdateInBackground(filePath)) {
    return;
  }

  const stagedAppPath = resolveStagedMacUpdateAppPath(filePath);
  const stagedReadyPath = resolveStagedMacUpdateReadyPath(filePath);
  if (existsSync(stagedAppPath) && existsSync(stagedReadyPath)) {
    return;
  }
  const helperPath = join(resolveUpdatesDirectory(), `stage-mac-update-${Date.now()}.zsh`);
  const logPath = join(resolveUpdatesDirectory(), "mac-update-install.log");
  await writeFile(helperPath, createMacDmgUpdateStageScript(macUpdateValidationOptions(expectedVersion)), { mode: 0o700 });
  await chmod(helperPath, 0o700).catch(() => undefined);
  try {
    await runHelperScript(helperPath, [filePath, stagedAppPath, stagedReadyPath, logPath]);
  } finally {
    await removeFileIfExists(helperPath).catch(() => undefined);
  }
}

async function stageMacDmgUpdatePackageWithLock(filePath: string, expectedVersion?: string): Promise<void> {
  const safeFilePath = resolveDownloadedUpdatePath(filePath);
  const existingPreparation = updatePackagePreparationLocks.get(safeFilePath);
  if (existingPreparation) {
    await existingPreparation;
    return;
  }

  const preparation = stageMacDmgUpdatePackage(safeFilePath, expectedVersion);
  updatePackagePreparationLocks.set(safeFilePath, preparation);
  try {
    await preparation;
  } finally {
    if (updatePackagePreparationLocks.get(safeFilePath) === preparation) {
      updatePackagePreparationLocks.delete(safeFilePath);
    }
  }
}

async function stageMacDmgUpdatePackageOrDiscard(filePath: string, expectedVersion?: string): Promise<void> {
  if (!shouldInstallMacDmgUpdateInBackground(filePath)) {
    return;
  }

  try {
    await stageMacDmgUpdatePackageWithLock(filePath, expectedVersion);
  } catch (error) {
    console.warn("mac update package staging failed:", error);
    await writePackagedStartupLog(`mac-update-stage failed\n${formatStartupError(error)}`).catch(() => undefined);
    await Promise.all([
      removeFileIfExists(filePath).catch(() => undefined),
      rm(resolveStagedMacUpdateAppPath(filePath), { recursive: true, force: true }).catch(() => undefined),
      removeFileIfExists(resolveStagedMacUpdateReadyPath(filePath)).catch(() => undefined)
    ]);
    throw error;
  }
}

/**
 * Resolves the pre-expanded app path for a macOS update package.
 *
 * @param filePath The path of the downloaded DMG.
 * @returns The staged app path within the updates directory.
 */
function resolveStagedMacUpdateAppPath(filePath: string): string {
  const safeFilePath = resolveDownloadedUpdatePath(filePath);
  const stageName = basename(safeFilePath).replace(/\.[^.]+$/, "");
  return join(resolveUpdatesDirectory(), `${stageName}.staged.app`);
}

/**
 * Resolves the pre-expansion completion marker for a macOS update package.
 *
 * The staged app directory can only be used by the install script once the ready file exists,
 * preventing the install script from picking up a half-finished bundle.
 *
 * @param filePath The path of the downloaded DMG.
 * @returns The ready file path corresponding to the staged app.
 */
function resolveStagedMacUpdateReadyPath(filePath: string): string {
  return `${resolveStagedMacUpdateAppPath(filePath)}.ready`;
}


/**
 * Runs a temporary helper script and waits for the result.
 *
 * @param helperPath The helper script path.
 * @param args The helper arguments.
 * @returns Resolves when the helper exits normally.
 */
async function runHelperScript(helperPath: string, args: string[]): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const helper = spawn("/bin/zsh", [helperPath, ...args], { stdio: "ignore" });
    helper.once("error", reject);
    helper.once("close", (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      reject(new Error(`helper script exited with code ${code ?? "unknown"}`));
    });
  });
}

class WindowsUpdateHandoffError extends Error {}

/**
 * Silently installs a Windows update in the background.
 *
 * @param filePath The path of the downloaded NSIS installer package.
 * @returns The background install launch result.
 */
async function installWindowsUpdateInBackground(
  filePath: string,
  options: BackgroundUpdateInstallOptions & { startInstallWindow?: boolean }
): Promise<DesktopUpdateInstallResult> {
  const verification = await validateWindowsDownloadedUpdate(filePath, options.expectedVersion);
  if (!verification) throw new Error("Cannot validate the Windows update installer");
  const updatesDirectory = resolveUpdatesDirectory();
  const attemptId = randomUUID();
  const helperPath = join(updatesDirectory, `install-win-update-${attemptId}.ps1`);
  const launcherPath = join(updatesDirectory, `launch-win-update-${attemptId}.ps1`);
  const pendingPath = `${helperPath}.pending`;
  const readyPath = `${helperPath}.ready`;
  const logPath = join(updatesDirectory, "win-update-install.log");
  try {
    await mkdir(updatesDirectory, { recursive: true });
    await writeFile(helperPath, windowsUpdatePowerShellFile(createWindowsUpdateInstallScript(verification)), { mode: 0o700 });
    await writeFile(launcherPath, createWindowsUpdateLauncherFile([
      windowsUpdatePowerShellExecutable(),
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-WindowStyle",
      "Hidden",
      "-File",
      helperPath,
      filePath,
      process.execPath,
      logPath,
      String(process.pid),
      options.openAfterInstall ? "1" : "0",
      resolvePreparedRequiredUpdatePath(),
      verification.version,
      ...(options.startInstallWindow ? ["-ShowProgressWindow"] : [])
    ]));
    await appendFile(logPath, `[${new Date().toISOString()}] queued Memmy Windows update helper "${helperPath}"\n`).catch(() => undefined);
    await writeFile(pendingPath, "", { flag: "wx", mode: 0o600 });
    // The short-lived launcher must stay attached. The install helper it starts outlives Memmy.
    const launcher = spawn(windowsUpdatePowerShellExecutable(), [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", launcherPath
    ], { stdio: "ignore", windowsHide: true });
    await waitForWindowsUpdateLauncher(launcher, readyPath);
    // Even a silent install can receive a subsequent user-initiated shortcut click.
    await writeWindowsUpdatePromptLanguage(resolveWindowsUpdatePromptLanguageFromAppSettings()).catch(() => undefined);
    if (options.showUpdatePrompt) {
      await writeWindowsUpdatePromptMarker();
    } else {
      await clearWindowsUpdatePromptMarker().catch(() => undefined);
    }
    await rename(readyPath, `${readyPath}.accepted`);
  } catch (error) {
    // Revoke the offer first, then any ready token the helper claimed just before cancellation.
    await rm(pendingPath, { force: true }).catch(() => undefined);
    await rm(readyPath, { force: true }).catch(() => undefined);
    await Promise.allSettled([rm(launcherPath, { force: true }), rm(helperPath, { force: true })]);
    await appendFile(logPath, `[${new Date().toISOString()}] failed to start Memmy Windows update helper: ${String(error)}; launcher log: ${launcherPath}.log\n`).catch(() => undefined);
    throw new WindowsUpdateHandoffError(`Windows update helper did not take over: ${String(error)}`, { cause: error });
  }
  isManagedUpdateInstallerRunning = true;
  if (options.quitCurrentApp) {
    scheduleQuitForManualUpdateInstall();
  }
  return { filePath, opened: false, willQuit: options.quitCurrentApp, background: true };
}

function createWindowsUpdateInstallScript(verification: WindowsUpdateVerification): string {
  return `param(
  [string]$Installer,
  [string]$AppExe,
  [string]$LogPath,
  [string]$AppPid,
  [string]$OpenAfterInstall,
  [string]$MarkerPath,
  [string]$ExpectedVersion,
  [switch]$ShowProgressWindow
)

$ErrorActionPreference = 'Continue'
$installExit = 0
$handoffAccepted = $false
$lockPath = ''
$lockAcquired = $false
$promptMarkerPath = ''
if ($MarkerPath) {
  $lockPath = "$MarkerPath.lock"
  $promptMarkerPath = "$MarkerPath.prompt"
}

${createWindowsUpdateVerificationScript(verification)}

function Write-MemmyUpdateLog([string]$Message) {
  Add-Content -LiteralPath $LogPath -Value ("[{0}] {1}" -f (Get-Date), $Message)
}

function Send-MemmyUpdateFailure {
  try {
    $signal = [Threading.EventWaitHandle]::OpenExisting('Local\\MemmyUpdateFailed')
    try { [void]$signal.Set() } finally { $signal.Dispose() }
  } catch { }
}

function Start-MemmyAfterUpdate([string]$ExePath, [string]$WorkingDir) {
  for ($attempt = 1; $attempt -le 12; $attempt++) {
    if (Test-Path -LiteralPath $ExePath) {
      try {
        Write-MemmyUpdateLog ('starting app attempt ' + $attempt)
        Start-Process -FilePath $ExePath -WorkingDirectory $WorkingDir -WindowStyle Normal -ErrorAction Stop
        return $true
      } catch {
        Write-MemmyUpdateLog ('start app failed: ' + ($_ | Out-String))
      }
    } else {
      Write-MemmyUpdateLog ('app exe not ready for start attempt ' + $attempt)
    }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

try {
  Write-MemmyUpdateLog 'starting Memmy background update'
  Write-MemmyUpdateLog "installer $Installer"
  Write-MemmyUpdateLog "app $AppExe"
  Write-MemmyUpdateLog "expected version $ExpectedVersion"

  if ($lockPath) {
    try {
      New-Item -ItemType Directory -Path $lockPath -ErrorAction Stop | Out-Null
      $lockAcquired = $true
    } catch {
      Write-MemmyUpdateLog 'another Memmy update installer is already running'
      exit 0
    }
  }

  if ($lockAcquired) {
    $reopenOffer = Join-Path $lockPath 'reopen-on-click'
    $reopenRequest = Join-Path $lockPath 'reopen-requested'
    try {
      $owner = @{ pid = $PID; started = (Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o'); targetVersion = $MemmyVerifiedUpdateVersion }
      [IO.File]::WriteAllText($reopenOffer, ($owner | ConvertTo-Json -Compress))
    } catch {
      Write-MemmyUpdateLog ('shortcut reopen unavailable: ' + $_.Exception.Message)
    }
  }

  # Only the helper holding the update lock can acknowledge this attempt. If Memmy
  # timed out, the pending token is gone and a late helper must not run Setup.
  $readyPath = "$PSCommandPath.ready"
  $acceptedPath = "$readyPath.accepted"
  [System.IO.File]::Move("$PSCommandPath.pending", $readyPath)
  $handoffDeadline = [DateTime]::UtcNow.AddSeconds(30)
  while ([System.IO.File]::Exists($readyPath)) {
    if ([DateTime]::UtcNow -ge $handoffDeadline -or -not (Get-Process -Id $AppPid -ErrorAction SilentlyContinue)) {
      [System.IO.File]::Delete($readyPath)
      break
    }
    Start-Sleep -Milliseconds 100
  }
  if (-not [System.IO.File]::Exists($acceptedPath)) { throw 'Memmy did not confirm this update handoff' }
  $handoffAccepted = $true
  [System.IO.File]::Delete($acceptedPath)

  # Launch from the helper that outlives Electron. A detached PowerShell
  # spawned by the old desktop can exit successfully without running the script.
  if ($ShowProgressWindow -and $OpenAfterInstall -eq '1') {
    try {
      $prompt = Join-Path $env:LOCALAPPDATA 'Memmy\\launcher\\MemmyUpdatePrompt.ps1'
      $language = Join-Path (Split-Path -Parent $MarkerPath) 'update-prompt-language.txt'
      if (-not (Test-Path -LiteralPath $prompt -PathType Leaf)) { throw 'update prompt script missing' }
      $promptArgs = @('-STA', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
        '-File', ('"' + $prompt + '"'), '-Mode', 'Reopening', '-LockPath', ('"' + $lockPath + '"'),
        '-LanguagePath', ('"' + $language + '"'), '-TargetVersion', $MemmyVerifiedUpdateVersion)
      $progress = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $promptArgs -WindowStyle Hidden -PassThru -ErrorAction Stop
      Write-MemmyUpdateLog ('started update prompt pid=' + $progress.Id)
    } catch {
      Write-MemmyUpdateLog ('update prompt unavailable: ' + $_.Exception.Message)
    }
  }

  $appDir = Split-Path -Parent $AppExe
  Write-MemmyUpdateLog "install dir $appDir"

  # The app launches memory-service with the same Memmy.exe binary (run-as-node).
  # Only the PID handed off by the app identifies the process that must exit; a
  # path-wide scan would mistake a memory-service child/orphan for the app.
  $appProcessId = 0
  [void][int]::TryParse($AppPid, [ref]$appProcessId)
  function Get-MemmyUpdateAppProcesses {
    if ($appProcessId -le 0) {
      return @()
    }
    return @(Get-Process -Id $appProcessId -ErrorAction SilentlyContinue)
  }

  if ($appProcessId -gt 0) {
    Write-MemmyUpdateLog ('waiting for handed-off app PID; ignoring memory-service descendants: ' + $appProcessId)
    $deadline = (Get-Date).AddSeconds(60)
    do {
      $running = @(Get-MemmyUpdateAppProcesses)
      if ($running.Count -eq 0) {
        break
      }
      Start-Sleep -Milliseconds ${WINDOWS_UPDATE_INSTALL_PROCESS_POLL_MS}
    } while ((Get-Date) -lt $deadline)
  } else {
    Write-MemmyUpdateLog 'app PID unavailable; continuing without a path-wide process scan'
  }

  $running = @(Get-MemmyUpdateAppProcesses)
  if ($running.Count -eq 0) {
    Write-MemmyUpdateLog 'all handed-off app processes exited'
  }

  $runningBeforeInstall = @(Get-MemmyUpdateAppProcesses)

  if ($runningBeforeInstall.Count -gt 0) {
    Write-MemmyUpdateLog ('app processes still running before install; waiting: ' + (($runningBeforeInstall | ForEach-Object { $_.Id }) -join ','))
    $deadline = (Get-Date).AddSeconds(120)
    do {
      Start-Sleep -Milliseconds ${WINDOWS_UPDATE_INSTALL_PROCESS_POLL_MS}
      $runningBeforeInstall = @(Get-MemmyUpdateAppProcesses)
      if ($runningBeforeInstall.Count -eq 0) {
        Write-MemmyUpdateLog 'app processes exited before install'
        break
      }
    } while ((Get-Date) -lt $deadline)
  }

  if ($runningBeforeInstall.Count -gt 0) {
    Write-MemmyUpdateLog ('app processes still running; update cannot start safely: ' + (($runningBeforeInstall | ForEach-Object { $_.Id }) -join ','))
    $installExit = 5
  } elseif (-not (Test-Path -LiteralPath $Installer)) {
    Write-MemmyUpdateLog 'installer missing'
    $installExit = 2
  } elseif (-not $appDir) {
    Write-MemmyUpdateLog 'install dir missing'
    $installExit = 3
  } else {
    # Recheck the pinned bytes and publisher while holding a read handle; do
    # this before running the installer and never request an elevated fallback.
    Assert-MemmyUpdateInstaller $Installer
    if (Test-Path -LiteralPath $AppExe) {
      $beforeVersion = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($AppExe)
      Write-MemmyUpdateLog ('before fileVersion=' + $beforeVersion.FileVersion + '; productVersion=' + $beforeVersion.ProductVersion)
    }

    $arguments = @('/S', '--updated', '/currentuser', ('/D=' + $appDir))
    $installerProcess = Start-Process -FilePath $Installer -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden
    $installExit = if ($null -eq $installerProcess.ExitCode) { 0 } else { $installerProcess.ExitCode }

    if (Test-Path -LiteralPath $AppExe) {
      $afterVersion = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($AppExe)
      Write-MemmyUpdateLog ('after fileVersion=' + $afterVersion.FileVersion + '; productVersion=' + $afterVersion.ProductVersion)
    }

    if ($installExit -eq 0) {
      if (-not (Test-Path -LiteralPath $AppExe)) {
        Write-MemmyUpdateLog 'installed exe missing after install'
        $installExit = 4
      } else {
        $version = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($AppExe)
        $actual = Get-MemmyUpdateExecutableVersion $version
        Write-MemmyUpdateLog ('expected version=' + $ExpectedVersion + '; actual version=' + $actual)
        if (-not $actual -or -not (Test-MemmyExactUpdateVersion $actual $MemmyVerifiedUpdateVersion)) {
          $installExit = 4
        }
      }
    }
  }

  Write-MemmyUpdateLog "installer exit $installExit"
  if ($installExit -eq 0 -and $MarkerPath) {
    Remove-Item -LiteralPath $MarkerPath -Force -ErrorAction SilentlyContinue
  }
} catch {
  Write-MemmyUpdateLog ('unexpected error: ' + ($_ | Out-String))
  $installExit = 1
} finally {
  if ($null -ne $MemmyInstallerVerificationHandle) {
    $MemmyInstallerVerificationHandle.Dispose()
  }
  if ($lockAcquired -and $promptMarkerPath) {
    Remove-Item -LiteralPath $promptMarkerPath -Force -ErrorAction SilentlyContinue
  }
  if ($lockAcquired -and $lockPath) {
    # Deleting the offer races atomically with the shortcut's rename. Never
    # carry an old request into a retry, even when this install failed.
    Remove-Item -LiteralPath $reopenOffer -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $reopenRequest -PathType Leaf) {
      $OpenAfterInstall = '1'
      Remove-Item -LiteralPath $reopenRequest -Force -ErrorAction SilentlyContinue
    }
    # NSIS returns 1602 when it hands the install to the compatibility relay.
    # Only that relay knows the final result. A silent install has no listener.
    if ($handoffAccepted -and $installExit -notin @(0, 1602)) {
      Send-MemmyUpdateFailure
    }
    Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
}

if ($installExit -eq 0 -and $OpenAfterInstall -eq '1') {
  $started = Start-MemmyAfterUpdate -ExePath $AppExe -WorkingDir $appDir
  if (-not $started) {
    Write-MemmyUpdateLog 'failed to start app after install'
    Send-MemmyUpdateFailure
  }
}
exit $installExit
`;
}

/**
 * Determines whether the current app needs to quit after opening the update installer package.
 *
 * In non-background install scenarios, a macOS DMG still requires the user to drag the new app into
 * /Applications.
 *
 * @param filePath The path of the downloaded update installer package.
 * @returns True when the current app needs to quit.
 */
function shouldQuitForManualUpdateInstall(filePath: string): boolean {
  return process.platform === "darwin" && filePath.toLowerCase().endsWith(".dmg");
}

/**
 * Delays quitting the current app so Finder has time to open the DMG window before we release
 * /Applications/Memmy.app.
 *
 * @returns Nothing.
 */
function scheduleQuitForManualUpdateInstall(): void {
  setTimeout(() => {
    isQuitting = true;
    stopMemoryServiceForCurrentQuit = readStopMemoryServiceOnExitSetting();
    const forceExitDelayMs = process.platform === "win32" ? WINDOWS_UPDATE_INSTALL_FORCE_EXIT_DELAY_MS : UPDATE_INSTALL_FORCE_EXIT_DELAY_MS;
    if (process.platform === "win32") {
      hideAppShellForQuit();
      runtimeServices?.terminateSync({ stopMemory: stopMemoryServiceForCurrentQuit });
      app.exit(0);
      return;
    }
    app.quit();
    if (!updateInstallForceExitTimer) {
      updateInstallForceExitTimer = setTimeout(() => {
        // Apply the same service-lifecycle choice even if update shutdown needs a forced exit.
        runtimeServices?.terminateSync({ stopMemory: stopMemoryServiceForCurrentQuit });
        app.exit(0);
      }, forceExitDelayMs);
      updateInstallForceExitTimer.unref?.();
    }
  }, process.platform === "win32" ? WINDOWS_UPDATE_INSTALL_QUIT_DELAY_MS : UPDATE_INSTALL_QUIT_DELAY_MS);
}

/**
 * The download directory for update installer packages.
 *
 * @returns The local update package directory.
 */
function resolveUpdatesDirectory(): string {
  return windowsDataLayout?.updatesPath ?? join(app.getPath("userData"), "updates");
}

/**
 * Parses the version number from an update package / pre-expanded app file name.
 *
 * File names look like `Memmy-0.0.2-darwin-arm64-cn-unsigned.dmg` / `...-unsigned.staged.app`.
 *
 * @param fileName The file name.
 * @returns The version number (e.g. "0.0.2"); null when it cannot be parsed.
 */
/**
 * Collects the installer package paths that the current update task still needs to keep.
 *
 * @returns The set of updates-directory paths to skip during cleanup.
 */
async function collectProtectedUpdatePaths(): Promise<Set<string>> {
  const protectedPaths = new Set<string>();
  const preparedUpdate = await readPreparedRequiredUpdate().catch(() => null);
  if (!preparedUpdate) {
    return protectedPaths;
  }

  try {
    const safeFilePath = resolveDownloadedUpdatePath(preparedUpdate.filePath);
    protectedPaths.add(resolve(safeFilePath));
    if (process.platform === "darwin" && safeFilePath.toLowerCase().endsWith(".dmg")) {
      const stagedAppPath = resolveStagedMacUpdateAppPath(safeFilePath);
      protectedPaths.add(resolve(stagedAppPath));
      protectedPaths.add(resolve(resolveStagedMacUpdateReadyPath(safeFilePath)));
      protectedPaths.add(resolve(`${stagedAppPath}.tmp`));
    }
  } catch {
    // When the marker is abnormal, do not widen the cleanup scope, to avoid deleting by mistake.
  }

  return protectedPaths;
}

/**
 * Startup fallback cleanup: deletes installer packages and pre-expanded apps in the updates
 * directory that are no longer needed.
 *
 * Cleanup happens after the new app has already started: the current version and older installer
 * packages can be cleaned up; packages being installed or awaiting install are protected by the
 * marker/lock. Only installer packages (.exe/.dmg) and pre-expanded apps (.staged.app) are cleaned;
 * helper/log/lock files are managed by their own flows. Delete failures are ignored.
 *
 * @returns Resolves once cleanup completes; any exception is only logged and does not affect startup.
 */
async function pruneUpdatesDirectory(): Promise<void> {
  try {
    if (isManagedUpdateInstallerRunning || existsSync(resolvePreparedRequiredUpdateLockPath())) {
      return;
    }
    const updatesDirectory = resolveUpdatesDirectory();
    let entries: string[];
    try {
      entries = await readdir(updatesDirectory);
    } catch {
      return; // The directory does not exist; no cleanup needed
    }
    const currentVersion = resolveDesktopAppVersion();
    const protectedPaths = await collectProtectedUpdatePaths();
    for (const entry of entries) {
      if (!/\.(exe|dmg)$/iu.test(entry) && !entry.endsWith(".staged.app")) {
        continue; // Only clean installer packages and pre-expanded apps
      }
      const fullPath = join(updatesDirectory, entry);
      if (protectedPaths.has(resolve(fullPath))) {
        continue;
      }
      const packageVersion = parseUpdatePackageVersion(entry);
      // Version cannot be parsed, or is higher than the currently running version → keep.
      if (!packageVersion || compareVersionSegments(packageVersion, currentVersion) > 0) {
        continue;
      }
      await rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
      if (entry.endsWith(".staged.app")) {
        await rm(`${fullPath}.ready`, { force: true }).catch(() => undefined);
        await rm(`${fullPath}.tmp`, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  } catch (error) {
    console.warn("prune updates directory skipped:", error);
  }
}

/**
 * Removes obsolete Windows installer caches after a successful boot. These paths contain copied
 * installers and relay helpers, not account or memory data. An active unified update lock always
 * suppresses cleanup so recovery still has every file it needs.
 */
async function pruneWindowsLegacyUpdateCaches(): Promise<void> {
  if (process.platform !== "win32" || !app.isPackaged || !windowsDataLayout) return;
  const relayLockPath = resolveWindowsUpgradeRelayLockPath();
  if (!relayLockPath || existsSync(relayLockPath)) return;

  const legacyUserDataUpdatesPath = join(app.getPath("userData"), "updates");
  if (resolve(legacyUserDataUpdatesPath).toLowerCase() !== resolve(windowsDataLayout.updatesPath).toLowerCase()) {
    await rm(legacyUserDataUpdatesPath, { recursive: true, force: true }).catch(() => undefined);
  }

  const stagingRoot = dirname(relayLockPath);
  const stagingEntries = await readdir(stagingRoot).catch(() => []);
  await Promise.all(stagingEntries
    .filter((entry) => entry.toLowerCase() !== "active.lock")
    .map((entry) => rm(join(stagingRoot, entry), { recursive: true, force: true }).catch(() => undefined)));

  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (localAppData) {
    await rm(join(localAppData, "@memmydesktop-updater"), { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Restricts the renderer to only opening update packages inside the main process download directory.
 *
 * @param filePath The file path sent back by the renderer.
 * @returns The normalized safe path.
 */
function resolveDownloadedUpdatePath(filePath: string): string {
  const updatesDirectory = resolve(resolveUpdatesDirectory());
  const candidatePath = resolve(filePath);
  if (candidatePath !== updatesDirectory && !candidatePath.startsWith(`${updatesDirectory}${sep}`)) {
    throw new Error("update installer path is outside the update directory");
  }
  return candidatePath;
}

/**
 * Reads and validates the update manifest URL.
 *
 * @returns A usable manifest URL; null when it is not configured.
 */
function resolveUpdateManifestUrl(): string | null {
  const url = new URL(normalizeHttpUrl(DEFAULT_UPDATE_MANIFEST_URL));
  url.searchParams.set("platformType", resolveCurrentDesktopPlatformType());
  url.searchParams.set("version", resolveDesktopAppVersion());
  return url.toString();
}

/**
 * Reads the update manifest from the cloud's unified response envelope.
 *
 * @param value The remote response in `{ code, data, message }` format.
 * @returns The manifest for the update logic to read.
 */
function readUpdateEnvelopeManifest(value: unknown): unknown {
  if (!isRecord(value)) {
    return {};
  }

  if (value.code !== 0) {
    throw new Error("update manifest response code is not ok");
  }

  return readManifestRecord(value, "data") ?? {};
}

/**
 * Selects the download URL for the current platform and architecture from the manifest.
 *
 * @param manifest The remote update manifest.
 * @returns The download URL; null when the manifest does not provide one.
 */
function resolveUpdateDownloadUrl(manifest: unknown): string | null {
  const downloads = readManifestRecord(manifest, "downloads");
  if (!downloads) {
    return null;
  }

  for (const key of buildUpdateDownloadKeys()) {
    const value = downloads[key];
    if (typeof value === "string" && value.trim()) {
      return normalizeHttpUrl(value);
    }
  }

  return null;
}

/**
 * Resolves the update installer package file name.
 *
 * @param downloadUrl The installer package URL.
 * @param latestVersion The latest version number.
 * @returns A safe local file name.
 */
function resolveUpdatePackageFileName(downloadUrl: string, latestVersion: string | undefined): string {
  const urlPathName = new URL(downloadUrl).pathname;
  const urlFileName = basename(urlPathName);
  if (/^[a-zA-Z0-9._+-]+$/u.test(urlFileName) && urlFileName.includes(".")) {
    return urlFileName;
  }

  const version = (latestVersion ?? resolveDesktopAppVersion()).replace(/[^a-zA-Z0-9._+-]/gu, "");
  return `Memmy-${version}-${process.platform}-${process.arch}${resolveUpdatePackageExtension()}`;
}

/**
 * The default installer package extension for the current platform.
 *
 * @returns The installer package extension.
 */
function resolveUpdatePackageExtension(): string {
  if (process.platform === "darwin") {
    return ".dmg";
  }
  if (process.platform === "win32") {
    return ".exe";
  }
  return ".zip";
}

/**
 * Generates the unique download key for the current installer package.
 *
 * @returns The full platformType that can be matched in the manifest downloads.
 */
function buildUpdateDownloadKeys(): string[] {
  return [resolveCurrentDesktopPlatformType()];
}

/**
 * Reads a string field from the manifest.
 *
 * @param value The raw manifest value.
 * @param key The field name.
 * @returns A non-empty string; null when it does not exist.
 */
function readManifestString(value: unknown, key: string): string | null {
  if (!isRecord(value)) {
    return null;
  }

  const raw = value[key];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/**
 * Reads the update mode from the manifest.
 *
 * @param value The raw manifest value.
 * @returns A supported update mode; undefined when it is missing or invalid.
 */
function readUpdateMode(value: unknown): DesktopUpdateMode | undefined {
  const updateMode = readManifestString(value, "updateMode");
  return updateMode === "manual" || updateMode === "silent" || updateMode === "force" ? updateMode : undefined;
}

/**
 * Reads an object field from the manifest.
 *
 * @param value The raw manifest value.
 * @param key The field name.
 * @returns The object field; null when it does not exist.
 */
function readManifestRecord(value: unknown, key: string): Record<string, unknown> | null {
  if (!isRecord(value)) {
    return null;
  }

  const raw = value[key];
  return isRecord(raw) ? raw : null;
}

/**
 * Determines whether an unknown value is a plain object.
 *
 * @param value The value to check.
 * @returns True when it is an object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the system microphone permission status.
 *
 * @returns The normalized microphone permission status.
 */
function getMicrophoneAccessStatus(): MicrophoneAccessStatus {
  try {
    return normalizeMicrophoneAccessStatus(systemPreferences.getMediaAccessStatus("microphone") as ElectronMediaAccessStatus);
  } catch {
    return "unsupported";
  }
}

/**
 * Requests system microphone permission.
 *
 * Even when already denied, the Electron API is called again; macOS may simply return the existing
 * denied status and does not necessarily re-show the native confirmation dialog.
 *
 * @returns The microphone permission status after the request.
 */
async function requestMicrophoneAccess(): Promise<MicrophoneAccessStatus> {
  if (process.platform !== "darwin") {
    return getMicrophoneAccessStatus();
  }

  try {
    const granted = await systemPreferences.askForMediaAccess("microphone");
    return granted ? "granted" : getMicrophoneAccessStatus();
  } catch {
    return "unsupported";
  }
}

/**
 * Maps Electron's raw permission status to the stable status set used by the renderer.
 *
 * @param status The raw media permission status returned by Electron.
 * @returns A microphone permission status the renderer can understand.
 */
function normalizeMicrophoneAccessStatus(status: ElectronMediaAccessStatus): MicrophoneAccessStatus {
  if (status === "not-determined" || status === "granted" || status === "denied" || status === "restricted") {
    return status;
  }
  return "unsupported";
}

/**
 * Creates and loads the desktop main window.
 *
 * @param target An optional renderer first-screen target; only used in the initial URL construction when creating a new window.
 * @returns The desktop main window instance.
 */
/**
 * Creates the first window based on the persisted default launch mode.
 *
 * When the default launch mode is pet, it goes straight into the transparent pet window; otherwise
 * it creates the full main window.
 *
 * @returns Nothing.
 */
// Startup splash: covers the blank gap between "process starts up" and "main window appears"
// (spinning up local services + a few seconds of first-screen loading).
let splashWindow: BrowserWindow | null = null;
let splashTimer: ReturnType<typeof setTimeout> | null = null;
let startupRendererCleanup: (() => void) | null = null;
// Slow startup is diagnostic, not an application lifetime limit. The runtime owns its timeouts.
const STARTUP_SLOW_MS = 15 * 1000;
let refreshStartupSplash: (() => void) | null = null;

function setBootStage(stage: string): void {
  bootStage = stage;
  refreshStartupSplash?.();
}

const STARTUP_RENDERER_TIMEOUT_MS = 30_000;
const UPDATE_SPLASH_MAX_VISIBLE_MS = 60 * 1000;

/**
 * Shows the startup splash. Only called on the normal boot path; creation failures do not affect the boot flow.
 *
 * @returns Nothing.
 */
function showSplashWindow(): void {
  const language = resolveCurrentStartupSplashLanguage();
  showSplashHtml(resolveStartupSplashHtml(language), 300, 200, STARTUP_SLOW_MS, () => {
    void writePackagedStartupLog(`boot:slow:${JSON.stringify({ stage: bootStage, elapsedMs: Date.now() - bootStartedAt })}`);
    refreshStartupSplash?.();
  }, language);
}

// A silent install must not bring a window to the front until the next launch.
function showDeferredMacUpdateFailure(): void {
  const language = resolveCurrentStartupSplashLanguage();
  const fallback = () => {
    const chinese = language === "zh-CN";
    void dialog.showMessageBox({
      type: "warning",
      message: chinese ? "上次 Memmy 静默更新未完成" : "The last Memmy background update did not finish",
      detail: chinese ? "请在设置中检查更新。若问题持续，请联系支持并提供 mac-update-install.log。"
        : "Check for updates in Settings. If this continues, contact support with mac-update-install.log."
    }).catch(error => console.warn("Mac update warning failed:", error));
  };
  try {
    const executable = join(process.resourcesPath, "native", "MemmyUpdateWindow");
    if (!existsSync(executable)) return fallback();
    const observer = spawn(executable, [language, "--failed"], { detached: true, stdio: "ignore", cwd: "/" });
    observer.once("error", fallback);
    observer.unref();
  } catch {
    fallback();
  }
}

function showUpdateInstallSplashWindow(version?: string, installerPid?: number): void {
  try {
    const language = resolveCurrentStartupSplashLanguage();
    // A window owned by Electron disappears when the updater asks the old app to quit.
    // The standalone observer can acknowledge a warning, but never owns the installation.
    if (process.platform === "darwin" && app.isPackaged) {
      const directory = join(process.resourcesPath, "native");
      const executable = join(directory, "MemmyUpdateWindow");
      if (existsSync(executable) && existsSync(join(directory, "update-window-artwork.png"))) {
        const observer = spawn(executable, [
          language, resolvePreparedRequiredUpdateLockPath(), String(installerPid ?? 0)
        ], { detached: true, stdio: "ignore", cwd: "/" });
        observer.once("error", error => console.warn("Mac update progress unavailable:", error));
        observer.unref();
        return;
      }
    }
    showSplashHtml(resolveUpdateSplashHtml(language, version), 360, 220, UPDATE_SPLASH_MAX_VISIBLE_MS,
      () => closeSplashWindow("update-timeout"));
  } catch (error) {
    // The installer must still be able to finish if the progress window cannot start.
    console.warn("Mac update progress unavailable:", error);
  }
}

function resolveCurrentStartupSplashLanguage(): StartupSplashLanguage {
  return resolveStartupSplashLanguage(
    join(app.getPath("userData"), "app.sqlite"),
    resolveDefaultDesktopDisplayLanguage()
  );
}

function showSplashHtml(html: string, width: number, height: number, timeoutMs: number, onTimeout: (splash: BrowserWindow) => void, startupLanguage?: StartupSplashLanguage): void {
  try {
    if (splashWindow && !splashWindow.isDestroyed()) {
      return;
    }
    const splash = new BrowserWindow({
      width,
      height,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      center: true,
      alwaysOnTop: true,
      backgroundColor: "#1f2937",
      webPreferences: startupLanguage ? {
        sandbox: true,
        contextIsolation: true,
        preload: join(import.meta.dirname, "../preload/startup-splash-preload.cjs")
      } : undefined
    });
    splashWindow = splash;
    if (startupLanguage) {
      // Send the current stage once the document exists, even if early stages finished before it loaded.
      splash.webContents.once("did-finish-load", () => {
        if (splashWindow !== splash || splash.isDestroyed() || isQuitting) return;
        refreshStartupSplash = () => {
          if (splash.isDestroyed() || isQuitting) return;
          try {
            const slow = Date.now() - bootStartedAt >= STARTUP_SLOW_MS;
            splash.webContents.send("memmy:startup-progress", startupHint(startupLanguage, slow ? "slow" : bootStage), slow);
            if (slow) refreshStartupSplash = null;
          } catch (error) {
            console.warn("Startup progress unavailable:", error);
          }
        };
        refreshStartupSplash();
      });
      splash.on("close", (event) => {
        // Programmatic handoff clears splashWindow first; native close is an explicit exit.
        if (splashWindow !== splash || isQuitting) return;
        event.preventDefault();
        void writePackagedStartupLog("quit:startup-splash-user-close");
        app.quit();
      });
    }
    splash.once("ready-to-show", () => {
      if (splashWindow === splash && !splash.isDestroyed() && !isQuitting) splash.show();
    });
    void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .catch((error: unknown) => console.warn("splash window load failed:", error));
    splashTimer = setTimeout(() => {
      splashTimer = null;
      if (splashWindow !== splash || splash.isDestroyed() || isQuitting) return;
      onTimeout(splash);
    }, timeoutMs);
    splashTimer.unref?.();
  } catch (error) {
    console.warn("splash window skipped:", error);
  }
}

/**
 * Closes the startup splash (idempotent, safe to call multiple times).
 *
 * @returns Nothing.
 */
function closeSplashWindow(reason = "requested"): void {
  refreshStartupSplash = null;
  startupRendererCleanup?.();
  if (splashTimer) {
    clearTimeout(splashTimer);
    splashTimer = null;
  }
  const splash = splashWindow;
  splashWindow = null;
  if (splash && !splash.isDestroyed()) {
    void writePackagedStartupLog(`boot:splash-closed:${JSON.stringify({ reason, stage: bootStage, elapsedMs: Date.now() - bootStartedAt })}`);
    splash.close();
  }
}

function watchStartupRenderer(targetWindow: BrowserWindow | null): void {
  const splash = splashWindow;
  if ((!splash || splash.isDestroyed()) && !updateWindowSession) return;
  if (!targetWindow || targetWindow.isDestroyed()) return;
  const fail = (error: Error) => {
    if (splashWindow !== splash || isQuitting) return;
    startupRendererCleanup?.();
    void handleStartupFailure(error);
  };
  const handleFailed = (_event: ElectronEvent, code: number, description: string, _url: string, isMainFrame: boolean) => {
    if (!isMainFrame || code === -3) return; // ERR_ABORTED can be a normal navigation replacement.
    fail(new Error(`Startup renderer failed to load (${code}): ${description}`));
  };
  const handleGone = (_event: ElectronEvent, details: { reason: string; exitCode: number }) => {
    if (targetWindow.isDestroyed()) return;
    fail(new Error(`Startup renderer exited: ${details.reason} (${details.exitCode})`));
  };
  // During a restart the native updater owns the ready deadline. Do not
  // terminate the new app while its visible-window acknowledgement is pending.
  const timer = updateWindowSession ? undefined : setTimeout(() => {
    fail(new Error(`Startup renderer did not present a window within ${STARTUP_RENDERER_TIMEOUT_MS}ms`));
  }, STARTUP_RENDERER_TIMEOUT_MS);
  timer?.unref?.();
  const cleanup = () => {
    clearTimeout(timer);
    targetWindow.webContents.removeListener("did-fail-load", handleFailed);
    targetWindow.webContents.removeListener("render-process-gone", handleGone);
    if (startupRendererCleanup === cleanup) startupRendererCleanup = null;
  };
  startupRendererCleanup = cleanup;
  targetWindow.webContents.on("did-fail-load", handleFailed);
  targetWindow.webContents.on("render-process-gone", handleGone);
}

async function confirmUpdateWindow(window: BrowserWindow): Promise<void> {
  const session = updateWindowSession;
  if (!session || window !== mainWindow || isQuitting || isStartupFailureReported) return;
  try {
    if (!await session.confirm(window, rendererReadyWebContentsIds)) return;
  } catch (error) {
    // A late receipt may outlive the installer. The ready main window must
    // still take over from the always-on-top startup splash.
    void writePackagedStartupLog(`boot:update-receipt-failed ${formatStartupError(error)}`);
  }
  if (updateWindowSession !== session) return;
  closeSplashWindow("updated-main-ready");
  updateWindowSession = null;
}

function createInitialWindow(): BrowserWindow | null {
  if (resolveInitialWindowMode() === "pet") {
    setPetWindowMode(true);
    return petWindow;
  }

  return createMainWindow();
}

function startWindowsBrowserPreparationAfterFirstWindow(
  targetWindow: BrowserWindow | null,
  services: ManagedRuntimeServices
): void {
  let started = false;
  const isPetWindow = targetWindow === petWindow;
  const start = () => {
    if (started || isQuitting || runtimeServices !== services) return;
    started = true;
    clearTimeout(fallback);
    if (isPetWindow) targetWindow?.removeListener("show", start);
    else targetWindow?.removeListener("ready-to-show", start);
    services.startBrowserPreparation();
  };
  // A hidden pet window may never receive its first layout. Keep the launch bounded.
  const fallback = setTimeout(start, 12_000);
  fallback.unref?.();
  if (targetWindow && !targetWindow.isDestroyed()) {
    if (isPetWindow) targetWindow.once("show", start);
    else targetWindow.once("ready-to-show", start);
  }
  else start();
}

function waitForInitialRendererVerification(targetWindow: BrowserWindow | null): Promise<boolean> {
  if (!targetWindow || targetWindow.isDestroyed()) return Promise.resolve(false);
  const webContentsId = targetWindow.webContents.id;
  if (rendererReadyWebContentsIds.has(webContentsId)) return Promise.resolve(true);
  return new Promise((resolveVerification) => {
    let settled = false;
    const finish = (verified: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      // `closed` is emitted after the native window is destroyed. webContents throws then.
      if (!targetWindow.isDestroyed()) {
        targetWindow.webContents.removeListener("did-fail-load", handleFailed);
        targetWindow.removeListener("closed", handleClosed);
      }
      if (rendererReadyWaiters.get(webContentsId) === finish) {
        rendererReadyWaiters.delete(webContentsId);
      }
      resolveVerification(verified);
    };
    const handleFailed = (_event: ElectronEvent, _errorCode: number, _errorDescription: string, _validatedUrl: string, isMainFrame: boolean) => {
      if (isMainFrame) finish(false);
    };
    const handleClosed = () => finish(false);
    const timeout = setTimeout(() => finish(false), 30_000);
    timeout.unref?.();
    rendererReadyWaiters.set(webContentsId, finish);
    targetWindow.webContents.on("did-fail-load", handleFailed);
    targetWindow.once("closed", handleClosed);
    if (rendererReadyWebContentsIds.has(webContentsId)) finish(true);
  });
}

function isWindowsDataMigrationConsistencyError(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && error.code === "windows_data_migration_inconsistent";
}

/**
 * Reads the persisted settings to resolve this process's launch window mode.
 *
 * Falls back to the full window when the read fails or the backend is not ready, guaranteeing the
 * GUI always comes up.
 *
 * @returns The window mode this launch should create.
 */
function resolveInitialWindowMode(): DesktopWindowMode {
  if (updateWindowSession) return "full";
  try {
    const settings = localBackend?.getAppSettings();
    if (!settings) {
      return "full";
    }

    return resolveBootWindowMode({
      defaultLaunchMode: settings.defaultLaunchMode,
      lastLaunchMode: settings.lastLaunchMode
    });
  } catch (error) {
    void writePackagedStartupLog(`boot:launch-mode-resolve-failed:${String(error)}`);
    return "full";
  }
}

/**
 * Records the window mode last actually used, for resolving when the default launch mode is `last`.
 *
 * A write failure does not affect the window switch; it is only logged.
 *
 * @param mode The window mode after the switch.
 * @returns Nothing.
 */
function recordLaunchMode(mode: DesktopWindowMode): void {
  try {
    localBackend?.recordLaunchMode(mode);
  } catch (error) {
    void writePackagedStartupLog(`launch-mode-record-failed:${String(error)}`);
  }
}

/**
 * Reads the macOS menu bar icon setting, keeping the default (enabled) on failure.
 *
 * @returns Whether to show the menu bar icon.
 */
function resolveMenuBarIconEnabled(): boolean {
  try {
    return localBackend?.getAppSettings().menuBarIconEnabled ?? true;
  } catch (error) {
    void writePackagedStartupLog(`menu-bar-icon-resolve-failed:${String(error)}`);
    return true;
  }
}

/**
 * Syncs the native menu-bar/tray icon according to the current setting.
 *
 * macOS uses the status-bar template icon. Windows only creates the tray icon when forced by a
 * background mode, such as "close to tray", so the normal full window does not gain an extra icon
 * during boot.
 *
 * @param enabled Whether to show the menu bar icon.
 */
function syncMenuBarTray(enabled: boolean, temporaryForPIP = false): void {
  if (!temporaryForPIP) enabled = computerUseTrayRecovery.trayRequested(enabled,
    computerUseSurfaceWindows?.hasHiddenActive() ?? false);
  if (!isNativeTraySupported() || !enabled) {
    destroyMenuBarTray();
    return;
  }

  const trayImage = resolveMenuBarTrayImage();
  if (menuBarTray) {
    menuBarTray.setImage(trayImage);
    syncComputerHistoryTrayIndicator();
    syncMenuBarTrayContextMenu();
    return;
  }

  menuBarTray = new Tray(trayImage, MENU_BAR_TRAY_GUID);
  menuBarTray.setToolTip("Memmy");
  syncComputerHistoryTrayIndicator();
  if (process.platform === "darwin") {
    menuBarTray.setIgnoreDoubleClickEvents(true);
  }
  syncMenuBarTrayContextMenu();
  // macOS opens the native context menu before an action is chosen.
  if (process.platform !== "darwin") {
    menuBarTray.on("click", () => activateMainWindow());
  }
}

function syncMenuBarTrayContextMenu(): void {
  if (!menuBarTray) return;
  menuBarTray.setContextMenu(Menu.buildFromTemplate([
    {
      label: "显示 Memmy",
      click: () => activateMainWindow()
    },
    {
      label: "桌宠模式",
      click: () => setPetWindowMode(true, { petIntent: "user" })
    },
    // Explicit recovery for our hide controls; ordinary app activation keeps
    // the user's hidden presentations hidden.
    ...(computerUseSurfaceWindows?.hasHiddenActive() ? [{
      label: "显示实时小窗",
      click: () => computerUseSurfaceWindows?.restoreAll()
    }] : []),
    { type: "separator" },
    {
      label: "退出 Memmy",
      click: () => app.quit()
    }
  ]));
}

function handleComputerHistoryTrayIndicator(event: IpcMainEvent, raw: unknown): void {
  if (process.platform !== "darwin" || BrowserWindow.fromWebContents(event.sender) !== mainWindow
    || !raw || typeof raw !== "object") return;
  const state = raw as Record<string, unknown>;
  if (typeof state.enabled !== "boolean" || typeof state.recording !== "boolean") return;
  historyTrayIndicatorEnabled = state.enabled;
  historyTrayRecording = state.recording;
  syncComputerHistoryTrayIndicator();
}

function syncComputerHistoryTrayIndicator(): void {
  if (!menuBarTray) return;
  attachMenuBarAppearanceWatch();
  const recording = process.platform === "darwin" && historyTrayIndicatorEnabled && historyTrayRecording;
  if (!recording) {
    menuBarTray.setImage(resolveMenuBarTrayImage());
    if (process.platform === "darwin") menuBarTray.setTitle("");
    menuBarTray.setToolTip("Memmy");
    return;
  }
  const image = resolveRecordingMenuBarImage();
  if (image) {
    menuBarTray.setImage(image);
    menuBarTray.setTitle("");
  } else {
    // Keep AppKit's template tint when the native appearance is unavailable,
    // including after a previous composite. ANSI gives the fallback mark its own color.
    menuBarTray.setImage(resolveMenuBarTrayImage());
    menuBarTray.setTitle("\u001b[31m●\u001b[0m");
  }
  menuBarTray.setToolTip("Memmy · 电脑历史记录中");
}

type MenuBarAppearanceNative = {
  menuBarAppearance: () => "dark" | "light" | "unknown";
  watchMenuBarButton: (onChange: () => void) => boolean;
  unwatchMenuBarButton: () => void;
  readCurrentQuitContext?: () => MacPermissionQuitContext | null;
  readSystemSessionEnding?: () => boolean;
  readSystemSessionEndingState?: () => {
    mainThread: boolean;
    observerInstalled: boolean;
    notificationRecent: boolean;
    notificationSequence: number;
    notificationAgeMs: number | null;
  };
  installQuitEventObserver?: () => boolean;
};

let menuBarAppearanceNative: MenuBarAppearanceNative | null | undefined;
let menuBarAppearanceAttached = false;

function loadMenuBarAppearanceNative(): MenuBarAppearanceNative | null {
  if (menuBarAppearanceNative !== undefined) return menuBarAppearanceNative;
  if (process.platform !== "darwin") {
    menuBarAppearanceNative = null;
    return null;
  }
  try {
    menuBarAppearanceNative = createRequire(import.meta.url)(
      join(import.meta.dirname, "../native/menu-bar-appearance.node")
    ) as MenuBarAppearanceNative;
  } catch (error) {
    menuBarAppearanceNative = null;
    void writePackagedStartupLog(`menu-bar-appearance-load-failed:${String(error)}`);
  }
  return menuBarAppearanceNative;
}

/**
 * Whether the menu bar itself wants a light glyph.
 *
 * The app pins `themeSource` to light, so NativeTheme reports light even when the
 * menu bar is dark. `AppleInterfaceStyle` only follows the system appearance and
 * misses a light-mode menu bar sitting on a dark wallpaper. The status button's
 * own appearance is what AppKit uses to tint the template icon.
 */
function menuBarIsDark(): boolean | null {
  const appearance = loadMenuBarAppearanceNative()?.menuBarAppearance() ?? "unknown";
  if (appearance === "dark") return true;
  if (appearance === "light") return false;
  // A light system theme can still have a dark menu bar over dark wallpaper.
  // Without the button's appearance, preserve the system-tinted template instead.
  return null;
}

function attachMenuBarAppearanceWatch(): void {
  if (menuBarAppearanceAttached || process.platform !== "darwin") return;
  const attached = loadMenuBarAppearanceNative()?.watchMenuBarButton(() => {
    recordingMenuBarCache = null;
    syncComputerHistoryTrayIndicator();
  }) ?? false;
  menuBarAppearanceAttached = attached;
}

function resolveRecordingMenuBarImage(): Electron.NativeImage | null {
  const dark = menuBarIsDark();
  if (dark === null) return null;
  if (recordingMenuBarCache?.dark === dark) return recordingMenuBarCache.image;
  const source = loadMenuBarTemplateImage();
  if (source.isEmpty()) return null;
  const image = nativeImage.createEmpty();
  const scales = source.getScaleFactors();
  for (const scale of (scales.length > 0 ? scales : [1])) {
    const logical = source.getSize(scale);
    const pixelWidth = Math.round(logical.width * scale);
    const pixelHeight = Math.round(logical.height * scale);
    const bitmap = source.toBitmap({ scaleFactor: scale });
    if (bitmap.length !== pixelWidth * pixelHeight * 4) continue;
    const composed = composeRecordingMenuBarBitmap({
      source: bitmap,
      width: pixelWidth,
      height: pixelHeight,
      scale,
      ink: dark ? 255 : 0,
    });
    image.addRepresentation({
      scaleFactor: scale,
      width: composed.width,
      height: composed.height,
      buffer: composed.bitmap,
    });
  }
  if (image.isEmpty()) return null;
  image.setTemplateImage(false);
  recordingMenuBarCache = { dark, image };
  return image;
}

/**
 * Determines whether the current OS has a native tray/status area Memmy should manage.
 *
 * @returns True on macOS and Windows.
 */
function isNativeTraySupported(): boolean {
  return process.platform === "darwin" || process.platform === "win32";
}

/**
 * Generates the native menu bar/tray icon.
 *
 * @returns The Electron menu bar tray icon.
 */
function loadMenuBarTemplateImage() {
  const packagedIconPath = join(process.resourcesPath, "MenuBarIconTemplate.png");
  const developmentIconPath = resolve(import.meta.dirname, "../../build/MenuBarIconTemplate.png");
  return nativeImage.createFromPath(existsSync(packagedIconPath) ? packagedIconPath : developmentIconPath);
}

function resolveMenuBarTrayImage() {
  if (process.platform === "win32") {
    return resolveWindowsTrayImage();
  }

  const trayIcon = loadMenuBarTemplateImage();
  trayIcon.setTemplateImage(true);
  return trayIcon;
}

/**
 * Resolves the Windows tray icon from the packaged resources, falling back to the dev icon.
 *
 * @returns The Electron tray icon.
 */
function resolveWindowsTrayImage() {
  const iconPath = resolveWindowsTaskbarIconPath() ?? resolve(import.meta.dirname, "../../build/icon.ico");
  return nativeImage.createFromPath(iconPath);
}

/**
 * Sets a custom app icon on the macOS Dock in development mode.
 * After packaging, electron-builder injects icon.icns, so no runtime setup is needed.
 */
function setDevelopmentDockIcon(): void {
  if (app.isPackaged || process.platform !== "darwin") {
    return;
  }
  const devIconPath = resolve(import.meta.dirname, "../../build/icon-dev-dock.png");
  const fallbackPath = resolve(import.meta.dirname, "../../build/icon.png");
  const iconPath = existsSync(devIconPath) ? devIconPath : fallbackPath;
  if (existsSync(iconPath)) {
    app.dock?.setIcon(nativeImage.createFromPath(iconPath));
  }
}

/**
 * Removes the macOS menu bar icon.
 */
function destroyMenuBarTray(): void {
  if (!menuBarTray) {
    return;
  }

  loadMenuBarAppearanceNative()?.unwatchMenuBarButton();
  menuBarAppearanceAttached = false;
  menuBarTray.destroy();
  menuBarTray = null;
}

function createMainWindow(target: RendererRouteTarget | null = null): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow;
  }

  const windowsTaskbarIconPath = resolveWindowsTaskbarIconPath();
  const targetMainWindow = new BrowserWindow({
    ...fullWindowOptions,
    ...resolveFullWindowChromeOptions(process.platform),
    ...resolveFullWindowSize(screen.getPrimaryDisplay().workArea),
    ...(windowsTaskbarIconPath ? { icon: windowsTaskbarIconPath } : {}),
    // webPreferences: the renderer's security isolation and preload configuration.
    webPreferences: { ...createWebPreferences(), webviewTag: true }
  });
  mainWindow = targetMainWindow;
  if (updateWindowSession) {
    targetMainWindow.on("show", () => confirmUpdateWindow(targetMainWindow));
    targetMainWindow.on("restore", () => confirmUpdateWindow(targetMainWindow));
  }
  attachShellRendererRecovery(targetMainWindow, "full");

  hideInWindowMenuBar(targetMainWindow);
  updateFullWindowButtonPosition(targetMainWindow);
  attachWindowOpenHandler(targetMainWindow);
  targetMainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    if (params.partition !== 'persist:memmy-browser' || !isBrowserPageUrl(params.src ?? '')) {
      event.preventDefault();
      return;
    }
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
  });
  targetMainWindow.webContents.on('did-attach-webview', (_event, guest) => {
    embeddedBrowserDriver.attach(guest, targetMainWindow);
    guest.setWindowOpenHandler(({ url }) => {
      if (isBrowserPageUrl(url)) targetMainWindow.webContents.send('memmy:browser:open-url', url, { sourceGuestId: guest.id });
      return { action: 'deny' };
    });
    guest.on('will-navigate', (event, url) => {
      if (!isBrowserPageUrl(url)) event.preventDefault();
    });
  });
  attachRendererContextMenu(targetMainWindow);
  attachRendererShortcutGuards(targetMainWindow);
  attachMainWindowFullScreenSync(targetMainWindow);
  targetMainWindow.on("resize", () => updateFullWindowButtonPosition(targetMainWindow));
  mainWindow.on("close", handleMainWindowClose);
  const mainWindowWithMinimize = mainWindow as BrowserWindow & {
    on(eventName: "minimize", listener: (event: ElectronEvent) => void): BrowserWindow;
  };
  mainWindowWithMinimize.on("minimize", handleMainWindowMinimize);

  void targetMainWindow.loadURL(resolveRendererUrl("full", target)).catch(handleRendererLoadFailure);
  // The main window takes over from the splash when its renderer is ready.
  if (!updateWindowSession) {
    targetMainWindow.once("ready-to-show", () => closeSplashWindow("main-ready-to-show"));
    targetMainWindow.webContents.once("did-finish-load", () => closeSplashWindow("main-did-finish-load"));
  }

  targetMainWindow.on("closed", () => {
    mainWindow = null;
  });

  return targetMainWindow;
}

/**
 * Hides the default Windows/Linux window menu bar, preventing File/Edit/View from taking up the app
 * content area.
 *
 * @param targetWindow The window to handle.
 */
function hideInWindowMenuBar(targetWindow: BrowserWindow): void {
  if (process.platform === "darwin") {
    return;
  }

  targetWindow.setMenu(null);
}

function resolveWindowsTaskbarIconPath(): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }

  const candidatePaths = app.isPackaged
    ? [join(process.resourcesPath, "icon.ico"), resolve(import.meta.dirname, "../../build/icon.ico")]
    : [resolve(import.meta.dirname, "../../build/icon.ico")];
  return candidatePaths.find((candidatePath) => existsSync(candidatePath));
}

/**
 * Intercepts the main window close, letting the renderer decide whether to show the pet first-run
 * guidance.
 *
 * @param event The Electron close event.
 */
function handleMainWindowClose(event: ElectronEvent): void {
  if (!mainWindow || event.defaultPrevented || isQuitting || isReplayingMainWindowAction) {
    return;
  }

  event.preventDefault();
  requestMainWindowAction(mainWindow, "close");
}

/**
 * Intercepts the main window minimize, letting the renderer decide whether to show the pet first-run
 * guidance.
 *
 * @param event The Electron minimize event.
 */
function handleMainWindowMinimize(event: ElectronEvent): void {
  if (!mainWindow || isReplayingMainWindowAction) {
    return;
  }

  event.preventDefault();
  if (rendererRecoveries.get(mainWindow.webContents.id)?.isUnavailable()) return;
  requestMainWindowAction(mainWindow, "minimize");
}

/**
 * Sends one main window action request to the renderer.
 *
 * @param targetWindow The main window that initiated the action.
 * @param action The raw action the user just triggered.
 */
function requestMainWindowAction(targetWindow: BrowserWindow, action: MainWindowUserAction): void {
  // Discard a stale request pointing at an already-destroyed window, so a renderer failure does not
  // permanently block subsequent close/minimize.
  if (pendingMainWindowAction?.targetWindow.isDestroyed()) {
    pendingMainWindowAction = null;
  }

  if (targetWindow.isDestroyed() || pendingMainWindowAction) {
    return;
  }

  // No fallback timeout is set: the pet guidance dialog needs to wait indefinitely for the user's
  // choice. Any timeout would misjudge "the user is thinking" as "the renderer is hung" and force
  // the window closed, making the app look like it crashed. A healthy renderer always sends back a
  // resolution; if the renderer really is hung, keeping the window open is the safe behavior.
  const id = `main-window-action-${++nextMainWindowActionId}`;
  pendingMainWindowAction = { id, action, targetWindow };
  targetWindow.webContents.send("memmy:main-window-action-requested", { id, action });
}

/**
 * Applies the main window action result returned by the renderer.
 *
 * @param pending The current window action request.
 * @param resolution The final action resolved by the renderer.
 */
function applyMainWindowActionResolution(
  pending: PendingMainWindowAction,
  resolution: MainWindowActionResolution
): void {
  pendingMainWindowAction = null;

  if (resolution === "quit") {
    app.quit();
    return;
  }

  const targetWindow = pending.targetWindow;
  if (targetWindow.isDestroyed()) {
    return;
  }

  if (resolution === "pet") {
    setPetWindowMode(true, { petIntent: "user" });
    return;
  }

  if (resolution === "hide") {
    const hideWindow = () => {
      if (targetWindow.isDestroyed()) {
        return;
      }
      if (process.platform === "win32") {
        syncMenuBarTray(true);
      }
      targetWindow.hide();
    };

    if (isWindowFullScreenLike(targetWindow)) {
      waitForWindowToLeaveFullScreen(targetWindow, hideWindow);
      leaveWindowFullScreen(targetWindow);
      return;
    }

    hideWindow();
    return;
  }

  replayMainWindowAction(() => {
    if (resolution === "close") {
      targetWindow.close();
      return;
    }

    targetWindow.minimize();
  });
}

/**
 * Marks the next native window action as a replay action, so it no longer triggers the guidance
 * interception.
 *
 * @param run The native window action.
 */
function replayMainWindowAction(run: () => void): void {
  isReplayingMainWindowAction = true;
  try {
    run();
  } finally {
    setTimeout(() => {
      isReplayingMainWindowAction = false;
    }, 0);
  }
}

/**
 * Parses the main window action result sent back by the renderer.
 *
 * @param rawResponse The raw IPC input.
 * @returns A valid result; null when invalid.
 */
function parseMainWindowActionResponse(
  rawResponse: unknown
): { id: string; resolution: MainWindowActionResolution } | null {
  if (!rawResponse || typeof rawResponse !== "object") {
    return null;
  }

  const response = rawResponse as Record<string, unknown>;
  if (typeof response.id !== "string" || !isMainWindowActionResolution(response.resolution)) {
    return null;
  }

  return { id: response.id, resolution: response.resolution };
}

/**
 * Determines whether an IPC return value is a supported window action.
 *
 * @param value The value to validate.
 * @returns True means it is executable.
 */
function isMainWindowActionResolution(value: unknown): value is MainWindowActionResolution {
  return value === "close" || value === "hide" || value === "minimize" || value === "pet" || value === "quit";
}

/**
 * Creates and loads the standalone transparent pet window.
 *
 * @returns The pet window instance.
 */
function createPetWindow(target: RendererRouteTarget | null = null): BrowserWindow {
  if (petWindow && !petWindow.isDestroyed()) {
    configurePetWindowPriority(petWindow);
    if (target) {
      void petWindow.loadURL(resolveRendererUrl("pet", target));
    }
    return petWindow;
  }

  const targetPetWindow = new BrowserWindow({
    ...petWindowOptions,
    // show: wait until the renderer is ready before showing, to avoid the transparent window
    // flashing its default background.
    show: false,
    // webPreferences: the renderer's security isolation and preload configuration.
    webPreferences: createWebPreferences()
  });
  petWindow = targetPetWindow;
  attachShellRendererRecovery(targetPetWindow, "pet");

  attachWindowOpenHandler(petWindow);
  attachRendererContextMenu(petWindow);
  attachRendererShortcutGuards(petWindow);
  configurePetWindowPriority(petWindow);

  targetPetWindow.once("ready-to-show", () => {
    if (targetPetWindow.isDestroyed()) {
      return;
    }

    configurePetWindowPriority(targetPetWindow);
  });

  void targetPetWindow.loadURL(resolveRendererUrl("pet", target)).catch(handleRendererLoadFailure);

  targetPetWindow.on("closed", () => {
    const wasProgrammaticClose = programmaticPetWindowCloses.delete(targetPetWindow);
    stopActivePetWindowDrag(false);
    if (petWindow === targetPetWindow) {
      petWindow = null;
    }
    latestPetWindowLayout = null;
    petMascotScreenAnchor = null;
    latestPetWindowBounds = null;
    isPetWindowReadyToShow = false;
    if (!wasProgrammaticClose && !isQuitting) {
      handleDirectPetWindowClose();
    }
  });

  return targetPetWindow;
}

/**
 * Toggles the pet window mode.
 *
 * @param enabled True enters the standalone transparent pet window; false restores the full main window.
 * @returns Nothing.
 */
function setPetWindowMode(enabled: boolean, target: RendererRouteTarget | null = null): void {
  recordLaunchMode(enabled ? "pet" : "full");
  if (enabled) {
    enterPetWindowMode(target);
    return;
  }

  cancelPendingPetModeAfterFullScreenExit?.();
  suspendPetWindowBeforeFullMode();
  showMainWindow(target);
  queuePetWindowClose();
}

/**
 * Closes the pet and hides it to the background: does not restore the full main window, and instead
 * forces the menu bar tray to stay resident, so the user can still re-summon it from the tray via
 * "Pet mode / Show Memmy"; the next cold start returns to full mode.
 * @returns Nothing.
 */
function hidePetWindowToBackground(): void {
  recordLaunchMode("full");
  cancelPendingPetModeAfterFullScreenExit?.();
  // Force the tray icon to show, ensuring there is still a re-summon entry after hiding the pet,
  // regardless of the menuBarIcon setting.
  syncMenuBarTray(true);
  suspendPetWindowBeforeFullMode();
  queuePetWindowClose();
}

/**
 * When the user closes the pet window directly via Cmd+W or a system close action, converge to
 * "return to background full mode".
 * @returns Nothing.
 */
function handleDirectPetWindowClose(): void {
  recordLaunchMode("full");
  syncMenuBarTray(true);
  markPetWindowCloseActivateSuppression();
}

function markPetWindowCloseActivateSuppression(): void {
  if (process.platform !== "darwin") {
    return;
  }

  clearPetWindowCloseActivateSuppression();
  shouldSuppressActivateAfterPetWindowClose = true;
  petWindowCloseActivateSuppressionTimer = setTimeout(() => {
    shouldSuppressActivateAfterPetWindowClose = false;
    petWindowCloseActivateSuppressionTimer = null;
  }, PET_WINDOW_CLOSE_ACTIVATE_SUPPRESSION_MS);
  petWindowCloseActivateSuppressionTimer.unref?.();
}

function consumePetWindowCloseActivateSuppression(): boolean {
  if (!shouldSuppressActivateAfterPetWindowClose) {
    return false;
  }

  clearPetWindowCloseActivateSuppression();
  return true;
}

function clearPetWindowCloseActivateSuppression(): void {
  shouldSuppressActivateAfterPetWindowClose = false;
  if (!petWindowCloseActivateSuppressionTimer) {
    return;
  }

  clearTimeout(petWindowCloseActivateSuppressionTimer);
  petWindowCloseActivateSuppressionTimer = null;
}

/**
 * Enters the pet window mode; if the full main window is inside a macOS fullscreen Space, exit
 * fullscreen first and then hide the main window, to avoid the transparent pet landing on a black
 * screen or at the wrong z-level.
 * @returns Nothing.
 */
function enterPetWindowMode(target: RendererRouteTarget | null = null): void {
  cancelQueuedPetWindowClose();
  const sourceMainWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (sourceMainWindow && isWindowFullScreenLike(sourceMainWindow)) {
    setMacOsActivationPolicy("accessory");
    waitForWindowToLeaveFullScreen(sourceMainWindow, () => {
      if (mainWindow === sourceMainWindow && !sourceMainWindow.isDestroyed()) {
        showPetWindowAndHideMainWindow(sourceMainWindow, target);
      } else {
        showPetWindowAndHideMainWindow(mainWindow && !mainWindow.isDestroyed() ? mainWindow : null, target);
      }
    });
    leaveWindowFullScreen(sourceMainWindow);
    return;
  }

  // Non-fullscreen: hide the opaque main window first, then switch the activation policy and create
  // the always-on-top transparent pet window. Otherwise, switching the policy / overlaying the
  // always-on-top transparent pet window while the main window is still visible would make the main
  // window repaint its #f1f8f7 native background, producing a "looks broken" blank bad frame between
  // full->pet.
  sourceMainWindow?.hide();
  setMacOsActivationPolicy("accessory");
  showPetWindowAndHideMainWindow(sourceMainWindow, target);
}

/**
 * Creates/shows the pet window and hides the full main window.
 *
 * @param sourceMainWindow The full main window to hide; when absent, only the pet is shown.
 * @returns Nothing.
 */
function showPetWindowAndHideMainWindow(sourceMainWindow: BrowserWindow | null, target: RendererRouteTarget | null = null): void {
  cancelPendingPetModeAfterFullScreenExit?.();
  const targetPetWindow = createPetWindow(target);
  configurePetWindowPriority(targetPetWindow);
  if (!targetPetWindow.isVisible()) {
    isPetWindowReadyToShow = false;
  }
  if (targetPetWindow.isMinimized()) {
    targetPetWindow.restore();
  }
  if (targetPetWindow.isVisible()) {
    targetPetWindow.showInactive();
  }
  if (sourceMainWindow && !sourceMainWindow.isDestroyed()) {
    sourceMainWindow.hide();
  }
}

/**
 * Before returning to full mode, synchronously demotes and hides the pet window, so the transparent
 * always-on-top window does not keep covering the system menu bar while the main window is fullscreen.
 * @returns Nothing.
 */
function suspendPetWindowBeforeFullMode(): void {
  if (!petWindow || petWindow.isDestroyed()) {
    return;
  }

  stopActivePetWindowDrag(false);
  petWindow.setVisibleOnAllWorkspaces(false);
  petWindow.setAlwaysOnTop(false);
  petWindow.hide();
  isPetWindowReadyToShow = false;
}

/**
 * Determines whether the window is in system fullscreen or simpleFullScreen.
 *
 * @param targetWindow The window to check.
 * @returns True means we need to exit fullscreen before hiding.
 */
function isWindowFullScreenLike(targetWindow: BrowserWindow): boolean {
  const simpleFullScreenWindow = targetWindow as BrowserWindow & { isSimpleFullScreen?: () => boolean };
  return targetWindow.isFullScreen() || Boolean(simpleFullScreenWindow.isSimpleFullScreen?.());
}

/**
 * Exits the window's fullscreen state, compatible with macOS simpleFullScreen.
 *
 * @param targetWindow The window to exit fullscreen.
 * @returns Nothing.
 */
function leaveWindowFullScreen(targetWindow: BrowserWindow): void {
  const simpleFullScreenWindow = targetWindow as BrowserWindow & { isSimpleFullScreen?: () => boolean; setSimpleFullScreen?: (flag: boolean) => void };
  if (simpleFullScreenWindow.isSimpleFullScreen?.()) {
    simpleFullScreenWindow.setSimpleFullScreen?.(false);
  }
  if (targetWindow.isFullScreen()) {
    targetWindow.setFullScreen(false);
  }
}

/**
 * Waits until the main window has truly left the fullscreen Space before performing the switch-to-pet
 * action; includes a timeout fallback so a lost system event does not stall the switch.
 *
 * @param targetWindow The window that is exiting fullscreen.
 * @param onReady The callback invoked once entering pet mode is confirmed safe.
 * @returns Nothing.
 */
function waitForWindowToLeaveFullScreen(targetWindow: BrowserWindow, onReady: () => void): void {
  cancelPendingPetModeAfterFullScreenExit?.();
  let completed = false;
  const startedAt = Date.now();
  let intervalId: ReturnType<typeof setInterval> | null = null;

  const complete = () => {
    if (completed) {
      return;
    }
    completed = true;
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
    targetWindow.off("leave-full-screen", complete);
    cancelPendingPetModeAfterFullScreenExit = null;
    onReady();
  };

  cancelPendingPetModeAfterFullScreenExit = () => {
    if (completed) {
      return;
    }
    completed = true;
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
    targetWindow.off("leave-full-screen", complete);
    cancelPendingPetModeAfterFullScreenExit = null;
  };

  targetWindow.once("leave-full-screen", complete);
  intervalId = setInterval(() => {
    if (targetWindow.isDestroyed() || !isWindowFullScreenLike(targetWindow) || Date.now() - startedAt >= PET_FULLSCREEN_EXIT_TIMEOUT_MS) {
      complete();
    }
  }, PET_FULLSCREEN_EXIT_CHECK_MS);
}

/**
 * Moves the native pet window to the renderer's current mouse position.
 *
 * @param event The IPC event, used to confirm the request comes from the current pet window.
 * @param rawPointer The in-window mouse coordinates passed in by the renderer.
 * @returns Nothing.
 */
function handleMovePetWindow(event: IpcMainEvent, rawPointer: unknown): void {
  if (!petWindow || petWindow.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== petWindow || !latestPetWindowLayout) {
    return;
  }

  const pointer = parsePetWindowPointer(rawPointer);
  if (!pointer) {
    return;
  }

  const cursor = screen.getCursorScreenPoint();
  petMascotScreenAnchor = resolvePetWindowDragAnchor({
    cursorX: cursor.x,
    cursorY: cursor.y,
    clientX: pointer.clientX,
    clientY: pointer.clientY,
    layout: latestPetWindowLayout
  });
  applyPetWindowBounds();
}

/**
 * Starts having the main process drive the pet window drag by the system cursor position.
 *
 * @param event The IPC event, used to confirm the request comes from the current pet window.
 * @param rawPointer The in-window mouse coordinates passed in by the renderer.
 * @returns Nothing.
 */
function handleStartPetWindowDrag(event: IpcMainEvent, rawPointer: unknown): void {
  if (!petWindow || petWindow.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== petWindow || !latestPetWindowLayout) {
    return;
  }

  const pointer = parsePetWindowPointer(rawPointer);
  if (!pointer) {
    return;
  }

  stopActivePetWindowDrag(false);
  activePetWindowDrag = {
    pointer,
    intervalId: setInterval(updateActivePetWindowDrag, PET_WINDOW_DRAG_FRAME_MS)
  };
  updateActivePetWindowDrag();
}

/**
 * Stops the main-process-driven pet window drag.
 *
 * @param event The IPC event, used to confirm the request comes from the current pet window.
 * @returns Nothing.
 */
function handleStopPetWindowDrag(event: IpcMainEvent): void {
  if (BrowserWindow.fromWebContents(event.sender) !== petWindow) {
    return;
  }

  stopActivePetWindowDrag(true);
}

/**
 * Receives the pet content bounds measured by the renderer and updates the native window bounds.
 *
 * @param event The IPC event, used to confirm the request comes from the current pet window.
 * @param rawLayout The dynamic window layout passed in by the renderer.
 * @returns Nothing.
 */
function handleUpdatePetWindowLayout(event: IpcMainEvent, rawLayout: unknown): void {
  if (!petWindow || petWindow.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== petWindow) {
    return;
  }

  const layout = parsePetWindowLayout(rawLayout);
  if (!layout) {
    return;
  }

  latestPetWindowLayout = layout;
  petMascotScreenAnchor ??= resolveDefaultPetMascotAnchor();
  if (activePetWindowDrag) {
    updateActivePetWindowDrag();
    return;
  }

  applyPetWindowBounds();
  showPetWindowAfterRendererLayout();
}

/**
 * On the first entry into pet mode, waits for the renderer to send the real layout before showing
 * the window, avoiding a one-frame flash of the full page cropped into the small transparent window.
 *
 * @returns Nothing.
 */
function showPetWindowAfterRendererLayout(): void {
  if (!petWindow || petWindow.isDestroyed() || isPetWindowReadyToShow || !latestPetWindowLayout || !petMascotScreenAnchor) {
    return;
  }

  isPetWindowReadyToShow = true;
  configurePetWindowPriority(petWindow);
  applyPetWindowBounds();
  petWindow.showInactive();
  closeSplashWindow("pet-visible");
}

/**
 * Sets the native pet window bounds based on the current screen anchor and the renderer layout.
 * @returns Nothing.
 */
function applyPetWindowBounds(): void {
  if (!petWindow || petWindow.isDestroyed() || !latestPetWindowLayout || !petMascotScreenAnchor) {
    return;
  }

  const bounds = resolvePetWindowBounds({
    anchorX: petMascotScreenAnchor.x,
    anchorY: petMascotScreenAnchor.y,
    layout: latestPetWindowLayout
  });
  if (areBoundsEqual(latestPetWindowBounds, bounds)) {
    return;
  }

  latestPetWindowBounds = bounds;
  petWindow.setBounds(bounds, false);
}

/**
 * During a drag, moves the pet window position by the current system cursor position, avoiding
 * renderer mousemove IPC becoming a bottleneck.
 * @returns Nothing.
 */
function updateActivePetWindowDrag(): void {
  if (!activePetWindowDrag) {
    return;
  }

  if (!petWindow || petWindow.isDestroyed() || !latestPetWindowLayout) {
    stopActivePetWindowDrag(false);
    return;
  }

  const cursor = screen.getCursorScreenPoint();
  petMascotScreenAnchor = resolvePetWindowDragAnchor({
    cursorX: cursor.x,
    cursorY: cursor.y,
    clientX: activePetWindowDrag.pointer.clientX,
    clientY: activePetWindowDrag.pointer.clientY,
    layout: latestPetWindowLayout
  });
  const nextBounds = resolvePetWindowBounds({
    anchorX: petMascotScreenAnchor.x,
    anchorY: petMascotScreenAnchor.y,
    layout: latestPetWindowLayout
  });
  const currentBounds = latestPetWindowBounds ?? petWindow.getBounds();
  if (currentBounds.x === nextBounds.x && currentBounds.y === nextBounds.y) {
    latestPetWindowBounds = currentBounds;
    return;
  }

  latestPetWindowBounds = {
    ...currentBounds,
    x: nextBounds.x,
    y: nextBounds.y
  };
  petWindow.setPosition(nextBounds.x, nextBounds.y, false);
}

/**
 * Cleans up the pet window drag loop and, when needed, finalizes the bounds once using the latest
 * layout.
 *
 * @param applyFinalBounds Whether to correct the final window size by the latest dynamic layout.
 * @returns Nothing.
 */
function stopActivePetWindowDrag(applyFinalBounds = true): void {
  if (!activePetWindowDrag) {
    return;
  }

  clearInterval(activePetWindowDrag.intervalId);
  activePetWindowDrag = null;
  if (applyFinalBounds) {
    applyPetWindowBounds();
  }
}

function areBoundsEqual(left: Rectangle | null, right: Rectangle): boolean {
  return Boolean(left && left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height);
}

/**
 * Resolves the screen anchor for the pet's first appearance.
 * @returns The top-left corner of the Memmy mascot, defaulting to the bottom-right of the primary screen.
 */
function resolveDefaultPetMascotAnchor(): { x: number; y: number } {
  const workArea = screen.getPrimaryDisplay().workArea;
  const marginX = 200;
  const marginY = 180;
  return {
    x: Math.round(workArea.x + workArea.width - petWindowOptions.minWidth - marginX),
    y: Math.round(workArea.y + workArea.height - petWindowOptions.minHeight - marginY)
  };
}

/**
 * Restores and shows the full main window.
 * @returns Nothing.
 */
function showMainWindow(target: RendererRouteTarget | null = null): void {
  setMacOsActivationPolicy("regular");
  let targetMainWindow: BrowserWindow;
  let shouldNotifyRouteTarget = false;

  if (!mainWindow || mainWindow.isDestroyed()) {
    targetMainWindow = createMainWindow(target);
  } else {
    targetMainWindow = mainWindow;
    shouldNotifyRouteTarget = Boolean(target);
  }

  targetMainWindow.setSkipTaskbar(false);
  targetMainWindow.setAlwaysOnTop(false);
  targetMainWindow.setVisibleOnAllWorkspaces(false);
  targetMainWindow.setResizable(true);
  targetMainWindow.setMinimumSize(fullWindowOptions.minWidth, fullWindowOptions.minHeight);
  targetMainWindow.setBackgroundColor(fullWindowOptions.backgroundColor);
  updateFullWindowButtonPosition(targetMainWindow);
  if (target && shouldNotifyRouteTarget) {
    deliverMainWindowRouteTarget(targetMainWindow, target);
  }
  if (targetMainWindow.isMinimized()) {
    targetMainWindow.restore();
  }
  targetMainWindow.show();
  targetMainWindow.focus();
  triggerAgentSourceAutoInject("show_main_window");
}

function deliverMainWindowRouteTarget(targetWindow: BrowserWindow, target: RendererRouteTarget): void {
  const sendTarget = () => {
    if (targetWindow.isDestroyed()) {
      return;
    }

    targetWindow.webContents.send(MAIN_WINDOW_ROUTE_TARGET_CHANNEL, target);
  };

  if (targetWindow.webContents.isLoading()) {
    targetWindow.webContents.once("did-finish-load", sendTarget);
    return;
  }

  sendTarget();
}

/**
 * Responds to macOS Dock activation, restoring a hidden or minimized main window.
 * @returns Nothing.
 */
function activateMainWindow(): void {
  if (petWindow && !petWindow.isDestroyed()) {
    setPetWindowMode(false);
    return;
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    triggerAgentSourceAutoInject("activate_main_window");
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  triggerAgentSourceAutoInject("activate_main_window");
}

/**
 * 邀请链接（memmy://invite/<code>）：浏览器落地页靠它直接拉起 Memmy 并弹出「加入项目」。
 *
 * <p>链接有三条来路：macOS 的 open-url、Windows/Linux 的 second-instance 命令行、以及
 * 冷启动时就写在 argv 里的情况。三条路都只把邀请码交给界面，界面自己再向云端预览项目。</p>
 */

/** 冷启动时链接比界面先到：先排队，界面报到后一起发。 */
const pendingInviteCodes: string[] = [];

/**
 * 记下一个待发的邀请码，重复的不记两次。
 *
 * @param code 已校验过的邀请码。
 */
function queueInviteCode(code: string): void {
  if (!pendingInviteCodes.includes(code)) pendingInviteCodes.push(code);
}

/**
 * 把邀请码交给界面；应用或界面还没就绪就先记下。
 *
 * @param code 已校验过的邀请码。
 */
function deliverInviteCode(code: string): void {
  if (isQuitting) return;
  if (!isBootReady) {
    queueInviteCode(code);
    return;
  }
  activateMainWindow();
  const target = mainWindow;
  if (!target || target.isDestroyed() || !rendererReadyWebContentsIds.has(target.webContents.id)) {
    queueInviteCode(code);
    return;
  }
  target.webContents.send(INVITE_LINK_CHANNEL, code);
}

/**
 * 读一条深链接：不是邀请链接就安静忽略。
 *
 * @param raw 命令行参数或 open-url 给出的原始链接。
 */
function acceptInviteLink(raw: unknown): void {
  const code = parseInviteLink(raw);
  if (code) deliverInviteCode(code);
}

/**
 * 把排队中的邀请发给刚就绪的界面。
 *
 * @param target 刚报到的渲染进程。
 */
function flushPendingInviteCodes(target: WebContents): void {
  if (!pendingInviteCodes.length) return;
  for (const code of pendingInviteCodes.splice(0)) target.send(INVITE_LINK_CHANNEL, code);
}

/**
 * 注册 memmy:// 协议。
 *
 * <p>打包后由 electron-builder 写进 Info.plist / 注册表；开发态要手动指到 Electron 本体与本次入口，
 * 否则浏览器唤起的是另一个 Electron 应用。</p>
 */
function registerInviteProtocolClient(): void {
  try {
    if (app.isPackaged) {
      app.setAsDefaultProtocolClient(INVITE_LINK_SCHEME);
      return;
    }
    const entry = process.argv[1] ? resolve(process.argv[1]) : undefined;
    app.setAsDefaultProtocolClient(INVITE_LINK_SCHEME, process.execPath, entry ? [entry] : []);
  } catch (error) {
    console.warn("[invite] could not register the memmy protocol:", error);
  }
}

function triggerAgentSourceAutoInject(reason: string): void {
  const config = runtimeConfig;
  if (!config || agentSourceAutoInjectInFlight) {
    return;
  }

  const now = Date.now();
  if (now - lastAgentSourceAutoInjectTriggeredAt < AGENT_SOURCE_AUTO_INJECT_TRIGGER_DEBOUNCE_MS) {
    return;
  }

  agentSourceAutoInjectInFlight = true;
  lastAgentSourceAutoInjectTriggeredAt = now;
  const url = new URL("/api/agent-sources/auto-inject/run", config.baseUrl).toString();
  void fetch(url, {
    method: "POST",
    headers: {
      "x-memmy-local-token": config.localToken
    }
  }).catch((error) => {
    void writePackagedStartupLog(`agent-source-auto-inject-failed:${reason}:${String(error)}`);
  }).finally(() => {
    agentSourceAutoInjectInFlight = false;
  });
}

/**
 * After hiding the macOS title bar, puts the window buttons back in the top-left corner.
 *
 * @param targetWindow The main window to update.
 */
function updateFullWindowButtonPosition(targetWindow: BrowserWindow): void {
  if (process.platform !== "darwin") {
    return;
  }

  // A hiddenInset window with a custom traffic-light position drops the buttons to invisible (still
  // clickable) after a hide()/show() round-trip or an activation-policy flip (full<->pet). setWindowButtonPosition
  // only moves them, so force visibility back on every reposition to keep the buttons from vanishing.
  targetWindow.setWindowButtonVisibility(true);
  targetWindow.setWindowButtonPosition(resolveFullWindowButtonPosition());
}

/**
 * Pins the app to the light system theme.
 *
 * macOS paints the INACTIVE (blurred) hiddenInset traffic-light buttons using the color it infers for
 * the app theme. When it infers dark mode it draws them in a light color, which is invisible against
 * our light window background (#f1f8f7) — so the buttons look like they "disappear" whenever the window
 * loses focus. Forcing themeSource to "light" makes macOS draw the visible dark-gray inactive buttons.
 * The desktop UI is a fixed light theme, so this has no other visual impact.
 *
 * @returns Nothing.
 */
function forceLightWindowChrome(): void {
  if (process.platform !== "darwin") {
    return;
  }

  nativeTheme.themeSource = "light";
  watchMenuBarAppearance();
}

function watchMenuBarAppearance(): void {
  if (menuBarAppearanceWatching || process.platform !== "darwin") return;
  menuBarAppearanceWatching = true;
  const refreshRecordingGlyph = () => {
    recordingMenuBarCache = null;
    syncComputerHistoryTrayIndicator();
  };
  nativeTheme.on("updated", refreshRecordingGlyph);
  systemPreferences.subscribeNotification("AppleInterfaceThemeChangedNotification", refreshRecordingGlyph);
}

/**
 * Broadcasts the main window's fullscreen state to the renderer, driving the sidebar tool buttons'
 * edge-aligned layout.
 *
 * @param targetWindow The window to sync.
 * @returns Nothing.
 */
function syncMainWindowFullScreenState(targetWindow: BrowserWindow): void {
  if (targetWindow.isDestroyed()) {
    return;
  }

  targetWindow.webContents.send("memmy:main-window-fullscreen-changed", {
    isFullScreen: isWindowFullScreenLike(targetWindow)
  });
}

/**
 * Listens for the main window entering/leaving system fullscreen and pushes the initial state once
 * the page finishes loading.
 *
 * @param targetWindow The window to sync.
 * @returns Nothing.
 */
function attachMainWindowFullScreenSync(targetWindow: BrowserWindow): void {
  const sync = () => syncMainWindowFullScreenState(targetWindow);
  targetWindow.on("enter-full-screen", sync);
  targetWindow.on("leave-full-screen", sync);
  targetWindow.webContents.on("did-finish-load", sync);
}

/**
 * Switches the macOS app activation policy: full mode stays a regular app, pet mode stays resident
 * across Spaces as an accessory floating window.
 *
 * @param policy The macOS activation policy.
 * @returns Nothing.
 */
function setMacOsActivationPolicy(policy: "regular" | "accessory"): void {
  if (process.platform !== "darwin") {
    return;
  }

  app.setActivationPolicy(policy);
}

/**
 * Closes the pet window.
 * @returns Nothing.
 */
function closePetWindow(): void {
  cancelQueuedPetWindowClose();
  stopActivePetWindowDrag(false);
  const targetPetWindow = petWindow;
  petWindow = null;
  latestPetWindowLayout = null;
  petMascotScreenAnchor = null;
  latestPetWindowBounds = null;
  if (targetPetWindow && !targetPetWindow.isDestroyed()) {
    programmaticPetWindowCloses.add(targetPetWindow);
    targetPetWindow.close();
  }
}

/**
 * Closes the pet window asynchronously, to avoid destroying the requesting renderer inside the
 * setPetWindow IPC handler.
 * @returns Nothing.
 */
function queuePetWindowClose(): void {
  cancelQueuedPetWindowClose();
  queuedPetWindowClose = setTimeout(() => {
    queuedPetWindowClose = null;
    closePetWindow();
  }, 0);
}

/**
 * Cancels a pending pet window close task.
 * @returns Nothing.
 */
function cancelQueuedPetWindowClose(): void {
  if (!queuedPetWindowClose) {
    return;
  }

  clearTimeout(queuedPetWindowClose);
  queuedPetWindowClose = null;
}

/**
 * Configures the pet window's always-on-top priority and all-workspace visibility.
 *
 * @param targetWindow The pet window whose priority should be raised.
 * @returns Nothing.
 */
function configurePetWindowPriority(targetWindow: BrowserWindow): void {
  targetWindow.setAlwaysOnTop(true, petWindowAlwaysOnTopLevel);
  targetWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  targetWindow.setSkipTaskbar(true);
}

/**
 * Creates the renderer's security isolation configuration.
 *
 * @returns The BrowserWindow webPreferences configuration.
 */
function createWebPreferences() {
  return {
    // preload: path to the CommonJS preload file, responsible for exposing the controlled IPC bridge.
    preload: join(import.meta.dirname, "../preload/preload.cjs"),
    // contextIsolation: isolates the web page context from the Electron preload context.
    contextIsolation: true,
    // nodeIntegration: forbids the renderer from directly accessing Node.js APIs.
    nodeIntegration: false
  } as const;
}

function isBrowserPageUrl(input: string): boolean {
  if (input === 'about:blank') return true;
  try {
    const protocol = new URL(input).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch { return false; }
}

/**
 * Binds the new-window open interception.
 *
 * @param targetWindow The Electron window whose window.open should be intercepted.
 * @returns Nothing.
 */
function attachWindowOpenHandler(targetWindow: BrowserWindow): void {
  targetWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalUrl(url);
    return { action: "deny" };
  });
}

/**
 * Provides the renderer with a browser-style context menu for text, input fields, and links.
 *
 * @param targetWindow The window to bind the menu policy to.
 * @returns Nothing.
 */
function attachRendererContextMenu(targetWindow: BrowserWindow): void {
  targetWindow.webContents.on("context-menu", (event, params) => {
    const appContentWidth = targetWindow.getContentBounds().width;
    const commands = resolveRendererContextMenuCommands({
      ...params,
      maxLabelWidthPx: resolveRendererContextMenuMaxLabelWidth(appContentWidth)
    });
    if (!commands.length) {
      return;
    }

    event.preventDefault();
    Menu.buildFromTemplate(commands.map((command) => rendererContextMenuCommandToItem(command))).popup({
      window: targetWindow
    });
  });
}

function rendererContextMenuCommandToItem(command: RendererContextMenuCommand): MenuItemConstructorOptions {
  switch (command.kind) {
    case "separator":
      return { type: "separator" };
    case "role":
      return { role: command.role, enabled: command.enabled };
    case "openLink":
      return {
        label: command.label,
        click: () => {
          void openExternalUrl(command.url).catch((error: unknown) => {
            console.warn("open context menu link failed", error);
          });
        }
      };
    case "copyLink":
      return {
        label: command.label,
        click: () => clipboard.writeText(command.url)
      };
    case "searchSelection":
      return {
        label: command.label,
        click: () => {
          void openExternalUrl(command.url).catch((error: unknown) => {
            console.warn("open context menu search failed", error);
          });
        }
      };
  }
}

/**
 * Intercepts browser-level keyboard shortcuts in the Electron renderer.
 *
 * @param targetWindow The window to bind the shortcut policy to.
 * @returns Nothing.
 */
function attachRendererShortcutGuards(targetWindow: BrowserWindow): void {
  targetWindow.webContents.on("before-input-event", (event, input) => {
    if (shouldBlockRendererReloadShortcut(input)) {
      event.preventDefault();
    }
  });
}

/**
 * Resolves the renderer page URL.
 *
 * @param mode The frontend mode this window should force into.
 * @returns The dev-mode Vite URL or the production local index.html URL.
 */
function resolveRendererUrl(mode: DesktopWindowMode, target: RendererRouteTarget | null = null): string {
  return resolveDesktopRendererUrl({
    explicitUrl: process.env.MEMMY_RENDERER_URL,
    isPackaged: app.isPackaged,
    mainDir: import.meta.dirname,
    mode,
    packagedRendererBaseUrl: packagedRendererBaseUrl ?? undefined,
    target
  });
}

/**
 * Validates the full-window target route requested by the renderer.
 *
 * @param value The raw IPC target.
 * @returns A supported target route; null when invalid.
 */
function parseRendererRouteTarget(value: unknown): RendererRouteTarget | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const record = value as Record<string, unknown>;
  const route = typeof record.route === "string" && ["/welcome", "/token-detail", "/login", "/api-key", "/api-key-models", "/api-key-optional", "/onboarding", "/main", "/tools", "/memory", "/memory-sources", "/literature-review", "/settings"].includes(record.route) ? record.route : null;
  const hash = typeof record.hash === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(record.hash) ? record.hash : null;
  const agentChatId = route === "/main" && typeof record.agentChatId === "string" && /^[A-Za-z0-9_:-]{1,128}$/.test(record.agentChatId) ? record.agentChatId : null;
  const petIntent = record.petIntent === "user" ? "user" : null;
  if (!route && !hash && !agentChatId && !petIntent) {
    return null;
  }

  return { route, hash, agentChatId, petIntent };
}

/**
 * Reads the bootstrap scenario used for development/debugging.
 * @returns The completed scenario or undefined.
 */
function getBootstrapScenario(): BootstrapScenario | undefined {
  return process.env.MEMMY_BOOTSTRAP_SCENARIO === "completed" ? "completed" : undefined;
}

function handleAnalyticsClientId(_event: IpcMainEvent, payload: unknown): void {
  if (!payload || typeof payload !== "object") {
    return;
  }

  const { clientId, appEnv, appEdition } = payload as {
    clientId?: unknown;
    appEnv?: unknown;
    appEdition?: unknown;
  };
  if (typeof clientId === "string" && clientId) {
    analyticsClientId = clientId;
    // gtag is the source of truth: always overwrite so CLI picks up reinstall/new IDs.
    try {
      const path = persistSharedAnalyticsClientId(clientId);
      console.log("[analytics] shared client_id persisted:", path);
    } catch (error) {
      console.warn("[analytics] failed to persist shared client_id:", error);
    }
  }
  if (appEnv === "dev" || appEnv === "prod") {
    analyticsAppEnv = appEnv;
  }
  if (appEdition === "cn" || appEdition === "intl") {
    analyticsAppEdition = appEdition;
  }
}

async function sendAppExitEvent(): Promise<void> {
  if (!analyticsClientId) return;
  try {
    await trackAnalyticsEvent({
      eventName: "app_exit",
      clientId: analyticsClientId,
      appEnv: analyticsAppEnv ?? undefined,
      appEdition: analyticsAppEdition ?? resolveCurrentDesktopEdition(),
    });
    console.log("[analytics] app_exit sent");
  } catch (error) {
    console.warn("[analytics] app_exit send failed:", error);
  }
}

async function sendAppExitEventBeforeQuit(): Promise<void> {
  const exitEvent = sendAppExitEvent();
  await Promise.race([exitEvent, delay(APP_QUIT_ANALYTICS_GRACE_MS)]);
}

let hasSingleInstanceLock = app.requestSingleInstanceLock();
let lastSecondInstanceActivateAt = 0;
let didWaitForSingleInstanceLock = false;
let hasIgnoredStaleReopenQuit = false;
const computerHistoryPermissionSessionId = randomUUID();
let shouldRelaunchAfterQuitCleanup = false;
const macPermissionRestartIntent = new MacPermissionRestartIntent();
let isMacSystemQuitInProgress = false;
let hasCapturedMacPermissionRestart = false;
let permissionQuitNotificationSequence: number | null = null;
let permissionQuitSameDispatch = false;
const MACOS_PERMISSION_RELAUNCH_ARG = '--memmy-permission-relaunch';
const wasMacPermissionRelaunch = process.platform === 'darwin' && process.argv.includes(MACOS_PERMISSION_RELAUNCH_ARG);
const appProcessStartedAt = Date.now();

// 邀请链接（memmy://invite/<code>）的三条来路：macOS 的 open-url、冷启动的 argv（在获得单实例锁后读）、
// Windows/Linux 的 second-instance（在它的监听里读）。open-url 必须在 ready 之前就注册。
registerInviteProtocolClient();
app.on("open-url", (event, url) => {
  event.preventDefault();
  acceptInviteLink(url);
});

/**
 * Waits for the single-instance lock while a previous instance finishes exiting.
 *
 * macOS "Quit & Reopen" (shown after privacy toggles such as the microphone permission) starts the
 * replacement instance while the old process is still running its quit cleanup and therefore still
 * holds the lock. Instead of giving up immediately — which turns "Quit & Reopen" into a plain quit —
 * retry until the old instance releases the lock or the deadline passes. The deadline comfortably
 * exceeds the quit-cleanup force-exit delay, so a genuinely running healthy instance is the only
 * case that still reaches the timeout.
 *
 * @returns Whether this instance owns the single-instance lock.
 */
async function waitForSingleInstanceLock(): Promise<boolean> {
  const deadline = Date.now() + SINGLE_INSTANCE_LOCK_WAIT_DEADLINE_MS;
  while (!hasSingleInstanceLock && Date.now() < deadline) {
    didWaitForSingleInstanceLock = true;
    await delay(SINGLE_INSTANCE_LOCK_RETRY_INTERVAL_MS);
    hasSingleInstanceLock = app.requestSingleInstanceLock();
  }
  return hasSingleInstanceLock;
}

/**
 * Detects the stale quit request macOS delivers to a freshly reopened instance.
 *
 * The "Quit & Reopen" flow quits the old instance and reopens the app, but when the old instance
 * shuts down slowly the reopen races ahead and the quit request is delivered to the replacement
 * instance instead — the reopened window flashes briefly and the app is gone. Having waited for the
 * single-instance lock is the fingerprint of that reopen race. Ignore only a verified Settings
 * request shortly after such a launch; rlgo also needs the marker from our permission relaunch.
 * Ordinary user quits and system termination are never treated as a stale reopen request.
 *
 * @returns Whether the current quit request should be ignored as stale.
 */
function shouldIgnoreStaleReopenQuit(context: MacPermissionQuitContext | null): boolean {
  if (process.platform !== "darwin" || !didWaitForSingleInstanceLock
    || hasIgnoredStaleReopenQuit
    || Date.now() - appProcessStartedAt > MACOS_STALE_REOPEN_QUIT_GRACE_MS) return false;
  if (!isMacPermissionSystemQuit(context,
    { permissionRequested: wasMacPermissionRelaunch, systemSessionEnding: false })) return false;
  const probe = readMacSystemSessionProbe();
  return !probe.ending || (probe.source === "notification"
    && context?.senderBundleId === "com.apple.settings.PrivacySecurity.extension"
    && context.quitReason === "rlgo" && wasMacPermissionRelaunch);
}

app.on("second-instance", (_event, argv) => {
  if (isQuitting || isQuitCleanupInProgress) {
    // The other instance is a replacement waiting for this instance's lock; let it take over.
    return;
  }

  // Windows 与 Linux 把 memmy://invite/... 当作参数交给已经在跑的实例；链接不该被下面的防抖吃掉。
  const inviteCode = findInviteLink(argv);
  if (inviteCode) deliverInviteCode(inviteCode);

  // A waiting replacement instance retries the lock every few hundred milliseconds and each retry
  // fires second-instance; debounce so a healthy primary does not keep re-stealing focus.
  const now = Date.now();
  if (now - lastSecondInstanceActivateAt < SECOND_INSTANCE_ACTIVATE_DEBOUNCE_MS) {
    return;
  }
  lastSecondInstanceActivateAt = now;

  if (isBootReady) {
    activateMainWindow();
  }
});

async function handleStartupFailure(error: unknown): Promise<void> {
  if (isStartupFailureReported) return;
  isStartupFailureReported = true;
  startupRendererCleanup?.();
  console.error(error);
  bootStage = "failed";
  await writePackagedStartupLog(`boot:error\n${formatStartupError(error)}`);
  if (isQuitting) return;
  closeSplashWindow("boot-error");
  if (updateWindowSession) {
    // macOS observes this process exiting. The Windows prompt consumes a result file.
    await updateWindowSession.fail?.().catch(() => showPackagedStartupError(error));
  } else {
    showPackagedStartupError(error);
  }
  app.quit();
}

function handleRendererLoadFailure(error: unknown): void {
  if (isQuitting || (error as { code?: string } | null)?.code === "ERR_ABORTED") return;
  if (updateWindowSession || (splashWindow && !splashWindow.isDestroyed())) {
    void handleStartupFailure(error);
    return;
  }
  console.warn("renderer load failed:", error);
}

function recordShellProcessDiagnostic(diagnostic: RendererRecoveryDiagnostic | {
  event: "child-process-gone"; type: string; reason: string; exitCode: number;
}): void {
  const message = `shell-process:${JSON.stringify(diagnostic)}`;
  try { writeProcessDiagnostic(message); } catch { /* The independent startup log remains available. */ }
  void writePackagedStartupLog(message);
}

function attachShellRendererRecovery(targetWindow: BrowserWindow, mode: DesktopWindowMode): void {
  const id = targetWindow.webContents.id;
  const recovery = attachRendererRecovery({
    window: targetWindow,
    mode,
    isQuitting: () => isQuitting || programmaticPetWindowCloses.has(targetWindow),
    isStartup: () => startupRendererCleanup !== null,
    clearRendererState: () => {
      rendererReadyWebContentsIds.delete(id);
      rendererReadyWaiters.get(id)?.(false);
      if (pendingMainWindowAction?.targetWindow === targetWindow) pendingMainWindowAction = null;
    },
    reload: () => targetWindow.loadURL(rendererRecoveryUrl(targetWindow.webContents.getURL(), resolveRendererUrl(mode))),
    showRecoveryDialog: async () => {
      const chinese = app.getLocale().toLowerCase().startsWith("zh");
      const result = await dialog.showMessageBox(targetWindow, {
        type: "error", title: "Memmy",
        message: chinese ? "界面暂时无法显示" : "The Memmy interface is unavailable",
        detail: chinese ? "可以重新加载界面，或退出后重新打开 Memmy。" : "Reload the interface, or quit and reopen Memmy.",
        buttons: chinese ? ["重新加载", "退出 Memmy"] : ["Reload", "Quit Memmy"],
        defaultId: 0, cancelId: 1, noLink: true
      });
      return result.response === 0 ? "reload" : "quit";
    },
    quit: () => app.quit(),
    record: recordShellProcessDiagnostic
  });
  rendererRecoveries.set(id, recovery);
  targetWindow.once("closed", () => rendererRecoveries.delete(id));
}

app.on("child-process-gone", (_event, details) => {
  recordShellProcessDiagnostic({ event: "child-process-gone", type: details.type,
    reason: details.reason, exitCode: details.exitCode });
});

app.whenReady().then(async () => {
  powerMonitor.on("resume", () => {
    void wakeLocalSchedules().catch(() => console.warn("Schedule wake failed"));
  });
  if (!(await waitForSingleInstanceLock())) {
    // An instance is already running: this instance exits directly, to avoid a second instance
    // contending for the fixed ports (memory 18960 / agent gateway) and causing a startup failure.
    app.quit();
    return;
  }

  // 冷启动时链接就在 argv 里（Windows / Linux）：这时界面还没起来，先排进待发队列，界面报到后一起发。
  const launchInviteCode = findInviteLink(process.argv);
  if (launchInviteCode) queueInviteCode(launchInviteCode);

  const windowsUpgradeLockPath = resolveWindowsUpgradeRelayLockPath();
  if (windowsUpgradeLockPath && existsSync(windowsUpgradeLockPath)) {
    app.exit(0);
    return;
  }

  try {
    repairWindowsLaunchAtLogin(app, currentWindowsLaunchAtLoginEnvironment());
  } catch (error) {
    void writePackagedStartupLog(`windows-login-item-repair-failed:${formatStartupError(error)}`);
  }

  installMacQuitEventObserver();
  await boot();
}).catch(handleStartupFailure);

app.on("activate", () => {
  if (isQuitting || isQuitCleanupInProgress) {
    if (isMacSystemSessionEnding()) {
      shouldRelaunchAfterQuitCleanup = false;
      return;
    }
    // macOS "Quit & Reopen" delivers the reopen as an activate event to this still-dying instance
    // when the quit cleanup is slow, so no replacement process is ever spawned. Honor the reopen
    // by relaunching once cleanup finishes instead of letting the app end up fully closed.
    shouldRelaunchAfterQuitCleanup = true;
    void writePackagedStartupLog("quit:reopen-requested-during-quit");
    return;
  }

  if (isBootReady) {
    if (consumePetWindowCloseActivateSuppression()) {
      return;
    }

    activateMainWindow();
  }
});

app.on("window-all-closed", () => {
  if (isQuitting) return;
  if (!shouldQuitWhenAllWindowsClosed(process.platform, isBootReady)) {
    if (!isBootReady) {
      void writePackagedStartupLog(`boot:window-all-closed-ignored:${bootStage}`);
    }
    return;
  }
  app.quit();
});

/** Electron emits before-quit after the quit AppleEvent is dispatched, so record it on delivery. */
function installMacQuitEventObserver(): void {
  if (process.platform !== "darwin") return;
  try {
    if (loadMenuBarAppearanceNative()?.installQuitEventObserver?.() !== true) {
      void writePackagedStartupLog("quit:apple-event-observer-unavailable");
    }
  } catch (error) {
    void writePackagedStartupLog(`quit:apple-event-observer-failed:${String(error)}`);
  }
}

type MacSystemSessionProbe = {
  ending: boolean;
  source: "clear" | "notification" | "unavailable" | "error" | "latched";
  mainThread: boolean | null;
  observerInstalled: boolean | null;
  notificationSequence: number | null;
  notificationAgeMs: number | null;
};

/** Keep the original native evidence separate from a later TypeScript veto. */
function readMacSystemSessionProbe(): MacSystemSessionProbe {
  const unknown = (source: "unavailable" | "error" | "latched"): MacSystemSessionProbe => ({
    ending: true, source, mainThread: null, observerInstalled: null,
    notificationSequence: null, notificationAgeMs: null,
  });
  if (isMacSystemQuitInProgress) return unknown("latched");
  try {
    const state = loadMenuBarAppearanceNative()?.readSystemSessionEndingState?.();
    if (!state || state.mainThread !== true || state.observerInstalled !== true
      || typeof state.notificationRecent !== "boolean"
      || !Number.isSafeInteger(state.notificationSequence) || state.notificationSequence < 0) {
      return { ...unknown("unavailable"), mainThread: state?.mainThread ?? null,
        observerInstalled: state?.observerInstalled ?? null };
    }
    return {
      ending: state.notificationRecent === true,
      source: state.notificationRecent === true ? "notification" : "clear",
      mainThread: state.mainThread,
      observerInstalled: state.observerInstalled,
      notificationSequence: state.notificationSequence,
      notificationAgeMs: typeof state.notificationAgeMs === "number" ? state.notificationAgeMs : null,
    };
  } catch {
    return unknown("error");
  }
}

/** A later system notification or AppleEvent still overrides a pending reopen. */
function isMacSystemSessionEnding(): boolean {
  if (process.platform !== "darwin") return false;
  const probe = readMacSystemSessionProbe();
  const notificationUnchangedSincePermissionQuit = hasCapturedMacPermissionRestart
    && probe.source === "notification"
    && probe.notificationSequence === permissionQuitNotificationSequence;
  const ending = probe.ending && !notificationUnchangedSincePermissionQuit;
  if (ending && (isQuitting || isQuitCleanupInProgress)) isMacSystemQuitInProgress = true;
  return ending;
}

/** Read once, before guide cancellation or asynchronous quit cleanup. */
function readMacQuitContext(): MacPermissionQuitContext | null {
  if (process.platform !== "darwin" || !hasSingleInstanceLock || isQuitCleanupComplete) return null;
  try {
    return loadMenuBarAppearanceNative()?.readCurrentQuitContext?.() ?? null;
  } catch (error) {
    void writePackagedStartupLog(`quit:system-permission-request-check-failed:${String(error)}`);
    return null;
  }
}

function captureMacPermissionRestartRequest(context: MacPermissionQuitContext | null): boolean {
  if (process.platform !== "darwin" || !hasSingleInstanceLock || isQuitCleanupComplete) return false;
  try {
    // AppKit may emit before-quit twice while dispatching one AppleEvent, but
    // native quit context is intentionally single-use. A separate user action
    // runs in a later turn and still cancels the pending permission restart.
    if (!context && isQuitCleanupInProgress && hasCapturedMacPermissionRestart
      && permissionQuitSameDispatch) return true;
    const permissionRequested = macPermissionRestartIntent.consume()
      || (isQuitCleanupInProgress && hasCapturedMacPermissionRestart);
    const sessionProbe = readMacSystemSessionProbe();
    const verifiedPermissionQuit = context?.senderBundleId === "com.apple.settings.PrivacySecurity.extension"
      && context.quitReason === "rlgo"
      && isMacPermissionSystemQuit(context, { permissionRequested, systemSessionEnding: false });
    // Privacy & Security can issue rlgo during Quit & Reopen. A notification
    // already present when that exact request arrives is weaker evidence than its
    // verified sender plus a fresh, app-owned permission intent.
    const ignoreExistingNotification = verifiedPermissionQuit && sessionProbe.source === "notification";
    const systemSessionEnding = sessionProbe.ending && !ignoreExistingNotification;
    if (systemSessionEnding) {
      isMacSystemQuitInProgress = true;
      shouldRelaunchAfterQuitCleanup = false;
    }
    const permissionRestart = isMacPermissionSystemQuit(context, {
      permissionRequested, systemSessionEnding,
    });
    if (!permissionRestart && isMacSystemSessionQuit(context)) {
      isMacSystemQuitInProgress = true;
      shouldRelaunchAfterQuitCleanup = false;
    }
    if (!permissionRestart && isQuitCleanupInProgress) {
      // A later ordinary Quit overrides an earlier permission reopen request.
      shouldRelaunchAfterQuitCleanup = false;
      hasCapturedMacPermissionRestart = false;
      permissionQuitSameDispatch = false;
    }
    if (context?.eventClass === "aevt" && context.eventId === "quit") {
      void writePackagedStartupLog(`quit:apple-event:${JSON.stringify({
        senderBundleId: context.senderBundleId, senderExecutablePath: context.senderExecutablePath,
        quitReason: context.quitReason, permissionRestart, permissionRequested,
        systemSessionEnding, sessionProbe, ignoreExistingNotification,
      })}`);
    }
    if (!permissionRestart) return false;
    hasCapturedMacPermissionRestart = true;
    permissionQuitNotificationSequence = verifiedPermissionQuit ? sessionProbe.notificationSequence : null;
    permissionQuitSameDispatch = true;
    queueMicrotask(() => { permissionQuitSameDispatch = false; });
    shouldRelaunchAfterQuitCleanup = true;
    void writePackagedStartupLog(`quit:system-permission-restart-requested:${context?.senderBundleId}`);
    return true;
  } catch (error) {
    void writePackagedStartupLog(`quit:system-permission-request-check-failed:${String(error)}`);
    return false;
  }
}

app.on("before-quit", (event) => {
  const quitContext = readMacQuitContext();
  if (shouldIgnoreStaleReopenQuit(quitContext)) {
    hasIgnoredStaleReopenQuit = true;
    shouldRelaunchAfterQuitCleanup = false;
    hasCapturedMacPermissionRestart = false;
    event.preventDefault();
    void writePackagedStartupLog("quit:ignored-stale-reopen-quit");
    return;
  }
  // Capture before quit cleanup closes permission observers.
  captureMacPermissionRestartRequest(quitContext);
  if (!hasSingleInstanceLock) {
    return;
  }
  if (isQuitCleanupComplete) {
    return;
  }

  event.preventDefault();
  isQuitting = true;
  closeSplashWindow("quit");
  hideAppShellForQuit();
  if (isQuitCleanupInProgress) {
    return;
  }

  isQuitCleanupInProgress = true;
  stopMemoryServiceForCurrentQuit = readStopMemoryServiceOnExitSetting();
  void writePackagedStartupLog("quit:cleanup-start");
  armQuitCleanupForceExitTimer();
  void cleanupBeforeQuit()
    .catch(async (error: unknown) => {
      console.warn("quit cleanup failed:", error);
      await writePackagedStartupLog(`quit:cleanup-failed\n${formatStartupError(error)}`);
    })
    .finally(() => {
      clearQuitCleanupForceExitTimer();
      isQuitCleanupComplete = true;
      isQuitCleanupInProgress = false;
      if (process.platform === 'darwin') {
        stopComputerUseAgentsOnExitSync(app.isPackaged, process.resourcesPath,
          process.env.MEMMY_DEV_COMPUTER_USE_BINARY);
      }
      relaunchAfterQuitCleanupIfRequested();
      app.quit();
    });
});

/**
 * Relaunches the app after quit cleanup when a reopen request arrived mid-quit.
 *
 * @returns Nothing.
 */
function relaunchAfterQuitCleanupIfRequested(): void {
  if (!shouldRelaunchAfterQuitCleanup) {
    return;
  }

  shouldRelaunchAfterQuitCleanup = false;
  if (isMacSystemSessionEnding()) {
    void writePackagedStartupLog("quit:relaunch-cancelled-system-session-ending");
    return;
  }
  void writePackagedStartupLog("quit:relaunching-after-cleanup");
  // Do not let a later ordinary relaunch inherit this one-process permission marker.
  const args = process.argv.slice(1).filter(arg => arg !== MACOS_PERMISSION_RELAUNCH_ARG);
  if (process.platform === 'darwin' && hasCapturedMacPermissionRestart) args.push(MACOS_PERMISSION_RELAUNCH_ARG);
  app.relaunch({ args });
}

function armQuitCleanupForceExitTimer(timeoutMs = APP_QUIT_CLEANUP_FORCE_EXIT_DELAY_MS): void {
  clearQuitCleanupForceExitTimer();
  // cleanupBeforeQuit clears the global while its asynchronous service close is pending.
  const services = runtimeServices;
  quitCleanupForceExitTimer = setTimeout(() => {
    console.warn("quit cleanup timed out; forcing app exit");
    // Apply the same service-lifecycle choice when graceful cleanup times out.
    try {
      services?.terminateSync({ stopMemory: stopMemoryServiceForCurrentQuit });
    } catch (error) {
      console.warn("Failed to terminate runtime services during forced quit:", error);
    }
    if (process.platform === 'darwin') {
      stopComputerUseAgentsOnExitSync(app.isPackaged, process.resourcesPath,
        process.env.MEMMY_DEV_COMPUTER_USE_BINARY);
    }
    relaunchAfterQuitCleanupIfRequested();
    app.exit(0);
  }, timeoutMs);
  quitCleanupForceExitTimer.unref?.();
}

function hideAppShellForQuit(): void {
  for (const targetWindow of BrowserWindow.getAllWindows()) {
    if (!targetWindow.isDestroyed()) {
      targetWindow.hide();
    }
  }

  if (process.platform === "darwin") {
    app.dock?.hide();
  }
}

function clearQuitCleanupForceExitTimer(): void {
  if (!quitCleanupForceExitTimer) {
    return;
  }

  clearTimeout(quitCleanupForceExitTimer);
  quitCleanupForceExitTimer = null;
}

async function traceQuitCleanup<T>(stage: string, operation: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  console.info(`[quit] ${stage}:start`);
  try { return await operation(); }
  finally { console.info(`[quit] ${stage}:finished elapsedMs=${Date.now() - startedAt}`); }
}

async function cleanupBeforeQuit(): Promise<void> {
  if (requiredUpdateBackgroundFirstCheckTimer) {
    clearTimeout(requiredUpdateBackgroundFirstCheckTimer);
    requiredUpdateBackgroundFirstCheckTimer = null;
  }
  if (requiredUpdateBackgroundCheckTimer) {
    clearTimeout(requiredUpdateBackgroundCheckTimer);
    requiredUpdateBackgroundCheckTimer = null;
  }
  if (pendingMainWindowAction) {
    pendingMainWindowAction = null;
  }
  clearPetWindowCloseActivateSuppression();
  closePetWindow();
  await traceQuitCleanup("prepared-update", async () => { await installPreparedRequiredUpdateOnQuit(); });
  ipcMain.removeHandler("memmy:get-runtime-config");
  ipcMain.removeHandler("memmy:get-app-info");
  ipcMain.removeHandler("memmy:get-installation-id");
  ipcMain.removeHandler("memmy:check-for-updates");
  ipcMain.removeHandler("memmy:download-update");
  ipcMain.removeHandler("memmy:open-update-installer");
  ipcMain.removeHandler("memmy:openExternal");
  ipcMain.removeHandler("memmy:browser-clear-data");
  ipcMain.removeHandler('memmy:browser:user-navigation');
  ipcMain.removeHandler('memmy:browser-extension:reveal');
  ipcMain.removeHandler('memmy:browser-extension:directory');
  ipcMain.removeAllListeners(EXTERNAL_BROWSER_EXTENSION_DRAG_CHANNEL);
  ipcMain.removeHandler('memmy:browser-extension:prepare');
  ipcMain.removeHandler('memmy:browser-extension:installed');
  ipcMain.removeHandler('memmy:browser-extension:installation');
  ipcMain.removeHandler('memmy:browser-extension:running');
  ipcMain.removeHandler('memmy:browser-downloads:settings');
  ipcMain.removeHandler('memmy:browser-downloads:choose-directory');
  ipcMain.removeHandler('memmy:browser-downloads:default-directory');
  ipcMain.removeHandler('memmy:browser-downloads:ask-before');
  ipcMain.removeHandler('memmy:browser-access:list');
  ipcMain.removeHandler('memmy:browser-access:set');
  ipcMain.removeHandler('memmy:browser-use-site-policy:list');
  ipcMain.removeHandler('memmy:browser-use-site-policy:upsert');
  ipcMain.removeHandler('memmy:browser-use-site-policy:remove');
  ipcMain.removeHandler('memmy:browser-allow-all:get');
  ipcMain.removeHandler('memmy:browser-allow-all:set');
  ipcMain.removeHandler("memmy:open-computer-history-markdown");
  ipcMain.removeHandler("memmy:guide-memmy-permission");
  ipcMain.removeHandler("memmy:restart-for-computer-history-permissions");
  ipcMain.removeHandler("memmy:get-computer-history-permission-session");
  ipcMain.removeHandler("memmy:openAgentTool");
  ipcMain.removeHandler("memmy:openMailto");
  ipcMain.removeHandler("memmy:copy-image-to-clipboard");
  ipcMain.removeHandler("memmy:save-image");
  ipcMain.removeHandler("memmy:get-system-file-icon");
  ipcMain.removeHandler("memmy:get-system-folder-icon");
  ipcMain.removeHandler("memmy:show-item-in-folder");
  ipcMain.removeHandler("memmy:save-file");
  ipcMain.removeHandler("memmy:export-memory-database");
  ipcMain.removeHandler("memmy:install-cli-tools");
  ipcMain.removeHandler("memmy:watch-memory-startup");
  ipcMain.removeHandler("memmy:restart-memory-service");
  ipcMain.removeHandler("memmy:open-logs-directory");
  ipcMain.removeHandler("memmy:export-diagnostics-report");
  ipcMain.removeHandler("memmy:lock-screen-remote:get");
  ipcMain.removeHandler("memmy:lock-screen-remote:set");
  lockScreenRemote?.dispose();
  lockScreenRemote = undefined;
  ipcMain.removeHandler("memmy:get-launch-at-login");
  ipcMain.removeHandler("memmy:set-launch-at-login");
  ipcMain.removeHandler("memmy:get-microphone-access-status");
  ipcMain.removeHandler("memmy:get-full-disk-access-status");
  ipcMain.removeHandler("memmy:request-microphone-access");
  ipcMain.removeHandler("memmy:select-project-directory");
  ipcMain.removeHandler("memmy:select-empty-project-directory");
  ipcMain.removeHandler("memmy:read-workspace-directory");
  ipcMain.removeHandler("memmy:write-workspace-file");
  ipcMain.removeHandler("memmy:notify-task-done");
  ipcMain.removeHandler("memmy:notify-update-available");
  ipcMain.removeHandler("memmy:set-pet-window");
  ipcMain.removeHandler("memmy:hide-pet-window");
  ipcMain.removeHandler("memmy:set-menu-bar-icon");
  ipcMain.removeListener("memmy:set-computer-history-tray-indicator", handleComputerHistoryTrayIndicator);
  ipcMain.removeHandler("memmy:complete-main-window-action");
  ipcMain.removeListener("memmy:move-pet-window", handleMovePetWindow);
  ipcMain.removeListener("memmy:start-pet-window-drag", handleStartPetWindowDrag);
  ipcMain.removeListener("memmy:stop-pet-window-drag", handleStopPetWindowDrag);
  ipcMain.removeListener("memmy:update-pet-window-layout", handleUpdatePetWindowLayout);
  ipcMain.removeListener("memmy:analytics-client-id", handleAnalyticsClientId);
  unregisterTeachingRecordingControls();
  areIpcHandlersRegistered = false;
  destroyMenuBarTray();
  const services = runtimeServices;
  runtimeServices = null;
  memoryServiceControl = null;
  const backend = localBackend;
  localBackend = null;
  browserWebviewDownloads?.dispose();
  browserWebviewDownloads = null;
  disposeBrowserWebviewPermissions?.();
  disposeBrowserWebviewPermissions = null;
  // Native app agents belong to LaunchServices, outside the gateway process tree.
  // Start their bounded shutdown before awaiting services, which may fail or hit the quit deadline.
  const nativeAgentShutdown = process.platform === 'darwin'
    ? traceQuitCleanup("native-history-agent", () => stopComputerUseAgentForPermissionRestart(app.isPackaged, process.resourcesPath,
      process.env.MEMMY_DEV_COMPUTER_USE_BINARY)).catch(error => {
        console.warn("Failed to stop the native Computer Use agent during quit cleanup:", error);
      })
    : Promise.resolve();
  try {
    await traceQuitCleanup("runtime-services", async () => {
      await services?.close({ stopMemory: stopMemoryServiceForCurrentQuit });
    });
  } finally {
    await nativeAgentShutdown;
  }
  browserSidebarBridge?.dispose();
  browserSidebarBridge = null;
  embeddedBrowserDriver.dispose();
  pipScreenPermissionGuide?.dispose();
  pipScreenPermissionGuide = null;
  computerUseSurfaceWindows?.dispose();
  computerUseSurfaceWindows = null;
  await traceQuitCleanup("backend", async () => backend?.close());
  await traceQuitCleanup("renderer", stopPackagedRendererServer);
  await traceQuitCleanup("analytics", sendAppExitEventBeforeQuit);
}

function readStopMemoryServiceOnExitSetting(): boolean {
  try {
    // Windows updates and reboot handoffs cannot safely leave a detached
    // Memmy.exe memory-service behind: it shares the app executable and can
    // be mistaken for the desktop process by the next launch/update.
    return localBackend?.getAppSettings().stopMemoryServiceOnExit
      ?? process.platform === "win32";
  } catch {
    return process.platform === "win32";
  }
}

/** Resolves the runtime paths used by the Windows login item adapter. */
function currentWindowsLaunchAtLoginEnvironment(): WindowsLaunchAtLoginEnvironment {
  return {
    platform: process.platform,
    isPackaged: app.isPackaged,
    executablePath: process.execPath,
    localAppDataPath: process.env.LOCALAPPDATA,
    systemRootPath: process.env.SystemRoot ?? process.env.WINDIR
  };
}

async function copyDesktopImageToClipboard(request: DesktopImageActionRequest, senderUrl: string): Promise<void> {
  const imageData = await fetchDesktopImage(request, senderUrl);
  const image = nativeImage.createFromBuffer(imageData.buffer);
  if (image.isEmpty()) {
    throw new Error("image clipboard payload is not supported");
  }
  clipboard.writeImage(image);
}

async function saveDesktopImage(request: DesktopImageActionRequest, senderUrl: string, owner: BrowserWindow | null): Promise<DesktopImageSaveResult> {
  const imageData = await fetchDesktopImage(request, senderUrl);
  const defaultName = desktopImageFileName(request.name, imageData.url, imageData.mime);
  const options = {
    title: "Save image",
    buttonLabel: "Save",
    defaultPath: join(app.getPath("downloads"), defaultName),
    filters: desktopImageSaveFilters(defaultName, imageData.mime)
  };
  const selected = owner && !owner.isDestroyed()
    ? await dialog.showSaveDialog(owner, options)
    : await dialog.showSaveDialog(options);
  if (selected.canceled || !selected.filePath) {
    return { canceled: true };
  }

  await writeFile(selected.filePath, imageData.buffer);
  const saved = await stat(selected.filePath);
  return {
    canceled: false,
    filePath: selected.filePath,
    bytes: saved.size
  };
}

async function saveDesktopFile(request: DesktopImageActionRequest, senderUrl: string, owner: BrowserWindow | null): Promise<DesktopImageSaveResult> {
  const fileData = await fetchDesktopFile(request, senderUrl);
  const defaultName = desktopSaveFileName(request.name ?? fileData.url);
  const options = {
    title: "Save As",
    defaultPath: join(app.getPath("downloads"), defaultName),
    filters: desktopFileSaveFilters(defaultName)
  };
  const selected = owner && !owner.isDestroyed()
    ? await dialog.showSaveDialog(owner, options)
    : await dialog.showSaveDialog(options);
  if (selected.canceled || !selected.filePath) {
    return { canceled: true };
  }
  await writeFile(selected.filePath, fileData.buffer);
  const saved = await stat(selected.filePath);
  return {
    canceled: false,
    filePath: selected.filePath,
    bytes: saved.size
  };
}

async function fetchDesktopFile(request: DesktopImageActionRequest, senderUrl: string): Promise<{ url: string; buffer: Buffer }> {
  const rawUrl = typeof request?.url === "string" ? request.url.trim() : "";
  if (request?.data && request.data.byteLength > 0) {
    return {
      url: rawUrl,
      buffer: Buffer.from(request.data.buffer, request.data.byteOffset, request.data.byteLength)
    };
  }
  if (!rawUrl) {
    throw new Error("file url is required");
  }

  const localMediaFile = resolveLocalGatewayMediaFile(rawUrl);
  if (localMediaFile) {
    try {
      return { url: rawUrl, buffer: await readFile(localMediaFile) };
    } catch {
      // Fall back to an authenticated gateway request when the local media file is unreadable.
    }
  }

  const url = resolveDesktopImageUrl(rawUrl, senderUrl);
  const response = await fetchDesktopImageResponse(url);
  if (!response.ok) {
    throw new Error(`file download failed: ${response.status}`);
  }
  return { url, buffer: Buffer.from(await response.arrayBuffer()) };
}

function desktopFileSaveFilters(name: string): FileFilter[] {
  const extension = extname(name).replace(/^\./u, "");
  if (!extension || extension === "*") {
    return [{ name: "All Files", extensions: ["*"] }];
  }
  return [
    { name: extension.toUpperCase(), extensions: [extension] },
    { name: "All Files", extensions: ["*"] }
  ];
}

async function fetchDesktopImage(request: DesktopImageActionRequest, senderUrl: string): Promise<{ url: string; buffer: Buffer; mime: string | null }> {
  // When the renderer already obtained the bytes in its own auth context, write them directly, to
  // avoid the main process requesting the protected gateway media again.
  if (request?.data && request.data.byteLength > 0) {
    const buffer = Buffer.from(request.data.buffer, request.data.byteOffset, request.data.byteLength);
    const rawUrl = typeof request.url === "string" ? request.url.trim() : "";
    const mime = imageMimeFromContentType(request.mime ?? null)
      ?? imageMimeFromName(request.name)
      ?? (rawUrl ? imageMimeFromUrl(rawUrl) : null)
      ?? "image/png";
    return { url: rawUrl, buffer, mime };
  }

  const rawUrl = typeof request?.url === "string" ? request.url.trim() : "";
  if (!rawUrl) {
    throw new Error("image url is required");
  }

  // Gateway media is read directly from local disk: the final URL segment payload is a base64url of
  // the path relative to the media directory. The signing key is randomly generated by the gateway
  // process and is not persisted, so a signature-based fetch from the main process would 401;
  // reading the file directly is the most reliable.
  const localMediaFile = resolveLocalGatewayMediaFile(rawUrl);
  if (localMediaFile) {
    try {
      const buffer = await readFile(localMediaFile);
      const mime = imageMimeFromName(localMediaFile)
        ?? imageMimeFromContentType(request.mime ?? null)
        ?? "image/png";
      return { url: rawUrl, buffer, mime };
    } catch {
      // Fall back to a network request when the file is unreadable.
    }
  }

  const url = resolveDesktopImageUrl(rawUrl, senderUrl);
  const response = await fetchDesktopImageResponse(url);
  if (!response.ok) {
    throw new Error(`image download failed: ${response.status}`);
  }

  const contentType = response.headers.get("content-type");
  const mime = imageMimeFromContentType(contentType) ?? imageMimeFromName(request.name) ?? imageMimeFromUrl(url);
  if (!mime) {
    throw new Error("image content type is not supported");
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  return { url, buffer, mime };
}

function resolveAgentMediaDir(): string {
  const configPath = resolvePathValue(process.env.MEMMY_CONFIG ?? "~/.memmy/config.yaml");
  const dataDir = process.env.MEMMY_AGENT_DATA_DIR?.trim()
    ? resolvePathValue(process.env.MEMMY_AGENT_DATA_DIR)
    : dirname(configPath);
  return join(dataDir, "media");
}

function resolveLocalGatewayMediaFile(rawUrl: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(rawUrl, "http://memmy.local").pathname;
  } catch {
    return null;
  }
  const match = pathname.match(/^\/api\/media\/[A-Za-z0-9_-]+\/([A-Za-z0-9_-]+)$/u);
  const payload = match?.[1];
  if (!payload) {
    return null;
  }
  let rel: string;
  try {
    rel = Buffer.from(payload, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!rel) {
    return null;
  }
  const mediaRoot = resolve(resolveAgentMediaDir());
  const candidate = resolve(mediaRoot, rel);
  if (candidate !== mediaRoot && relative(mediaRoot, candidate).startsWith("..")) {
    return null;
  }
  return candidate;
}

async function fetchDesktopImageResponse(url: string): Promise<Response> {
  // data: URLs use built-in parsing and do not need a fetch.
  if (url.startsWith("data:")) {
    return fetch(url, { cache: "no-store" });
  }

  const parsedUrl = tryParseUrl(url);
  const needsGatewayAuth = parsedUrl ? isAgentGatewayUrl(parsedUrl) : false;
  if (!needsGatewayAuth) {
    return fetch(url, { cache: "no-store" });
  }

  // The agent gateway requires a Bearer JWT; the main process also reuses the bootstrap secret to
  // mint a token, refreshing once on a 401.
  const token = await ensureAgentGatewayToken();
  const send = async (bearer: string | null): Promise<Response> => fetch(url, {
    cache: "no-store",
    headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined
  });
  let response = await send(token);
  if (response.status === 401) {
    const refreshed = await ensureAgentGatewayToken({ force: true });
    if (refreshed && refreshed !== token) {
      response = await send(refreshed);
    }
  }
  return response;
}

interface AgentGatewayTokenCache {
  token: string;
  expiresAtMs: number;
}

let cachedAgentGatewayToken: AgentGatewayTokenCache | null = null;
let inflightAgentGatewayTokenPromise: Promise<string | null> | null = null;

const AGENT_GATEWAY_TOKEN_REFRESH_SKEW_MS = 5_000;

function isAgentGatewayUrl(url: URL): boolean {
  const baseUrl = runtimeConfig?.agentGateway?.baseUrl;
  if (!baseUrl) {
    return false;
  }
  const gateway = tryParseUrl(baseUrl);
  if (!gateway) {
    return false;
  }
  return url.host === gateway.host && url.protocol === gateway.protocol;
}

async function wakeLocalSchedules(): Promise<void> {
  const base = runtimeConfig?.agentGateway?.baseUrl;
  if (!base) return;
  const url = new URL("/api/webui/scheduled-tasks/wake", base);
  for (const force of [false, true]) {
    const token = await ensureAgentGatewayToken({ force });
    if (!token || runtimeConfig?.agentGateway?.baseUrl !== base) return;
    const response = await fetch(url, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(10000)
    });
    await response.body?.cancel();
    if (response.status !== 401) return;
  }
}

async function ensureAgentGatewayToken(options: { force?: boolean } = {}): Promise<string | null> {
  const gateway = runtimeConfig?.agentGateway;
  if (!gateway?.baseUrl || !gateway.bootstrapSecret) {
    return null;
  }
  if (!options.force && cachedAgentGatewayToken && cachedAgentGatewayToken.expiresAtMs > Date.now() + AGENT_GATEWAY_TOKEN_REFRESH_SKEW_MS) {
    return cachedAgentGatewayToken.token;
  }
  if (inflightAgentGatewayTokenPromise) {
    return inflightAgentGatewayTokenPromise;
  }
  inflightAgentGatewayTokenPromise = (async () => {
    try {
      const bootstrapUrl = new URL("/webui/bootstrap", gateway.baseUrl).toString();
      const response = await fetch(bootstrapUrl, {
        cache: "no-store",
        headers: gateway.bootstrapSecret ? { "X-Memmy-Agent-Auth": gateway.bootstrapSecret } : undefined
      });
      if (!response.ok) {
        return null;
      }
      const body = await response.json() as { token?: unknown; expires_in?: unknown };
      const token = typeof body?.token === "string" ? body.token : null;
      const expiresIn = typeof body?.expires_in === "number" ? body.expires_in : 0;
      if (!token) {
        return null;
      }
      cachedAgentGatewayToken = {
        token,
        expiresAtMs: Date.now() + Math.max(0, expiresIn) * 1000
      };
      return token;
    } catch {
      return null;
    } finally {
      inflightAgentGatewayTokenPromise = null;
    }
  })();
  return inflightAgentGatewayTokenPromise;
}

function resolveDesktopImageUrl(rawUrl: string, senderUrl: string): string {
  if (/^data:image\//iu.test(rawUrl)) {
    return rawUrl;
  }
  const explicit = tryParseUrl(rawUrl);
  if (explicit) {
    assertAllowedDesktopImageProtocol(explicit);
    return explicit.toString();
  }

  const base = rawUrl.startsWith("/")
    ? runtimeConfig?.agentGateway?.baseUrl ?? runtimeConfig?.baseUrl ?? safeRendererBaseUrl(senderUrl)
    : safeRendererBaseUrl(senderUrl) ?? runtimeConfig?.agentGateway?.baseUrl ?? runtimeConfig?.baseUrl;
  if (!base) {
    throw new Error("image url base is unavailable");
  }
  const resolved = new URL(rawUrl, base);
  assertAllowedDesktopImageProtocol(resolved);
  return resolved.toString();
}

function safeRendererBaseUrl(senderUrl: string): string | null {
  const parsed = tryParseUrl(senderUrl);
  if (!parsed || parsed.protocol === "file:") {
    return null;
  }
  return parsed.toString();
}

function tryParseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function assertAllowedDesktopImageProtocol(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "data:") {
    throw new Error(`unsupported image protocol: ${url.protocol}`);
  }
}

function desktopImageFileName(name: string | undefined, url: string, mime: string | null): string {
  const fromName = sanitizeDesktopImageFileName(name);
  const fromUrl = sanitizeDesktopImageFileName(urlFilename(url));
  const base = fromName || fromUrl || "image";
  return extname(base) ? base : `${base}${imageExtensionForMime(mime)}`;
}

function sanitizeDesktopImageFileName(value: string | undefined): string {
  const raw = value?.split(/[?#]/u)[0]?.split(/[\\/]/u).pop()?.trim() ?? "";
  return raw.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "-").replace(/\s+/gu, " ").slice(0, 120);
}

function urlFilename(value: string): string | undefined {
  try {
    return new URL(value).pathname.split("/").pop();
  } catch {
    return undefined;
  }
}

function imageMimeFromContentType(value: string | null): string | null {
  const mime = value?.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime.startsWith("image/") ? mime : null;
}

function imageMimeFromName(value: string | undefined): string | null {
  const extension = extname(value?.split(/[?#]/u)[0] ?? "").toLowerCase();
  switch (extension) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return null;
  }
}

function imageMimeFromUrl(url: string): string | null {
  return imageMimeFromName(urlFilename(url));
}

function imageExtensionForMime(mime: string | null): string {
  switch (mime) {
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/png":
    default:
      return ".png";
  }
}

function desktopImageSaveFilters(name: string, mime: string | null): FileFilter[] {
  const extension = extname(name).replace(/^\./u, "") || imageExtensionForMime(mime).replace(/^\./u, "");
  const label = extension.toUpperCase();
  return [
    { name: `${label} Image`, extensions: [extension] },
    { name: "All Files", extensions: ["*"] }
  ];
}

/**
 * Prompts for a save path and exports Memory through the standalone HTTP service.
 *
 * @param owner The window that triggered the export.
 * @returns The user cancellation or the export result.
 */
async function exportMemoryDatabase(owner: BrowserWindow | null): Promise<MemoryDatabaseExportResult> {
  const service = memoryServiceControl;
  if (!service) {
    throw new Error("Memory service is unavailable");
  }

  const options = {
    title: "Export Memmy Memory",
    buttonLabel: "Export",
    defaultPath: join(app.getPath("documents"), `memmy-memory-${formatExportTimestamp(new Date())}.json`),
    filters: [
      { name: "Memmy Memory Export", extensions: ["json"] },
      { name: "All Files", extensions: ["*"] }
    ]
  };
  const selected = owner && !owner.isDestroyed()
    ? await dialog.showSaveDialog(owner, options)
    : await dialog.showSaveDialog(options);
  if (selected.canceled || !selected.filePath) {
    return { canceled: true };
  }

  const response = await fetch(`${service.baseUrl.replace(/\/$/u, "")}/api/v1/admin/export`, {
    cache: "no-store",
    headers: {
      "x-memmy-time-zone": Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(service.token ? { authorization: `Bearer ${service.token}` } : {})
    }
  });
  if (!response.ok) {
    throw new Error(`Memory export failed: HTTP ${response.status}`);
  }
  const payload = new Uint8Array(await response.arrayBuffer());
  await writeFile(selected.filePath, payload);
  return {
    canceled: false,
    exportPath: selected.filePath,
    bytes: payload.byteLength
  };
}

/**
 * Opens the Electron log directory in the system file manager.
 *
 * @returns Resolves once opened; throws an error when the system refuses to open it.
 */
async function openLogsDirectory(): Promise<void> {
  const logsDirectory = resolveLogsDirectory();
  await mkdir(logsDirectory, { recursive: true });
  const openError = await shell.openPath(logsDirectory);
  if (openError) {
    throw new Error(openError);
  }
}

/** Opens a stored Computer History summary in the user's default Markdown application. */
async function openComputerHistoryMarkdown(rawPath: string): Promise<void> {
  const filePath = resolveComputerHistoryMarkdownPath(rawPath);
  const info = await lstat(filePath);
  if (!info.isFile()) throw new Error("Computer History Markdown is not a regular file");
  const openError = await shell.openPath(filePath);
  if (openError) throw new Error(openError);
}

/**
 * Prompts for a save path and writes out the desktop diagnostics report.
 *
 * @param owner The window that triggered the export.
 * @returns The user cancellation or the export result.
 */
async function exportDiagnosticsReport(owner: BrowserWindow | null): Promise<DiagnosticsReportExportResult> {
  const report = buildDiagnosticsReport();
  const options = {
    title: "Export diagnostics report",
    buttonLabel: "Export",
    defaultPath: join(app.getPath("documents"), `memmy-diagnostics-${formatExportTimestamp(new Date())}.txt`),
    filters: [
      { name: "Text Report", extensions: ["txt"] },
      { name: "All Files", extensions: ["*"] }
    ]
  };
  const selected = owner && !owner.isDestroyed()
    ? await dialog.showSaveDialog(owner, options)
    : await dialog.showSaveDialog(options);
  if (selected.canceled || !selected.filePath) {
    return { canceled: true };
  }

  await writeFile(selected.filePath, report, "utf8");
  const exported = await stat(selected.filePath);
  return {
    canceled: false,
    exportPath: selected.filePath,
    bytes: exported.size
  };
}

/**
 * Generates the credential-free diagnostics report text.
 *
 * @returns The diagnostics report content, ready to be saved directly as a txt.
 */
function buildDiagnosticsReport(): string {
  const logsDirectory = resolveLogsDirectory();
  const configPath = resolvePathValue(process.env.MEMMY_CONFIG ?? "~/.memmy/config.yaml");
  const agentWorkspace = process.env.MEMMY_AGENT_WORKSPACE ??
    join(resolvePathValue(process.env.MEMMY_HOME ?? "~/.memmy"), "workspace");
  const memoryDatabasePath = runtimeServices?.memory.databasePath ?? "<not-started>";
  const runtimeBaseUrl = runtimeConfig?.baseUrl ?? "<not-ready>";
  const agentGatewayBaseUrl = runtimeConfig?.agentGateway?.baseUrl ?? "<not-ready>";

  const lines = [
    "Memmy Diagnostics Report",
    "========================",
    "",
    "Generated At",
    `- ISO Time: ${new Date().toISOString()}`,
    "",
    "Application",
    `- Name: ${app.name}`,
    `- Version: ${resolveDesktopAppVersion()}`,
    `- Packaged: ${String(app.isPackaged)}`,
    `- Platform: ${process.platform}`,
    `- Arch: ${process.arch}`,
    "",
    "Runtime",
    `- Local API Base URL: ${runtimeBaseUrl}`,
    `- Local API Token: ${runtimeConfig ? "<redacted>" : "<not-ready>"}`,
    `- Agent Gateway Base URL: ${agentGatewayBaseUrl}`,
    `- Agent Gateway Bootstrap Secret: ${runtimeConfig?.agentGateway?.bootstrapSecret ? "<redacted>" : "<not-set>"}`,
    `- Local Backend: ${localBackend ? "ready" : "not-ready"}`,
    `- Packaged Runtime Services: ${runtimeServices ? "ready" : "not-started"}`,
    "",
    "Paths",
    `- User Data: ${app.getPath("userData")}`,
    `- Logs: ${logsDirectory}`,
    `- Config: ${configPath}`,
    `- Agent Workspace: ${agentWorkspace}`,
    `- Memory Database: ${memoryDatabasePath}`,
    "",
    "Notes",
    "- Secrets, local tokens, and bootstrap credentials are intentionally redacted."
  ];

  return `${lines.join("\n")}\n`;
}

/**
 * Resolves the desktop app log directory.
 *
 * @returns The current Electron app log directory.
 */
function resolveLogsDirectory(): string {
  return app.getPath("logs");
}

function resolvePathValue(path: string): string {
  return resolve(path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
}

function agentWorkspaceDirectory(): string {
  return runtimeServices?.agentGateway.workspace
    ?? process.env.MEMMY_AGENT_WORKSPACE
    ?? join(resolvePathValue(process.env.MEMMY_HOME ?? "~/.memmy"), "workspace");
}

function formatExportTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join("");
}

/**
 * Opens a trusted external URL in the system default browser.
 *
 * @param rawUrl The URL passed in by the renderer or triggered by the page's window.open.
 * @returns Resolves once opened.
 */
/**
 * The allowlist of permitted macOS System Settings deep links: direct jumps to the permission
 * toggle panels (Full Disk Access / Automation).
 *
 * openExternalUrl only allows http(s) by default (normalizeHttpUrl rejects other schemes); the
 * iMessage channel needs a "one-click jump to System Settings", so we allow exactly these two
 * controlled deep links and do not open up arbitrary schemes.
 */
async function openExternalUrl(rawUrl: string): Promise<void> {
  const trimmed = rawUrl.trim();
  if (MACOS_PERMISSION_SETTINGS_DEEPLINKS.has(trimmed)) {
    await shell.openExternal(trimmed);
    return;
  }
  await shell.openExternal(normalizeHttpUrl(rawUrl));
}

async function openAgentTool(rawSourceId: unknown, rawPrompt: unknown): Promise<{ opened: boolean }> {
  const request = normalizeAgentToolLaunchRequest(rawSourceId, rawPrompt);
  if (!request) {
    return { opened: false };
  }
  const homeDirectory = homedir();
  if (request.sourceId === "openclaw") {
    return { opened: await openOpenClawGuiOrTerminal(request.prompt) };
  }
  const deepLink = buildAgentToolPromptDeepLink(request.sourceId, request.prompt, { homeDirectory });
  if (deepLink && await tryOpenRegisteredAgentToolDeepLink(deepLink)) {
    return { opened: true };
  }
  if (request.sourceId === "workbuddy") {
    // GUI-only handoff (like Cursor's deeplink). Do not fall back to Terminal.
    return { opened: await openWorkBuddyAppFallback() };
  }
  if (request.sourceId === "claude_code") {
    const cliDeepLink = buildAgentToolCliPromptDeepLink(request.sourceId, request.prompt);
    if (cliDeepLink && await tryOpenRegisteredAgentToolDeepLink(cliDeepLink)) {
      return { opened: true };
    }
    return { opened: await openClaudeCodeTerminal(request.prompt) };
  }
  if (request.sourceId === "cursor") {
    return { opened: await openDirectPromptTerminal(request.prompt, cursorAgentBinaryCandidates(homeDirectory)) };
  }
  if (request.sourceId === "codex") {
    return { opened: await openDirectPromptTerminal(request.prompt, codexBinaryCandidates(homeDirectory)) };
  }
  if (request.sourceId === "opencode") {
    return { opened: await openScriptedAgentTerminal(OPENCODE_TERMINAL_SCRIPT, [request.prompt, homeDirectory], opencodeBinaryCandidates(homeDirectory)) };
  }
  if (request.sourceId === "hermes") {
    return { opened: await openScriptedAgentTerminal(HERMES_TERMINAL_SCRIPT, [request.prompt], hermesBinaryCandidates(homeDirectory)) };
  }
  return { opened: false };
}

async function tryOpenRegisteredAgentToolDeepLink(deepLink: string): Promise<boolean> {
  try {
    if ((process.platform === "darwin" || process.platform === "win32") && !app.getApplicationNameForProtocol(deepLink).trim()) {
      return false;
    }
    await shell.openExternal(deepLink);
    return true;
  } catch {
    return false;
  }
}

async function openWorkBuddyAppFallback(): Promise<boolean> {
  if (process.platform !== "darwin" || !existsSync(WORKBUDDY_APP_PATH)) {
    return false;
  }
  try {
    const openError = await shell.openPath(WORKBUDDY_APP_PATH);
    return !openError;
  } catch {
    return false;
  }
}

async function openOpenClawGuiOrTerminal(prompt: string): Promise<boolean> {
  const binaryPath = openClawBinaryCandidates(homedir()).find((candidate) => existsSync(candidate));
  if (!binaryPath) {
    return false;
  }
  try {
    const output = await runProcessAndCaptureOutput(binaryPath, ["dashboard", "--yes", "--no-open"]);
    const dashboardUrl = extractOpenClawDashboardUrl(output);
    if (!dashboardUrl) {
      return openOpenClawTerminal(prompt, binaryPath);
    }
    // Open a fresh Control UI session so the relay prompt matches other agents'
    // "new chat + same text" handoff instead of continuing the shared main session.
    const sessionOutput = await runProcessAndCaptureOutput(binaryPath, [
      "gateway",
      "call",
      "sessions.create",
      "--json",
      "--params",
      JSON.stringify({ label: OPENCLAW_RELAY_SESSION_LABEL })
    ]);
    const sessionKey = extractOpenClawSessionKey(sessionOutput);
    const targetUrl = sessionKey
      ? appendOpenClawSessionToDashboardUrl(dashboardUrl, sessionKey)
      : dashboardUrl;
    await shell.openExternal(targetUrl, { activate: true });
    try {
      clipboard.writeText(prompt);
    } catch {
      // The renderer already attempted to copy the prompt. Keep the CLI handoff.
    }
    if (sessionKey) {
      startDetachedProcess(binaryPath, ["agent", "--session-key", sessionKey, "--message", prompt]);
    } else {
      startDetachedProcess(binaryPath, ["agent", "--message", prompt]);
    }
    return true;
  } catch {
    return openOpenClawTerminal(prompt, binaryPath);
  }
}

async function openOpenClawTerminal(prompt: string, binaryPath: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  try {
    try {
      clipboard.writeText(prompt);
    } catch {
      // The renderer already attempted to copy the prompt; keep the fallback usable.
    }
    await runProcessAndWait("/usr/bin/osascript", ["-e", OPENCLAW_TERMINAL_SCRIPT, binaryPath, prompt]);
    return true;
  } catch {
    await openMacTerminalFallback();
    return false;
  }
}

async function openClaudeCodeTerminal(prompt: string): Promise<boolean> {
  return openScriptedAgentTerminal(CLAUDE_CODE_TERMINAL_SCRIPT, [prompt], claudeCodeBinaryCandidates(homedir()));
}

async function openDirectPromptTerminal(prompt: string, binaryCandidates: string[]): Promise<boolean> {
  return openScriptedAgentTerminal(DIRECT_PROMPT_TERMINAL_SCRIPT, [prompt], binaryCandidates);
}

async function openScriptedAgentTerminal(script: string, scriptArgs: string[], binaryCandidates: string[]): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const binaryPath = binaryCandidates.find((candidate) => existsSync(candidate));
  if (!binaryPath) {
    await openMacTerminalFallback();
    return false;
  }
  try {
    await runProcessAndWait("/usr/bin/osascript", ["-e", script, binaryPath, ...scriptArgs]);
    return true;
  } catch {
    await openMacTerminalFallback();
    return false;
  }
}

async function openMacTerminalFallback(): Promise<void> {
  const terminalPath = ["/System/Applications/Utilities/Terminal.app", "/Applications/Utilities/Terminal.app"].find((candidate) => existsSync(candidate));
  if (terminalPath) {
    await shell.openPath(terminalPath);
  }
}

async function runProcessAndWait(command: string, args: string[]): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      reject(new Error(`${command} exited with code ${code ?? "unknown"}`));
    });
  });
}

function startDetachedProcess(command: string, args: string[]): void {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
}

async function runProcessAndCaptureOutput(command: string, args: string[]): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill();
      reject(new Error(`${command} timed out`));
    }, 15_000);
    const finish = (callback: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const append = (chunk: Buffer) => {
      if (output.length < 65_536) {
        output += chunk.toString("utf8").slice(0, 65_536 - output.length);
      }
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", (error) => finish(() => reject(error)));
    child.once("close", (code) => {
      finish(() => {
        if (code === 0) {
          resolvePromise(output);
          return;
        }
        reject(new Error(`${command} exited with code ${code ?? "unknown"}`));
      });
    });
  });
}

/**
 * Opens a controlled mailto URL in the system default mail client.
 *
 * @param rawUrl The mailto URL passed in by the renderer.
 * @returns Resolves once opened.
 */
async function openMailtoUrl(rawUrl: string): Promise<void> {
  await shell.openExternal(normalizeMailtoUrl(rawUrl));
}

const taskDoneNotificationDeduplicator = new TaskDoneNotificationDeduplicator();

/**
 * Shows a "task done" system notification.
 *
 * Whether to show it and whether it has sound is decided by the renderer based on the user's toggle
 * and the window focus state; this function is only responsible for showing it when the system
 * supports notifications. Stable delivery IDs suppress duplicate reports from multiple windows.
 * `silent` controls whether the default alert sound plays.
 *
 * @param payload The notification title, body, and silent flag.
 */
function showTaskDoneNotification(payload: { title: string; body: string; silent: boolean; deliveryId?: string }): void {
  if (!Notification.isSupported() || !taskDoneNotificationDeduplicator.shouldNotify(payload.deliveryId)) return;
  showDesktopNotification({ title: payload.title, body: payload.body, silent: payload.silent });
}

/**
 * Shows an "update available" notification.
 *
 * @param payload The notification title, body, and silent flag.
 */
function showUpdateAvailableNotification(payload: { title: string; body: string; silent: boolean }): void {
  showDesktopNotification(payload);
}

/**
 * Shows a desktop system notification.
 *
 * @param payload The notification title, body, and silent flag.
 */
function showDesktopNotification(payload: { title: string; body: string; silent: boolean }): void {
  if (!Notification.isSupported()) {
    return;
  }
  const notification = new Notification(process.platform === "win32"
    ? { ...payload, silent: true }
    : payload);
  notification.show();
  if (process.platform === "win32" && !payload.silent) {
    shell.beep();
  }
}

/**
 * Normalizes and restricts an external URL to http(s).
 *
 * @param rawUrl The raw URL.
 * @returns The trimmed http(s) URL.
 */
function normalizeHttpUrl(rawUrl: string): string {
  const url = rawUrl.trim();

  if (!/^https?:\/\//i.test(url)) {
    throw new Error("rejected non-http url");
  }

  return url;
}
