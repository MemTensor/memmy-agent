/** Home page tests. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MemmyAgentMessageRejectedError } from "../../api/memmy-agent-client.js";
import { createModelWorkspace, type ModelCandidate } from "../../state/model-workspace.js";
import { AgentRuntimeBridge } from "../../app/agent-runtime-bridge.js";
import { agentReducer, initialAgentState } from "../../state/agent-chat-slice.js";
import { AppProviders } from "../../app/providers.js";
import { FOCUSED_AGENT_CHAT_STORAGE_KEY } from "../../app/routes.js";
import type { SlashCommandPaletteItem, SlashCommandStorageLike } from "../agent-command-palette.js";
import { buildAgentDisplayUnits } from "../agent-thread-messages.js";
import {
  AGENT_RESTART_STATE_STORAGE_KEY,
  AGENT_MEDIA_ACCEPT,
  ComposerCommandChip,
  ComposerMediaPreviewStrip,
  ComposerSubmitButton,
  HomePage,
  AgentOperationErrorSlot,
  agentComposerPrimaryAction,
  agentErrorText,
  agentStatusText,
  agentChatScopeKey,
  attachmentFilesFromDataTransfer,
  buildComposerCommandDraft,
  clipboardAttachmentFilesFromDataTransfer,
  dataTransferHasAttachmentFiles,
  hasActiveAgentConversation,
  hydrateAgentThreadInBackground,
  isAgentConversationAtBottom,
  isComposingKeyboardEvent,
  isSingleLineComposerInput,
  isSteerableCurrentTurn,
  parseStoredAgentRestartState,
  parseComposerCommandDraft,
  readFocusedAgentChatId,
  requestAgentRestart,
  requestAgentStop,
  replaceVoiceTranscript,
  trackVoiceTranscriptEdit,
  resolveComposerCommandDraft,
  shouldAcceptAgentStatusResult,
  submitAgentComposerMessage,
  queuedMediaToPendingAttachment,
  uploadedMediaToPendingAttachment,
  thinkingPayloadForSend,
  toReadableAsrError,
  updateAgentComposerOverlayHeight,
  updateComposerDraftForScope,
  fileToPendingAttachment,
  filterGoalModeSlashCommands,
  filterProjectTargetPickerProjects,
  resolveProjectTargetPickerActiveIndex,
  validateAgentMediaFiles,
  type PendingFileAttachment
} from "../home-page.js";

const homePageSourcePath = fileURLToPath(new URL("../home-page.tsx", import.meta.url));
const agentRuntimeBridgeSourcePath = fileURLToPath(new URL("../../app/agent-runtime-bridge.tsx", import.meta.url));
const agentModelSelectorSourcePath = fileURLToPath(new URL("../../components/agent-model-selector.tsx", import.meta.url));
const stylesSourcePath = fileURLToPath(new URL("../../styles.css", import.meta.url));

function readAgentRuntimeBridgeSource(): string {
  return readFileSync(agentRuntimeBridgeSourcePath, "utf8").replace(/\r\n/g, "\n");
}

function mockCallOrder(fn: { mock: { invocationCallOrder: readonly number[] } }, index = 0): number {
  const value = fn.mock.invocationCallOrder[index];
  if (typeof value !== "number") {
    throw new Error(`Expected mock call order at index ${index}`);
  }
  return value;
}

describe("HomePage", () => {
  it("allows Goal steering when source metadata is missing without opening TUI or IM turns", () => {
    expect(isSteerableCurrentTurn(null, true)).toBe(true);
    expect(isSteerableCurrentTurn(null, false)).toBe(false);
    expect(isSteerableCurrentTurn({ kind: "gui", channel: "websocket" }, false)).toBe(true);
    expect(isSteerableCurrentTurn({ kind: "tui", channel: "websocket" }, true)).toBe(false);
    expect(isSteerableCurrentTurn({ kind: "im", channel: "slack" }, true)).toBe(false);
  });

  it("renders the first-phase agent input controls", () => {
    const html = renderToString(
      <AppProviders>
        <AgentRuntimeBridge>
          <HomePage />
        </AgentRuntimeBridge>
      </AppProviders>
    );

    expect(html).toContain("分配一个任务或提问任何问题...");
    expect(html).toContain('class="thread-toolbar__button" aria-label="展开右栏"');
    expect(html).toContain("添加图片和文件");
    expect(html).toContain("语音输入");
    expect(html).toContain("发送");
    expect(html).toContain("Agent 正在连接");
    expect(html).not.toContain('aria-haspopup="menu"');
    expect(html).toContain('class="home-project-picker__trigger"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(`accept="${AGENT_MEDIA_ACCEPT}"`);
    expect(html).toContain("hidden");
    expect(html).toContain('class="hidden"');
    expect(html).toContain('data-icon="plus"');
    expect(html).toContain('data-icon="mic"');
    expect(html).toContain('data-icon="send"');
    expect(html).not.toContain("添加照片和文件");
    expect(html).not.toContain("停止");
    expect(html).not.toContain('data-icon="image-plus"');
    expect(html).not.toContain('data-icon="pause"');
    expect(html).not.toContain("内容由 AI 生成，请仔细甄别");
    expect(html).not.toContain("未选择任何文件");
  });

  it("renders Goal as a removable composer token without changing its wire-format command", () => {
    const html = renderToString(
      <ComposerCommandChip command="/goal" label="目标" removeLabel="移除" onRemove={() => undefined} />
    );
    const source = readFileSync(homePageSourcePath, "utf8");
    const styles = readFileSync(stylesSourcePath, "utf8");
    const chipStyles = styles.slice(
      styles.indexOf(".composer-command-chip {"),
      styles.indexOf(".home-project-picker {")
    );

    expect(parseComposerCommandDraft("/goal ")).toEqual({ command: "/goal", text: "" });
    expect(parseComposerCommandDraft("/goal 完成目标")).toEqual({ command: "/goal", text: "完成目标" });
    expect(parseComposerCommandDraft("/goalkeeper")).toEqual({ command: null, text: "/goalkeeper" });
    expect(resolveComposerCommandDraft("/goal", null)).toEqual({ command: null, text: "/goal" });
    expect(resolveComposerCommandDraft("/goal ", "/goal")).toEqual({ command: "/goal", text: "" });
    expect(resolveComposerCommandDraft("/goal 完成目标", "/goal")).toEqual({ command: "/goal", text: "完成目标" });
    expect(buildComposerCommandDraft("/goal", "完成目标")).toBe("/goal 完成目标");
    expect(buildComposerCommandDraft(null, "普通消息")).toBe("普通消息");
    expect(html).toContain('class="composer-command-chip"');
    expect(html).toContain(">目标</span>");
    expect(html).toContain('aria-label="移除 目标"');
    expect(html).toContain("lucide-target");
    expect(html).toContain("lucide-x");
    expect(chipStyles).toContain("height: 32px;");
    expect(chipStyles).toContain("border-radius: 9px;");
    // The chip for a referenced task or Goal follows the tool row: it is no longer absolutely positioned
    // at the bottom left of the input box, which is where the + button sits.
    expect(styles).toMatch(/\.composer-mention-chips\s*{[^}]*flex:\s*0 1 auto;/s);
    expect(styles).not.toContain(".composer-command-chip-slot");
    expect(chipStyles).toContain(".composer-command-chip:hover");
    expect(chipStyles).toContain("border: 0;");
    expect(chipStyles).toContain("opacity: 0;");
    expect(chipStyles).toContain("opacity: 1;");
    expect(chipStyles).toContain("font-weight: 500;");
    expect(chipStyles).toMatch(/\.composer-command-chip__icon\s*{[^}]*position:\s*absolute;/s);
    expect(chipStyles).toMatch(/\.composer-command-chip__leading\s*{[^}]*display:\s*inline-flex;/s);
    expect(source.match(/<ComposerCommandChip/g)).toHaveLength(2);
    expect(source.match(/value=\{composerInput\}/g)).toHaveLength(2);
    expect(source).toContain('setComposerDraftForScope(chatScopeKey, buildComposerCommandDraft(selectedComposerCommand, value), "manual");');
    expect(source).toContain("selectedComposerCommandsByScope[chatScopeKey] ?? null");
    expect(source).toContain("setSelectedComposerCommandForScope(chatScopeKey, COMPOSER_GOAL_COMMAND);");
    expect(source).toContain('label={t("home.command.goalChip")}');
    expect(source.match(/placeholder=\{composerPlaceholder\}/g)).toHaveLength(2);
    expect(source.match(/leadingToken=\{composerLeadingToken\}/g)).toHaveLength(2);
    expect(source).toContain("const composerPlaceholder = assistTarget");
    expect(source).toContain('t("home.assist.placeholder", { name: assistTarget.name })');
    expect(source).toContain('selectedComposerCommand ? t("home.goal.input")');
    expect(source).toContain('composerLeadingToken ? undefined : t("home.input")');
    expect(styles).toContain(".agent-composer-shell--expanded textarea.agent-composer-input--conversation");
  });

  it("allows only non-destructive slash actions while composing a Goal", () => {
    const command = (value: string): SlashCommandPaletteItem => ({
      command: value,
      title: value,
      description: value,
      icon: "terminal",
      argHint: "",
      synthetic: true
    });
    const commands = ["/goal", "/new", "/status", "/history-dag", "/last-compaction"].map(command);
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(filterGoalModeSlashCommands(commands, true).map((item) => item.command)).toEqual(["/status"]);
    expect(filterGoalModeSlashCommands(commands, false)).toEqual([]);
    // Listed with the conversation commands, so a bare slash in Goal mode still shows them.
    expect(filterGoalModeSlashCommands(commands, true).every((item) => item.group === "chat")).toBe(true);
    expect(source).toContain("const activeSlashQuery = slashMenuDismissed || composerCaret !== composerSelectionEnd");
    expect(source).toContain("const slashQuery = activeSlashQuery?.query ?? null;");
    expect(source).toContain("clearAuxiliarySlashQuery();");
    expect(source).toContain("setComposerDraftAtCaret(`${before}${after}`, before.length);");
  });

  it("在空白和已有会话 composer 都展示由 Agent state 隔离的 catalog preset 选择器", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const selectorSource = readFileSync(agentModelSelectorSourcePath, "utf8");
    const styles = readFileSync(stylesSourcePath, "utf8");

    expect(source.match(/<AgentModelSelector/g)).toHaveLength(2);
    expect(source).toContain("scopeKey={modelSelectionScopeKey}");
    expect(source).toContain("const modelWorkspaceMode = state.bootstrap?.app.userMode");
    expect(source).toContain("disabled={isCurrentAgentRunning || isCreatingChat || messageSendInFlight}");
    expect(source).toContain("state.agent.pendingPresetByScope[modelSelectionScopeKey]");
    expect(source).toContain("state.agent.committedModelSelectionByScope[modelSelectionScopeKey]");
    expect(source).toContain("allowUnassignedSelected: pendingModelPreset == null && Boolean(committedModelSelection)");
    expect(source).toContain("modelPreset: resolvedConversationModel.candidateId ?? undefined");
    expect(source).toContain("thinkingPayloadForSend(");
    expect(source).not.toContain("copyScopedModelSelection");
    expect(selectorSource).toContain("agentActions.pendingModelPresetUpdated");
    expect(selectorSource).toContain("AgentThinkingControl");
    expect(selectorSource).toContain("resolveThinkingConfigForModel");
    expect(selectorSource).toContain("optionAside={(option) => (");
    expect(selectorSource).toContain("option.value === resolved.candidateId && thinkingConfig");
    expect(selectorSource).not.toContain("localStorage");
    expect(source).not.toContain('sendMessage({ chatId: state.agent.currentChatId, content: "/model');
    expect(styles).toContain(".agent-model-selector .agent-model-selector__menu");
    expect(styles).toContain(".agent-model-selector__menu .select-control__aside");
    expect(styles).not.toContain(".agent-model-selector-with-thinking");
    expect(styles).toContain(".agent-thinking-control");
    expect(styles).toContain("top: calc(100% + 6px)");
    expect(styles).toContain(".agent-model-selector__configure");
    expect(source).not.toContain("modelSwitchNotice");
    expect(selectorSource).not.toContain("onModelSwitch");
    expect(selectorSource).not.toContain("hasConversationContent");
    expect(selectorSource).not.toContain("SETTINGS_ADD_MODEL_RETURN_STORAGE_KEY");
    expect(selectorSource).toContain('settingsTabHash("model")');
    expect(styles).not.toContain(".agent-model-switch-event");
    expect(source).toContain("if (resolvedConversationModel.unavailable)");
    expect(source).toContain('message: "home.modelSelector.unavailable"');
    expect(source).not.toContain("agent-conversation-model-error");
  });

  it("组帧时按模型思考表解析开关与默认档位", () => {
    const workspace = createModelWorkspace(null);
    const candidate: ModelCandidate = {
      id: "gpt-54",
      source: "byok",
      provider: "openai",
      model: "gpt-5.4",
      displayName: "gpt-5.4",
      connectionId: null,
      endpointId: "chat",
      capability: "chat",
      capabilities: ["agent"],
      available: true
    };

    expect(thinkingPayloadForSend(workspace, candidate, undefined)).toEqual({
      thinkingEnabled: true,
      thinkingLevel: "medium"
    });
    expect(thinkingPayloadForSend(workspace, candidate, { enabled: false })).toEqual({
      thinkingEnabled: false,
      thinkingLevel: null
    });
    expect(thinkingPayloadForSend(workspace, candidate, { enabled: true, level: "high" })).toEqual({
      thinkingEnabled: true,
      thinkingLevel: "high"
    });
    expect(thinkingPayloadForSend(workspace, { ...candidate, model: "unlisted-model" }, undefined)).toEqual({});
  });

  it("hides the agent status line after the websocket is connected", () => {
    expect(agentStatusText("connected", "agent_chat", (key, values) => `${key}:${values?.model ?? ""}`)).toBeNull();
    expect(agentStatusText("connecting", null, (key) => key)).toBe("home.agent.connecting");
    expect(agentStatusText("reconnecting", null, (key) => key)).toBe("home.agent.reconnecting");
    expect(agentStatusText("error", null, (key) => key)).toBe("home.agent.connecting");
    expect(agentStatusText("error", null, (key) => key, {
      startupIssue: "model_config_invalid"
    })).toBe("home.modelSelector.unavailable");
    expect(agentStatusText("error", null, (key) => key, {
      startupIssue: "model_config_invalid",
      hasConnected: true
    })).toBe("home.agent.connecting");
  });

  it("shows the specific queue steer failure messages", () => {
    expect(agentErrorText("home.queue.steerFailed", (key) => key))
      .toBe("home.queue.steerFailed");
    expect(agentErrorText("home.queue.steerUnavailable", (key) => key))
      .toBe("home.queue.steerUnavailable");
    expect(agentErrorText("home.queue.editBlocked", (key) => key))
      .toBe("home.queue.editBlocked");
  });

  it("recovers slash commands after the initial command snapshot fails", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const loadSlashCommandsBlock = source.slice(
      source.indexOf("const loadSlashCommands = useCallback"),
      source.indexOf("  useEffect(() => {\n    if (!clients?.memmyAgent)")
    );
    const updateComposerInputBlock = source.slice(
      source.indexOf("function updateComposerInput(value: string, caret = value.length)"),
      source.indexOf("  /**\n   * 自动收缩或展开输入框高度。")
    );

    expect(source).not.toContain("SlashCommandsLoadStatus");
    expect(source).not.toContain("slashCommandsLoadStatusRef");
    expect(source).toContain("const SLASH_COMMAND_RETRY_DELAYS_MS = [300, 1000, 2500];");
    expect(source).toContain("const slashCommandsInFlightRef = useRef(false);");
    expect(source).toContain("const slashCommandsRequestIdRef = useRef(0);");
    expect(source).toContain("const slashCommandsRetryTimerRef = useRef<number | null>(null);");
    expect(source).not.toContain("setSlashCommands([])");
    expect(loadSlashCommandsBlock).toContain("if (slashCommandsInFlightRef.current)");
    expect(loadSlashCommandsBlock).toContain("slashCommandsRequestIdRef.current += 1;");
    expect(loadSlashCommandsBlock).toContain("if (requestId !== slashCommandsRequestIdRef.current)");
    expect(loadSlashCommandsBlock).toContain("window.setTimeout");
    expect(source).toContain("window.clearTimeout(slashCommandsRetryTimerRef.current);");
    expect(updateComposerInputBlock).toContain("slashQueryFromInput(value, caret) != null");
    expect(updateComposerInputBlock).toContain("slashCommandsRef.current.length === 0");
    expect(updateComposerInputBlock).toContain("!slashCommandsInFlightRef.current");
    expect(updateComposerInputBlock).toContain("loadSlashCommands({ resetAttempts: true });");
  });

  it("keeps slash menu rendering and command panels on their existing boundaries", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain("const slashMenuOpen = filteredSlashCommands.length > 0;");
    expect(source.match(/\{slashMenuOpen && \(/g)).toHaveLength(2);
    expect(source).toContain("const [lastCompactionPanel, setLastCompactionPanel] = useState<StatusPanelState>({ open: false });");
    expect(source).toContain("const projectSlashCommand: SlashCommandPaletteItem = {");
    expect(source).toContain('command: "/project"');
    expect(source).toContain('command: "/tools"');
    expect(source).toContain("const slashCommandsWithLocal = composeSlashCommands(");
    // The project picker only exists in the blank composer, so the entry does too.
    expect(source).toContain("[...(state.agent.currentChatId ? [] : [projectSlashCommand]), toolsSlashCommand, ...localizedSlashCommands]");
    expect(source).toContain("features.commandSkillIds");
    expect(source).toContain('buildVisibleSlashCommands(slashCommandsWithLocal, state.agent.isSending, stopSlashCommand, slashQuery ?? "")');
    expect(source).toContain("{statusPanel.open && !slashMenuOpen && (");
    expect(source).toContain("{lastCompactionPanel.open && !slashMenuOpen && (");
    expect(source).toContain("{lastCompactionPanel.open && !statusPanel.open && !slashMenuOpen && (");
    expect(source).toContain("{historyDagPanel.open && !statusPanel.open && !lastCompactionPanel.open && !slashMenuOpen && (");
    // New chat returns to the blank composer like the sidebar button, instead of sending /new to the agent.
    expect(source).toContain("startNewConversation();");
    expect(source).toContain("dispatch(agentActions.newChatRequested());");
    expect(source).not.toContain('content: "/new"');
    expect(source).toContain("setModelMenuSignal((value) => value + 1);");
    expect(source.match(/openSignal=\{modelMenuSignal\}/g)).toHaveLength(2);
  });

  it("keeps the active conversation using shared container spacing hooks", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain('className="agent-conversation-panel flex flex-col h-full"');
    expect(source).toContain("const activeConversationTitle = state.agent.currentSessionKey");
    expect(source).toContain("const activeImTitleDisplay = imChannelTitleDisplay(activeConversationTitle, language);");
    expect(source).toContain("formatConversationTitleForDisplay(activeImTitleDisplay?.title ?? activeConversationTitle)");
    expect(source).toContain("topBar={hasConversationShell ? (");
    expect(source).toContain("<AgentThreadToolbar");
    expect(source).toContain("title={activeConversationTitleDisplay}");
    expect(source).toContain("titleTrailing={activeImTitleDisplay ? <ImChannelTitleIcon");
    expect(source).not.toContain("selectedDraftProject?.name");
    expect(source).toContain("topBarBorder={hasConversationShell}");
    expect(source).toContain("topBarInset={hasConversationShell ? false : undefined}");
    expect(source).toContain("windowsTitlebarSafe={hasConversationShell}");
    expect(source).not.toContain("agent-conversation-titlebar");
    expect(source).toContain("app-frame-page-content agent-conversation-scroll flex-1 overflow-y-auto");
    expect(source).toContain("onScroll={handleAgentConversationScroll}");
    expect(source).toContain('className="agent-conversation-composer"');
  });

  it("anchors the history DAG popover to the composer width", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain("{historyDagPanel.open && !statusPanel.open && !lastCompactionPanel.open && !slashMenuOpen && (");
    expect(source).toContain('className="agent-composer-popover absolute left-0 right-0 bottom-full mb-3 z-30 w-full"');
    expect(source).not.toContain('className="absolute left-1/2 bottom-full mb-3 z-30 -translate-x-1/2"');
  });

  it("keeps all temporary operation error auto-dismiss centralized in the runtime bridge", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const bridgeSource = readAgentRuntimeBridgeSource();

    expect(source).not.toContain("COMPOSER_ERROR_AUTO_DISMISS_MS");
    expect(source).not.toContain("composerMediaErrorUpdated");
    expect(source).toContain('agentActions.operationFailed("chat", createAgentOperationError({');
    expect(source).toContain('source: "send"');
    expect(bridgeSource).toContain("AGENT_OPERATION_ERROR_DISMISS_MS = 5_000");
    expect(bridgeSource).toContain('agentActions.operationErrorDismissed("chat", error.id)');
    expect(bridgeSource).toContain("state.agent.operationErrorNotice");
  });

  it("renders operation errors in a neutral rounded toast", () => {
    const html = renderToString(<AgentOperationErrorSlot message="项目操作未完成，请重试" />);
    const styles = readFileSync(stylesSourcePath, "utf8");
    const toastStyles = styles.slice(
      styles.indexOf(".agent-operation-error-toast {"),
      styles.indexOf("@keyframes agent-operation-error-toast-lifecycle")
    );

    expect(html).toContain('class="agent-operation-error-toast"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("项目操作未完成，请重试");
    expect(toastStyles).toContain("border-radius: var(--radius-card);");
    expect(toastStyles).toContain("background: color-mix(in srgb, var(--color-background-paper) 96%, var(--color-canvas-oat));");
    expect(toastStyles).toContain("box-shadow: 0 8px 24px rgb(17 29 28 / 0.1);");
    expect(toastStyles).toContain("color: var(--color-text-ink);");
    expect(toastStyles).not.toContain("var(--color-status-error)");
  });

  it("keeps composer state in the agent reducer instead of HomePage local state", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain("state.agent.composerDraftsByScope");
    expect(source).toContain("state.agent.composerPendingAttachmentsByScope");
    expect(source).toContain("agentActions.composerDraftUpdated(scopeKey, nextValue)");
    expect(source).toContain("const sendScopeKey = chatScopeKey;");
    expect(source).toContain("if (!fromRecommendation) stageComposerForSend(sendScopeKey)");
    expect(source).toContain("if (!fromRecommendation) restoreComposerAfterFailedSend(");
    expect(source).toContain("if (!fromRecommendation) settleComposerAfterSend(sendScopeKey, submittedAttachments)");
    expect(source).not.toContain("useState<Record<string, string>>({})");
    expect(source).not.toContain("useState<Record<string, PendingAttachment[]>>({})");
    expect(source).not.toContain("composerMediaErrorByScope");
  });

  it("does not revoke all pending attachments when HomePage unmounts", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain("agentActions.composerScopeCleared(scopeKey)");
    expect(source).not.toContain("Object.values(pendingAttachmentsRef.current)");
  });

  it("does not treat a remounted HomePage as a fresh New Agent request", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain("const lastNewChatRequestRef = useRef(state.agent.newChatRequestId);");
    expect(source).not.toContain("const lastNewChatRequestRef = useRef(0);");
  });

  it("preserves the project target selected for a newly opened draft", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const resetNewChatLocalUi = source.slice(
      source.indexOf("function resetNewChatLocalUi()"),
      source.indexOf("/**\n   * Records the most recently used slash command.")
    );

    expect(resetNewChatLocalUi).toContain("resetTransientConversationUi();");
    expect(resetNewChatLocalUi).not.toContain("resetComposerDraftUi();");
  });

  it("filters projects by name or path and resolves the keyboard-active row", () => {
    const projects = [
      { id: "one", name: "memmy-agent", rootPath: "C:\\work\\memmy-agent", pinned: false, createdAt: "2026-01-01" },
      { id: "two", name: "Playground", rootPath: "D:\\code\\sandbox", pinned: false, createdAt: "2026-01-02" }
    ];

    expect(filterProjectTargetPickerProjects(projects, "MEMMY")).toEqual([projects[0]]);
    expect(filterProjectTargetPickerProjects(projects, "sandbox")).toEqual([projects[1]]);
    expect(filterProjectTargetPickerProjects(projects, "missing")).toEqual([]);
    expect(resolveProjectTargetPickerActiveIndex(["project:one", "new"], "project:one")).toBe(0);
    expect(resolveProjectTargetPickerActiveIndex(["project:one", "project:two", "new"], "project:two")).toBe(1);
    expect(resolveProjectTargetPickerActiveIndex(["project:two", "new"], "project:one")).toBe(0);
    expect(resolveProjectTargetPickerActiveIndex(["new"], null)).toBe(0);
  });

  it("shows and searches only the 10 most recently added projects", () => {
    const projects = Array.from({ length: 12 }, (_, index) => ({
      id: `project-${index + 1}`,
      name: `Project ${index + 1}`,
      rootPath: `C:\\work\\project-${index + 1}`,
      pinned: false,
      createdAt: `2026-01-${String(index + 1).padStart(2, "0")}`
    }));

    expect(filterProjectTargetPickerProjects(projects, "")).toEqual(projects.slice(2).reverse());
    expect(filterProjectTargetPickerProjects(projects, "project-1")).toEqual([
      projects[11],
      projects[10],
      projects[9],
      projects[0]
    ]);
    expect(filterProjectTargetPickerProjects(projects, "project-2")).toEqual([projects[1]]);
  });

  it("sizes the project menu to its content within composer and viewport caps", () => {
    const styles = readFileSync(stylesSourcePath, "utf8");
    const source = readFileSync(homePageSourcePath, "utf8");
    const triggerStyles = styles.slice(
      styles.indexOf(".home-project-picker__trigger {"),
      styles.indexOf(".home-project-picker__trigger:hover")
    );
    const searchInputStyles = styles.slice(
      styles.indexOf(".home-project-picker__search input {"),
      styles.indexOf(".home-project-picker__search input::placeholder")
    );
    const searchFocusStyles = styles.slice(
      styles.indexOf(".home-project-picker__search:focus-within {"),
      styles.indexOf(".home-project-picker__list {")
    );
    const optionStyles = styles.slice(
      styles.indexOf(".home-project-picker__option {"),
      styles.indexOf(".home-project-picker__option:hover")
    );
    const listStyles = styles.slice(
      styles.indexOf(".home-project-picker__list {"),
      styles.indexOf(".home-project-picker__projects {")
    );
    const projectListStyles = styles.slice(
      styles.indexOf(".home-project-picker__projects {"),
      styles.indexOf(".home-project-picker__option {")
    );
    const selectedOptionStyles = styles.slice(
      styles.indexOf(".home-project-picker__option--selected {"),
      styles.indexOf(".home-project-picker__option:focus-visible")
    );

    expect(styles).toContain("width: max-content;");
    expect(styles).toContain(".home-project-picker {\n  position: relative;\n  z-index: 45;\n  width: max-content;");
    expect(styles).toContain("max-width: min(24rem, calc(100% - 6.5rem));");
    expect(styles).toContain("width: max-content;\n  max-width: 100%;");
    expect(styles).toContain("max-height: min(18rem, 38dvh);");
    expect(styles).toContain("grid-template-rows: auto minmax(0, 1fr);");
    expect(triggerStyles).toContain("border: 0;");
    expect(triggerStyles).toContain("border-radius: var(--radius-input);");
    expect(searchInputStyles).toContain("border: 0;");
    expect(searchInputStyles).toContain("outline: 0;");
    expect(searchFocusStyles).not.toContain("border:");
    expect(searchFocusStyles).not.toContain("outline:");
    expect(listStyles).toContain("overflow: hidden;");
    expect(listStyles).toContain("grid-template-rows: minmax(0, 1fr) auto auto;");
    expect(projectListStyles).toContain("overflow-y: auto;");
    expect(projectListStyles).toContain("overscroll-behavior: contain;");
    expect(selectedOptionStyles).toContain("background: transparent;");
    expect(selectedOptionStyles).toContain("color: var(--color-text-ink);");
    expect(selectedOptionStyles).toContain(".home-project-picker__option--selected > svg:last-child");
    expect(source).toContain('className="home-project-picker__projects"');
    expect(source).toContain('className="home-project-picker__actions"');
    expect(optionStyles).toContain("min-height: 32px;");
    expect(styles).toContain(".home-project-picker__option--action {\n  min-height: 40px;");
    expect(source).not.toContain("<ChevronDown");
    expect(source).not.toContain("<FolderPlus");
    expect(source).toContain("<LucidePlus");
  });

  it("consumes launch chat query params when reading focused agent chat ids", () => {
    const storage = new MemoryStorage();
    const replaceState = vi.fn();
    storage.setItem(FOCUSED_AGENT_CHAT_STORAGE_KEY, "stored-chat");

    const chatId = readFocusedAgentChatId(
      "?foo=1&memmyAgentChat=launch-chat",
      storage,
      { href: "https://memmy.local/main?foo=1&memmyAgentChat=launch-chat#thread" },
      { state: { from: "test" }, replaceState }
    );

    expect(chatId).toBe("launch-chat");
    expect(storage.getItem(FOCUSED_AGENT_CHAT_STORAGE_KEY)).toBeNull();
    expect(replaceState).toHaveBeenCalledWith({ from: "test" }, "", "/main?foo=1#thread");
  });

  it("passes the current UI language into agent websocket messages", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const sendBlock = source.slice(source.indexOf("async function sendMessage("), source.indexOf("  /**\n   * 停止当前 Agent 回合"));

    expect(source).toContain("const { language, t } = useTranslation();");
    expect(sendBlock).toContain("language,");
  });

  it("intercepts exact local slash commands before normal message submission", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const sendBlock = source.slice(source.indexOf("async function sendMessage("), source.indexOf("  /**\n   * 停止当前 Agent 回合"));
    const localSlashBlock = source.slice(source.indexOf("function runExactLocalSlashCommand"), source.indexOf("  /**\n   * 停止当前 Agent 回合"));

    expect(sendBlock).toContain("if (!fromRecommendation && runExactLocalSlashCommand(input))");
    expect(sendBlock.indexOf("runExactLocalSlashCommand(input)")).toBeLessThan(sendBlock.indexOf("submitAgentComposerMessage({"));
    expect(localSlashBlock).toContain("if (pendingAttachments.length > 0) return false;");
    expect(localSlashBlock).toContain('normalized === "/new" || normalized === "/model"');
    expect(localSlashBlock).toContain('normalized === "/last-compaction"');
    expect(localSlashBlock).toContain("requestLastCompactionPanel();");
    expect(localSlashBlock).toContain('normalized === "/history-dag"');
    expect(localSlashBlock).toContain("requestHistoryDagPanel();");
    expect(localSlashBlock).toContain('normalized === "/status"');
    expect(localSlashBlock).toContain("requestStatusPanel();");
  });

  it("sends home recommendations directly without staging composer content", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const sendBlock = source.slice(source.indexOf("async function sendMessage("), source.indexOf("async function removeQueuedMessage"));

    expect(source).toContain("onSend={(prompt) => void sendMessage(prompt)}");
    expect(sendBlock).toContain("const messageInput = suggestedPrompt ?? input;");
    expect(sendBlock).toContain("const submittedAttachments = fromRecommendation ? [] : [...pendingAttachments];");
    // Entering from the assist page by clicking an avatar appends an execution hint to the content; the
    // guide's second step is not sent here, the guide creates that request itself.
    expect(sendBlock).toContain("content: contentWithAssist");
    expect(sendBlock).toContain("await sendDemoGuideAsk();");
    expect(sendBlock).toContain('t("home.assist.hint", { name: assistTarget.name, project: assistTarget.projectName })');
    expect(sendBlock).toContain("clearComposer: () => { if (!fromRecommendation) stageComposerForSend(sendScopeKey); }");
  });

  it("starts a plugin command that hands the request to the Agent with the plugin's sentence", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const selectBlock = source.slice(source.indexOf("function selectSlashCommand"), source.indexOf("  /**\n   * Handles keyboard interaction"));

    expect(source).toContain('import { pluginStarterPrompt } from "../lib/plugin-starter-prompt.js";');
    // Only a plugin command with an Agent skill gets the sentence; a capability command keeps its argument token.
    expect(selectBlock).toContain('command.group === "plugin" && command.skillName');
    expect(selectBlock).toContain("pluginStarterPrompt(command.skillName, command.title, t)");
    expect(selectBlock).toContain("command.argHint || isCommandTokenEntry(command) ? `${command.command} ` : command.command");
    // A plugin command without a skillName falls through to the unchanged expression.
    expect(selectBlock.match(/pluginStarterPrompt\(/g)).toHaveLength(1);
  });

  it("keeps last-compaction as a local composer panel backed by the session HTTP snapshot", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const requestBlock = source.slice(source.indexOf("function requestLastCompactionPanel()"), source.indexOf("  /**\n   * Requests and opens the current conversation's history DAG panel."));
    const selectBlock = source.slice(source.indexOf("function selectSlashCommand"), source.indexOf("  /**\n   * Handles keyboard interaction"));

    expect(source).toContain("const pendingLastCompactionChatRef = useRef<string | null>(null);");
    expect(source).toContain("const lastCompactionRequestIdRef = useRef(0);");
    expect(requestBlock).toContain("setStatusPanel({ open: false });");
    expect(requestBlock).toContain("setHistoryDagPanel({ open: false });");
    expect(requestBlock).toContain("state.agent.currentSessionKey ?? client.chatIdToSessionKey(chatId)");
    expect(requestBlock).toContain("client.readLastCompaction(sessionKey)");
    expect(requestBlock).toContain("requestId !== lastCompactionRequestIdRef.current");
    expect(requestBlock).toContain("pendingLastCompactionChatRef.current !== chatId");
    expect(requestBlock).toContain('payload.available ? payload.text : t("home.lastCompaction.noSummary")');
    // Left out of the menu, but still opened when typed in full.
    expect(selectBlock).not.toContain('command.command === "/last-compaction"');
    expect(source).toContain('if (normalized === "/last-compaction") {');
    expect(source).not.toContain('content: "/last-compaction"');
  });

  it("keeps ASR errors local to the composer instead of marking the agent connection failed", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const startVoiceInputStart = source.indexOf("function startVoiceInput()");
    const finishVoiceInputStart = source.indexOf("async function finishVoiceInput()");
    const toggleVoiceInputStart = source.indexOf("function toggleVoiceInput()");
    const startVoiceInput = source.slice(startVoiceInputStart, finishVoiceInputStart);
    const finishVoiceInput = source.slice(finishVoiceInputStart, toggleVoiceInputStart);

    expect(startVoiceInput).toContain('setComposerMediaErrorForScope(capture.scopeKey, toReadableAsrError(error, t))');
    expect(finishVoiceInput).toContain('setComposerMediaErrorForScope(scopeKey, toReadableAsrError(error, t))');
    expect(startVoiceInput).not.toContain("agentActions.failed");
    expect(finishVoiceInput).not.toContain("agentActions.failed");
    expect(source).toContain("mergeVoiceInputLines(capture.lines, line)");
    expect(source).toContain("setComposerDraftForScope(scopeKey");
    expect(source).toContain("replaceVoiceTranscript(current, capture.range, text)");
    expect(finishVoiceInput).toContain("const { scopeKey } = capture;");
    expect(source).toContain("asr.error.microphonePermissionDenied.mac");
    expect(source).toContain("asr.error.microphonePermissionDenied.windows");
  });

  it("replaces provisional voice text without duplicating the final transcript", () => {
    const partial = replaceVoiceTranscript("已有内容", null, "你");
    expect(partial).toEqual({ value: "已有内容\n你", range: { start: 5, text: "你" } });
    expect(replaceVoiceTranscript(partial.value, partial.range, "你好").value).toBe("已有内容\n你好");
    expect(replaceVoiceTranscript("已有内容\n你，继续输入", partial.range, "你好").value).toBe("已有内容\n你好，继续输入");
  });

  it("never replaces matching user text when the provisional range was removed", () => {
    expect(replaceVoiceTranscript("你好", { start: 3, text: "你好" }, "最终结果").value).toBe("你好\n最终结果");
  });

  it("uses the send button disabled state when handling Enter submit", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const keyDownHandler = source.slice(source.indexOf("function handleComposerKeyDown"), source.indexOf("  /**\n   * 校验并暂存用户选择"));

    expect(keyDownHandler).toContain("!composerSendDisabled");
    expect(keyDownHandler).toContain('composerPrimaryAction === "send"');
    expect(keyDownHandler).not.toContain("!state.agent.isSending && !isCreatingChat");
  });

  it("derives chat scope and active conversation from current chat identity and messages", () => {
    expect(agentChatScopeKey("chat-1", 3)).toBe("chat-1");
    expect(agentChatScopeKey(null, 3)).toBe("draft-3");
    expect(hasActiveAgentConversation("chat-1", 1)).toBe(true);
    expect(hasActiveAgentConversation("chat-1", 0)).toBe(false);
    expect(hasActiveAgentConversation("chat-1", 0, true)).toBe(true);
    expect(hasActiveAgentConversation(null, 1)).toBe(false);
    expect(hasActiveAgentConversation(null, 0, true)).toBe(false);
  });

  it("keeps composer drafts isolated by chat scope", () => {
    let drafts: Record<string, string> = {};
    drafts = updateComposerDraftForScope(drafts, "chat-a", "A 的草稿");
    drafts = updateComposerDraftForScope(drafts, "chat-b", "B 的草稿");
    drafts = updateComposerDraftForScope(drafts, "chat-a", (current) => `${current} plus`);

    expect(drafts).toEqual({
      "chat-a": "A 的草稿 plus",
      "chat-b": "B 的草稿"
    });

    drafts = updateComposerDraftForScope(drafts, "chat-a", "");
    expect(drafts).toEqual({ "chat-b": "B 的草稿" });
  });

  it("detects IME composing Enter and Tab events", () => {
    expect(isComposingKeyboardEvent({ nativeEvent: { isComposing: true } } as any)).toBe(true);
    expect(isComposingKeyboardEvent({ nativeEvent: { keyCode: 229 } } as any)).toBe(true);
    expect(isComposingKeyboardEvent({ nativeEvent: { isComposing: false, keyCode: 13 } } as any)).toBe(false);
  });

  it("keeps the conversation composer on the same expanded two-row layout as a new chat", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const styles = readFileSync(stylesSourcePath, "utf8");

    expect(source).toContain('${isComposerSingleLine ? "agent-composer-input--single " : ""}agent-composer-input--conversation block w-full pl-4 py-3 text-sm rounded-card-lg bg-background-paper');
    expect(source).not.toContain("agent-composer-input--command-selected");
    expect(styles).not.toContain("padding-left: 86px;");
    expect(source).toContain('className="relative agent-composer-shell agent-composer-shell--expanded rounded-card-lg"');
    expect(source).toContain('className="agent-composer-toolbar"');
    expect(source).toContain('<div className="agent-conversation-content agent-conversation-content--composer agent-conversation-column">');
    expect(styles).toMatch(/\.agent-composer-toolbar\s*{[^}]*display:\s*flex;/s);
    expect(styles).toMatch(/\.agent-composer-toolbar \.composer-actions\s*{[^}]*margin-left:\s*auto;/s);
    expect(source).toContain("COMPOSER_SINGLE_LINE_HEIGHT_PX = 76");
  });

  it("docks the thread side panel beside the conversation instead of the legacy environment popover", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const styles = readFileSync(stylesSourcePath, "utf8");
    const conversationColumnRule = styles.match(/\.agent-workspace-layout > \.agent-conversation-panel\s*\{[^}]*\}/)?.[0] ?? "";

    expect(source).toContain('className="home-empty-column home-empty-input"');
    expect(styles).toMatch(/\.home-empty-column\s*{[^}]*width:\s*clamp\(min\(100%,\s*40rem\),\s*62cqw,\s*var\(--home-column-max,\s*50rem\)\);/s);
    expect(styles).toMatch(/\.home-empty-column\s*{[^}]*max-width:\s*min\(\s*100%,\s*max\(calc\(100cqw - 2 \* var\(--agent-column-min-gap,\s*80px\)\),\s*min\(100%,\s*20rem\)\)\s*\);/s);
    expect(styles).toMatch(/\.agent-conversation-content\s*{[^}]*--agent-conversation-track:\s*min\(832px,\s*100cqw\);[^}]*width:\s*calc\(var\(--agent-conversation-track\) - 2 \* var\(--agent-conversation-inset\)\);/s);
    expect(styles).toMatch(/\.agent-conversation-content--composer\s*{\s*--agent-conversation-inset:\s*24px;/s);
    expect(styles).toMatch(/@container agent-workspace \(width > 1200px\)\s*{\s*\.agent-conversation-content\s*{\s*--agent-conversation-track:\s*65cqw;/s);
    expect(styles).toMatch(/@container agent-workspace \(width > 1600px\)\s*{\s*\.agent-conversation-content\s*{\s*--agent-conversation-track:\s*60cqw;/s);
    expect(styles).toMatch(/@container agent-workspace \(width > 2000px\)\s*{\s*\.agent-conversation-content\s*{\s*--agent-conversation-track:\s*min\(55cqw,\s*1400px\);/s);
    expect(styles).toMatch(/--home-column-max:\s*50rem;/);
    expect(styles).toMatch(/--agent-column-min-gap:\s*80px;/);
    expect(source).toContain('className="agent-conversation-content agent-conversation-column space-y-3"');
    expect(source).toContain('className="agent-conversation-content agent-conversation-content--composer agent-conversation-column"');
    const composerRule = styles.match(/\.agent-conversation-composer\s*\{[^}]*\}/)?.[0] ?? "";
    expect(composerRule).toContain("padding: 40px var(--codex-content-padding-x) 36px;");
    expect(styles).toContain("container-name: agent-workspace;");
    expect(source).toContain("const threadPanel = useAgentThreadPanel({");
    expect(source).toContain("className={`agent-workspace-layout ${threadPanelMotionClass}`}");
    expect(source).toContain('style={{ "--thread-panel-offset": `${features.sidePanelWidth ?? threadPanel.offset}px` } as CSSProperties}');
    expect(source).toContain("topBarStyle={{ right: features.sidePanelWidth ?? threadPanel.offset }}");
    expect(source).toContain("topBarClassName={`thread-topbar ${threadPanelMotionClass}`}");
    expect(source).toContain("sidePanel={features.sidePanel ?? (sidePanelMounted ? (\n        <AgentThreadPanel");
    expect(source).toContain("<AgentThreadPanel");
    expect(styles).toMatch(/body\.memmy-thread-panel-fullscreen \.app-frame-main\s*\{[^}]*isolation:\s*auto;/s);
    expect(styles).toMatch(/body\.memmy-thread-panel-fullscreen \.app-frame-content-topbar\.thread-topbar\s*\{[^}]*display:\s*none;/s);
    expect(source).not.toContain("<AgentEnvironmentPanel");
    expect(source).not.toContain("<SlidersHorizontal");
    expect(conversationColumnRule).toContain("margin-right: var(--thread-panel-offset, 0px);");
    expect(conversationColumnRule).toContain("transition: margin-right 200ms cubic-bezier(0, 0, 0.2, 1);");
    expect(styles).toMatch(/\.agent-workspace-layout > \.home-empty-screen\s*\{[^}]*margin-right: var\(--thread-panel-offset, 0px\);/s);
    expect(styles).toMatch(/\.thread-panel-motion--closing[^{]*\{[^}]*transition-duration:\s*150ms;[^}]*cubic-bezier\(0\.4, 0, 1, 1\)/s);
    expect(styles).toMatch(/\.thread-panel\s*\{[^}]*position:\s*absolute;[^}]*z-index:\s*20;/s);
  });

  it("lets expanded conversation text use the full width above the action footer", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const composerStart = source.indexOf('className="agent-conversation-composer"');
    const textareaStart = source.indexOf("<ComposerHighlightedTextarea", composerStart);
    const toolbarStart = source.indexOf('className="agent-composer-toolbar"', textareaStart);
    const textareaSource = source.slice(textareaStart, toolbarStart);

    expect(composerStart).toBeGreaterThan(0);
    expect(textareaStart).toBeGreaterThan(composerStart);
    expect(toolbarStart).toBeGreaterThan(textareaStart);
    expect(textareaSource).toContain("agent-composer-input--conversation");
    expect(textareaSource).not.toContain("pr-36");

    const window = new Window();
    const style = window.document.createElement("style");
    style.textContent = readFileSync(stylesSourcePath, "utf8").replace(/^@import[^;]+;$/gm, "");
    window.document.head.append(style);

    const shell = window.document.createElement("div");
    shell.className = "agent-composer-shell agent-composer-shell--expanded";
    const editor = window.document.createElement("textarea");
    editor.className = "agent-composer-input--conversation";
    shell.append(editor);
    window.document.body.append(shell);

    expect(window.getComputedStyle(editor).paddingRight).toBe("16px");
  });

  it("keeps the single-line conversation composer on a 76px field with the first line 12px from the top", () => {
    const window = new Window();
    const style = window.document.createElement("style");
    style.textContent = readFileSync(stylesSourcePath, "utf8").replace(/^@import[^;]+;$/gm, "");
    window.document.head.append(style);

    const composer = window.document.createElement("div");
    composer.className = "agent-conversation-composer";
    const shell = window.document.createElement("div");
    shell.className = "agent-composer-shell agent-composer-shell--expanded";
    const editor = window.document.createElement("textarea");
    editor.className = "agent-composer-input--single agent-composer-input--conversation py-3 text-sm";
    shell.append(editor);
    composer.append(shell);
    window.document.body.append(composer);

    const computed = window.getComputedStyle(editor);
    expect(computed.height).toBe("76px");
    expect(computed.fontSize).toBe("15px");
    expect(computed.lineHeight).toBe("26.25px");
    expect(computed.paddingTop).toBe("12px");
    expect(computed.paddingBottom).toBe("0px");
    // Must stay scrollable if wrapped content briefly lags behind single-line detection.
    expect(computed.overflowY).toBe("auto");
  });

  it("resyncs composer height when the draft or conversation chrome changes", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    expect(source).toContain("useLayoutEffect(() => {\n    if (!inputRef.current) {\n      return;\n    }\n    resizeComposerInput(inputRef.current);\n  }, [input, hasActiveConversation]);");
  });

  it("applies the composer single-line treatment only while the input is one line", () => {
    vi.stubGlobal("window", {
      getComputedStyle: () => ({
        lineHeight: "24px",
        paddingTop: "12px",
        paddingBottom: "12px"
      })
    });

    const element = { clientHeight: 48, scrollHeight: 48 } as HTMLElement;
    expect(isSingleLineComposerInput(element)).toBe(true);

    Object.defineProperty(element, "scrollHeight", { value: 76 });
    expect(isSingleLineComposerInput(element)).toBe(false);

    vi.unstubAllGlobals();
  });

  it("keeps auto-scroll pinned only while the conversation is near the bottom", () => {
    expect(isAgentConversationAtBottom({ scrollTop: 398, clientHeight: 600, scrollHeight: 1000 })).toBe(true);
    expect(isAgentConversationAtBottom({ scrollTop: 300, clientHeight: 600, scrollHeight: 1000 })).toBe(false);
  });

  it("re-pins conversation scroll when the first-encounter relay card mounts", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    expect(source).toContain("}, [chatScopeKey, firstEncounterRelayAnchorMessageId, state.agent.messages]);");
  });

  it("完整模式当前会话消息会同步回桌宠 TaskBus", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain('import { useTaskBus, type TaskBusAgentMessage } from "../lib/task-bus.js";');
    expect(source).toContain("const { syncAgentConversation } = useTaskBus();");
    expect(source).toContain("syncAgentConversation({");
    expect(source).toContain("sessionIds,");
    expect(source).toContain("createdAt: message.createdAt");
    expect(source).toContain("isRunning: isCurrentAgentRunning");
  });

  it("同步桌宠任务运行态时不依赖消息残留 streaming 标记", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const isRunningBlock = source.slice(source.indexOf("const isCurrentAgentRunning"), source.indexOf("  useEffect(() => {", source.indexOf("const isCurrentAgentRunning")));

    expect(isRunningBlock).toContain("state.agent.isSending");
    expect(isRunningBlock).toContain("state.agent.runStartedAtByChatId[state.agent.currentChatId]");
    expect(isRunningBlock).toContain("state.agent.optimisticSendingByChatId[state.agent.currentChatId]");
    expect(isRunningBlock).not.toContain("message.isStreaming");
    expect(isRunningBlock).not.toContain("message.reasoningStreaming");
  });

  it("passes current chat sending state into thread activity rendering", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const threadBlock = source.slice(source.indexOf("<AgentThreadMessages"), source.indexOf("/>", source.indexOf("<AgentThreadMessages")) + 2);

    expect(threadBlock).toContain("messages={state.agent.messages}");
    expect(threadBlock).toContain("isSending={state.agent.isSending}");
  });

  it("only enables friendly platform API error fallback in account mode", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const threadBlock = source.slice(source.indexOf("<AgentThreadMessages"), source.indexOf("/>", source.indexOf("<AgentThreadMessages")) + 2);

    expect(source).toContain('const isAccountMode = state.bootstrap?.app.userMode === "account";');
    expect(source).toContain("const sanitizePlatformApiErrors = isAccountMode;");
    expect(threadBlock).toContain("sanitizePlatformApiErrors={sanitizePlatformApiErrors}");
    expect(threadBlock).not.toContain("accountMode=");
  });

  it("uses the platform quota precheck only in credits preview", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const sendBlock = source.slice(source.indexOf("async function sendMessage("), source.indexOf("async function removeQueuedMessage"));

    expect(sendBlock).toContain("isAccountTokenQuotaExhausted(state.bootstrap)");
    expect(sendBlock).toContain('if (creditsPreview && resolvedConversationModel.candidate?.source === "platform"');
    expect(sendBlock).toContain("requestCreditsExhaustedPrompt()");
  });

  it("keeps background run lifecycle events intact for reducer completion semantics", () => {
    const source = readAgentRuntimeBridgeSource();
    const subscriptionBlock = source.slice(source.indexOf("connectionUnsubscribersRef.current = ["), source.indexOf("useEffect(() => {\n    const chatId = state.agent.currentChatId;"));

    expect(subscriptionBlock).toContain("nextConnection.onRunLifecycle((chatId, event) => {");
    expect(subscriptionBlock).toContain("if (chatId === subscribedChatRef.current)");
    expect(subscriptionBlock).toContain("dispatch(agentActions.wsEventReceived(event));");
    expect(subscriptionBlock).not.toContain("nextConnection.onRunStatus");
    expect(subscriptionBlock).not.toContain('event: "run_status"');
  });

  it("consumes the shared AgentRuntimeBridge connection instead of owning websocket lifecycle", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain("const { connection, ensureChatSubscription, taskStateCoordinator } = useAgentRuntimeBridge();");
    expect(source).toContain("connection.onStatusResult((chatId, content) => {");
    expect(source).toContain("subscribedChatId: state.agent.currentChatId");
    expect(source).not.toContain("connectWebSocket(");
    expect(source).not.toContain("connectionRef.current?.close()");
    expect(source).not.toContain("const subscribeAgentChat = useCallback");
  });

  it("guards duplicate stop requests while a stop control frame is in flight", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const normalizedSource = source.replace(/\r\n/g, "\n");
    const sendDisabledBlock = normalizedSource.slice(
      normalizedSource.indexOf("const composerSendDisabled"),
      normalizedSource.indexOf("const composerStopDisabled")
    );
    const submitDisabledBlock = normalizedSource.slice(
      normalizedSource.indexOf("const composerSubmitDisabled"),
      normalizedSource.indexOf("\n\n  useEffect", normalizedSource.indexOf("const composerSubmitDisabled"))
    );

    expect(source).toContain("const stopInFlight = state.agent.currentChatId ? Boolean(state.agent.stopInFlightByChatId[state.agent.currentChatId]) : false;");
    expect(source).toContain("const stopRequestLocksRef = useRef<Set<string>>(new Set());");
    expect(source).toContain("input.stopRequestLocks.has(chatId)");
    expect(source).toContain("const composerStopDisabled = stopInFlight");
    expect(sendDisabledBlock).not.toContain("stopInFlight");
    expect(submitDisabledBlock).toContain('composerPrimaryAction === "stop"');
  });

  it("switches the single Goal composer button between Stop and Send from user intent", () => {
    const source = readFileSync(homePageSourcePath, "utf8").replace(/\r\n/g, "\n");
    const stopBlock = source.slice(
      source.indexOf("function stopCurrentTurn()"),
      source.indexOf("async function controlGoal")
    );
    const conversationComposer = source.slice(
      source.indexOf("{state.agent.currentChatId && currentGoal ? ("),
      source.indexOf('<input ref={fileInputRef}', source.indexOf("{state.agent.currentChatId && currentGoal ? ("))
    );
    expect(agentComposerPrimaryAction({ isRunning: true, isGoalActive: true, hasIntent: false })).toBe("stop");
    expect(agentComposerPrimaryAction({ isRunning: true, isGoalActive: true, hasIntent: true })).toBe("send");
    expect(agentComposerPrimaryAction({ isRunning: true, isGoalActive: false, hasIntent: true })).toBe("send");
    expect(agentComposerPrimaryAction({ isRunning: false, isGoalActive: false, hasIntent: false })).toBe("send");
    const paused = { isRunning: false, isGoalActive: false, hasIntent: false, canContinue: true };
    expect(agentComposerPrimaryAction(paused)).toBe("continue");
    expect(agentComposerPrimaryAction({ ...paused, hasIntent: true })).toBe("send");
    expect(agentComposerPrimaryAction({ ...paused, isRunning: true })).toBe("stop");
    const button = renderToString(<ComposerSubmitButton isSending={false} disabled={false}
      sendLabel="发送" stopLabel="停止" continueLabel="继续" onClick={vi.fn()} />);
    expect(button).toContain('aria-label="继续"');
    expect(button).toContain('title="继续"');
    expect(button).toContain('lucide-play');
    expect(conversationComposer.match(/<ComposerSubmitButton/g)).toHaveLength(1);
    expect(source).toContain('isSending={composerPrimaryAction === "stop"}');
    expect(source).toContain('onClick={composerPrimaryAction === "stop" ? stopCurrentTurn : () => void sendMessage()}');
    expect(stopBlock).toContain('controlGoal({ chatId, goalId: goal.goal_id, action: "pause" })');
    expect(stopBlock.indexOf("return;")).toBeLessThan(stopBlock.indexOf("requestAgentStop({"));
  });

  it("holds one synchronous Goal control lock per chat through async calibration", () => {
    const source = readFileSync(homePageSourcePath, "utf8").replace(/\r\n/g, "\n");
    const controlBlock = source.slice(
      source.indexOf("async function controlGoal"),
      source.indexOf("/**\n   * Updates the input draft")
    );
    const sendBlock = source.slice(
      source.indexOf("async function sendMessage("),
      source.indexOf("/**\n   * Stops the current Agent turn.")
    );

    expect(controlBlock).toContain("goalMutationLocksRef.current.has(request.chatId)");
    expect(controlBlock).toContain("goalMutationLocksRef.current.add(request.chatId)");
    expect(controlBlock.indexOf("await connection.controlGoal({"))
      .toBeLessThan(controlBlock.indexOf("goalMutationLocksRef.current.delete(request.chatId)"));
    expect(sendBlock).not.toContain("goalMutationLocksRef");
  });

  it("locks duplicate stop clicks before React state re-renders", () => {
    const stop = vi.fn();
    const dispatch = vi.fn();
    const track = vi.fn();
    const stopRequestLocks = new Set<string>();
    const input = {
      chatId: "chat-1",
      connection: { stop },
      stopInFlightByChatId: {},
      stopRequestLocks,
      dispatch,
      track
    };

    expect(requestAgentStop(input)).toBe(true);
    expect(requestAgentStop(input)).toBe(false);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith("chat-1");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "agent/stopRequested", chatId: "chat-1" });
    expect(track).toHaveBeenCalledTimes(1);
    expect(stopRequestLocks.has("chat-1")).toBe(true);
  });

  it("returns false without locking when there is no active connection", () => {
    const dispatch = vi.fn();
    const track = vi.fn();
    const stopRequestLocks = new Set<string>();
    const input = {
      chatId: "chat-1",
      connection: null,
      stopInFlightByChatId: {},
      stopRequestLocks,
      dispatch,
      track
    };

    expect(requestAgentStop(input)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    expect(stopRequestLocks.has("chat-1")).toBe(false);
  });

  it("refresh effect uses background hydrate instead of foreground history loading", () => {
    const source = readAgentRuntimeBridgeSource();

    expect(source).toContain("state.agent.currentHistoryHydrateRequestIdByChatId[chatId]");
    expect(source).toContain("hydrateAgentThreadInBackground(clients.memmyAgent, dispatch, chatId);");
    expect(source).toContain("if (!state.agent.isLoadingSessions) {");
    expect(source).not.toContain("pendingCanonicalHydrateByChatId[chatId]) {\n        loadAgentThread");
  });

  it("metadata-only task refresh reads sessions and sidebar state without hydrating messages", () => {
    const source = readAgentRuntimeBridgeSource();
    const refreshEffect = source.slice(source.indexOf("state.agent.refreshRequested || !enabled || state.agent.recoveringGeneration !== null"), source.indexOf("  }, [\n    clients?.memmyAgent,\n    dispatch,\n    enabled"));
    const refreshTaskList = source.slice(source.indexOf("export function refreshAgentTaskList"), source.indexOf("function isAgentConnectionEvent"));

    expect(refreshEffect).toContain("Object.entries(state.agent.pendingCanonicalHydrateByChatId)");
    expect(refreshEffect).toContain("hydrateAgentThreadInBackground(clients.memmyAgent, dispatch, chatId);");
    expect(refreshEffect).toContain("taskStateCoordinator?.refreshTaskState();");
    expect(refreshTaskList).toContain("client.getSessionSnapshot({ timeoutMs: 10_000 })");
    expect(refreshTaskList).toContain("client.readSidebarState()");
    expect(refreshTaskList).not.toContain("readWebuiThread");
  });

  it("hydrates agent threads in the background without foreground history actions", async () => {
    const dispatch = vi.fn();
    const client = {
      chatIdToSessionKey: (chatId: string) => `websocket:${chatId}`,
      readWebuiThread: vi.fn(async () => ({
        schemaVersion: 1,
        sessionKey: "websocket:chat-1",
        messages: [{ role: "assistant", content: "后台完成" }]
      }))
    };

    hydrateAgentThreadInBackground(client as any, dispatch, "chat-1");
    await Promise.resolve();
    await Promise.resolve();

    expect(client.readWebuiThread).toHaveBeenCalledWith("websocket:chat-1");
    expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual([
      "agent/historyHydrateLoading",
      "agent/historyHydrateLoaded"
    ]);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent/historyLoading" }));
  });

  it("background hydrate failures stay scoped to the hydrated chat", async () => {
    const dispatch = vi.fn();
    const client = {
      chatIdToSessionKey: (chatId: string) => `websocket:${chatId}`,
      readWebuiThread: vi.fn(async () => {
        throw new Error("missing thread");
      })
    };

    hydrateAgentThreadInBackground(client as any, dispatch, "chat-1");
    await Promise.resolve();
    await Promise.resolve();

    expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual([
      "agent/historyHydrateLoading",
      "agent/historyHydrateFailed"
    ]);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent/error" }));
  });

  it("accepts status_result only for the pending and subscribed chat", () => {
    expect(shouldAcceptAgentStatusResult({
      pendingStatusChatId: "chat-1",
      subscribedChatId: "chat-1",
      resultChatId: "chat-1"
    })).toBe(true);
    expect(shouldAcceptAgentStatusResult({
      pendingStatusChatId: null,
      subscribedChatId: "chat-1",
      resultChatId: "chat-1"
    })).toBe(false);
    expect(shouldAcceptAgentStatusResult({
      pendingStatusChatId: "chat-1",
      subscribedChatId: null,
      resultChatId: "chat-1"
    })).toBe(false);
    expect(shouldAcceptAgentStatusResult({
      pendingStatusChatId: "chat-1",
      subscribedChatId: "chat-2",
      resultChatId: "chat-1"
    })).toBe(false);
  });

  it("requests agent restart through the websocket command path and analytics", () => {
    const restart = vi.fn();
    const ensureChatSubscription = vi.fn();
    const dispatch = vi.fn();
    const track = vi.fn();
    const storage = new MemoryStorage();

    expect(requestAgentRestart({
      chatId: "chat-1",
      connection: { restart },
      ensureChatSubscription,
      dispatch,
      track,
      storage,
      now: () => 1781240000000
    })).toBe(true);

    expect(ensureChatSubscription).toHaveBeenCalledWith("chat-1");
    expect(restart).toHaveBeenCalledWith("chat-1");
    expect(mockCallOrder(ensureChatSubscription)).toBeLessThan(mockCallOrder(restart));
    expect(dispatch).toHaveBeenCalledWith({ type: "agent/restartRequested", startedAt: 1781240000000 });
    expect(track).toHaveBeenCalledWith({ name: "agent_restart_requested", params: { page_path: "/main" }, consentTier: "basic" });
    expect(parseStoredAgentRestartState(storage.getItem(AGENT_RESTART_STATE_STORAGE_KEY))).toEqual({
      chatId: "chat-1",
      startedAt: 1781240000000,
      sawDisconnect: false
    });
  });

  it("does not request restart without a current chat or websocket connection", () => {
    const restart = vi.fn();
    const ensureChatSubscription = vi.fn();
    const dispatch = vi.fn();
    const track = vi.fn();

    expect(requestAgentRestart({ chatId: null, connection: { restart }, ensureChatSubscription, dispatch, track })).toBe(false);
    expect(requestAgentRestart({ chatId: "chat-1", connection: null, ensureChatSubscription, dispatch, track })).toBe(false);
    expect(restart).not.toHaveBeenCalled();
    expect(ensureChatSubscription).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
  });

  it("opens the system media picker directly from the plus button without rendering a floating media menu", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain("onClick={openMediaFilePicker}");
    expect(source).not.toContain("function ComposerMediaMenu");
    expect(source).not.toContain("setMediaMenuOpen");
    expect(source).not.toContain("aria-haspopup=\"menu\"");
    expect(source).not.toContain("role=\"menuitem\"");
  });

  it("renders composer media previews as compact thumbnail and file chips", () => {
    const html = renderToString(
      <ComposerMediaPreviewStrip
        items={[
          readyImage({ id: "one", fileName: "shot.png", previewUrl: "blob:shot", originalBytes: 2048, encodedBytes: 1024 }),
          { id: "two", sourceKey: "image:broken.png", fileName: "broken.png", kind: "image", previewUrl: "blob:broken", status: "error", originalBytes: 1024, errorKey: "home.media.error.sendReadFailed" },
          readyFile({ id: "three", fileName: "report.pdf", originalBytes: 4096 }),
          readyFile({ id: "doc", fileName: "brief.docx", originalBytes: 3072, uploadMime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", extension: ".docx" }),
          readyFile({ id: "four", fileName: "sheet.xlsx", originalBytes: 2048, uploadMime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extension: ".xlsx" }),
          readyFile({ id: "deck", fileName: "deck.pptx", originalBytes: 1536, uploadMime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", extension: ".pptx" }),
          readyFile({ id: "text", fileName: "notes.txt", originalBytes: 512, uploadMime: "text/plain", extension: ".txt" }),
          readyFile({ id: "csv", fileName: "table.csv", originalBytes: 768, uploadMime: "text/csv", extension: ".csv" }),
          readyFile({ id: "five", fileName: "data.json", originalBytes: 1024, uploadMime: "application/json", extension: ".json" }),
          readyFile({ id: "xml", fileName: "payload.xml", originalBytes: 640, uploadMime: "application/xml", extension: ".xml" })
        ]}
        onRemove={() => undefined}
        removeLabel="移除"
        selectedLabel="已选择媒体"
      />
    );
    const compactHtml = html.replace(/<!-- -->/g, "");

    expect(html).toContain('src="blob:shot"');
    expect(html).toContain('src="blob:broken"');
    expect(html).toContain('data-testid="agent-attachment-card-image"');
    expect(html).toContain('class="agent-attachment-card__action"');
    expect(html).toContain('aria-label="shot.png"');
    expect(html).toContain('data-testid="agent-attachment-card-file"');
    expect(html).toContain("composer-media-preview-strip");
    expect(html).toContain("agent-attachment-card");
    expect(html).toContain("agent-attachment-card__preview");
    expect(html).toContain("agent-attachment-card__name");
    expect(html).toContain("agent-attachment-card__meta");
    expect(html).toContain(">shot<");
    expect(html).toContain(">report.pdf<");
    expect(html).toContain(">brief.docx<");
    expect(html).toContain(">sheet.xlsx<");
    expect(html).toContain(">deck.pptx<");
    expect(html).toContain(">notes.txt<");
    expect(html).toContain(">table.csv<");
    expect(html).toContain(">data.json<");
    expect(html).toContain(">payload.xml<");
    expect(compactHtml).toContain("XLSX · 2.0 KB");
    expect(compactHtml).toContain("PPTX · 1.5 KB");
    expect(compactHtml).toContain("TXT · 512 B");
    expect(compactHtml).toContain("CSV · 768 B");
    expect(compactHtml).toContain("JSON · 1.0 KB");
    expect(compactHtml).toContain("XML · 640 B");
    expect(html).toContain('data-testid="agent-file-icon-pdf"');
    expect(html).toContain('data-testid="agent-file-icon-docx"');
    expect(html).toContain('data-testid="agent-file-icon-xlsx"');
    expect(html).toContain('data-testid="agent-file-icon-pptx"');
    expect(html).toContain("agent-attachment-card__file-tile--pdf");
    expect(html).toContain("agent-attachment-card__file-tile--docx");
    expect(html).toContain("agent-attachment-card__file-tile--xlsx");
    expect(html).toContain("agent-attachment-card__file-tile--pptx");
    expect(html).toContain('data-neutral-file-kind="text"');
    expect(html).toContain('data-neutral-file-kind="data"');
    expect(html).toContain('data-neutral-file-kind="sheet"');
    expect(html).toContain('aria-label="PDF file"');
    expect(html).toContain('aria-label="Word document"');
    expect(html).toContain('aria-label="Spreadsheet file"');
    expect(html).toContain('aria-label="Presentation file"');
    expect(html).toContain('aria-label="File attachment"');
    expect(html).not.toContain("absolute -right-1 -bottom-1");
    expect(html).not.toContain('data-testid="composer-file-kind-');
    expect(compactHtml).toContain("PNG · 2.0 KB");
    expect(compactHtml).not.toContain("-&gt;");
    expect(compactHtml).toContain("PDF · 4.0 KB");
    expect(compactHtml).toContain("CSV · 768 B");
    expect(compactHtml).toContain("JSON · 1.0 KB");
    expect(html).toContain("文件读取失败，请重新选择。");
    expect(html).toContain("移除: shot.png");
    expect(html).not.toContain("clip.mp4");
  });

  it("renders send and stop actions as mutually exclusive button states", () => {
    const sendHtml = renderToString(<ComposerSubmitButton isSending={false} disabled={false} sendLabel="发送" stopLabel="停止" onClick={() => undefined} />);
    const stopHtml = renderToString(<ComposerSubmitButton isSending disabled={false} sendLabel="发送" stopLabel="停止" onClick={() => undefined} />);
    const disabledHtml = renderToString(<ComposerSubmitButton isSending={false} disabled sendLabel="发送" stopLabel="停止" onClick={() => undefined} />);

    expect(sendHtml).toContain("发送");
    expect(sendHtml).toContain('data-icon="send"');
    expect(sendHtml).toContain("composer-action-submit");
    expect(sendHtml).toContain("bg-action-sky");
    expect(sendHtml).toContain("translate(-1px, 1px)");
    expect(sendHtml).not.toContain("停止");
    expect(sendHtml).not.toContain('data-icon="pause"');
    expect(sendHtml).not.toContain('data-icon="stop-square"');

    expect(stopHtml).toContain("停止");
    expect(stopHtml).toContain("composer-action-submit");
    expect(stopHtml).toContain("bg-action-sky");
    expect(stopHtml).toContain("block shrink-0 bg-white");
    expect(stopHtml).toContain('width:11px');
    expect(stopHtml).not.toContain('data-icon="stop-square"');
    expect(stopHtml).not.toContain("发送");
    expect(stopHtml).not.toContain('data-icon="send"');
    expect(stopHtml).not.toContain('data-icon="pause"');

    expect(disabledHtml).toContain("bg-text-ink/25");
    expect(disabledHtml).toContain("cursor-not-allowed");
    expect(disabledHtml).not.toContain("bg-action-sky");
  });

  it("translates media send error keys for visible agent errors", () => {
    expect(agentErrorText("home.media.error.sendUnsupported")).toBe("当前不支持此文件格式。请上传图片、PDF、Office 文档或文本文件。");
    expect(agentErrorText("home.modelSelector.unavailable")).toBe("当前模型或连接已失效，无法继续调用，需要切换模型。");
    expect(agentErrorText("message_request_rejected:model_selection_unavailable")).toBe("当前模型或连接已失效，无法继续调用，需要切换模型。");
    expect(agentErrorText("asr.error.microphonePermissionDenied.mac")).toBe(
      "麦克风权限未开启。请到 系统设置 › 隐私与安全性 › 麦克风 中开启 Memmy"
    );
    expect(agentErrorText("asr.error.microphonePermissionDenied.windows")).toBe(
      "麦克风权限未开启。请到 设置 › 隐私和安全性 › 麦克风 中开启 Memmy"
    );
    expect(agentErrorText("plain error")).toBe("操作未完成，请重试");
    expect(agentErrorText("request_timeout")).toBe("请求超时，请重试");
    expect(agentErrorText(null)).toBeNull();
  });

  it("shows a dedicated message when voice input has no ASR model configured", () => {
    expect(toReadableAsrError(new Error("Assigned ASR model is unavailable"))).toBe("home.asrNotConfigured");
    expect(agentErrorText("home.asrNotConfigured")).toBe("未配置 ASR 模型，请先配置后再使用语音输入");
    expect(agentErrorText("语音识别失败：ASR model catalog is not configured")).toBe("未配置 ASR 模型，请先配置后再使用语音输入");
  });

  it("keeps the model unavailable reason when a tombstone blocks new-chat creation", async () => {
    const dispatch = vi.fn();

    await expect(submitAgentComposerMessage({
      chatId: null,
      modelPreset: "deleted-preset",
      connection: {
        getReadyGeneration: () => 1,
        newChat: vi.fn(async () => {
          throw new MemmyAgentMessageRejectedError("new_chat_rejected", "model_selection_unavailable");
        }),
        submitMessage: vi.fn()
      },
      content: "继续",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer: vi.fn(),
      scopeKey: "new-task"
    })).resolves.toBe(false);

    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "agent/operationFailed",
      error: expect.objectContaining({
        message: "new_chat_rejected:model_selection_unavailable",
        scopeKey: "new-task"
      })
    }));
    expect(agentErrorText("new_chat_rejected:model_selection_unavailable")).toBe(
      "当前模型或连接已失效，无法继续调用，需要切换模型。"
    );
  });

  it("blank composer first send creates chat then sends message", async () => {
    const newChat = vi.fn(async (
      _expectedGeneration: number,
      _timeoutMs?: number,
      _modelPreset?: string | null,
      _clientRequestId?: string
    ) => ({
      chatId: "chat-new",
      modelPreset: "desktop-openai-gpt-5-confirmed"
    }));
    const sendMessage = vi.fn(async () => ({ status: "accepted" as const }));
    const getReadyGeneration = vi.fn(() => 1);
    const ensureChatSubscription = vi.fn();
    const dispatch = vi.fn();
    const track = vi.fn();
    const clearComposer = vi.fn();
    const setCreatingChat = vi.fn();
    const onNewChatMessageSent = vi.fn();
    const encodedBlob = new Blob(["png"], { type: "image/png" });
    const uploadAgentMedia = vi.fn(async () => [
      { path: "/media/websocket/webui/shot.png", url: "http://agent.local/api/media/sig/shot", name: "shot.png", kind: "image" as const, mime: "image/png" as const, bytes: 3 },
      { path: "/media/websocket/webui/小短文.pdf", url: "http://agent.local/api/media/sig/report", name: "小短文.pdf", kind: "file" as const, mime: "application/pdf" as const, bytes: 12 }
    ]);

    await expect(submitAgentComposerMessage({
      chatId: null,
      connection: { getReadyGeneration, newChat, submitMessage: sendMessage },
      ensureChatSubscription,
      content: " 帮我整理计划 ",
      language: "zh-CN",
      pendingAttachments: [
        readyImage({ fileName: "shot.png", encodedBlob, encodedBytes: 3 }),
        readyFile({ fileName: "小短文.pdf", uploadBlob: new Blob(["%PDF-report"], { type: "application/pdf" }), originalBytes: 12 })
      ],
      uploadAgentMedia,
      dispatch,
      track,
      setCreatingChat,
      clearComposer,
      onNewChatMessageSent
    })).resolves.toBe(true);

    expect(newChat).toHaveBeenCalledWith(1, 5000, undefined, expect.any(String));
    expect(dispatch).toHaveBeenNthCalledWith(1, { type: "agent/newChatCreated", chatId: "chat-new" });
    expect(dispatch).toHaveBeenNthCalledWith(2, {
      type: "agent/userMessageQueued",
      queueIfBusy: true,
      chatId: "chat-new",
      content: "帮我整理计划",
      media: [
        { url: "http://agent.local/api/media/sig/shot", name: "shot.png", kind: "image", path: "/media/websocket/webui/shot.png" },
        { url: "http://agent.local/api/media/sig/report", name: "小短文.pdf", kind: "file", path: "/media/websocket/webui/小短文.pdf" }
      ],
      focus: true,
      clientRequestId: expect.any(String),
      target: { kind: "standalone" }
    });
    expect(uploadAgentMedia).toHaveBeenCalledWith([
      { blob: encodedBlob, name: "shot.png", kind: "image", mime: "image/png" },
      { blob: expect.any(Blob), name: "小短文.pdf", kind: "file", mime: "application/pdf" }
    ]);
    expect(sendMessage).toHaveBeenCalledWith({
      chatId: "chat-new",
      content: "帮我整理计划",
      clientRequestId: expect.any(String),
      target: { kind: "standalone" },
      language: "zh-CN",
      modelPreset: "desktop-openai-gpt-5-confirmed",
      media: [
        { path: "/media/websocket/webui/shot.png", url: "http://agent.local/api/media/sig/shot", name: "shot.png", kind: "image", mime: "image/png", bytes: 3 },
        { path: "/media/websocket/webui/小短文.pdf", url: "http://agent.local/api/media/sig/report", name: "小短文.pdf", kind: "file", mime: "application/pdf", bytes: 12 }
      ]
    }, 1);
    expect(newChat.mock.calls[0]?.[3]).toBe(sendMessage.mock.calls[0]?.[0].clientRequestId);
    expect(ensureChatSubscription).toHaveBeenCalledWith("chat-new");
    expect(mockCallOrder(ensureChatSubscription)).toBeLessThan(mockCallOrder(sendMessage));
    expect(mockCallOrder(sendMessage)).toBeLessThan(mockCallOrder(dispatch, 1));
    expect(setCreatingChat).toHaveBeenNthCalledWith(1, true);
    expect(setCreatingChat).toHaveBeenLastCalledWith(false);
    expect(clearComposer).toHaveBeenCalledTimes(1);
    expect(onNewChatMessageSent).toHaveBeenCalledWith("chat-new");
    expect(track).toHaveBeenCalledWith({ name: "agent_send_message", params: { page_path: "/main" }, consentTier: "basic" });
  });

  it("resends an edited queue attachment by its saved path without reuploading", async () => {
    const image = queuedMediaToPendingAttachment({
      kind: "image", name: "screenshot.png", url: "http://agent.local/media/screenshot", path: "/media/websocket/webui/screenshot.png",
    }, "queued-id", 0);
    const file = queuedMediaToPendingAttachment({
      kind: "file", name: "notes.pdf", path: "/media/websocket/webui/notes.pdf",
    }, "queued-id", 1);
    const uploadAgentMedia = vi.fn(async () => []);
    const submitMessage = vi.fn(async () => ({ status: "queued" as const }));
    expect(await submitAgentComposerMessage({
      chatId: "chat-1",
      connection: { getReadyGeneration: () => 1, newChat: vi.fn(), submitMessage },
      content: "改后的说明",
      pendingAttachments: [image, file],
      uploadAgentMedia,
      dispatch: vi.fn(),
      track: vi.fn(),
      clearComposer: vi.fn(),
    })).toBe(true);
    expect(uploadAgentMedia).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith(expect.objectContaining({
      media: [
        expect.objectContaining({ path: "/media/websocket/webui/screenshot.png", kind: "image" }),
        expect.objectContaining({ path: "/media/websocket/webui/notes.pdf", kind: "file" }),
      ],
    }), 1);
  });

  it("sends a stored recording transcript by path without uploading a cache copy", async () => {
    const transcript = uploadedMediaToPendingAttachment({
      kind: "file", name: "录音转写-2026-11-03T02-00-00-000Z.txt",
      path: "/workspace/recordings/录音转写-2026-11-03T02-00-00-000Z.txt",
      url: "/api/media/ws/transcript", mime: "text/plain", bytes: 24,
    });
    const uploadAgentMedia = vi.fn(async () => []);
    const submitMessage = vi.fn(async () => ({ status: "accepted" as const }));

    expect(await submitAgentComposerMessage({
      chatId: "chat-1",
      connection: { getReadyGeneration: () => 1, newChat: vi.fn(), submitMessage },
      content: "请看录音转写",
      pendingAttachments: [transcript],
      uploadAgentMedia,
      dispatch: vi.fn(),
      track: vi.fn(),
      clearComposer: vi.fn(),
    })).toBe(true);

    expect(uploadAgentMedia).not.toHaveBeenCalled();
    expect(submitMessage).toHaveBeenCalledWith(expect.objectContaining({
      media: [expect.objectContaining({
        path: "/workspace/recordings/录音转写-2026-11-03T02-00-00-000Z.txt",
        name: "录音转写-2026-11-03T02-00-00-000Z.txt",
      })],
    }), 1);
  });

  it("keeps a new project target on the optimistic task action", async () => {
    const dispatch = vi.fn();
    const sendMessage = vi.fn(async () => ({ status: "accepted" as const }));
    const projectTarget = { kind: "project" as const, projectId: "project-a" };

    await expect(submitAgentComposerMessage({
      chatId: null,
      target: projectTarget,
      connection: {
        getReadyGeneration: () => 1,
        newChat: vi.fn(async () => ({ chatId: "chat-project", modelPreset: "desktop-openai-gpt-5" })),
        submitMessage: sendMessage
      },
      content: "检查项目",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer: vi.fn()
    })).resolves.toBe(true);

    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      chatId: "chat-project",
      target: projectTarget
    }), 1);
    expect(dispatch).toHaveBeenCalledWith({
      type: "agent/userMessageQueued",
      queueIfBusy: true,
      chatId: "chat-project",
      content: "检查项目",
      media: [],
      focus: true,
      clientRequestId: expect.any(String),
      target: projectTarget
    });
  });

  it("existing chat send does not create a new chat", async () => {
    const newChat = vi.fn(async () => ({ chatId: "unused-chat", modelPreset: "desktop-openai-gpt-5" }));
    const sendMessage = vi.fn(async () => ({ status: "accepted" as const }));
    const getReadyGeneration = vi.fn(() => 1);
    const ensureChatSubscription = vi.fn();
    const dispatch = vi.fn();
    const onNewChatMessageSent = vi.fn();

    await expect(submitAgentComposerMessage({
      chatId: "chat-1",
      connection: { getReadyGeneration, newChat, submitMessage: sendMessage },
      ensureChatSubscription,
      content: "继续",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer: vi.fn(),
      onNewChatMessageSent
    })).resolves.toBe(true);

    expect(newChat).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith({
      type: "agent/userMessageQueued",
      queueIfBusy: true,
      chatId: "chat-1",
      content: "继续",
      media: [],
      focus: true,
      clientRequestId: expect.any(String)
    });
    expect(ensureChatSubscription).toHaveBeenCalledWith("chat-1");
    expect(sendMessage).toHaveBeenCalledWith({
      chatId: "chat-1",
      content: "继续",
      clientRequestId: expect.any(String),
      media: []
    }, 1);
    expect(mockCallOrder(ensureChatSubscription)).toBeLessThan(mockCallOrder(sendMessage));
    expect(mockCallOrder(sendMessage)).toBeLessThan(mockCallOrder(dispatch));
    expect(onNewChatMessageSent).not.toHaveBeenCalled();
  });

  it("clears the composer and renders the user message before send confirmation", async () => {
    let confirmSend!: () => void;
    const sendMessage = vi.fn(() => new Promise<{ status: "accepted" }>((resolve) => {
      confirmSend = () => resolve({ status: "accepted" });
    }));
    const dispatch = vi.fn();
    const clearComposer = vi.fn();
    const settleComposer = vi.fn();
    const submission = submitAgentComposerMessage({
      chatId: "chat-1",
      connection: {
        getReadyGeneration: () => 1,
        newChat: vi.fn(async () => ({ chatId: "unused-chat", modelPreset: "desktop-openai-gpt-5" })),
        submitMessage: sendMessage
      },
      content: "等待正式接受",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer,
      settleComposer
    });

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "agent/userMessageQueued",
      queueIfBusy: true,
      chatId: "chat-1",
      content: "等待正式接受"
    }));
    expect(clearComposer).toHaveBeenCalledOnce();
    expect(settleComposer).not.toHaveBeenCalled();

    confirmSend();
    await expect(submission).resolves.toBe(true);
    expect(settleComposer).toHaveBeenCalledOnce();
  });

  it("keeps a running chat's submitted follow-up in the queue before and after confirmation", async () => {
    let state = agentReducer(initialAgentState, { type: "agent/newChatCreated", chatId: "chat-running" });
    state = agentReducer(state, {
      type: "agent/wsEvent",
      event: { event: "run_status", chat_id: "chat-running", status: "running", started_at: 1780732800 }
    });
    state = agentReducer(state, {
      type: "agent/wsEvent",
      event: { event: "delta", chat_id: "chat-running", text: "原来的回答仍在生成" }
    });
    const runningMessages = state.messages;
    let confirmQueue!: () => void;
    const submitMessage = vi.fn(() => new Promise<{ status: "queued" }>((resolve) => {
      confirmQueue = () => {
        state = agentReducer(state, {
          type: "agent/wsEvent",
          event: {
            event: "message_queued",
            chat_id: "chat-running",
            client_request_id: "66666666-6666-4666-8666-666666666666",
            item: {
              client_request_id: "66666666-6666-4666-8666-666666666666",
              text: "排到下一条",
              media_urls: [],
              queued_at: new Date().toISOString(),
              source: { kind: "gui", channel: "websocket" },
              queue_surface: "chat_composer"
            }
          }
        });
        resolve({ status: "queued" });
      };
    }));
    const dispatch = vi.fn((action) => { state = agentReducer(state, action); });
    const clearComposer = vi.fn();

    const submission = submitAgentComposerMessage({
      chatId: "chat-running",
      clientRequestId: "66666666-6666-4666-8666-666666666666",
      connection: {
        getReadyGeneration: () => 1,
        newChat: vi.fn(async () => ({ chatId: "unused-chat", modelPreset: "desktop-openai-gpt-5" })),
        submitMessage
      },
      content: "排到下一条",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer
    });

    expect(state.messages).toBe(runningMessages);
    expect(state.queuedMessagesByChatId["chat-running"]).toHaveLength(1);
    expect(state.queuedMessagesByChatId["chat-running"]?.[0]?.status).toBe("sending");
    expect(state.isSending).toBe(true);
    confirmQueue();
    await expect(submission).resolves.toBe(true);
    expect(state.messages).toBe(runningMessages);
    expect(state.queuedMessagesByChatId["chat-running"]).toHaveLength(1);
    expect(state.queuedMessagesByChatId["chat-running"]?.[0]?.status).toBe("queued");
    expect(state.isSending).toBe(true);

    expect(submitMessage).toHaveBeenCalledWith(expect.objectContaining({
      chatId: "chat-running",
      clientRequestId: "66666666-6666-4666-8666-666666666666"
    }), 1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "agent/userMessageQueued",
      queueIfBusy: true,
      chatId: "chat-running",
      clientRequestId: "66666666-6666-4666-8666-666666666666"
    }));
    expect(clearComposer).toHaveBeenCalledOnce();
  });

  it("rolls back the optimistic message and restores the composer when confirmation fails", async () => {
    const dispatch = vi.fn();
    const clearComposer = vi.fn();
    const restoreComposer = vi.fn();
    const settleComposer = vi.fn();

    await expect(submitAgentComposerMessage({
      chatId: "chat-1",
      clientRequestId: "77777777-7777-4777-8777-777777777777",
      connection: {
        getReadyGeneration: () => 1,
        newChat: vi.fn(async () => ({ chatId: "unused-chat", modelPreset: "desktop-openai-gpt-5" })),
        submitMessage: vi.fn(() => Promise.reject(
          new MemmyAgentMessageRejectedError("message_request_rejected", "result_unknown")
        ))
      },
      content: "失败后恢复",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer,
      restoreComposer,
      settleComposer
    })).resolves.toBe(false);

    expect(clearComposer).toHaveBeenCalledOnce();
    expect(restoreComposer).toHaveBeenCalledOnce();
    expect(settleComposer).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith({
      type: "agent/optimisticMessageRejected",
      chatId: "chat-1",
      clientRequestId: "77777777-7777-4777-8777-777777777777"
    });
  });

  it("keeps the queue above pending cards and Goal next to the composer", () => {
    const source = readFileSync(homePageSourcePath, "utf8").replace(/\r\n/g, "\n");
    const flowStart = source.indexOf('<div className="agent-composer-flow">');
    const slashStart = source.indexOf("{slashMenuOpen && (", flowStart);
    const stackStart = source.indexOf('<div className="agent-composer-stack">', slashStart);
    const queueStart = source.indexOf("<AgentQueuedMessageList", flowStart);
    const pluginCardsStart = source.indexOf('className="conversation-feature-cards agent-confirmation-dock"', flowStart);
    const goalStart = source.indexOf("<AgentGoalBar", stackStart);
    const shellStart = source.indexOf('className="relative agent-composer-shell agent-composer-shell--expanded rounded-card-lg"', stackStart);

    expect(flowStart).toBeGreaterThan(0);
    expect(slashStart).toBeGreaterThan(flowStart);
    expect(stackStart).toBeGreaterThan(slashStart);
    expect(queueStart).toBeGreaterThan(flowStart);
    expect(pluginCardsStart).toBeGreaterThan(queueStart);
    expect(stackStart).toBeGreaterThan(pluginCardsStart);
    expect(goalStart).toBeGreaterThan(queueStart);
    expect(shellStart).toBeGreaterThan(goalStart);
    expect(source).toContain('ref={conversationPanelRef} data-waiting-card={pendingCardKey ? "true" : undefined} className="agent-conversation-panel flex flex-col h-full"');
    expect(source).toContain('ref={composerOverlayRef} className="agent-conversation-composer"');
    expect(source).toContain("updateAgentComposerOverlayHeight(panel, composer, measuredHeight)");
    expect(source).toContain('if (typeof ResizeObserver !== "undefined") return;');
    expect(source).toContain("currentQueuedMessages.length");
  });

  it("requests a queue snapshot after every unsuccessful queue steer", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const steerBlock = source.slice(
      source.indexOf("async function steerQueuedMessage"),
      source.indexOf("  function selectDraftTarget")
    );

    expect(steerBlock.match(/connection\.requestQueueSnapshot\(chatId, readyGeneration\);/g))
      .toHaveLength(2);
    expect(steerBlock).toContain('if (result.outcome === "already_dequeued")');
    expect(steerBlock).toContain("agentActions.queueItemSteerReset(chatId, clientRequestId)");
  });

  it("writes a queued question back only after removal, and leaves it queued when the composer is busy", () => {
    const source = readFileSync(homePageSourcePath, "utf8");
    const editBlock = source.slice(
      source.indexOf("async function editQueuedMessage"),
      source.indexOf("async function steerQueuedMessage")
    );
    const blockedAt = editBlock.indexOf('message: "home.queue.editBlocked"');
    const removedAt = editBlock.indexOf("const removed = await removeQueuedMessage(clientRequestId);");
    const draftAt = editBlock.indexOf("setCurrentComposerDraft(item.content);");

    expect(editBlock).toContain("queuedComposerEditDecision({");
    expect(editBlock).toContain('if (decision === "ignore" || !item || !chatId) return;');
    expect(editBlock).toContain('if (decision === "blocked")');
    expect(editBlock).toContain("if (!removed) return;");
    expect(editBlock).toContain("inputRef.current?.focus();");
    expect(blockedAt).toBeGreaterThan(0);
    expect(removedAt).toBeGreaterThan(blockedAt);
    expect(draftAt).toBeGreaterThan(removedAt);
  });

  it("writes the measured composer height and ignores sub-pixel-equivalent changes", () => {
    const testWindow = new Window();
    const panel = testWindow.document.createElement("section") as unknown as HTMLElement;
    const composer = testWindow.document.createElement("div") as unknown as HTMLElement;
    vi.spyOn(composer, "getBoundingClientRect")
      .mockReturnValueOnce({ height: 180.2 } as DOMRect)
      .mockReturnValueOnce({ height: 180.8 } as DOMRect)
      .mockReturnValueOnce({ height: 222.1 } as DOMRect);

    const initial = updateAgentComposerOverlayHeight(panel, composer);
    const unchanged = updateAgentComposerOverlayHeight(panel, composer, initial);
    const grown = updateAgentComposerOverlayHeight(panel, composer, unchanged);

    expect(initial).toBe(181);
    expect(unchanged).toBe(181);
    expect(grown).toBe(223);
    expect(panel.style.getPropertyValue("--agent-composer-overlay-height")).toBe("223px");
  });

  it("shows only what the person wrote when the wire text carries a reference or a hint", async () => {
    // The body sent to the Agent may differ from what the person wrote (a reference, a command, an assist
    // hint): the bubble shows only the sentence they wrote,
    // and the task title is pinned to that same sentence once the message has been sent.
    const sentence = "请小饭团查一下上次分享会一共来了多少人";
    const onMessageSent = vi.fn();

    await expect(submitAgentComposerMessage({
      chatId: "chat-demo",
      connection: {
        getReadyGeneration: () => 1,
        newChat: vi.fn(async () => ({ chatId: "unused-chat", modelPreset: "desktop-openai-gpt-5" })),
        submitMessage: vi.fn(async () => ({ status: "accepted" as const }))
      },
      content: `${sentence}\n\n/Users/sunq/签到表.md`,
      displayContent: sentence,
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch: vi.fn(),
      track: vi.fn(),
      clearComposer: vi.fn(),
      onMessageSent
    })).resolves.toBe(true);

    // The chatId only exists after sending: the guide uses it to write the title explicitly once it has the id.
    expect(onMessageSent).toHaveBeenCalledWith("chat-demo");
  });

  it("keeps the Goal command on the wire but shows only its objective", async () => {
    const sendMessage = vi.fn(async () => ({ status: "accepted" as const }));
    const dispatch = vi.fn();

    await expect(submitAgentComposerMessage({
      chatId: "chat-goal",
      connection: {
        getReadyGeneration: () => 1,
        newChat: vi.fn(async () => ({ chatId: "unused-chat", modelPreset: "desktop-openai-gpt-5" })),
        submitMessage: sendMessage
      },
      content: "/goal 编写亚洲流行文化网页",
      displayContent: "编写亚洲流行文化网页",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer: vi.fn()
    })).resolves.toBe(true);

    expect(sendMessage).toHaveBeenCalledWith({
      chatId: "chat-goal",
      content: "/goal 编写亚洲流行文化网页",
      clientRequestId: expect.any(String),
      media: []
    }, 1);
    expect(dispatch).toHaveBeenCalledWith({
      type: "agent/userMessageQueued",
      queueIfBusy: false,
      chatId: "chat-goal",
      content: "编写亚洲流行文化网页",
      media: [],
      focus: true,
      clientRequestId: expect.any(String)
    });
  });

  it("rejects an empty Goal objective with a localized toast before any Agent call", async () => {
    const newChat = vi.fn();
    const submitMessage = vi.fn(async () => ({ status: "accepted" as const }));
    const dispatch = vi.fn();
    const setComposerMediaError = vi.fn();
    const clearComposer = vi.fn();
    const track = vi.fn();
    const uploadAgentMedia = vi.fn(async () => []);

    await expect(submitAgentComposerMessage({
      chatId: "chat-goal",
      connection: {
        getReadyGeneration: () => 1,
        newChat,
        submitMessage
      },
      content: "/goal ",
      displayContent: "",
      pendingAttachments: [],
      uploadAgentMedia,
      dispatch,
      track,
      clearComposer,
      setComposerMediaError
    })).resolves.toBe(false);

    expect(setComposerMediaError).toHaveBeenCalledWith("home.composer.emptyMessage");
    const toastMessage = agentErrorText("home.composer.emptyMessage");
    expect(toastMessage).toBe("输入消息，点击发送以开始使用");
    expect(renderToString(<AgentOperationErrorSlot message={toastMessage} />)).toContain('role="alert"');
    expect(newChat).not.toHaveBeenCalled();
    expect(submitMessage).not.toHaveBeenCalled();
    expect(uploadAgentMedia).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    expect(clearComposer).not.toHaveBeenCalled();
  });

  it("newChat failure keeps composer input for retry", async () => {
    const sendMessage = vi.fn();
    const dispatch = vi.fn();
    const clearComposer = vi.fn();

    await expect(submitAgentComposerMessage({
      chatId: null,
      connection: { getReadyGeneration: () => 1, newChat: vi.fn(async () => { throw new Error("new chat failed"); }), submitMessage: sendMessage },
      content: "不要丢",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer
    })).resolves.toBe(false);

    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "agent/operationFailed",
      surface: "chat",
      error: expect.objectContaining({ source: "new-chat", message: "new chat failed" })
    }));
    expect(sendMessage).not.toHaveBeenCalled();
    expect(clearComposer).not.toHaveBeenCalled();
  });

  it("synchronous websocket send failure creates no optimistic message and keeps the composer", async () => {
    const dispatch = vi.fn();
    const clearComposer = vi.fn();
    const sendMessage = vi.fn(() => {
      throw new Error("gateway disconnected");
    });

    await expect(submitAgentComposerMessage({
      chatId: "chat-1",
      connection: {
        getReadyGeneration: () => 1,
        newChat: vi.fn(async () => ({ chatId: "unused-chat", modelPreset: "desktop-openai-gpt-5" })),
        submitMessage: sendMessage
      },
      content: "不要静默丢失",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer
    })).resolves.toBe(false);

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "agent/operationFailed",
      surface: "chat",
      error: expect.objectContaining({ source: "send", message: "gateway disconnected", chatId: "chat-1" })
    }));
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent/userMessageQueued" }));
    expect(clearComposer).not.toHaveBeenCalled();
  });

  it("does not restore the old delivery-uncertain flag after an acknowledged send", async () => {
    const dispatch = vi.fn();
    let generation: number | null = 1;
    const sendMessage = vi.fn(async () => {
      generation = null;
      return { status: "accepted" as const };
    });

    await expect(submitAgentComposerMessage({
      chatId: "chat-1",
      connection: {
        getReadyGeneration: () => generation,
        newChat: vi.fn(async () => ({ chatId: "unused-chat", modelPreset: "desktop-openai-gpt-5" })),
        submitMessage: sendMessage
      },
      content: "发送后立刻断线",
      pendingAttachments: [],
      uploadAgentMedia: vi.fn(async () => []),
      dispatch,
      track: vi.fn(),
      clearComposer: vi.fn()
    })).resolves.toBe(true);

    expect(dispatch).toHaveBeenCalledWith({
      type: "agent/userMessageQueued",
      queueIfBusy: true,
      chatId: "chat-1",
      content: "发送后立刻断线",
      media: [],
      focus: true,
      clientRequestId: expect.any(String)
    });
  });

  it("finishes a same-generation background send without stealing a chat selected during upload", async () => {
    const dispatch = vi.fn();
    const ensureChatSubscription = vi.fn();
    let selectionEpoch = 4;
    const uploadAgentMedia = vi.fn(async () => {
      selectionEpoch = 5;
      return [];
    });

    await expect(submitAgentComposerMessage({
      chatId: null,
      connection: {
        getReadyGeneration: () => 1,
        newChat: vi.fn(async () => ({ chatId: "background-chat", modelPreset: "desktop-openai-gpt-5" })),
        submitMessage: vi.fn(async () => ({ status: "accepted" as const }))
      },
      ensureChatSubscription,
      content: "后台完成",
      pendingAttachments: [readyFile({ fileName: "note.txt" })],
      uploadAgentMedia,
      dispatch,
      track: vi.fn(),
      clearComposer: vi.fn(),
      chatSelectionEpoch: 4,
      getChatSelectionEpoch: () => selectionEpoch,
      scopeKey: "draft-4"
    })).resolves.toBe(true);

    expect(ensureChatSubscription).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent/newChatCreated" }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: "agent/userMessageQueued",
      queueIfBusy: true,
      chatId: "background-chat",
      focus: false
    }));
  });

  it("validates agent attachment types and deduplication before websocket send", async () => {
    await expect(validateAgentMediaFiles([
      file("one.png", "image/png", 1024),
      file("report.pdf", "application/pdf", 1024),
      file("data.json", "application/json", 1024),
      file("sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", 1024)
    ])).resolves.toMatchObject({ duplicateCount: 0 });
    const mixedResult = await validateAgentMediaFiles([
      file("one.png", "image/png", 1024),
      file("report.pdf", "application/pdf", 1024),
      file("data.json", "application/json", 1024),
      file("sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", 1024)
    ]);
    expect(mixedResult.files).toHaveLength(4);

    const manyAttachments = await validateAgentMediaFiles([
      file("1.png", "image/png", 1024),
      file("2.pdf", "application/pdf", 1024),
      file("3.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 1024),
      file("4.txt", "text/plain", 1024),
      file("5.json", "application/json", 1024)
    ]);
    expect(manyAttachments.files).toHaveLength(5);
    await expect(validateAgentMediaFiles([file("big.pdf", "application/pdf", 100 * 1024 * 1024)])).resolves.toBeDefined();
    await expect(validateAgentMediaFiles([file("huge.png", "image/png", 100 * 1024 * 1024)])).resolves.toBeDefined();
    await expect(validateAgentMediaFiles([file("max.png", "image/png", 10 * 1024 * 1024)])).resolves.toBeDefined();
    await expect(validateAgentMediaFiles([file("deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", 1024)])).resolves.toBeDefined();
    await expect(validateAgentMediaFiles([file("notes.md", "text/markdown", 1024)])).resolves.toBeDefined();
    await expect(validateAgentMediaFiles([file("clip.webm", "video/webm", 1024)])).rejects.toThrow("仅支持 PNG、JPG/JPEG、WebP、GIF 图片，以及 PDF、DOCX、XLSX、PPTX 或文本文件");
    await expect(validateAgentMediaFiles([file("clip.mov", "video/quicktime", 2048)])).rejects.toThrow("仅支持 PNG、JPG/JPEG、WebP、GIF 图片，以及 PDF、DOCX、XLSX、PPTX 或文本文件");
    await expect(validateAgentMediaFiles([file("vector.svg", "image/svg+xml", 1024)])).rejects.toThrow("仅支持 PNG、JPG/JPEG、WebP、GIF 图片，以及 PDF、DOCX、XLSX、PPTX 或文本文件");
    await expect(validateAgentMediaFiles([file("spoof.docx", "text/plain", 1024)])).rejects.toThrow("仅支持 PNG、JPG/JPEG、WebP、GIF 图片，以及 PDF、DOCX、XLSX、PPTX 或文本文件");
    await expect(validateAgentMediaFiles([file("old.doc", "application/msword", 1024)])).rejects.toThrow("仅支持 PNG、JPG/JPEG、WebP、GIF 图片，以及 PDF、DOCX、XLSX、PPTX 或文本文件");
    await expect(validateAgentMediaFiles([file("archive.zip", "application/zip", 1024)])).rejects.toThrow("仅支持 PNG、JPG/JPEG、WebP、GIF 图片，以及 PDF、DOCX、XLSX、PPTX 或文本文件");
    await expect(validateAgentMediaFiles([file("unknown.bin", "", 1024)])).rejects.toThrow("仅支持 PNG、JPG/JPEG、WebP、GIF 图片，以及 PDF、DOCX、XLSX、PPTX 或文本文件");
  });

  it("extracts image and file attachments from pasted clipboard data", () => {
    const pastedImage = file("clipboard.png", "image/png", 1024);
    const pastedText = file("notes.txt", "text/plain", 1024);
    const fallbackImage = file("fallback.jpg", "image/jpeg", 1024);
    const fallbackPdf = file("fallback.pdf", "application/pdf", 1024);
    const textItem = { kind: "string", type: "text/plain", getAsFile: () => null };
    const imageItem = { kind: "file", type: "image/png", getAsFile: () => pastedImage };
    const fileItem = { kind: "file", type: "text/plain", getAsFile: () => pastedText };

    expect(clipboardAttachmentFilesFromDataTransfer({
      items: [textItem, imageItem, fileItem],
      files: [fallbackImage, fallbackPdf]
    })).toEqual([pastedImage, pastedText]);
    expect(clipboardAttachmentFilesFromDataTransfer({
      items: [textItem],
      files: [fallbackImage, fallbackPdf]
    })).toEqual([fallbackImage, fallbackPdf]);
    expect(clipboardAttachmentFilesFromDataTransfer({
      items: [textItem],
      files: []
    })).toEqual([]);
    expect(clipboardAttachmentFilesFromDataTransfer(null)).toEqual([]);
  });

  it("does not duplicate copied images exposed through clipboard items and files", () => {
    const itemImage = file("image.png", "image/png", "same-png", 1);
    const fileImage = file("image.png", "image/png", "same-png", 2);
    const imageItem = { kind: "file", type: "image/png", getAsFile: () => itemImage };

    expect(clipboardAttachmentFilesFromDataTransfer({
      items: [imageItem],
      files: [fileImage]
    })).toEqual([itemImage]);
  });

  it("extracts image and file attachments from dropped data transfer payloads", () => {
    const droppedImage = file("drop.png", "image/png", 1024);
    const droppedPdf = file("report.pdf", "application/pdf", 2048);
    const droppedText = file("notes.txt", "text/plain", 512);
    const textItem = { kind: "string", getAsFile: () => null } as const;
    const imageItem = { kind: "file", getAsFile: () => droppedImage } as const;

    expect(attachmentFilesFromDataTransfer({
      items: [textItem, imageItem],
      files: [droppedImage, droppedPdf, droppedText]
    })).toEqual([droppedImage, droppedPdf, droppedText]);
    expect(attachmentFilesFromDataTransfer({
      items: [textItem],
      files: []
    })).toEqual([]);
    expect(dataTransferHasAttachmentFiles({ types: ["Files"] })).toBe(true);
    expect(dataTransferHasAttachmentFiles({ types: ["text/plain"] })).toBe(false);
    expect(dataTransferHasAttachmentFiles(null)).toBe(false);
  });

  it("wires pasted attachments into both composer inputs", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain("function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>)");
    expect(source).toContain("clipboardAttachmentFilesFromDataTransfer(event.clipboardData)");
    expect(source).toContain("event.preventDefault();");
    expect(source).toContain("void attachMediaFilesToScope(chatScopeKey, files);");
    expect(source.match(/onPaste=\{handleComposerPaste\}/g)).toHaveLength(2);
  });

  it("wires dropped image and file attachments into both composers", () => {
    const source = readFileSync(homePageSourcePath, "utf8");

    expect(source).toContain("function handleComposerDragOver(event: DragEvent<HTMLElement>)");
    expect(source).toContain("function handleComposerDrop(event: DragEvent<HTMLElement>)");
    expect(source).toContain("dataTransferHasAttachmentFiles(event.dataTransfer)");
    expect(source).toContain('event.dataTransfer.dropEffect = "copy";');
    expect(source).toContain("attachmentFilesFromDataTransfer(event.dataTransfer)");
    expect(source).toContain("void attachMediaFilesToScope(chatScopeKey, files).then");
    expect(source.match(/onDragOver=\{handleComposerDragOver\}/g)).toHaveLength(2);
    expect(source.match(/onDrop=\{handleComposerDrop\}/g)).toHaveLength(2);
  });

  it("deduplicates selected attachments by metadata and content hash", async () => {
    const first = file("report.pdf", "application/pdf", "%PDF-same", 100);
    const duplicate = file("report.pdf", "application/pdf", "%PDF-same", 100);
    const duplicateResult = await validateAgentMediaFiles([first, duplicate]);
    expect(duplicateResult.files.map((item) => item.file)).toEqual([first]);
    expect(duplicateResult.duplicateCount).toBe(1);

    const existingValidation = await validateAgentMediaFiles([first]);
    const existing = [fileToPendingAttachment(
      existingValidation.files[0]!.file,
      existingValidation.files[0]!.sourceKey,
      existingValidation.files[0]!.classification
    )];
    const existingDuplicate = await validateAgentMediaFiles([duplicate], undefined, existing);
    expect(existingDuplicate.files).toHaveLength(0);
    expect(existingDuplicate.duplicateCount).toBe(1);

    const differentContent = await validateAgentMediaFiles([
      file("report.pdf", "application/pdf", "%PDF-one", 100),
      file("report.pdf", "application/pdf", "%PDF-two", 100)
    ]);
    expect(differentContent.files).toHaveLength(2);
    expect(differentContent.duplicateCount).toBe(0);
    const differentName = await validateAgentMediaFiles([
      file("report-a.pdf", "application/pdf", "%PDF-same", 100),
      file("report-b.pdf", "application/pdf", "%PDF-same", 100)
    ]);
    expect(differentName.files).toHaveLength(2);
    expect(differentName.duplicateCount).toBe(0);
    const differentModified = await validateAgentMediaFiles([
      file("report.pdf", "application/pdf", "%PDF-same", 100),
      file("report.pdf", "application/pdf", "%PDF-same", 101)
    ]);
    expect(differentModified.files).toHaveLength(2);
    expect(differentModified.duplicateCount).toBe(0);
  });

  it("counts only unique new attachments against the composer limit", async () => {
    const existingFiles = [
      file("a.pdf", "application/pdf", "a", 1),
      file("b.pdf", "application/pdf", "b", 2),
      file("c.pdf", "application/pdf", "c", 3)
    ];
    const existingValidation = await validateAgentMediaFiles(existingFiles);
    const existing = existingValidation.files.map((item) => fileToPendingAttachment(item.file, item.sourceKey, item.classification));

    const mixedSelection = await validateAgentMediaFiles([
      file("a.pdf", "application/pdf", "a", 1),
      file("d.pdf", "application/pdf", "d", 4)
    ], undefined, existing);
    expect(mixedSelection.files).toHaveLength(1);
    expect(mixedSelection.duplicateCount).toBe(1);
  });

  it("accepts oversized files and reads them for hashing", async () => {
    const huge = {
      name: "huge.png",
      type: "image/png",
      size: 100 * 1024 * 1024,
      lastModified: 100,
      arrayBuffer: vi.fn(async () => new ArrayBuffer(8))
    } as unknown as File;

    // No size limit enforced — file should pass validation and hashing
    await expect(validateAgentMediaFiles([huge])).resolves.toBeDefined();
    expect(huge.arrayBuffer).toHaveBeenCalled();
  });

  it("surfaces read failures while hashing selected attachments", async () => {
    const broken = {
      name: "broken.pdf",
      type: "application/pdf",
      size: 1024,
      lastModified: 100,
      arrayBuffer: vi.fn(async () => { throw new Error("read failed"); })
    } as unknown as File;

    await expect(validateAgentMediaFiles([broken])).rejects.toThrow("home.media.error.sendReadFailed");
  });

  it("groups reasoning-only and trace rows as one agent activity cluster before final answer", () => {
    // Cursor-style: reasoning and tool-trace activity for one contiguous run
    // merge into a SINGLE collapsible cluster ("Worked for Xm Ys"). Inside that
    // cluster, chronological thought/tool segments alternate naturally — that
    // alternation lives in the render layer, not in separate top-level units.
    const units = buildAgentDisplayUnits([
      { id: "reasoning", role: "assistant", content: "", reasoning: "先分析任务。", isStreaming: true },
      { id: "trace", role: "tool", kind: "trace", content: "web_search()", traces: ["web_search()"] },
      { id: "answer", role: "assistant", content: "完成了。" }
    ], { chatScopeKey: "home-page-test" });

    expect(units).toHaveLength(2);
    expect(units[0]).toMatchObject({
      type: "activity",
      activityKey: expect.stringContaining("home-page-test::activity::"),
      bodyId: expect.stringContaining("agent-activity-home-page-test-activity-")
    });
    expect((units[0] as { messages: unknown[] }).messages).toHaveLength(2);
    expect(units[1]).toMatchObject({ type: "single", message: { id: "answer" } });
  });
});

function file(name: string, type: string, contentOrSize: string | number, lastModified = 1): File {
  if (typeof contentOrSize === "number") {
    const payload = new TextEncoder().encode(`${name}:${type}:${contentOrSize}:${lastModified}`);
    return {
      name,
      type,
      size: contentOrSize,
      lastModified,
      arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)
    } as File;
  }
  const blob = new Blob([contentOrSize], { type });
  return {
    name,
    type,
    size: blob.size,
    lastModified,
    arrayBuffer: () => blob.arrayBuffer()
  } as File;
}

function readyImage(input: {
  id?: string;
  sourceKey?: string;
  fileName: string;
  previewUrl?: string;
  originalBytes?: number;
  encodedBytes?: number;
  encodedBlob?: Blob;
}) {
  return {
    id: input.id ?? "image-id",
    sourceKey: input.sourceKey ?? JSON.stringify(["content-metadata-v1", "image", "image/png", input.fileName, input.originalBytes ?? input.encodedBytes ?? 3, 1, "test-hash"]),
    fileName: input.fileName,
    kind: "image" as const,
    previewUrl: input.previewUrl ?? "blob:image",
    status: "ready" as const,
    encodedBlob: input.encodedBlob ?? new Blob(["png"], { type: "image/png" }),
    encodedMime: "image/png" as const,
    encodedBytes: input.encodedBytes ?? 3,
    originalBytes: input.originalBytes ?? input.encodedBytes ?? 3,
    normalized: false
  };
}

function readyFile(input: {
  id?: string;
  sourceKey?: string;
  fileName: string;
  originalBytes?: number;
  uploadBlob?: Blob;
  uploadMime?: PendingFileAttachment["uploadMime"];
  extension?: string;
}) {
  return {
    id: input.id ?? "file-id",
    sourceKey: input.sourceKey ?? JSON.stringify(["content-metadata-v1", "file", input.uploadMime ?? "application/pdf", input.fileName, input.originalBytes ?? 12, 1, "test-hash"]),
    fileName: input.fileName,
    kind: "file" as const,
    status: "ready" as const,
    originalBytes: input.originalBytes ?? 12,
    uploadBlob: input.uploadBlob ?? new Blob(["%PDF-report"], { type: "application/pdf" }),
    uploadMime: input.uploadMime ?? "application/pdf" as const,
    uploadBytes: input.originalBytes ?? 12,
    extension: input.extension ?? ".pdf"
  };
}

class MemoryStorage implements SlashCommandStorageLike {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}


describe("voice transcript editing", () => {
  it("preserves existing indentation and trailing whitespace during partial and final replacement", () => {
    const existing = "  user draft  \n\n";
    const partial = replaceVoiceTranscript(existing, null, "hello");
    expect(partial.value).toBe(existing + "hello");
    expect(replaceVoiceTranscript(partial.value, partial.range, "hello world").value).toBe(existing + "hello world");
  });
  it("removes a retracted provisional sentence without clearing the existing draft", () => {
    const partial = replaceVoiceTranscript("draft", null, "noise");
    expect(replaceVoiceTranscript(partial.value, partial.range, "").value).toBe("draft\n");
  });
  it("tracks insertion before the live range and preserves text after it", () => {
    const initial = replaceVoiceTranscript("note", null, "hello");
    const edited = "new " + initial.value + " tail";
    // Apply the two independent user edits in order, as textarea events do.
    const moved = trackVoiceTranscriptEdit(initial.value, "new " + initial.value, initial.range);
    const range = trackVoiceTranscriptEdit("new " + initial.value, edited, moved);
    expect(replaceVoiceTranscript(edited, range, "hello world").value).toBe("new note\nhello world tail");
  });
  it("keeps a user correction and appends subsequent speech without duplicating the final result", () => {
    const initial = replaceVoiceTranscript("笔记", null, "今天去北京");
    const edited = "笔记\n今天去南京";
    const range = trackVoiceTranscriptEdit(initial.value, edited, initial.range);
    const live = replaceVoiceTranscript(edited, range, "今天去北京，明天去上海");
    expect(live.value).toBe("笔记\n今天去南京，明天去上海");
    expect(replaceVoiceTranscript(live.value, live.range, "今天去北京，明天去上海。").value)
      .toBe("笔记\n今天去南京，明天去上海。");
  });
  it("preserves corrections when the recognizer also revises words before them", () => {
    const initial = replaceVoiceTranscript("", null, "今天去北京");
    const range = trackVoiceTranscriptEdit(initial.value, "今天去南京", initial.range);
    expect(replaceVoiceTranscript("今天去南京", range, "今天要去北京，明天去上海").value)
      .toBe("今天要去南京，明天去上海");
  });
  it("does not reinsert deleted voice text, but still accepts later speech", () => {
    const initial = replaceVoiceTranscript("note", null, "hello");
    const range = trackVoiceTranscriptEdit(initial.value, "note\n", initial.range);
    expect(replaceVoiceTranscript("note\n", range, "hello").value).toBe("note\n");
    expect(replaceVoiceTranscript("note\n", range, "hello world").value).toBe("note\n world");
  });
  it("keeps independent corrections and recognizer extensions", () => {
    const initial = replaceVoiceTranscript("", null, "red cat, blue dog");
    const corrected = "green cat, blue bird";
    const range = trackVoiceTranscriptEdit(initial.value, corrected, initial.range);
    expect(replaceVoiceTranscript(corrected, range, "red cat, blue dog, white horse").value)
      .toBe("green cat, blue bird, white horse");
  });
});

it("retains a manual correction even if one intermediate recognition happens to agree with it", () => {
  const initial = replaceVoiceTranscript("", null, "今天去北京");
  const range = trackVoiceTranscriptEdit(initial.value, "今天去南京", initial.range);
  const agreed = replaceVoiceTranscript("今天去南京", range, "今天去南京");
  expect(replaceVoiceTranscript(agreed.value, agreed.range, "今天去北京，明天去上海").value)
    .toBe("今天去南京，明天去上海");
});
it("supports a second manual correction after recognition has extended the first one", () => {
  const initial = replaceVoiceTranscript("", null, "今天去北京");
  const range = trackVoiceTranscriptEdit(initial.value, "今天去南京", initial.range);
  const extended = replaceVoiceTranscript("今天去南京", range, "今天去北京，明天去上海");
  const edited = "今天去南京，明天去杭州";
  const again = trackVoiceTranscriptEdit(extended.value, edited, extended.range);
  expect(replaceVoiceTranscript(edited, again, "今天去北京，明天去上海，后天回家").value)
    .toBe("今天去南京，明天去杭州，后天回家");
});
