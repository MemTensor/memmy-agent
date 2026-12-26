/** The application renderer can open the panel and edit preferences. It never
 * receives a model token, a frame, a native handle or control primitives. */
export type SideDiveSpeed = "deliberate" | "balanced" | "fast";
export type SideDivePosition = "left" | "center" | "right";
export interface SideDivePreferences {
  shortcut: string;
  speed: SideDiveSpeed;
  instructions: string;
  realtimeAudio?: boolean;
  cloudMicSensitivity?: "sensitive" | "standard" | "noise_resistant";
  position: SideDivePosition;
  /** Derived from the current workstation configuration. */
  connection: "chat" | "realtime";
  thinkingEnabled: boolean;
}
export interface SideDiveSettings {
  preferences: SideDivePreferences;
  shortcutAvailable: boolean;
  /** The host has no active local settings store. A shortcut conflict is a separate state. */
  accountUnavailable?: boolean;
  /** Missing follows the local default. Null means the selected model is unavailable. */
  model?: { name: string; realtime: boolean } | null;
  open: boolean;
}
export interface SideDiveBridge {
  status(): Promise<SideDiveSettings>;
  configure(patch: Partial<SideDivePreferences>): Promise<SideDiveSettings>;
  open(hint?: "first-use" | "memory"): Promise<void>;
}

export const SIDE_DIVE_IPC = {
  status: "memmy:side-dive:status",
  configure: "memmy:side-dive:configure",
  open: "memmy:side-dive:open",
} as const satisfies Record<keyof SideDiveBridge, string>;

export type SideDiveSource = "codex" | "cloud" | "openai" | "omni";
export type SideDiveEndpoint = { url: string; model: string };
export type SideDiveCredential = SideDiveEndpoint & { key?: string };
export type SideDiveSelection =
  | { source: "codex" | "cloud" }
  | { source: "omni"; model: SideDiveCredential }
  | { source: "openai"; model: SideDiveCredential; speech: SideDiveCredential | "memmy" };
export type SideDiveSetupError =
  | "login" | "codexMissing" | "codexLogin" | "codexAccount" | "codexPlan" | "limit"
  | "busy" | "connection" | "credentials" | "storage" | "model" | "speech" | "permissions" | "cancelled";
export type SideDiveSetup = {
  source?: SideDiveSource;
  /** The selected chat adapter can send an explicit thinking setting. */
  supportsThinking?: boolean;
  ready: boolean;
  signedIn: boolean;
  issue?: SideDiveSetupError;
  saved?: { source: "omni" | "openai"; model: SideDiveEndpoint; speech?: SideDiveEndpoint | "memmy" };
  reuse?: SideDiveEndpoint;
};
export type SideDivePermissionState = "granted" | "required" | "unknown";
export type SideDivePermissions = {
  screenRecording: SideDivePermissionState;
  /** Only a live reader can verify a desktop. An OS grant alone leaves this unset. */
  captureStatus?: "verified" | "unavailable";
  accessibility: SideDivePermissionState;
  /** Only the 27.3.x guide requires explicit all-app and input grants. */
  fullControlRequired?: boolean;
  controlStatus?: "limited" | "reset" | "inputBlocked";
  microphone: SideDivePermissionState;
  helperAvailable: boolean;
};
export function hasRequiredSideDivePermissions(value?: SideDivePermissions): boolean {
  return !!value?.helperAvailable
    && value.screenRecording === "granted"
    && value.accessibility === "granted"
    && (!value.fullControlRequired || !value.controlStatus)
    && value.microphone === "granted";
}
export type SideDiveSetupResult = { ok: true } | { ok: false; error: SideDiveSetupError };
export type SideDiveIndexProgress = import("@memmy/local-api-contracts").SideDiveIndexProgress;
export interface MemmySideDiveBridge extends SideDiveBridge {
  indexStatus?(): Promise<SideDiveIndexProgress | undefined>;
  setup(): Promise<SideDiveSetup>;
  select(input: SideDiveSelection): Promise<SideDiveSetupResult>;
  cancelSelection(): Promise<void>;
  permissions(): Promise<SideDivePermissions>;
  activate(): Promise<SideDiveSetupResult>;
  onCaptureStatus?(listener: (status: SideDivePermissions["captureStatus"]) => void): () => void;
}
export const SIDE_DIVE_SETUP_IPC = {
  setup: "memmy:side-dive:setup",
  indexStatus: "memmy:side-dive:index-status",
  select: "memmy:side-dive:select",
  cancelSelection: "memmy:side-dive:cancel-selection",
  permissions: "memmy:side-dive:permissions",
  activate: "memmy:side-dive:activate",
} as const satisfies Record<Exclude<keyof MemmySideDiveBridge, keyof SideDiveBridge | "onCaptureStatus">, string>;
