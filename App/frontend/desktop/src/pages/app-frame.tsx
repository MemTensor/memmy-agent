import { usePluginUpdateAvailable, PluginUpdateDot } from "./plugin-update-indicator.js";
import { BookOpen, LayoutPanelLeft } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  productTourIncludesLogs,
  productTourStartMemorySubPage,
  productTourStartRoute
} from "../app/product-tour.js";
import { PRODUCT_TOUR_CHAT_CONTENT_ANCHOR, PRODUCT_TOUR_MEMORY_NAV_ANCHOR, PRODUCT_TOUR_TOOLS_NAV_ANCHOR } from "../app/product-tour-layout.js";
import type { AppRoutePath } from "../app/routes.js";
import { clearFocusedAgentTarget, clearProductTourStep, readGuidanceCompleted, resolveSettingsExitRoute, routeTable, writeDeferredGuidanceStep } from "../app/routes.js";
import { useGuidanceProgress } from "../app/use-guidance-progress.js";
import { isWorkspacePromptSessionReady, isWorkspacePromptSurfaceReady } from "../app/workspace-prompt-readiness.js";
import { isDesktopPromptPreview } from "../app/desktop-prompt-preview.js";
import { describeCreditPool } from "../app/credits-preview-quota.js";
import { useCreditAccount } from "../app/use-credit-account.js";
import { formatCreditAmount } from "../app/credit-display.js";
import { useCreditDemo } from "../app/use-credit-demo.js";
import { useAnalytics } from "../analytics/use-analytics.js";
import { buildOnboardingStepCompletedEvent } from "../analytics/onboarding-analytics.js";
import {
  useOptionalAgentRuntimeBridge,
  type AgentTaskStateCoordinator,
  type SidebarIntent
} from "../app/agent-runtime-bridge.js";
import { useOptionalApiClients } from "../app/providers.js";
import { createHttpCollabClient } from "../api/collab-client.js";
import type { CollabApplicationDecision } from "../api/collab-client.js";
import { openAgentTaskInChat } from "../app/open-agent-task.js";
import {
  addCollabProject,
  addPendingApplication,
  clearCollabProjects,
  clearCreateProjectDemo,
  closeCreateProject,
  getCollabProjectsSnapshot,
  loadCollabProjects,
  markCollabProjectBound,
  projectsWithoutLocalProject,
  removeCollabProject,
  replaceCollabProject,
  requestCreateProject,
  selectCollabProject,
  sharedProjectFor,
  shouldDemoOnNewProject,
  showCollabNotice,
  subscribeCollabProjects
} from "../app/collab-projects-store.js";
import { collabEnabledFor } from "../app/collab-mode.js";
import { registerDemoAskSurface } from "../app/collab-demo-ask.js";
import {
  projectOperationErrorMessageKey,
  projectSharedElsewhereMessage
} from "../app/project-operation-error.js";
import { demoCleanupBaseline, demoSessionKey, demoTasksToRemove, removeDemoTasks } from "../app/collab-demo-cleanup.js";
import {
  demoGuideBoundLocalProject,
  dismissDemoGuideBeforeProject,
  getDemoGuideState,
  isDemoGuideActive,
  readDemoGuideDone,
  startDemoGuide,
  startDemoGuideBeforeProject,
  subscribeDemoGuide
} from "../app/collab-demo-guide-store.js";
import { ApiRequestError } from "../api/http.js";
import { MemmyAgentRequestError } from "../api/memmy-agent-client.js";
import { ConfirmDialog } from "../components/confirm-dialog.js";
import { CollabResultToast, type CollabResult } from "../components/collab-result-toast.js";
import { useOptionalNotificationCenter } from "../components/notification-center.js";
import { MemoryTokenBudgetBanner } from "../components/memory-token-budget-banner.js";
import { Tooltip } from "../components/tooltip.js";
import type { MessageKey, MessageValues } from "../i18n/messages.js";
import { useTranslation } from "../i18n/use-translation.js";
import { useOptionalUpdateCoordinator, type UpdateCoordinatorValue } from "../app/update-coordinator.js";
import type {
  MemmyAgentProject,
  MemmyAgentRequestErrorData,
  WebuiSessionTarget
} from "../api/memmy-agent-client.js";
import { getLegalLinkUrl } from "../legal/legal-links.js";
import { useTaskBus } from "../lib/task-bus.js";
import { agentActions, appActions, createAgentOperationError } from "../state/app-actions.js";
import type { AppState } from "../state/app-reducer.js";
import { useAppState } from "../state/app-state.js";
import { agentChatScopeKey, shouldCreateNewAgentDraft } from "../state/agent-composer-state.js";
import type { AgentTaskView } from "../state/agent-chat-slice.js";
import { decideTaskDoneNotification } from "../state/task-done-notification.js";
import { maskAccountIdentifier } from "../utils/mask-account-identifier.js";
import { WindowsTitlebar } from "../components/windows-titlebar.js";
import { openExternalUrl } from "../utils/open-url.js";
import { isWindowsDesktopPlatform } from "../utils/window-fullscreen.js";
import { isComposingKeyboardEvent } from "../utils/keyboard.js";
import { ImChannelTitleIcon, imChannelTitleDisplay } from "../integrations/integration-meta.js";
import { CollabCreateProjectDialog } from "./collab-create-project-dialog.js";
import { CollabJoinProjectDialog } from "./collab-join-project-dialog.js";
import { CollabAssistHost } from "./collab-assist-host.js";
import { CollabJoinRequestHost } from "./collab-join-request-host.js";
import { CollabDemoGuideHost } from "../components/collab-demo-guide/collab-demo-guide-host.js";
import { ImprovementProgramModal } from "./improvement-program-modal.js";
import { writeMemorySubPage } from "./memory-sub-page-storage.js";
import { SearchPalette } from "../components/search-palette.js";
import { SidebarResizeHandle, useCodexResizableSidebar } from "./sidebar-resize.js";
import {
  Archive,
  ArrowLeft,
  BarChart3,
  BrainCircuit,
  Info,
  LayoutList,
  ListChecks,
  Link2,
  Loader2,
  MessageSquarePlus,
  PanelLeft,
  PanelLeftCollapsed,
  Pin,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  User,
  Wand2
} from "./memory/memory-prototype-icons.js";
import { AppContentTopbar } from "./app-content-topbar.js";
import { SETTINGS_BROWSER_EXTENSION_EVENT, SETTINGS_EXCEL_CONNECTION_EVENT, settingsNavItemsForMode, writeSettingsMemoryBudgetFocus, writeSettingsTabHash, type SettingsTabId } from "./settings-nav.js";
import { ArrowDown, ArrowUpRight, Check, CheckCheck, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, CloudOff, Folder, FolderOpen, FolderPlus, ListFilter, LogOut, Mic, MoreHorizontal, MousePointer2, Pencil, Play, Plus, RotateCcw, UserPlus, Users } from "lucide-react";

export interface SettingsSidebarNav {
  activeTab: SettingsTabId;
  onSelectTab: (tab: SettingsTabId) => void;
}

export interface AppFrameProps {
  title: string;
  reserveTopBar?: boolean;
  topBar?: ReactNode;
  topBarEnd?: ReactNode;
  topBarBorder?: boolean;
  topBarInset?: boolean;
  /** Move a page's inset boundary without translating content outside its scroll area. */
  topBarInsetOffsetPx?: number;
  topBarClassName?: string;
  topBarStyle?: CSSProperties;
  /** Optional callout anchored above the sidebar account footer. */
  sidebarFooterPopover?: ReactNode;
  /** Full-height panel docked to the right edge of the main area, stacked above the top bar. */
  sidePanel?: ReactNode;
  windowsTitlebarSafe?: boolean;
  recordingActive?: boolean;
  /** The current finished recording has already been opened for reading. */
  recordingViewed?: boolean;
  /** Called before the sidebar switches to a new task. */
  onNewTask?: () => void;
  /**
   * Whether this shell is the one currently displayed. The home shell stays mounted after visiting browser or
   * recording, so two shells exist on the board at once: the hidden one renders no app-level dialogs,
   * otherwise the same request opens two dialogs, and one reappears after switching back to home once the visible one
   * is closed.
   */
  ownsOverlays?: boolean;
  /** When set, replaces the main app sidebar with settings section navigation. */
  settingsNav?: SettingsSidebarNav;
  children: ReactNode;
}

interface NavItem {
  path?: AppRoutePath;
  icon: ReactNode;
  action?: "search" | "record";
  labelKey?: string;
}

interface TaskGroups {
  pinned: AgentTaskView[];
  active: AgentTaskView[];
  archived: AgentTaskView[];
}

export interface ProjectSidebarNode {
  project: MemmyAgentProject;
  tasks: AgentTaskView[];
  /** Whether this project's sessions are shared with members through a cloud project. */
  shared?: boolean;
}

export interface ProjectSidebarTree {
  pinnedTasks: AgentTaskView[];
  pinnedProjects: ProjectSidebarNode[];
  projects: ProjectSidebarNode[];
  standaloneTasks: AgentTaskView[];
  archivedProjects: ProjectSidebarNode[];
  archivedStandaloneTasks: AgentTaskView[];
}

type SidebarContextMenuPlacementSource =
  | { kind: "anchor"; anchor: SidebarMenuAnchor }
  | { kind: "point"; x: number; y: number };

interface ProjectContextMenuState {
  projectId: string;
  placement: SidebarContextMenuPlacementSource;
}

interface TaskContextMenuState {
  task: AgentTaskView;
  x: number;
  y: number;
}

type SidebarInlineRename = { sessionKey: string; original: string };

type SidebarTaskPatch = Extract<SidebarIntent, { kind: "task-patch" }>["patch"];

interface SidebarMenuAnchor {
  left: number;
  right: number;
  bottom: number;
}

interface SidebarMenuViewport {
  width: number;
  height: number;
}

interface SidebarMenuSize {
  width: number;
  height: number;
  margin: number;
  gap: number;
}

interface SidebarMenuPlacement {
  right: number;
  top: number;
}

interface SidebarMenuOverlayStyle extends SidebarMenuPlacement {
  zIndex: number;
}

interface SidebarContextMenuPlacement {
  left: number;
  top: number;
}

type AgentTaskSort = AppState["agent"]["sidebarState"]["view"]["sort"];

export interface SidebarAccountLabels {
  brandName: string;
  byokLabel: string;
  accountFallback: string;
  accountMetaFallback: string;
  unsetName: string;
  unsetMeta: string;
}

export interface SidebarAccountSummary {
  name: string;
  meta: string;
}

export interface AccountDisplayText {
  text: string;
  truncated: boolean;
}

type AppFrameTranslate = (key: MessageKey, values?: MessageValues) => string;

interface SidebarUpdateActionView {
  kind: "available" | "downloading" | "installing" | "prepared";
  label: string;
  ariaLabel: string;
  title: string;
  disabled: boolean;
  progress: number | null;
}

const navItems: NavItem[] = [
  { path: "/main", icon: <MessageSquarePlus size={16} /> },
  { path: "/tools", icon: <Link2 size={16} /> },
  { path: "/knowledge", icon: <BookOpen size={16} /> },
  { action: "record", icon: <Mic size={16} />, labelKey: "recording.page.title" }
];

export function shouldShowRecordingView(status: AppState["navigation"]["recordingStatus"], recordingActive: boolean, recordingViewed = false): boolean {
  return (status === "ready" || status === "failed") && !recordingActive && !recordingViewed;
}

function SidebarRecordingWave(props: { live?: boolean }) {
  return <span className={`app-frame-recording-wave${props.live ? " app-frame-recording-wave--live" : ""}`}
    aria-hidden="true">{Array.from({ length: 5 }, (_, index) => <span key={index} />)}</span>;
}

const taskSortOptions = [
  { value: "updated_desc", labelKey: "appFrame.sort.updatedDesc" },
  { value: "title_asc", labelKey: "appFrame.sort.titleAsc" }
] as const;

const taskListActionsMenuSize: SidebarMenuSize = {
  width: 140,
  height: 252,
  margin: 8,
  gap: 4
};
const taskContextMenuSize: SidebarMenuSize = {
  width: 144,
  height: 112,
  margin: 8,
  gap: 0
};
const projectContextMenuSize: SidebarMenuSize = {
  width: 240,
  height: 196,
  margin: 8,
  gap: 4
};
const sidebarMenuOverlayZIndex = 9999;
const SIDEBAR_PROFILE_NAME_MAX_VISUAL_WIDTH = 10;
/** Project names are shown in a narrow row, so they follow what the create dialog accepts. */
const MAX_PROJECT_NAME_CHARS = 20;
const SIDEBAR_PROFILE_META_MAX_VISUAL_WIDTH = 12;
const ACCOUNT_DISPLAY_ELLIPSIS = "…";
/** How often an open window rereads online projects: on focus, on becoming visible, and while a join request is pending. */
const COLLAB_FOCUS_REFRESH_MS = 30_000;
/**
 * Read faster while members await review: approval happens in the cloud with no push channel locally, so
 * reading within seconds means nobody has to refresh by hand. Same cadence as the inviter side
 * (`MEMBER_REQUESTS_POLL_MS`).
 */
const COLLAB_APPLICATION_POLL_MS = 4_000;
/** Refetch throttle when the "pending" row is hovered: one query per few seconds for the same action. */
const COLLAB_RECHECK_THROTTLE_MS = 3_000;
/** Review results already shown, tracked locally by project + review time, so a restart does not show them again. */
const SEEN_DECISIONS_STORAGE_KEY = "memmy.collab.decisions";
const SEEN_DECISIONS_LIMIT = 50;

function decisionKey(decision: CollabApplicationDecision): string {
  return `${decision.projectId}|${decision.decidedAt ?? ""}`;
}

/**
 * Which review results to show: those not shown yet and actually true — rejections always show, while
 * approvals show only when the project is really in the list, so someone removed after approval does not get a stale
 * "joined".
 */
export function freshDecisionAnnouncements(
  decisions: readonly CollabApplicationDecision[],
  projectIds: readonly string[],
  seen: readonly string[]
): CollabApplicationDecision[] {
  const joined = new Set(projectIds);
  return decisions.filter((decision) => (
    !seen.includes(decisionKey(decision))
    && (decision.status === "rejected" || joined.has(decision.projectId))
  ));
}

function readSeenDecisions(): string[] {
  try {
    const raw = window.localStorage.getItem(SEEN_DECISIONS_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

function writeSeenDecisions(keys: readonly string[]): void {
  try {
    window.localStorage.setItem(SEEN_DECISIONS_STORAGE_KEY, JSON.stringify(keys.slice(-SEEN_DECISIONS_LIMIT)));
  } catch {
    // If it cannot be stored, so be it: at worst the notice appears again next start.
  }
}
const standaloneRenderTaskStateCoordinator: AgentTaskStateCoordinator = {
  refreshTaskState: () => undefined,
  focusTask: () => undefined,
  mutateProject: async () => ({ status: "rejected", code: "agent_gateway_unavailable" }),
  enqueueSidebarIntent: async () => undefined,
  runWithSidebarSettled: async (operation) => operation(),
  retrySidebarIntents: () => undefined,
  dispose: () => undefined
};

function resolveProductTourNavAnchor(path: AppRoutePath): string | undefined {
  if (path === "/memory") return PRODUCT_TOUR_MEMORY_NAV_ANCHOR;
  if (path === "/tools") return PRODUCT_TOUR_TOOLS_NAV_ANCHOR;
  return undefined;
}

/* Kept in state: the board's "continue task" needs it too, but not by importing across page modules */
export { shouldCreateNewAgentDraft };

/** Sidebar workspace highlight: only when a blank new-task draft targets a project. */
export function resolveSelectedSidebarProjectId(
  agent: Pick<AppState["agent"], "currentSessionKey" | "newChatRequestId" | "draftTargetsByScope">,
  currentPath: string
): string | null {
  if (currentPath !== "/main") return null;
  // Existing chats must not light up their workspace — only new-task project picks do.
  if (agent.currentSessionKey) return null;
  const draft = agent.draftTargetsByScope[agentChatScopeKey(null, agent.newChatRequestId)];
  return draft?.kind === "project" ? draft.projectId : null;
}

/**
 * Where a created project lands. A project not meant to be shared goes straight into its new session panel
 * (matching Codex: land and start typing); the path that tried to share returns to the board — the authorization
 * prompt after successful sharing, the sharing failure and the count limit all hang off the board.
 */
export function resolveCreatedProjectDestination(
  localProjectId: string,
  shareRequested: boolean
): { kind: "board" } | { kind: "newSession"; target: WebuiSessionTarget } {
  return shareRequested
    ? { kind: "board" }
    : { kind: "newSession", target: { kind: "project", projectId: localProjectId } };
}

export function AppFrame(props: AppFrameProps) {
  const { state, dispatch } = useAppState();
  const { clients } = useOptionalApiClients();
  const pluginUpdatesAvailable = usePluginUpdateAvailable(clients?.plugins, state.account.userId);
  const { t, language } = useTranslation();
  const update = useOptionalUpdateCoordinator();
  const { track } = useAnalytics();
  const runtimeBridge = useOptionalAgentRuntimeBridge();
  const taskStateCoordinator = runtimeBridge?.taskStateCoordinator
    ?? standaloneRenderTaskStateCoordinator;
  const ensureChatSubscription = runtimeBridge?.ensureChatSubscription;
  const taskBus = useTaskBus();
  const collabClient = useMemo(() => (clients ? createHttpCollabClient(clients.runtimeConfig) : null), [clients]);
  const collabSnapshot = useSyncExternalStore(subscribeCollabProjects, getCollabProjectsSnapshot, getCollabProjectsSnapshot);
  /**
   * Collaboration projects exist only in account mode: API Key mode is a pure local environment, where credentials
   * from a previous login do not count.
   */
  const collabEnabled = collabEnabledFor(state.bootstrap?.app.userMode);
  const collabLoadedForAccount = useRef<string | null>(null);
  /**
   * The latest UI state and "new task" entry point the second guide step needs: registered once and fetched when
   * used.
   */
  const frameStateRef = useRef(state);
  frameStateRef.current = state;
  const openNewAgentRef = useRef(openNewAgent);
  openNewAgentRef.current = openNewAgent;
  /**
   * The second guide step sends its own request (see `collab-demo-ask`): which task it hangs on and which task to
   * create when the first step was skipped are known only at the app root, so they are registered here. The task
   * input's send and the card's retry both use it.
   */
  useEffect(() => {
    const memmyAgent = clients?.memmyAgent;
    return registerDemoAskSurface({
      async openTask(chatId) {
        // Already on it, so do nothing: do not reload the scroll position and input box being viewed.
        if (frameStateRef.current.agent.currentChatId === chatId) return false;
        await openAgentTaskInChat({ memmyAgent, dispatch, task: { sessionKey: `websocket:${chatId}` } });
        return true;
      },
      openDraft(localProjectId) {
        openNewAgentRef.current({ kind: "project", projectId: localProjectId });
      },
      async createTask({ localProjectId, text }) {
        if (!memmyAgent) return null;
        const onlineProjectId = sharedProjectFor(getCollabProjectsSnapshot().projects, localProjectId)?.id ?? null;
        try {
          // The first message is that line and so is the task title: creating the task skips the model as well.
          const seeded = await memmyAgent.seedWebuiChat({ userText: text, projectId: localProjectId, title: text });
          ensureChatSubscription?.(seeded.chat_id);
          // The default for an ordinary new task: a task created in a shared project is shared with members.
          // The cloud list has to claim it, which is also how the guide can delete it when it ends.
          if (collabClient && onlineProjectId) {
            await collabClient.setTaskSharing(onlineProjectId, seeded.chat_id, true).catch(() => undefined);
          }
          taskStateCoordinator.refreshTaskState({
            expectedChatId: seeded.chat_id,
            reason: "new-chat",
            state: frameStateRef.current.agent
          });
          await openAgentTaskInChat({ memmyAgent, dispatch, task: { sessionKey: seeded.session_key } });
          return seeded.chat_id;
        } catch {
          return null;
        }
      }
    });
  }, [clients?.memmyAgent, collabClient, dispatch, taskStateCoordinator, ensureChatSubscription]);
  useEffect(() => {
    // Online projects need a signed-in account; loading once per account keeps the sidebar and the board in step.
    if (!collabClient || !collabEnabled || !state.account.userId) return;
    if (collabLoadedForAccount.current === state.account.userId) return;
    if (collabLoadedForAccount.current) clearCollabProjects();
    collabLoadedForAccount.current = state.account.userId;
    void loadCollabProjects(collabClient);
  }, [collabClient, collabEnabled, state.account.userId]);
  useEffect(() => {
    if (collabEnabled && (state.account.userId || !collabLoadedForAccount.current)) return;
    // Switching to API Key mode: cloud projects, members and the "shared" flag are all withdrawn, while local
    // projects and tasks are untouched.
    collabLoadedForAccount.current = null;
    clearCollabProjects();
  }, [collabEnabled, state.account.userId]);
  // An online project created before binding existed, whose local project went missing, or that the person just
  // joined (at once, or once their request was approved) gets one here so its row can hold tasks. A failed attempt
  // is not retried until the next launch.
  /** The project whose name is being edited in the sidebar row. */
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [projectRenameDraft, setProjectRenameDraft] = useState("");
  const collabBindAttempts = useRef<Set<string>>(new Set());
  /** A project joined from the join dialog: its board opens once its local project exists. */
  const openBoardWhenBound = useRef<string | null>(null);
  // Read the local project list through a ref: self-healing needs to find an existing project by directory, but must
  // not re-run on every sidebar repaint.
  const localProjectsRef = useRef(state.agent.projects);
  localProjectsRef.current = state.agent.projects;
  // Recompute only when local projects come and go: a cloud project bound to one that was removed has to reclaim a
  // project immediately.
  const localProjectIdsKey = state.agent.projects.map((project) => project.id).sort().join(",");
  useEffect(() => {
    if (!collabClient || !collabEnabled) return;
    // Only reconcile after the local list has been read once: otherwise the list is still missing at startup and
    // every cloud project looks like it lost its home.
    const loadedLocalIds = state.agent.projectRegistryLoaded
      ? localProjectsRef.current.map((project) => project.id)
      : null;
    const pending = projectsWithoutLocalProject(collabSnapshot.projects, loadedLocalIds);
    if (!pending.length) return;
    const activeLocalIds = new Set(localProjectsRef.current.map((project) => project.id));
    // A local project already taken by another online project: its tasks belong there, so it cannot be handed to this
    // orphan.
    const boundLocalIds = new Set(
      (collabSnapshot.projects ?? [])
        .map((project) => project.localProjectId)
        .filter((id): id is string => Boolean(id) && activeLocalIds.has(id as string))
    );
    void (async () => {
      for (const project of pending) {
        if (collabBindAttempts.current.has(project.id)) continue;
        collabBindAttempts.current.add(project.id);
        try {
          const directory = await collabClient.ensureWorkingDirectory(project.id, project.name);
          // This directory already has a local project, not taken by another online project, so use it.
          // Otherwise every open creates another project with the same name for the same directory, and cleanup
          // cannot tell them apart.
          const reusable = localProjectsRef.current.find((localProject) => (
            sameWorkspacePath(localProject.rootPath, directory.localDirectory)
            && !boundLocalIds.has(localProject.id)
          ));
          let localProjectId = reusable?.id;
          if (!localProjectId) {
            // A project bound to nothing used to run in a folder that may already hold this person's files; register
            // it as an
            // existing directory instead of requiring an empty one, or nothing could be restored once the folder has
            // content.
            const ontoExistingFolder = directory.chosen || Boolean(project.localProjectId);
            const outcome = await taskStateCoordinator.mutateProject({
              kind: "create",
              input: ontoExistingFolder
                ? { mode: "existing", path: directory.localDirectory, name: project.name, allowShared: true }
                : { mode: "blank", path: directory.localDirectory, name: project.name }
            });
            localProjectId = outcome.status === "committed" ? outcome.project?.id : undefined;
          }
          if (!localProjectId) continue;
          await collabClient.bindLocalProject(project.id, localProjectId);
          boundLocalIds.add(localProjectId);
          markCollabProjectBound(project.id, localProjectId);
          if (openBoardWhenBound.current === project.id) {
            openBoardWhenBound.current = null;
            openProjectBoard(localProjectId);
          }
        } catch {
          // The row still opens the board; tasks are the only thing missing.
        }
      }
    })();
  }, [collabClient, collabEnabled, collabSnapshot.projects, localProjectIdsKey, state.agent.projectRegistryLoaded, taskStateCoordinator]);

  // Coming back to the window picks up an approval that happened while Memmy was in the background.
  const collabRefreshedAt = useRef(0);
  const collabRecheckedAt = useRef(0);
  const refreshCollabProjects = useCallback((throttleMs: number) => {
    if (!collabClient || !collabEnabled || !state.account.userId) return;
    const now = Date.now();
    if (now - collabRefreshedAt.current < throttleMs) return;
    collabRefreshedAt.current = now;
    void loadCollabProjects(collabClient);
  }, [collabClient, collabEnabled, state.account.userId]);

  useEffect(() => {
    if (!collabClient || !collabEnabled || !state.account.userId) return;
    collabRefreshedAt.current = Date.now();
    const refresh = () => refreshCollabProjects(COLLAB_FOCUS_REFRESH_MS);
    // Also read immediately after returning from another app: the first look after coming back should be fresh.
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refreshCollabProjects(COLLAB_RECHECK_THROTTLE_MS);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [collabClient, collabEnabled, state.account.userId, refreshCollabProjects]);

  // While a join request is still pending, reread the same list so approval shows up without leaving the window.
  // The timer stops once the list is empty, so a person with no request pays nothing.
  const pendingApplicationCount = collabSnapshot.applications.length;
  useEffect(() => {
    if (!collabClient || !collabEnabled || !state.account.userId || pendingApplicationCount === 0) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void loadCollabProjects(collabClient);
    }, COLLAB_APPLICATION_POLL_MS);
    return () => window.clearInterval(timer);
  }, [collabClient, collabEnabled, pendingApplicationCount, state.account.userId]);

  /**
   * The "pending" row has no button and no menu: hovering it or clicking it refetches in the background. With no
   * change the UI does not move at all, and with a result the polling logic handles it, so no extra feedback is needed.
   */
  const recheckPendingApplication = useCallback((force = false) => {
    if (!collabClient || !collabEnabled || !state.account.userId) return;
    const now = Date.now();
    if (!force && now - collabRecheckedAt.current < COLLAB_RECHECK_THROTTLE_MS) return;
    collabRecheckedAt.current = now;
    void loadCollabProjects(collabClient);
  }, [collabClient, collabEnabled, state.account.userId]);

  // Show each review result once: on approval say the person has joined, on rejection explain that they can apply
  // again.
  // Use a one-off result card at the top center rather than the notification stack at top right, which is reserved
  // for things people must act on.
  const notifications = useOptionalNotificationCenter();
  const [collabResults, setCollabResults] = useState<CollabResult[]>([]);
  const dismissCollabResult = useCallback(() => {
    setCollabResults((current) => current.slice(1));
  }, []);
  const collabDecisions = collabSnapshot.decisions;
  const collabProjectIds = collabSnapshot.projects;
  /**
   * The guide state: wrapping up has to clean up tasks created during the guide, so knowing "in a demo or not" is not
   * enough.
   */
  const demoGuideState = useSyncExternalStore(subscribeDemoGuide, getDemoGuideState, getDemoGuideState);
  /**
   * Guide in progress: the demo is the star, so one-off notices such as "joined …" at the top must not steal the
   * scene.
   */
  const demoGuideActive = demoGuideState.status === "active";
  /**
   * Clean up tasks created in this project during the guide, once the guide ends.
   *
   * Clicking "continue task" once in the guide's demo segment creates a task in this project and shares it by
   * default; when the guide wraps up, that task should disappear. Which tasks to delete comes from session files on
   * disk
   * (`listProjectTasks` scans by `records.projectId`): the UI task list needs a refresh before the new task shows up,
   * and that moment of wrapping up usually precedes the refresh, so judging by the list would miss the newly created
   * one and the list is only a fallback. It runs as soon as the completion dialog appears (that screen no longer uses
   * the task), and once per demo.
   */
  const demoCleanupRef = useRef<{ cloudProjectId: string; localProjectId: string | null; pending: Promise<Set<string>> } | null>(null);
  /**
   * Demo projects already cleaned up: the state changes several more times after wrapping up, so one pass per
   * project.
   */
  const demoCleanedRef = useRef<Set<string>>(new Set());
  /**
   * Whether the guide actually ran this time (status has only active/complete/ended, which does not separate "not
   * started" from "already wrapped up").
   */
  const demoWasActiveRef = useRef(false);
  const agentTasksRef = useRef(state.agent.tasks);
  agentTasksRef.current = state.agent.tasks;
  const currentSessionKeyRef = useRef(state.agent.currentSessionKey);
  currentSessionKeyRef.current = state.agent.currentSessionKey;
  const currentChatIdRef = useRef(state.agent.currentChatId);
  currentChatIdRef.current = state.agent.currentChatId;
  const currentPathRef = useRef(state.navigation.currentPath);
  currentPathRef.current = state.navigation.currentPath;
  const demoCleanupProjectId = demoGuideState.localProjectId;
  const demoCleanupCloudId = demoGuideState.projectId;
  const demoCleanupStatus = demoGuideState.status;
  useEffect(() => {
    if (demoCleanupStatus === "active") {
      demoWasActiveRef.current = true;
      // The cloud id exists when the demo starts; the local id waits for the binding callback, so the snapshot is
      // recorded once, by cloud id.
      if (!demoCleanupCloudId || !collabClient) return;
      if (demoCleanupRef.current?.cloudProjectId === demoCleanupCloudId) {
        if (demoCleanupProjectId && demoCleanupRef.current.localProjectId !== demoCleanupProjectId) {
          demoCleanupRef.current = { ...demoCleanupRef.current, localProjectId: demoCleanupProjectId };
        }
        return;
      }
      demoCleanupRef.current = {
        cloudProjectId: demoCleanupCloudId,
        localProjectId: demoCleanupProjectId,
        pending: collabClient.listProjectTasks(demoCleanupCloudId)
          .then((tasks) => demoCleanupBaseline(tasks.map((task) => task.conversationId)))
          .catch(() => demoCleanupBaseline([]))
      };
      return;
    }
    // It runs as soon as the completion dialog appears: some people switch away without clicking "finish", and that
    // screen may never come back. The never-started empty state and "already wrapped up" look the same in status, so
    // "this round ran a demo" tells them apart.
    if (!demoWasActiveRef.current) return;
    const cloudProjectId = demoCleanupCloudId ?? demoCleanupRef.current?.cloudProjectId ?? null;
    const localProjectId = demoCleanupProjectId ?? demoCleanupRef.current?.localProjectId ?? null;
    if (!cloudProjectId) return;
    if (demoCleanedRef.current.has(cloudProjectId)) return;
    const memmyAgent = clients?.memmyAgent;
    if (!memmyAgent || !collabClient) return;
    demoCleanedRef.current.add(cloudProjectId);
    // Wait for it when the snapshot is the same project; otherwise (nothing captured this time) treat it as empty,
    // since the demo project was created in this round.
    const baseline = demoCleanupRef.current?.cloudProjectId === cloudProjectId
      ? demoCleanupRef.current.pending
      : Promise.resolve(demoCleanupBaseline([]));
    // Tasks of the same project that are not archived are handed to cleanup as well: this covers the case where the
    // disk cannot be read.
    const known = agentTasksRef.current
      .filter((task) => task.projectId === localProjectId && !task.archived)
      .map((task) => (task.sessionKey.startsWith("websocket:") ? task.sessionKey.slice("websocket:".length) : task.sessionKey));
    void (async () => {
      const snapshot = await baseline;
      const tasks = await collabClient.listProjectTasks(cloudProjectId).catch(() => null);
      const conversations = tasks?.map((task) => task.conversationId) ?? [];
      const targets = demoTasksToRemove(conversations, snapshot, known);
      if (!targets.length) return;
      const removed = await removeDemoTasks({
        conversationIds: targets,
        cloudProjectId,
        unshare: (projectId, conversationId) => collabClient.setTaskSharing(projectId, conversationId, false),
        deleteSession: (sessionKey) => memmyAgent.deleteSession(sessionKey)
      });
      if (!removed.length) return;
      const keys = removed.flatMap((conversationId) => [conversationId, demoSessionKey(conversationId)]);
      taskBus.removeTasksBySessionIds(keys);
      // The deleted one is the task currently open: switch to a new session instead of staying on a task that no
      // longer exists.
      // Switch only while on the conversation page: "finish" takes the person to the board first, and jumping back to
      // a conversation right after deleting would be jarring.
      const current = keys.includes(currentSessionKeyRef.current ?? "")
        || keys.includes(currentChatIdRef.current ?? "");
      if (current && currentPathRef.current === "/main") openNewAgent();
      refreshAgentTasks();
    })();
  }, [demoCleanupStatus, demoCleanupProjectId, demoCleanupCloudId, clients, collabClient, taskBus]);
  useEffect(() => {
    // This runs again when the demo ends because dependencies changed: results not yet shown are not lost.
    if (demoGuideActive) return;
    // The home shell kept mounted sees the same decision: only the displayed shell shows the notice once.
    if (props.ownsOverlays === false) return;
    if (collabDecisions.length === 0) return;
    const seen = readSeenDecisions();
    const announced = freshDecisionAnnouncements(collabDecisions, (collabProjectIds ?? []).map((project) => project.id), seen);
    if (announced.length === 0) return;
    writeSeenDecisions([...seen, ...announced.map(decisionKey)]);
    setCollabResults((current) => [
      ...current,
      ...announced.map((decision): CollabResult => decision.status === "approved"
        ? {
            tone: "success",
            title: t("collab.application.approved", { name: decision.projectName }),
            body: t("collab.application.approvedBody")
          }
        : {
            tone: "warning",
            title: t("collab.application.rejected", { name: decision.projectName }),
            body: t("collab.application.rejectedHint")
          })
    ]);
  }, [collabDecisions, collabProjectIds, demoGuideActive, props.ownsOverlays, t]);

  /**
   * A rename by the owner changes what every member reads. Their local project keeps the name on their own
   * computer, so it follows the cloud's name whenever the two differ and nobody is editing this row.
   */
  const renamedProjects = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!state.agent.projects.length) return;
    for (const shared of collabSnapshot.projects ?? []) {
      if (!shared.localProjectId) continue;
      if (renamedProjects.current.has(`${shared.id}:${shared.name}`)) continue;
      const local = state.agent.projects.find((project) => project.id === shared.localProjectId);
      if (!local || local.name === shared.name) continue;
      if (renamingProjectId === local.id) continue;
      renamedProjects.current.add(`${shared.id}:${shared.name}`);
      void updateProject(local.id, { name: shared.name });
    }
  }, [collabSnapshot.projects, state.agent.projects, renamingProjectId]);

  const [searchPaletteOpen, setSearchPaletteOpen] = useState(false);
  const [joinProjectOpen, setJoinProjectOpen] = useState(false);
  /**
   * Invite code carried by an invite link in the browser through memmy://invite/<code>: prefilled and previewed when
   * the dialog opens.
   */
  const [inviteLinkCode, setInviteLinkCode] = useState<string | null>(null);

  // An invite link in the browser launches the desktop app through memmy://invite/<code> (see invite-link in main);
  // the UI only hands the code to the join dialog. Subscribe first, then take the entries queued before launch, so
  // cold and warm starts share one path.
  useEffect(() => {
    if (typeof window === "undefined" || !window.memmy?.onInviteLink) return undefined;
    const unsubscribe = window.memmy.onInviteLink((code) => setInviteLinkCode(code));
    void window.memmy.takeInviteLinks?.()
      .then((codes) => {
        const [first] = codes;
        if (first) setInviteLinkCode(first);
      })
      .catch(() => undefined);
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!inviteLinkCode) return;
    if (!collabEnabled) {
      // Collaboration projects exist only in account mode: no dialog doomed to fail in API Key mode.
      showCollabNotice(t("collab.join.needAccount"));
      setInviteLinkCode(null);
      return;
    }
    // The dialog is mounted at the app root, but when the UI is on the welcome page it returns to the workspace
    // first, or closing the dialog leaves a blank screen.
    if (state.navigation.currentPath !== "/main" && state.navigation.currentPath !== "/collab") {
      dispatch(appActions.navigate("/main"));
    }
    setJoinProjectOpen(true);
  }, [inviteLinkCode, collabEnabled]);
  /** The online project the person is about to leave, while the confirmation is open. */
  const [leaveOnlineProjectId, setLeaveOnlineProjectId] = useState<string | null>(null);
  const [leavingOnlineProject, setLeavingOnlineProject] = useState(false);
  // Opening and closing the create dialog both live in the store: the home shell stays mounted after browsing, so two
  // app shells may exist on the board,
  // and separate state would produce "closed it, switched back to home, and the dialog is back".
  const createProjectOpen = collabSnapshot.createOpen;
  // The demo entry point: the dialog has not created a project yet and the guide pauses here, with the scrim lighting
  // only "create project".
  useEffect(() => {
    if (!createProjectOpen || !collabSnapshot.createDemo) return;
    startDemoGuideBeforeProject({ force: isDesktopPromptPreview("collabLaunch") });
  }, [createProjectOpen, collabSnapshot.createDemo]);
  // The guide was left on the create dialog (so this machine no longer demos automatically): the dialog returns to an
  // ordinary create.
  useEffect(() => {
    if (demoGuideActive || !readDemoGuideDone()) return;
    clearCreateProjectDemo();
  }, [demoGuideActive]);
  const [taskListMenuAnchor, setTaskListMenuAnchor] = useState<SidebarMenuAnchor | null>(null);
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [taskContextMenu, setTaskContextMenu] = useState<TaskContextMenuState | null>(null);
  const [projectContextMenu, setProjectContextMenu] = useState<ProjectContextMenuState | null>(null);
  const [inlineRename, setInlineRename] = useState<SidebarInlineRename | null>(null);
  const [inlineRenameDraft, setInlineRenameDraft] = useState("");
  const [removeProjectId, setRemoveProjectId] = useState<string | null>(null);
  /** Message for a failed removal: written back into that confirm dialog, which stays open. */
  const [removeProjectError, setRemoveProjectError] = useState<string | null>(null);
  /** The shared project awaiting delete confirmation. */
  const [deleteOnlineProjectId, setDeleteOnlineProjectId] = useState<string | null>(null);
  const [deletingOnlineProject, setDeletingOnlineProject] = useState(false);
  /** Messages for failed stop-sharing / leave-project, likewise written back into their own confirm dialogs. */
  const [unshareProjectError, setUnshareProjectError] = useState<string | null>(null);
  const [leaveProjectError, setLeaveProjectError] = useState<string | null>(null);
  const [archiveProjectId, setArchiveProjectId] = useState<string | null>(null);
  const [projectMutationId, setProjectMutationId] = useState<string | null>(null);
  const [archiveConfirmSessionKey, setArchiveConfirmSessionKey] = useState<string | null>(null);
  const [deleteConfirmTask, setDeleteConfirmTask] = useState<AgentTaskView | null>(null);
  const { deferredGuidanceStep } = useGuidanceProgress();
  const guidanceWorkspaceReady = state.navigation.windowVisible !== false && isWorkspacePromptSurfaceReady({
    startupStatus: state.startup.status,
    currentPath: state.navigation.currentPath,
  }) && isWorkspacePromptSessionReady({
    userMode: state.bootstrap?.app.userMode,
    accountUserId: state.account.userId,
    byokConfigured: Boolean(state.modelConfig?.catalog?.modelAssignments.byok.agent.candidates.length),
    guidanceDone: true,
  });
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const windowsChrome = isWindowsDesktopPlatform();
  const [accountMenu, setAccountMenu] = useState<{ left: number; bottom: number } | null>(null);
  const [creditRefreshedAt, setCreditRefreshedAt] = useState<Date | null>(null);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const taskScrollRef = useRef<HTMLDivElement | null>(null);
  const [taskScrollFade, setTaskScrollFade] = useState(false);
  const sidebarResize = useCodexResizableSidebar("memmy.appFrame.sidebarWidth.codex.v3");
  const hasRequestedAgentData = useRef(false);
  const lastNotifiedCompletionAt = useRef<number | null>(null);
  const previousCanonicalSessionKeysRef = useRef<Set<string> | null>(null);
  const accountSummary = resolveSidebarAccountSummary(state, {
    brandName: t("brand.name"),
    byokLabel: t("welcome.byok.title"),
    accountFallback: t("appFrame.accountFallback"),
    accountMetaFallback: t("appFrame.accountMetaFallback"),
    unsetName: t("appFrame.unsetName"),
    unsetMeta: t("appFrame.unsetMeta")
  });
  const creditAccountMenu = state.bootstrap?.app.userMode === "account";
  const creditAccount = useCreditAccount();
  const creditDemo = useCreditDemo(creditAccountMenu && !creditAccount.live);
  const creditPool = creditAccountMenu && !creditAccount.live ? describeCreditPool(creditDemo.demo, creditDemo.now) : null;
  const creditQuota = creditAccount.live
    ? { plan: creditAccount.summary?.plan.code.toLowerCase(), balance: creditAccount.summary?.account.spendable }
    : creditPool ? { plan: creditPool.plan, balance: creditPool.totalRemaining } : null;
  const profileMeta = creditQuota?.plan
    ? (t(creditQuota.plan === "pro" ? "plan.pro.name" : "plan.free.name"))
    : accountSummary.meta;
  const accountNameLine = truncateAccountDisplayText(accountSummary.name, SIDEBAR_PROFILE_NAME_MAX_VISUAL_WIDTH);
  const accountMetaLine = truncateAccountDisplayText(profileMeta, SIDEBAR_PROFILE_META_MAX_VISUAL_WIDTH);
  const sidebarUpdateAction = resolveSidebarUpdateAction(update, t);
  const visibleTasks = state.agent.tasks;
  const projectTree = useMemo(
    () => deriveSidebarPlacement(visibleTasks, state.agent.projects),
    [state.agent.projects, visibleTasks]
  );
  const showingStandaloneArchived = state.agent.sidebarState.view.show_archived;
  const showingProjectArchived = state.agent.sidebarState.view.show_project_archived;
  const showingArchived = showingProjectArchived || showingStandaloneArchived;
  const visibleProjectTree = useMemo(
    () => deriveVisibleSidebarPlacement(projectTree, {
      projectTasks: showingArchived,
      standaloneTasks: showingArchived
    }),
    [projectTree, showingArchived]
  );
  const highlightedSessionKey = state.navigation.currentPath === "/main" ? state.agent.currentSessionKey : null;
  // Sharing is a property of a project, not a second kind of project: one set decides the row's cloud badge.
  const sharedLocalProjectIds = useMemo(() => new Set(
    (collabSnapshot.projects ?? [])
      .map((project) => project.localProjectId)
      .filter((id): id is string => Boolean(id))
  ), [collabSnapshot.projects]);

  /** The project whose board is open, named by its local project id. */
  const boardProjectId = state.navigation.currentPath === "/collab" ? collabSnapshot.selectedId : null;

  const selectedSidebarProjectId = resolveSelectedSidebarProjectId(state.agent, state.navigation.currentPath);

  const removeProject = state.agent.projects.find((project) => project.id === removeProjectId) ?? null;
  const archiveProject = state.agent.projects.find((project) => project.id === archiveProjectId) ?? null;
  const removeProjectTaskCount = removeProject
    ? state.agent.sessions.filter((session) => session.projectId === removeProject.id).length
    : 0;
  const archiveProjectTaskCount = archiveProject
    ? countProjectTasksToArchive(state.agent.tasks, archiveProject.id)
    : 0;

  useEffect(() => {
    const el = taskScrollRef.current;
    if (!el) return;
    const check = () => {
      const canScrollMore = el.scrollHeight - el.scrollTop - el.clientHeight > 1;
      setTaskScrollFade(canScrollMore);
    };
    check();
    el.addEventListener("scroll", check, { passive: true });
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => {
      el.removeEventListener("scroll", check);
      observer.disconnect();
    };
  }, [visibleTasks]);

  useEffect(() => {
    const openSearchPalette = (event: globalThis.KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k" || event.shiftKey || event.altKey) {
        return;
      }
      const target = event.target;
      if (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable='true']")) {
        return;
      }
      event.preventDefault();
      setSearchPaletteOpen(true);
    };

    document.addEventListener("keydown", openSearchPalette);
    return () => document.removeEventListener("keydown", openSearchPalette);
  }, []);

  useEffect(() => {
    const openConnectionSettings = () => dispatch(appActions.navigate("/settings"));
    window.addEventListener(SETTINGS_BROWSER_EXTENSION_EVENT, openConnectionSettings);
    window.addEventListener(SETTINGS_EXCEL_CONNECTION_EVENT, openConnectionSettings);
    return () => {
      window.removeEventListener(SETTINGS_BROWSER_EXTENSION_EVENT, openConnectionSettings);
      window.removeEventListener(SETTINGS_EXCEL_CONNECTION_EVENT, openConnectionSettings);
    };
  }, [dispatch]);

  useEffect(() => {
    const current = new Set(state.agent.sessions.map((session) => session.key));
    const previous = previousCanonicalSessionKeysRef.current;
    if (previous) {
      const removed = [...previous].filter((sessionKey) => !current.has(sessionKey));
      if (removed.length && clients?.memmyAgent) {
        taskBus.removeTasksBySessionIds(removed.flatMap((sessionKey) => [
          sessionKey,
          clients.memmyAgent!.sessionKeyToChatId(sessionKey)
        ]));
      }
    }
    previousCanonicalSessionKeysRef.current = current;
  }, [clients?.memmyAgent, state.agent.sessions, taskBus]);

  useEffect(() => {
    if (!clients?.memmyAgent || hasRequestedAgentData.current) {
      return;
    }

    hasRequestedAgentData.current = true;
    void refreshAgentTasks();
  }, [clients]);

  useEffect(() => {
    const completion = state.agent.lastTaskCompletion;
    if (!completion || lastNotifiedCompletionAt.current === completion.at) {
      return;
    }
    lastNotifiedCompletionAt.current = completion.at;

    if (typeof window === "undefined" || typeof document === "undefined" || !window.memmy?.notifyTaskDone) {
      return;
    }

    const plan = decideTaskDoneNotification({
      enabled: state.bootstrap?.app?.taskDoneNotificationEnabled ?? true,
      soundEnabled: state.bootstrap?.app?.notificationSoundEnabled ?? true,
      windowFocused: document.hasFocus()
    });
    if (!plan) {
      return;
    }

    const completedTitle = state.agent.tasks.find((task) => task.chatId === completion.chatId)?.title?.trim();
    const body = completedTitle
      ? t("notification.taskDone.bodyNamed", { title: completedTitle })
      : t("notification.taskDone.body");
    void window.memmy.notifyTaskDone({
      title: t("notification.taskDone.title"),
      body,
      silent: plan.silent
    }).catch(() => undefined);
  }, [state.agent.lastTaskCompletion, state.agent.tasks, state.bootstrap, t]);

  useEffect(() => {
    if (
      typeof document === "undefined"
      || (!taskListMenuAnchor && !taskContextMenu && !projectContextMenu && !archiveConfirmSessionKey && !accountMenu)
    ) {
      return;
    }

    const closeMenus = () => {
      setTaskListMenuAnchor(null);
      setSortMenuOpen(false);
      setTaskContextMenu(null);
      setProjectContextMenu(null);
      setArchiveConfirmSessionKey(null);
      setAccountMenu(null);
    };
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        closeMenus();
        return;
      }
      // Portal menus live under document.body; ignore presses inside them so item
      // onClick can run (a blanket document click would unmount first).
      // Inline archive confirm lives in the task row (not a portal); pointerdown
      // must not clear archiveConfirmSessionKey before its click handler runs.
      if (
        target.closest(".app-frame-sidebar-menu")
        || target.closest("[data-account-menu-trigger]")
        || target.closest(".app-frame-task-row--confirming")
      ) {
        return;
      }
      closeMenus();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeMenus();
      }
    };

    document.addEventListener("pointerdown", closeOnOutsidePointerDown);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointerDown);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [accountMenu, archiveConfirmSessionKey, projectContextMenu, taskContextMenu, taskListMenuAnchor]);

  function refreshAgentTasks(): void {
    taskStateCoordinator.refreshTaskState({ reason: "manual" });
  }

  function openNewAgent(target?: WebuiSessionTarget) {
    props.onNewTask?.();
    const nextDraftRequestId = shouldCreateNewAgentDraft(state.agent)
      ? state.agent.newChatRequestId + 1
      : state.agent.newChatRequestId;
    const draftScopeKey = agentChatScopeKey(null, nextDraftRequestId);
    clearFocusedAgentTarget(
      typeof window === "undefined" ? undefined : window.sessionStorage,
      typeof window === "undefined" ? undefined : window.location,
      typeof window === "undefined" ? undefined : window.history
    );
    if (shouldCreateNewAgentDraft(state.agent)) {
      dispatch(agentActions.newChatRequested());
    } else if (!state.agent.blankDraftActive) {
      dispatch(agentActions.blankDraftReopened());
    }
    if (target || !(draftScopeKey in state.agent.draftTargetsByScope)) {
      dispatch(agentActions.draftTargetUpdated(draftScopeKey, target ?? { kind: "standalone" }));
    }
    dispatch(appActions.navigate("/main"));
  }

  function openSidebarRoute(path: AppRoutePath) {
    if (path === "/main") {
      openNewAgent({ kind: "standalone" });
    } else {
      dispatch(appActions.navigate(path));
    }
  }

  function openSettingsFromSidebar() {
    if (props.settingsNav || state.navigation.currentPath === "/settings") {
      dispatch(appActions.navigate(resolveSettingsExitRoute(state.navigation.history)));
      return;
    }

    dispatch(appActions.navigate("/settings"));
    handleFirstSidebarInteraction();
  }

  function toggleCreditAccountMenu(trigger: HTMLElement) {
    setAccountMenu((current) => {
      if (current) {
        return null;
      }
      const rect = trigger.getBoundingClientRect();
      const width = 248;
      return {
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        bottom: Math.max(8, window.innerHeight - rect.top + 8)
      };
    });
  }

  function openCreditBalance() {
    setAccountMenu(null);
    writeSettingsTabHash("tokens");
    dispatch(appActions.navigate("/settings"));
  }

  function openCreditPlans() {
    setAccountMenu(null);
    dispatch(appActions.navigate("/plans"));
  }

  function openSettingsFromAccountMenu() {
    setAccountMenu(null);
    writeSettingsTabHash("account");
    if (state.navigation.currentPath !== "/settings") {
      dispatch(appActions.navigate("/settings"));
    }
  }

  async function confirmAccountLogout() {
    if (logoutBusy) {
      return;
    }
    setLogoutBusy(true);
    try {
      await (clients?.account.logout() ?? Promise.resolve({ ok: true as const }));
      clearCollabProjects();
      track({ name: "account_logout", params: { page_path: state.navigation.currentPath }, consentTier: "basic" });
      const { finalizeAccountLogout } = await import("./settings-page.js");
      const nextUserMode = await finalizeAccountLogout({
        modelConfig: state.modelConfig,
        configClient: clients?.config,
        dispatch
      });
      if (nextUserMode === "unset") {
        dispatch(appActions.navigate("/welcome"));
      }
      setLogoutConfirmOpen(false);
    } catch (error) {
      console.warn("logout account failed", error);
    } finally {
      setLogoutBusy(false);
    }
  }

  function handleFirstSidebarInteraction() {
    if (!guidanceWorkspaceReady || readGuidanceCompleted(typeof window === "undefined" ? undefined : window.localStorage)) {
      return;
    }
    if (deferredGuidanceStep !== "armed") {
      return;
    }
    const storage = typeof window === "undefined" ? undefined : window.sessionStorage;
    const firstStep = state.bootstrap?.app.userMode !== "byok" && state.bootstrap?.onboarding.improvementProgram === "unset" ? "improvement" : "product_tour";
    if (firstStep === "product_tour") {
      const includeLogs = productTourIncludesLogs(state.bootstrap?.onboarding.scanPermission);
      clearProductTourStep(storage);
      writeMemorySubPage(storage, productTourStartMemorySubPage(includeLogs));
      dispatch(appActions.navigate(productTourStartRoute(includeLogs)));
    }
    writeDeferredGuidanceStep(storage, firstStep);
  }

  function chooseDeferredImprovementProgram(accepted: boolean) {
    const onboardingPatch = { improvementProgram: accepted ? "accepted" : "declined" } as const;
    const privacyPatch = { allowMemoryImprovementUpload: accepted };
    const storage = typeof window === "undefined" ? undefined : window.sessionStorage;
    const includeLogs = productTourIncludesLogs(state.bootstrap?.onboarding.scanPermission);

    clearProductTourStep(storage);
    writeMemorySubPage(storage, productTourStartMemorySubPage(includeLogs));
    writeDeferredGuidanceStep(storage, "product_tour");
    dispatch(appActions.navigate(productTourStartRoute(includeLogs)));
    dispatch(appActions.onboardingUpdated(onboardingPatch));
    dispatch(appActions.privacyUpdated(privacyPatch));
    track(buildOnboardingStepCompletedEvent({
      step: "improvement_program",
      choice: accepted ? "accepted" : "declined",
      scanPermission: state.bootstrap?.onboarding.scanPermission
    }));

    void clients?.config
      .setImprovementProgram(accepted)
      .then((response) => {
        dispatch(appActions.onboardingUpdated(response.onboarding));
        dispatch(appActions.privacyUpdated(response.privacy));
        dispatch(appActions.tokenUsageUpdated(response.tokenUsage));
        if (!accepted) {
          return;
        }

        const { planName, totalTokens, usedTokens, remainingTokens } = response.tokenUsage;
        track({
          name: "token_usage_snapshot",
          params: {
            plan_name: planName,
            total_tokens: totalTokens,
            used_tokens: usedTokens,
            remaining_tokens: remainingTokens,
            usage_pct: totalTokens > 0 ? Math.round((usedTokens / totalTokens) * 100) : 0
          },
          consentTier: "basic"
        });
      })
      .catch((error) => {
        console.warn("set deferred improvement program failed", error);
      });
  }

  async function openAgentTask(task: AgentTaskView) {
    handleFirstSidebarInteraction();
    track({ name: "task_opened", params: { page_path: state.navigation.currentPath }, consentTier: "basic" });
    await openAgentTaskInChat({ memmyAgent: clients?.memmyAgent, dispatch, task });
  }

  async function saveSidebarStateForTask(task: AgentTaskView, patch: SidebarTaskPatch) {
    await enqueueSidebarIntent({
      id: nextAgentSidebarMutationId(),
      kind: "task-patch",
      sessionKey: task.sessionKey,
      patch: {
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.pinned === undefined ? {} : { pinned: patch.pinned }),
        ...(patch.archived === undefined ? {} : { archived: patch.archived }),
        ...(patch.tags === undefined ? {} : { tags: patch.tags })
      }
    });
  }

  async function saveSidebarView(patch: {
    sort?: typeof state.agent.sidebarState.view.sort;
    showArchived?: boolean;
    showProjectArchived?: boolean;
    showPreviews?: boolean;
  }) {
    await enqueueSidebarIntent({
      id: nextAgentSidebarMutationId(),
      kind: "view-patch",
      patch: {
        ...(patch.sort ? { sort: patch.sort } : {}),
        ...(patch.showArchived == null ? {} : { show_archived: patch.showArchived }),
        ...(patch.showProjectArchived == null ? {} : { show_project_archived: patch.showProjectArchived }),
        ...(patch.showPreviews == null ? {} : { show_previews: patch.showPreviews })
      }
    });
  }

  async function enqueueSidebarIntent(intent: SidebarIntent): Promise<void> {
    try {
      await taskStateCoordinator.enqueueSidebarIntent(intent);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (!(error instanceof Error) || error.message !== "sidebar_sync_pending") return;
      dispatch(agentActions.operationFailed("sidebar", createAgentOperationError({
        source: "sidebar",
        message: "sidebar_sync_pending"
      })));
    }
  }

  function toggleSidebarGroup(key: string) {
    void enqueueSidebarIntent({
      id: nextAgentSidebarMutationId(),
      kind: "set-collapsed",
      groupKey: key,
      collapsed: !state.agent.sidebarState.collapsed_groups[key]
    });
  }

  function expandSidebarGroups(keys: string[]) {
    for (const key of keys) {
      if (!state.agent.sidebarState.collapsed_groups[key]) continue;
      void enqueueSidebarIntent({
        id: nextAgentSidebarMutationId(),
        kind: "set-collapsed",
        groupKey: key,
        collapsed: false
      });
    }
  }

  function expandTaskAncestors(task: AgentTaskView) {
    expandSidebarGroups(resolveTaskAncestorGroupKeys(task, state.agent.projects, showingArchived));
  }

  /**
   * When a blank draft lands in a project the sidebar has to show it: expand the collapsed group and the project
   * node.
   */
  function expandProjectInSidebar(projectId: string) {
    const project = state.agent.projects.find((candidate) => candidate.id === projectId);
    expandSidebarGroups([project?.pinned && !showingArchived ? "pinned" : "projects", `project:${projectId}`]);
  }

  /** Opens a project's board. The board is the project, so this is one click on the row's name. */
  function openProjectBoard(projectId: string) {
    setProjectContextMenu(null);
    handleFirstSidebarInteraction();
    selectCollabProject(projectId);
    dispatch(appActions.navigate("/collab"));
  }

  /**
   * Turns sharing off: the cloud record is deleted and the project stays on this computer with its sessions.
   * Members lose what they could read there; nothing local is touched.
   */
  async function unshareProject(projectId: string) {
    if (!projectId || deletingOnlineProject) return;
    setUnshareProjectError(null);
    // Without a cloud client sharing cannot be stopped: the reason is written back into the dialog instead of
    // returning silently.
    if (!collabClient) {
      setUnshareProjectError(projectOperationErrorText("agent_gateway_unavailable"));
      return;
    }
    setDeletingOnlineProject(true);
    try {
      try {
        await collabClient.deleteProject(projectId);
      } catch (error) {
        // Already gone from the cloud: the state the person asked for already holds, so drop the local row too.
        if (!(error instanceof ApiRequestError && error.status === 404)) throw error;
      }
      removeCollabProject(projectId);
      setDeleteOnlineProjectId(null);
      await loadCollabProjects(collabClient);
      void refreshAgentTasks();
    } catch (error) {
      // The dialog stays open: the person already confirmed once, and the failure reason sits right below, where it
      // can be read and acted on.
      setUnshareProjectError(projectOperationErrorText(error));
    } finally {
      setDeletingOnlineProject(false);
    }
  }

  /**
   * Leaves a project someone else owns. The local project stays with this person's tasks, as after the owner stops
   * sharing; sessions already shared stay in the project for the others.
   */
  async function leaveOnlineProject(projectId: string) {
    if (!projectId || leavingOnlineProject) return;
    setLeaveProjectError(null);
    if (!collabClient) {
      setLeaveProjectError(projectOperationErrorText("agent_gateway_unavailable"));
      return;
    }
    setLeavingOnlineProject(true);
    try {
      try {
        await collabClient.leaveProject(projectId);
      } catch (error) {
        // No longer in it: what the person asked for already holds.
        if (!(error instanceof ApiRequestError && error.status === 404)) throw error;
      }
      removeCollabProject(projectId);
      setLeaveOnlineProjectId(null);
      await loadCollabProjects(collabClient);
    } catch (error) {
      setLeaveProjectError(projectOperationErrorText(error));
    } finally {
      setLeavingOnlineProject(false);
    }
  }

  function joinProject() {
    handleFirstSidebarInteraction();
    setJoinProjectOpen(true);
  }

  /**
   * Opens the new-project dialog over the current page. Creating must not first switch the window to a board:
   * the background the person sees would change before they have decided anything.
   *
   * The sidebar's first create also goes through the guide: all four rules are checked in the store (collaboration
   * available, no online project owned, `demoEligible` from the cloud, no other demo running). Sharing defaults on
   * only for the demo; an ordinary create keeps it off.
   */
  function newProject() {
    handleFirstSidebarInteraction();
    // When the first create goes through the guide, the dialog defaults to sharing on (same as path A); an ordinary
    // create keeps it off.
    // Existing guides with pending steps (data improvement plan, product tour, nickname) skip the demo:
    // the demo member cannot share the screen with those dialogs, so it waits until they are done and starts from the
    // card.
    if (deferredGuidanceStep == null && shouldDemoOnNewProject({ collabEnabled, demoGuideActive: isDemoGuideActive() })) {
      requestCreateProject({ share: true, demo: true });
      return;
    }
    requestCreateProject();
  }

  async function updateProject(
    projectId: string,
    update: { name: string } | { pinned: boolean }
  ): Promise<boolean> {
    if (!clients?.memmyAgent || projectMutationId) return false;
    const operationId = `project-update-${crypto.randomUUID()}`;
    setProjectMutationId(operationId);
    try {
      const result = await taskStateCoordinator.mutateProject({
        kind: "update",
        projectId,
        update
      });
      if (result.status !== "committed") {
        showProjectOperationError(result.status === "rejected" ? result.code : "network_unavailable");
        return false;
      }
      return true;
    } catch (error) {
      showProjectOperationError(error);
      void refreshAgentTasks();
      return false;
    } finally {
      setProjectMutationId((current) => current === operationId ? null : current);
    }
  }

  async function revealProject(projectId: string) {
    if (!clients?.memmyAgent || projectMutationId) return;
    const operationId = `project-reveal-${crypto.randomUUID()}`;
    setProjectMutationId(operationId);
    try {
      await clients.memmyAgent.revealProject(projectId, { timeoutMs: 15_000 });
    } catch (error) {
      showProjectOperationError(error);
    } finally {
      setProjectMutationId((current) => current === operationId ? null : current);
    }
  }

  async function archiveProjectTasks(projectId: string) {
    const keys = state.agent.tasks
      .filter((task) => task.projectId === projectId && !task.archived)
      .map((task) => task.sessionKey);
    if (!keys.length) return;
    await enqueueSidebarIntent({
      id: nextAgentSidebarMutationId(),
      kind: "batch-archive",
      sessionKeys: keys
    });
    setArchiveProjectId(null);
  }

  function markProjectTasksRead(projectId: string) {
    const keys = state.agent.tasks
      .filter((task) => task.projectId === projectId)
      .map((task) => task.chatId);
    dispatch(agentActions.tasksMarkedRead(keys));
  }

  function workspaceProjectIds(): string[] {
    return Array.from(new Set([
      ...visibleProjectTree.projects.map((node) => node.project.id),
      ...visibleProjectTree.pinnedProjects.map((node) => node.project.id)
    ]));
  }

  function setAllWorkspaceProjectsCollapsed(collapsed: boolean) {
    for (const projectId of workspaceProjectIds()) {
      const groupKey = `project:${projectId}`;
      if (Boolean(state.agent.sidebarState.collapsed_groups[groupKey]) === collapsed) {
        continue;
      }
      void enqueueSidebarIntent({
        id: nextAgentSidebarMutationId(),
        kind: "set-collapsed",
        groupKey,
        collapsed
      });
    }
  }

  function markAllTasksRead() {
    const keys = state.agent.tasks.map((task) => task.chatId);
    if (!keys.length) {
      return;
    }
    dispatch(agentActions.tasksMarkedRead(keys));
  }

  async function confirmRemoveProject() {
    const projectId = removeProjectId;
    if (!projectId || projectMutationId) return;
    setRemoveProjectError(null);
    // When deletion fails the reason is written back into this dialog, which stays open and shows no separate notice:
    // the person already confirmed once,
    // and closing the dialog to say it elsewhere would make them guess what happened.
    if (!clients?.memmyAgent) {
      setRemoveProjectError(projectOperationErrorText("agent_gateway_unavailable"));
      return;
    }
    // The menu normally withholds this entry for shared projects; the fallback is that the list only turns "shared"
    // while the menu is open (just shared elsewhere, re-read).
    // Deleting then leaves a cloud project pointing at nothing, and it can never come back.
    if (sharedLocalProjectIds.has(projectId)) {
      setRemoveProjectError(projectOperationErrorText("project_shared"));
      return;
    }
    const operationId = `project-delete-${crypto.randomUUID()}`;
    setProjectMutationId(operationId);
    // A leftover binding of this account is cleared by re-reading the cloud list once, so the removal is retried a
    // single time instead of telling the person to stop sharing something the sidebar does not show.
    let repairedStaleBinding = false;
    try {
      while (true) {
        const result = await taskStateCoordinator.mutateProject({
          kind: "delete",
          projectId
        });
        if (result.status === "rejected" && result.code === "project_shared_stale" && !repairedStaleBinding && collabClient) {
          repairedStaleBinding = true;
          await loadCollabProjects(collabClient).catch(() => undefined);
          continue;
        }
        if (result.status !== "committed") {
          setRemoveProjectError(projectOperationErrorText(
            result.status === "rejected" ? result.code : "network_unavailable",
            result.status === "rejected" ? result.data : undefined
          ));
          return;
        }
        taskBus.removeTasksBySessionIds(result.deletedSessionKeys.flatMap((key) => [
          key,
          clients.memmyAgent.sessionKeyToChatId(key)
        ]));
        setRemoveProjectId(null);
        // Nothing can be said on the board after deleting the last project: skip the empty state and go straight to a
        // new session page.
        if (state.agent.projects.every((project) => project.id === projectId) && currentPathRef.current === "/collab") {
          dispatch(appActions.navigate("/main"));
        }
        return;
      }
    } catch (error) {
      setRemoveProjectError(projectOperationErrorText(error));
      void refreshAgentTasks();
    } finally {
      setProjectMutationId((current) => current === operationId ? null : current);
    }
  }

  /**
   * Copy for failed project actions. Operations without a confirm dialog (rename, pin, reveal in folder, archive) go
   * here, since they apply in place and have nowhere to show a message. The three with a confirm dialog do not use
   * this; their reason is written back into the dialog (see below).
   */
  function projectOperationErrorText(error: unknown, data?: MemmyAgentRequestErrorData): string {
    const code = typeof error === "string"
      ? error
      : error instanceof MemmyAgentRequestError
        ? error.code
        : null;
    if (code === "project_shared_elsewhere" || code === "project_shared_stale") {
      const named = projectSharedElsewhereMessage(data?.sharedProject, t);
      if (named) return named;
    }
    return t(projectOperationErrorMessageKey(code));
  }

  function showProjectOperationError(error: unknown) {
    // Emit in one place only: the global notice. It used to also dispatch to a sidebar slot, which renders only above
    // the home input box, so one failure produced two identical notices (and none inside the board).
    notifications?.notify({
      variant: "warning",
      title: projectOperationErrorText(error)
    });
  }

  function openProjectMenu(event: MouseEvent, projectId: string, onlineProjectId?: string) {
    event.preventDefault();
    event.stopPropagation();
    setTaskListMenuAnchor(null);
    setSortMenuOpen(false);
    setTaskContextMenu(null);
    cancelInlineRename();
    const target = event.currentTarget;
    const fromActionButton = event.type === "click"
      && target instanceof HTMLElement
      && target.classList.contains("task-icon-button");
    if (fromActionButton) {
      const buttonRect = target.getBoundingClientRect();
      setProjectContextMenu({
        projectId,
        ...(onlineProjectId ? { onlineProjectId } : {}),
        placement: {
          kind: "anchor",
          // Left edge lines up with the … button.
          anchor: {
            left: buttonRect.left,
            right: buttonRect.right,
            bottom: buttonRect.bottom
          }
        }
      });
      return;
    }
    setProjectContextMenu({
      projectId,
      ...(onlineProjectId ? { onlineProjectId } : {}),
      placement: { kind: "point", x: event.clientX, y: event.clientY }
    });
  }

  function beginTaskRename(task: AgentTaskView) {
    if (task.archived) {
      return;
    }
    setTaskListMenuAnchor(null);
    setTaskContextMenu(null);
    setProjectContextMenu(null);
    setArchiveConfirmSessionKey(null);
    setInlineRename({ sessionKey: task.sessionKey, original: task.title });
    setInlineRenameDraft(task.title);
  }

  function beginProjectRename(project: MemmyAgentProject) {
    setProjectContextMenu(null);
    setTaskContextMenu(null);
    setTaskListMenuAnchor(null);
    cancelInlineRename();
    setRenamingProjectId(project.id);
    setProjectRenameDraft(project.name);
  }

  function cancelProjectRename() {
    setRenamingProjectId(null);
    setProjectRenameDraft("");
  }

  function commitProjectRename() {
    const projectId = renamingProjectId;
    const next = projectRenameDraft.trim();
    const project = state.agent.projects.find((item) => item.id === projectId);
    cancelProjectRename();
    if (!project || !next || next === project.name) return;
    // A shared project's name is what every member reads, so the cloud is renamed first; the local record follows.
    const shared = sharedProjectFor(collabSnapshot.projects, project.id);
    if (shared) {
      void renameSharedProject(shared, project, next);
      return;
    }
    void updateProject(project.id, { name: next });
  }

  async function renameSharedProject(
    shared: { id: string },
    project: MemmyAgentProject,
    name: string
  ) {
    if (!collabClient) return;
    try {
      const renamed = await collabClient.renameProject(shared.id, name);
      replaceCollabProject(renamed);
      // The board and the sidebar read the local record, so it takes the same name the cloud now holds.
      await updateProject(project.id, { name });
    } catch (error) {
      showProjectOperationError(error);
    }
  }

  function cancelInlineRename() {
    setInlineRename(null);
    setInlineRenameDraft("");
  }

  function commitInlineRename() {
    const target = inlineRename;
    const nextValue = inlineRenameDraft.trim();
    if (!target) {
      return;
    }
    if (!nextValue || nextValue === target.original) {
      cancelInlineRename();
      return;
    }
    cancelInlineRename();
    const task = state.agent.tasks.find((item) => item.sessionKey === target.sessionKey);
    if (task) {
      void renameTask(task, nextValue);
    }
  }

  async function renameTask(task: AgentTaskView, nextTitle: string) {
    if (!clients?.memmyAgent) {
      return;
    }
    const trimmedTitle = nextTitle.trim();
    try {
      track({ name: "task_renamed", params: { page_path: state.navigation.currentPath }, consentTier: "basic" });
      await clients.memmyAgent.renameSession(task.sessionKey, trimmedTitle);
      await saveSidebarStateForTask(task, { title: null });
      await refreshAgentTasks();
    } catch (error) {
      dispatch(agentActions.operationFailed("sidebar", createAgentOperationError({
        source: "sidebar",
        message: error instanceof Error ? error.message : String(error)
      })));
    }
  }

  function pinTask(task: AgentTaskView, pinned: boolean) {
    setArchiveConfirmSessionKey(null);
    track({ name: "task_pinned", params: { page_path: state.navigation.currentPath, pinned }, consentTier: "basic" });
    void saveSidebarStateForTask(task, { pinned });
  }

  function requestArchiveTask(task: AgentTaskView) {
    setTaskContextMenu(null);
    setArchiveConfirmSessionKey(task.sessionKey);
  }

  function cancelArchiveConfirm() {
    setArchiveConfirmSessionKey(null);
  }

  function archiveTask(task: AgentTaskView) {
    setArchiveConfirmSessionKey(null);
    track({ name: "task_archived", params: { page_path: state.navigation.currentPath }, consentTier: "basic" });
    void saveSidebarStateForTask(task, { archived: true });
  }

  function unarchiveTask(task: AgentTaskView) {
    setArchiveConfirmSessionKey(null);
    void saveSidebarStateForTask(task, { archived: false });
  }

  function toggleTaskListMenu(anchor: SidebarMenuAnchor) {
    setTaskContextMenu(null);
    setProjectContextMenu(null);
    setArchiveConfirmSessionKey(null);
    setTaskListMenuAnchor((value) => (value ? null : anchor));
    setSortMenuOpen(false);
  }

  function openTaskContextMenu(event: MouseEvent, task: AgentTaskView) {
    event.preventDefault();
    setTaskListMenuAnchor(null);
    setSortMenuOpen(false);
    setArchiveConfirmSessionKey(null);
    cancelInlineRename();
    setTaskContextMenu({ task, x: event.clientX, y: event.clientY });
  }

  function requestDeleteArchivedTask(task: AgentTaskView) {
    if (!task.archived || !clients?.memmyAgent) {
      return;
    }

    setTaskContextMenu(null);
    setArchiveConfirmSessionKey(null);
    setDeleteConfirmTask(task);
  }

  async function confirmDeleteArchivedTask() {
    const task = deleteConfirmTask;
    setDeleteConfirmTask(null);
    if (!task?.archived || !clients?.memmyAgent) {
      return;
    }

    const deletingCurrentTask =
      task.sessionKey === state.agent.currentSessionKey
      || task.chatId === state.agent.currentChatId;

    try {
      track({ name: "task_deleted", params: { page_path: state.navigation.currentPath }, consentTier: "basic" });
      await clients.memmyAgent.deleteSession(task.sessionKey);
      taskBus.removeTasksBySessionIds([task.chatId, task.sessionKey]);
      if (deletingCurrentTask) {
        openNewAgent();
      }
      await refreshAgentTasks();
    } catch (error) {
      dispatch(agentActions.operationFailed("sidebar", createAgentOperationError({
        source: "sidebar",
        message: error instanceof Error ? error.message : String(error)
      })));
    }
  }

  const sidebarStyle = sidebarHidden
    ? { ...sidebarResize.sidebarStyle, width: 0, minWidth: 0, maxWidth: 0, flexBasis: 0 }
    : sidebarResize.sidebarStyle;

  const topBarInset = props.topBarInset ?? props.topBarBorder;

  return (
    <div className={`sidebar-shell flex h-screen bg-canvas-oat${sidebarHidden ? " sidebar-shell--hidden" : ""}${windowsChrome ? " sidebar-shell--windows-titlebar" : ""}`}>
      {windowsChrome ? (
        <WindowsTitlebar
          sidebarHidden={sidebarHidden}
          onToggleSidebar={() => setSidebarHidden((hidden) => !hidden)}
        />
      ) : null}
      <div className={windowsChrome ? "sidebar-shell__body" : "sidebar-shell__passthrough"}>
      <aside
        aria-hidden={sidebarHidden ? true : undefined}
        inert={sidebarHidden ? true : undefined}
        className="app-frame-sidebar flex flex-col"
        style={sidebarStyle}
      >
        {!windowsChrome && (
        <div className="sidebar-window-toolbar">
          <button
            type="button"
            className="sidebar-toolbar-button"
            aria-label={t("appFrame.hideSidebar")}
            title={t("appFrame.hideSidebar")}
            onClick={() => setSidebarHidden(true)}
          >
            <PanelLeft size={20} />
          </button>
        </div>
        )}

        {props.settingsNav ? (
          <>
            <div className="memory-page-return-row">
              <button
                type="button"
                aria-label={t("settings.leave")}
                title={t("settings.leave")}
                onClick={openSettingsFromSidebar}
                className="memory-page-back-button"
              >
                <ArrowLeft size={16} />
                <span>{t("settings.leave")}</span>
              </button>
            </div>
            <div className="app-frame-settings-nav flex-1 min-h-0 pb-4 overflow-y-auto" aria-label={t("settings.title")}>
              <nav className="space-y-1" aria-label={t("settings.title")}>
                {settingsNavItemsForMode(state.bootstrap?.app.userMode).map((item) => {
                  const active = props.settingsNav?.activeTab === item.id;
                  const icon = item.id === "account"
                    ? <User size={16} />
                    : item.id === "model"
                      ? <BrainCircuit size={16} />
                      : item.id === "tokens"
                        ? <BarChart3 size={16} />
                        : item.id === "preferences"
                          ? <Wand2 size={16} />
                          : item.id === "computer-use"
                            ? <MousePointer2 size={16} />
                          : <Info size={16} />;
                  return (
                    <div key={item.id}>
                      <button
                        type="button"
                        id={`settings-tab-${item.id}`}
                        aria-current={active ? "page" : undefined}
                        className={`app-frame-nav-button relative flex items-center gap-2.5 px-3 py-2 transition-all cursor-pointer ${
                          active
                            ? "app-frame-nav-button--active"
                            : "text-text-ink/75 hover:bg-canvas-oat/60 hover:text-text-ink/85"
                        }`}
                        onClick={() => props.settingsNav?.onSelectTab(item.id)}
                      >
                        <span className="shrink-0">{icon}</span>
                        <span className="flex-1 text-left">{t(item.id === "tokens" && state.bootstrap?.app.userMode === "account" ? "credits.balance.title" : item.labelKey)}</span>
                      </button>
                      {item.id === "computer-use" ? (
                        <button
                          type="button"
                          className="app-frame-nav-button relative flex items-center gap-2.5 px-3 py-2 transition-all cursor-pointer text-text-ink/75 hover:bg-canvas-oat/60 hover:text-text-ink/85"
                          onClick={() => openSidebarRoute("/memory")}
                        >
                          <span className="shrink-0"><BrainCircuit size={16} /></span>
                          <span className="flex-1 text-left">{t("nav.memory")}</span>
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </nav>
            </div>
          </>
        ) : (
        <nav className="space-y-0.5">
          {navItems.map((item) => {
            const key = item.path ?? item.action ?? "unknown";
            const active = item.action === "record" ? props.recordingActive === true : item.path
              ? state.navigation.currentPath === item.path && (item.path !== "/main"
                || (!state.agent.currentSessionKey && !props.recordingActive))
              : false;

            const label = item.path
              ? t(routeTable[item.path].navKey as Parameters<typeof t>[0])
              : t(item.labelKey as Parameters<typeof t>[0]);

            function handleClick() {
              handleFirstSidebarInteraction();
              if (item.action === "search") {
                setSearchPaletteOpen(true);
              } else if (item.action === "record") {
                dispatch(appActions.requestRecordingOpen());
              } else if (item.path) {
                openSidebarRoute(item.path);
              }
            }

            const navButton = (
              <button
                type="button"
                data-tour-anchor={item.path ? resolveProductTourNavAnchor(item.path) : undefined}
                onClick={handleClick}
                className={`app-frame-nav-button relative flex items-center gap-2 transition-all cursor-pointer ${
                  active
                    ? "app-frame-nav-button--active"
                    : "text-text-ink/75 hover:bg-canvas-oat/60 hover:text-text-ink/85"
                }`}
              >
                <span className="shrink-0">{item.icon}</span>
                <span className="flex-1 text-left">{label}</span>
                {item.path === "/tools" && pluginUpdatesAvailable ? <PluginUpdateDot /> : null}
              </button>
            );

            if (item.action === "record") {
              const status = state.navigation.recordingStatus;
              const showRecordingView = shouldShowRecordingView(status, props.recordingActive === true, props.recordingViewed === true);
              return <div key={key} className={`app-frame-recording-nav${status === "recording" || status === "paused" ? " app-frame-recording-nav--recording" : ""}`}>
                {navButton}
                {status === "transcribing" ? <span className="app-frame-recording-nav__post-status" role="status">
                  {t("recording.page.transcribingShort")}
                </span> : null}
                {showRecordingView ? <button type="button"
                  className="app-frame-recording-nav__post-status app-frame-recording-nav__post-status--view"
                  onClick={() => {
                    handleFirstSidebarInteraction();
                    dispatch(appActions.requestRecordingOpen());
                  }}>{t("recording.page.view")}</button> : null}
                {status !== "transcribing" && !showRecordingView ? <span className="app-frame-recording-nav__controls">
                  {status === "recording" || status === "paused" ? <span className="app-frame-recording-nav__signal"
                    role="status" aria-label={t(status === "paused" ? "plugin.ui.audio.paused" : "plugin.ui.audio.recording")}
                  ><SidebarRecordingWave live={status === "recording"} /></span>
                    : <button type="button" className="app-frame-recording-nav__control app-frame-recording-nav__control--record"
                      aria-label={t("plugin.ui.audio.start")}
                      disabled={status === "starting"}
                      onClick={() => {
                        handleFirstSidebarInteraction();
                        dispatch(appActions.requestRecordingControl());
                      }}><SidebarRecordingWave />
                      <span>{t("recording.page.startShort")}</span>
                    </button>}
                  {status === "recording" || status === "paused" ? <button type="button" className="app-frame-recording-nav__control"
                    aria-label={t(status === "paused" ? "plugin.ui.audio.resume" : "plugin.ui.audio.pause")}
                    onClick={() => {
                      handleFirstSidebarInteraction();
                      dispatch(appActions.requestRecordingControl());
                    }}>{status === "paused" ? <Play size={16} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                      : <span className="app-frame-recording-pause-glyph" aria-hidden="true"><span /><span /></span>}</button> : null}
                  {status === "recording" || status === "paused" ? <button type="button"
                    className="app-frame-recording-nav__control app-frame-recording-nav__control--stop" aria-label={t("plugin.ui.audio.stop")}
                    onClick={() => {
                      handleFirstSidebarInteraction();
                      dispatch(appActions.requestRecordingFinish());
                    }}>
                    <span className="app-frame-recording-stop-glyph" aria-hidden="true" />
                  </button> : null}
                </span> : null}
              </div>;
            }
            return <div key={key}>{navButton}</div>;
          })}
        </nav>
        )}

        {props.settingsNav ? null : (
        <div ref={taskScrollRef} className={`app-frame-task-scroll flex-1 overflow-y-auto${taskScrollFade ? " app-frame-task-scroll--faded" : ""}`}>
          <div className="app-frame-task-list">
            <div className="app-frame-task-list-header">
              <span className="app-frame-task-list-header__title">{t("appFrame.taskList.title")}</span>
              <div className="app-frame-task-list-header__actions">
                <button
                  type="button"
                  aria-label={t("appFrame.search")}
                  title={t("appFrame.search")}
                  onClick={() => setSearchPaletteOpen(true)}
                  className="app-frame-task-section-action"
                >
                  <Search size={14} />
                </button>
                <button
                  type="button"
                  aria-label={t("appFrame.taskList.actions")}
                  title={t("appFrame.taskList.actions")}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleTaskListMenu(sidebarMenuAnchorFromRect(event.currentTarget.getBoundingClientRect()));
                  }}
                  className={`app-frame-task-section-action${showingArchived ? " is-active" : ""}`}
                >
                  <ListFilter size={14} />
                </button>
                {taskListMenuAnchor ? (
                  <TaskListActionsMenu
                    anchor={taskListMenuAnchor}
                    showPreviews={state.agent.sidebarState.view.show_previews}
                    showArchived={showingArchived}
                    sort={state.agent.sidebarState.view.sort}
                    sortMenuOpen={sortMenuOpen}
                    onTogglePreviews={() => {
                      setTaskListMenuAnchor(null);
                      void saveSidebarView({ showPreviews: !state.agent.sidebarState.view.show_previews });
                    }}
                    onToggleSortMenu={() => setSortMenuOpen((value) => !value)}
                    onSelectSort={(sort) => {
                      setTaskListMenuAnchor(null);
                      setSortMenuOpen(false);
                      void saveSidebarView({ sort });
                    }}
                    onMarkAllRead={() => {
                      setTaskListMenuAnchor(null);
                      markAllTasksRead();
                    }}
                    onRefresh={() => {
                      setTaskListMenuAnchor(null);
                      void refreshAgentTasks();
                    }}
                    onToggleArchived={() => {
                      setTaskListMenuAnchor(null);
                      void saveSidebarView({ showProjectArchived: !showingArchived, showArchived: !showingArchived });
                    }}
                    onCollapseAll={() => {
                      setTaskListMenuAnchor(null);
                      setAllWorkspaceProjectsCollapsed(true);
                    }}
                    onExpandAll={() => {
                      setTaskListMenuAnchor(null);
                      setAllWorkspaceProjectsCollapsed(false);
                    }}
                  />
                ) : null}
              </div>
            </div>
            <div className="app-frame-task-list__body space-y-4">
            {visibleProjectTree.pinnedTasks.length > 0 || visibleProjectTree.pinnedProjects.length > 0 ? (
              <ProjectTreeSection
                title={t("common.pin")}
                groupKey="pinned"
                collapsedGroups={state.agent.sidebarState.collapsed_groups}
                projects={visibleProjectTree.pinnedProjects}
                tasks={visibleProjectTree.pinnedTasks}
                currentSessionKey={highlightedSessionKey}
                selectedProjectId={selectedSidebarProjectId}
                openBoardProjectId={boardProjectId}
                onOpenProjectBoard={openProjectBoard}
                renamingProjectId={renamingProjectId}
                projectRenameDraft={projectRenameDraft}
                onProjectRenameDraftChange={setProjectRenameDraft}
                onProjectRenameCommit={commitProjectRename}
                onProjectRenameCancel={cancelProjectRename}
                showPreviews={state.agent.sidebarState.view.show_previews}
                projectRegistryState={state.agent.projectRegistryState}
                onToggleGroup={toggleSidebarGroup}
                onToggleProject={toggleSidebarGroup}
                onOpenTask={openAgentTask}
                onRenameTask={beginTaskRename}
                renamingSessionKey={inlineRename?.sessionKey ?? null}
                renameDraft={inlineRenameDraft}
                onRenameDraftChange={setInlineRenameDraft}
                onCommitRename={commitInlineRename}
                onCancelRename={cancelInlineRename}
                onTaskContextMenu={openTaskContextMenu}
                onPinTask={pinTask}
                archiveConfirmSessionKey={archiveConfirmSessionKey}
                onRequestArchiveTask={requestArchiveTask}
                onConfirmArchiveTask={archiveTask}
                onCancelArchiveConfirm={cancelArchiveConfirm}
                onUnarchiveTask={unarchiveTask}
                onDeleteArchivedTask={requestDeleteArchivedTask}
                onProjectContextMenu={openProjectMenu}
                onNewProjectTask={(projectId) => openNewAgent({ kind: "project", projectId })}
              />
            ) : null}

            <ProjectTreeSection
              title={t("appFrame.projects")}
              showingArchived={showingArchived}
              groupKey="projects"
              collapsedGroups={state.agent.sidebarState.collapsed_groups}
              projects={visibleProjectTree.projects}
              applications={collabSnapshot.applications}
              onRecheckPendingApplication={recheckPendingApplication}
              openBoardProjectId={boardProjectId}
              onOpenProjectBoard={openProjectBoard}
              renamingProjectId={renamingProjectId}
              projectRenameDraft={projectRenameDraft}
              onProjectRenameDraftChange={setProjectRenameDraft}
              onProjectRenameCommit={commitProjectRename}
              onProjectRenameCancel={cancelProjectRename}
              tasks={[]}
              currentSessionKey={highlightedSessionKey}
              selectedProjectId={selectedSidebarProjectId}
              showPreviews={state.agent.sidebarState.view.show_previews}
              projectRegistryState={state.agent.projectRegistryState}
              emptyText={state.agent.projectRegistryState === "corrupt"
                ? t("appFrame.project.registryUnavailable")
                : t("appFrame.project.empty")}
              onToggleGroup={toggleSidebarGroup}
              onToggleProject={toggleSidebarGroup}
              onOpenTask={openAgentTask}
              onRenameTask={beginTaskRename}
              renamingSessionKey={inlineRename?.sessionKey ?? null}
              renameDraft={inlineRenameDraft}
              onRenameDraftChange={setInlineRenameDraft}
              onCommitRename={commitInlineRename}
              onCancelRename={cancelInlineRename}
              onTaskContextMenu={openTaskContextMenu}
              onPinTask={pinTask}
              archiveConfirmSessionKey={archiveConfirmSessionKey}
              onRequestArchiveTask={requestArchiveTask}
              onConfirmArchiveTask={archiveTask}
              onCancelArchiveConfirm={cancelArchiveConfirm}
              onUnarchiveTask={unarchiveTask}
              onDeleteArchivedTask={requestDeleteArchivedTask}
              onProjectContextMenu={openProjectMenu}
              onNewProjectTask={(projectId) => openNewAgent({ kind: "project", projectId })}
              headerLeadingAction={(
                <div className="flex items-center">
                  <button
                    type="button"
                    className="app-frame-workspace-add"
                    aria-label={t("appFrame.project.new")}
                    title={t("appFrame.project.new")}
                    disabled={state.agent.projectRegistryState === "corrupt" || projectMutationId != null}
                    onClick={(event) => {
                      event.stopPropagation();
                      setTaskListMenuAnchor(null);
                      setSortMenuOpen(false);
                      newProject();
                    }}
                  >
                    <FolderPlus size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </div>
              )}
            />

            <ProjectTreeSection
              title={t("appFrame.tasks")}
              showingArchived={showingArchived}
              groupKey="standalone"
              collapsedGroups={state.agent.sidebarState.collapsed_groups}
              projects={[]}
              tasks={visibleProjectTree.standaloneTasks}
              currentSessionKey={highlightedSessionKey}
              selectedProjectId={selectedSidebarProjectId}
              showPreviews={state.agent.sidebarState.view.show_previews}
              projectRegistryState={state.agent.projectRegistryState}
              emptyText={state.agent.isLoadingSessions
                ? t("appFrame.taskList.loading")
                : t(showingArchived ? "appFrame.taskList.emptyArchived" as MessageKey : "appFrame.taskList.empty")}
              onToggleGroup={toggleSidebarGroup}
              onToggleProject={toggleSidebarGroup}
              onOpenTask={openAgentTask}
              onRenameTask={beginTaskRename}
              renamingSessionKey={inlineRename?.sessionKey ?? null}
              renameDraft={inlineRenameDraft}
              onRenameDraftChange={setInlineRenameDraft}
              onCommitRename={commitInlineRename}
              onCancelRename={cancelInlineRename}
              onTaskContextMenu={openTaskContextMenu}
              onPinTask={pinTask}
              archiveConfirmSessionKey={archiveConfirmSessionKey}
              onRequestArchiveTask={requestArchiveTask}
              onConfirmArchiveTask={archiveTask}
              onCancelArchiveConfirm={cancelArchiveConfirm}
              onUnarchiveTask={unarchiveTask}
              onDeleteArchivedTask={requestDeleteArchivedTask}
              onProjectContextMenu={openProjectMenu}
              onNewProjectTask={(projectId) => openNewAgent({ kind: "project", projectId })}
              headerAction={(
                <div className="app-frame-task-section-header__actions-inner">
                  <button
                    type="button"
                    className="app-frame-task-section-action"
                    aria-label={t("appFrame.task.newStandalone")}
                    title={t("appFrame.task.newStandalone")}
                    onClick={(event) => {
                      event.stopPropagation();
                      openNewAgent({ kind: "standalone" });
                    }}
                  >
                    <Plus size={14} />
                  </button>
                </div>
              )}
            />
            </div>
          </div>
          {taskContextMenu && (
            <TaskContextMenu
              menu={taskContextMenu}
              onRename={beginTaskRename}
              onPinTask={pinTask}
              onArchiveTask={requestArchiveTask}
              onUnarchiveTask={unarchiveTask}
              onDeleteArchivedTask={requestDeleteArchivedTask}
              onClose={() => setTaskContextMenu(null)}
            />
          )}
          {projectContextMenu ? (
            <ProjectContextMenu
              menu={projectContextMenu}
              project={state.agent.projects.find((project) => project.id === projectContextMenu.projectId) ?? null}
              sharedProjectId={sharedProjectFor(collabSnapshot.projects, projectContextMenu.projectId)?.id ?? null}
              sharedRole={sharedProjectFor(collabSnapshot.projects, projectContextMenu.projectId)?.role ?? null}
              onLeaveProject={(onlineProjectId) => {
                setProjectContextMenu(null);
                setLeaveOnlineProjectId(onlineProjectId);
              }}
              // Removing a local project that is still shared leaves the cloud record with no home; stop sharing
              // first, then remove.
              // After an account switch nobody appears to have shared it (the cloud list belongs to the current
              // account), and that case is caught by the backend scanning all bindings.
              canRemove={!sharedLocalProjectIds.has(projectContextMenu.projectId)}
              // A shared project's name belongs to its owner; a local one is always this person's.
              canRename={(() => {
                const shared = sharedProjectFor(collabSnapshot.projects, projectContextMenu.projectId);
                return !shared || shared.role === "owner";
              })()}
              onRename={(project) => beginProjectRename(project)}
              onUnshareProject={(onlineProjectId) => {
                setProjectContextMenu(null);
                setDeleteOnlineProjectId(onlineProjectId);
              }}
              archiveTaskCount={countProjectTasksToArchive(state.agent.tasks, projectContextMenu.projectId)}
              onClose={() => setProjectContextMenu(null)}
              onPin={(project) => {
                setProjectContextMenu(null);
                void updateProject(project.id, { pinned: !project.pinned });
              }}
              onReveal={(project) => {
                setProjectContextMenu(null);
                void revealProject(project.id);
              }}
              onMarkRead={(project) => {
                setProjectContextMenu(null);
                markProjectTasksRead(project.id);
              }}
              onArchive={(project) => {
                setProjectContextMenu(null);
                setArchiveProjectId(project.id);
              }}
              onRemove={(project) => {
                setProjectContextMenu(null);
                setRemoveProjectId(project.id);
              }}
            />
          ) : null}
        </div>
        )}

        {props.settingsNav ? null : (
          <div className="app-frame-sidebar-footer-anchor">
            {props.sidebarFooterPopover && !accountMenu ? (
              <div className="app-frame-sidebar-footer-popover">{props.sidebarFooterPopover}</div>
            ) : null}
            {sidebarUpdateAction ? (
          <div className="app-frame-sidebar-footer app-frame-sidebar-footer--compound">
            <button
              type="button"
              data-account-menu-trigger={creditAccountMenu ? "true" : undefined}
              onClick={(event) => {
                if (creditAccountMenu) {
                  toggleCreditAccountMenu(event.currentTarget);
                  return;
                }
                openSettingsFromSidebar();
              }}
              title={creditAccountMenu ? accountSummary.name : t("settings.title")}
              aria-label={creditAccountMenu ? accountSummary.name : t("settings.title")}
              aria-expanded={creditAccountMenu ? accountMenu != null : undefined}
              aria-haspopup={creditAccountMenu ? "menu" : undefined}
              className="app-frame-sidebar-footer--button app-frame-sidebar-footer-account"
            >
              <span className="flex w-full min-w-0 items-center gap-2.5 px-2 py-1.5">
                <span className="app-frame-profile-avatar rounded-full bg-action-sky/15 flex items-center justify-center shrink-0" aria-hidden="true">
                  <User size={13} className="text-action-sky" />
                </span>
                <span className="app-frame-profile-text flex-1 min-w-0">
                  <SidebarProfileTextLine
                    className="app-frame-profile-name text-text-ink/70 truncate"
                    fullText={accountSummary.name}
                    line={accountNameLine}
                  />
                  <SidebarProfileTextLine
                    className="app-frame-profile-meta text-text-ink/45 truncate"
                    fullText={profileMeta}
                    line={accountMetaLine}
                  />
                </span>
              </span>
            </button>
            <button
              type="button"
              className={`app-frame-sidebar-update-button app-frame-sidebar-update-button--${sidebarUpdateAction.kind}`}
              aria-label={sidebarUpdateAction.ariaLabel}
              title={sidebarUpdateAction.title}
              disabled={sidebarUpdateAction.disabled}
              aria-live="polite"
              onClick={(event) => {
                event.stopPropagation();
                void update?.requestInlineAction();
              }}
            >
              {renderSidebarUpdateActionIcon(sidebarUpdateAction)}
              <span className="app-frame-sidebar-update-button__label">{sidebarUpdateAction.label}</span>
            </button>
            <button
              type="button"
              onClick={openSettingsFromSidebar}
              title={t("settings.title")}
              aria-label={t("settings.title")}
              className={`app-frame-profile-settings app-frame-profile-settings-button shrink-0 inline-flex items-center justify-center transition-colors ${
                state.navigation.currentPath === "/settings"
                  ? "app-frame-profile-settings--active text-action-sky"
                  : "text-text-ink/45"
              }`}
            >
              <Settings2 size={14} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            data-account-menu-trigger={creditAccountMenu ? "true" : undefined}
            onClick={(event) => {
              if (creditAccountMenu) {
                toggleCreditAccountMenu(event.currentTarget);
                return;
              }
              openSettingsFromSidebar();
            }}
            title={creditAccountMenu ? accountSummary.name : t("settings.title")}
            aria-label={creditAccountMenu ? accountSummary.name : t("settings.title")}
            aria-expanded={creditAccountMenu ? accountMenu != null : undefined}
            aria-haspopup={creditAccountMenu ? "menu" : undefined}
            className="app-frame-sidebar-footer app-frame-sidebar-footer--button"
          >
            <span className="flex w-full items-center gap-2.5 px-2 py-1.5">
              <span className="app-frame-profile-avatar rounded-full bg-action-sky/15 flex items-center justify-center shrink-0" aria-hidden="true">
                <User size={13} className="text-action-sky" />
              </span>
              <span className="app-frame-profile-text flex-1 min-w-0">
                <SidebarProfileTextLine
                  className="app-frame-profile-name text-text-ink/70 truncate"
                  fullText={accountSummary.name}
                  line={accountNameLine}
                />
                <SidebarProfileTextLine
                  className="app-frame-profile-meta text-text-ink/45 truncate"
                  fullText={profileMeta}
                  line={accountMetaLine}
                />
              </span>
              <span
                className={`app-frame-profile-settings shrink-0 inline-flex items-center justify-center transition-colors ${
                  state.navigation.currentPath === "/settings"
                    ? "app-frame-profile-settings--active text-action-sky"
                    : "text-text-ink/45"
                }`}
                aria-hidden="true"
              >
                <Settings2 size={14} />
              </span>
            </span>
          </button>
            )}
          </div>
        )}
      </aside>

      {sidebarHidden && !windowsChrome && (
        <button
          type="button"
          className="sidebar-restore-button"
          aria-label={t("appFrame.showSidebar")}
          title={t("appFrame.showSidebar")}
          onClick={() => setSidebarHidden(false)}
        >
          <PanelLeftCollapsed size={20} />
        </button>
      )}

      <SidebarResizeHandle
        label={t("appFrame.resizeSidebar")}
        width={sidebarResize.width}
        minWidth={sidebarResize.minWidth}
        maxWidth={sidebarResize.maxWidth}
        isResizing={sidebarResize.isResizing}
        isDisabled={sidebarHidden}
        onResizeStart={sidebarResize.beginResize}
        onResizeBy={sidebarResize.resizeBy}
      />

      <main className={`app-frame-main relative min-w-0 flex-1 overflow-hidden flex flex-col bg-content-bg${sidebarHidden ? " app-frame-main--sidebar-hidden" : ""}${props.windowsTitlebarSafe ? " app-frame-main--windows-titlebar-safe" : ""}`} aria-label={props.title}>
        {props.reserveTopBar !== false && (
          props.topBarClassName || props.topBarStyle ? (
            <header
              className={`app-frame-content-topbar${props.topBarBorder ? " app-frame-content-topbar--bordered" : ""}${props.topBarClassName ? ` ${props.topBarClassName}` : ""}`}
              style={props.topBarStyle}
            >
              <div className="app-frame-content-topbar__start">{props.topBar}</div>
              <div className="app-frame-content-topbar__center">
                <MemoryTokenBudgetBanner onOpenSettings={() => {
                  writeSettingsMemoryBudgetFocus();
                  dispatch(appActions.navigate("/settings"));
                }} />
              </div>
              <div className="app-frame-content-topbar__end">{props.topBarEnd}</div>
            </header>
          ) : (
            <AppContentTopbar
              bordered={props.topBarBorder}
              start={props.topBar}
              end={props.topBarEnd}
              onOpenMemoryBudgetSettings={() => {
                writeSettingsMemoryBudgetFocus();
                dispatch(appActions.navigate("/settings"));
              }}
            />
          )
        )}
        <div
          data-tour-anchor={PRODUCT_TOUR_CHAT_CONTENT_ANCHOR}
          className={`min-h-0 min-w-0 h-full flex-1 overflow-hidden${
            sidebarHidden && !props.topBarBorder ? " app-frame-content-body--sidebar-hidden" : ""
          }`}
          style={topBarInset ? { paddingTop: `calc(var(--codex-toolbar-height) + var(--app-frame-topbar-offset, 0px) + ${props.topBarInsetOffsetPx ?? 0}px)` } : undefined}
        >
          {props.children}
        </div>
        {props.sidePanel}
      </main>
      </div>
      {accountMenu && creditQuota && typeof document !== "undefined" ? createPortal(
        <div
          className="app-frame-sidebar-menu app-frame-sidebar-menu--account"
          style={{ left: accountMenu.left, bottom: accountMenu.bottom }}
          role="menu"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="app-frame-sidebar-menu__account">
            <span className="app-frame-sidebar-menu__account-avatar" aria-hidden="true"><User size={13} /></span>
            <div className="app-frame-sidebar-menu__account-name">{accountSummary.name}</div>
          </div>
          <div className="app-frame-sidebar-menu__quota">
            <div className="app-frame-sidebar-menu__quota-panel">
              <button type="button" className="app-frame-sidebar-menu__quota-figures" role="menuitem" onClick={openCreditBalance}>
                <span>
                  <span>{t("credits.menu.plan")}</span>
                  <strong>{creditQuota.plan ? t(creditQuota.plan === "pro" ? "plan.pro.name" : "plan.free.name") : "—"}</strong>
                </span>
                <span>
                  <span>{t("credits.balance.title")}</span>
                  <strong
                    className={creditAccount.live && !creditAccount.summary ? "app-frame-sidebar-menu__quota-unavailable" : undefined}
                    role={creditAccount.live && !creditAccount.summary ? creditAccount.error && !creditAccount.loading ? "alert" : "status" : undefined}
                    title={creditAccount.live && !creditAccount.summary && creditAccount.error ? t(creditAccount.error === "auth" ? "credits.live.auth" : "credits.live.error") : undefined}
                  >
                    {creditAccount.live && !creditAccount.summary
                      ? t(creditAccount.loading ? "credits.live.loadingShort" : creditAccount.error === "auth" ? "credits.live.authShort" : "credits.live.errorShort")
                      : typeof creditQuota.balance === "string" ? formatCreditAmount(creditQuota.balance, language) : creditQuota.balance?.toLocaleString(language === "en-US" ? "en-US" : "zh-CN", {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2
                    }) ?? "—"}
                  </strong>
                </span>
              </button>
              <button
                type="button"
                className={`app-frame-sidebar-menu__quota-refresh${creditAccount.live && !creditAccount.summary && creditAccount.error ? " app-frame-sidebar-menu__quota-refresh--retry" : ""}`}
                role="menuitem"
                aria-label={t(creditAccount.live && !creditAccount.summary && creditAccount.error ? "credits.balance.retry" : "credits.balance.refresh")}
                title={creditAccount.live && !creditAccount.summary && creditAccount.error ? t("credits.balance.retry") : creditRefreshedAt ? t("credits.refreshed", { time: creditRefreshedAt.toLocaleTimeString(language) }) : t("credits.balance.refresh")}
                disabled={creditAccount.live && creditAccount.loading}
                onClick={() => { if (creditAccount.live) creditAccount.reload(); else { creditDemo.reload(); setCreditRefreshedAt(new Date()); } }}
              >
                <RefreshCw size={13} className={creditAccount.live && creditAccount.loading ? "app-frame-sidebar-menu__quota-refresh-icon--loading" : undefined} aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="app-frame-sidebar-menu__divider" />
          {(
            <button type="button" className="app-frame-sidebar-menu__item app-frame-sidebar-menu__quota-upgrade" role="menuitem" onClick={openCreditPlans}>
              <span className="app-frame-sidebar-menu__item-icon"><ArrowUpRight size={13} /></span>
              <span className="app-frame-sidebar-menu__item-label">{t(creditQuota.plan === "pro" ? "credits.balance.managePlan" : "credits.balance.upgrade")}</span>
            </button>
          )}
          <button type="button" className="app-frame-sidebar-menu__item" role="menuitem" onClick={openSettingsFromAccountMenu}>
            <span className="app-frame-sidebar-menu__item-icon"><Settings2 size={13} /></span>
            <span className="app-frame-sidebar-menu__item-label">{t("settings.title")}</span>
          </button>
          <div className="app-frame-sidebar-menu__divider" />
          <button
            type="button"
            className="app-frame-sidebar-menu__item"
            role="menuitem"
            onClick={() => {
              setAccountMenu(null);
              setLogoutConfirmOpen(true);
            }}
          >
            <span className="app-frame-sidebar-menu__item-icon"><LogOut size={13} /></span>
            <span className="app-frame-sidebar-menu__item-label">{t("settings.logout")}</span>
          </button>
        </div>,
        document.body
      ) : null}
      <ConfirmDialog
        open={logoutConfirmOpen}
        title={t("settings.account.logoutTitle")}
        message={t("settings.account.logoutDesc")}
        cancelLabel={t("dialog.cancel")}
        closeLabel={t("common.close")}
        confirmLabel={t("settings.account.logoutOk")}
        confirmDisabled={logoutBusy}
        onCancel={() => {
          if (!logoutBusy) {
            setLogoutConfirmOpen(false);
          }
        }}
        onConfirm={() => void confirmAccountLogout()}
      />
      <ConfirmDialog
        open={deleteOnlineProjectId != null}
        title={t("appFrame.project.stopSharingTitle")}
        message={t("appFrame.project.stopSharingMessage", {
          name: collabSnapshot.projects?.find((project) => project.id === deleteOnlineProjectId)?.name ?? ""
        })}
        cancelLabel={t("common.cancel")}
        confirmLabel={deletingOnlineProject ? t("appFrame.project.stopping") : t("appFrame.project.stopSharing")}
        confirmVariant="danger"
        // The cloud deletes in one request; disabling keeps a second click from queueing another.
        confirmDisabled={deletingOnlineProject}
        icon={null}
        error={unshareProjectError}
        onCancel={() => {
          setDeleteOnlineProjectId(null);
          setUnshareProjectError(null);
        }}
        onConfirm={() => void unshareProject(deleteOnlineProjectId ?? "")}
      />
      <ConfirmDialog
        open={leaveOnlineProjectId != null}
        title={t("collab.leave.title")}
        message={t("collab.leave.message", {
          name: collabSnapshot.projects?.find((project) => project.id === leaveOnlineProjectId)?.name ?? ""
        })}
        cancelLabel={t("collab.cancel")}
        confirmLabel={t("appFrame.project.leave")}
        confirmVariant="danger"
        confirmDisabled={leavingOnlineProject}
        icon={null}
        error={leaveProjectError}
        onCancel={() => {
          setLeaveOnlineProjectId(null);
          setLeaveProjectError(null);
        }}
        onConfirm={() => void leaveOnlineProject(leaveOnlineProjectId ?? "")}
      />
      <ConfirmDialog
        open={removeProject != null}
        title={t("appFrame.project.remove")}
        message={removeProject ? t("appFrame.project.removeConfirm", {
          name: removeProject.name,
          count: removeProjectTaskCount
        }) : ""}
        cancelLabel={t("dialog.cancel")}
        closeLabel={t("common.close")}
        confirmLabel={t("common.remove")}
        confirmDisabled={projectMutationId != null}
        confirmVariant="danger"
        error={removeProjectError}
        onCancel={() => {
          if (projectMutationId == null) {
            setRemoveProjectId(null);
            setRemoveProjectError(null);
          }
        }}
        onConfirm={() => void confirmRemoveProject()}
      />
      <ConfirmDialog
        open={archiveProject != null}
        title={t("appFrame.project.archiveTasks")}
        message={archiveProject ? t("appFrame.project.archiveConfirm", {
          name: archiveProject.name,
          count: archiveProjectTaskCount
        }) : ""}
        cancelLabel={t("dialog.cancel")}
        closeLabel={t("common.close")}
        confirmLabel={t("common.confirm")}
        onCancel={() => setArchiveProjectId(null)}
        onConfirm={() => {
          if (archiveProject) void archiveProjectTasks(archiveProject.id);
        }}
      />
      <ConfirmDialog
        open={deleteConfirmTask != null}
        title={t("appFrame.deleteArchivedTitle")}
        message={deleteConfirmTask ? t("appFrame.deleteArchivedConfirm", { title: deleteConfirmTask.title }) : ""}
        cancelLabel={t("dialog.cancel")}
        closeLabel={t("common.close")}
        confirmLabel={t("dialog.ok")}
        confirmVariant="danger"
        onCancel={() => setDeleteConfirmTask(null)}
        onConfirm={() => void confirmDeleteArchivedTask()}
      />
      {/* Member assist: polls the inbox, sends notifications and opens the authorization dialog; account mode only.
          Assists run by Memmy are tasks in the project, opened directly; the rest expand on the project board. */}
      <CollabAssistHost
        collab={collabClient}
        enabled={collabEnabled && Boolean(state.account.userId)}
        onOpenTask={(conversationId) => {
          void openAgentTaskInChat({ memmyAgent: clients?.memmyAgent, dispatch, task: { sessionKey: `websocket:${conversationId}` } });
        }}
        onOpenBoard={openProjectBoard}
      />
      {/* 有人申请加入我的项目：邀请方这边直接弹窗，不必等在项目成员里看到。 */}
      <CollabJoinRequestHost
        collab={collabClient}
        enabled={collabEnabled && Boolean(state.account.userId)}
        onApproved={() => {
          if (collabClient) void loadCollabProjects(collabClient);
        }}
        onNotice={showCollabNotice}
      />
      {/* 项目协作的新手引导：蒙版、说明卡与结束演示都挂在应用根部，跨看板与对话页工作。 */}
      <CollabDemoGuideHost
        collab={collabClient}
        route={state.navigation.currentPath}
        boardProjectId={boardProjectId}
        openBoard={openProjectBoard}
        // The guide returns from the board to that task: after linking, messages continue in the task, which is still
        // the current session.
        openTaskPage={() => dispatch(appActions.navigate("/main"))}
        onNotice={showCollabNotice}
      />
      {/* One-off notice for review results: the same centered result card as a successful join, stacked when there
          are several. */}
      {props.ownsOverlays === false || !collabResults[0] ? null : (
        <CollabResultToast result={collabResults[0]} onDismiss={dismissCollabResult} />
      )}
      {/* 应用级弹窗只由显示中的那个外壳渲染：保留挂载的首页外壳会同时看到同一份请求。 */}
      {props.ownsOverlays === false ? null : (
        <>
          <CollabJoinProjectDialog
            open={joinProjectOpen}
            // Invite code carried by a deep link: prefilled and previewed as the dialog opens.
            initialReference={inviteLinkCode ?? undefined}
            onClose={() => {
              setJoinProjectOpen(false);
              setInviteLinkCode(null);
            }}
            onApplied={(application) => {
              addPendingApplication(application);
              if (collabClient) void loadCollabProjects(collabClient);
            }}
            onNicknameChanged={(nickname) => {
              // The nickname is already updated in the cloud; sync it into local Redux state so the sidebar and title
              // bar show the new name immediately.
              dispatch(appActions.accountUpdated({ nickname }));
            }}
            onJoined={(project) => {
              setInviteLinkCode(null);
              if (project.localProjectId) {
                // Already a member with a project on this computer: just open it.
                openProjectBoard(project.localProjectId);
                return;
              }
              // A project left earlier in this run gets another binding attempt now that the person is back in.
              collabBindAttempts.current.delete(project.id);
              openBoardWhenBound.current = project.id;
              addCollabProject(project);
            }}
          />
          <CollabCreateProjectDialog
            open={createProjectOpen}
            // API Key mode does not connect to the cloud: the create dialog shows no "share with members", so the
            // project stays local.
            shareAvailable={collabEnabled}
            defaultShare={collabSnapshot.createShareDefault}
            demo={collabSnapshot.createDemo}
            onClose={() => {
              // The person closes the dialog themselves: the guide folds with it and nothing happens; creating the
              // first collaboration project by hand later follows the original path.
              closeCreateProject();
              dismissDemoGuideBeforeProject();
            }}
            onCreated={(localProjectId, outcome) => {
              closeCreateProject();
              // No sharing means no demo: close the guide that sits before creating, and create the project locally
              // as usual.
              if (!outcome.shareRequested) dismissDemoGuideBeforeProject();
              // Only now, once the project exists, does the window move on.
              const destination = resolveCreatedProjectDestination(localProjectId, outcome.shareRequested);
              if (destination.kind === "board") {
                openProjectBoard(localProjectId);
                return;
              }
              // A local project goes straight into its new session: reveal this sidebar row first, then open a blank
              // draft.
              expandProjectInSidebar(localProjectId);
              openNewAgent(destination.target);
            }}
            onShared={(project) => {
              addCollabProject(project);
              // The guide trusts the cloud only: it starts when `demo.active` is true in the project view, and
              // everything else is an ordinary project.
              if (project.demo?.active && collabClient) {
                startDemoGuide({
                  client: collabClient,
                  projectId: project.id,
                  localProjectId: null,
                  memberUserId: project.demo.memberUserId,
                  memberName: project.demo.memberName,
                  // Script content comes down with the project's demo field: on-screen copy follows the cloud script
                  // instead of a second copy written here.
                  copy: project.demo.copy
                });
              } else {
                // The cloud says no demo this time (switch off, not on the list, already experienced): fold silently,
                // with no error or notice.
                dismissDemoGuideBeforeProject();
              }
            }}
            onJoinProject={() => {
              // Another mode of the same dialog: close create and open join, with position and size unchanged.
              closeCreateProject();
              // The other route into the demo entry point: "join project" is not part of this demo, so its scrim
              // folds away.
              dismissDemoGuideBeforeProject();
              setJoinProjectOpen(true);
            }}
            onShareFailed={(reason) => {
              // The project is usable on this computer; only sharing needs another try from its settings.
              console.warn(`Project created without sharing: ${reason}`);
              dismissDemoGuideBeforeProject();
              // Board top notice: the collaboration project service is temporarily unavailable; retry in project
              // settings once it recovers.
              showCollabNotice(t("collab.notice.shareUnavailable"));
              dispatch(agentActions.operationFailed("sidebar", createAgentOperationError({
                source: "sidebar",
                message: "collab.create.shareFailed"
              })));
            }}
            onShareLimitReached={(limit) => {
              // Running out of quota is not a failure: the project is still created locally, and the notice must
              // state the limit and how to free quota.
              console.warn(`Project created without sharing: owned project limit ${limit} reached`);
              dismissDemoGuideBeforeProject();
              showCollabNotice(t("collab.notice.shareQuotaExceeded", { limit }));
              dispatch(agentActions.operationFailed("sidebar", createAgentOperationError({
                source: "sidebar",
                message: "collab.create.shareQuotaExceeded"
              })));
            }}
            onBound={(projectId, localProjectId) => {
              markCollabProjectBound(projectId, localProjectId);
              demoGuideBoundLocalProject(projectId, localProjectId);
            }}
            onBindFailed={(reason) => {
              // The project exists; only its local record is missing, so the reason is logged rather than shown raw.
              console.warn(`Project created without its local record: ${reason}`);
              dispatch(agentActions.operationFailed("sidebar", createAgentOperationError({
                source: "sidebar",
                message: "collab.create.bindFailed"
              })));
            }}
          />
        </>
      )}
      {deferredGuidanceStep === "improvement" && state.bootstrap?.app.userMode !== "byok" && state.bootstrap?.onboarding.improvementProgram === "unset" && guidanceWorkspaceReady && (
        <ImprovementProgramModal
          onChoice={chooseDeferredImprovementProgram}
          onLearnMore={() => void openExternalUrl(getLegalLinkUrl("data", language, state.bootstrap?.legal))}
          showGift={
            state.bootstrap?.promotions?.improvementGift === true
            && Number(state.bootstrap?.promotions?.improvementGiftRewardCredits ?? 0) > 0
          }
          giftCredits={state.bootstrap?.promotions?.improvementGiftRewardCredits ?? "0.00"}
        />
      )}
      <SearchPalette
        open={searchPaletteOpen}
        tasks={state.agent.tasks}
        projects={state.agent.projects}
        projectRegistryState={state.agent.projectRegistryState}
        standaloneLabel={t("appFrame.tasks")}
        missingProjectLabel={t("appFrame.project.recordUnavailable")}
        registryUnavailableLabel={t("appFrame.project.taskRegistryUnavailable")}
        placeholder={t("appFrame.search")}
        emptyLabel={t("appFrame.search.empty")}
        untitledLabel={t("appFrame.search.untitled")}
        ariaLabel={t("appFrame.search")}
        onClose={() => setSearchPaletteOpen(false)}
        onSelectTask={(task) => {
          setSearchPaletteOpen(false);
          expandTaskAncestors(task);
          void openAgentTask(task);
        }}
      />
    </div>
  );
}

let agentSidebarMutationCounter = 0;

function nextAgentSidebarMutationId(): string {
  agentSidebarMutationCounter += 1;
  return `sidebar-${Date.now()}-${agentSidebarMutationCounter}`;
}

/**
 * Converts a button DOMRect into a sidebar menu anchor.
 *
 * @param rect The trigger button's rectangle relative to the viewport.
 * @returns The sidebar menu anchor.
 */
function sidebarMenuAnchorFromRect(rect: DOMRect): SidebarMenuAnchor {
  return {
    left: rect.left,
    right: rect.right,
    bottom: rect.bottom
  };
}

/**
 * Resolves the fixed positioning coordinates for the sidebar menu.
 *
 * @param anchor The trigger button anchor.
 * @param viewport The current viewport size.
 * @param size The menu size and margin configuration.
 * @returns The menu's fixed coordinates relative to the viewport.
 */
export function resolveSidebarMenuPlacement(
  anchor: SidebarMenuAnchor,
  viewport: SidebarMenuViewport,
  size: SidebarMenuSize
): SidebarMenuPlacement {
  const maxRight = Math.max(size.margin, viewport.width - size.width - size.margin);
  const maxTop = Math.max(size.margin, viewport.height - size.height - size.margin);

  return {
    right: clamp(viewport.width - anchor.right, size.margin, maxRight),
    top: clamp(anchor.bottom + size.gap, size.margin, maxTop)
  };
}

/**
 * Left-aligns a menu to a sidebar icon/rail anchor so it stays over the sidebar.
 *
 * @param anchor The icon/button anchor (`left` is the alignment edge).
 * @param viewport The current viewport size.
 * @param size The menu size and margin configuration.
 * @returns The menu's fixed left/top coordinates.
 */
export function resolveSidebarMenuPlacementStart(
  anchor: SidebarMenuAnchor,
  viewport: SidebarMenuViewport,
  size: SidebarMenuSize
): SidebarContextMenuPlacement {
  const maxLeft = Math.max(size.margin, viewport.width - size.width - size.margin);
  const maxTop = Math.max(size.margin, viewport.height - size.height - size.margin);

  return {
    left: clamp(anchor.left, size.margin, maxLeft),
    top: clamp(anchor.bottom + size.gap, size.margin, maxTop)
  };
}

/**
 * Resolves the inline styles used by the sidebar menu's body portal.
 *
 * @param anchor The trigger button anchor.
 * @param viewport The current viewport size.
 * @param size The menu size and margin configuration.
 * @returns The menu's fixed coordinates and overlay z-index.
 */
export function resolveSidebarMenuOverlayStyle(
  anchor: SidebarMenuAnchor,
  viewport: SidebarMenuViewport,
  size: SidebarMenuSize
): SidebarMenuOverlayStyle {
  return {
    ...resolveSidebarMenuPlacement(anchor, viewport, size),
    zIndex: sidebarMenuOverlayZIndex
  };
}

/**
 * Keeps a pointer-anchored context menu entirely inside the viewport.
 *
 * @param point The pointer position that opened the menu.
 * @param viewport The current viewport size.
 * @param size The menu size and margin configuration.
 * @returns The menu's fixed left/top coordinates.
 */
export function resolveSidebarContextMenuPlacement(
  point: { x: number; y: number },
  viewport: SidebarMenuViewport,
  size: SidebarMenuSize
): SidebarContextMenuPlacement {
  const maxLeft = Math.max(size.margin, viewport.width - size.width - size.margin);
  const maxTop = Math.max(size.margin, viewport.height - size.height - size.margin);

  return {
    left: clamp(point.x, size.margin, maxLeft),
    top: clamp(point.y + size.gap, size.margin, maxTop)
  };
}

/**
 * Resolves portal styles for a sidebar context menu opened from a button or pointer.
 *
 * @param source Button-anchored or pointer-anchored placement source.
 * @param viewport The current viewport size.
 * @param size The menu size and margin configuration.
 * @returns Fixed positioning styles for the menu portal.
 */
export function resolveSidebarContextMenuOverlayStyle(
  source: SidebarContextMenuPlacementSource,
  viewport: SidebarMenuViewport,
  size: SidebarMenuSize
): CSSProperties {
  if (source.kind === "anchor") {
    return {
      ...resolveSidebarMenuPlacementStart(source.anchor, viewport, size),
      zIndex: sidebarMenuOverlayZIndex
    };
  }

  return {
    ...resolveSidebarContextMenuPlacement(source, viewport, size),
    zIndex: sidebarMenuOverlayZIndex
  };
}

/**
 * Clamps a number to a closed interval.
 *
 * @param value The number to clamp.
 * @param min The minimum value.
 * @param max The maximum value.
 * @returns The clamped number.
 */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function groupAgentTasks(tasks: AgentTaskView[]): TaskGroups {
  return {
    pinned: tasks.filter((task) => task.pinned && !task.archived),
    active: tasks.filter((task) => !task.pinned && !task.archived),
    archived: tasks.filter((task) => task.archived)
  };
}

export function deriveSidebarPlacement(
  tasks: AgentTaskView[],
  projects: MemmyAgentProject[]
): ProjectSidebarTree {
  const activeTasks = tasks.filter((task) => !task.archived);
  const archivedTasks = tasks.filter((task) => task.archived);
  const unpinnedActiveTasks = activeTasks.filter((task) => !task.pinned);
  const buildNodes = (
    source: AgentTaskView[],
    projectFilter: (project: MemmyAgentProject) => boolean
  ): ProjectSidebarNode[] => projects
    .filter(projectFilter)
    .map((project) => ({
      project,
      tasks: source.filter((task) => task.groupProjectId === project.id)
    }));

  return {
    pinnedTasks: activeTasks.filter((task) => task.pinned),
    pinnedProjects: buildNodes(unpinnedActiveTasks, (project) => project.pinned),
    projects: buildNodes(unpinnedActiveTasks, (project) => !project.pinned),
    standaloneTasks: unpinnedActiveTasks.filter((task) => task.groupProjectId === null),
    archivedProjects: buildNodes(archivedTasks, () => true),
    archivedStandaloneTasks: archivedTasks.filter((task) => task.groupProjectId === null)
  };
}

export const buildProjectSidebarTree = deriveSidebarPlacement;

export function deriveVisibleSidebarPlacement(
  tree: ProjectSidebarTree,
  showingArchived: { projectTasks: boolean; standaloneTasks: boolean }
) {
  return {
    pinnedTasks: tree.pinnedTasks.filter((task) => (
      task.groupProjectId
        ? !showingArchived.projectTasks
        : !showingArchived.standaloneTasks
    )),
    pinnedProjects: showingArchived.projectTasks ? [] : tree.pinnedProjects,
    projects: showingArchived.projectTasks ? tree.archivedProjects : tree.projects,
    standaloneTasks: showingArchived.standaloneTasks
      ? tree.archivedStandaloneTasks
      : tree.standaloneTasks
  };
}

export function countProjectTasksToArchive(
  tasks: AgentTaskView[],
  projectId: string
): number {
  return tasks.filter((task) => task.projectId === projectId && !task.archived).length;
}

export function resolveTaskAncestorGroupKeys(
  task: AgentTaskView,
  projects: MemmyAgentProject[],
  showingArchived: boolean
): string[] {
  if (!showingArchived && task.pinned) {
    return ["pinned"];
  }
  if (task.groupProjectId) {
    const projectKey = `project:${task.groupProjectId}`;
    if (showingArchived) {
      return ["projects", projectKey];
    }
    const project = projects.find((candidate) => candidate.id === task.groupProjectId);
    return [project?.pinned ? "pinned" : "projects", projectKey];
  }
  return ["standalone"];
}

export interface TimeGroup {
  labelKey: string;
  tasks: AgentTaskView[];
}

export function groupTasksByTime(tasks: AgentTaskView[], now?: Date): TimeGroup[] {
  const ref = now ?? new Date();
  const todayStart = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()).getTime();
  const yesterdayStart = todayStart - 86_400_000;
  const weekStart = todayStart - 6 * 86_400_000;

  const today: AgentTaskView[] = [];
  const yesterday: AgentTaskView[] = [];
  const week: AgentTaskView[] = [];
  const older: AgentTaskView[] = [];

  for (const task of tasks) {
    const ts = task.updatedAt ? new Date(task.updatedAt).getTime() : 0;
    if (ts >= todayStart) {
      today.push(task);
    } else if (ts >= yesterdayStart) {
      yesterday.push(task);
    } else if (ts >= weekStart) {
      week.push(task);
    } else {
      older.push(task);
    }
  }

  const groups: TimeGroup[] = [];
  if (today.length) groups.push({ labelKey: "appFrame.timeGroup.today", tasks: today });
  if (yesterday.length) groups.push({ labelKey: "appFrame.timeGroup.yesterday", tasks: yesterday });
  if (week.length) groups.push({ labelKey: "appFrame.timeGroup.last7days", tasks: week });
  if (older.length) groups.push({ labelKey: "appFrame.timeGroup.older", tasks: older });
  return groups;
}

const PROJECT_SIDEBAR_TASK_PREVIEW_LIMIT = 5;

function ProjectTreeSection(props: {
  title: string;
  titleBadge?: string;
  showingArchived?: boolean;
  groupKey: string;
  collapsedGroups: Record<string, boolean>;
  projects: ProjectSidebarNode[];
  /** A join application submitted and awaiting review. Shown only in the project group. */
  applications?: Array<{ projectId: string; projectName: string }>;
  /** Silently refetch once when that "pending" row is hovered or clicked (force means a click). */
  onRecheckPendingApplication?: (force?: boolean) => void;
  /** The project whose board is open, so its row is highlighted. */
  openBoardProjectId?: string | null;
  /** The project being renamed in place, with its draft and the three handlers the row needs. */
  renamingProjectId?: string | null;
  projectRenameDraft?: string;
  onProjectRenameDraftChange?: (value: string) => void;
  onProjectRenameCommit?: () => void;
  onProjectRenameCancel?: () => void;
  onOpenProjectBoard?: (projectId: string) => void;
  tasks: AgentTaskView[];
  currentSessionKey: string | null;
  selectedProjectId: string | null;
  showPreviews: boolean;
  projectRegistryState: "ready" | "corrupt";
  /** Always-visible trailing control (e.g. add workspace), outside the fade group. */
  headerLeadingAction?: ReactNode;
  headerAction?: ReactNode;
  emptyText?: string;
  renamingSessionKey: string | null;
  renameDraft: string;
  onToggleGroup: (key: string) => void;
  onToggleProject: (key: string) => void;
  onOpenTask: (task: AgentTaskView) => Promise<void>;
  onRenameTask: (task: AgentTaskView) => void;
  onRenameDraftChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onTaskContextMenu: (event: MouseEvent, task: AgentTaskView) => void;
  onPinTask: (task: AgentTaskView, pinned: boolean) => void;
  archiveConfirmSessionKey: string | null;
  onRequestArchiveTask: (task: AgentTaskView) => void;
  onConfirmArchiveTask: (task: AgentTaskView) => void;
  onCancelArchiveConfirm: () => void;
  onUnarchiveTask: (task: AgentTaskView) => void;
  onDeleteArchivedTask: (task: AgentTaskView) => void;
  onProjectContextMenu: (event: MouseEvent, projectId: string) => void;
  onNewProjectTask: (projectId: string) => void;
}) {
  const { t } = useTranslation();
  const [expandedProjectTaskIds, setExpandedProjectTaskIds] = useState<Record<string, boolean>>({});
  const collapsed = Boolean(props.collapsedGroups[props.groupKey]);
  const renderTask = (task: AgentTaskView, nested = false) => (
    <TaskRow
      key={task.sessionKey}
      task={task}
      depth={nested ? 1 : 0}
      isCurrent={props.currentSessionKey === task.sessionKey}
      showPreview={props.showPreviews}
      projectRegistryState={props.projectRegistryState}
      renaming={props.renamingSessionKey === task.sessionKey}
      renameDraft={props.renameDraft}
      onRenameDraftChange={props.onRenameDraftChange}
      onCommitRename={props.onCommitRename}
      onCancelRename={props.onCancelRename}
      onOpen={() => void props.onOpenTask(task)}
      onRename={() => props.onRenameTask(task)}
      onContextMenu={(event) => props.onTaskContextMenu(event, task)}
      onPin={() => props.onPinTask(task, !task.pinned)}
      archiveConfirming={props.archiveConfirmSessionKey === task.sessionKey}
      onRequestArchive={() => props.onRequestArchiveTask(task)}
      onConfirmArchive={() => props.onConfirmArchiveTask(task)}
      onCancelArchive={props.onCancelArchiveConfirm}
      onUnarchive={() => props.onUnarchiveTask(task)}
      onDeleteArchived={() => props.onDeleteArchivedTask(task)}
    />
  );

  return (
    <section className="app-frame-task-section">
      <div
        className="app-frame-task-section-header app-frame-task-section-header--toggle"
        onClick={() => props.onToggleGroup(props.groupKey)}
      >
        <button
          type="button"
          className="app-frame-task-section-header__trigger"
          aria-expanded={!collapsed}
        >
          <span className="app-frame-task-section-header__title min-w-0">
            <span className="truncate">{props.title}</span>
            <ChevronDown
              size={14}
              aria-hidden="true"
              className={`app-frame-task-section-header__toggle-icon shrink-0${collapsed ? " is-collapsed" : ""}`}
            />
            {props.titleBadge ? (
              <span className="app-frame-task-section-header__badge">{props.titleBadge}</span>
            ) : null}
          </span>
        </button>
        {props.headerLeadingAction || props.headerAction ? (
          <div
            className="app-frame-task-section-header__trailing"
            onClick={(event) => event.stopPropagation()}
          >
            {props.headerLeadingAction}
            {props.headerAction ? (
              <div className="app-frame-task-section-header__actions">
                {props.headerAction}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className={`app-frame-collapsible${collapsed ? " is-collapsed" : ""}`}>
        <div className="app-frame-collapsible__inner">
          <div className="app-frame-task-section-body">
            {props.tasks.map((task) => renderTask(task))}
            {(props.applications ?? []).map((application) => (
              <PendingApplicationRow
                key={application.projectId}
                name={application.projectName}
                onRecheck={props.onRecheckPendingApplication}
              />
            ))}
            {props.projects.map((node) => {
              const projectKey = `project:${node.project.id}`;
              const projectCollapsed = Boolean(props.collapsedGroups[projectKey]);
              const showAllTasks = Boolean(expandedProjectTaskIds[node.project.id]);
              const visibleTasks = node.tasks.length > PROJECT_SIDEBAR_TASK_PREVIEW_LIMIT && !showAllTasks
                ? node.tasks.slice(0, PROJECT_SIDEBAR_TASK_PREVIEW_LIMIT)
                : node.tasks;
              const hiddenTaskCount = node.tasks.length - visibleTasks.length;
              return (
                <div key={node.project.id} className="app-frame-project-node">
                  <ProjectRow
                    project={node.project}
                    collapsed={projectCollapsed}
                    selected={
                      props.selectedProjectId === node.project.id
                      || props.openBoardProjectId === node.project.id
                    }
                    renaming={props.renamingProjectId === node.project.id}
                    renameDraft={props.projectRenameDraft ?? ""}
                    onRenameDraftChange={(value) => props.onProjectRenameDraftChange?.(value)}
                    onCommitRename={() => props.onProjectRenameCommit?.()}
                    onCancelRename={() => props.onProjectRenameCancel?.()}
                    onToggle={() => props.onToggleProject(projectKey)}
                    onOpenBoard={() => props.onOpenProjectBoard?.(node.project.id)}
                    onContextMenu={(event) => props.onProjectContextMenu(event, node.project.id)}
                    onNewTask={() => props.onNewProjectTask(node.project.id)}
                  />
                  <div
                    className={`app-frame-collapsible${projectCollapsed ? " is-collapsed" : ""}`}
                    aria-hidden={projectCollapsed || undefined}
                  >
                    <div className="app-frame-collapsible__inner">
                      <div className="app-frame-project-children">
                        {node.tasks.length === 0 ? (
                          <div className="app-frame-task-empty app-frame-task-empty--nested">
                            {props.showingArchived
                              ? t("appFrame.taskList.emptyArchived")
                              : t("appFrame.taskList.empty")}
                          </div>
                        ) : (
                          <>
                            {visibleTasks.map((task) => renderTask(task, true))}
                            {node.tasks.length > PROJECT_SIDEBAR_TASK_PREVIEW_LIMIT ? (
                              <button
                                type="button"
                                className="app-frame-project-show-more"
                                tabIndex={projectCollapsed ? -1 : undefined}
                                onClick={() => setExpandedProjectTaskIds((current) => ({
                                  ...current,
                                  [node.project.id]: !showAllTasks
                                }))}
                              >
                                {showAllTasks
                                  ? t("appFrame.project.showFewerTasks")
                                  : t("appFrame.project.showMoreTasks")}
                                {!showAllTasks && hiddenTaskCount > 0 ? ` · ${hiddenTaskCount}` : ""}
                              </button>
                            ) : null}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
            {!props.tasks.length && !props.projects.length && !(props.applications?.length) && props.emptyText ? (
              <div className="app-frame-task-empty">{props.emptyText}</div>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

function SidebarMarqueeText(props: {
  text: string;
  className?: string;
}) {
  const viewportRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [distance, setDistance] = useState(0);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const label = textRef.current;
    if (!viewport || !label) {
      return;
    }

    const update = () => {
      setDistance(Math.max(0, label.scrollWidth - viewport.clientWidth));
    };
    update();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [props.text]);

  const marqueeStyle = {
    "--marquee-distance": `${distance}px`,
    "--marquee-duration": `${Math.min(8, Math.max(2.2, distance / 28))}s`
  } as CSSProperties;

  return (
    <span ref={viewportRef} className={`app-frame-sidebar-marquee${props.className ? ` ${props.className}` : ""}`}>
      <span
        ref={textRef}
        className="app-frame-sidebar-marquee__text"
        style={marqueeStyle}
        data-overflow={distance > 1 ? "true" : undefined}
      >
        {props.text}
      </span>
    </span>
  );
}

function SidebarInlineRenameInput(props: {
  value: string;
  maxLength: number;
  ariaLabel: string;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cancelOnBlurRef = useRef(false);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) {
      return;
    }
    input.focus();
    input.select();
  }, []);

  return (
    <input
      ref={inputRef}
      type="text"
      className="app-frame-sidebar-rename-input"
      value={props.value}
      maxLength={props.maxLength}
      aria-label={props.ariaLabel}
      onChange={(event) => props.onChange(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          if (isComposingKeyboardEvent(event)) {
            return;
          }
          event.preventDefault();
          cancelOnBlurRef.current = true;
          props.onCommit();
          return;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          cancelOnBlurRef.current = true;
          props.onCancel();
        }
      }}
      onBlur={() => {
        if (cancelOnBlurRef.current) {
          cancelOnBlurRef.current = false;
          return;
        }
        props.onCommit();
      }}
    />
  );
}

/**
 * A project not joined yet: show the name and "pending", cannot expand tasks or open the board; hovering or clicking
 * refetches silently.
 */
function PendingApplicationRow(props: { name: string; onRecheck?: (force?: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <Tooltip content={t("collab.application.pendingHint")} variant="description">
      <button
        type="button"
        className="app-frame-project-row app-frame-project-row--pending"
        onClick={() => props.onRecheck?.(true)}
        onMouseEnter={() => props.onRecheck?.(false)}
        onFocus={() => props.onRecheck?.(false)}
      >
        <span className="app-frame-project-row__mark" aria-hidden="true">
          <Folder size={16} />
        </span>
        <span className="app-frame-project-row__main app-frame-project-row__main--static">
          <SidebarMarqueeText text={props.name} className="app-frame-project-title" />
          <span className="app-frame-project-pending">{t("collab.application.pending")}</span>
        </span>
      </button>
    </Tooltip>
  );
}

/**
 * A project's sidebar row. It has two hit areas: the icon on the left expands or collapses the project's
 * sessions, and the rest of the row opens the project board. Sharing only changes a badge, not the row.
 */
function ProjectRow(props: {
  project: MemmyAgentProject;
  collapsed: boolean;
  /** The board of this project is open, or a blank new task targets it. */
  selected: boolean;
  /** This row is being renamed in place, so the name is an input instead of text. */
  renaming: boolean;
  renameDraft: string;
  onRenameDraftChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onToggle: () => void;
  onOpenBoard: () => void;
  onContextMenu: (event: MouseEvent) => void;
  onNewTask: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      className={`app-frame-project-row${props.selected ? " app-frame-project-row--selected" : ""}`}
      title={props.project.rootPath}
    >
      <button
        type="button"
        className="app-frame-project-row__toggle"
        aria-expanded={!props.collapsed}
        aria-label={props.collapsed ? t("appFrame.project.expand") : t("appFrame.project.collapse")}
        onClick={(event) => {
          // Only this hit area expands: the rest of the row opens the board.
          event.stopPropagation();
          props.onToggle();
          // Avoid sticky :focus-within fill after mouse expand/collapse.
          event.currentTarget.blur();
        }}
        onContextMenu={props.onContextMenu}
      >
        <span className="app-frame-project-row__folder-stack" aria-hidden="true">
          <Folder
            size={16}
            className={`app-frame-project-row__folder${props.collapsed ? " is-active" : ""}`}
          />
          <FolderOpen
            size={16}
            className={`app-frame-project-row__folder app-frame-project-row__folder--open${!props.collapsed ? " is-active" : ""}`}
          />
          <ChevronRight
            size={16}
            className={`app-frame-project-row__chevron${props.collapsed ? " is-active" : ""}`}
          />
          <ChevronDown
            size={16}
            className={`app-frame-project-row__chevron${!props.collapsed ? " is-active" : ""}`}
          />
        </span>
      </button>
      <button
        type="button"
        className="app-frame-project-row__main"
        onClick={(event) => {
          props.onOpenBoard();
          event.currentTarget.blur();
        }}
        onContextMenu={props.onContextMenu}
      >
        {props.renaming ? (
          <SidebarInlineRenameInput
            value={props.renameDraft}
            maxLength={MAX_PROJECT_NAME_CHARS}
            ariaLabel={t("appFrame.project.rename")}
            onChange={props.onRenameDraftChange}
            onCommit={props.onCommitRename}
            onCancel={props.onCancelRename}
          />
        ) : (
          <SidebarMarqueeText text={props.project.name} className="app-frame-project-title" />
        )}
      </button>
      {/* The + on this row normally appears only on hover. */}
      <div className="app-frame-project-row__actions">
        <TaskIconButton
          label={t("appFrame.project.newTask")}
          tooltip={false}
          onClick={props.onNewTask}
        >
          <MessageSquarePlus size={14} />
        </TaskIconButton>
        <TaskIconButton
          label={t("appFrame.project.actions")}
          tooltip={false}
          onClick={(event) => props.onContextMenu(event)}
        >
          <MoreHorizontal size={14} />
        </TaskIconButton>
      </div>
    </div>
  );
}

function TaskSection(props: {
  title: string;
  tasks: AgentTaskView[];
  currentSessionKey: string | null;
  showPreviews: boolean;
  headerAction?: ReactNode;
  emptyText?: string;
  alwaysShowHeader?: boolean;
  hideWhenEmpty?: boolean;
  renamingSessionKey?: string | null;
  renameDraft?: string;
  onRenameDraftChange?: (value: string) => void;
  onCommitRename?: () => void;
  onCancelRename?: () => void;
  onOpenTask: (task: AgentTaskView) => Promise<void>;
  onRenameTask: (task: AgentTaskView) => void;
  onContextMenu: (event: MouseEvent, task: AgentTaskView) => void;
  onPinTask: (task: AgentTaskView, pinned: boolean) => void;
  archiveConfirmSessionKey: string | null;
  onRequestArchiveTask: (task: AgentTaskView) => void;
  onConfirmArchiveTask: (task: AgentTaskView) => void;
  onCancelArchiveConfirm?: () => void;
  onUnarchiveTask: (task: AgentTaskView) => void;
  onDeleteArchivedTask: (task: AgentTaskView) => void;
}) {
  if (!props.tasks.length && !props.emptyText && props.hideWhenEmpty && !props.alwaysShowHeader) {
    return null;
  }

  return (
    <section className="app-frame-task-section">
      <div className="app-frame-task-section-header">
        <div className="app-frame-task-section-header__title">{props.title}</div>
        {props.headerAction ? (
          <div className="app-frame-task-section-header__actions">
            {props.headerAction}
          </div>
        ) : null}
      </div>
      <div className="app-frame-task-section-body">
        {props.tasks.map((task) => (
          <TaskRow
            key={task.sessionKey}
            task={task}
            isCurrent={props.currentSessionKey === task.sessionKey}
            showPreview={props.showPreviews}
            renaming={props.renamingSessionKey === task.sessionKey}
            renameDraft={props.renameDraft ?? ""}
            onRenameDraftChange={props.onRenameDraftChange}
            onCommitRename={props.onCommitRename}
            onCancelRename={props.onCancelRename}
            onOpen={() => void props.onOpenTask(task)}
            onRename={() => props.onRenameTask(task)}
            onContextMenu={(event) => props.onContextMenu(event, task)}
            onPin={() => props.onPinTask(task, !task.pinned)}
            archiveConfirming={props.archiveConfirmSessionKey === task.sessionKey}
            onRequestArchive={() => props.onRequestArchiveTask(task)}
            onConfirmArchive={() => props.onConfirmArchiveTask(task)}
            onCancelArchive={props.onCancelArchiveConfirm}
            onUnarchive={() => props.onUnarchiveTask(task)}
            onDeleteArchived={() => void props.onDeleteArchivedTask(task)}
          />
        ))}
        {!props.tasks.length && props.emptyText ? (
          <div className="app-frame-task-empty">{props.emptyText}</div>
        ) : null}
      </div>
    </section>
  );
}

export function TaskRow(props: {
  task: AgentTaskView;
  isCurrent: boolean;
  showPreview: boolean;
  depth?: 0 | 1;
  projectRegistryState?: "ready" | "corrupt";
  renaming?: boolean;
  renameDraft?: string;
  onRenameDraftChange?: (value: string) => void;
  onCommitRename?: () => void;
  onCancelRename?: () => void;
  onOpen: () => void;
  onRename?: () => void;
  onContextMenu: (event: MouseEvent) => void;
  onPin: () => void;
  archiveConfirming: boolean;
  onRequestArchive: () => void;
  onConfirmArchive: () => void;
  onCancelArchive?: () => void;
  onUnarchive: () => void;
  onDeleteArchived: () => void;
}) {
  const { t } = useTranslation();
  const [isTaskRowHovered, setIsTaskRowHovered] = useState(false);
  const archived = props.task.archived;
  const renaming = Boolean(props.renaming);
  const depth = props.depth ?? 0;
  const hasTaskStatus = props.task.runStartedAt != null || props.task.completedUnseen;
  const imTitleDisplay = imChannelTitleDisplay(props.task.title);
  const projectIssueLabel = props.task.projectId == null || props.task.groupProjectId != null
    ? null
    : props.projectRegistryState === "corrupt"
      ? t("appFrame.project.taskRegistryUnavailable")
      : t("appFrame.project.recordUnavailable");
  const projectIssueTitle = projectIssueLabel ? `${projectIssueLabel} · ${props.task.cwd}` : undefined;
  const showHoverActions = !renaming && (isTaskRowHovered || props.archiveConfirming);
  const showStatusSlot = !showHoverActions && !archived && !renaming && hasTaskStatus;
  const rowClassName = [
    "app-frame-task-row",
    depth === 1 ? "app-frame-task-row--depth-1" : "",
    props.isCurrent ? "app-frame-task-row--current" : "",
    props.archiveConfirming ? "app-frame-task-row--confirming" : "",
    renaming ? "app-frame-task-row--renaming" : "",
    showHoverActions ? "app-frame-task-row--actions-visible" : "",
    showStatusSlot ? "app-frame-task-row--status-visible" : ""
  ].filter(Boolean).join(" ");

  return (
    <div
      className={rowClassName}
      data-current-session={props.isCurrent ? "true" : undefined}
      onContextMenu={renaming ? undefined : props.onContextMenu}
      onMouseEnter={() => setIsTaskRowHovered(true)}
      onMouseLeave={() => setIsTaskRowHovered(false)}
    >
      {renaming ? (
        <div className="app-frame-task-row__main">
          <SidebarInlineRenameInput
            value={props.renameDraft ?? props.task.title}
            maxLength={60}
            ariaLabel={t("appFrame.renameTaskPrompt")}
            onChange={props.onRenameDraftChange ?? (() => undefined)}
            onCommit={props.onCommitRename ?? (() => undefined)}
            onCancel={props.onCancelRename ?? (() => undefined)}
          />
        </div>
      ) : (
        <button
          type="button"
          aria-current={props.isCurrent ? "page" : undefined}
          title={projectIssueTitle}
          onClick={props.onOpen}
          onDoubleClick={(event) => {
            if (archived || !props.onRename) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            props.onRename();
          }}
          className="app-frame-task-row__main"
        >
          {archived ? (
            <span className="app-frame-task-row__title-row">
              <Archive size={14} className="app-frame-task-row__archive-icon" aria-hidden="true" />
              {imTitleDisplay ? <ImChannelTitleIcon slug={imTitleDisplay.slug} name={imTitleDisplay.channelName} /> : null}
              <SidebarMarqueeText text={imTitleDisplay?.title ?? props.task.title} className="app-frame-task-title" />
            </span>
          ) : imTitleDisplay ? (
            <span className="app-frame-task-row__title-row">
              <ImChannelTitleIcon slug={imTitleDisplay.slug} name={imTitleDisplay.channelName} />
              <SidebarMarqueeText text={imTitleDisplay.title} className="app-frame-task-title" />
            </span>
          ) : (
            <SidebarMarqueeText text={props.task.title} className="app-frame-task-title" />
          )}
          {props.showPreview && props.task.preview ? (
            <span className="app-frame-task-preview truncate">{props.task.preview}</span>
          ) : null}
          {projectIssueLabel ? (
            <span className="app-frame-task-preview app-frame-task-preview--error truncate">
              {projectIssueLabel}
            </span>
          ) : null}
        </button>
      )}
      <div className="app-frame-task-row__trail">
        {renaming ? null : archived ? (
          showHoverActions ? (
            <>
              <TaskIconButton label={t("appFrame.task.unarchive")} active onClick={props.onUnarchive}>
                <RotateCcw size={14} />
              </TaskIconButton>
              <TaskIconButton label={t("appFrame.task.deleteArchived")} danger onClick={props.onDeleteArchived}>
                <Trash2 size={14} />
              </TaskIconButton>
            </>
          ) : null
        ) : props.archiveConfirming ? (
          <TaskArchiveInlineAction
            task={props.task}
            confirming={props.archiveConfirming}
            onPin={props.onPin}
            onRequestArchive={props.onRequestArchive}
            onConfirmArchive={props.onConfirmArchive}
            onCancelArchive={props.onCancelArchive ?? (() => undefined)}
          />
        ) : showHoverActions ? (
          <>
            <TaskIconButton label={props.task.pinned ? t("appFrame.task.unpin") : t("appFrame.task.pin")} active={props.task.pinned} onClick={props.onPin}>
              <Pin size={14} />
            </TaskIconButton>
            <TaskIconButton label={t("appFrame.task.archive")} onClick={props.onRequestArchive}>
              <Archive size={14} />
            </TaskIconButton>
          </>
        ) : showStatusSlot ? (
          <TaskStatusIndicator task={props.task} />
        ) : null}
      </div>
    </div>
  );
}

function TaskStatusIndicator(props: { task: AgentTaskView }) {
  const { t } = useTranslation();
  if (props.task.runStartedAt != null) {
    const label = t("appFrame.task.running");
    return (
      <span className="shrink-0 w-4 h-4 inline-flex items-center justify-center text-action-sky" aria-label={label} title={label}>
        <Loader2 size={12} className="animate-spin" />
      </span>
    );
  }
  if (props.task.completedUnseen) {
    const label = t("appFrame.task.completedUnseen");
    return (
      <span className="shrink-0 w-4 h-4 inline-flex items-center justify-center" aria-label={label} title={label}>
        <span className="w-2 h-2 rounded-full" style={{ backgroundColor: "var(--color-warning)" }} />
      </span>
    );
  }
  return null;
}

export function TaskArchiveInlineAction(props: {
  task: AgentTaskView;
  confirming: boolean;
  onPin: () => void;
  onRequestArchive: () => void;
  onConfirmArchive: () => void;
  onCancelArchive: () => void;
}) {
  const { t } = useTranslation();

  if (props.confirming) {
    return (
      <InlineConfirmButton
        ariaLabel={t("appFrame.task.confirmArchive")}
        label={t("common.confirm")}
        onClick={props.onConfirmArchive}
      />
    );
  }

  return (
    <>
      <TaskIconButton label={props.task.pinned ? t("appFrame.task.unpin") : t("appFrame.task.pin")} active={props.task.pinned} onClick={props.onPin}>
        <Pin size={14} />
      </TaskIconButton>
      <TaskIconButton label={t("appFrame.task.archive")} onClick={props.onRequestArchive}>
        <Archive size={14} />
      </TaskIconButton>
    </>
  );
}

function TaskIconButton(props: {
  label: string;
  active?: boolean;
  danger?: boolean;
  /** Floating tooltip; keep false for self-evident icons revealed on row hover. */
  tooltip?: boolean;
  /** The guide's lit-area anchor: only the button being pointed at carries it. */
  demoGuideAnchor?: string;
  children: ReactNode;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const colorClass = props.danger
    ? "text-text-ink/40 hover:text-status-error"
    : props.active
      ? "text-action-sky hover:text-action-sky-hover"
      : "text-text-ink/40 hover:text-text-ink/70";

  const button = (
    <button
      type="button"
      aria-label={props.label}
      {...(props.demoGuideAnchor ? { "data-demo-guide": props.demoGuideAnchor } : {})}
      onClick={(event) => {
        event.stopPropagation();
        props.onClick(event);
      }}
      className={`task-icon-button w-6 h-6 inline-flex items-center justify-center rounded-input text-center leading-none hover:bg-background-paper/80 transition-colors cursor-pointer ${colorClass}`}
    >
      {props.children}
    </button>
  );

  if (props.tooltip === false) {
    return button;
  }

  return <Tooltip content={props.label}>{button}</Tooltip>;
}

function InlineConfirmButton(props: {
  ariaLabel: string;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={props.ariaLabel}
      onClick={(event) => {
        event.stopPropagation();
        props.onClick();
      }}
      className="app-frame-task-confirm"
    >
      {props.label}
    </button>
  );
}

/** Whether two workspace paths point at the same folder, ignoring a trailing separator or a symlinked home. */
export function sameWorkspacePath(left: string, right: string): boolean {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/u, "");
  return normalize(left) === normalize(right);
}

function TaskListActionsMenu(props: {
  anchor: SidebarMenuAnchor;
  showPreviews: boolean;
  showArchived: boolean;
  sort: AgentTaskSort;
  sortMenuOpen: boolean;
  onTogglePreviews: () => void;
  onToggleSortMenu: () => void;
  onSelectSort: (sort: AgentTaskSort) => void;
  onMarkAllRead: () => void;
  onRefresh: () => void;
  onToggleArchived: () => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
}) {
  const { t } = useTranslation();

  if (typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }

  const overlayStyle = resolveSidebarContextMenuOverlayStyle(
    { kind: "anchor", anchor: props.anchor },
    { width: window.innerWidth, height: window.innerHeight },
    taskListActionsMenuSize
  );
  const menu = (
    <div
      className="app-frame-sidebar-menu app-frame-sidebar-menu--task-list"
      style={overlayStyle}
      onClick={(event) => event.stopPropagation()}
    >
      <MenuButton
        icon={props.showArchived ? <Check size={13} /> : <Archive size={13} />}
        label={t("appFrame.project.showArchived")}
        active={props.showArchived}
        onClick={props.onToggleArchived}
      />
      <MenuButton
        icon={<ListChecks size={13} />}
        label={props.showPreviews ? t("appFrame.task.hidePreview") : t("appFrame.task.preview")}
        onClick={props.onTogglePreviews}
      />
      <div className="relative">
        <MenuButton icon={<LayoutList size={13} />} label={t("appFrame.task.sort")} onClick={props.onToggleSortMenu} />
        {props.sortMenuOpen && (
          <div className="app-frame-sidebar-menu app-frame-sidebar-menu--nested app-frame-sidebar-menu--sm">
            {taskSortOptions.map((option) => (
              <MenuButton
                key={option.value}
                label={t(option.labelKey as MessageKey)}
                active={props.sort === option.value}
                onClick={() => props.onSelectSort(option.value)}
              />
            ))}
          </div>
        )}
      </div>
      <div className="app-frame-sidebar-menu__divider" role="separator" />
      <MenuButton
        icon={<CheckCheck size={13} />}
        label={t("appFrame.project.markAllRead")}
        onClick={props.onMarkAllRead}
      />
      <MenuButton
        icon={<RefreshCw size={13} />}
        label={t("appFrame.task.refresh")}
        onClick={props.onRefresh}
      />
      <div className="app-frame-sidebar-menu__divider" role="separator" />
      <MenuButton
        icon={<ChevronsDownUp size={13} />}
        label={t("appFrame.project.collapseAll")}
        onClick={props.onCollapseAll}
      />
      <MenuButton
        icon={<ChevronsUpDown size={13} />}
        label={t("appFrame.project.expandAll")}
        onClick={props.onExpandAll}
      />
    </div>
  );

  return createPortal(menu, document.body);
}

function TaskContextMenu(props: {
  menu: TaskContextMenuState;
  onRename: (task: AgentTaskView) => void;
  onPinTask: (task: AgentTaskView, pinned: boolean) => void;
  onArchiveTask: (task: AgentTaskView) => void;
  onUnarchiveTask: (task: AgentTaskView) => void;
  onDeleteArchivedTask: (task: AgentTaskView) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const task = props.menu.task;
  const run = (action: () => void) => {
    action();
    props.onClose();
  };
  if (typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }
  const overlayStyle = resolveSidebarContextMenuOverlayStyle(
    { kind: "point", x: props.menu.x, y: props.menu.y },
    { width: window.innerWidth, height: window.innerHeight },
    taskContextMenuSize
  );
  const menu = (
    <div
      className="app-frame-sidebar-menu app-frame-sidebar-menu--md"
      style={overlayStyle}
      onClick={(event) => event.stopPropagation()}
    >
      {task.archived ? (
        <>
          <MenuButton label={t("appFrame.task.unarchive")} onClick={() => run(() => props.onUnarchiveTask(task))} />
          <MenuButton label={t("appFrame.task.deleteArchived")} danger onClick={() => run(() => void props.onDeleteArchivedTask(task))} />
        </>
      ) : (
        <>
          <MenuButton label={t("appFrame.task.rename")} onClick={() => run(() => void props.onRename(task))} />
          <MenuButton label={task.pinned ? t("appFrame.task.unpin") : t("appFrame.task.pin")} onClick={() => run(() => props.onPinTask(task, !task.pinned))} />
          <MenuButton label={t("appFrame.task.archive")} onClick={() => run(() => props.onArchiveTask(task))} />
        </>
      )}
    </div>
  );
  return createPortal(menu, document.body);
}

function ProjectContextMenu(props: {
  menu: ProjectContextMenuState;
  project: MemmyAgentProject | null;
  /** The cloud project when this project is shared; the menu can then stop sharing. */
  sharedProjectId?: string | null;
  /** Deletes the shared record in the cloud; the local project stays with its sessions. */
  onUnshareProject?: (onlineProjectId: string) => void;
  /** The person's role in the shared project: only its owner stops sharing, everyone else leaves. */
  sharedRole?: string | null;
  onProjectMembers?: (localProjectId: string) => void;
  onLeaveProject?: (onlineProjectId: string) => void;
  /** False while the project is shared: its cloud record would outlive a local removal. */
  canRemove?: boolean;
  /** False for a shared project the person does not own: its name is the owner's to change. */
  canRename?: boolean;
  onRename?: (project: MemmyAgentProject) => void;
  archiveTaskCount: number;
  onPin: (project: MemmyAgentProject) => void;
  onReveal: (project: MemmyAgentProject) => void;
  onMarkRead: (project: MemmyAgentProject) => void;
  onArchive: (project: MemmyAgentProject) => void;
  onRemove: (project: MemmyAgentProject) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const project = props.project;
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuSize, setMenuSize] = useState<SidebarMenuSize>(projectContextMenuSize);
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    // Width and height are only used for the math, never applied, so the measured size is stable.
    if (Math.abs(rect.height - menuSize.height) > 0.5 || Math.abs(rect.width - menuSize.width) > 0.5) {
      setMenuSize({ ...menuSize, width: rect.width, height: rect.height });
    }
  });
  if (!project) return null;
  const run = (action: () => void) => {
    action();
    props.onClose();
  };
  if (typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }
  // The menu grows with its items — a shared project has two more than a local one — so the clamp must use the
  // size that was actually rendered. The estimate alone let the last item land outside the window.
  const overlayStyle = {
    ...resolveSidebarContextMenuOverlayStyle(
      props.menu.placement,
      { width: window.innerWidth, height: window.innerHeight },
      menuSize
    ),
    // A menu taller than the window scrolls instead of being cut off.
    maxHeight: Math.max(0, window.innerHeight - projectContextMenuSize.margin * 2),
    overflowY: "auto" as const
  };
  const menu = (
    <div
      ref={menuRef}
      className="app-frame-sidebar-menu app-frame-sidebar-menu--project"
      style={overlayStyle}
      onClick={(event) => event.stopPropagation()}
    >
      {props.canRename === false ? null : (
        <MenuButton
          icon={<Pencil size={13} />}
          label={t("appFrame.project.rename")}
          onClick={() => run(() => props.onRename?.(project))}
        />
      )}
      <MenuButton
        icon={<Pin size={13} />}
        label={project.pinned ? t("appFrame.project.unpin") : t("appFrame.project.pin")}
        onClick={() => run(() => props.onPin(project))}
      />
      <MenuButton
        icon={<Folder size={13} />}
        label={t("appFrame.project.reveal")}
        onClick={() => run(() => props.onReveal(project))}
      />
      <MenuButton
        icon={<CheckCheck size={13} />}
        label={t("appFrame.project.markRead")}
        onClick={() => run(() => props.onMarkRead(project))}
      />
      <MenuButton
        icon={<Archive size={13} />}
        label={t("appFrame.project.archiveTasks")}
        disabled={props.archiveTaskCount === 0}
        onClick={() => run(() => props.onArchive(project))}
      />
      {props.sharedProjectId && props.sharedRole && props.sharedRole !== "owner" && props.onLeaveProject ? (
        <>
          <div className="app-frame-sidebar-menu__divider" role="separator" />
          <MenuButton
            icon={<LogOut size={13} />}
            label={t("appFrame.project.leave")}
            onClick={() => run(() => props.onLeaveProject!(props.sharedProjectId!))}
          />
        </>
      ) : props.sharedProjectId && props.onUnshareProject ? (
        <>
          <div className="app-frame-sidebar-menu__divider" role="separator" />
          <MenuButton
            icon={<CloudOff size={13} />}
            label={t("appFrame.project.stopSharing")}
            onClick={() => run(() => props.onUnshareProject!(props.sharedProjectId!))}
          />
        </>
      ) : null}
      {props.canRemove === false ? null : (
        <MenuButton
          icon={<Trash2 size={13} />}
          label={t("appFrame.project.remove")}
          danger
          onClick={() => run(() => props.onRemove(project))}
        />
      )}
    </div>
  );
  return createPortal(menu, document.body);
}

function MenuButton(props: {
  label: string;
  icon?: ReactNode;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const toneClass = props.disabled
    ? "app-frame-sidebar-menu__item--disabled"
    : props.danger
      ? "app-frame-sidebar-menu__item--danger"
      : props.active
        ? "app-frame-sidebar-menu__item--active"
        : "";
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      className={`app-frame-sidebar-menu__item ${toneClass}`.trim()}
    >
      {props.icon ? <span className="app-frame-sidebar-menu__item-icon">{props.icon}</span> : null}
      <span className="app-frame-sidebar-menu__item-label">{props.label}</span>
    </button>
  );
}

export function resolveSidebarUpdateAction(
  update: UpdateCoordinatorValue | null,
  t: AppFrameTranslate
): SidebarUpdateActionView | null {
  if (!update) {
    return null;
  }

  if (update.phase === "available") {
    return {
      kind: "available",
      label: t("appFrame.update.available"),
      ariaLabel: t("appFrame.update.availableAria"),
      title: t("appFrame.update.availableAria"),
      disabled: false,
      progress: null
    };
  }

  if (update.phase === "downloading") {
    const percent = normalizeUpdateDownloadPercent(update.downloadProgress?.percent);
    return {
      kind: "downloading",
      label: percent === null ? t("appFrame.update.downloading") : t("appFrame.update.progress", { percent }),
      ariaLabel: percent === null ? t("appFrame.update.downloadingAria") : t("appFrame.update.progressAria", { percent }),
      title: percent === null ? t("appFrame.update.downloadingAria") : t("appFrame.update.progressAria", { percent }),
      disabled: true,
      progress: percent
    };
  }

  if (update.phase === "installing") {
    return {
      kind: "installing",
      label: t("appFrame.update.installing"),
      ariaLabel: t("appFrame.update.installingAria"),
      title: t("appFrame.update.installingAria"),
      disabled: true,
      progress: null
    };
  }

  if (update.phase === "prepared") {
    return {
      kind: "prepared",
      label: t("appFrame.update.restart"),
      ariaLabel: t("appFrame.update.restartAria"),
      title: t("appFrame.update.restartAria"),
      disabled: false,
      progress: null
    };
  }

  return null;
}

function normalizeUpdateDownloadPercent(percent: number | null | undefined): number | null {
  if (typeof percent !== "number" || !Number.isFinite(percent)) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round(percent)));
}

function renderSidebarUpdateActionIcon(action: SidebarUpdateActionView): ReactNode {
  if (action.kind === "available") {
    return <ArrowDown size={12} strokeWidth={2.2} aria-hidden="true" />;
  }
  if (action.kind === "downloading") {
    if (action.progress === null) {
      return <Loader2 size={14} strokeWidth={2.2} className="animate-spin" aria-hidden="true" />;
    }
    return (
      <span
        className="app-frame-sidebar-update-progress"
        style={{ "--app-frame-sidebar-update-progress": `${action.progress}%` } as CSSProperties}
        aria-hidden="true"
      >
        <span>{action.progress}</span>
      </span>
    );
  }
  if (action.kind === "installing") {
    return <Loader2 size={14} strokeWidth={2.2} className="animate-spin" aria-hidden="true" />;
  }
  if (action.kind === "prepared") {
    return <RefreshCw size={12} strokeWidth={2.1} aria-hidden="true" />;
  }
  return null;
}

function SidebarProfileTextLine(props: { className: string; fullText: string; line: AccountDisplayText }) {
  const content = (
    <span
      className={props.className}
      tabIndex={props.line.truncated ? 0 : undefined}
      aria-label={props.line.truncated ? props.fullText : undefined}
    >
      {props.line.text}
    </span>
  );

  return props.line.truncated ? <Tooltip content={props.fullText}>{content}</Tooltip> : content;
}

/**
 * Resolves the sidebar account summary by sign-in mode.
 *
 * @param state The current global state.
 * @param labels The sidebar account copy.
 * @returns The account summary shown in the sidebar.
 */
export function resolveSidebarAccountSummary(state: AppState, labels: SidebarAccountLabels): SidebarAccountSummary {
  const userMode = state.bootstrap?.app.userMode ?? "unset";

  if (userMode === "byok") {
    // The BYOK-set name is persisted in local localStorage and read back into state.account.nickname on startup; show it if present, otherwise fall back to the brand name.
    // meta is fixed to the mode label ("API Key mode").
    return {
      name: state.account.nickname || labels.brandName,
      meta: labels.byokLabel
    };
  }

  if (userMode === "account") {
    const accountIdentifier = state.account.email || state.account.phoneNumber || "";
    const maskedIdentifier = maskAccountIdentifier(accountIdentifier);

    return {
      name: state.account.nickname || maskedIdentifier || labels.accountFallback,
      meta: maskedIdentifier || labels.accountMetaFallback
    };
  }

  return {
    name: labels.unsetName,
    meta: labels.unsetMeta
  };
}

export function truncateAccountDisplayText(text: string, maxVisualWidth: number): AccountDisplayText {
  const normalized = text.trim();
  if (!normalized || maxVisualWidth <= 0) {
    return { text: normalized, truncated: false };
  }

  let visualWidth = 0;
  let output = "";
  for (const char of Array.from(normalized)) {
    const charWidth = sidebarAccountCharWidth(char);
    if (visualWidth + charWidth > maxVisualWidth) {
      return { text: `${output.trimEnd()}${ACCOUNT_DISPLAY_ELLIPSIS}`, truncated: true };
    }
    visualWidth += charWidth;
    output += char;
  }

  return { text: normalized, truncated: false };
}

function sidebarAccountCharWidth(char: string): number {
  if ((char.codePointAt(0) ?? 0) <= 0xff) {
    return 0.5;
  }

  return 1;
}
