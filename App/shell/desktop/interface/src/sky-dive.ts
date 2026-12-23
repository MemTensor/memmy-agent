/** The application renderer can open the panel and edit preferences. It never
 * receives a model token, a frame, a native handle or control primitives. */
export type SkyDiveSpeed = "deliberate" | "balanced" | "fast";
export type SkyDivePosition = "left" | "center" | "right";
export interface SkyDivePreferences {
  shortcut: string;
  speed: SkyDiveSpeed;
  instructions: string;
  realtimeAudio?: boolean;
  position: SkyDivePosition;
  /** Derived from the current workstation configuration. */
  connection: "chat" | "realtime";
  thinkingEnabled: boolean;
}
export interface SkyDiveSettings {
  preferences: SkyDivePreferences;
  shortcutAvailable: boolean;
  /** The host has no active local settings store. A shortcut conflict is a separate state. */
  accountUnavailable?: boolean;
  /** Missing follows the local default. Null means the selected model is unavailable. */
  model?: { name: string; realtime: boolean } | null;
  open: boolean;
}
export interface SkyDiveBridge {
  status(): Promise<SkyDiveSettings>;
  configure(patch: Partial<SkyDivePreferences>): Promise<SkyDiveSettings>;
  open(hint?: "first-use"): Promise<void>;
}

export const SKY_DIVE_IPC = {
  status: "memmy:sky-dive:status",
  configure: "memmy:sky-dive:configure",
  open: "memmy:sky-dive:open",
} as const satisfies Record<keyof SkyDiveBridge, string>;

export type SkyDiveSource = "codex" | "cloud" | "openai" | "omni";
export type SkyDiveEndpoint = { url: string; model: string };
export type SkyDiveCredential = SkyDiveEndpoint & { key?: string };
export type SkyDiveSelection =
  | { source: "codex" | "cloud" }
  | { source: "omni"; model: SkyDiveCredential }
  | { source: "openai"; model: SkyDiveCredential; speech: SkyDiveCredential | "memmy" };
export type SkyDiveSetupError =
  | "login" | "codexMissing" | "codexLogin" | "codexAccount" | "codexPlan" | "limit"
  | "busy" | "connection" | "credentials" | "storage" | "model" | "speech" | "permissions" | "cancelled";
export type SkyDiveSetup = {
  source?: SkyDiveSource;
  /** The selected chat adapter can send an explicit thinking setting. */
  supportsThinking?: boolean;
  ready: boolean;
  signedIn: boolean;
  issue?: SkyDiveSetupError;
  saved?: { source: "omni" | "openai"; model: SkyDiveEndpoint; speech?: SkyDiveEndpoint | "memmy" };
  reuse?: SkyDiveEndpoint;
};
export type SkyDivePermissionState = "granted" | "required" | "unknown";
export type SkyDivePermissions = {
  screenRecording: SkyDivePermissionState;
  /** Only a live reader can verify a desktop. An OS grant alone leaves this unset. */
  captureStatus?: "verified" | "unavailable";
  accessibility: SkyDivePermissionState;
  /** Only the 27.3.x guide requires explicit all-app and input grants. */
  fullControlRequired?: boolean;
  controlStatus?: "limited" | "reset" | "inputBlocked";
  microphone: SkyDivePermissionState;
  helperAvailable: boolean;
};
export function hasRequiredSkyDivePermissions(value?: SkyDivePermissions): boolean {
  return !!value?.helperAvailable
    && value.screenRecording === "granted"
    && value.accessibility === "granted"
    && (!value.fullControlRequired || !value.controlStatus)
    && value.microphone === "granted";
}
export type SkyDiveSetupResult = { ok: true } | { ok: false; error: SkyDiveSetupError };
export interface MemmySkyDiveBridge extends SkyDiveBridge {
  setup(): Promise<SkyDiveSetup>;
  select(input: SkyDiveSelection): Promise<SkyDiveSetupResult>;
  cancelSelection(): Promise<void>;
  permissions(): Promise<SkyDivePermissions>;
  activate(): Promise<SkyDiveSetupResult>;
  onCaptureStatus?(listener: (status: SkyDivePermissions["captureStatus"]) => void): () => void;
}
export const SKY_DIVE_SETUP_IPC = {
  setup: "memmy:sky-dive:setup",
  select: "memmy:sky-dive:select",
  cancelSelection: "memmy:sky-dive:cancel-selection",
  permissions: "memmy:sky-dive:permissions",
  activate: "memmy:sky-dive:activate",
} as const satisfies Record<Exclude<keyof MemmySkyDiveBridge, keyof SkyDiveBridge | "onCaptureStatus">, string>;
