import { X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { SourceMessage } from "../api/project-memory-reader.js";
import { useTranslation } from "../i18n/use-translation.js";
import { AgentMessageContent, isLikelyExpensiveAgentMarkdown } from "./agent-message-content.js";
import { visibleQuestion, visibleReply } from "./collab-board-text.js";
import { READER_PANEL_WIDTH_STORAGE_KEY, useReaderPanelWidth } from "./collab-reader-resize.js";
import styles from "./collab-overview.module.css";
import readerStyles from "./collab-page.module.css";

export type SourceReference = { quote?: string; messageId?: string; role?: string };

type Turn = {
  question?: string;
  replies: string[];
  messages: { id?: string; text: string; role: string }[];
};

function decodeJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
  return typeof block === "object" && block !== null && "type" in block && block.type === "text"
    && "text" in block && typeof block.text === "string";
}

/**
 * The cloud stores two kinds of assistant records: the reply a person reads, and tool output submitted as content
 * blocks. `structured` tells them apart by shape, which is more reliable than guessing from the text.
 */
function messageText(value: SourceMessage["content"]): { text: string; structured: boolean } {
  if (value == null) return { text: "", structured: false };
  const parsed = typeof value === "string" ? decodeJson(value) : value;
  if (typeof parsed === "string") return { text: parsed.trim(), structured: false };
  if (Array.isArray(parsed)) {
    const blocks = parsed.filter(isTextBlock);
    if (!parsed.length || blocks.length || typeof value !== "string") {
      return { text: blocks.map(block => block.text).join("\n\n").trim(), structured: true };
    }
  }
  return { text: typeof value === "string" ? value.trim() : "", structured: false };
}

const omittedRecord = /^\[(?:此消息只包含工具调用|敏感工具输出未上传|工具返回错误|可能含凭据的内容未上传)\](?:\s*\[敏感工具输出未上传\])*$/u;
const redactedOutput = /\[(?:已脱敏|长内容已截断|敏感工具输出未上传|可能含凭据的内容未上传|工具返回错误|图片或附件未上传)\]/u;
const outputBanner = /^={3,}\s*[^=\n]+\s*={3,}(?:\s|$)/u;
const sentenceEnd = /[。！？]/u;

/** Tool output and execution records: never part of the dialogue a person reads. */
function isExecutionRecord(text: string, structured: boolean) {
  const parsed = /^[{\[]/u.test(text) ? decodeJson(text) : undefined;
  if (parsed !== null && typeof parsed === "object") return true;
  if (outputBanner.test(text)) return true;
  if (!structured) return false;
  // A reply written as content blocks still reads as prose; tool output carries redaction marks or no sentences.
  return redactedOutput.test(text) || !sentenceEnd.test(text);
}

/** A cited excerpt that is tool output rather than something a person said: the cloud cites those too. */
export function isToolOutput(text: string) {
  return isExecutionRecord(text, false) || redactedOutput.test(text);
}

function conversationTurns(messages: SourceMessage[]): Turn[] {
  const ordered = messages.map(message => ({ message, time: Date.parse(message.chat_time) }));
  // Preserve the order of the response when it has no complete set of timestamps.
  if (ordered.every(({ time }) => Number.isFinite(time))) ordered.sort((a, b) => a.time - b.time);
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  for (const { message } of ordered) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const { text, structured } = messageText(message.content);
    if (!text || omittedRecord.test(text) || isExecutionRecord(text, structured)) continue;
    const visible = message.role === "user" ? visibleQuestion(text) : visibleReply(text);
    if (!visible) continue;
    const id = message.message_id ?? message.id ?? undefined;
    if (!turn || message.role === "user") {
      turn = { replies: [], messages: [] };
      turns.push(turn);
    }
    turn.messages.push({ id, text: visible, role: message.role });
    if (message.role === "user") turn.question = visible;
    else turn.replies.push(visible);
  }
  return turns;
}

function referenceIndex(turns: Turn[], reference: SourceReference | undefined) {
  if (!reference) return -1;
  const byId = reference.messageId && turns.findIndex(turn => turn.messages.some(msg => msg.id === reference.messageId));
  if (typeof byId === "number" && byId >= 0) return byId;
  const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();
  const quote = normalize(reference.quote ?? "");
  if (!quote) return -1;
  const matches = (accept: (message: string) => boolean) => turns.flatMap((turn, index) =>
    turn.messages.some(msg => (!reference.role || msg.role === reference.role) && accept(normalize(msg.text))) ? [index] : []);
  const exact = matches(text => text === quote);
  if (exact.length) return exact.length === 1 ? exact[0]! : -1;
  const partial = matches(text => text.includes(quote));
  return partial.length === 1 ? partial[0]! : -1;
}

/** What a conversation opened without a name is called: the earliest question in the messages that were read. */
export function firstQuestion(messages: SourceMessage[]) {
  return conversationTurns(messages).find((turn) => turn.question)?.question;
}

type ReaderProps = {
  title: string;
  subtitle?: string;
  onClose: () => void;
  /** Controls shown left of the close button, such as moving between the sources of one entry. */
  actions?: ReactNode;
  /** A panel opened on top of this one owns Escape; this one stays open underneath. */
  suspended?: boolean;
  footerClassName?: string;
};

export function CollabSourceReader({ title, subtitle, onClose, children, footer, actions, suspended, footerClassName }: ReaderProps & {
  children: ReactNode;
  footer?: ReactNode;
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
      <div className={`${readerStyles.readerBody} ${styles.sourceBody}`}>{children}</div>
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
  const selected = useMemo(() => referenceIndex(turns, reference), [turns, reference]);
  const selectedRef = useRef<HTMLElement>(null);

  // The whole conversation is shown; the turn an entry cited is marked and brought into view.
  useLayoutEffect(() => {
    if (selected >= 0) selectedRef.current?.scrollIntoView?.({ block: "center", behavior: "instant" });
  }, [selected]);

  const limit = messages && messages.length >= 200 ? <span>{t("collab.overview.sourceLimit")}</span> : null;
  return <CollabSourceReader {...reader} footer={limit || undefined}>
    {!messages?.length ? fallback : <>
      {reference && selected < 0 ? <p className={styles.sourceNote} role="status">{t("collab.overview.sourceReferenceMissing")}</p> : null}
      {!turns.length ? <p className={styles.sourceNote} role="status">{t("collab.overview.sourceNoDialogue")}</p> : null}
      {turns.map((turn, index) => {
        const deferred = index !== selected && index >= 4;
        return <article key={index} ref={index === selected ? selectedRef : undefined}
          className={readerStyles.readerTurn} data-source-reference={index === selected ? "" : undefined}>
          {index === selected ? <span className={readerStyles.readerTurnIndex}>{t("collab.overview.sourceCited")}</span> : null}
          {turn.question ? <div className={readerStyles.readerUser} data-collab-role="user">
            <p className={readerStyles.readerUserBubble}>{turn.question}</p>
          </div> : null}
          {turn.replies.map((reply, position) => {
            const defer = deferred && isLikelyExpensiveAgentMarkdown(reply);
            return <div className={readerStyles.readerAgent} data-collab-role="agent" key={position}>
              <div className={readerStyles.readerAgentHead}>{t("memory.tasks.chat.role.assistant")}</div>
              <AgentMessageContent content={reply} readOnlyFileReferences deferRender={defer}
                deferredRevealDelayMs={defer ? 120 + (index - 4) * 80 : 0} />
            </div>;
          })}
          {index === selected && turn.question && !turn.replies.length ? <p className={styles.sourceNote} role="status">{t("collab.overview.sourceReplyMissing")}</p> : null}
        </article>;
      })}
    </>}
  </CollabSourceReader>;
}
