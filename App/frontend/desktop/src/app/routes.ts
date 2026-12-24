/** Routes module. */
import type { AccountSessionView, AppBootstrapResponse, DefaultLaunchMode, LastLaunchMode, OnboardingStateDto, OnboardingStep } from "@memmy/local-api-contracts";

/** Type definition for preferred mode. */
export type PreferredMode = "full" | "pet" | "last";

/** Type definition for app route path. */
export type AppRoutePath =
  | "/welcome"
  | "/token-detail"
  | "/login"
  | "/api-key"
  | "/api-key-models"
  | "/api-key-optional"
  | "/onboarding"
  | "/main"
  | "/scheduled-tasks"
  | "/pet"
  | "/plugins"
  | "/tools"
  | "/side-dive"
  | "/memory"
  | "/knowledge"
  | "/collab"
  | "/memory-sources"
  | "/plugin"
  | "/credit-purchase-details"
  | "/credit-reward-details"
  | "/credit-packs"
  | "/redeem"
  | "/credit-checkout"
  | "/plans"
  | "/checkin"
  | "/limits"
  | "/settings";

const SETTINGS_ROUTES = new Set<AppRoutePath>([
  "/settings",
  "/credit-purchase-details",
  "/credit-reward-details",
  "/credit-packs",
  "/redeem",
  "/credit-checkout",
  "/plans",
  "/checkin",
  "/limits"
]);

const CURRENT_ROUTE_STORAGE_KEY = "memmy.currentRoute";
export const FOCUSED_AGENT_CHAT_STORAGE_KEY = "memmy.focusSessionId";
/** Definition for token exhausted dismissed storage key. */
const TOKEN_EXHAUSTED_DISMISSED_STORAGE_KEY = "memmy.tokenExhaustedDismissed";
const DEFERRED_IMPROVEMENT_PENDING_STORAGE_KEY = "memmy.deferredImprovementPending";
const AGENT_CHAT_ID_PATTERN = /^[A-Za-z0-9_:-]{1,128}$/;
const ROUTE_HASH_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

interface FocusStorageLike {
  removeItem?: (key: string) => void;
  setItem: (key: string, value: string) => void;
}

/** Contract for app route definition. */
export interface AppRouteDefinition {
  path: AppRoutePath;
  navKey: string;
  requiresBootstrap: boolean;
}

/** Routes module. */
export const routeTable: Record<AppRoutePath, AppRouteDefinition> = {
  "/welcome": { path: "/welcome", navKey: "nav.welcome", requiresBootstrap: false },
  "/token-detail": { path: "/token-detail", navKey: "welcome.gift.detail.title", requiresBootstrap: true },
  "/login": { path: "/login", navKey: "nav.login", requiresBootstrap: true },
  "/api-key": { path: "/api-key", navKey: "nav.apiKey", requiresBootstrap: true },
  "/api-key-models": { path: "/api-key-models", navKey: "nav.apiKeyModels", requiresBootstrap: true },
  "/api-key-optional": { path: "/api-key-optional", navKey: "nav.apiKeyOptional", requiresBootstrap: true },
  "/onboarding": { path: "/onboarding", navKey: "nav.onboarding", requiresBootstrap: true },
  "/main": { path: "/main", navKey: "nav.chat", requiresBootstrap: true },
  "/scheduled-tasks": { path: "/scheduled-tasks", navKey: "home.skillMenu.cronTitle", requiresBootstrap: true },
  "/pet": { path: "/pet", navKey: "nav.pet", requiresBootstrap: true },
  "/plugins": { path: "/plugins", navKey: "nav.plugins", requiresBootstrap: true },
  "/side-dive": { path: "/side-dive", navKey: "nav.sideDive", requiresBootstrap: true },
  "/tools": { path: "/tools", navKey: "nav.tools", requiresBootstrap: true },
  "/memory": { path: "/memory", navKey: "nav.memory", requiresBootstrap: true },
  "/knowledge": { path: "/knowledge", navKey: "nav.knowledge", requiresBootstrap: true },
  "/collab": { path: "/collab", navKey: "nav.collab", requiresBootstrap: true },
  "/memory-sources": { path: "/memory-sources", navKey: "nav.memory", requiresBootstrap: true },
  "/plugin": { path: "/plugin", navKey: "plugin.surface.title", requiresBootstrap: true },
  "/credit-purchase-details": { path: "/credit-purchase-details", navKey: "credits.plans.title", requiresBootstrap: true },
  "/credit-reward-details": { path: "/credit-reward-details", navKey: "credits.detail.rewardTitle", requiresBootstrap: true },
  "/credit-packs": { path: "/credit-packs", navKey: "credits.plans.title", requiresBootstrap: true },
  "/redeem": { path: "/redeem", navKey: "credits.redeem.title", requiresBootstrap: true },
  "/credit-checkout": { path: "/credit-checkout", navKey: "credits.plans.title", requiresBootstrap: true },
  "/plans": { path: "/plans", navKey: "credits.plans.title", requiresBootstrap: true },
  "/checkin": { path: "/checkin", navKey: "credits.checkin.title", requiresBootstrap: true },
  "/limits": { path: "/limits", navKey: "credits.limits.title", requiresBootstrap: true },
  "/settings": { path: "/settings", navKey: "nav.settings", requiresBootstrap: true }
};

/** Contract for resolve initial view input. */
export interface ResolveInitialViewInput {
  bootstrap: AppBootstrapResponse;
  preferredMode: PreferredMode | null;
  accountSession?: AccountSessionView;
  guidanceCompleted?: boolean;
  modelConfig?: ByokAgentModelAvailability | null;
}

export interface ByokAgentModelAvailability {
  catalog?: {
    modelAssignments: {
      byok: { agent: { candidates: readonly string[] } };
    };
  } | null;
}

/** Contract for pet launch guard input. */
export interface PetLaunchGuardInput {
  launchModeOverride: PreferredMode | null;
  petIntent?: "user" | null;
  initialPath: AppRoutePath;
}

/** Contract for resolve post login route input. */
export interface ResolvePostLoginRouteInput {
  onboarding: OnboardingStateDto;
  preferredMode: PreferredMode | null;
}

/** Contract for resolve byok model completion input. */
export interface ResolveByokModelCompletionInput {
  onboarding: OnboardingStateDto;
}

/** Contract for resolve byok model completion result. */
export interface ResolveByokModelCompletionResult {
  onboardingPatch?: OnboardingStateDto;
  nextRoute: AppRoutePath;
}

/** Contract for reconcile initial onboarding input. */
export interface ReconcileInitialOnboardingInput {
  bootstrap: AppBootstrapResponse;
  accountSession?: AccountSessionView;
}

/** Contract for resolve launch initial view input. */
export interface ResolveLaunchInitialViewInput {
  defaultPath: AppRoutePath;
  currentRoute: AppRoutePath | null;
  launchRouteOverride: AppRoutePath | null;
  launchModeOverride: PreferredMode | null;
  petIntent?: "user" | null;
}

/** Contract for main window route target. */
export interface MainWindowRouteTarget {
  route?: string | null;
  hash?: string | null;
  agentChatId?: string | null;
}

/** Contract for resolved main window route target. */
export interface ResolvedMainWindowRouteTarget {
  route: AppRoutePath | null;
  hash: string | null;
  agentChatId: string | null;
}

/** Handles resolve initial view. */
export function resolveInitialView(input: ResolveInitialViewInput): AppRoutePath {
  if (input.bootstrap.app.userMode === "account") {
    if (!input.accountSession?.authenticated) {
      return "/welcome";
    }

    if (!shouldShowFirstEncounterReport(input.bootstrap.onboarding) &&
      (hasCompletedAccountGuide(input.accountSession) || input.guidanceCompleted)) {
      return input.preferredMode === "pet" ? "/pet" : "/main";
    }

    return resolveOnboardingStep(input.bootstrap.onboarding.currentStep);
  }

  if (input.bootstrap.app.userMode === "byok") {
    if (input.modelConfig !== undefined &&
      !input.modelConfig?.catalog?.modelAssignments.byok.agent.candidates.length) {
      return "/api-key";
    }

    if (input.bootstrap.onboarding.completed) {
      return input.preferredMode === "pet" ? "/pet" : "/main";
    }

    return resolveOnboardingStep(input.bootstrap.onboarding.currentStep);
  }

  return "/welcome";
}

/** Checks has completed account guide. */
function hasCompletedAccountGuide(session: AccountSessionView | undefined): boolean {
  return Boolean(session?.authenticated && session.profile.hasFinishedGuide);
}

/**
 * Restores the completed guide state for an account that already finished it on another install.
 *
 * A reinstall removes the local data directory, so `account_onboarding_state` falls back to the
 * new-machine defaults while the cloud still reports `hasFinishedGuide`. Neither of the two reset
 * branches below covers that pair: one requires a locally completed state, the other requires an
 * unfinished cloud guide. The installation-local first encounter report is skipped here for the
 * same reason as the rest of onboarding, it belongs to the machine that already produced it.
 *
 * @returns the completed onboarding patch, or null when the account has not finished the guide.
 */
function restoreCompletedAccountOnboarding(
  input: ReconcileInitialOnboardingInput
): OnboardingStateDto | null {
  const onboarding = input.bootstrap.onboarding;
  if (
    input.bootstrap.app.userMode !== "account" ||
    !hasCompletedAccountGuide(input.accountSession) ||
    onboarding.completed
  ) {
    return null;
  }

  return {
    ...onboarding,
    completed: true,
    currentStep: "completed",
    firstEncounterReportStatus: shouldShowFirstEncounterReport(onboarding)
      ? "skipped"
      : onboarding.firstEncounterReportStatus,
    completedAt: onboarding.completedAt ?? new Date().toISOString()
  };
}

/** Handles reconcile initial onboarding. */
export function reconcileInitialOnboarding(input: ReconcileInitialOnboardingInput): AppBootstrapResponse {
  const restoredOnboarding = restoreCompletedAccountOnboarding(input);
  if (restoredOnboarding) {
    return { ...input.bootstrap, onboarding: restoredOnboarding };
  }

  const firstEncounterPending = shouldShowFirstEncounterReport(input.bootstrap.onboarding);
  if (firstEncounterPending && input.bootstrap.onboarding.completed) {
    const onboarding = input.bootstrap.app.userMode === "byok"
      ? buildByokOnboardingGuidePatch(input.bootstrap.onboarding)
      : input.bootstrap.app.userMode === "account" && input.accountSession?.authenticated
        ? buildAccountOnboardingStartPatch(input.bootstrap.onboarding)
        : null;
    return onboarding ? { ...input.bootstrap, onboarding } : input.bootstrap;
  }

  if (
    input.bootstrap.app.userMode !== "account" ||
    !input.accountSession?.authenticated ||
    hasCompletedAccountGuide(input.accountSession) ||
    !input.bootstrap.onboarding.completed
  ) {
    return input.bootstrap;
  }

  return {
    ...input.bootstrap,
    onboarding: {
      ...input.bootstrap.onboarding,
      ...buildAccountOnboardingStartPatch(input.bootstrap.onboarding)
    }
  };
}

/** Checks should exit pet launch for route. */
export function shouldExitPetLaunchForRoute(input: PetLaunchGuardInput): boolean {
  return input.launchModeOverride === "pet" && input.initialPath !== "/pet";
}

/** Checks should show token exhausted modal. */
export function shouldShowTokenExhaustedModal(bootstrap: AppBootstrapResponse | null | undefined): boolean {
  return isAccountTokenQuotaExhausted(bootstrap);
}

/** Returns whether the latest platform quota snapshot blocks an account-sourced model call. */
export function isAccountTokenQuotaExhausted(bootstrap: AppBootstrapResponse | null | undefined): boolean {
  return Boolean(
    bootstrap
    && bootstrap.app.userMode === "account"
    && bootstrap.tokenUsage.lastSyncedAt !== null
    && bootstrap.tokenUsage.remainingTokens <= 0
  );
}

/** Handles resolve post login route. */
export function resolvePostLoginRoute(input: ResolvePostLoginRouteInput): AppRoutePath {
  if (!input.onboarding.completed) {
    return resolveOnboardingStep(input.onboarding.currentStep);
  }

  return resolvePostOnboardingRoute(input.preferredMode ?? "full");
}

/** Handles resolve byok model completion. */
export function resolveByokModelCompletion(input: ResolveByokModelCompletionInput): ResolveByokModelCompletionResult {
  if (input.onboarding.completed) {
    return {
      onboardingPatch: undefined,
      nextRoute: "/main"
    };
  }

  return {
    onboardingPatch: buildByokOnboardingGuidePatch(input.onboarding),
    nextRoute: "/onboarding"
  };
}

/** Contract for resolve byok entry input. */
export interface ResolveByokEntryInput {
  onboarding: OnboardingStateDto | undefined;
  modelConfig?: ByokAgentModelAvailability | null;
}

/** Contract for resolve byok entry result. */
export interface ResolveByokEntryResult {
  onboardingPatch?: OnboardingStateDto;
  nextRoute: AppRoutePath;
}

/** Handles resolve byok entry. */
export function resolveByokEntry(input: ResolveByokEntryInput): ResolveByokEntryResult {
  if (input.onboarding?.completed) {
    return {
      onboardingPatch: undefined,
      nextRoute: input.modelConfig?.catalog?.modelAssignments.byok.agent.candidates.length
        ? "/main"
        : "/api-key"
    };
  }

  return {
    onboardingPatch: buildByokOnboardingSetupPatch(input.onboarding),
    nextRoute: "/api-key"
  };
}

/** Handles resolve onboarding step. */
function resolveOnboardingStep(step: OnboardingStep): AppRoutePath {
  switch (step) {
    case "byok_setup_required":
      return "/api-key";
    case "account_auth_required":
      return "/login";
    case "scan_permission_required":
    case "improvement_program_required":
    case "product_tour_required":
      return "/onboarding";
    case "completed":
      return "/main";
    default:
      return "/welcome";
  }
}

/** Handles resolve preferred launch mode. */
export function resolvePreferredLaunchMode(input: {
  defaultLaunchMode: DefaultLaunchMode;
  lastLaunchMode: LastLaunchMode;
}): LastLaunchMode {
  if (input.defaultLaunchMode === "pet") {
    return "pet";
  }
  if (input.defaultLaunchMode === "full") {
    return "full";
  }
  return input.lastLaunchMode;
}

/** Reads read preferred mode. */
export function readPreferredMode(storage: Storage | undefined): PreferredMode | null {
  const value = storage?.getItem("memmy.preferredMode") ?? null;
  return value === "full" || value === "pet" || value === "last" ? value : null;
}

/** Reads read launch mode override. */
export function readLaunchModeOverride(search: string | undefined): PreferredMode | null {
  if (!search) {
    return null;
  }

  const value = new URLSearchParams(search).get("memmyMode");
  return value === "full" || value === "pet" || value === "last" ? value : null;
}

export function readPetIntentOverride(search: string | undefined): "user" | null {
  if (!search) {
    return null;
  }

  return new URLSearchParams(search).get("memmyPetIntent") === "user" ? "user" : null;
}

function restoredRoute(value: string | null): AppRoutePath | null {
  if (value === "/sky-dive") return "/side-dive";
  return isAppRoutePath(value) ? value : null;
}

export function readLaunchRouteOverride(search: string | undefined): AppRoutePath | null {
  if (!search) {
    return null;
  }

  const value = new URLSearchParams(search).get("memmyRoute");
  return restoredRoute(value);
}

export function readLaunchAgentChatId(search: string | undefined): string | null {
  if (!search) {
    return null;
  }

  return normalizeAgentChatId(new URLSearchParams(search).get("memmyAgentChat"));
}

export function resolveMainWindowRouteTarget(target: MainWindowRouteTarget | null | undefined): ResolvedMainWindowRouteTarget {
  const rawRoute = target?.route ?? null;
  const route = rawRoute && rawRoute in routeTable && rawRoute !== "/pet" ? rawRoute as AppRoutePath : null;
  const hash = typeof target?.hash === "string" && ROUTE_HASH_PATTERN.test(target.hash) ? target.hash : null;

  return {
    route,
    hash,
    agentChatId: route === "/main" ? normalizeAgentChatId(target?.agentChatId) : null
  };
}

export function removeLaunchAgentChatIdFromUrl(
  locationLike: Pick<Location, "href">,
  historyLike: Pick<History, "replaceState" | "state">
): void {
  const url = new URL(locationLike.href);
  if (!url.searchParams.has("memmyAgentChat")) {
    return;
  }

  url.searchParams.delete("memmyAgentChat");
  historyLike.replaceState(historyLike.state, "", `${url.pathname}${url.search}${url.hash}`);
}

export function clearFocusedAgentTarget(
  storage: FocusStorageLike | undefined,
  locationLike?: Pick<Location, "href">,
  historyLike?: Pick<History, "replaceState" | "state">
): void {
  try {
    if (storage?.removeItem) {
      storage.removeItem(FOCUSED_AGENT_CHAT_STORAGE_KEY);
    } else {
      storage?.setItem(FOCUSED_AGENT_CHAT_STORAGE_KEY, "");
    }
  } catch {
    // Losing a focus hint is non-fatal; explicit navigation should continue.
  }

  if (!locationLike || !historyLike) {
    return;
  }

  try {
    removeLaunchAgentChatIdFromUrl(locationLike, historyLike);
  } catch {
    // URL cleanup should not block route navigation.
  }
}

export function normalizeAgentChatId(value: string | null | undefined): string | null {
  const cleaned = value?.trim() ?? "";
  return AGENT_CHAT_ID_PATTERN.test(cleaned) ? cleaned : null;
}

export function readCurrentRoute(storage: Storage | undefined): AppRoutePath | null {
  const value = storage?.getItem(CURRENT_ROUTE_STORAGE_KEY) ?? null;
  return restoredRoute(value);
}

export function writeCurrentRoute(storage: Storage | undefined, path: AppRoutePath): void {
  storage?.setItem(CURRENT_ROUTE_STORAGE_KEY, path);
}

/**
 * Reads whether the trial-quota dialog was dismissed via "remind me later" within the current run.
 *
 * @param storage sessionStorage (persists across window reloads, cleared on app restart).
 * @returns true if already dismissed.
 */
export function readTokenExhaustedDismissed(storage: Storage | undefined): boolean {
  return storage?.getItem(TOKEN_EXHAUSTED_DISMISSED_STORAGE_KEY) === "1";
}

/**
 * Marks the trial-quota dialog as dismissed via "remind me later"; it won't reappear during this run and only resets on restart.
 *
 * @param storage sessionStorage.
 */
export function writeTokenExhaustedDismissed(storage: Storage | undefined): void {
  storage?.setItem(TOKEN_EXHAUSTED_DISMISSED_STORAGE_KEY, "1");
}

export interface GiftTokenUsage {
  /** Used percentage (integer 0-100). */
  usagePercent: number;
  /** Whether the balance is low (>=80% used, or quota exhausted); drives the "request more" button. */
  isTokenLow: boolean;
}

/**
 * Computes the trial-quota usage percentage and low-balance flag.
 *
 * usagePercent reflects the real progress-bar ratio only: when total<=0 (no quota / uninitialized)
 * the ratio is unknown and stays 0, so the bar never falsely shows as full. The low-balance /
 * "request more" state is triggered by remaining<=0 (covering "zero remaining from the start" and
 * exhaustion), independent of the percentage threshold.
 *
 * @param usedTokens consumed tokens.
 * @param totalTokens total quota tokens.
 * @param remainingTokens remaining quota tokens.
 * @returns usage percentage and low-balance flag.
 */
export function resolveGiftTokenUsage(usedTokens: number, totalTokens: number, remainingTokens: number): GiftTokenUsage {
  const usagePercent = totalTokens > 0 ? Math.min(100, Math.round((usedTokens / totalTokens) * 100)) : 0;
  const isTokenLow = remainingTokens <= 0 || usagePercent >= 80;
  return { usagePercent, isTokenLow };
}

// Keep the full product guide's progress across window reloads and app restarts.
const DEFERRED_GUIDANCE_STEP_STORAGE_KEY = "memmy.deferredGuidanceStep";
export const GUIDANCE_PROGRESS_STORAGE_KEY = "memmy.guidanceProgress.v1";
export const GUIDANCE_PROGRESS_EVENT = "memmy:guidance-progress-changed";

/**
 * Deferred guidance sequence step.
 * - armed: armed and waiting for the first sidebar interaction to trigger it;
 * - improvement/product_tour/nickname: the step currently being shown.
 */
export type DeferredGuidanceStep = "armed" | "improvement" | "product_tour" | "nickname";

function guidancePersistentStorage(storage: Storage | undefined): Storage | undefined {
  return typeof window !== "undefined" && storage === window.sessionStorage ? window.localStorage : undefined;
}

function parseDeferredGuidanceStep(value: string | null | undefined): DeferredGuidanceStep | null {
  return value === "armed" || value === "improvement" || value === "product_tour" || value === "nickname" ? value : null;
}

function notifyGuidanceProgressChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(GUIDANCE_PROGRESS_EVENT));
}

/** Reads shared progress across restarts, falling back to legacy session-only guidance. */
export function readDeferredGuidanceStep(
  storage: Storage | undefined,
  persistentStorage = guidancePersistentStorage(storage),
): DeferredGuidanceStep | null {
  const progress = persistentStorage?.getItem(GUIDANCE_PROGRESS_STORAGE_KEY);
  const step = parseDeferredGuidanceStep(progress);
  if (step) return step;
  // Shared completion also overrides another window's stale session copy.
  if (progress === "completed" || readGuidanceCompleted(persistentStorage)) return null;
  return parseDeferredGuidanceStep(storage?.getItem(DEFERRED_GUIDANCE_STEP_STORAGE_KEY));
}

/**
 * Writes the current step of the deferred guidance sequence.
 *
 * @param storage sessionStorage.
 * @param step target step.
 */
export function writeDeferredGuidanceStep(
  storage: Storage | undefined,
  step: DeferredGuidanceStep,
  persistentStorage = guidancePersistentStorage(storage),
): void {
  storage?.setItem(DEFERRED_GUIDANCE_STEP_STORAGE_KEY, step);
  persistentStorage?.setItem(GUIDANCE_PROGRESS_STORAGE_KEY, step);
  notifyGuidanceProgressChanged();
}

/**
 * Clears the deferred guidance sequence step (sequence finished).
 *
 * @param storage sessionStorage.
 */
export function clearDeferredGuidanceStep(
  storage: Storage | undefined,
  persistentStorage = guidancePersistentStorage(storage),
): void {
  storage?.removeItem(DEFERRED_GUIDANCE_STEP_STORAGE_KEY);
  persistentStorage?.setItem(GUIDANCE_PROGRESS_STORAGE_KEY, "completed");
  notifyGuidanceProgressChanged();
}

// Machine-level "guidance completed" marker: the full onboarding (scan permission -> improvement program -> product tour -> nickname)
// runs only once per machine, regardless of user mode (account/BYOK) or which account. Hence localStorage (shared across restarts and modes/accounts)
// records the completed state, rather than the per-account cloud hasFinishedGuide or the per-bootstrap onboarding.currentStep.
// Typical scenario: after finishing onboarding in account mode, the user "signs out -> switches to their own API"; the machine has completed onboarding, so no guidance (scan permission, etc.) should appear again.
const GUIDANCE_COMPLETED_STORAGE_KEY = "memmy.guidanceCompleted";

/**
 * Reads whether onboarding has been completed on this machine.
 *
 * @param storage localStorage (machine-level, persists across modes/accounts/restarts).
 * @returns true if this machine has completed onboarding, meaning no guidance should appear again in any mode/account.
 */
export function readGuidanceCompleted(storage: Storage | undefined): boolean {
  return storage?.getItem(GUIDANCE_COMPLETED_STORAGE_KEY) === "1";
}

/**
 * Marks onboarding as completed on this machine (called at the final step of the guidance sequence).
 *
 * @param storage localStorage.
 */
export function writeGuidanceCompleted(storage: Storage | undefined): void {
  storage?.setItem(GUIDANCE_COMPLETED_STORAGE_KEY, "1");
  storage?.setItem(GUIDANCE_PROGRESS_STORAGE_KEY, "completed");
  notifyGuidanceProgressChanged();
}

// Current product-tour step index: the tour overlay is mounted inside AppFrame, and advancing the tour to the tools step navigates to /tools, which remounts AppFrame
// and clears component state. If the step lived only in component useState, the remount would reset it to step 0 (memory), causing it to bounce back and forth between memory and tools
// and never reach the tools step. Hence the step index is persisted to sessionStorage and read back to resume after a remount/reload.
const PRODUCT_TOUR_STEP_STORAGE_KEY = "memmy.productTourStep";

/**
 * Reads the current product-tour step index.
 *
 * @param storage sessionStorage.
 * @returns a non-negative integer step index; null if not started or the value is invalid.
 */
export function readProductTourStep(storage: Storage | undefined): number | null {
  const raw = storage?.getItem(PRODUCT_TOUR_STEP_STORAGE_KEY);
  if (raw == null) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) && value >= 0 && String(value) === raw ? value : null;
}

/**
 * Writes the current product-tour step index.
 *
 * @param storage sessionStorage.
 * @param step target step index.
 */
export function writeProductTourStep(storage: Storage | undefined, step: number): void {
  storage?.setItem(PRODUCT_TOUR_STEP_STORAGE_KEY, String(step));
}

/**
 * Clears the product-tour step index (tour finished or not started).
 *
 * @param storage sessionStorage.
 */
export function clearProductTourStep(storage: Storage | undefined): void {
  storage?.removeItem(PRODUCT_TOUR_STEP_STORAGE_KEY);
}

/**
 * Reads the "improvement program deferred dialog pending" marker.
 *
 * The user sets this marker the first time they switch left-side features on the home page; because switching pages triggers a full-window reload that clears component state,
 * the marker must be persisted to sessionStorage across reloads, then read back and shown when AppFrame mounts after the reload.
 *
 * @param storage sessionStorage (persists across window reloads, cleared on app restart).
 * @returns true if pending.
 */
export function readDeferredImprovementPending(storage: Storage | undefined): boolean {
  return storage?.getItem(DEFERRED_IMPROVEMENT_PENDING_STORAGE_KEY) === "1";
}

/**
 * Writes the "improvement program deferred dialog pending" marker, so it still shows after a reload.
 *
 * @param storage sessionStorage.
 */
export function writeDeferredImprovementPending(storage: Storage | undefined): void {
  storage?.setItem(DEFERRED_IMPROVEMENT_PENDING_STORAGE_KEY, "1");
}

/**
 * Clears the "improvement program deferred dialog pending" marker (after the user has made a choice).
 *
 * @param storage sessionStorage.
 */
export function clearDeferredImprovementPending(storage: Storage | undefined): void {
  storage?.removeItem(DEFERRED_IMPROVEMENT_PENDING_STORAGE_KEY);
}

const NICKNAME_DEFERRED_STORAGE_KEY = "memmy.nicknameDeferred";

/**
 * Marks that a new user's nickname setup is deferred until after onboarding completes.
 *
 * @param storage sessionStorage.
 */
export function writeNicknameDeferred(storage: Storage | undefined): void {
  storage?.setItem(NICKNAME_DEFERRED_STORAGE_KEY, "1");
}

/**
 * Reads whether nickname setup has been deferred.
 *
 * @param storage sessionStorage.
 * @returns true if deferred.
 */
export function readNicknameDeferred(storage: Storage | undefined): boolean {
  return storage?.getItem(NICKNAME_DEFERRED_STORAGE_KEY) === "1";
}

/**
 * Clears the nickname-deferred marker.
 *
 * @param storage sessionStorage.
 */
export function clearNicknameDeferred(storage: Storage | undefined): void {
  storage?.removeItem(NICKNAME_DEFERRED_STORAGE_KEY);
}

export function resolveReloadedInitialView(defaultPath: AppRoutePath, currentPath: AppRoutePath | null): AppRoutePath {
  if (!currentPath || !isRestorableRoute(currentPath) || !isPostOnboardingRoute(defaultPath)) {
    return defaultPath;
  }

  if (currentPath === "/pet" && defaultPath !== "/pet") {
    return defaultPath;
  }

  return currentPath;
}

/**
 * Resolves the final initial view after Electron launch, local restore, and the onboarding guard.
 *
 * @param input default initial view, URL override, and session-restore route.
 * @returns the final route, which never bypasses incomplete onboarding.
 */
export function resolveLaunchInitialView(input: ResolveLaunchInitialViewInput): AppRoutePath {
  if (input.launchModeOverride === "pet") {
    if (input.petIntent === "user" && isLoginEntryRoute(input.defaultPath)) {
      return "/pet";
    }

    if (!isPostOnboardingRoute(input.defaultPath)) {
      return input.defaultPath;
    }

    return input.petIntent === "user" ? "/pet" : input.defaultPath;
  }

  if (!isPostOnboardingRoute(input.defaultPath)) {
    return input.defaultPath;
  }

  return input.launchRouteOverride ?? resolveReloadedInitialView(input.defaultPath, input.currentRoute);
}

function isLoginEntryRoute(path: AppRoutePath): boolean {
  return path === "/welcome" || path === "/login";
}

function isAppRoutePath(value: string | null): value is AppRoutePath {
  return Boolean(value && value in routeTable);
}

export function resolveSettingsExitRoute(history: readonly AppRoutePath[]): AppRoutePath {
  return history.slice().reverse().find((path) => !SETTINGS_ROUTES.has(path)) ?? "/main";
}

function isRestorableRoute(path: AppRoutePath): boolean {
  return path === "/main" || path === "/pet" || path === "/tools" || path === "/side-dive" || path === "/plugins" || path === "/memory" || path === "/memory-sources" || SETTINGS_ROUTES.has(path);
}

function isPostOnboardingRoute(path: AppRoutePath): boolean {
  return path === "/main" || path === "/pet";
}

/**
 * Builds the first-time onboarding completion patch.
 *
 * @param completedAt the time onboarding was first completed.
 * @returns the onboarding patch to persist to the local API.
 */
export function buildOnboardingCompletionPatch(completedAt: string): Partial<OnboardingStateDto> {
  return {
    completed: true,
    currentStep: "completed",
    completedAt
  };
}

/**
 * Builds the account-mode new-user onboarding start patch.
 *
 * @returns the local onboarding patch for the first-time flow after account registration.
 */
export function buildAccountOnboardingStartPatch(
  installationState?: Pick<OnboardingStateDto, "scanPermission" | "firstEncounterReportStatus">
): OnboardingStateDto {
  return {
    completed: false,
    currentStep: "scan_permission_required",
    hasAcceptedTerms: true,
    acceptedTermsVersion: null,
    scanPermission: installationState?.scanPermission ?? "unset",
    ...(installationState?.firstEncounterReportStatus
      ? { firstEncounterReportStatus: installationState.firstEncounterReportStatus }
      : {}),
    improvementProgram: "unset",
    completedAt: null
  };
}

/**
 * Builds the BYOK API Key configuration start patch.
 *
 * @returns the onboarding patch for the BYOK first-time flow before entering the API Key configuration page.
 */
export function buildByokOnboardingSetupPatch(
  installationState?: Pick<OnboardingStateDto, "scanPermission" | "firstEncounterReportStatus">
): OnboardingStateDto {
  return {
    completed: false,
    currentStep: "byok_setup_required",
    hasAcceptedTerms: true,
    acceptedTermsVersion: null,
    scanPermission: installationState?.scanPermission ?? "unset",
    ...(installationState?.firstEncounterReportStatus
      ? { firstEncounterReportStatus: installationState.firstEncounterReportStatus }
      : {}),
    improvementProgram: "not_applicable",
    completedAt: null
  };
}

/**
 * Builds the BYOK authorization and product-tour start patch.
 *
 * @returns the patch for entering `/onboarding` after BYOK model configuration completes.
 */
export function buildByokOnboardingGuidePatch(
  installationState?: Pick<OnboardingStateDto, "scanPermission" | "firstEncounterReportStatus">
): OnboardingStateDto {
  return {
    ...buildByokOnboardingSetupPatch(installationState),
    currentStep: "scan_permission_required"
  };
}

export function shouldShowFirstEncounterReport(onboarding: OnboardingStateDto): boolean {
  return (onboarding.firstEncounterReportStatus ?? "pending") === "pending";
}

/**
 * Resolves the target route for the given launch-form preference.
 *
 * @param mode the default launch mode chosen by the user.
 * @returns the page to enter on launch or after onboarding completes.
 */
export function resolvePostOnboardingRoute(mode: PreferredMode): AppRoutePath {
  return mode === "pet" ? "/pet" : "/main";
}

/**
 * Writes the default launch mode.
 *
 * @param storage the browser storage object; may be empty when unavailable in a plain browser.
 * @param mode the launch mode chosen by the user.
 */
export function writePreferredMode(storage: Storage | undefined, mode: PreferredMode): void {
  storage?.setItem("memmy.preferredMode", mode);
}
