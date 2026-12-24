export * from "./side-dive.js";
export {
  RuntimeConfigSchema as DesktopRuntimeConfigSchema,
  type RuntimeConfig as DesktopRuntimeConfig
} from "@memmy/local-api-contracts";
export type { BrowserAllowAllState } from "@memmy/local-api-contracts";

export type DesktopDisplayLanguage = "zh-CN" | "en-US";

export function resolveDisplayLanguage(
  configuredLanguage: string | undefined,
  preferredSystemLanguage: string | undefined
): DesktopDisplayLanguage {
  if (configuredLanguage === "zh-CN" || configuredLanguage === "en-US") return configuredLanguage;
  return /^(?:zh|cmn|yue)(?:[-_]|$)/i.test(preferredSystemLanguage?.trim() ?? "") ? "zh-CN" : "en-US";
}

export interface DesktopBrowserAllowAllApi {
  getBrowserAllowAll(): Promise<import("@memmy/local-api-contracts").BrowserAllowAllState>;
  setBrowserAllowAll(enabled: boolean): Promise<import("@memmy/local-api-contracts").BrowserAllowAllState>;
  onBrowserAllowAllChanged(listener: (state: import("@memmy/local-api-contracts").BrowserAllowAllState) => void): () => void;
}

export type MicrophoneAccessStatus = "not-determined" | "granted" | "denied" | "restricted" | "unsupported";

export interface DesktopBrowserExtensionDragApi {
  /** Call during dragstart; true means the bundled extension folder began a native drag. */
  dragBrowserExtension(): boolean;
}

export interface DesktopMenuBarIconResult {
  enabled: boolean;
}

export type MemoryStartupPhase = "starting" | "preparing" | "upgrading" | "authenticating";

export type DesktopMemoryStartupState =
  | { status: "waiting"; startedAt: number; phase: MemoryStartupPhase; confirmed: boolean }
  | { status: "ready" }
  | { status: "failed"; error: string; code?: "credential_rejected" };

export interface DesktopMemoryServiceRestartResult {
  ok: true;
  baseUrl: string;
}

export interface DesktopAppInfo {
  name: string;
  version: string;
  platform: string;
  arch: string;
  isPackaged: boolean;
  isWindowsStore: boolean;
  sideDiveManualUpdates?: boolean;
  updateManifestUrl?: string;
}

export type DesktopUpdateCheckStatus = "not-configured" | "latest" | "available";

export type DesktopUpdateMode = "manual" | "silent" | "force";

export interface DesktopUpdateCheckResult {
  status: DesktopUpdateCheckStatus;
  currentVersion: string;
  latestVersion?: string;
  minSupportedVersion?: string;
  updateMode?: DesktopUpdateMode;
  force?: boolean;
  downloadUrl?: string;
  preparedUpdatePath?: string;
  releaseNotes?: string;
  publishedAt?: string;
}

export interface DesktopUpdateDownloadOptions {
  openInstaller?: boolean;
}

export interface DesktopUpdateDownloadProgress {
  downloadUrl: string;
  filePath: string;
  transferredBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface DesktopUpdateInstallResult {
  filePath: string;
  opened: boolean;
  willQuit?: boolean;
  background?: boolean;
}

export interface DesktopImageActionRequest {
  url: string;
  name?: string;
  mime?: string;
  data?: Uint8Array;
}

export type DesktopSystemFileIconResult = string | null;

export type DesktopSystemFolderIconKind = "folder" | "documents" | "downloads" | "desktop";

export type DesktopImageSaveResult =
  | { canceled: true }
  | { canceled: false; filePath: string; bytes: number };

export type DesktopProjectDirectorySelection =
  | { canceled: true }
  | { canceled: false; path: string };

export interface DesktopWorkspaceDirectoryEntry {
  name: string;
  path: string;
  relativePath: string;
  kind: "file" | "directory";
}

export interface DesktopWorkspaceDirectoryResult {
  rootPath: string;
  relativePath: string;
  entries: DesktopWorkspaceDirectoryEntry[];
  truncated: boolean;
}
export type DesktopCreditsExportResult =
  | { status: "saved"; rowCount: number }
  | { status: "cancelled" }
  | { status: "failed"; code: "EXPORT_TOO_LARGE" | "EXPORT_RANGE_TOO_LARGE" | "USAGE_DATE_RANGE_TOO_LARGE" | "EXPORT_SAVE_FAILED" | "EXPORT_FAILED" };
