/**
 * One-off result card: joined successfully, request not approved, request submitted. Horizontally centered at the
 * top, with an icon plus a main line and a secondary line.
 *
 * It differs from the notification stack in the top right corner: the stack is for things a person has to deal with
 * (assist requests, failed operations), while this only reports something that has already happened and is read
 * once and forgotten, so it sits directly in the line of sight, stays long enough to read, and carries no action.
 */
import { AlertTriangle, CheckCircle2, X } from "lucide-react";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "../i18n/use-translation.js";

export type CollabResultTone = "success" | "warning";

export interface CollabResult {
  tone: CollabResultTone;
  /** Main line: one sentence that states the result. */
  title: string;
  /** Secondary line: what happens next, or what the next step can be. */
  body?: string;
}

/**
 * How long the result card stays: longer than an action hint, since reading one main line and one secondary line
 * needs no rush.
 */
export const COLLAB_RESULT_MS = 5_000;

const TONE_ICONS = {
  success: CheckCircle2,
  warning: AlertTriangle
} as const;

export function CollabResultToast(props: {
  result: CollabResult;
  onDismiss: () => void;
  durationMs?: number;
}) {
  const { t } = useTranslation();
  const durationMs = props.durationMs ?? COLLAB_RESULT_MS;
  const Icon = TONE_ICONS[props.result.tone];

  useEffect(() => {
    const timer = window.setTimeout(props.onDismiss, durationMs);
    return () => window.clearTimeout(timer);
  }, [durationMs, props.onDismiss, props.result.title, props.result.body]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className={`collab-result-toast collab-result-toast--${props.result.tone}`}
      role="status"
      aria-live="polite"
    >
      <span className="collab-result-toast__badge" aria-hidden="true">
        <Icon size={16} strokeWidth={2.2} />
      </span>
      <div className="collab-result-toast__content">
        <p className="collab-result-toast__title">{props.result.title}</p>
        {props.result.body ? <p className="collab-result-toast__body">{props.result.body}</p> : null}
      </div>
      <button
        type="button"
        className="collab-result-toast__close"
        aria-label={t("common.close")}
        onClick={props.onDismiss}
      >
        <X size={14} strokeWidth={2.2} aria-hidden="true" />
      </button>
    </div>,
    document.body
  );
}
