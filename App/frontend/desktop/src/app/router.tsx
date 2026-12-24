import { writeSettingsTabHash } from "../pages/settings-nav.js";
import { useCreditAccount } from "./use-credit-account.js";
/** Router module. */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { productTourTabRoute, type ProductTourTab } from "./product-tour.js";
import {
  readCloseMainWindowAction,
  resolveCompletedMainWindowAction,
  type MainWindowActionRoute,
  type MainWindowActionRequest,
  type MainWindowActionResolution
} from "./pet-guide.js";
import { GlobalUpdateDialog } from "./update-coordinator.js";
import {
  clearDeferredGuidanceStep,
  readCurrentRoute,
  readLaunchModeOverride,
  writeCurrentRoute,
  writeGuidanceCompleted,
  type AppRoutePath
} from "./routes.js";
import { persistNickname } from "./nickname.js";
import { isWorkspacePromptSessionReady, isWorkspacePromptSurfaceReady } from "./workspace-prompt-readiness.js";
import { useGuidanceProgress } from "./use-guidance-progress.js";
import { useOptionalApiClients } from "./providers.js";
import { useAppState } from "../state/app-state.js";
import { useAnalytics } from "../analytics/use-analytics.js";
import {
  buildOnboardingCompletedEvent,
  buildOnboardingStepCompletedEvent
} from "../analytics/onboarding-analytics.js";
import { buildRoutePageViewEvent, shouldDeferRoutePageView } from "../analytics/page-view.js";
import { appActions } from "../state/app-actions.js";
import { NicknameModal } from "../components/nickname-modal.js";
import { randomNickname } from "../lib/nickname.js";
import { useTranslation } from "../i18n/use-translation.js";
import {
  resolveWindowDragExclusionSelector,
  WindowDragRegion
} from "./window-drag-region.js";
import { ApiKeyPage } from "../pages/api-key-page.js";
import { ApiKeyOptionalPage } from "../pages/api-key-optional-page.js";
import { ModelPage } from "../pages/model-page.js";
import { HomePage } from "../pages/home-page.js";
import { hasMountedBrowserPanel, MEMMY_BROWSER_MOUNTED_EVENT, requestBrowserNewTab } from "../pages/browser-panel.js";
import { LoginPage } from "../pages/login-page.js";
import { OnboardingPage } from "../pages/onboarding-page.js";
import { PetPage } from "../pages/pet-page.js";
import { PluginSurfacePage } from "../pages/plugin-surface-page.js";
import { PetStartupScreen } from "../pages/pet-startup-screen.js";
import { StartupScreen } from "../pages/startup-screen.js";
import { TokenDetailPage } from "../pages/token-detail-page.js";
import { SideDivePage } from "../pages/side-dive-page.js";
import { hasSideDive } from "./side-dive-entry.js";
import { WelcomePage } from "../pages/welcome-page.js";
import { CreditsCheckinPage, CreditsSourceDetailPage } from "../pages/credits-in-app.js";
import { CreditsPlansPage } from "../pages/credits-commerce.js";
import { CreditsRedeemPage } from "../pages/credits-redeem-page.js";
import { creditErrorScenario, isCreditsPreviewMode } from "./credits-preview-mode.js";
import { useCreditsExhaustedPrompt, hasCreditsExhaustedPreview } from "./credits-exhausted-prompt.js";
import { useCreditDemo } from "./use-credit-demo.js";
import { CreditsExhaustedModal } from "../components/credits-exhausted-modal.js";
import { creditCycleWindow } from "./credits-preview-quota.js";

// These pages are not needed to show the startup, sign-in, or chat screens.
const CreditsLimitsPage = lazy(() => import("../pages/credits-error-previews.js").then(({ CreditsLimitsPage }) => ({ default: CreditsLimitsPage })));
const CreditsMemoryPausedPage = lazy(() => import("../pages/credits-error-previews.js").then(({ CreditsMemoryPausedPage }) => ({ default: CreditsMemoryPausedPage })));
const CreditsKnowledgeLimitPage = lazy(() => import("../pages/credits-error-previews.js").then(({ CreditsKnowledgeLimitPage }) => ({ default: CreditsKnowledgeLimitPage })));
const MemoryPage = lazy(() => import("../pages/memory-page.js").then(({ MemoryPage }) => ({ default: MemoryPage })));
const KnowledgePage = lazy(() => import("../pages/knowledge-page.js").then(({ KnowledgePage }) => ({ default: KnowledgePage })));
const SchedulesPage = lazy(() => import("../pages/schedules-page.js").then(({ SchedulesPage }) => ({ default: SchedulesPage })));
const CollabPage = lazy(() => import("../pages/collab-page.js").then(({ CollabPage }) => ({ default: CollabPage })));
const SettingsPage = lazy(() => import("../pages/settings-page.js").then(({ SettingsPage }) => ({ default: SettingsPage })));
const PluginsPage = lazy(() => import("../pages/plugins-page.js").then(({ PluginsPage }) => ({ default: PluginsPage })));
const ToolsPage = lazy(() => import("../pages/tools-page.js").then(({ ToolsPage }) => ({ default: ToolsPage })));

/** Handles app router. */
export function AppRouter(props: { onRetry: () => void }) {
  const { state, dispatch } = useAppState();
  const { clients } = useOptionalApiClients();
  const { track, ready: analyticsReady } = useAnalytics();
  const { language } = useTranslation();
  const prevPathRef = useRef<AppRoutePath | null>(null);
  const { deferredGuidanceStep } = useGuidanceProgress();
  const workspaceSessionReady = isWorkspacePromptSessionReady({
    userMode: state.bootstrap?.app.userMode,
    accountUserId: state.account.userId,
    byokConfigured: Boolean(state.modelConfig?.catalog?.modelAssignments.byok.agent.candidates.length),
    guidanceDone: true,
  });
  const requestedPath = state.navigation.currentPath;
  const currentPath = requestedPath === "/side-dive" && !workspaceSessionReady
    ? state.bootstrap?.app.userMode === "byok" ? "/api-key" : "/welcome"
    : requestedPath;
  const guidanceWorkspaceReady = workspaceSessionReady && state.navigation.windowVisible !== false && isWorkspacePromptSurfaceReady({
    startupStatus: state.startup.status,
    currentPath,
  });
  // Older experimental installs can still have a tour or improvement step queued.
  const showNickname = guidanceWorkspaceReady && deferredGuidanceStep !== null;
  const [deferredNickname, setDeferredNickname] = useState("");
  const [preserveHomeBrowser, setPreserveHomeBrowser] = useState(false);
  const isPetWindowContext = isPetWindow(state.navigation.currentPath);
  const creditsPreview = isCreditsPreviewMode();
  const creditDemo = useCreditDemo(creditsPreview);
  const creditAccount = useCreditAccount();
  const creditsExhausted = useCreditsExhaustedPrompt({
    enabled: state.bootstrap?.app.userMode === "account" && !isPetWindowContext,
    userId: state.account.userId,
    balance: creditAccount.live ? creditAccount.summary?.account.balance : undefined,
    spendable: creditAccount.live ? creditAccount.summary?.account.spendable : undefined,
    preview: typeof window !== "undefined" && hasCreditsExhaustedPreview(window.location?.search ?? "")
  });

  function dismissCreditsExhausted() {
    creditsExhausted.dismiss();
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.searchParams.delete("credits-exhausted");
    window.history.replaceState(window.history.state, "", url);
  }
  const windowDragRegion = !isPetWindowContext ? (
    <WindowDragRegion
      dynamicExclusionSelector={resolveWindowDragExclusionSelector(state.navigation.currentPath)}
    />
  ) : null;

  const completeMainWindowAction = useCallback(
    (request: MainWindowActionRequest, resolution: MainWindowActionResolution) => {
      void window.memmy?.completeMainWindowAction?.({ id: request.id, resolution }).catch((error: unknown) => {
        console.warn("complete main window action failed", error);
      });
    },
    []
  );

  useEffect(() => {
    const bridge = typeof window === "undefined" ? undefined : window.memmy;
    if (!bridge?.onMainWindowActionRequest || !bridge.completeMainWindowAction) {
      return;
    }

    return bridge.onMainWindowActionRequest((request) => {
      const storage = window.localStorage;
      const route = resolveMainWindowActionRoute(state.navigation.currentPath);
      completeMainWindowAction(
        request,
        resolveCompletedMainWindowAction(
          readCloseMainWindowAction(storage),
          request.action,
          route
        )
      );
    });
  }, [completeMainWindowAction, state.navigation.currentPath]);

  useEffect(() => {
    if (state.startup.status !== "ready") {
      return;
    }

    if (currentPath !== requestedPath) {
      dispatch(appActions.navigate(currentPath));
    }
    writeCurrentRoute(typeof window === "undefined" ? undefined : window.sessionStorage, currentPath);
  }, [currentPath, dispatch, requestedPath, state.startup.status]);

  useEffect(() => {
    const preserve = () => setPreserveHomeBrowser(true);
    window.addEventListener(MEMMY_BROWSER_MOUNTED_EVENT, preserve);
    if (hasMountedBrowserPanel()) preserve();
    return () => window.removeEventListener(MEMMY_BROWSER_MOUNTED_EVENT, preserve);
  }, []);
  useEffect(() => window.memmy?.onEmbeddedBrowserOpen?.((url, owner) => {
    requestBrowserNewTab(url, owner);
    setPreserveHomeBrowser(true);
  }), []);
  useEffect(() => {
    if (resolveMainWindowActionRoute(currentPath) === "auth") setPreserveHomeBrowser(false);
  }, [currentPath]);
  useEffect(() => {
    if (showNickname) {
      // Keep a returning user's existing nickname; only brand-new accounts get a random one.
      setDeferredNickname((current) => current || state.account.nickname || randomNickname(language));
    }
  }, [showNickname, language, state.account.nickname]);

  useEffect(() => {
    if (!analyticsReady) return;
    if (currentPath === prevPathRef.current) return;
    const referrer = prevPathRef.current;
    prevPathRef.current = currentPath;
    if (shouldDeferRoutePageView(currentPath)) {
      return;
    }

    track(buildRoutePageViewEvent(currentPath, referrer));
  }, [currentPath, track, analyticsReady]);

  function submitDeferredNickname() {
    void persistNickname({
      rawNickname: deferredNickname,
      language,
      isByok: state.bootstrap?.app.userMode === "byok",
      storage: typeof window === "undefined" ? undefined : window.localStorage,
      current: state.account,
      updateProfile: (nickname) => clients?.account.updateProfile({ nickname }) ?? Promise.resolve(null)
    }).then((update) => dispatch(appActions.accountUpdated(update)));
    const scanPermission = state.bootstrap?.onboarding.scanPermission;
    track(buildOnboardingStepCompletedEvent({
      step: "nickname",
      scanPermission
    }));
    // Nickname submission completes first-run guidance.
    track(buildOnboardingCompletedEvent(scanPermission));
    writeGuidanceCompleted(typeof window === "undefined" ? undefined : window.localStorage);
    clearDeferredGuidanceStep(typeof window === "undefined" ? undefined : window.sessionStorage);
  }

  if (state.startup.status === "loading" || state.startup.status === "idle") {
    if (isPetWindowContext) return <PetStartupScreen />;
    return (
      <>
        <StartupScreen quiet={hasReloadRestoreRoute()} />
        {windowDragRegion}
      </>
    );
  }

  if (state.startup.status === "error") {
    if (isPetWindowContext) return <PetStartupScreen message={state.startup.message} onRetry={props.onRetry} />;
    return (
      <>
        <StartupScreen message={state.startup.message} onRetry={props.onRetry} />
        {windowDragRegion}
      </>
    );
  }

  return (
    <>
      {(currentPath === "/main" || ((preserveHomeBrowser || state.navigation.recordingRequestId > 0
        || state.navigation.recordingStatus !== "idle")
        && resolveMainWindowActionRoute(currentPath) === "workspace")) && (
        <div style={currentPath === "/main" ? { display: "contents" } : {
          position: "fixed", left: -10_000, top: 0, width: 800, height: 600,
          opacity: 0, pointerEvents: "none",
        }}
          aria-hidden={currentPath !== "/main"}>
          <HomePage hiddenSurface={currentPath !== "/main"} />
        </div>
      )}
      {currentPath === "/main" ? null : (
        <Suspense fallback={<StartupScreen />}>
          {renderRoute(currentPath, creditsPreview || state.bootstrap?.app.userMode === "account")}
        </Suspense>
      )}
      {windowDragRegion}
      {showNickname && (
        <NicknameModal
          open
          nickname={deferredNickname}
          onNicknameChange={setDeferredNickname}
          onShuffle={() => setDeferredNickname(randomNickname(language))}
          onSubmit={submitDeferredNickname}
        />
      )}
      {creditsExhausted.open && state.bootstrap?.app.userMode === "account" && !isPetWindowContext && (
        <CreditsExhaustedModal
          plan={creditAccount.live ? creditAccount.summary ? creditAccount.summary.plan.code === "PRO" ? "pro" : "free" : null : creditDemo.demo.plan}
          nextReset={creditAccount.live ? creditAccount.summary?.plan.cycleEnd ? new Date(creditAccount.summary.plan.cycleEnd) : null : creditCycleWindow(creditDemo.demo, creditDemo.now).end}
          onApplyMore={() => {
            dismissCreditsExhausted();
            dispatch(appActions.navigate("/plans"));
          }}
          onUseOwnModel={() => {
            dismissCreditsExhausted();
            writeSettingsTabHash("model");
            dispatch(appActions.navigate("/settings"));
          }}
          onViewDetails={() => {
            dismissCreditsExhausted();
            writeSettingsTabHash("tokens");
            dispatch(appActions.navigate("/settings"));
          }}
          onDismiss={dismissCreditsExhausted}
        />
      )}
      <GlobalUpdateDialog suspended={isPetWindowContext || showNickname} />
    </>
  );
}

/** Checks is pet window. */
function isPetWindow(path: AppRoutePath): boolean {
  const launchModeOverride = readLaunchModeOverride(typeof window === "undefined" ? undefined : window.location.search);
  return launchModeOverride === "pet" || path === "/pet";
}

export function resolveMainWindowActionRoute(path: AppRoutePath): MainWindowActionRoute {
  switch (path) {
    case "/welcome":
    case "/login":
      return "login";
    case "/token-detail":
    case "/api-key":
    case "/api-key-models":
    case "/api-key-optional":
    case "/onboarding":
      return "auth";
    default:
      return "workspace";
  }
}

function hasReloadRestoreRoute(): boolean {
  return Boolean(readCurrentRoute(typeof window === "undefined" ? undefined : window.sessionStorage));
}

/** Renders render route. */
function renderRoute(path: AppRoutePath, creditsEnabled: boolean) {
  switch (path) {
    case "/token-detail":
      return <TokenDetailPage />;
    case "/credit-purchase-details":
      return creditsEnabled ? <CreditsPlansPage /> : <SettingsPage />;
    case "/credit-reward-details":
      return creditsEnabled ? <CreditsSourceDetailPage source="reward" /> : <SettingsPage />;
    case "/credit-packs":
      return creditsEnabled ? <CreditsPlansPage /> : <SettingsPage />;
    case "/redeem":
      return creditsEnabled ? <CreditsRedeemPage /> : <SettingsPage />;
    case "/credit-checkout":
      return creditsEnabled ? <CreditsPlansPage /> : <SettingsPage />;
    case "/plans":
      return creditsEnabled ? <CreditsPlansPage /> : <SettingsPage />;
    case "/checkin":
      return isCreditsPreviewMode() ? <CreditsCheckinPage /> : <SettingsPage />;
    case "/limits":
      return isCreditsPreviewMode() ? <CreditsLimitsPage /> : <SettingsPage />;
    case "/login":
      return <LoginPage />;
    case "/api-key":
      return <ApiKeyPage />;
    case "/api-key-models":
      return <ModelPage />;
    case "/api-key-optional":
      return <ApiKeyOptionalPage />;
    case "/onboarding":
      return <OnboardingPage />;
    case "/plugins":
      return <PluginsPage />;
    case "/tools":
      return <ToolsPage />;
    case "/side-dive":
      return hasSideDive() ? <SideDivePage bridge={window.memmy!.sideDive!} /> : <WelcomePage />;
    case "/memory":
      return creditErrorScenario() === "memory" ? <CreditsMemoryPausedPage /> : <MemoryPage />;
    case "/scheduled-tasks":
      return <SchedulesPage />;
    case "/knowledge":
      return creditErrorScenario() === "knowledge" ? <CreditsKnowledgeLimitPage /> : <KnowledgePage />;
    case "/collab":
      return <CollabPage />;
    case "/memory-sources":
      return <MemoryPage initialSubPage="sources" />;
    case "/plugin":
      return <PluginSurfacePage />;
    case "/settings":
      return <SettingsPage />;
    case "/pet":
      return <PetPage />;
    case "/main":
      return <HomePage />;
    case "/welcome":
    default:
      return <WelcomePage />;
  }
}

/** Handles resolve product tour path. */
export function resolveProductTourPath(tab: ProductTourTab): AppRoutePath {
  return productTourTabRoute(tab);
}
