/** App frame tests. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppProviders } from "../../app/providers.js";
import { addPendingApplication, resetCollabProjectsStore } from "../../app/collab-projects-store.js";
import type { UpdateCoordinatorValue } from "../../app/update-coordinator.js";
import type { MemmyAgentProject } from "../../api/memmy-agent-client.js";
import { I18nProvider } from "../../i18n/i18n-provider.js";
import { enUSMessages, formatMessage, zhCNMessages, type MessageKey, type MessageValues } from "../../i18n/messages.js";
import { appActions } from "../../state/app-actions.js";
import { appReducer, createInitialAppState } from "../../state/app-reducer.js";
import type { AgentTaskView } from "../../state/agent-chat-slice.js";
import { mockBootstrap } from "./fixtures/bootstrap.js";
import { AppFrame, TaskArchiveInlineAction, TaskRow, countProjectTasksToArchive, deriveSidebarPlacement, deriveVisibleSidebarPlacement, freshDecisionAnnouncements, sameWorkspacePath, groupAgentTasks, groupTasksByTime, resolveCreatedProjectDestination, resolveSidebarAccountSummary, resolveSidebarContextMenuPlacement, resolveSidebarMenuOverlayStyle, resolveSidebarUpdateAction, resolveTaskAncestorGroupKeys, shouldCreateNewAgentDraft, shouldShowRecordingView, truncateAccountDisplayText } from "../app-frame.js";

describe("AppFrame", () => {
  it("hides the recording view shortcut while its tab is already open", () => {
    expect(shouldShowRecordingView("ready", false)).toBe(true);
    expect(shouldShowRecordingView("failed", false)).toBe(true);
    expect(shouldShowRecordingView("ready", true)).toBe(false);
    expect(shouldShowRecordingView("recording", false)).toBe(false);
    expect(shouldShowRecordingView("ready", false, true)).toBe(false);
    expect(shouldShowRecordingView("failed", false, true)).toBe(false);
  });
  it("使用原型 MainLayout 的侧栏图标与导航文案", () => {
    const html = renderToString(
      <AppProviders>
        <AppFrame title="测试页面">
          <div>工作区</div>
        </AppFrame>
      </AppProviders>
    );

    expect(html).toContain("新任务");
    expect(html).toContain("录音");
    expect(html).toContain('class="lucide lucide-mic"');
    expect(html).toContain('class="app-frame-recording-nav__control app-frame-recording-nav__control--record"');
    expect(html).toContain('aria-label="开始录音"');
    expect(html).toContain("连接与工具");
    expect(html).toContain("项目");
    expect(html).toContain("任务");
    expect(html).toContain("暂无任务");
    expect(html).not.toContain("置顶");
    expect(html).not.toContain("归档");
    expect(html).toContain('aria-label="任务列表操作"');
    expect(html).toContain('aria-label="新建项目"');
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-label="调整主侧边栏宽度"');
    expect(html).toContain("sidebar-resize-handle");
    expect(html).toContain("app-frame-task-section-action");
    expect(html).not.toContain("刷新列表");
    expect(html).not.toContain("预览任务");
    expect(html).not.toContain("排序方式");
    expect(html).not.toContain('title="刷新任务"');
    expect(html).not.toContain('title="切换排序"');
    expect(html).toContain("app-frame-sidebar");
    expect(html).toContain('class="space-y-0.5"');
    expect(html).not.toContain('class="px-2 space-y-1"');
    expect(html).toContain("app-frame-content-topbar");
    expect(html).toContain("relative min-w-0 flex-1 overflow-hidden flex flex-col bg-content-bg");
    expect(html).not.toContain('data-tour-anchor="product-tour-memory-nav"');
    expect(html).toContain('data-icon="message-square-plus"');
    expect(html).toContain('data-icon="link-2"');
    expect(html).not.toContain('data-icon="brain-circuit"');
    expect(html).toContain('data-icon="panel-left"');
    expect(html).not.toContain('data-icon="arrow-right"');
    expect(html).toContain('data-icon="search"');
    expect(html).not.toContain('data-icon="minimize-2"');
    expect(html).not.toContain("桌宠");
    expect(html).not.toContain('data-icon="message-circle"');
    expect(html).toContain('data-icon="user"');
    expect(html).toContain('data-icon="settings-2"');
    expect(html).not.toContain('data-icon="settings"');
    expect(html).not.toContain('class="shrink-0 w-5 text-center">M</span>');
    expect(html).not.toContain('class="shrink-0 w-5 text-center">L</span>');
    expect(html).not.toContain(">S</button>");
  });

  it("renders the shared right content top area without a border by default", () => {
    const html = renderToString(
      <AppProviders>
        <AppFrame title="测试页面">
          <div>工作区</div>
        </AppFrame>
      </AppProviders>
    );

    expect(html).toContain("app-frame-content-topbar");
    expect(html).toContain("app-frame-content-topbar__start");
    expect(html).toContain("app-frame-content-topbar__center");
    expect(html).toContain("app-frame-content-topbar__end");
    expect(html).not.toContain("app-frame-content-topbar--bordered");
  });

  it("can omit the shared right content top area for pages with their own split layout", () => {
    const html = renderToString(
      <AppProviders>
        <AppFrame title="测试页面" reserveTopBar={false}>
          <div>工作区</div>
        </AppFrame>
      </AppProviders>
    );

    expect(html).not.toContain("app-frame-content-topbar");
  });

  it("renders an optional bordered right content top area", () => {
    const html = renderToString(
      <AppProviders>
        <AppFrame title="测试页面" topBar={<span>会话标题</span>} topBarBorder>
          <div>工作区</div>
        </AppFrame>
      </AppProviders>
    );

    expect(html).toContain("app-frame-content-topbar app-frame-content-topbar--bordered");
    expect(html).toContain("会话标题");
  });

  it("can overlay a bordered top bar that tracks a full-height side panel", () => {
    const html = renderToString(
      <AppProviders>
        <AppFrame
          title="测试页面"
          topBar={<span>会话工具</span>}
          topBarBorder
          topBarInset={false}
          topBarClassName="thread-topbar"
          topBarStyle={{ right: 360 }}
          sidePanel={<aside className="qa-side-panel">任务侧栏</aside>}
        >
          <div>分栏工作区</div>
        </AppFrame>
      </AppProviders>
    );

    expect(html).toContain('class="app-frame-content-topbar app-frame-content-topbar--bordered thread-topbar"');
    expect(html).toContain('style="right:360px"');
    expect(html).toContain('<div>分栏工作区</div></div><aside class="qa-side-panel">任务侧栏</aside></main>');
    expect(html).not.toContain("padding-top:calc(var(--codex-toolbar-height)");
    expect(html).not.toContain("app-frame-content-body--sidebar-hidden");
  });

  it("groups tasks into pinned, active, and archived sections", () => {
    const groups = groupAgentTasks([
      task("normal", { title: "普通任务" }),
      task("pinned", { title: "置顶任务", pinned: true }),
      task("archived", { title: "归档任务", archived: true }),
      task("archived-pinned", { title: "旧置顶归档任务", pinned: true, archived: true })
    ]);

    expect(groups.pinned.map((item) => item.sessionKey)).toEqual(["websocket:pinned"]);
    expect(groups.active.map((item) => item.sessionKey)).toEqual(["websocket:normal"]);
    expect(groups.archived.map((item) => item.sessionKey)).toEqual(["websocket:archived", "websocket:archived-pinned"]);
  });

  it("switches project and standalone archive views independently", () => {
    const projectA = project("project-a");
    const projectB = project("project-b", true);
    const tree = deriveSidebarPlacement([
      task("standalone-active"),
      task("standalone-archived", { archived: true }),
      task("standalone-pinned", { pinned: true }),
      task("project-active", { projectId: projectA.id, groupProjectId: projectA.id }),
      task("project-archived", {
        archived: true,
        projectId: projectA.id,
        groupProjectId: projectA.id
      }),
      task("project-pinned-task", {
        pinned: true,
        projectId: projectA.id,
        groupProjectId: projectA.id
      }),
      task("pinned-project-active", {
        projectId: projectB.id,
        groupProjectId: projectB.id
      }),
      task("pinned-project-archived", {
        archived: true,
        projectId: projectB.id,
        groupProjectId: projectB.id
      })
    ], [projectA, projectB]);

    const projectArchiveView = deriveVisibleSidebarPlacement(tree, {
      projectTasks: true,
      standaloneTasks: false
    });
    expect(projectArchiveView.projects.flatMap((node) => node.tasks).map((item) => item.chatId))
      .toEqual(["project-archived", "pinned-project-archived"]);
    expect(projectArchiveView.standaloneTasks.map((item) => item.chatId))
      .toEqual(["standalone-active"]);
    expect(projectArchiveView.pinnedTasks.map((item) => item.chatId))
      .toEqual(["standalone-pinned"]);
    expect(projectArchiveView.pinnedProjects).toEqual([]);

    const standaloneArchiveView = deriveVisibleSidebarPlacement(tree, {
      projectTasks: false,
      standaloneTasks: true
    });
    expect(standaloneArchiveView.projects.flatMap((node) => node.tasks).map((item) => item.chatId))
      .toEqual(["project-active"]);
    expect(standaloneArchiveView.standaloneTasks.map((item) => item.chatId))
      .toEqual(["standalone-archived"]);
    expect(standaloneArchiveView.pinnedTasks.map((item) => item.chatId))
      .toEqual(["project-pinned-task"]);
    expect(standaloneArchiveView.pinnedProjects.map((node) => node.project.id))
      .toEqual([projectB.id]);
  });

  it("marks the current sidebar session as selected", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const html = renderToString(
      <I18nProvider language="zh-CN">
        <TaskRow
          task={task("current")}
          isCurrent
          showPreview
          onOpen={() => undefined}
          onContextMenu={() => undefined}
          onPin={() => undefined}
          archiveConfirming={false}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onUnarchive={() => undefined}
          onDeleteArchived={() => undefined}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-current-session="true"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("app-frame-task-row--current");
    expect(source).toContain("currentSessionKey={highlightedSessionKey}");
    expect(source).toContain("isCurrent={props.currentSessionKey === task.sessionKey}");
    expect(source).toContain('data-current-session={props.isCurrent ? "true" : undefined}');
    expect(source).toContain('aria-current={props.isCurrent ? "page" : undefined}');
    expect(source).toContain('"app-frame-task-row--current"');
  });

  it("renders supported IM task rows as channel icon followed by the plain title", () => {
    const html = renderToString(
      <I18nProvider language="zh-CN">
        <TaskRow
          task={task("wechat", { title: "微信用户询问助手身份 · 微信" })}
          isCurrent={false}
          showPreview={false}
          onOpen={() => undefined}
          onContextMenu={() => undefined}
          onPin={() => undefined}
          archiveConfirming={false}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onUnarchive={() => undefined}
          onDeleteArchived={() => undefined}
        />
      </I18nProvider>
    );

    expect(html).toContain('aria-label="微信 logo"');
    expect(html).toContain("微信用户询问助手身份");
    expect(html).not.toContain("微信用户询问助手身份 · 微信");
    expect(html.indexOf('aria-label="微信 logo"')).toBeLessThan(html.indexOf("微信用户询问助手身份"));
  });

  it("aligns IM channel icons to the full text line height", () => {
    const stylesSource = readFileSync(resolve(__dirname, "..", "..", "styles.css"), "utf8");
    const iconBlock = stylesSource.slice(
      stylesSource.indexOf(".im-channel-title-icon {"),
      stylesSource.indexOf(".generic-integration-icon-badge svg")
    );
    const conversationIconBlock = stylesSource.slice(
      stylesSource.indexOf(".agent-conversation-title > .im-channel-title-icon"),
      stylesSource.indexOf(".agent-conversation-scroll")
    );

    expect(iconBlock).toContain("--im-channel-title-icon-size: 18px;");
    expect(iconBlock).toContain("width: var(--im-channel-title-icon-size);");
    expect(iconBlock).toContain("height: var(--im-channel-title-icon-size);");
    expect(iconBlock).toContain(":is(.integration-logo-slot, .channel-integration-icon)");
    expect(iconBlock).toContain("width: 100%;");
    expect(iconBlock).toContain("height: 100%;");
    expect(conversationIconBlock).toContain("--im-channel-title-icon-size: var(--codex-leading-base);");
  });

  it("keeps unsupported channel task titles unchanged", () => {
    const html = renderToString(
      <I18nProvider language="zh-CN">
        <TaskRow
          task={task("slack", { title: "团队消息 · Slack" })}
          isCurrent={false}
          showPreview={false}
          onOpen={() => undefined}
          onContextMenu={() => undefined}
          onPin={() => undefined}
          archiveConfirming={false}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onUnarchive={() => undefined}
          onDeleteArchived={() => undefined}
        />
      </I18nProvider>
    );

    expect(html).toContain("团队消息 · Slack");
    expect(html).not.toContain("im-channel-title-icon");
  });

  it("labels project tasks whose project record or registry is unavailable", () => {
    const unavailableTask = task("unavailable", {
      projectId: "project-a",
      groupProjectId: null,
      cwd: "/projects/alpha",
      missingProject: true
    });
    const renderTask = (projectRegistryState: "ready" | "corrupt") => renderToString(
      <I18nProvider language="zh-CN">
        <TaskRow
          task={unavailableTask}
          isCurrent={false}
          showPreview
          projectRegistryState={projectRegistryState}
          onOpen={() => undefined}
          onContextMenu={() => undefined}
          onPin={() => undefined}
          archiveConfirming={false}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onUnarchive={() => undefined}
          onDeleteArchived={() => undefined}
        />
      </I18nProvider>
    );

    const missingHtml = renderTask("ready");
    const corruptHtml = renderTask("corrupt");
    expect(missingHtml).toContain("项目记录不可用");
    expect(missingHtml).toContain('title="项目记录不可用 · /projects/alpha"');
    expect(corruptHtml).toContain("项目注册表不可用");
    expect(corruptHtml).toContain('title="项目注册表不可用 · /projects/alpha"');
  });

  it("positions the task action menu as a top-level viewport overlay", () => {
    const overlayStyle = resolveSidebarMenuOverlayStyle(
      { left: 196, right: 188, bottom: 424 },
      { width: 512, height: 768 },
      { width: 128, height: 128, margin: 8, gap: 4 }
    );

    expect(overlayStyle).toEqual({
      right: 324,
      top: 428,
      zIndex: 9999
    });
  });

  it("keeps task action menu labels in the desktop i18n tables", () => {
    const menuKeys: MessageKey[] = [
      "appFrame.taskList.actions",
      "appFrame.task.refresh",
      "appFrame.task.hidePreview",
      "appFrame.task.preview",
      "appFrame.task.sort",
      "appFrame.sort.updatedDesc",
      "appFrame.sort.titleAsc"
    ];

    expect(menuKeys.map((key) => zhCNMessages[key])).toEqual([
      "任务列表操作",
      "刷新列表",
      "隐藏预览",
      "预览任务",
      "排序方式",
      "最近更新",
      "标题排序"
    ]);
    expect(menuKeys.map((key) => enUSMessages[key])).toEqual([
      "Task list actions",
      "Refresh list",
      "Hide preview",
      "Preview tasks",
      "Sort",
      "Recently updated",
      "Sort by title"
    ]);
  });

  it("treats thread 404 as a history-open miss without a sidebar alert", () => {
    // Opening a task moved to one module both the sidebar and a project board call.
    const source = readFileSync(resolve(__dirname, "..", "..", "app", "open-agent-task.ts"), "utf8");
    const removedOpenErrorSetter = "setTaskOpen" + "ErrorKey";
    const removedOpenErrorState = "taskOpen" + "ErrorKey";

    expect(source).toContain('MemmyAgentRequestError');
    expect(source).toContain("error instanceof MemmyAgentRequestError && error.status === 404");
    expect(source).toContain("dispatch(agentActions.historyOpenMissing(task.sessionKey, chatId, requestId));");
    expect(source).not.toContain("dispatch(agentActions.transientSendFailed(chatId));");
    expect(source).not.toContain(removedOpenErrorSetter);
    expect(source).not.toContain(removedOpenErrorState);
    expect(source).not.toContain('state.agent.operationErrorsBySurface.sidebar');
  });

  it("queues rapid sidebar mutations as replayable coordinator intents", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).toContain("taskStateCoordinator.enqueueSidebarIntent(intent)");
    expect(source).toContain('kind: "task-patch"');
    expect(source).toContain('kind: "batch-archive"');
    expect(source).not.toContain("sidebarStateRef");
  });

  it("uses a task-list icon for the preview toggle menu item", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).toContain("ListChecks");
    expect(source).toContain("icon={<ListChecks size={13} />}");
    expect(source).toContain('label={props.showPreviews ? t("appFrame.task.hidePreview") : t("appFrame.task.preview")}');
  });

  it("keeps project archive controls in the unified task-list menu", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const projectHeaderBlock = source.slice(
      source.indexOf('title={t("appFrame.projects")}'),
      source.indexOf('title={t("appFrame.tasks")}')
    );
    const projectMenuBlock = source.slice(
      source.indexOf("function ProjectListMoreMenu"),
      source.indexOf("function SidebarMoreMenu")
    );

    expect(projectHeaderBlock).toContain('aria-label={t("appFrame.project.new")}');
    expect(source).toContain('label={t("appFrame.project.showArchived")}');
    expect(projectMenuBlock).toBe("");
  });

  it("opens the new-project dialog from the sidebar button without a picker in between", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const projectHeaderBlock = source.slice(
      source.indexOf('title={t("appFrame.projects")}'),
      source.indexOf('title={t("appFrame.tasks")}')
    );

    // One click goes straight to creating a project: the button calls newProject() and the dialog opens
    // through createOpen in the shared store.
    expect(projectHeaderBlock).toContain("newProject();");
    expect(projectHeaderBlock).not.toContain("setProjectCreateMenuAnchor");
    expect(projectHeaderBlock).not.toContain("SidebarWorkspacePickerMenu");
    expect(source).not.toContain("SidebarWorkspacePickerMenu");
    expect(source).not.toContain("projectCreateMenuAnchor");
    expect(source).not.toContain("projectCreateMenuSize");
    expect(source).not.toContain("app-frame-workspace-picker-menu");
    expect(source).toContain("function newProject()");
    expect(source.match(/requestCreateProject\(\)/gu)).toHaveLength(1);
  });

  it("lands a new project in its own session unless sharing was attempted", () => {
    // Local project: it goes straight to that project's new-session panel, where the title and the project
    // picker both name this project.
    expect(resolveCreatedProjectDestination("local-1", false)).toEqual({
      kind: "newSession",
      target: { kind: "project", projectId: "local-1" }
    });
    // Sharing was attempted (succeeded, failed, or hit the limit): back to the board, where the
    // authorization prompt and the notice both live.
    expect(resolveCreatedProjectDestination("local-1", true)).toEqual({ kind: "board" });
  });

  it("keeps top-level sidebar task menus mutually exclusive", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const toggleTaskListMenuStart = source.indexOf("function toggleTaskListMenu(anchor: SidebarMenuAnchor)");
    const openTaskContextMenuStart = source.indexOf("function openTaskContextMenu");
    const toggleTaskListMenuBlock = source.slice(toggleTaskListMenuStart, openTaskContextMenuStart);
    const openTaskContextMenuBlock = source.slice(openTaskContextMenuStart, source.indexOf("function requestDeleteArchivedTask", openTaskContextMenuStart));

    expect(toggleTaskListMenuBlock).toContain("setTaskContextMenu(null);");
    expect(toggleTaskListMenuBlock).toContain("setArchiveConfirmSessionKey(null);");
    expect(toggleTaskListMenuBlock).toContain("setProjectContextMenu(null);");
    expect(toggleTaskListMenuBlock).toContain("setTaskListMenuAnchor((value) => (value ? null : anchor));");
    expect(toggleTaskListMenuBlock).toContain("setSortMenuOpen(false);");
    expect(openTaskContextMenuBlock).toContain("setTaskListMenuAnchor(null);");
    expect(openTaskContextMenuBlock).toContain("setSortMenuOpen(false);");
    expect(source.match(/toggleTaskListMenu\(sidebarMenuAnchorFromRect/g)).toHaveLength(1);
    expect(source).not.toContain("toggleProjectListMenu");
  });

  it("New Agent opens a local blank draft without calling the backend", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(shouldCreateNewAgentDraft(newAgentDraftState())).toBe(true);
    expect(shouldCreateNewAgentDraft(newAgentDraftState({ blankDraftActive: true }))).toBe(false);
    expect(shouldCreateNewAgentDraft(newAgentDraftState({ composerDraftsByScope: { "draft-3": "未发送" } }))).toBe(false);
    expect(shouldCreateNewAgentDraft(newAgentDraftState({ composerPendingAttachmentsByScope: { "draft-3": [{} as never] } }))).toBe(false);
    expect(source).toContain("function openNewAgent(target?: WebuiSessionTarget)");
    expect(source).toContain("clearFocusedAgentTarget(");
    expect(source).toContain("if (shouldCreateNewAgentDraft(state.agent))");
    expect(source).toContain("dispatch(agentActions.newChatRequested());");
    expect(source).toContain("dispatch(agentActions.blankDraftReopened());");
    expect(source).toContain('dispatch(appActions.navigate("/main"));');
    expect(source).toContain("openNewAgent();");
    expect(source).not.toContain(".newChat(");
  });

  it("does not expose a temporary first-scan sidebar entry", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).not.toContain("openFirstScanFlow");
    expect(source).not.toContain("onboarding.firstScanEntry");
    expect(source).not.toContain("temporary review entry");
  });

  it("shows the improvement plan on the first sidebar interaction (any entry) only for non-BYOK users who have not chosen yet", () => {
    const appFrameSource = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const onboardingSource = readFileSync(resolve(__dirname, "..", "onboarding-page.tsx"), "utf8");

    expect(onboardingSource).toContain("dispatch(appActions.onboardingUpdated(completionPatch));");
    expect(onboardingSource).toContain("dispatch(appActions.navigate(nextRoute));");
    expect(onboardingSource).toContain("productTourStartRoute(includeLogs)");
    expect(onboardingSource).toContain("void persistReportConversationCompletion(completionPatch)");
    // Handles expect.
    expect(appFrameSource).not.toContain("consumeReportTaskDeferredImprovement");
    expect(appFrameSource).not.toContain("triggerDeferredImprovementProgram");
    expect(appFrameSource).not.toContain("DeferredImprovementPending");
    expect(appFrameSource).toContain("function handleFirstSidebarInteraction()");
    expect(appFrameSource).toContain("balance: creditAccount.summary?.account.spendable }");
    expect(appFrameSource).not.toContain("if (targetPath === state.navigation.currentPath)");
    // App frame tests.
    // Handles expect.
    expect(appFrameSource).toContain('if (deferredGuidanceStep !== "armed")');
    expect(appFrameSource).toContain('state.bootstrap?.app.userMode !== "byok" && state.bootstrap?.onboarding.improvementProgram === "unset" ? "improvement" : "product_tour"');
    expect(appFrameSource).toContain("writeDeferredGuidanceStep(storage, firstStep)");
    expect(appFrameSource).toContain("useGuidanceProgress()");
    expect(appFrameSource).toContain("handleFirstSidebarInteraction();");
    expect(appFrameSource).toContain('deferredGuidanceStep === "improvement" && state.bootstrap?.app.userMode !== "byok" && state.bootstrap?.onboarding.improvementProgram === "unset"');
    expect(appFrameSource).toContain('writeDeferredGuidanceStep(storage, "product_tour")');
    expect(appFrameSource).toContain("productTourIncludesLogs");
    expect(appFrameSource).toContain("productTourStartRoute(includeLogs)");
    expect(appFrameSource).toContain("<ImprovementProgramModal");
    expect(appFrameSource).toContain('openExternalUrl(getLegalLinkUrl("data", language, state.bootstrap?.legal))');
    expect(appFrameSource).toContain("function chooseDeferredImprovementProgram(accepted: boolean)");
    expect(appFrameSource).toContain(".setImprovementProgram(accepted)");
    expect(appFrameSource).not.toContain("setShowGuide(true)");
    // Product tour + nickname overlays live on AppRouter (covers /memory & /tools without AppFrame).
    const routerSource = readFileSync(resolve(__dirname, "..", "..", "app", "router.tsx"), "utf8");
    expect(routerSource).toContain("<ProductTourGuide");
    expect(routerSource).toContain('workspaceGuidanceStep === "product_tour"');
    expect(routerSource).toContain("productTourIncludesLogs(state.bootstrap?.onboarding.scanPermission)");
    expect(routerSource).toContain('writeDeferredGuidanceStep(storage, "nickname")');
    expect(routerSource).toContain("clearDeferredGuidanceStep");
    expect(routerSource).toContain("<NicknameModal");
    expect(routerSource).toContain("function submitDeferredNickname()");
    expect(routerSource).toContain("persistNickname({");
    expect(routerSource).toContain('isByok: state.bootstrap?.app.userMode === "byok"');
    expect(routerSource).toContain("buildProductTourStepEvent");
    expect(routerSource).toContain('choice: "viewed"');
    expect(routerSource).toContain('if (result === "skipped")');
    expect(routerSource).toContain('choice: "skipped"');
    expect(routerSource).not.toContain('choice: "completed"');
    expect(routerSource).toContain('step: "nickname"');
    expect(routerSource).toContain("buildOnboardingCompletedEvent(scanPermission)");
    expect(routerSource).not.toContain("buildProductTourStepViewedEvent");
    expect(routerSource).not.toContain('step: "product_tour"');
    expect(appFrameSource).toContain("buildOnboardingStepCompletedEvent");
    expect(appFrameSource).toContain('step: "improvement_program"');
  });

  it("never shows the improvement plan modal in BYOK mode", () => {
    // App frame tests.
    // Definition for app frame source.
    const appFrameSource = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    // Handles expect.
    expect(appFrameSource).toContain('state.bootstrap?.app.userMode !== "byok" && state.bootstrap?.onboarding.improvementProgram === "unset" ? "improvement" : "product_tour"');
    // Handles expect.
    expect(appFrameSource).toContain('deferredGuidanceStep === "improvement" && state.bootstrap?.app.userMode !== "byok" && state.bootstrap?.onboarding.improvementProgram === "unset"');
  });

  it("does not keep New Agent highlighted while a session is current", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).toContain('(!state.agent.currentSessionKey && !props.recordingActive)');
  });

  it("keeps account and settings as separate sidebar actions without an update", () => {
    const html = renderToString(
      <AppProviders>
        <AppFrame title="测试页面">
          <div>工作区</div>
        </AppFrame>
      </AppProviders>
    );
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).toContain("function openSettingsFromSidebar()");
    expect(html).toContain('class="app-frame-sidebar-footer--button app-frame-sidebar-footer-account"');
    expect(html).toContain("app-frame-profile-settings-button");
    expect(source).toContain("<SidebarMobileConnect />");
    expect(html).toContain('aria-label="设置"');
    expect(html).toContain('data-icon="user"');
    expect(html).toContain('data-icon="settings-2"');
    expect(source).not.toContain('className={`app-frame-profile-settings shrink-0 inline-flex items-center justify-center transition-colors cursor-pointer');
  });

  it("resolves account footer update states for the inline update button", () => {
    const t = zhTestTranslate;

    expect(resolveSidebarUpdateAction(null, t)).toBeNull();
    expect(resolveSidebarUpdateAction(updateViewModel({ phase: "idle" }), t)).toBeNull();
    expect(resolveSidebarUpdateAction(updateViewModel({ phase: "available" }), t)).toMatchObject({
      kind: "available",
      label: "更新",
      disabled: false
    });
    expect(resolveSidebarUpdateAction(updateViewModel({
      phase: "downloading",
      downloadProgress: {
        downloadUrl: "https://updates.example.com/Memmy.dmg",
        filePath: "/tmp/Memmy.dmg",
        transferredBytes: 12,
        totalBytes: 100,
        percent: 12.3
      }
    }), t)).toMatchObject({
      kind: "downloading",
      label: "12%",
      disabled: true
    });
    expect(resolveSidebarUpdateAction(updateViewModel({ phase: "installing" }), t)).toMatchObject({
      kind: "installing",
      label: "正在安装",
      disabled: true
    });
    expect(resolveSidebarUpdateAction(updateViewModel({ phase: "prepared" }), t)).toMatchObject({
      kind: "prepared",
      label: "重启",
      disabled: false
    });
  });

  it("settingsNav replaces the main sidebar with settings section links", () => {
    const html = renderToString(
      <AppProviders>
        <AppFrame
          title="设置"
          settingsNav={{
            activeTab: "model",
            onSelectTab: () => undefined
          }}
        >
          <div>设置内容</div>
        </AppFrame>
      </AppProviders>
    );

    expect(html).toContain('id="settings-tab-account"');
    expect(html).toContain('id="settings-tab-model"');
    expect(html).toContain('id="settings-tab-tokens"');
    expect(html).toContain('id="settings-tab-preferences"');
    expect(html).toContain('id="settings-tab-about"');
    expect(html.indexOf('id="settings-tab-computer-use"')).toBeLessThan(html.indexOf('记忆管理'));
    expect(html.indexOf('记忆管理')).toBeLessThan(html.indexOf('id="settings-tab-about"'));
    expect(html).toContain("账户");
    expect(html).toContain("模型配置");
    expect(html).toContain("Token 用量");
    expect(html).toContain("偏好");
    expect(html).toContain("关于");
    expect(html).toContain("memory-page-back-button");
    expect(html).toContain("账户");
    expect(html).toContain("模型配置");
    expect(html).toContain("Token 用量");
    expect(html).toContain("偏好");
    expect(html).toContain("关于");
    expect(html).not.toContain("app-frame-task-list");
    expect(html).not.toContain("app-frame-sidebar-footer");
  });

  it("keeps sidebar account settings icon pinned to the footer right edge", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const styles = readFileSync(resolve(__dirname, "..", "..", "styles.css"), "utf8");
    const profileTextRule = styles.match(/\.app-frame-profile-text\s*\{[^}]*\}/)?.[0] ?? "";

    expect(source).toContain('className="flex w-full min-w-0 items-center gap-2.5 px-2 py-1.5"');
    expect(profileTextRule).toContain("flex: 1 1 auto;");
    expect(profileTextRule).not.toContain("flex: 0 1 146px;");
  });

  it("only highlights a sidebar session on the main route", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).toContain('const highlightedSessionKey = state.navigation.currentPath === "/main" ? state.agent.currentSessionKey : null;');
    expect(source).toContain("currentSessionKey={highlightedSessionKey}");
    expect(source).not.toContain("currentSessionKey={state.agent.currentSessionKey}");
  });

  it("deleting an archived main conversation also removes matching pet TaskBus sessions", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).toContain('import { useTaskBus } from "../lib/task-bus.js";');
    expect(source).toContain("const taskBus = useTaskBus();");
    expect(source).toContain("taskBus.removeTasksBySessionIds([task.chatId, task.sessionKey]);");
  });

  it("opens a New Agent draft after deleting the current archived conversation", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const handlerStart = source.indexOf("async function confirmDeleteArchivedTask()");
    expect(handlerStart).toBeGreaterThanOrEqual(0);
    const handler = source.slice(handlerStart, source.indexOf("return (", handlerStart));

    expect(handler).toContain("const deletingCurrentTask =");
    expect(handler).toContain("task.sessionKey === state.agent.currentSessionKey");
    expect(handler).toContain("task.chatId === state.agent.currentChatId");
    expect(handler).toContain("await clients.memmyAgent.deleteSession(task.sessionKey);");
    expect(handler).toContain("taskBus.removeTasksBySessionIds([task.chatId, task.sessionKey]);");
    expect(handler).toMatch(/if \(deletingCurrentTask\) \{\s+openNewAgent\(\);\s+\}/);

    const deleteIndex = handler.indexOf("await clients.memmyAgent.deleteSession(task.sessionKey);");
    const openNewAgentIndex = handler.indexOf("if (deletingCurrentTask)");
    const refreshIndex = handler.indexOf("await refreshAgentTasks();");
    expect(deleteIndex).toBeGreaterThan(handler.indexOf("const deletingCurrentTask ="));
    expect(openNewAgentIndex).toBeGreaterThan(deleteIndex);
    expect(refreshIndex).toBeGreaterThan(openNewAgentIndex);
  });

  it("删除侧栏桌宠入口", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).not.toContain('t("nav.pet")');
    expect(source).not.toContain("function enterPetMode");
    expect(source).not.toContain("onClick={enterPetMode}");
  });

  it("renames conversations through the session API instead of sidebar title overrides", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const renameBlock = source.slice(source.indexOf("async function renameTask"), source.indexOf("function pinTask"));

    expect(renameBlock).toContain("clients.memmyAgent.renameSession(task.sessionKey, trimmedTitle)");
    expect(renameBlock).toContain("await saveSidebarStateForTask(task, { title: null });");
    expect(renameBlock).toContain("await refreshAgentTasks();");
    expect(renameBlock).not.toContain("{ title: nextTitle }");
  });

  it("collects the new title through inline rename instead of window.prompt", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    // Handles expect.
    expect(source).not.toContain("window.prompt");
    expect(source).toContain("function beginTaskRename(task: AgentTaskView)");
    expect(source).toContain("setInlineRename({ sessionKey: task.sessionKey, original: task.title });");
    expect(source).toContain("onRenameTask={beginTaskRename}");
    expect(source).toContain("<SidebarInlineRenameInput");
    expect(source).toContain('ariaLabel={t("appFrame.renameTaskPrompt")}');
    expect(source).toContain("isComposingKeyboardEvent(event)");
  });

  it("portals task and project context menus above the main content", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const taskMenuBlock = source.slice(
      source.indexOf("function TaskContextMenu"),
      source.indexOf("function ProjectContextMenu")
    );
    const projectMenuBlock = source.slice(
      source.indexOf("function ProjectContextMenu"),
      source.indexOf("function MenuButton")
    );

    expect(taskMenuBlock).toContain("return createPortal(menu, document.body);");
    expect(projectMenuBlock).toContain("return createPortal(menu, document.body);");
  });

  it("disables empty project archive actions and gives every project action an icon", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const projectMenuBlock = source.slice(
      source.indexOf("function ProjectContextMenu"),
      source.indexOf("function MenuButton")
    );
    const menuButtonBlock = source.slice(
      source.indexOf("function MenuButton"),
      source.indexOf("function SidebarProfileTextLine")
    );

    expect(projectMenuBlock).toContain("archiveTaskCount: number;");
    expect(projectMenuBlock).toContain("icon={<Pin size={13} />}");
    expect(projectMenuBlock).toContain("icon={<CheckCheck size={13} />}");
    expect(projectMenuBlock).toContain("disabled={props.archiveTaskCount === 0}");
    expect(menuButtonBlock).toContain("disabled?: boolean;");
    expect(menuButtonBlock).toContain("disabled={props.disabled}");
  });

  it("counts only active tasks belonging to the selected project", () => {
    expect(countProjectTasksToArchive([
      task("active-a", { projectId: "project-a" }),
      task("archived-a", { projectId: "project-a", archived: true }),
      task("active-b", { projectId: "project-b" }),
      task("standalone")
    ], "project-a")).toBe(1);
    expect(countProjectTasksToArchive([
      task("archived-a", { projectId: "project-a", archived: true }),
      task("active-b", { projectId: "project-b" })
    ], "project-a")).toBe(0);
  });

  it("keeps pointer-anchored context menus inside every viewport edge", () => {
    const size = { width: 176, height: 200, margin: 8, gap: 0 };

    expect(resolveSidebarContextMenuPlacement(
      { x: 220, y: 610 },
      { width: 1280, height: 768 },
      size
    )).toEqual({ left: 220, top: 560 });
    expect(resolveSidebarContextMenuPlacement(
      { x: -20, y: -40 },
      { width: 1280, height: 768 },
      size
    )).toEqual({ left: 8, top: 8 });
    expect(resolveSidebarContextMenuPlacement(
      { x: 1260, y: 740 },
      { width: 1280, height: 768 },
      size
    )).toEqual({ left: 1096, top: 560 });
  });

  it("opens the new-project dialog without changing the page behind it", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const createBlock = source.slice(
      source.indexOf("function newProject()"),
      source.indexOf("async function updateProject(")
    );
    // Creating a project used to jump to the board first, so the window behind the dialog belonged to some
    // other project. The dialog is a dialog; it must not move the page.
    expect(createBlock).toContain("requestCreateProject()");
    expect(createBlock).not.toContain("navigate(");
    expect(createBlock).not.toContain("/collab");
  });

  it("keeps a taller project menu inside the window as well", () => {
    // A shared project's menu has two more items than a local one, so it is taller than the size the clamp
    // was written for; the placement must still keep the last item reachable.
    const short = { width: 240, height: 196, margin: 8, gap: 4 };
    const tall = { ...short, height: 292 };
    const viewport = { width: 1280, height: 700 };
    const point = { x: 120, y: 640 };

    // With the estimate the menu's bottom would sit below the window.
    expect(resolveSidebarContextMenuPlacement(point, viewport, short).top).toBe(496);
    // With its real height it moves up so the whole menu stays visible.
    expect(resolveSidebarContextMenuPlacement(point, viewport, tall).top).toBe(400);
    expect(400 + tall.height + tall.margin).toBeLessThanOrEqual(viewport.height);
  });

  it("keeps project mutations pending until the backend commits", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const updateBlock = source.slice(
      source.indexOf("async function updateProject"),
      source.indexOf("async function revealProject")
    );

    expect(updateBlock).toContain("): Promise<boolean> {");
    expect(updateBlock).toContain("return false;");
    expect(updateBlock).toContain("return true;");
    expect(updateBlock).toContain("setProjectMutationId(operationId);");
    expect(updateBlock).toContain("setProjectMutationId((current) => current === operationId ? null : current);");
  });

  it("keeps project removal confirmation locked while delete outcome is pending", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const removeDialogBlock = source.slice(
      source.indexOf("open={removeProject != null}"),
      source.indexOf("open={archiveProject != null}")
    );

    expect(removeDialogBlock).toContain("confirmDisabled={projectMutationId != null}");
    expect(removeDialogBlock).toContain("if (projectMutationId == null) {");
    expect(removeDialogBlock).toContain("setRemoveProjectId(null);");
  });

  it("resolves the visible sidebar ancestors for explicitly opened tasks", () => {
    const unpinnedProject = project("project-a");
    const pinnedProject = project("project-b", true);

    expect(resolveTaskAncestorGroupKeys(task("standalone"), [unpinnedProject], false))
      .toEqual(["standalone"]);
    expect(resolveTaskAncestorGroupKeys(
      task("project-task", { projectId: unpinnedProject.id, groupProjectId: unpinnedProject.id }),
      [unpinnedProject],
      false
    )).toEqual(["projects", `project:${unpinnedProject.id}`]);
    expect(resolveTaskAncestorGroupKeys(
      task("pinned-project-task", { projectId: pinnedProject.id, groupProjectId: pinnedProject.id }),
      [pinnedProject],
      false
    )).toEqual(["pinned", `project:${pinnedProject.id}`]);
    expect(resolveTaskAncestorGroupKeys(
      task("individually-pinned", {
        pinned: true,
        projectId: unpinnedProject.id,
        groupProjectId: unpinnedProject.id
      }),
      [unpinnedProject],
      false
    )).toEqual(["pinned"]);
    expect(resolveTaskAncestorGroupKeys(
      task("archived", { archived: true, projectId: pinnedProject.id, groupProjectId: pinnedProject.id }),
      [pinnedProject],
      true
    )).toEqual(["projects", `project:${pinnedProject.id}`]);
  });

  it("opens inline rename when a non-archived sidebar session is double-clicked", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).toContain("onRenameTask={beginTaskRename}");
    expect(source).toContain("onRename={() => props.onRenameTask(task)}");
    expect(source).toContain("onDoubleClick={(event) => {");
    expect(source).toContain("if (archived || !props.onRename)");
    expect(source).toContain("event.preventDefault();");
    expect(source).toContain("event.stopPropagation();");
    expect(source).toContain("props.onRename();");
  });

  it("syncs task running and new scheduled-message unread state globally back to pet TaskBus sessions", () => {
    const source = readFileSync(resolve(__dirname, "..", "..", "app", "agent-runtime-bridge.tsx"), "utf8");

    expect(source).toContain("const { syncAgentTaskStatuses } = useTaskBus();");
    expect(source).toContain("syncAgentTaskStatuses({");
    expect(source).toContain("sessionIds: [task.chatId, task.sessionKey]");
    expect(source).toContain("isRunning: task.runStartedAt != null");
    expect(source).toContain("completedUnseen: task.completedUnseen");
    expect(source).toContain("proactiveUnseenAt: state.agent.proactiveDeliveredAtByChatId[task.chatId]");
  });

  it("uses the shared confirm dialog for deleting archived conversations", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).toContain('import { ConfirmDialog } from "../components/confirm-dialog.js";');
    expect(source).toContain("<ConfirmDialog");
    expect(source).toContain('title={t("appFrame.deleteArchivedTitle")}');
    expect(source).toContain('message={deleteConfirmTask ? t("appFrame.deleteArchivedConfirm"');
    expect(source).toContain('cancelLabel={t("dialog.cancel")}');
    expect(source).toContain('confirmLabel={t("dialog.ok")}');
    expect(source).toContain('confirmVariant="danger"');
    expect(source).not.toContain('iconPose=');
    expect(source).not.toContain('tone="danger"');
    expect(source).not.toContain("window.confirm");
  });

  it("加入社区入口已移出主侧边栏，改由设置页承接", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).not.toContain("welcome.joinCommunity");
    expect(source).not.toContain("community-popover");
    expect(source).not.toContain("CommunityLink");
  });

  it("renders archive as an inline confirmation instead of a modal-style action", () => {
    const idleHtml = renderToString(
      <I18nProvider language="zh-CN">
        <TaskArchiveInlineAction
          task={task("normal")}
          confirming={false}
          onPin={() => undefined}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onCancelArchive={() => undefined}
        />
      </I18nProvider>
    );
    const confirmHtml = renderToString(
      <I18nProvider language="zh-CN">
        <TaskArchiveInlineAction
          task={task("normal")}
          confirming
          onPin={() => undefined}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onCancelArchive={() => undefined}
        />
      </I18nProvider>
    );
    const englishIdleHtml = renderToString(
      <I18nProvider language="en-US">
        <TaskArchiveInlineAction
          task={task("normal")}
          confirming={false}
          onPin={() => undefined}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onCancelArchive={() => undefined}
        />
      </I18nProvider>
    );

    expect(idleHtml).toContain('aria-label="置顶对话"');
    expect(idleHtml).not.toContain('title="置顶对话"');
    expect(idleHtml).toContain('aria-label="归档对话"');
    expect(idleHtml).not.toContain('title="归档对话"');
    expect(idleHtml).toContain('aria-describedby="app-tooltip-singleton"');
    expect(englishIdleHtml).toContain('aria-label="Pin conversation"');
    expect(englishIdleHtml).not.toContain('title="Archive conversation"');
    expect(idleHtml).toContain('data-icon="pin"');
    expect(idleHtml).toContain('data-icon="archive"');
    expect(idleHtml).not.toContain("确认");
    expect(confirmHtml).toContain('aria-label="确认归档"');
    expect(confirmHtml).toContain("确认");
    expect(confirmHtml).not.toContain('title="确认归档"');
    expect(confirmHtml).not.toContain('aria-label="归档对话"');
    expect(confirmHtml).not.toContain('data-icon="archive"');
    expect(confirmHtml).not.toContain('data-icon="pin"');
  });

  it("renders current, running, and completed-unseen task row states", () => {
    const runningHtml = renderToString(
      <I18nProvider language="zh-CN">
        <TaskRow
          task={task("running", { runStartedAt: 1780732800 })}
          isCurrent
          showPreview
          onOpen={() => undefined}
          onContextMenu={() => undefined}
          onPin={() => undefined}
          archiveConfirming={false}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onUnarchive={() => undefined}
          onDeleteArchived={() => undefined}
        />
      </I18nProvider>
    );
    const completedHtml = renderToString(
      <I18nProvider language="zh-CN">
        <TaskRow
          task={task("done", { completedUnseen: true })}
          isCurrent={false}
          showPreview
          onOpen={() => undefined}
          onContextMenu={() => undefined}
          onPin={() => undefined}
          archiveConfirming={false}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onUnarchive={() => undefined}
          onDeleteArchived={() => undefined}
        />
      </I18nProvider>
    );

    expect(runningHtml).toContain('aria-current="page"');
    expect(runningHtml).toContain("app-frame-task-row--current");
    expect(runningHtml).toContain('aria-label="正在执行"');
    expect(runningHtml).toContain('data-icon="loader-2"');
    expect(runningHtml).toContain("animate-spin");
    expect(runningHtml).toContain("shrink-0 w-4 h-4 inline-flex");
    expect(runningHtml).not.toContain('aria-label="归档对话"');
    expect(completedHtml).toContain('aria-label="已完成，打开查看"');
    expect(completedHtml).toContain("--color-warning");
  });

  it("keeps archived task row actions hidden until hover", () => {
    const archivedHtml = renderToString(
      <I18nProvider language="zh-CN">
        <TaskRow
          task={task("archived", { archived: true })}
          isCurrent={false}
          showPreview
          onOpen={() => undefined}
          onContextMenu={() => undefined}
          onPin={() => undefined}
          archiveConfirming={false}
          onRequestArchive={() => undefined}
          onConfirmArchive={() => undefined}
          onUnarchive={() => undefined}
          onDeleteArchived={() => undefined}
        />
      </I18nProvider>
    );
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(archivedHtml).not.toContain('aria-label="删除已归档对话"');
    expect(archivedHtml).not.toContain('title="删除已归档对话"');
    expect(archivedHtml).not.toContain('data-icon="trash-2"');
    expect(source).toContain('label={t("appFrame.task.deleteArchived")} danger onClick={props.onDeleteArchived}');
    expect(source).toContain("<Trash2 size={14} />");
  });

  it("keeps inline task action icons and confirmation text centered", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    expect(source).toContain("const [isTaskRowHovered, setIsTaskRowHovered] = useState(false);");
    expect(source).toContain("const hasTaskStatus = props.task.runStartedAt != null || props.task.completedUnseen;");
    expect(source).toContain("const showHoverActions = !renaming && (isTaskRowHovered || props.archiveConfirming);");
    expect(source).toContain('"app-frame-task-row",');
    expect(source).toContain("onMouseEnter={() => setIsTaskRowHovered(true)}");
    expect(source).toContain("onMouseLeave={() => setIsTaskRowHovered(false)}");
    expect(source).toContain('className="app-frame-task-row__trail"');
    expect(source).toContain('className="shrink-0 w-4 h-4 inline-flex');
    expect(source).toContain("showHoverActions ? (");
    expect(source).toContain("<TaskStatusIndicator task={props.task} />");
    expect(source).toContain('label={t("appFrame.task.archive")}');
    expect(source).not.toContain("group-hover:hidden");
    expect(source).not.toContain("group-hover:block");
    expect(source).not.toContain("pointer-events-none absolute inset-0");
    expect(source).not.toContain("group-hover:pointer-events-auto");
    expect(source).toContain("rounded-input text-center leading-none hover:bg-background-paper/80");
    expect(source).toContain('import { Tooltip } from "../components/tooltip.js";');
    expect(source).toContain("<Tooltip content={props.label}>");
    expect(source).toContain('className="app-frame-task-confirm"');
  });

  it("keeps task list styling aligned with Codex sidebar typography", () => {
    const appFrameSource = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const stylesSource = readFileSync(resolve(__dirname, "..", "..", "styles.css"), "utf8");

    expect(appFrameSource).toContain("app-frame-task-section-header");
    expect(appFrameSource).toContain('className="space-y-0.5"');
    expect(appFrameSource).toContain('className="app-frame-task-row__main"');
    expect(appFrameSource).toContain("app-frame-task-title");
    expect(appFrameSource).toContain("app-frame-task-preview");
    expect(appFrameSource).not.toContain("onToggleCollapsed");
    expect(appFrameSource).not.toContain("opacity-0 transition-opacity group-hover:opacity-100");
    expect(appFrameSource).toContain("hideWhenEmpty");
    expect(stylesSource).toContain(".app-frame-task-section-header");
    expect(stylesSource).toContain(".app-frame-task-title");
    expect(stylesSource).toContain("font-size: 13px;");
    expect(stylesSource).not.toContain(".task-section-header");
    expect(stylesSource).not.toContain(".task-row-actions");
  });

  it("aligns project and standalone rows while keeping only project tasks indented", () => {
    const appFrameSource = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const stylesSource = readFileSync(resolve(__dirname, "..", "..", "styles.css"), "utf8");
    const treeSectionBlock = appFrameSource.slice(
      appFrameSource.indexOf("function ProjectTreeSection"),
      appFrameSource.indexOf("function ProjectRow")
    );
    const projectRowBlock = appFrameSource.slice(
      appFrameSource.indexOf("function ProjectRow"),
      appFrameSource.indexOf("function TaskSection")
    );
    const taskRowBlock = appFrameSource.slice(
      appFrameSource.indexOf("export function TaskRow"),
      appFrameSource.indexOf("function TaskStatusIndicator")
    );

    expect(treeSectionBlock).toContain("app-frame-task-section-header__title min-w-0");
    expect(treeSectionBlock).toContain("app-frame-task-section-header__toggle-icon shrink-0");
    expect(treeSectionBlock.indexOf("app-frame-task-section-header__title"))
      .toBeLessThan(treeSectionBlock.indexOf("app-frame-task-section-header__toggle-icon"));
    expect(projectRowBlock).toContain('className="app-frame-project-row__main"');
    expect(projectRowBlock).toContain("app-frame-project-title");
    expect(projectRowBlock).toContain("<ChevronRight");
    expect(projectRowBlock).toContain("<ChevronDown");
    expect(taskRowBlock).toContain('depth === 1 ? "app-frame-task-row--depth-1" : ""');
    expect(stylesSource).toContain(".app-frame-task-row--depth-1 .app-frame-task-row__main {");
    expect(stylesSource).toContain("padding-left: var(--sidebar-title-inset);");
  });

  it("finds the local project that takes over a deleted shared project's sessions", () => {
    // Deleting a shared project must keep its sessions as local tasks. When another local project already runs
    // in the same folder, those sessions belong there; otherwise the carrier itself stays as the local project.
    const carrier = { id: "carrier", name: "MemOS产品", rootPath: "/Users/me/MemOS-WorkSpace", pinned: false, createdAt: "2026-01-01T00:00:00.000Z" };
    const neighbour = { id: "local", name: "MemOS-WorkSpace", rootPath: "/Users/me/MemOS-WorkSpace/", pinned: false, createdAt: "2026-02-01T00:00:00.000Z" };
    const elsewhere = { id: "other", name: "other", rootPath: "/Users/me/elsewhere", pinned: false, createdAt: "2026-03-01T00:00:00.000Z" };
    const pick = (projects: typeof carrier[]) => projects.find((project) => (
      project.id !== carrier.id && sameWorkspacePath(project.rootPath, carrier.rootPath)
    )) ?? null;

    expect(pick([carrier, neighbour, elsewhere])?.id).toBe("local");
    // Same folder, so a trailing separator must not hide it.
    expect(pick([carrier])).toBeNull();
    expect(pick([carrier, elsewhere])).toBeNull();
  });

  it("keeps a shared project's removal behind stopping the share", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");

    // The board opens by clicking the row, so the menu only carries project actions.
    expect(source).not.toContain("appFrame.project.openBoard");
    // Stopping sharing is the only way out of a shared project: removing it locally would orphan the cloud record.
    expect(source).toContain('label={t("appFrame.project.stopSharing")}');
    // A project shared by the current account cannot be removed from the menu.
    expect(source).toContain("canRemove={!sharedLocalProjectIds.has(projectContextMenu.projectId)}");
    // Switching accounts hides the fact that someone else shared it, so the backend blocks removal by
    // scanning bindings across all accounts; a project that became shared while the menu was open lands
    // here too.
    expect(source).toContain("if (sharedLocalProjectIds.has(projectId)) {");
    // A cloud project bound to a removed local project gets a local project back, as if never bound.
    expect(source).toContain("projectsWithoutLocalProject(collabSnapshot.projects");
  });

  it("lets members leave a shared project instead of stopping the owner's share", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const menu = source.slice(source.indexOf("function ProjectContextMenu"), source.indexOf("function MenuButton"));

    // Members live in the board's invite dialog, not the project menu; only the owner stops sharing,
    // everyone else leaves the project.
    expect(menu).not.toContain('appFrame.project.members');
    expect(menu).toContain('props.sharedRole !== "owner"');
    expect(menu.indexOf('t("appFrame.project.leave")')).toBeGreaterThan(-1);
    expect(menu.indexOf('t("appFrame.project.leave")')).toBeLessThan(menu.indexOf('t("appFrame.project.stopSharing")'));
    // A folder chosen when joining gets a project record of its own, so no local project and its tasks are adopted.
    expect(source).toContain('{ mode: "existing", path: directory.localDirectory, name: project.name, allowShared: true }');
  });

  it("renames a project from its menu, and only the owner renames a shared one", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const menu = source.slice(source.indexOf("function ProjectContextMenu"), source.indexOf("function MenuButton"));

    expect(menu).toContain('label={t("appFrame.project.rename")}');
    // A member reads the owner's name; a local project is always this person's to rename.
    expect(source).toContain("return !shared || shared.role === \"owner\";");
    // A shared project renames the cloud first, so every member reads the new name, then the local record follows.
    expect(source).toContain("await collabClient.renameProject(shared.id, name)");
    expect(source).toContain("await updateProject(project.id, { name });");
  });

  it("keeps one project row with separate expand and open hit areas", () => {
    const appFrameSource = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    // Sharing is a property of a project, not a second kind of row: the cloud row is gone.
    expect(appFrameSource).not.toContain("OnlineProjectRow");
    const rowBlock = appFrameSource.slice(
      appFrameSource.indexOf("function ProjectRow(props: {"),
      appFrameSource.indexOf("function TaskSection(props: {")
    );

    // The arrow expands the project's sessions, and only the rest of the row opens the board.
    expect(rowBlock).toContain("app-frame-project-row__toggle");
    expect(rowBlock).toContain("props.onToggle()");
    expect(rowBlock).toContain("props.onOpenBoard()");
    expect(rowBlock).toContain("app-frame-project-row__main");
    // Sharing is not a row badge: the row carries no extra mark, only the project and its actions.
    expect(rowBlock).not.toContain("app-frame-project-row__shared");
  });

  it("uses one font size and hover-only top-level disclosure icons", () => {
    const stylesSource = readFileSync(resolve(__dirname, "..", "..", "styles.css"), "utf8");
    const typographyBlock = stylesSource.slice(
      stylesSource.indexOf(".app-frame-project-title,"),
      stylesSource.indexOf(".app-frame-task-section-header__title")
    );
    const toggleBlock = stylesSource.slice(
      stylesSource.indexOf(".app-frame-task-section-header__toggle-icon"),
      stylesSource.indexOf(".app-frame-task-section-header__actions")
    );

    expect(typographyBlock).toContain(".app-frame-project-title,");
    expect(typographyBlock).toContain(".app-frame-task-title {");
    expect(typographyBlock).toContain("font-size: 14px;");
    expect(typographyBlock).toContain("line-height: 21px;");
    expect(toggleBlock).toContain("opacity: 0;");
    expect(toggleBlock).toContain(".app-frame-task-section-header:hover .app-frame-task-section-header__toggle-icon");
    expect(toggleBlock).toContain(".app-frame-task-section-header:focus-within .app-frame-task-section-header__toggle-icon");
    expect(toggleBlock).toContain("opacity: 0.55;");
  });

  it("renders task icon tooltips as light fixed overlays", () => {
    const styles = readFileSync(resolve(__dirname, "..", "..", "styles.css"), "utf8");
    const tooltipBlock = styles.slice(styles.indexOf(".app-tooltip {"), styles.indexOf(".app-tooltip--top"));

    expect(tooltipBlock).toContain("position: fixed;");
    expect(tooltipBlock).toContain("z-index: 1000;");
    expect(tooltipBlock).toContain("var(--color-background-paper)");
    expect(tooltipBlock).not.toContain("var(--color-text-ink) 94%");
  });

  it("groups active tasks by time buckets (today, yesterday, last 7 days, older)", () => {
    const now = new Date("2026-07-02T14:00:00+08:00");
    const groups = groupTasksByTime([
      task("today-1", { title: "今天的任务", updatedAt: "2026-07-02T10:00:00+08:00" }),
      task("today-2", { title: "今天的另一个", updatedAt: "2026-07-02T01:00:00+08:00" }),
      task("yesterday", { title: "昨天的任务", updatedAt: "2026-07-01T18:00:00+08:00" }),
      task("week", { title: "三天前", updatedAt: "2026-06-29T12:00:00+08:00" }),
      task("older", { title: "很久以前", updatedAt: "2026-06-20T12:00:00+08:00" }),
      task("no-date", { title: "无日期", updatedAt: null })
    ], now);

    expect(groups.map((g) => g.labelKey)).toEqual([
      "appFrame.timeGroup.today",
      "appFrame.timeGroup.yesterday",
      "appFrame.timeGroup.last7days",
      "appFrame.timeGroup.older"
    ]);
    expect(groups[0]!.tasks.map((t) => t.chatId)).toEqual(["today-1", "today-2"]);
    expect(groups[1]!.tasks.map((t) => t.chatId)).toEqual(["yesterday"]);
    expect(groups[2]!.tasks.map((t) => t.chatId)).toEqual(["week"]);
    expect(groups[3]!.tasks.map((t) => t.chatId)).toEqual(["older", "no-date"]);
  });

  it("returns empty array when no active tasks exist", () => {
    expect(groupTasksByTime([])).toEqual([]);
  });

  it("uses app userMode as the sidebar account source of truth", () => {
    const accountState = appReducer(
      appReducer(createInitialAppState(), appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "account" } }, "/settings")),
      appActions.accountUpdated({ nickname: "", email: "" })
    );
    const byokState = appReducer(
      appReducer(createInitialAppState(), appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "byok" } }, "/settings")),
      appActions.accountUpdated({ nickname: "" })
    );

    expect(resolveSidebarAccountSummary(accountState, sidebarLabels())).toEqual({
      name: "未登录",
      meta: "未绑定手机号或邮箱"
    });
    // Handles expect.
    expect(resolveSidebarAccountSummary(byokState, sidebarLabels())).toEqual({
      name: "Memmy",
      meta: "API Key 模式"
    });
  });

  it("shows the persisted local nickname in BYOK sidebar account mode", () => {
    // App frame tests.
    // Definition for byok named state.
    const byokNamedState = appReducer(
      appReducer(createInitialAppState(), appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "byok" } }, "/settings")),
      appActions.accountUpdated({ nickname: "悠然麦穗" })
    );

    expect(resolveSidebarAccountSummary(byokNamedState, sidebarLabels())).toEqual({
      name: "悠然麦穗",
      meta: "API Key 模式"
    });
  });

  it("shows phone or email in sidebar account mode", () => {
    const phoneState = appReducer(
      appReducer(createInitialAppState(), appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "account" } }, "/settings")),
      appActions.accountUpdated({ nickname: "", email: "", phoneNumber: "13800138000" })
    );
    const emailState = appReducer(
      appReducer(createInitialAppState(), appActions.bootstrapLoaded({ ...mockBootstrap, app: { ...mockBootstrap.app, userMode: "account" } }, "/settings")),
      appActions.accountUpdated({ nickname: "", email: "grace@example.com", phoneNumber: null })
    );

    expect(resolveSidebarAccountSummary(phoneState, sidebarLabels())).toEqual({
      name: "138****8000",
      meta: "138****8000"
    });
    expect(resolveSidebarAccountSummary(emailState, sidebarLabels())).toEqual({
      name: "g***@example.com",
      meta: "g***@example.com"
    });
  });

  it("truncates account display text by visual character width", () => {
    expect(truncateAccountDisplayText("悠然麦穗春日记忆助手版", 10)).toEqual({
      text: "悠然麦穗春日记忆助手…",
      truncated: true
    });
    expect(truncateAccountDisplayText("abcdefghijklmnopqrstu", 10)).toEqual({
      text: "abcdefghijklmnopqrst…",
      truncated: true
    });
    expect(truncateAccountDisplayText("Grace用户123", 5)).toEqual({
      text: "Grace用户1…",
      truncated: true
    });
    expect(truncateAccountDisplayText("悠然麦穗", 10)).toEqual({
      text: "悠然麦穗",
      truncated: false
    });
  });

  it("rereads projects while a join request is pending, and stops when none remain", () => {
    const source = readFileSync(resolve(__dirname, "..", "app-frame.tsx"), "utf8");
    const poll = source.slice(
      source.indexOf("pendingApplicationCount"),
      source.indexOf("const recheckPendingApplication")
    );

    expect(poll).toContain("if (!collabClient || !collabEnabled || !state.account.userId || pendingApplicationCount === 0) return;");
    expect(poll).toContain("document.visibilityState === \"hidden\"");
    expect(poll).toContain("void loadCollabProjects(collabClient)");
    // Approval happens in the cloud and nothing is pushed locally, so a rhythm of a few seconds means
    // the person never has to refresh.
    expect(source).toContain("const COLLAB_APPLICATION_POLL_MS = 4_000;");
    expect(poll).toContain("COLLAB_APPLICATION_POLL_MS");
    expect(poll).toContain("window.clearInterval(timer)");
    // Coming back from another application also triggers a read at once, instead of waiting for the next
    // 30 seconds.
    expect(source).toContain('document.addEventListener("visibilitychange", onVisibilityChange)');
  });

  it("announces a reviewed application once, and only while it still holds", () => {
    const approved = { projectId: "cloud-1", projectName: "Memmy 开发", status: "approved" as const, decidedAt: "2026-10-29T02:00:00.000Z" };
    const rejected = { projectId: "cloud-2", projectName: "旧项目", status: "rejected" as const, decidedAt: "2026-10-29T03:00:00.000Z" };
    const decisions = [approved, rejected];

    // Approved and already in the list, or rejected: both are announced.
    expect(freshDecisionAnnouncements(decisions, ["cloud-1"], [])).toEqual([approved, rejected]);
    // Announcements are deduplicated by project plus review time.
    expect(freshDecisionAnnouncements(decisions, ["cloud-1"], ["cloud-1|2026-10-29T02:00:00.000Z"])).toEqual([rejected]);
    // Approved but missing from the list (removed afterwards, say): no "joined" announcement.
    expect(freshDecisionAnnouncements([approved], [], [])).toEqual([]);
  });

  it("renders a pending application as a row one can click to recheck", () => {
    addPendingApplication({ projectId: "cloud-9", projectName: "灵动栗子的项目" });
    try {
      const html = renderToString(
        <AppProviders>
          <AppFrame title="测试页面">
            <div>工作区</div>
          </AppFrame>
        </AppProviders>
      );
      // The row itself is a button: a click and a hover both re-read silently, so waiting is no longer the
      // only path.
      expect(html).toContain("app-frame-project-row app-frame-project-row--pending");
      expect(html).toContain("灵动栗子的项目");
      expect(html).toContain("申请中");
      // The notice uses the in-app tooltip instead of the slow native title that clashes with the theme;
      // both sides show the same sentence.
      expect(html).toContain('aria-describedby="app-tooltip-singleton"');
      expect(html).not.toContain("已提交申请，等待项目成员通过");
      expect(zhCNMessages["collab.application.pendingHint"]).toBe("已提交申请，等待项目成员通过");
      expect(zhCNMessages["collab.join.applied"]).toBe("已提交申请，等待项目成员通过");
    } finally {
      resetCollabProjectsStore();
    }
  });
});

/** Handles sidebar labels. */
function sidebarLabels() {
  return {
    brandName: "Memmy",
    byokLabel: "API Key 模式",
    accountFallback: "未登录",
    accountMetaFallback: "未绑定手机号或邮箱",
    unsetName: "未选择模式",
    unsetMeta: "重新选择登录方式"
  };
}

function zhTestTranslate(key: MessageKey, values?: MessageValues): string {
  return formatMessage(zhCNMessages[key], values);
}

function updateViewModel(overrides: Partial<UpdateCoordinatorValue> = {}): UpdateCoordinatorValue {
  return {
    appVersion: "1.0.6",
    phase: "idle",
    preparedUpdatePath: null,
    downloadProgress: null,
    feedback: null,
    requestInlineAction: async () => undefined,
    requestPrimaryAction: async () => undefined,
    ...overrides
  };
}

function task(chatId: string, overrides: Partial<ReturnType<typeof baseTask>> = {}) {
  return { ...baseTask(chatId), ...overrides };
}

function project(id: string, pinned = false): MemmyAgentProject {
  return {
    id,
    name: id,
    rootPath: `/workspace/${id}`,
    pinned,
    createdAt: "2026-07-26T00:00:00.000Z"
  };
}

function baseTask(chatId: string): AgentTaskView {
  return {
    sessionKey: `websocket:${chatId}`,
    chatId,
    title: chatId,
    preview: "",
    updatedAt: null,
    runStartedAt: null,
    completedUnseen: false,
    pinned: false,
    archived: false,
    tags: [],
    projectId: null,
    groupProjectId: null,
    cwd: "/workspace",
    missingProject: false
  };
}

type NewAgentDraftTestState = Parameters<typeof shouldCreateNewAgentDraft>[0];

function newAgentDraftState(overrides: Partial<NewAgentDraftTestState> = {}): NewAgentDraftTestState {
  return {
    blankDraftActive: false,
    newChatRequestId: 3,
    composerDraftsByScope: {},
    composerPendingAttachmentsByScope: {},
    ...overrides
  };
}
