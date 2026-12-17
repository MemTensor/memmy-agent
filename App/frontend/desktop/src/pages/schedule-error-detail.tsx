import { ChevronDown, Copy } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useScheduleTranslation } from "../i18n/schedule-messages.js";
import { redactErrorDiagnostics } from "../lib/error-diagnostics.js";
import { useTransientFeedback } from "../lib/use-transient-feedback.js";
import { writeClipboardText } from "./agent-message-content.js";

export function ScheduleErrorDetail(props: {
  diagnostic: string;
  defaultExpanded?: boolean;
}) {
  const { t } = useScheduleTranslation();
  const detailId = useId();
  const [expanded, setExpanded] = useState(props.defaultExpanded ?? import.meta.env.DEV);
  const [hidden, setHidden] = useState(!expanded);
  const [copyStatus, setCopyStatus] = useTransientFeedback<"copied" | "failed">();
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const diagnostic = redactErrorDiagnostics([appVersion && `Client: ${appVersion}`, props.diagnostic].filter(Boolean).join("\n"));
  const shellRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const heightAnimationRef = useRef<Animation | null>(null);
  const contentAnimationRef = useRef<Animation | null>(null);

  useEffect(() => {
    let disposed = false;
    void window.memmy?.getAppInfo?.().then((info) => {
      if (!disposed) setAppVersion(info.version);
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, []);

  useEffect(() => setCopyStatus(null), [diagnostic, setCopyStatus]);

  const copy = async () => {
    try { setCopyStatus(await writeClipboardText(diagnostic) ? "copied" : "failed"); }
    catch { setCopyStatus("failed"); }
  };

  useEffect(() => () => {
    heightAnimationRef.current?.cancel();
    contentAnimationRef.current?.cancel();
  }, []);

  const toggle = async () => {
    const shell = shellRef.current;
    const panel = panelRef.current;
    if (!shell || !panel) return;

    const collapsing = expanded;
    const currentHeight = shell.hidden ? 0 : shell.getBoundingClientRect().height;
    const currentOpacity = Number.parseFloat(getComputedStyle(panel).opacity) || 0;
    heightAnimationRef.current?.cancel();
    contentAnimationRef.current?.cancel();
    if (!collapsing) { shell.hidden = false; setHidden(false); }
    setExpanded(!collapsing);

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || typeof shell.animate !== "function") {
      setHidden(collapsing);
      return;
    }

    const animation = shell.animate([
      { height: `${currentHeight}px` },
      { height: `${collapsing ? 0 : shell.scrollHeight}px` }
    ], {
      duration: collapsing ? 200 : 240,
      easing: collapsing ? "cubic-bezier(0.4, 0, 1, 1)" : "cubic-bezier(0, 0, 0.2, 1)",
      fill: "both"
    });
    const fade = panel.animate([
      { opacity: currentOpacity },
      { opacity: collapsing ? 0 : 1 }
    ], {
      duration: collapsing ? 110 : 160,
      easing: "linear",
      fill: "both"
    });
    heightAnimationRef.current = animation;
    contentAnimationRef.current = fade;

    try {
      await animation.finished;
    } catch {
      return;
    }
    if (heightAnimationRef.current !== animation) return;
    setHidden(collapsing);
    animation.cancel();
    fade.cancel();
    heightAnimationRef.current = null;
    contentAnimationRef.current = null;
  };

  return (
    <>
      <div
        id={detailId}
        ref={shellRef}
        className="error-notice-detail__shell"
        aria-hidden={!expanded}
        hidden={hidden}
      >
        <div className="error-notice-detail__gap">
          <div ref={panelRef} className="error-notice-detail__panel">
            <pre className="agent-model-error-notice__detail">{diagnostic}</pre>
          </div>
        </div>
      </div>
      <div className="error-notice-detail__actions">
        <button
          type="button"
          className="error-notice-detail__toggle"
          aria-expanded={expanded}
          aria-controls={detailId}
          onClick={() => void toggle()}
        >
          <span>{t(expanded ? "hideDetails" : "showDetails")}</span>
          <ChevronDown className="error-notice-detail__chevron" size={16} aria-hidden="true" />
        </button>
        <button type="button" className="error-notice-detail__toggle" onClick={() => void copy()}>
          <Copy size={14} aria-hidden="true" />{t("copyDiagnostics")}
        </button>
        <span className="error-notice-detail__copy-status" role="status">
          {copyStatus ? t(copyStatus === "copied" ? "diagnosticsCopied" : "diagnosticsCopyFailed") : ""}
        </span>
      </div>
    </>
  );
}
