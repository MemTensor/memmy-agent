/**
 * The two member assist cards in the message stream.
 *
 * Memmy writes both assist messages into the task itself, with the body wrapped in tags:
 * - `<memmy_assist_request>`: the first message of the executor's task (and later requests in the same
 *   investigation), shown as a request card — whose agent asked, which attempt, background, what to do. The
 *   format handed to the model is not part of this message.
 *
 * The model reads the full text; the UI only turns it into a card and never rewrites the message itself.
 */
import { useState, type ReactNode } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, CircleAlert } from "lucide-react";
import type { AssistRequest } from "../api/collab-client.js";
import type { MessageKey } from "../i18n/messages.js";
import { useTranslation } from "../i18n/use-translation.js";
import { AssistAgentLogo, assistAgentName, assistClock, assistDuration, grantDurationLabel } from "./collab-assist-view.js";
import { AssistItems } from "./collab-assist-items.js";
import { readAssistRequestBody, readAssistResultBody, type AssistEnvelope } from "./collab-assist-protocol.js";

export { parseAssistEnvelope, type AssistEnvelope } from "./collab-assist-protocol.js";
import styles from "./collab-assist-task.module.css";

/**
 * Extra input for the result card: the request itself (for the elapsed time and authorization mode) and the
 * execution process, built by the caller and passed in, because reading it needs the assist detail and only the task
 * page knows the client.
 */
type Translate = (key: MessageKey, values?: Record<string, string>) => string;

export interface AssistResultExtra {
  request: AssistRequest;
  process?: ReactNode;
}

export function AssistMessageCard(props: { envelope: AssistEnvelope; result?: AssistResultExtra | null }) {
  return props.envelope.kind === "request"
    ? <AssistRequestMessage envelope={props.envelope} />
    : <AssistResultMessage envelope={props.envelope} result={props.result ?? null} />;
}

/**
 * The assist request as the receiver sees it: no card, but Markdown that fits a standard session bubble.
 * The chip above the input box already says whose agent asked, so the bubble keeps only the request itself:
 * background and what to do.
 */
export function assistRequestBubbleText(envelope: AssistEnvelope, t: Translate): string {
  const { attrs, lines } = envelope;
  const body = readAssistRequestBody(lines);
  const name = attrs.from ?? "";
  const attempt = Number.parseInt(attrs.attempt ?? "1", 10) || 1;
  const parts: string[] = [];
  parts.push(attempt > 1
    ? t("collab.assist.bubbleTitleAgain", { name, attempt: String(attempt) })
    : t("collab.assist.bubbleTitle", { name }));
  if (body.reason) parts.push("", `${t("collab.assist.bubbleReason")}${body.reason}`);
  parts.push("", t("collab.assist.cardTodo"));
  if (body.title) parts.push(body.title);
  body.items.forEach((item, index) => parts.push(`${index + 1}. ${item}`));
  return parts.join("\n");
}

function AssistRequestMessage(props: { envelope: AssistEnvelope }) {
  const { t } = useTranslation();
  const { attrs, lines } = props.envelope;
  const body = readAssistRequestBody(lines);
  const name = attrs.from ?? "";
  const attempt = Number.parseInt(attrs.attempt ?? "1", 10) || 1;
  return (
    <div className={styles.request} data-collab-assist-request="">
      <div className={styles.requestHead}>
        <span className={styles.avatar} style={{ background: "var(--color-action-sky, #5cbfae)" }}>{Array.from(name)[0] ?? ""}</span>
        <strong>{t("collab.assist.requestFrom", { name, via: attrs.via ?? "Memmy" })}</strong>
        {attempt > 1 ? <span>· {t("collab.assist.attemptLabel", { attempt: String(attempt) })}</span> : null}
      </div>
      <div className={styles.requestBody}>
        {body.reason ? (
          <p className={styles.requestReason}>
            <span className={styles.requestReasonKey}>{t("collab.assist.reasonKey")}</span>
            {body.reason}
          </p>
        ) : null}
        <div className={styles.requestKey}>{t("collab.assist.cardTodo")}</div>
        {body.title ? <p>{body.title}</p> : null}
        <AssistItems items={body.items} />
      </div>
    </div>
  );
}

/** Collapse the body past this length: the itemized result already gives the gist, and the body expands on demand. */
const REPLY_PREVIEW_CHARS = 280;

function AssistResultMessage(props: { envelope: AssistEnvelope; result: AssistResultExtra | null }) {
  const { t } = useTranslation();
  // Collapse a long body first; the whole card can also collapse (the section header).
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const { attrs, lines } = props.envelope;
  const done = attrs.status === "done";
  const body = readAssistResultBody(lines);
  const name = attrs.from ?? "";
  const agent = attrs.agent ?? "";
  const sourceId = agentSourceIdOf(agent);
  // "Took 9s · runs directly within 30 minutes (until 15:50)": this line used to sit at the bottom of the request
  // card and moves to the result side once the result is written back.
  const ran = props.result ? runMeta(props.result.request, t) : "";
  return (
    <div className={styles.request} data-collab-assist-result="">
      <button
        type="button"
        className={styles.requestHead}
        aria-expanded={expanded}
        data-collab-assist-toggle=""
        onClick={() => setExpanded((value) => !value)}
      >
        {done ? <CheckCircle2 size={14} aria-hidden="true" /> : <CircleAlert size={14} aria-hidden="true" />}
        {agent ? (
          <AssistAgentLogo agent={sourceId} name={agent} className={styles.agentLogo} markClassName={styles.agentMark} />
        ) : null}
        <strong>
          {done
            ? t("collab.assist.resultDone", { name, agent: agent || assistAgentName(null, t("collab.assist.executorFallback")) })
            : t("collab.assist.resultNotDone", { name })}
        </strong>
        <span className={styles.grow} />
        <span>{attrs.title}</span>
        {expanded ? <ChevronDown size={13} aria-hidden="true" className={styles.headCaret} />
          : <ChevronRight size={13} aria-hidden="true" className={styles.headCaret} />}
      </button>
      {expanded ? (
      <div className={styles.requestBody}>
        {body.reply ? (
          <p className={styles.resultText}>
            {open || body.reply.length <= REPLY_PREVIEW_CHARS ? body.reply : `${body.reply.slice(0, REPLY_PREVIEW_CHARS)}…`}
            {body.reply.length > REPLY_PREVIEW_CHARS ? (
              <button type="button" className={styles.inlineToggle} onClick={() => setOpen((value) => !value)}>
                {open ? t("collab.assist.collapse") : t("collab.assist.detail.expand")}
              </button>
            ) : null}
          </p>
        ) : null}
        {body.items.length ? (
          <dl className={styles.resultRows}>
            {body.items.map((item) => (
              <div key={`${item.key}-${item.value}`}>
                <dt>{item.key}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {done ? <div className={styles.requestKey}>{t("collab.assist.resultSource", { name })}</div> : null}
        {ran ? <p className={styles.ran} data-collab-assist-ran="">{ran}</p> : null}
        {props.result?.process}
      </div>
      ) : null}
    </div>
  );
}

/**
 * The timing of this run: elapsed time and authorization mode. "runs directly within 30 minutes (until 15:50)"
 * reflects the grant given at the time and does not turn into "finished" when it expires — it records how this one
 * run went.
 */
function runMeta(request: AssistRequest, t: Translate): string {
  const parts: string[] = [];
  const took = assistDuration(request, t);
  if (took) parts.push(t("collab.assist.ranFor", { took }));
  if (request.scope === "timed" && request.decidedMinutes && request.decidedAt) {
    const until = new Date(Date.parse(request.decidedAt) + request.decidedMinutes * 60_000).toISOString();
    parts.push(t("collab.assist.grantTimed", {
      duration: grantDurationLabel(request.decidedMinutes, t),
      time: assistClock(until, true)
    }));
  }
  return parts.join(" · ");
}

/** The result mentions the agent's name: map it back to the id to look up the icon. */
export function agentSourceIdOf(name: string): string | null {
  const ids: Record<string, string> = {
    Memmy: "memmy",
    "Claude Code": "claude_code",
    Codex: "codex",
    Cursor: "cursor",
    OpenCode: "opencode",
    OpenClaw: "openclaw",
    Hermes: "hermes",
    WorkBuddy: "workbuddy",
    QwenWork: "qwenwork",
    "DeepSeek Harness": "deepseek_harness",
    Pi: "pi"
  };
  return ids[name] ?? null;
}
