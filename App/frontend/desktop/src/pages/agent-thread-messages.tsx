import { PluginToolActivity, isPluginToolFailure, useHasCompletedPluginInteraction, usePluginCapabilityLabel } from "./plugin-tool-activity.js";
import { assistRequestBubbleText, parseAssistEnvelope } from "./collab-assist-message.js";
import { AgentTaskPlanBar } from "./agent-task-plan-bar.js";
import { isAgentCreditsError } from "../app/credits-exhausted-prompt.js";
import { AgentCreditsLimitNotice } from "./credits-status-notice.js";
/**
 * Agent chat message rendering.
 *
 * Trace rows are intermediate agent activity, not conversational replies. This
 * component keeps activity grouped and renders the complete trace list returned
 * by live WebSocket events and /webui-thread history.
 */
import { Fragment, createContext, memo, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ComponentType, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode, type SVGProps } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Compass,
  FileCode2,
  FilePlus2,
  FileText,
  Globe,
  Image as ImageIcon,
  ListTree,
  MessageCircleQuestionMark,
  Notebook,
  Pencil,
  Search,
  Terminal,
  Trash2,
  Undo2,
  Wand2,
  X,
} from "lucide-react";
import {
  AgentMessageContent,
  AttachmentActionError,
  isLikelyExpensiveAgentMarkdown,
  runAttachmentAction,
  startBrowserDownload,
  writeClipboardText,
  type AgentArtifactClient,
  type AttachmentDownloadStarter,
  type AttachmentCopyTarget,
  type InAppFilePreviewHandler,
} from "./agent-message-content.js";
import { AgentSubagentIcon } from "../components/agent-subagent-icon.js";
import { Memmy } from "../components/mascot/memmy.js";
import { Tooltip } from "../components/tooltip.js";
import { withoutDemoGuideHint } from "../lib/demo-guide-hint.js";
import { useTranslation } from "../i18n/use-translation.js";
import { userTimeZone } from "../lib/user-time-zone.js";
import type { MessageKey, MessageValues, ResolvedLanguage } from "../i18n/messages.js";
import { WINDOW_CONTROLS_OVERLAY_SAFE_TOP_STYLE } from "../theme/window-controls-overlay.js";
import type { AgentChatMediaAttachment, AgentChatMessage, AgentCompactionStatus, AgentRetryWaitStatus } from "../state/agent-chat-slice.js";
import type { RecallEvidenceOutput, RecallHit } from "@memmy/local-api-contracts";
import { ProjectRecallCard, projectRecallKey, recallBody } from "./memory/project-recall-list.js";
import type { MemoryRuntimeClient } from "../api/memory-runtime-client.js";
import type { AgentTaskPlanState, AgentSubagentTask } from "../api/memmy-agent-client.js";
import {
  activityPreviewFileFromEdit,
  activityPreviewFileFromToolEvent,
  formatToolCallTrace,
  summarizeToolCall,
  isSubagentToolEvent,
  subagentTaskIdForToolEvent,
  type ActivityPreviewFile,
  type AgentFileEdit,
  type AgentToolProgressEvent,
  type ToolTraceSummary,
  type ToolTraceCategory,
} from "../state/agent-tool-traces.js";
import { AgentAttachmentCard, splitAgentAttachmentName } from "./agent-file-attachment-chip.js";
import { CommandTokenText } from "./command-token.js";
import { ErrorNoticeDetail } from "./error-notice-detail.js";
import {
  formatAgentModelError,
  formatRetryWaitStatus,
  isAgentModelErrorContent,
  shouldSuppressRetryWaitStatus,
} from "./agent-model-error.js";
import {
  AgentQuestionCard,
  AgentQuestionActiveRequestContext,
  normalizeAgentQuestionResponse,
  readAgentQuestionCard,
  readAgentQuestionResponse,
  visibleAgentQuestionResponseContent,
  type AgentQuestionCardPayload,
  type AgentQuestionResponse,
} from "./agent-question-card.js";

const EMPTY_SUBAGENT_TASKS: readonly AgentSubagentTask[] = [];
const SubagentTasksContext = createContext(EMPTY_SUBAGENT_TASKS);

interface AgentThreadMessagesProps {
  subagentTasks?: readonly AgentSubagentTask[];
  messages: AgentChatMessage[];
  afterMessageId?: string | null;
  afterMessageContent?: ReactNode;
  /**
   * Inserted before the given message: symmetric with afterMessage, and allowed several times. Assist requests sit
   * before their own result message in the order they happened, so the stream reads "request → execution → result" as
   * the receiver saw it.
   */
  inserts?: readonly { beforeMessageId: string; node: ReactNode; autoOpen?: boolean }[];
  /** Placed after all messages: a fallback slot that should not normally be used. */
  tail?: ReactNode;
  /**
   * Assist requests still waiting for a reply (request row + the other side's execution process).
   *
   * It is pinned to the **last work process** rather than located by a message id: anchors drift as the session
   * grows, which is exactly what produced the "expands, then collapses to one line" flicker before. Pinned to the
   * last process the position is stable, and it is what this round is doing anyway, so it disappears only when the
   * process is collapsed.
   */
  pendingAssist?: ReactNode;
  /** Shows standard reply actions on the final text reply when a supplement follows activity. */
  forceMessageActionsForMessageId?: string | null;
  retryWaitStatus?: AgentRetryWaitStatus | null;
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
  onOpenActivityFile?: (file: ActivityPreviewFile) => void;
  chatScopeKey: string;
  historyVersion?: number;
  isSending?: boolean;
  activeTurnId?: string | null;
  taskPlan?: AgentTaskPlanState | null;
  pluginInteractionStatus?: { label: string; agentToolCallId: string | null; awaiting: boolean } | null;
  sanitizePlatformApiErrors?: boolean;
  memoryRuntimeClient?: Pick<MemoryRuntimeClient, "recallEvidence" | "deleteMemory"> | null;
  onAnswerQuestion?: (card: AgentQuestionCardPayload, response: AgentQuestionResponse) => Promise<boolean> | boolean;
}

export type AgentDisplayUnit =
  | {
      type: "activity";
      messages: AgentChatMessage[];
      activityKey: string;
      bodyId: string;
      segmentId: string | null;
      isRunning: boolean;
      isCurrentTurnActivity: boolean;
      stoppedByUser: boolean;
      /**
       * Member assist was requested inside this process and no result has come back: the process stays expanded
       * instead of collapsing to one line when streaming ends. Once the result arrives (or if no assist was
       * requested) it is false and folds like an ordinary session.
       */
      awaitsAssist?: boolean;
    }
  | { type: "retry_wait"; status: AgentRetryWaitStatus }
  | { type: "single"; message: AgentChatMessage };

const ASSISTANT_IMAGE_FRAME_STYLE = { maxWidth: "min(100%, 34rem)" } satisfies CSSProperties;
const ASSISTANT_IMAGE_STYLE = { width: "100%", height: "auto", maxHeight: "36rem", objectFit: "contain" } satisfies CSSProperties;
const LEGACY_VIDEO_FRAME_STYLE = { maxWidth: "min(100%, 32rem)" } satisfies CSSProperties;
const LEGACY_VIDEO_STYLE = { width: "100%", maxHeight: "26rem" } satisfies CSSProperties;
const MESSAGE_COPY_RESET_MS = 1200;
const AGENT_IMMEDIATE_RENDER_UNIT_COUNT = 4;
const AGENT_DEFERRED_RENDER_STEP_MS = 90;
const AGENT_DEFERRED_RENDER_START_MS = 120;
const ACTIVITY_CONTEXT_LINE_CLASS = "mb-0.5 min-w-0 break-words px-0 py-0.5 text-[13px] leading-[1.55] text-text-ink/55";
export const CHAT_IMAGE_LIGHTBOX_CLOSE_BUTTON_CLASS = "absolute right-4 z-10 inline-flex h-9 w-9 items-center justify-center rounded-full bg-background-paper text-text-ink shadow-lg transition-all hover:bg-canvas-oat focus:outline-none focus:ring-2 focus:ring-action-sky/40";
export const CHAT_IMAGE_LIGHTBOX_NAV_BUTTON_CLASS = "absolute top-1/2 z-10 inline-flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full bg-background-paper text-text-ink shadow-lg transition-all hover:bg-canvas-oat focus:outline-none focus:ring-2 focus:ring-action-sky/40";
const IMAGE_CONTEXT_MENU_WIDTH = 144;
const IMAGE_CONTEXT_MENU_HEIGHT = 76;
const IMAGE_CONTEXT_MENU_MARGIN = 8;
const IMAGE_CONTEXT_MENU_CLOSE_MS = 720;

interface ChatImageActionTarget {
  url: string;
  name?: string;
}

type ImageMenuStatus = "idle" | "copying" | "copied" | "copy-error" | "saving" | "save-error";

interface ChatImageContextMenuState {
  x: number;
  y: number;
  image: ChatImageActionTarget;
  status: ImageMenuStatus;
}

type ClipboardWriter = Pick<Clipboard, "write">;
type ClipboardItemConstructor = {
  new(items: Record<string, Blob>): ClipboardItem;
  supports?: (type: string) => boolean;
};

export const AgentThreadMessages = memo(function AgentThreadMessages(props: AgentThreadMessagesProps) {
  const activeQuestionId = useContext(AgentQuestionActiveRequestContext);
  const assistPending = props.pendingAssist != null;
  const units = useMemo(
    () => buildAgentDisplayUnits(props.messages, {
      chatScopeKey: props.chatScopeKey,
      retryWaitStatus: props.retryWaitStatus ?? null,
      activeTurnId: props.activeTurnId ?? null
    }),
    [props.activeTurnId, props.chatScopeKey, props.messages, props.retryWaitStatus]
  );
  /** The process holding a pending request: its index (-1 when there is none). */
  const pendingAssistIndex = useMemo(() => {
    if (!assistPending) return -1;
    for (let index = units.length - 1; index >= 0; index -= 1) {
      if (units[index]?.type === "activity") return index;
    }
    return -1;
  }, [assistPending, units]);
  /**
   * The anchor message is no longer in the session (most often context compaction removed it): these insertions
   * would silently disappear, taking the assist request and its process with them. They move to the end of the
   * stream: an imprecise position beats losing them.
   */
  const orphanInserts = useMemo(() => {
    const inserts = props.inserts ?? [];
    if (!inserts.length) return EMPTY_INSERTS;
    const ids = new Set<string>();
    for (const unit of units) {
      if (unit.type === "activity") for (const message of unit.messages) ids.add(message.id);
      else if (unit.type === "single") ids.add(unit.message.id);
    }
    const orphan = inserts.filter((item) => !ids.has(item.beforeMessageId));
    return orphan.length ? orphan : EMPTY_INSERTS;
  }, [props.inserts, units]);
  /** The last work process: pending assist requests hang here. */
  const lastActivityIndex = useMemo(() => {
    for (let index = units.length - 1; index >= 0; index -= 1) {
      if (units[index]?.type === "activity") return index;
    }
    return -1;
  }, [units]);
  const taskPlanAnchor = props.taskPlan?.plan_id ? taskPlanActivityIndex(units, props.taskPlan) : -1;
  const hasCompletedInteractionTool = Boolean(props.pluginInteractionStatus?.agentToolCallId && props.messages.some((message) =>
    (message.toolEvents ?? []).some((event) => (event.phase === "end" || event.phase === "error")
      && event.ui_tool_call_id === props.pluginInteractionStatus?.agentToolCallId)));
  const processInteraction = hasCompletedInteractionTool ? null : props.pluginInteractionStatus;
  const interactionAnchor = processInteraction ? units.reduce((last, unit, index) =>
    unit.type === "activity" && unit.isCurrentTurnActivity ? index : last, -1) : -1;
  const finalAssistantAnswerIndices = useMemo(() => findFinalAssistantAnswerUnitIndices(units, { isSending: props.isSending }), [props.isSending, units]);
  const recallEvidenceAnchors = useMemo(
    () => findRecallEvidenceUserAnchors(units, { isSending: props.isSending }),
    [props.isSending, units]
  );
  const questionResponses = useMemo(() => {
    const responses = new Map<string, AgentQuestionResponse>();
    for (const message of props.messages) {
      if (message.role !== "user") continue;
      const response = readAgentQuestionResponse(message.content);
      if (response) responses.set(response.requestId, response);
    }
    return responses;
  }, [props.messages]);
  const [manualOpenByActivityKey, setManualOpenByActivityKey] = useState<Record<string, boolean | undefined>>({});
  const previousRunningByActivityKey = useRef<Record<string, boolean>>({});
  // Activity that is already the live run stays open when a queued follow-up
  // is appended after it. The ref is the previous commit's live set, so the
  // optimistic user row cannot collapse the cluster on the way into the queue.
  const liveActivityKeysRef = useRef<Set<string>>(new Set());
  const activityRunningByKey = useMemo(() => {
    const held = props.isSending ? liveActivityKeysRef.current : new Set<string>();
    const next: Record<string, boolean> = {};
    for (const unit of units) {
      if (unit.type === "activity") {
        next[unit.activityKey] = isActivityDisplayRunning(unit, props.isSending, held.has(unit.activityKey), units, props.activeTurnId);
      }
    }
    return next;
  }, [props.activeTurnId, props.isSending, units]);
  const taskPlanToolActive = props.isSending === true && units.some((unit) => (
    unit.type === "activity"
    && !unit.stoppedByUser
    && activityRunningByKey[unit.activityKey] === true
    && unit.messages.some((message) => (message.toolEvents ?? []).some(isTaskPlanActivationEvent))
  ));

  useEffect(() => {
    setManualOpenByActivityKey({});
    previousRunningByActivityKey.current = {};
    liveActivityKeysRef.current = new Set();
  }, [props.chatScopeKey, props.historyVersion]);

  useEffect(() => {
    setManualOpenByActivityKey((current) => {
      let changed = false;
      const next = { ...current };
      for (const [unitIndex, unit] of units.entries()) {
        if (unit.type !== "activity") {
          continue;
        }
        // This step is still waiting for the other side: do not collapse it with the end of streaming, or the user
        // sees a single line.
        if (unitIndex === pendingAssistIndex || unit.awaitsAssist) continue;
        const isAutoOpenRunning = activityRunningByKey[unit.activityKey] === true;
        const wasRunning = previousRunningByActivityKey.current[unit.activityKey] === true;
        if (!isAutoOpenRunning && (wasRunning || current[unit.activityKey] === undefined)) {
          // Cursor-style: after an activity finishes streaming, collapse it by default.
          // Only user-stopped runs stay open so the last visible state is preserved.
          const nextOpen = unit.stoppedByUser;
          if (current[unit.activityKey] !== nextOpen) {
            next[unit.activityKey] = nextOpen;
            changed = true;
          }
        }
      }
      return changed ? next : current;
    });
    previousRunningByActivityKey.current = activityRunningByKey;
    if (!props.isSending) {
      liveActivityKeysRef.current = new Set();
      return;
    }
    const nextLive = new Set<string>();
    for (const [activityKey, live] of Object.entries(activityRunningByKey)) {
      if (live) nextLive.add(activityKey);
    }
    liveActivityKeysRef.current = nextLive;
  }, [activityRunningByKey, pendingAssistIndex, props.isSending, units]);

  return (
    <SubagentTasksContext.Provider value={props.subagentTasks ?? EMPTY_SUBAGENT_TASKS}>
      {units.map((unit, index) => {
        if (unit.type === "retry_wait") {
          return <RetryWaitStatusLine key={unit.status.id} status={unit.status} />;
        }
        if (unit.type === "activity") {
          const isAutoOpenRunning = activityRunningByKey[unit.activityKey] === true;
          const manualOpen = manualOpenByActivityKey[unit.activityKey];
          // Pending assist request in this process: it starts expanded and collapses only when the user collapses it.
          // The only criterion is the messages in the session (this round sent an assist ask and no result has
          // arrived), not the polled request list.
          const assistOpen = unit.awaitsAssist === true
            || (index === pendingAssistIndex && props.pendingAssist != null);
          const open = (processInteraction && index === interactionAnchor)
            || unit.messages.some((message) => Boolean(activeQuestionId && readAgentQuestionCard(message.agentUi)?.requestId === activeQuestionId))
            || (assistOpen ? (manualOpen ?? true) : (isAutoOpenRunning ? manualOpen ?? true : manualOpen ?? unit.stoppedByUser));
          return (
            <Fragment key={unit.activityKey}>
              <AgentActivityCluster
                onAnswerQuestion={props.onAnswerQuestion}
                activityKey={unit.activityKey}
                bodyId={unit.bodyId}
                messages={unit.messages}
                taskPlan={index === taskPlanAnchor ? props.taskPlan : null}
                taskPlanRunActive={taskPlanToolActive}
                pluginInteractionStatus={index === interactionAnchor ? processInteraction : null}
                isRunning={isAutoOpenRunning}
                stoppedByUser={unit.stoppedByUser}
                open={open}
                onToggle={() => setManualOpenByActivityKey((current) => ({ ...current, [unit.activityKey]: !open }))}
                artifactClient={props.artifactClient}
                onPreviewFile={props.onPreviewFile}
                onOpenActivityFile={props.onOpenActivityFile}
                assistRun={(
                  <>
                    {insertsBefore(props.inserts, unit.messages.map((message) => message.id))}
                    {index === lastActivityIndex ? props.pendingAssist : null}
                  </>
                )}
              />
              {unit.messages.some((message) => message.id === props.afterMessageId) ? props.afterMessageContent : null}
            </Fragment>
          );
        }
        const messageKey = unit.message.id || `${unit.message.role}-${index}`;
        return (
          <Fragment key={messageKey}>
            {insertsBefore(props.inserts, [unit.message.id])}
            {unit.message.proactiveDelivery === "cron" ? <ProactiveMessageDivider message={unit.message} /> : null}
            <SingleMessage
              message={unit.message}
              artifactClient={props.artifactClient}
              onPreviewFile={props.onPreviewFile}
              onOpenActivityFile={props.onOpenActivityFile}
              chatScopeKey={props.chatScopeKey}
              unitIndex={index}
              isFinalAssistantAnswer={finalAssistantAnswerIndices.has(index)}
              forceMessageActions={unit.message.id === (props.forceMessageActionsForMessageId ?? props.afterMessageId)}
              deferContentRender={shouldDeferAgentMessageContent(unit, index, units.length)}
              deferredRevealDelayMs={deferredAgentMessageRevealDelay(index, units.length)}
              sanitizePlatformApiErrors={props.sanitizePlatformApiErrors === true}
              memoryRuntimeClient={props.memoryRuntimeClient}
              recallEvidenceTurnId={recallEvidenceAnchors.get(index)}
              questionResponse={normalizeAgentQuestionResponse(unit.message.questionResponse)
                ?? (readAgentQuestionCard(unit.message.agentUi)
                  ? questionResponses.get(readAgentQuestionCard(unit.message.agentUi)!.requestId) ?? null
                  : null)}
              onAnswerQuestion={props.onAnswerQuestion}
            />
            {unit.message.id === props.afterMessageId ? props.afterMessageContent : null}
          </Fragment>
        );
      })}
      {processInteraction && interactionAnchor < 0 ? <ProcessInteractionStatusLine status={processInteraction} /> : null}
      {props.taskPlan?.plan_id && taskPlanAnchor < 0 ? <AgentTaskPlanBar plan={props.taskPlan} runActive={taskPlanToolActive} /> : null}
      {orphanInserts.map((item, index) => <Fragment key={`orphan-${index}`}>{item.node}</Fragment>)}
      {lastActivityIndex < 0 ? props.pendingAssist : null}
      {props.tail}
      {shouldShowThinkingPlaceholder(props.messages, props.isSending) && (
        <ThinkingPlaceholder />
      )}
    </SubagentTasksContext.Provider>
  );
}, areAgentThreadMessagesPropsEqual);

/** A stable empty array: memo compares with ===, so no extra insertions means no repaint from a new array. */
const EMPTY_INSERTS: readonly { beforeMessageId: string; node: ReactNode; autoOpen?: boolean }[] = [];

/** What to insert before this round: matched by id, ordered as the caller provides. */
function insertsBefore(
  inserts: readonly { beforeMessageId: string; node: ReactNode; autoOpen?: boolean }[] | undefined,
  ids: readonly string[]
): ReactNode {
  if (!inserts?.length) return null;
  const hit = inserts.filter((item) => ids.includes(item.beforeMessageId));
  if (!hit.length) return null;
  return <>{hit.map((item, index) => <Fragment key={index}>{item.node}</Fragment>)}</>;
}

function areAgentThreadMessagesPropsEqual(previous: AgentThreadMessagesProps, next: AgentThreadMessagesProps): boolean {
  return previous.messages === next.messages
    && previous.subagentTasks === next.subagentTasks
    && previous.afterMessageId === next.afterMessageId
    && previous.afterMessageContent === next.afterMessageContent
    && previous.inserts === next.inserts
    && previous.tail === next.tail
    && previous.pendingAssist === next.pendingAssist
    && previous.forceMessageActionsForMessageId === next.forceMessageActionsForMessageId
    && previous.artifactClient === next.artifactClient
    && previous.onPreviewFile === next.onPreviewFile
    && previous.onOpenActivityFile === next.onOpenActivityFile
    && previous.chatScopeKey === next.chatScopeKey
    && previous.historyVersion === next.historyVersion
    && previous.isSending === next.isSending
    && previous.activeTurnId === next.activeTurnId
    && previous.taskPlan === next.taskPlan
    && previous.pluginInteractionStatus?.label === next.pluginInteractionStatus?.label
    && previous.pluginInteractionStatus?.agentToolCallId === next.pluginInteractionStatus?.agentToolCallId
    && previous.pluginInteractionStatus?.awaiting === next.pluginInteractionStatus?.awaiting
    && previous.retryWaitStatus === next.retryWaitStatus
    && previous.sanitizePlatformApiErrors === next.sanitizePlatformApiErrors
    && previous.memoryRuntimeClient === next.memoryRuntimeClient
    && previous.onAnswerQuestion === next.onAnswerQuestion;
}

export function buildAgentDisplayUnits(messages: AgentChatMessage[], options: {
  chatScopeKey: string;
  retryWaitStatus?: AgentRetryWaitStatus | null;
  /** The round currently running: its body is still growing and must not be collapsed into a process narration. */
  activeTurnId?: string | null;
}): AgentDisplayUnit[] {
  const units: AgentDisplayUnit[] = [];
  const lastUserIndex = findLastMessageIndex(messages, "user");
  /**
   * Which rounds requested member assist.
   *
   * The criterion is `assist_request_id` stamped on the tool event by the runtime: `memmy-project assist ask`
   * prints a marker on success, the runtime recognizes it, strips it from the output and writes it onto this call's
   * event. So this is a fact in the data, not a guess from command text — `grep assist ask` and `assist ask --help`
   * carry no marker, so a discussion round is never mistaken for an assist round.
   *
   * Rounds are cut by the runtime's `turnId`; older records without one fall back to user messages (an assist
   * result is itself a user message, so the effect is the same). Requests sent by running the CLI manually in a
   * terminal never went through EXEC and carry no marker, so such old sessions fall back to {@link
   * isAssistTurnNarration}: once the result arrives it counts, and while waiting nothing is guessed.
   */
  const turnKeyOf: string[] = [];
  let currentTurnKey = "start";
  for (const [index, message] of messages.entries()) {
    if (message.turnId) currentTurnKey = `turn:${message.turnId}`;
    else if (message.role === "user") currentTurnKey = `user:${index}`;
    turnKeyOf[index] = currentTurnKey;
  }
  const assistTurnKeys = new Set<string>();
  const resultTurnKeys = new Set<string>();
  const seenTurnKeys = new Set<string>();
  messages.forEach((message, index) => {
    const turnKey = turnKeyOf[index] ?? "";
    if (messageIssuedAssistRequest(message)) assistTurnKeys.add(turnKey);
    if (seenTurnKeys.has(turnKey)) return;
    seenTurnKeys.add(turnKey);
    // The round after the result came back: its first sentence is the assist result, and the model wrote the final
    // answer.
    if (message.role === "user" && isAssistResultMessage(message)) resultTurnKeys.add(turnKey);
  });
  /** The rounds that requested assist and have no result yet: their process stays expanded while waiting. */
  const awaitingAssistTurnKeys = new Set<string>();
  for (const turnKey of assistTurnKeys) {
    const start = turnKeyOf.indexOf(turnKey);
    const answered = messages.some((message, index) => index > start && isAssistResultMessage(message));
    if (!answered) awaitingAssistTurnKeys.add(turnKey);
  }
  const indexOfMessage = new Map<string, number>();
  messages.forEach((message, index) => {
    if (message.id && !indexOfMessage.has(message.id)) indexOfMessage.set(message.id, index);
  });
  // Match rounds by id: the narration folded into the process is a rewritten copy, so object identity changes while
  // the id does not.
  const awaitsAssist = (activity: readonly AgentChatMessage[]): boolean => activity.some((message) => {
    const index = indexOfMessage.get(message.id);
    return index != null && awaitingAssistTurnKeys.has(turnKeyOf[index] ?? "");
  });
  // A turn's activity (reasoning excerpts + tool-call batches) is ONE single
  // collapsible unit, matching Cursor's "Worked for Xm Ys" / "Thought for Xs"
  // wrapper. Inside that single unit we preserve the exact chronological
  // sequence of messages so the render layer can alternate thought/tool
  // sub-sections naturally — splitting into per-category clusters (one
  // earlier iteration's mistake) breaks that natural flow into a wall of
  // disconnected collapsed rows. Only a genuine visible-content message
  // (a real reply, not just activity) breaks the run, which is exactly the
  // "body" block in the reasoning/tool/body alternation.
  const appendActivityUnit = (activity: AgentChatMessage[], firstMessageIndex: number) => {
    if (!activity.length) {
      return;
    }
    const previous = units.at(-1);
    const isCurrentTurnActivity = firstMessageIndex > lastUserIndex;
    if (previous?.type === "activity") {
      previous.messages = [...previous.messages, ...activity];
      previous.isRunning = previous.messages.some(isActivityMessageRunningForDisplay);
      previous.isCurrentTurnActivity = previous.isCurrentTurnActivity || isCurrentTurnActivity;
      previous.stoppedByUser = previous.messages.some((item) => item.stoppedByUser);
      previous.awaitsAssist = awaitsAssist(previous.messages);
      return;
    }
    const segmentId = activity.find((item) => item.activitySegmentId)?.activitySegmentId ?? null;
    const activityKey = activityUiKey({
      chatScopeKey: options.chatScopeKey,
      unitIndex: units.length,
      segmentId,
      firstMessageId: activity[0]?.id ?? null
    });
    units.push({
      type: "activity",
      messages: activity,
      activityKey,
      bodyId: activityBodyId(activityKey),
      segmentId,
      isRunning: activity.some(isActivityMessageRunningForDisplay),
      isCurrentTurnActivity,
      stoppedByUser: activity.some((item) => item.stoppedByUser),
      awaitsAssist: awaitsAssist(activity)
    });
  };
  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    if (message && isAgentActivityMessage(message)) {
      const activity: AgentChatMessage[] = [];
      const firstActivityMessageIndex = index;
      while (
        index < messages.length
        && isAgentActivityMessage(messages[index]!)
      ) {
        activity.push(messages[index]!);
        index += 1;
      }
      appendActivityUnit(activity, firstActivityMessageIndex);
      continue;
    }

    /*
     * The body of the round that reported the assist: it only says "I went to ask someone", while the real answer
     * waits for the result. Two criteria, both facts:
     * 1) this round sent `assist ask` (the `assist_request_id` the runtime stamps on the tool event) — true from the
     * moment the request is sent;
     * 2) an assist result follows immediately — this covers requests that never went through EXEC (external agents,
     * old sessions).
     * When neither matches, the main column renders exactly as before; the runtime's resuming semantics (marking a
     * mid-turn draft as narration) are unaffected.
     */
    if (message && isAssistantBodyMessage(message)
      && (assistTurnKeys.has(turnKeyOf[index] ?? "") || isAssistTurnNarration(messages, index))) {
      appendActivityUnit([narrationActivityMessage(message)], index);
      index += 1;
      continue;
    }

    if (message) {
      if (shouldSplitAssistantReasoningForDisplay(message)) {
        appendActivityUnit([assistantReasoningActivityMessage(message)], index);
        units.push({ type: "single", message: assistantAnswerMessageWithoutReasoning(message) });
      } else {
        units.push({ type: "single", message });
      }
    }
    index += 1;
  }
  insertRetryWaitUnit(units, messages, options.retryWaitStatus ?? null);
  return units;
}

/**
 * An assistant message with body text (a real answer, or a narration in this round): excluding process entries,
 * local follow-up cards and the model error entry (the error is a card, not an answer; content already output before
 * it still counts as an answer and must not be folded into the process).
 */
function isAssistantBodyMessage(message: AgentChatMessage): boolean {
  return message.role === "assistant"
    && message.kind !== "trace"
    && !readAgentQuestionCard(message.agentUi)
    && !message.modelError
    // Scheduled task pushes are independent results, not narration inside a round.
    && !message.proactiveDelivery
    && message.content.trim().length > 0;
}

/**
 * Whether this body text is what the assist-request round said.
 *
 * There is only one criterion: an assist result message follows immediately. That is a fact in the session, no
 * guessing needed.
 * The limitation this brings (known, not fixed here): while waiting for the reply the result has not arrived, so
 * the narration stays in the main column; to fold it into the process as well, the requesting side has to record
 * that fact in the data (for example by marking the round in the runtime), rather than matching the command text
 * of tool calls — the latter would read `grep assist ask` or `assist ask --help` as "asked someone", folding the
 * whole round body into the process.
 */
function isAssistTurnNarration(
  messages: readonly AgentChatMessage[],
  index: number
): boolean {
  const next = messages[index + 1];
  return Boolean(next && isAssistResultMessage(next));
}

/**
 * A tool call in this message sent a member assist request: after recognizing the `memmy-project assist ask`
 * marker the runtime writes `assist_request_id` onto that call's event. Only this field is checked, never the
 * command text — `grep assist ask` or `assist ask --help` never carry it.
 */
function messageIssuedAssistRequest(message: AgentChatMessage): boolean {
  const events = message.toolEvents;
  if (!Array.isArray(events)) return false;
  return events.some((event) => typeof (event as { assist_request_id?: unknown }).assist_request_id === "string");
}

/**
 * Turn a body into narration inside the work process: the body stays and thinking starts a new paragraph. The
 * assist-round narration is flagged as well, so it renders gray.
 */
function narrationActivityMessage(message: AgentChatMessage): AgentChatMessage {
  return { ...message, kind: "narration", assistNarration: true };
}

function insertRetryWaitUnit(units: AgentDisplayUnit[], messages: AgentChatMessage[], status: AgentRetryWaitStatus | null): void {
  if (!status || shouldSuppressRetryWaitStatus(status, messages)) {
    return;
  }

  const anchorMessageId = status.anchorMessageId && messages.some((message) => message.id === status.anchorMessageId)
    ? status.anchorMessageId
    : lastUserMessageId(messages);
  const retryUnit: Extract<AgentDisplayUnit, { type: "retry_wait" }> = { type: "retry_wait", status };
  if (!anchorMessageId) {
    units.push(retryUnit);
    return;
  }

  const anchorUnitIndex = units.findIndex((unit) => unit.type === "single" && unit.message.id === anchorMessageId);
  if (anchorUnitIndex < 0) {
    units.push(retryUnit);
    return;
  }
  units.splice(anchorUnitIndex + 1, 0, retryUnit);
}

function lastUserMessageId(messages: AgentChatMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") {
      return message.id;
    }
  }
  return null;
}

function activityMatchesActiveTurn(unit: Extract<AgentDisplayUnit, { type: "activity" }>, activeTurnId: string | null | undefined): boolean {
  if (!activeTurnId) return unit.isCurrentTurnActivity;
  const turnIds = unit.messages.flatMap((message) => message.turnId ? [message.turnId] : []);
  return turnIds.length ? turnIds.includes(activeTurnId) : unit.isCurrentTurnActivity;
}

function isActivityAutoOpenRunning(
  unit: Extract<AgentDisplayUnit, { type: "activity" }>,
  isSending: boolean | undefined,
  activeTurnId: string | null | undefined
): boolean {
  if (unit.stoppedByUser || isSending === false) return false;
  return activityMatchesActiveTurn(unit, activeTurnId) && Boolean(unit.isRunning || isSending);
}

/**
 * A queued follow-up is appended as a user row while this run is still the
 * latest work on screen. That row moves lastUserIndex past the activity, so
 * the cluster would otherwise drop out of the live set and fold to "Working".
 * Hold it open until the turn actually ends, a real answer arrives, or a
 * newer activity run starts. A finished cluster is not held: sending the next
 * turn must not relabel it as still working.
 */
function isActivityDisplayRunning(
  unit: Extract<AgentDisplayUnit, { type: "activity" }>,
  isSending: boolean | undefined,
  heldLive: boolean,
  units: AgentDisplayUnit[],
  activeTurnId: string | null | undefined
): boolean {
  if (isActivityAutoOpenRunning(unit, isSending, activeTurnId)) return true;
  return heldLive && isSending === true && !unit.stoppedByUser
    && (!activeTurnId || activityMatchesActiveTurn(unit, activeTurnId))
    && activityStillOwnsLiveTurn(unit, units);
}

function activityStillOwnsLiveTurn(
  unit: Extract<AgentDisplayUnit, { type: "activity" }>,
  units: AgentDisplayUnit[]
): boolean {
  const index = units.findIndex((candidate) => candidate.type === "activity" && candidate.activityKey === unit.activityKey);
  if (index < 0) return false;
  for (let cursor = index + 1; cursor < units.length; cursor += 1) {
    const next = units[cursor];
    if (!next) continue;
    if (next.type === "activity") return false;
    if (next.type === "single" && isVisibleAssistantAnswer(next.message)) return false;
  }
  return true;
}

function isVisibleAssistantAnswer(message: AgentChatMessage): boolean {
  return message.role === "assistant"
    && message.kind !== "trace"
    && message.kind !== "narration"
    && message.kind !== "context_compaction"
    && (message.content.trim().length > 0 || Boolean(message.media?.length));
}

/**
 * Locate the last finalized assistant answer in each user-delimited turn.
 * While the current turn is still sending, assistant text after the
 * latest user message is treated as continuation text, because the agent may
 * still alternate body -> tool -> reasoning -> tool before the actual final answer.
 * Later activity also keeps an interrupted draft from becoming a final answer.
 */
function findFinalAssistantAnswerUnitIndices(units: AgentDisplayUnit[], options: { isSending?: boolean } = {}): Set<number> {
  const indices = new Set<number>();
  const lastUserUnitIndex = findLastUserUnitIndex(units);
  let foundAnswerInTurn = false;
  let laterActivityInTurn = false;
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index];
    if (unit?.type === "activity") {
      laterActivityInTurn = true;
      continue;
    }
    if (unit?.type !== "single") continue;
    if (unit.message.role === "user") {
      foundAnswerInTurn = false;
      laterActivityInTurn = false;
      continue;
    }
    if (foundAnswerInTurn) continue;
    if (options.isSending && index > lastUserUnitIndex) continue;
    const message = unit.message;
    if (message.role === "assistant"
      && message.kind !== "trace"
      && message.kind !== "narration"
      && message.kind !== "context_compaction"
      && !laterActivityInTurn
      && message.content.trim().length > 0) {
      indices.add(index);
      foundAnswerInTurn = true;
    }
  }
  return indices;
}

function findLastUserUnitIndex(units: AgentDisplayUnit[]): number {
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index];
    if (unit?.type === "single" && unit.message.role === "user") {
      return index;
    }
  }
  return -1;
}

function findRecallEvidenceUserAnchors(
  units: AgentDisplayUnit[],
  options: { isSending?: boolean }
): Map<number, string> {
  const anchors = new Map<number, string>();
  const lastUserUnitIndex = findLastUserUnitIndex(units);
  let userUnitIndex = -1;
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    if (unit?.type !== "single") continue;
    if (unit.message.role === "user") {
      userUnitIndex = index;
      continue;
    }
    if (
      userUnitIndex < 0 ||
      unit.message.role !== "assistant" ||
      unit.message.kind === "trace" ||
      unit.message.kind === "narration" ||
      unit.message.kind === "context_compaction" ||
      unit.message.content.trim().length === 0 ||
      (options.isSending && userUnitIndex === lastUserUnitIndex)
    ) continue;
    const userUnit = units[userUnitIndex];
    const turnId = unit.message.turnId ?? (userUnit?.type === "single" ? userUnit.message.turnId : undefined);
    if (turnId) anchors.set(userUnitIndex, turnId);
  }
  return anchors;
}

interface SingleMessageProps {
  message: AgentChatMessage;
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
  onOpenActivityFile?: (file: ActivityPreviewFile) => void;
  chatScopeKey: string;
  unitIndex: number;
  isFinalAssistantAnswer?: boolean;
  forceMessageActions?: boolean;
  deferContentRender?: boolean;
  deferredRevealDelayMs?: number;
  sanitizePlatformApiErrors?: boolean;
  memoryRuntimeClient?: Pick<MemoryRuntimeClient, "recallEvidence" | "deleteMemory"> | null;
  recallEvidenceTurnId?: string;
  questionResponse?: AgentQuestionResponse | null;
  onAnswerQuestion?: (card: AgentQuestionCardPayload, response: AgentQuestionResponse) => Promise<boolean> | boolean;
}

function ProactiveMessageDivider(props: { message: AgentChatMessage }) {
  const { t } = useTranslation();
  const { message } = props;
  if (message.role !== "assistant" || message.proactiveDelivery !== "cron") return null;
  const name = message.proactiveTaskName?.trim() || t("home.agent.scheduledUpdate");
  const timestamp = messageTimestamp(message.createdAt);
  const today = formatMessageTimestamp(new Date()).split(" ")[0] ?? "";
  const timeLabel = timestamp?.label.startsWith(`${today} `)
    ? timestamp.label.slice(today.length + 1) : timestamp?.label;
  return (
    <div
      className="agent-proactive-message-divider"
      role="separator"
      aria-label={timestamp ? `${name} · ${timestamp.label}` : name}
    >
      <span className="agent-proactive-message-divider__line" aria-hidden="true" />
      <span className="agent-proactive-message-divider__caption">
        <Clock3 className="agent-proactive-message-divider__icon" aria-hidden="true" />
        <span className="agent-proactive-message-divider__name">{name}</span>
        {timestamp ? (
          <>
            <span className="agent-proactive-message-divider__dot" aria-hidden="true">·</span>
            <time className="agent-proactive-message-divider__time" dateTime={timestamp.dateTime}>{timeLabel}</time>
          </>
        ) : null}
      </span>
      <span className="agent-proactive-message-divider__line" aria-hidden="true" />
    </div>
  );
}

const SingleMessage = memo(function SingleMessage(props: SingleMessageProps) {
  const { message } = props;
  const { t } = useTranslation();
  if (message.kind === "context_compaction") {
    return <ContextCompactionDivider message={message} />;
  }

  if (message.role === "user") {
    if (readAgentQuestionResponse(message.content)) return null;
    // The two member assist messages: the result stays out of the main column (it is already in the process), and the
    // request becomes an ordinary bubble.
    const assistEnvelope = parseAssistEnvelope(message.content);
    if (assistEnvelope?.kind === "result") return null;
    const assistRequestText = assistEnvelope?.kind === "request" ? assistRequestBubbleText(assistEnvelope, t) : null;
    const hasContent = (assistRequestText ?? message.content).trim().length > 0;
    // The second guide step sends a line followed by an execution prompt for the agent: it must be sent with it and
    // stripped when displayed.
    // After stripping, check for content again: a message that is only the prompt draws no bubble.
    // Assist request: the chip above the input box already says whose request it is, so the bubble keeps only
    // background and what to do.
    const visibleContent = assistRequestText ?? withoutDemoGuideHint(message.content);
    const hasVisibleContent = visibleContent.trim().length > 0;
    const timestamp = messageTimestamp(message.createdAt);
    const copyAction = <MessageBubbleCopyButton text={visibleContent} align="right" timestamp={timestamp} />;
    return (
      <div className="agent-user-turn flex min-w-0 justify-end" data-agent-message-id={message.id || undefined}>
        <div className="agent-user-turn__stack flex min-w-0 flex-col items-end gap-2 w-full">
          {message.media?.length ? (
            <UserMediaPreviewGrid media={message.media} artifactClient={props.artifactClient} onPreviewFile={props.onPreviewFile} />
          ) : null}
          {hasContent && hasVisibleContent ? (
            <div className="agent-chat-bubble-frame agent-chat-bubble-frame--user w-full max-w-full min-w-0">
              <div
                className="agent-chat-bubble agent-chat-bubble--user max-w-full min-w-0 overflow-hidden whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
                data-agent-search-root=""
              >
                <CommandTokenText text={visibleContent} />
              </div>
              {props.recallEvidenceTurnId && props.memoryRuntimeClient ? (
                <TurnRecallEvidence
                  key={props.recallEvidenceTurnId}
                  turnId={props.recallEvidenceTurnId}
                  client={props.memoryRuntimeClient}
                  trailingAction={copyAction}
                />
              ) : copyAction}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  if (message.kind === "trace" || message.role === "tool") {
    const activityKey = activityUiKey({
      chatScopeKey: props.chatScopeKey,
      unitIndex: props.unitIndex,
      segmentId: message.activitySegmentId ?? null,
      firstMessageId: message.id || null
    });
    return (
      <AgentActivityCluster
        activityKey={activityKey}
        bodyId={activityBodyId(activityKey)}
        messages={[message]}
        isRunning={isActivityMessageRunningForDisplay(message)}
        stoppedByUser={Boolean(message.stoppedByUser)}
        open={Boolean(isActivityMessageRunningForDisplay(message) || message.stoppedByUser)}
        onToggle={() => undefined}
        artifactClient={props.artifactClient}
        onPreviewFile={props.onPreviewFile}
        onOpenActivityFile={props.onOpenActivityFile}
      />
    );
  }

  if (
    message.modelError != null ||
    (isAgentModelErrorContent(message.content) && !isTechnicalPlatformApiError(message.content))
  ) {
    return (
      <div className="flex min-w-0 justify-start">
        <AgentModelErrorNotice
          content={message.content}
          modelError={message.modelError}
        />
      </div>
    );
  }

  const questionCard = readAgentQuestionCard(message.agentUi);
  if (questionCard) {
    return (
      <div className="flex min-w-0 justify-start">
        <div className="min-w-0 w-full">
          <AgentQuestionCard
            card={questionCard}
            response={props.questionResponse}
            onSubmit={props.onAnswerQuestion
              ? (response) => props.onAnswerQuestion!(questionCard, response)
              : undefined}
          />
        </div>
      </div>
    );
  }

  const isFinalAnswer = props.isFinalAssistantAnswer !== false || props.forceMessageActions === true;
  const assistantCopyReady = isFinalAnswer && isAssistantMessageCopyReady(message);
  const displayedContent = resolveAgentMessageDisplayContent(message, {
    sanitizePlatformApiErrors: props.sanitizePlatformApiErrors === true,
    fallback: t("home.agent.platformApiFallback")
  });
  const timestamp = assistantCopyReady ? messageTimestamp(message.createdAt) : null;
  const reasoningKey = assistantReasoningUiKey({
    chatScopeKey: props.chatScopeKey,
    unitIndex: props.unitIndex,
    messageId: message.id || null
  });
  return (
    <div className="flex min-w-0 justify-start" data-agent-message-id={message.id || undefined}>
      <div className="min-w-0 w-full space-y-2">
        {message.reasoning ? (
          <AssistantReasoningPanel
            reasoning={message.reasoning}
            isLive={Boolean(message.reasoningStreaming)}
            reasoningKey={reasoningKey}
            bodyId={assistantReasoningBodyId(reasoningKey)}
          />
        ) : null}
        <div className="agent-chat-bubble-frame agent-chat-bubble-frame--assistant max-w-full min-w-0">
          <div className="agent-chat-bubble agent-chat-bubble--assistant w-full max-w-full min-w-0 overflow-hidden" data-agent-search-root="">
            <AgentMessageContent
              content={displayedContent}
              isStreaming={message.isStreaming}
              artifactClient={props.artifactClient}
              onPreviewFile={props.onPreviewFile}
              deferRender={props.deferContentRender}
              deferredRevealDelayMs={props.deferredRevealDelayMs}
            />
            {message.media?.length ? (
              <AssistantMediaAttachmentList media={message.media} artifactClient={props.artifactClient} onPreviewFile={props.onPreviewFile} />
            ) : null}
          </div>
          <MessageBubbleCopyButton text={displayedContent} align="left" available={assistantCopyReady} timestamp={timestamp} />
        </div>
      </div>
    </div>
  );
}, areSingleMessagePropsEqual);

type RecallMember = NonNullable<RecallHit["members"]>[number];

function recallEvidenceRows(evidence: RecallEvidenceOutput) {
  type ProjectEntry = NonNullable<RecallEvidenceOutput["projectMemories"]>[number];
  const rows: Array<RecallEvidenceOutput["hits"][number] | ProjectEntry> = [...evidence.hits];
  for (const item of evidence.projectMemories ?? []) {
    rows.splice(item.position ?? rows.length, 0, item);
  }
  return rows;
}

function TurnRecallEvidence(props: {
  turnId: string;
  client: Pick<MemoryRuntimeClient, "recallEvidence" | "deleteMemory">;
  trailingAction?: ReactNode;
}) {
  const { language, t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [evidence, setEvidence] = useState<RecallEvidenceOutput | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [deleteError, setDeleteError] = useState(false);
  const [deletedIds, setDeletedIds] = useState<Set<string>>(() => new Set());
  const [pendingDeleteHitIds, setPendingDeleteHitIds] = useState<Set<string>>(() => new Set());
  const [committingDeleteHitIds, setCommittingDeleteHitIds] = useState<Set<string>>(() => new Set());
  const pendingDeleteMembersRef = useRef(new Map<string, RecallMember[]>());
  const mountedRef = useRef(true);
  const lifecycleGenerationRef = useRef(0);
  const evidenceRequest = useRef(0);

  useEffect(() => {
    const generation = lifecycleGenerationRef.current + 1;
    lifecycleGenerationRef.current = generation;
    mountedRef.current = true;
    if (generation > 1) {
      setEvidence(null);
      setLoading(false);
      setOpen(false);
    }
    return () => {
      evidenceRequest.current++;
      if (lifecycleGenerationRef.current === generation) mountedRef.current = false;
      const members = uniqueRecallMembers([...pendingDeleteMembersRef.current.values()].flat());
      pendingDeleteMembersRef.current.clear();
      if (members.length > 0) {
        void Promise.allSettled(members.map((member) => props.client.deleteMemory(member.id)));
      }
    };
  }, [props.client, props.turnId]);

  const commitDelete = async (entries: Array<[string, RecallMember[]]>) => {
    const generation = lifecycleGenerationRef.current;
    const hitIds = entries.map(([hitId]) => hitId);
    const uniqueMembers = uniqueRecallMembers(entries.flatMap(([, members]) => members));
    const results = await Promise.allSettled(
      uniqueMembers.map((member) => props.client.deleteMemory(member.id))
    );
    if (!mountedRef.current || lifecycleGenerationRef.current !== generation) return;
    const deletedMemberIds = uniqueMembers
      .filter((_, index) => {
        const result = results[index];
        return result?.status === "fulfilled"
          || (result?.status === "rejected" && isAlreadyDeletedError(result.reason));
      })
      .map((member) => member.id);
    setDeletedIds((current) => new Set([...current, ...deletedMemberIds]));
    setCommittingDeleteHitIds((current) => {
      const next = new Set(current);
      hitIds.forEach((hitId) => next.delete(hitId));
      return next;
    });
    setDeleteError(results.some((result) =>
      result.status === "rejected" && !isAlreadyDeletedError(result.reason)
    ));
  };

  const flushPendingDeletes = () => {
    const entries = [...pendingDeleteMembersRef.current.entries()];
    if (entries.length === 0) return;
    pendingDeleteMembersRef.current.clear();
    setPendingDeleteHitIds(new Set());
    setCommittingDeleteHitIds((current) => new Set([
      ...current,
      ...entries.map(([hitId]) => hitId)
    ]));
    void commitDelete(entries);
  };

  const toggle = async () => {
    if (open) {
      setOpen(false);
      evidenceRequest.current++;
      setLoading(false);
      if (evidence?.projectMemories?.length) setEvidence(null);
      flushPendingDeletes();
      return;
    }
    setOpen(true);
    if (evidence || loading) return;
    const request = ++evidenceRequest.current;
    setLoading(true);
    setLoadError(false);
    try {
      const result = await props.client.recallEvidence(props.turnId);
      if (request === evidenceRequest.current) setEvidence(result);
    } catch {
      if (request === evidenceRequest.current) setLoadError(true);
    } finally {
      if (request === evidenceRequest.current) setLoading(false);
    }
  };

  const stageDelete = (hit: RecallHit) => {
    if (pendingDeleteMembersRef.current.has(hit.id)) return;
    const members = recallMembers(hit).filter((member) => !deletedIds.has(member.id));
    if (members.length === 0) return;
    setDeleteError(false);
    pendingDeleteMembersRef.current.set(hit.id, members);
    setPendingDeleteHitIds((current) => new Set([...current, hit.id]));
  };

  const undoDelete = (hitId: string) => {
    if (!pendingDeleteMembersRef.current.delete(hitId)) return;
    setPendingDeleteHitIds((current) => {
      const next = new Set(current);
      next.delete(hitId);
      return next;
    });
  };

  return (
    <div className="w-full text-xs text-text-ink/55">
      <div className="flex min-h-6 items-center justify-end gap-1">
        <button
          type="button"
          onClick={() => void toggle()}
          onPointerUp={(event) => event.currentTarget.blur()}
          aria-expanded={open}
          className="agent-memory-evidence-toggle inline-flex h-6 items-center gap-1 rounded-md px-1.5 leading-none transition-colors hover:bg-black/5 hover:text-text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-black/10"
        >
          <ListTree size={13} aria-hidden="true" />
          {open ? t("home.memoryEvidence.hide") : t("home.memoryEvidence.show")}
        </button>
        {props.trailingAction}
      </div>
      {open ? (
        <div className="mt-2 ml-auto w-full max-w-3xl space-y-2 text-left">
          {loading ? (
            <p className="rounded-xl border border-border-stone/50 bg-background-paper/90 px-3.5 py-3">
              {t("home.memoryEvidence.loading")}
            </p>
          ) : null}
          {loadError ? (
            <p className="rounded-xl border border-red-200/70 bg-red-50/70 px-3.5 py-3 text-red-600">
              {t("home.memoryEvidence.unavailable")}
            </p>
          ) : null}
          {deleteError ? (
            <p className="rounded-xl border border-red-200/70 bg-red-50/70 px-3.5 py-3 text-red-600">
              {t("home.memoryEvidence.deleteFailed")}
            </p>
          ) : null}
          {!loading && !loadError && evidence?.hits.length === 0 && !evidence.projectMemories?.length ? (
            <p className="rounded-xl border border-border-stone/50 bg-background-paper/90 px-3.5 py-3">
              {t("home.memoryEvidence.empty")}
            </p>
          ) : null}
          {evidence && recallEvidenceRows(evidence).map((hit) => {
            if ("projectId" in hit) return <ProjectRecallCard key={projectRecallKey(hit)} memory={hit} />;
            const members = recallMembers(hit);
            const deleted = members.length > 0 && members.every((member) => deletedIds.has(member.id));
            const pendingDelete = pendingDeleteHitIds.has(hit.id);
            if (committingDeleteHitIds.has(hit.id) || deleted) return null;
            const layers = recallHitLayers(hit, members);
            const updatedAt = hit.updatedAt ?? members[0]?.updatedAt;
            const traceId = recallHitTraceId(hit, members);
            return (
              <article
                key={`${hit.sourceTurnId ?? hit.id}:${hit.id}`}
                className="rounded-lg bg-canvas-oat/35 px-3 py-2.5"
              >
                <div data-memory-evidence-header className="flex h-6 min-w-0 items-center gap-2 leading-none">
                  <div className="flex min-w-0 flex-1 items-center gap-2 leading-none">
                    <p className="min-w-0 truncate font-mono text-[11px] font-medium leading-none text-text-ink/70" title={traceId}>
                      {traceId}
                    </p>
                    {layers.map((layer) => (
                      <span key={layer} className="inline-flex h-5 shrink-0 items-center rounded-full bg-background-paper/80 px-1.5 text-[10px] font-medium leading-none text-text-ink/50">
                        {recallLayerLabel(layer, t)}
                      </span>
                    ))}
                    <span className="inline-flex h-5 shrink-0 items-center text-[10px] leading-none tabular-nums text-text-ink/45">
                      {t("home.memoryEvidence.recallScore", { score: hit.score.toFixed(2) })}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => pendingDelete ? undoDelete(hit.id) : stageDelete(hit)}
                    aria-label={pendingDelete ? t("home.memoryEvidence.undo") : t("home.memoryEvidence.delete")}
                    className={`${pendingDelete ? "agent-memory-evidence-undo" : "agent-memory-evidence-delete"} ml-auto inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-text-ink/45`}
                  >
                    {pendingDelete ? <Undo2 size={13} aria-hidden="true" /> : <Trash2 size={13} aria-hidden="true" />}
                    <span className="leading-none">
                      {pendingDelete ? t("home.memoryEvidence.undo") : t("home.memoryEvidence.delete")}
                    </span>
                  </button>
                </div>
                {hit.sourceAgentId ? (
                  <p className="mt-2 truncate text-[10px] text-text-ink/40" title={[hit.sourceAgentId, hit.sourceSkillId].filter(Boolean).join(" / ")}>
                    {t("home.memoryEvidence.sourceSkill")}: {hit.sourceAgentId}
                    {hit.sourceSkillId ? ` / ${hit.sourceSkillId}` : ""}
                    {hit.sourceSkillVersion ? ` @ ${hit.sourceSkillVersion}` : ""}
                  </p>
                ) : null}
                <p className="agent-memory-evidence-content mt-2 text-[13px] leading-[1.6] text-text-ink/70">
                  {hit.injectedContent ? recallBody(traceId, hit.injectedContent) : hit.snippet}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 text-[10px] text-text-ink/40">
                  {hit.sourceTurnId ? <span>{t("home.memoryEvidence.sourceConversation")}</span> : null}
                  {updatedAt ? (
                    <span>{t("home.memoryEvidence.updatedAt")} {formatRecallMemberTime(updatedAt, language)}</span>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function recallMembers(hit: RecallHit): RecallMember[] {
  if (hit.members?.length) return hit.members;
  const createdAt = hit.createdAt ?? hit.updatedAt;
  const updatedAt = hit.updatedAt ?? hit.createdAt;
  if (!createdAt || !updatedAt) return [];
  return [{
    id: hit.id,
    kind: hit.kind,
    memoryLayer: hit.memoryLayer,
    status: hit.status,
    content: hit.snippet,
    createdAt,
    updatedAt,
    retrievalRoute: hit.memoryLayer === "UserMemory"
      ? "user_memory"
      : hit.memoryLayer === "L1"
        ? "l1"
        : "agent_memory"
  }];
}

function uniqueRecallMembers(members: RecallMember[]): RecallMember[] {
  return [...new Map(members.map((member) => [member.id, member])).values()];
}

function isAlreadyDeletedError(error: unknown): boolean {
  return isRecord(error) && error.status === 404;
}

function recallHitTraceId(hit: RecallHit, members: RecallMember[]): string {
  return members.find((member) => member.memoryLayer === "L1")?.id
    ?? members[0]?.id
    ?? hit.id;
}

function recallHitLayers(hit: RecallHit, members: RecallMember[]): RecallHit["memoryLayer"][] {
  return [...new Set(members.length > 0
    ? members.map((member) => member.memoryLayer)
    : [hit.memoryLayer])];
}

function recallLayerLabel(layer: RecallHit["memoryLayer"], t: (key: MessageKey) => string): string {
  if (layer === "UserMemory") return t("home.memoryEvidence.layer.userMemory");
  if (layer === "L1") return t("home.memoryEvidence.layer.l1");
  return t("home.memoryEvidence.layer.agentMemory");
}

function formatRecallMemberTime(value: string, language: ResolvedLanguage): string {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString(language) : value;
}

function contextCompactionFallbackText(status: AgentCompactionStatus): string {
  if (status === "running") return "Summarizing chat context";
  if (status === "error") return "Context summary failed";
  return "Context summary complete";
}

function contextCompactionStatus(message: AgentChatMessage): AgentCompactionStatus {
  if (message.compactionStatus === "running" || message.compactionStatus === "done" || message.compactionStatus === "error") {
    return message.compactionStatus;
  }
  return message.isStreaming ? "running" : "done";
}

function ContextCompactionDivider(props: { message: AgentChatMessage }) {
  const status = contextCompactionStatus(props.message);
  const isRunning = status === "running";
  const label = props.message.content.trim() || contextCompactionFallbackText(status);
  return (
    <div
      className={`agent-context-compaction-divider agent-context-compaction-divider--${status}`}
      aria-live={isRunning ? "polite" : undefined}
      aria-busy={isRunning || undefined}
    >
      <span className="agent-context-compaction-divider__line" aria-hidden="true" />
      <span className="agent-context-compaction-divider__label">{label}</span>
      <span className="agent-context-compaction-divider__line" aria-hidden="true" />
    </div>
  );
}

function RetryWaitStatusLine(props: { status: AgentRetryWaitStatus }) {
  const { t } = useTranslation();
  const label = formatRetryWaitStatus(props.status.text, t);
  return (
    <div
      className={`agent-retry-wait-line${props.status.isRunning ? " agent-retry-wait-line--running" : ""}`}
      aria-live="polite"
      aria-busy={props.status.isRunning || undefined}
    >
      <span className="agent-retry-wait-line__label">{label}</span>
    </div>
  );
}

function AgentModelErrorNotice(props: {
  content: string;
  modelError?: AgentChatMessage["modelError"];
}) {
  const { t } = useTranslation();
  const { title, detail } = formatAgentModelError(props.content, t, {
    modelError: props.modelError
  });

  if (isAgentCreditsError(props.content, props.modelError)) return <AgentCreditsLimitNotice />;

  return (
    <div className="agent-model-error-notice" role="alert">
      <div className="agent-model-error-notice__header">
        <AlertCircle size={16} className="agent-model-error-notice__icon" aria-hidden="true" />
        <p className="agent-model-error-notice__title">{title}</p>
      </div>
      {detail ? (
        <ErrorNoticeDetail
          showLabel={t("agent.error.showDetails")}
          hideLabel={t("agent.error.hideDetails")}
        >
          <pre className="agent-model-error-notice__detail">{detail}</pre>
        </ErrorNoticeDetail>
      ) : null}
    </div>
  );
}

function isAssistantMessageCopyReady(message: AgentChatMessage): boolean {
  return message.role === "assistant"
    && !message.isStreaming
    && !message.reasoningStreaming
    && message.content.trim().length > 0;
}

interface MessageTimestamp {
  label: string;
  dateTime: string;
}

type Translate = (key: MessageKey, values?: MessageValues) => string;

function messageTimestamp(createdAt: number | undefined): MessageTimestamp | null {
  if (createdAt == null) {
    return null;
  }
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) {
    return null;
  }
  return {
    label: formatMessageTimestamp(date),
    dateTime: date.toISOString()
  };
}

function formatMessageTimestamp(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: userTimeZone(),
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}/${Number(part("month"))}/${Number(part("day"))} ${part("hour")}:${part("minute")}`;
}

function areSingleMessagePropsEqual(previous: SingleMessageProps, next: SingleMessageProps): boolean {
  return previous.message === next.message
    && previous.artifactClient === next.artifactClient
    && previous.onPreviewFile === next.onPreviewFile
    && previous.onOpenActivityFile === next.onOpenActivityFile
    && previous.chatScopeKey === next.chatScopeKey
    && previous.unitIndex === next.unitIndex
    && previous.isFinalAssistantAnswer === next.isFinalAssistantAnswer
    && previous.forceMessageActions === next.forceMessageActions
    && previous.memoryRuntimeClient === next.memoryRuntimeClient
    && previous.recallEvidenceTurnId === next.recallEvidenceTurnId
    && previous.questionResponse === next.questionResponse
    && previous.onAnswerQuestion === next.onAnswerQuestion
    && previous.deferContentRender === next.deferContentRender
    && previous.deferredRevealDelayMs === next.deferredRevealDelayMs
    && previous.sanitizePlatformApiErrors === next.sanitizePlatformApiErrors;
}

export function resolveAgentMessageDisplayContent(message: AgentChatMessage, input: { sanitizePlatformApiErrors: boolean; fallback: string }): string {
  if (!input.sanitizePlatformApiErrors || message.role !== "assistant" || !isTechnicalPlatformApiError(message.content)) {
    return message.content;
  }
  return input.fallback;
}

function isTechnicalPlatformApiError(content: string): boolean {
  const normalized = content.trim().replace(/\s+/g, " ").toLowerCase();
  if (!normalized) {
    return false;
  }

  return /^error:\s*/iu.test(normalized) && (
    normalized.includes("api returned empty choices")
    || normalized.includes("empty choices")
    || normalized.includes("chat/completions")
    || normalized.includes("model request failed")
    || normalized.includes("api request failed")
    || normalized.includes("api error")
  );
}

function shouldDeferAgentMessageContent(unit: AgentDisplayUnit, index: number, totalUnits: number): boolean {
  if (unit.type !== "single" || index >= totalUnits - AGENT_IMMEDIATE_RENDER_UNIT_COUNT) {
    return false;
  }
  const message = unit.message;
  return message.role === "assistant"
    && message.kind !== "trace"
    && !message.isStreaming
    && !message.reasoningStreaming
    && isLikelyExpensiveAgentMarkdown(message.content);
}

function deferredAgentMessageRevealDelay(index: number, totalUnits: number): number {
  const distanceFromImmediateTail = Math.max(0, totalUnits - AGENT_IMMEDIATE_RENDER_UNIT_COUNT - index - 1);
  return AGENT_DEFERRED_RENDER_START_MS + distanceFromImmediateTail * AGENT_DEFERRED_RENDER_STEP_MS;
}

function AssistantReasoningPanel(props: {
  reasoning: string;
  isLive: boolean;
  reasoningKey: string;
  bodyId: string;
}) {
  const { t } = useTranslation();
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const previousReasoningKeyRef = useRef(props.reasoningKey);
  const wasLiveRef = useRef(props.isLive);

  useEffect(() => {
    if (previousReasoningKeyRef.current !== props.reasoningKey) {
      previousReasoningKeyRef.current = props.reasoningKey;
      wasLiveRef.current = props.isLive;
      setManualOpen(null);
      return;
    }
    if (wasLiveRef.current && !props.isLive) {
      setManualOpen(false);
    }
    wasLiveRef.current = props.isLive;
  }, [props.isLive, props.reasoningKey]);

  const open = manualOpen ?? props.isLive;
  const Chevron = open ? ChevronDown : ChevronRight;
  const label = props.isLive
    ? t("agent.reasoning.live")
    : open
      ? t("agent.reasoning.hide")
      : t("agent.reasoning.show");

  return (
    <div className={`agent-reasoning-panel max-w-full min-w-0 overflow-hidden${props.isLive ? " agent-reasoning-panel--live" : ""}`}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={props.bodyId}
        data-reasoning-key={props.reasoningKey}
        onClick={() => setManualOpen((current) => !(current ?? props.isLive))}
        className="agent-reasoning-panel__toggle inline-flex max-w-full min-w-0 items-center gap-1.5 py-1 text-left text-[13px] font-normal text-text-ink/55"
      >
        <span className="min-w-0 truncate">{label}</span>
        <Chevron data-icon={open ? "chevron-down" : "chevron-right"} size={12} className="shrink-0 text-text-ink/40" aria-hidden="true" />
      </button>
      {open ? (
        <div id={props.bodyId} className="agent-reasoning-panel__body min-w-0 overflow-hidden px-0">
          <ReasoningMarkdown text={props.reasoning} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Reasoning bodies used to render as a single `<p>` which dropped every bit of
 * markdown formatting (models like o1/o3 like to emit `**bullet**` or code
 * fences even inside the internal monologue). We reuse `AgentMessageContent`
 * so headings, lists, links, and inline code render correctly, but wrap it in
 * a `--reasoning` variant class so we keep the compact 13px muted style
 * instead of the assistant answer's 14px main-column typography.
 */
function ReasoningMarkdown(props: { text: string; isStreaming?: boolean }) {
  const trimmed = normalizeReasoningMarkdown(props.text);
  if (!trimmed) return null;
  return (
    <AgentMessageContent
      content={trimmed}
      isStreaming={props.isStreaming}
      displayOnlyFiles
      className="agent-message-content--reasoning agent-reasoning-panel__text"
    />
  );
}

function normalizeReasoningMarkdown(text: string): string {
  const trimmed = text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  if (!trimmed) {
    return "";
  }
  const output: string[] = [];
  let plainBuffer: string[] = [];
  let inFence = false;
  const flushPlain = () => {
    if (!plainBuffer.length) return;
    output.push(plainBuffer.map((line) => line.trim()).filter(Boolean).join(" "));
    plainBuffer = [];
  };
  for (const line of trimmed.split("\n")) {
    const current = line.trimEnd();
    const structural = isReasoningMarkdownStructuralLine(current, inFence);
    if (/^\s*```/.test(current)) {
      if (!inFence) flushPlain();
      output.push(current);
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      output.push(current);
      continue;
    }
    if (!current.trim()) {
      flushPlain();
      if (output.at(-1) !== "") output.push("");
      continue;
    }
    if (structural) {
      flushPlain();
      output.push(current);
      continue;
    }
    plainBuffer.push(current);
  }
  flushPlain();
  return output.join("\n").replace(/\n{3,}/gu, "\n\n").trim();
}

function isReasoningMarkdownStructuralLine(line: string, inFence: boolean): boolean {
  if (inFence) return true;
  const trimmed = line.trim();
  return /^#{1,6}\s+\S/u.test(trimmed)
    || /^>\s?/u.test(trimmed)
    || /^[-*+]\s+\S/u.test(trimmed)
    || /^\d+[.)]\s+\S/u.test(trimmed)
    || /^[-*_]{3,}\s*$/u.test(trimmed)
    || /^\|.+\|$/u.test(trimmed)
    || /^\s{2,}\S/u.test(line);
}

function assistantReasoningUiKey(input: {
  chatScopeKey: string;
  unitIndex: number;
  messageId: string | null;
}): string {
  return [
    input.chatScopeKey,
    "reasoning",
    String(input.unitIndex),
    input.messageId ?? "anonymous"
  ].join("::");
}

function assistantReasoningBodyId(reasoningKey: string): string {
  return `agent-reasoning-${sanitizeDomId(reasoningKey)}-body`;
}

function MessageBubbleCopyButton(props: {
  text: string;
  align: "left" | "right";
  available?: boolean;
  timestamp?: MessageTimestamp | null;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) {
        clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  if (props.available === false || props.text.trim().length === 0) {
    return null;
  }

  const label = copied ? t("agent.message.copied") : t("agent.message.copy");

  const copyMessage = async (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    try {
      const didCopy = await writeClipboardText(props.text);
      if (!didCopy) {
        return;
      }
      setCopied(true);
      resetTimerRef.current = setTimeout(() => {
        setCopied(false);
        resetTimerRef.current = null;
      }, MESSAGE_COPY_RESET_MS);
    } catch {
      // Clipboard failures should not interrupt chat rendering or nearby actions.
    }
  };

  return (
    <div className={`agent-message-copy-cluster agent-message-copy-cluster--${props.align}`}>
      {props.timestamp ? (
        <time className="agent-message-time-label" dateTime={props.timestamp.dateTime}>{props.timestamp.label}</time>
      ) : null}
      <Tooltip content={label}>
        <button
          type="button"
          aria-label={label}
          className={`agent-message-copy-button agent-message-copy-button--${props.align}`}
          onClick={(event) => void copyMessage(event)}
        >
          {copied ? <CodexCheckIcon aria-hidden="true" /> : <CodexCopyIcon aria-hidden="true" />}
        </button>
      </Tooltip>
    </div>
  );
}

function CodexCopyIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 21 21"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <path
        d="M13.468 11.1216C13.468 10.4107 13.468 9.91717 13.4367 9.53369C13.4137 9.25191 13.3758 9.0622 13.3244 8.91846L13.2687 8.78858C13.1148 8.48652 12.8803 8.23344 12.593 8.05713L12.466 7.98584C12.308 7.90546 12.0963 7.84854 11.7209 7.81787C11.3374 7.78656 10.8439 7.78662 10.133 7.78662H7.29999C6.58895 7.78662 6.09562 7.78654 5.7121 7.81787C5.43015 7.84091 5.24064 7.87872 5.09686 7.93018L4.96698 7.98584C4.66487 8.13977 4.41184 8.37419 4.23554 8.66162L4.16522 8.78858C4.08477 8.94657 4.02794 9.15811 3.99725 9.53369C3.96594 9.91718 3.96503 10.4107 3.96503 11.1216V13.9546C3.96503 14.6656 3.96592 15.159 3.99725 15.5425C4.02796 15.9182 4.08471 16.1296 4.16522 16.2876L4.23554 16.4136C4.41185 16.7012 4.66472 16.9353 4.96698 17.0894L5.09686 17.146C5.24061 17.1974 5.43024 17.2343 5.7121 17.2573C6.09562 17.2887 6.58895 17.2896 7.29999 17.2896H10.133C10.8439 17.2896 11.3374 17.2886 11.7209 17.2573C12.0965 17.2266 12.308 17.1698 12.466 17.0894L12.593 17.019C12.8804 16.8427 13.1148 16.5897 13.2687 16.2876L13.3244 16.1577C13.3759 16.0139 13.4137 15.8244 13.4367 15.5425C13.468 15.159 13.468 14.6656 13.468 13.9546V11.1216ZM14.798 13.1196C15.2528 13.118 15.6011 13.1147 15.8879 13.0913C16.2634 13.0606 16.475 13.0038 16.633 12.9233L16.759 12.8521C17.0466 12.6757 17.2808 12.4228 17.4348 12.1206L17.4914 11.9907C17.5428 11.847 17.5797 11.6572 17.6027 11.3755C17.634 10.992 17.6349 10.4985 17.6349 9.7876V6.95459C17.6349 6.24355 17.6341 5.75022 17.6027 5.3667C17.5797 5.08484 17.5428 4.89522 17.4914 4.75147L17.4348 4.62158C17.2807 4.31933 17.0466 4.06645 16.759 3.89014L16.633 3.81982C16.475 3.73932 16.2636 3.68256 15.8879 3.65186C15.5044 3.62052 15.011 3.61963 14.3 3.61963H11.467C10.7561 3.61963 10.2626 3.62054 9.87909 3.65186C9.59738 3.67487 9.40759 3.71179 9.26386 3.76318L9.13397 3.81982C8.83175 3.97382 8.57885 4.20802 8.40253 4.49561L8.33124 4.62158C8.25079 4.77957 8.19396 4.99114 8.16327 5.3667C8.13984 5.65352 8.13561 6.00178 8.13397 6.45654H10.133C10.822 6.45654 11.3791 6.4559 11.8293 6.49268C12.2873 6.5301 12.6937 6.6093 13.0705 6.80127L13.2883 6.92334C13.7839 7.22739 14.1878 7.66313 14.4533 8.18408L14.5197 8.32666C14.6642 8.66318 14.7291 9.02433 14.7619 9.42529C14.7987 9.8755 14.798 10.4326 14.798 11.1216V13.1196ZM18.965 9.7876C18.965 10.4766 18.9657 11.0337 18.9289 11.4839C18.8961 11.8848 18.8311 12.246 18.6867 12.5825L18.6203 12.7251C18.3548 13.246 17.9509 13.6818 17.4553 13.9858L17.2365 14.1079C16.8599 14.2998 16.4541 14.3791 15.9963 14.4165C15.6592 14.444 15.2624 14.4481 14.7951 14.4497C14.7935 14.917 14.7894 15.3138 14.7619 15.6509C14.7292 16.0516 14.664 16.4122 14.5197 16.7485L14.4533 16.8911C14.1878 17.4122 13.7841 17.8487 13.2883 18.1528L13.0705 18.2749C12.6937 18.4669 12.2873 18.5461 11.8293 18.5835C11.3791 18.6203 10.822 18.6196 10.133 18.6196H7.29999C6.6109 18.6196 6.05394 18.6203 5.6037 18.5835C5.20305 18.5508 4.84233 18.4855 4.50604 18.3413L4.36347 18.2749C3.84243 18.0094 3.40584 17.6056 3.10175 17.1099L2.97968 16.8911C2.78787 16.5145 2.70849 16.1087 2.67108 15.6509C2.6343 15.2006 2.63495 14.6437 2.63495 13.9546V11.1216C2.63495 10.4326 2.63431 9.8755 2.67108 9.42529C2.7085 8.96729 2.78771 8.56084 2.97968 8.18408L3.10175 7.96631C3.40585 7.47049 3.84235 7.06679 4.36347 6.80127L4.50604 6.73486C4.84236 6.59059 5.20302 6.52542 5.6037 6.49268C5.9405 6.46516 6.33707 6.4601 6.80389 6.4585C6.8055 5.99167 6.81056 5.5951 6.83807 5.2583C6.87549 4.80047 6.95482 4.39471 7.14667 4.01807L7.26874 3.79932C7.5728 3.30371 8.00855 2.89973 8.52948 2.63428L8.67206 2.56787C9.00854 2.42345 9.36978 2.35844 9.77069 2.32568C10.2209 2.28891 10.778 2.28955 11.467 2.28955H14.3C14.9891 2.28955 15.546 2.2889 15.9963 2.32568C16.4541 2.3631 16.8599 2.44247 17.2365 2.63428L17.4553 2.75635C17.951 3.06044 18.3548 3.49703 18.6203 4.01807L18.6867 4.16065C18.8309 4.49694 18.8962 4.85765 18.9289 5.2583C18.9657 5.70854 18.965 6.2655 18.965 6.95459V9.7876Z"
        fill="currentColor"
      />
    </svg>
  );
}

function CodexCheckIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 17 17"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <path
        d="M12.8961 3.64101C13.1297 3.41418 13.4984 3.37523 13.7779 3.56581C14.0571 3.75635 14.1554 4.11331 14.0299 4.41347L13.9615 4.53847L7.71151 13.7045C7.59411 13.8767 7.4063 13.9877 7.19881 14.0072C6.99136 14.0267 6.78564 13.9533 6.63826 13.806L2.88826 10.056L2.79842 9.9457C2.6192 9.67407 2.64927 9.30496 2.88826 9.06581C3.12738 8.82669 3.49647 8.79676 3.76815 8.97597L3.8785 9.06581L7.03084 12.2182L12.8053 3.74941L12.8961 3.64101Z"
        fill="currentColor"
      />
    </svg>
  );
}

function ThinkingPlaceholder() {
  const { t } = useTranslation();
  // The waiting gap (before any activity arrives) is the one spot in the
  // thread quiet AND large enough for the mascot to stay legible — a gentle
  // 26px bobbing rice grain, never squeezed into 12px icon slots.
  return (
    <div className="flex min-w-0 justify-start" aria-live="polite" aria-busy="true">
      <div className="agent-thinking-placeholder inline-flex max-w-full min-w-0 items-center gap-2 overflow-hidden text-[13px] font-normal text-text-ink/55">
        <Memmy pose="think" size={26} className="agent-thinking-placeholder__mascot shrink-0" />
        <span className="min-w-0 truncate">{t("agent.message.thinking")}</span>
      </div>
    </div>
  );
}

function shouldShowThinkingPlaceholder(messages: AgentChatMessage[], isSending: boolean | undefined): boolean {
  if (!isSending) {
    return false;
  }

  if (hasCurrentTurnRunningContextCompaction(messages)) {
    return false;
  }

  const lastUserIndex = findLastMessageIndex(messages, "user");

  // If the current turn already has any activity/reasoning/tool trace showing,
  // an activity cluster header already renders "Thinking" — do not stack a
  // duplicate placeholder below it. Context-compaction dividers are separate
  // affordances and never suppress the placeholder here.
  for (let index = messages.length - 1; index > lastUserIndex; index -= 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }
    if (message.kind === "context_compaction") {
      continue;
    }
    if (message.role === "assistant" && message.kind !== "trace") {
      if (message.content.trim() || message.media?.length) {
        return false;
      }
      if (message.reasoning || message.reasoningStreaming || message.isStreaming) {
        return false;
      }
    }
    if (message.kind === "trace" || message.role === "tool") {
      return false;
    }
  }

  return true;
}

function hasCurrentTurnRunningContextCompaction(messages: AgentChatMessage[]): boolean {
  const lastUserIndex = findLastMessageIndex(messages, "user");
  return messages.some((message, index) => (
    index > lastUserIndex
    && message.kind === "context_compaction"
    && contextCompactionStatus(message) === "running"
  ));
}

function findLastMessageIndex(messages: AgentChatMessage[], role: AgentChatMessage["role"]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === role) {
      return index;
    }
  }
  return -1;
}

function fileMedia(media: AgentChatMediaAttachment[]): Array<{ item: AgentChatMediaAttachment; index: number }> {
  return media.flatMap((item, index) => (
    item.kind === "image" || (item.kind === "video" && item.url) ? [] : [{ item, index }]
  ));
}

function mediaAttachmentKey(item: AgentChatMediaAttachment, index: number): string {
  return item.path ?? item.url ?? item.name ?? `${item.kind}-${index}`;
}

function attachmentDisplayName(item: AgentChatMediaAttachment): string {
  const value = item.name ?? item.path ?? item.url ?? "attachment";
  const withoutQuery = value.split(/[?#]/)[0] ?? value;
  return withoutQuery.split(/[\\/]/).pop() || value;
}

function UserMediaPreviewGrid(props: {
  media: AgentChatMediaAttachment[];
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
}) {
  const images = props.media.filter((item) => item.kind === "image" && item.url);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const imageMenu = useChatImageContextMenu();
  return (
    <div className="flex min-w-0 max-w-full flex-wrap justify-end gap-2">
      {images.map((item, index) => (
        <UserImageCell
          key={mediaAttachmentKey(item, index)}
          item={item}
          onOpen={() => setLightboxIndex(index)}
          onContextMenu={imageMenu.open}
        />
      ))}
      {props.media.map((item, index) => {
        if (item.kind === "image" && item.url) return null;
        if (item.kind === "video" && item.url) {
          return <AssistantVideoCell key={mediaAttachmentKey(item, index)} item={item} />;
        }
        return (
          <UserFileAttachmentCell
            key={mediaAttachmentKey(item, index)}
            item={item}
            artifactClient={props.artifactClient}
            onPreviewFile={props.onPreviewFile}
          />
        );
      })}
      {lightboxIndex == null ? null : (
        <ChatImageLightbox
          images={images.map((item) => ({ url: item.url!, name: item.name }))}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
      {imageMenu.menu ? (
        <ChatImageContextMenu
          menu={imageMenu.menu}
          onStatusChange={imageMenu.setStatus}
          onClose={imageMenu.close}
        />
      ) : null}
    </div>
  );
}

function UserFileAttachmentCell(props: {
  item: AgentChatMediaAttachment;
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
}) {
  const [actionState, setActionState] = useState<"idle" | "working" | "error">("idle");
  const [copiedTarget, setCopiedTarget] = useState<AttachmentCopyTarget | null>(null);
  const { t } = useTranslation();
  const label = attachmentDisplayName(props.item);
  const extensionLabel = splitAgentAttachmentName(label).extensionLabel;

  const handleAttachmentAction = async () => {
    if (actionState === "working") return;
    setActionState("working");
    setCopiedTarget(null);
    const result = await runAttachmentAction({
      path: props.item.path,
      url: props.item.url,
      name: props.item.name,
      label,
      artifactClient: props.artifactClient,
      previewInApp: props.onPreviewFile,
    });
    setActionState(result === "failed" ? "error" : "idle");
  };

  const handleCopy = async (target: AttachmentCopyTarget, value: string) => {
    const copied = await writeClipboardText(value);
    if (copied) setCopiedTarget(target);
  };

  return (
    <span className="inline-flex max-w-full min-w-0 flex-col items-end" data-testid="user-file-attachment">
      <AgentAttachmentCard
        kind="file"
        name={label}
        subline={extensionLabel}
        title={props.item.path ?? props.item.name ?? props.item.url ?? undefined}
        onClick={() => void handleAttachmentAction()}
        disabled={actionState === "working"}
        busyLabel={t("agent.attachment.opening")}
        error={actionState === "error"}
        align="right"
      />
      {actionState === "error" ? (
        <AttachmentActionError path={props.item.path} url={props.item.url} copiedTarget={copiedTarget} onCopy={(target, value) => void handleCopy(target, value)} />
      ) : null}
    </span>
  );
}

function UserImageCell(props: {
  item: AgentChatMediaAttachment;
  onOpen: () => void;
  onContextMenu: (event: MouseEvent<HTMLElement>, image: ChatImageActionTarget) => void;
}) {
  const image = imageTargetFromMedia(props.item);
  return (
    <AgentAttachmentCard
      kind="image"
      name={props.item.name ?? "image"}
      previewUrl={props.item.url}
      subline={splitAgentAttachmentName(props.item.name ?? props.item.url ?? "image").extensionLabel}
      onClick={props.onOpen}
      onContextMenu={(event) => props.onContextMenu(event, image)}
      onKeyDown={(event) => handleImageCopyShortcut(event, image)}
      title={props.item.name ?? "Open image"}
      align="right"
    />
  );
}

function AssistantMediaAttachmentList(props: {
  media: AgentChatMediaAttachment[];
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
}) {
  const images = props.media.filter((item) => item.kind === "image" && item.url);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const imageMenu = useChatImageContextMenu();
  return (
    <div className="mt-3 space-y-3">
      {images.length ? (
        <div className="flex max-w-full flex-col items-start gap-3">
          {images.map((item, index) => (
            <AssistantImageCell
              key={mediaAttachmentKey(item, index)}
              item={item}
              onOpen={() => setLightboxIndex(index)}
              onContextMenu={imageMenu.open}
            />
          ))}
        </div>
      ) : null}
      {props.media.map((item, index) => {
        if (item.kind !== "video" || !item.url) return null;
        return <AssistantVideoCell key={mediaAttachmentKey(item, index)} item={item} />;
      })}
      {fileMedia(props.media).length ? (
        <div className="agent-delivered-files">
          {fileMedia(props.media).map(({ item, index }) => (
            <StructuredMediaAttachment key={mediaAttachmentKey(item, index)} item={item} artifactClient={props.artifactClient} onPreviewFile={props.onPreviewFile} />
          ))}
        </div>
      ) : null}
      {lightboxIndex == null ? null : (
        <ChatImageLightbox
          images={images.map((item) => ({ url: item.url!, name: item.name }))}
          index={lightboxIndex}
          onIndexChange={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
      {imageMenu.menu ? (
        <ChatImageContextMenu
          menu={imageMenu.menu}
          onStatusChange={imageMenu.setStatus}
          onClose={imageMenu.close}
        />
      ) : null}
    </div>
  );
}

function AssistantImageCell(props: {
  item: AgentChatMediaAttachment;
  onOpen: () => void;
  onContextMenu: (event: MouseEvent<HTMLElement>, image: ChatImageActionTarget) => void;
}) {
  const image = imageTargetFromMedia(props.item);
  return (
    <button
      type="button"
      onClick={props.onOpen}
      onContextMenu={(event) => props.onContextMenu(event, image)}
      onKeyDown={(event) => handleImageCopyShortcut(event, image)}
      className="block overflow-hidden rounded-[20px] border-0 bg-canvas-oat/35 p-0 shadow-sm outline-none transition-shadow hover:shadow-md focus-visible:ring-2 focus-visible:ring-action-sky/35 cursor-zoom-in"
      style={ASSISTANT_IMAGE_FRAME_STYLE}
      aria-label={props.item.name ?? "Open image"}
    >
      <img
        src={props.item.url}
        alt={props.item.name ?? ""}
        loading="lazy"
        decoding="async"
        draggable={false}
        className="block"
        style={ASSISTANT_IMAGE_STYLE}
      />
    </button>
  );
}

function AssistantVideoCell(props: { item: AgentChatMediaAttachment }) {
  return (
    <figure className="mt-3 overflow-hidden rounded-[16px] bg-black shadow-sm" style={LEGACY_VIDEO_FRAME_STYLE}>
      <video
        src={props.item.url}
        controls
        preload="metadata"
        className="block bg-black"
        style={LEGACY_VIDEO_STYLE}
      />
      {props.item.name ? (
        <figcaption className="bg-background-paper px-3 py-1.5 text-xs text-text-ink/55">{props.item.name}</figcaption>
      ) : null}
    </figure>
  );
}

export function ChatImageLightbox(props: {
  images: ChatImageActionTarget[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
}) {
  const imageMenu = useChatImageContextMenu();
  const current = props.images[props.index] ?? props.images[0] ?? null;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        props.onClose();
      } else if (event.key === "ArrowLeft") {
        props.onIndexChange((props.index - 1 + props.images.length) % props.images.length);
      } else if (event.key === "ArrowRight") {
        props.onIndexChange((props.index + 1) % props.images.length);
      } else if (current && isImageCopyKeyboardEvent(event) && !hasSelectedText()) {
        event.preventDefault();
        void copyImageToClipboard(current);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [current, props]);

  if (typeof document === "undefined" || !current) {
    return null;
  }

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-8"
      onClick={props.onClose}
    >
      <button
        type="button"
        aria-label="Close"
        onClick={(event) => {
          event.stopPropagation();
          props.onClose();
        }}
        className={CHAT_IMAGE_LIGHTBOX_CLOSE_BUTTON_CLASS}
        style={WINDOW_CONTROLS_OVERLAY_SAFE_TOP_STYLE}
      >
        <X size={18} aria-hidden="true" />
      </button>
      {props.images.length > 1 ? (
        <button
          type="button"
          aria-label="Previous image"
          onClick={(event) => {
            event.stopPropagation();
            props.onIndexChange((props.index - 1 + props.images.length) % props.images.length);
          }}
          className={CHAT_IMAGE_LIGHTBOX_NAV_BUTTON_CLASS + " left-4"}
        >
          <ChevronLeft size={20} aria-hidden="true" />
        </button>
      ) : null}
      <div
        className="relative max-w-full"
        onClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => imageMenu.open(event, current)}
      >
        <img
          src={current.url}
          alt={current.name ?? ""}
          className="block rounded-[18px] object-contain shadow-2xl"
          style={{ maxWidth: "calc(100vw - 64px)", maxHeight: "calc(100vh - 120px)" }}
          draggable={false}
        />
      </div>
      {imageMenu.menu ? (
        <ChatImageContextMenu
          menu={imageMenu.menu}
          onStatusChange={imageMenu.setStatus}
          onClose={imageMenu.close}
        />
      ) : null}
      {props.images.length > 1 ? (
        <button
          type="button"
          aria-label="Next image"
          onClick={(event) => {
            event.stopPropagation();
            props.onIndexChange((props.index + 1) % props.images.length);
          }}
          className={CHAT_IMAGE_LIGHTBOX_NAV_BUTTON_CLASS + " right-4"}
        >
          <ChevronRight size={20} aria-hidden="true" />
        </button>
      ) : null}
    </div>,
    document.body
  );
}

function useChatImageContextMenu(): {
  menu: ChatImageContextMenuState | null;
  open: (event: MouseEvent<HTMLElement>, image: ChatImageActionTarget) => void;
  close: () => void;
  setStatus: (status: ImageMenuStatus) => void;
} {
  const [menu, setMenu] = useState<ChatImageContextMenuState | null>(null);

  useEffect(() => {
    if (!menu || typeof document === "undefined") {
      return undefined;
    }
    const close = () => setMenu(null);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);

  return {
    menu,
    open(event, image) {
      event.preventDefault();
      event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY, image, status: "idle" });
    },
    close() {
      setMenu(null);
    },
    setStatus(status) {
      setMenu((current) => current ? { ...current, status } : current);
    }
  };
}

function ChatImageContextMenu(props: {
  menu: ChatImageContextMenuState;
  onStatusChange: (status: ImageMenuStatus) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  if (typeof document === "undefined") {
    return null;
  }

  const position = contextMenuPosition(props.menu);
  const copyLabel =
    props.menu.status === "copying"
      ? t("agent.image.copying")
      : props.menu.status === "copied"
        ? t("agent.image.copied")
        : t("agent.image.copy");
  const downloadLabel = props.menu.status === "saving" ? t("agent.image.saving") : t("agent.image.download");
  const busy = props.menu.status === "copying" || props.menu.status === "saving";

  const handleDownload = async () => {
    if (busy) {
      return;
    }
    props.onStatusChange("saving");
    const result = await saveImageToFile(props.menu.image);
    if (result === "failed") {
      props.onStatusChange("save-error");
      return;
    }
    props.onClose();
  };

  const handleCopy = async () => {
    if (busy) {
      return;
    }
    props.onStatusChange("copying");
    const copied = await copyImageToClipboard(props.menu.image);
    props.onStatusChange(copied ? "copied" : "copy-error");
    if (copied) {
      closeTimerRef.current = setTimeout(props.onClose, IMAGE_CONTEXT_MENU_CLOSE_MS);
    }
  };

  return createPortal(
    <div
      role="menu"
      aria-label={t("agent.image.menu")}
      className="agent-image-context-menu"
      style={{ left: position.left, top: position.top }}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        className="agent-image-context-menu__item"
        onClick={() => void handleDownload()}
        disabled={busy}
      >
        {downloadLabel}
      </button>
      <button
        type="button"
        role="menuitem"
        className="agent-image-context-menu__item"
        onClick={() => void handleCopy()}
        disabled={busy}
      >
        {copyLabel}
      </button>
      {props.menu.status === "copy-error" || props.menu.status === "save-error" ? (
        <span className="agent-image-context-menu__error">{props.menu.status === "save-error" ? t("agent.image.saveFailed") : t("agent.image.copyFailed")}</span>
      ) : null}
    </div>,
    document.body
  );
}

type ImageSaveStatus = "saved" | "canceled" | "failed";

export async function saveImageToFile(input: ChatImageActionTarget & {
  startDownload?: AttachmentDownloadStarter;
}): Promise<ImageSaveStatus> {
  const desktopSaveImage = !input.startDownload && typeof window !== "undefined" ? window.memmy?.saveImage : undefined;
  if (desktopSaveImage) {
    try {
      // The renderer shares same-origin auth with the displayed image, so fetch the bytes first and hand them to the main process to write to disk, avoiding the 401 the main process would hit accessing gateway media.
      const bytes = await fetchDesktopImageBytes(input.url);
      const result = await desktopSaveImage(bytes
        ? { url: input.url, name: input.name, data: bytes.data, mime: bytes.mime }
        : { url: input.url, name: input.name });
      return result.canceled ? "canceled" : "saved";
    } catch {
      return "failed";
    }
  }

  const downloaded = (input.startDownload ?? startBrowserDownload)(input.url, imageDownloadName(input));
  return downloaded ? "saved" : "failed";
}

async function fetchDesktopImageBytes(url: string): Promise<{ data: Uint8Array; mime?: string } | null> {
  if (typeof fetch !== "function" || !url) {
    return null;
  }
  try {
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) {
      return null;
    }
    const buffer = await response.arrayBuffer();
    if (!buffer.byteLength) {
      return null;
    }
    return {
      data: new Uint8Array(buffer),
      mime: clipboardImageMime(response.headers.get("content-type") ?? undefined) ?? undefined
    };
  } catch {
    return null;
  }
}

export async function copyImageToClipboard(input: ChatImageActionTarget & {
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  clipboard?: ClipboardWriter;
  clipboardItemCtor?: ClipboardItemConstructor;
}): Promise<boolean> {
  const desktopCopyImage = !input.fetcher && !input.clipboard && !input.clipboardItemCtor && typeof window !== "undefined"
    ? window.memmy?.copyImageToClipboard
    : undefined;
  if (desktopCopyImage) {
    try {
      // Prefer fetching the bytes in the renderer and handing them to the main process to write the system clipboard; the main process hitting gateway media directly would 401.
      const bytes = await fetchDesktopImageBytes(input.url);
      await desktopCopyImage(bytes
        ? { url: input.url, name: input.name, data: bytes.data, mime: bytes.mime }
        : { url: input.url, name: input.name });
      return true;
    } catch {
      return false;
    }
  }

  const fetcher = input.fetcher ?? (typeof fetch === "function" ? fetch : undefined);
  const clipboard = input.clipboard ?? (typeof navigator === "undefined" ? undefined : navigator.clipboard);
  const ClipboardItemCtor = input.clipboardItemCtor ?? (typeof ClipboardItem === "undefined" ? undefined : ClipboardItem);
  if (!fetcher || !clipboard?.write || !ClipboardItemCtor) {
    return false;
  }

  try {
    const response = await fetcher(input.url, { credentials: "include" });
    if (!response.ok) {
      return false;
    }
    const blob = await response.blob();
    const mime = clipboardImageMime(blob.type) ?? imageMimeFromName(input.name);
    if (!mime || (ClipboardItemCtor.supports && !ClipboardItemCtor.supports(mime))) {
      return false;
    }
    const clipboardBlob = blob.type === mime ? blob : blob.slice(0, blob.size, mime);
    await clipboard.write([new ClipboardItemCtor({ [mime]: clipboardBlob })]);
    return true;
  } catch {
    return false;
  }
}

function imageTargetFromMedia(item: AgentChatMediaAttachment): ChatImageActionTarget {
  return { url: item.url ?? "", name: item.name };
}

function imageDownloadName(image: ChatImageActionTarget): string {
  const raw = image.name || image.url.split(/[?#]/u)[0]?.split(/[\\/]/u).pop() || "image";
  return /\.[a-z0-9]{2,5}$/iu.test(raw) ? raw : `${raw}.png`;
}

function clipboardImageMime(type: string | undefined): string | null {
  const mime = String(type ?? "").split(";")[0]?.trim().toLowerCase();
  return mime?.startsWith("image/") ? mime : null;
}

function imageMimeFromName(name: string | undefined): string | null {
  const extension = name?.split(/[?#]/u)[0]?.toLowerCase().match(/\.(png|jpe?g|webp|gif)$/u)?.[1];
  if (!extension) return null;
  if (extension === "jpg") return "image/jpeg";
  return `image/${extension}`;
}

function deliveredFileMenuPosition(menu: { x: number; y: number }): { left: number; top: number } {
  const width = 160;
  const height = 132;
  if (typeof window === "undefined") {
    return { left: menu.x, top: menu.y };
  }
  return {
    left: Math.max(IMAGE_CONTEXT_MENU_MARGIN, Math.min(menu.x, window.innerWidth - width - IMAGE_CONTEXT_MENU_MARGIN)),
    top: Math.max(IMAGE_CONTEXT_MENU_MARGIN, Math.min(menu.y, window.innerHeight - height - IMAGE_CONTEXT_MENU_MARGIN))
  };
}

function contextMenuPosition(menu: ChatImageContextMenuState): { left: number; top: number } {
  if (typeof window === "undefined") {
    return { left: menu.x, top: menu.y };
  }
  return {
    left: Math.max(IMAGE_CONTEXT_MENU_MARGIN, Math.min(menu.x, window.innerWidth - IMAGE_CONTEXT_MENU_WIDTH - IMAGE_CONTEXT_MENU_MARGIN)),
    top: Math.max(IMAGE_CONTEXT_MENU_MARGIN, Math.min(menu.y, window.innerHeight - IMAGE_CONTEXT_MENU_HEIGHT - IMAGE_CONTEXT_MENU_MARGIN))
  };
}

function handleImageCopyShortcut(event: ReactKeyboardEvent<HTMLElement>, image: ChatImageActionTarget) {
  if (!isImageCopyKeyboardEvent(event) || hasSelectedText()) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  void copyImageToClipboard(image);
}

function isImageCopyKeyboardEvent(event: Pick<KeyboardEvent | ReactKeyboardEvent<HTMLElement>, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "c";
}

function hasSelectedText(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  return Boolean(window.getSelection()?.toString());
}

function StructuredMediaAttachment(props: {
  item: AgentChatMediaAttachment;
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
  tone?: "assistant" | "user";
}) {
  const [actionState, setActionState] = useState<"idle" | "working" | "error">("idle");
  const [copiedTarget, setCopiedTarget] = useState<AttachmentCopyTarget | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const { t } = useTranslation();
  const label = attachmentDisplayName(props.item);
  const extensionLabel = splitAgentAttachmentName(label).extensionLabel;
  const handleAttachmentAction = async () => {
    if (actionState === "working") return;
    setActionState("working");
    setCopiedTarget(null);
    const result = await runAttachmentAction({
      path: props.item.path,
      url: props.item.url,
      name: props.item.name,
      label,
      artifactClient: props.artifactClient,
      previewInApp: props.onPreviewFile,
    });
    setActionState(result === "failed" ? "error" : "idle");
  };

  const handleCopy = async (target: AttachmentCopyTarget, value: string) => {
    const copied = await writeClipboardText(value);
    if (copied) setCopiedTarget(target);
  };

  return (
    <span className="agent-delivered-file">
      <AgentAttachmentCard
        kind="file"
        name={label}
        subline={extensionLabel}
        title={props.item.path ?? props.item.name ?? props.item.url ?? undefined}
        onClick={() => void handleAttachmentAction()}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setMenu({ x: event.clientX, y: event.clientY });
        }}
        disabled={actionState === "working"}
        busyLabel={t("agent.attachment.opening")}
        error={actionState === "error"}
        align={props.tone === "user" ? "right" : "left"}
      />
      {menu ? (
        <DeliveredFileContextMenu
          menu={menu}
          item={props.item}
          label={label}
          artifactClient={props.artifactClient}
          onClose={() => setMenu(null)}
          onError={() => setActionState("error")}
        />
      ) : null}
      {actionState === "error" ? (
        <AttachmentActionError path={props.item.path} url={props.item.url} copiedTarget={copiedTarget} onCopy={(target, value) => void handleCopy(target, value)} />
      ) : null}
    </span>
  );
}

function DeliveredFileContextMenu(props: {
  menu: { x: number; y: number };
  item: AgentChatMediaAttachment;
  label: string;
  artifactClient?: AgentArtifactClient | null;
  onClose: () => void;
  onError: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const close = () => props.onClose();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") props.onClose();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [props]);

  if (typeof document === "undefined") {
    return null;
  }

  const position = deliveredFileMenuPosition(props.menu);

  const run = async (action: "open" | "reveal" | "save") => {
    if (busy) return;
    setBusy(true);
    const ok = await runDeliveredFileMenuAction({
      action,
      item: props.item,
      label: props.label,
      artifactClient: props.artifactClient
    });
    setBusy(false);
    if (!ok) {
      props.onError();
    }
    props.onClose();
  };

  return createPortal(
    <div
      role="menu"
      aria-label={t("agent.attachment.menu")}
      className="agent-image-context-menu agent-file-context-menu"
      style={{ left: position.left, top: position.top }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button type="button" role="menuitem" className="agent-image-context-menu__item" disabled={busy} onClick={() => void run("open")}>{t("agent.attachment.open")}</button>
      <button type="button" role="menuitem" className="agent-image-context-menu__item" disabled={busy || !props.item.path} onClick={() => void run("reveal")}>{t("agent.attachment.reveal")}</button>
      <button type="button" role="menuitem" className="agent-image-context-menu__item" disabled={busy} onClick={() => void run("save")}>{t("agent.attachment.saveAs")}</button>
    </div>,
    document.body
  );
}

export async function runDeliveredFileMenuAction(input: {
  action: "open" | "reveal" | "save";
  item: AgentChatMediaAttachment;
  label: string;
  artifactClient?: AgentArtifactClient | null;
}): Promise<boolean> {
  let path = input.item.path;
  let url = input.item.url;
  let name = input.item.name ?? input.label;
  if (path && input.artifactClient) {
    try {
      const fresh = await input.artifactClient.resolveArtifact(path);
      path = fresh.path;
      url = fresh.media_url ?? url;
      name = fresh.name ?? name;
    } catch {
      // Keep the original path and continue with the requested action.
    }
  }

  if (input.action === "open") {
    if (path && input.artifactClient) {
      try {
        await input.artifactClient.openArtifact(path);
        return true;
      } catch {
        return false;
      }
    }
    const result = await runAttachmentAction({
      path,
      url,
      name,
      label: input.label,
      artifactClient: input.artifactClient
    });
    return result !== "failed";
  }

  if (input.action === "reveal") {
    if (!path || !input.artifactClient) return false;
    try {
      await input.artifactClient.revealArtifact(path);
      return true;
    } catch {
      return false;
    }
  }

  const saveName = deliveredFileSaveName(input.label, name, path, url);
  if (!url) return false;
  const saveFile = typeof window !== "undefined" ? window.memmy?.saveFile : undefined;
  if (saveFile) {
    const bytes = await fetchAttachmentBytes(url);
    try {
      await saveFile(bytes
        ? { url, name: saveName, data: bytes.data, mime: bytes.mime }
        : { url, name: saveName });
      return true;
    } catch {
      return false;
    }
  }
  return startBrowserDownload(url, saveName);
}

export function deliveredFileSaveName(visibleName: string, itemName?: string, resolvedPath?: string, mediaUrl?: string): string {
  const candidates = [visibleName, itemName, resolvedPath, mediaUrl].map(fileNameCandidate).filter(Boolean);
  const readable = candidates.find((name) => !isOpaqueFileToken(name));
  const chosen = readable || humanNameFromMediaToken(candidates.find(isOpaqueFileToken) ?? "") || "download";
  if (/\.[A-Za-z0-9]{1,8}$/u.test(chosen)) return chosen;
  const extension = candidates.map((name) => name.match(/(\.[A-Za-z0-9]{1,8})$/u)?.[1] ?? "").find(Boolean) ?? "";
  return `${chosen}${extension}`;
}

function fileNameCandidate(value: string | undefined): string {
  return value?.split(/[?#]/u)[0]?.split(/[\\/]/u).pop()?.trim() || "";
}

function isOpaqueFileToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{16,}$/u.test(value.replace(/\.[A-Za-z0-9]{1,8}$/u, ""));
}

function humanNameFromMediaToken(value: string): string {
  const token = value.replace(/\.[A-Za-z0-9]{1,8}$/u, "");
  if (!/^[A-Za-z0-9_-]{16,}$/u.test(token)) return "";
  try {
    const normalized = token.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(normalized.length + (4 - normalized.length % 4) % 4, "=");
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    const text = new TextDecoder().decode(bytes);
    const file = text.split(/[\\/]/u).pop()?.trim().replace(/^[0-9a-f]{6,}-/iu, "") ?? "";
    return file.includes("\u0000") ? "" : file;
  } catch {
    return "";
  }
}

async function fetchAttachmentBytes(url: string): Promise<{ data: Uint8Array; mime?: string } | null> {
  if (typeof fetch !== "function" || !url) return null;
  try {
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) return null;
    const buffer = await response.arrayBuffer();
    if (!buffer.byteLength) return null;
    return {
      data: new Uint8Array(buffer),
      mime: response.headers.get("content-type")?.split(";")[0]?.trim() || undefined
    };
  } catch {
    return null;
  }
}

function AgentActivityCluster(props: {
  onAnswerQuestion?: AgentThreadMessagesProps["onAnswerQuestion"];
  activityKey: string;
  bodyId: string;
  messages: AgentChatMessage[];
  taskPlan?: AgentTaskPlanState | null;
  taskPlanRunActive?: boolean;
  pluginInteractionStatus?: AgentThreadMessagesProps["pluginInteractionStatus"];
  isRunning: boolean;
  stoppedByUser: boolean;
  open: boolean;
  onToggle: () => void;
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
  onOpenActivityFile?: (file: ActivityPreviewFile) => void;
  /**
   * Who was asked for help inside this process: the request card and the other side's execution process, at the end
   * of the process body.
   */
  assistRun?: ReactNode;
}) {
  const { t } = useTranslation();
  const segments = useMemo(() => {
    const ordinary = buildActivitySegments(props.messages, t);
    return props.taskPlan?.plan_id ? embedTaskPlanInSegments(ordinary, props.taskPlan, t) : ordinary;
  }, [props.messages, props.taskPlan, t]);
  const headerLabel = activityHeaderLabel(props.messages, props.isRunning, props.stoppedByUser, t);
  const Chevron = props.open ? ChevronDown : ChevronRight;

  return (
    <div className={`agent-activity-cluster flex min-w-0 justify-start${props.isRunning ? " agent-activity-cluster--running" : ""}${props.open ? " agent-activity-cluster--open" : ""}`}>
      <div className="min-w-0 w-full">
        <button
          type="button"
          aria-expanded={props.open}
          aria-controls={props.bodyId}
          data-activity-key={props.activityKey}
          onClick={props.onToggle}
          className="agent-activity-cluster__toggle inline-flex max-w-full min-w-0 cursor-pointer list-none items-center text-left"
        >
          <span className="min-w-0 truncate">{headerLabel}</span>
          <Chevron data-icon={props.open ? "chevron-down" : "chevron-right"} size={12} className="shrink-0" />
        </button>
        {props.open && (
          <div id={props.bodyId} className="agent-activity-cluster__body min-w-0">
            {/* Segments preserve chronological order (thought → tool-group →
                draft → ...) inside ONE collapsible body per process run,
                matching Cursor's "Worked for Xm" wrapper: while the turn runs
                everything reads in place with its own natural style (thoughts
                muted, tool rows one-liners, drafts in answer typography); when
                the turn ends the single header folds the whole run. Superseded
                thoughts and tool groups auto-fold to one line as the loop
                moves past them — nothing is ever deleted. */}
            {segments.map((segment, index) => (
              <ActivitySegmentBlock
                key={segment.key}
                onAnswerQuestion={props.onAnswerQuestion}
                segment={segment}
                t={t}
                isLive={props.isRunning && index === segments.length - 1}
                runActive={props.taskPlanRunActive === true}
                isOnlySegment={segments.length === 1}
                artifactClient={props.artifactClient}
                onPreviewFile={props.onPreviewFile}
                onOpenActivityFile={props.onOpenActivityFile}
              />
            ))}
            {props.assistRun}
            {props.pluginInteractionStatus ? <ProcessInteractionStatusLine status={props.pluginInteractionStatus} /> : null}
          </div>
        )}
      </div>
    </div>
  );
}

function ProcessInteractionStatusLine(props: { status: NonNullable<AgentThreadMessagesProps["pluginInteractionStatus"]> }) {
  return <div className="agent-question-answer agent-question-answer--review"
    role="status" data-waiting-input-anchor={props.status.awaiting ? "plugin" : undefined}>
    <MessageCircleQuestionMark size={14} aria-hidden="true" />
    <span className="agent-question-answer--review__label">{props.status.label}</span>
  </div>;
}

function ActivitySegmentBlock(props: {
  onAnswerQuestion?: AgentThreadMessagesProps["onAnswerQuestion"];
  segment: ActivitySegment;
  t: Translate;
  isLive?: boolean;
  runActive?: boolean;
  isOnlySegment?: boolean;
  artifactClient?: AgentArtifactClient | null;
  onPreviewFile?: InAppFilePreviewHandler;
  onOpenActivityFile?: (file: ActivityPreviewFile) => void;
}) {
  const { segment } = props;
  if (segment.type === "taskPlan") {
    return <AgentTaskPlanBar plan={segment.plan} embeddedInProcess runActive={props.runActive === true} />;
  }
  if (segment.type === "question") {
    const card = readAgentQuestionCard(segment.message.agentUi)!;
    return <AgentQuestionCard card={card} processView
      response={normalizeAgentQuestionResponse(segment.message.questionResponse)}
      interrupted={segment.message.questionInterrupted || segment.message.stoppedByUser || normalizeAgentQuestionResponse(segment.message.questionResponse)?.cancelled}
      onSubmit={props.onAnswerQuestion ? (answer) => props.onAnswerQuestion!(card, answer) : undefined} />;
  }
  if (segment.type === "thought") {
    return <ThoughtSegmentBlock text={segment.text} isLive={props.isLive === true} isOnlySegment={props.isOnlySegment === true} t={props.t} />;
  }
  if (segment.type === "narration") {
    return <NarrationSegmentBlock text={segment.text} muted={segment.muted === true} isLive={props.isLive === true} artifactClient={props.artifactClient} onPreviewFile={props.onPreviewFile} />;
  }
  return <ToolGroupSegmentBlock segment={segment} t={props.t} isLive={props.isLive === true} onOpenActivityFile={props.onOpenActivityFile} />;
}

/**
 * Thought prose flows in full while it is the live step; once the loop moves
 * past it in a multi-segment run, it folds to the one-line "Thought briefly"
 * row. A single thought reuses the cluster toggle instead of nesting a second
 * identical control.
 */
function ThoughtSegmentBlock(props: { text: string; isLive: boolean; isOnlySegment: boolean; t: Translate }) {
  const followAlong = useFollowAlongOpen(props.isLive);
  const open = props.isOnlySegment || followAlong.open;
  const showToggle = !props.isOnlySegment && (!props.isLive || !open);
  return (
    <div className="agent-activity-segment agent-activity-segment--thought">
      {showToggle ? (
        <button
          type="button"
          aria-expanded={open}
          className="agent-narration-block__toggle"
          onClick={() => followAlong.onToggle(!open)}
        >
          <span className="agent-narration-block__label">{props.t("agent.activity.thoughtBriefly")}</span>
          {open
            ? <ChevronDown size={12} aria-hidden="true" className="agent-narration-block__chevron" />
            : <ChevronRight size={12} aria-hidden="true" className="agent-narration-block__chevron" />}
        </button>
      ) : null}
      {open ? (
        <div className="agent-activity-segment__body">
          <ReasoningMarkdown text={props.text} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Follow-along expansion: a segment is expanded while it is the turn's live
 * (latest) step, then auto-collapses once a newer segment supersedes it —
 * unless the user has toggled it manually. This mirrors the cluster-level
 * auto-collapse behavior so the running turn reads top-down like Cursor:
 * current step open, past steps folded to one line.
 */
function useFollowAlongOpen(isLive: boolean): { open: boolean; onToggle: (next: boolean) => void } {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  return {
    open: manualOpen ?? isLive,
    onToggle: (next: boolean) => setManualOpen(next)
  };
}

const NARRATION_COLLAPSE_MIN_CHARS = 420;
const NARRATION_COLLAPSE_MIN_LINES = 7;

/**
 * Cumulative progress reports (the agent rewriting its whole plan each round)
 * are the only drafts worth folding — short transitional lines must stay
 * readable in place, because collapsing text the user just read is far more
 * jarring than the few lines it saves.
 */
function isLongNarration(text: string): boolean {
  return text.length > NARRATION_COLLAPSE_MIN_CHARS || text.split("\n").length > NARRATION_COLLAPSE_MIN_LINES;
}

/**
 * A mid-turn draft, rendered exactly where and how it streamed: full answer
 * typography, no dimming, no movement while it is the live step. Long drafts
 * (the agent writing half an answer, then abandoning it for more tool work)
 * fold only AFTER the loop moves past them — same follow-along rhythm as
 * thoughts, so text never collapses while the user is still reading it. The
 * fold row is nothing but the draft's own first line: no badges, no meta
 * commentary — the content speaks for itself.
 */
function NarrationSegmentBlock(props: { text: string; muted?: boolean; isLive: boolean; artifactClient?: AgentArtifactClient | null; onPreviewFile?: InAppFilePreviewHandler }) {
  const { open: followOpen, onToggle } = useFollowAlongOpen(props.isLive);
  const long = isLongNarration(props.text);
  const open = !long || followOpen;
  return (
    <div className={`agent-activity-segment agent-activity-segment--narration${props.muted ? " agent-activity-segment--narration-muted" : ""}`}>
      {long && !props.isLive && !open ? (
        // Collapsed: the draft's own first line is the whole affordance. Once
        // expanded there is NO residual header row — the prose stands alone
        // (fold the whole "Worked for" cluster to tuck it away again).
        <button
          type="button"
          aria-expanded={false}
          className="agent-narration-block__toggle"
          onClick={() => onToggle(true)}
        >
          <span className="agent-narration-block__preview">{narrationPreviewLine(props.text)}</span>
          <ChevronRight size={12} aria-hidden="true" className="agent-narration-block__chevron" />
        </button>
      ) : null}
      {open ? (
        <AgentMessageContent content={props.text} artifactClient={props.artifactClient} onPreviewFile={props.onPreviewFile} />
      ) : null}
    </div>
  );
}

function narrationPreviewLine(text: string): string {
  const firstLine = text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  const plain = firstLine.replace(/[*_#>`]/gu, "").trim();
  return plain || "…";
}

function ToolGroupSegmentBlock(props: { segment: ActivityToolGroupSegment; t: Translate; isLive: boolean; onOpenActivityFile?: (file: ActivityPreviewFile) => void }) {
  const { segment } = props;

  const { open, onToggle } = useFollowAlongOpen(props.isLive);
  const content = (
    <div className="agent-activity-segment__items">
      {segment.items.map((item) => {
        if (item.type === "context") {
          return <ActivityContextLine key={item.key} text={item.text} />;
        }
        if (item.type === "toolStep") {
          return <TraceLine key={item.key} item={item} t={props.t} onOpenActivityFile={props.onOpenActivityFile} />;
        }
        return <FileEditLine key={item.key} edit={item.edit} t={props.t} onOpenActivityFile={props.onOpenActivityFile} />;
      })}
    </div>
  );

  if (segment.items.length <= 1) {
    // A group header exists to summarize and collapse MANY steps. For a single
    // step the row itself is the summary (icon + verb + detail + its own
    // expandable details), so a header above it would just duplicate the row.
    return (
      <div className="agent-activity-segment agent-activity-segment--tool-group">
        {content}
      </div>
    );
  }

  return (
    <details
      className="agent-activity-segment agent-activity-segment--tool-group agent-activity-tool-group-details"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (next !== open) onToggle(next);
      }}
    >
      <summary className="agent-activity-tool-group-details__summary">
        <ToolGroupSegmentLabel segment={segment} />
        <ChevronRight size={12} aria-hidden="true" className="agent-activity-tool-group-details__chevron" />
      </summary>
      <div className="agent-activity-tool-group-details__body">
        {content}
      </div>
    </details>
  );
}

/**
 * Icon policy, one rule: fold/meta rows (cluster header, thought label, group
 * summaries, draft previews) are plain text; only concrete action rows (each
 * tool call / file edit) carry a category icon. Icons mark real actions.
 */
function ToolGroupSegmentLabel(props: { segment: ActivityToolGroupSegment }) {
  const { segment } = props;

  return (
      <p className="agent-activity-segment__label">
        <span>{segment.label}</span>
        {segment.added > 0 || segment.deleted > 0 ? (
          <span className="agent-activity-diff ml-2 inline-flex items-center gap-1 whitespace-nowrap tabular-nums">
            {segment.added > 0 ? <span className="text-status-success">+{segment.added}</span> : null}
            {segment.deleted > 0 ? <span className="text-status-error">-{segment.deleted}</span> : null}
          </span>
        ) : null}
      </p>
  );
}

/**
 * Expanded tool payload. The clickable row above is already the summary, so
 * the card only shows raw input/output as one bordered code card — arguments
 * dimmed, result normal — with no form labels. This single
 * generic shape works for any tool, however exotic its payload.
 */
function ToolDetailRows(props: { item: ActivityToolStepItem; t: Translate; onOpenActivityFile?: (file: ActivityPreviewFile) => void }) {
  const sections = props.item.details.filter((detail) => detail.value.trim().length > 0);
  if (!sections.length) {
    return null;
  }
  return (
    <div className="agent-activity-tool-card">
      {sections.map((detail, index) => (
        <div
          key={`${detail.label}:${index}`}
          data-detail={detail.label.toLowerCase()}
          className="agent-activity-tool-card__section"
        >
          {detail.label === "Result" && props.item.event.output_file && props.item.event.display_text === undefined ? (
            <div>
              <button type="button" className="agent-activity-file-link agent-activity-output-file" data-activity-file-path={props.item.event.output_file.path}
                onClick={() => props.onOpenActivityFile?.({ path: props.item.event.output_file!.path, name: props.item.event.output_file!.name })}>
                <FileText size={14} aria-hidden="true" />
                <span>{props.item.event.output_file.name}</span>
                <span>({props.item.event.output_file.sizeBytes.toLocaleString()} B)</span>
              </button>
              <p className="agent-activity-output-file__notice">{props.t("agent.activity.savedOutput")}</p>
            </div>
          ) : <pre className="agent-activity-tool-card__value">{detail.value}</pre>}
        </div>
      ))}
    </div>
  );
}

function clusterHasToolActivity(messages: AgentChatMessage[]): boolean {
  return messages.some((message) => (
    Boolean(message.toolEvents?.length)
    || Boolean(message.fileEdits?.length)
    || (message.kind === "trace" && Boolean(message.traces?.length))
    // Drafts are produced work, not just thinking — a run containing them
    // reads "Worked for Xs", never "Thought for Xs".
    || message.kind === "narration"
  ));
}

function activityHeaderLabel(
  messages: AgentChatMessage[],
  isRunning: boolean,
  stoppedByUser: boolean,
  t: Translate
): string {
  if (isRunning) {
    // "Thinking" is reserved for pure reasoning; as soon as the run contains
    // tools or drafts it is genuinely working, and the label says so.
    return clusterHasToolActivity(messages) ? t("agent.activity.working") : t("agent.activity.thinking");
  }
  if (stoppedByUser) {
    return t("agent.activity.stopped");
  }
  const hasToolActivity = clusterHasToolActivity(messages);
  const timestamps = messages
    .map((message) => message.createdAt)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const elapsedMs = timestamps.length >= 2 ? Math.max(...timestamps) - Math.min(...timestamps) : 0;
  if (elapsedMs < 1000) {
    return hasToolActivity ? t("agent.activity.workedBriefly") : t("agent.activity.thoughtBriefly");
  }
  const duration = formatActivityDuration(elapsedMs);
  return hasToolActivity ? t("agent.activity.workedFor", { duration }) : t("agent.activity.thoughtFor", { duration });
}

function formatActivityDuration(elapsedMs: number): string {
  const totalSeconds = Math.max(1, Math.round(elapsedMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes <= 0) {
    return `${seconds}s`;
  }
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function ActivityContextLine(props: { text: string }) {
  return (
    <div className={`agent-activity-timeline-item agent-activity-timeline-item--thought ${ACTIVITY_CONTEXT_LINE_CLASS}`}>
      <ReasoningMarkdown text={props.text} />
    </div>
  );
}

const TRACE_CATEGORY_ICONS: Record<ToolTraceCategory, ComponentType<SVGProps<SVGSVGElement> & { size?: number }>> = {
  shell: Terminal,
  read: FileText,
  grep: Search,
  glob: Compass,
  list: ListTree,
  edit: Pencil,
  write: FilePlus2,
  delete: Trash2,
  search: Search,
  web: Globe,
  browser: Globe,
  task: FileCode2,
  mcp: Wand2,
  image: ImageIcon,
  notebook: Notebook,
  generic: Wand2
};

/**
 * Tool failures inside the process timeline are the agent's own trial-and-error
 * (missing dependency, bad argument, then it adapts). They render neutrally and
 * keep the raw error behind the expandable card; only a turn-level failure
 * (AgentModelErrorNotice) is allowed to look like an alert.
 */
function visibleActivityFile(file: ActivityPreviewFile | null, text: string): ActivityPreviewFile | null {
  if (!file || !text.includes(file.name)) return null;
  return file;
}

function ActivityFileControl(props: {
  file: ActivityPreviewFile | null;
  className: string;
  onOpen?: (file: ActivityPreviewFile) => void;
  children: ReactNode;
}) {
  if (!props.file || !props.onOpen) {
    return <span className={props.className}>{props.children}</span>;
  }
  const file = props.file;
  return (
    <button
      type="button"
      className={`agent-activity-file-link ${props.className}`}
      title={file.path}
      data-activity-file-path={file.path}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        props.onOpen?.(file);
      }}
    >
      {props.children}
    </button>
  );
}

function TraceLine(props: { item: ActivityToolStepItem; t: Translate; onOpenActivityFile?: (file: ActivityPreviewFile) => void }) {
  const toolCallId = props.item.event.ui_tool_call_id ?? props.item.event.call_id;
  const hasInteractionRow = useHasCompletedPluginInteraction(toolCallId);
  return <>{!hasInteractionRow || isPluginToolFailure(props.item.event) ? <BaselineTraceLine {...props} /> : null}
    <PluginToolActivity toolCallId={toolCallId} /></>;
}
function BaselineTraceLine(props: { item: ActivityToolStepItem; t: Translate; onOpenActivityFile?: (file: ActivityPreviewFile) => void }) {
  const tasks = useContext(SubagentTasksContext);
  const subagent = isSubagentToolEvent(props.item.event);
  const taskId = subagentTaskIdForToolEvent(props.item.event);
  const task = taskId ? tasks.find(candidate => candidate.taskId === taskId) : undefined;
  const active = task?.state === "running";
  const status = task ? props.t(`home.subagents.${active ? "working" : task.state}`) : undefined;
  const detail = task?.label ?? props.item.detail;
  const pluginLabel = usePluginCapabilityLabel(props.item.event);
  const question = toolEventName(props.item.event) === "ask_question";
  const actionLabel = question ? props.t("home.question.asked") : pluginLabel;
  const category = props.item.category;
  const Icon = TRACE_CATEGORY_ICONS[category] ?? Wand2;
  const file = props.onOpenActivityFile
    ? visibleActivityFile(activityPreviewFileFromToolEvent(props.item.event), props.item.detail)
    : null;
  const summary = (
    <>
      {subagent ? <AgentSubagentIcon active={active} /> : <Icon size={13} aria-hidden="true" className="agent-activity-timeline-item__icon" />}
      <div className="agent-activity-timeline-item__body">
        <p className="agent-activity-timeline-item__line">
          {actionLabel ? <span className="agent-activity-timeline-item__verb">{actionLabel}{isPluginToolFailure(props.item.event) ? ` · ${props.t("plugin.ui.task.failed")}` : ""}</span>
            : props.item.verb ? <span className="agent-activity-timeline-item__verb">{isPluginToolFailure(props.item.event) ? props.t("plugin.ui.task.failed") : props.item.verb}</span> : null}
          {!actionLabel && detail ? (
            <ActivityFileControl file={file} className="agent-activity-timeline-item__detail" onOpen={props.onOpenActivityFile}>
              {detail}
            </ActivityFileControl>
          ) : null}
          {status && !active ? <span className="agent-activity-timeline-item__detail">{status}</span> : null}
        </p>
      </div>
    </>
  );
  const className = `agent-activity-timeline-item agent-activity-timeline-item--tool agent-activity-timeline-item--${category}${active ? " agent-subagent-row--busy" : ""}`;
  if (props.item.details.length > 0) {
    return (
      <details className={`${className} agent-activity-tool-details`} aria-busy={active || undefined} title={status}>
        <summary className="agent-activity-tool-details__summary">
          {summary}
          <ChevronRight size={12} aria-hidden="true" className="agent-activity-tool-details__chevron" />
        </summary>
        <ToolDetailRows item={props.item} t={props.t} onOpenActivityFile={props.onOpenActivityFile} />
      </details>
    );
  }
  return (
    <div className={className} aria-busy={active || undefined} title={status}>
      {summary}
    </div>
  );
}

function FileEditLine(props: { edit: AgentFileEdit; t: Translate; onOpenActivityFile?: (file: ActivityPreviewFile) => void }) {
  const status = props.edit.status ?? "editing";
  const isError = status === "error";
  const isDone = status === "done";
  const isUnchanged = isDone && props.edit.unchanged === true;
  const labelKey = isError
    ? "agent.activity.failed"
    : isUnchanged
      ? "agent.activity.unchanged"
      : isDone
        ? "agent.activity.edited"
        : "agent.activity.editing";
  const target = props.edit.path || "pending file edit";
  const added = props.edit.added ?? 0;
  const deleted = props.edit.deleted ?? 0;
  const hasDiff = !isUnchanged && !props.edit.binary && (added > 0 || deleted > 0);
  return (
    <div className="agent-activity-timeline-item agent-activity-timeline-item--file-edit agent-activity-timeline-item--edit">
      <Pencil size={13} aria-hidden="true" className="agent-activity-timeline-item__icon" />
      <div className="agent-activity-timeline-item__body">
        <p className="agent-activity-timeline-item__line">
          <ActivityFileControl
            file={props.onOpenActivityFile ? visibleActivityFile(activityPreviewFileFromEdit(props.edit), props.t(labelKey, { item: target })) : null}
            className="agent-activity-timeline-item__verb"
            onOpen={props.onOpenActivityFile}
          >
            {props.t(labelKey, { item: target })}
          </ActivityFileControl>
          {hasDiff ? (
            <span className="agent-activity-diff ml-2 inline-flex items-center gap-1 whitespace-nowrap font-normal tabular-nums">
              {added > 0 ? <span className="text-status-success">+{added}</span> : null}
              {deleted > 0 ? <span className="text-status-error">-{deleted}</span> : null}
            </span>
          ) : null}
          {props.edit.binary ? <span className="ml-2 text-text-ink/40">binary</span> : null}
        </p>
        <p className="agent-activity-timeline__status sr-only">
          {isUnchanged ? "unchanged" : `${status} · ${props.edit.binary ? "binary" : `+${added} / -${deleted}`}`}
        </p>
        {props.edit.error && <p className="agent-activity-timeline-item__note">{props.edit.error}</p>}
      </div>
    </div>
  );
}

type ActivityRenderItem = ActivityContextItem | ActivityToolStepItem | ActivityFileEditItem;

interface ActivityContextItem {
  type: "context";
  source: "reasoning" | "content";
  text: string;
  key: string;
}

interface ActivityToolStepItem {
  type: "toolStep";
  line: string;
  verb: string;
  detail: string;
  category: ToolTraceCategory;
  event: AgentToolProgressEvent;
  details: ActivityToolDetail[];
  key: string;
}

interface ActivityToolDetail {
  label: string;
  value: string;
}

interface ActivityFileEditItem {
  type: "fileEdit";
  edit: AgentFileEdit;
  key: string;
}

interface ActivityThoughtSegment {
  type: "thought";
  key: string;
  text: string;
}

/**
 * Mid-turn assistant draft (`kind: "narration"`): part of the per-run process
 * timeline, rendered verbatim in answer typography where it streamed.
 */
interface ActivityNarrationSegment {
  type: "narration";
  key: string;
  text: string;
  /**
   * The narration of the assist round: rendered in the gray of process text, the same level as thinking and tool
   * rows.
   */
  muted?: boolean;
}

interface ActivityToolGroupSegment {
  type: "toolGroup";
  key: string;
  label: string;
  added: number;
  deleted: number;
  items: ActivityRenderItem[];
}

type ActivitySegment = ActivityThoughtSegment | ActivityNarrationSegment | ActivityToolGroupSegment
  | { type: "question"; key: string; message: AgentChatMessage }
  | { type: "taskPlan"; key: string; plan: AgentTaskPlanState };

function isTaskPlanToolEvent(event: AgentToolProgressEvent): boolean {
  return toolEventName(event) === "create_task_plan" || toolEventName(event) === "update_task_plan";
}

function isTaskPlanActivationEvent(event: AgentToolProgressEvent): boolean {
  return isTaskPlanToolEvent(event) || toolEventName(event) === "get_task_plan";
}

/** A plan stays at its creation step while updates change that card in place. */
function taskPlanActivityIndex(units: AgentDisplayUnit[], plan: AgentTaskPlanState): number {
  let anchor = -1;
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    if (unit?.type !== "activity") continue;
    if (unit.messages.some((message) => (message.toolEvents ?? []).some((event) => {
      if (toolEventName(event) !== "create_task_plan") return false;
      let args: unknown = event.arguments ?? event.function?.arguments;
      if (typeof args === "string") { try { args = JSON.parse(args); } catch { return false; } }
      return args != null && typeof args === "object" && !Array.isArray(args)
        && (args as { title?: unknown }).title === plan.title;
    }))) anchor = index;
  }
  if (anchor >= 0) return anchor;
  if (plan.status !== "active" && plan.status !== "blocked") return -1;
  for (let index = units.length - 1; index >= 0; index -= 1) {
    const unit = units[index];
    if (unit?.type === "activity" && unit.stoppedByUser) return index;
  }
  return -1;
}

export function shouldEmbedTaskPlanInProcess(
  messages: AgentChatMessage[], chatScopeKey: string, plan: AgentTaskPlanState | null, isRunning: boolean
): boolean {
  if (!plan?.plan_id) return false;
  const units = buildAgentDisplayUnits(messages, { chatScopeKey });
  return taskPlanActivityIndex(units, plan) >= 0;
}

function embedTaskPlanInSegments(segments: ActivitySegment[], plan: AgentTaskPlanState, t: Translate): ActivitySegment[] {
  const result: ActivitySegment[] = [];
  let inserted = false;
  for (const segment of segments) {
    if (segment.type !== "toolGroup") { result.push(segment); continue; }
    let ordinary: ActivityRenderItem[] = [];
    let part = 0;
    const flush = () => {
      if (!ordinary.length) return;
      const label = toolGroupLabel(ordinary, t);
      result.push({ ...segment, key: `${segment.key}:part:${part++}`, items: ordinary,
        label: label.text, added: label.added, deleted: label.deleted });
      ordinary = [];
    };
    for (const item of segment.items) {
      if (item.type !== "toolStep" || !isTaskPlanToolEvent(item.event)) { ordinary.push(item); continue; }
      flush();
      if (!inserted && toolEventName(item.event) === "create_task_plan") {
        const label = toolGroupLabel([item], t);
        result.push({ ...segment, key: `${segment.key}:create`, items: [item],
          label: label.text, added: label.added, deleted: label.deleted });
        result.push({ type: "taskPlan", key: `plan:${plan.plan_id}`, plan });
        inserted = true;
      }
    }
    flush();
  }
  if (!inserted) result.push({ type: "taskPlan", key: `plan:${plan.plan_id}`, plan });
  return result;
}

/**
 * Walk activity messages in chronological (arrival) order and emit alternating
 * "thought" / "tool group" segments — this is the concrete implementation of
 * Cursor's reasoning→tool→reasoning→tool alternation. Splitting the underlying
 * `AgentDisplayUnit` by category (an earlier, wrong approach) instead produced
 * a wall of disconnected collapsed headers; this keeps everything inside ONE
 * cluster body so the natural sequence reads as continuous prose.
 */
function buildActivitySegments(messages: AgentChatMessage[], t: Translate): ActivitySegment[] {
  const segments: ActivitySegment[] = [];
  const hasQuestion = messages.some((message) => Boolean(readAgentQuestionCard(message.agentUi)));
  messages.forEach((message, messageIndex) => {
    const messageKey = message.id || `message-${messageIndex}`;
    // The result body is not shown: the user wants the answer the model wrote from it, and this message exists only
    // as one link in the process.
    if (isAssistResultMessage(message)) return;
    if (message.reasoning) {
      segments.push({ type: "thought", key: `${messageKey}:thought`, text: message.reasoning });
    }
    if (readAgentQuestionCard(message.agentUi)) {
      segments.push({ type: "question", key: `${messageKey}:question`, message });
      return;
    }
    if (message.kind === "narration") {
      if (message.content.trim()) {
        segments.push({
          type: "narration",
          key: `${messageKey}:narration`,
          text: message.content,
          ...(message.assistNarration ? { muted: true } : {})
        });
      }
      return;
    }
    const toolItems = traceRenderItemsForMessage(message, messageKey).filter((item) => !(hasQuestion
      && item.type === "toolStep" && toolEventName(item.event) === "ask_question"));
    const fileEditItems: ActivityFileEditItem[] = (message.fileEdits ?? []).map((edit, index) => ({
      type: "fileEdit",
      edit,
      key: `${messageKey}:file-edit:${edit.call_id}:${edit.path}:${index}`
    }));
    const items = [...toolItems, ...fileEditItems];
    // Delegations stay individually visible between ordinary tool groups.
    for (let start = 0; start < items.length;) {
      let end = start + 1;
      if (!isSubagentActivityItem(items[start]!)) {
        while (end < items.length && !isSubagentActivityItem(items[end]!)) end += 1;
      }
      appendToolGroupSegment(segments, `${messageKey}:toolgroup:${start}`, items.slice(start, end), t);
      start = end;
    }
  });
  return segments;
}

function isSubagentActivityItem(item: ActivityRenderItem): boolean {
  return item.type === "toolStep" && isSubagentToolEvent(item.event);
}

function appendToolGroupSegment(
  segments: ActivitySegment[],
  key: string,
  items: ActivityRenderItem[],
  t: Translate
): void {
  const previous = segments.at(-1);
  const group = previous?.type === "toolGroup"
    && !isSubagentActivityItem(items[0]!)
    && !isSubagentActivityItem(previous.items[0]!) ? previous : undefined;
  const mergedItems = group ? [...group.items, ...items] : items;
  const summary = toolGroupLabel(mergedItems, t);
  if (group) {
    group.key = `${group.key}+${key}`;
    group.label = summary.text;
    group.added = summary.added;
    group.deleted = summary.deleted;
    group.items = mergedItems;
    return;
  }
  segments.push({
    type: "toolGroup",
    key,
    label: summary.text,
    added: summary.added,
    deleted: summary.deleted,
    items
  });
}

const EXPLORE_TOOL_NAME_PATTERN = /^(read|grep|search|web_search|fetch|browse|list_dir|find|glob|ls|cat|view|look)/i;

function toolEventName(event: AgentToolProgressEvent): string {
  if (typeof event.name === "string" && event.name) return event.name;
  if (typeof event.function?.name === "string" && event.function.name) return event.function.name;
  return "";
}

function toolGroupLabel(items: ActivityRenderItem[], t: Translate): { text: string; added: number; deleted: number } {
  let edited = 0;
  let unchanged = 0;
  let addedTotal = 0;
  let deletedTotal = 0;
  let explored = 0;
  let other = 0;
  for (const item of items) {
    if (item.type === "fileEdit") {
      if (item.edit.unchanged === true) unchanged += 1;
      else edited += 1;
      addedTotal += item.edit.added ?? 0;
      deletedTotal += item.edit.deleted ?? 0;
      continue;
    }
    if (item.type === "toolStep") {
      if (EXPLORE_TOOL_NAME_PATTERN.test(toolEventName(item.event))) {
        explored += 1;
      } else {
        other += 1;
      }
    }
    // Plain "context" narration lines (no matched tool event) don't count
    // toward any step tally — they read as prose, not an action.
  }
  // Category labels only when the whole group IS that category — a mixed
  // group labeled "Explored 1 item" while holding 2 rows misreports the count.
  // Mixed groups always fall back to the total step tally.
  const total = edited + unchanged + explored + other;
  if (unchanged > 0 && unchanged === total) {
    return { text: t("agent.activity.group.unchanged"), added: addedTotal, deleted: deletedTotal };
  }
  if (edited > 0 && edited === total) {
    const text = edited === 1 ? t("agent.activity.group.editedOne") : t("agent.activity.group.edited", { count: edited });
    return { text, added: addedTotal, deleted: deletedTotal };
  }
  if (explored > 0 && explored === total) {
    const text = explored === 1 ? t("agent.activity.group.exploredOne") : t("agent.activity.group.explored", { count: explored });
    return { text, added: addedTotal, deleted: deletedTotal };
  }
  const countable = Math.max(total, 1);
  const text = countable === 1 ? t("agent.activity.stepsDoneOne") : t("agent.activity.stepsDone", { count: countable });
  return { text, added: addedTotal, deleted: deletedTotal };
}

function traceRenderItemsForMessage(message: AgentChatMessage, messageKey: string): ActivityRenderItem[] {
  const lines = traceLinesForActivity(message);
  const events = message.toolEvents ?? [];

  // When both traces (persisted human summaries) and structured toolEvents
  // (raw call payloads) are present, we prefer the structured events for the
  // visible text: `summarizeToolCall` turns raw `exec({"command": "echo ..."})`
  // into "Ran echo …", so this covers both live streams and older transcripts
  // that persisted the raw JSON. Traces without a matching event fall back to
  // their persisted string so we still surface something even if the event
  // stream was lost.
  if (lines.length) {
    const items: ActivityRenderItem[] = [];
    const usedEventIndexes = new Set<number>();
    for (const [lineIndex, line] of lines.entries()) {
      let matchedEventIndex = -1;
      for (let index = 0; index < events.length; index += 1) {
        if (usedEventIndexes.has(index)) continue;
        const event = events[index]!;
        const eventLine = formatToolCallTrace(event) ?? "";
        if (traceLineMatchesEvent(line, eventLine)) {
          matchedEventIndex = index;
          break;
        }
      }
      // Positional fallback so we don't lose the relationship for compactly
      // persisted JSON whose format no longer matches the new summariser.
      if (matchedEventIndex < 0 && events[lineIndex] && !usedEventIndexes.has(lineIndex)) {
        matchedEventIndex = lineIndex;
      }
      if (matchedEventIndex >= 0) {
        usedEventIndexes.add(matchedEventIndex);
        items.push(activityToolStepItem(messageKey, events[matchedEventIndex]!, matchedEventIndex, line));
      } else {
        items.push(legacyToolStepItem(messageKey, line, lineIndex) ?? activityContextItem(messageKey, "content", line, `content:${lineIndex}`));
      }
    }
    for (let index = 0; index < events.length; index += 1) {
      if (usedEventIndexes.has(index)) continue;
      items.push(activityToolStepItem(messageKey, events[index]!, index));
    }
    return items;
  }

  if (!events.length) {
    return [];
  }
  return events.map((event, index) => activityToolStepItem(messageKey, event, index));
}

function traceLineMatchesEvent(line: string, eventLine: string): boolean {
  if (line === eventLine) {
    return true;
  }
  return normalizeTraceLineForMatch(line) === normalizeTraceLineForMatch(eventLine);
}

function normalizeTraceLineForMatch(line: string): string {
  return line.replace(/:\s+/g, ":").replace(/,\s+/g, ",");
}

function activityContextItem(messageKey: string, source: ActivityContextItem["source"], text: string, suffix: string): ActivityContextItem {
  return {
    type: "context",
    source,
    text,
    key: `${messageKey}:context:${suffix}`
  };
}

function activityToolStepItem(
  messageKey: string,
  event: AgentToolProgressEvent,
  eventIndex: number,
  legacyLine?: string
): ActivityToolStepItem {
  const eventKey = typeof event.call_id === "string" && event.call_id ? event.call_id : `event-${eventIndex}`;
  const summary = summarizeToolCall(event);
  const fallbackLine = legacyLine?.trim() || toolEventFallbackLine(event);
  const line = summary?.line || fallbackLine;
  const verb = summary?.verb ?? "";
  const detail = summary?.detail ?? (summary ? "" : fallbackLine);
  const category: ToolTraceCategory = summary?.category ?? "generic";
  const details = toolDetailRows(event, legacyLine, line);
  return {
    type: "toolStep",
    line,
    verb,
    detail,
    category,
    event,
    details,
    key: `${messageKey}:tool-step:${eventKey}:${eventIndex}`
  };
}

function legacyToolStepItem(messageKey: string, line: string, lineIndex: number): ActivityToolStepItem | null {
  const summary = summarizeLegacyTraceLine(line);
  if (!summary) {
    return null;
  }
  const detail = summary.fullDetail && summary.fullDetail !== summary.detail
    ? [{ label: summary.detailLabel, value: summary.fullDetail }]
    : [];
  return {
    type: "toolStep",
    line: summary.summary.line,
    verb: summary.summary.verb,
    detail: summary.summary.detail,
    category: summary.summary.category,
    event: { phase: "end", name: summary.summary.toolName },
    details: detail,
    key: `${messageKey}:legacy-tool-step:${summary.summary.toolName}:${lineIndex}`
  };
}

function summarizeLegacyTraceLine(line: string): { summary: ToolTraceSummary; detail: string; fullDetail?: string; detailLabel: string } | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  const ranMatch = /^Ran\s+([\s\S]+)$/u.exec(trimmed);
  if (ranMatch?.[1]) {
    const command = collapseActivityWhitespace(ranMatch[1]);
    const detail = truncateActivityDetail(command, 140);
    return {
      summary: { line: `Ran ${detail}`, verb: "Ran", detail, category: "shell", toolName: "exec" },
      detail,
      fullDetail: command.length > detail.length ? command : undefined,
      detailLabel: "Command"
    };
  }
  const calledMatch = /^Called\s+([\s\S]+)$/u.exec(trimmed);
  if (calledMatch?.[1]) {
    const detail = collapseActivityWhitespace(calledMatch[1]);
    return {
      summary: { line: `Called ${detail}`, verb: "Called", detail, category: "generic", toolName: detail },
      detail,
      detailLabel: "Trace"
    };
  }
  const knownSummary = summarizeKnownLegacyTraceSummary(trimmed);
  if (knownSummary) {
    return knownSummary;
  }
  const callMatch = /^([A-Za-z_][\w.-]*)\(([\s\S]*)\)$/u.exec(trimmed);
  if (callMatch?.[1]) {
    const args = parseLegacyTraceArguments(callMatch[2] ?? "");
    const summary = summarizeToolCall({ phase: "end", name: callMatch[1], arguments: args });
    if (summary) {
      return {
        summary,
        detail: summary.detail,
        fullDetail: trimmed,
        detailLabel: "Trace"
      };
    }
  }
  return null;
}

function summarizeKnownLegacyTraceSummary(line: string): { summary: ToolTraceSummary; detail: string; fullDetail?: string; detailLabel: string } | null {
  const matchers: Array<{ pattern: RegExp; verb: string; category: ToolTraceCategory; toolName: string }> = [
    { pattern: /^Read\s+([\s\S]+)$/u, verb: "Read", category: "read", toolName: "read_file" },
    { pattern: /^Grepped\s+([\s\S]+)$/u, verb: "Grepped", category: "grep", toolName: "grep" },
    { pattern: /^Globbed\s+([\s\S]+)$/u, verb: "Globbed", category: "glob", toolName: "glob" },
    { pattern: /^Listed\s+([\s\S]+)$/u, verb: "Listed", category: "list", toolName: "list_dir" },
    { pattern: /^Edited\s+([\s\S]+)$/u, verb: "Edited", category: "edit", toolName: "edit_file" },
    { pattern: /^Wrote\s+([\s\S]+)$/u, verb: "Wrote", category: "write", toolName: "write_file" },
    { pattern: /^Deleted\s+([\s\S]+)$/u, verb: "Deleted", category: "delete", toolName: "delete_file" },
    { pattern: /^Fetched\s+([\s\S]+)$/u, verb: "Fetched", category: "web", toolName: "web_fetch" },
    { pattern: /^Searched web for\s*([\s\S]*)$/u, verb: "Searched web for", category: "search", toolName: "web_search" },
    { pattern: /^Used browser\s*([\s\S]*)$/u, verb: "Used browser", category: "browser", toolName: "browser_use" },
    { pattern: /^Updated notebook\s+([\s\S]+)$/u, verb: "Updated notebook", category: "notebook", toolName: "notebook_edit" }
  ];
  for (const matcher of matchers) {
    const match = matcher.pattern.exec(line);
    if (!match) continue;
    const rawDetail = collapseActivityWhitespace(match[1] ?? "");
    const detail = matcher.toolName === "list_dir" ? readableListedDirectory(rawDetail) : rawDetail;
    const summaryLine = detail ? `${matcher.verb} ${detail}` : matcher.verb;
    return {
      summary: { line: summaryLine, verb: matcher.verb, detail, category: matcher.category, toolName: matcher.toolName },
      detail,
      fullDetail: line.length > summaryLine.length ? line : undefined,
      detailLabel: "Trace"
    };
  }
  return null;
}

function readableListedDirectory(detail: string): string {
  const trimmed = detail.trim();
  if (trimmed === "." || trimmed === "./" || trimmed === ".\\") {
    return "current directory";
  }
  return detail;
}

function parseLegacyTraceArguments(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return {};
  }
}

function toolDetailRows(event: AgentToolProgressEvent, legacyLine: string | undefined, summaryLine: string): ActivityToolDetail[] {
  const rows: ActivityToolDetail[] = [];
  const rawArguments = isRecord(event.function) && "arguments" in event.function ? event.function.arguments : event.arguments;
  appendToolDetailRow(rows, "Arguments", rawArguments);
  appendToolDetailRow(rows, "Result", event.display_text ?? event.result);
  appendToolDetailRow(rows, "Files", event.files);
  appendToolDetailRow(rows, "Embeds", event.embeds);
  appendToolDetailRow(rows, "Error", event.error);
  const trace = legacyLine?.trim();
  if (trace && trace !== summaryLine) {
    rows.push({ label: "Trace", value: truncateToolDetailValue(trace) });
  }
  return rows;
}

function appendToolDetailRow(rows: ActivityToolDetail[], label: string, value: unknown): void {
  if (value == null) {
    return;
  }
  if (Array.isArray(value) && value.length === 0) {
    return;
  }
  if (isRecord(value) && Object.keys(value).length === 0) {
    return;
  }
  const formatted = formatToolDetailValue(value);
  if (!formatted.trim()) {
    return;
  }
  rows.push({ label, value: formatted });
}

function toolEventFallbackLine(event: AgentToolProgressEvent): string {
  const name = typeof event.name === "string" && event.name
    ? event.name
    : typeof event.function?.name === "string" && event.function.name
      ? event.function.name
      : "tool";
  return `Called ${name}`;
}

function traceLinesForActivity(message: AgentChatMessage): string[] {
  if (message.traces?.length) {
    return message.traces;
  }
  if (message.fileEdits?.length) {
    return [];
  }
  return message.content ? [message.content] : [];
}

function isAgentActivityMessage(message: AgentChatMessage): boolean {
  if (readAgentQuestionCard(message.agentUi)) return true;
  // The member's assist result: data delivered back by the other side, not something the user said. It goes into the
  // work process, leaving only the final answer in the main column.
  if (isAssistResultMessage(message)) return true;
  // The whole loop process — thoughts, tools, and mid-turn drafts (narration)
  // — belongs to ONE per-run "Worked for" cluster, exactly like Cursor: while
  // the turn runs it reads chronologically in place, and when the turn ends
  // everything folds behind the single header. Deliverables (media messages,
  // the final answer) stay outside and permanently visible.
  if (message.kind === "trace" || message.kind === "narration") {
    return true;
  }
  return message.role === "assistant" && !message.content.trim() && Boolean(message.reasoning || message.reasoningStreaming || message.isStreaming);
}

/** Whether this message is a member assist result delivered back (`<memmy_assist_result>`). */
function isAssistResultMessage(message: AgentChatMessage): boolean {
  if (message.role !== "user" || typeof message.content !== "string") return false;
  return parseAssistEnvelope(message.content)?.kind === "result";
}

function shouldSplitAssistantReasoningForDisplay(message: AgentChatMessage): boolean {
  return message.role === "assistant"
    && message.kind !== "trace"
    && message.content.trim().length > 0
    && Boolean(message.reasoning);
}

function assistantReasoningActivityMessage(message: AgentChatMessage): AgentChatMessage {
  return {
    ...message,
    id: `${message.id}::reasoning`,
    content: "",
    media: undefined,
    reasoningStreaming: Boolean(message.reasoningStreaming),
    isStreaming: Boolean(message.reasoningStreaming)
  };
}

function assistantAnswerMessageWithoutReasoning(message: AgentChatMessage): AgentChatMessage {
  return {
    ...message,
    reasoning: undefined,
    reasoningStreaming: undefined,
    activitySegmentId: undefined
  };
}

function isActivityMessageRunningForDisplay(message: AgentChatMessage): boolean {
  if (!message.isStreaming && !message.reasoningStreaming) {
    return false;
  }
  if (message.kind === "trace" && areDisplayActivityEventsComplete(message)) {
    return false;
  }
  return true;
}

function areDisplayActivityEventsComplete(message: AgentChatMessage): boolean {
  const hasToolEvents = Boolean(message.toolEvents?.length);
  const hasFileEdits = Boolean(message.fileEdits?.length);
  if (!hasToolEvents && !hasFileEdits) {
    return false;
  }
  return (!hasToolEvents || message.toolEvents!.every((event) => event.phase === "end" || event.phase === "error"))
    && (!hasFileEdits || message.fileEdits!.every((edit) => edit.status === "done" || edit.status === "error"));
}

function activityUiKey(input: {
  chatScopeKey: string;
  unitIndex: number;
  segmentId: string | null;
  firstMessageId: string | null;
}): string {
  return [
    input.chatScopeKey,
    "activity",
    String(input.unitIndex),
    input.segmentId ?? input.firstMessageId ?? "anonymous"
  ].join("::");
}

function activityBodyId(activityKey: string): string {
  return `agent-activity-${sanitizeDomId(activityKey)}-body`;
}

function sanitizeDomId(value: string): string {
  const sanitized = value.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || "activity";
}

function formatToolDetailValue(value: unknown): string {
  if (typeof value === "string") {
    return truncateToolDetailValue(value);
  }
  try {
    return truncateToolDetailValue(formatStructuredToolDetail(value));
  } catch {
    return truncateToolDetailValue(String(value));
  }
}

function formatStructuredToolDetail(value: unknown): string {
  const compact = JSON.stringify(value);
  if (compact == null) {
    return "";
  }
  if (compact.length <= 180 && !compact.includes("\n")) {
    return compact;
  }
  return JSON.stringify(value, null, 2);
}

function truncateToolDetailValue(value: string): string {
  const maxLength = 4000;
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function collapseActivityWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function truncateActivityDetail(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
