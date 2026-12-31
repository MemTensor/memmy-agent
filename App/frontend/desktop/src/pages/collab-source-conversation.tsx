import { X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { SourceMessage } from "../api/project-memory-reader.js";
import { useTranslation } from "../i18n/use-translation.js";
import { AgentMessageContent, isLikelyExpensiveAgentMarkdown } from "./agent-message-content.js";
import { visibleQuestion, visibleReply } from "./collab-board-text.js";
import { CollabConversationBody } from "./collab-conversation-body.js";
import { sourceDialogueText } from "./collab-source-text.js";
import { READER_PANEL_WIDTH_STORAGE_KEY, useReaderPanelWidth } from "./collab-reader-resize.js";
import styles from "./collab-overview.module.css";
import readerStyles from "./collab-page.module.css";

export type SourceReference = { quote?: string; messageId?: string; role?: string };

type MessageText = { id?: string; text: string };
type DialogueMessage = MessageText & { role: "user" | "assistant" };
type Turn = { question?: DialogueMessage; replies: DialogueMessage[]; evidence: MessageText[] };
type SourceMatch = { message: DialogueMessage; tool: boolean };

function decodeJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

const sourceBlockTypes = new Set([
  "text", "input_text", "output_text", "tool_call", "tool_use", "tool_result", "function_call",
  "function_call_output", "thinking", "reasoning", "image", "input_image", "image_url", "file", "input_file"
]);

function messageText({ content: value, role }: SourceMessage): { text: string; structured: boolean; assistantOutput?: boolean } {
  if (value == null) return { text: "", structured: false };
  const parsed = typeof value === "string" ? decodeJson(value) : value;
  if (typeof parsed === "string") return { text: parsed.trim(), structured: false };
  if (Array.isArray(parsed)) {
    const blocks = parsed.filter((block): block is { type: string; text?: unknown } =>
      typeof block === "object" && block !== null && "type" in block && typeof block.type === "string");
    if (!parsed.length || blocks.some(block => sourceBlockTypes.has(block.type)) || typeof value !== "string") {
      const visibleType = role === "user" ? "input_text" : "output_text";
      return { text: blocks.flatMap(block =>
        (block.type === "text" || block.type === visibleType) && typeof block.text === "string" ? [block.text] : []
      ).join("\n\n").trim(), structured: true, assistantOutput: role === "assistant" && blocks.some(block => block.type === "output_text") };
    }
  }
  return { text: typeof value === "string" ? value.trim() : "", structured: false };
}

const omittedRecord = /^\[(?:此消息只包含工具调用|敏感工具输出未上传|工具返回错误|可能含凭据的内容未上传)\](?:\s*\[敏感工具输出未上传\])*$/u;
const redactedOutput = /\[(?:已脱敏|长内容已截断|敏感工具输出未上传|可能含凭据的内容未上传|工具返回错误|图片或附件未上传)\]/u;
const outputBanner = /^={3,}\s*[^=\n]+\s*={3,}(?:\s|$)/u;
const codexTextBlock = /^\[\s*\{\s*"type"\s*:\s*"input_text"\s*,\s*"text"\s*:\s*"/u;
const codexOutput = /^(?:Script (?:completed|running)|Chunk ID:)[^\r\n"\\]*(?:\\n|\r?\n)Wall time(?::|\s+\d)/u;

/** Older responses can arrive without their original role or call metadata. */
function isExecutionRecord(text: string) {
  if (omittedRecord.test(text)) return true;
  const parsed = /^[{\[]/u.test(text) ? decodeJson(text) : undefined;
  if (parsed !== null && typeof parsed === "object") return true;
  return outputBanner.test(text) || codexOutput.test(text.replace(codexTextBlock, ""));
}

export function isToolOutput(text: string) {
  return isExecutionRecord(text) || redactedOutput.test(text);
}

function conversationTurns(messages: SourceMessage[]): Turn[] {
  const ordered = messages.map(message => ({ message, time: Date.parse(message.chat_time), ...messageText(message) }));
  // Preserve the order of the response when it has no complete set of timestamps.
  if (ordered.every(({ time }) => Number.isFinite(time))) ordered.sort((a, b) => a.time - b.time);
  // Legacy project captures represented calls as empty assistant rows and results
  // as content blocks. Both share the completion time when tool timing is absent.
  const legacyCallTimes = new Set(ordered.filter(({ message, text, time, structured }) =>
    message.role === "assistant" && message.is_tool_call == null && !text && !structured && Number.isFinite(time)
  ).map(({ time }) => time));
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  for (const { message, time, text, structured, assistantOutput } of ordered) {
    const { role, is_tool_call } = message;
    if (!text && role !== "tool" && is_tool_call !== true) continue;
    const id = message.message_id ?? message.id ?? undefined;
    const legacyTool = role === "assistant" && is_tool_call == null && !assistantOutput &&
      (isExecutionRecord(text) || (structured && (legacyCallTimes.has(time) || redactedOutput.test(text))));
    if (role === "tool" || is_tool_call === true || legacyTool) {
      if (!turn) {
        turn = { replies: [], evidence: [] };
        turns.push(turn);
      }
      turn.evidence.push({ id, text });
      continue;
    }
    if (role !== "user" && role !== "assistant") continue;
    const visible = role === "user" ? visibleQuestion(text) : visibleReply(text);
    if (!visible) continue;
    const dialogue = { id, text: visible, role } satisfies DialogueMessage;
    if (!turn || role === "user") {
      turn = { replies: [], evidence: [] };
      turns.push(turn);
    }
    if (role === "user") turn.question = dialogue;
    else turn.replies.push(dialogue);
  }
  return turns.filter(turn => turn.question || turn.replies.length);
}

function referencedMessage(turns: Turn[], reference: SourceReference | undefined): SourceMatch | undefined {
  if (!reference) return;
  const messages = (turn: Turn) => turn.question ? [turn.question, ...turn.replies] : turn.replies;
  const toolContext = (turn: Turn): SourceMatch | undefined => {
    const message = turn.question ?? turn.replies[0];
    return message ? { message, tool: true } : undefined;
  };
  if (reference.messageId) {
    const byId = turns.flatMap(messages).find(msg => msg.id === reference.messageId);
    if (byId) return { message: byId, tool: false };
    const toolTurn = turns.find(turn => turn.evidence.some(msg => msg.id === reference.messageId));
    if (toolTurn) return toolContext(toolTurn);
  }
  const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();
  const quote = normalize(reference.quote ?? "");
  if (!quote) return;
  const matches = (accept: (message: string) => boolean) => turns.flatMap(turn => {
    const match = messages(turn).find(msg => (!reference.role || msg.role === reference.role) && accept(normalize(msg.text)));
    return match ? [match] : [];
  });
  const exact = matches(text => text === quote);
  if (exact.length) return exact.length === 1 ? { message: exact[0]!, tool: false } : undefined;
  const partial = matches(text => text.includes(quote));
  if (partial.length) return partial.length === 1 ? { message: partial[0]!, tool: false } : undefined;
  if (reference.role === "user") return;
  const toolTurns = turns.filter(turn => turn.evidence.some(msg => normalize(msg.text).includes(quote)));
  if (toolTurns.length === 1) return toolContext(toolTurns[0]!);
}

/** What a conversation opened without a name is called: the earliest question in the messages that were read. */
export function firstQuestion(messages: SourceMessage[], redactedLink: string) {
  const question = conversationTurns(messages).find((turn) => turn.question)?.question;
  return question && sourceDialogueText(question.text, "user", redactedLink);
}

type ReaderProps = {
  title: string;
  subtitle?: string;
  onClose: () => void;
  /** Controls shown left of the close button, such as moving between the sources of one entry. */
  actions?: ReactNode;
  navigation?: ReactNode;
  /** A panel opened on top of this one owns Escape; this one stays open underneath. */
  suspended?: boolean;
  footerClassName?: string;
};

export function CollabSourceReader({ title, subtitle, onClose, children, footer, actions, navigation, suspended, footerClassName, scrollToCitation }: ReaderProps & {
  children: ReactNode;
  footer?: ReactNode;
  scrollToCitation?: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLElement>(null);
  const panelWidth = useReaderPanelWidth(READER_PANEL_WIDTH_STORAGE_KEY, t("collab.reader.resize"));
  useLayoutEffect(() => { panelRef.current?.focus(); }, []);
  useEffect(() => {
    if (suspended) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose, suspended]);
  return createPortal(<div className={readerStyles.readerLayer}>
    <button type="button" className={readerStyles.readerScrim} aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
    <aside ref={panelRef} className={readerStyles.readerPanel} role="dialog" aria-labelledby={titleId}
      data-collab-reader="" tabIndex={-1} style={panelWidth.style}>
      {panelWidth.handle}
      <header className={readerStyles.readerHead}>
        <div className={readerStyles.readerHeadText}>
          <h2 id={titleId} className={readerStyles.readerTitle}>{title}</h2>
          {subtitle ? <div className={readerStyles.readerHeadMeta}>{subtitle}</div> : null}
        </div>
        <div className={readerStyles.readerActions}>
          {actions}
          <button type="button" className={readerStyles.readerAction} aria-label={t("common.close")} title={t("common.close")} onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>
      {navigation}
      {scrollToCitation
        ? <CollabConversationBody className={styles.sourceBody} scrollToCitation={scrollToCitation}>{children}</CollabConversationBody>
        : <div className={`${readerStyles.readerBody} ${styles.sourceBody}`}>{children}</div>}
      {footer ? <footer className={footerClassName ?? styles.sourceFooter}>{footer}</footer> : null}
    </aside>
  </div>, document.body);
}

export function CollabSourceConversation({ messages, reference, fallback, ...reader }: ReaderProps & {
  messages?: SourceMessage[];
  reference?: SourceReference;
  fallback: ReactNode;
}) {
  const { t } = useTranslation();
  const turns = useMemo(() => conversationTurns(messages ?? []), [messages]);
  const redactedLink = t("collab.overview.sourceRedactedLink");
  const match = useMemo(() => referencedMessage(turns, reference), [turns, reference]);
  const selected = match?.message;
  const selectedRef = useRef<HTMLDivElement>(null);
  const missingRef = useRef<HTMLParagraphElement>(null);
  const hasScrolled = useRef(false);

  const scrollToCitation = useCallback(() => {
    if (!messages?.length || !reference) return;
    const target = selectedRef.current ?? missingRef.current;
    if (!target) return;
    const smooth = hasScrolled.current && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView?.({ block: "start", behavior: smooth ? "smooth" : "instant" });
    hasScrolled.current = true;
  }, [messages, reference]);

  const citation = <span className={styles.sourceCitation}>{t(match?.tool ? "collab.overview.sourceToolCitation" : "collab.overview.sourceCited")}</span>;
  const limit = messages && messages.length >= 200 ? <span>{t("collab.overview.sourceLimit")}</span> : null;
  return <CollabSourceReader {...reader} footer={limit || undefined} scrollToCitation={turns.length ? scrollToCitation : undefined}>
    {!messages?.length ? fallback : <>
      {reference && !selected ? <p className={styles.sourceNote} ref={missingRef} role="status">{t("collab.overview.sourceReferenceMissing")}</p> : null}
      {!turns.length ? <p className={styles.sourceNote} role="status">{t("collab.overview.sourceNoDialogue")}</p> : null}
      {turns.map((turn, index) => {
        const citedQuestion = !!selected && turn.question === selected;
        const citedTurn = citedQuestion || (!!selected && turn.replies.includes(selected));
        return <article key={index} className={readerStyles.readerTurn} data-source-reference={citedTurn ? "" : undefined}>
          {turn.question ? <div className={readerStyles.readerUser} data-collab-role="user">
            <div className={readerStyles.readerUserBubble} ref={citedQuestion ? selectedRef : undefined}
              data-source-message={citedQuestion ? "" : undefined} aria-current={citedQuestion || undefined}>
              {citedQuestion ? <div className={styles.sourceCitationLabel}>{citation}</div> : null}
              {sourceDialogueText(turn.question.text, "user", redactedLink)}
            </div>
          </div> : null}
          {turn.replies.map((reply, position) => {
            const citedReply = reply === selected;
            const content = sourceDialogueText(reply.text, "assistant", redactedLink);
            if (!content) return null;
            const defer = !citedTurn && index >= 4 && isLikelyExpensiveAgentMarkdown(content);
            return <div className={`${readerStyles.readerAgent} ${styles.sourceReply}`} data-collab-role="agent" key={position}
              ref={citedReply ? selectedRef : undefined} data-source-message={citedReply ? "" : undefined} aria-current={citedReply || undefined}>
              <div className={readerStyles.readerAgentHead}>
                {t("memory.tasks.chat.role.assistant")}{citedReply ? citation : null}
              </div>
              <AgentMessageContent content={content} readOnlyFileReferences deferRender={defer}
                deferredRevealDelayMs={defer ? 120 + (index - 4) * 80 : 0} />
            </div>;
          })}
          {citedQuestion && !turn.replies.length ? <p className={styles.sourceNote} role="status">{t("collab.overview.sourceReplyMissing")}</p> : null}
        </article>;
      })}
    </>}
  </CollabSourceReader>;
}
