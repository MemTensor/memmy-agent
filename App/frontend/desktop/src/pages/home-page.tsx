import { AgentSubagentBar } from "./agent-subagent-bar/agent-subagent-bar.js";
import { ComposerHighlightedTextarea, composerDisplayOffsetFromDraft, type ComposerLeadingToken } from "./composer-highlighted-textarea.js";
import { CommandTokenCatalogContext } from "./command-token.js";
import { HomeCheckinCard } from "./credits-in-app.js";
import { isCreditsPreviewMode } from "../app/credits-preview-mode.js";
import { requestCreditsExhaustedPrompt } from "../app/credits-exhausted-prompt.js";
import { useQuestionDockLayout } from "./use-question-dock-layout.js";
import { PluginCapabilityLabelsContext } from "./plugin-tool-activity.js";
import { useSharedRowWidth } from "./sidebar-resize.js";
export * from "./plugin-conversation-controls.js";
import { useConversationFeatures } from "./conversation-features.js";
import { applySidebarRecordingAction, sidebarRecordingStatus } from "./recording-entry.js";
import { pendingAgentQuestion, AgentQuestionCard, AgentQuestionActiveRequestContext } from "./agent-question-card.js";
/** Home page module. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent, type CSSProperties, type DragEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type SetStateAction, type UIEvent } from "react";
import { resolveThinkingEnabled, resolveThinkingLevel, type AgentGatewayStartupIssue } from "@memmy/local-api-contracts";
import { getRuntimeConfig } from "../api/runtime-config.js";
import { createHttpCollabClient, type CollabProjectSession } from "../api/collab-client.js";
import { CollabAssistRequestCard } from "./collab-assist-card.js";
import { AssistProcessBlock } from "./collab-assist-process.js";
import { parseAssistEnvelope } from "./collab-assist-message.js";
import { CollabAssistTaskChip, CollabAssistTaskDock, useAssistTask } from "./collab-assist-task.js";
import { collabEnabledFor } from "../app/collab-mode.js";
import { startDemoGuideAsk } from "../app/collab-demo-ask.js";
import {
  demoGuideSkipStopsTurn,
  demoGuideWentBack,
  dispatchDemoGuide,
  getDemoGuideState,
  subscribeDemoGuide
} from "../app/collab-demo-guide-store.js";
import { mentionEmptyLabelKey } from "./collab-session-mention.js";
import { CollabShareToggle } from "./collab-share-toggle.js";
import { getCollabProjectsSnapshot, requestCreateProject, sharedProjectFor, subscribeCollabProjects } from "../app/collab-projects-store.js";
import { handOffDraftShare } from "../app/collab-share-intent.js";
import { hydrateAgentThreadInBackground, refreshAgentTaskList, useAgentRuntimeBridge } from "../app/agent-runtime-bridge.js";
import { useApiClients } from "../app/providers.js";
import { FOCUSED_AGENT_CHAT_STORAGE_KEY, clearFocusedAgentTarget, isAccountTokenQuotaExhausted, normalizeAgentChatId, readLaunchAgentChatId, removeLaunchAgentChatIdFromUrl } from "../app/routes.js";
import {
  MemmyAgentRequestError,
  MemmyAgentGoalControlError,
  MemmyAgentMessageRejectedError,
  type MemmyAgentClient,
  type MemmyAgentProject,
  type MemmyAgentSessionSummary,
  type MemmyAgentSlashCommand,
  type AgentTurnSource,
  type MemmyAgentUiLanguage,
  type MemmyAgentWebSocketConnection,
  type MemmyAgentMediaInput,
  type UploadAgentMediaInput,
  type UploadedAgentMedia,
  type WebuiSessionTarget,
  type ArtifactScope
} from "../api/memmy-agent-client.js";
import type { AnalyticsEvent } from "../analytics/analytics-events.js";
import { setAnalyticsModelSource } from "../analytics/analytics-context.js";
import { buildOnboardingActivationEvent } from "../analytics/onboarding-analytics.js";
import { useAnalytics } from "../analytics/use-analytics.js";
import { AgentModelSelector } from "../components/agent-model-selector.js";
import { Memmy } from "../components/mascot/memmy.js";
import { Select } from "../components/Select.js";
import { Tooltip } from "../components/tooltip.js";
import { formatMessage, type MessageKey, type MessageValues, zhCNMessages } from "../i18n/messages.js";
import { useTranslation } from "../i18n/use-translation.js";
import {
  agentAttachmentAccept,
  classifyAgentAttachmentFile,
  safeAgentAttachmentFilename,
  type AgentAttachmentClassification,
} from "../lib/agent-attachment.js";
import { encodeAgentImage, type AgentImageMime } from "../lib/agent-image-encode.js";
import type { AsrLiveLine } from "../lib/asr-live-transcription.js";
import { mergeVoiceInputLines } from "../lib/asr-stream-transcription.js";
import { formatConversationTitleForDisplay } from "../lib/format-conversation-title.js";
import { pluginStarterPrompt } from "../lib/plugin-starter-prompt.js";
import { ImChannelTitleIcon, imChannelTitleDisplay } from "./channels/components/channel-display.js";
import { useTaskBus, type TaskBusAgentMessage } from "../lib/task-bus.js";
import type { AppAction } from "../state/app-actions.js";
import { agentActions, appActions, createAgentOperationError } from "../state/app-actions.js";
import { shouldCreateNewAgentDraft } from "../state/agent-composer-state.js";
import { toolsSectionHash } from "./tools-page.js";
import { AgentContextUsageCard, contextUsageSlashCommand, parseAgentContextUsage, type AgentContextUsage } from "./agent-context-usage.js";
import { NEW_TASK_MODEL_SCOPE_KEY, type AgentChatMediaAttachment, type AgentChatMessage, type AgentState, type AgentThinkingState, type AssistTarget, type ComposerMention } from "../state/agent-chat-slice.js";
import { useAppState } from "../state/app-state.js";
import { isComposingKeyboardEvent } from "../utils/keyboard.js";
import {
  agentChatScopeKey,
  updateComposerDraftForScope,
  type PendingAttachment,
  type PendingAttachmentBase,
  type PendingFileAttachment,
  type PendingImage
} from "../state/agent-composer-state.js";
import { createModelWorkspace, defaultModelSelectionInput, resolveModelSelection, resolveThinkingConfigForModel, type ModelCandidate, type ModelWorkspace } from "../state/model-workspace.js";
import {
  CollabSessionMentionMenu,
  applyMention,
  mentionQueryFromInput,
  useCollabSessionCandidates
} from "./collab-session-mention.js";
import {
  AgentCommandPalette,
  buildCommandTokenCatalog,
  buildSentMessageTokenCatalog,
  buildSkillSlashPrompt,
  buildVisibleSlashCommands,
  commandTokenCatalogSignature,
  composeSlashCommands,
  isCommandTokenEntry,
  filterSlashCommands,
  localizeSlashCommands,
  leadingCommandToken,
  NO_SELECTED_COMMAND,
  readRecentSlashCommands,
  replaceSlashQuery,
  slashQueryMatch,
  slashQueryFromInput,
  updateRecentSlashCommands,
  writeRecentSlashCommands,
  type SlashCommandPaletteItem,
  type SlashCommandStorageLike
} from "./agent-command-palette.js";
import { AgentAttachmentCard, splitAgentAttachmentName } from "./agent-file-attachment-chip.js";
import { AgentGoalBar, type AgentGoalControlRequest } from "./agent-goal-bar.js";
import { AgentQueuedMessageList, queuedComposerEditDecision } from "./agent-queued-message-list.js";
import { AgentThreadMessages, ChatImageLightbox } from "./agent-thread-messages.js";
import { AgentThreadPanel, PLUGIN_RECORDING_TAB_ID, useAgentThreadPanel } from "./agent-thread-panel.js";
import { hasPendingBrowserOpen, MEMMY_BROWSER_OPEN_EVENT } from "./browser-panel.js";
import { threadTabForInAppPreview, threadTabForPath } from "./agent-thread-panel-model.js";
import { THREAD_SEARCH_SCROLL_OFFSET } from "./agent-thread-search.js";
import { AgentThreadToolbar } from "./agent-thread-toolbar.js";
import { AgentWorkspaceContext } from "./agent-workspace-context.js";
import { AppFrame } from "./app-frame.js";
import {
  MicrophonePermissionError,
  microphonePermissionDeniedMessageKey,
  mergeVoiceTranscript,
  useAsrRecorder
} from "./asr-recorder.js";
import { FirstEncounterRelayChallenge, FirstEncounterRelayOptIn, firstEncounterFollowUpMode, relayAgentOptions } from "./first-encounter-relay-challenge.js";
import {
  consumeFirstEncounterRelayArm,
  consumePendingFirstEncounterTaskLaunch,
  readFirstEncounterRelayChat,
  readFirstEncounterRelayPrompt,
  readFirstEncounterRelayReadyChat,
  writeFirstEncounterRelayChat,
  writeFirstEncounterRelayReadyChat,
  writePendingFirstEncounterTaskLaunch
} from "./first-encounter-task-launch.js";
import { HistoryDagPanel, type HistoryDagPanelState } from "./history-dag-panel.js";
import { HomeStarterActions } from "./home-starter-actions.js";
import { LlmProviderLogo } from "./llm-provider-logo.js";
import { Mic, Pause, Plus, Send } from "./memory/memory-prototype-icons.js";
import { resolveWorkspaceEnvironmentScope, useWorkspaceEnvironment } from "./use-workspace-environment.js";
import { ArrowDown, AtSign, Check, Folder, MessageSquare, PanelRight, Play, Plus as LucidePlus, RotateCw, Search, Target, X } from "lucide-react";

export { agentChatScopeKey, updateComposerDraftForScope };
export { hydrateAgentThreadInBackground };
export { isComposingKeyboardEvent } from "../utils/keyboard.js";
export type { PendingAttachment, PendingAttachmentBase, PendingFileAttachment, PendingImage };

/** Stable empty array: the session stream compares inserted items with ===, so with no requests a fresh array will not redraw messages. */
const EMPTY_ASSIST_INSERTS: ReadonlyArray<{ beforeMessageId: string; node: ReactNode; autoOpen?: boolean }> = [];

const AGENT_WS_SAFE_FRAME_BYTES = 1024 * 1024;
const COMPOSER_HEIGHT_EPSILON = 2;

export function updateAgentComposerOverlayHeight(
  panel: HTMLElement,
  composer: HTMLElement,
  previousHeight = -1
): number {
  const nextHeight = Math.ceil(composer.getBoundingClientRect().height);
  if (Math.abs(nextHeight - previousHeight) < COMPOSER_HEIGHT_EPSILON) return previousHeight;
  panel.style.setProperty("--agent-composer-overlay-height", `${nextHeight}px`);
  return nextHeight;
}
const COMPOSER_SINGLE_LINE_HEIGHT_PX = 76;
const COMPOSER_GOAL_COMMAND = "/goal" as const;
const GOAL_MODE_AUXILIARY_COMMANDS = new Set(["/status"]);
const AGENT_CONVERSATION_BOTTOM_EPSILON_PX = 4;
const SLASH_COMMAND_RETRY_DELAYS_MS = [300, 1000, 2500];
/**
 * How long a wheel/touch gesture counts as "the user just took over scrolling".
 * Only scroll events inside this window are allowed to turn auto-scroll off,
 * so a scroll event fired by our own `scrollTop` assignment (or one merely
 * racing with fast-streaming content growth) can never be mistaken for the
 * user grabbing the scrollbar. Reaching the bottom always re-arms auto-scroll
 * immediately, regardless of what triggered that scroll event.
 */
const AGENT_CONVERSATION_USER_SCROLL_INTENT_MS = 600;
const FIRST_ENCOUNTER_MEMORY_VERIFY_TIMEOUT_MS = 60_000;
const FIRST_ENCOUNTER_MEMORY_VERIFY_INTERVAL_MS = 2_000;
/** Definition for stop confirmation grace ms. */
export const STOP_CONFIRMATION_GRACE_MS = 8000;
/**
 * Guide step two: once the result has been delivered back to the task and the Agent has been idle this long, the step counts as done.
 *
 * Delivery is usually followed by another reply turn, which advances the step on its own when it ends; this only covers the case where no next turn is left to wait for.
 */
const DEMO_ASK_IDLE_SETTLE_MS = 4_000;

export interface ComposerCommandDraft {
  command: typeof COMPOSER_GOAL_COMMAND | null;
  text: string;
}

/** Splits the visual Goal command token from the underlying composer draft. */
export function parseComposerCommandDraft(draft: string): ComposerCommandDraft {
  if (draft === COMPOSER_GOAL_COMMAND) {
    return { command: COMPOSER_GOAL_COMMAND, text: "" };
  }
  const prefix = `${COMPOSER_GOAL_COMMAND} `;
  if (draft.startsWith(prefix)) {
    return { command: COMPOSER_GOAL_COMMAND, text: draft.slice(prefix.length) };
  }
  return { command: null, text: draft };
}

/** Rebuilds the wire-format draft while keeping the command token outside the textarea. */
export function buildComposerCommandDraft(command: string | null, text: string): string {
  if (!command) {
    return text;
  }
  return `${command} ${text}`;
}

/** Resolves the visual command token only after an explicit palette selection. */
export function resolveComposerCommandDraft(
  draft: string,
  selectedCommand: typeof COMPOSER_GOAL_COMMAND | null
): ComposerCommandDraft {
  const parsed = parseComposerCommandDraft(draft);
  return selectedCommand === COMPOSER_GOAL_COMMAND && parsed.command === COMPOSER_GOAL_COMMAND
    ? parsed
    : { command: null, text: draft };
}

/** Keeps only non-destructive slash actions while composing a Goal objective. */
export function filterGoalModeSlashCommands(
  commands: SlashCommandPaletteItem[],
  hasActiveConversation: boolean
): SlashCommandPaletteItem[] {
  // Listed with the conversation commands so a bare slash still shows them.
  return commands.filter((command) => (
    hasActiveConversation && GOAL_MODE_AUXILIARY_COMMANDS.has(command.command)
  )).map((command) => ({ ...command, group: "chat" as const }));
}
const TRANSLATABLE_AGENT_ERROR_KEYS = new Set<MessageKey>([
  "home.media.error.sendUnsupported",
  "home.media.error.sendSize",
  "home.media.error.sendFileSize",
  "home.media.error.sendTooManyImages",
  "home.media.error.sendReadFailed",
  "home.media.error.sendFailed",
  "home.media.error.messageTooBig",
  "home.asrNotConfigured",
  "home.agent.messageNotRecorded",
  "home.agent.executionInterrupted",
  "home.agent.continueUnavailable",
  "home.agent.recoveryTimeout",
  "home.composer.emptyMessage",
  "home.goal.controlUnknown",
  "home.modelSelector.unavailable",
  "collab.share.failed",
  "collab.share.autoFailed",
  "collab.create.shareQuotaExceeded",
  "home.queue.removeFailed",
  "home.queue.editBlocked",
  "home.queue.steerFailed",
  "home.queue.steerUnavailable",
  "asr.error.microphonePermissionDenied",
  "asr.error.microphonePermissionDenied.mac",
  "asr.error.microphonePermissionDenied.windows"
]);
export const AGENT_ATTACHMENT_ACCEPT = agentAttachmentAccept();
export const AGENT_MEDIA_ACCEPT = AGENT_ATTACHMENT_ACCEPT;

export function isSteerableCurrentTurn(source: AgentTurnSource | null, isGoalActive: boolean): boolean {
  if (!source) return isGoalActive;
  return source.kind === "gui" && source.channel === "websocket";
}
export const AGENT_RESTART_STATE_STORAGE_KEY = "memmy-agent-restart-state";

export interface ComposerSubmitButtonProps {
  /** Is sending. */
  isSending: boolean;
  /** Disabled. */
  disabled: boolean;
  /** Send label. */
  sendLabel: string;
  /** Stop label. */
  stopLabel: string;
  continueLabel?: string;
  /** Variant. */
  variant?: "empty" | "compact";
  /** On click. */
  onClick: () => void;
  /** Outline target for the guide: only the send step of the demo carries it. */
  demoGuideAnchor?: string;
}
export type StatusPanelState =
  | { open: false }
  | { open: true; loading: boolean; content: string; error: string | null };

export interface StoredAgentRestartState {
  /** Chat id. */
  chatId: string;
  /** Started at. */
  startedAt: number;
  /** Saw disconnect. */
  sawDisconnect: boolean;
}

export interface RequestAgentRestartInput {
  /** Chat id. */
  chatId: string | null;
  /** Connection. */
  connection: Pick<MemmyAgentWebSocketConnection, "restart"> | null;
  /** Ensure chat subscription. */
  ensureChatSubscription?: (chatId: string) => void;
  /** Dispatch. */
  dispatch: (action: AppAction) => void;
  /** Track. */
  track: (event: AnalyticsEvent) => void;
  /** Storage. */
  storage?: SlashCommandStorageLike | null;
  /** Now. */
  now?: () => number;
}

export interface RequestAgentStatusInput {
  chatId: string | null;
  connection: Pick<MemmyAgentWebSocketConnection, "status"> | null;
  failedMessage: string;
  setStatusPanel: (state: StatusPanelState) => void;
}

export interface SubmitAgentComposerMessageInput {
  chatId: string | null;
  target?: WebuiSessionTarget | null;
  clientRequestId?: string;
  connection: {
    getReadyGeneration(): number | null;
    newChat(
      expectedGeneration: number,
      timeoutMs?: number,
      modelPreset?: string | null,
      clientRequestId?: string
    ): Promise<{ chatId: string; modelPreset: string }>;
    submitMessage(
      ...args: Parameters<MemmyAgentWebSocketConnection["submitMessage"]>
    ): ReturnType<MemmyAgentWebSocketConnection["submitMessage"]>;
  } | null;
  ensureChatSubscription?: (chatId: string) => void;
  content: string;
  displayContent?: string;
  language?: MemmyAgentUiLanguage;
  pendingAttachments: PendingAttachment[];
  uploadAgentMedia: (attachments: UploadAgentMediaInput[]) => Promise<UploadedAgentMedia[]>;
  dispatch: (action: AppAction) => void;
  track: (event: AnalyticsEvent) => void;
  setCreatingChat?: (value: boolean) => void;
  setComposerMediaError?: (message: string | null) => void;
  clearComposer: () => void;
  restoreComposer?: () => void;
  settleComposer?: () => void;
  onChatResolved?: (chatId: string) => void;
  onNewChatMessageSent?: (chatId: string) => void;
  /**
   * This message has already gone out: used to pin the task title explicitly.
   * The body sent to the Agent may differ from what the user wrote (references, commands, assist hints), and the title should then be the sentence the user saw.
   */
  onMessageSent?: (chatId: string) => void;
  chatSelectionEpoch?: number;
  getChatSelectionEpoch?: () => number;
  scopeKey?: string;
  modelPreset?: string | null;
  thinkingEnabled?: boolean;
  thinkingLevel?: string | null;
}

export interface RequestAgentStopInput {
  chatId: string | null;
  connection: Pick<MemmyAgentWebSocketConnection, "stop"> | null;
  stopInFlightByChatId: Record<string, boolean>;
  stopRequestLocks: Set<string>;
  dispatch: (action: AppAction) => void;
  track: (event: AnalyticsEvent) => void;
}

export function requestAgentStop(input: RequestAgentStopInput): boolean {
  const { chatId, connection } = input;
  if (!chatId || !connection || input.stopInFlightByChatId[chatId] || input.stopRequestLocks.has(chatId)) {
    return false;
  }

  input.stopRequestLocks.add(chatId);
  try {
    input.track({ name: "agent_stop_generation", params: { page_path: "/main" }, consentTier: "basic" });
    input.dispatch(agentActions.stopRequested(chatId));
    connection.stop(chatId);
    return true;
  } catch (error) {
    input.stopRequestLocks.delete(chatId);
    throw error;
  }
}

export function isSingleLineComposerInput(element: HTMLTextAreaElement): boolean {
  const style = window.getComputedStyle(element);
  const lineHeight = Number.parseFloat(style.lineHeight);
  const paddingTop = Number.parseFloat(style.paddingTop) || 0;
  const paddingBottom = Number.parseFloat(style.paddingBottom) || 0;
  const singleLineHeight = (Number.isFinite(lineHeight) ? lineHeight : element.clientHeight) + paddingTop + paddingBottom;
  return element.scrollHeight <= singleLineHeight + COMPOSER_HEIGHT_EPSILON;
}

export function isAgentConversationAtBottom(element: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">): boolean {
  return element.scrollTop + element.clientHeight >= element.scrollHeight - AGENT_CONVERSATION_BOTTOM_EPSILON_PX;
}

export function hasActiveAgentConversation(
  currentChatId: string | null,
  messageCount: number,
  hasFeatureActivity = false
): boolean {
  return Boolean(currentChatId) && (messageCount > 0 || hasFeatureActivity);
}

export function shouldAcceptAgentStatusResult(input: {
  pendingStatusChatId: string | null;
  subscribedChatId: string | null;
  resultChatId: string;
}): boolean {
  return input.pendingStatusChatId === input.resultChatId && input.subscribedChatId === input.resultChatId;
}

export function ComposerMediaPreviewStrip(props: {
  items: PendingAttachment[];
  onRemove: (id: string) => void;
  removeLabel?: string;
  selectedLabel?: string;
  t?: HomeTranslate;
}) {
  const [previewImageId, setPreviewImageId] = useState<string | null>(null);
  const previewImages = props.items.filter((item): item is PendingImage => item.kind === "image");
  const previewImageIndex = previewImageId == null
    ? -1
    : previewImages.findIndex((item) => item.id === previewImageId);

  if (!props.items.length) {
    return null;
  }
  const removeLabel = props.removeLabel ?? "Remove";
  const translate = props.t ?? defaultHomeTranslate;

  return (
    <>
      <div className="composer-media-preview-strip" aria-label={props.selectedLabel ?? "Selected media"}>
        {props.items.map((item) => (
          item.kind === "image" ? (
            <ComposerImageAttachmentChip
              key={item.id}
              item={item}
              onPreview={setPreviewImageId}
              onRemove={props.onRemove}
              removeLabel={removeLabel}
              t={translate}
            />
          ) : (
            <ComposerFileAttachmentChip
              key={item.id}
              item={item}
              onRemove={props.onRemove}
              removeLabel={removeLabel}
            />
          )
        ))}
      </div>
      {previewImageIndex < 0 ? null : (
        <ChatImageLightbox
          images={previewImages.map((item) => ({ url: item.previewUrl, name: item.fileName }))}
          index={previewImageIndex}
          onIndexChange={(index) => setPreviewImageId(previewImages[index]?.id ?? null)}
          onClose={() => setPreviewImageId(null)}
        />
      )}
    </>
  );
}

export function ComposerImageAttachmentChip(props: {
  item: PendingImage;
  onPreview: (id: string) => void;
  onRemove: (id: string) => void;
  removeLabel: string;
  t: HomeTranslate;
}) {
  const { item, t } = props;
  const extensionLabel = splitAgentAttachmentName(item.fileName, item.encodedMime ? `.${item.encodedMime.slice("image/".length)}` : undefined).extensionLabel;
  const subline = item.status === "error"
    ? t(item.errorKey ?? "home.media.error.sendReadFailed")
    : item.reusedMedia ? extensionLabel : `${extensionLabel} · ${formatBytes(item.originalBytes)}`;

  return (
    <AgentAttachmentCard
      kind="image"
      name={item.fileName}
      previewUrl={item.previewUrl}
      subline={subline}
      removable
      removeLabel={props.removeLabel}
      title={item.fileName}
      onClick={() => props.onPreview(item.id)}
      onRemove={() => props.onRemove(item.id)}
      error={item.status === "error"}
      thumbnailOverlay={item.status === "encoding" ? <RotateCw size={13} className="animate-spin" /> : null}
    />
  );
}

export function ComposerFileAttachmentChip(props: {
  item: PendingFileAttachment;
  onRemove: (id: string) => void;
  removeLabel: string;
}) {
  const { item } = props;
  const extensionLabel = splitAgentAttachmentName(item.fileName, item.extension).extensionLabel;
  return (
    <AgentAttachmentCard
      kind="file"
      name={item.fileName}
      mime={item.uploadMime}
      subline={item.reusedMedia ? extensionLabel : `${extensionLabel} · ${formatBytes(item.uploadBytes ?? item.originalBytes)}`}
      removable
      removeLabel={props.removeLabel}
      title={item.fileName}
      onRemove={() => props.onRemove(item.id)}
      error={item.status === "error"}
    />
  );
}

/**
 * Renders the send/stop button on the right side of the input box.
 *
 * @param props Button state, label, style variant, and action.
 * @returns The primary action follows the current turn and composer draft.
 */
export function ComposerSubmitButton(props: ComposerSubmitButtonProps) {
  const isCompact = props.variant === "compact";
  const squareSize = isCompact ? 10 : 11;
  const sendIconSize = isCompact ? 13 : 14;
  const stateClassName = props.disabled
    ? "bg-text-ink/25 text-white cursor-not-allowed"
    : "bg-action-sky text-white hover:bg-action-sky-hover shadow-sm cursor-pointer";
  const label = props.isSending ? props.stopLabel : props.continueLabel ?? props.sendLabel;
  const className = `composer-action-submit ${stateClassName}`;

  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      aria-label={label}
      title={label}
      className={className}
      data-demo-guide={props.demoGuideAnchor}
    >
      {!props.isSending && props.continueLabel ? (
        <span className="inline-flex items-center justify-center">
          <Play size={sendIconSize} className="translate-x-[1px]" fill="currentColor" aria-hidden />
          <span className="sr-only">{label}</span>
        </span>
      ) : props.isSending ? (
        <span className="inline-flex items-center justify-center">
          <span
            className="block shrink-0 bg-white"
            style={{ width: squareSize, height: squareSize, borderRadius: 2 }}
            aria-hidden
          />
          <span className="sr-only">{props.stopLabel}</span>
        </span>
      ) : (
        <span className="inline-flex items-center justify-center">
          <Send size={sendIconSize} style={{ transform: "translate(-1px, 1px)" }} />
          <span className="sr-only">{props.sendLabel}</span>
        </span>
      )}
    </button>
  );
}

export function agentComposerPrimaryAction(input: {
  isRunning: boolean;
  isGoalActive: boolean;
  hasIntent: boolean;
  canContinue?: boolean;
}): "send" | "stop" | "continue" {
  if (input.hasIntent) return "send";
  if (input.isRunning) return "stop";
  return input.canContinue ? "continue" : "send";
}

/** Displays the selected slash command as a removable composer token. */
export function ComposerCommandChip(props: {
  command: string;
  label?: string;
  removeLabel: string;
  onRemove: () => void;
}) {
  const label = props.label ?? props.command.replace(/^\//, "");
  return (
    <div className="composer-command-chip">
      <button
        type="button"
        className="composer-command-chip__leading"
        aria-label={`${props.removeLabel} ${label}`}
        title={`${props.removeLabel} ${label}`}
        onClick={props.onRemove}
      >
        <Target size={14} strokeWidth={2} aria-hidden="true" className="composer-command-chip__icon composer-command-chip__icon--target" />
        <X size={13} strokeWidth={2.25} aria-hidden="true" className="composer-command-chip__icon composer-command-chip__icon--remove" />
      </button>
      <span className="composer-command-chip__label">{label}</span>
    </div>
  );
}

/**
 * A referenced project task in the composer. It reads like the Goal token but carries its own icon,
 * so the person can tell a reference from a command; the text it stands for travels with the message.
 */
export function ComposerMentionChip(props: {
  label: string;
  removeLabel: string;
  /** Hover explanation: what this chip stands for (continuing that task). */
  hint: string;
  onRemove: () => void;
}) {
  return (
    <Tooltip content={props.hint}>
      <div className="composer-command-chip composer-mention-chip">
        <button
          type="button"
          className="composer-command-chip__leading"
          aria-label={`${props.removeLabel} ${props.label}`}
          title={`${props.removeLabel} ${props.label}`}
          onClick={props.onRemove}
        >
          <MessageSquare size={13} strokeWidth={2} aria-hidden="true" className="composer-command-chip__icon composer-mention-chip__icon" />
          <X size={13} strokeWidth={2.25} aria-hidden="true" className="composer-command-chip__icon composer-command-chip__icon--remove" />
        </button>
        <span className="composer-command-chip__label">{props.label}</span>
      </div>
    </Tooltip>
  );
}

/** The `/status` panel: a context usage card when the reply can be read, otherwise the reply as text. */
export function AgentStatusPopover(props: { state: StatusPanelState; t: (key: MessageKey, values?: MessageValues) => string; onClose: () => void }) {
  const usage = props.state.open && !props.state.loading && !props.state.error ? parseAgentContextUsage(props.state.content) : null;
  if (usage && props.state.open) {
    return (
      <div style={{ width: "min(448px, 100%)" }}>
        <AgentContextUsageCard usage={usage} raw={props.state.content} t={props.t} onClose={props.onClose} />
      </div>
    );
  }
  return <AgentStatusPanel state={props.state} closeLabel={props.t("common.close")} loadingLabel={props.t("home.contextUsage.loading")} onClose={props.onClose} />;
}

/**
 * Assist target at the bottom left of the session composer: `@ <name>`. It means "ask her this time" rather than referencing a task, which is why the icon is @;
 * it looks like the continue-task chip (no fill at rest, a pill on hover) except the @ becomes an x, and one click cancels this choice and hands it back to Memmy itself.
 */
export function ComposerAssistChip(props: {
  name: string;
  hint: string;
  removeLabel: string;
  onRemove: () => void;
}) {
  return (
    <Tooltip content={props.hint}>
      <div className="composer-command-chip composer-assist-chip">
        <button
          type="button"
          className="composer-command-chip__leading"
          aria-label={`${props.removeLabel} ${props.name}`}
          title={`${props.removeLabel} ${props.name}`}
          onClick={props.onRemove}
        >
          <AtSign size={13} strokeWidth={2} aria-hidden="true" className="composer-command-chip__icon composer-assist-chip__at" />
          <X size={13} strokeWidth={2.25} aria-hidden="true" className="composer-command-chip__icon composer-command-chip__icon--remove" />
        </button>
        <span className="composer-command-chip__label">{props.name}</span>
      </div>
    </Tooltip>
  );
}

export function AgentStatusPanel(props: { state: StatusPanelState; closeLabel: string; loadingLabel: string; onClose: () => void }) {
  if (!props.state.open) {
    return null;
  }
  const content = props.state.loading ? props.loadingLabel : props.state.error ?? props.state.content;
  return (
    <div role="status" className="rounded-card border border-border-stone/40 bg-background-paper shadow-xl p-3">
      <div className="flex items-start gap-3">
        <pre className={`min-w-0 flex-1 max-h-80 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-5 font-mono ${props.state.error ? "text-status-error" : "text-text-ink/70"}`}>{content}</pre>
        <button
          type="button"
          aria-label={props.closeLabel}
          title={props.closeLabel}
          onClick={props.onClose}
          className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-btn text-text-ink/45 hover:bg-canvas-oat/70 hover:text-text-ink/70 transition-all cursor-pointer"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

export function parseStoredAgentRestartState(raw: string | null): StoredAgentRestartState | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const chatId = typeof record.chatId === "string" ? record.chatId.trim() : "";
    const startedAt = typeof record.startedAt === "number" ? record.startedAt : NaN;
    const sawDisconnect = record.sawDisconnect === true;
    return chatId && Number.isFinite(startedAt) ? { chatId, startedAt, sawDisconnect } : null;
  } catch {
    return null;
  }
}

export function readStoredAgentRestartState(storage: SlashCommandStorageLike | null = browserStorage()): StoredAgentRestartState | null {
  return storage ? parseStoredAgentRestartState(storage.getItem(AGENT_RESTART_STATE_STORAGE_KEY)) : null;
}

export function writeStoredAgentRestartState(state: StoredAgentRestartState, storage: SlashCommandStorageLike | null = browserStorage()): void {
  storage?.setItem(AGENT_RESTART_STATE_STORAGE_KEY, JSON.stringify(state));
}

export function clearStoredAgentRestartState(storage: SlashCommandStorageLike | null = browserStorage()): void {
  if (!storage) {
    return;
  }
  if (storage.removeItem) {
    storage.removeItem(AGENT_RESTART_STATE_STORAGE_KEY);
    return;
  }
  storage.setItem(AGENT_RESTART_STATE_STORAGE_KEY, "");
}

export function requestAgentRestart(input: RequestAgentRestartInput): boolean {
  if (!input.chatId || !input.connection) {
    return false;
  }
  const startedAt = input.now?.() ?? Date.now();
  writeStoredAgentRestartState({ chatId: input.chatId, startedAt, sawDisconnect: false }, input.storage);
  input.track({ name: "agent_restart_requested", params: { page_path: "/main" }, consentTier: "basic" });
  input.dispatch(agentActions.restartRequested(startedAt));
  input.ensureChatSubscription?.(input.chatId);
  input.connection.restart(input.chatId);
  return true;
}

export function requestAgentStatusPanel(input: RequestAgentStatusInput): boolean {
  if (!input.chatId || !input.connection) {
    input.setStatusPanel({ open: true, loading: false, content: "", error: input.failedMessage });
    return false;
  }
  input.setStatusPanel({ open: true, loading: true, content: "", error: null });
  input.connection.status(input.chatId);
  return true;
}

export function thinkingPayloadForSend(
  workspace: ModelWorkspace,
  candidate: ModelCandidate | null | undefined,
  sessionThinking: AgentThinkingState | undefined
): { thinkingEnabled?: boolean; thinkingLevel?: string | null } {
  const config = resolveThinkingConfigForModel(workspace, candidate);
  if (!config) return {};
  const thinkingEnabled = resolveThinkingEnabled(config, sessionThinking?.enabled);
  const thinkingLevel = thinkingEnabled
    ? resolveThinkingLevel(config, sessionThinking?.level)
    : null;
  return { thinkingEnabled, thinkingLevel };
}

export async function submitAgentComposerMessage(input: SubmitAgentComposerMessageInput): Promise<boolean> {
  const text = input.content.trim();
  const trimmedDisplayContent = input.displayContent?.trim();
  const displayText = trimmedDisplayContent || text;
  if (
    text === COMPOSER_GOAL_COMMAND
    && trimmedDisplayContent !== undefined
    && !trimmedDisplayContent
  ) {
    input.setComposerMediaError?.("home.composer.emptyMessage");
    return false;
  }
  if ((!text && !input.pendingAttachments.length) || !input.connection) {
    return false;
  }
  const expectedGeneration = input.connection.getReadyGeneration();
  if (expectedGeneration === null) {
    return false;
  }
  if (input.modelPreset === null) {
    return false;
  }
  if (input.pendingAttachments.some((item) => !isPendingAttachmentReadyForUpload(item))) {
    input.setComposerMediaError?.("home.media.error.sendReadFailed");
    return false;
  }
  if (input.chatId && input.target) {
    return false;
  }

  let chatId = input.chatId;
  let confirmedModelPreset = input.modelPreset;
  const clientRequestId = input.clientRequestId ?? crypto.randomUUID();
  const capturedTarget = input.chatId ? null : input.target ?? { kind: "standalone" as const };
  const capturedChatSelectionEpoch = input.chatSelectionEpoch ?? 0;
  const createdNewChat = !chatId;
  if (!chatId) {
    input.setCreatingChat?.(true);
    try {
      const created = await input.connection.newChat(
        expectedGeneration,
        5000,
        input.modelPreset,
        clientRequestId
      );
      chatId = created.chatId;
      confirmedModelPreset = created.modelPreset;
      input.onChatResolved?.(chatId);
    } catch (error) {
      input.dispatch(agentActions.operationFailed("chat", createAgentOperationError({
        source: "new-chat",
        message: error instanceof MemmyAgentMessageRejectedError
          ? `${error.detail}:${error.reason}`
          : readableError(error),
        ...(input.scopeKey ? { scopeKey: input.scopeKey } : {})
      })));
      return false;
    } finally {
      input.setCreatingChat?.(false);
    }
  }

  const uploadInputs = input.pendingAttachments.filter((item) => !item.reusedMedia).map((item) => ({
    blob: uploadBlobForPendingAttachment(item),
    name: safeAgentAttachmentFilename(item.fileName, uploadClassificationForPendingAttachment(item)),
    kind: item.kind,
    mime: uploadMimeForPendingAttachment(item)
  }));
  let uploadedNewAttachments: UploadedAgentMedia[];
  try {
    uploadedNewAttachments = uploadInputs.length ? await input.uploadAgentMedia(uploadInputs) : [];
  } catch (error) {
    if (createdNewChat && chatId) {
      input.dispatch(agentActions.transientSendFailed(chatId));
    }
    const uploadErrorKey = error instanceof MemmyAgentRequestError && error.status === 413
      ? input.pendingAttachments.some((item) => item.kind === "file")
        ? "home.media.error.sendFileSize"
        : "home.media.error.sendSize"
      : "home.media.error.sendFailed";
    input.setComposerMediaError?.(uploadErrorKey);
    return false;
  }
  let newAttachmentIndex = 0;
  const uploadedAttachments: MemmyAgentMediaInput[] = input.pendingAttachments.flatMap((item) => {
    if (item.reusedMedia) {
      return [{ ...item.reusedMedia, kind: item.reusedMedia.kind ?? item.kind, name: item.reusedMedia.name ?? item.fileName }];
    }
    const uploaded = uploadedNewAttachments[newAttachmentIndex++];
    return uploaded ? [uploaded] : [];
  });

  const payload = {
    type: "message",
    chat_id: chatId,
    content: text,
    webui: true,
    queue_surface: "chat_composer",
    client_request_id: clientRequestId,
    ...(capturedTarget ? { target: capturedTarget } : {}),
    ...(input.language ? { language: input.language } : {}),
    ...(confirmedModelPreset !== undefined ? { model_preset: confirmedModelPreset } : {}),
    ...(input.thinkingEnabled !== undefined ? { thinking_enabled: input.thinkingEnabled } : {}),
    ...(input.thinkingLevel ? { thinking_level: input.thinkingLevel } : {}),
    ...(uploadedAttachments.length ? { media_paths: uploadedAttachments.map((item) => item.path) } : {})
  };
  if (encodedPayloadBytes(payload) > AGENT_WS_SAFE_FRAME_BYTES) {
    if (createdNewChat && chatId) {
      input.dispatch(agentActions.transientSendFailed(chatId));
    }
    input.setComposerMediaError?.("home.media.error.messageTooBig");
    return false;
  }

  const focus = (input.getChatSelectionEpoch?.() ?? capturedChatSelectionEpoch) === capturedChatSelectionEpoch;
  if (focus) {
    input.ensureChatSubscription?.(chatId);
  }
  let submissionPromise: ReturnType<MemmyAgentWebSocketConnection["submitMessage"]>;
  try {
    submissionPromise = input.connection.submitMessage({
      chatId,
      content: text,
      clientRequestId,
      ...(capturedTarget ? { target: capturedTarget } : {}),
      ...(input.language ? { language: input.language } : {}),
      ...(confirmedModelPreset !== undefined ? { modelPreset: confirmedModelPreset } : {}),
      ...(input.thinkingEnabled !== undefined ? { thinkingEnabled: input.thinkingEnabled } : {}),
      ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
      media: uploadedAttachments
    }, expectedGeneration);
  } catch (error) {
    if (createdNewChat && chatId) {
      input.dispatch(agentActions.transientSendFailed(chatId));
    }
    input.dispatch(agentActions.operationFailed("chat", createAgentOperationError({
      source: "send",
      message: error instanceof MemmyAgentMessageRejectedError
        ? `${error.detail}:${error.reason}`
        : readableError(error),
      chatId,
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {})
    })));
    return false;
  }

  if (createdNewChat && focus) {
    input.dispatch(agentActions.newChatCreated(chatId));
  }
  input.dispatch(agentActions.userMessageQueued({
    chatId,
    content: displayText,
    media: uploadedAttachments.map((item) => ({ url: item.url, name: item.name, kind: item.kind, path: item.path })),
    focus,
    clientRequestId,
    queueIfBusy: !text.startsWith("/"),
    ...(capturedTarget ? { target: capturedTarget } : {})
  }));
  input.clearComposer();

  try {
    await submissionPromise;
  } catch (error) {
    input.dispatch(agentActions.optimisticMessageRejected(chatId, clientRequestId));
    if (createdNewChat) {
      input.dispatch(agentActions.transientSendFailed(chatId));
    }
    input.restoreComposer?.();
    if (
      error instanceof MemmyAgentMessageRejectedError
      && error.reason === "project_removed"
      && input.scopeKey
    ) {
      input.dispatch(agentActions.draftTargetUpdated(input.scopeKey, { kind: "standalone" }));
    }
    input.dispatch(agentActions.operationFailed("chat", createAgentOperationError({
      source: "send",
      message: error instanceof MemmyAgentMessageRejectedError
        ? `${error.detail}:${error.reason}`
        : readableError(error),
      chatId,
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {})
    })));
    return false;
  }
  input.settleComposer?.();
  input.onMessageSent?.(chatId);
  input.track({ name: "agent_send_message", params: { page_path: "/main" }, consentTier: "basic" });
  if (input.scopeKey) {
    input.dispatch(agentActions.pendingModelPresetCleared(input.scopeKey));
  }
  if (createdNewChat) {
    input.onNewChatMessageSent?.(chatId);
  }
  return true;
}

/**
 * Renders the chat home page.
 *
 * @param props.hiddenSurface This home page is mounted but kept hidden (the board or another page is showing):
 *   app-level dialogs are rendered by the surface that is actually showing, so the same request is not opened in two shells.
 * @returns The chat home page node.
 */
export function HomePage(props: { hiddenSurface?: boolean } = {}) {
  const { clients } = useApiClients();
  const [gatewayStartupIssue, setGatewayStartupIssue] = useState<AgentGatewayStartupIssue | undefined>(
    clients?.runtimeConfig.agentGateway?.startupIssue
  );
  useEffect(() => {
    let active = true;
    let notified = false;
    setGatewayStartupIssue(clients?.runtimeConfig.agentGateway?.startupIssue);
    const unsubscribe = window.memmy?.onAgentGatewayStartupIssue?.((issue) => {
      notified = true;
      setGatewayStartupIssue(issue);
    });
    // The gateway may fail before this page mounts. The current config retains the issue.
    if (window.memmy?.getRuntimeConfig) {
      void getRuntimeConfig().then((config) => {
        if (active && !notified && config.agentGateway?.startupIssue) {
          setGatewayStartupIssue(config.agentGateway.startupIssue);
        }
      }).catch(() => undefined);
    }
    return () => { active = false; unsubscribe?.(); };
  }, [clients?.runtimeConfig]);
  const { state, dispatch } = useAppState();
  const modelWorkspace = createModelWorkspace(state.modelConfig);
  const { language, t } = useTranslation();
  const creditsPreview = isCreditsPreviewMode();
  const showHomeCheckin = state.bootstrap?.app.userMode === "account";
  const { track } = useAnalytics();
  const { syncAgentConversation } = useTaskBus();
  const { connection, ensureChatSubscription, taskStateCoordinator } = useAgentRuntimeBridge();
  const chatSelectionEpochRef = useRef(state.agent.chatSelectionEpoch);
  chatSelectionEpochRef.current = state.agent.chatSelectionEpoch;
  const [slashCommands, setSlashCommands] = useState<MemmyAgentSlashCommand[]>([]);
  const slashCommandsRef = useRef<MemmyAgentSlashCommand[]>([]);
  const slashCommandsInFlightRef = useRef(false);
  const slashCommandsRequestIdRef = useRef(0);
  const slashCommandsRetryTimerRef = useRef<number | null>(null);
  const slashCommandsAttemptRef = useRef(0);
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);
  // Nothing is highlighted when the palette opens: the first ↑/↓ or a click picks a row.
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(NO_SELECTED_COMMAND);
  const [selectedComposerCommandsByScope, setSelectedComposerCommandsByScope] = useState<Record<string, typeof COMPOSER_GOAL_COMMAND>>({});
  const [recentSlashCommands, setRecentSlashCommands] = useState<string[]>(() => readRecentSlashCommands());
  const [statusPanel, setStatusPanel] = useState<StatusPanelState>({ open: false });
  // Context usage per conversation, read from `/status` replies; `messageCount` marks how current it is.
  const [contextUsageByChat, setContextUsageByChat] = useState<Record<string, { usage: AgentContextUsage; messageCount: number }>>({});
  const [lastCompactionPanel, setLastCompactionPanel] = useState<StatusPanelState>({ open: false });
  const [historyDagPanel, setHistoryDagPanel] = useState<HistoryDagPanelState>({ open: false });
  const [isCreatingChat, setIsCreatingChat] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  // Each increase opens the model list from the slash menu.
  const [modelMenuSignal, setModelMenuSignal] = useState(0);
  const [firstEncounterRelayChatId, setFirstEncounterRelayChatId] = useState<string | null>(() => (
    readFirstEncounterRelayChat(typeof window === "undefined" ? undefined : window.sessionStorage)
  ));
  const [firstEncounterRelayReadyChatId, setFirstEncounterRelayReadyChatId] = useState<string | null>(() => (
    readFirstEncounterRelayReadyChat(typeof window === "undefined" ? undefined : window.sessionStorage)
  ));
  const [isComposerSingleLine, setIsComposerSingleLine] = useState(true);
  const composerDrafts = state.agent.composerDraftsByScope;
  const pendingAttachmentsByScope = state.agent.composerPendingAttachmentsByScope;
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const requestedComposerCaretRef = useRef<{ value: string; caret: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [workspaceLayoutRef, workspaceRowWidth] = useSharedRowWidth<HTMLDivElement>();
  const conversationPanelRef = useRef<HTMLElement | null>(null);
  const conversationContentRef = useRef<HTMLDivElement | null>(null);
  const composerOverlayRef = useRef<HTMLDivElement | null>(null);
  const [questionDockTarget, setQuestionDockTarget] = useState<HTMLDivElement | null>(null);
  const pendingStatusChatRef = useRef<string | null>(null);
  // A `/status` request sent only to fill the usage shown in the slash menu.
  const statusPrefetchRef = useRef<{ chatId: string; messageCount: number } | null>(null);
  const messageCountRef = useRef(0);
  messageCountRef.current = state.agent.messages.length;
  const pendingLastCompactionChatRef = useRef<string | null>(null);
  const pendingHistoryDagChatRef = useRef<string | null>(null);
  const lastCompactionRequestIdRef = useRef(0);
  const lastChatScopeKeyRef = useRef<string | null>(null);
  const shouldAutoScrollAgentConversationRef = useRef(true);
  const isProgrammaticAgentScrollRef = useRef(false);
  const userScrollIntentUntilRef = useRef(0);
  const [showScrollToBottomFab, setShowScrollToBottomFab] = useState(false);
  const lastNewChatRequestRef = useRef(state.agent.newChatRequestId);
  const initialFocusedChatLoadedRef = useRef(false);
  const composerDraftsRef = useRef<Record<string, string>>(composerDrafts);

  /**
   * Clear a draft identical to this sentence: only the version written by the guide is cleared, anything the user edited stays.
   * The demo uses it for the sentence of step two: once that step ends (or the whole demo ends), the sentence must not linger in any composer.
   */
  function clearDraftIfUntouched(sentence: string) {
    const trimmed = sentence.trim();
    if (!trimmed) return;
    for (const [scope, draft] of Object.entries(composerDraftsRef.current)) {
      if (draft.trim() !== trimmed) continue;
      dispatch(agentActions.composerDraftUpdated(scope, ""));
    }
  }
  const pendingAttachmentsRef = useRef<Record<string, PendingAttachment[]>>(pendingAttachmentsByScope);
  const stopRequestLocksRef = useRef<Set<string>>(new Set());
  const goalMutationLocksRef = useRef<Set<string>>(new Set());
  const messageSendLocksRef = useRef<Set<string>>(new Set());
  const pluginConversationCreationRef = useRef<Promise<string | null> | null>(null);
  const queueRemoveLocksRef = useRef<Set<string>>(new Set());
  const queueSteerLocksRef = useRef<Set<string>>(new Set());
  const draftTargetRevisionRef = useRef(state.agent.draftTargetRevisionByScope);
  draftTargetRevisionRef.current = state.agent.draftTargetRevisionByScope;
  const chatScopeKey = agentChatScopeKey(state.agent.currentChatId, state.agent.newChatRequestId);
  const voiceInputRef = useRef<{
    scopeKey: string;
    lines: AsrLiveLine[];
    range: VoiceTranscriptRange | null;
    finishing?: boolean;
  } | null>(null);
  const asrRecorder = useAsrRecorder(clients?.asr, {
    voiceInput: true,
    emptyAudioMessage: t("home.asrEmptyAudio"),
    live: {
      onLine: (line) => {
        const capture = voiceInputRef.current;
        if (!capture) return;
        const { scopeKey } = capture;
        capture.lines = mergeVoiceInputLines(capture.lines, line);
        const text = capture.lines.map((item) => item.text.trim()).filter(Boolean).join(" ");
        setComposerDraftForScope(scopeKey, (current) => {
          const updated = replaceVoiceTranscript(current, capture.range, text);
          capture.range = updated.range;
          return updated.value;
        }, "voice");
      }
    }
  });
  const cancelVoiceInput = asrRecorder.cancel;
  useLayoutEffect(() => {
    if (voiceInputRef.current && voiceInputRef.current.scopeKey !== chatScopeKey) {
      voiceInputRef.current = null;
      cancelVoiceInput();
    }
  }, [chatScopeKey, cancelVoiceInput]);
  const modelSelectionScopeKey = state.agent.currentChatId ?? NEW_TASK_MODEL_SCOPE_KEY;
  const modelWorkspaceMode = state.bootstrap?.app.userMode === "byok" ? "byok" : "account";
  const pendingModelPreset = state.agent.pendingPresetByScope[modelSelectionScopeKey];
  const committedModelSelection = state.agent.committedModelSelectionByScope[modelSelectionScopeKey];
  const selectedModelPreset = pendingModelPreset
    ?? committedModelSelection?.presetId
    ?? null;
  const resolvedConversationModel = resolveModelSelection(
    modelWorkspace,
    modelWorkspaceMode,
    selectedModelPreset,
    {
      allowUnassignedSelected: pendingModelPreset == null && Boolean(committedModelSelection)
    }
  );
  // Persist the model the user picks in the chat selector as the mode default, so a new chat
  // after restart defaults to the last-used model instead of the platform default. Only the
  // account/byok `agent.default` is written (the backend mirrors it to agents.defaults.modelPreset);
  // the per-chat selection stays in Agent state. Relies on the BYOK-candidate enrollment fix so
  // the default survives the account-mode startup re-projection.
  const persistDefaultModelRef = useRef(false);
  const persistDefaultModel = useCallback(async (candidateId: string) => {
    const configClient = clients?.config;
    if (!configClient || persistDefaultModelRef.current) return;
    const input = defaultModelSelectionInput(modelWorkspace, modelWorkspaceMode, candidateId);
    if (!input) return;
    persistDefaultModelRef.current = true;
    try {
      const saved = await configClient.saveModelCatalog(input);
      dispatch(appActions.modelConfigUpdated(saved));
    } catch {
      // The per-chat selection is already applied; a failed default persist must not break it.
    } finally {
      persistDefaultModelRef.current = false;
    }
  }, [clients, modelWorkspace, modelWorkspaceMode, dispatch]);
  useEffect(() => {
    setAnalyticsModelSource(resolvedConversationModel.candidate?.source ?? null);
    return () => setAnalyticsModelSource(null);
  }, [resolvedConversationModel.candidate?.source]);
  const input = composerDrafts[chatScopeKey] ?? "";
  const composerCommandDraft = resolveComposerCommandDraft(
    input,
    selectedComposerCommandsByScope[chatScopeKey] ?? null
  );
  const selectedComposerCommand = composerCommandDraft.command;
  const composerInput = composerCommandDraft.text;
  // The @ menu: the caret decides which mention is being typed, so it is tracked with the text.
  const [composerCaret, setComposerCaret] = useState(0);
  const [composerSelectionEnd, setComposerSelectionEnd] = useState(0);

  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const collabClient = useMemo(() => (clients ? createHttpCollabClient(clients.runtimeConfig) : null), [clients]);
  const collabProjects = useSyncExternalStore(subscribeCollabProjects, getCollabProjectsSnapshot, getCollabProjectsSnapshot);
  /**
   * Member assist: this task is an assist executed by the receiver (the assist chip above the composer, the confirmation card and "sent to" at the bottom), or a member was asked to assist from inside it
   * (the request card at the bottom). Only read in account mode; an ordinary task gets an empty view and nothing extra appears on the page.
   */
  const assistTask = useAssistTask(
    collabClient,
    state.agent.currentChatId,
    collabEnabledFor(state.bootstrap?.app.userMode) && Boolean(state.account.userId)
  );
  /**
   * A requester's assist request is placed inside the session instead of the fixed strip above the composer: as the receiver sees it,
   * the order of events is "request, execution, result". Once the result message exists the request is inserted ahead of it (the result message is part of the work process itself,
   * so inserting ahead of it puts the request into this turn's process); before it is written back the request hangs on the last work step.
   *
   * It relies on only two certain facts: whether the result message exists and whether the request was delivered. It never infers from tool call text which turn sent the request:
   * operations such as `grep assist ask` or `assist ask --help` would be misread, and a misread would treat the whole turn body as process.
   */
  const assistFlow = useMemo(() => {
    const requested = assistTask.view.requested;
    if (!requested.length) return { inserts: EMPTY_ASSIST_INSERTS, pendingAssist: null as ReactNode, tail: null as ReactNode };
    // Anchor for the result message: the id inside `<memmy_assist_result request="...">` is the request id.
    const anchorOf = new Map<string, string>();
    for (const message of state.agent.messages) {
      if (message.role !== "user" || typeof message.content !== "string") continue;
      const envelope = parseAssistEnvelope(message.content);
      const requestId = envelope?.kind === "result" ? envelope.attrs.request : null;
      if (envelope && requestId) anchorOf.set(requestId, message.id);
    }
    const inserts: Array<{ beforeMessageId: string; node: ReactNode; autoOpen?: boolean }> = [];
    const pending: ReactNode[] = [];
    const tail: ReactNode[] = [];
    for (const request of requested) {
      const node = (
        <div key={request.id} className="min-w-0">
          <CollabAssistRequestCard
            request={request}
            collab={collabClient}
            variant="flow"
            onChanged={() => void assistTask.refresh()}
          />
          <AssistProcessBlock collab={collabClient} request={request} inline />
        </div>
      );
      // The result has come back: place it ahead of the result message (the anchor is stable, message ids do not change).
      // Still waiting: hand it to pendingAssist, which hangs on the last work step.
      const delivered = anchorOf.get(request.id);
      if (delivered) inserts.push({ beforeMessageId: delivered, node });
      else if (!request.delivered) pending.push(node);
      else tail.push(node);
    }
    return {
      inserts,
      pendingAssist: pending.length ? <>{pending}</> : null,
      tail: tail.length ? <>{tail}</> : null
    };
  }, [assistTask.view.requested, collabClient, state.agent.messages]);
  const mentionQuery = useMemo(
    () => (mentionDismissed ? null : mentionQueryFromInput(composerInput, composerCaret)),
    [composerInput, composerCaret, mentionDismissed]
  );
  const pendingMentions = state.agent.composerMentionsByScope[chatScopeKey] ?? [];
  const assistTarget = state.agent.assistTargetByScope[chatScopeKey] ?? null;
  const pendingAttachments = pendingAttachmentsByScope[chatScopeKey] ?? [];
  const draftTarget = state.agent.draftTargetsByScope[chatScopeKey] ?? { kind: "standalone" as const };
  const selectedDraftProject = draftTarget.kind === "project"
    ? state.agent.projects.find((project) => project.id === draftTarget.projectId) ?? null
    : null;
  // The composer uses the draft target, then the task's project, including before its session is listed.
  const composerLocalProjectId = selectedDraftProject?.id
    ?? state.agent.tasks.find((task) => task.sessionKey === state.agent.currentSessionKey)?.projectId
    ?? null;
  const composerOnlineProjectId = useMemo(() => {
    if (!composerLocalProjectId) return null;
    return getCollabProjectsSnapshot().projects?.find((project) => project.localProjectId === composerLocalProjectId)?.id ?? null;
  }, [composerLocalProjectId, collabProjects]);
  const mentionCandidates = useCollabSessionCandidates({
    client: collabClient,
    mention: mentionQuery,
    projectId: composerOnlineProjectId
  });
  // Any @ opens the menu, so it always answers: the candidates, an empty project, or a task outside one.
  const mentionOpen = mentionQuery !== null;
  const mentionProjectName = collabProjects.projects?.find((project) => project.id === composerOnlineProjectId)?.name ?? null;
  const mentionEmpty = mentionEmptyLabelKey({ projectName: composerOnlineProjectId ? mentionProjectName : null });
  const mentionEmptyLabel = mentionEmpty.key === "home.mention.empty"
    ? t("home.mention.empty", mentionEmpty.values)
    : t("home.mention.noProject");
  /**
   * Share toggle next to the composer: shown only when the project this task (or draft) belongs to already has collaboration sharing enabled.
   * New tasks are shared by default, the choice is recorded on the draft first and taken over by the new session after the first message is sent (see `onChatResolved`).
   */
  const sharedOnlineProject = useMemo(() => {
    if (!composerLocalProjectId) return null;
    return (collabProjects.projects ?? []).find((project) => project.localProjectId === composerLocalProjectId) ?? null;
  }, [composerLocalProjectId, collabProjects]);
  const shareDraftTask = useCallback((draftScopeKey: string, chatId: string) => {
    const projectId = sharedProjectFor(getCollabProjectsSnapshot().projects, composerLocalProjectId)?.id ?? null;
    const sharing = handOffDraftShare({
      collab: collabClient,
      onlineProjectId: projectId,
      draftScopeKey,
      chatId
    });
    if (!sharing || !projectId) return null;
    void sharing.then((state) => {
      if (state?.shared) return;
      dispatch(agentActions.operationFailed("chat", createAgentOperationError({
        source: "send",
        message: "collab.share.autoFailed",
        chatId
      })));
    });
    return { projectId, sharing };
  }, [collabClient, composerLocalProjectId, dispatch]);
  const shareToggle = sharedOnlineProject && collabClient ? (
    <CollabShareToggle
      collab={collabClient}
      projectId={sharedOnlineProject.id}
      conversationId={state.agent.currentChatId}
      draftScopeKey={chatScopeKey}
      onError={() => dispatch(agentActions.operationFailed("chat", createAgentOperationError({
        source: "send",
        message: "collab.share.failed",
        ...(state.agent.currentChatId ? { chatId: state.agent.currentChatId } : { scopeKey: chatScopeKey })
      })))}
      onShared={() => {
        const notice = state.agent.operationErrorNotice;
        if (notice?.message === "collab.share.autoFailed" && notice.chatId === state.agent.currentChatId) {
          dispatch(agentActions.operationErrorDismissed("chat", notice.id));
        }
      }}
    />
  ) : null;
  /**
   * The title bar shows only the task title; tasks inside a project no longer add a "project / name" breadcrumb, and sharing is read from the toggle next to the composer.
   */
  const environmentScope = resolveWorkspaceEnvironmentScope(
    state.agent.currentSessionKey,
    selectedDraftProject?.id ?? null,
  );
  const currentSessionProjectBlocked = state.agent.projectRegistryState === "corrupt"
    && Boolean(
      state.agent.currentSessionKey
      && state.agent.sessions.find((session) => session.key === state.agent.currentSessionKey)?.projectId
    );
  const draftProjectBlocked = !state.agent.currentChatId
    && state.agent.projectRegistryState === "corrupt"
    && draftTarget.kind === "project";
  const messageSendInFlight = Boolean(state.agent.messageSendInFlightByScope[chatScopeKey]);
  const currentHistoryVersion = state.agent.currentChatId
    ? state.agent.historyVersionByChatId[state.agent.currentChatId] ?? 0
    : state.agent.newChatRequestId;
  const currentQueuedMessages = state.agent.currentChatId
    ? state.agent.queuedMessagesByChatId[state.agent.currentChatId] ?? []
    : [];
  const currentGoal = state.agent.goalState?.goal_id ? state.agent.goalState : null;
  const isCurrentGoalActive = currentGoal?.status === "active";
  const currentActiveTurnId = state.agent.currentChatId
    ? state.agent.activeTurnIdByChatId[state.agent.currentChatId] ?? null
    : null;
  const currentActiveTurnSource = state.agent.currentChatId
    ? state.agent.activeTurnSourceByChatId[state.agent.currentChatId] ?? null
    : null;
  const canSteerCurrentQueue = Boolean(
    state.agent.currentChatId
    && state.agent.connectionStatus === "connected"
    && state.agent.recoveringGeneration === null
    && state.agent.runStartedAtByChatId[state.agent.currentChatId]
    && currentActiveTurnId
    && isSteerableCurrentTurn(currentActiveTurnSource, Boolean(isCurrentGoalActive))
    && !currentQueuedMessages.some((item) => item.status === "steering")
  );
  const hasMessageConversation = hasActiveAgentConversation(state.agent.currentChatId, state.agent.messages.length);
  const isOpeningConversation = Boolean(state.agent.currentChatId && state.agent.isLoadingHistory && !hasMessageConversation);
  const hasBaseConversationShell = hasMessageConversation || isOpeningConversation;
  const [blankThreadPanelEnabled, setBlankThreadPanelEnabled] = useState(false);
  const threadPanel = useAgentThreadPanel({
    scopeKey: chatScopeKey,
    containerRef: workspaceLayoutRef,
    enabled: hasBaseConversationShell || blankThreadPanelEnabled,
  });
  const [sidePanelMounted, setSidePanelMounted] = useState(false);
  const [recordingTabVisible, setRecordingTabVisible] = useState(false);
  const ensurePluginConversation = useCallback((title: string): Promise<string | null> => {
    if (state.agent.currentChatId) return Promise.resolve(state.agent.currentChatId);
    if (pluginConversationCreationRef.current) return pluginConversationCreationRef.current;
    const readyConnection = connection;
    const expectedGeneration = readyConnection?.getReadyGeneration() ?? null;
    if (!readyConnection || expectedGeneration === null || resolvedConversationModel.unavailable) {
      return Promise.resolve(null);
    }
    const draftScope = chatScopeKey;
    const selectionEpoch = state.agent.chatSelectionEpoch;
    const flight = (async () => {
      setIsCreatingChat(true);
      try {
        const created = await readyConnection.newChat(
          expectedGeneration,
          5000,
          resolvedConversationModel.candidateId ?? undefined,
          crypto.randomUUID()
        );
        if (chatSelectionEpochRef.current !== selectionEpoch) return null;
        ensureChatSubscription(created.chatId);
        threadPanel.promoteScope(draftScope, created.chatId);
        // A session created by a plugin from a draft is still a task the user created: sharing follows the toggle next to the composer, same as sending the first message.
        shareDraftTask(draftScope, created.chatId);
        // A plugin-only chat has no Agent message yet, so it is absent from the
        // canonical session snapshot. Keep an optimistic task row for it; without
        // one the next sidebar refresh reopens the blank draft and hides the card.
        dispatch(agentActions.pluginConversationStarted({
          chatId: created.chatId,
          title,
          target: draftTarget,
          createdAt: new Date().toISOString()
        }));
        dispatch(agentActions.pendingModelPresetUpdated(created.chatId, created.modelPreset));
        taskStateCoordinator.refreshTaskState({
          expectedChatId: created.chatId,
          reason: "new-chat",
          state: state.agent
        });
        return created.chatId;
      } catch (error) {
        dispatch(agentActions.operationFailed("chat", createAgentOperationError({
          source: "new-chat",
          message: error instanceof MemmyAgentMessageRejectedError
            ? `${error.detail}:${error.reason}`
            : readableError(error),
          scopeKey: draftScope
        })));
        return null;
      } finally {
        setIsCreatingChat(false);
      }
    })();
    pluginConversationCreationRef.current = flight;
    void flight.finally(() => {
      if (pluginConversationCreationRef.current === flight) pluginConversationCreationRef.current = null;
    });
    return flight;
  }, [chatScopeKey, connection, dispatch, ensureChatSubscription,
    resolvedConversationModel.candidateId, resolvedConversationModel.unavailable, state.agent, taskStateCoordinator,
    threadPanel.promoteScope, draftTarget, shareDraftTask]);
  const features = useConversationFeatures({
    scopeKey: chatScopeKey, sharedRowWidth: workspaceRowWidth,
    agentMessages: state.agent.messages,
    onDraft: (text) => setCurrentComposerDraft(text),
    onStageFiles: (files) => attachMediaFilesToScope(chatScopeKey, files),
    onStageExistingFiles: (files) => attachExistingMediaToScope(chatScopeKey, files),
    onOpenArtifact: (artifact) => {
      if (!artifact.path) return false;
      const tab = threadTabForInAppPreview({ name: artifact.name, path: artifact.path });
      if (!tab) return false;
      setSidePanelMounted(true);
      threadPanel.openTab(tab);
      return true;
    },
    onOpenRecording: () => {
      setSidePanelMounted(true);
      threadPanel.openTab({ id: "recording:main", type: "recording", name: t("recording.page.title") });
    },
    onEnsureConversation: ensurePluginConversation,
    onSend: (text, files = [], clientRequestId, automatic = false) => submitAgentComposerMessage({
      chatId: state.agent.currentChatId, target: state.agent.currentChatId ? null : draftTarget,
      scopeKey: chatScopeKey,
      ...(clientRequestId ? { clientRequestId } : {}),
      onChatResolved: (chatId) => threadPanel.promoteScope(chatScopeKey, chatId),
      connection, ensureChatSubscription, content: text, pendingAttachments: files.map(uploadedMediaToPendingAttachment),
      ...(automatic ? {} : { language }),
      dispatch, track, uploadAgentMedia: (files) => clients!.memmyAgent.uploadAgentMedia(files), clearComposer: () => {},
      setCreatingChat: setIsCreatingChat, modelPreset: automatic ? undefined : resolvedConversationModel.candidateId ?? undefined,
      chatSelectionEpoch: state.agent.chatSelectionEpoch, getChatSelectionEpoch: () => chatSelectionEpochRef.current,
    }),
  });
  const hasActiveConversation = hasActiveAgentConversation(
    state.agent.currentChatId,
    state.agent.messages.length,
    features.hasConversationActivity
  );
  const hasConversationShell = hasActiveConversation || isOpeningConversation;
  const pluginRecordingTabScopeRef = useRef<string | null>(null);
  const pluginRecordingOpen = Boolean(features.pluginRecordingSession);
  useEffect(() => {
    if (pluginRecordingOpen) {
      if (pluginRecordingTabScopeRef.current !== chatScopeKey) {
        pluginRecordingTabScopeRef.current = chatScopeKey;
        setSidePanelMounted(true);
        threadPanel.openTab({ id: PLUGIN_RECORDING_TAB_ID, type: "recording", name: t("recording.page.title") });
      }
      return;
    }
    if (pluginRecordingTabScopeRef.current === chatScopeKey) threadPanel.closeTab(PLUGIN_RECORDING_TAB_ID);
    pluginRecordingTabScopeRef.current = null;
  }, [pluginRecordingOpen, chatScopeKey, threadPanel.openTab, threadPanel.closeTab, t]);
  const [viewedRecordingId, setViewedRecordingId] = useState<string | null>(null);
  const currentRecording = features.recording.session.live;
  const recordingTabActive = !features.sidePanel && recordingTabVisible
    && threadPanel.tabState.activeId === "recording:main";
  useEffect(() => {
    const session = features.recording.session;
    if (recordingTabActive && session.view === "transcript" && currentRecording
      && (currentRecording.status === "ready" || currentRecording.status === "failed")
      && (session.opened?.id ?? currentRecording.id) === currentRecording.id) {
      setViewedRecordingId(currentRecording.id);
    }
  }, [recordingTabActive, features.recording.session.view,
    features.recording.session.opened?.id, currentRecording?.id, currentRecording?.status]);
  const handledRecordingRequestRef = useRef(0);
  const recordingSidebarPhase = sidebarRecordingStatus(features.recording.session);
  useEffect(() => {
    dispatch(appActions.recordingStatusChanged(recordingSidebarPhase));
  }, [dispatch, recordingSidebarPhase]);
  useEffect(() => () => dispatch(appActions.recordingStatusChanged("idle")), [dispatch]);
  useEffect(() => {
    const requestId = state.navigation.recordingRequestId;
    if (state.navigation.currentPath !== "/main" || requestId <= state.navigation.recordingHandledId
      || requestId <= handledRecordingRequestRef.current) return;
    handledRecordingRequestRef.current = requestId;
    dispatch(appActions.recordingRequestHandled(requestId));
    setBlankThreadPanelEnabled(true);
    features.openRecording();
    if (!features.recordingAuthenticated) return;
    if (state.navigation.recordingRequestAction === "open"
      && (features.recording.session.live?.status === "ready" || features.recording.session.live?.status === "failed")) {
      features.recording.session.open(features.recording.session.live);
    }
    applySidebarRecordingAction(features.recording.session, state.navigation.recordingRequestAction);
  }, [state.navigation.currentPath, state.navigation.recordingRequestId, state.navigation.recordingHandledId,
    state.navigation.recordingRequestAction, dispatch, features.recordingAuthenticated,
    features.openRecording, features.recording.session]);
  const pendingNativeCard = state.agent.currentChatId && state.agent.stopInFlightByChatId[state.agent.currentChatId]
    ? null : pendingAgentQuestion(state.agent.messages, currentActiveTurnId);
  const pendingCardKey = pendingNativeCard ? `${chatScopeKey}:question:${pendingNativeCard.requestId}`
    : features.pendingKey ? `${chatScopeKey}:plugin:${features.pendingKey}` : null;
  useQuestionDockLayout({ panelRef: conversationPanelRef, composerRef: composerOverlayRef,
    questionDock: questionDockTarget, pendingKey: pendingCardKey, scopeKey: chatScopeKey,
    followingRef: shouldAutoScrollAgentConversationRef, scrollToLatest: scrollAgentConversationToBottom });
  const answerQuestion = useCallback(async (_card: unknown, response: import("./agent-question-card.js").AgentQuestionResponse) => {
    const generation = connection?.getReadyGeneration();
    if (!connection || !state.agent.currentChatId || generation == null) return false;
    try { await connection.respondToQuestion(state.agent.currentChatId, response, generation); return true; }
    catch { return false; }
  }, [connection, state.agent.currentChatId]);

  useEffect(() => {
    if (threadPanel.visible) setSidePanelMounted(true);
  }, [threadPanel.visible]);
  useEffect(() => {
    const open = (event: Event) => {
      setSidePanelMounted(true);
      const owner = (event as CustomEvent<{ scopeKey?: string; sourceGuestId?: number }>).detail;
      if (owner?.sourceGuestId !== undefined || (owner?.scopeKey && owner.scopeKey !== chatScopeKey)) return;
      threadPanel.open();
    };
    window.addEventListener(MEMMY_BROWSER_OPEN_EVENT, open);
    return () => window.removeEventListener(MEMMY_BROWSER_OPEN_EVENT, open);
  }, [threadPanel.open, chatScopeKey]);
  useEffect(() => {
    if (hasPendingBrowserOpen()) setSidePanelMounted(true);
    if (hasPendingBrowserOpen(chatScopeKey)) threadPanel.open();
  }, [threadPanel.open, chatScopeKey]);
  const activeTask = state.agent.currentSessionKey
    ? state.agent.tasks.find((task) => task.sessionKey === state.agent.currentSessionKey) ?? null
    : null;
  const activeConversationTitle = state.agent.currentSessionKey
    ? activeTask?.title.trim() || t("home.title")
    : t("home.title");
  const activeImTitleDisplay = imChannelTitleDisplay(activeConversationTitle, language);
  const activeConversationTitleDisplay = formatConversationTitleForDisplay(activeImTitleDisplay?.title ?? activeConversationTitle);
  const sessionArtifactClient = useMemo(() => {
    const client = clients?.memmyAgent;
    const sessionKey = state.agent.currentSessionKey;
    // A task that has not sent its first message has no session yet, but its side panel already shows the
    // draft project's files, so previews are authorized against that project instead.
    const scope: ArtifactScope | null = sessionKey
      ? { sessionKey }
      : selectedDraftProject?.id ? { projectId: selectedDraftProject.id } : null;
    if (!client || !scope) return null;
    return {
      resolveArtifact: (path: string) => client.resolveArtifact(path, scope),
      revealArtifact: (path: string) => client.revealArtifact(path, scope),
      openArtifact: (path: string) => client.openArtifact(path, scope)
    };
  }, [clients?.memmyAgent, state.agent.currentSessionKey, selectedDraftProject?.id]);
  const currentSubagents = state.agent.currentChatId
    ? state.agent.subagentTasksByChatId[state.agent.currentChatId] ?? [] : [];
  const isCurrentAgentRunning = Boolean(
    state.agent.currentChatId &&
    (
      state.agent.isSending ||
      (!state.agent.pausedTurnByChatId[state.agent.currentChatId]
        && currentSubagents.some(task => task.state === "running" || task.pendingResult)) ||
      // The run lifecycle is the source of truth for running state; the message streaming flag is only for rendering and may lag behind the completion event.
      state.agent.runStartedAtByChatId[state.agent.currentChatId] ||
      state.agent.optimisticSendingByChatId[state.agent.currentChatId]
    )
  );
  /**
   * Guide: the sentence in the composer is written by the guide and the user only presses send. Pre-filling reads it once (one fill per nonce),
   * and content the user has already edited is never overwritten again.
   */
  const demoGuide = useSyncExternalStore(subscribeDemoGuide, getDemoGuideState, getDemoGuideState);
  /** Nonce of the last fill of the guide sentence into the composer: one fill per nonce. */
  const demoPrefillNonceRef = useRef(0);
  /** Draft scope the sentence was filled into: once the task changes it no longer belongs there and leaving it for a new task would be wrong. */
  const demoPrefillScopeRef = useRef<string | null>(null);
  useEffect(() => {
    const prefill = demoGuide.prefill;
    if (!prefill || prefill.nonce === demoPrefillNonceRef.current) return;
    demoPrefillNonceRef.current = prefill.nonce;
    demoPrefillScopeRef.current = chatScopeKey;
    setCurrentComposerDraft(prefill.text);
    window.requestAnimationFrame(() => {
      const element = inputRef.current;
      if (!element) return;
      resizeComposerInput(element);
      element.focus();
    });
  }, [demoGuide.prefill, chatScopeKey]);

  /**
   * The sentence pre-filled by step two only holds while the "ask a member to assist" screen is showing: once it is left (skip, back, step three,
   * demo end), no draft should still carry it, otherwise the next "new task" would surface a request that never happened.
   *
   * Only the exact same version is cleared; what the user edited is kept.
   */
  const demoAskSentenceRef = useRef("");
  const demoAskPhase = demoGuide.status === "active"
    && (demoGuide.phase === "ask-compose" || demoGuide.phase === "ask-waiting");
  /**
   * The composer of step two is read-only: the sentence is written by the guide and cannot be changed before sending, only send is available.
   *
   * Any edit would no longer match the request content or the first sentence of that task, and the person could not tell whether the edited sentence counted.
   */
  const demoAskComposerLocked = demoGuide.status === "active" && demoGuide.phase === "ask-compose";
  useEffect(() => {
    const sentence = demoGuide.status === "active"
      ? t("collab.demo.prefill.ask", { name: demoGuide.memberName, ask: demoGuide.copy.askSentence })
      : "";
    if (sentence) demoAskSentenceRef.current = sentence;
    // Still in the input and wait of step two: that sentence is exactly what this step sends, so keep it.
    if (demoAskPhase) return;
    clearDraftIfUntouched(demoAskSentenceRef.current || sentence);
  }, [demoAskPhase, demoGuide.status, demoGuide.memberName, demoGuide.copy, dispatch, t]);

  /**
   * When the task changes ("new task" clicked, or another session selected), the guide's sentence in the previous composer must be taken back:
   * the new task is empty and should not carry a request that has not happened. Content the user edited in the meantime is left alone.
   */
  useEffect(() => {
    const scope = demoPrefillScopeRef.current;
    if (!scope || scope === chatScopeKey) return;
    demoPrefillScopeRef.current = null;
    clearDraftIfUntouched(demoAskSentenceRef.current);
  }, [chatScopeKey]);

  /** The Agent turn to stop when step two is skipped: points at `stopCurrentTurn` below so the effect does not change on every rebuild. */
  const stopTurnForDemoRef = useRef<(() => void) | null>(null);

  /**
   * Which task the sentence of step one was sent in: the request and result of step two hang on it (`sourceTask`).
   *
   * A new task only has an id once the session exists (`onChatResolved`), so it is cleared before sending and recorded after creation.
   */
  const demoTaskChatIdRef = useRef<string | null>(null);

  /**
   * The sentence is cleared as soon as step two (asking a member to assist) completes rather than waiting for the whole run: the next step works for the member,
   * and the composer should not keep the previous sentence. Content the user edited is left alone.
   */
  const demoAskClearedRef = useRef(false);
  useEffect(() => {
    if (demoGuide.status !== "active" || demoGuide.phase !== "ask-done") {
      demoAskClearedRef.current = false;
      return;
    }
    if (demoAskClearedRef.current) return;
    demoAskClearedRef.current = true;
    clearDraftIfUntouched(t("collab.demo.prefill.ask", { name: demoGuide.memberName, ask: demoGuide.copy.askSentence }));
  }, [demoGuide.status, demoGuide.phase, demoGuide.memberName, dispatch, t]);

  /**
   * The sentence of step two: it goes into the composer and also serves as the request title and entry (the cloud replaces it with the script).
   * Read in the current language, it is the same sentence as the pre-fill.
   */
  const demoAssistSentence = demoGuide.status === "active"
    ? t("collab.demo.prefill.ask", { name: demoGuide.memberName, ask: demoGuide.copy.askSentence })
    : "";

  /**
   * A reply turn goes from running back to idle: the guide advances its waiting state on that instead of guessing with a timer.
   * A turn that ends with an error must not count as success: the card says this step was not completed and offers retry and skip.
   */
  const demoWasRunningRef = useRef(false);
  /** The error that already existed when this turn started: only errors appearing after it count as a failure of this turn. */
  const demoTurnErrorIdRef = useRef<string | null>(null);
  useEffect(() => {
    const notice = state.agent.operationErrorNotice;
    if (isCurrentAgentRunning) {
      if (!demoWasRunningRef.current) demoTurnErrorIdRef.current = notice?.id ?? null;
      demoWasRunningRef.current = true;
      return;
    }
    if (!demoWasRunningRef.current) return;
    demoWasRunningRef.current = false;
    const freshError = Boolean(notice) && notice!.id !== demoTurnErrorIdRef.current;
    if (freshError && demoGuide.status === "active") {
      dispatchDemoGuide({ type: "fail", reason: t("collab.demo.failed.agent") });
      return;
    }
    dispatchDemoGuide({ type: "agent-settled" });
  }, [isCurrentAgentRunning, state.agent.operationErrorNotice, demoGuide.status, t]);

  /**
   * Fallback close for step two: the result has been delivered back to that task and this Agent turn has been idle for a few seconds.
   *
   * The normal path relies on `agent-settled` above: delivery is followed by another reply turn in the task, which advances when it ends.
   * But after delivery there may be no turn left to wait for (when the result is delivered locally the task was empty to begin with):
   * then a few seconds of idleness close it, and the card never stays at "sent" forever.
   */
  useEffect(() => {
    if (demoGuide.status !== "active" || demoGuide.phase !== "ask-waiting" || !demoGuide.askDelivered) return undefined;
    // Another turn is still writing: wait for it to end, `agent-settled` advances then and nothing races it here.
    if (isCurrentAgentRunning) return undefined;
    const timer = setTimeout(() => dispatchDemoGuide({ type: "assist-settled" }), DEMO_ASK_IDLE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [demoGuide.status, demoGuide.phase, demoGuide.askDelivered, isCurrentAgentRunning]);

  /**
   * Any step skipped, or "back" pressed: the Agent turn is still working on that sentence and has to stop.
   *
   * Skip and back only move the guide to another screen and never touch the Agent: without stopping, the request still goes out and the content still lands in the conversation,
   * and the person feels ignored (after skipping step one, that session keeps writing the notification behind them).
   *
   * Order matters: first let the UI switch this screen (that dispatch already happened in the layer above), then stop the turn.
   * Reversed, the "turn ended" event arrives while the guide still sits on the old screen and is read as "this step finished" or "this step failed".
   */
  const demoPhaseRef = useRef(demoGuide.phase);
  const demoSkippedRef = useRef(demoGuide.skipped);
  useEffect(() => {
    const previous = demoPhaseRef.current;
    const skippedBefore = demoSkippedRef.current;
    demoPhaseRef.current = demoGuide.phase;
    demoSkippedRef.current = demoGuide.skipped;
    if (demoGuide.status !== "active") return;
    // Going back one screen: this screen may be one of the two "waiting for the Agent" screens, so stop it first.
    if (demoGuideWentBack(previous, demoGuide.phase)) {
      stopTurnForDemoRef.current?.();
      return;
    }
    // When any step is skipped, the Agent turn may still be writing (the notification of step one, the result reply of step two): stop it first,
    // and do not let it keep writing into the conversation. The predicate is described at `demoGuideSkipStopsTurn`.
    if (!demoGuideSkipStopsTurn(previous, skippedBefore, demoGuide.skipped)) return;
    stopTurnForDemoRef.current?.();
  }, [demoGuide.phase, demoGuide.status, demoGuide.skipped]);

  const currentTaskCompletedUnseen = state.agent.chatWindowFocused && state.agent.chatViewVisible && !state.agent.blankDraftActive
    ? false
    : state.agent.tasks.find((task) => task.chatId === state.agent.currentChatId)?.completedUnseen;
  const currentTaskProactiveUnseenAt = state.agent.currentChatId
    ? state.agent.proactiveDeliveredAtByChatId[state.agent.currentChatId]
    : undefined;
  const workspaceEnvironment = useWorkspaceEnvironment(
    clients?.memmyAgent ?? null,
    environmentScope,
    environmentScope?.kind === "session" && isCurrentAgentRunning,
  );
  const threadProjectId = state.agent.currentSessionKey
    ? state.agent.sessions.find((session) => session.key === state.agent.currentSessionKey)?.projectId
    : selectedDraftProject?.id;
  const threadWorkspaceRoot = threadProjectId
    ? state.agent.projects.find((project) => project.id === threadProjectId)?.rootPath ?? null
    : null;
  const goalMutationPending = state.agent.currentChatId
    ? state.agent.goalMutationPendingByChatId[state.agent.currentChatId] ?? null
    : null;
  const firstEncounterFollowUp = firstEncounterFollowUpMode(state.bootstrap?.onboarding.scanPermission ?? "unset");
  const isFirstEncounterFollowUpChat = Boolean(
    firstEncounterRelayChatId
    && state.agent.currentChatId === firstEncounterRelayChatId
    && firstEncounterFollowUp
  );
  const firstEncounterRelayAnswerMessageId = isFirstEncounterFollowUpChat
    ? firstCompletedAssistantAnswerMessageId(state.agent.messages)
    : null;
  const firstEncounterRelayAnchorMessageId = isFirstEncounterFollowUpChat && firstEncounterRelayReadyChatId === firstEncounterRelayChatId
    ? firstTurnTerminalMessageId(state.agent.messages)
    : null;
  const relayAgents = relayAgentOptions(state.agentSources.items);
  const hasDetectedAgents = state.agentSources.sourcesStatus !== "pending" && relayAgents.length > 0;

  const rememberFirstEncounterRelayChatIfArmed = useCallback((chatId: string) => {
    const storage = typeof window === "undefined" ? undefined : window.sessionStorage;
    if (!consumeFirstEncounterRelayArm(storage)) {
      return;
    }
    writeFirstEncounterRelayChat(storage, chatId);
    setFirstEncounterRelayChatId(chatId);
  }, []);

  useEffect(() => {
    if (!isFirstEncounterFollowUpChat || !firstEncounterRelayChatId) {
      return;
    }
    if (firstEncounterRelayReadyChatId === firstEncounterRelayChatId) {
      return;
    }
    if (isCurrentAgentRunning || !firstEncounterRelayAnswerMessageId || !firstTurnTerminalMessageId(state.agent.messages)) {
      return;
    }

    // Only a genuine turn_end can unlock the card. This deliberately rejects
    // partial text, idle snapshots, and user-stopped tasks.
    if (state.agent.lastTaskCompletion?.chatId === firstEncounterRelayChatId && !firstTurnWasStoppedByUser(state.agent.messages)) {
      writeFirstEncounterRelayReadyChat(
        typeof window === "undefined" ? undefined : window.sessionStorage,
        firstEncounterRelayChatId
      );
      setFirstEncounterRelayReadyChatId(firstEncounterRelayChatId);
      const completedAt = state.bootstrap?.onboarding.completedAt
        ? Date.parse(state.bootstrap.onboarding.completedAt)
        : Number.NaN;
      track(buildOnboardingActivationEvent({
        name: "onboarding_first_task_completed",
        pagePath: "/main",
        scanPermission: state.bootstrap?.onboarding.scanPermission,
        ...(Number.isFinite(completedAt) ? { durationMs: Math.max(0, Date.now() - completedAt) } : {})
      }));
    }
  }, [
    firstEncounterRelayAnswerMessageId,
    firstEncounterRelayChatId,
    firstEncounterRelayReadyChatId,
    isCurrentAgentRunning,
    isFirstEncounterFollowUpChat,
    state.agent.lastTaskCompletion?.chatId,
    state.agent.messages,
    state.bootstrap?.onboarding.completedAt,
    state.bootstrap?.onboarding.scanPermission,
    track
  ]);

  const openFirstEncounterRelayAgent = useCallback(async (sourceId: string, prompt: string): Promise<boolean> => {
    try {
      const result = await window.memmy?.openAgentTool?.(sourceId, prompt);
      return result?.opened === true;
    } catch {
      return false;
    }
  }, []);

  const verifyFirstEncounterRelayMemory = useCallback(async (sourceId: string, startedAt: string): Promise<boolean> => {
    const client = clients?.memoryRuntime;
    if (!client) {
      return false;
    }
    const startedAtMs = Date.parse(startedAt);
    const deadline = Date.now() + FIRST_ENCOUNTER_MEMORY_VERIFY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const output = await client.listMemoryLogs({
          tools: ["memory_search"],
          sourceAgent: sourceId,
          limit: 20,
          offset: 0
        });
        if (output.logs.some((log) => log.success && Date.parse(log.calledAt) >= startedAtMs)) {
          return true;
        }
      } catch {
        // The logs route may be unavailable while the local Memory service is starting.
      }
      await new Promise((resolve) => window.setTimeout(resolve, FIRST_ENCOUNTER_MEMORY_VERIFY_INTERVAL_MS));
    }
    return false;
  }, [clients?.memoryRuntime]);

  const trackFirstEncounterRelayLifecycle = useCallback((
    event: "relay_clicked" | "memory_verified",
    sourceId: string,
    action: string
  ) => {
    track(buildOnboardingActivationEvent({
      name: event === "memory_verified"
        ? "onboarding_external_memory_verified"
        : "onboarding_relay_clicked",
      pagePath: "/main",
      scanPermission: state.bootstrap?.onboarding.scanPermission,
      action,
      sourceId: sourceId || undefined
    }));
  }, [state.bootstrap?.onboarding.scanPermission, track]);

  const openFirstEncounterRelayConnections = useCallback(() => {
    dispatch(appActions.navigate("/memory-sources"));
  }, [dispatch]);

  // scan_and_write_skill → relay list; scan_only → opt-in install card.
  const firstEncounterRelayContent = firstEncounterRelayAnchorMessageId
    ? firstEncounterFollowUp === "relay" && hasDetectedAgents
      ? (
          <FirstEncounterRelayChallenge
            agents={relayAgents}
            prompt={readFirstEncounterRelayPrompt(typeof window === "undefined" ? undefined : window.sessionStorage) ?? t("onboarding.relay.prompt")}
            onOpenAgent={openFirstEncounterRelayAgent}
            onVerifyMemory={verifyFirstEncounterRelayMemory}
            onLifecycle={trackFirstEncounterRelayLifecycle}
          />
        )
      : firstEncounterFollowUp === "connect"
        ? <FirstEncounterRelayOptIn onOpenConnections={openFirstEncounterRelayConnections} />
        : null
    : null;

  useEffect(() => {
    const stored = readStoredAgentRestartState();
    if (stored) {
      dispatch(agentActions.restartRestored(stored));
    }
  }, [dispatch]);

  useEffect(() => {
    if (!state.agent.currentChatId) {
      return;
    }

    const sessionIds = [
      state.agent.currentChatId,
      ...(state.agent.currentSessionKey ? [state.agent.currentSessionKey] : [])
    ];
    const messages: TaskBusAgentMessage[] = state.agent.messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.createdAt == null ? {} : { createdAt: message.createdAt }),
      ...(message.isStreaming == null ? {} : { isStreaming: message.isStreaming })
    }));

    syncAgentConversation({
      sessionIds,
      messages,
      isRunning: isCurrentAgentRunning || isCurrentGoalActive,
      completedUnseen: currentTaskCompletedUnseen,
      proactiveUnseenAt: currentTaskProactiveUnseenAt,
    });
  }, [currentTaskCompletedUnseen, currentTaskProactiveUnseenAt, isCurrentAgentRunning, isCurrentGoalActive, state.agent.currentChatId, state.agent.currentSessionKey, state.agent.messages, syncAgentConversation]);

  const setSlashCommandsSnapshot = useCallback((commands: MemmyAgentSlashCommand[]) => {
    slashCommandsRef.current = commands;
    setSlashCommands(commands);
  }, []);

  const clearSlashCommandsRetryTimer = useCallback(() => {
    if (slashCommandsRetryTimerRef.current) {
      window.clearTimeout(slashCommandsRetryTimerRef.current);
      slashCommandsRetryTimerRef.current = null;
    }
  }, []);

  const loadSlashCommands = useCallback((options: { resetAttempts?: boolean } = {}) => {
    const client = clients?.memmyAgent;
    if (!client) {
      return;
    }
    if (slashCommandsInFlightRef.current) {
      return;
    }

    clearSlashCommandsRetryTimer();

    if (options.resetAttempts) {
      slashCommandsAttemptRef.current = 0;
    }

    slashCommandsRequestIdRef.current += 1;
    const requestId = slashCommandsRequestIdRef.current;
    slashCommandsInFlightRef.current = true;

    void client.listSlashCommands()
      .then((commands) => {
        if (requestId !== slashCommandsRequestIdRef.current) {
          return;
        }
        slashCommandsInFlightRef.current = false;
        slashCommandsAttemptRef.current = 0;
        setSlashCommandsSnapshot(commands);
      })
      .catch(() => {
        if (requestId !== slashCommandsRequestIdRef.current) {
          return;
        }
        slashCommandsInFlightRef.current = false;

        if (slashCommandsRef.current.length > 0) {
          return;
        }
        const delay = SLASH_COMMAND_RETRY_DELAYS_MS[slashCommandsAttemptRef.current];
        if (delay == null) {
          return;
        }
        slashCommandsAttemptRef.current += 1;
        slashCommandsRetryTimerRef.current = window.setTimeout(() => {
          slashCommandsRetryTimerRef.current = null;
          loadSlashCommands();
        }, delay);
      });
  }, [clients?.memmyAgent, clearSlashCommandsRetryTimer, setSlashCommandsSnapshot]);

  useEffect(() => {
    if (!clients?.memmyAgent) {
      clearSlashCommandsRetryTimer();
      setSlashCommandsSnapshot([]);
      slashCommandsInFlightRef.current = false;
      slashCommandsAttemptRef.current = 0;
      return undefined;
    }

    loadSlashCommands({ resetAttempts: true });

    return () => {
      clearSlashCommandsRetryTimer();
      slashCommandsInFlightRef.current = false;
      slashCommandsRequestIdRef.current += 1;
    };
  }, [clients?.memmyAgent, clearSlashCommandsRetryTimer, loadSlashCommands, setSlashCommandsSnapshot]);

  useEffect(() => {
    if (!clients?.memmyAgent || initialFocusedChatLoadedRef.current) {
      return;
    }

    initialFocusedChatLoadedRef.current = true;
    if (state.agent.blankDraftActive) {
      clearFocusedAgentTarget(
        typeof window === "undefined" ? undefined : window.sessionStorage,
        typeof window === "undefined" ? undefined : window.location,
        typeof window === "undefined" ? undefined : window.history
      );
      return;
    }

    const focusedChatId = readFocusedAgentChatId();
    if (focusedChatId) {
      loadAgentThread(clients.memmyAgent, dispatch, focusedChatId, undefined, {
        taskStateCoordinator,
        tolerateMissingThread: true,
        taskState: state.agent
      });
    }
  }, [clients, dispatch, state.agent.blankDraftActive, taskStateCoordinator]);

  useEffect(() => {
    if (!clients?.memmyAgent
      || !connection
      || state.agent.connectionStatus !== "connected"
      || state.agent.recoveringGeneration !== null) {
      return;
    }

    const memmyAgent = clients.memmyAgent;
    const storage = typeof window === "undefined" ? undefined : window.sessionStorage;
    const pendingLaunch = consumePendingFirstEncounterTaskLaunch(storage);
    if (!pendingLaunch) {
      return;
    }

    // Onboarding first report: open seeded chat history (prefer chatId written at report-done).
    if (pendingLaunch.chatId || pendingLaunch.assistantContent) {
      setIsCreatingChat(true);
      void (async () => {
        const seeded = pendingLaunch.chatId
          ? {
              chat_id: pendingLaunch.chatId,
              session_key: pendingLaunch.sessionKey || memmyAgent.chatIdToSessionKey(pendingLaunch.chatId)
            }
          : await memmyAgent.seedWebuiChat({
              userText: pendingLaunch.prompt,
              billingTurnId: pendingLaunch.billingTurnId,
              assistantText: pendingLaunch.assistantContent!,
              title: t("onboarding.report.title")
            });
        ensureChatSubscription(seeded.chat_id);
        dispatch(agentActions.newChatCreated(seeded.chat_id));
        if (pendingLaunch.showRelayFollowUp !== false) {
          rememberFirstEncounterRelayChatIfArmed(seeded.chat_id);
          writeFirstEncounterRelayChat(storage, seeded.chat_id);
          writeFirstEncounterRelayReadyChat(storage, seeded.chat_id);
          setFirstEncounterRelayChatId(seeded.chat_id);
          setFirstEncounterRelayReadyChatId(seeded.chat_id);
        }
        const requestId = nextAgentHistoryRequestId(seeded.chat_id);
        dispatch(agentActions.historyLoading(seeded.session_key, seeded.chat_id, requestId));
        const thread = await memmyAgent.readWebuiThread(seeded.session_key);
        dispatch(agentActions.historyLoaded(thread, requestId));
        taskStateCoordinator.refreshTaskState({
          expectedChatId: seeded.chat_id,
          reason: "new-chat",
          state: state.agent
        });
        const completedAt = state.bootstrap?.onboarding.completedAt
          ? Date.parse(state.bootstrap.onboarding.completedAt)
          : Number.NaN;
        track(buildOnboardingActivationEvent({
          name: "onboarding_first_task_completed",
          pagePath: "/main",
          scanPermission: state.bootstrap?.onboarding.scanPermission,
          ...(Number.isFinite(completedAt) ? { durationMs: Math.max(0, Date.now() - completedAt) } : {})
        }));
      })().catch((error) => {
        console.warn("open first encounter report chat failed", error);
        writePendingFirstEncounterTaskLaunch(storage, pendingLaunch.prompt, {
          ...(pendingLaunch.assistantContent ? { assistantContent: pendingLaunch.assistantContent } : {}),
          ...(pendingLaunch.chatId ? { chatId: pendingLaunch.chatId } : {}),
          ...(pendingLaunch.sessionKey ? { sessionKey: pendingLaunch.sessionKey } : {}),
          ...(pendingLaunch.showRelayFollowUp === false ? { showRelayFollowUp: false } : {})
        });
      }).finally(() => {
        setIsCreatingChat(false);
      });
      return;
    }

    void submitAgentComposerMessage({
      chatId: null,
      target: pendingLaunch.projectId
        ? { kind: "project", projectId: pendingLaunch.projectId }
        : { kind: "standalone" },
      connection,
      ensureChatSubscription,
      content: pendingLaunch.prompt,
      language,
      pendingAttachments: [],
      uploadAgentMedia: (attachments) => memmyAgent.uploadAgentMedia(attachments),
      dispatch,
      track,
      setCreatingChat: setIsCreatingChat,
      clearComposer: () => undefined,
      chatSelectionEpoch: state.agent.chatSelectionEpoch,
      getChatSelectionEpoch: () => chatSelectionEpochRef.current,
      scopeKey: agentChatScopeKey(null, state.agent.newChatRequestId),
      // A task the system creates on the user's behalf (such as "add Agent support") does not take over the draft share choice and stays local.
      onChatResolved: (chatId) => threadPanel.promoteScope(agentChatScopeKey(null, state.agent.newChatRequestId), chatId),
      onNewChatMessageSent: (chatId) => {
        rememberFirstEncounterRelayChatIfArmed(chatId);
        taskStateCoordinator.refreshTaskState({
          expectedChatId: chatId,
          reason: "new-chat",
          state: state.agent
        });
      }
    }).then((sent) => {
      if (!sent) {
        writePendingFirstEncounterTaskLaunch(storage, pendingLaunch.prompt);
      }
    });
  }, [
    clients,
    connection,
    dispatch,
    ensureChatSubscription,
    language,
    rememberFirstEncounterRelayChatIfArmed,
    state.agent,
    state.bootstrap?.onboarding.completedAt,
    state.bootstrap?.onboarding.scanPermission,
    t,
    taskStateCoordinator,
    track
  ]);

  useEffect(() => {
    if (lastChatScopeKeyRef.current === null) {
      lastChatScopeKeyRef.current = chatScopeKey;
      return;
    }
    if (lastChatScopeKeyRef.current === chatScopeKey) {
      return;
    }
    lastChatScopeKeyRef.current = chatScopeKey;
    resetTransientConversationUi();
  }, [chatScopeKey]);

  useEffect(() => {
    if (state.agent.newChatRequestId <= lastNewChatRequestRef.current) {
      return;
    }

    lastNewChatRequestRef.current = state.agent.newChatRequestId;
    resetNewChatLocalUi();
  }, [state.agent.newChatRequestId]);

  useEffect(() => {
    if (!state.agent.currentChatId) {
      pendingStatusChatRef.current = null;
      pendingLastCompactionChatRef.current = null;
      pendingHistoryDagChatRef.current = null;
      lastCompactionRequestIdRef.current += 1;
      setStatusPanel({ open: false });
      setLastCompactionPanel({ open: false });
      setHistoryDagPanel({ open: false });
    }
  }, [state.agent.currentChatId]);

  useEffect(() => {
    if (!connection) {
      return;
    }

    return connection.onStatusResult((chatId, content) => {
      const prefetch = statusPrefetchRef.current?.chatId === chatId ? statusPrefetchRef.current : null;
      if (prefetch) statusPrefetchRef.current = null;
      const usage = chatId === state.agent.currentChatId ? parseAgentContextUsage(content) : null;
      if (usage) {
        const messageCount = prefetch?.messageCount ?? messageCountRef.current;
        setContextUsageByChat((current) => ({ ...current, [chatId]: { usage, messageCount } }));
      }
      if (!shouldAcceptAgentStatusResult({
        pendingStatusChatId: pendingStatusChatRef.current,
        subscribedChatId: state.agent.currentChatId,
        resultChatId: chatId
      })) {
        return;
      }
      pendingStatusChatRef.current = null;
      setStatusPanel({ open: true, loading: false, content, error: null });
    });
  }, [connection, state.agent.currentChatId]);

  // Reads the usage once the slash menu opens, so its context usage entry can show a percentage. It is
  // read again only after the conversation changes, and not while a reply is streaming.
  const slashMenuRequested = !slashMenuDismissed && composerCaret === composerSelectionEnd
    && slashQueryMatch(composerInput, composerCaret) != null;
  useEffect(() => {
    const chatId = state.agent.currentChatId;
    if (!slashMenuRequested || !chatId || !connection || isCurrentAgentRunning) return;
    if (state.agent.connectionStatus !== "connected" || state.agent.recoveringGeneration !== null) return;
    const messageCount = state.agent.messages.length;
    if (contextUsageByChat[chatId]?.messageCount === messageCount) return;
    const inFlight = statusPrefetchRef.current;
    if (inFlight?.chatId === chatId && inFlight.messageCount === messageCount) return;
    statusPrefetchRef.current = { chatId, messageCount };
    connection.status(chatId);
  }, [
    slashMenuRequested,
    state.agent.currentChatId,
    state.agent.messages.length,
    state.agent.connectionStatus,
    state.agent.recoveringGeneration,
    connection,
    isCurrentAgentRunning,
    contextUsageByChat
  ]);

  useEffect(() => {
    if (!connection) {
      return;
    }

    return connection.onHistoryDagResult((chatId, content, payload) => {
      if (pendingHistoryDagChatRef.current && pendingHistoryDagChatRef.current !== chatId) {
        return;
      }
      if (state.agent.currentChatId && state.agent.currentChatId !== chatId) {
        return;
      }
      pendingHistoryDagChatRef.current = null;
      setHistoryDagPanel({ open: true, loading: false, content, error: null, payload });
    });
  }, [connection, state.agent.currentChatId]);

  useEffect(() => {
    for (const chatId of Array.from(stopRequestLocksRef.current)) {
      if (!state.agent.stopInFlightByChatId[chatId]) {
        stopRequestLocksRef.current.delete(chatId);
      }
    }
  }, [state.agent.stopInFlightByChatId]);

  // Stop self-healing: if the runtime's stop confirmation (stop_result /
  // turn_end) never arrives — socket died mid-interrupt, gateway crashed —
  // release the in-flight lock after a grace period so the composer never
  // stays permanently unsendable.
  useEffect(() => {
    const pendingChatIds = Object.keys(state.agent.stopInFlightByChatId).filter(
      (chatId) => state.agent.stopInFlightByChatId[chatId]
    );
    if (!pendingChatIds.length) {
      return;
    }
    const timeoutId = window.setTimeout(() => {
      for (const chatId of pendingChatIds) {
        dispatch(agentActions.stopUnconfirmed(chatId));
      }
    }, STOP_CONFIRMATION_GRACE_MS);
    return () => window.clearTimeout(timeoutId);
  }, [dispatch, state.agent.stopInFlightByChatId]);

  // NOTE: deliberately NO auto-focus on running->idle transitions. A global
  // state-driven focus() steals the keyboard from whatever the user is doing
  // (any other input field, mid-IME composition) whenever the running flag
  // flips — and stale session snapshots can flip it repeatedly. Focus must
  // only ever move on the user's own click/keys.

  useEffect(() => {
    if (state.agent.isRestarting && state.agent.currentChatId && state.agent.restartStartedAt != null) {
      writeStoredAgentRestartState({
        chatId: state.agent.currentChatId,
        startedAt: state.agent.restartStartedAt,
        sawDisconnect: state.agent.restartSawDisconnect
      });
      return;
    }
    if (!state.agent.isRestarting && (state.agent.restartCompletedAt != null || state.agent.restartError)) {
      clearStoredAgentRestartState();
    }
  }, [
    state.agent.currentChatId,
    state.agent.isRestarting,
    state.agent.restartCompletedAt,
    state.agent.restartError,
    state.agent.restartSawDisconnect,
    state.agent.restartStartedAt
  ]);

  const stopSlashCommand: SlashCommandPaletteItem = {
    command: "/stop",
    title: t("home.command.stopTitle"),
    description: t("home.command.stopDescription"),
    icon: "square",
    argHint: "",
    synthetic: true
  };
  const projectSlashCommand: SlashCommandPaletteItem = {
    command: "/project",
    title: t("home.command.projectTitle"),
    description: t("home.command.projectDescription"),
    icon: "workflow",
    argHint: "",
    synthetic: true
  };
  const toolsSlashCommand: SlashCommandPaletteItem = {
    command: "/tools",
    title: t("home.command.toolsTitle"),
    description: t("home.command.toolsDescription"),
    icon: "workflow",
    argHint: "",
    synthetic: true
  };
  const activeSlashQuery = slashMenuDismissed || composerCaret !== composerSelectionEnd
    ? null : slashQueryMatch(composerInput, composerCaret);
  const slashQuery = activeSlashQuery?.query ?? null;
  const currentContextUsage = state.agent.currentChatId ? contextUsageByChat[state.agent.currentChatId]?.usage ?? null : null;
  const localizedSlashCommands = localizeSlashCommands(slashCommands, language, t)
    // Context usage belongs to an open conversation; a blank composer has none to show.
    .filter((command) => command.command !== "/status" || Boolean(state.agent.currentChatId))
    .map((command) => command.command === "/status" ? contextUsageSlashCommand(command, currentContextUsage, t) : command);
  const slashCommandsWithLocal = composeSlashCommands(
    features.commandItems,
    [...(state.agent.currentChatId ? [] : [projectSlashCommand]), toolsSlashCommand, ...localizedSlashCommands],
    features.commandSkillIds
  );
  // Rebuilt only when a name or icon changes, so sent messages are not redrawn on every keystroke.
  const commandTokenSignature = commandTokenCatalogSignature(slashCommandsWithLocal);
  const commandTokenCatalog = useMemo(() => buildCommandTokenCatalog(slashCommandsWithLocal), [commandTokenSignature]);
  // A sent skill keeps its name after the live command list or plugin changes.
  const sentMessageTokenCatalog = useMemo(() => buildSentMessageTokenCatalog(slashCommandsWithLocal, t), [commandTokenSignature, language]);
  // A chosen skill or plugin command reads as its icon and name at the start of the text.
  const composerLeading = selectedComposerCommand ? null : leadingCommandToken(composerInput, commandTokenCatalog);
  const composerLeadingToken: ComposerLeadingToken | null = composerLeading
    ? { prefix: composerLeading.prefix, label: composerLeading.info.title, icon: composerLeading.info.icon }
    : null;
  useLayoutEffect(() => {
    const request = requestedComposerCaretRef.current;
    const field = inputRef.current;
    if (!request || request.value !== composerInput || !field) return;
    requestedComposerCaretRef.current = null;
    const caret = composerDisplayOffsetFromDraft(composerInput, request.caret, composerLeadingToken, commandTokenCatalog.byCommand);
    field.focus();
    field.setSelectionRange(caret, caret);
  }, [composerInput, composerLeadingToken, commandTokenCatalog]);
  const composerPlaceholder = assistTarget
    ? t("home.assist.placeholder", { name: assistTarget.name })
    : selectedComposerCommand ? t("home.goal.input")
    : composerLeadingToken ? undefined : t("home.input");
  const visibleSlashCommands = buildVisibleSlashCommands(slashCommandsWithLocal, state.agent.isSending, stopSlashCommand, slashQuery ?? "");
  const modeVisibleSlashCommands = selectedComposerCommand
    ? filterGoalModeSlashCommands(visibleSlashCommands, Boolean(state.agent.currentChatId))
    : visibleSlashCommands;
  const filteredSlashCommands = slashQuery == null ? [] : filterSlashCommands(modeVisibleSlashCommands, slashQuery, recentSlashCommands, t);
  const slashMenuOpen = filteredSlashCommands.length > 0;
  const displayConnectionStatus = state.agent.recoveryKind === "initial"
    ? "connecting"
    : state.agent.recoveryKind === "reconnect"
      ? "reconnecting"
      : state.agent.connectionStatus;
  const statusText = agentStatusText(displayConnectionStatus, state.agent.modelName, t, {
    startupIssue: gatewayStartupIssue ?? clients?.runtimeConfig.agentGateway?.startupIssue,
    hasConnected: state.agent.hasConnectedSinceStartup
  });
  const operationErrorNotice = state.agent.operationErrorNotice;
  const visibleOperationError = operationErrorNotice
    && (operationErrorNotice.scopeKey
      ? operationErrorNotice.scopeKey === chatScopeKey
      : !operationErrorNotice.chatId || operationErrorNotice.chatId === state.agent.currentChatId)
    ? operationErrorNotice
    : null;
  const agentError = agentErrorText(visibleOperationError?.message ?? null, t);
  const isAccountMode = state.bootstrap?.app.userMode === "account";
  const sanitizePlatformApiErrors = isAccountMode;
  const hasBlockedPendingMedia = pendingAttachments.some((item) => item.status !== "ready");
  const hasComposerPayload = Boolean(input.trim() || pendingAttachments.some((item) => item.status === "ready"));
  const hasComposerIntent = Boolean(input.trim() || pendingAttachments.length || pendingMentions.length || selectedComposerCommand);
  const pausedTurn = state.agent.currentChatId && !isCurrentAgentRunning
    ? state.agent.pausedTurnByChatId[state.agent.currentChatId] : undefined;
  const stopInFlight = state.agent.currentChatId ? Boolean(state.agent.stopInFlightByChatId[state.agent.currentChatId]) : false;
  const composerSendDisabled = !hasComposerPayload
    || hasBlockedPendingMedia
    || !connection
    || isCreatingChat
    || messageSendInFlight
    || currentSessionProjectBlocked
    || draftProjectBlocked
    || state.agent.connectionStatus !== "connected"
    || state.agent.recoveringGeneration !== null;
  const recommendationSendDisabled = !connection
    || isCreatingChat
    || messageSendInFlight
    || currentSessionProjectBlocked
    || draftProjectBlocked
    || state.agent.connectionStatus !== "connected"
    || state.agent.recoveringGeneration !== null;
  const composerStopDisabled = stopInFlight || Boolean(isCurrentGoalActive && goalMutationPending);
  const composerPrimaryAction = agentComposerPrimaryAction({
    isRunning: isCurrentAgentRunning,
    isGoalActive: isCurrentGoalActive,
    hasIntent: hasComposerIntent,
    canContinue: Boolean(pausedTurn)
  });
  const composerSubmitDisabled = composerPrimaryAction === "stop" ? composerStopDisabled
    : composerPrimaryAction === "continue" ? recommendationSendDisabled || stopInFlight : composerSendDisabled;

  useEffect(() => {
    // A new query or a shorter list drops the highlight instead of guessing an entry.
    setSelectedCommandIndex(NO_SELECTED_COMMAND);
  }, [slashQuery, filteredSlashCommands.length]);

  useEffect(() => {
    composerDraftsRef.current = composerDrafts;
  }, [composerDrafts]);

  useEffect(() => {
    if (
      !state.agent.currentChatId
      && draftTarget.kind === "project"
      && state.agent.projectRegistryState === "ready"
      && !selectedDraftProject
    ) {
      dispatch(agentActions.draftTargetUpdated(chatScopeKey, { kind: "standalone" }));
    }
  }, [
    chatScopeKey,
    dispatch,
    draftTarget,
    selectedDraftProject,
    state.agent.currentChatId,
    state.agent.projectRegistryState
  ]);

  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachmentsByScope;
  }, [pendingAttachmentsByScope]);

  // Layout effect (not a regular effect) so the scroll adjustment commits
  // synchronously in the same browser frame as the new message content —
  // this closes the race where fast-streaming tokens grow scrollHeight while
  // a deferred native "scroll" event from our own assignment is still in
  // flight, which could otherwise be misread as the user scrolling away.
  // Also re-pin when the first-encounter relay card mounts after turn_end:
  // messages stop changing before `afterMessageContent` appears, so omitting
  // that dependency leaves "Switch AI and keep going" below the fold.
  useLayoutEffect(() => {
    if (shouldAutoScrollAgentConversationRef.current) {
      scrollAgentConversationToBottom();
    }
  }, [chatScopeKey, firstEncounterRelayAnchorMessageId, state.agent.messages]);

  useLayoutEffect(() => {
    const panel = conversationPanelRef.current;
    const composer = composerOverlayRef.current;
    if (!panel || !composer) return;
    let frameId: number | null = null;
    let measuredHeight = -1;
    const measure = () => {
      const nextHeight = updateAgentComposerOverlayHeight(panel, composer, measuredHeight);
      if (nextHeight === measuredHeight) return;
      measuredHeight = nextHeight;
      if (!shouldAutoScrollAgentConversationRef.current) return;
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        scrollAgentConversationToBottom();
      });
    };

    measure();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(composer);
      return () => {
        observer.disconnect();
        if (frameId !== null) window.cancelAnimationFrame(frameId);
      };
    }

    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("resize", measure);
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [chatScopeKey, hasActiveConversation]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver !== "undefined") return;
    const panel = conversationPanelRef.current;
    const composer = composerOverlayRef.current;
    if (!panel || !composer) return;
    updateAgentComposerOverlayHeight(panel, composer);
    if (!shouldAutoScrollAgentConversationRef.current) return;
    const frameId = window.requestAnimationFrame(scrollAgentConversationToBottom);
    return () => window.cancelAnimationFrame(frameId);
  }, [
    agentError,
    chatScopeKey,
    composerInput,
    currentGoal,
    currentQueuedMessages.length,
    currentSessionProjectBlocked,
    hasActiveConversation,
    pendingAttachments.length
  ]);

  function scrollAgentConversationToBottom() {
    const element = scrollRef.current;
    if (!element) {
      return;
    }
    isProgrammaticAgentScrollRef.current = true;
    element.scrollTop = element.scrollHeight;
    // A single requestAnimationFrame is not always enough: browsers can
    // dispatch the "scroll" event for a programmatic scrollTop assignment on
    // a later frame than the one that follows immediately. A short timeout
    // gives that event room to arrive and be safely ignored below.
    window.setTimeout(() => {
      isProgrammaticAgentScrollRef.current = false;
    }, 120);
  }

  /** Marks that the user just took over scrolling via wheel/touch; only scroll events within a short window may turn off auto-scroll. */
  function markAgentConversationUserScrollIntent() {
    userScrollIntentUntilRef.current = Date.now() + AGENT_CONVERSATION_USER_SCROLL_INTENT_MS;
  }

  function resumeAgentConversationAutoScroll() {
    shouldAutoScrollAgentConversationRef.current = true;
    setShowScrollToBottomFab(false);
    scrollAgentConversationToBottom();
  }

  /**
   * Sending for guide step two: creates an assist request directly, without going through the user's Agent and without composing an executor hint.
   *
   * It takes the same path as "try again" on the card (see `collab-demo-ask`); the sentence in the composer is the request content.
   * On success the sentence is cleared from the composer; on failure it stays so the person can press send again.
   */
  async function sendDemoGuideAsk() {
    if (!collabClient) {
      dispatchDemoGuide({ type: "fail", reason: t("collab.demo.failed.request") });
      return;
    }
    const sent = await startDemoGuideAsk({
      client: collabClient,
      sentence: demoAssistSentence,
      failureReason: t("collab.demo.failed.request")
    });
    if (sent) clearDraftIfUntouched(demoAssistSentence);
  }

  /**
   * Sends one round of a live Agent conversation.
   */
  async function sendMessage(suggestedPrompt?: string) {
    const fromRecommendation = suggestedPrompt !== undefined;
    const messageInput = suggestedPrompt ?? input;
    if (fromRecommendation && recommendationSendDisabled) return;
    // Guide step two: this sentence is no longer handed to the Agent, the guide sends an assist request to the demo member directly.
    if (!fromRecommendation && demoGuide.status === "active" && demoGuide.phase === "ask-compose") {
      await sendDemoGuideAsk();
      return;
    }
    if (!fromRecommendation && runExactLocalSlashCommand(input)) {
      return;
    }
    if (resolvedConversationModel.unavailable) {
      dispatch(agentActions.operationFailed("chat", createAgentOperationError({
        source: "send",
        message: "home.modelSelector.unavailable",
        ...(state.agent.currentChatId ? { chatId: state.agent.currentChatId } : { scopeKey: chatScopeKey })
      })));
      return;
    }
    if (creditsPreview && resolvedConversationModel.candidate?.source === "platform"
      && isAccountTokenQuotaExhausted(state.bootstrap)) {
      requestCreditsExhaustedPrompt();
      return;
    }
    const sendScopeKey = chatScopeKey;
    if (messageSendLocksRef.current.has(sendScopeKey)) return;
    const clientRequestId = crypto.randomUUID();
    if (!fromRecommendation && composerPrimaryAction === "continue") {
      const chatId = state.agent.currentChatId;
      const generation = connection?.getReadyGeneration();
      if (composerSubmitDisabled || !chatId || !pausedTurn || !connection || generation == null) return;
      messageSendLocksRef.current.add(sendScopeKey);
      dispatch(agentActions.messageSendLockUpdated(sendScopeKey, clientRequestId));
      try {
        resumeAgentConversationAutoScroll();
        await connection.submitMessage({
          chatId, clientRequestId, language, content: "", continueTurnId: pausedTurn.turnId,
        }, generation);
      } catch (error) {
        dispatch(agentActions.operationFailed("chat", createAgentOperationError({
          source: "send", chatId,
          message: error instanceof MemmyAgentMessageRejectedError && error.reason === "turn_not_continuable"
            ? "home.agent.continueUnavailable" : readableError(error),
        })));
      } finally {
        messageSendLocksRef.current.delete(sendScopeKey);
        dispatch(agentActions.messageSendLockUpdated(sendScopeKey, null));
      }
      return;
    }
    const submittedDraft = messageInput;
    const submittedAttachments = fromRecommendation ? [] : [...pendingAttachments];
    const submittedCommand = fromRecommendation ? null : selectedComposerCommand;
    const submittedMentions = fromRecommendation ? [] : [...pendingMentions];
    // A conversation feature may rewrite what the agent receives; references are added on top of that.
    const routedPrompt = features.agentPrompt(messageInput) ?? messageInput;
    const agentPrompt = buildSkillSlashPrompt(routedPrompt, slashCommandsWithLocal)
      ?? (routedPrompt === messageInput ? null : routedPrompt);
    const promptedInput = agentPrompt ?? messageInput;
    // The agent needs the file paths; the bubble shows only what the person wrote.
    const contentWithReferences = submittedMentions.length
      ? `${submittedMentions.map((item) => item.reference).join("\n\n")}\n\n${promptedInput}`
      : promptedInput;
    // Coming in from an avatar on the assist page carries an assist target: "whom to ask, in which project" is appended as an executor hint,
    // so the Agent can send the request straight away without asking back; the bubble only shows what the person wrote (same as the guide).
    const assistHint = assistTarget
      ? t("home.assist.hint", { name: assistTarget.name, project: assistTarget.projectName })
      : null;
    const contentWithAssist = assistHint ? `${contentWithReferences}\n\n${assistHint}` : contentWithReferences;
    messageSendLocksRef.current.add(sendScopeKey);
    dispatch(agentActions.messageSendLockUpdated(sendScopeKey, clientRequestId));
    // A new task only gets its id once the session exists: clear the previous one before sending and let `onChatResolved` fill it.
    // Step two is not sent here (it creates no task and does not use the Agent), so only step one counts.
    if (demoGuide.status === "active" && demoGuide.phase === "compose") demoTaskChatIdRef.current = null;
    dispatch(agentActions.modelSelectionRequestStarted(
      sendScopeKey,
      state.agent.currentChatId,
      clientRequestId,
      resolvedConversationModel.candidateId
    ));
    const target: WebuiSessionTarget | null = state.agent.currentChatId ? null : draftTarget;
    let draftShare: ReturnType<typeof shareDraftTask> = null;
    try {
      const submitted = await submitAgentComposerMessage({
        chatId: state.agent.currentChatId,
        target,
        clientRequestId,
        connection,
        ensureChatSubscription,
        content: contentWithAssist,
        // With references, a command or a rewritten prompt the wire text differs from what was typed;
        // show the typed part.
        displayContent: (agentPrompt || submittedCommand || submittedMentions.length || assistHint) ? messageInput : undefined,
        language,
        pendingAttachments: submittedAttachments,
        uploadAgentMedia: (attachments) => clients!.memmyAgent.uploadAgentMedia(attachments),
        dispatch,
        track,
        setCreatingChat: setIsCreatingChat,
        setComposerMediaError: (message) => setComposerMediaErrorForScope(sendScopeKey, message),
        clearComposer: () => { if (!fromRecommendation) stageComposerForSend(sendScopeKey); },
        restoreComposer: () => {
          if (!fromRecommendation) restoreComposerAfterFailedSend(
            sendScopeKey,
            submittedDraft,
            submittedAttachments,
            submittedCommand,
            submittedMentions
          );
        },
        settleComposer: () => { if (!fromRecommendation) settleComposerAfterSend(sendScopeKey, submittedAttachments); },
        chatSelectionEpoch: state.agent.chatSelectionEpoch,
        getChatSelectionEpoch: () => chatSelectionEpochRef.current,
        scopeKey: sendScopeKey,
        modelPreset: resolvedConversationModel.candidateId ?? undefined,
        ...thinkingPayloadForSend(
          modelWorkspace,
          resolvedConversationModel.candidate,
          state.agent.thinkingStateByScope[modelSelectionScopeKey]
        ),
        onChatResolved: (chatId) => {
          threadPanel.promoteScope(sendScopeKey, chatId);
          // Guide step one: record this task, the request and result of step two hang on it.
          if (demoGuide.status === "active" && demoGuide.phase === "compose") demoTaskChatIdRef.current = chatId;
          dispatch(agentActions.modelSelectionRequestStarted(
            sendScopeKey,
            chatId,
            clientRequestId,
            resolvedConversationModel.candidateId
          ));
          // A task created in an already shared project is shared with members by default, and one whose draft turned it off is not: the local record is written as soon as the session exists and counts from then on.
          // Even if the send that follows fails, only an empty task was shared and other tasks are unaffected.
          draftShare = shareDraftTask(sendScopeKey, chatId);
        },
        onNewChatMessageSent: clients?.memmyAgent
          ? (chatId) => {
            rememberFirstEncounterRelayChatIfArmed(chatId);
            if (collabClient && draftShare) {
              const { projectId, sharing } = draftShare;
              // Acceptance follows the first message write. If sharing was saved before that file existed,
              // sync this project's own tasks now instead of waiting for the board or the periodic scan.
              void sharing.then((state) => {
                if (state?.shared && !state.synced && state.started === 0) {
                  return collabClient.syncSessions({ tasksOnly: true, projectId });
                }
              }).catch(() => undefined);
            }
            taskStateCoordinator.refreshTaskState({
              expectedChatId: chatId,
              reason: "new-chat",
              state: state.agent
            });
          }
          : undefined
      });
      if (!submitted) {
        dispatch(agentActions.modelSelectionRequestCancelled(clientRequestId));
      } else {
        // The guide is waiting for this: it enters "the Agent is reading..." only once the send goes out.
        dispatchDemoGuide({ type: "composer-sent", sourceTask: demoTaskChatIdRef.current ?? state.agent.currentChatId ?? null });
      }
    } catch (error) {
      dispatch(agentActions.modelSelectionRequestCancelled(clientRequestId));
      throw error;
    } finally {
      messageSendLocksRef.current.delete(sendScopeKey);
      dispatch(agentActions.messageSendLockUpdated(sendScopeKey, null));
    }
  }

  async function removeQueuedMessage(clientRequestId: string): Promise<boolean> {
    const chatId = state.agent.currentChatId;
    const generation = connection?.getReadyGeneration() ?? null;
    if (!chatId || !connection || generation === null || queueRemoveLocksRef.current.has(clientRequestId)) {
      return false;
    }
    queueRemoveLocksRef.current.add(clientRequestId);
    dispatch(agentActions.queueItemRemoveStarted(chatId, clientRequestId));
    try {
      await connection.removeQueuedMessage(chatId, clientRequestId, generation);
      return true;
    } catch {
      dispatch(agentActions.queueItemRemoveFailed(
        chatId,
        clientRequestId,
        createAgentOperationError({
          source: "queue",
          message: "home.queue.removeFailed",
          chatId
        })
      ));
      return false;
    } finally {
      queueRemoveLocksRef.current.delete(clientRequestId);
    }
  }

  async function editQueuedMessage(clientRequestId: string) {
    const chatId = state.agent.currentChatId;
    const item = chatId
      ? state.agent.queuedMessagesByChatId[chatId]?.find(
          (candidate) => candidate.clientRequestId === clientRequestId
        ) ?? null
      : null;
    const decision = queuedComposerEditDecision({
      item,
      composerDraft: composerDraftsRef.current[chatScopeKey] ?? "",
      pendingAttachmentCount: (pendingAttachmentsRef.current[chatScopeKey] ?? []).length
    });
    if (decision === "ignore" || !item || !chatId) return;
    if (decision === "blocked") {
      dispatch(agentActions.operationFailed("chat", createAgentOperationError({
        source: "queue",
        message: "home.queue.editBlocked",
        chatId
      })));
      return;
    }
    const removed = await removeQueuedMessage(clientRequestId);
    if (!removed) return;
    setCurrentComposerDraft(item.content);
    setCurrentPendingAttachments(item.media.map((media, index) => queuedMediaToPendingAttachment(media, clientRequestId, index)));
    inputRef.current?.focus();
  }

  async function steerQueuedMessage(clientRequestId: string) {
    const chatId = state.agent.currentChatId;
    const generation = connection?.getReadyGeneration() ?? null;
    const turnId = chatId ? state.agent.activeTurnIdByChatId[chatId] ?? null : null;
    const source = chatId ? state.agent.activeTurnSourceByChatId[chatId] ?? null : null;
    const item = chatId
      ? state.agent.queuedMessagesByChatId[chatId]?.find(
          (candidate) => candidate.clientRequestId === clientRequestId
        )
      : null;
    if (
      !chatId
      || !connection
      || generation === null
      || !turnId
      || !isSteerableCurrentTurn(source, Boolean(isCurrentGoalActive))
      || item?.source.kind !== "gui"
      || item.queueSurface !== "chat_composer"
      || item.content.trimStart().startsWith("/")
      || item.status !== "queued"
      || queueSteerLocksRef.current.has(chatId)
    ) return;
    const releasePluginInputs = features.capturePendingInputRelease(turnId);
    const nativeQuestion = pendingNativeCard;
    let steeringAccepted = false;
    queueSteerLocksRef.current.add(chatId);
    dispatch(agentActions.queueItemSteerStarted(chatId, clientRequestId));
    try {
      const result = await connection.steerQueuedMessage(
        chatId,
        clientRequestId,
        turnId,
        generation
      );
      if (result.outcome === "steered") {
        steeringAccepted = true;
        await releasePluginInputs();
        if (nativeQuestion && !await answerQuestion(nativeQuestion, {
          requestId: nativeQuestion.requestId, cancelled: true, answers: []
        })) throw new Error("Could not release the pending question");
      } else {
        if (result.outcome === "already_dequeued") {
          dispatch(agentActions.queueItemSteerReset(chatId, clientRequestId));
        } else {
          dispatch(agentActions.queueItemSteerFailed(
            chatId,
            clientRequestId,
            createAgentOperationError({
              source: "queue",
              message: "home.queue.steerUnavailable",
              chatId
            })
          ));
        }
        const readyGeneration = connection.getReadyGeneration();
        if (readyGeneration !== null) {
          connection.requestQueueSnapshot(chatId, readyGeneration);
        }
      }
    } catch {
      dispatch(agentActions.queueItemSteerFailed(
        chatId,
        clientRequestId,
        createAgentOperationError({
          source: "queue",
          message: steeringAccepted ? "home.queue.questionReleaseFailed" : "home.queue.steerFailed",
          chatId
        })
      ));
      const readyGeneration = connection.getReadyGeneration();
      if (readyGeneration !== null) {
        connection.requestQueueSnapshot(chatId, readyGeneration);
      }
    } finally {
      queueSteerLocksRef.current.delete(chatId);
    }
  }

  function selectDraftTarget(target: WebuiSessionTarget) {
    if (state.agent.currentChatId || messageSendInFlight) return;
    dispatch(agentActions.draftTargetUpdated(chatScopeKey, target));
    setProjectPickerOpen(false);
  }

  function runExactLocalSlashCommand(command: string): boolean {
    if (!pendingAttachments.length && features.runCommand(command)) { setCurrentComposerDraft(""); return true; }
    const normalized = command.trim().toLowerCase();
    if (normalized === "/new" || normalized === "/model") {
      // Typed in full and sent, these do what picking them from the menu does.
      const entry = slashCommandsWithLocal.find((item) => item.command === normalized);
      if (entry) {
        selectSlashCommand(entry);
        return true;
      }
    }
    if (pendingAttachments.length > 0) return false;
    if (normalized === "/last-compaction") {
      setCurrentComposerDraft("");
      requestLastCompactionPanel();
      inputRef.current?.focus();
      return true;
    }
    if (normalized === "/history-dag") {
      setCurrentComposerDraft("");
      requestHistoryDagPanel();
      inputRef.current?.focus();
      return true;
    }
    if (normalized === "/status") {
      rememberSlashCommand("/status");
      setCurrentComposerDraft("");
      requestStatusPanel();
      inputRef.current?.focus();
      return true;
    }
    return false;
  }

  /**
   * Stops the current Agent turn.
   */
  function stopCurrentTurn() {
    const goal = state.agent.goalState;
    const chatId = state.agent.currentChatId;
    if (chatId && goal?.goal_id && goal.status === "active") {
      void controlGoal({ chatId, goalId: goal.goal_id, action: "pause" });
      return;
    }
    requestAgentStop({
      chatId,
      connection,
      stopInFlightByChatId: state.agent.stopInFlightByChatId,
      stopRequestLocks: stopRequestLocksRef.current,
      dispatch,
      track
    });
  }
  // When the guide decides elsewhere (across components) that this step is skipped, this turn must stop: the color and the reset both go through the path above, with no second copy.
  stopTurnForDemoRef.current = stopCurrentTurn;

  async function controlGoal(request: AgentGoalControlRequest): Promise<void> {
    if (goalMutationLocksRef.current.has(request.chatId)) return;
    const expectedGeneration = connection?.getReadyGeneration() ?? null;
    if (!connection || expectedGeneration === null) {
      dispatch(agentActions.operationFailed("chat", createAgentOperationError({
        source: "gateway-command",
        message: "network_unavailable",
        chatId: request.chatId
      })));
      return;
    }

    const requestId = crypto.randomUUID();
    goalMutationLocksRef.current.add(request.chatId);
    dispatch(agentActions.goalMutationStarted({
      chatId: request.chatId,
      requestId,
      goalId: request.goalId,
      action: request.action
    }));
    ensureChatSubscription?.(request.chatId);
    try {
      await connection.controlGoal({
        chatId: request.chatId,
        goalId: request.goalId,
        action: request.action,
        requestId,
        ...(request.objective === undefined ? {} : { objective: request.objective })
      }, expectedGeneration);
    } catch (error) {
      dispatch(agentActions.operationFailed("chat", createAgentOperationError({
        source: "gateway-command",
        message: error instanceof MemmyAgentGoalControlError && error.unknownResult
          ? "home.goal.controlUnknown"
          : error instanceof MemmyAgentGoalControlError
            ? error.code
            : readableError(error),
        chatId: request.chatId
      })));
    } finally {
      goalMutationLocksRef.current.delete(request.chatId);
      dispatch(agentActions.goalMutationSettled(request.chatId, requestId));
    }
  }

  /**
   * Updates the input draft for the given session scope.
   *
   * @param scopeKey The session or new-draft scope.
   * @param value The latest input content, or an updater function based on the previous value.
   */
  function setComposerDraftForScope(scopeKey: string, value: SetStateAction<string>, source: "voice" | "manual" | "replace" = "replace") {
    const currentValue = composerDraftsRef.current[scopeKey] ?? "";
    const nextValue = typeof value === "function" ? value(currentValue) : value;
    const capture = voiceInputRef.current;
    if (capture?.scopeKey === scopeKey && source !== "voice") {
      if (nextValue !== currentValue && (source === "replace" || !nextValue)) {
        voiceInputRef.current = null;
        cancelVoiceInput();
      } else if (source === "manual") {
        capture.range = trackVoiceTranscriptEdit(currentValue, nextValue, capture.range);
      }
    }
    const nextDrafts = updateComposerDraftForScope(composerDraftsRef.current, scopeKey, nextValue);
    if (nextDrafts === composerDraftsRef.current) {
      return;
    }
    composerDraftsRef.current = nextDrafts;
    dispatch(agentActions.composerDraftUpdated(scopeKey, nextValue));
  }

  /**
   * Updates the input draft for the current session scope.
   *
   * @param value The latest input content, or an updater function based on the previous value.
   */
  function setCurrentComposerDraft(value: SetStateAction<string>) {
    setComposerDraftForScope(chatScopeKey, value);
  }

  function setSelectedComposerCommandForScope(scopeKey: string, command: typeof COMPOSER_GOAL_COMMAND | null) {
    setSelectedComposerCommandsByScope((current) => {
      if (current[scopeKey] === command) return current;
      const next = { ...current };
      if (command) {
        next[scopeKey] = command;
      } else {
        delete next[scopeKey];
      }
      return next;
    });
  }

  function setPendingAttachmentsForScope(scopeKey: string, value: SetStateAction<PendingAttachment[]>) {
    const currentMap = pendingAttachmentsRef.current;
    const currentValue = currentMap[scopeKey] ?? [];
    const nextValue = typeof value === "function" ? value(currentValue) : value;
    if (currentValue === nextValue) {
      return;
    }

    const nextMap = { ...currentMap };
    if (nextValue.length) {
      nextMap[scopeKey] = nextValue;
    } else {
      delete nextMap[scopeKey];
    }
    pendingAttachmentsRef.current = nextMap;
    dispatch(agentActions.composerPendingAttachmentsUpdated(scopeKey, nextValue));
  }

  function setCurrentPendingAttachments(value: SetStateAction<PendingAttachment[]>) {
    setPendingAttachmentsForScope(chatScopeKey, value);
  }

  function setComposerMediaErrorForScope(scopeKey: string, message: string | null) {
    if (!message) {
      return;
    }
    dispatch(agentActions.operationFailed("chat", createAgentOperationError({
      source: "send",
      message,
      scopeKey
    })));
  }

  /**
   * Updates the input box content and resets the slash command selection state.
   *
   * @param value The latest input box content.
   */
  function updateComposerInput(value: string, caret = value.length) {
    setComposerDraftForScope(chatScopeKey, buildComposerCommandDraft(selectedComposerCommand, value), "manual");
    // Typing again reopens the @ menu after an escape.
    setMentionDismissed(false);
    setMentionIndex(0);
    setSlashMenuDismissed(false);
    if (
      slashQueryFromInput(value, caret) != null &&
      clients?.memmyAgent &&
      slashCommandsRef.current.length === 0 &&
      !slashCommandsInFlightRef.current
    ) {
      loadSlashCommands({ resetAttempts: true });
    }
  }

  /** Removes the selected command token while preserving the typed message. */
  function clearSelectedComposerCommand() {
    setSelectedComposerCommandForScope(chatScopeKey, null);
    setCurrentComposerDraft(composerInput);
    setSlashMenuDismissed(true);
    setSelectedCommandIndex(NO_SELECTED_COMMAND);
    inputRef.current?.focus();
  }

  /**
   * Automatically shrinks or expands the input box height.
   *
   * @param element The textarea whose height should be adjusted.
   */
  function resizeComposerInput(element: HTMLTextAreaElement) {
    const scrollTop = element.scrollTop;
    element.style.height = "auto";
    const isSingleLine = isSingleLineComposerInput(element);
    setIsComposerSingleLine(isSingleLine);
    element.style.height = isSingleLine
      ? `${COMPOSER_SINGLE_LINE_HEIGHT_PX}px`
      : `${element.scrollHeight}px`;
    // Resizing a draft must not scroll away from an edit in the middle.
    element.scrollTop = scrollTop;
  }

  useLayoutEffect(() => {
    if (!inputRef.current) {
      return;
    }
    resizeComposerInput(inputRef.current);
  }, [input, hasActiveConversation]);

  /**
   * Entering an empty draft with a project puts the cursor into the composer: the landing panel can be typed into right away.
   * It applies to project drafts only, and other ways of entering /main stay as they are: focus keeps following the person's actions.
   */
  const draftProjectId = draftTarget.kind === "project" ? draftTarget.projectId : null;
  useEffect(() => {
    if (hasActiveConversation || !draftProjectId) return undefined;
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [draftProjectId, hasActiveConversation]);

  /**
   * Resets the input box height after sending, so the next empty input does not inherit the previous height.
   */
  function resetComposerHeight() {
    if (inputRef.current) {
      inputRef.current.style.height = "auto";
    }
    setIsComposerSingleLine(true);
  }

  function stageComposerForSend(scopeKey: string) {
    setSelectedComposerCommandForScope(scopeKey, null);
    setComposerDraftForScope(scopeKey, "");
    dispatch(agentActions.composerMentionsUpdated(scopeKey, []));
    setPendingAttachmentsForScope(scopeKey, []);
    resetTransientConversationUi();
    resetComposerHeight();
  }

  function restoreComposerAfterFailedSend(
    scopeKey: string,
    draft: string,
    attachments: PendingAttachment[],
    command: typeof COMPOSER_GOAL_COMMAND | null,
    mentions: ComposerMention[] = []
  ) {
    const currentDraft = composerDraftsRef.current[scopeKey] ?? "";
    const currentAttachments = pendingAttachmentsRef.current[scopeKey] ?? [];
    const submittedAttachmentIds = new Set(attachments.map((item) => item.id));
    const restoredAttachments = [
      ...attachments,
      ...currentAttachments.filter((item) => !submittedAttachmentIds.has(item.id))
    ];
    if (!currentDraft) {
      setSelectedComposerCommandForScope(scopeKey, command);
    }
    setComposerDraftForScope(scopeKey, currentDraft ? `${draft}\n\n${currentDraft}` : draft);
    setPendingAttachmentsForScope(scopeKey, restoredAttachments);
    if (mentions.length) dispatch(agentActions.composerMentionsUpdated(scopeKey, mentions));
    window.requestAnimationFrame(() => {
      if (scopeKey === chatScopeKey && inputRef.current) {
        resizeComposerInput(inputRef.current);
        inputRef.current.focus();
      }
    });
  }

  function settleComposerAfterSend(scopeKey: string, attachments: PendingAttachment[]) {
    for (const item of attachments) {
      revokePendingAttachment(item);
    }
    if (
      !(scopeKey in composerDraftsRef.current)
      && !(scopeKey in pendingAttachmentsRef.current)
    ) {
      dispatch(agentActions.composerScopeCleared(scopeKey));
    }
  }

  function closeLastCompactionPanel() {
    lastCompactionRequestIdRef.current += 1;
    pendingLastCompactionChatRef.current = null;
    setLastCompactionPanel({ open: false });
  }

  function resetTransientConversationUi() {
    setSlashMenuDismissed(true);
    setSelectedCommandIndex(NO_SELECTED_COMMAND);
    setStatusPanel({ open: false });
    closeLastCompactionPanel();
    setHistoryDagPanel({ open: false });
    pendingStatusChatRef.current = null;
    pendingHistoryDagChatRef.current = null;
    shouldAutoScrollAgentConversationRef.current = true;
    setShowScrollToBottomFab(false);
  }

  function resetNewChatLocalUi() {
    resetTransientConversationUi();
    setSlashMenuDismissed(false);
    setIsCreatingChat(false);
  }

  /**
   * Records the most recently used slash command.
   *
   * @param command The slash command text.
   */
  function rememberSlashCommand(command: string) {
    const nextRecent = updateRecentSlashCommands(command, recentSlashCommands);
    setRecentSlashCommands(nextRecent);
    writeRecentSlashCommands(nextRecent);
  }

  /**
   * Requests and opens the Agent status panel.
   */
  function requestStatusPanel() {
    const chatId = state.agent.currentChatId;
    setSlashMenuDismissed(true);
    closeLastCompactionPanel();
    setHistoryDagPanel({ open: false });
    pendingHistoryDagChatRef.current = null;
    pendingStatusChatRef.current = chatId;
    const requested = requestAgentStatusPanel({
      chatId,
      connection,
      failedMessage: t("home.agent.failed"),
      setStatusPanel
    });
    if (!requested) {
      pendingStatusChatRef.current = null;
    }
  }

  /**
   * Requests and opens the current conversation's latest compaction summary panel.
   */
  function requestLastCompactionPanel() {
    const client = clients?.memmyAgent;
    const chatId = state.agent.currentChatId;
    setSlashMenuDismissed(true);
    setStatusPanel({ open: false });
    setHistoryDagPanel({ open: false });
    pendingStatusChatRef.current = null;
    pendingHistoryDagChatRef.current = null;
    lastCompactionRequestIdRef.current += 1;
    const requestId = lastCompactionRequestIdRef.current;
    pendingLastCompactionChatRef.current = chatId;

    if (!client) {
      pendingLastCompactionChatRef.current = null;
      setLastCompactionPanel({ open: true, loading: false, content: "", error: t("home.lastCompaction.loadFailed") });
      return;
    }
    if (!chatId) {
      pendingLastCompactionChatRef.current = null;
      setLastCompactionPanel({ open: true, loading: false, content: t("home.lastCompaction.noSummary"), error: null });
      return;
    }

    const sessionKey = state.agent.currentSessionKey ?? client.chatIdToSessionKey(chatId);
    setLastCompactionPanel({ open: true, loading: true, content: "", error: null });
    void client.readLastCompaction(sessionKey)
      .then((payload) => {
        if (requestId !== lastCompactionRequestIdRef.current || pendingLastCompactionChatRef.current !== chatId) {
          return;
        }
        pendingLastCompactionChatRef.current = null;
        setLastCompactionPanel({
          open: true,
          loading: false,
          content: payload.available ? payload.text : t("home.lastCompaction.noSummary"),
          error: null
        });
      })
      .catch(() => {
        if (requestId !== lastCompactionRequestIdRef.current || pendingLastCompactionChatRef.current !== chatId) {
          return;
        }
        pendingLastCompactionChatRef.current = null;
        setLastCompactionPanel({ open: true, loading: false, content: "", error: t("home.lastCompaction.loadFailed") });
      });
  }

  /**
   * Requests and opens the current conversation's history DAG panel.
   */
  function requestHistoryDagPanel() {
    const chatId = state.agent.currentChatId;
    setSlashMenuDismissed(true);
    setStatusPanel({ open: false });
    closeLastCompactionPanel();
    pendingStatusChatRef.current = null;
    pendingHistoryDagChatRef.current = chatId;
    if (!chatId || !connection) {
      pendingHistoryDagChatRef.current = null;
      setHistoryDagPanel({ open: true, loading: false, content: "", error: t("home.agent.failed"), payload: null });
      return;
    }
    setHistoryDagPanel({ open: true, loading: true, content: "", error: null, payload: null });
    ensureChatSubscription?.(chatId);
    connection.historyDag(chatId);
  }

  /**
   * Applies the command selected in the slash command palette.
   *
   * @param command The command item the user selected.
   */
  function clearAuxiliarySlashQuery() {
    const match = activeSlashQuery;
    if (!match) return;
    const before = composerInput.slice(0, match.start);
    const remainder = composerInput.slice(match.end);
    const after = (!before || /[ \t]$/u.test(before)) && /^[ \t]/u.test(remainder)
      ? remainder.slice(1) : remainder;
    setComposerDraftAtCaret(`${before}${after}`, before.length);
  }

  function setComposerDraftAtCaret(value: string, caret: number, command = selectedComposerCommand) {
    requestedComposerCaretRef.current = { value, caret };
    setCurrentComposerDraft(buildComposerCommandDraft(command, value));
    setComposerCaret(caret);
    setComposerSelectionEnd(caret);
    setSlashMenuDismissed(true);
  }

  /** Returns to the blank composer for a new conversation, as the sidebar's new task button does. */
  function startNewConversation() {
    setCurrentComposerDraft("");
    setSlashMenuDismissed(true);
    if (threadPanel.tabState.tabs.some((tab) => tab.id === "recording:main")) {
      threadPanel.closeTab("recording:main");
    }
    const createDraft = shouldCreateNewAgentDraft(state.agent);
    const draftScopeKey = agentChatScopeKey(null, createDraft ? state.agent.newChatRequestId + 1 : state.agent.newChatRequestId);
    clearFocusedAgentTarget(
      typeof window === "undefined" ? undefined : window.sessionStorage,
      typeof window === "undefined" ? undefined : window.location,
      typeof window === "undefined" ? undefined : window.history
    );
    if (createDraft) {
      dispatch(agentActions.newChatRequested());
    } else if (!state.agent.blankDraftActive) {
      dispatch(agentActions.blankDraftReopened());
    }
    if (!(draftScopeKey in state.agent.draftTargetsByScope)) {
      dispatch(agentActions.draftTargetUpdated(draftScopeKey, { kind: "standalone" }));
    }
    inputRef.current?.focus();
  }

  function selectSlashCommand(command: SlashCommandPaletteItem) {
    if (command.command === "/stop") {
      if (state.agent.isSending) {
        stopCurrentTurn();
      }
      clearAuxiliarySlashQuery();
      return;
    }

    if (command.command === "/status") {
      rememberSlashCommand(command.command);
      clearAuxiliarySlashQuery();
      requestStatusPanel();
      inputRef.current?.focus();
      return;
    }

    if (command.command === COMPOSER_GOAL_COMMAND) {
      rememberSlashCommand(command.command);
      setSelectedComposerCommandForScope(chatScopeKey, COMPOSER_GOAL_COMMAND);
      const match = activeSlashQuery;
      const value = match
        ? `${composerInput.slice(0, match.start)}${composerInput.slice(match.end)}`
        : composerInput;
      setComposerDraftAtCaret(value, match?.start ?? 0, COMPOSER_GOAL_COMMAND);
      return;
    }

    if (command.command === "/new") {
      rememberSlashCommand(command.command);
      startNewConversation();
      return;
    }

    if (command.command === "/model") {
      rememberSlashCommand(command.command);
      clearAuxiliarySlashQuery();
      setModelMenuSignal((value) => value + 1);
      return;
    }

    if (command.command === "/project") {
      rememberSlashCommand(command.command);
      clearAuxiliarySlashQuery();
      setProjectPickerOpen(true);
      return;
    }

    if (command.command === "/tools") {
      rememberSlashCommand(command.command);
      clearAuxiliarySlashQuery();
      if (typeof window !== "undefined") {
        window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${toolsSectionHash("plugins")}`);
      }
      dispatch(appActions.navigate("/tools"));
      return;
    }

    if (command.group === "plugin" && !command.skillName && activeSlashQuery?.start) {
      rememberSlashCommand(command.command);
      clearAuxiliarySlashQuery();
      features.runCommand(command.command);
      return;
    }

    rememberSlashCommand(command.command);
    // A skill or plugin command waits for the request it should work on; the space turns it into a token.
    // A plugin command that hands its text to the Agent also starts the request with the plugin's own sentence.
    const replacement = command.group === "plugin" && command.skillName
      ? `${command.command}  ${pluginStarterPrompt(command.skillName, command.title, t)}`
      : command.argHint || isCommandTokenEntry(command) ? `${command.command} ` : command.command;
    // The marketplace can leave a bare slash after this same command in an existing draft.
    // Choosing the suggestion again should complete that draft, not insert a second token.
    if (command.group === "plugin" && command.skillName && activeSlashQuery?.query === ""
      && composerLeading?.info.command.toLowerCase() === command.command.toLowerCase()
      && activeSlashQuery.start >= composerLeading.prefix.length
      && !composerInput.slice(composerLeading.prefix.length, activeSlashQuery.start).trim()
      && !composerInput.slice(activeSlashQuery.end).trim()) {
      setComposerDraftAtCaret(replacement, replacement.length);
      return;
    }
    const edit = activeSlashQuery
      ? replaceSlashQuery(composerInput, activeSlashQuery, replacement)
      : { value: replacement, caret: replacement.length };
    setComposerDraftAtCaret(edit.value, edit.caret);
  }

  /**
   * Opens the system media file picker.
   */
  function openMediaFilePicker() {
    fileInputRef.current?.click();
  }

  /**
   * Starts voice input on the main interface.
   */
  function startVoiceInput() {
    inputRef.current?.focus();
    const capture = voiceInputRef.current = { scopeKey: chatScopeKey, lines: [], range: null };
    void asrRecorder.start().catch((error: unknown) => {
      if (voiceInputRef.current !== capture) return;
      voiceInputRef.current = null;
      setComposerMediaErrorForScope(capture.scopeKey, toReadableAsrError(error, t));
    });
  }

  /**
   * Ends voice input on the main interface and merges in the transcribed text.
   */
  async function finishVoiceInput() {
    const capture = voiceInputRef.current;
    if (!capture || capture.finishing) return;
    capture.finishing = true;
    const { scopeKey } = capture;
    try {
      const transcript = await asrRecorder.finishAndTranscribe();
      if (voiceInputRef.current !== capture) return;
      setComposerDraftForScope(scopeKey, (current) => replaceVoiceTranscript(
        current,
        capture.range,
        transcript.text
      ).value, "voice");
      voiceInputRef.current = null;
      setSlashMenuDismissed(false);
      setSelectedCommandIndex(NO_SELECTED_COMMAND);
      if (scopeKey === chatScopeKey) window.requestAnimationFrame(() => {
        if (inputRef.current) {
          resizeComposerInput(inputRef.current);
          inputRef.current.focus();
        }
      });
    } catch (error: unknown) {
      if (voiceInputRef.current !== capture) return;
      voiceInputRef.current = null;
      setComposerMediaErrorForScope(scopeKey, toReadableAsrError(error, t));
    }
  }

  /**
   * Toggles the voice input state.
   */
  function toggleVoiceInput() {
    if (asrRecorder.isRecording) {
      void finishVoiceInput();
      return;
    }
    startVoiceInput();
  }


  /**
   * Handles keyboard interaction in the input box, including slash command navigation and Enter to send.
   *
   * @param event The textarea keyboard event.
   */
  /**
   * Downloads the session so its file is current, then writes the reference into the message. An agent that reads
   * the message therefore gets the file path without asking the person for anything else.
   */
  async function selectMentionSession(session: CollabProjectSession) {
    if (!mentionQuery) return;
    const mention = mentionQuery;
    let reference = session.shareText;
    try {
      const downloaded = await collabClient?.readReference(session.shareText || session.link);
      if (downloaded?.text) reference = downloaded.text;
    } catch {
      // A failed download still leaves the link, which the agent can read with the skill.
    }
    const scopeKey = chatScopeKey;
    const existing = state.agent.composerMentionsByScope[scopeKey] ?? [];
    if (!existing.some((item) => item.id === session.id)) {
      dispatch(agentActions.composerMentionsUpdated(scopeKey, [
        ...existing,
        { id: session.id, title: session.title, reference }
      ]));
    }
    // The chip carries the reference, so the typed token only disappears.
    const next = applyMention(composerInput, mention, "");
    updateComposerInput(next);
    setMentionDismissed(true);
    setComposerCaret(Math.max(0, mention.start));
  }

  function removeMention(scopeKey: string, id: string) {
    const existing = state.agent.composerMentionsByScope[scopeKey] ?? [];
    dispatch(agentActions.composerMentionsUpdated(scopeKey, existing.filter((item) => item.id !== id)));
  }

  /** Drop the assist target: no one is asked this time, it falls back to Memmy itself, and the project stays. */
  function clearAssistTarget(scopeKey: string) {
    dispatch(agentActions.assistTargetUpdated(scopeKey, null));
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isComposingKeyboardEvent(event) && (event.key === "Enter" || event.key === "Tab")) {
      return;
    }

    if (mentionOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionDismissed(true);
        return;
      }
      // With no candidates the menu only explains why; arrows and Enter must fall through to the message.
      if (mentionCandidates.length > 0) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setMentionIndex((index) => (index + 1) % mentionCandidates.length);
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          setMentionIndex((index) => (index - 1 + mentionCandidates.length) % mentionCandidates.length);
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          event.preventDefault();
          const picked = mentionCandidates[mentionIndex] ?? mentionCandidates[0];
          if (picked) void selectMentionSession(picked);
          return;
        }
      }
    }

    if (slashMenuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedCommandIndex((index) => (index + 1) % filteredSlashCommands.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedCommandIndex((index) => (index <= 0 ? filteredSlashCommands.length - 1 : index - 1));
        return;
      }
      // With nothing highlighted, Enter and Tab keep their usual meaning.
      if ((event.key === "Enter" || event.key === "Tab") && selectedCommandIndex >= 0) {
        event.preventDefault();
        const command = filteredSlashCommands[selectedCommandIndex];
        if (command) selectSlashCommand(command);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashMenuDismissed(true);
        return;
      }
    }

    // Backspace at the very start of the text removes the last mention chip, like a chat mention.
    if (event.key === "Backspace" && pendingMentions.length) {
      const element = inputRef.current;
      if (element && element.selectionStart === 0 && element.selectionEnd === 0) {
        event.preventDefault();
        removeMention(chatScopeKey, pendingMentions[pendingMentions.length - 1]!.id);
        return;
      }
    }

    if (event.key === "Escape" && historyDagPanel.open) {
      event.preventDefault();
      setHistoryDagPanel({ open: false });
      return;
    }

    if (event.key === "Escape" && lastCompactionPanel.open) {
      event.preventDefault();
      closeLastCompactionPanel();
      return;
    }

    if (event.key !== "Enter" || event.shiftKey) {
      return;
    }
    event.preventDefault();
    if (composerPrimaryAction === "send" && !composerSendDisabled) {
      void sendMessage();
    }
  }

  function handleAgentConversationScroll(event: UIEvent<HTMLDivElement>) {
    if (isProgrammaticAgentScrollRef.current) {
      return;
    }
    const atBottom = isAgentConversationAtBottom(event.currentTarget);
    if (atBottom) {
      // Reaching the bottom is always safe to treat as "resume auto-scroll",
      // regardless of what caused this particular scroll event.
      shouldAutoScrollAgentConversationRef.current = true;
      setShowScrollToBottomFab(false);
      return;
    }
    // The control reflects the actual scroll position even when the user moved
    // with the scrollbar or keyboard. Only a scroll event that follows a real
    // wheel/touch gesture is allowed to turn auto-scroll off, so a scroll event
    // racing with streaming content growth cannot disable it.
    setShowScrollToBottomFab(true);
    if (Date.now() > userScrollIntentUntilRef.current) {
      return;
    }
    shouldAutoScrollAgentConversationRef.current = false;
  }

  /**
   * Validates and stages the images selected by the user.
   *
   * @param event The file input change event.
   */
  async function selectMedia(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    try {
      await attachMediaFilesToScope(chatScopeKey, files);
    } finally {
      event.target.value = "";
    }
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = clipboardAttachmentFilesFromDataTransfer(event.clipboardData);
    if (!files.length) {
      return;
    }

    event.preventDefault();
    void attachMediaFilesToScope(chatScopeKey, files);
  }

  function handleComposerDragOver(event: DragEvent<HTMLElement>) {
    if (!dataTransferHasAttachmentFiles(event.dataTransfer)) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }

  function handleComposerDrop(event: DragEvent<HTMLElement>) {
    if (!dataTransferHasAttachmentFiles(event.dataTransfer)) {
      return;
    }

    event.preventDefault();
    const files = attachmentFilesFromDataTransfer(event.dataTransfer);
    if (!files.length) {
      return;
    }

    void attachMediaFilesToScope(chatScopeKey, files).then(() => {
      inputRef.current?.focus();
    });
  }

  async function attachMediaFilesToScope(scopeKey: string, files: File[]): Promise<boolean> {
    if (!files.length) {
      return false;
    }
    try {
      const validation = await validateAgentMediaFiles(files, t, pendingAttachmentsRef.current[scopeKey] ?? []);
      const validFiles = validation.files;
      if (!validFiles.length) {
        return false;
      }
      const nextPending = validFiles.map((item) => fileToPendingAttachment(item.file, item.sourceKey, item.classification));
      setPendingAttachmentsForScope(scopeKey, (current) => [...current, ...nextPending]);
      setComposerMediaErrorForScope(scopeKey, null);
      for (const [index, pending] of nextPending.entries()) {
        if (pending.kind === "image") {
          void updatePendingImageEncoding(scopeKey, pending.id, validFiles[index]!.file);
        }
      }
      track({ name: "agent_media_attached", params: { page_path: "/main", media_type: mediaTypeForAnalytics(nextPending) }, consentTier: "basic" });
      return true;
    } catch (error) {
      setComposerMediaErrorForScope(scopeKey, error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /**
   * Stages files that are already stored by the gateway.
   *
   * Recording transcripts live in the workspace's recordings folder. Reusing
   * their paths avoids an identical upload into the private media cache (and
   * the random cache prefix that comes with it).
   */
  async function attachExistingMediaToScope(scopeKey: string, media: UploadedAgentMedia[]): Promise<boolean> {
    const seenSourceKeys = new Set((pendingAttachmentsRef.current[scopeKey] ?? []).map((item) => item.sourceKey));
    const nextPending: PendingAttachment[] = [];
    for (const item of media) {
      if (item.kind !== "file" && item.kind !== "image") continue;
      const pending = uploadedMediaToPendingAttachment(item);
      if (seenSourceKeys.has(pending.sourceKey)) continue;
      seenSourceKeys.add(pending.sourceKey);
      nextPending.push(pending);
    }
    if (!nextPending.length) return false;
    setPendingAttachmentsForScope(scopeKey, (current) => [...current, ...nextPending]);
    setComposerMediaErrorForScope(scopeKey, null);
    track({ name: "agent_media_attached", params: { page_path: "/main", media_type: mediaTypeForAnalytics(nextPending) }, consentTier: "basic" });
    return true;
  }

  async function updatePendingImageEncoding(scopeKey: string, id: string, file: File): Promise<boolean> {
    try {
      const encoded = await encodePendingAgentImage(file);
      setPendingAttachmentsForScope(scopeKey, (current) => current.map((item) => item.id === id && item.kind === "image"
        ? {
            ...item,
            status: "ready",
            encodedBlob: encoded.blob,
            encodedMime: encoded.mime,
            encodedBytes: encoded.bytes,
            normalized: encoded.normalized,
            errorKey: undefined
          }
        : item));
      return true;
    } catch {
      setPendingAttachmentsForScope(scopeKey, (current) => {
        const failed = current.find((item) => item.id === id);
        if (failed) revokePendingAttachment(failed);
        return current.filter((item) => item.id !== id);
      });
      setComposerMediaErrorForScope(scopeKey, "attachment_read_failed");
      return false;
    }
  }

  function removePendingMedia(id: string) {
    setCurrentPendingAttachments((current) => {
      const removed = current.find((item) => item.id === id);
      if (removed) {
        revokePendingAttachment(removed);
      }
      return current.filter((item) => item.id !== id);
    });
    inputRef.current?.focus();
  }

  function clearPendingAttachments() {
    setCurrentPendingAttachments((current) => {
      for (const item of current) {
        revokePendingAttachment(item);
      }
      return [];
    });
  }

  const pauseAgentConversationAutoScroll = useCallback(() => {
    shouldAutoScrollAgentConversationRef.current = false;
  }, []);

  const getAgentConversationSearchRoot = useCallback(() => scrollRef.current, []);

  const jumpToThreadMessage = useCallback((messageId: string) => {
    const scroller = scrollRef.current;
    const target = [...(scroller?.querySelectorAll<HTMLElement>("[data-agent-message-id]") ?? [])]
      .find((element) => element.dataset.agentMessageId === messageId);
    if (!scroller || !target) return;
    pauseAgentConversationAutoScroll();
    const top = scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - THREAD_SEARCH_SCROLL_OFFSET;
    scroller.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }, [pauseAgentConversationAutoScroll]);

  const threadPanelScope = environmentScope ?? (
    state.agent.currentSessionKey
      ? { kind: "session" as const, key: state.agent.currentSessionKey }
      : null
  );
  const previewAttachmentInApp = useCallback((file: { name: string; path?: string; url?: string }) => {
    const tab = threadTabForInAppPreview(file);
    if (!tab) return false;
    features.closeSidePanel();
    threadPanel.openTab(tab);
    return true;
  }, [threadPanel.openTab, features.closeSidePanel]);
  const openActivityFileInPanel = useCallback((file: { path: string; name: string }) => {
    features.closeSidePanel();
    threadPanel.openTab(threadTabForPath(file.path, file.name));
  }, [threadPanel.openTab, features.closeSidePanel]);
  const threadPanelMotionClass = `thread-panel-motion--${threadPanel.motion}`;

  return (
    <AppFrame
      title={t("home.title")}
      recordingActive={recordingTabActive}
      recordingViewed={Boolean(currentRecording && viewedRecordingId === currentRecording.id)}
      onNewTask={() => {
        if (threadPanel.tabState.tabs.some((tab) => tab.id === "recording:main")) {
          threadPanel.closeTab("recording:main");
        }
      }}
      ownsOverlays={props.hiddenSurface !== true}
      sidebarFooterPopover={showHomeCheckin ? <HomeCheckinCard dismissible /> : null}
      topBar={hasConversationShell ? (
        <AgentThreadToolbar
          key={chatScopeKey}
          title={activeConversationTitleDisplay}
          titleTrailing={activeImTitleDisplay ? <ImChannelTitleIcon slug={activeImTitleDisplay.slug} name={activeImTitleDisplay.channelName} /> : null}
          messages={state.agent.messages}
          panelOpen={threadPanel.phase === "open"}
          onOpenPanel={threadPanel.open}
          onJumpToMessage={jumpToThreadMessage}
          onSearchNavigate={pauseAgentConversationAutoScroll}
          getSearchRoot={getAgentConversationSearchRoot}
        />
      ) : (
        <div className="thread-toolbar">
          <div className="thread-toolbar__actions" data-window-drag-exclusion="thread-toolbar-actions">
            {threadPanel.phase !== "open" ? <button type="button"
              className="thread-toolbar__button" aria-label={t("home.threadPanel.open")}
              title={t("home.threadPanel.open")}
              onClick={() => {
                setSidePanelMounted(true);
                setBlankThreadPanelEnabled(true);
                threadPanel.open();
              }}>
              <PanelRight size={16} aria-hidden="true" />
            </button> : null}
          </div>
        </div>
      )}
      topBarBorder={hasConversationShell}
      topBarInset={hasConversationShell ? false : undefined}
      topBarClassName={`thread-topbar ${threadPanelMotionClass}`}
      topBarStyle={{ right: features.sidePanelWidth ?? threadPanel.offset }}
      sidePanel={features.sidePanel ?? (sidePanelMounted ? (
        <AgentThreadPanel
          recordingSession={features.recording.session}
          pluginRecordingSession={features.pluginRecordingSession}
          recordingAuthenticated={features.recordingAuthenticated}
          recordingRevealRequestId={state.navigation.recordingRequestId}
          onRecordingVisibleChange={setRecordingTabVisible}
          onRecordingSignIn={features.signIn}
          onOpenRecording={features.openRecording}
          onCloseRecording={features.recording.close}
          onClosePluginRecording={() => {
            features.closePluginRecording();
            threadPanel.closeTab(PLUGIN_RECORDING_TAB_ID);
          }}
          controller={threadPanel}
          messages={state.agent.messages}
          conversationId={state.agent.currentChatId}
          workspaceRoot={threadWorkspaceRoot}
          previewContext={{
            artifactClient: sessionArtifactClient,
            onPreviewFile: previewAttachmentInApp,
            agentClient: clients?.memmyAgent ?? null,
            sessionScope: threadPanelScope,
            environment: workspaceEnvironment.data,
            workspaceRoot: activeTask?.cwd.trim() || null,
          }}
        />
      ) : null)}
      windowsTitlebarSafe={hasConversationShell}
    >
      {features.recorders}
      <div
        ref={workspaceLayoutRef}
        className={`agent-workspace-layout ${threadPanelMotionClass}`}
        style={{ "--thread-panel-offset": `${features.sidePanelWidth ?? threadPanel.offset}px` } as CSSProperties}
      >
        {isOpeningConversation ? (
          <section className="agent-conversation-panel flex flex-col h-full" aria-busy="true">
            <span className="sr-only">{t("home.history.loading")}</span>
          </section>
        ) : !hasActiveConversation ? (
        <section className="app-frame-page-content home-empty-screen h-full">
          <div className="home-empty-brand text-center">
            <div className="conversation-feature-cards agent-confirmation-dock">{features.cards}</div>
            <div className="home-empty-brand-mascot flex justify-center">
              <Memmy pose="think" size={216} className="memmy-bob" />
            </div>
            {/* When a draft lands on a project the title carries the project name: the full path shows on hover and a long name wraps without breaking the layout */}
            <h1 className="home-empty-title text-2xl font-bold text-text-ink">
              {selectedDraftProject ? (
                <>
                  {t("home.subtitle.projectPrefix")}
                  <span className="home-empty-title__project" title={selectedDraftProject.rootPath}>
                    {selectedDraftProject.name}
                  </span>
                  {t("home.subtitle.projectSuffix")}
                </>
              ) : t("home.subtitle")}
            </h1>
          </div>
          <div className="home-empty-column home-empty-suggestions">
            <HomeStarterActions scenarios={features.scenarios} disabled={recommendationSendDisabled} onSend={(prompt) => void sendMessage(prompt)} />
          </div>
          <div className="home-empty-column home-empty-input">
            <AgentOperationErrorSlot message={agentError} />
            <div className="home-empty-composer-stack">
              <div
                className="relative home-empty-composer agent-composer-shell rounded-card-lg"
                data-demo-guide="composer"
                onDragOver={handleComposerDragOver}
                onDrop={handleComposerDrop}
              >
                {mentionOpen && (
                  <div className="absolute left-0 bottom-full mb-3 z-40" style={{ width: "min(448px, 100%)" }}>
                    <CollabSessionMentionMenu
                      sessions={mentionCandidates}
                      selectedIndex={mentionIndex}
                      heading={t("home.mention.sessions")}
                      emptyLabel={mentionEmptyLabel}
                      onSelect={(session) => void selectMentionSession(session)}
                    />
                  </div>
                )}
                {slashMenuOpen && (
                  <div className="absolute left-0 bottom-full mb-3 z-40 w-full">
                    <AgentCommandPalette commands={filteredSlashCommands} heading={t("home.commandPalette.commands")} selectedIndex={selectedCommandIndex} onSelect={selectSlashCommand} />
                  </div>
                )}
                {/* A conversation with no messages yet still uses this composer, and its usage can be opened. */}
                {statusPanel.open && !slashMenuOpen && (
                  <div className="absolute left-0 bottom-full mb-3 z-30 w-full" style={{ right: 0 }}>
                    <AgentStatusPopover state={statusPanel} t={t} onClose={() => setStatusPanel({ open: false })} />
                  </div>
                )}
                {lastCompactionPanel.open && !slashMenuOpen && (
                  <div className="absolute left-0 bottom-full mb-3 z-30 w-full" style={{ right: 0 }}>
                    <AgentStatusPanel state={lastCompactionPanel} closeLabel={t("common.close")} loadingLabel={t("home.agent.connecting")} onClose={closeLastCompactionPanel} />
                  </div>
                )}
                <ComposerMediaPreviewStrip
                  items={pendingAttachments}
                  onRemove={removePendingMedia}
                  removeLabel={t("common.remove")}
                  selectedLabel={t("home.media.addPhotoFile")}
                  t={t}
                />
                <ComposerHighlightedTextarea
                  textareaRef={inputRef}
                  highlightedCommands={slashCommandsWithLocal.map((command) => command.command)}
                  inlineTokens={commandTokenCatalog.byCommand}
                  value={composerInput}
                  placeholder={composerPlaceholder}
                  leadingToken={composerLeadingToken}
                  rows={3}
                  readOnly={demoAskComposerLocked}
                  className="w-full px-5 pt-4 pb-12 text-sm resize-none focus:outline-none rounded-card-lg bg-background-paper placeholder:text-text-ink/40"
                  onChange={(event) => {
                    setComposerCaret(event.target.selectionStart ?? 0);
                    setComposerSelectionEnd(event.target.selectionEnd ?? 0);
                    updateComposerInput(event.target.value, event.target.selectionStart ?? 0);
                    if (inputRef.current) resizeComposerInput(inputRef.current);
                  }}
                  onSelectionChange={(start, end) => {
                    setComposerCaret(start);
                    setComposerSelectionEnd(end);
                  }}
                  onKeyDown={handleComposerKeyDown}
                  onPaste={handleComposerPaste}
                />
                <div className="composer-actions absolute bottom-3 right-4 z-50">
                  {/* Home draft: the + and the task reference chip form one group, and the cloud icon is not on this row (it follows the project folder at the bottom). */}
                  <div className="home-composer-leading">
                    <button
                      type="button"
                      aria-label={t("home.media.menu")}
                      title={t("home.media.menu")}
                      onClick={openMediaFilePicker}
                      className="composer-action-btn home-composer-add-button"
                    >
                      <Plus size={15} strokeWidth={2} />
                    </button>
                    {assistTarget ? (
                      <div className="composer-mention-chips">
                        <ComposerAssistChip
                          name={assistTarget.name}
                          hint={t("home.assist.chipHint", { name: assistTarget.name })}
                          removeLabel={t("home.assist.dropTarget")}
                          onRemove={() => clearAssistTarget(chatScopeKey)}
                        />
                      </div>
                    ) : null}
                    {selectedComposerCommand || pendingMentions.length ? (
                      <div className="composer-mention-chips">
                        {selectedComposerCommand ? (
                          <ComposerCommandChip
                            command={selectedComposerCommand}
                            label={t("home.command.goalChip")}
                            removeLabel={t("common.remove")}
                            onRemove={clearSelectedComposerCommand}
                          />
                        ) : null}
                        {pendingMentions.map((item) => (
                          <ComposerMentionChip
                            key={item.id}
                            label={item.title}
                            removeLabel={t("common.remove")}
                            hint={t("home.mention.chipHint")}
                            onRemove={() => removeMention(chatScopeKey, item.id)}
                          />
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <AgentModelSelector
                    mode={modelWorkspaceMode}
                    scopeKey={modelSelectionScopeKey}
                    disabled={isCurrentAgentRunning || isCreatingChat || messageSendInFlight}
                    seedConfig={state.modelConfig}
                    onDefaultModelSelected={persistDefaultModel}
                    openSignal={modelMenuSignal}
                  />
                  <button
                    type="button"
                    aria-label={t("home.voiceInput")}
                    title={t("home.voiceInput")}
                    disabled={asrRecorder.isTranscribing || asrRecorder.isStarting}
                    onClick={toggleVoiceInput}
                    className={`composer-action-btn${asrRecorder.isRecording ? " composer-action-btn--active" : ""}`}
                  >
                    {asrRecorder.isRecording ? <Pause size={15} strokeWidth={2} /> : <Mic size={15} strokeWidth={2} />}
                  </button>
                  <ComposerSubmitButton
                    isSending={isCurrentAgentRunning}
                    disabled={composerSubmitDisabled}
                    sendLabel={t("home.send")}
                    stopLabel={t("home.stop")}
                    demoGuideAnchor="composer-send"
                    onClick={isCurrentAgentRunning ? stopCurrentTurn : () => void sendMessage()}
                  />
                </div>
              </div>
              <div className="home-composer-toolbar">
                <ProjectTargetPicker
                  open={projectPickerOpen}
                  target={draftTarget}
                  selectedProject={selectedDraftProject}
                  projects={state.agent.projects}
                  sessions={state.agent.sessions}
                  registryState={state.agent.projectRegistryState}
                  disabled={messageSendInFlight}
                  onToggle={() => setProjectPickerOpen((open) => !open)}
                  onClose={() => setProjectPickerOpen(false)}
                  onSelect={selectDraftTarget}
                  onCreateProject={() => {
                    setProjectPickerOpen(false);
                    requestCreateProject();
                  }}
                />
                {shareToggle}
                <AgentWorkspaceContext
                  snapshot={workspaceEnvironment.data?.snapshot ?? null}
                  branches={workspaceEnvironment.data?.branches ?? []}
                  loading={workspaceEnvironment.loading}
                  error={workspaceEnvironment.error}
                  onSwitchBranch={workspaceEnvironment.switchBranch}
                  onCreateOrCheckoutBranch={workspaceEnvironment.createOrCheckoutBranch}
                />
              </div>
            </div>
          </div>
          <div className="home-empty-column home-empty-footer">
            {statusText && <p className="home-empty-connection-status" role="status">{statusText}</p>}
            <input ref={fileInputRef} type="file" accept={AGENT_MEDIA_ACCEPT} multiple hidden className="hidden" onChange={(event) => void selectMedia(event)} />
          </div>
        </section>
        ) : (
        <section ref={conversationPanelRef} data-waiting-card={pendingCardKey ? "true" : undefined} className="agent-conversation-panel flex flex-col h-full" data-demo-guide="assist-task">
          <div
            ref={scrollRef}
            data-demo-guide="conversation"
            className="app-frame-page-content agent-conversation-scroll flex-1 overflow-y-auto"
            onScroll={handleAgentConversationScroll}
            onWheel={markAgentConversationUserScrollIntent}
            onTouchMove={markAgentConversationUserScrollIntent}
          >
            <div ref={conversationContentRef} className="agent-conversation-content agent-conversation-column space-y-3">
              {displayConnectionStatus !== "connected" && (
                <div className="text-center">
                  <span className="inline-flex text-[11px] px-3 py-1 rounded-tag bg-background-paper text-text-ink/55 border border-border-stone/30">
                    {statusText}
                  </span>
                </div>
              )}
              <AgentQuestionActiveRequestContext.Provider value={pendingNativeCard?.requestId ?? null}>
              <PluginCapabilityLabelsContext.Provider value={features.capabilityLabels}>
              <CommandTokenCatalogContext.Provider value={sentMessageTokenCatalog}>
              <AgentThreadMessages
                key={chatScopeKey}
                onAnswerQuestion={answerQuestion}
                chatScopeKey={chatScopeKey}
                historyVersion={currentHistoryVersion}
                messages={state.agent.messages}
                subagentTasks={state.agent.currentChatId ? state.agent.subagentTasksByChatId[state.agent.currentChatId] : undefined}
                afterMessageId={firstEncounterRelayAnchorMessageId}
                afterMessageContent={firstEncounterRelayContent}
                inserts={assistFlow.inserts}
                pendingAssist={assistFlow.pendingAssist}
                tail={assistFlow.tail}
                forceMessageActionsForMessageId={firstEncounterRelayAnswerMessageId}
                retryWaitStatus={state.agent.currentChatId ? state.agent.retryWaitStatusByChatId[state.agent.currentChatId] ?? null : null}
                isSending={state.agent.isSending}
                activeTurnId={currentActiveTurnId}
                pausedTurn={pausedTurn}
                taskPlan={state.agent.taskPlanState}
                pluginInteractionStatus={features.processInteraction}
                sanitizePlatformApiErrors={sanitizePlatformApiErrors}
                artifactClient={sessionArtifactClient}
                onPreviewFile={previewAttachmentInApp}
                onOpenActivityFile={openActivityFileInPanel}
                memoryRuntimeClient={clients?.memoryRuntime ?? null}
              />
              </CommandTokenCatalogContext.Provider>
              </PluginCapabilityLabelsContext.Provider>
              </AgentQuestionActiveRequestContext.Provider>
            </div>
          </div>
          {showScrollToBottomFab ? (
            <button
              type="button"
              className="agent-scroll-to-bottom-fab"
              aria-label={t("home.scrollToLatest")}
              title={t("home.scrollToLatest")}
              onClick={resumeAgentConversationAutoScroll}
            >
              <ArrowDown size={16} aria-hidden="true" />
            </button>
          ) : null}
          <div ref={composerOverlayRef} className="agent-conversation-composer">
            <div className="agent-conversation-content agent-conversation-content--composer agent-conversation-column">
              <div className="agent-composer-flow">
                {!pausedTurn && <AgentSubagentBar
                  tasks={currentSubagents}
                  activeTurnId={isCurrentAgentRunning ? currentActiveTurnId : null}
                />}
                {mentionOpen && (
                  <div className="absolute left-0 bottom-full mb-3 z-40" style={{ width: "min(448px, 100%)" }}>
                    <CollabSessionMentionMenu
                      sessions={mentionCandidates}
                      selectedIndex={mentionIndex}
                      heading={t("home.mention.sessions")}
                      emptyLabel={mentionEmptyLabel}
                      onSelect={(session) => void selectMentionSession(session)}
                    />
                  </div>
                )}
                <CommandTokenCatalogContext.Provider value={sentMessageTokenCatalog}>
                <AgentQueuedMessageList
                  items={currentQueuedMessages}
                  label={t("home.queue.label")}
                  removeLabel={t("home.queue.remove")}
                  editLabel={t("home.queue.edit")}
                  steerLabel={t("home.queue.steer")}
                  canSteer={canSteerCurrentQueue}
                  attachmentOnlyLabel={(count) => t("home.queue.attachmentOnly", { count })}
                  sourceLabels={{
                    gui: t("home.queue.source.gui"),
                    tui: t("home.queue.source.tui"),
                    im: (channelName) => t("home.queue.source.im", { channel: channelName }),
                    unknownIm: t("home.queue.source.imUnknown")
                  }}
                  onRemove={(clientRequestId) => void removeQueuedMessage(clientRequestId)}
                  onEdit={(clientRequestId) => void editQueuedMessage(clientRequestId)}
                  onSteer={(clientRequestId) => void steerQueuedMessage(clientRequestId)}
                  onReorder={state.agent.currentChatId && connection?.getReadyGeneration() != null
                    && state.agent.queueRevisionByChatId[state.agent.currentChatId] !== undefined
                    ? (orderedIds) => {
                      const chatId = state.agent.currentChatId!;
                      const generation = connection.getReadyGeneration();
                      const revision = state.agent.queueRevisionByChatId[chatId];
                      if (generation === null || revision === undefined) return;
                      connection.reorderQueuedMessages(chatId, orderedIds, revision, generation);
                    }
                    : undefined}
                />
                </CommandTokenCatalogContext.Provider>
                <div className="conversation-feature-cards agent-confirmation-dock">{features.cards}</div>
                {features.shortcuts}
                {/* The palette scrolls itself; a scrolling wrapper here would clip its shadow. */}
                {slashMenuOpen && (
                  <div className="absolute left-0 bottom-full mb-3 z-40 w-full">
                    <AgentCommandPalette commands={filteredSlashCommands} heading={t("home.commandPalette.commands")} selectedIndex={selectedCommandIndex} onSelect={selectSlashCommand} />
                  </div>
                )}
                {statusPanel.open && !slashMenuOpen && (
                  <div className="agent-composer-popover absolute left-0 bottom-full mb-3 z-30 w-full" style={{ right: 0 }}>
                    <AgentStatusPopover state={statusPanel} t={t} onClose={() => setStatusPanel({ open: false })} />
                  </div>
                )}
                {lastCompactionPanel.open && !statusPanel.open && !slashMenuOpen && (
                  <div className="agent-composer-popover absolute left-0 right-0 bottom-full mb-3 z-30 w-full">
                    <AgentStatusPanel state={lastCompactionPanel} closeLabel={t("common.close")} loadingLabel={t("home.agent.connecting")} onClose={closeLastCompactionPanel} />
                  </div>
                )}
                {historyDagPanel.open && !statusPanel.open && !lastCompactionPanel.open && !slashMenuOpen && (
                  <div className="agent-composer-popover absolute left-0 right-0 bottom-full mb-3 z-30 w-full">
                    <HistoryDagPanel
                      state={historyDagPanel}
                      closeLabel={t("common.close")}
                      loadingLabel={t("home.agent.connecting")}
                      labels={{
                        currentTask: t("home.historyDag.currentTask"),
                        nodeCount: t("home.historyDag.nodeCount"),
                        edgeCount: t("home.historyDag.edgeCount"),
                        activePath: t("home.historyDag.activePath"),
                        none: t("home.historyDag.none"),
                        noDag: t("home.historyDag.noDag"),
                        selectNode: t("home.historyDag.selectNode"),
                        refs: t("home.historyDag.refs"),
                        noRefs: t("home.historyDag.noRefs"),
                        finishTitle: t("home.historyDag.finishTitle")
                      }}
                      onClose={() => setHistoryDagPanel({ open: false })}
                    />
                  </div>
                )}
                {currentSessionProjectBlocked ? (
                  <p className="mx-auto mb-2 w-fit rounded-tag border border-status-error/20 bg-status-error/5 px-3 py-1 text-xs text-status-error" role="status">
                    {t("home.project.registryUnavailable")}
                  </p>
                ) : null}
                <AgentOperationErrorSlot message={agentError} />
                <div className="agent-composer-stack">
                  {pausedTurn && (
                    <p className="mx-auto mb-2 text-xs text-text-ink/70" role="status">
                      {t(`home.agent.${pausedTurn.reason}`)}
                    </p>
                  )}
                  <div ref={setQuestionDockTarget} className="agent-question-dock">
                    {pendingNativeCard ? <AgentQuestionCard key={pendingNativeCard.requestId} card={pendingNativeCard}
                      onSubmit={(response) => answerQuestion(pendingNativeCard, response)} /> : null}
                  </div>
                  <CollabAssistTaskDock view={assistTask.view} collab={collabClient} onChanged={() => void assistTask.refresh()} />
                  {state.agent.currentChatId && currentGoal ? (
                    <AgentGoalBar
                      chatId={state.agent.currentChatId}
                      goal={currentGoal}
                      clock={state.agent.goalRunClockByChatId[state.agent.currentChatId] ?? null}
                      pending={Boolean(goalMutationPending)}
                      onControl={(request) => void controlGoal(request)}
                    />
                  ) : null}
                  {/* The member assist chip sits above the composer: a request follows the task it runs in. */}
                  <CollabAssistTaskChip view={assistTask.view} collab={collabClient} onChanged={() => void assistTask.refresh()} />
                  <div
                    className="relative agent-composer-shell agent-composer-shell--expanded rounded-card-lg"
                    data-demo-guide="composer"
                    onDragOver={handleComposerDragOver}
                    onDrop={handleComposerDrop}
                  >
                    <ComposerMediaPreviewStrip
                      items={pendingAttachments}
                      onRemove={removePendingMedia}
                      removeLabel={t("common.remove")}
                      selectedLabel={t("home.media.addPhotoFile")}
                      t={t}
                    />
                    <ComposerHighlightedTextarea
                      textareaRef={inputRef}
                      highlightedCommands={slashCommandsWithLocal.map((command) => command.command)}
                      inlineTokens={commandTokenCatalog.byCommand}
                      value={composerInput}
                      placeholder={composerPlaceholder}
                      rows={isComposerSingleLine ? 1 : 3}
                      leadingToken={composerLeadingToken}
                      readOnly={demoAskComposerLocked}
                      className={`${isComposerSingleLine ? "agent-composer-input--single " : ""}agent-composer-input--conversation block w-full pl-4 py-3 text-sm rounded-card-lg bg-background-paper`}
                      onChange={(event) => {
                        setComposerCaret(event.target.selectionStart ?? 0);
                        setComposerSelectionEnd(event.target.selectionEnd ?? 0);
                        updateComposerInput(event.target.value, event.target.selectionStart ?? 0);
                        if (inputRef.current) resizeComposerInput(inputRef.current);
                      }}
                      onSelectionChange={(start, end) => {
                        setComposerCaret(start);
                        setComposerSelectionEnd(end);
                      }}
                      onKeyDown={handleComposerKeyDown}
                      onPaste={handleComposerPaste}
                    />
                    <div className="agent-composer-toolbar">
                      <div className="agent-composer-toolbar__leading">
                        <button
                          type="button"
                          aria-label={t("home.media.menu")}
                          title={t("home.media.menu")}
                          onClick={openMediaFilePicker}
                          className="composer-action-btn"
                        >
                          <Plus size={15} strokeWidth={2} />
                        </button>
                        {/* The task reference chip sits to the right of the share toggle (cloud icon), consistent with the home composer. */}
                        {shareToggle}
                        {assistTarget ? (
                          <div className="composer-mention-chips">
                            <ComposerAssistChip
                              name={assistTarget.name}
                              hint={t("home.assist.chipHint", { name: assistTarget.name })}
                              removeLabel={t("home.assist.dropTarget")}
                              onRemove={() => clearAssistTarget(chatScopeKey)}
                            />
                          </div>
                        ) : null}
                        {pendingMentions.length ? (
                          <div className="composer-mention-chips">
                            {pendingMentions.map((item) => (
                              <ComposerMentionChip
                                key={item.id}
                                label={item.title}
                                removeLabel={t("common.remove")}
                                hint={t("home.mention.chipHint")}
                                onRemove={() => removeMention(chatScopeKey, item.id)}
                              />
                            ))}
                          </div>
                        ) : null}
                        {selectedComposerCommand ? (
                          <ComposerCommandChip
                            command={selectedComposerCommand}
                            label={t("home.command.goalChip")}
                            removeLabel={t("common.remove")}
                            onRemove={clearSelectedComposerCommand}
                          />
                        ) : null}
                      </div>
                      <div className="composer-actions">
                        <AgentModelSelector
                          mode={modelWorkspaceMode}
                          scopeKey={modelSelectionScopeKey}
                          disabled={isCurrentAgentRunning || isCreatingChat || messageSendInFlight}
                          seedConfig={state.modelConfig}
                          onDefaultModelSelected={persistDefaultModel}
                          openSignal={modelMenuSignal}
                        />
                        <button
                          type="button"
                          aria-label={t("home.voiceInput")}
                          title={t("home.voiceInput")}
                          disabled={asrRecorder.isTranscribing || asrRecorder.isStarting}
                          onClick={toggleVoiceInput}
                          className={`composer-action-btn${asrRecorder.isRecording ? " composer-action-btn--active" : ""}`}
                        >
                          {asrRecorder.isRecording ? <Pause size={15} strokeWidth={2} /> : <Mic size={15} strokeWidth={2} />}
                        </button>
                        <ComposerSubmitButton
                          isSending={composerPrimaryAction === "stop"}
                          disabled={composerSubmitDisabled}
                          {...(composerPrimaryAction === "continue" ? { continueLabel: t("home.agent.resumeInterrupted") } : {})}
                          sendLabel={t("home.send")}
                          stopLabel={t("home.agent.pause")}
                          variant="compact"
                          demoGuideAnchor="composer-send"
                          onClick={composerPrimaryAction === "stop" ? stopCurrentTurn : () => void sendMessage()}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              <input ref={fileInputRef} type="file" accept={AGENT_MEDIA_ACCEPT} multiple hidden className="hidden" onChange={(event) => void selectMedia(event)} />
            </div>
          </div>
        </section>
        )}
      </div>
    </AppFrame>
  );
}

export interface VoiceTranscriptRange {
  start: number;
  text: string;
  corrections?: Array<{ base: string; changes: VoiceTextChange[] }>;
}

/** Keeps manual corrections in the voice range while later recognition continues. */
export function trackVoiceTranscriptEdit(before: string, after: string, range: VoiceTranscriptRange | null): VoiceTranscriptRange | null {
  if (!range || before === after) return range;
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
  if (oldEnd <= range.start) return { ...range, start: range.start + after.length - before.length };
  if (start >= range.start + range.text.length) return range;
  const newStart = Math.min(range.start, start);
  const rangeEnd = Math.max(range.start + range.text.length + after.length - before.length, newEnd);
  const text = after.slice(newStart, rangeEnd);
  return { start: newStart, text, corrections: [...(range.corrections ?? []),
    { base: range.text, changes: voiceTextChanges(range.text, text) }] };
}

/** Replaces only the exact provisional range previously inserted by voice input. */
export function replaceVoiceTranscript(
  current: string,
  previous: VoiceTranscriptRange | null,
  next: string
): { value: string; range: VoiceTranscriptRange | null } {
  const nextText = next.trim();
  if (!nextText && !previous) return { value: current, range: previous };
  if (previous && current.slice(previous.start, previous.start + previous.text.length) === previous.text) {
    const text = previous.corrections?.reduce((recognized, correction) =>
      mergeVoiceCorrection(correction.base, correction.changes, recognized), nextText) ?? nextText;
    return {
      value: `${current.slice(0, previous.start)}${text}${current.slice(previous.start + previous.text.length)}`,
      range: { ...previous, text }
    };
  }
  const value = mergeVoiceTranscript(current, nextText);
  return { value, range: { start: value.length - nextText.length, text: nextText } };
}

interface VoiceTextChange { start: number; end: number; text: string }

function mergeVoiceCorrection(base: string, corrections: VoiceTextChange[], recognized: string): string {
  const updates = voiceTextChanges(base, recognized).filter(update => !corrections.some(edit =>
    update.start < edit.end && update.end > edit.start
    || update.start === edit.start && (update.start === update.end || edit.start === edit.end)));
  return [...corrections, ...updates].sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), base);
}

/** Character changes, with common edges removed before alignment to keep live updates small. */
function voiceTextChanges(before: string, after: string, offset = 0): VoiceTextChange[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = before.length; let nextEnd = after.length;
  while (end > start && nextEnd > start && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd--; }
  if (start === end && start === nextEnd) return [];
  const a = before.slice(start, end); const b = after.slice(start, nextEnd);
  const at = offset + start;
  if (!a || !b || a.length === 1) {
    const found = a ? b.indexOf(a) : -1;
    if (found >= 0) return [
      ...(found ? [{ start: at, end: at, text: b.slice(0, found) }] : []),
      ...(found + 1 < b.length ? [{ start: at + 1, end: at + 1, text: b.slice(found + 1) }] : [])
    ];
    return [{ start: at, end: at + a.length, text: b }];
  }
  // Split the alignment using two linear-space LCS rows rather than a quadratic matrix.
  const row = (left: string, right: string): Uint32Array => {
    const result = new Uint32Array(right.length + 1);
    for (let i = 0; i < left.length; i++) {
      let diagonal = 0;
      for (let j = 0; j < right.length; j++) {
        const above = result[j + 1]!;
        result[j + 1] = left[i] === right[j] ? diagonal + 1 : Math.max(above, result[j]!);
        diagonal = above;
      }
    }
    return result;
  };
  const middle = Math.floor(a.length / 2);
  const left = row(a.slice(0, middle), b);
  const right = row(a.slice(middle).split('').reverse().join(''), b.split('').reverse().join(''));
  let split = 0;
  for (let j = 1; j <= b.length; j++) {
    if (left[j]! + right[b.length - j]! > left[split]! + right[b.length - split]!) split = j;
  }
  return [...voiceTextChanges(a.slice(0, middle), b.slice(0, split), at),
    ...voiceTextChanges(a.slice(middle), b.slice(split), at + middle)];
}

export function ChatModelSelector(props: {
  presets: AgentState["modelPresets"];
  value: string | null;
  disabled: boolean;
  label: string;
  onChange: (preset: string) => void;
}) {
  const available = props.presets.filter((preset) => preset.available);
  return (
    <Select
      id="home-chat-model-selector"
      ariaLabel={props.label}
      value={props.value ?? ""}
      placeholder={props.label}
      options={available.map((preset) => ({
        value: preset.name,
        label: preset.model,
        icon: <LlmProviderLogo provider={preset.provider} />
      }))}
      disabled={props.disabled || !available.length}
      onValueChange={props.onChange}
      placement="top"
      className="chat-model-select"
      buttonClassName="chat-model-select__button"
      menuClassName="chat-model-select__menu"
    />
  );
}

export function AgentOperationErrorSlot(props: { message: string | null }) {
  return (
    <div className="agent-operation-error-slot" aria-live="polite" aria-atomic="true">
      {props.message ? (
        <p key={props.message} className="agent-operation-error-toast" role="alert">
          {props.message}
        </p>
      ) : null}
    </div>
  );
}

/** Cursor-style path label: collapse the home directory to `~` and normalize separators. */
export function formatWorkspaceDisplayPath(rootPath: string): string {
  const normalized = rootPath.replace(/\\/g, "/");
  if (normalized === "~" || normalized.startsWith("~/")) return normalized;
  const unixHome = normalized.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
  if (unixHome !== normalized) return unixHome;
  return normalized.replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/i, "~");
}

/** Final folder segment — preferred label when chrome width is limited. */
export function workspaceFolderName(rootPath: string): string {
  const displayPath = formatWorkspaceDisplayPath(rootPath).replace(/\/+$/, "");
  if (!displayPath || displayPath === "~") return displayPath || "~";
  return displayPath.slice(displayPath.lastIndexOf("/") + 1) || displayPath;
}

export const PROJECT_TARGET_PICKER_MAX_RECENT = 10;

type ProjectPickerSessionActivity = Pick<MemmyAgentSessionSummary, "projectId" | "updatedAt" | "run_started_at">;

function projectPickerSessionActivityMs(session: ProjectPickerSessionActivity): number {
  if (session.updatedAt) {
    const parsed = Date.parse(session.updatedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof session.run_started_at === "number" && Number.isFinite(session.run_started_at)) {
    return session.run_started_at < 1e12 ? session.run_started_at * 1000 : session.run_started_at;
  }
  return 0;
}

/** Recent workspaces by latest related conversation, capped at 10. */
export const filterProjectTargetPickerProjects = (
  projects: MemmyAgentProject[],
  query: string,
  sessions: readonly ProjectPickerSessionActivity[] = []
): MemmyAgentProject[] => {
  const latestActivityByProjectId = new Map<string, number>();
  for (const session of sessions) {
    if (!session.projectId) continue;
    const activity = projectPickerSessionActivityMs(session);
    const previous = latestActivityByProjectId.get(session.projectId) ?? 0;
    if (activity > previous) latestActivityByProjectId.set(session.projectId, activity);
  }

  const sortedProjects = [...projects].sort((left, right) => {
    const leftActivity = latestActivityByProjectId.get(left.id) ?? 0;
    const rightActivity = latestActivityByProjectId.get(right.id) ?? 0;
    if (rightActivity !== leftActivity) return rightActivity - leftActivity;
    return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
  });

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matched = !normalizedQuery
    ? sortedProjects
    : sortedProjects.filter((project) => {
      const displayPath = formatWorkspaceDisplayPath(project.rootPath).toLocaleLowerCase();
      return project.name.toLocaleLowerCase().includes(normalizedQuery)
        || project.rootPath.toLocaleLowerCase().includes(normalizedQuery)
        || displayPath.includes(normalizedQuery);
    });
  return matched.slice(0, PROJECT_TARGET_PICKER_MAX_RECENT);
};

export const resolveProjectTargetPickerActiveIndex = (
  itemKeys: string[],
  selectedKey: string | null
): number => Math.max(0, selectedKey ? itemKeys.indexOf(selectedKey) : 0);

const projectTargetPickerName = (project: MemmyAgentProject): string =>
  project.name.trim() || workspaceFolderName(project.rootPath);

export function ProjectTargetPicker(props: {
  open: boolean;
  target: WebuiSessionTarget;
  selectedProject: MemmyAgentProject | null;
  projects: MemmyAgentProject[];
  sessions?: readonly ProjectPickerSessionActivity[];
  registryState: "ready" | "corrupt";
  disabled: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSelect: (target: WebuiSessionTarget) => void;
  onCreateProject: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [hasKeyboardNavigated, setHasKeyboardNavigated] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const selectedPath = props.selectedProject
    ? formatWorkspaceDisplayPath(props.selectedProject.rootPath)
    : null;
  const selectedLabel = props.registryState === "corrupt"
    ? t("home.project.registryUnavailable")
    : props.selectedProject
      ? projectTargetPickerName(props.selectedProject)
      : t("home.project.optional");
  const visibleProjects = props.registryState === "ready"
    ? filterProjectTargetPickerProjects(props.projects, query, props.sessions)
    : [];
  const itemKeys = [
    ...visibleProjects.map((project) => `project:${project.id}`),
    ...(props.registryState === "ready" ? ["create"] : []),
    ...(props.target.kind === "project" ? ["standalone"] : [])
  ];
  const selectedKey = props.target.kind === "project" ? `project:${props.target.projectId}` : null;
  const itemKeySignature = itemKeys.join("\u0000");
  const activeItemId = itemKeys.length > 0 ? `home-project-picker-option-${activeIndex}` : undefined;

  useEffect(() => {
    if (!props.open) return;
    setQuery("");
    setActiveIndex(0);
    setHasKeyboardNavigated(false);
    searchInputRef.current?.focus();
  }, [props.open]);

  useEffect(() => {
    if (!props.open) return;
    setActiveIndex(resolveProjectTargetPickerActiveIndex(itemKeys, selectedKey));
    setHasKeyboardNavigated(false);
  }, [itemKeySignature, props.open, query, selectedKey]);

  useEffect(() => {
    if (!props.open || !activeItemId || !hasKeyboardNavigated) return;
    rootRef.current?.querySelector(`#${activeItemId}`)?.scrollIntoView({ block: "nearest" });
  }, [activeItemId, hasKeyboardNavigated, props.open]);

  useEffect(() => {
    if (!props.open) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) props.onClose();
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [props.onClose, props.open]);

  const activateItem = (key: string | undefined) => {
    if (key?.startsWith("project:")) {
      props.onSelect({ kind: "project", projectId: key.slice("project:".length) });
    } else if (key === "create") {
      props.onCreateProject();
    } else if (key === "standalone") {
      props.onSelect({ kind: "standalone" });
    }
  };

  const handlePickerKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && isComposingKeyboardEvent(event)) return;
    if (event.key === "Tab") {
      props.onClose();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      props.onClose();
      triggerRef.current?.focus();
      return;
    }
    if (itemKeys.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setHasKeyboardNavigated(true);
      const offset = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) => Math.max(0, Math.min(itemKeys.length - 1, current + offset)));
    } else if (event.key === "Enter") {
      event.preventDefault();
      activateItem(itemKeys[activeIndex]);
    }
  };

  return (
    <div ref={rootRef} className="home-project-picker">
      <div className={`home-project-picker__control${props.selectedProject ? " home-project-picker__control--selected" : ""}${props.open ? " home-project-picker__control--open" : ""}`}>
        <button
          ref={triggerRef}
          type="button"
          className={`home-project-picker__trigger${props.selectedProject ? " home-project-picker__trigger--selected" : ""}`}
          disabled={props.disabled}
          aria-expanded={props.open}
          aria-haspopup="listbox"
          title={selectedPath ?? undefined}
          onClick={props.onToggle}
        >
          <span className="home-project-picker__leading" aria-hidden="true">
            <Folder size={13} className="home-project-picker__folder-icon" />
            {props.selectedProject ? <X size={13} className="home-project-picker__clear-icon" /> : null}
          </span>
          <span className="home-project-picker__label truncate">{selectedLabel}</span>
        </button>
        {props.selectedProject ? (
          <button
            type="button"
            className="home-project-picker__clear"
            disabled={props.disabled}
            aria-label={t("home.project.clear")}
            title={t("home.project.clear")}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              props.onSelect({ kind: "standalone" });
              props.onClose();
            }}
          />
        ) : null}
      </div>
      {props.open ? (
        <div className="home-project-picker__menu">
          <label className="home-project-picker__search">
            <Search size={14} strokeWidth={1.8} className="home-project-picker__search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              value={query}
              placeholder={t("home.project.search")}
              aria-label={t("home.project.search")}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls="home-project-picker-list"
              aria-activedescendant={activeItemId}
              onChange={(event) => {
                setQuery(event.target.value);
                setHasKeyboardNavigated(false);
              }}
              onKeyDown={handlePickerKeyDown}
            />
          </label>
          <div id="home-project-picker-list" className="home-project-picker__list" role="listbox">
            <div className="home-project-picker__projects" role="presentation">
              {props.registryState === "corrupt" ? (
                <p className="home-project-picker__empty">{t("home.project.registryUnavailable")}</p>
              ) : visibleProjects.length === 0 ? (
                <p className="home-project-picker__empty" role="status">{t("home.project.empty")}</p>
              ) : visibleProjects.map((project, index) => {
                const selected = props.target.kind === "project" && props.target.projectId === project.id;
                const displayName = projectTargetPickerName(project);
                return (
                  <button
                    id={`home-project-picker-option-${index}`}
                    key={project.id}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={selected}
                    data-project-id={project.id}
                    className={`home-project-picker__option${selected ? " home-project-picker__option--selected" : ""}${hasKeyboardNavigated && activeIndex === index ? " home-project-picker__option--keyboard-active" : ""}`}
                    title={formatWorkspaceDisplayPath(project.rootPath)}
                    onClick={() => props.onSelect({ kind: "project", projectId: project.id })}
                  >
                    <Folder size={13} className="shrink-0" aria-hidden="true" />
                    <span className="home-project-picker__name truncate">{displayName}</span>
                    {selected ? <Check size={13} className="shrink-0" aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
            {itemKeys.some((key) => key === "create" || key === "standalone") ? (
              <div className="home-project-picker__divider" role="separator" />
            ) : null}
            <div className="home-project-picker__actions" role="presentation">
              {props.registryState === "ready" ? (
                <button
                  id={`home-project-picker-option-${visibleProjects.length}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected="false"
                  className={`home-project-picker__option home-project-picker__option--action${hasKeyboardNavigated && activeIndex === visibleProjects.length ? " home-project-picker__option--keyboard-active" : ""}`}
                  onClick={props.onCreateProject}
                >
                  <LucidePlus size={13} strokeWidth={1.75} className="shrink-0 home-project-picker__action-icon" aria-hidden="true" />
                  <span>{t("home.project.new")}</span>
                </button>
              ) : null}
              {props.target.kind === "project" ? (
                <button
                  id={`home-project-picker-option-${itemKeys.length - 1}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected="false"
                  className={`home-project-picker__option home-project-picker__option--action${hasKeyboardNavigated && activeIndex === itemKeys.length - 1 ? " home-project-picker__option--keyboard-active" : ""}`}
                  onClick={() => props.onSelect({ kind: "standalone" })}
                >
                  <X size={13} className="shrink-0" aria-hidden="true" />
                  <span>{t("home.project.standalone")}</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

type HomeTranslate = (key: MessageKey, values?: MessageValues) => string;

const defaultHomeTranslate: HomeTranslate = (key, values) => formatMessage(zhCNMessages[key], values);

export function agentErrorText(error: string | null, t: HomeTranslate = defaultHomeTranslate): string | null {
  if (!error) {
    return null;
  }
  if (TRANSLATABLE_AGENT_ERROR_KEYS.has(error as MessageKey)) {
    return t(error as MessageKey);
  }
  if (isAsrModelNotConfiguredError(error)) {
    return t("home.asrNotConfigured");
  }
  const stableCode = error.includes(":") ? error.slice(error.lastIndexOf(":") + 1) : error;
  const mapped = AGENT_OPERATION_ERROR_MESSAGE_KEYS[stableCode];
  if (mapped) return t(mapped);
  if (
    /failed to fetch|network|connection refused|gateway connection|websocket|econnrefused/i.test(error)
  ) {
    return t("home.error.network");
  }
  return t("home.error.generic");
}

const AGENT_OPERATION_ERROR_MESSAGE_KEYS: Record<string, MessageKey> = {
  network_unavailable: "home.error.network",
  request_timeout: "home.error.timeout",
  project_directory_unavailable: "home.error.projectUnavailable",
  project_unavailable: "home.error.projectUnavailable",
  workspace_unavailable: "home.error.projectUnavailable",
  project_removed: "home.error.projectUnavailable",
  project_deleting: "home.error.projectDeleting",
  project_directory_not_empty: "home.error.projectNotEmpty",
  project_limit_reached: "home.error.projectLimit",
  project_registry_corrupt: "home.error.projectRegistry",
  project_shared: "home.error.projectShared",
  project_shared_elsewhere: "home.error.projectSharedElsewhereGeneric",
  message_request_conflict: "home.error.messageConflict",
  model_selection_unavailable: "home.modelSelector.unavailable",
  result_unknown: "home.error.resultUnknown",
  attachment_read_failed: "home.media.error.sendReadFailed"
};

export function agentStatusText(
  status: string,
  modelName: string | null,
  t: HomeTranslate,
  context: { startupIssue?: AgentGatewayStartupIssue; hasConnected?: boolean } = {}
): string | null {
  if (status === "connected") {
    return null;
  }
  if (status === "error") {
    return t(context.startupIssue === "model_config_invalid" && !context.hasConnected
      ? "home.modelSelector.unavailable"
      : "home.agent.connecting");
  }
  if (status === "reconnecting") {
    return t("home.agent.reconnecting");
  }
  return t("home.agent.connecting");
}

function loadAgentThread(
  client: MemmyAgentClient,
  dispatch: (action: AppAction) => void,
  chatId: string,
  sessionKey = client.chatIdToSessionKey(chatId),
  options: {
    tolerateMissingThread?: boolean;
    taskState?: Pick<AgentState, "sidebarStateVersion" | "runStatusVersionByChatId">;
    taskStateCoordinator?: ReturnType<typeof useAgentRuntimeBridge>["taskStateCoordinator"];
  } = {}
): void {
  const requestId = nextAgentHistoryRequestId(chatId);
  dispatch(agentActions.historyLoading(sessionKey, chatId, requestId));
  void client.readWebuiThread(sessionKey)
    .catch((error: unknown) => {
      if (options.tolerateMissingThread && error instanceof MemmyAgentRequestError && error.status === 404) {
        return { schemaVersion: 1, sessionKey, messages: [] };
      }
      throw error;
    })
    .then((thread) => dispatch(agentActions.historyLoaded(thread, requestId)))
    .catch((error) => dispatch(agentActions.historyOpenFailed(chatId, requestId, createAgentOperationError({
      source: "history",
      message: error instanceof Error ? error.message : String(error),
      chatId
    }))));
  if (options.taskStateCoordinator) {
    options.taskStateCoordinator.refreshTaskState({ reason: "thread", state: options.taskState });
  } else {
    refreshAgentTaskList(client, dispatch, { reason: "thread", state: options.taskState });
  }
}

let agentHistoryRequestCounter = 0;

function nextAgentHistoryRequestId(chatId: string): string {
  agentHistoryRequestCounter += 1;
  return `${chatId}-${agentHistoryRequestCounter}`;
}

export function readFocusedAgentChatId(
  search: string | undefined = typeof window === "undefined" ? undefined : window.location.search,
  storage: SlashCommandStorageLike | null = typeof window === "undefined" ? null : window.sessionStorage,
  locationLike: Pick<Location, "href"> | null = typeof window === "undefined" ? null : window.location,
  historyLike: Pick<History, "replaceState" | "state"> | null = typeof window === "undefined" ? null : window.history
): string | null {
  const launchChatId = readLaunchAgentChatId(search);
  if (launchChatId) {
    clearFocusedAgentChatStorage(storage);
    if (locationLike && historyLike) {
      try {
        removeLaunchAgentChatIdFromUrl(locationLike, historyLike);
      } catch {
        // URL cleanup is best-effort; the focused chat id was already read.
      }
    }
    return launchChatId;
  }

  const storedChatId = normalizeAgentChatId(storage?.getItem(FOCUSED_AGENT_CHAT_STORAGE_KEY));
  clearFocusedAgentChatStorage(storage);
  return storedChatId;
}

function clearFocusedAgentChatStorage(storage: SlashCommandStorageLike | null): void {
  if (!storage) {
    return;
  }
  if (storage.removeItem) {
    storage.removeItem(FOCUSED_AGENT_CHAT_STORAGE_KEY);
    return;
  }
  storage.setItem(FOCUSED_AGENT_CHAT_STORAGE_KEY, "");
}

function browserStorage(): SlashCommandStorageLike | null {
  return typeof window === "undefined" ? null : window.localStorage;
}

/**
 * Produces an ASR error message for the main interface.
 *
 * Microphone denials use a stable message key so the toast shows OS-specific
 * settings guidance instead of the generic "operation failed" fallback.
 *
 * @param error An unknown exception.
 * @returns Error text or a MessageKey that can be shown to the user.
 */
export function toReadableAsrError(error: unknown, t: HomeTranslate = defaultHomeTranslate): string {
  if (error instanceof MicrophonePermissionError) {
    return microphonePermissionDeniedMessageKey();
  }
  if (isAsrModelNotConfiguredError(error)) {
    return "home.asrNotConfigured";
  }
  return error instanceof Error && error.message
    ? t("home.asrFailedWithMessage", { message: error.message })
    : t("home.asrFailed");
}

/** Detects backend ASR configuration errors that should not fall through to the generic operation error. */
function isAsrModelNotConfiguredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ASR (?:model catalog|model|client) is not configured|Assigned ASR model is unavailable|ASR requires account or BYOK mode/i.test(message);
}

function readableError(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function isPendingAttachmentReadyForUpload(item: PendingAttachment): boolean {
  if (item.status !== "ready") {
    return false;
  }
  if (item.reusedMedia) return Boolean(item.reusedMedia.path);
  return item.kind === "image"
    ? Boolean(item.encodedBlob && item.encodedMime)
    : Boolean(item.uploadBlob && item.uploadMime);
}

export function queuedMediaToPendingAttachment(
  media: AgentChatMediaAttachment,
  clientRequestId: string,
  index: number,
): PendingAttachment {
  if (!media.path) throw new Error("Queued attachment has no reusable path");
  const fileName = media.name || `attachment-${index + 1}`;
  const base = {
    id: `queued-${clientRequestId}-${index}`,
    sourceKey: `queued:${media.path}`,
    fileName,
    status: "ready" as const,
    originalBytes: 0,
    reusedMedia: { ...media, path: media.path, name: fileName, kind: media.kind ?? "file" as const },
  };
  return media.kind === "image"
    ? { ...base, kind: "image", previewUrl: media.url ?? "" }
    : { ...base, kind: "file", extension: fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")) : "" };
}

/**
 * Turns a gateway-owned file into a composer attachment without another upload.
 *
 * Only images and documents are composer attachment types. Audio recordings
 * reach the conversation through their text transcript instead.
 */
export function uploadedMediaToPendingAttachment(media: UploadedAgentMedia): PendingAttachment {
  if (media.kind === "audio") throw new Error("Audio cannot be attached directly to the composer");
  const fileName = media.name || "attachment";
  const base = {
    id: randomPendingAttachmentId(media.kind),
    sourceKey: `stored:${media.path}`,
    fileName,
    status: "ready" as const,
    originalBytes: media.bytes,
    reusedMedia: { ...media, path: media.path, name: fileName },
  };
  return media.kind === "image"
    ? { ...base, kind: "image", previewUrl: media.url ?? "" }
    : { ...base, kind: "file", extension: fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")) : "" };
}

function uploadBlobForPendingAttachment(item: PendingAttachment): Blob {
  return item.kind === "image" ? item.encodedBlob! : item.uploadBlob!;
}

function uploadMimeForPendingAttachment(item: PendingAttachment): UploadedAgentMedia["mime"] {
  return item.kind === "image" ? item.encodedMime! : item.uploadMime!;
}

function uploadClassificationForPendingAttachment(item: PendingAttachment): AgentAttachmentClassification {
  if (item.kind === "image") {
    return {
      kind: "image",
      mime: item.encodedMime!,
      extension: item.encodedMime === "image/jpeg" ? ".jpg" : `.${item.encodedMime!.slice("image/".length)}`,
    };
  }
  return {
    kind: "file",
    mime: item.uploadMime!,
    extension: item.extension,
  };
}

function mediaTypeForAnalytics(items: PendingAttachment[]): "image" | "file" | "mixed" {
  const kinds = new Set(items.map((item) => item.kind));
  if (kinds.size > 1) {
    return "mixed";
  }
  return kinds.has("file") ? "file" : "image";
}

export interface ValidatedAgentMediaFile {
  file: File;
  classification: AgentAttachmentClassification;
  sourceKey: string;
}

export interface AgentMediaValidationResult {
  files: ValidatedAgentMediaFile[];
  duplicateCount: number;
}

type ClipboardFileItem = Pick<DataTransferItem, "kind" | "getAsFile">;
type DragFileItem = Pick<DataTransferItem, "kind" | "getAsFile">;

export interface ClipboardAttachmentSource {
  items?: ArrayLike<ClipboardFileItem> | Iterable<ClipboardFileItem>;
  files?: ArrayLike<File> | Iterable<File>;
}

export interface AttachmentDropSource {
  items?: ArrayLike<DragFileItem> | Iterable<DragFileItem>;
  files?: ArrayLike<File> | Iterable<File>;
  types?: ArrayLike<string> | Iterable<string>;
}

export function clipboardAttachmentFilesFromDataTransfer(source: ClipboardAttachmentSource | null | undefined): File[] {
  const files: File[] = [];
  const seen = new Set<File>();
  const addFile = (file: File | null | undefined) => {
    if (!file || seen.has(file)) {
      return;
    }
    seen.add(file);
    files.push(file);
  };

  for (const item of arrayLikeToArray<ClipboardFileItem>(source?.items)) {
    if (item.kind === "file") {
      addFile(item.getAsFile());
    }
  }
  if (files.length > 0) {
    return files;
  }
  for (const file of arrayLikeToArray<File>(source?.files)) {
    addFile(file);
  }

  return files;
}

export function attachmentFilesFromDataTransfer(source: AttachmentDropSource | null | undefined): File[] {
  const files: File[] = [];
  const seen = new Set<File>();
  const addFile = (file: File | null | undefined) => {
    if (!file || seen.has(file)) {
      return;
    }
    seen.add(file);
    files.push(file);
  };

  for (const item of arrayLikeToArray<DragFileItem>(source?.items)) {
    if (item.kind === "file") {
      addFile(item.getAsFile());
    }
  }
  for (const file of arrayLikeToArray<File>(source?.files)) {
    addFile(file);
  }

  return files;
}

export function dataTransferHasAttachmentFiles(source: AttachmentDropSource | null | undefined): boolean {
  if (arrayLikeToArray<DragFileItem>(source?.items).some((item) => item.kind === "file")) {
    return true;
  }
  if (arrayLikeToArray<File>(source?.files).length > 0) {
    return true;
  }
  return arrayLikeToArray<string>(source?.types).some((type) => type.toLowerCase() === "files");
}

export async function hashAgentAttachmentFile(file: File): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("home.media.error.sendReadFailed");
  }
  try {
    const buffer = await file.arrayBuffer();
    const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    throw new Error("home.media.error.sendReadFailed");
  }
}

export function agentAttachmentSourceKey(file: Pick<File, "name" | "size" | "lastModified">, classification: AgentAttachmentClassification, sha256: string): string {
  return JSON.stringify([
    "content-metadata-v1",
    classification.kind,
    classification.mime,
    file.name || "",
    file.size,
    Number.isFinite(file.lastModified) ? file.lastModified : 0,
    sha256
  ]);
}

export async function validateAgentMediaFiles(files: File[], t?: HomeTranslate, existingAttachments: readonly PendingAttachment[] = []): Promise<AgentMediaValidationResult> {
  const translate = t ?? defaultHomeTranslate;
  const classifications = files.map((file) => classifyAgentAttachmentFile(file));

  if (classifications.some((item) => !item)) {
    throw new Error(translate("home.media.error.unsupported"));
  }

  const seenSourceKeys = new Set(existingAttachments.map((item) => item.sourceKey));
  const resultFiles: ValidatedAgentMediaFile[] = [];
  let duplicateCount = 0;

  for (const [index, file] of files.entries()) {
    const classification = classifications[index]!;
    const sha256 = await hashAgentAttachmentFile(file);
    const sourceKey = agentAttachmentSourceKey(file, classification, sha256);
    if (seenSourceKeys.has(sourceKey)) {
      duplicateCount += 1;
      continue;
    }
    seenSourceKeys.add(sourceKey);
    resultFiles.push({ file, classification, sourceKey });
  }

  return { files: resultFiles, duplicateCount };
}

export function fileToPendingAttachment(file: File, sourceKey: string, classificationInput?: AgentAttachmentClassification): PendingAttachment {
  const classification = classificationInput ?? classifyAgentAttachmentFile(file);
  if (!classification) {
    throw new Error("home.media.error.sendUnsupported");
  }
  if (classification.kind === "file") {
    return {
      id: randomPendingAttachmentId("file"),
      sourceKey,
      fileName: file.name || `attachment${classification.extension}`,
      kind: "file",
      status: "ready",
      originalBytes: file.size,
      uploadBlob: file,
      uploadMime: classification.mime as UploadedAgentMedia["mime"],
      uploadBytes: file.size,
      extension: classification.extension,
    };
  }
  return {
    id: randomPendingAttachmentId("image"),
    sourceKey,
    fileName: file.name || "image",
    kind: "image",
    previewUrl: createPreviewUrl(file),
    status: "encoding",
    originalBytes: file.size
  };
}

async function encodePendingAgentImage(file: File): Promise<{ blob: Blob; mime: AgentImageMime; bytes: number; normalized: boolean }> {
  if (typeof Worker === "undefined") {
    return encodeAgentImage(file);
  }

  return new Promise((resolve, reject) => {
    const id = randomPendingImageId();
    const worker = new Worker(new URL("../workers/agent-image-encode.worker.ts", import.meta.url), { type: "module" });
    const cleanup = () => worker.terminate();
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
      if (event.data.id !== id) {
        return;
      }
      cleanup();
      if (event.data.ok === true) {
        resolve({
          blob: event.data.blob as Blob,
          mime: event.data.mime as AgentImageMime,
          bytes: Number(event.data.bytes),
          normalized: event.data.normalized === true
        });
        return;
      }
      reject(new Error(typeof event.data.error === "string" ? event.data.error : "home.media.error.sendReadFailed"));
    };
    worker.onerror = () => {
      cleanup();
      reject(new Error("home.media.error.sendReadFailed"));
    };
    worker.postMessage({ id, file });
  });
}

function createPreviewUrl(file: File): string {
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    return URL.createObjectURL(file);
  }
  return "";
}

function revokePendingAttachment(item: PendingAttachment): void {
  if (item.reusedMedia) return;
  if (item.kind === "image" && item.previewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(item.previewUrl);
  }
}

function randomPendingAttachmentId(kind: "image" | "file"): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${kind}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function randomPendingImageId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `image-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function arrayLikeToArray<T>(value: ArrayLike<T> | Iterable<T> | null | undefined): T[] {
  return value ? Array.from(value) : [];
}

function encodedPayloadBytes(payload: Record<string, unknown>): number {
  return new TextEncoder().encode(JSON.stringify(payload)).length;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function hasCompletedAssistantAnswer(messages: AgentChatMessage[]): boolean {
  return firstCompletedAssistantAnswerMessageId(messages) !== null;
}

export function firstCompletedAssistantAnswerMessageId(messages: AgentChatMessage[]): string | null {
  const message = firstTurnMessages(messages).find((candidate) => (
    candidate.role === "assistant"
    && !candidate.isStreaming
    && candidate.kind !== "trace"
    && candidate.kind !== "narration"
    && candidate.kind !== "context_compaction"
    && candidate.content.trim().length > 0
  ));
  return message?.id || null;
}

/** Last event of the first task, so supplemental UI follows all of its activity. */
export function firstTurnTerminalMessageId(messages: AgentChatMessage[]): string | null {
  const firstTurn = firstTurnMessages(messages);
  return firstCompletedAssistantAnswerMessageId(messages) ? firstTurn.at(-1)?.id ?? null : null;
}

function firstTurnWasStoppedByUser(messages: AgentChatMessage[]): boolean {
  return firstTurnMessages(messages).some((message) => message.stoppedByUser === true);
}

function firstTurnMessages(messages: AgentChatMessage[]): AgentChatMessage[] {
  const firstUserIndex = messages.findIndex((message) => message.role === "user");
  if (firstUserIndex < 0) {
    return [];
  }
  const nextUserIndex = messages.findIndex((message, index) => index > firstUserIndex && message.role === "user");
  return messages.slice(firstUserIndex, nextUserIndex < 0 ? undefined : nextUserIndex);
}
